import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeEnvelope, decodeEnvelope, createLocalLayer } from '../../js/meta/storage.js';
import { migrate, KEYS } from '../../js/meta/schema.js';
import { device, boot, sleep, fakeGame } from './fakes.mjs';

const K = KEYS;

test('envelope round-trips and detects tampering, truncation and bad shapes', () => {
  const json = JSON.stringify({ a: 1, b: [1, 2, 3], s: 'é✨' });
  const env = encodeEnvelope(1, 7, 1234, json);
  const d = decodeEnvelope(env);
  assert.equal(d.ok, true);
  assert.equal(d.r, 7);
  assert.deepEqual(d.d, JSON.parse(json));
  assert.equal(decodeEnvelope(env.replace('"a":1', '"a":2')).reason, 'hash');
  assert.equal(decodeEnvelope(env.slice(0, -5)).reason, 'parse');
  assert.equal(decodeEnvelope('{"v":1}').reason, 'shape');
  assert.equal(decodeEnvelope('[]').reason, 'shape');
  assert.equal(decodeEnvelope('null').reason, 'shape');
  assert.equal(decodeEnvelope('').reason, 'empty');
  assert.equal(decodeEnvelope(null).reason, 'empty');
});

test('migrations run in order and a gap is an error', () => {
  const list = [
    { from: 1, to: 2, up: (d) => ({ ...d, two: true }) },
    { from: 2, to: 3, up: (d) => ({ ...d, three: d.two === true }) },
  ];
  assert.deepEqual(migrate({ x: 1 }, 1, 3, list), { x: 1, two: true, three: true });
  assert.deepEqual(migrate({ x: 1 }, 3, 3, list), { x: 1 });
  assert.throws(() => migrate({}, 1, 4, list));
  assert.throws(() => migrate({}, 1, 2, [{ from: 1, to: 3, up: (d) => d }]));
});

test('local layer: getter that throws, or setItem that always throws, means unavailable', () => {
  assert.equal(createLocalLayer(() => { throw new Error('SecurityError'); }).available, false);
  assert.equal(createLocalLayer({ setItem() { throw new Error('x'); }, removeItem() {}, getItem() { return null; } }).available, false);
  assert.equal(createLocalLayer(null).available, false);
});

async function populate(meta) {
  meta.settings.set('music', true);
  meta.settings.set('theme', 'day');
  meta.saves.save('classic', fakeGame(420, 30));
  meta.saves.save('daily', fakeGame(77, 4));
  meta.records.recordGame({ mode: 'classic', score: 1500, stats: { bestCombo: 4, maxLines: 3, lines: 40, allClears: 1 } });
  meta.achievements.handleEvents([{ type: 'cleared', lines: 2, combo: 2 }], { mode: 'classic' });
  await meta.saves.flush();
}

function check(meta) {
  assert.equal(meta.settings.get().music, true);
  assert.equal(meta.settings.get().theme, 'day');
  assert.equal(meta.saves.load('classic').score, 420);
  assert.equal(meta.saves.load('daily').turn, 4);
  assert.equal(meta.records.get().classic.best, 1500);
  assert.equal(meta.records.bestFor('classic'), 1500);
  assert.ok(meta.achievements.all().find((a) => a.id === 'first-combo').unlocked);
}

test('round-trip: everything survives a reload', async () => {
  const dev = device();
  await populate(await boot(dev));
  const m2 = await boot(dev);
  check(m2);
  const st = m2.storage.status();
  assert.equal(st.local, 'ok');
  assert.equal(st.idb, 'ok');
  assert.deepEqual(st.repaired, []);
});

test('localStorage wiped → restored from IndexedDB and localStorage repaired', async () => {
  const dev = device();
  await populate(await boot(dev));
  dev.ls.clear();
  const m2 = await boot(dev);
  check(m2);
  assert.ok(m2.storage.status().recovered.includes(K.records + '<-idb'));
  assert.ok(dev.ls.map.get(K.records), 'localStorage rewritten');
  dev.idb.wipe();
  check(await boot(dev)); // and the repaired localStorage alone is enough
});

