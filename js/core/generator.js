// Tray dealing. This is where the game's feel lives:
//  - fair: at least one piece of a dealt tray always fits, and every piece can be played in some
//    order. For the first STRICT_TURNS placements (and often long after) the whole tray can be
//    placed in some order (clears between placements count);
//  - generous early: crowded boards get pieces that fit, and there is a regular "helper" piece
//    that completes one or more lines right now, favouring multi-line clears;
//  - big pieces on open boards; difficulty rises slowly with placements (see "Difficulty") so
//    every game ends eventually, sensible play lasts much longer than sloppy play;
//  - deterministic: only `board`, `ctx` and the rng are consulted, and all search budgets are
//    counted in steps (never time), so the same seed + same moves always deal the same pieces.
//
// Internally the board is a bitboard: one byte per row, bit c = column c. That keeps the
// fairness search (up to 3 levels of placements with clears) far below a millisecond typically.

import { BOARD_SIZE, TRAY_SIZE, HUE_COUNT, STAR_CHANCE } from './constants.js';
import { SHAPES } from './shapes.js';

/** @typedef {import('./board.js').Board} Board */
/** @typedef {{ uid: number, shapeId: string, hue: number, cells: [number, number][], rows: number,
 *              cols: number, star: number }} Piece */
/** @typedef {import('./rng.js').Rng} Rng */

const N = BOARD_SIZE;
const FULL = (1 << N) - 1;

/** Random tray candidates to try before building one constructively. */
const MAX_ATTEMPTS = 8;
/** fits() tests allowed for one solvability check, and for the whole deal. */
const CHECK_BUDGET = 12000;
const DEAL_BUDGET = 60000;

/** @typedef {{ h: number, w: number, masks: number[], n: number }} Fast */

function toFast(cells, rows, cols) {
  const masks = new Array(rows).fill(0);
  for (const [r, c] of cells) masks[r] |= 1 << c;
  return { h: rows, w: cols, masks, n: cells.length };
}

const FAST = SHAPES.map((s) => toFast(s.cells, s.rows, s.cols));
const SINGLE_INDEX = SHAPES.findIndex((s) => s.cells.length === 1);

function boardRows(board) {
  const rows = new Uint8Array(N);
  const size = board.size;
  for (let r = 0; r < N && r < size; r++) {
    let m = 0;
    for (let c = 0; c < N && c < size; c++) if (board.cells[r * size + c] !== 0) m |= 1 << c;
    rows[r] = m;
  }
  return rows;
}

function popcount8(x) {
  x = x - ((x >> 1) & 0x55);
  x = (x & 0x33) + ((x >> 2) & 0x33);
  return (x + (x >> 4)) & 0x0f;
}

function fits(rows, f, r, c) {
  const m = f.masks;
  for (let i = 0; i < f.h; i++) if (rows[r + i] & (m[i] << c)) return false;
  return true;
}

function anyFit(rows, f) {
  for (let r = 0; r <= N - f.h; r++) for (let c = 0; c <= N - f.w; c++) if (fits(rows, f, r, c)) return true;
  return false;
}

/** Place f at (r,c) on src, clear full lines, write into dst. Returns lines cleared. */
function placeClear(src, f, r, c, dst) {
  for (let i = 0; i < N; i++) dst[i] = src[i];
  for (let i = 0; i < f.h; i++) dst[r + i] |= f.masks[i] << c;
  let colFull = FULL;
  let rowFull = 0;
  let lines = 0;
  for (let i = 0; i < N; i++) {
    colFull &= dst[i];
    if (dst[i] === FULL) { rowFull |= 1 << i; lines++; }
  }
  if (rowFull === 0 && colFull === 0) return 0;
  lines += popcount8(colFull);
  const keep = ~colFull & FULL;
  for (let i = 0; i < N; i++) dst[i] = rowFull & (1 << i) ? 0 : dst[i] & keep;
  return lines;
}

/** Lines cleared by the best single placement of f (-1 if it does not fit). */
function bestLines(rows, f, scratch) {
  let best = -1;
  for (let r = 0; r <= N - f.h; r++) {
    for (let c = 0; c <= N - f.w; c++) {
      if (!fits(rows, f, r, c)) continue;
      const l = placeClear(rows, f, r, c, scratch);
      if (l > best) best = l;
    }
  }
  return best;
}

// Per-depth scratch buffers so the search does not allocate.
const BUFS = Array.from({ length: TRAY_SIZE + 1 }, () => new Uint8Array(N));

/**
 * Can every piece in `fs` be placed, in some order? 1 = yes, 0 = no, -1 = budget ran out.
 * Placements that clear lines are tried first: they free space, so solutions turn up sooner.
 */
