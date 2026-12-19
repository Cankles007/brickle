import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  Game, fitsAnywhere, isEmpty, SWAP_COST, MAX_STARS, ALL_CLEAR_BONUS, TRAY_SIZE, COMBO_CAP,
  createRng, dealTray,
} from '../../js/core/index.js';
import { gameWith, piece, boardFrom } from './helpers.mjs';

const types = (events) => events.map((e) => e.type);
const snapshot = (g) => JSON.stringify(g.serialize());
const CHECKER = Array.from({ length: 8 }, (_, r) => (r % 2 ? '1.1.1.1.' : '.1.1.1.1'));

test('new game: initial state shape', () => {
  const g = new Game({ seed: 7 });
  const s = g.state;
  assert.deepEqual(Object.keys(s), ['mode', 'seed', 'board', 'tray', 'score', 'combo', 'sinceClear', 'stars',
    'status', 'stuck', 'turn', 'stats']);
  assert.equal(s.mode, 'classic');
  assert.equal(s.seed, 7);
  assert.ok(isEmpty(s.board));
  assert.equal(s.tray.length, TRAY_SIZE);
  assert.deepEqual(s.tray.map((p) => p.uid), [1, 2, 3]);
  assert.deepEqual([s.score, s.combo, s.sinceClear, s.stars, s.status, s.stuck, s.turn],
    [0, 0, 0, 0, 'playing', false, 0]);
  assert.deepEqual(s.stats, { placed: 0, cellsPlaced: 0, lines: 0, clears: 0, bestCombo: 0, maxLines: 0, stars: 0,
    swaps: 0, hints: 0, allClears: 0 });
  for (const p of s.tray) {
    assert.deepEqual(Object.keys(p), ['uid', 'shapeId', 'hue', 'cells', 'rows', 'cols', 'star']);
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
  assert.deepEqual(cl.cells[7], { row: 0, col: 7, hue: 2, star: 0 });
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

test('stars: collected vs gained under the cap', () => {
  const g = gameWith({
    board: ['1*1*111.', '', '', '', '', '', '', '2'],
    tray: [piece('dot', { uid: 1 }), piece('dot', { uid: 2 }), null],
    stars: MAX_STARS - 1,
  });
  const ev = g.place(0, 0, 7);
  assert.deepEqual(types(ev), ['placed', 'cleared', 'stars', 'score']);
  assert.deepEqual(ev[2], { type: 'stars', collected: 2, gained: 1, total: MAX_STARS, cells: [[0, 1], [0, 3]] });
  assert.equal(g.state.stars, MAX_STARS);
  assert.equal(g.state.stats.stars, 1);
  // at the cap: collected but nothing gained
  const g2 = gameWith({
    board: ['1*11111.', '', '', '', '', '', '', '2'],
    tray: [piece('dot', { uid: 1 }), piece('dot', { uid: 2 }), null],
    stars: MAX_STARS,
  });
  const ev2 = g2.place(0, 0, 7);
  assert.deepEqual(ev2[2], { type: 'stars', collected: 1, gained: 0, total: MAX_STARS, cells: [[0, 1]] });
  // placing a starred piece and clearing it collects that star
  const g3 = gameWith({
    board: ['111111..', '', '', '', '', '', '', '2'],
    tray: [piece('i2h', { uid: 1, star: 1 }), piece('dot', { uid: 2 }), null],
  });
  const ev3 = g3.place(0, 0, 6);
  assert.deepEqual(ev3.find((e) => e.type === 'stars'), { type: 'stars', collected: 1, gained: 1, total: 1, cells: [[0, 7]] });
});

test('placing a starred piece puts the star on the board', () => {
  const g = gameWith({ tray: [piece('i3v', { uid: 1, star: 2 }), piece('dot', { uid: 2 }), null] });
  g.place(0, 1, 1);
  assert.equal(g.state.board.stars[3 * 8 + 1], 1);
  assert.equal(g.state.board.stars.filter(Boolean).length, 1);
});

test('All Clear: bonus, event order with stars', () => {
  const g = gameWith({
    board: ['11*1111.'],
    tray: [piece('dot', { uid: 1 }), piece('dot', { uid: 2 }), null],
  });
  const ev = g.place(0, 0, 7);
  assert.deepEqual(types(ev), ['placed', 'cleared', 'stars', 'allClear', 'score']);
  assert.deepEqual(ev[3], { type: 'allClear', points: ALL_CLEAR_BONUS });
  assert.deepEqual(ev[4], { type: 'score', score: 1 + 10 + ALL_CLEAR_BONUS, delta: 1 + 10 + ALL_CLEAR_BONUS });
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

test('combo beyond COMBO_CAP: the streak keeps counting, the multiplier stops at the cap', () => {
  const g = gameWith({
    board: ['1111111.', '1111111.', '', '', '', '', '', '2'],
    tray: [piece('dot', { uid: 1 }), piece('dot', { uid: 2 }), piece('o2', { uid: 3 })],
    combo: COMBO_CAP - 1, sinceClear: 1, score: 500,
  });
  let ev = g.place(0, 0, 7);
  assert.equal(ev[1].combo, COMBO_CAP);
  assert.equal(ev[1].points, 10 * COMBO_CAP);
  ev = g.place(1, 1, 7);
  assert.equal(ev[1].combo, COMBO_CAP + 1, 'cleared.combo is the real streak');
  assert.equal(ev[1].points, 10 * COMBO_CAP, 'points use the capped multiplier');
  assert.equal(g.state.combo, COMBO_CAP + 1);
  assert.equal(g.state.stats.bestCombo, COMBO_CAP + 1);
  assert.equal(g.state.score, 500 + 1 + 10 * COMBO_CAP + 1 + 10 * COMBO_CAP);
  // a combo above the cap still ends (and reports the real streak) after COMBO_WINDOW misses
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

test('stuck when nothing fits but a Swap is affordable; Swap unsticks', () => {
  const g = gameWith({ board: CHECKER, tray: [piece('dot', { uid: 1 }), piece('o3', { uid: 2 }), null], stars: SWAP_COST });
  const oldBoard = g.state.board;
  const ev = g.place(0, 0, 0);
  assert.deepEqual(types(ev), ['placed', 'score', 'stuck']);
  assert.deepEqual(ev[2], { type: 'stuck' });
  assert.equal(g.state.stuck, true);
  assert.equal(g.state.status, 'playing');
  assert.notEqual(g.state.board, oldBoard);
  // hint is refused while stuck: there is no move to show
  assert.deepEqual(g.hint(), [{ type: 'invalid', action: 'hint', reason: 'noMoves' }]);
  assert.equal(g.state.stars, SWAP_COST);
  const oldPiece = g.state.tray[1];
  const sw = g.swap(1);
  assert.deepEqual(types(sw), ['swap']);
  assert.equal(sw[0].trayIndex, 1);
  assert.equal(sw[0].oldPiece, oldPiece);
  assert.equal(sw[0].stars, 0);
  assert.equal(sw[0].newPiece, g.state.tray[1]);
  assert.ok(fitsAnywhere(g.state.board, sw[0].newPiece));
  assert.equal(g.state.stuck, false);
  assert.equal(g.state.stars, 0);
  assert.equal(g.state.stats.swaps, 1);
});

test('game over when nothing fits and a Swap is not affordable', () => {
  const g = gameWith({ board: CHECKER, tray: [piece('dot', { uid: 1 }), piece('o3', { uid: 2 }), null], stars: SWAP_COST - 1 });
  const ev = g.place(0, 0, 0);
  assert.deepEqual(types(ev), ['placed', 'score', 'gameOver']);
  assert.deepEqual(ev[2], { type: 'gameOver', score: 1, stats: g.state.stats });
  assert.equal(g.state.status, 'over');
  assert.equal(g.state.stuck, false);
  const before = snapshot(g);
  assert.deepEqual(g.place(1, 0, 0), [{ type: 'invalid', action: 'place', reason: 'over' }]);
  assert.deepEqual(g.swap(1), [{ type: 'invalid', action: 'swap', reason: 'over' }]);
  assert.deepEqual(g.hint(), [{ type: 'invalid', action: 'hint', reason: 'over' }]);
  assert.equal(g.canPlace(1, 0, 0), false);
  assert.equal(snapshot(g), before);
});

test('invalid actions change nothing and reach subscribers', () => {
  const g = gameWith({
    board: ['1'],
    tray: [piece('o2', { uid: 1 }), null, piece('i5h', { uid: 2 })],
    stars: 2,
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
    [() => g.swap(0), 'swap', 'notEnoughStars'],
    [() => g.swap(1), 'swap', 'emptySlot'],
    [() => g.swap(5), 'swap', 'badIndex'],
  ];
  for (const [fn, action, reason] of cases) {
    const ev = fn();
    assert.deepEqual(ev, [{ type: 'invalid', action, reason }], `${action} ${reason}`);
    assert.equal(seen.at(-1)[0], ev, 'subscriber gets the same array');
    assert.equal(seen.at(-1)[1], s);
  }
  assert.equal(snapshot(g), before);
  for (const k of Object.keys(fields)) assert.equal(s[k], fields[k], `field ${k} untouched`);
  const g0 = gameWith({ stars: 0 });
  assert.deepEqual(g0.hint(), [{ type: 'invalid', action: 'hint', reason: 'notEnoughStars' }]);
});

test('swap and hint effects', () => {
  const g = gameWith({ stars: 5 });
  const s = g.state;
  const board = s.board;
  const nextUid = g.serialize().nextUid;
  const old = s.tray[2];
  const oldTray = s.tray;
  const ev = g.swap(2);
  assert.deepEqual(Object.keys(ev[0]), ['type', 'trayIndex', 'oldPiece', 'newPiece', 'stars']);
  assert.equal(ev[0].oldPiece, old);
  assert.equal(ev[0].newPiece.uid, nextUid);
  assert.equal(s.stars, 2);
  assert.notEqual(s.tray, oldTray);
  assert.equal(oldTray[2], old);
  assert.equal(s.board, board, 'board untouched by swap');
  const h = g.hint();
  assert.deepEqual(h, [{ type: 'hint', stars: 1 }]);
  assert.equal(s.stars, 1);
  assert.equal(s.stats.hints, 1);
  assert.equal(g.state, s);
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
    const ev = g.hint();
    assert.equal(ev[0].type, 'invalid');
    offBoom();
  } finally {
    console.error = origError;
  }
  assert.equal(calls, 1);
  off();
  g.hint();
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
  assert.equal(data.v, 1);
  const json = JSON.parse(JSON.stringify(data));
  assert.deepEqual(json, data);
  const h = Game.deserialize(json);
  assert.deepEqual(h.serialize(), data);
  assert.deepEqual(h.state, g.state);
  // same moves → same events and same state forever after
  for (let i = 0; i < 60 && g.state.status === 'playing'; i++) {
    const s = g.state;
    let move = null;
    if (s.stuck) {
      const a = g.swap(s.tray.findIndex(Boolean));
      const b = h.swap(h.state.tray.findIndex(Boolean));
      assert.deepEqual(b, a);
      continue;
    }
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
  mut((d) => { d.v = 2; });
  mut((d) => { delete d.v; });
  mut((d) => { d.mode = 'zen'; });
  mut((d) => { d.seed = -1; });
  mut((d) => { d.rng = 1.5; });
  mut((d) => { d.rng = 2 ** 32; });
  mut((d) => { d.nextUid = 0; });
  mut((d) => { d.nextUid = 2; }); // tray uids 1..3 must be < nextUid
  mut((d) => { d.board.size = 9; });
  mut((d) => { d.board.cells.pop(); });
  mut((d) => { d.board.stars.push(0); });
  mut((d) => { d.board.cells[0] = 8; });
  mut((d) => { d.board.cells[0] = -1; });
  mut((d) => { d.board.cells[0] = '1'; });
  mut((d) => { d.board.stars[0] = 1; }); // star on an empty cell
  mut((d) => { d.board.stars[0] = 2; d.board.cells[0] = 1; });
  mut((d) => { for (let c = 0; c < 8; c++) d.board.cells[c] = 1; }); // full row
  mut((d) => { d.board = null; });
  mut((d) => { d.tray.pop(); });
  mut((d) => { d.tray = [null, null, null]; });
  mut((d) => { d.tray[0].hue = 0; });
  mut((d) => { d.tray[0].hue = 8; });
  mut((d) => { d.tray[0].cells = []; });
  mut((d) => { d.tray[0].cells[0] = [9, 9]; });
  mut((d) => { d.tray[0].cells.push(d.tray[0].cells[0]); });
  mut((d) => { d.tray[0].star = d.tray[0].cells.length; });
  mut((d) => { d.tray[0].star = -2; });
  mut((d) => { d.tray[0].rows = 0; });
  mut((d) => { d.tray[0].uid = d.tray[1].uid; });
  mut((d) => { d.tray[0].shapeId = 5; });
  mut((d) => { d.tray[1] = 'piece'; });
  mut((d) => { d.score = -5; });
  mut((d) => { d.score = 1.5; });
  mut((d) => { d.combo = '1'; });
  mut((d) => { d.stars = MAX_STARS + 1; });
  mut((d) => { d.status = 'paused'; });
  mut((d) => { d.stuck = 'no'; });
  mut((d) => { delete d.stats; });
  mut((d) => { delete d.stats.lines; });
  mut((d) => { d.stats.hints = -1; });
  for (const d of bad) assert.throws(() => Game.deserialize(d), Error, JSON.stringify(d)?.slice(0, 80));
  assert.doesNotThrow(() => Game.deserialize(structuredClone(good)));
});

test('deserialize leaves no dead end: a nothing-fits save becomes stuck or over', () => {
  const base = { board: CHECKER, tray: [piece('o3', { uid: 1 }), null, null] };
  assert.equal(gameWith({ ...base, stars: 3 }).state.stuck, true);
  const over = gameWith({ ...base, stars: 0 }).state;
  assert.equal(over.status, 'over');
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