test('IndexedDB wiped → restored from localStorage and IndexedDB repaired', async () => {
  const dev = device();
  await populate(await boot(dev));
  dev.idb.wipe();
  const m2 = await boot(dev);
  check(m2);
  await m2.saves.flush();
  assert.ok(dev.idb.store().get(K.saveClassic), 'IndexedDB rewritten');
  dev.ls.clear();
  check(await boot(dev));
});

test('localStorage newer than IndexedDB (mirror not flushed before the tab died) → localStorage wins', async () => {
  const dev = device();
  const m = await boot(dev, { mirrorDelayMs: 10_000 });
  m.saves.save('classic', fakeGame(10, 1));
  await m.saves.flush();
  m.saves.save('classic', fakeGame(20, 2)); // never mirrored: tab "killed" here
  m.records.recordGame({ mode: 'classic', score: 999 });
  const m2 = await boot(dev);
  assert.equal(m2.saves.load('classic').score, 20);
  assert.equal(m2.records.bestFor('classic'), 999);
  await m2.saves.flush();
  dev.ls.clear();
  const m3 = await boot(dev);
  assert.equal(m3.saves.load('classic').score, 20, 'IndexedDB was repaired');
  assert.equal(m3.records.bestFor('classic'), 999);
});

test('IndexedDB newer than localStorage (localStorage full) → IndexedDB wins and localStorage is repaired', async () => {
  const dev = device();
  const m = await boot(dev);
  m.saves.save('classic', fakeGame(10, 1));
  await m.saves.flush();
  const frozen = new Map(dev.ls.map);
  m.saves.save('classic', fakeGame(55, 9));
  await m.saves.flush();
  dev.ls.map.clear();
  for (const [k, v] of frozen) dev.ls.map.set(k, v); // localStorage rolled back to the older copy
  const m2 = await boot(dev);
  assert.equal(m2.saves.load('classic').score, 55);
  assert.ok(m2.storage.status().repaired.some((r) => r.startsWith(K.saveClassic + ':local')));
  dev.idb.wipe();
  assert.equal((await boot(dev)).saves.load('classic').score, 55);
});

test('a cleared save (tombstone) is not resurrected by an older copy in the other store', async () => {
  const dev = device();
  const m = await boot(dev, { mirrorDelayMs: 10_000 });
  m.saves.save('classic', fakeGame(300, 12));
  await m.saves.flush();
  m.saves.clear('classic'); // game over; IndexedDB still holds the old game
  assert.equal(m.saves.load('classic'), null);
  const m2 = await boot(dev);
  assert.equal(m2.saves.load('classic'), null);
});

test('corrupt main value falls back to .bak, then defaults; other keys are untouched', async () => {
  const dev = device();
  const m = await boot(dev, { indexedDB: null });
  m.saves.save('classic', fakeGame(100, 1));
  m.saves.save('classic', fakeGame(200, 2));
  m.records.recordGame({ mode: 'classic', score: 700 });
  // Truncated JSON in the main copy.
  dev.ls.map.set(K.saveClassic, dev.ls.map.get(K.saveClassic).slice(0, 40));
  // Garbage settings.
  dev.ls.map.set(K.settings, '{{{not json');
  const m2 = await boot(dev, { indexedDB: null });
  assert.equal(m2.saves.load('classic').score, 100, 'previous good value from .bak');
  assert.equal(m2.records.bestFor('classic'), 700);
  assert.equal(m2.settings.get().music, false, 'defaults');
  // Both copies corrupt → no saved game, nothing crashes.
  dev.ls.map.set(K.saveClassic, 'x');
  dev.ls.map.set(K.saveClassic + '.bak', '{"v":1,"r":1,"t":1,"h":"00000000","d":{}}');
  const m3 = await boot(dev, { indexedDB: null });
  assert.equal(m3.saves.load('classic'), null);
  assert.equal(m3.records.bestFor('classic'), 700);
});