function solve(rows, fs, used, depth, budget) {
  let remaining = 0;
  let last = -1;
  for (let i = 0; i < fs.length; i++) if (!(used & (1 << i))) { remaining++; last = i; }
  if (remaining === 0) return 1;
  if (remaining === 1) {
    budget.n -= 64;
    return anyFit(rows, fs[last]) ? 1 : 0;
  }
  const buf = BUFS[depth];
  let aborted = false;
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < fs.length; i++) {
      if (used & (1 << i)) continue;
      // Identical shapes are interchangeable: only branch on the first unused copy.
      let dup = false;
      for (let j = 0; j < i; j++) if (!(used & (1 << j)) && fs[j] === fs[i]) { dup = true; break; }
      if (dup) continue;
      const f = fs[i];
      for (let r = 0; r <= N - f.h; r++) {
        for (let c = 0; c <= N - f.w; c++) {
          if (--budget.n < 0) return -1;
          if (!fits(rows, f, r, c)) continue;
          const lines = placeClear(rows, f, r, c, buf);
          if ((pass === 0) !== (lines > 0)) continue;
          const res = solve(buf, fs, used | (1 << i), depth + 1, budget);
          if (res === 1) return 1;
          if (res === -1) aborted = true;
          if (budget.n < 0) return -1;
        }
      }
    }
  }
  return aborted ? -1 : 0;
}

/**
 * Whether all `pieces` (nulls ignored) can be placed on `board` in some order, taking clears
 * into account. Returns null when the search budget ran out before an answer was found.
 * @param {Board} board
 * @param {(Piece|null)[]} pieces
 * @param {number} [budget]
 * @returns {boolean|null}
 */
export function isTraySolvable(board, pieces, budget = 200000) {
  const fs = pieces.filter(Boolean).map((p) => toFast(p.cells, p.rows, p.cols));
  const res = solve(boardRows(board), fs, 0, 0, { n: budget });
  return res === -1 ? null : res === 1;
}

// --- Difficulty ---------------------------------------------------------------------------
// Driven by placements (ctx.turn), not score: score depends on skill and combos, so a score clock
// saturates at once for good players and barely moves for a kid. Placements tick at the same rate
// for everyone, so the same game length means the same pressure, and better play lasts longer.
//
// One clock, three levers that come in one after another (tuned with tools/simulate.mjs):
//  1. the piece mix blends from a generous, board-aware set into a blind set of big awkward
//     shapes, and helper pieces fade out (smoothstep over the ramp: slow start, slow finish);
//  2. after STRICT_TURNS the "all three placeable in some order" guarantee is dropped for a
//     growing share of trays (difficulty²); such trays still only hold pieces that fit the board
//     as dealt, so every piece could have been played;
//  3. overdrive (difficulty > 1): stars, i.e. Swaps, get scarcer, so even flawless play ends.

/** Placements at the start of every game with zero difficulty. */
export const GRACE_TURNS = 40;
/** Placements after the grace period over which difficulty climbs from 0 to 1. */
export const RAMP_TURNS = 500;
/** Every tray dealt before this many placements is fully placeable in some order. */
export const STRICT_TURNS = 100;
/** In overdrive the star rate falls linearly, over one more ramp, to this fraction of STAR_CHANCE. */
const STAR_FLOOR = 0.4;

/**
 * Difficulty for a game that has made `turn` placements: 0 for the first GRACE_TURNS, then
 * rising linearly; 1 at GRACE_TURNS + RAMP_TURNS (540), and it keeps rising after that.
 * @param {number} turn
 * @returns {number} >= 0, unbounded
 */
export function difficultyFor(turn) {
  const x = Math.max(0, Number(turn) || 0) - GRACE_TURNS;
  return x <= 0 ? 0 : x / RAMP_TURNS;
}

/**
 * Chance that the tray dealt at `turn` is only "fair" (every piece fits the board as dealt)
 * rather than "solvable" (all three can be placed in some order). 0 before STRICT_TURNS.
 * @param {number} turn
 */
export function relaxChance(turn) {
  if (!(turn >= STRICT_TURNS)) return 0;
  const d = difficultyFor(turn);
  return Math.min(1, d * d);
}

/**
 * Chance that a dealt piece carries a star at `turn`: STAR_CHANCE until difficulty 1, then
 * falling linearly to STAR_FLOOR × STAR_CHANCE over the next RAMP_TURNS placements.
 * @param {number} turn
 */
export function starChanceFor(turn) {
  const over = clamp(difficultyFor(turn) - 1, 0, 1);
  return STAR_CHANCE * (1 - (1 - STAR_FLOOR) * over);
}

function clamp(x, lo, hi) {
  return x < lo ? lo : x > hi ? hi : x;
}

