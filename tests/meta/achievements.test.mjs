import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACHIEVEMENTS, mergeAchievements, sanitizeAchievements, emptyAchievements } from '../../js/meta/achievements.js';
import { KEYS } from '../../js/meta/schema.js';
import { seedFor } from '../../js/meta/daily.js';
import { device, boot } from './fakes.mjs';

const piece = { uid: 1, shapeId: 'I2', hue: 3, cells: [[0, 0], [0, 1]], rows: 1, cols: 2, star: -1 };
const zeroStats = { placed: 0, cellsPlaced: 0, lines: 0, clears: 0, bestCombo: 0, maxLines: 0, stars: 0, swaps: 0, hints: 0, allClears: 0 };

/** Realistic event batches, in core's order. */
const ev = {
  placeNoClear: (score, prevCombo = 0) => [
    { type: 'placed', trayIndex: 0, piece, row: 0, col: 0, cells: [[0, 0], [0, 1]], points: 2 },
    ...(prevCombo ? [{ type: 'comboLost', previous: prevCombo }] : []),
    { type: 'score', score, delta: 2 },
  ],
  placeClear: (score, { lines = 1, combo = 1, stars = 0, total = 0, allClear = false } = {}) => [
    { type: 'placed', trayIndex: 1, piece, row: 7, col: 0, cells: [[7, 0], [7, 1]], points: 2 },
    { type: 'cleared', rows: Array.from({ length: Math.min(lines, 8) }, (_, i) => i), cols: [], lines, cells: [], points: 10 * lines * lines * combo, combo },
    ...(stars ? [{ type: 'stars', collected: stars, gained: stars, total, cells: [] }] : []),
    ...(allClear ? [{ type: 'allClear', points: 300 }] : []),
    { type: 'score', score, delta: 10 },
    { type: 'trayRefilled', tray: [piece, piece, piece] },
  ],
  stuck: (score) => [...ev.placeNoClear(score), { type: 'stuck' }],
  swap: (stars) => [{ type: 'swap', trayIndex: 0, oldPiece: piece, newPiece: piece, stars }],
  hint: (stars) => [{ type: 'hint', stars }],
  gameOver: (score, stats = {}) => [...ev.placeNoClear(score), { type: 'gameOver', score, stats: { ...zeroStats, ...stats } }],
};

const state = (o = {}) => ({ mode: 'classic', seed: 1, score: 0, combo: 0, stars: 0, stuck: false, status: 'playing', turn: 0, stats: zeroStats, ...o });
const ids = (list) => list.map((a) => a.id).sort();

test('definitions: 18–24 unique ids, complete fields, emoji icons', () => {
  assert.ok(ACHIEVEMENTS.length >= 18 && ACHIEVEMENTS.length <= 24);
  assert.equal(new Set(ACHIEVEMENTS.map((a) => a.id)).size, ACHIEVEMENTS.length);
  assert.equal(new Set(ACHIEVEMENTS.map((a) => a.title)).size, ACHIEVEMENTS.length);
  for (const a of ACHIEVEMENTS) {
    assert.ok(a.title && a.desc && a.icon && a.counter && a.target >= 1, a.id);
    assert.ok(a.desc.length <= 48, `${a.id} desc is short`);
  }
});

test('first steps: first clear, first combo, first star, swap, hint', async () => {
  const m = await boot(device());
  const s = state();
  assert.deepEqual(m.achievements.handleEvents(ev.placeNoClear(2), s), []);
  assert.deepEqual(ids(m.achievements.handleEvents(ev.placeClear(14), s)), ['first-clear']);
  assert.deepEqual(ids(m.achievements.handleEvents(ev.placeClear(40, { combo: 2, stars: 1, total: 1 }), s)), ['first-combo', 'first-star']);
  assert.deepEqual(ids(m.achievements.handleEvents(ev.hint(0), s)), ['bright-idea']);
  assert.deepEqual(ids(m.achievements.handleEvents(ev.swap(0), s)), ['switcheroo']);
  assert.deepEqual(m.achievements.handleEvents(ev.placeClear(60, { combo: 3 }), s), [], 'only new ones are returned');
  const unlocked = m.achievements.all().filter((a) => a.unlocked);
  assert.equal(unlocked.length, 5);
  for (const a of unlocked) assert.equal(a.unlockedAt, m.achievements.all().find((x) => x.id === a.id).unlockedAt);
});

