// Regression tests for the review findings of 2026-12-18 (each failed before its fix).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeEnvelope, decodeEnvelope } from '../../js/meta/storage.js';
import { KEYS } from '../../js/meta/schema.js';
import { encodeCode } from '../../js/meta/backup.js';
import { applyGame, emptyRecords } from '../../js/meta/records.js';
import { device, boot, sleep, fakeGame } from './fakes.mjs';

const K = KEYS;
const tick = () => new Promise((r) => setTimeout(r, 0));
const lsData = (dev, key) => {
  const s = dev.ls.map.get(key);
  return s == null ? undefined : decodeEnvelope(s).d;
};
const idbData = (dev, key) => {
  const s = dev.idb.store()?.get(key);
  return s == null ? undefined : decodeEnvelope(s).d;
};
const revNow = (dev) => {
  const s = dev.ls.map.get(K.saveClassic);
  return s == null ? -1 : decodeEnvelope(s).r;
};
/** What the integrator will pass: keep the game with more placements. */
const morePlacements = (mode, local, late) =>
  ((local && local.stats && local.stats.placed) || 0) > ((late && late.stats && late.stats.placed) || 0) ? 'local' : 'late';

/** A device whose localStorage was evicted while IndexedDB still holds a 30-move game. */
async function evictedWithGameInIdb(turns = 30) {
  const dev = device();
  const m = await boot(dev);
  m.saves.save('classic', fakeGame(turns * 10, turns));
  await m.saves.flush();
  dev.ls.clear(); // iOS eviction / "clear site data" for localStorage only
  dev.idb.hangOpen = true; // and IndexedDB is slow to open this launch
  return dev;
}

// ---- 1. late IndexedDB copy vs. a blind local write -------------------------------------------

test('#1 slow IndexedDB: the 30-move game is not replaced by the empty game written at launch', async () => {
  const dev = await evictedWithGameInIdb(30);
  const m = await boot(dev, { idbTimeoutMs: 40 });
  const heard = [];
  m.saves.subscribe((mode) => heard.push([mode, m.saves.load(mode)?.turn]));
  assert.equal(m.saves.load('classic'), null, 'not known yet');
  m.saves.save('classic', fakeGame(0, 0)); // main.js starts a fresh game and saves it at once
  dev.idb.release();
  await sleep(30);
  assert.equal(m.saves.load('classic').turn, 30, 'late IndexedDB game adopted (no hook: late wins)');
  assert.deepEqual(heard, [['classic', 30]], 'app told once, asynchronously');
  assert.equal(lsData(dev, K.saveClassic + '.conflict').turn, 0, 'the fresh game is parked, not deleted');
  assert.ok(m.storage.status().conflicts.includes(K.saveClassic + ':late'));
  await m.saves.flush();
  assert.equal(idbData(dev, K.saveClassic).turn, 30, 'IndexedDB still has the 30-move game');
  assert.equal(idbData(dev, K.saveClassic + '.conflict').turn, 0);
  assert.equal((await boot(dev)).saves.load('classic').turn, 30, 'and it survives a relaunch');
  dev.ls.clear();
  assert.equal((await boot(dev)).saves.load('classic').turn, 30);
});

test('#1 compareSaves decides by content: a longer local game is kept, the late one parked, no notification', async () => {
  const dev = await evictedWithGameInIdb(30);
  const calls = [];
  const m = await boot(dev, {
    idbTimeoutMs: 40,
    compareSaves: (mode, local, late) => { calls.push([mode, local.turn, late.turn]); return morePlacements(mode, local, late); },
  });
  let heard = 0;
  m.saves.subscribe(() => heard++);
  for (let i = 0; i <= 40; i++) m.saves.save('classic', fakeGame(i, i)); // IndexedDB hung for a long time
  dev.idb.release();
  await sleep(30);
  assert.deepEqual(calls, [['classic', 40, 30]]);
  assert.equal(m.saves.load('classic').turn, 40);
  assert.equal(heard, 0, 'nothing changed for the app');
  assert.equal(lsData(dev, K.saveClassic + '.conflict').turn, 30, 'late game parked');
  assert.ok(m.storage.status().conflicts.includes(K.saveClassic + ':local'));
  await m.saves.flush();
  assert.equal(idbData(dev, K.saveClassic).turn, 40, 'IndexedDB now holds the kept game');
  dev.ls.clear();
  assert.equal((await boot(dev)).saves.load('classic').turn, 40);
});

