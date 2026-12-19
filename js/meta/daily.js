// Calendar keys and the Daily seed. Pure; Node-importable.
//
// A date key is the player's *local* calendar day as 'YYYY-MM-DD'. Day arithmetic is done on the
// calendar (via UTC dates built from Y-M-D, which have no DST) rather than by adding 24h to a
// timestamp, so DST changes, month ends and leap years can never skip or repeat a day.

import { fnv1a, fmix32 } from './util.js';

const KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86400000;

const pad2 = (n) => (n < 10 ? '0' : '') + n;
const fmt = (y, m, d) => String(y).padStart(4, '0') + '-' + pad2(m) + '-' + pad2(d);

/** Local calendar day of `date` (default: now) as 'YYYY-MM-DD'. */
export function todayKey(date = new Date()) {
  return fmt(date.getFullYear(), date.getMonth() + 1, date.getDate());
}

/** @returns {{ y: number, m: number, d: number } | null} */
export function parseKey(key) {
  if (typeof key !== 'string') return null;
  const m = KEY_RE.exec(key);
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const t = new Date(Date.UTC(y, mo - 1, d));
  // Rejects 2023-02-30 and friends (Date.UTC would silently roll them over).
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return null;
  return { y, m: mo, d };
}

export function isDateKey(key) {
  return parseKey(key) !== null;
}

function dayNumber(key) {
  const p = parseKey(key);
  if (!p) return NaN;
  return Math.round(Date.UTC(p.y, p.m - 1, p.d) / DAY_MS);
}

/** Calendar day `n` days after `key` (negative n goes back). Returns null for an invalid key. */
export function addDays(key, n) {
  const p = parseKey(key);
  if (!p) return null;
  const t = new Date(Date.UTC(p.y, p.m - 1, p.d + n));
  return fmt(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

/** Whole calendar days from a to b (b - a). NaN if either key is invalid. */
export function daysBetween(a, b) {
  return dayNumber(b) - dayNumber(a);
}

/**
 * Daily seed: a well-mixed uint32 derived only from the key string, so every device gets the same
 * Daily puzzle for the same date. FNV-1a over a namespaced string, then the murmur3 finaliser so
 * consecutive dates produce unrelated seeds.
 */
export function seedFor(dateKey) {
  return fmix32(fnv1a('brickle/daily/' + String(dateKey)) ^ 0x9e3779b9);
}
