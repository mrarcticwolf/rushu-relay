'use strict';
/**
 * The room server of Rush U: every game connects here, nobody connects to anybody else's computer.
 *
 *   npm start                    listens on PORT (8080)
 *   npm test                     starts servers of its own and tries everything, cheating included
 *
 * This file is the door: connections, limits, dead lines. room.js is what happens in a room, duel.js a fight between two
 * players, rules.json what a blow can do (written by the game: tools/export_rules.gd). Messages are JSON objects with
 * their kind in `t`; the list of them is in docs/multiplayer.md.
 */
const http = require('node:http');
const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');
const { Bucket } = require('./checks');
const { Room } = require('./room');
const rules = require('./rules.json');

const PROTOCOL = rules.protocol;
const DEFAULTS = {
  port: Number(process.env.PORT || 8080),
  host: '0.0.0.0',                 // the tests listen on this computer only (127.0.0.1: Windows does not ask about its firewall)
  maxPlayers: 10,                  // in a room
  maxRooms: 300,
  maxSockets: 800,
  grace: 60000,                    // ms a player's place is kept after the connection broke
  hello: 10000,                    // ms to say who one is
  silence: 20000,                  // ms without a sign of life
  tick: 25,                        // ms between two looks at everything: the states of all go out together
  askTime: 20000,                  // ms a challenge stands
  answerTime: 450,                 // ms (and the ping) to say what became of a blow
  crateBack: 20000,                // ms a broken crate stays away
};

function start(options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const rooms = new Map();
  const wrongCodes = new Map();    // address -> how many wrong codes it may still try
  const now = () => performance.now();

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(req.url === '/health' ? 'Rush U relay OK' : `Rush U multiplayer server, version ${PROTOCOL}`);
  });
  const wss = new WebSocketServer({ server, maxPayload: 16 * 1024 });

  const send = (ws, text) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > 1024 * 1024) ws.terminate();         // it does not read any more
    else ws.send(text);
  };
  opts.send = send;
  opts.busy = ws => ws.bufferedAmount > 128 * 1024;              // slow line: it skips states until it has caught up
  opts.drop = (ws, why) => { ws.player = null; ws.room = null; send(ws, JSON.stringify({ t: 'error', code: 'replaced', message: why })); ws.close(4001, why); };

  // (the reason stands in the last word too: who hears that first does not read the message before it any more)
  const refuse = (ws, code, message) => { send(ws, JSON.stringify({ t: 'error', code, message })); ws.close(4000, message); };

  function newCode() {
    const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';           // (none that look alike)
    for (;;) {
      const code = Array.from(crypto.randomBytes(6), b => letters[b % letters.length]).join('');
      if (!rooms.has(code)) return code;
    }
  }

  function hello(ws, m) {
    if (m.protocol !== PROTOCOL) return refuse(ws, 'version', 'This game is a different version of Rush U than the server. Get the newest one.');
    const t = now();
    if (m.t === 'create') {
      if (rooms.size >= opts.maxRooms) return refuse(ws, 'busy', 'The server is full right now. Try again later.');
      const room = new Room(newCode(), opts, t);
      rooms.set(room.code, room);
      ws.room = room;
      ws.player = room.add(ws, m.info, t);
      return;
    }
    if (m.t !== 'join' && m.t !== 'resume') return refuse(ws, 'hello', 'Say hello first.');
    let tries = wrongCodes.get(ws.from);
    if (!tries) wrongCodes.set(ws.from, tries = new Bucket(0.5, 40, t));
    const room = rooms.get(String(m.code ?? '').trim().toUpperCase());
    if (!room) {
      if (!tries.take(1, t)) return refuse(ws, 'slow', 'Too many wrong codes. Wait a minute.');
      return m.t === 'resume' ? refuse(ws, 'gone', 'That game is over.') : refuse(ws, 'nocode', 'Room not found. Check the room code.');
    }
    if (m.t === 'resume') {
      const p = room.resume(ws, m.token, m.info, t);
      if (!p) return refuse(ws, 'gone', 'Your place in that game is gone.');
      ws.room = room;
      ws.player = p;
      return;
    }
    const p = room.add(ws, m.info, t);
    if (!p) return refuse(ws, 'full', `That room is full (${opts.maxPlayers} players maximum).`);
    ws.room = room;
    ws.player = p;
  }

  wss.on('connection', (ws, req) => {
    if (wss.clients.size > opts.maxSockets) return ws.close(1013, 'busy');
    const t = now();
    ws.from = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress).split(',')[0].trim();
    ws.player = null;
    ws.room = null;
    ws.born = t;
    ws.heard = t;
    ws.budget = new Bucket(110, 260, t);                          // messages a second: 30 states, a fight, a chat line
    ws.over = 0;
    ws.on('pong', () => { ws.heard = now(); });
    ws.on('message', (buf, binary) => {
      const at = now();
      ws.heard = at;
      if (!ws.budget.take(1, at)) {
        if (++ws.over > 600) { ws.terminate(); }                  // it does not stop
        return;
      }
      if (binary) return;
      let m;
      try { m = JSON.parse(buf.toString()); } catch { return; }
      if (m === null || typeof m !== 'object' || Array.isArray(m)) return;
      m.t = String(m.t);
      try {
        if (!ws.player) return hello(ws, m);
        if (m.t === 'leave') {
          const { room, player } = ws;
          ws.player = null;
          ws.room = null;
          room.remove(player, at, 'left');
          return ws.close(1000, 'left');
        }
        ws.room.handle(ws.player, m, at);
      } catch (err) {
        console.error('A message could not be handled:', m.t, err);     // (one bad message must not end everybody's game)
      }
    });
    const gone = () => {
      if (ws.player && ws.player.ws === ws) ws.room.lost(ws.player, now());
      ws.player = null;
      ws.room = null;
    };
    ws.on('close', gone);
    ws.on('error', gone);
  });

  const clock = setInterval(() => {
    const t = now();
    for (const [code, room] of rooms) {
      try { room.tick(t); } catch (err) { console.error('Room', code, err); }
      if (room.isOver(t)) rooms.delete(code);
    }
  }, opts.tick);
  const pulse = setInterval(() => {
    const t = now();
    for (const ws of wss.clients) {
      if (t - ws.heard > opts.silence || (!ws.player && t - ws.born > opts.hello)) ws.terminate();
      else ws.ping();
    }
    for (const [from, tries] of wrongCodes) if (tries.fill(t) >= tries.burst) wrongCodes.delete(from);
  }, Math.min(5000, opts.silence / 3));

  return new Promise(resolve => {
    server.listen(opts.port, opts.host, () => {
      const port = server.address().port;
      resolve({
        port, rooms, opts,
        close: () => new Promise(done => {
          clearInterval(clock);
          clearInterval(pulse);
          for (const ws of wss.clients) ws.terminate();
          wss.close(() => server.close(() => done()));
        }),
      });
    });
  });
}

module.exports = { start, PROTOCOL };
if (require.main === module) start().then(s => console.log(`Rush U room server (protocol ${PROTOCOL}) listening on ${s.port}`));
