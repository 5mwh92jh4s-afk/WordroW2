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
const VERSION = 'v8';

/* ===================== AI judge =====================
   Every provider is asked at the same time and the first reply that contains
   the JSON we need wins, so one slow or broken provider never holds things up.
   The whole step is capped at AI_BUDGET; after that the browser uses its
   built-in scorer. */
const AI_BUDGET = 12000;

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

// First complete JSON object in a model reply (handles ```json fences and chatter).
function grabJSON(txt) {
  txt = String(txt || '');
  for (let i = txt.indexOf('{'); i >= 0; i = txt.indexOf('{', i + 1)) {
    let d = 0, q = false, e = false;
    for (let j = i; j < txt.length; j++) {
      const c = txt[j];
      if (q) { if (e) e = false; else if (c === '\\') e = true; else if (c === '"') q = false; continue; }
      if (c === '"') q = true;
      else if (c === '{') d++;
      else if (c === '}' && --d === 0) { try { return JSON.parse(txt.slice(i, j + 1)); } catch { } break; }
    }
  }
  return null;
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

// Accept a reply only if it has what the game asked for.
function usable(text, expect) {
  const o = grabJSON(text);
  if (!o || typeof o !== 'object') throw new Error('no JSON in reply');
  if (expect && Number.isInteger(expect.scores)) {
    if (!Array.isArray(o.scores) || o.scores.length !== expect.scores || o.scores.some(x => !isFinite(+x))) throw new Error('wrong scores');
  }
  if (expect && typeof expect.key === 'string' && !(expect.key in o)) throw new Error('missing ' + expect.key);
  if (expect && Number.isInteger(expect.valid) && Array.isArray(o.scores) && o.scores.length !== expect.valid) throw new Error('wrong scores');
  return JSON.stringify(o);
}

async function getJSON(url, init, signal) {
  const r = await fetch(url, { ...init, signal });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

function providers(env, messages, signal, strong) {
  const list = [];
  if (env.AI) {
    // "strong" skips the small model: it answers fast but is unreliable for grammar checks.
    const models = strong ? ['@cf/meta/llama-3.3-70b-instruct-fp8-fast'] : ['@cf/meta/llama-3.1-8b-instruct-fast', '@cf/meta/llama-3.3-70b-instruct-fp8-fast'];
    for (const model of models) {
      list.push([model, async () => replyText(await env.AI.run(model, { messages, max_tokens: 300, temperature: 0.6 }))]);
    }
  }
  if (env.POLLINATIONS_KEY) {
    list.push(['pollinations', async () => {
      const j = await getJSON('https://gen.pollinations.ai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.POLLINATIONS_KEY },
        body: JSON.stringify({ model: 'openai-fast', messages, response_format: { type: 'json_object' } })
      }, signal);
      return j?.choices?.[0]?.message?.content || '';
    }]);
  }
  // Older keyless endpoint: rate limited and may disappear, but free.
  list.push(['pollinations-legacy', async () => {
    const j = await getJSON('https://text.pollinations.ai/openai', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'openai', messages, jsonMode: true })
    }, signal);
    return j?.choices?.[0]?.message?.content || '';
  }]);
  return list;
}

