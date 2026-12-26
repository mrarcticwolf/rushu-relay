'use strict';
/**
 * A fight between two players (Goku or Vegeta), and its referee.
 *
 * Each game moves only its own fighter. A blow goes like this:
 *   1. the attacker's game says "this blow has reached him" (hit)
 *   2. the room checks it: known and paid for, not too soon after the last one, near enough, not stronger than it can be
 *   3. the other game says what its fighter did about it (def: hit, guard, vanish, dodge ...)
 *   4. the room checks that too, takes the damage off the health it keeps itself, and tells everybody (res)
 * Who does not answer in time is hit. Health, the clock, a knock-out and the winner are the room's alone.
 *
 * What a blow can do comes from rules.json, which the game itself writes from its own tables (tools/export_rules.gd).
 */
const { Bucket, clamp, dist3, isNum, cleanText } = require('./checks');
const rules = require('./rules.json');

const READY = 1600;                // ms: "ready" before "fight!"
const AWAY = 12000;                // ms a fight waits for somebody whose connection broke
const REMATCH = 60000;             // ms after the end in which both can ask for another round
const NEAR_SLACK = 9;              // metres: both have moved on since the attacker saw what he saw
const SEEN = 700;                  // ms back the other one's places count
const SOON = 0.75;                 // a blow may come this much sooner than the table says (frames, a stuttering connection)
const PUSH = 0.62;                 // two beams: how fast the meeting point moves (Battle._struggle_step)
const PUSH_TIME = 2800;

const RESULTS = ['hit', 'armor', 'guard', 'crush', 'just', 'vanish', 'parry', 'swat', 'dodge', 'miss', 'clash'];
const HURTS = ['hit', 'armor', 'crush'];

/** Seconds the blows before this one in a chain take. They may have missed, and the room is not told of a miss. */
function lead(kind, id) {
  const before = (rules.blows[kind][id].after || [])[0];
  return before ? rules.blows[kind][before].every + lead(kind, before) : 0;
}

/** What the room keeps about one of the two. */
class Side {
  constructor(p, now) {
    this.p = p;
    this.kind = p.info.char === 'vegeta' ? 'vegeta' : 'goku';
    this.hp = rules.hp;
    this.ki = rules.ki_start;      // never less than what he can have: an upper bound
    this.kiAt = now;
    this.sp = rules.sp_start;
    this.spAt = now;
    this.ssj = this.kind === 'goku' && p.s !== null && (p.s[8] & 8) !== 0;
    this.maxUntil = 0;             // MAX POWER
    this.buffUntil = 0;
    this.lastHit = -1e9;
    this.lastId = '';
    this.strong = new Bucket(2600, 5500, now);     // damage a second his fists can do
    this.volley = null;
    this.seen = 0;                 // the number of the last blow he claimed
    this.paid = new Map();         // move id -> {until, ticks}
    this.evades = new Bucket(2, 8, now);
    this.guard = 1;                // never less than what is left of it
    this.guardAt = now;
    this.awayAt = 0;
    this.again = false;
    this.mash = 0.45;
    this.presses = new Bucket(15, 6, now);
  }
  get stance() { return this.p.f ? this.p.f[0] : 0; }
  mult(now) {
    return rules.style[this.kind] * (this.ssj ? 1.2 : 1) * (now < this.maxUntil + 1200 ? 1.2 : 1) * (now < this.buffUntil + 1200 ? 1.25 : 1);
  }
  /** Ki and skill points as they can be at most by now. */
  fill(now) {
    const dt = Math.max(0, now - this.kiAt) / 1000;
    this.kiAt = now;
    this.ki = Math.min(rules.ki, this.ki + dt * (this.stance === rules.states.CHARGE || now < this.maxUntil ? rules.ki_rate : 0.1));
    while (now - this.spAt >= rules.sp_every * 1000) { this.spAt += rules.sp_every * 1000; this.sp = Math.min(rules.sp, this.sp + 1); }
  }
}

class Duel {
  constructor(room, a, b, now) {
    this.room = room;
    this.id = Duel.next++;
    this.a = new Side(a, now);
    this.b = new Side(b, now);
    a.duel = this;
    b.duel = this;
    this.over = false;
    this.pending = new Map();      // "attacker:number" -> the blow that waits for its answer
    this.push = null;              // two beams against each other
    this.begin(now);
  }

