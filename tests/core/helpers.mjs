// Shared helpers for core tests (not a test file itself).
import {
  Game, SHAPE_BY_ID, BOARD_SIZE, createBoard, findClears, applyClears, createRng,
} from '../../js/core/index.js';

/**
 * Board from 8 strings: '.' empty, '1'..'7' hue, '*' hue 1 with a star.
 * Missing rows are empty.
 */
export function boardFrom(lines) {
  const b = createBoard();
  for (let r = 0; r < BOARD_SIZE; r++) {
    const line = lines[r] || '';
    for (let c = 0; c < BOARD_SIZE; c++) {
      const ch = line[c] || '.';
      const i = r * BOARD_SIZE + c;
      if (ch === '*') { b.cells[i] = 1; b.stars[i] = 1; } else if (ch !== '.') b.cells[i] = Number(ch);
    }
  }
  return b;
}

let uidSeq = 1000;
/** A Piece of catalogue shape `id`. */
export function piece(id, { hue = 2, star = -1, uid } = {}) {
  const s = SHAPE_BY_ID[id];
  if (!s) throw new Error(`no shape ${id}`);
  return { uid: uid ?? uidSeq++, shapeId: id, hue, cells: s.cells.map((c) => [c[0], c[1]]), rows: s.rows, cols: s.cols, star };
}

/**
 * A Game in a hand-made position, built through serialize/deserialize.
 * @param {{ board?: string[], tray?: (object|null)[], stars?: number, combo?: number,
 *           sinceClear?: number, score?: number, seed?: number }} o
 */
export function gameWith(o = {}) {
  const g = new Game({ seed: o.seed ?? 1 });
  const d = g.serialize();
  if (o.board) d.board = boardFrom(o.board);
  if (o.tray) {
    d.tray = o.tray;
    const max = Math.max(0, ...o.tray.filter(Boolean).map((p) => p.uid));
    d.nextUid = Math.max(d.nextUid, max + 1);
  }
  for (const k of ['stars', 'combo', 'sinceClear', 'score']) if (o[k] !== undefined) d[k] = o[k];
  return Game.deserialize(JSON.parse(JSON.stringify(d)));
}

/** Random board with no full lines: each cell filled with probability p. */
export function randomBoard(rng, p) {
  let b = createBoard();
  for (let i = 0; i < b.cells.length; i++) if (rng.next() < p) b.cells[i] = 1 + rng.int(7);
  const cl = findClears(b);
  if (cl.rows.length || cl.cols.length) b = applyClears(b, cl).board;
  return b;
}

export function allMoves(state) {
  const out = [];
  state.tray.forEach((p, i) => {
    if (!p) return;
    for (let r = 0; r <= BOARD_SIZE - p.rows; r++) {
      for (let c = 0; c <= BOARD_SIZE - p.cols; c++) {
        let ok = true;
        for (const [dr, dc] of p.cells) if (state.board.cells[(r + dr) * BOARD_SIZE + c + dc]) { ok = false; break; }
        if (ok) out.push([i, r, c]);
      }
    }
  });
  return out;
}

export { createRng };
