// Move search for the simulator bot (tools/simulate.mjs).
//
// Every legal (tray piece, row, col) is a root move. Each root gets a static score
// (placement reward + evaluateBits of the resulting board). The best roots — the top `rootWidth`
// overall plus the top `perPiece` of every tray piece, so each piece gets a chance to go first —
// are then searched over the remaining tray pieces in every order: all placements are scored at
// each level, the best `width` are expanded, the last piece is enumerated fully. Clears and combo
// are resolved between placements exactly like the game does. A sequence that leaves a piece
// unplaceable is charged `strand` per piece. A root's value = rewards along its best sequence +
// evaluation of the final board. Everything is deterministic (no clocks, no randomness; ties go to
// the lower tray index, then row, then col).

import { COMBO_WINDOW, ALL_CLEAR_BONUS } from '../../js/core/constants.js';
import { popcount, arrayToBits, piecePlacements, fullRowMask, fullColByte } from './bits.js';
import { evaluateBits, DEFAULT_WEIGHTS } from './evaluate.js';

/** @typedef {{ trayIndex: number, row: number, col: number, value: number }} Move */
/**
 * @typedef {Object} SearchOptions
 * @property {Partial<typeof DEFAULT_WEIGHTS>} [weights]
 * @property {boolean} [lookahead=true]  false = one-ply greedy (static score only)
 * @property {number} [rootWidth=16]  root moves searched deeper (best static first)
 * @property {number} [perPiece=4]    plus at least this many per tray piece
 * @property {number} [width=6]       moves expanded at the middle level
 * @property {boolean} [exhaustive=false]  search everything (slow; for tests and analysis)
 */

const MAX_CHILDREN = 3 * 64;
const DEPTHS = 3;

// Per-depth scratch buffers, reused between calls (the search is synchronous and non-reentrant).
function makeLevel() {
  return {
    n: 0,
    score: new Float64Array(MAX_CHILDREN),
    reward: new Float64Array(MAX_CHILDREN),
    lo: new Int32Array(MAX_CHILDREN),
    hi: new Int32Array(MAX_CHILDREN),
    combo: new Int32Array(MAX_CHILDREN),
    since: new Int32Array(MAX_CHILDREN),
    piece: new Int8Array(MAX_CHILDREN),
    place: new Int32Array(MAX_CHILDREN),
    order: new Int32Array(MAX_CHILDREN),
  };
}
const LEVELS = Array.from({ length: DEPTHS }, makeLevel);

/** Search context for one call. */
function prepare(state, opts) {
  const w = opts && opts.weights ? { ...DEFAULT_WEIGHTS, ...opts.weights } : DEFAULT_WEIGHTS;
  const board = state.board;
  const { lo, hi } = arrayToBits(board.cells, board.size);
  const pieces = [];
  const tray = state.tray || [];
  for (let t = 0; t < tray.length; t++) {
    const p = tray[t];
    if (!p || !p.cells || p.cells.length === 0) continue;
    const pl = piecePlacements(p);
    pieces.push({ trayIndex: t, masks: pl.masks, count: pl.count, size: pl.size });
  }
  const exhaustive = !!(opts && opts.exhaustive);
  const lookahead = !(opts && opts.lookahead === false);
  return {
    w,
    pieces,
    lo,
    hi,
    combo: state.combo | 0,
    since: state.sinceClear | 0,
    lookahead,
    rootWidth: exhaustive ? Infinity : opt(opts, 'rootWidth', 16),
    perPiece: exhaustive ? Infinity : opt(opts, 'perPiece', 4),
    width: exhaustive ? Infinity : opt(opts, 'width', 6),
    nodes: 0,
  };
}

function opt(opts, key, def) {
  return opts && Number.isFinite(opts[key]) ? Math.max(1, opts[key] | 0) : def;
}

/**
 * Enumerate every placement of every piece in `rem` on the given position into LEVELS[depth].
 * Each child gets its resolved board (after clears), reward and static score.
 */