  /** Why these two cannot fight now, or ''. */
  static whyNot(a, b) {
    if (!a.saiyan) return 'Only Goku and Vegeta can fight. Choose one of them in the main menu.';
    if (!b.saiyan) return `${b.info.name} is not playing Goku or Vegeta.`;
    if (a.duel && a.duel.running || b.duel && b.duel.running) return `${(b.duel ? b : a).info.name} is in a fight already.`;
    if (!a.playing || !b.playing) return `${(a.playing ? b : a).info.name} is not in the world right now.`;
    if (a.space || b.space) return 'Fights are on the island, not in Space.';
    if (a.hearts === 0 || b.hearts === 0) return 'Not now.';
    return '';
  }

  get running() { return !this.over; }
  get sides() { return [this.a, this.b]; }
  side(p) { return this.a.p === p ? this.a : this.b; }
  other(s) { return s === this.a ? this.b : this.a; }
  tell(msg) { for (const s of this.sides) this.room.tell(s.p, msg); }

  // ------------------------------------------------------------------ the round
  begin(now) {
    this.startAt = now + READY;
    this.started = false;
    this.secs = this.room.opts.round || rules.round;
    this.endAt = this.startAt + this.secs * 1000;
    this.pausedAt = 0;
    // face to face, START_GAP apart, in the middle between them (their games put them on the ground there or above it)
    const pa = this.a.p.pos, pb = this.b.p.pos;
    const mid = [(pa[0] + pb[0]) / 2, Math.max(pa[1], pb[1]), (pa[2] + pb[2]) / 2];
    let dx = pb[0] - pa[0], dz = pb[2] - pa[2];
    const l = Math.hypot(dx, dz);
    if (l < 0.5) { dx = 1; dz = 0; } else { dx /= l; dz /= l; }
    const far = l > 120;                                         // a long way apart: at the place of the one who was asked
    const c = far ? pb : mid;
    const h = rules.gap / 2;
    const at = { [this.a.p.id]: [c[0] - dx * h, c[1], c[2] - dz * h], [this.b.p.id]: [c[0] + dx * h, c[1], c[2] + dz * h] };
    for (const s of this.sides) { s.p.settle = true; s.p.f = null; }
    this.room.tellAll({ t: 'duel', id: this.id, a: this.a.p.id, b: this.b.p.id, at, ready: READY, secs: this.secs, hp: rules.hp });
  }

  finish(win, by, now) {
    if (this.over) return;
    this.over = true;
    this.push = null;
    this.pending.clear();
    this.overAt = now;
    this.room.tellAll({ t: 'over', id: this.id, win: win ? win.p.id : 0, by, hp: this.health() });
  }
  health() { return { [this.a.p.id]: Math.round(this.a.hp * 10) / 10, [this.b.p.id]: Math.round(this.b.hp * 10) / 10 }; }

  /** The two go their ways. */
  close() {
    if (!this.room.duels.delete(this)) return;
    for (const s of this.sides) if (s.p.duel === this) s.p.duel = null;
    this.room.tellAll({ t: 'duel_end', id: this.id, a: this.a.p.id, b: this.b.p.id });
    this.room.tellRoster();
  }

