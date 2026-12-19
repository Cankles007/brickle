import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  Game, fitsAnywhere, isEmpty, findClears, ALL_CLEAR_BONUS, TRAY_SIZE, SAVE_VERSION, createRng, dealTray,
} from '../../js/core/index.js';
import { gameWith, piece, boardFrom } from './helpers.mjs';

const types = (events) => events.map((e) => e.type);
const snapshot = (g) => JSON.stringify(g.serialize());
const CHECKER = Array.from({ length: 8 }, (_, r) => (r % 2 ? '1.1.1.1.' : '.1.1.1.1'));

test('new game: initial state shape', () => {
  const g = new Game({ seed: 7 });
  const s = g.state;
  assert.deepEqual(Object.keys(s), ['mode', 'seed', 'board', 'tray', 'score', 'combo', 'sinceClear', 'status',
    'turn', 'stats']);
  assert.equal(s.mode, 'classic');
  assert.equal(s.seed, 7);
  assert.ok(isEmpty(s.board));
  assert.equal(s.tray.length, TRAY_SIZE);
  assert.deepEqual(s.tray.map((p) => p.uid), [1, 2, 3]);
  assert.deepEqual([s.score, s.combo, s.sinceClear, s.status, s.turn], [0, 0, 0, 'playing', 0]);
  assert.deepEqual(s.stats, { placed: 0, cellsPlaced: 0, lines: 0, clears: 0, bestCombo: 0, maxLines: 0,
    allClears: 0 });
  assert.deepEqual(Object.keys(s.board), ['size', 'cells']);
  for (const p of s.tray) {
    assert.deepEqual(Object.keys(p), ['uid', 'shapeId', 'hue', 'cells', 'rows', 'cols']);
  }
});

test('constructor: modes and seeds', () => {
  assert.equal(new Game({ mode: 'daily', seed: 3 }).state.mode, 'daily');
  assert.equal(new Game().state.mode, 'classic');
  assert.throws(() => new Game({ mode: 'zen' }));
  const s = new Game().state.seed;
  assert.ok(Number.isInteger(s) && s >= 0 && s <= 0xffffffff);
  assert.equal(new Game({ seed: '2026-12-18' }).state.seed, new Game({ seed: '2026-12-18' }).state.seed);
  assert.equal(new Game({ seed: -1 }).state.seed, 0xffffffff);
  assert.deepEqual(new Game({ seed: 99 }).serialize(), new Game({ seed: 99 }).serialize());
  assert.notDeepEqual(new Game({ seed: 99 }).state.tray, new Game({ seed: 100 }).state.tray);
});

test('plain placement: events, points, state identity, nothing old mutated', () => {
  const g = gameWith({ tray: [piece('o2', { uid: 1 }), piece('dot', { uid: 2 }), piece('i3h', { uid: 3 })] });
  const s = g.state;
  const oldBoard = s.board;
  const oldTray = s.tray;
  const oldStats = s.stats;
  const oldPiece = s.tray[0];
  const frozenBoard = JSON.stringify(oldBoard);
  const frozenTray = JSON.stringify(oldTray);
  const ev = g.place(0, 2, 3);
  assert.deepEqual(types(ev), ['placed', 'score']);
  assert.deepEqual(ev[0], { type: 'placed', trayIndex: 0, piece: oldPiece, row: 2, col: 3,
    cells: [[2, 3], [2, 4], [3, 3], [3, 4]], points: 4 });
  assert.equal(ev[0].piece, oldPiece);
  assert.deepEqual(ev[1], { type: 'score', score: 4, delta: 4 });
  assert.equal(g.state, s, 'same state object');
  assert.notEqual(s.board, oldBoard);
  assert.notEqual(s.tray, oldTray);
  assert.notEqual(s.stats, oldStats);
  assert.equal(JSON.stringify(oldBoard), frozenBoard);
  assert.equal(JSON.stringify(oldTray), frozenTray);
  assert.equal(oldStats.placed, 0);
  assert.equal(s.tray[0], null);
  assert.equal(s.tray[1], oldTray[1]);
  assert.equal(s.turn, 1);
  assert.equal(s.sinceClear, 1);
  assert.equal(s.stats.placed, 1);
  assert.equal(s.stats.cellsPlaced, 4);
  assert.equal(s.score, 4);
});

