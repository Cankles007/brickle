// Static board evaluation ("how comfortable is this board for the next tray?").
// Works on bit halves (see bits.js); evaluateBoard wraps it for a core Board.

import { popcount, arrayToBits } from './bits.js';

/**
 * Tunable weights. Rewards for a placement (lines, points, stars, combo) live here too so the
 * search and the static evaluation are on one scale. Tuned for survival on a harsh benchmark
 * (uniformly weighted random trays, no fairness): ~1300 placements on average vs ~630 for the
 * first guess and ~80 without look-ahead. Raising `transition` was by far the biggest win; bigger
 * combo terms cost survival, so they are kept small and capped.
 */
export const DEFAULT_WEIGHTS = Object.freeze({
  // board shape
  empty: 3,          // per empty cell
  hole: 12,          // per isolated empty cell (only a single fits it)
  transition: 8,     // per empty/filled edge, walls count as filled ("ragged edges")
  no3x3: 28,         // nowhere fits a 3×3
  noLineH: 12,       // nowhere fits a horizontal 5-line
  noLineV: 12,       // nowhere fits a vertical 5-line
  room3x3: 0.4,      // per 3×3 position, capped by room3x3Cap
  room3x3Cap: 6,
  // placement rewards
  line: 12,          // per line cleared (on top of the points and the freed cells)
  points: 0.15,      // per point scored, combo multiplier left out
  star: 2,           // per star collected (while under MAX_STARS)
  comboLoss: 6,      // per combo level lost by letting the window close
  comboKeep: 2,      // per combo level when a clear keeps a running combo going
  comboCap: 4,       // combo levels beyond this add nothing more to the two above
  strand: 250,       // per tray piece that cannot be placed after the sequence
});

/**
 * Evaluate a board given as filled-bit halves. Higher is better.
 * @param {number} lo rows 0..3
 * @param {number} hi rows 4..7
 * @param {typeof DEFAULT_WEIGHTS} [w]
 */
export function evaluateBits(lo, hi, w = DEFAULT_WEIGHTS) {
  const elo = ~lo;
  const ehi = ~hi;
  const empties = popcount(elo) + popcount(ehi);
  if (empties === 64) return w.empty * 64 - w.transition * 32 + w.room3x3 * w.room3x3Cap;

  // Isolated empty cells: no empty orthogonal neighbour.
  const lL = (elo << 1) & 0xfefefefe;
  const lH = (ehi << 1) & 0xfefefefe;
  const rL = (elo >>> 1) & 0x7f7f7f7f;
  const rH = (ehi >>> 1) & 0x7f7f7f7f;
  const uL = elo << 8;
  const uH = (ehi << 8) | (elo >>> 24);
  const dL = (elo >>> 8) | (ehi << 24);
  const dH = ehi >>> 8;
  const holes = popcount(elo & ~(lL | rL | uL | dL)) + popcount(ehi & ~(lH | rH | uH | dH));

  // Empty/filled transitions along rows and columns, walls counted as filled.
  const trans =
    popcount((lo ^ (lo >>> 1)) & 0x7f7f7f7f) + popcount(elo & 0x81818181) +
    popcount((hi ^ (hi >>> 1)) & 0x7f7f7f7f) + popcount(ehi & 0x81818181) +
    popcount((lo ^ (lo >>> 8)) & 0x00ffffff) + popcount(((lo >>> 24) ^ hi) & 0xff) +
    popcount((hi ^ (hi >>> 8)) & 0x00ffffff) +
    popcount(elo & 0xff) + popcount(ehi & 0xff000000);

  // Room for big pieces. Horizontal runs first, then AND with the rows below.
  const h3L = elo & (elo >>> 1) & (elo >>> 2) & 0x3f3f3f3f;
  const h3H = ehi & (ehi >>> 1) & (ehi >>> 2) & 0x3f3f3f3f;
  // shift "row below" up into this row's position
  const h3L1 = (h3L >>> 8) | (h3H << 24);
  const h3H1 = h3H >>> 8;
  const h3L2 = (h3L >>> 16) | (h3H << 16);
  const h3H2 = h3H >>> 16;
  const sq3 = popcount(h3L & h3L1 & h3L2) + popcount(h3H & h3H1 & h3H2);

  const h5L = elo & (elo >>> 1) & (elo >>> 2) & (elo >>> 3) & (elo >>> 4) & 0x0f0f0f0f;
  const h5H = ehi & (ehi >>> 1) & (ehi >>> 2) & (ehi >>> 3) & (ehi >>> 4) & 0x0f0f0f0f;
  const lineH = (h5L | h5H) !== 0;

  // Vertical 5-line: AND each row with the rows below it (row r ends up holding rows r..r+3),
  // then with row r+4, which for start rows 0..3 is exactly the hi half.
  const pL = elo & ((elo >>> 8) | (ehi << 24));
  const pH = ehi & (ehi >>> 8);
  const qL = pL & ((pL >>> 16) | (pH << 16));
  const lineV = (qL & ehi) !== 0;

  let score = w.empty * empties - w.hole * holes - w.transition * trans;
  score += w.room3x3 * (sq3 < w.room3x3Cap ? sq3 : w.room3x3Cap);
  if (sq3 === 0) score -= w.no3x3;
  if (!lineH) score -= w.noLineH;
  if (!lineV) score -= w.noLineV;
  return score;
}

/**
 * Static evaluation of a core Board. Higher is better.
 * @param {{ size: number, cells: number[] }} board
 * @returns {number}
 */
export function evaluateBoard(board) {
  const { lo, hi } = arrayToBits(board.cells, board.size);
  return evaluateBits(lo, hi);
}
