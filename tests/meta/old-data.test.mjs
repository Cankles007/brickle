// Data written by the live version with stars, Swap and Hint (see fixtures/make-v1-player.mjs)
// must keep working on the player's phone with no action from him.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeEnvelope } from '../../js/meta/storage.js';
import { KEYS } from '../../js/meta/schema.js';
import { ACHIEVEMENTS, COUNTERS } from '../../js/meta/achievements.js';
import { device, boot } from './fakes.mjs';

const OLD = JSON.parse(readFileSync(new URL('./fixtures/v1-player.json', import.meta.url), 'utf8'));
const REMOVED = ['first-star', 'switcheroo', 'bright-idea', 'escape', 'pocketful', 'star-jar', 'swap-shop'];
const KEPT_UNLOCKED = OLD.expect.unlocked.filter((id) => !REMOVED.includes(id));
const zeroStats = { placed: 0, cellsPlaced: 0, lines: 0, clears: 0, bestCombo: 0, maxLines: 0, allClears: 0 };

/** The player's phone as the live version left it. */
function oldPhone({ local = true, idb = true } = {}) {
  const dev = device({ time: OLD.time });
  if (local) for (const [k, v] of Object.entries(OLD.localStorage)) dev.ls.map.set(k, v);
  if (idb) dev.idb.seed(OLD.indexedDB);
  return dev;
}

const unlockedIds = (m) => m.achievements.all().filter((a) => a.unlocked).map((a) => a.id);
const stored = (dev, key) => decodeEnvelope(dev.ls.map.get(key));
const parkedKeys = (dev) => [...dev.ls.map.keys()].filter((k) => /\.(future|invalid|conflict)$/.test(k));

test('fixture really is old-format data: removed trophies unlocked, star counters, a v1 save with stars', () => {
  for (const id of REMOVED) assert.ok(OLD.expect.unlocked.includes(id), id);
  assert.ok(KEPT_UNLOCKED.length >= 8);
  const ach = decodeEnvelope(OLD.localStorage[KEYS.achievements]);
  for (const c of ['stars', 'swaps', 'hints', 'escapes', 'maxStarsHeld']) assert.ok(ach.d.counters[c] > 0, c);
  const game = OLD.expect.save.game;
  assert.equal(game.v, 1);
  assert.ok('stars' in game && 'stuck' in game && Array.isArray(game.board.stars));
  assert.ok('stars' in game.stats && 'swaps' in game.stats && 'hints' in game.stats);
});

for (const [label, where] of [
  ['both stores', {}],
  ['localStorage only', { idb: false }],
  ['IndexedDB only', { local: false }],
]) {
  test(`old phone (${label}): everything kept loads, removed trophies never show, nothing parked`, async () => {
    const dev = oldPhone(where);
    const m = await boot(dev);
    assert.deepEqual(m.settings.get(), OLD.expect.settings);
    assert.deepEqual(m.records.get(), OLD.expect.records);
    assert.equal(m.records.bestFor('classic'), OLD.expect.records.classic.best);
    assert.equal(m.records.get().dayStreak, 3);
    assert.deepEqual(m.saves.load('classic'), OLD.expect.save, 'v1 core save passed through untouched');
    assert.equal(m.saves.load('daily'), null);

    const all = m.achievements.all();
    assert.deepEqual(all.map((a) => a.id), ACHIEVEMENTS.map((d) => d.id));
    for (const id of REMOVED) assert.ok(!all.some((a) => a.id === id), `${id} not shown`);
    assert.deepEqual(unlockedIds(m).sort(), [...KEPT_UNLOCKED].sort(), 'every remaining trophy kept');
    assert.equal(`${unlockedIds(m).length} of ${all.length}`, `${KEPT_UNLOCKED.length} of ${ACHIEVEMENTS.length}`);
    const at = decodeEnvelope(OLD.localStorage[KEYS.achievements]).d.unlocked;
    for (const a of all.filter((x) => x.unlocked)) assert.equal(a.unlockedAt, at[a.id], `${a.id} keeps its date`);
    assert.deepEqual(all.find((a) => a.id === 'warming-up').progress, [7, 10]);
    assert.deepEqual(all.find((a) => a.id === 'brick-buddy').progress, [7, 100]);

    assert.deepEqual(parkedKeys(dev), []);
    assert.deepEqual(m.storage.status().parked, []);
  });
}