test('#1 compareSaves that throws or returns junk falls back to the late copy', async () => {
  for (const compareSaves of [() => { throw new Error('boom'); }, () => 'maybe']) {
    const dev = await evictedWithGameInIdb(12);
    const m = await boot(dev, { idbTimeoutMs: 40, compareSaves });
    m.saves.save('classic', fakeGame(0, 0));
    dev.idb.release();
    await sleep(30);
    assert.equal(m.saves.load('classic').turn, 12);
  }
});

test('#1 a cleared slot written blind does not hide the late game either', async () => {
  const dev = await evictedWithGameInIdb(9);
  const m = await boot(dev, { idbTimeoutMs: 40, compareSaves: morePlacements });
  m.saves.save('classic', fakeGame(0, 0));
  m.saves.clear('classic'); // e.g. game over within the window
  dev.idb.release();
  await sleep(30);
  assert.equal(m.saves.load('classic').turn, 9);
});

test('#1 no rollback: a late copy that localStorage already knew about never beats this session\'s moves', async () => {
  const dev = device();
  const m = await boot(dev, { mirrorDelayMs: 60_000 });
  m.saves.save('classic', fakeGame(90, 9));
  await m.saves.flush(); // IndexedDB: turn 9
  m.saves.save('classic', fakeGame(100, 10)); // localStorage only: turn 10
  dev.idb.hangOpen = true;
  const m2 = await boot(dev, { idbTimeoutMs: 40 });
  let heard = 0;
  m2.saves.subscribe(() => heard++);
  assert.equal(m2.saves.load('classic').turn, 10);
  m2.saves.save('classic', fakeGame(110, 11)); // the player continues before IndexedDB answers
  dev.idb.release();
  await sleep(30);
  assert.equal(m2.saves.load('classic').turn, 11);
  assert.equal(heard, 0);
  assert.deepEqual(m2.storage.status().conflicts, []);
});

test('#1 untouched mode: a late copy is adopted and reported through saves.subscribe', async () => {
  const dev = device();
  const m = await boot(dev);
  m.saves.save('daily', fakeGame(70, 7));
  await m.saves.flush();
  dev.ls.clear();
  dev.idb.hangOpen = true;
  const m2 = await boot(dev, { idbTimeoutMs: 40 });
  const heard = [];
  m2.saves.subscribe((mode) => heard.push(mode));
  m2.saves.save('classic', fakeGame(1, 1)); // the app plays Classic; Daily untouched
  dev.idb.release();
  await sleep(30);
  assert.deepEqual(heard, ['daily']);
  assert.equal(m2.saves.load('daily').turn, 7);
  assert.equal(m2.saves.load('classic').turn, 1);
});

test('#1 an app that ignores the notification and keeps saving still never loses the adopted game', async () => {
  const dev = await evictedWithGameInIdb(30);
  const m = await boot(dev, { idbTimeoutMs: 40 });
  m.saves.save('classic', fakeGame(0, 0));
  dev.idb.release();
  await sleep(30);
  // No subscriber: the app's next move overwrites the slot with its fresh game…
  m.saves.save('classic', fakeGame(1, 1));
  m.saves.save('classic', fakeGame(2, 2));
  assert.equal(m.saves.load('classic').turn, 2);
  // …but the 30-move game was moved aside first.
  assert.equal(lsData(dev, K.saveClassic + '.conflict').turn, 30);
  await m.saves.flush();
  assert.equal(idbData(dev, K.saveClassic + '.conflict').turn, 30);
  // An app that did read it (load) is trusted to have decided: no extra parking.
  m.saves.load('classic');
  m.saves.save('classic', fakeGame(3, 3));
  assert.equal(lsData(dev, K.saveClassic + '.conflict').turn, 30);
});