test('wrong types are sanitised and salvaged by merging every valid copy', async () => {
  const dev = device();
  const m = await boot(dev, { indexedDB: null });
  m.records.recordGame({ mode: 'classic', score: 900 });
  m.records.recordGame({ mode: 'classic', score: 100 });
  // Rewrite main with a valid envelope but a damaged best (string): the .bak still knows 900.
  const env = JSON.parse(dev.ls.map.get(K.records));
  env.d.classic.best = 'lots';
  env.d.classic.games = -4;
  const json = JSON.stringify(env.d);
  dev.ls.map.set(K.records, encodeEnvelope(1, env.r, env.t, json));
  const m2 = await boot(dev, { indexedDB: null });
  assert.equal(m2.records.bestFor('classic'), 900);
  assert.equal(m2.records.get().classic.games, 1, 'max of valid counters');
  // Settings: valid fields kept, invalid ones defaulted.
  dev.ls.map.set(K.settings, encodeEnvelope(1, 50, 1, JSON.stringify({ sfx: false, haptics: 'yes', theme: 'neon', extra: 1 })));
  const s = (await boot(dev, { indexedDB: null })).settings.get();
  assert.equal(s.sfx, false);
  assert.equal(s.haptics, true);
  assert.equal(s.theme, 'auto');
  assert.equal('extra' in s, false);
});

test('values from a future schema version are parked, not lost, and never crash', async () => {
  const dev = device();
  const m = await boot(dev, { indexedDB: null });
  m.records.recordGame({ mode: 'classic', score: 400 });
  m.records.recordGame({ mode: 'classic', score: 300 });
  const future = encodeEnvelope(9, 99, 1, JSON.stringify({ shiny: 'v9 shape' }));
  dev.ls.map.set(K.records, future);
  const m2 = await boot(dev, { indexedDB: null });
  assert.equal(m2.records.bestFor('classic'), 400, 'fell back to .bak');
  assert.equal(dev.ls.map.get(K.records + '.future'), future);
  m2.records.recordGame({ mode: 'classic', score: 450 });
  assert.equal(dev.ls.map.get(K.records + '.future'), future, 'parked copy kept');
  const m3 = await boot(dev, { indexedDB: null });
  assert.equal(m3.records.bestFor('classic'), 450, 'new writes outrank the unreadable future revision');
});

test('migration list is applied on read (schema override)', async () => {
  const dev = device();
  const m = await boot(dev, { indexedDB: null });
  m.saves.save('classic', fakeGame(5, 5));
  const overrides = {
    [K.saveClassic]: { version: 2, migrations: [{ from: 1, to: 2, up: (d) => ({ ...d, migrated: true }) }] },
  };
  const m2 = await boot(dev, { indexedDB: null, schemaOverrides: overrides });
  assert.equal(m2.saves.load('classic').migrated, true);
  assert.equal(JSON.parse(dev.ls.map.get(K.saveClassic)).v, 2, 'rewritten at the new version');
  // A broken migration falls back to defaults instead of crashing.
  const bad = { [K.records]: { version: 2, migrations: [{ from: 1, to: 2, up: () => { throw new Error('boom'); } }] } };
  m2.records.recordGame({ mode: 'classic', score: 10 });
  const m3 = await boot(dev, { indexedDB: null, schemaOverrides: { ...overrides, ...bad } });
  assert.equal(m3.records.bestFor('classic'), 0);
  assert.equal(m3.saves.load('classic').migrated, true);
});

test('quota errors: localStorage full → keeps playing, IndexedDB keeps the data, reload restores it', async () => {
  const dev = device({ quota: 4000 });
  dev.ls.map.set('other-app:blob', 'x'.repeat(3200)); // someone else on the same origin
  const m = await boot(dev);
  for (let i = 0; i < 20; i++) m.saves.save('classic', fakeGame(i * 10, i));
  m.records.recordGame({ mode: 'classic', score: 1234 });
  assert.equal(m.saves.load('classic').score, 190);
  assert.equal(m.storage.status().local, 'degraded');
  await m.saves.flush();
  assert.equal(dev.ls.map.get('other-app:blob').length, 3200, 'never touches other keys');
  const m2 = await boot(dev);
  assert.equal(m2.saves.load('classic').score, 190);
  assert.equal(m2.records.bestFor('classic'), 1234);
});

test('quota: our .bak copies are dropped first to make room', async () => {
  const dev = device();
  const m = await boot(dev, { indexedDB: null });
  m.saves.save('classic', fakeGame(1, 1));
  m.saves.save('classic', fakeGame(2, 2));
  assert.ok(dev.ls.map.has(K.saveClassic + '.bak'));
  dev.ls.quota = dev.ls.used() + 50; // nearly full
  m.saves.save('classic', fakeGame(3, 3));
  assert.equal(JSON.parse(dev.ls.map.get(K.saveClassic)).d.score, 3);
  assert.equal(m.storage.status().local, 'ok');
});

