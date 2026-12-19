// The Game: owns the state, applies actions, emits events. No DOM.
//
// State identity rule: `game.state` is one object for the life of the game. Each action replaces
// its fields with new values (new Board, new tray array, new stats object) and never mutates the
// old ones, so anyone holding a previous board/tray/piece still sees it unchanged.

import {
  BOARD_SIZE, TRAY_SIZE, HUE_COUNT, SWAP_COST, HINT_COST, MAX_STARS, COMBO_WINDOW, ALL_CLEAR_BONUS,
} from './constants.js';
import {
  createBoard, canPlace, placePiece, findClears, applyClears, previewPlacement, fitsAnywhere, isEmpty,
} from './board.js';
import { placementPoints, clearPoints } from './scoring.js';
import { createRng, randomSeed } from './rng.js';
import { dealTray, dealRescue } from './generator.js';

/** @typedef {import('./board.js').Board} Board */
/** @typedef {import('./board.js').Preview} Preview */
/** @typedef {import('./generator.js').Piece} Piece */
/** @typedef {[number, number]} Cell */
/** @typedef {{ placed: number, cellsPlaced: number, lines: number, clears: number, bestCombo: number,
 *              maxLines: number, stars: number, swaps: number, hints: number, allClears: number }} Stats */
/** @typedef {{
 *    mode: 'classic'|'daily', seed: number, board: Board, tray: (Piece|null)[],
 *    score: number, combo: number, sinceClear: number, stars: number,
 *    status: 'playing'|'over', stuck: boolean, turn: number, stats: Stats
 *  }} GameState */
/**
 * @typedef {(
 *   { type: 'invalid', action: 'place'|'swap'|'hint', reason: string } |
 *   { type: 'placed', trayIndex: number, piece: Piece, row: number, col: number, cells: Cell[], points: number } |
 *   { type: 'cleared', rows: number[], cols: number[], lines: number,
 *     cells: { row: number, col: number, hue: number, star: number }[], points: number, combo: number } |
 *   { type: 'stars', collected: number, gained: number, total: number, cells: Cell[] } |
 *   { type: 'allClear', points: number } |
 *   { type: 'comboLost', previous: number } |
 *   { type: 'score', score: number, delta: number } |
 *   { type: 'trayRefilled', tray: Piece[] } |
 *   { type: 'swap', trayIndex: number, oldPiece: Piece, newPiece: Piece, stars: number } |
 *   { type: 'hint', stars: number } |
 *   { type: 'stuck' } |
 *   { type: 'gameOver', score: number, stats: Stats }
 * )} GameEvent
 */

export const SAVE_VERSION = 1;

const MODES = ['classic', 'daily'];
const STAT_KEYS = ['placed', 'cellsPlaced', 'lines', 'clears', 'bestCombo', 'maxLines', 'stars', 'swaps',
  'hints', 'allClears'];

// Lets deserialize() build a Game without dealing a fresh tray.
const RESTORE = Symbol('restore');

function emptyStats() {
  return Object.fromEntries(STAT_KEYS.map((k) => [k, 0]));
}

/** Strings (e.g. date keys) become a stable uint32; numbers are coerced to uint32. */
function normaliseSeed(seed) {
  if (seed === undefined || seed === null) return randomSeed();
  if (typeof seed === 'string') {
    let h = 0x811c9dc5; // FNV-1a
    for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 0x01000193);
    return h >>> 0;
  }
  const n = Number(seed);
  if (!Number.isFinite(n)) throw new TypeError(`Game: bad seed ${seed}`);
  return Math.trunc(n) >>> 0;
}

function copyPiece(p) {
  return {
    uid: p.uid, shapeId: p.shapeId, hue: p.hue, cells: p.cells.map((c) => [c[0], c[1]]),
    rows: p.rows, cols: p.cols, star: p.star,
  };
}

/**
 * Internal fields of a Game. Underscore-prefixed ordinary properties (not `#private` members, which
 * Safari 14 and older cannot parse: one such module blanks the whole page). They are non-enumerable
 * so a Game still has no own enumerable keys, and they are internal: use the public API.
 *   _state   {GameState}  the live state object (also returned by `state`)
 *   _rng     the seeded generator
 *   _nextUid {number}     next piece uid
 *   _subs    {Set<(events: GameEvent[], state: GameState) => void>}
 */
function defineInternals(game) {
  for (const [key, value] of [['_state', null], ['_rng', null], ['_nextUid', 1], ['_subs', new Set()]]) {
    Object.defineProperty(game, key, { value, writable: true, enumerable: false, configurable: false });
  }
}