test('single row clear', () => {
  const g = gameWith({
    board: ['1111111.', '', '', '', '', '', '', '...4'],
    tray: [piece('dot', { uid: 1 }), piece('dot', { uid: 2 }), piece('dot', { uid: 3 })],
  });
  const ev = g.place(0, 0, 7);
  assert.deepEqual(types(ev), ['placed', 'cleared', 'score']);
  const cl = ev[1];
  assert.deepEqual(Object.keys(cl), ['type', 'rows', 'cols', 'lines', 'cells', 'points', 'combo']);
  assert.deepEqual([cl.rows, cl.cols, cl.lines, cl.points, cl.combo], [[0], [], 1, 10, 1]);
  assert.equal(cl.cells.length, 8);
  assert.deepEqual(cl.cells[7], { row: 0, col: 7, hue: 2 });
  assert.deepEqual(cl.cells[0], { row: 0, col: 0, hue: 1 });
  assert.deepEqual(ev[2], { type: 'score', score: 11, delta: 11 });
  const s = g.state;
  assert.deepEqual([s.combo, s.sinceClear, s.stats.lines, s.stats.clears, s.stats.bestCombo, s.stats.maxLines],
    [1, 0, 1, 1, 1, 1]);
  assert.equal(s.board.cells.filter(Boolean).length, 1);
});

test('row + column at once: shared cell cleared and reported once', () => {
  const board = [];
  for (let r = 0; r < 8; r++) board.push(r === 3 ? '3333333.' : r === 6 ? '5......5' : '.......5');
  const g = gameWith({ board, tray: [piece('dot', { uid: 1, hue: 6 }), piece('dot', { uid: 2 }), null] });
  const ev = g.place(0, 3, 7);
  assert.deepEqual(types(ev), ['placed', 'cleared', 'score']);
  const cl = ev[1];
  assert.deepEqual([cl.rows, cl.cols, cl.lines, cl.points, cl.combo], [[3], [7], 2, 40, 1]);
  assert.equal(cl.cells.length, 15);
  assert.equal(new Set(cl.cells.map((c) => `${c.row},${c.col}`)).size, 15);
  assert.equal(cl.cells.filter((c) => c.row === 3 && c.col === 7)[0].hue, 6);
  assert.equal(g.state.score, 41);
  assert.equal(g.state.stats.maxLines, 2);
  assert.equal(g.state.stats.lines, 2);
  assert.equal(g.state.stats.clears, 1);
  assert.deepEqual(g.state.board.cells.filter(Boolean), [5]);
});

test('All Clear: bonus and event order', () => {
  const g = gameWith({
    board: ['1131111.'],
    tray: [piece('dot', { uid: 1 }), piece('dot', { uid: 2 }), null],
  });
  const ev = g.place(0, 0, 7);
  assert.deepEqual(types(ev), ['placed', 'cleared', 'allClear', 'score']);
  assert.deepEqual(ev[2], { type: 'allClear', points: ALL_CLEAR_BONUS });
  assert.deepEqual(ev[3], { type: 'score', score: 1 + 10 + ALL_CLEAR_BONUS, delta: 1 + 10 + ALL_CLEAR_BONUS });
  assert.ok(isEmpty(g.state.board));
  assert.equal(g.state.stats.allClears, 1);
});

