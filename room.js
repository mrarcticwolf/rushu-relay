'use strict';
/**
 * One room: who is in it, where everybody is, and what all of them share (sky, weather, broken crates, fights).
 *
 * The room, not a player, is the referee. A game only ever says what its own player does; the room checks it and tells
 * the others. Nobody's leaving ends the room: the player who has been there longest leads it (their sky and weather are
 * everybody's), and when they go the next one does. Who loses the connection keeps their place for a while and can
 * come back to it with the token they were given.
 */
const crypto = require('node:crypto');
const { Bucket, isNum, dist3, cleanText, cleanPoint, cleanNumbers, isPlain } = require('./checks');
const { Duel } = require('./duel');

const CHARS = ['goku', 'vegeta', 'sonic', 'shadow', 'link'];
const SAIYANS = ['goku', 'vegeta'];

/** A state: [clock ms, x, y, z, yaw, vx, vy, vz, flags, skid, wade, boost, ball] (scripts/net/net_mirror.gd, state). */
const S = { CLOCK: 0, X: 1, YAW: 4, VX: 5, FLAGS: 8, SIZE: 13 };
const F = { PLAYING: 1, GROUNDED: 2, FLYING: 4, SUPER: 8, SPACE: 16, JUMPED: 1024 };

/** Metres a second nobody can go beyond, with room to spare: on foot, in the air, in Space, in a fight (burst dash). */
const FASTEST = { foot: 150, air: 480, space: 780, duel: 520 };
const SAVED = 1.6;                 // seconds of that speed a player may have saved up (a stutter in the connection)
const WORLD_EDGE = 60000;
const AT_ONCE = 4;                 // with so many in a room every state goes on at once, with more they go together (tick)
const HEARTS = 20;                 // quarter hearts (Vitals.HEARTS * QUARTERS)

class Player {
  constructor(id, seat, info, now) {
    this.id = id;
    this.seat = seat;              // the lowest number that was free: their colour, and where next to the leader they appear
    this.token = crypto.randomBytes(16).toString('hex');
    this.info = info;
    this.ws = null;
    this.goneAt = now;
    this.s = null;                 // the last state that was accepted
    this.f = null;                 // the fight's part of it (stance, ki ...), while there is a fight
    this.r = null;                 // the computer opponent they are fighting
    this.fresh = false;
    this.flewAt = -1e9;
    this.track = [];               // [ms, x, y, z]: where they were in the last second, to judge hits fairly
    this.hearts = HEARTS;
    this.ms = -1;                  // ping
    this.duel = null;
    this.pulledAt = -1e9;
    this.astray = false;           // their game has them somewhere the room did not believe: they are still to be told
    this.newBudgets(now);
  }
  newBudgets(now) {
    this.way = new Bucket(FASTEST.air, FASTEST.air * SAVED, now);
    this.jumps = new Bucket(1, 8, now);
    this.chat = new Bucket(0.8, 5, now);
    this.asks = new Bucket(0.5, 4, now);
    this.names = new Bucket(0.5, 6, now);
    this.heals = new Bucket(1.6, 4, now);
    this.rests = new Bucket(0.4, 3, now);
    this.smashes = new Bucket(6, 12, now);
  }
  get here() { return this.ws !== null; }
  get playing() { return this.s !== null && (this.s[S.FLAGS] & F.PLAYING) !== 0; }
  get space() { return this.s !== null && (this.s[S.FLAGS] & F.SPACE) !== 0; }
  get pos() { return this.s === null ? null : this.s.slice(S.X, S.X + 3); }
  get saiyan() { return SAIYANS.includes(this.info.char); }
  /** How near was this player to `at` at any moment of the last `ms`? */
  nearest(at, now, ms) {
    let best = this.s === null ? Infinity : dist3(this.pos, at);
    for (const e of this.track) if (now - e[0] <= ms) best = Math.min(best, Math.hypot(e[1] - at[0], e[2] - at[1], e[3] - at[2]));
    return best;
  }
}

class Room {
  constructor(code, opts, now) {
    this.code = code;
    this.opts = opts;
    this.players = new Map();
    this.nextId = 1;
    this.leader = 0;
    this.world = null;             // {angle, rate, weather, at}
    this.crates = new Map();       // number -> {at: [x, y, z], since}
    this.duels = new Set();
    this.asks = new Map();         // "from>to" -> until when the challenge stands
    this.emptySince = now;
    this.crateCheck = now;
  }