// ---- 2. unreadable saves are parked, not overwritten ------------------------------------------

test('#2 a save that fails validateSave everywhere is parked under .invalid before the repair', async () => {
  const dev = device();
  const m = await boot(dev);
  m.saves.save('classic', fakeGame(10, 1));
  m.saves.save('classic', fakeGame(20, 2));
  await m.saves.flush();
  const newest = dev.ls.map.get(K.saveClassic);
  // A future core can't read today's saves (or a deserialize bug): every copy fails validation.
  const m2 = await boot(dev, { validateSave: () => false });
  assert.equal(m2.saves.load('classic'), null, 'nothing loadable, nothing crashes');
  assert.equal(dev.ls.map.get(K.saveClassic + '.invalid'), newest, 'newest invalid copy parked');
  await m2.saves.flush();
  assert.equal(dev.idb.store().get(K.saveClassic + '.invalid'), newest, 'in IndexedDB too');
  assert.ok(m2.storage.status().parked.includes(K.saveClassic + '.invalid'));
  // The next load still sees the older invalid .bak; it must not replace the newer parked copy.
  await boot(dev, { validateSave: () => false });
  assert.equal(dev.ls.map.get(K.saveClassic + '.invalid'), newest, 'only the most recent one is kept');
  // A later version that can read it recovers the game from the parked copy.
  assert.equal(decodeEnvelope(dev.ls.map.get(K.saveClassic + '.invalid')).d.turn, 2);
});

test('#2 an invalid late IndexedDB copy is parked before being repaired over', async () => {
  const dev = device();
  const m = await boot(dev);
  m.saves.save('daily', { ...fakeGame(5, 5), broken: true });
  await m.saves.flush();
  const raw = dev.idb.store().get(K.saveDaily);
  dev.ls.clear();
  dev.idb.hangOpen = true;
  const m2 = await boot(dev, { idbTimeoutMs: 40, validateSave: (mode, d) => !d.broken });
  m2.saves.save('daily', fakeGame(1, 1));
  dev.idb.release();
  await sleep(30);
  await m2.saves.flush();
  assert.equal(dev.ls.map.get(K.saveDaily + '.invalid'), raw);
  assert.equal(dev.idb.store().get(K.saveDaily + '.invalid'), raw);
  assert.equal(idbData(dev, K.saveDaily).turn, 1, 'repair still happened');
});

// ---- 3. two windows sharing storage -----------------------------------------------------------

/** Two app windows on one device. `events`: deliver storage events to the other window. */
async function twoWindows({ events = false } = {}) {
  const dev = device();
  const listeners = { A: null, B: null };
  const win = (name) => ({ addEventListener: (t, fn) => { if (t === 'storage') listeners[name] = fn; } });
  const A = await boot(dev, { window: win('A') });
  const B = await boot(dev, { window: win('B') });
  // Wrap save/clear so the *other* window gets the storage event a browser would send.
  for (const [me, other] of [[A, 'B'], [B, 'A']]) {
    for (const fn of ['save', 'clear']) {
      const orig = me.saves[fn];
      me.saves[fn] = (...args) => {
        const before = dev.ls.map.get(K.saveClassic);
        orig(...args);
        const after = dev.ls.map.get(K.saveClassic);
        if (events && after !== before) listeners[other]({ key: K.saveClassic, newValue: after ?? null });
      };
    }
  }
  return { dev, A, B, listeners };
}