test('combo grows on consecutive clears and multiplies clear points', () => {
  const g = gameWith({
    board: ['1111111.', '1111111.', '', '', '', '', '', '2'],
    tray: [piece('dot', { uid: 1 }), piece('dot', { uid: 2 }), piece('o2', { uid: 3 })],
  });
  let ev = g.place(0, 0, 7);
  assert.equal(ev[1].combo, 1);
  assert.equal(ev[1].points, 10);
  ev = g.place(1, 1, 7);
  assert.deepEqual(types(ev), ['placed', 'cleared', 'score']);
  assert.equal(ev[1].combo, 2);
  assert.equal(ev[1].points, 20);
  assert.equal(g.state.combo, 2);
  assert.equal(g.state.stats.bestCombo, 2);
  assert.equal(g.state.score, 1 + 10 + 1 + 20);
});

test('long combos: the multiplier is the real streak, with no upper limit', () => {
  const g = gameWith({
    board: ['1111111.', '1111111.', '', '', '', '', '', '2'],
    tray: [piece('dot', { uid: 1 }), piece('dot', { uid: 2 }), piece('o2', { uid: 3 })],
    combo: 9, sinceClear: 1, score: 500,
  });
  let ev = g.place(0, 0, 7);
  assert.equal(ev[1].combo, 10);
  assert.equal(ev[1].points, 100);
  ev = g.place(1, 1, 7);
  assert.equal(ev[1].combo, 11);
  assert.equal(ev[1].points, 110);
  assert.equal(g.state.combo, 11);
  assert.equal(g.state.stats.bestCombo, 11);
  assert.equal(g.state.score, 500 + 1 + 100 + 1 + 110);
  // a streak in the hundreds: a double clear at combo 300 scores 10 × 2² × 300
  const big = gameWith({
    board: ['1111111.', '.......1', '.......1', '.......1', '.......1', '.......1', '.......1', '1......1'],
    tray: [piece('dot', { uid: 1 }), piece('dot', { uid: 2 }), null],
    combo: 299, sinceClear: 2,
  });
  ev = big.place(0, 0, 7);
  assert.deepEqual([ev[1].lines, ev[1].combo, ev[1].points], [2, 300, 12000]);
  assert.equal(big.state.score, 1 + 12000);
  // a long combo still ends (and reports the real streak) after COMBO_WINDOW misses
  const g2 = gameWith({ tray: [piece('dot', { uid: 1 }), piece('dot', { uid: 2 }), piece('dot', { uid: 3 })],
    combo: 25, sinceClear: 2 });
  ev = g2.place(0, 4, 4);
  assert.deepEqual(ev[1], { type: 'comboLost', previous: 25 });
});

test('combo window: lost on the COMBO_WINDOW-th placement without a clear', () => {
  const tray = () => [piece('dot', { uid: 1 }), piece('dot', { uid: 2 }), piece('dot', { uid: 3 })];
  const g = gameWith({ tray: tray(), combo: 4, sinceClear: 0 });
  let ev = g.place(0, 0, 0);
  assert.deepEqual(types(ev), ['placed', 'score']);
  assert.deepEqual([g.state.combo, g.state.sinceClear], [4, 1]);
  ev = g.place(1, 0, 2);
  assert.deepEqual(types(ev), ['placed', 'score']);
  assert.deepEqual([g.state.combo, g.state.sinceClear], [4, 2]);
  ev = g.place(2, 0, 4);
  assert.deepEqual(types(ev).slice(0, 3), ['placed', 'comboLost', 'score']);
  assert.deepEqual(ev[1], { type: 'comboLost', previous: 4 });
  assert.equal(g.state.combo, 0);
  // no comboLost when there is no combo
  const g2 = gameWith({ tray: tray(), combo: 0, sinceClear: 5 });
  assert.deepEqual(types(g2.place(0, 0, 0)), ['placed', 'score']);
  // a clear within the window keeps the combo going
  const g3 = gameWith({ board: ['1111111.', '', '', '', '', '', '', '2'], tray: tray(), combo: 3, sinceClear: 2 });
  ev = g3.place(0, 0, 7);
  assert.deepEqual(types(ev), ['placed', 'cleared', 'score']);
  assert.equal(ev[1].combo, 4);
  assert.equal(ev[1].points, 40);
  assert.equal(g3.state.sinceClear, 0);
});