export class Game {
  /**
   * @param {{ mode?: 'classic'|'daily', seed?: number|string }} [opts]
   */
  constructor({ mode = 'classic', seed, [RESTORE]: restore } = {}) {
    defineInternals(this);
    if (restore) {
      this._rng = createRng(0);
      this._rng.setState(restore.rng);
      this._nextUid = restore.nextUid;
      this._state = restore.state;
      return;
    }
    if (!MODES.includes(mode)) throw new TypeError(`Game: unknown mode ${mode}`);
    const s = normaliseSeed(seed);
    this._rng = createRng(s);
    const board = createBoard();
    const tray = dealTray(board, this._rng, { turn: 0, score: 0, nextUid: this._nextUid });
    this._nextUid += tray.length;
    this._state = {
      mode, seed: s, board, tray, score: 0, combo: 0, sinceClear: 0, stars: 0,
      status: 'playing', stuck: false, turn: 0, stats: emptyStats(),
    };
  }

  /** @returns {GameState} the same object for the life of the game */
  get state() {
    return this._state;
  }

  /** @returns {boolean} */
  canPlace(trayIndex, row, col) {
    const piece = this._pieceAt(trayIndex);
    return !!piece && this._state.status === 'playing' && canPlace(this._state.board, piece, row, col);
  }

  /** @returns {Preview} */
  preview(trayIndex, row, col) {
    const piece = this._pieceAt(trayIndex);
    if (!piece) return { valid: false, cells: [], clears: { rows: [], cols: [] } };
    const p = previewPlacement(this._state.board, piece, row, col);
    if (this._state.status !== 'playing' && p.valid) return { valid: false, cells: p.cells, clears: { rows: [], cols: [] } };
    return p;
  }

  /** @returns {GameEvent[]} */
  place(trayIndex, row, col) {
    const s = this._state;
    if (s.status !== 'playing') return this._invalid('place', 'over');
    if (!Number.isInteger(trayIndex) || trayIndex < 0 || trayIndex >= s.tray.length) return this._invalid('place', 'badIndex');
    const piece = s.tray[trayIndex];
    if (!piece) return this._invalid('place', 'emptySlot');
    if (!Number.isInteger(row) || !Number.isInteger(col)) return this._invalid('place', 'badCell');
    if (!canPlace(s.board, piece, row, col)) return this._invalid('place', 'blocked');

    const events = [];
    let board = placePiece(s.board, piece, row, col);
    const placedCells = piece.cells.map(([r, c]) => [row + r, col + c]);
    const pPoints = placementPoints(piece);
    events.push({ type: 'placed', trayIndex, piece, row, col, cells: placedCells, points: pPoints });

    let { combo, sinceClear, stars } = s;
    let delta = pPoints;
    const stats = { ...s.stats };
    stats.placed += 1;
    stats.cellsPlaced += piece.cells.length;

    const clears = findClears(board);
    const lines = clears.rows.length + clears.cols.length;
    if (lines > 0) {
      combo += 1;
      sinceClear = 0;
      const res = applyClears(board, clears);
      board = res.board;
      const cPoints = clearPoints(lines, combo);
      delta += cPoints;
      events.push({
        type: 'cleared', rows: clears.rows, cols: clears.cols, lines, cells: res.cleared, points: cPoints, combo,
      });
      stats.lines += lines;
      stats.clears += 1;
      stats.bestCombo = Math.max(stats.bestCombo, combo);
      stats.maxLines = Math.max(stats.maxLines, lines);

      const starCells = res.cleared.filter((c) => c.star).map((c) => [c.row, c.col]);
      if (starCells.length > 0) {
        const gained = Math.min(starCells.length, MAX_STARS - stars);
        stars += gained;
        stats.stars += gained;
        events.push({ type: 'stars', collected: starCells.length, gained, total: stars, cells: starCells });
      }
      if (isEmpty(board)) {
        delta += ALL_CLEAR_BONUS;
        stats.allClears += 1;
        events.push({ type: 'allClear', points: ALL_CLEAR_BONUS });
      }
    } else {
      sinceClear += 1;
      if (sinceClear >= COMBO_WINDOW && combo > 0) {
        events.push({ type: 'comboLost', previous: combo });
        combo = 0;
      }
    }

    const score = s.score + delta;
    events.push({ type: 'score', score, delta });

    const turn = s.turn + 1;
    let tray = s.tray.slice();
    tray[trayIndex] = null;
    if (tray.every((p) => p === null)) {
      tray = dealTray(board, this._rng, { turn, score, nextUid: this._nextUid });
      this._nextUid += tray.length;
      events.push({ type: 'trayRefilled', tray: tray.slice() });
    }

    let status = 'playing';
    let stuck = false;
    if (!tray.some((p) => p && fitsAnywhere(board, p))) {
      if (stars >= SWAP_COST) {
        stuck = true;
        events.push({ type: 'stuck' });
      } else {
        status = 'over';
        events.push({ type: 'gameOver', score, stats });
      }
    }

    Object.assign(s, { board, tray, score, combo, sinceClear, stars, status, stuck, turn, stats });
    return this._emit(events);
  }