test('#3 a stale window cannot overwrite the longer game another window saved; it adopts it instead', async () => {
  const { dev, A, B } = await twoWindows({ events: false }); // B was in the background: no events
  for (let i = 1; i <= 10; i++) A.saves.save('classic', fakeGame(i, i));
  B.saves.load('classic'); // B shows nothing yet / an old view
  // B loaded at turn 0 (empty); A carries on to turn 50.
  for (let i = 11; i <= 50; i++) A.saves.save('classic', fakeGame(i, i));
  const heard = [];
  B.saves.subscribe((mode) => heard.push([mode, B.saves.load(mode).turn]));
  B.saves.save('classic', fakeGame(1, 1)); // one move in the stale window
  assert.equal(lsData(dev, K.saveClassic).turn, 50, 'A\'s game was not clobbered');
  assert.equal(B.saves.load('classic').turn, 50, 'B now has the newer game');
  assert.equal(lsData(dev, K.saveClassic + '.conflict').turn, 1, 'B\'s refused move is parked');
  await tick();
  assert.deepEqual(heard, [['classic', 50]]);
  // B adopted it: its next save goes through.
  B.saves.save('classic', fakeGame(51, 51));
  assert.equal(lsData(dev, K.saveClassic).turn, 51);
  // A stale clear (game over in the old game) is refused the same way.
  A.saves.clear('classic');
  assert.equal(lsData(dev, K.saveClassic).turn, 51);
  assert.equal(A.saves.load('classic').turn, 51);
});

test('#3 the storage-event path notifies saves.subscribe', async () => {
  const { dev, A, B } = await twoWindows({ events: true });
  const heard = [];
  A.saves.subscribe((mode) => heard.push([mode, A.saves.load(mode)?.turn ?? null]));
  B.saves.save('classic', fakeGame(7, 7));
  await tick();
  assert.deepEqual(heard, [['classic', 7]]);
  assert.equal(A.saves.load('classic').turn, 7);
  B.saves.clear('classic');
  await tick();
  assert.deepEqual(heard[1], ['classic', null], 'a finished game is reported too');
  // Own saves never notify.
  A.saves.save('classic', fakeGame(8, 8));
  await tick();
  assert.equal(heard.length, 2);
  assert.equal(lsData(dev, K.saveClassic).turn, 8);
});

test('#3 rapid alternating writes converge (no lost newer game, no ping-pong, no deadlock)', async () => {
  for (const events of [false, true]) {
    const { dev, A, B } = await twoWindows({ events });
    let accepted = 0;
    let refused = 0;
    // Simulated integrator: each window plays its in-memory game and adopts what it is told about.
    const app = (meta) => {
      const st = { turn: meta.saves.load('classic')?.turn ?? 0, refusedAtWrite: -1 };
      meta.saves.subscribe(() => { st.turn = meta.saves.load('classic')?.turn ?? 0; });
      st.move = () => {
        const storedBefore = lsData(dev, K.saveClassic)?.turn ?? 0;
        const revBefore = revNow(dev);
        st.turn++;
        meta.saves.save('classic', fakeGame(st.turn, st.turn));
        const stored = lsData(dev, K.saveClassic)?.turn ?? 0;
        if (revNow(dev) !== revBefore) {
          assert.equal(stored, st.turn);
          // Accepted writes always continue the latest stored game: nothing newer is ever lost.
          assert.equal(stored, storedBefore + 1, 'accepted write builds on the newest game');
          accepted++;
        } else {
          assert.equal(stored, storedBefore, 'refused write left the newer game in place');
          // Deadlock check: refused twice with no other write in between would mean blocked.
          assert.notEqual(st.refusedAtWrite, accepted, 'a window is refused again only after someone else wrote');
          st.refusedAtWrite = accepted;
          refused++;
        }
      };
      return st;
    };
    const a = app(A);
    const b = app(B);
    let lastRev = -1;
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
    for (let i = 0; i < 400; i++) {
      (rnd() < 0.5 ? a : b).move();
      await tick(); // tasks in between (a browser delivers notifications before the next input)
      const env = decodeEnvelope(dev.ls.map.get(K.saveClassic));
      assert.ok(env.r >= lastRev, 'stored revision never goes backwards');
      lastRev = env.r;
    }
    assert.equal(accepted + refused, 400);
    if (events) assert.equal(refused, 0, 'with storage events nothing is ever refused');
    else assert.ok(refused > 0 && accepted > 200, `refused ${refused}, accepted ${accepted}`);
    const final = lsData(dev, K.saveClassic).turn;
    assert.equal(final, accepted, 'one stored move per accepted write: no ping-pong between games');
    if (events) {
      assert.equal(A.saves.load('classic').turn, final);
      assert.equal(B.saves.load('classic').turn, final);
      assert.equal(a.turn, final);
      assert.equal(b.turn, final, 'both windows show the same game');
    } else {
      // Without events a window learns about the other's game on its next save attempt: either
      // its move is accepted (it had the newest game) or it is refused and the newest is adopted.
      for (const w of [a, b, b, a]) {
        w.move();
        await tick();
        assert.equal(w.turn, lsData(dev, K.saveClassic).turn, 'the window that just saved shows the stored game');
      }
    }
    assert.equal((await boot(dev)).saves.load('classic').turn, lsData(dev, K.saveClassic).turn);
  }
});