  // ------------------------------------------------------------------ sending
  tell(p, msg) { if (p && p.ws) this.opts.send(p.ws, typeof msg === 'string' ? msg : JSON.stringify(msg)); }
  tellAll(msg, except = 0) {
    const text = JSON.stringify(msg);
    for (const p of this.players.values()) if (p.id !== except) this.tell(p, text);
  }
  roster() {
    const out = {};
    for (const p of this.players.values()) {
      out[p.id] = { name: p.info.name, char: p.info.char, seat: p.seat, on: p.here, hearts: p.hearts, duel: p.duel ? p.duel.id : 0 };
    }
    return out;
  }
  tellRoster() { this.tellAll({ t: 'roster', leader: this.leader, players: this.roster() }); }

  // ------------------------------------------------------------------ coming and going
  get size() { return this.players.size; }
  get anyoneHere() { for (const p of this.players.values()) if (p.here) return true; return false; }

  static cleanInfo(info) {
    const char = String(info?.char ?? '');
    return { name: cleanText(info?.name, 16) || 'Player', char: CHARS.includes(char) ? char : 'goku' };
  }

  /** A new player, or null when the room is full. Somebody who lost the connection makes way for them. */
  add(ws, info, now) {
    if (this.players.size >= this.opts.maxPlayers) {
      let longest = null;
      for (const p of this.players.values()) if (!p.here && (!longest || p.goneAt < longest.goneAt)) longest = p;
      if (!longest) return null;
      this.remove(longest, now, 'left');
    }
    let seat = 0;
    while ([...this.players.values()].some(q => q.seat === seat)) seat++;
    const p = new Player(this.nextId++, seat, Room.cleanInfo(info), now);
    this.players.set(p.id, p);
    this.attach(p, ws, now, false);
    return p;
  }