function expand(ctx, depth, lo, hi, rem, combo, since) {
  const L = LEVELS[depth];
  const w = ctx.w;
  let n = 0;
  for (let pi = 0; pi < ctx.pieces.length; pi++) {
    if (!(rem & (1 << pi))) continue;
    const P = ctx.pieces[pi];
    const m = P.masks;
    for (let k = 0; k < P.count; k++) {
      const mlo = m[k * 4];
      const mhi = m[k * 4 + 1];
      if ((lo & mlo) | (hi & mhi)) continue;
      let nlo = lo | mlo;
      let nhi = hi | mhi;
      const rL = fullRowMask(nlo);
      const rH = fullRowMask(nhi);
      const cB = fullColByte(nlo, nhi);
      const lines = ((popcount(rL) + popcount(rH)) >>> 3) + popcount(cB);
      let ncombo = combo;
      let nsince = since;
      // Points are counted without the combo multiplier: the multiplier is unbounded and would
      // swamp the board terms on long runs. Combos are valued by comboKeep / comboLoss instead.
      let points = P.size;
      let reward = 0;
      if (lines > 0) {
        if (combo > 0) reward += w.comboKeep * (combo < w.comboCap ? combo : w.comboCap);
        ncombo = combo + 1;
        nsince = 0;
        points += 10 * lines * lines;
        reward += w.line * lines;
        const colRep = cB * 0x01010101;
        nlo &= ~(rL | colRep);
        nhi &= ~(rH | colRep);
        if (nlo === 0 && nhi === 0) points += ALL_CLEAR_BONUS / 4; // rare; nice, not decisive
      } else {
        nsince = since + 1;
        if (combo > 0 && nsince >= COMBO_WINDOW) {
          reward -= w.comboLoss * (combo < w.comboCap ? combo : w.comboCap);
          ncombo = 0;
        }
      }
      reward += w.points * points;
      L.reward[n] = reward;
      L.score[n] = reward + evaluateBits(nlo, nhi, w);
      L.lo[n] = nlo;
      L.hi[n] = nhi;
      L.combo[n] = ncombo;
      L.since[n] = nsince;
      L.piece[n] = pi;
      L.place[n] = k;
      n++;
    }
  }
  ctx.nodes += n;
  L.n = n;
  return n;
}

/** Fill L.order[0..count) with the indices of the `count` best scores (ties: lower index). */
function selectTop(L, count) {
  const n = L.n;
  const ord = L.order;
  for (let i = 0; i < n; i++) ord[i] = i;
  if (count >= n) {
    // insertion sort is plenty for <= 192 items and keeps ties stable
    for (let i = 1; i < n; i++) {
      const v = ord[i];
      const s = L.score[v];
      let j = i - 1;
      while (j >= 0 && L.score[ord[j]] < s) {
        ord[j + 1] = ord[j];
        j--;
      }
      ord[j + 1] = v;
    }
    return n;
  }
  // partial selection sort for a small count
  for (let i = 0; i < count; i++) {
    let best = i;
    for (let j = i + 1; j < n; j++) {
      const a = L.score[ord[j]];
      const b = L.score[ord[best]];
      if (a > b || (a === b && ord[j] < ord[best])) best = j;
    }
    const t = ord[i];
    ord[i] = ord[best];
    ord[best] = t;
  }
  return count;
}

/**
 * Best value reachable by placing the pieces in `rem` from this position: rewards along the way
 * plus the final board's evaluation, minus `strand` per piece that cannot be placed.
 */