/** The generous, board-aware weights of the early game (difficulty 0). */
function generousWeights(fill, fitsNow) {
  const open = clamp((0.3 - fill) / 0.3, 0, 1);     // 1 on an empty board
  const crowd = clamp((fill - 0.35) / 0.35, 0, 1);  // 1 at 70% full
  const t1 = 1 + 1.0 * crowd;
  const t3 = Math.max(0.15, 1 + 0.9 * open - 0.6 * crowd);
  // Shapes that do not fit now might still fit after a clear, but are rarely useful early on.
  return SHAPES.map((s, i) => s.weight * (s.tier === 1 ? t1 : s.tier === 3 ? t3 : 1) * (fitsNow[i] ? 1 : 0.3));
}

/** The blind late-game distribution (sums to 1): ignores the board, ~87% big awkward shapes. */
const HARD_TIER = [0, 0.02, 0.2, 3];
const HARD = (() => {
  const w = SHAPES.map((s) => s.weight * HARD_TIER[s.tier]);
  const t = w.reduce((a, x) => a + x, 0);
  return w.map((x) => x / t);
})();

/** Share of the hard distribution in the mix at difficulty `diff`: smoothstep, 0 → 1. */
function hardMix(diff) {
  const d = clamp(diff, 0, 1);
  return d * d * (3 - 2 * d);
}

const TOTAL_WEIGHT = SHAPES.reduce((a, s) => a + s.weight, 0);

/**
 * Weights for this board and difficulty: a probability mix of the generous and hard sets,
 * scaled to the catalogue's total weight (constructiveTray's floor is relative to `s.weight`).
 */
function shapeWeights(fill, diff, fitsNow) {
  const g = generousWeights(fill, fitsNow);
  const m = hardMix(diff);
  if (m <= 0) return g;
  let t = 0;
  for (const x of g) t += x;
  return g.map((x, i) => TOTAL_WEIGHT * ((1 - m) * (x / t) + m * HARD[i]));
}

function weightedIndex(rng, weights) {
  let total = 0;
  for (let i = 0; i < weights.length; i++) total += weights[i];
  if (total <= 0) return -1;
  let x = rng.next() * total;
  for (let i = 0; i < weights.length; i++) {
    x -= weights[i];
    if (x < 0 && weights[i] > 0) return i;
  }
  for (let i = weights.length - 1; i >= 0; i--) if (weights[i] > 0) return i;
  return -1;
}

/** Chance that one slot is a "helper" that clears lines right now. */
function helperChance(fill, diff) {
  return (0.55 + (fill > 0.45 ? 0.2 : 0)) * (1 - hardMix(diff));
}

/** Pick a helper shape (clears >= 1 line now), favouring multi-line clears. -1 if none. */
function pickHelper(rng, lines, weights) {
  const w = SHAPES.map((s, i) => (lines[i] > 0 ? s.weight * lines[i] * lines[i] * (weights[i] > 0 ? 1 : 0) : 0));
  return weightedIndex(rng, w);
}

/** One random candidate tray, as shape indices. */
function randomTray(rng, weights, lines, fill, diff, ease) {
  const w = weights.slice();
  if (ease > 0) {
    // Later attempts lean on easy shapes so a fair tray turns up quickly on tight boards.
    for (let i = 0; i < w.length; i++) {
      const tier = SHAPES[i].tier;
      w[i] *= lines[i] < 0 ? 1 - ease : tier === 3 ? 1 - 0.7 * ease : tier === 1 ? 1 + ease : 1;
    }
  }
  const out = [];
  if (rng.next() < helperChance(fill, diff)) {
    const h = pickHelper(rng, lines, w);
    if (h >= 0) { out.push(h); w[h] *= 0.25; }
  }
  while (out.length < TRAY_SIZE) {
    let i = weightedIndex(rng, w);
    if (i < 0) i = SINGLE_INDEX;
    out.push(i);
    w[i] *= 0.3; // the same shape twice in a tray is fine, three times is dull
  }
  return out;
}

/**
 * Build a tray that is placeable by construction: pick each piece among shapes that fit the
 * board left by the previous ones (each put where it clears the most lines). Used when random
 * candidates keep failing, i.e. on very tight boards.
 */