test('skill: 3 and 4+ lines, combo 5 and 10, All Clear', async () => {
  const m = await boot(device());
  const s = state();
  assert.deepEqual(ids(m.achievements.handleEvents(ev.placeClear(100, { lines: 3 }), s)), ['first-clear', 'hat-trick']);
  assert.deepEqual(ids(m.achievements.handleEvents(ev.placeClear(300, { lines: 4, combo: 2 }), s)), ['first-combo', 'line-party']);
  for (let c = 3; c <= 4; c++) m.achievements.handleEvents(ev.placeClear(400 + c, { combo: c }), s);
  const c5 = m.achievements.all().find((a) => a.id === 'combo-5');
  assert.deepEqual(c5.progress, [4, 5]);
  assert.deepEqual(ids(m.achievements.handleEvents(ev.placeClear(500, { combo: 5 }), s)), ['combo-5']);
  for (let c = 6; c <= 9; c++) m.achievements.handleEvents(ev.placeClear(600 + c, { combo: c }), s);
  assert.deepEqual(ids(m.achievements.handleEvents(ev.placeClear(800, { combo: 10, lines: 2 }), s)), ['combo-10']);
  assert.deepEqual(ids(m.achievements.handleEvents(ev.placeClear(1100, { lines: 2, allClear: true }), s)), ['all-clear', 'score-1k']);
  for (let i = 0; i < 3; i++) m.achievements.handleEvents(ev.placeClear(1200 + i, { allClear: true }), s);
  assert.deepEqual(m.achievements.all().find((a) => a.id === 'tidy-champ').progress, [4, 5]);
  assert.deepEqual(ids(m.achievements.handleEvents(ev.placeClear(1300, { allClear: true }), s)), ['tidy-champ']);
  assert.deepEqual(m.achievements.all().find((a) => a.id === 'tidy-champ').progress, [5, 5]);
});

test('score milestones unlock mid-game from score events, with progress', async () => {
  const m = await boot(device());
  const s = state();
  assert.deepEqual(m.achievements.handleEvents(ev.placeNoClear(900), s), []);
  assert.deepEqual(ids(m.achievements.handleEvents(ev.placeNoClear(4200), s)), ['score-1k']);
  assert.deepEqual(m.achievements.all().find((a) => a.id === 'score-5k').progress, [4200, 5000]);
  assert.deepEqual(ids(m.achievements.handleEvents(ev.placeNoClear(5100), s)), ['score-5k']);
  assert.deepEqual(ids(m.achievements.handleEvents(ev.placeClear(10050), s)), ['first-clear', 'score-10k']);
});

test('collection: stars held, 50 stars collected, 25 swaps, escape from stuck', async () => {
  const m = await boot(device());
  const s = state();
  m.achievements.handleEvents(ev.placeClear(10, { stars: 2, total: 8 }), s);
  assert.deepEqual(ids(m.achievements.handleEvents(ev.placeClear(20, { stars: 1, total: 9 }), s)), ['pocketful']);
  for (let i = 0; i < 46; i++) m.achievements.handleEvents(ev.placeClear(30 + i, { stars: 1, total: 9 }), s);
  assert.deepEqual(m.achievements.all().find((a) => a.id === 'star-jar').progress, [49, 50]);
  assert.deepEqual(ids(m.achievements.handleEvents(ev.placeClear(99, { stars: 1, total: 9 }), s)), ['star-jar']);
  // A swap when not stuck is not an escape.
  assert.deepEqual(ids(m.achievements.handleEvents(ev.swap(6), s)), ['switcheroo']);
  // Stuck, then swap → escape.
  m.achievements.handleEvents(ev.stuck(120), s);
  assert.deepEqual(ids(m.achievements.handleEvents(ev.swap(3), s)), ['escape']);
  for (let i = 0; i < 22; i++) m.achievements.handleEvents(ev.swap(3), s);
  assert.deepEqual(ids(m.achievements.handleEvents(ev.swap(3), s)), ['swap-shop']);
});

test('stuck flag is per game: a new game state resets it', async () => {
  const m = await boot(device());
  m.achievements.handleEvents(ev.stuck(10), state());
  assert.deepEqual(ids(m.achievements.handleEvents(ev.swap(0), state())), ['switcheroo']);
});

test('habit: games played, lines total, daily, streaks', async () => {
  const dev = device({ time: new Date(2026, 11, 1, 18).getTime() });
  const m = await boot(dev);
  const classic = state();
  for (let i = 0; i < 9; i++) m.achievements.handleEvents(ev.gameOver(100, { lines: 5 }), classic);
  assert.deepEqual(m.achievements.all().find((a) => a.id === 'warming-up').progress, [9, 10]);
  assert.deepEqual(ids(m.achievements.handleEvents(ev.gameOver(100), classic)), ['warming-up']);
  for (let i = 0; i < 89; i++) m.achievements.handleEvents(ev.gameOver(100), classic);
  assert.deepEqual(ids(m.achievements.handleEvents(ev.gameOver(100), classic)), ['brick-buddy']);

  let unlockedLines = [];
  for (let i = 0; i < 250 && !unlockedLines.length; i++) unlockedLines = m.achievements.handleEvents(ev.placeClear(50, { lines: 2 }), classic).filter((a) => a.id === 'line-machine');
  assert.equal(unlockedLines.length, 1);
  assert.deepEqual(m.achievements.all().find((a) => a.id === 'line-machine').progress, [500, 500]);

  // Daily streak: alternate the call order of recordGame and handleEvents; both must work.
  const playDaily = (recordFirst) => {
    const key = m.daily.todayKey();
    const st = state({ mode: 'daily', seed: seedFor(key) });
    let fresh;
    if (recordFirst) {
      m.records.recordGame({ mode: 'daily', score: 100, dateKey: key });
      fresh = m.achievements.handleEvents(ev.gameOver(100), st);
    } else {
      fresh = m.achievements.handleEvents(ev.gameOver(100), st);
      m.records.recordGame({ mode: 'daily', score: 100, dateKey: key });
    }
    dev.time += 24 * 3600 * 1000;
    return ids(fresh);
  };
  assert.deepEqual(playDaily(true), ['daily-first']);
  assert.deepEqual(playDaily(false), []);
  assert.deepEqual(playDaily(true), ['streak-3']);
  assert.deepEqual(m.achievements.all().find((a) => a.id === 'streak-7').progress, [3, 7]);
  assert.deepEqual(playDaily(false), []);
  assert.deepEqual(playDaily(true), []);
  assert.deepEqual(playDaily(false), []);
  assert.deepEqual(playDaily(true), ['streak-7']);
});