test('tray refills when the last piece is placed; uids continue', () => {
  const g = gameWith({ tray: [null, null, piece('dot', { uid: 7 })] });
  const nextUid = g.serialize().nextUid;
  const ev = g.place(2, 4, 4);
  assert.deepEqual(types(ev), ['placed', 'score', 'trayRefilled']);
  const tray = ev[2].tray;
  assert.equal(tray.length, TRAY_SIZE);
  assert.deepEqual(tray.map((p) => p.uid), [nextUid, nextUid + 1, nextUid + 2]);
  assert.deepEqual(g.state.tray, tray);
  assert.equal(g.serialize().nextUid, nextUid + 3);
  for (const p of g.state.tray) assert.ok(p);
});

test('game over as soon as no tray piece fits', () => {
  const g = gameWith({ board: CHECKER, tray: [piece('dot', { uid: 1 }), piece('o3', { uid: 2 }), null] });
  const oldBoard = g.state.board;
  const ev = g.place(0, 0, 0);
  assert.deepEqual(types(ev), ['placed', 'score', 'gameOver']);
  assert.deepEqual(ev[2], { type: 'gameOver', score: 1, stats: g.state.stats });
  assert.equal(ev[2].stats, g.state.stats);
  assert.equal(g.state.status, 'over');
  assert.notEqual(g.state.board, oldBoard);
  const before = snapshot(g);
  assert.deepEqual(g.place(1, 0, 0), [{ type: 'invalid', action: 'place', reason: 'over' }]);
  assert.equal(g.canPlace(1, 0, 0), false);
  assert.equal(g.preview(1, 0, 0).valid, false);
  assert.deepEqual(Object.getOwnPropertyNames(Game.prototype).filter((k) => !k.startsWith('_')),
    ['constructor', 'state', 'canPlace', 'preview', 'place', 'subscribe', 'serialize'], 'the whole action API');
  assert.equal(snapshot(g), before);
});

test('invalid actions change nothing and reach subscribers', () => {
  const g = gameWith({
    board: ['1'],
    tray: [piece('o2', { uid: 1 }), null, piece('i5h', { uid: 2 })],
  });
  const seen = [];
  g.subscribe((events, state) => seen.push([events, state]));
  const s = g.state;
  const fields = { ...s };
  const before = snapshot(g);
  const cases = [
    [() => g.place(-1, 0, 0), 'place', 'badIndex'],
    [() => g.place(3, 0, 0), 'place', 'badIndex'],
    [() => g.place(0.5, 0, 0), 'place', 'badIndex'],
    [() => g.place('0', 2, 2), 'place', 'badIndex'],
    [() => g.place(1, 0, 0), 'place', 'emptySlot'],
    [() => g.place(0, 0, 0), 'place', 'blocked'],
    [() => g.place(0, 7, 7), 'place', 'blocked'],
    [() => g.place(2, 0, 4), 'place', 'blocked'],
    [() => g.place(0, NaN, 0), 'place', 'badCell'],
    [() => g.place(0, 1, undefined), 'place', 'badCell'],
  ];
  for (const [fn, action, reason] of cases) {
    const ev = fn();
    assert.deepEqual(ev, [{ type: 'invalid', action, reason }], `${action} ${reason}`);
    assert.equal(seen.at(-1)[0], ev, 'subscriber gets the same array');
    assert.equal(seen.at(-1)[1], s);
  }
  assert.equal(snapshot(g), before);
  for (const k of Object.keys(fields)) assert.equal(s[k], fields[k], `field ${k} untouched`);
});