  /** Back into the place this token belongs to, or null when there is none any more. */
  resume(ws, token, info, now) {
    for (const p of this.players.values()) {
      if (typeof token === 'string' && token.length === p.token.length && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(p.token))) {
        if (p.ws) this.opts.drop(p.ws, 'This player connected again from somewhere else.');
        this.rename(p, info, now);
        this.attach(p, ws, now, true);
        return p;
      }
    }
    return null;
  }

  attach(p, ws, now, resumed) {
    p.ws = ws;
    p.goneAt = 0;
    p.newBudgets(now);
    p.settle = true;               // wherever they are now is taken as it is once
    this.pickLeader();
    // where to appear: next to the leader, or, in a game that was closed and is back, where they were
    const lead = this.players.get(this.leader);
    const spot = resumed ? p : lead !== p ? lead : null;
    const at = spot && spot.s && !spot.space ? [spot.s[S.X], spot.s[S.X + 1], spot.s[S.X + 2], spot.s[S.YAW]] : null;
    this.tell(p, {
      t: 'joined', id: p.id, code: this.code, token: p.token, resumed, leader: this.leader, players: this.roster(), at,
      hearts: p.hearts, world: this.worldNow(now), crates: [...this.crates.keys()], states: this.states(p.id),
    });
    this.tellRoster();
    if (p.duel) p.duel.back(p, now);
  }

  rename(p, info, now) {
    const next = Room.cleanInfo(info);
    if (p.duel && next.char !== p.info.char) p.duel.quit(p, now, 'changed character');
    p.info = next;
  }

  /** The connection is gone; the place is kept for a while. */
  lost(p, now) {
    if (!p.ws) return;
    p.ws = null;
    p.goneAt = now;
    if (p.duel) p.duel.away(p, now);
    this.pickLeader();
    if (!this.anyoneHere) this.emptySince = now;
    this.tellRoster();
  }

  remove(p, now, why) {
    if (!this.players.delete(p.id)) return;
    p.ws = null;
    if (p.duel) p.duel.quit(p, now, 'left');
    for (const k of [...this.asks.keys()]) if (k.startsWith(`${p.id}>`) || k.endsWith(`>${p.id}`)) this.asks.delete(k);
    this.pickLeader();
    if (!this.anyoneHere) this.emptySince = now;
    this.tellAll({ t: 'left', id: p.id, name: p.info.name, why });
    this.tellRoster();
  }

  pickLeader() {
    let first = 0;
    for (const p of this.players.values()) if (p.here && (first === 0 || p.id < first)) first = p.id;
    this.leader = first;
  }

  /** Nobody has been here for so long that nobody can come back: the room may go. */
  isOver(now) { return !this.anyoneHere && now - this.emptySince > this.opts.grace; }

  // ------------------------------------------------------------------ messages
  handle(p, m, now) {
    switch (m.t) {
      case 'state': return this.onState(p, m, now);
      case 'act':                                          // what the body plays and shows: only for the eye
        if (Array.isArray(m.a) && m.a.length <= 24 && isPlain(m.a)) this.tellAll({ t: 'act', id: p.id, a: m.a }, p.id);
        return;
      case 'info': {
        if (!p.names.take(1, now)) return;
        this.rename(p, m.info, now);
        return this.tellRoster();
      }
      case 'chat': {
        const text = cleanText(m.text, 80);
        if (text === '') return;
        if (!p.chat.take(1, now)) return this.tell(p, { t: 'note', text: 'Not so fast: that message was not sent.' });
        return this.tellAll({ t: 'chat', id: p.id, text }, p.id);
      }
      case 'ping': {
        if (isNum(m.ms) && m.ms >= 0) p.ms = Math.min(Math.round(m.ms), 9999);
        const ms = {};
        for (const q of this.players.values()) if (q.here && q.ms >= 0) ms[q.id] = q.ms;
        return this.tell(p, { t: 'pong', n: isNum(m.n) ? m.n : 0, ms });
      }
      case 'world': {
        const w = p.id === this.leader ? cleanNumbers(m.w, 3, 3, 1000) : null;
        if (!w) return;
        this.world = { angle: w[0], rate: Math.abs(w[1]) <= 1 ? w[1] : 0, weather: [0, 1, 2].includes(w[2]) ? w[2] : 0, at: now };
        return this.tellAll({ t: 'world', w: this.worldNow(now) }, p.id);
      }
      case 'hearts': return this.onHearts(p, m, now);
      case 'crate': return this.onCrate(p, m, now);
      case 'ask': return this.onAsk(p, Number(m.id), now);
      case 'answer': return this.onAnswer(p, Number(m.id), m.yes === true, now);
      default:
        if (p.duel) p.duel.handle(p, m, now);
    }
  }

  worldNow(now) {
    const w = this.world;
    return w ? [w.angle + w.rate * (now - w.at) / 1000, w.rate, w.weather] : null;
  }

  // ------------------------------------------------------------------ where everybody is
  /** The state if it has the right shape, else null. */
  static cleanState(v) {
    const s = cleanNumbers(v, S.SIZE, S.SIZE, 1e13);
    if (!s || !cleanPoint(s.slice(S.X, S.X + 3), WORLD_EDGE) || !cleanPoint(s.slice(S.VX, S.VX + 3), 5000)) return null;
    if (!Number.isInteger(s[S.FLAGS]) || s[S.FLAGS] < 0 || s[S.FLAGS] > 0xffffff || s[S.CLOCK] < 0) return null;
    return s;
  }

  onState(p, m, now) {
    const s = Room.cleanState(m.s);
    if (!s) return;
    const flags = s[S.FLAGS];
    const old = p.s;
    if (old && !p.settle && s[S.CLOCK] <= old[S.CLOCK]) return;          // late: something newer is here already
    if (flags & F.FLYING) p.flewAt = now;
    const space = (flags & F.SPACE) !== 0;
    const cap = p.duel ? FASTEST.duel : space ? FASTEST.space : now - p.flewAt < 4000 ? FASTEST.air : FASTEST.foot;
    p.way.fill(now);
    p.way.rate = cap;
    p.way.burst = cap * SAVED;
    if (old && !p.settle && (old[S.FLAGS] & F.PLAYING) && (flags & F.PLAYING)) {
      const jump = (flags & F.JUMPED) !== 0 || space !== p.space;        // put somewhere else by the game: woken up, gone to a friend ...
      if (jump) {
        if ((p.duel && p.duel.running && p.duel.started) || !p.jumps.take(1, now)) return this.pull(p, now);
        p.way.left = p.way.burst;
      } else if (!p.way.take(dist3(p.pos, s.slice(S.X, S.X + 3)), now)) return this.pull(p, now);
    }
    p.settle = false;
    p.astray = false;
    p.s = s;
    if (p.duel) p.duel.side(p).fill(now);                                // (what he did until now: charging or not)
    p.f = cleanNumbers(m.f, 1, 32, 1e6);
    p.r = Array.isArray(m.r) && Room.cleanState(m.r) ? m.r : null;
    this.spread(p);
    p.track.push([now, s[S.X], s[S.X + 1], s[S.X + 2]]);
    while (p.track.length && now - p.track[0][0] > 1200) p.track.shift();
  }

  /** The new state to the others: at once in a small room, and always to the one he fights. */
  spread(p) {
    const few = this.players.size <= AT_ONCE;
    p.fresh = !few;
    if (!few && !p.duel) return;
    const text = JSON.stringify({ t: 'snap', p: [Room.entry(p)] });
    for (const q of this.players.values()) if (q !== p && q.ws && (few || q.duel === p.duel) && !this.opts.busy(q.ws)) this.opts.send(q.ws, text);
  }

  /** That was too far for the time it took: back to where the room last saw them (said at most five times a second). */
  pull(p, now) {
    p.astray = true;
    if (now - p.pulledAt < 200) return;
    p.astray = false;
    p.pulledAt = now;
    this.tell(p, { t: 'pull', p: p.pos, y: p.s[S.YAW] });
  }

  static entry(p) {
    const e = [p.id, p.s];
    if (p.f || p.r) e.push(p.f);
    if (p.r) e.push(p.r);
    return e;
  }
  states(except) {
    return [...this.players.values()].filter(p => p.s && p.id !== except).map(Room.entry);
  }

  // ------------------------------------------------------------------ hearts, crates
  /** Quarter hearts after a fall, lightning ... They only come back slowly, or all at once on waking up. */
  onHearts(p, m, now) {
    if (!Number.isInteger(m.n) || m.n < 0 || m.n > HEARTS || m.n === p.hearts) return;
    const why = cleanText(m.why, 16);
    if (m.n > p.hearts) {
      const all = m.n === HEARTS && p.rests.take(1, now);
      if (!all && (p.hearts === 0 || !p.heals.take(m.n - p.hearts, now))) return this.tell(p, { t: 'hearts', id: p.id, n: p.hearts, why: 'room' });
    }
    p.hearts = m.n;
    this.tellAll({ t: 'hearts', id: p.id, n: p.hearts, why }, p.id);
  }

  onCrate(p, m, now) {
    const at = cleanPoint(m.p, WORLD_EDGE);
    if (!at || !Number.isInteger(m.i) || m.i < 0 || m.i >= 400 || this.crates.has(m.i)) return;
    if (!p.playing || !p.smashes.take(1, now) || p.nearest(at, now, 600) > 14) return this.tell(p, { t: 'crate', i: m.i, on: true });
    this.crates.set(m.i, { at, since: now });
    this.tellAll({ t: 'crate', i: m.i, on: false, id: p.id, v: cleanPoint(m.v, 1000) || [0, 0, 0] }, p.id);
  }

  // ------------------------------------------------------------------ fights between two players
  onAsk(p, id, now) {
    const q = this.players.get(id);
    if (!q || q === p || !q.here || !p.asks.take(1, now)) return;
    const no = Duel.whyNot(p, q);
    if (no) return this.tell(p, { t: 'note', text: no });
    if ((this.asks.get(`${q.id}>${p.id}`) || 0) > now) return this.startDuel(q, p, now);      // both want it
    this.asks.set(`${p.id}>${q.id}`, now + this.opts.askTime);
    this.tell(q, { t: 'asked', id: p.id, ms: this.opts.askTime });
    this.tell(p, { t: 'asking', id: q.id, ms: this.opts.askTime });
  }
  onAnswer(p, id, yes, now) {
    const q = this.players.get(id);
    const key = `${id}>${p.id}`;
    const stands = (this.asks.get(key) || 0) > now;
    this.asks.delete(key);
    if (!q || !stands) return yes ? this.tell(p, { t: 'note', text: 'That challenge is over.' }) : undefined;
    if (!yes) return this.tell(q, { t: 'declined', id: p.id });
    const no = Duel.whyNot(q, p);
    if (no) { this.tell(p, { t: 'note', text: no }); return this.tell(q, { t: 'declined', id: p.id }); }
    this.startDuel(q, p, now);
  }
  startDuel(a, b, now) {
    for (const k of [...this.asks.keys()]) {
      const ids = k.split('>').map(Number);
      if (ids.includes(a.id) || ids.includes(b.id)) this.asks.delete(k);
    }
    this.duels.add(new Duel(this, a, b, now));
    this.tellRoster();
  }

  // ------------------------------------------------------------------ the clock
  tick(now) {
    const fresh = [];
    for (const p of this.players.values()) {
      if (p.fresh) { p.fresh = false; fresh.push(Room.entry(p)); }
      if (p.astray) this.pull(p, now);
    }
    if (fresh.length) {
      const text = JSON.stringify({ t: 'snap', p: fresh });
      const alone = fresh.length === 1 ? fresh[0][0] : 0;                // (nobody needs to hear where they are themselves)
      for (const p of this.players.values()) if (p.ws && p.id !== alone && !this.opts.busy(p.ws)) this.opts.send(p.ws, text);
    }
    for (const d of this.duels) d.tick(now);
    if (now - this.crateCheck >= 500) {
      this.crateCheck = now;
      for (const [i, c] of this.crates) {
        if (now - c.since < this.opts.crateBack) continue;
        if ([...this.players.values()].some(p => p.here && p.playing && dist3(p.pos, c.at) < 26)) continue;
        this.crates.delete(i);
        this.tellAll({ t: 'crate', i, on: true });
      }
      for (const [k, until] of this.asks) if (until <= now) this.asks.delete(k);
      for (const p of [...this.players.values()]) if (!p.here && now - p.goneAt > this.opts.grace) this.remove(p, now, 'lost');
    }
  }
}

module.exports = { Room, Player, S, F, HEARTS, CHARS };
