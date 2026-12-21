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
    if (url.pathname === '/api/ping') return ping(url, env);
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
const VERSION = 'v4';

// Tried in order. A model that is missing or slow is skipped; the whole AI step
// stays under AI_BUDGET so the browser (35 s timeout) always gets an answer.
const CF_MODELS = [
  ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', 12000],
  ['@cf/meta/llama-3.1-8b-instruct-fast', 7000],
  ['@cf/meta/llama-3.1-8b-instruct', 7000]
];
const AI_BUDGET = 26000;

function withTimeout(promise, ms) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout after ' + ms + ' ms')), ms); })
  ]).finally(() => clearTimeout(t));
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

// Workers AI replies come in a few shapes depending on the model.
function replyText(out) {
  if (!out) return '';
  if (typeof out === 'string') return out;
  const r = out.response ?? out.result?.response ?? out.choices?.[0]?.message?.content ?? out.output_text;
  if (typeof r === 'string') return r;
  if (r && typeof r === 'object') return JSON.stringify(r);
  return '';
}

async function runAI(env, messages, errors) {
  const started = Date.now();
  if (!env.AI) errors.push('Workers AI binding "AI" is missing (check wrangler.jsonc "ai" and redeploy)');
  else {
    for (const [model, ms] of CF_MODELS) {
      const left = AI_BUDGET - (Date.now() - started);
      if (left < 2500) break;
      try {
        const out = await withTimeout(env.AI.run(model, { messages, max_tokens: 400, temperature: 0.6 }), Math.min(ms, left));
        const text = replyText(out);
        if (text.includes('{')) return { content: text, via: model };
        errors.push(model + ': reply had no JSON');
      } catch (e) {
        errors.push(model + ': ' + (e && e.message || e));
      }
    }
  }
  // Backup provider, only if there is still time left.
  const left = AI_BUDGET - (Date.now() - started);
  if (left >= 2500) {
    try {
      const r = await withTimeout(fetch('https://text.pollinations.ai/openai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'openai', messages })
      }), Math.min(8000, left));
      if (!r.ok) throw new Error('status ' + r.status);
      const j = await r.json();
      const text = j?.choices?.[0]?.message?.content;
      if (typeof text === 'string' && text.includes('{')) return { content: text, via: 'pollinations' };
      errors.push('pollinations: reply had no JSON');
    } catch (e) {
      errors.push('pollinations: ' + (e && e.message || e));
    }
  }
  return null;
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
  const errors = [];
  const out = await runAI(env, clean, errors);
  if (out) return json(out);
  console.log('AI judge failed: ' + errors.join(' | '));
  return json({ error: 'all providers failed', details: errors }, 502);
}

// /api/ping shows the deployed version; /api/ping?ai=1 also runs a tiny test call to the judge.
async function ping(url, env) {
  const info = { ok: true, version: VERSION, ai: !!env.AI };
  if (url.searchParams.get('ai')) {
    const errors = [];
    const t0 = Date.now();
    const out = await runAI(env, [
      { role: 'system', content: 'Reply with ONLY this JSON: {"ok":true}' },
      { role: 'user', content: 'ping' }
    ], errors);
    info.judge = out ? { working: true, via: out.via, ms: Date.now() - t0 } : { working: false, errors };
  }
  return json(info);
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