test('canPlace and preview wrappers', () => {
  const g = gameWith({ board: ['1111111.'], tray: [piece('dot', { uid: 1 }), null, piece('o2', { uid: 2 })] });
  assert.equal(g.canPlace(0, 0, 7), true);
  assert.equal(g.canPlace(0, 0, 0), false);
  assert.equal(g.canPlace(1, 3, 3), false);
  assert.equal(g.canPlace(9, 3, 3), false);
  assert.deepEqual(g.preview(0, 0, 7), { valid: true, cells: [[0, 7]], clears: { rows: [0], cols: [] } });
  assert.deepEqual(g.preview(1, 0, 7), { valid: false, cells: [], clears: { rows: [], cols: [] } });
  assert.deepEqual(g.preview(2, 7, 7), { valid: false, cells: [], clears: { rows: [], cols: [] } });
  assert.equal(g.preview(2, 0, 6).valid, false);
});

test('subscribe / unsubscribe; a throwing subscriber does not break the game', () => {
  const g = new Game({ seed: 5 });
  let calls = 0;
  const off = g.subscribe(() => { calls++; });
  const origError = console.error;
  console.error = () => {};
  try {
    const offBoom = g.subscribe(() => { throw new Error('boom'); });
    const ev = g.place(-1, 0, 0);
    assert.equal(ev[0].type, 'invalid');
    offBoom();
  } finally {
    console.error = origError;
  }
  assert.equal(calls, 1);
  off();
  g.place(-1, 0, 0);
  assert.equal(calls, 1);
  assert.throws(() => g.subscribe(null));
});

test('the refill is dealt for the placement count (turn), and a late-game save keeps that future', () => {
  for (const turn of [0, 2999]) {
    const g = gameWith({ tray: [null, null, piece('dot', { uid: 7 })] });
    const data = g.serialize();
    data.turn = turn;
    const h = Game.deserialize(JSON.parse(JSON.stringify(data)));
    const rng = createRng(0);
    rng.setState(data.rng);
    const ev = h.place(2, 4, 4);
    const expected = dealTray(h.state.board, rng, { turn: turn + 1, nextUid: data.nextUid });
    assert.deepEqual(ev.find((e) => e.type === 'trayRefilled').tray, expected);
    assert.equal(h.state.turn, turn + 1);
    // a save taken now restores to exactly the same future deals
    const twin = Game.deserialize(JSON.parse(JSON.stringify(h.serialize())));
    let move = null;
    for (let t = 0; t < 3 && !move; t++) for (let r = 0; r < 8 && !move; r++) for (let c = 0; c < 8 && !move; c++) if (h.canPlace(t, r, c)) move = [t, r, c];
    assert.deepEqual(twin.place(...move), h.place(...move));
    assert.deepEqual(twin.serialize(), h.serialize());
  }
});

test('serialize: JSON-safe, round-trips exactly, restored game deals the same future', () => {
  const g = new Game({ seed: 2024, mode: 'daily' });
  // play a few moves so rng and uid counter have moved
  for (let i = 0; i < 12 && g.state.status === 'playing'; i++) {
    const s = g.state;
    const idx = s.tray.findIndex((p) => p && fitsAnywhere(s.board, p));
    if (idx < 0) break;
    let done = false;
    for (let r = 0; r < 8 && !done; r++) for (let c = 0; c < 8 && !done; c++) if (g.canPlace(idx, r, c)) { g.place(idx, r, c); done = true; }
  }
  const data = g.serialize();
  assert.equal(data.v, SAVE_VERSION);
  assert.equal(SAVE_VERSION, 2);
  assert.deepEqual(Object.keys(data), ['v', 'mode', 'seed', 'rng', 'nextUid', 'board', 'tray', 'score', 'combo',
    'sinceClear', 'status', 'turn', 'stats']);
  const json = JSON.parse(JSON.stringify(data));
  assert.deepEqual(json, data);
  const h = Game.deserialize(json);
  assert.deepEqual(h.serialize(), data);
  assert.deepEqual(h.state, g.state);
  // same moves → same events and same state forever after
  for (let i = 0; i < 60 && g.state.status === 'playing'; i++) {
    let move = null;
    for (let t = 0; t < 3 && !move; t++) for (let r = 0; r < 8 && !move; r++) for (let c = 0; c < 8 && !move; c++) if (g.canPlace(t, r, c)) move = [t, r, c];
    assert.deepEqual(h.place(...move), g.place(...move));
    assert.deepEqual(h.serialize(), g.serialize());
  }
});