  /** Spend SWAP_COST stars to replace tray piece `trayIndex` with one that fits. @returns {GameEvent[]} */
  swap(trayIndex) {
    const s = this._state;
    if (s.status !== 'playing') return this._invalid('swap', 'over');
    if (!Number.isInteger(trayIndex) || trayIndex < 0 || trayIndex >= s.tray.length) return this._invalid('swap', 'badIndex');
    const oldPiece = s.tray[trayIndex];
    if (!oldPiece) return this._invalid('swap', 'emptySlot');
    if (s.stars < SWAP_COST) return this._invalid('swap', 'notEnoughStars');

    const newPiece = dealRescue(s.board, this._rng, this._nextUid);
    this._nextUid += 1;
    const tray = s.tray.slice();
    tray[trayIndex] = newPiece;
    const stars = s.stars - SWAP_COST;
    const stats = { ...s.stats, swaps: s.stats.swaps + 1 };
    Object.assign(s, { tray, stars, stuck: false, stats });
    return this._emit([{ type: 'swap', trayIndex, oldPiece, newPiece, stars }]);
  }

  /**
   * Spend HINT_COST stars. Only pays: the caller asks the ai module for the move.
   * Rejected while stuck (no move exists, so the star would buy nothing).
   * @returns {GameEvent[]}
   */
  hint() {
    const s = this._state;
    if (s.status !== 'playing') return this._invalid('hint', 'over');
    if (s.stuck) return this._invalid('hint', 'noMoves');
    if (s.stars < HINT_COST) return this._invalid('hint', 'notEnoughStars');
    const stars = s.stars - HINT_COST;
    const stats = { ...s.stats, hints: s.stats.hints + 1 };
    Object.assign(s, { stars, stats });
    return this._emit([{ type: 'hint', stars }]);
  }

  /**
   * @param {(events: GameEvent[], state: GameState) => void} fn
   * @returns {() => void} unsubscribe
   */
  subscribe(fn) {
    if (typeof fn !== 'function') throw new TypeError('subscribe: fn must be a function');
    this._subs.add(fn);
    return () => { this._subs.delete(fn); };
  }

  /** JSON-safe snapshot including rng state and uid counter. */
  serialize() {
    const s = this._state;
    return {
      v: SAVE_VERSION,
      mode: s.mode,
      seed: s.seed,
      rng: this._rng.getState(),
      nextUid: this._nextUid,
      board: { size: s.board.size, cells: s.board.cells.slice(), stars: s.board.stars.slice() },
      tray: s.tray.map((p) => (p ? copyPiece(p) : null)),
      score: s.score,
      combo: s.combo,
      sinceClear: s.sinceClear,
      stars: s.stars,
      status: s.status,
      stuck: s.stuck,
      turn: s.turn,
      stats: { ...s.stats },
    };
  }

  /**
   * Rebuild a game from serialize() output (also after a JSON round trip).
   * @returns {Game}
   * @throws {Error} on malformed or unsupported data
   */
  static deserialize(data) {
    const fail = (msg) => { throw new Error(`Game.deserialize: ${msg}`); };
    if (!data || typeof data !== 'object' || Array.isArray(data)) fail('not an object');
    if (data.v !== SAVE_VERSION) fail(`unsupported version ${data.v}`);
    if (!MODES.includes(data.mode)) fail('bad mode');
    const isU32 = (x) => Number.isInteger(x) && x >= 0 && x <= 0xffffffff;
    const isNat = (x) => Number.isSafeInteger(x) && x >= 0;
    if (!isU32(data.seed)) fail('bad seed');
    if (!isU32(data.rng)) fail('bad rng state');
    if (!isNat(data.nextUid) || data.nextUid < 1) fail('bad nextUid');

    const board = readBoard(data.board, fail);
    if (!Array.isArray(data.tray) || data.tray.length !== TRAY_SIZE) fail('bad tray');
    const tray = data.tray.map((p, i) => (p === null ? null : readPiece(p, fail, `tray[${i}]`)));
    const uids = tray.filter(Boolean).map((p) => p.uid);
    if (new Set(uids).size !== uids.length) fail('duplicate piece uid');
    if (uids.some((u) => u >= data.nextUid)) fail('piece uid >= nextUid');

    for (const k of ['score', 'combo', 'sinceClear', 'turn']) if (!isNat(data[k])) fail(`bad ${k}`);
    if (!Number.isInteger(data.stars) || data.stars < 0 || data.stars > MAX_STARS) fail('bad stars');
    if (data.status !== 'playing' && data.status !== 'over') fail('bad status');
    if (typeof data.stuck !== 'boolean') fail('bad stuck');
    if (!data.stats || typeof data.stats !== 'object') fail('bad stats');
    const stats = {};
    for (const k of STAT_KEYS) {
      if (!isNat(data.stats[k])) fail(`bad stats.${k}`);
      stats[k] = data.stats[k];
    }
    if (data.status === 'playing' && tray.every((p) => p === null)) fail('empty tray while playing');
    const full = findClears(board);
    if (full.rows.length || full.cols.length) fail('board has a full line');

    let { status, stuck } = data;
    if (status === 'over') {
      stuck = false;
    } else {
      // Keep the game actionable even if the save disagrees with the rules (e.g. hand-edited).
      const anyFits = tray.some((p) => p && fitsAnywhere(board, p));
      if (anyFits) stuck = false;
      else if (data.stars >= SWAP_COST) stuck = true;
      else { status = 'over'; stuck = false; }
    }

    const state = {
      mode: data.mode, seed: data.seed, board, tray, score: data.score, combo: data.combo,
      sinceClear: data.sinceClear, stars: data.stars, status, stuck, turn: data.turn, stats,
    };
    return new Game({ [RESTORE]: { rng: data.rng, nextUid: data.nextUid, state } });
  }