function constructiveTray(rng, rows, weights) {
  let cur = Uint8Array.from(rows);
  const next = new Uint8Array(N);
  const out = [];
  while (out.length < TRAY_SIZE) {
    const w = SHAPES.map((s, i) => (anyFit(cur, FAST[i]) ? Math.max(weights[i], 0.05 * s.weight) : 0));
    for (const j of out) w[j] *= 0.3;
    let i = weightedIndex(rng, w);
    if (i < 0) i = SINGLE_INDEX; // only possible on an impossible (full, unclearable) board
    out.push(i);
    // Put it where it clears the most lines (first such spot) to model a sensible player.
    const f = FAST[i];
    let best = -1, br = -1, bc = -1;
    for (let r = 0; r <= N - f.h; r++) {
      for (let c = 0; c <= N - f.w; c++) {
        if (!fits(cur, f, r, c)) continue;
        const l = placeClear(cur, f, r, c, next);
        if (l > best) { best = l; br = r; bc = c; }
      }
    }
    if (best >= 0) {
      placeClear(cur, f, br, bc, next);
      cur = Uint8Array.from(next);
    }
  }
  return out;
}

function shuffleInPlace(rng, arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = rng.int(i + 1);
    const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
  }
  return arr;
}

/** Make a Piece from a catalogue shape. Draws the star from the rng; hue is given. */
function makePiece(shape, uid, hue, rng, starChance = STAR_CHANCE) {
  const star = rng.next() < starChance ? rng.int(shape.cells.length) : -1;
  return {
    uid,
    shapeId: shape.id,
    hue,
    cells: shape.cells.map((c) => [c[0], c[1]]),
    rows: shape.rows,
    cols: shape.cols,
    star,
  };
}

/**
 * Deal a fresh tray of TRAY_SIZE pieces for `board`.
 * @param {Board} board
 * @param {Rng} rng
 * @param {{ turn?: number, score?: number, nextUid?: number }} [ctx] difficulty comes from
 *   `turn` (placements so far); `score` is accepted for compatibility and ignored
 * @returns {Piece[]} uids are ctx.nextUid, +1, +2
 */
export function dealTray(board, rng, ctx = {}) {
  const turn = Math.max(0, Number(ctx.turn) || 0);
  const nextUid = Number.isInteger(ctx.nextUid) ? ctx.nextUid : 1;
  const rows = boardRows(board);
  let filled = 0;
  for (let i = 0; i < N; i++) filled += popcount8(rows[i]);
  const fill = filled / (N * N);
  const diff = difficultyFor(turn);

  const scratch = new Uint8Array(N);
  const lines = FAST.map((f) => bestLines(rows, f, scratch)); // -1 = does not fit now
  const weights = shapeWeights(fill, diff, lines.map((l) => l >= 0));

  let chosen = null;
  const relax = relaxChance(turn);
  if (relax > 0 && rng.next() < relax) {
    // Fair, not guaranteed: every piece fits right now (so each could be played first), but
    // perhaps not all three together. No search needed.
    const fitW = weights.map((w, i) => (lines[i] >= 0 ? w : 0));
    chosen = randomTray(rng, fitW, lines, fill, diff, 0);
  } else {
    const total = { n: DEAL_BUDGET };
    for (let attempt = 0; attempt < MAX_ATTEMPTS && total.n > 0; attempt++) {
      const ease = attempt / (MAX_ATTEMPTS - 1);
      const cand = randomTray(rng, weights, lines, fill, diff, ease);
      const budget = { n: Math.min(CHECK_BUDGET, total.n) };
      const res = solve(rows, cand.map((i) => FAST[i]), 0, 0, budget);
      total.n -= Math.min(CHECK_BUDGET, total.n) - Math.max(0, budget.n);
      if (res === 1) { chosen = cand; break; }
    }
    if (!chosen) chosen = constructiveTray(rng, rows, weights);
  }
  shuffleInPlace(rng, chosen);

  // Three different hues per tray so pieces are easy to tell apart.
  const hues = shuffleInPlace(rng, Array.from({ length: HUE_COUNT }, (_, i) => i + 1));
  const starChance = starChanceFor(turn);
  return chosen.map((si, k) => makePiece(SHAPES[si], nextUid + k, hues[k % HUE_COUNT], rng, starChance));
}

/**
 * A single piece that fits `board`, chosen to be helpful (line clearers strongly favoured).
 * @param {Board} board
 * @param {Rng} rng
 * @param {number} uid
 * @returns {Piece}
 */
export function dealRescue(board, rng, uid) {
  const rows = boardRows(board);
  const scratch = new Uint8Array(N);
  const w = SHAPES.map((s, i) => {
    const l = bestLines(rows, FAST[i], scratch);
    if (l < 0) return 0;
    return s.weight * (1 + 2 * l + 3 * l * l) * (s.tier === 3 ? 0.7 : 1);
  });
  let i = weightedIndex(rng, w);
  if (i < 0) i = SINGLE_INDEX; // board has no empty cell: cannot happen in play
  const hue = 1 + rng.int(HUE_COUNT);
  return makePiece(SHAPES[i], uid, hue, rng);
}