test('storage that throws everywhere → fully in-memory, nothing crashes', async () => {
  const m = await boot(device(), {
    localStorage: () => { throw new Error('SecurityError'); },
    indexedDB: () => { throw new Error('SecurityError'); },
  });
  m.saves.save('classic', fakeGame(5, 5));
  m.settings.set('music', true);
  assert.equal(m.saves.load('classic').score, 5);
  assert.equal(m.settings.get().music, true);
  assert.equal(m.records.recordGame({ mode: 'classic', score: 50 }).best, 50);
  await m.saves.flush();
  assert.match(m.backup.exportCode(), /^BRK1/);
  const st = m.storage.status();
  assert.equal(st.local, 'unavailable');
  assert.equal(st.idb, 'unavailable');

  const dev = device();
  dev.idb.failOpen = 'throw';
  const m2 = await boot(dev);
  m2.saves.save('daily', fakeGame(8, 8));
  await m2.saves.flush();
  dev.ls.throwAll = true; // storage starts throwing mid-session
  m2.saves.save('daily', fakeGame(9, 9));
  assert.equal(m2.saves.load('daily').score, 9);
});

test('IndexedDB that errors on open or on writes never breaks localStorage persistence', async () => {
  const dev = device();
  dev.idb.failOpen = 'error';
  const m = await boot(dev);
  m.saves.save('classic', fakeGame(31, 3));
  await m.saves.flush();
  assert.equal((await boot(dev)).saves.load('classic').score, 31);

  const dev2 = device();
  const m2 = await boot(dev2, { mirrorDelayMs: 5 });
  dev2.idb.failWrites = true;
  m2.saves.save('classic', fakeGame(32, 3));
  await m2.saves.flush();
  assert.equal(m2.storage.status().idb, 'error');
  dev2.idb.failWrites = false;
  await m2.saves.flush();
  assert.equal(JSON.parse(dev2.idb.store().get(K.saveClassic)).d.score, 32, 'retried later');
  assert.equal(m2.storage.status().idb, 'ok');
});

test('IndexedDB that hangs on open: startup proceeds on localStorage, late copy is reconciled', async () => {
  const dev = device();
  const m = await boot(dev);
  m.records.recordGame({ mode: 'classic', score: 5000 });
  m.saves.save('classic', fakeGame(50, 5));
  await m.saves.flush();
  dev.ls.clear(); // eviction…
  dev.idb.hangOpen = true; // …and a slow IndexedDB
  const t0 = Date.now();
  const m2 = await boot(dev, { idbTimeoutMs: 100 });
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(m2.records.bestFor('classic'), 0, 'not known yet');
  assert.equal(m2.storage.status().idb, 'pending');
  dev.idb.release();
  await sleep(30);
  assert.equal(m2.records.bestFor('classic'), 5000, 'merged when IndexedDB answered');
  assert.equal(m2.saves.load('classic').score, 50);
  assert.equal(m2.storage.status().idb, 'ok');
});

test('late IndexedDB copy vs a game started this session: compareSaves can keep the local one', async () => {
  const dev = device();
  const m = await boot(dev);
  m.saves.save('classic', fakeGame(50, 5));
  await m.saves.flush();
  dev.ls.clear();
  dev.idb.hangOpen = true;
  // (Without a compareSaves hook the late copy wins: see regressions.test.mjs.)
  const m2 = await boot(dev, { idbTimeoutMs: 50, compareSaves: () => 'local' });
  m2.saves.save('classic', fakeGame(1, 1)); // new game started before IndexedDB answered
  dev.idb.release();
  await sleep(30);
  await m2.saves.flush();
  assert.equal(m2.saves.load('classic').score, 1);
  dev.ls.clear();
  assert.equal((await boot(dev)).saves.load('classic').score, 1);
});