function complete(ctx, depth, lo, hi, rem, combo, since) {
  if (rem === 0) return evaluateBits(lo, hi, ctx.w);
  const n = expand(ctx, depth, lo, hi, rem, combo, since);
  if (n === 0) return evaluateBits(lo, hi, ctx.w) - ctx.w.strand * popcount(rem);
  const L = LEVELS[depth];
  let best = -Infinity;
  // Is this the last piece? Then the child's static score is already its full value.
  if (popcount(rem) === 1) {
    for (let i = 0; i < n; i++) if (L.score[i] > best) best = L.score[i];
    return best;
  }
  const count = selectTop(L, ctx.width);
  // Deeper calls only write LEVELS[depth + 1..], so L stays valid through this loop.
  for (let j = 0; j < count; j++) {
    const i = L.order[j];
    const v = L.reward[i] +
      complete(ctx, depth + 1, L.lo[i], L.hi[i], rem & ~(1 << L.piece[i]), L.combo[i], L.since[i]);
    if (v > best) best = v;
  }
  return best;
}

/**
 * Every legal move with a value, best first, plus the search size.
 * @param {import('../core/index.js').GameState} state
 * @param {SearchOptions} [opts]
 * @returns {{ moves: Move[], nodes: number }}
 */
export function analyze(state, opts) {
  if (!state || !state.board || state.status === 'over') return { moves: [], nodes: 0 };
  const ctx = prepare(state, opts);
  const all = (1 << ctx.pieces.length) - 1;
  const n = expand(ctx, 0, ctx.lo, ctx.hi, all, ctx.combo, ctx.since);
  if (n === 0) return { moves: [], nodes: ctx.nodes };
  const R = LEVELS[0];
  // Copy root data out of the shared level: deeper searches reuse LEVELS[1..].
  const roots = [];
  for (let i = 0; i < n; i++) {
    const P = ctx.pieces[R.piece[i]];
    const k = R.place[i];
    roots.push({
      i,
      pi: R.piece[i],
      trayIndex: P.trayIndex,
      row: P.masks[k * 4 + 2],
      col: P.masks[k * 4 + 3],
      reward: R.reward[i],
      score: R.score[i],
      lo: R.lo[i], hi: R.hi[i],
      combo: R.combo[i], since: R.since[i],
      value: R.score[i],
      deep: false,
    });
  }
  const byStatic = roots.slice().sort((a, b) => b.score - a.score || a.i - b.i);
  if (ctx.lookahead && ctx.pieces.length > 1) {
    const chosen = new Set();
    for (let j = 0; j < byStatic.length && j < ctx.rootWidth; j++) chosen.add(byStatic[j]);
    const perPiece = new Array(ctx.pieces.length).fill(0);
    for (const r of byStatic) {
      if (perPiece[r.pi] < ctx.perPiece) {
        perPiece[r.pi]++;
        chosen.add(r);
      }
    }
    for (const r of chosen) {
      r.value = r.reward + complete(ctx, 1, r.lo, r.hi, all & ~(1 << r.pi), r.combo, r.since);
      r.deep = true;
    }
  }
  // Searched roots first (by value), then the rest by static score, values kept non-increasing.
  const deep = roots.filter((r) => r.deep).sort((a, b) => b.value - a.value || a.i - b.i);
  const shallow = byStatic.filter((r) => !r.deep);
  let floor = deep.length ? deep[deep.length - 1].value : Infinity;
  for (const r of shallow) {
    if (r.value >= floor) r.value = floor - 1;
    floor = r.value;
  }
  const moves = deep.concat(shallow).map((r) => ({ trayIndex: r.trayIndex, row: r.row, col: r.col, value: r.value }));
  return { moves, nodes: ctx.nodes };
}

/**
 * All legal moves, best first.
 * @param {import('../core/index.js').GameState} state
 * @param {SearchOptions} [opts]
 * @returns {Move[]}
 */
export function rankMoves(state, opts) {
  return analyze(state, opts).moves;
}

/**
 * The best move, or null when no tray piece fits (or the game is over).
 * @param {import('../core/index.js').GameState} state
 * @param {SearchOptions} [opts]
 * @returns {Move|null}
 */
export function bestMove(state, opts) {
  const moves = rankMoves(state, opts);
  return moves.length ? moves[0] : null;
}
