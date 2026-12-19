// Backup code codec. Pure and synchronous; Node-importable.
//
// Code = "BRK1" + Crockford base32 of: [format=1][flags][payload length varint][payload][crc32 BE]
// payload = UTF-8 JSON, LZW-compressed when that is smaller (flags bit 0).
//
// Why this encoding:
// - CompressionStream is async, but exportCode() must be synchronous, so a small LZW is used.
//   Game JSON (board arrays full of 0s, repeated keys) shrinks 3–5×.
// - Base32 (digits + upper-case letters, no I L O U) survives chat apps: no `_`/`*`/`~` that
//   messengers turn into formatting, no `+`/`/`/`=` that URLs mangle, case-insensitive so
//   auto-capitalisation does not matter, and O/I/L typed by hand are read as 0/1/1.
// - The decoder ignores every non-alphanumeric character (spaces, line breaks, quotes, dashes,
//   zero-width characters) and any text before "BRK1"; the embedded length lets it ignore text
//   after the code. CRC-32 catches truncation and typos.

import { crc32 } from './util.js';

export const CODE_PREFIX = 'BRK';
export const CODE_VERSION = 1;
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const DECODE = (() => {
  const t = new Int8Array(128).fill(-1);
  for (let i = 0; i < ALPHABET.length; i++) t[ALPHABET.charCodeAt(i)] = i;
  t['O'.charCodeAt(0)] = 0;
  t['I'.charCodeAt(0)] = 1;
  t['L'.charCodeAt(0)] = 1;
  return t;
})();
const MAX_CODE_CHARS = 2_000_000;
const MAX_PAYLOAD = 4_000_000;

// ---- UTF-8 -----------------------------------------------------------------------------------

export function utf8Encode(str) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str);
  const out = [];
  for (let i = 0; i < str.length; i++) {
    let c = str.codePointAt(i);
    if (c > 0xffff) i++;
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return Uint8Array.from(out);
}

