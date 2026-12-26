'use strict';
/**
 * Tests of the room server: npm test. Each part starts a server of its own on a free port, joins it with real
 * connections and says PASS or FAIL. Cheating is tried here too: what an honest game never sends must not get through.
 */
const { WebSocket } = require('ws');
const { start, PROTOCOL } = require('./server');
const rules = require('./rules.json');

const sleep = ms => new Promise(r => setTimeout(r, ms));
let fails = 0, passes = 0;
function check(ok, what) { if (ok) passes++; else fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`); return ok; }

const PLAYING = 1, FLYING = 4, SUPER = 8, JUMPED = 1024;

/** A player without a game. */
class Bot {
  constructor(server, name = 'Bot', char = 'goku') { this.url = `ws://127.0.0.1:${server.port}`; this.info = { name, char }; this.got = []; this.waits = []; this.clock = 1; this.n = 0; this.pos = [0, 10, 0]; }
  async open() {
    this.got = [];
    this.closed = false;
    this.ws = new WebSocket(this.url);
    this.ws.on('message', raw => {
      const m = JSON.parse(raw.toString());
      this.got.push(m);
      this.waits = this.waits.filter(w => { if (w.t === m.t && w.test(m)) { clearTimeout(w.timer); w.ok(m); return false; } return true; });
    });
    this.ws.on('close', code => { this.closed = true; this.code_ = code; });
    this.ws.on('error', () => {});
    await new Promise((ok, no) => { this.ws.once('open', ok); this.ws.once('error', no); });
    return this;
  }
  send(m) { if (this.ws.readyState === WebSocket.OPEN) this.ws.send(typeof m === 'string' ? m : JSON.stringify(m)); }
  /** The next message of this kind (from now on), or null after `ms`. */
  next(t, test = () => true, ms = 1500) {
    return new Promise(ok => {
      const w = { t, test, ok };
      w.timer = setTimeout(() => { this.waits = this.waits.filter(x => x !== w); ok(null); }, ms);
      this.waits.push(w);
    });
  }
  async hello(m) {
    await this.open();
    const answer = Promise.race([this.next('joined'), this.next('error')]);
    this.send({ protocol: PROTOCOL, info: this.info, ...m });
    const a = await answer;
    if (a && a.t === 'joined') { this.id = a.id; this.code = a.code; this.token = a.token; }
    return a;
  }
  create() { return this.hello({ t: 'create' }); }
  join(code) { return this.hello({ t: 'join', code }); }
  resume() { return this.hello({ t: 'resume', code: this.code, token: this.token }); }
  state(pos = this.pos, flags = PLAYING | FLYING, f = null) {
    this.pos = pos;
    this.clock += 33;
    this.send({ t: 'state', s: [this.clock, ...pos, 0, 0, 0, 0, flags, 0, 0, 0, 0], ...(f ? { f } : {}) });
  }
  seen(t, test = () => true) { return this.got.filter(m => m.t === t && test(m)); }
  hit(m, d, more = {}) { this.send({ t: 'hit', n: ++this.n, m, d, ...more }); return this.n; }
  close() { this.ws.close(); }
}
const where = (bot, id) => { let at = null; for (const m of bot.got) if (m.t === 'snap') for (const e of m.p) if (e[0] === id) at = e[1]; return at; };

async function withServer(name, options, run) {
  console.log(`---- ${name}`);
  const server = await start({ port: 0, host: '127.0.0.1', ...options });
  const bots = [];
  const bot = (n, c) => { const b = new Bot(server, n, c); bots.push(b); return b; };
  try { await run(bot, server); } catch (err) { check(false, `${name}: ${err.stack}`); }
  for (const b of bots) if (b.ws) b.ws.terminate();
  await server.close();
}

