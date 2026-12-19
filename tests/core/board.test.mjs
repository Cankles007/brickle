import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createBoard, cloneBoard, canPlace, placePiece, findClears, applyClears, previewPlacement,
  validPlacements, fitsAnywhere, isEmpty, filledCount, BOARD_SIZE,
} from '../../js/core/index.js';
import { boardFrom, piece } from './helpers.mjs';

test('createBoard is empty 8x8 with plain arrays', () => {
  const b = createBoard();
  assert.equal(b.size, BOARD_SIZE);
  assert.equal(b.cells.length, 64);
  assert.equal(b.stars.length, 64);
  assert.ok(Array.isArray(b.cells) && Array.isArray(b.stars));
  assert.ok(isEmpty(b));
  assert.equal(filledCount(b), 0);
  assert.notEqual(createBoard().cells, b.cells);
});

test('cloneBoard copies deeply', () => {
  const b = boardFrom(['1*']);
  const c = cloneBoard(b);
  assert.deepEqual(c, b);
  assert.notEqual(c.cells, b.cells);
  assert.notEqual(c.stars, b.stars);
});

test('canPlace: bounds, overlap, bad coordinates', () => {
  const b = boardFrom(['..3']);
  const h3 = piece('i3h');
  assert.equal(canPlace(b, h3, 1, 0), true);
  assert.equal(canPlace(b, h3, 0, 0), false, 'overlaps');
  assert.equal(canPlace(b, h3, 0, 3), true);
  assert.equal(canPlace(b, h3, 0, 5), true);
  assert.equal(canPlace(b, h3, 0, 6), false, 'off right edge');
  assert.equal(canPlace(b, h3, 8, 0), false, 'off bottom');
  assert.equal(canPlace(b, h3, -1, 0), false);
  assert.equal(canPlace(b, h3, 1.5, 0), false);
  assert.equal(canPlace(b, h3, NaN, 0), false);
  assert.equal(canPlace(b, h3, '1', 0), false);
  // corner shapes: the empty part of the bounding box may overlap filled cells
  const corner = piece('c2br'); // .# / ##
  const b2 = boardFrom(['1']);
  assert.equal(canPlace(b2, corner, 0, 0), true);
});

test('placePiece: new board, hue + star copied, argument untouched, throws when invalid', () => {
  const b = createBoard();
  const before = JSON.stringify(b);
  const p = piece('o2', { hue: 5, star: 2 });
  const pBefore = JSON.stringify(p);
  const n = placePiece(b, p, 3, 4);
  assert.notEqual(n, b);
  assert.equal(JSON.stringify(b), before);
  assert.equal(JSON.stringify(p), pBefore);
  assert.equal(filledCount(n), 4);
  for (const [r, c] of [[3, 4], [3, 5], [4, 4], [4, 5]]) assert.equal(n.cells[r * 8 + c], 5);
  // cells[2] of o2 is [1,0] → board (4,4)
  assert.equal(n.stars[4 * 8 + 4], 1);
  assert.equal(n.stars.reduce((a, x) => a + x, 0), 1);
  assert.throws(() => placePiece(n, p, 3, 4));
  assert.throws(() => placePiece(n, p, 7, 7));
});

test('findClears finds full rows and columns ascending', () => {
  const b = boardFrom([
    '11111111',
    '1.......',
    '11111111',
    '1.......',
    '1.......',
    '1.......',
    '1.......',
    '1.......',
  ]);
  assert.deepEqual(findClears(b), { rows: [0, 2], cols: [0] });
  assert.deepEqual(findClears(createBoard()), { rows: [], cols: [] });
});

test('applyClears: shared cells reported once, stars carried, input untouched', () => {
  const b = boardFrom([
    '2.......',
    '2.......',
    '2.......',
    '3333*333',
    '2.......',
    '2.......',
    '*.......',
    '2.......',
  ]);
  const clears = findClears(b);
  assert.deepEqual(clears, { rows: [3], cols: [0] });
  const before = JSON.stringify(b);
  const { board, cleared } = applyClears(b, clears);
  assert.equal(JSON.stringify(b), before);
  assert.equal(cleared.length, 15, '8 + 8 - 1 shared');
  const keys = new Set(cleared.map((c) => `${c.row},${c.col}`));
  assert.equal(keys.size, 15);
  assert.ok(isEmpty(board));
  assert.equal(board.stars.reduce((a, x) => a + x, 0), 0);
  const starred = cleared.filter((c) => c.star).map((c) => [c.row, c.col]);
  assert.deepEqual(starred.sort(), [[3, 4], [6, 0]].sort());
  const shared = cleared.find((c) => c.row === 3 && c.col === 0);
  assert.equal(shared.hue, 3);
  // row cells first, in order
  assert.deepEqual(cleared.slice(0, 8).map((c) => c.col), [0, 1, 2, 3, 4, 5, 6, 7]);
  for (const c of cleared) assert.deepEqual(Object.keys(c).sort(), ['col', 'hue', 'row', 'star']);
});

test('applyClears: 2 rows + 2 cols clears 28 distinct cells', () => {
  const lines = [];
  for (let r = 0; r < 8; r++) lines.push(r < 2 ? '11111111' : '11......');
  const b = boardFrom(lines);
  const res = applyClears(b, findClears(b));
  assert.equal(res.cleared.length, 16 + 16 - 4);
  assert.ok(isEmpty(res.board));
});

test('previewPlacement: out of bounds, blocked, valid with clears', () => {
  const b = boardFrom(['1111111.', '.......1']);
  const v2 = piece('i2v');
  assert.deepEqual(previewPlacement(b, v2, 7, 0), { valid: false, cells: [], clears: { rows: [], cols: [] } });
  const blocked = previewPlacement(b, v2, 0, 0);
  assert.equal(blocked.valid, false);
  assert.deepEqual(blocked.cells, [[0, 0], [1, 0]]);
  assert.deepEqual(blocked.clears, { rows: [], cols: [] });
  const dot = piece('dot');
  const ok = previewPlacement(b, dot, 0, 7);
  assert.deepEqual(ok, { valid: true, cells: [[0, 7]], clears: { rows: [0], cols: [] } });
  const none = previewPlacement(b, dot, 3, 3);
  assert.deepEqual(none, { valid: true, cells: [[3, 3]], clears: { rows: [], cols: [] } });
  assert.equal(previewPlacement(b, dot, 0.5, 0).valid, false);
});

test('validPlacements and fitsAnywhere', () => {
  const b = createBoard();
  assert.equal(validPlacements(b, piece('dot')).length, 64);
  assert.equal(validPlacements(b, piece('i5h')).length, 8 * 4);
  assert.equal(validPlacements(b, piece('o3')).length, 36);
  assert.deepEqual(validPlacements(b, piece('i5h'))[0], [0, 0]);
  // checkerboard: no 2-cell line or square fits; a dot and a diagonal do
  const lines = [];
  for (let r = 0; r < 8; r++) lines.push(r % 2 ? '1.1.1.1.' : '.1.1.1.1');
  const cb = boardFrom(lines);
  assert.equal(fitsAnywhere(cb, piece('dot')), true);
  assert.equal(fitsAnywhere(cb, piece('i2h')), false);
  assert.equal(fitsAnywhere(cb, piece('o2')), false);
  assert.equal(fitsAnywhere(cb, piece('d2a')), true);
  assert.equal(validPlacements(cb, piece('i2v')).length, 0);
});

test('isEmpty / filledCount', () => {
  const b = boardFrom(['1', '.2', '..*']);
  assert.equal(isEmpty(b), false);
  assert.equal(filledCount(b), 3);
});
