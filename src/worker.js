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
    return env.ASSETS.fetch(request);
  }
};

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
        const out = await withTimeout(env.AI.run(model, { messages: clean, max_tokens: 400, temperature: 0.7 }), 20000);
        const text = typeof out?.response === 'string' ? out.response : (out?.response ? JSON.stringify(out.response) : '');
        if (text && text.includes('{')) return json({ content: text, via: model });
      } catch { /* try next */ }
    }
  }

  // 2) Pollinations, called from the server with retries
  for (let i = 0; i < 2; i++) {
    try {
      const r = await withTimeout(fetch('https://text.pollinations.ai/openai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'openai', messages: clean })
      }), 20000);
      if (!r.ok) throw new Error('status ' + r.status);
      const j = await r.json();
      const text = j?.choices?.[0]?.message?.content;
      if (text && text.includes('{')) return json({ content: text, via: 'pollinations' });
    } catch { /* retry */ }
  }
  return json({ error: 'all providers failed' }, 502);
}

export class RoomHub {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('WebSocket connection required', { status: 426 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    const events = (await this.ctx.storage.get('events')) || [];
    server.send(JSON.stringify({ type: 'history', events }));
    return new Response(null, { status: 101, webSocket: client });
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

    const events = (await this.ctx.storage.get('events')) || [];
    if (events.some(item => item.e === ev.e)) return;
    events.push(ev);
    const kept = events.slice(-1000);
    await this.ctx.storage.put('events', kept);
    const outgoing = JSON.stringify({ type: 'event', event: ev });
    for (const peer of this.ctx.getWebSockets()) {
      try { peer.send(outgoing); } catch { /* closed peer */ }
    }
  }

  async webSocketClose(ws) {
    try { ws.close(); } catch { /* already closed */ }
  }

  async webSocketError(ws) {
    try { ws.close(); } catch { /* already closed */ }
  }
}
