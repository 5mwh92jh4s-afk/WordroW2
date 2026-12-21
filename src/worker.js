export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/room/')) {
      const code = url.pathname.split('/')[2] || '';
      if (!/^[a-z]{4}$/i.test(code)) return new Response('Invalid room code', { status: 400 });
      const id = env.ROOMS.idFromName(code.toLowerCase());
      return env.ROOMS.get(id).fetch(request);
    }
    if (url.pathname === '/api/ai') return handleAI(request, env);
    if (url.pathname === '/api/ping') return json({ ok: true, version: VERSION, ai: !!env.AI });
    const res = await env.ASSETS.fetch(request);
    const type = res.headers.get('Content-Type') || '';
    if (type.includes('text/html')) {
      const h = new Response(res.body, res);
      h.headers.set('Cache-Control', 'no-store');
      return h;
    }
    return res;
  }
};
const VERSION = 'v3';

const CF_MODELS = [
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/meta/llama-3.1-8b-instruct'
];

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))
  ]);
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

async function handleAI(request, env) {
  if (request.method !== 'POST') return json({ error: 'POST only' }, 405);
  let body;
  try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
  const messages = Array.isArray(body.messages) ? body.messages.slice(0, 4) : [];
  if (!messages.length || JSON.stringify(messages).length > 20000) return json({ error: 'bad messages' }, 400);
  const clean = messages.map(m => ({
    role: m.role === 'system' ? 'system' : 'user',
    content: String(m.content || '').slice(0, 12000)
  }));

  // 1) Cloudflare Workers AI (same network, no API key, most reliable)
  if (env.AI) {
    for (const model of CF_MODELS) {
      try {
        const out = await withTimeout(env.AI.run(model, { messages: clean, max_tokens: 400, temperature: 0.7 }), 10000);
        const text = typeof out?.response === 'string' ? out.response : (out?.response ? JSON.stringify(out.response) : '');
        if (text && text.includes('{')) return json({ content: text, via: model });
      } catch { /* try next */ }
    }
  }

  // 2) Pollinations, called from the server with retries
  for (let i = 0; i < 1; i++) {
    try {
      const r = await withTimeout(fetch('https://text.pollinations.ai/openai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'openai', messages: clean })
      }), 9000);
      if (!r.ok) throw new Error('status ' + r.status);
      const j = await r.json();
      const text = j?.choices?.[0]?.message?.content;
      if (text && text.includes('{')) return json({ content: text, via: 'pollinations' });
    } catch { /* retry */ }
  }
  return json({ error: 'all providers failed' }, 502);
}

const ROOM_TTL = 6 * 60 * 60 * 1000;   // idle rooms disappear after 6 hours
const END_GRACE = 30 * 60 * 1000;      // finished games disappear 30 minutes after the verdict

export class RoomHub {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async wipe() {
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.deleteAlarm();
  }

  refuse(code, message) {
    const pair = new WebSocketPair();
    pair[1].accept();
    pair[1].send(JSON.stringify({ type: 'error', code, message }));
    pair[1].close(1000, code);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('WebSocket connection required', { status: 426 });
    }
    const url = new URL(request.url);
    const mode = url.searchParams.get('mode') || 'resume';
    const key = (url.searchParams.get('k') || '').slice(0, 16);
    const now = Date.now();

    let meta = await this.ctx.storage.get('meta');
    if (meta && now - (meta.last || 0) > ROOM_TTL) { await this.wipe(); meta = null; }

    if (mode === 'create') {
      if (meta && meta.creator !== key) return this.refuse('taken', 'That code is in use.');
      if (!meta) {
        await this.wipe(); // also drops any legacy events left from older versions
        meta = { creator: key, created: now, last: now };
        await this.ctx.storage.put('meta', meta);
        await this.ctx.storage.setAlarm(now + ROOM_TTL);
      }
    } else if (!meta) {
      return this.refuse('notfound', 'That game has ended or the code is wrong.');
    }

    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    const events = (await this.ctx.storage.get('events')) || [];
    pair[1].send(JSON.stringify({ type: 'history', events }));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws, message) {
    let packet;
    try {
      packet = JSON.parse(typeof message === 'string' ? message : new TextDecoder().decode(message));
    } catch {
      return;
    }
    const ev = packet && packet.event;
    if (packet?.type !== 'event' || !ev || typeof ev !== 'object' ||
        typeof ev.e !== 'string' || typeof ev.t !== 'string' || typeof ev.id !== 'string') return;

    const meta = await this.ctx.storage.get('meta');
    if (!meta) return;
    const events = (await this.ctx.storage.get('events')) || [];
    if (events.some(item => item.e === ev.e)) return;
    events.push(ev);
    await this.ctx.storage.put('events', events.slice(-1000));

    const now = Date.now();
    meta.last = now;
    let expire = now + ROOM_TTL;
    if (ev.t === 'verdict') { meta.ended = now; }
    if (ev.t === 'leave' && ev.h === true) { meta.ended = now; expire = now + 5 * 60 * 1000; }
    if (meta.ended) expire = Math.min(expire, meta.ended + END_GRACE);
    await this.ctx.storage.put('meta', meta);
    await this.ctx.storage.setAlarm(expire);

    const outgoing = JSON.stringify({ type: 'event', event: ev });
    for (const peer of this.ctx.getWebSockets()) {
      try { peer.send(outgoing); } catch { /* closed peer */ }
    }
  }

  async alarm() {
    await this.wipe();
    for (const peer of this.ctx.getWebSockets()) {
      try { peer.close(1000, 'ended'); } catch { /* ignore */ }
    }
  }

  async webSocketClose(ws) {
    try { ws.close(); } catch { /* already closed */ }
  }

  async webSocketError(ws) {
    try { ws.close(); } catch { /* already closed */ }
  }
}