test('deserialize rejects malformed data', () => {
  const good = new Game({ seed: 11 }).serialize();
  const bad = [];
  const mut = (fn) => { const d = structuredClone(good); fn(d); bad.push(d); };
  bad.push(null, undefined, 42, 'x', [], {});
  mut((d) => { d.v = 3; });
  mut((d) => { d.v = 0; });
  mut((d) => { d.v = '2'; });
  mut((d) => { delete d.v; });
  mut((d) => { d.mode = 'zen'; });
  mut((d) => { d.seed = -1; });
  mut((d) => { d.rng = 1.5; });
  mut((d) => { d.rng = 2 ** 32; });
  mut((d) => { d.nextUid = 0; });
  mut((d) => { d.nextUid = 2; }); // tray uids 1..3 must be < nextUid
  mut((d) => { d.board.size = 9; });
  mut((d) => { d.board.cells.pop(); });
  mut((d) => { d.board.cells = 'x'; });
  mut((d) => { d.board.cells[0] = 8; });
  mut((d) => { d.board.cells[0] = -1; });
  mut((d) => { d.board.cells[0] = '1'; });
  mut((d) => { for (let c = 0; c < 8; c++) d.board.cells[c] = 1; }); // full row
  mut((d) => { d.board = null; });
  mut((d) => { d.tray.pop(); });
  mut((d) => { d.tray = [null, null, null]; });
  mut((d) => { d.tray[0].hue = 0; });
  mut((d) => { d.tray[0].hue = 8; });
  mut((d) => { d.tray[0].cells = []; });
  mut((d) => { d.tray[0].cells[0] = [9, 9]; });
  mut((d) => { d.tray[0].cells.push(d.tray[0].cells[0]); });
  mut((d) => { d.tray[0].rows = 0; });
  mut((d) => { d.tray[0].uid = d.tray[1].uid; });
  mut((d) => { d.tray[0].shapeId = 5; });
  mut((d) => { d.tray[1] = 'piece'; });
  mut((d) => { d.score = -5; });
  mut((d) => { d.score = 1.5; });
  mut((d) => { d.combo = '1'; });
  mut((d) => { d.status = 'paused'; });
  mut((d) => { delete d.stats; });
  mut((d) => { delete d.stats.lines; });
  mut((d) => { d.stats.allClears = -1; });
  for (const d of bad) assert.throws(() => Game.deserialize(d), Error, JSON.stringify(d)?.slice(0, 80));
  assert.doesNotThrow(() => Game.deserialize(structuredClone(good)));
});

test('deserialize leaves no dead end: a nothing-fits save loads as over', () => {
  const over = gameWith({ board: CHECKER, tray: [piece('o3', { uid: 1 }), null, null] }).state;
  assert.equal(over.status, 'over');
  assert.equal(gameWith({ board: CHECKER, tray: [piece('dot', { uid: 1 }), null, null] }).state.status, 'playing');
  assert.equal(boardFrom(CHECKER).cells.length, 64);
});

test('internals are plain, non-enumerable members (old Safari cannot parse #private)', async () => {
  const { Game: G } = await import('../../js/core/index.js');
  const g = new G({ seed: 5 });
  assert.deepEqual(Object.keys(g), []);
  assert.equal(JSON.stringify(g), '{}');
  assert.equal(g._state, g.state);
  for (const m of ['_pieceAt', '_invalid', '_emit']) assert.equal(typeof g[m], 'function', m);
  const restored = G.deserialize(JSON.parse(JSON.stringify(g.serialize())));
  assert.deepEqual(Object.keys(restored), []);
  assert.deepEqual(restored.serialize(), g.serialize());
});