test('IndexedDB mirror is coalesced; flush() pushes it out immediately', async () => {
  const dev = device();
  const m = await boot(dev, { mirrorDelayMs: 60_000 });
  const before = dev.idb.writeTx;
  for (let i = 0; i < 50; i++) m.saves.save('classic', fakeGame(i, i));
  assert.equal(dev.idb.writeTx, before, 'nothing written per move');
  assert.equal(JSON.parse(dev.ls.map.get(K.saveClassic)).d.score, 49, 'localStorage is synchronous');
  await m.saves.flush();
  assert.equal(dev.idb.writeTx, before + 1, 'one transaction for the burst');
  assert.equal(JSON.parse(dev.idb.store().get(K.saveClassic)).d.score, 49);
  const m2 = await boot(dev, { mirrorDelayMs: 20 });
  m2.saves.save('classic', fakeGame(77, 1));
  await sleep(60);
  assert.equal(JSON.parse(dev.idb.store().get(K.saveClassic)).d.score, 77, 'debounced write lands on its own');
});

test('pagehide / visibilitychange trigger a flush', async () => {
  const dev = device();
  const listeners = {};
  const target = (name) => ({ addEventListener: (t, fn) => { listeners[name + ':' + t] = fn; } });
  const doc = { ...target('doc'), visibilityState: 'visible' };
  const m = await boot(dev, { window: target('win'), document: doc, mirrorDelayMs: 60_000 });
  m.saves.save('classic', fakeGame(64, 1));
  listeners['win:pagehide']();
  await sleep(10);
  assert.equal(JSON.parse(dev.idb.store().get(K.saveClassic)).d.score, 64);
  m.saves.save('classic', fakeGame(65, 1));
  doc.visibilityState = 'hidden';
  listeners['doc:visibilitychange']();
  await sleep(10);
  assert.equal(JSON.parse(dev.idb.store().get(K.saveClassic)).d.score, 65);
});

test('storage event from another tab merges records monotonically', async () => {
  const dev = device();
  let fire;
  const win = { addEventListener: (t, fn) => { if (t === 'storage') fire = fn; } };
  const tabA = await boot(dev, { window: win });
  const tabB = await boot(dev, { window: null });
  tabB.records.recordGame({ mode: 'classic', score: 3000 });
  fire({ key: K.records, newValue: dev.ls.map.get(K.records) });
  assert.equal(tabA.records.bestFor('classic'), 3000);
  tabA.records.recordGame({ mode: 'classic', score: 10 });
  assert.equal(tabA.records.bestFor('classic'), 3000, 'tab A did not overwrite B\'s best');
  assert.equal((await boot(dev)).records.bestFor('classic'), 3000);
  fire({ key: K.records, newValue: 'garbage' }); // ignored
  fire({ key: 'unrelated', newValue: 'x' });
});

test('validateSave hook rejects an unloadable game and falls back to the previous one', async () => {
  const dev = device();
  const m = await boot(dev, { indexedDB: null });
  m.saves.save('classic', fakeGame(10, 1));
  m.saves.save('classic', { ...fakeGame(20, 2), broken: true });
  const m2 = await boot(dev, { indexedDB: null, validateSave: (mode, d) => !d.broken });
  assert.equal(m2.saves.load('classic').score, 10);
});

test('first run persists default settings', async () => {
  const dev = device();
  const m = await boot(dev, { matchMedia: () => ({ matches: true }) });
  assert.deepEqual(m.settings.get(), { sfx: true, music: false, haptics: true, theme: 'auto' });
  assert.ok(dev.ls.map.get(K.settings), 'stored on first run');
  m.settings.set('reducedMotion', true); // retired setting: ignored, never stored
  assert.equal('reducedMotion' in (await boot(dev)).settings.get(), false);
});

test('navigator.storage.persist is requested once when not yet persisted', async () => {
  let asked = 0;
  const nav = { storage: { persisted: async () => false, persist: async () => { asked++; return true; } } };
  const m = await boot(device(), { navigator: nav });
  await sleep(5);
  assert.equal(asked, 1);
  assert.equal(m.storage.status().persisted, true);
  const nav2 = { storage: { persisted: async () => true, persist: async () => { asked++; return true; } } };
  await boot(device(), { navigator: nav2 });
  await sleep(5);
  assert.equal(asked, 1);
  await boot(device(), { navigator: { storage: { persist: () => { throw new Error('nope'); } } } });
});
