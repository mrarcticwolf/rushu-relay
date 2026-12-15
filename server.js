const http = require('node:http');
const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT || 8080);
const MAX_PLAYERS = 10;
const PROTOCOL = 5;
const rooms = new Map();
const sockets = new Map();
const server = http.createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200, {'content-type':'text/plain'}); res.end('Rush U relay OK'); return; }
  res.writeHead(200, {'content-type':'text/plain'}); res.end('Rush U multiplayer relay');
});
const wss = new WebSocketServer({ server, maxPayload: 16 * 1024 });

function send(ws, obj) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); }
function emitRoom(room, obj) { for (const p of room.players.values()) send(p.ws, obj); }
function roster(room) { return Object.fromEntries([...room.players].map(([id,p]) => [id,p.info])); }
function roomCode() { return crypto.randomBytes(3).toString('hex').toUpperCase(); }
function remove(ws) {
  const s = sockets.get(ws); if (!s) return;
  sockets.delete(ws);
  const room = rooms.get(s.code); if (!room) return;
  room.players.delete(s.id);
  if (!room.players.size) rooms.delete(s.code);
  else { if (s.id === 1) emitRoom(room, {t:'host_left'}); else emitRoom(room, {t:'roster', players:roster(room)}); }
}
wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', buf => {
    let m; try { m = JSON.parse(buf.toString()); } catch { return; }
    const s = sockets.get(ws);
    if (!s) {
      if (m.protocol !== PROTOCOL || !['create','join'].includes(m.t)) { send(ws,{t:'error',message:'Unsupported Rush U version.'}); return; }
      let room;
      if (m.t === 'create') {
        let code; do { code = roomCode(); } while (rooms.has(code));
        room = {code, players:new Map(), world:[]}; rooms.set(code,room);
      } else room = rooms.get(String(m.code || '').toUpperCase());
      if (!room) { send(ws,{t:'error',message:'Room not found. Check the room code.'}); return; }
      if (room.players.size >= MAX_PLAYERS) { send(ws,{t:'error',message:'That room is full (10 players maximum).'}); return; }
      const id = m.t === 'create' ? 1 : Math.max(1,...room.players.keys()) + 1;
      if (m.info?.v !== PROTOCOL) { send(ws,{t:'error',message:'That game is a different version of Rush U.'}); return; }
      sockets.set(ws,{code:room.code,id});
      room.players.set(id,{ws,info:m.info});
      send(ws,{t:m.t === 'create' ? 'created':'joined',id,code:room.code,players:roster(room),world:room.world});
      if (id !== 1) {
        const host = room.players.get(1);
        if (host) send(host.ws,{t:'welcome_request',id});
        emitRoom(room,{t:'roster',players:roster(room)});
      }
      return;
    }
    const room = rooms.get(s.code); if (!room) return;
    const relay = payload => { for (const [id,p] of room.players) if (id !== s.id) send(p.ws,{...payload,id:s.id}); };
    switch (m.t) {
      case 'leave': remove(ws); break;
      case 'info':
        if (m.info?.v !== PROTOCOL) return;
        room.players.get(s.id).info = m.info;
        emitRoom(room,{t:'roster',players:roster(room)}); break;
      case 'state': relay({t:'state',s:m.s}); break;
      case 'chat': relay({t:'chat',text:String(m.text || '').slice(0,80)}); break;
      case 'fx': relay({t:'fx',on:!!m.on}); break;
      case 'world': if (s.id === 1 && Array.isArray(m.w)) { room.world=m.w; relay({t:'world',w:m.w}); } break;
      case 'ping': send(ws,{t:'pong',id:Number(m.target || 1),nonce:Number(m.nonce || 0)}); break;
      case 'welcome': { const target=room.players.get(Number(m.id)); if (s.id===1 && target) send(target.ws,{t:'welcome',p:m.p}); break; }
      case 'host_left': if (s.id===1) { emitRoom(room,{t:'host_left'}); rooms.delete(s.code); } break;
    }
  });
  ws.on('close', () => remove(ws));
  ws.on('error', () => remove(ws));
});
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 25000);
server.on('close', () => clearInterval(heartbeat));
server.listen(PORT,'0.0.0.0',() => console.log(`Rush U relay listening on ${PORT}`));
