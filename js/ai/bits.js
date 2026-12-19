// Compact 8×8 bitboards for the AI search. A board is two int32 halves:
//   lo = rows 0..3, hi = rows 4..7; bit ((row & 3) * 8 + col) of the half is set when the cell is
//   filled. This keeps canPlace / line detection / clearing at a handful of bit operations, so the
//   look-ahead can afford thousands of placements per hint.
// The AI assumes BOARD_SIZE === 8 (the contract fixes it); toBits throws otherwise.

/** @typedef {{ lo: number, hi: number }} Bits */

export const ROW_BYTES = 0xff;

/** Number of set bits in a 32-bit int. */
export function popcount(x) {
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

/** Board.cells (or Board.stars) → { lo, hi } bit halves of the non-zero cells. */
export function arrayToBits(arr, size = 8) {
  if (size !== 8 || !arr || arr.length !== 64) throw new Error('ai: expects an 8×8 board');
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < 32; i++) if (arr[i]) lo |= 1 << i;
  for (let i = 0; i < 32; i++) if (arr[32 + i]) hi |= 1 << i;
  return { lo, hi };
}

/** Is cell (r, c) set in the halves? */
export function bitAt(lo, hi, r, c) {
  const bit = 1 << (((r & 3) << 3) + c);
  return ((r < 4 ? lo : hi) & bit) !== 0;
}

/**
 * Every placement of `piece` on an 8×8 board (ignoring what is on the board), row-major.
 * Returns a flat Int32Array of [lo, hi, row, col] quadruples plus the cell count.
 * @param {{ cells: [number, number][] }} piece
 */
export function piecePlacements(piece) {
  const cells = piece.cells;
  let maxR = 0;
  let maxC = 0;
  for (const [r, c] of cells) {
    if (r > maxR) maxR = r;
    if (c > maxC) maxC = c;
  }
  const rows = 8 - maxR;
  const cols = 8 - maxC;
  const out = new Int32Array(Math.max(0, rows * cols) * 4);
  let k = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      let lo = 0;
      let hi = 0;
      for (const [dr, dc] of cells) {
        const rr = r + dr;
        const bit = 1 << (((rr & 3) << 3) + c + dc);
        if (rr < 4) lo |= bit;
        else hi |= bit;
      }
      out[k++] = lo;
      out[k++] = hi;
      out[k++] = r;
      out[k++] = c;
    }
  }
  return { masks: out, count: k >> 2, size: cells.length };
}

/** Mask (both halves) of the full rows of a board. */
export function fullRowMask(h) {
  let m = 0;
  if ((h & 0xff) === 0xff) m |= 0xff;
  if ((h & 0xff00) === 0xff00) m |= 0xff00;
  if ((h & 0xff0000) === 0xff0000) m |= 0xff0000;
  // (int32 & 0xff000000 is negative, so compare the shifted byte instead)
  if (h >>> 24 === 0xff) m |= 0xff000000;
  return m;
}

/** Byte with bit c set when column c is full. */
export function fullColByte(lo, hi) {
  let c = lo & hi;
  c &= c >>> 16;
  c &= c >>> 8;
  return c & 0xff;
}
