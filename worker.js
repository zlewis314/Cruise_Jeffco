// Cruise JeffCo multiplayer: one shared room that relays where every car is
const MAX_PLAYERS = 100;

// keep public name tags short and free of the obvious slurs and swearing
const BLOCKED = /(fuck|shit|bitch|cunt|nigg|fag|retard|whore|slut|dick|cock|pussy|rape|nazi|hitler)/i;
function cleanName(n) {
  n = n.replace(/[^\p{L}\p{N} _.'-]/gu, '').trim().slice(0, 16);
  return BLOCKED.test(n.replace(/[\s_.'-]/g, '')) ? '' : n;
}

export class Room {
  constructor() { this.players = new Map(); this.nextId = 1; this.changed = false; this.timer = null; }

  fetch(request) {
    const [client, socket] = Object.values(new WebSocketPair());
    socket.accept();
    if (this.players.size >= MAX_PLAYERS) {
      socket.send(JSON.stringify({ full: true }));
      socket.close(1013, 'full');
      return new Response(null, { status: 101, webSocket: client });
    }
    const id = this.nextId++;
    const player = { socket, pos: null, last: 0, name: '' };
    this.players.set(id, player);
    socket.send(JSON.stringify({ you: id }));
    this.changed = true;

    socket.addEventListener('message', (e) => {
      const now = Date.now();
      if (typeof e.data !== 'string' || e.data.length > 100) return;
      let p;
      try { p = JSON.parse(e.data); } catch { return; }
      if (p && !Array.isArray(p) && typeof p.name === 'string') {
        if (!player.name) { player.name = cleanName(p.name); this.changed = true; }   // set once per visit
        return;
      }
      if (now - player.last < 60) return;
      if (!Array.isArray(p) || p.length !== 4 || !p.every((n) => Number.isFinite(n) && Math.abs(n) < 100000)) return;
      player.pos = p; player.last = now; this.changed = true;
    });
    const leave = () => {
      if (!this.players.delete(id)) return;
      this.changed = true;
      this.send();
      if (!this.players.size) { clearInterval(this.timer); this.timer = null; }
    };
    socket.addEventListener('close', leave);
    socket.addEventListener('error', leave);
    this.timer ??= setInterval(() => this.send(), 125);
    return new Response(null, { status: 101, webSocket: client });
  }

  send() {
    if (!this.changed) return;
    this.changed = false;
    const cars = [];
    for (const [id, p] of this.players) if (p.pos) cars.push([id, ...p.pos, p.name]);
    const message = JSON.stringify({ cars, count: this.players.size });
    for (const p of this.players.values()) { try { p.socket.send(message); } catch {} }
  }
}

export default {
  fetch(request, env) {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Cruise JeffCo server is running.');
    return env.ROOM.get(env.ROOM.idFromName('main')).fetch(request);
  },
};
