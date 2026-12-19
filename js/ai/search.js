// Move search for the Hint and the simulator bot.
//
// Every legal (tray piece, row, col) is a root move. Each root gets a static score
// (placement reward + evaluateBits of the resulting board). The best roots — the top `rootWidth`
// overall plus the top `perPiece` of every tray piece, so each piece gets a chance to go first —
// are then searched over the remaining tray pieces in every order: all placements are scored at
// each level, the best `width` are expanded, the last piece is enumerated fully. Clears, combo and
// stars are resolved between placements exactly like the game does. A sequence that leaves a piece
// unplaceable is charged `strand` per piece. A root's value = rewards along its best sequence +
// evaluation of the final board. Everything is deterministic (no clocks, no randomness; ties go to
// the lower tray index, then row, then col).

import { MAX_STARS, COMBO_WINDOW, ALL_CLEAR_BONUS } from '../core/constants.js';
import { popcount, arrayToBits, piecePlacements, fullRowMask, fullColByte } from './bits.js';
import { evaluateBits, DEFAULT_WEIGHTS } from './evaluate.js';

/** @typedef {{ trayIndex: number, row: number, col: number, value: number }} Move */
// Hint preference (bestMove with forHint): how far (in evaluation units) a line-clearing move may
// trail the best move and still be suggested instead. One line is worth `line` (12) plus its points
// and the cells it frees; 40 ≈ a hole and a couple of ragged edges, so a clear is preferred unless it
// leaves a clearly worse board. Measured on sampled positions, see tests/ai/hint.test.mjs.
export const HINT_CLEAR_MARGIN = 40;
/**
 * @typedef {Object} SearchOptions
 * @property {Partial<typeof DEFAULT_WEIGHTS>} [weights]
 * @property {boolean} [lookahead=true]  false = one-ply greedy (static score only)
 * @property {number} [rootWidth=16]  root moves searched deeper (best static first)
 * @property {number} [perPiece=4]    plus at least this many per tray piece
 * @property {number} [width=6]       moves expanded at the middle level
 * @property {boolean} [exhaustive=false]  search everything (slow; for tests and analysis)
 * @property {boolean} [forHint=false]  bestMove only: prefer a line clear when one exists that strands
 *   no tray piece the best move would not strand and is within `hintMargin` of the best value; among
 *   those, more lines first. Default off, so the simulator bot plays exactly as before.
 * @property {number} [hintMargin=HINT_CLEAR_MARGIN]  see forHint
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
    slo: new Int32Array(MAX_CHILDREN),
    shi: new Int32Array(MAX_CHILDREN),
    combo: new Int32Array(MAX_CHILDREN),
    since: new Int32Array(MAX_CHILDREN),
    stars: new Int32Array(MAX_CHILDREN),
    piece: new Int8Array(MAX_CHILDREN),
    lines: new Int8Array(MAX_CHILDREN),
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
  const st = arrayToBits(board.stars || new Array(64).fill(0), board.size);
  const pieces = [];
  const tray = state.tray || [];
  for (let t = 0; t < tray.length; t++) {
    const p = tray[t];
    if (!p || !p.cells || p.cells.length === 0) continue;
    const pl = piecePlacements(p);
    // Bit of the starred cell for every placement (0 when the piece has no star).
    const starLo = new Int32Array(pl.count);
    const starHi = new Int32Array(pl.count);
    if (p.star >= 0 && p.star < p.cells.length) {
      const [sr, sc] = p.cells[p.star];
      for (let k = 0; k < pl.count; k++) {
        const r = pl.masks[k * 4 + 2] + sr;
        const c = pl.masks[k * 4 + 3] + sc;
        const bit = 1 << (((r & 3) << 3) + c);
        if (r < 4) starLo[k] = bit;
        else starHi[k] = bit;
      }
    }
    pieces.push({ trayIndex: t, masks: pl.masks, count: pl.count, size: pl.size, starLo, starHi });
  }
  const exhaustive = !!(opts && opts.exhaustive);
  const lookahead = !(opts && opts.lookahead === false);
  return {
    w,
    pieces,
    lo,
    hi,
    slo: st.lo,
    shi: st.hi,
    combo: state.combo | 0,
    since: state.sinceClear | 0,
    stars: state.stars | 0,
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
function expand(ctx, depth, lo, hi, slo, shi, rem, combo, since, stars) {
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
      let nslo = slo | P.starLo[k];
      let nshi = shi | P.starHi[k];
      const rL = fullRowMask(nlo);
      const rH = fullRowMask(nhi);
      const cB = fullColByte(nlo, nhi);
      const lines = ((popcount(rL) + popcount(rH)) >>> 3) + popcount(cB);
      let ncombo = combo;
      let nsince = since;
      let nstars = stars;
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
        const cl = rL | colRep;
        const ch = rH | colRep;
        const collected = popcount(nslo & cl) + popcount(nshi & ch);
        if (collected > 0) {
          const room = MAX_STARS - stars;
          const gained = collected < room ? collected : room > 0 ? room : 0;
          nstars = stars + gained;
          reward += w.star * gained;
        }
        nlo &= ~cl;
        nhi &= ~ch;
        nslo &= ~cl;
        nshi &= ~ch;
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
      L.slo[n] = nslo;
      L.shi[n] = nshi;
      L.combo[n] = ncombo;
      L.since[n] = nsince;
      L.stars[n] = nstars;
      L.piece[n] = pi;
      L.lines[n] = lines;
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

// Strand info of the best line found by the last `complete` call.
let lastStrandMask = 0;

/**
 * Best value reachable by placing the pieces in `rem` from this position: rewards along the way
 * plus the final board's evaluation, minus `strand` per piece that cannot be placed.
 */