export function utf8Decode(bytes) {
  if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  let s = '';
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i++];
    let c;
    if (b < 0x80) c = b;
    else if (b < 0xe0) c = ((b & 31) << 6) | (bytes[i++] & 63);
    else if (b < 0xf0) c = ((b & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
    else c = ((b & 7) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
    s += String.fromCodePoint(c);
  }
  return s;
}

// ---- LZW (variable width 9..16 bits, dictionary frozen when full) ----------------------------

const MAX_CODES = 1 << 16;
const bitLen = (n) => 32 - Math.clz32(n);

export function lzwCompress(input) {
  const out = [];
  if (input.length === 0) return Uint8Array.from(out);
  const dict = new Map(); // (prefixCode * 256 + byte) -> code
  let next = 256;
  let acc = 0, accBits = 0;
  const write = (code) => {
    const width = Math.max(9, bitLen(next - 1));
    acc |= code << accBits;
    accBits += width;
    while (accBits >= 8) {
      out.push(acc & 0xff);
      acc >>>= 8;
      accBits -= 8;
    }
  };
  let w = input[0];
  for (let i = 1; i < input.length; i++) {
    const c = input[i];
    const k = w * 256 + c;
    const hit = dict.get(k);
    if (hit !== undefined) {
      w = hit;
      continue;
    }
    write(w);
    if (next < MAX_CODES) dict.set(k, next++);
    w = c;
  }
  write(w);
  if (accBits > 0) out.push(acc & 0xff);
  return Uint8Array.from(out);
}

/** @param {Uint8Array} input @param {number} expectedLength exact output length */
export function lzwDecompress(input, expectedLength) {
  const out = new Uint8Array(expectedLength);
  if (expectedLength === 0) return out;
  const prefix = new Int32Array(MAX_CODES);
  const suffix = new Uint8Array(MAX_CODES);
  const first = new Uint8Array(MAX_CODES);
  const stack = new Uint8Array(MAX_CODES);
  for (let i = 0; i < 256; i++) { prefix[i] = -1; suffix[i] = i; first[i] = i; }
  let next = 256;
  let pos = 0, acc = 0, accBits = 0, o = 0, prev = -1;
  while (o < expectedLength) {
    // Encoder wrote this code when it had one more entry than we have now (we add lazily).
    const width = Math.max(9, bitLen(prev < 0 ? 255 : Math.min(next, MAX_CODES - 1)));
    while (accBits < width) {
      if (pos >= input.length) throw new Error('lzw: truncated');
      acc |= input[pos++] << accBits;
      accBits += 8;
    }
    const code = acc & ((1 << width) - 1);
    acc >>>= width;
    accBits -= width;
    let cur = code;
    let firstByte;
    if (code < next) firstByte = first[code];
    else if (code === next && prev >= 0) firstByte = first[prev];
    else throw new Error('lzw: bad code');
    // Emit the string for `code` (or prev + first(prev) in the KwKwK case).
    let sp = 0;
    if (code === next) { stack[sp++] = firstByte; cur = prev; }
    while (cur >= 0) { stack[sp++] = suffix[cur]; cur = prefix[cur]; }
    if (o + sp > expectedLength) throw new Error('lzw: overflow');
    while (sp > 0) out[o++] = stack[--sp];
    if (prev >= 0 && next < MAX_CODES) {
      prefix[next] = prev;
      suffix[next] = firstByte;
      first[next] = first[prev];
      next++;
    }
    prev = code;
  }
  return out;
}

// ---- Base32 (Crockford alphabet) -------------------------------------------------------------

export function base32Encode(bytes) {
  let s = '';
  let acc = 0, bits = 0;
  for (let i = 0; i < bytes.length; i++) {
    acc = (acc << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      s += ALPHABET[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) s += ALPHABET[(acc << (5 - bits)) & 31];
  return s;
}

/** Decodes as many whole bytes as `chars` holds. Throws on a character outside the alphabet. */
export function base32Decode(chars, maxBytes = Infinity) {
  const n = Math.min(Math.floor((chars.length * 5) / 8), maxBytes);
  const out = new Uint8Array(n);
  let acc = 0, bits = 0, o = 0;
  for (let i = 0; i < chars.length && o < n; i++) {
    const cc = chars.charCodeAt(i);
    const v = cc < 128 ? DECODE[cc] : -1;
    if (v < 0) throw new Error('base32: bad char');
    acc = ((acc << 5) | v) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out[o++] = (acc >>> (bits - 8)) & 0xff;
      bits -= 8;
    }
  }
  return out;
}

// ---- Frame -----------------------------------------------------------------------------------

function writeVarint(arr, n) {
  while (n >= 0x80) {
    arr.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  arr.push(n);
}

function readVarint(bytes, pos) {
  let n = 0, mul = 1;
  for (let i = 0; i < 5; i++) {
    if (pos >= bytes.length) return null;
    const b = bytes[pos++];
    n += (b & 0x7f) * mul;
    if (!(b & 0x80)) return { n, pos };
    mul *= 128;
  }
  return null;
}

/** Encode any JSON-safe value as a backup code string. */
export function encodeCode(obj) {
  const raw = utf8Encode(JSON.stringify(obj));
  const packed = lzwCompress(raw);
  const useLzw = packed.length < raw.length;
  const body = useLzw ? packed : raw;
  const head = [CODE_VERSION, useLzw ? 1 : 0];
  writeVarint(head, raw.length);
  if (useLzw) writeVarint(head, body.length);
  const frame = new Uint8Array(head.length + body.length + 4);
  frame.set(head, 0);
  frame.set(body, head.length);
  const crc = crc32(frame, head.length + body.length);
  const end = head.length + body.length;
  frame[end] = crc >>> 24;
  frame[end + 1] = (crc >>> 16) & 0xff;
  frame[end + 2] = (crc >>> 8) & 0xff;
  frame[end + 3] = crc & 0xff;
  return CODE_PREFIX + CODE_VERSION + base32Encode(frame);
}

export const ERR = Object.freeze({
  empty: 'Paste a backup code first.',
  notACode: "That doesn't look like a Brickle backup code. A code starts with BRK1.",
  newer: 'This code was made by a newer version of Brickle. Update the game on this device, then try again.',
  damaged: 'This code is incomplete or has a typo. Copy the whole code again (everything from BRK1 to the end) and paste it here.',
  unreadable: "This code couldn't be read. Make a new code on the other device and try again.",
});

/**
 * Decode a pasted code. Tolerates surrounding text, whitespace, line breaks, quotes and case.
 * @returns {{ ok: true, data: any } | { ok: false, error: string }}
 */
export function decodeCode(input) {
  if (typeof input !== 'string' || !input.trim()) return { ok: false, error: ERR.empty };
  if (input.length > MAX_CODE_CHARS) return { ok: false, error: ERR.damaged };
  const clean = input.replace(/[^0-9A-Za-z]+/g, '').toUpperCase();
  const at = clean.indexOf(CODE_PREFIX + CODE_VERSION);
  if (at < 0) {
    const m = /BRK([0-9])/.exec(clean);
    if (m && Number(m[1]) > CODE_VERSION) return { ok: false, error: ERR.newer };
    return { ok: false, error: clean.length ? ERR.notACode : ERR.empty };
  }
  const chars = clean.slice(at + CODE_PREFIX.length + 1);
  let frame;
  try {
    // Read just the header first to learn the exact frame length, so trailing text is ignored.
    const headBytes = base32Decode(chars.slice(0, 24), 15);
    if (headBytes.length < 3) return { ok: false, error: ERR.damaged };
    if (headBytes[0] !== CODE_VERSION) return { ok: false, error: headBytes[0] > CODE_VERSION ? ERR.newer : ERR.damaged };
    const flags = headBytes[1];
    if (flags > 1) return { ok: false, error: ERR.damaged };
    const a = readVarint(headBytes, 2);
    if (!a || a.n > MAX_PAYLOAD) return { ok: false, error: ERR.damaged };
    let bodyLen = a.n, pos = a.pos;
    if (flags & 1) {
      const b = readVarint(headBytes, pos);
      if (!b || b.n > MAX_PAYLOAD) return { ok: false, error: ERR.damaged };
      bodyLen = b.n;
      pos = b.pos;
    }
    const total = pos + bodyLen + 4;
    const needChars = Math.ceil((total * 8) / 5);
    if (chars.length < needChars) return { ok: false, error: ERR.damaged };
    frame = base32Decode(chars.slice(0, needChars), total);
    const crc = crc32(frame, total - 4);
    const stored = ((frame[total - 4] << 24) | (frame[total - 3] << 16) | (frame[total - 2] << 8) | frame[total - 1]) >>> 0;
    if (crc !== stored) return { ok: false, error: ERR.damaged };
    const body = frame.subarray(pos, pos + bodyLen);
    const raw = flags & 1 ? lzwDecompress(body, a.n) : body;
    const data = JSON.parse(utf8Decode(raw));
    return { ok: true, data };
  } catch {
    return { ok: false, error: frame ? ERR.unreadable : ERR.damaged };
  }
}