  /** @internal */
  _pieceAt(i) {
    const tray = this._state.tray;
    return Number.isInteger(i) && i >= 0 && i < tray.length ? tray[i] : null;
  }

  /** @internal */
  _invalid(action, reason) {
    return this._emit([{ type: 'invalid', action, reason }]);
  }

  /** @internal */
  _emit(events) {
    for (const fn of [...this._subs]) {
      try {
        fn(events, this._state);
      } catch (err) {
        // A broken subscriber must not break the game or the other subscribers.
        if (typeof console !== 'undefined') console.error('Game subscriber failed', err);
      }
    }
    return events;
  }
}

function readBoard(b, fail) {
  if (!b || typeof b !== 'object') fail('bad board');
  if (b.size !== BOARD_SIZE) fail('bad board size');
  const n = BOARD_SIZE * BOARD_SIZE;
  if (!Array.isArray(b.cells) || b.cells.length !== n) fail('bad board cells');
  if (!Array.isArray(b.stars) || b.stars.length !== n) fail('bad board stars');
  const cells = new Array(n);
  const stars = new Array(n);
  for (let i = 0; i < n; i++) {
    const v = b.cells[i];
    if (!Number.isInteger(v) || v < 0 || v > HUE_COUNT) fail(`bad board cell ${i}`);
    const st = b.stars[i];
    if (st !== 0 && st !== 1) fail(`bad board star ${i}`);
    if (st === 1 && v === 0) fail(`star on empty cell ${i}`);
    cells[i] = v;
    stars[i] = st;
  }
  return { size: BOARD_SIZE, cells, stars };
}

function readPiece(p, fail, where) {
  if (!p || typeof p !== 'object') fail(`${where}: not a piece`);
  if (!Number.isSafeInteger(p.uid) || p.uid < 1) fail(`${where}: bad uid`);
  if (typeof p.shapeId !== 'string' || !p.shapeId) fail(`${where}: bad shapeId`);
  if (!Number.isInteger(p.hue) || p.hue < 1 || p.hue > HUE_COUNT) fail(`${where}: bad hue`);
  if (!Number.isInteger(p.rows) || p.rows < 1 || p.rows > BOARD_SIZE) fail(`${where}: bad rows`);
  if (!Number.isInteger(p.cols) || p.cols < 1 || p.cols > BOARD_SIZE) fail(`${where}: bad cols`);
  if (!Array.isArray(p.cells) || p.cells.length < 1 || p.cells.length > p.rows * p.cols) fail(`${where}: bad cells`);
  const seen = new Set();
  let maxR = 0, maxC = 0, minR = Infinity, minC = Infinity;
  const cells = p.cells.map((c) => {
    if (!Array.isArray(c) || c.length !== 2 || !Number.isInteger(c[0]) || !Number.isInteger(c[1])) fail(`${where}: bad cell`);
    const [r, k] = c;
    if (r < 0 || k < 0 || r >= p.rows || k >= p.cols) fail(`${where}: cell out of bounds`);
    if (seen.has(r * 64 + k)) fail(`${where}: duplicate cell`);
    seen.add(r * 64 + k);
    maxR = Math.max(maxR, r); maxC = Math.max(maxC, k); minR = Math.min(minR, r); minC = Math.min(minC, k);
    return [r, k];
  });
  if (minR !== 0 || minC !== 0 || maxR !== p.rows - 1 || maxC !== p.cols - 1) fail(`${where}: cells not normalised`);
  if (!Number.isInteger(p.star) || p.star < -1 || p.star >= cells.length) fail(`${where}: bad star`);
  return { uid: p.uid, shapeId: p.shapeId, hue: p.hue, cells, rows: p.rows, cols: p.cols, star: p.star };
}