  /** One of them gives up, leaves or is gone for good: the other one has won. */
  quit(p, now, by) {
    const s = this.side(p);
    if (!this.over) this.finish(this.other(s), by, now);
    this.close();
  }
  away(p, now) {
    this.side(p).awayAt = now;
    if (this.over) return;
    if (!this.pausedAt) this.pausedAt = now;
    this.tell({ t: 'wait', id: p.id, ms: AWAY });
  }
  back(p, now) {
    const s = this.side(p);
    s.awayAt = 0;
    this.room.tell(p, { t: 'duel', id: this.id, a: this.a.p.id, b: this.b.p.id, at: null, ready: 0, resumed: true, over: this.over,
      secs: Math.max(0, (this.endAt - (this.pausedAt || now)) / 1000), hp: rules.hp, now: this.health(), sp: Math.floor(s.sp), ki: s.ki });
    if (this.pausedAt && this.sides.every(q => q.awayAt === 0)) {
      const gone = now - this.pausedAt;
      this.pausedAt = 0;
      this.startAt += gone;
      this.endAt += gone;
      for (const q of this.sides) { q.spAt += gone; q.kiAt = now; }
      this.pending.clear();
      this.tell({ t: 'go', id: this.id, secs: Math.max(0, (this.endAt - now) / 1000) });
    }
  }
  tick(now) {
    if (this.over) {
      if (now - this.overAt > REMATCH) this.close();
      return;
    }
    if (this.pausedAt) {
      const gone = this.sides.find(s => s.awayAt && now - s.awayAt > AWAY);
      if (gone) this.quit(gone.p, now, 'lost');
      return;
    }
    if (!this.started && now >= this.startAt) {
      this.started = true;
      for (const s of this.sides) { s.kiAt = now; s.spAt = now; }
      this.tell({ t: 'go', id: this.id, secs: this.secs });
    }
    for (const [key, h] of this.pending) if (now >= h.until) { this.pending.delete(key); this.land(h, 'hit', h.d * 0.8, now); if (this.over) return; }
    if (this.push) this.pushOn(now);
    if (now >= this.endAt) {
      const a = Math.round(this.a.hp), b = Math.round(this.b.hp);
      this.finish(a === b ? null : a > b ? this.a : this.b, 'time', now);
    }
  }

  // ------------------------------------------------------------------ what the two games say
  handle(p, m, now) {
    const s = this.side(p);
    switch (m.t) {
      case 'quit': return this.quit(p, now, 'gave up');
      case 'again':
        if (!this.over) return;
        s.again = true;
        if (!this.other(s).again) return this.room.tell(this.other(s).p, { t: 'again', id: p.id });
        this.close();
        if (Duel.whyNot(this.a.p, this.b.p) === '') this.room.startDuel(this.a.p, this.b.p, now);
        return;
    }
    if (this.over || !this.started || this.pausedAt) return;
    switch (m.t) {
      case 'use': return this.onUse(s, String(m.m), now);
      case 'hit': return this.onHit(s, m, now);
      case 'def': return this.onDef(s, m, now);
      case 'clash': return this.onClash(now);
      case 'mash':
        if (this.push && s.presses.take(1, now)) s.mash = Math.min(1, s.mash + 0.16);
    }
  }

  /** A move is paid for as it starts: ki bars, skill points, MAX POWER. */
  onUse(s, id, now) {
    const c = rules.moves[id];
    if (!c || (c.who && c.who !== s.kind)) return;
    s.fill(now);
    if (s.ki < (c.needs_ki || c.ki) - 0.35 || s.sp < (c.needs_sp || c.sp) || (c.max && now > s.maxUntil + 1500)) return this.room.tell(s.p, { t: 'refused', m: id });
    s.ki = Math.max(0, s.ki - c.ki) + (c.gives || 0);
    s.sp -= c.sp;
    if (id === 'ssj' || id === 'base') s.ssj = id === 'ssj';
    if (id === 'max' || id === 'overcharge') { s.maxUntil = now + rules.max_time * 1000; s.ki = rules.ki; s.guard = 1; }
    else if (c.max) s.maxUntil = 0;
    if (id === 'focus' || id === 'surge') s.buffUntil = now + 12000;
    s.ki = Math.min(rules.ki, s.ki);
    s.paid.set(id, { until: now + 9000, n: {}, dealt: 0 });
    if (id === 'overcharge') s.paid.set('max', { until: now + 9000, n: {}, dealt: 0 });      // (he bursts out with it all the same)
  }

