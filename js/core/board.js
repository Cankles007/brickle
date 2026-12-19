// Board operations. Pure: arguments are never mutated, every change returns a new Board.

import { BOARD_SIZE } from './constants.js';

/** @typedef {[number, number]} Cell */
/** @typedef {{ size: number, cells: number[], stars: number[] }} Board
 *  row-major arrays of length size*size. cells[i] = 0 or hue 1..7. stars[i] = 0|1. */
/** @typedef {{ rows: number[], cols: number[] }} Clears */
/** @typedef {{ valid: boolean, cells: Cell[], clears: Clears }} Preview */
/** @typedef {{ row: number, col: number, hue: number, star: number }} ClearedCell  star = 0|1 */

/** @returns {Board} an empty BOARD_SIZE × BOARD_SIZE board */
export function createBoard() {
  const n = BOARD_SIZE * BOARD_SIZE;
  return { size: BOARD_SIZE, cells: new Array(n).fill(0), stars: new Array(n).fill(0) };
}

/** @returns {Board} */
export function cloneBoard(board) {
  return { size: board.size, cells: board.cells.slice(), stars: board.stars.slice() };
}

/**
 * Can `piece` go with its [0,0] corner at (row, col)? Out of bounds or overlapping → false.
 * @returns {boolean}
 */
export function canPlace(board, piece, row, col) {
  if (!board || !piece || !Number.isInteger(row) || !Number.isInteger(col)) return false;
  const size = board.size;
  const cells = piece.cells;
  for (let i = 0; i < cells.length; i++) {
    const r = row + cells[i][0];
    const c = col + cells[i][1];
    if (r < 0 || c < 0 || r >= size || c >= size) return false;
    if (board.cells[r * size + c] !== 0) return false;
  }
  return cells.length > 0;
}

/**
 * Put the piece on a copy of the board. The piece's star (if any) is copied onto its cell.
 * @returns {Board}
 * @throws {Error} when the piece cannot be placed there
 */
export function placePiece(board, piece, row, col) {
  if (!canPlace(board, piece, row, col)) {
    throw new Error(`placePiece: cannot place ${piece && piece.shapeId} at ${row},${col}`);
  }
  const next = cloneBoard(board);
  const size = board.size;
  for (let i = 0; i < piece.cells.length; i++) {
    const idx = (row + piece.cells[i][0]) * size + (col + piece.cells[i][1]);
    next.cells[idx] = piece.hue;
    next.stars[idx] = i === piece.star ? 1 : 0;
  }
  return next;
}

/**
 * Full rows and columns, each ascending.
 * @returns {Clears}
 */
export function findClears(board) {
  const size = board.size;
  const cells = board.cells;
  const rows = [];
  const cols = [];
  for (let r = 0; r < size; r++) {
    let full = true;
    for (let c = 0; c < size; c++) {
      if (cells[r * size + c] === 0) { full = false; break; }
    }
    if (full) rows.push(r);
  }
  for (let c = 0; c < size; c++) {
    let full = true;
    for (let r = 0; r < size; r++) {
      if (cells[r * size + c] === 0) { full = false; break; }
    }
    if (full) cols.push(c);
  }
  return { rows, cols };
}

/**
 * Empty the given lines. A cell shared by a cleared row and column is reported once.
 * Only non-empty cells are reported. Order: cleared rows top to bottom (left to right within a
 * row), then the remaining cells of cleared columns left to right (top to bottom within a column).
 * @param {Board} board
 * @param {Clears} clears
 * @returns {{ board: Board, cleared: ClearedCell[] }}
 */
export function applyClears(board, clears) {
  const size = board.size;
  const next = cloneBoard(board);
  const cleared = [];
  const take = (r, c) => {
    const idx = r * size + c;
    if (next.cells[idx] === 0) return; // already taken (shared cell) or empty
    cleared.push({ row: r, col: c, hue: next.cells[idx], star: next.stars[idx] ? 1 : 0 });
    next.cells[idx] = 0;
    next.stars[idx] = 0;
  };
  for (const r of clears.rows) for (let c = 0; c < size; c++) take(r, c);
  for (const c of clears.cols) for (let r = 0; r < size; r++) take(r, c);
  return { board: next, cleared };
}

/**
 * What would happen if `piece` were dropped at (row, col).
 * cells: absolute covered cells ([] if any is out of bounds); clears: lines that would complete.
 * @returns {Preview}
 */
export function previewPlacement(board, piece, row, col) {
  const none = { rows: [], cols: [] };
  if (!board || !piece || !Number.isInteger(row) || !Number.isInteger(col)) {
    return { valid: false, cells: [], clears: none };
  }
  const size = board.size;
  const cells = [];
  for (const [dr, dc] of piece.cells) {
    const r = row + dr;
    const c = col + dc;
    if (r < 0 || c < 0 || r >= size || c >= size) return { valid: false, cells: [], clears: none };
    cells.push([r, c]);
  }
  if (!canPlace(board, piece, row, col)) return { valid: false, cells, clears: none };
  return { valid: true, cells, clears: findClears(placePiece(board, piece, row, col)) };
}

/**
 * All origins where the piece fits, row-major.
 * @returns {Cell[]}
 */
export function validPlacements(board, piece) {
  const out = [];
  const maxR = board.size - piece.rows;
  const maxC = board.size - piece.cols;
  for (let r = 0; r <= maxR; r++) {
    for (let c = 0; c <= maxC; c++) {
      if (canPlace(board, piece, r, c)) out.push([r, c]);
    }
  }
  return out;
}

/** @returns {boolean} */
export function fitsAnywhere(board, piece) {
  const maxR = board.size - piece.rows;
  const maxC = board.size - piece.cols;
  for (let r = 0; r <= maxR; r++) {
    for (let c = 0; c <= maxC; c++) {
      if (canPlace(board, piece, r, c)) return true;
    }
  }
  return false;
}

/** @returns {boolean} */
export function isEmpty(board) {
  for (let i = 0; i < board.cells.length; i++) if (board.cells[i] !== 0) return false;
  return true;
}

/** @returns {number} number of filled cells */
export function filledCount(board) {
  let n = 0;
  for (let i = 0; i < board.cells.length; i++) if (board.cells[i] !== 0) n++;
  return n;
}