test('old phone: playing on never re-toasts a removed trophy, and stored data drops the old counters', async () => {
  const dev = oldPhone();
  const m = await boot(dev);
  const piece = { uid: 1, shapeId: 'I2', hue: 3, cells: [[0, 0], [0, 1]], rows: 1, cols: 2 };
  const state = { mode: 'classic', seed: 1, board: { size: 8, cells: [] }, tray: [], score: 0, combo: 0, sinceClear: 0,
    status: 'playing', turn: 0, stats: zeroStats };
  const fresh = [];
  for (let i = 0; i < 4; i++) {
    fresh.push(...m.achievements.handleEvents([
      { type: 'placed', trayIndex: 0, piece, row: 0, col: 0, cells: [[0, 0], [0, 1]], points: 2 },
      { type: 'cleared', rows: [0], cols: [], lines: 1, cells: [{ row: 0, col: 0, hue: 3 }], points: 10, combo: 1 },
      { type: 'allClear', points: 300 },
      { type: 'score', score: 400 * (i + 1), delta: 400 },
    ], state));
  }
  fresh.push(...m.achievements.handleEvents([{ type: 'gameOver', score: 1600, stats: { ...zeroStats, allClears: 4 } }], state));
  assert.deepEqual(fresh.map((a) => a.id).sort(), ['all-clear']);
  for (const id of REMOVED) assert.ok(!unlockedIds(m).includes(id));

  const ach = stored(dev, KEYS.achievements);
  assert.equal(ach.v, 1, 'same schema version: an older cached build can still read it');
  assert.deepEqual(Object.keys(ach.d.counters).sort(), [...COUNTERS].sort());
  assert.equal(ach.d.counters.games, 8);
  assert.equal(ach.d.counters.bestScore, OLD.expect.records.classic.best);

  const m2 = await boot(dev);
  assert.deepEqual(unlockedIds(m2).sort(), [...KEPT_UNLOCKED, 'all-clear'].sort());
  assert.deepEqual(m2.records.get(), OLD.expect.records);
  assert.deepEqual(m2.settings.get(), OLD.expect.settings);
});

test('old phone: finishing the v1 game in progress records it (old stats keys are ignored)', async () => {
  const dev = oldPhone();
  const m = await boot(dev);
  const old = OLD.expect.save.game;
  const before = m.records.get().classic;
  const result = m.records.recordGame({ mode: 'classic', score: old.score, stats: old.stats });
  assert.equal(result.isBest, false);
  const after = m.records.get().classic;
  assert.equal(after.games, before.games + 1);
  assert.equal(after.lines, before.lines + old.stats.lines);
  assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort());
  assert.equal(stored(dev, KEYS.records).v, 1);
});

test('a v1 save reaches validateSave exactly as stored', async () => {
  const seen = [];
  const dev = oldPhone();
  const m = await boot(dev, { validateSave: (mode, data) => { seen.push([mode, data]); return true; } });
  assert.ok(seen.length > 0);
  for (const [mode, data] of seen) {
    assert.equal(mode, 'classic');
    assert.deepEqual(data, OLD.expect.save);
  }
  assert.deepEqual(m.saves.load('classic'), OLD.expect.save);
});

test('a backup code exported by the old version imports on a new device', async () => {
  const dev = device({ time: OLD.time + 3600 * 1000 });
  const m = await boot(dev);
  assert.deepEqual(m.backup.importCode(OLD.backupCode), { ok: true });
  assert.deepEqual(m.settings.get(), OLD.expect.settings);
  assert.deepEqual(m.records.get(), OLD.expect.records);
  assert.deepEqual(m.saves.load('classic'), OLD.expect.save);
  assert.deepEqual(unlockedIds(m).sort(), [...KEPT_UNLOCKED].sort());
  for (const id of REMOVED) assert.ok(!m.achievements.all().some((a) => a.id === id));
  assert.deepEqual(Object.keys(stored(dev, KEYS.achievements).d.counters).sort(), [...COUNTERS].sort());
  assert.deepEqual(parkedKeys(dev), []);

  // Importing it again on the old phone itself changes nothing.
  const phone = oldPhone();
  const p = await boot(phone);
  assert.deepEqual(p.backup.importCode(OLD.backupCode), { ok: true });
  assert.deepEqual(unlockedIds(p).sort(), [...KEPT_UNLOCKED].sort());
  assert.deepEqual(p.records.get(), OLD.expect.records);
});

test('a backup code from this version still reads back on its own', async () => {
  const m = await boot(oldPhone());
  const fresh = await boot(device({ time: OLD.time }));
  assert.deepEqual(fresh.backup.importCode(m.backup.exportCode()), { ok: true });
  assert.deepEqual(unlockedIds(fresh).sort(), [...KEPT_UNLOCKED].sort());
  assert.deepEqual(fresh.records.get(), OLD.expect.records);
});