  // ------------------------------------------------------------------ a blow
  onHit(s, m, now) {
    const no = why => { this.room.tell(s.p, { t: 'res', n: m.n, a: s.p.id, v: this.other(s).p.id, r: 'miss', d: 0, hp: Math.round(this.other(s).hp), why }); };
    if (!Number.isInteger(m.n) || m.n <= s.seen) return;
    s.seen = m.n;
    const o = this.other(s);
    const id = String(m.m);
    const b = rules.blows[s.kind][id];
    if (!b) return no('unknown');
    if (this.pending.size >= 24) return no('busy');
    s.fill(now);
    // paid for: a super, an ultimate, a skill; ki blasts and throws are paid one by one
    const paid = b.use ? s.paid.get(b.use) : null;
    if (b.use && (!paid || now > paid.until || paid.lost || (paid.slipped && b.kind === 'tick'))) return no('not paid');
    const k = b.dmg2 ? clamp(isNum(m.k) ? m.k : 0, 0, 1) : 0;                // how far it was charged
    const free = now < s.maxUntil + 1200;                                    // (MAX POWER: ki blasts cost nothing)
    if (b.ki && !(free && b.kind === 'blast') && s.ki < b.ki - 0.35) return no('no ki');
    // not sooner than his body can do it, nor the same blow twice in a breath
    const body = !['blast', 'beam', 'tick', 'burst'].includes(b.kind);       // (what flies lands when it lands)
    if (body && now - s.lastHit < (b.every + k * (b.charge || 0)) * 1000 * SOON) return no('too soon');
    if (body && id === s.lastId && b.kind === 'melee' && now - s.lastHit < 280) return no('again');
    const alone = b.kind === 'melee' && now - s.lastHit >= (b.every + lead(s.kind, id)) * 1000 * SOON;      // (time enough to have struck the air before it)
    if (b.after && !b.after.includes(s.lastId) && !alone) return no('out of turn');
    if (b.rate) {
      if (!s.volley) s.volley = new Bucket(b.rate * 1.3, 6, now);
      if (!s.volley.take(1, now)) return no('too many');
    }
    if (paid && b.ticks && (paid.n[id] = (paid.n[id] || 0) + 1) > b.ticks) return no('used up');
    // near enough, at some moment of the last while
    if (!s.p.pos || o.p.nearest(s.p.pos, now, SEEN) > b.reach + NEAR_SLACK) return no('too far');
    const ex = clamp(Number.isInteger(m.e) ? m.e : 0, 0, 12);                 // a vanishing blow: which answer in a row it is
    const won = paid && paid.won ? 1.2 : 1;                                   // the beam that won the struggle
    const base = b.dmg2 ? b.dmg + (b.dmg2 - b.dmg) * k : b.dmg;
    const mult = s.mult(now) * won;
    let most = base * mult * (ex > 1 ? 1 + rules.answer_dmg * (ex - 1) : 1) + 1;
    if (b.most) most = Math.min(most, Math.max(0, b.most * mult + 5 - (paid.dealt || 0)));
    const d = clamp(isNum(m.d) ? m.d : 0, 0, most);
    if (b.kind === 'melee' && !b.use && !s.strong.take(d, now)) return no('too much');
    if (b.ki && !(free && b.kind === 'blast')) s.ki = Math.max(0, s.ki - b.ki);
    if (b.most) paid.dealt = (paid.dealt || 0) + d;
    if (body) { s.lastHit = now; s.lastId = id; }
    const h = {
      s, o, paid, n: m.n, id, kind: b.kind, small: b.small === true, ex, d,
      heavy: m.h === true, breaks: m.b === true,
      until: now + this.room.opts.answerTime + Math.min(Math.max(o.p.ms, 0), 400),
    };
    const v = Array.isArray(m.v) && m.v.length === 3 && m.v.every(isNum) ? m.v.map(c => clamp(c, -110, 110)) : [0, 0, 0];
    this.pending.set(`${s.p.id}:${h.n}`, h);
    this.room.tell(o.p, {
      t: 'hit', id: s.p.id, n: h.n, m: id, d: h.d, h: h.heavy, b: h.breaks, v, e: ex,
      r: cleanText(m.r, 12), u: isNum(m.u) ? clamp(m.u, 0, 1.5) : 0, w: isNum(m.w) ? clamp(m.w, 0, 1) : 0, x: Array.isArray(m.x) && m.x.length <= 8 && m.x.every(isNum) ? m.x : [],
    });
  }

