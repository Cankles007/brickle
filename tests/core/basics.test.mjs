import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as core from '../../js/core/index.js';
import {
  SHAPES, SHAPE_BY_ID, createRng, placementPoints, clearPoints, BOARD_SIZE, TRAY_SIZE, HUE_COUNT,
  COMBO_WINDOW, ALL_CLEAR_BONUS,
} from '../../js/core/index.js';
import { piece } from './helpers.mjs';

test('constants match the contract', () => {
  assert.deepEqual(
    { BOARD_SIZE, TRAY_SIZE, HUE_COUNT, COMBO_WINDOW, ALL_CLEAR_BONUS },
    { BOARD_SIZE: 8, TRAY_SIZE: 3, HUE_COUNT: 7, COMBO_WINDOW: 3, ALL_CLEAR_BONUS: 300 },
  );
});

test('index exports the whole public API', () => {
  for (const name of ['SHAPES', 'SHAPE_BY_ID', 'createRng', 'createBoard', 'cloneBoard', 'canPlace', 'placePiece',
    'findClears', 'applyClears', 'previewPlacement', 'validPlacements', 'fitsAnywhere', 'isEmpty', 'filledCount',
    'placementPoints', 'clearPoints', 'dealTray', 'isTraySolvable', 'difficultyFor', 'Game', 'SAVE_VERSION']) {
    assert.ok(name in core, name);
  }
  assert.equal(core.SAVE_VERSION, 2);
  assert.deepEqual(Object.keys(core).sort(), [
    'ALL_CLEAR_BONUS', 'BOARD_SIZE', 'COMBO_WINDOW', 'Game', 'HUE_COUNT', 'SAVE_VERSION', 'SHAPES', 'SHAPE_BY_ID',
    'TRAY_SIZE', 'applyClears', 'canPlace', 'clearPoints', 'cloneBoard', 'createBoard', 'createRng', 'dealTray',
    'difficultyFor', 'filledCount', 'findClears', 'fitsAnywhere', 'isEmpty', 'isTraySolvable', 'placePiece',
    'placementPoints', 'previewPlacement', 'validPlacements',
  ], 'nothing else is exported');
  for (const fn of ['createRng', 'createBoard', 'dealTray', 'placementPoints', 'clearPoints']) {
    assert.equal(typeof core[fn], 'function');
  }
});

test('rng: deterministic, in range, serialisable through one uint32', () => {
  const a = createRng(123);
  const b = createRng(123);
  const xs = Array.from({ length: 1000 }, () => a.next());
  assert.deepEqual(xs, Array.from({ length: 1000 }, () => b.next()));
  for (const x of xs) assert.ok(x >= 0 && x < 1);
  assert.notDeepEqual(xs.slice(0, 5), Array.from({ length: 5 }, createRng(124).next));
  const st = a.getState();
  assert.ok(Number.isInteger(st) && st >= 0 && st <= 0xffffffff);
  const ahead = [a.next(), a.int(7), a.pick(['x', 'y', 'z'])];
  const c = createRng(999);
  c.setState(st);
  assert.deepEqual([c.next(), c.int(7), c.pick(['x', 'y', 'z'])], ahead);
  const counts = new Array(7).fill(0);
  const r = createRng(5);
  for (let i = 0; i < 7000; i++) counts[r.int(7)]++;
  for (const n of counts) assert.ok(n > 850 && n < 1150, `int(7) roughly uniform: ${counts}`);
});

test('shapes: catalogue is well-formed', () => {
  assert.ok(SHAPES.length >= 30 && SHAPES.length <= 40, `count ${SHAPES.length}`);
  const ids = new Set();
  const forms = new Set();
  for (const s of SHAPES) {
    assert.ok(!ids.has(s.id), `unique id ${s.id}`);
    ids.add(s.id);
    assert.equal(SHAPE_BY_ID[s.id], s);
    assert.ok([1, 2, 3].includes(s.tier));
    assert.ok(s.weight > 0);
    assert.ok(s.rows >= 1 && s.rows <= 5 && s.cols >= 1 && s.cols <= 5, `${s.id} bbox`);
    assert.equal(Math.min(...s.cells.map((c) => c[0])), 0);
    assert.equal(Math.min(...s.cells.map((c) => c[1])), 0);
    assert.equal(Math.max(...s.cells.map((c) => c[0])), s.rows - 1);
    assert.equal(Math.max(...s.cells.map((c) => c[1])), s.cols - 1);
    const key = s.cells.map((c) => c.join(',')).sort().join(' ');
    assert.ok(!forms.has(key), `${s.id} duplicates another shape`);
    forms.add(key);
    assert.equal(new Set(s.cells.map((c) => c.join(','))).size, s.cells.length);
  }
  // required families
  for (const id of ['dot', 'i2h', 'i2v', 'i3h', 'i3v', 'i4h', 'i4v', 'i5h', 'i5v', 'o2', 'o3', 'r23', 'r32',
    'c2tl', 'c2tr', 'c2bl', 'c2br', 'c3tl', 'c3tr', 'c3bl', 'c3br', 'tup', 'tdn', 'tlt', 'trt', 'sh', 'zh', 'd2a', 'd2b']) {
    assert.ok(SHAPE_BY_ID[id], id);
  }
  for (const t of [1, 2, 3]) assert.ok(SHAPES.some((s) => s.tier === t));
  assert.ok(Object.isFrozen(SHAPES) && Object.isFrozen(SHAPES[0]) && Object.isFrozen(SHAPES[0].cells));
});

test('scoring', () => {
  assert.equal(placementPoints(piece('o3')), 9);
  assert.equal(placementPoints(piece('dot')), 1);
  assert.equal(clearPoints(1, 1), 10);
  assert.equal(clearPoints(2, 1), 40);
  assert.equal(clearPoints(3, 2), 180);
  assert.equal(clearPoints(2, 5), 200);
  assert.equal(clearPoints(0, 3), 0);
});

test('scoring: the combo multiplier has no upper limit', () => {
  assert.equal(clearPoints(1, 9), 90);
  assert.equal(clearPoints(1, 10), 100);
  assert.equal(clearPoints(1, 11), 110);
  assert.equal(clearPoints(2, 250), 10000);
  assert.equal(clearPoints(3, 400), 10 * 9 * 400);
  for (let c = 1; c < 400; c++) assert.equal(clearPoints(2, c), 40 * c);
  // a combo below 1 still scores the plain 10 × n²
  assert.equal(clearPoints(2, 0), 40);
});
