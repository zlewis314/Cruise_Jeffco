// Cruise JeffCo multiplayer: one shared room that relays where every car is
const MAX_PLAYERS = 25;

// keep public name tags short and plain
function cleanName(n) {
  return n.replace(/[^\p{L}\p{N} _.'-]/gu, '').trim().slice(0, 16);
}

// a car is a string of small numbers, such as 0.2.4.3.0.6.0.0~2.0.1.5.0~ZACH
// chat: the last few lines are kept so people who join can read back
const CHAT_KEEP = 30;
const RACE_LAPS = 5, RACE_JOIN = 10000, RACE_GRID = 3000, RACE_SHOW = 6000;
const SHOW_MS = 183000;  // how long a fireworks show runs
const CHAT_LONG = 200;   // only there so one giant paste cannot clog the server
const cleanChat = (t) => t.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().slice(0, CHAT_LONG);

// the chat starts fresh at midnight, local time
const chatDay = (now = Date.now()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

// money: everyone starts with a little, and earns the rest
const START = 50, TANK_PRICE = 20, RIDERS = 4, MILE = 1609;
const cents = (n) => Math.round(n * 100) / 100;
const RIDER_NAMES = ['Dana', 'Marcus', 'Jenny', 'Earl', 'Tasha', 'Cody', 'Linda', 'Ray', 'Priya', 'Hank', 'Becca', 'Luis', 'Nate', 'Carol', 'Devin', 'Mona'];
const pickOne = (a) => a[Math.floor(Math.random() * a.length)];

const CAR = /^\d{1,2}(\.\d{1,2}){5,8}(~\d{1,2}(\.\d{1,2}){2}\.\d{1,4}\.\d{1,2}(~[A-Z0-9 ]{1,8})?)?$/;
const OWNER = '24a987dcfb0aa1fd56a73194627daf309d627ab2dc8571742cc8cbf1f00fd611';

export class Room {
  constructor(state) { this.state = state; this.tries = new Map(); this.players = new Map(); this.nextId = 1; this.changed = false; this.timer = null;
    this.chat = [];
    state.blockConcurrencyWhile(async () => { this.chat = (await state.storage.get('chat')) || [];
      this.day = (await state.storage.get('chatDay')) || chatDay();
      this.places = (await state.storage.get('places')) || [];
      this.riders = (await state.storage.get('riders')) || [];
      this.rideId = (await state.storage.get('rideId')) || 1;
    });
  }

  // one account per driver name; only a scrambled copy of the PIN is kept
  async login(request) {
    const reply = (body) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' } });
    let m;
    try { m = JSON.parse((await request.text()).slice(0, 6000)); } catch { return reply({ error: 'Try again.' }); }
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
    // RC speedway: each driver's quickest lap
    if (path === '/rc') {
      if (Number.isInteger(m.ms) && m.ms >= 2500 && m.ms < 120000) {
        const laps = (await this.state.storage.get('rcLaps2')) || {};
        if (!laps[key] || m.ms < laps[key].ms) {
          laps[key] = { name, ms: m.ms };
          await this.state.storage.put('rcLaps2', laps);
          const message = JSON.stringify({ rc: await this.rcTop() });
          for (const p of this.players.values()) { try { p.socket.send(message); } catch {} }
        }
      }
      return reply({ ok: true, rc: await this.rcTop() });
    }
    // balances live here, so a phone cannot simply write itself a richer one
    if (path === '/bank') return reply(await this.banking(key, m));
    if (path === '/ride') return reply(await this.riding(key, name, m));
    // the same checked name and PIN can also save that driver's car
    if (path === '/car') {
      if (CAR.test(m.car)) await this.state.storage.put('car:' + key, m.car);
      // the owner's three cars and where each is parked
      if (key === 'zach' && typeof m.fleet === 'string' && m.fleet.length < 2000) {
        let f = null;
        try { f = JSON.parse(m.fleet); } catch {}
        if (f && Array.isArray(f.cars) && f.cars.length >= 1 && f.cars.length <= 3 && f.cars[f.on] && f.cars.every((c) => CAR.test(c.car))) await this.state.storage.put('fleet:' + key, m.fleet);
      }
      // everyone else's cars, kept at the shop
      if (typeof m.cars === 'string' && m.cars.length < 600) {
        let f = null;
        try { f = JSON.parse(m.cars); } catch {}
        if (f && Array.isArray(f.cars) && f.cars.length >= 1 && f.cars.length <= 3 && f.cars[f.on] !== undefined && f.cars.every((c) => CAR.test(c))) await this.state.storage.put('cars:' + key, m.cars);
      }
      // where the owner's cars are, so everyone else can see them
      if (key === 'zach' && Array.isArray(m.out) && m.out.length >= 1 && m.out.length <= 3 && m.out.every((c) => Array.isArray(c) && c.length === 6 && CAR.test(c[0]) && c.slice(1).every((v) => Number.isFinite(v) && Math.abs(v) < 20000))) {
        await this.state.storage.put('out', m.out);
        const message = JSON.stringify({ out: m.out });
        for (const p of this.players.values()) { try { p.socket.send(message); } catch {} }
      }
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
    // the owner also gets the car that waits in his driveway while its driver is away
    const guest = key === 'zach' && (await this.state.storage.get('user:meg')) ? (await this.state.storage.get('car:meg')) || '0.0.0.1.0.0.0.0' : null;
    return reply({ ok: true, guest, bank: await this.bank(key), created: !saved, car: await this.state.storage.get('car:' + key), fleet: await this.state.storage.get('fleet:' + key), cars: await this.state.storage.get('cars:' + key), tows: await this.state.storage.get('tows:' + key), park: await this.state.storage.get('park:' + key) });
  }

  async rcTop() {
    return Object.values((await this.state.storage.get('rcLaps2')) || {}).sort((a, b) => a.ms - b.ms).slice(0, 5).map((l) => [l.name, l.ms]);
  }

  async bank(key) {
    const b = (await this.state.storage.get('bank:' + key)) || { bal: START, log: [] };
    // jobs done, for the progress app; the first time, count what the statement still shows
    b.rides ??= b.log.filter((l) => l.what.startsWith('Lewber:')).length;
    b.pizzas ??= b.log.filter((l) => l.what === 'Pizza delivery').length;
    return b;
  }

  // amount may be negative; a balance never goes below nothing
  async pay(key, amount, what) {
    const b = await this.bank(key), bal = cents(Math.max(b.bal + amount, 0)), moved = cents(bal - b.bal);
    if (moved) {
      b.bal = bal;
      if (what.startsWith('Lewber:')) b.rides++;
      if (what === 'Pizza delivery') b.pizzas++;
      // one line for a fill-up, however many times the button was squeezed
      const last = b.log[0];
      if (last && last.what === what && what === 'Gas' && Date.now() - last.at < 120000) { last.amt = cents(last.amt + moved); last.at = Date.now(); }
      else b.log.unshift({ at: Date.now(), what, amt: moved });
      b.log.length = Math.min(b.log.length, 50);
      await this.state.storage.put('bank:' + key, b);
    }
    return b;
  }

  async banking(key, m) {
    if (m.op === 'ticket') {
      this.ticketed ??= new Map();
      if (Date.now() - (this.ticketed.get(key) || 0) < 20000) return { ok: true, bank: await this.bank(key) };
      this.ticketed.set(key, Date.now());
      return { ok: true, bank: await this.pay(key, -5, 'Speeding ticket') };
    }
    if (m.op === 'fuel' && m.cost > 0 && m.cost <= TANK_PRICE) return { ok: true, bank: await this.pay(key, -cents(m.cost), 'Gas') };
    if (m.op === 'tow' && m.meters >= 0 && m.meters <= 5000) {
      this.towPaid ??= new Map();
      if (Date.now() - (this.towPaid.get(key) || 0) < 20000) return { ok: true, bank: await this.bank(key) };
      this.towPaid.set(key, Date.now());
      const amount = Math.round(8 + 3 * (m.meters / MILE));
      return { ok: true, paid: amount, bank: await this.pay(key, amount, 'Tow job') };
    }
    if (m.op === 'pizza' && m.meters >= 0 && m.meters <= 5000) {
      this.pizzaPaid ??= new Map();
      if (Date.now() - (this.pizzaPaid.get(key) || 0) < 20000) return { ok: true, bank: await this.bank(key) };
      this.pizzaPaid.set(key, Date.now());
      const amount = Math.round(4 + 2 * (m.meters / MILE));
      return { ok: true, paid: amount, bank: await this.pay(key, amount, 'Pizza delivery') };
    }
    return { ok: true, bank: await this.bank(key) };
  }

  // Lewber: a few people waiting at real places, the same ones for everybody
  newRider() {
    const busy = new Set(this.riders.flatMap((r) => [r.from[0]]));
    for (let n = 0; n < 60; n++) {
      const from = pickOne(this.places), to = pickOne(this.places);
      const meters = Math.hypot(from[1] - to[1], from[2] - to[2]);
      if (meters < 350 || (n < 40 && busy.has(from[0]))) continue;
      const taken = new Set(this.riders.map((r) => r.who)), miles = Math.round((meters / MILE) * 10) / 10;
      return { id: this.rideId++, who: pickOne(RIDER_NAMES.filter((w) => !taken.has(w))), from, to, miles, pay: Math.round(3 + 2 * miles), by: null, got: false };
    }
  }

  fillRiders() {
    let added = false;
    while (this.places.length >= 4 && this.riders.length < RIDERS) { const r = this.newRider(); if (!r) break; this.riders.push(r); added = true; }
    return added;
  }

  riderList() { return this.riders.map(({ id, who, from, to, miles, pay, by, byName, got }) => ({ id, who, from, to, miles, pay, by: byName || null, got })); }

  sayRiders() {
    this.state.storage.put('riders', this.riders);
    this.state.storage.put('rideId', this.rideId);
    const message = JSON.stringify({ riders: this.riderList() });
    for (const p of this.players.values()) { try { p.socket.send(message); } catch {} }
  }

  async riding(key, name, m) {
    // the game knows where its places are; it tells us once and we remember
    if (m.op === 'hello') {
      const ok = Array.isArray(m.places) && m.places.length >= 4 && m.places.length <= 60 &&
        m.places.every((p) => Array.isArray(p) && typeof p[0] === 'string' && p[0].length <= 32 && Number.isFinite(p[1]) && Number.isFinite(p[2]) && Math.abs(p[1]) < 20000 && Math.abs(p[2]) < 20000);
      if (ok && JSON.stringify(m.places) !== JSON.stringify(this.places)) { this.places = m.places; await this.state.storage.put('places', m.places); }
      if (this.fillRiders()) this.sayRiders();
      return { ok: true, riders: this.riderList() };
    }
    const r = this.riders.find((q) => q.id === m.id);
    if (!r) return { error: 'That rider is gone.', riders: this.riderList() };
    if (m.op === 'accept') {
      if (r.by && r.by !== key) return { error: r.byName + ' got there first.', riders: this.riderList() };
      if (this.riders.some((q) => q.by === key && q !== r)) return { error: 'Finish your ride first.', riders: this.riderList() };
      r.by = key; r.byName = name; r.at = Date.now();
    } else if (r.by !== key) return { error: 'That is not your rider.', riders: this.riderList() };
    else if (m.op === 'pickup') { r.got = true; r.at = Date.now(); }
    else if (m.op === 'cancel') { r.by = r.byName = null; r.got = false; }
    else if (m.op === 'done') {
      // nobody covers the ground that fast
      if (!r.got || Date.now() - r.at < (r.miles * MILE) / 120 * 1000) return { error: 'Not there yet.', riders: this.riderList() };
      this.riders.splice(this.riders.indexOf(r), 1);
      const bank = await this.pay(key, r.pay, 'Lewber: ' + r.who);
      this.fillRiders(); this.sayRiders();
      return { ok: true, paid: r.pay, bank, riders: this.riderList() };
    }
    this.sayRiders();
    return { ok: true, riders: this.riderList() };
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
          socket.send(JSON.stringify({ riders: this.riderList() }));
          if (this.race) socket.send(this.raceMessage());
          this.state.storage.get('out').then((out) => { if (out) try { socket.send(JSON.stringify({ out })); } catch {} });
          this.rcTop().then((rc) => { try { socket.send(JSON.stringify({ rc })); } catch {} });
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
      // RC races: one driver starts the countdown, others join before it runs out
      if (p && !Array.isArray(p) && typeof p.race === 'string') {
        const r = this.race;
        if (p.race === 'start' && !r && player.rc) this.raceSet({ phase: 'join', ends: now + RACE_JOIN, ids: [id], finish: [] });
        else if (p.race === 'join' && r?.phase === 'join' && player.rc && !r.ids.includes(id) && r.ids.length < 6) { r.ids.push(id); this.raceSay(); }
        else if (p.race === 'done' && r?.phase === 'run' && r.ids.includes(id) && !r.finish.some((f) => f[0] === id)
          && Number.isInteger(p.ms) && p.ms >= RACE_LAPS * 2500 && p.ms < 600000) {
          r.finish.push([id, player.name || 'Driver ' + id, p.ms]);
          r.finish.sort((a, b) => a[2] - b[2]);
          r.ends = Math.min(r.ends, now + 30000);      // stragglers get half a minute
          this.raceSay();
        }
        return;
      }
      // which RC car this driver is holding, and where it is
      if (p && !Array.isArray(p) && 'drv' in p) {
        const d = p.drv;
        player.rc = Array.isArray(d) && d.length === 4 && [0, 1, 2, 3, 4, 5].includes(d[0]) && d.every((n) => Number.isFinite(n) && Math.abs(n) < 100000) ? d : null;
        if (!player.rc) this.raceQuit(id);
        this.changed = true;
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

  raceMessage(extra) {
    const r = this.race;
    return JSON.stringify({ race: r ? { phase: r.phase, left: Math.max(r.ends - Date.now(), 0), ids: r.ids, laps: RACE_LAPS, finish: r.finish } : null, ...extra });
  }

  raceSay(extra) {
    const message = this.raceMessage(extra);
    for (const p of this.players.values()) { try { p.socket.send(message); } catch {} }
  }

  raceSet(race, extra) { this.race = race; this.raceSay(extra); }

  raceQuit(id) {
    const r = this.race;
    if (!r || !r.ids.includes(id)) return;
    r.ids = r.ids.filter((i) => i !== id);
    if (r.phase !== 'join' && !r.ids.length) this.raceSet(null); else this.raceSay();
  }

  raceTick(now) {
    const r = this.race;
    if (!r) return;
    const all = r.phase === 'run' && r.ids.every((id) => r.finish.some((f) => f[0] === id));
    if (now < r.ends && !all) return;
    if (r.phase === 'join') {
      // nobody in: anyone still holding a car is sent back to their own
      if (!r.ids.length) return this.raceSet(null, { out: true });
      this.raceSet({ phase: 'run', ends: now + RACE_GRID + 180000, ids: r.ids, finish: [] });
    } else if (r.phase === 'run') this.raceSet({ phase: 'done', ends: now + RACE_SHOW, ids: r.ids, finish: r.finish });
    // the next countdown starts by itself while there are still drivers
    else if ([...this.players.values()].some((p) => p.rc)) this.raceSet({ phase: 'join', ends: now + RACE_JOIN, ids: [], finish: [] });
    else this.raceSet(null);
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
    this.raceQuit(id);
    try { if (goodbye) p.socket.send(JSON.stringify(goodbye)); p.socket.close(1000, 'gone'); } catch {}
    this.changed = true;
    this.send();
    if (!this.players.size) { clearInterval(this.timer); this.timer = null; this.race = null; }
  }

  tick() {
    // phones that lock or close without saying goodbye go quiet; clear their cars away
    const now = Date.now();
    for (const [id, p] of this.players) if (now - p.seen > 12000) this.drop(id);
    this.raceTick(now);
    if (now - (this.dayAt || 0) > 5000) {
      this.dayAt = now; this.freshDay();
      const here = new Set([...this.players.values()].map((p) => p.name.toLowerCase()));
      let freed = false;
      for (const r of this.riders) {
        if (!r.by) continue;
        if (here.has(r.by)) r.seen = now;
        if (now - (r.seen || r.at) > 60000 || now - r.at > 900000) { r.by = r.byName = null; r.got = false; freed = true; }
      }
      if (freed) this.sayRiders();
    }
    this.send();
  }

  send() {
    if (!this.changed) return;
    this.changed = false;
    const cars = [];
    for (const [id, p] of this.players) if (p.pos) cars.push([id, ...p.pos, p.name, p.car, p.rc]);
    const message = JSON.stringify({ cars, count: this.players.size });
    for (const p of this.players.values()) { try { p.socket.send(message); } catch {} }
  }
}

export default {
  fetch(request, env) {
    const login = request.method === 'POST' && ['/login', '/car', '/users', '/clearchat', '/show', '/bank', '/ride', '/rc'].includes(new URL(request.url).pathname);
    if (!login && request.headers.get('Upgrade') !== 'websocket') return new Response('Cruise JeffCo server is running.');
    return env.ROOM.get(env.ROOM.idFromName('main')).fetch(request);
  },
};
