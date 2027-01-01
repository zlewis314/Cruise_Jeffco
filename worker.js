// Cruise JeffCo multiplayer: one shared room that relays where every car is
const MAX_PLAYERS = 25;

// keep public name tags short and plain
function cleanName(n) {
  return n.replace(/[^\p{L}\p{N} _.'-]/gu, '').trim().slice(0, 16);
}

// a car is a string of small numbers, such as 0.2.4.3.0.6.0.0~2.0.1.5.0~ZACH
// chat: the last few lines are kept so people who join can read back
const CHAT_KEEP = 30;
const SHOW_MS = 183000;  // how long a fireworks show runs
const CHAT_LONG = 200;   // only there so one giant paste cannot clog the server
const cleanChat = (t) => t.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().slice(0, CHAT_LONG);

// the chat starts fresh at midnight, local time
const chatDay = (now = Date.now()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

const CAR = /^\d{1,2}(\.\d{1,2}){5,8}(~\d{1,2}(\.\d{1,2}){2}\.\d{1,4}\.\d{1,2}(~[A-Z0-9 ]{1,8})?)?$/;
const OWNER = '24a987dcfb0aa1fd56a73194627daf309d627ab2dc8571742cc8cbf1f00fd611';

export class Room {
  constructor(state) { this.state = state; this.tries = new Map(); this.players = new Map(); this.nextId = 1; this.changed = false; this.timer = null;
    this.chat = [];
    state.blockConcurrencyWhile(async () => { this.chat = (await state.storage.get('chat')) || [];
      this.day = (await state.storage.get('chatDay')) || chatDay();
    });
  }

  // one account per driver name; only a scrambled copy of the PIN is kept
  async login(request) {
    const reply = (body) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' } });
    let m;
    try { m = JSON.parse((await request.text()).slice(0, 400)); } catch { return reply({ error: 'Try again.' }); }
    const name = cleanName(String(m?.name ?? '')), pin = String(m?.pin ?? '');
    if (!name) return reply({ error: 'Pick a different name.' });
    if (!/^\d{4}$/.test(pin)) return reply({ error: 'Type a 4-digit PIN.' });
    const key = name.toLowerCase(), now = Date.now(), t = this.tries.get(key);
    if (t && t.count >= 5 && now - t.at < 60000) return reply({ error: 'Too many tries. Wait a minute.' });
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('cruise:' + key + ':' + pin));
    const mark = [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
    const saved = key === 'zach' ? OWNER : await this.state.storage.get('user:' + key);
    if (saved && saved !== mark) {
      this.tries.set(key, { count: t && now - t.at < 60000 ? t.count + 1 : 1, at: now });
      return reply({ error: 'Wrong PIN for that name.' });
    }
    if (!saved) await this.state.storage.put('user:' + key, mark);
    this.tries.delete(key);
    const path = new URL(request.url).pathname;
    // the list of accounts, for the owner only
    if (path === '/users') {
      if (key !== 'zach') return reply({ error: 'Only the owner can see that.' });
      const all = async (kind) => new Map([...(await this.state.storage.list({ prefix: kind }))].map(([k, v]) => [k.slice(kind.length), v]));
      const [accounts, seen, tows, park] = await Promise.all(['user:', 'seen:', 'tows:', 'park:'].map(all));
      const keys = new Set(['zach', ...accounts.keys()]);
      return reply({ ok: true, users: [...keys].map((k) => ({ name: seen.get(k)?.name || k.charAt(0).toUpperCase() + k.slice(1), seen: seen.get(k)?.at || 0,
        tows: tows.get(k) || 0, park: (park.get(k) || []).filter(Boolean).length })) });
    }
    // the owner can empty the chat for everyone
    if (path === '/clearchat') {
      if (key !== 'zach') return reply({ error: 'Only the owner can do that.' });
      this.wipeChat();
      return reply({ ok: true });
    }
    // the owner starts or stops the fireworks for everyone
    if (path === '/show') {
      if (key !== 'zach') return reply({ error: 'Only the owner can do that.' });
      this.showAt = m.on === true ? Date.now() : 0;
      const message = JSON.stringify({ show: this.showAt ? 0 : -1 });
      for (const p of this.players.values()) { try { p.socket.send(message); } catch {} }
      return reply({ ok: true });
    }
    // the same checked name and PIN can also save that driver's car
    if (path === '/car') {
      if (CAR.test(m.car)) await this.state.storage.put('car:' + key, m.car);
      // wrecks delivered for the tow service; the count only ever goes up
      if (Number.isInteger(m.tows) && m.tows > 0 && m.tows < 100000) {
        const had = (await this.state.storage.get('tows:' + key)) || 0;
        if (m.tows > had) await this.state.storage.put('tows:' + key, m.tows);
      }
      // parking challenge times, fifteen of them; only a quicker one replaces what is there
      if (Array.isArray(m.park) && m.park.length === 15 && m.park.every((t) => Number.isInteger(t) && t >= 0 && t < 36000000)) {
        const had = (await this.state.storage.get('park:' + key)) || [];
        await this.state.storage.put('park:' + key, m.park.map((t, i) => (t && had[i] ? Math.min(t, had[i]) : t || had[i] || 0)));
      }
      return reply({ ok: true });
    }
    await this.state.storage.put('seen:' + key, { at: now, name });
    return reply({ ok: true, created: !saved, car: await this.state.storage.get('car:' + key), tows: await this.state.storage.get('tows:' + key), park: await this.state.storage.get('park:' + key) });
  }

  fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') return this.login(request);
    const [client, socket] = Object.values(new WebSocketPair());
    socket.accept();
    if (this.players.size >= MAX_PLAYERS) {
      socket.send(JSON.stringify({ full: true }));
      socket.close(1013, 'full');
      return new Response(null, { status: 101, webSocket: client });
    }
    const id = this.nextId++;
    const player = { socket, pos: null, last: 0, name: '', seen: Date.now() };
    this.players.set(id, player);
    socket.send(JSON.stringify({ you: id }));
    this.changed = true;

    socket.addEventListener('message', (e) => {
      const now = Date.now();
      if (typeof e.data !== 'string' || e.data.length > 1500) return;
      let p;
      try { p = JSON.parse(e.data); } catch { return; }
      player.seen = now;
      if (p && !Array.isArray(p) && typeof p.name === 'string') {
        if (!player.name) {   // set once per visit
          player.name = cleanName(p.name); this.changed = true;
          // signing in again takes over from the car left behind
          const same = player.name.toLowerCase();
          if (same) for (const [other, q] of this.players) if (other !== id && q.name.toLowerCase() === same) this.drop(other, { replaced: true });
          this.freshDay();
          socket.send(JSON.stringify({ chat: this.chat }));
          // join partway through a show and it picks up where everyone else is
          if (this.showAt && now - this.showAt < SHOW_MS) socket.send(JSON.stringify({ show: now - this.showAt }));
        }
        return;
      }
      if (p && !Array.isArray(p) && typeof p.say === 'string') {
        const text = cleanChat(p.say);
        if (text && player.name) this.say(player.name, text);
        return;
      }
      // horn and hydraulics: passed straight on to the other drivers, no more than twice a second
      if (p && !Array.isArray(p) && (p.fx === 'horn' || p.fx === 'hop')) {
        if (now - (player.fxAt || 0) < 500) return;
        player.fxAt = now;
        const message = JSON.stringify({ fx: [id, p.fx] });
        for (const [other, q] of this.players) if (other !== id) { try { q.socket.send(message); } catch {} }
        return;
      }
      if (p && !Array.isArray(p) && typeof p.car === 'string') {
        if (CAR.test(p.car)) { player.car = p.car; this.changed = true; }
        return;
      }
      if (now - player.last < 60) return;
      if (!Array.isArray(p) || p.length !== 4 || !p.every((n) => Number.isFinite(n) && Math.abs(n) < 100000)) return;
      player.pos = p; player.last = now; this.changed = true;
    });
    const leave = () => this.drop(id);
    socket.addEventListener('close', leave);
    socket.addEventListener('error', leave);
    this.timer ??= setInterval(() => this.tick(), 125);
    return new Response(null, { status: 101, webSocket: client });
  }

  // past midnight: yesterday's lines go, on the server and on every screen
  freshDay() {
    const day = chatDay();
    if (day === this.day) return;
    this.day = day;
    this.state.storage.put('chatDay', day);
    this.wipeChat();
  }

  wipeChat() {
    this.chat = [];
    this.state.storage.put('chat', this.chat);
    const message = JSON.stringify({ chat: [] });
    for (const p of this.players.values()) { try { p.socket.send(message); } catch {} }
  }

  say(name, text) {
    this.freshDay();
    this.chat.push([name, text]);
    this.chat.splice(0, this.chat.length - CHAT_KEEP);
    this.state.storage.put('chat', this.chat);
    this.state.storage.put('chatDay', this.day);
    const message = JSON.stringify({ say: [name, text] });
    for (const p of this.players.values()) { try { p.socket.send(message); } catch {} }
  }

  drop(id, goodbye) {
    const p = this.players.get(id);
    if (!p) return;
    this.players.delete(id);
    try { if (goodbye) p.socket.send(JSON.stringify(goodbye)); p.socket.close(1000, 'gone'); } catch {}
    this.changed = true;
    this.send();
    if (!this.players.size) { clearInterval(this.timer); this.timer = null; }
  }

  tick() {
    // phones that lock or close without saying goodbye go quiet; clear their cars away
    const now = Date.now();
    for (const [id, p] of this.players) if (now - p.seen > 12000) this.drop(id);
    if (now - (this.dayAt || 0) > 5000) { this.dayAt = now; this.freshDay(); }
    this.send();
  }

  send() {
    if (!this.changed) return;
    this.changed = false;
    const cars = [];
    for (const [id, p] of this.players) if (p.pos) cars.push([id, ...p.pos, p.name, p.car]);
    const message = JSON.stringify({ cars, count: this.players.size });
    for (const p of this.players.values()) { try { p.socket.send(message); } catch {} }
  }
}

export default {
  fetch(request, env) {
    const login = request.method === 'POST' && ['/login', '/car', '/users', '/clearchat', '/show'].includes(new URL(request.url).pathname);
    if (!login && request.headers.get('Upgrade') !== 'websocket') return new Response('Cruise JeffCo server is running.');
    return env.ROOM.get(env.ROOM.idFromName('main')).fetch(request);
  },
};