test('a Daily dealt before midnight and finished after it counts for its own day', async () => {
  const dev = device({ time: new Date(2026, 11, 1, 23, 50).getTime() });
  const m = await boot(dev);
  m.records.recordGame({ mode: 'daily', score: 5, dateKey: '2026-11-30' });
  const st = state({ mode: 'daily', seed: seedFor('2026-12-01') });
  dev.time = new Date(2026, 11, 2, 0, 10).getTime(); // finished just after midnight
  m.achievements.handleEvents(ev.gameOver(10), st);
  m.records.recordGame({ mode: 'daily', score: 10, dateKey: '2026-12-01' });
  assert.equal(m.records.get().dayStreak, 2);
  assert.equal(m.achievements.all().find((a) => a.id === 'streak-3').progress[0], 2, 'streak counted for 12-01, not 12-02');
});

test('progress is persisted and survives a reload; soft score updates are batched', async () => {
  const dev = device();
  const m = await boot(dev);
  const s = state();
  m.achievements.handleEvents(ev.placeClear(50, { stars: 3, total: 3 }), s);
  const writes = dev.ls.writes;
  for (let i = 0; i < 20; i++) m.achievements.handleEvents(ev.placeNoClear(60 + i), s);
  assert.equal(dev.ls.writes, writes, 'plain moves do not write achievements');
  const m2 = await boot(dev);
  assert.deepEqual(m2.achievements.all().find((a) => a.id === 'star-jar').progress, [3, 50]);
  assert.ok(m2.achievements.all().find((a) => a.id === 'first-star').unlocked);
});

test('handleEvents is robust to junk and cheap', async () => {
  const m = await boot(device());
  assert.deepEqual(m.achievements.handleEvents(null, null), []);
  assert.deepEqual(m.achievements.handleEvents([], state()), []);
  assert.deepEqual(m.achievements.handleEvents([null, 1, { type: 'invalid', action: 'place', reason: 'x' }, { type: 'cleared' }], undefined), []);
  const batch = ev.placeClear(10, { lines: 1, combo: 1 });
  const t0 = performance.now();
  for (let i = 0; i < 20000; i++) m.achievements.handleEvents(batch, state());
  const per = (performance.now() - t0) / 20000;
  assert.ok(per < 0.2, `~${(per * 1000).toFixed(1)}µs per call`);
});

test('unlocks are retroactive from records (e.g. achievements copy lost)', async () => {
  const dev = device();
  const m = await boot(dev);
  m.records.recordGame({ mode: 'classic', score: 6000, stats: { ...zeroStats, bestCombo: 5, maxLines: 4, lines: 30, allClears: 1 } });
  await m.saves.flush();
  dev.ls.map.delete(KEYS.achievements);
  dev.ls.map.delete(KEYS.achievements + '.bak');
  dev.idb.store().delete(KEYS.achievements);
  const m2 = await boot(dev);
  const on = new Set(m2.achievements.all().filter((a) => a.unlocked).map((a) => a.id));
  for (const id of ['score-1k', 'score-5k', 'combo-5', 'first-combo', 'hat-trick', 'line-party', 'all-clear', 'first-clear']) assert.ok(on.has(id), id);
  assert.ok(!on.has('score-10k'));
});

test('merge never re-locks and keeps the earliest unlock time', () => {
  const a = { unlocked: { 'first-clear': 500, 'future-thing': 7 }, counters: { lines: 10, swaps: 1 } };
  const b = { unlocked: { 'first-clear': 300, 'hat-trick': 900 }, counters: { lines: 4, swaps: 9 } };
  const m = mergeAchievements(a, b);
  assert.deepEqual(m.unlocked, { 'first-clear': 300, 'future-thing': 7, 'hat-trick': 900 });
  assert.equal(m.counters.lines, 10);
  assert.equal(m.counters.swaps, 9);
  assert.deepEqual(mergeAchievements(m, emptyAchievements()), m);
  assert.deepEqual(sanitizeAchievements({ unlocked: { x: 'bad' }, counters: { lines: -1 } }).unlocked, { x: 1 });
});