function complete(ctx, depth, lo, hi, slo, shi, rem, combo, since, stars) {
  if (rem === 0) {
    lastStrandMask = 0;
    return evaluateBits(lo, hi, ctx.w);
  }
  const n = expand(ctx, depth, lo, hi, slo, shi, rem, combo, since, stars);
  if (n === 0) {
    lastStrandMask = rem;
    return evaluateBits(lo, hi, ctx.w) - ctx.w.strand * popcount(rem);
  }
  const L = LEVELS[depth];
  let best = -Infinity;
  let bestMask = 0;
  // Is this the last piece? Then the child's static score is already its full value.
  const pieceCount = popcount(rem);
  if (pieceCount === 1) {
    for (let i = 0; i < n; i++) if (L.score[i] > best) best = L.score[i];
    lastStrandMask = 0;
    return best;
  }
  const count = selectTop(L, ctx.width);
  // Deeper calls only write LEVELS[depth + 1..], so L stays valid through this loop.
  for (let j = 0; j < count; j++) {
    const i = L.order[j];
    const v =
      L.reward[i] +
      complete(ctx, depth + 1, L.lo[i], L.hi[i], L.slo[i], L.shi[i],
        rem & ~(1 << L.piece[i]), L.combo[i], L.since[i], L.stars[i]);
    if (v > best) {
      best = v;
      bestMask = lastStrandMask;
    }
  }
  lastStrandMask = bestMask;
  return best;
}

/**
 * Root search shared by analyze() and bestMove(). Returns the roots best first (searched by value,
 * then the rest by static score) or null when there is no legal move.
 * `deepClears`: also search every line-clearing root, so its value and strand mask are known.
 */
function searchRoots(state, opts, deepClears) {
  const ctx = prepare(state, opts);
  const all = (1 << ctx.pieces.length) - 1;
  const n = expand(ctx, 0, ctx.lo, ctx.hi, ctx.slo, ctx.shi, all, ctx.combo, ctx.since, ctx.stars);
  if (n === 0) return { ctx, ordered: null };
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
      lo: R.lo[i], hi: R.hi[i], slo: R.slo[i], shi: R.shi[i],
      combo: R.combo[i], since: R.since[i], stars: R.stars[i],
      lines: R.lines[i],
      value: R.score[i],
      deep: false,
      strand: 0,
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
      if (deepClears && r.lines > 0) chosen.add(r);
    }
    for (const r of chosen) {
      r.value = r.reward +
        complete(ctx, 1, r.lo, r.hi, r.slo, r.shi, all & ~(1 << r.pi), r.combo, r.since, r.stars);
      r.strand = lastStrandMask;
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
  return { ctx, ordered: deep.concat(shallow) };
}

const toMove = (r) => ({ trayIndex: r.trayIndex, row: r.row, col: r.col, value: r.value });

/**
 * Full analysis: every legal move with a value, best first, plus how the best line ends.
 * @param {import('../core/index.js').GameState} state
 * @param {SearchOptions} [opts]
 * @returns {{ moves: Move[], strandedTrayIndexes: number[], nodes: number }}
 *   strandedTrayIndexes: tray slots that the best line could not place (empty when all fit).
 */
export function analyze(state, opts) {
  if (!state || !state.board || state.status === 'over') {
    return { moves: [], strandedTrayIndexes: [], nodes: 0 };
  }
  const { ctx, ordered } = searchRoots(state, opts, false);
  if (!ordered) return { moves: [], strandedTrayIndexes: [], nodes: ctx.nodes };
  const moves = ordered.map(toMove);
  const top = ordered[0];
  const stranded = [];
  for (let pi = 0; pi < ctx.pieces.length; pi++) {
    if (top.strand & (1 << pi)) stranded.push(ctx.pieces[pi].trayIndex);
  }
  return { moves, strandedTrayIndexes: stranded, nodes: ctx.nodes };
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
 * The move a Hint suggests, or null when no tray piece fits (or the game is over).
 * @param {import('../core/index.js').GameState} state
 * @param {SearchOptions} [opts]
 * @returns {Move|null}
 */
export function bestMove(state, opts) {
  if (!(opts && opts.forHint)) {
    const moves = analyze(state, opts).moves;
    return moves.length ? moves[0] : null;
  }
  if (!state || !state.board || state.status === 'over') return null;
  const { ordered } = searchRoots(state, opts, true);
  if (!ordered) return null;
  return toMove(hintChoice(ordered, Number.isFinite(opts.hintMargin) ? opts.hintMargin : HINT_CLEAR_MARGIN));
}

/**
 * The Hint's pick from searched roots (best first): a kid who pays a star for a hint should see the
 * obvious line clear rather than a quiet set-up move, unless the clear is a real mistake. So: among
 * line-clearing roots that strand no tray piece the best root would not strand and whose value is
 * within `margin` of the best, the one clearing the most lines (then the best value); else the best.
 */
function hintChoice(ordered, margin) {
  const best = ordered[0];
  let pick = best.lines > 0 ? best : null;
  for (let i = 0; i < ordered.length; i++) {
    const r = ordered[i];
    // Only searched roots have a trustworthy value and strand mask (all clears are searched).
    if (r.lines === 0 || (best.deep && !r.deep)) continue;
    if ((r.strand & ~best.strand) !== 0 || r.value < best.value - margin) continue;
    if (!pick || r.lines > pick.lines || (r.lines === pick.lines && r.value > pick.value)) pick = r;
  }
  return pick || best;
}
