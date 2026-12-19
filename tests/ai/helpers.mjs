// Test helpers for the AI module: build boards from ASCII art and pieces from catalogue shapes.
import {
  SHAPE_BY_ID, createBoard, placePiece, findClears, applyClears, canPlace,
} from '../../js/core/index.js';

/** '#' = filled, '*' = filled with a star, anything else empty. 8 strings of 8 chars. */
export function boardFrom(art) {
  if (art.length !== 8 || art.some((row) => row.length !== 8)) throw new Error('boardFrom: need 8×8 art');
  const b = createBoard();
  art.forEach((row, r) => [...row].forEach((ch, c) => {
    if (ch === '#' || ch === '*') b.cells[r * 8 + c] = 1 + ((r + c) % 7);
    if (ch === '*') b.stars[r * 8 + c] = 1;
  }));
  return b;
}

let uid = 100;
export function piece(shapeId, star = -1) {
  const s = SHAPE_BY_ID[shapeId];
  if (!s) throw new Error(`no shape ${shapeId}`);
  return { uid: uid++, shapeId, hue: 3, cells: s.cells.map((c) => [c[0], c[1]]), rows: s.rows, cols: s.cols, star };
}

/** A GameState-shaped object. tray: shape ids or null. */
export function stateOf(art, tray, extra = {}) {
  return {
    mode: 'classic', seed: 1, board: Array.isArray(art) ? boardFrom(art) : art,
    tray: tray.map((t) => (t === null ? null : typeof t === 'string' ? piece(t) : t)),
    score: 0, combo: 0, sinceClear: 0, stars: 0, status: 'playing', stuck: false, turn: 0,
    stats: {}, ...extra,
  };
}

/** Lines a move would clear. */
export function linesOf(state, move) {
  const b = placePiece(state.board, state.tray[move.trayIndex], move.row, move.col);
  const f = findClears(b);
  return f.rows.length + f.cols.length;
}

/** Board after a move, clears resolved. */
export function boardAfter(board, p, row, col) {
  const b = placePiece(board, p, row, col);
  return applyClears(b, findClears(b)).board;
}

/** Brute-force "can all pieces be placed in some order" with the core board functions. */
export function bruteSolvable(board, pieces) {
  const rest = pieces.filter(Boolean);
  if (!rest.length) return true;
  for (let i = 0; i < rest.length; i++) {
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        if (!canPlace(board, rest[i], r, c)) continue;
        if (bruteSolvable(boardAfter(board, rest[i], r, c), rest.filter((_, j) => j !== i))) return true;
      }
    }
  }
  return false;
}

export function art(board) {
  const out = [];
  for (let r = 0; r < 8; r++) out.push(board.cells.slice(r * 8, r * 8 + 8).map((x) => (x ? '#' : '.')).join(''));
  return out.join('\n');
}