function runAI(env, messages, expect, errors, strong) {
  const ac = new AbortController();
  const list = providers(env, messages, ac.signal, strong);
  if (!env.AI) errors.push('Workers AI binding "AI" is missing');
  return new Promise(resolve => {
    let pending = list.length, done = false, t = null;
    const finish = v => { if (!done) { done = true; clearTimeout(t); ac.abort(); resolve(v); } };
    t = setTimeout(() => { errors.push('timed out after ' + AI_BUDGET + ' ms'); finish(null); }, AI_BUDGET);
    for (const [name, call] of list) {
      Promise.resolve().then(call)
        .then(text => finish({ content: usable(text, expect), via: name }))
        .catch(e => { errors.push(name + ': ' + (e && e.message || e)); if (--pending === 0) finish(null); });
    }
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
  const expect = body.expect && typeof body.expect === 'object' ? body.expect : null;
  const errors = [];
  const out = await runAI(env, clean, expect, errors, !!body.strong);
  if (out) return json(out);
  console.log('AI judge failed: ' + errors.join(' | '));
  return json({ error: 'all providers failed', details: errors }, 502);
}

// /api/ping shows the deployed version; /api/ping?ai=1 also runs a tiny test of the judge.
async function ping(url, env) {
  const info = { ok: true, version: VERSION, ai: !!env.AI, pollinationsKey: !!env.POLLINATIONS_KEY };
  if (url.searchParams.get('ai')) {
    const errors = [], t0 = Date.now();
    const out = await runAI(env, [
      { role: 'system', content: 'Reply with ONLY this JSON: {"scores":[5,7]}' },
      { role: 'user', content: 'ping' }
    ], { scores: 2 }, errors);
    info.judge = out ? { working: true, via: out.via, ms: Date.now() - t0 } : { working: false, errors };
  }
  return json(info);
}

/* ===================== Game rooms =====================
   The server owns the game. Players send actions; the server checks each one
   against the current step, applies it, and sends every player a fresh
   snapshot. A step only advances when every player still in the game has
   finished it, so nobody can be pushed past a step they have not done.
   Nobody can hold the others up either: a player who leaves or loses their
   connection stops counting, and while writing their latest draft is kept. */
const ROOM_TTL = 6 * 60 * 60 * 1000;     // idle rooms disappear after 6 hours
const END_GRACE = 30 * 60 * 1000;        // finished games disappear 30 minutes after the verdict
const STORY_GRACE = 15 * 1000;           // after the writing deadline, wait this long for late stories
const BONUS = 15 * 1000;                 // extra time at the end for games of 3+ minutes
// A player whose connection drops is given OFFLINE_WAIT to come back, counted from
// whichever happens later: their disconnection, or everyone else finishing the step.
// Until then they can simply carry on. After it, while choosing words they are
// dropped from the game; while writing, their latest draft is sent for them.
const OFFLINE_WAIT = 30 * 1000;
const HEARTBEAT_GONE = 20 * 1000;        // no heartbeat for this long: the connection is treated as lost

const clamp = (x, lo, hi, d) => { x = Math.round(+x); return isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
const str = (x, n) => typeof x === 'string' ? x.slice(0, n) : '';
function cleanCfg(a) {
  const n = clamp(a.n, 1, 15, 5);
  const m = clamp(a.m, 1, 150, 20);
  let tm = clamp(a.tm, 60, 1800, 300); tm -= tm % 60;
  return { n, m: Math.max(m, n), tm, lang: ['it', 'de'].includes(a.lang) ? a.lang : 'en' };
}
// Word forms the writer's device matched with AI help: {wordIndex: "form in story"}.
function cleanForms(f, n) {
  const out = {};
  if (f && typeof f === 'object') {
    for (const k of Object.keys(f).slice(0, 20)) {
      const i = +k;
      if (Number.isInteger(i) && i >= 0 && i < n && typeof f[k] === 'string' && f[k]) out[i] = f[k].slice(0, 40);
    }
  }
  return out;
}

export class RoomHub {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.s = undefined;
    // Heartbeat: browsers send "ping" every few seconds to check that the connection
    // is really alive (a phone waking up can hold a dead one). Answered without waking the room.
    try { ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong')); } catch { }
  }

  async load() {
    if (this.s === undefined) this.s = (await this.ctx.storage.get('state')) || null;
    return this.s;
  }

  async wipe() {
    this.s = null;
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.deleteAlarm();
  }

  async save() {
    const s = this.s;
    s.expireAt = Math.min(s.last + ROOM_TTL, s.verdictAt ? s.verdictAt + END_GRACE : Infinity);
    let next = s.expireAt;
    if (s.phase === 'story') next = Math.min(next, s.deadline + STORY_GRACE);
    const stall = this.stallAt();
    if (stall) next = Math.min(next, stall);
    // while players are still choosing or writing, look in every 10 s for lost connections
    else if (this.pending().length) next = Math.min(next, Date.now() + 10000);
    await this.ctx.storage.put('state', s);
    await this.ctx.storage.setAlarm(Math.max(Date.now() + 500, next));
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
    if (!key) return this.refuse('bad', 'Missing player id');
    const now = Date.now();

    let s = await this.load();
    if (s && (s.v !== 7 || now >= (s.expireAt || 0))) { await this.wipe(); s = null; }

    if (mode === 'create') {
      if (s && s.creator !== key) return this.refuse('taken', 'That code is in use.');
      if (!s) {
        await this.wipe(); // also drops data left by older versions
        this.s = s = {
          v: 7, creator: key, hostId: key, created: now, last: now,
          phase: 'lobby', cfg: { n: 5, m: 20, tm: 300, lang: 'en' }, players: {},
          order: null, start: null, left: {}, seen: {}, dropped: {}, progressAt: 0, words: {}, stories: {}, drafts: {}, assign: {}, verdict: null
        };
        await this.save();
      }
    } else if (!s) {
      return this.refuse('notfound', 'That game has ended or the code is wrong.');
    }

    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({ pid: key, at: now });
    pair[1].send(JSON.stringify(this.view(key)));
    s.seen[key] = now;
    await this.save();
    this.broadcast(); // online dots
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /* ---------- helpers ---------- */
  active() {
    const s = this.s;
    return (s.order || []).filter(p => !s.left[p.id]);
  }
  // Who appears on the results screen: everyone still in, plus anyone who left
  // while writing and had started a story.
  inResults() {
    const s = this.s;
    return (s.order || []).filter(p => !s.left[p.id] ||
      (s.left[p.id] === 'story' && ((s.stories[p.id] && s.stories[p.id].st.trim()) || (s.drafts[p.id] && s.drafts[p.id].st.trim()))));
  }
  // A player counts as connected while one of their connections has answered a
  // heartbeat recently. A phone that loses signal often leaves a connection that
  // still looks open, so an open connection alone is not enough.
  sockets(except) {
    const now = Date.now(), out = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      try {
        const a = ws.deserializeAttachment() || {};
        if (!a.pid) continue;
        let beat = 0;
        try { const t = this.ctx.getWebSocketAutoResponseTimestamp(ws); if (t) beat = +t; } catch { }
        out.push({ ws, pid: a.pid, last: Math.max(beat, a.at || 0) });
      } catch { }
    }
    return out;
  }
  lastSeen(pid, except) {
    let t = (this.s.seen && this.s.seen[pid]) || 0;
    for (const x of this.sockets(except)) if (x.pid === pid) t = Math.max(t, x.last);
    return t;
  }
  connectedIds(except) {
    const ids = new Set(), now = Date.now();
    for (const x of this.sockets(except)) {
      if (now - Math.max(x.last, (this.s.seen && this.s.seen[x.pid]) || 0) < HEARTBEAT_GONE) ids.add(x.pid);
    }
    return ids;
  }
  pending() {
    const s = this.s;
    if (s.phase === 'words') return this.active().filter(p => !s.words[p.id]);
    if (s.phase === 'story') return this.active().filter(p => !s.stories[p.id]);
    return [];
  }
  // When the remaining players we wait for are all offline, the time to stop waiting.
  stallAt() {
    const s = this.s, wait = this.pending();
    if (!wait.length) return 0;
    const online = this.connectedIds();
    if (wait.some(p => online.has(p.id))) return 0;
    // the clock starts when the player was last heard from, or when everyone else
    // finished, whichever is later
    const t = Math.max(s.progressAt || 0, ...wait.map(p => this.lastSeen(p.id) + HEARTBEAT_GONE));
    return t + OFFLINE_WAIT;
  }
  resolveStall(now) {
    const s = this.s, at = this.stallAt();
    if (!at || now < at) return false;
    const wait = this.pending();
    if (s.phase === 'words') {
      for (const p of wait) { s.left[p.id] = 'words'; s.dropped[p.id] = 1; }
      if (this.active().length < 2) { s.ended = 'notEnough'; s.deleteNow = true; return true; }
    } else if (s.phase === 'story') {
      for (const p of wait) s.stories[p.id] = { ...(s.drafts[p.id] || { st: '', forms: {} }), auto: true };
    }
    this.advance();
    return true;
  }

  view(pid) {
    const s = this.s, act = this.active();
    const online = this.connectedIds();
    const v = {
      type: 'state', now: Date.now(), phase: s.phase, ended: s.ended || '', hostId: s.hostId,
      cfg: s.cfg, start: s.order ? s.start : null, verdict: s.verdict || null,
      inGame: !!(s.order && s.order.some(p => p.id === pid)), left: !!s.left[pid], dropped: !!(s.dropped && s.dropped[pid]),
      judge: (act.find(p => online.has(p.id)) || act[0] || {}).id || null
    };
    if (s.phase === 'lobby') {
      v.players = Object.values(s.players).sort((a, b) => a.ts - b.ts).map(p => ({ id: p.id, nm: p.nm, on: online.has(p.id) }));
    }
    if (s.order) {
      const list = s.phase === 'results' ? this.inResults() : act;
      const name = id => (s.order.find(p => p.id === id) || {}).nm || '';
      v.order = list.map(p => ({ id: p.id, nm: p.nm, wd: !!s.words[p.id], sd: !!s.stories[p.id], on: online.has(p.id) }));
      const i = act.findIndex(p => p.id === pid), k = act.length;
      if (i >= 0 && s.phase === 'words') v.recv = { id: act[(i + 1) % k].id, nm: act[(i + 1) % k].nm };
      if (i >= 0 && s.phase === 'story') {
        v.use = s.words[s.assign[pid]] || [];
        v.from = name(s.assign[pid]);
        v.storyStart = s.storyStart;
        v.deadline = s.deadline;
      }
      if (s.phase === 'results') {
        v.order.forEach(p => {
          const st = s.stories[p.id] || s.drafts[p.id] || { st: '', forms: {} };
          p.st = st.st || '';
          p.forms = st.forms || {};
          p.auto = !!st.auto;
          p.gone = !!s.left[p.id];
          p.use = s.words[s.assign[p.id]] || [];
          p.from = name(s.assign[p.id]);
        });
      }
    }
    return v;
  }

  broadcast() {
    for (const ws of this.ctx.getWebSockets()) {
      try { const a = ws.deserializeAttachment(); ws.send(JSON.stringify(this.view(a && a.pid))); } catch { }
    }
  }

  // Move to the next step once every player still in the game has finished this one.
  advance() {
    const s = this.s, act = this.active(), now = Date.now();
    if (s.phase === 'words' && act.every(p => s.words[p.id])) {
      const k = act.length;
      s.assign = {};
      act.forEach((p, i) => { s.assign[p.id] = act[(i - 1 + k) % k].id; }); // you write with the words of the player before you
      s.phase = 'story';
      s.storyStart = now;
      s.deadline = now + s.start.tm * 1000 + (s.start.tm >= 180 ? BONUS : 0);
    }
    if (s.phase === 'story' && act.every(p => s.stories[p.id])) s.phase = 'results';
  }

  leave(pid) {
    const s = this.s;
    if (s.phase === 'lobby') {
      if (pid === s.hostId) { s.ended = 'hostEnded'; s.deleteNow = true; return true; }
      if (!s.players[pid]) return false;
      delete s.players[pid];
      return true;
    }
    if (!s.order.some(p => p.id === pid) || s.left[pid]) return false;
    s.progressAt = Date.now();
    s.left[pid] = s.phase; // remembers whether they left while writing (their draft is kept)
    const left = this.active().length;
    if (s.verdict) { if (left <= 1) s.deleteNow = true; return true; } // results already shown; the last viewer keeps them
    if (left < 2) { s.ended = 'notEnough'; s.deleteNow = true; return true; }
    this.advance(); // the leaver no longer holds anyone up
    return true;
  }

  // Returns true (changed, tell everyone), 'quiet' (saved, no need to tell) or false.
  apply(pid, a) {
    const s = this.s, now = Date.now();
    if (!a || typeof a !== 'object' || s.ended) return false;
    const isActive = () => this.active().some(p => p.id === pid);
    switch (a.t) {
      case 'host':
        if (pid !== s.creator || s.phase !== 'lobby') return false;
        s.players[pid] = { id: pid, nm: str(a.nm, 16) || 'Host', ts: s.players[pid]?.ts || now };
        s.cfg = cleanCfg(a);
        return true;
      case 'join':
        if (s.phase !== 'lobby') return false;
        s.players[pid] = { id: pid, nm: str(a.nm, 16) || 'Player', ts: s.players[pid]?.ts || now };
        return true;
      case 'cfg':
        if (pid !== s.hostId || s.phase !== 'lobby') return false;
        s.cfg = cleanCfg(a);
        return true;
      case 'start': {
        if (pid !== s.hostId || s.phase !== 'lobby') return false;
        const online = this.connectedIds();
        const list = Object.values(s.players).sort((x, y) => x.ts - y.ts)
          .filter(p => p.id === pid || online.has(p.id)).slice(0, 8);
        if (list.length < 2) return false;
        s.start = { ...s.cfg };
        s.order = list.map(p => ({ id: p.id, nm: p.nm }));
        s.phase = 'words';
        return true;
      }
      case 'words': {
        if (s.phase !== 'words' || !isActive() || s.words[pid] || !Array.isArray(a.ws)) return false;
        const ws = a.ws.map(w => str(String(w), 24).trim()).filter(Boolean);
        if (ws.length !== s.start.n || a.ws.length !== s.start.n) return false;
        s.words[pid] = ws;
        s.progressAt = now;
        this.advance();
        return true;
      }
      case 'draft': {
        if (s.phase !== 'story' || !isActive() || s.stories[pid]) return false;
        s.drafts[pid] = { st: str(a.st, 3000), forms: cleanForms(a.forms, s.start.n) };
        return 'quiet';
      }
      case 'story': {
        if (s.phase !== 'story' || !isActive() || s.stories[pid]) return false;
        // Kept as written, even if too long or missing words: the judge marks it invalid.
        s.stories[pid] = { st: str(a.st, 3000).trim(), forms: cleanForms(a.forms, s.start.n), auto: !!a.auto };
        s.progressAt = now;
        this.advance();
        return true;
      }
      case 'verdict': {
        if (s.phase !== 'results' || s.verdict) return false;
        const list = this.inResults(), ids = new Set(list.map(p => p.id));
        const inv = Array.isArray(a.inv) ? a.inv.filter(id => ids.has(id)) : [];
        if (a.win !== null && (!ids.has(a.win) || inv.includes(a.win))) return false;
        if (a.win === null && inv.length !== list.length) return false;
        const sc = Array.isArray(a.sc) && a.sc.length === list.length ? a.sc.map(x => x == null ? null : clamp(x, 1, 10, 1)) : null;
        s.verdict = { win: a.win, sc, why: str(a.why, 260), inv, ids: list.map(p => p.id) };
        s.verdictAt = now;
        return true;
      }
      case 'leave':
        return this.leave(pid);
    }
    return false;
  }

  async commit(changed) {
    const s = this.s;
    s.last = Date.now();
    if (s.deleteNow) { this.broadcast(); await this.wipe(); return; }
    await this.save();
    if (changed !== 'quiet') this.broadcast();
  }

  async webSocketMessage(ws, message) {
    let packet;
    try { packet = JSON.parse(typeof message === 'string' ? message : new TextDecoder().decode(message)); } catch { return; }
    if (!packet || packet.type !== 'act') return;
    const pid = (ws.deserializeAttachment() || {}).pid;
    const s = await this.load();
    const ack = JSON.stringify({ type: 'ack', aid: String(packet.aid || '') });
    if (!s || !pid) { try { ws.send(ack); ws.send(JSON.stringify({ type: 'error', code: 'notfound' })); } catch { } return; }
    s.seen[pid] = Date.now();
    const changed = this.apply(pid, packet.a);
    // The new state goes out before the acknowledgement, so a player never
    // sees their screen step back while waiting for it.
    if (!changed) { try { ws.send(JSON.stringify(this.view(pid))); ws.send(ack); } catch { } return; }
    await this.commit(changed);
    try { ws.send(ack); } catch { }
  }

  async alarm() {
    const s = await this.load();
    if (!s) return;
    const now = Date.now();
    if (s.phase === 'story' && now >= s.deadline + STORY_GRACE) {
      // Time is up: anyone who still has not sent a story gets their latest draft.
      for (const p of this.active()) if (!s.stories[p.id]) s.stories[p.id] = { ...(s.drafts[p.id] || { st: '', forms: {} }), auto: true };
      this.advance();
      return this.commit(true);
    }
    if (this.resolveStall(now)) return this.commit(true);
    if (now >= (s.expireAt || 0)) {
      await this.wipe();
      for (const ws of this.ctx.getWebSockets()) { try { ws.close(1000, 'ended'); } catch { } }
      return;
    }
    if (this.pending().length) this.broadcast(); // keeps the "offline" marks on waiting screens current
    await this.save();
  }

  async webSocketClose(ws) {
    let pid = null;
    try { pid = (ws.deserializeAttachment() || {}).pid; } catch { }
    try { ws.close(); } catch { }
    const s = await this.load();
    if (!s || !pid) return;
    s.seen[pid] = Math.max(this.lastSeen(pid, ws), s.seen[pid] || 0);
    if (!this.connectedIds(ws).has(pid)) s.seen[pid] = Math.min(s.seen[pid], Date.now() - HEARTBEAT_GONE); // gone now
    await this.save(); // sets the alarm if everyone else is now waiting on this player
    this.broadcast(); // online dots
  }

  async webSocketError(ws) {
    return this.webSocketClose(ws);
  }
}