// ---- Version 1 saves ---------------------------------------------------------------------------
// tests/core/fixtures/v1-saves.json holds saves written by the version 1 engine (commit 8bec1b8):
//   midGame: a daily game at turn 34 with combo 9, stars on the board and on a tray piece, and
//            stars/swaps/hints in its stats;
//   stuck:   a game at turn 26 in which no tray piece fits and the player was waiting for a Swap.

const V1 = JSON.parse(readFileSync(new URL('./fixtures/v1-saves.json', import.meta.url), 'utf8'));
const V1_ONLY_STATS = ['stars', 'swaps', 'hints'];
const statsWithout = (stats, keys) => Object.fromEntries(Object.entries(stats).filter(([k]) => !keys.includes(k)));

test('v1 fixture: really is a version 1 save with star fields', () => {
  const d = V1.midGame;
  assert.equal(d.v, 1);
  assert.ok(d.board.stars.includes(1));
  assert.ok(d.tray.some((p) => p && p.star >= 0));
  assert.ok(d.stars > 0 && d.combo > 0 && d.stuck === false && d.status === 'playing');
  for (const k of V1_ONLY_STATS) assert.ok(d.stats[k] > 0, k);
  assert.equal(V1.stuck.v, 1);
  assert.equal(V1.stuck.stuck, true);
  assert.equal(V1.stuck.status, 'playing');
});

test('v1 save: restores the same board, tray, score, combo, turn and rng; star fields dropped', () => {
  const d = structuredClone(V1.midGame);
  const g = Game.deserialize(d);
  assert.deepEqual(d, V1.midGame, 'the input is not mutated');
  const s = g.state;
  assert.deepEqual(Object.keys(s), ['mode', 'seed', 'board', 'tray', 'score', 'combo', 'sinceClear', 'status',
    'turn', 'stats']);
  assert.deepEqual(s.board, { size: 8, cells: d.board.cells });
  assert.deepEqual(s.tray, d.tray.map((p) => p && {
    uid: p.uid, shapeId: p.shapeId, hue: p.hue, cells: p.cells, rows: p.rows, cols: p.cols,
  }));
  assert.deepEqual([s.mode, s.seed, s.score, s.combo, s.sinceClear, s.turn, s.status],
    [d.mode, d.seed, d.score, d.combo, d.sinceClear, d.turn, 'playing']);
  assert.deepEqual(s.stats, statsWithout(d.stats, V1_ONLY_STATS));
  assert.deepEqual(Object.keys(s.stats), ['placed', 'cellsPlaced', 'lines', 'clears', 'bestCombo', 'maxLines',
    'allClears']);

  const out = g.serialize();
  assert.equal(out.v, SAVE_VERSION);
  assert.equal(out.rng, d.rng, 'rng state carried over');
  assert.equal(out.nextUid, d.nextUid, 'uid counter carried over');
  assert.doesNotMatch(JSON.stringify(out), /star|stuck|swap|hint/i);
  assert.deepEqual(Game.deserialize(JSON.parse(JSON.stringify(out))).serialize(), out, 'the v2 save round-trips');
});