test('#3 a single window is never blocked from saving its own game', async () => {
  const dev = device({ quota: 6000 });
  const m = await boot(dev);
  for (let i = 1; i <= 300; i++) {
    if (i === 50) dev.ls.clear(); // storage cleared under us
    if (i === 100) dev.ls.map.set(K.saveClassic, 'garbage{');
    if (i === 150) dev.ls.map.set(K.saveClassic, encodeEnvelope(1, 1, 1, JSON.stringify(fakeGame(-1, -1)))); // older rev
    if (i === 200) dev.ls.map.set('other-app', 'x'.repeat(5000)); // quota: writes start failing
    if (i === 250) dev.ls.map.delete('other-app');
    m.saves.save('classic', fakeGame(i, i));
    assert.equal(m.saves.load('classic').turn, i);
    if (i < 200 || i >= 250) assert.equal(lsData(dev, K.saveClassic).turn, i, `localStorage has move ${i}`);
  }
  assert.deepEqual(m.storage.status().conflicts, []);
  await m.saves.flush();
  assert.equal((await boot(dev)).saves.load('classic').turn, 300);
});

// ---- 4. "New best" only when a previous score was beaten --------------------------------------

test('#4 first Daily of each day is not a "new best"; first/bestEver/isBestEver are reported', () => {
  let r = emptyRecords();
  let out = applyGame(r, { mode: 'daily', score: 500, dateKey: '2026-12-18' }, '2026-12-18');
  assert.equal(out.result.isBest, false);
  assert.equal(out.result.first, true);
  assert.equal(out.result.isBestEver, false, 'nothing to beat yet');
  assert.equal(out.result.bestEver, 500);
  r = out.records;
  out = applyGame(r, { mode: 'daily', score: 300, dateKey: '2026-12-19' }, '2026-12-19');
  assert.deepEqual(out.result, { isBest: false, previousBest: 0, best: 300, first: true, bestEver: 500, previousBestEver: 500, isBestEver: false });
  r = out.records;
  out = applyGame(r, { mode: 'daily', score: 350, dateKey: '2026-12-19' }, '2026-12-19');
  assert.deepEqual(out.result, { isBest: true, previousBest: 300, best: 350, first: false, bestEver: 500, previousBestEver: 500, isBestEver: false });
  r = out.records;
  out = applyGame(r, { mode: 'daily', score: 900, dateKey: '2026-12-20' }, '2026-12-20');
  assert.equal(out.result.isBest, false, 'first play of the day');
  assert.equal(out.result.isBestEver, true, 'but the best Daily ever');
  assert.equal(out.result.bestEver, 900);
});