async function main() {
  await withServer('joining', {}, async bot => {
    const host = bot('Host');
    const made = await host.create();
    check(made?.t === 'joined' && made.id === 1 && /^[A-Z2-9]{6}$/.test(made.code) && made.leader === 1, 'a room is made, its maker leads it');
    const all = [host];
    for (let i = 2; i <= 10; i++) { const b = bot(`P${i}`); const a = await b.join(` ${made.code.toLowerCase()} `); all.push(b); if (a?.id !== i) return check(false, `player ${i} joined`); }
    check(Object.keys((await (all[9].send({ t: 'info', info: { name: 'Ten', char: 'link' } }), host.next('roster'))).players).length === 10, 'ten players in one room');
    const late = await bot('Late').join(made.code);
    check(late?.t === 'error' && late.code === 'full', 'the eleventh is told that it is full');
    check((await bot('X').join('ZZZZZZ'))?.code === 'nocode', 'a wrong code is told so');
    check((await bot('X').hello({ t: 'join', code: made.code, protocol: 5 }))?.code === 'version', 'an older game is told so');
    check((await bot('X').hello({ t: 'state' }))?.code === 'hello', 'nothing works before joining');
    const odd = bot('  \u202e A\n\tvery   long\u0000 name that goes on ', 'frieza');
    all[4].send({ t: 'leave' });
    await sleep(80);
    const o = await odd.join(made.code);
    check(o?.players[o.id].name === 'A very long name' && o.players[o.id].char === 'goku', `names and characters are cleaned (${JSON.stringify(o?.players[o?.id]?.name)})`);
    check(o?.id === 11, 'a number is never given twice');
  });

  await withServer('where everybody is', {}, async bot => {
    const a = bot('A'), b = bot('B');
    const { code } = await a.create();
    a.state([100, 5, 200]);
    await sleep(60);
    const j = await b.join(code);
    check(j.at && j.at[0] === 100 && j.at[2] === 200, 'who joins is told where the leader is');
    check(j.states.length === 1 && j.states[0][1][1] === 100, '... and where everybody else is');
    check(j.players[1].seat === 0 && j.players[2].seat === 1, 'everybody has a seat of their own (their colour)');
    b.state([103, 5, 200]);
    await sleep(80);
    check(where(a, 2)?.[1] === 103, 'a step is seen by the others');
    check(!a.seen('snap', m => m.p.some(e => e[0] === 1)).length, '... and not sent back to who made it alone');
    for (const s of [[1, 2, 3], 'x', null, [a.clock + 500, NaN, 0, 0, 0, 0, 0, 0, 5, 0, 0, 0, 0], [9e9, 1e9, 0, 0, 0, 0, 0, 0, 5, 0, 0, 0, 0], [9e9, 1, 2, 3, 0, 0, 0, 0, 5.5, 0, 0, 0, 0], [9e9, 1, '2', 3, 0, 0, 0, 0, 5, 0, 0, 0, 0]]) b.send({ t: 'state', s });
    await sleep(80);
    check(where(a, 2)?.[1] === 103, 'states that make no sense are not passed on');
    b.state([4000, 5, 200]);
    const pull = await b.next('pull', undefined, 400);
    check(pull && pull.p[0] === 103, '4 km in one step: pulled back');
    check(where(a, 2)?.[1] === 103, '... and nobody saw it');
    b.state([4000, 5, 200], PLAYING | JUMPED);
    await sleep(60);
    check(where(a, 2)?.[1] === 4000, 'put somewhere by the game (a jump that is announced) is fine');
    for (let i = 0; i < 20; i++) b.state([i % 2 ? 4000 : -4000, 5, 200], PLAYING | JUMPED);
    check((await b.next('pull', undefined, 500)) !== null, '... but not twenty times in a row');
    await sleep(1300);
    let ok = true;
    b.state([0, 100, 0], PLAYING | FLYING | JUMPED);
    await sleep(40);
    const pulls = b.seen('pull').length;
    for (let i = 1; i <= 40; i++) { b.state([i * 12.5, 100, 0]); await sleep(33); }     // ~380 m/s
    ok = b.seen('pull').length === pulls;
    check(ok && Math.abs(where(a, 2)[1] - 500) < 1, 'the fastest flight there is gets through');
    a.state([0, 0, 0]);
    b.clock -= 5000;
    b.state([1, 1, 1]);
    await sleep(60);
    check(Math.abs(where(a, 2)[1] - 500) < 1, 'an old state does not undo a newer one');
  });

  await withServer('talking and showing', {}, async bot => {
    const a = bot('A'), b = bot('B');
    const { code } = await a.create();
    await b.join(code);
    a.send({ t: 'chat', text: '  hi \u0007 there\n' });
    check((await b.next('chat'))?.text === 'hi there', 'a chat line arrives, cleaned');
    for (let i = 0; i < 12; i++) a.send({ t: 'chat', text: `spam ${i}` });
    await sleep(120);
    check(b.seen('chat').length <= 6 && a.seen('note').length > 0, `a flood of them does not (${b.seen('chat').length} of 13)`);
    a.send({ t: 'act', a: [[0, 'c', [['G:idle', 1.2]], -1, false], [0, 'e', 'blast', 1]] });
    const act = await b.next('act');
    check(act?.id === 1 && act.a[0][2][0][0] === 'G:idle', 'what the body plays is passed on');
    a.send({ t: 'act', a: [[0, 'c', 'x'.repeat(500)]] });
    a.send({ t: 'act', a: [[0, [[[[[[1]]]]]]]] });
    a.send({ t: 'act', a: [{ evil: 1 }] });
    a.send({ t: 'act', a: Array(400).fill([1]) });
    check((await b.next('act', undefined, 200)) === null, '... but nothing big or odd');
    a.send({ t: 'ping', n: 7, ms: 33 });
    const pong = await a.next('pong');
    check(pong?.n === 7 && pong.ms['1'] === 33, 'a ping is answered, with the times of all');
  });

  await withServer('sky and leader', {}, async bot => {
    const a = bot('A'), b = bot('B'), c = bot('C');
    const { code } = await a.create();
    await b.join(code);
    a.send({ t: 'world', w: [1.0, 0.5, 2] });
    check((await b.next('world'))?.w[2] === 2, 'the leader\'s sky and weather are everybody\'s');
    b.send({ t: 'world', w: [3.0, 0.5, 1] });
    check((await a.next('world', undefined, 150)) === null, 'nobody else can change them');
    await sleep(400);
    const j = await c.join(code);
    check(j.world[0] > 1.2 && j.world[2] === 2, `who comes later gets them as they are by then (${j.world[0].toFixed(2)})`);
    const left = b.next('left');
    a.send({ t: 'leave' });
    check((await left)?.name === 'A', 'the leader leaves: the others are told');
    const r = b.seen('roster').at(-1) || await b.next('roster');
    await sleep(50);
    check(b.seen('roster').at(-1).leader === 2, `... the game goes on and the next one leads (${r.leader} -> ${b.seen('roster').at(-1).leader})`);
    b.send({ t: 'world', w: [3.0, 0, 1] });
    check((await c.next('world'))?.w[2] === 1, '... with their sky');
  });

  await withServer('losing the connection', { grace: 700 }, async (bot, server) => {
    const a = bot('A'), b = bot('B');
    const { code } = await a.create();
    await b.join(code);
    b.state([50, 0, 50]);
    await sleep(50);
    b.ws.terminate();
    const r = await a.next('roster', m => m.players[2]?.on === false);
    check(r !== null, 'a broken connection: the place is kept, the others see it');
    const back = await b.resume();
    check(back?.t === 'joined' && back.resumed && back.id === 2 && back.players[2].seat === 1, 'back in the same place');
    check(back.at?.[0] === 50 && back.at[2] === 50, '... and told where that was, in case the game was closed meanwhile');
    check((await a.next('roster', m => m.players[2]?.on === true, 300)) !== null || a.seen('roster').at(-1).players[2].on, '... for the others too');
    const thief = bot('T');
    thief.code = code;
    thief.token = 'f'.repeat(32);
    check((await thief.resume())?.code === 'gone', 'a wrong token gets nobody\'s place');
    const twice = bot('B2');
    twice.code = code;
    twice.token = b.token;
    const t = await twice.resume();
    await sleep(60);
    check(t?.id === 2 && b.closed, 'the same player from a second connection: the first one is closed');
    twice.ws.terminate();
    check((await a.next('left', m => m.id === 2, 2500)) !== null, 'gone for too long: the place is given up');
    check((await b.resume())?.code === 'gone', '... and cannot be taken again');
    a.ws.terminate();
    await sleep(200);
    const again = await a.resume();
    check(again?.id === 1, 'the last one in a room can come back to it as well');
    a.ws.terminate();
    await sleep(1500);
    check(server.rooms.size === 0, 'an empty room goes away');
  });

  await withServer('hearts and crates', { crateBack: 500 }, async bot => {
    const a = bot('A'), b = bot('B', 'sonic');
    const { code } = await a.create();
    await b.join(code);
    a.state([0, 0, 0]);
    b.state([70, 0, 200]);
    await sleep(50);
    b.send({ t: 'hearts', n: 14, why: 'fall' });
    check((await a.next('hearts'))?.n === 14, 'a fall costs hearts, the others see it');
    b.send({ t: 'hearts', n: 0, why: 'fall' });
    await a.next('hearts');
    b.send({ t: 'hearts', n: 9 });
    check((await b.next('hearts'))?.n === 0, 'nobody gets up from zero in little steps');
    b.send({ t: 'hearts', n: 20, why: 'woke' });
    check((await a.next('hearts'))?.n === 20, 'waking up: all of them');
    b.send({ t: 'crate', i: 3, p: [72, 0, 206], v: [5, 0, 0] });
    check((await a.next('crate'))?.i === 3, 'a broken crate is broken for all');
    const stays = a.next('crate', m => m.i === 4 && m.on, 400);
    a.send({ t: 'crate', i: 4, p: [72, 0, 206] });
    a.send({ t: 'crate', i: 3, p: [1, 0, 1] });
    check((await b.next('crate', undefined, 200)) === null && (await stays) !== null, 'not from 200 m away (it is put back), and not twice');
    check((await a.next('crate', m => m.on, 900)) === null, 'it stays broken while somebody stands there');
    b.state([70, 0, 400]);
    b.state([70, 0, 400], PLAYING | JUMPED);
    check((await a.next('crate', m => m.on, 1500))?.i === 3, '... and stands there again once they have gone');
  });

  await withServer('a fight', {}, async bot => {
    const a = bot('A', 'goku'), b = bot('B', 'vegeta'), s = bot('S', 'sonic');
    const { code } = await a.create();
    await b.join(code);
    await s.join(code);
    a.state([0, 20, 0]); b.state([30, 25, 0]); s.state([10, 0, 10]);
    await sleep(60);
    a.send({ t: 'ask', id: s.id });
    check(/not playing Goku/.test((await a.next('note'))?.text), 'Sonic cannot be asked');
    a.send({ t: 'ask', id: b.id });
    check((await b.next('asked'))?.id === a.id, 'a challenge arrives');
    b.send({ t: 'answer', id: a.id, yes: false });
    check((await a.next('declined'))?.id === b.id, '... and can be turned down');
    b.send({ t: 'answer', id: a.id, yes: true });
    check(/over/.test((await b.next('note'))?.text), 'a challenge that is over cannot be accepted');
    a.send({ t: 'ask', id: b.id });
    await b.next('asked');
    b.send({ t: 'answer', id: a.id, yes: true });
    const [d, sd] = await Promise.all([a.next('duel'), s.next('duel')]);
    check(d && Math.abs(d.at[1][0] - d.at[2][0]) === rules.gap && sd !== null, `accepted: face to face, ${rules.gap} m apart; everybody knows`);
    a.state(d.at[1], PLAYING | FLYING | JUMPED); b.state(d.at[2], PLAYING | FLYING | JUMPED);
    a.hit('chain0', 300);
    check((await b.next('hit', undefined, 200)) === null, 'nothing counts before the start');
    check((await a.next('go', undefined, 2500))?.secs === rules.round, 'fight!');
    // side by side
    a.state([15, 25, 0]); b.state([16.5, 25, 0]);
    await sleep(50);
    let res = Promise.all([a.next('res'), s.next('res')]);
    a.hit('chain0', 300, { v: [3, 0, 0], r: 'head' });
    let h = await b.next('hit');
    check(h?.m === 'chain0' && h.d === 300 && h.id === a.id, 'a blow is told to the one struck');
    b.send({ t: 'def', n: h.n, r: 'hit', d: 300 });
    let [r, sr] = await res;
    check(r?.r === 'hit' && r.hp === rules.hp - 300 && sr?.hp === r.hp, 'he takes it: the room counts, all are told');
    await sleep(220);
    a.hit('chain1', 99999);
    h = await b.next('hit');
    check(h && h.d < 400, `a blow stronger than it can be is cut down (${h?.d})`);
    b.send({ t: 'def', n: h.n, r: 'hit', d: 0 });
    r = await a.next('res');
    check(r.d >= h.d * 0.35 - 0.1, `"it did not hurt" is not believed (${r?.d})`);
    a.hit('chain2', 300);
    check((await a.next('res'))?.why === 'too soon', 'a blow right on top of the last one does not count');
    await sleep(200);
    a.hit('chain4', 300);
    check((await a.next('res'))?.why === 'out of turn', 'the fifth blow of a chain without the four before it neither');
    await sleep(400);
    a.hit('chain4', 300);
    h = await b.next('hit');
    check(h?.m === 'chain4', '... unless there was time for them: they may have missed');
    b.send({ t: 'def', n: h.n, r: 'hit', d: 0 });
    await a.next('res');
    await sleep(150);
    a.hit('tick_big_wave', 400);
    check((await a.next('res'))?.why === 'not paid', 'an ultimate that was never fired neither');
    a.send({ t: 'use', m: 'big_wave' });
    check((await a.next('refused'))?.m === 'big_wave', '... nor can it be fired without the ki for it');
    a.hit('kick_of_death', 300);
    check((await a.next('res'))?.why === 'unknown', 'a blow that does not exist does not count');
    b.state([400, 25, 0]);
    b.state([700, 25, 0]);
    await sleep(900);
    a.hit('chain0', 300);
    check((await a.next('res'))?.why === 'too far', 'nor one from 680 m away');
    b.state([350, 25, 0]);
    await sleep(700);
    b.state([16.5, 25, 0]);
    await sleep(60);
    a.hit('chain0', 300);
    h = await b.next('hit');
    b.send({ t: 'def', n: h.n, r: 'guard', d: 1 });
    r = await a.next('res');
    check(r.r === 'guard' && Math.abs(r.d - 300 * rules.guard_take) < 1.5, `a guard lets its share through, whatever he says (${r.d})`);
    await sleep(200);
    a.hit('chain1', 300);
    r = await a.next('res');
    check(r.r === 'hit' && r.d > 200, 'who does not answer is struck');
    await sleep(200);
    a.hit('chain2', 300);
    h = await b.next('hit');
    b.send({ t: 'def', n: h.n, r: 'vanish', c: 0.5 });
    r = await a.next('res');
    check(r.r === 'vanish' && r.d === 0, 'he vanishes from it');
    let evaded = 1, n = 0;
    for (let i = 0; i < 24; i++) {
      await sleep(290);
      a.state([15, 25, 0]);
      a.hit(i % 2 ? 'heavy1' : 'heavy2', 300);
      h = await b.next('hit', undefined, 300);
      if (!h) continue;
      n++;
      b.send({ t: 'def', n: h.n, r: 'dodge' });
      if ((await a.next('res')).r === 'dodge') evaded++;
    }
    check(n >= 20 && evaded < n, `nobody can dodge everything for ever (${evaded} of ${n})`);
    b.send({ t: 'chat', text: 'still here' });
    check((await s.next('chat'))?.text === 'still here', 'the rest of the room goes on meanwhile');
    b.state([16.5, 25, 0], PLAYING | FLYING | JUMPED);
    b.state([3000, 25, 0], PLAYING | FLYING | JUMPED);
    check((await b.next('pull', undefined, 400)) !== null, 'nobody leaves a fight by a jump');
    // to the end
    let last = null;
    const over = Promise.all([a.next('over', undefined, 60000), b.next('over', undefined, 60000)]);
    for (let i = 0; i < 80 && !a.seen('over').length; i++) {
      await sleep(290);
      a.state([15, 25, 0]);
      b.state([16.5, 25, 0]);
      a.hit(i % 2 ? 'heavy1' : 'heavy2', 600);
      h = await b.next('hit', undefined, 200);
      if (h) b.send({ t: 'def', n: h.n, r: 'hit', d: h.d });
      last = a.seen('res').at(-1);
    }
    const [oa] = await over;
    check(oa?.win === a.id && oa.by === 'ko' && last !== null, `a knock-out ends it (${a.seen('res').length} blows)`);
    a.send({ t: 'again' });
    check((await b.next('again'))?.id === a.id, 'one wants another round: the other is asked');
    b.send({ t: 'again' });
    check((await a.next('duel'))?.hp === rules.hp, 'both do: a new round, full health');
    await a.next('go', undefined, 2500);
    b.ws.terminate();
    check((await a.next('wait'))?.id === b.id, 'he loses the connection: the fight waits');
    await sleep(300);
    const back = b.next.bind(b);
    await b.resume();
    check((await back('duel', undefined, 300)) !== null || b.seen('duel').length === 1, 'he is back: in the fight too');
    check(a.seen('go').length >= 2, '... and it goes on');
    a.send({ t: 'quit' });
    const o2 = await b.next('over');
    check(o2?.win === b.id && o2.by === 'gave up', 'who gives up has lost');
    await sleep(60);
    check(a.seen('duel_end').length > 0 && a.seen('roster').at(-1).players[1].duel === 0, 'both are free again');
  });

  await withServer('a full room', {}, async bot => {
    const all = [];
    for (let i = 0; i < 10; i++) { const b = bot(`P${i}`, i === 1 ? 'vegeta' : 'goku'); all.push(b); await (i ? b.join(all[0].code) : b.create()); }
    const [a, b, c] = all;
    all.forEach((p, i) => p.state([i * 5, 20, 0]));
    await sleep(80);
    check(all.every(p => all.every(q => p === q || where(p, q.id)?.[1] === all.indexOf(q) * 5)), 'ten in a room: all see where all are');
    const numbers = Array.from({ length: 32 }, (_, i) => i / 2);
    a.state([1, 20, 0], PLAYING | FLYING, numbers);
    let e = (await b.next('snap', m => m.p.some(e => e[0] === a.id)))?.p.find(e => e[0] === a.id);
    check(e?.[2]?.length === 32 && e[2][31] === 15.5, 'what a fighter and his computer foe are doing is passed on whole');
    a.state([1, 20, 0], PLAYING | FLYING, [...numbers, 1]);
    e = (await b.next('snap', m => m.p.some(e => e[0] === a.id)))?.p.find(e => e[0] === a.id);
    check(e && !e[2], '... but no more than that');
    a.send({ t: 'ask', id: b.id });
    await b.next('asked');
    b.send({ t: 'answer', id: a.id, yes: true });
    await a.next('go', undefined, 2500);
    // Vegeta's All Warmed Up: MAX POWER at once, and it bursts out of him
    b.send({ t: 'use', m: 'overcharge' });
    b.hit('max', 300);
    check((await a.next('hit'))?.m === 'max', 'who has MAX POWER from a skill bursts out with it too');
    a.send({ t: 'def', n: b.n, r: 'hit', d: 300 });
    // the ki of the last moment of charging counts: he stops and fires at once
    a.state([1, 20, 0], PLAYING | FLYING, [rules.states.CHARGE]);
    await sleep(1500);
    a.state([1, 20, 0], PLAYING | FLYING, [0]);
    a.send({ t: 'use', m: 'wave' });
    check((await a.next('refused', undefined, 200)) === null, 'charged, let go and fired at once: the room has counted it');
    const seen = c.seen('snap').length;
    for (let i = 0; i < 30; i++) { all.forEach(p => p.state()); await sleep(33); }
    const got = c.seen('snap').length - seen;
    check(got > 20 && got < 60, `ten who move: their states come together (${got} messages for ${30 * 10} states)`);
  });

  await withServer('beams and the clock', { round: 6 }, async bot => {
    const a = bot('A', 'goku'), b = bot('B', 'vegeta');
    const { code } = await a.create();
    await b.join(code);
    a.state([0, 20, 0]); b.state([30, 20, 0]);
    await sleep(50);
    a.send({ t: 'ask', id: b.id });
    await b.next('asked');
    b.send({ t: 'ask', id: a.id });
    check((await b.next('duel')) !== null, 'asking back is a yes');
    await a.next('go', undefined, 2500);
    // charging: 1 bar at the start, 2 for the beam
    a.send({ t: 'use', m: 'wave' });
    check((await a.next('refused')) !== null, 'one bar of ki is not enough for a beam');
    for (let i = 0; i < 45; i++) { a.state([0, 20, 0], PLAYING | FLYING, [rules.states.CHARGE]); b.state([30, 20, 0], PLAYING | FLYING, [rules.states.CHARGE]); await sleep(33); }
    a.send({ t: 'use', m: 'wave' }); b.send({ t: 'use', m: 'cannon' });
    await sleep(40);
    check(a.seen('refused').length === 1 && b.seen('refused').length === 0, 'after charging it is');
    a.send({ t: 'clash' });
    check((await b.next('clash')) !== null, 'two beams meet');
    const pushed = a.next('pushed', undefined, 4000);
    const press = setInterval(() => a.send({ t: 'mash' }), 80);
    const p = await pushed;
    clearInterval(press);
    check(p?.win === a.id, 'who hammers the buttons wins');
    b.hit('tick_cannon', 200);
    check((await b.next('res'))?.why === 'not paid', 'the other beam is gone');
    a.hit('beam_wave', 0);
    let bh = await b.next('hit');
    b.send({ t: 'def', n: bh.n, r: 'vanish', c: 1 });
    await a.next('res');
    a.hit('tick_wave', 200);
    check((await a.next('res'))?.why === 'not paid', 'he has vanished out of the beam: it does not burn him');
    a.hit('beam_wave', 0);
    bh = await b.next('hit');
    b.send({ t: 'def', n: bh.n, r: 'hit', d: 0 });
    await a.next('res');
    let dealt = 0;
    for (let i = 0; i < 20; i++) {
      a.hit('tick_wave', 5000);
      const h = await b.next('hit', undefined, 100);
      if (h) { dealt += h.d; b.send({ t: 'def', n: h.n, r: 'hit', d: h.d }); }
      await sleep(70);
    }
    check(dealt > 2600 && dealt < 2600 * 1.2 * 1.3, `a beam does what a beam can do, not more (${Math.round(dealt)})`);
    const o = await a.next('over', undefined, 6000);
    check(o?.by === 'time' && o.win === a.id, 'time up: who has more health left wins');
  });

  await withServer('rough treatment', { silence: 900 }, async (bot, server) => {
    const a = bot('A'), b = bot('B'), bad = bot('Bad');
    const { code } = await a.create();
    await b.join(code);
    await bad.join(code);
    for (const m of ['', '{', 'null', '[]', '5', '"x"', '{"t":{}}', '{"t":"state"}', '{"t":"act","a":{}}', '{"t":"ask"}', '{"t":"answer","id":{}}', '{"t":"hit"}', '{"t":"world","w":[1]}', '{"t":"crate","i":-1,"p":[0,0,0]}', '{"t":"__proto__"}', '{"t":"info"}'])
      bad.send(m);
    bad.ws.send(Buffer.from([1, 2, 3, 4]));
    await sleep(100);
    a.send({ t: 'chat', text: 'ok?' });
    check((await b.next('chat'))?.text === 'ok?' && server.rooms.size === 1, 'nonsense does no harm');
    for (let i = 0; i < 3000; i++) bad.send({ t: 'act', a: [[0, i]] });
    await sleep(300);
    check(bad.closed, 'a game that floods the room is thrown out');
    check(b.seen('act').length < 400, `... and the others got little of it (${b.seen('act').length} of 3000)`);
    const big = bot('Big');
    await big.join(code);
    big.send({ t: 'chat', text: 'x'.repeat(40000) });
    await sleep(200);
    check(big.closed, 'a message of 40 kB ends the connection');
    b.ws._socket.pause();                                  // it hangs: no goodbye, no answer
    check((await a.next('roster', m => m.players[2]?.on === false, 3000)) !== null, 'a connection that has gone silent is noticed');
    check(!a.closed, '... and the one that answers stays');
  });

  console.log(`\n${passes} passed, FAILS=${fails}`);
  process.exit(fails ? 1 : 0);
}
main().catch(err => { console.error(err); process.exit(1); });