test('v1 save: play continues under the new rules', () => {
  const g = Game.deserialize(structuredClone(V1.midGame));
  const s = g.state;
  const rng = createRng(0);
  rng.setState(V1.midGame.rng);
  let refilled = false;
  for (let i = 0; i < 30 && s.status === 'playing'; i++) {
    let move = null;
    for (let t = 0; t < 3 && !move; t++) for (let r = 0; r < 8 && !move; r++) for (let c = 0; c < 8 && !move; c++) if (g.canPlace(t, r, c)) move = [t, r, c];
    const trayBefore = s.tray;
    const turnBefore = s.turn;
    const ev = g.place(...move);
    assert.equal(ev[0].type, 'placed');
    assert.equal(s.turn, turnBefore + 1);
    assert.deepEqual(Object.keys(s.board), ['size', 'cells']);
    const cleared = ev.find((e) => e.type === 'cleared');
    if (cleared) for (const c of cleared.cells) assert.deepEqual(Object.keys(c), ['row', 'col', 'hue']);
    const refill = ev.find((e) => e.type === 'trayRefilled');
    if (refill && !refilled) {
      // The first refill comes from the restored rng state and uid counter.
      refilled = true;
      const after = trayBefore.map((p, k) => (k === move[0] ? null : p));
      assert.ok(after.every((p) => p === null));
      const expected = dealTray(g.state.board, rng, { turn: s.turn, nextUid: V1.midGame.nextUid });
      assert.deepEqual(refill.tray, expected);
    }
  }
  assert.ok(refilled, 'the restored game dealt a new tray');
});

test('v1 save that was waiting for a Swap loads as over', () => {
  const d = structuredClone(V1.stuck);
  const g = Game.deserialize(d);
  const s = g.state;
  assert.equal(s.status, 'over');
  assert.ok(!s.tray.some((p) => p && fitsAnywhere(s.board, p)), 'precondition: nothing fits');
  assert.deepEqual(s.board.cells, d.board.cells);
  assert.deepEqual([s.score, s.combo, s.turn], [d.score, d.combo, d.turn]);
  assert.deepEqual(s.stats, statsWithout(d.stats, V1_ONLY_STATS));
  assert.deepEqual(g.place(2, 0, 0), [{ type: 'invalid', action: 'place', reason: 'over' }]);
  const out = g.serialize();
  assert.equal(out.status, 'over');
  assert.equal(Game.deserialize(out).state.status, 'over');
});

test('v1 save: star fields are not read, everything else is validated as strictly as before', () => {
  // Whatever the star fields hold, they do not matter.
  const junk = structuredClone(V1.midGame);
  junk.stars = 'lots';
  junk.stuck = 7;
  delete junk.board.stars;
  junk.tray.forEach((p) => { if (p) p.star = 'x'; });
  delete junk.stats.swaps;
  junk.stats.hints = -1;
  assert.deepEqual(Game.deserialize(junk).serialize(), Game.deserialize(structuredClone(V1.midGame)).serialize());
  // An over game stays over.
  const over = structuredClone(V1.midGame);
  over.status = 'over';
  assert.equal(Game.deserialize(over).state.status, 'over');

  const bad = [];
  const mut = (fn) => { const d = structuredClone(V1.midGame); fn(d); bad.push(d); };
  mut((d) => { d.mode = 'zen'; });
  mut((d) => { d.seed = -1; });
  mut((d) => { d.rng = 1.5; });
  mut((d) => { d.nextUid = 1; });
  mut((d) => { d.board.size = 9; });
  mut((d) => { d.board.cells.pop(); });
  mut((d) => { d.board.cells[0] = 8; });
  mut((d) => { const r = d.board.cells.findIndex((x, i) => i % 8 === 0 && x === 0); d.board.cells.fill(1, r, r + 8); });
  mut((d) => { d.tray.pop(); });
  mut((d) => { d.tray = [null, null, null]; });
  mut((d) => { d.tray[1].hue = 0; });
  mut((d) => { d.tray[1].cells[0] = [9, 9]; });
  mut((d) => { d.tray[2].uid = d.tray[1].uid; });
  mut((d) => { d.score = -5; });
  mut((d) => { d.combo = '1'; });
  mut((d) => { d.status = 'stuck'; });
  mut((d) => { delete d.stats; });
  mut((d) => { delete d.stats.placed; });
  mut((d) => { d.stats.bestCombo = 1.5; });
  for (const d of bad) assert.throws(() => Game.deserialize(d), Error, JSON.stringify(d).slice(0, 80));
  assert.ok(findClears(bad[7].board).rows.length > 0, 'precondition: the full-row case really has a full row');
});