test('#4 first Classic game ever: first=true, isBest=false; Meta API passes it through', async () => {
  const out = applyGame(emptyRecords(), { mode: 'classic', score: 800 }, '2026-12-18');
  assert.equal(out.result.isBest, false);
  assert.equal(out.result.first, true);
  const m = await boot(device());
  const rec = m.records.recordGame({ mode: 'daily', score: 40 });
  assert.equal(rec.isBest, false);
  assert.equal(rec.first, true);
  assert.equal(rec.best, 40);
  assert.equal(rec.previousBest, 0);
});

// ---- 5. retired settings ----------------------------------------------------------------------

test('#5 stored v1 settings with volume/reducedMotion/leftHanded load, are migrated and dropped', async () => {
  const dev = device();
  const v1 = { sfx: false, music: true, haptics: false, volume: 0.3, theme: 'night', reducedMotion: true, leftHanded: true };
  dev.ls.map.set(K.settings, encodeEnvelope(1, 4, 1, JSON.stringify(v1)));
  const m = await boot(dev, { indexedDB: null });
  assert.deepEqual(m.settings.get(), { sfx: false, music: true, haptics: false, theme: 'night' });
  const stored = decodeEnvelope(dev.ls.map.get(K.settings));
  assert.equal(stored.v, 2, 'rewritten at the new schema version');
  assert.deepEqual(stored.d, { sfx: false, music: true, haptics: false, theme: 'night' });
  m.settings.set('volume', 0.5);
  assert.equal('volume' in m.settings.get(), false);
});

test('#5 an old backup code carrying the retired settings still imports', async () => {
  const code = encodeCode({
    v: 1, at: 1, s: { sfx: false, music: true, haptics: true, volume: 0.25, theme: 'day', reducedMotion: true, leftHanded: true },
    r: { classic: { best: 1200, games: 3 } }, a: null, g: { classic: null, daily: null },
  });
  const m = await boot(device());
  assert.deepEqual(m.backup.importCode(code), { ok: true });
  assert.deepEqual(m.settings.get(), { sfx: false, music: true, haptics: true, theme: 'day' });
  assert.equal(m.records.bestFor('classic'), 1200);
});

// ---- 6. a best score the records missed (2026-12-19) ------------------------------------------

test('#6 restoreBest raises the Classic best without counting a game, and never lowers it', async () => {
  const dev = device();
  const m = await boot(dev);
  m.records.recordGame({ mode: 'classic', score: 500, stats: {} });
  assert.equal(m.records.restoreBest(46000), true);
  assert.equal(m.records.bestFor('classic'), 46000);
  assert.equal(m.records.get().classic.games, 1, 'no game counted');
  assert.equal(m.records.get().classic.totalScore, 500);
  for (const bad of [100, 46000, -5, NaN, 'x', Infinity, 2 ** 60]) assert.equal(m.records.restoreBest(bad), false, String(bad));
  assert.equal(m.records.bestFor('classic'), 46000);
  await m.saves.flush();
  assert.equal((await boot(dev)).records.bestFor('classic'), 46000, 'survives a relaunch');
});

test('#6 the trophy counter keeps the highest score of a game that was never recorded', async () => {
  const dev = device();
  const m = await boot(dev);
  const state = { mode: 'classic', score: 46000 };
  m.achievements.handleEvents([{ type: 'score', score: 46000 }, { type: 'cleared', lines: 1, combo: 1 }], state);
  assert.equal(m.achievements.bestScore(), 46000);
  assert.equal(m.records.bestFor('classic'), 0, 'the records only hear of finished games');
  await m.saves.flush();
  assert.equal((await boot(dev)).achievements.bestScore(), 46000, 'and it is on disk');
});