  /** What the one struck did about it. */
  onDef(o, m, now) {
    const s = this.other(o);
    const key = `${s.p.id}:${m.n}`;
    const h = this.pending.get(key);
    if (!h || !RESULTS.includes(m.r)) return;
    this.pending.delete(key);
    let r = m.r;
    let d = isNum(m.d) ? Math.max(0, m.d) : 0;
    if (r === 'guard') {
      // it covers a share, wears out, and grab, throw and held blows go through it
      o.guard = Math.min(1, o.guard + Math.max(0, now - o.guardAt - 1000) / 1000 * rules.guard_refill);
      o.guardAt = now;
      o.guard -= h.small ? 0.03 : h.kind === 'tick' ? 0.035 : 0.07;
      if (['grab', 'throw', 'held'].includes(h.kind) || h.breaks || o.guard < -0.25) r = 'hit';
      else d = clamp(d, h.d * rules.guard_take * 0.98, h.d);
    } else if (!HURTS.includes(r)) {
      // nothing got through: that can be done now and then, not every time; and who vanishes pays for it
      const cost = isNum(m.c) ? clamp(m.c, 0, rules.ki) : 0;
      const sense = o.paid.get('sense');
      const free = now < o.maxUntil + 1200 || (sense && now < sense.until);
      o.fill(now);
      if (h.kind === 'held' || h.kind === 'tick' || !o.evades.take(h.small ? 0.2 : 1, now)
        || (r === 'vanish' && !free && (cost < 0.19 || o.ki < cost - 0.35))) r = 'hit';
      else { d = 0; o.ki = Math.max(0, o.ki - cost); }
    }
    if (HURTS.includes(r)) d = clamp(d, h.d * 0.35, h.d);        // (long combos and a body in the air take less)
    if (h.kind === 'beam') h.paid.slipped = ['vanish', 'miss', 'parry'].includes(r);          // he is not in it: it cannot burn him
    this.land(h, r, d, now);
  }

  land(h, r, d, now) {
    const { s, o } = h;
    if (h.kind === 'held' || r === 'armor' || r === 'guard' || r === 'crush') o.hp = Math.max(1, o.hp - d);      // (these alone never end it)
    else o.hp = Math.max(0, o.hp - d);
    s.ki = Math.min(rules.ki, s.ki + (d > 0 ? 0.25 : 0));
    o.ki = Math.min(rules.ki, o.ki + d / 2500 + 0.05);
    this.room.tellAll({ t: 'res', n: h.n, a: s.p.id, v: o.p.id, m: h.id, r, d: Math.round(d * 10) / 10, hp: Math.round(o.hp * 10) / 10, h: h.heavy });
    if (o.hp <= 0) this.finish(s, 'ko', now);
  }

  // ------------------------------------------------------------------ two beams against each other
  onClash(now) {
    if (this.push) return;
    const beams = this.sides.map(s => {
      for (const [id, paid] of s.paid) if (rules.moves[id].beam && now < paid.until && !paid.lost && !paid.won) return { id, paid };
      return null;
    });
    if (!beams[0] || !beams[1]) return;
    this.push = {
      x: 0.5, at: now, from: now, toldAt: 0, beams,
      edge: clamp(Math.log(rules.moves[beams[0].id].beam * this.a.mult(now) / (rules.moves[beams[1].id].beam * this.b.mult(now))) * 0.25, -0.2, 0.2),
    };
    for (const s of this.sides) s.mash = 0.45;
    this.tell({ t: 'clash', x: 0.5 });
  }
  pushOn(now) {
    const c = this.push;
    const dt = Math.min(0.1, (now - c.at) / 1000);
    c.at = now;
    for (const s of this.sides) s.mash *= Math.exp(-1.35 * dt);
    c.x = clamp(c.x + (this.a.mash - this.b.mash + c.edge) * PUSH * dt, 0, 1);
    if (c.x > 0.06 && c.x < 0.94 && now - c.from < PUSH_TIME) {
      if (now - c.toldAt >= 60) { c.toldAt = now; this.tell({ t: 'push', x: Math.round(c.x * 1000) / 1000 }); }
      return;
    }
    const win = c.x >= 0.5 ? 0 : 1;
    c.beams[win].paid.won = true;
    c.beams[win].paid.until = now + 6000;
    c.beams[win].paid.n = {};
    c.beams[1 - win].paid.lost = true;
    this.push = null;
    this.tell({ t: 'pushed', win: this.sides[win].p.id });
  }
}
Duel.next = 1;

module.exports = { Duel, READY, AWAY };
