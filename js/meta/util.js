// Small pure helpers shared by the meta module. Node-importable (no DOM at top level).

/** @param {unknown} x @returns {x is Record<string, unknown>} */
export function isPlainObject(x) {
  if (x === null || typeof x !== 'object' || Array.isArray(x)) return false;
  const proto = Object.getPrototypeOf(x);
  return proto === Object.prototype || proto === null;
}

/** Non-negative safe integer, or `fallback` when the input is not a usable number. */
export function toCount(x, fallback = 0) {
  if (typeof x !== 'number' || !Number.isFinite(x) || x < 0) return fallback;
  return Math.min(Math.floor(x), Number.MAX_SAFE_INTEGER);
}

/** Timestamp (ms) or null. */
export function toTime(x) {
  return typeof x === 'number' && Number.isFinite(x) && x > 0 ? Math.floor(x) : null;
}

/** FNV-1a 32-bit over UTF-16 code units. Fast enough to run on every save (~µs per KB). */
export function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** murmur3 finaliser: spreads every input bit over the whole output word. */
export function fmix32(h) {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export function hashHex(str) {
  return fnv1a(str).toString(16).padStart(8, '0');
}

let CRC_TABLE = null;
/** Standard CRC-32 (IEEE) over bytes. */
export function crc32(bytes, end = bytes.length) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Deep-ish structural equality for JSON data (used to decide whether a store needs repair). */
export function sameJson(a, b) {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

export function safeCall(fn, ...args) {
  try {
    return fn(...args);
  } catch (err) {
    try {
      console.warn('[brickle/meta] listener failed', err);
    } catch {}
    return undefined;
  }
}
