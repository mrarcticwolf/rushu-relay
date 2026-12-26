'use strict';
/**
 * A slow, uneven line for tests: node lag.js <listen on> <go on to> <ms> <up to so many ms more> [a longer stop of so many ms now and then]
 * What comes in on the first port goes on to the second one that much later, both ways, and in the right order (as TCP does it:
 * one late piece holds up all behind it).
 */
const net = require('node:net');
const [from, to, ms, more = 0, stop = 0] = process.argv.slice(2).map(Number);

function later(a, b) {
  const line = [];                 // [when it goes on, the piece (null: the end)]
  let free = 0;
  let next = performance.now() + 4000;
  let timer = null;
  const go = () => {
    timer = null;
    while (line.length && line[0][0] <= performance.now() + 0.5) {
      const [, piece] = line.shift();
      if (piece === null) b.end();
      else if (!b.destroyed) b.write(piece);
    }
    if (line.length) timer = setTimeout(go, Math.max(1, line[0][0] - performance.now()));
  };
  a.on('data', piece => {
    const now = performance.now();
    let at = now + ms + Math.random() * more;
    if (stop && now > next) { at += stop; next = now + 3000 + Math.random() * 4000; }
    free = Math.max(free, at);     // (nothing overtakes the piece before it)
    line.push([free, piece]);
    if (!timer) go();
  });
  a.on('close', () => { line.push([Math.max(free, performance.now() + ms), null]); if (!timer) go(); });
  a.on('error', () => {});         // (closes too)
}

net.createServer(a => {
  const b = net.connect(to, '127.0.0.1');
  a.setNoDelay(true);
  b.setNoDelay(true);
  later(a, b);
  later(b, a);
}).listen(from, '127.0.0.1');
