'use strict';
/** Small helpers for messages that come from outside: nothing a game sends is taken on trust. */

/** A budget: `rate` per second come in, at most `burst` are saved up. */
class Bucket {
  constructor(rate, burst, now) {
    this.rate = rate;
    this.burst = burst;
    this.left = burst;
    this.at = now;
  }
  fill(now) {
    this.left = Math.min(this.burst, this.left + Math.max(0, now - this.at) / 1000 * this.rate);
    this.at = now;
    return this.left;
  }
  take(n, now) {
    if (this.fill(now) < n) return false;
    this.left -= n;
    return true;
  }
}

const isNum = v => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** One line of readable text: no control or direction-changing characters, no runs of spaces, at most `max` letters. */
function cleanText(v, max) {
  const s = String(v ?? '')
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return [...s].slice(0, max).join('').trim();
}

/** [x, y, z] with finite numbers inside the world, or null. */
function cleanPoint(v, limit) {
  return Array.isArray(v) && v.length === 3 && v.every(n => isNum(n) && Math.abs(n) <= limit) ? v : null;
}

/** An array of finite numbers, `min` to `max` of them, none larger than `limit`. */
function cleanNumbers(v, min, max, limit) {
  return Array.isArray(v) && v.length >= min && v.length <= max && v.every(n => isNum(n) && Math.abs(n) <= limit) ? v : null;
}

/**
 * Is this a small piece of plain data: numbers, short strings, booleans and arrays of them?
 * (What a body plays and shows is passed on without the server knowing every clip, but never as something big or odd.)
 */
function isPlain(v, depth = 4, left = { n: 160 }) {
  if (--left.n < 0) return false;
  if (typeof v === 'boolean' || isNum(v)) return true;
  if (typeof v === 'string') return v.length <= 120;
  return Array.isArray(v) && depth > 0 && v.length <= 48 && v.every(e => isPlain(e, depth - 1, left));
}

module.exports = { Bucket, isNum, clamp, dist3, cleanText, cleanPoint, cleanNumbers, isPlain };
