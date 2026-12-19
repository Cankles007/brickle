import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  applyGame, emptyRecords, mergeRecords, nextStreak, effectiveStreak, sanitizeRecords, MAX_DAILY_ENTRIES,
} from '../../js/meta/records.js';
import { todayKey, addDays, daysBetween, isDateKey, parseKey, seedFor } from '../../js/meta/daily.js';
import { device, boot } from './fakes.mjs';

const stats = (o = {}) => ({ placed: 10, cellsPlaced: 30, lines: 0, clears: 0, bestCombo: 0, maxLines: 0, stars: 0, swaps: 0, hints: 0, allClears: 0, ...o });

test('classic recordGame: isBest / previousBest / best and aggregates', () => {
  let r = emptyRecords();
  let out = applyGame(r, { mode: 'classic', score: 500, stats: stats({ bestCombo: 3, maxLines: 2, lines: 12, allClears: 1 }) }, '2026-12-18');
  assert.deepEqual(out.result, { isBest: false, previousBest: 0, best: 500, first: true }, 'first game: nothing to beat');
  r = out.records;
  out = applyGame(r, { mode: 'classic', score: 300, stats: stats({ bestCombo: 5, maxLines: 1, lines: 8 }) }, '2026-12-18');
  assert.deepEqual(out.result, { isBest: false, previousBest: 500, best: 500, first: false });
  r = out.records;
  assert.deepEqual(r.classic, { best: 500, games: 2, totalScore: 800, bestCombo: 5, maxLines: 2, lines: 20, allClears: 1 });
  out = applyGame(r, { mode: 'classic', score: 500 }, '2026-12-18');
  assert.equal(out.result.isBest, false, 'a tie is not a new best');
  out = applyGame(r, { mode: 'classic', score: 501 }, '2026-12-18');
  assert.deepEqual(out.result, { isBest: true, previousBest: 500, best: 501, first: false });
  assert.equal(r.classic.best, 500, 'input not mutated');
});

test('recordGame tolerates junk input without lowering anything', () => {
  let r = applyGame(emptyRecords(), { mode: 'classic', score: 900 }, '2026-12-18').records;
  for (const g of [null, {}, { score: NaN }, { score: -50 }, { score: 'x', stats: 'y' }, { mode: 'weird', score: Infinity }]) {
    const out = applyGame(r, g, '2026-12-18');
    assert.equal(out.records.classic.best, 900);
    assert.equal(out.result.best, 900);
    r = out.records;
  }
});

test('daily recordGame updates the entry for the date and the streak', () => {
  let r = emptyRecords();
  let out = applyGame(r, { mode: 'daily', score: 120, dateKey: '2026-12-18' }, '2026-12-18');
  assert.deepEqual(out.result, { isBest: false, previousBest: 0, best: 120, first: true, bestEver: 120, previousBestEver: 0, isBestEver: false });
  r = out.records;
  out = applyGame(r, { mode: 'daily', score: 80, dateKey: '2026-12-18' }, '2026-12-18');
  assert.deepEqual(out.result, { isBest: false, previousBest: 120, best: 120, first: false, bestEver: 120, previousBestEver: 120, isBestEver: false });
  r = out.records;
  assert.deepEqual(r.daily['2026-12-18'], { best: 120, plays: 2 });
  assert.equal(r.dayStreak, 1);
  assert.equal(r.classic.games, 0, 'daily games are not classic games');
  out = applyGame(r, { mode: 'daily', score: 10 }, '2026-12-19'); // dateKey defaults to today
  assert.equal(out.records.lastDailyKey, '2026-12-19');
  assert.equal(out.records.dayStreak, 2);
});

test('streak: consecutive local calendar days across month, year and leap boundaries', () => {
  const run = (keys) => {
    let s = { dayStreak: 0, lastDailyKey: null };
    for (const k of keys) s = nextStreak(s.lastDailyKey, s.dayStreak, k);
    return s;
  };
  assert.equal(run(['2026-01-30', '2026-01-31', '2026-02-01']).dayStreak, 3);
  assert.equal(run(['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']).dayStreak, 4);
  assert.equal(run(['2028-02-28', '2028-02-29', '2028-03-01']).dayStreak, 3, 'leap year');
  assert.equal(run(['2027-02-28', '2027-03-01']).dayStreak, 2, 'non-leap year');
  assert.equal(run(['2026-04-30', '2026-05-01']).dayStreak, 2);
  // DST changes (EU 2026-03-29, US 2026-03-08 / 2026-11-01) are just calendar days.
  assert.equal(run(['2026-03-07', '2026-03-08', '2026-03-09']).dayStreak, 3);
  assert.equal(run(['2026-03-28', '2026-03-29', '2026-03-30']).dayStreak, 3);
  assert.equal(run(['2026-10-31', '2026-11-01', '2026-11-02']).dayStreak, 3);
  assert.equal(run(['2026-05-01', '2026-05-03']).dayStreak, 1, 'missed a day');
  assert.equal(run(['2026-05-01', '2026-05-02', '2026-05-02', '2026-05-02']).dayStreak, 2, 'same day twice');
  const back = run(['2026-05-01', '2026-05-02', '2026-04-20']);
  assert.deepEqual(back, { dayStreak: 2, lastDailyKey: '2026-05-02' }, 'an older day changes nothing');
  assert.deepEqual(nextStreak('2026-05-01', 3, 'garbage'), { dayStreak: 3, lastDailyKey: '2026-05-01' });
});

test('effective streak drops to 0 once a whole day was missed', () => {
  const r = { ...emptyRecords(), dayStreak: 5, lastDailyKey: '2026-12-31' };
  assert.equal(effectiveStreak(r, '2026-12-31'), 5);
  assert.equal(effectiveStreak(r, '2027-01-01'), 5, 'still alive until today ends');
  assert.equal(effectiveStreak(r, '2027-01-02'), 0);
  assert.equal(effectiveStreak(emptyRecords(), '2027-01-02'), 0);
});

test('merge is monotonic and idempotent', () => {
  const a = sanitizeRecords({
    classic: { best: 900, games: 10, totalScore: 4000, bestCombo: 3, maxLines: 2, lines: 50, allClears: 0 },
    daily: { '2026-12-01': { best: 100, plays: 1 }, '2026-12-02': { best: 50, plays: 3 } },
    dayStreak: 2, lastDailyKey: '2026-12-02',
  });
  const b = sanitizeRecords({
    classic: { best: 1200, games: 4, totalScore: 3000, bestCombo: 6, maxLines: 1, lines: 30, allClears: 2 },
    daily: { '2026-12-02': { best: 80, plays: 1 }, '2026-12-05': { best: 10, plays: 1 } },
    dayStreak: 1, lastDailyKey: '2026-12-05',
  });
  const m = mergeRecords(a, b);
  assert.deepEqual(m.classic, { best: 1200, games: 10, totalScore: 4000, bestCombo: 6, maxLines: 2, lines: 50, allClears: 2 });
  assert.deepEqual(m.daily['2026-12-02'], { best: 80, plays: 3 });
  assert.equal(Object.keys(m.daily).length, 3);
  assert.deepEqual([m.dayStreak, m.lastDailyKey], [1, '2026-12-05'], 'streak of the later day');
  assert.deepEqual(mergeRecords(m, m), m);
  assert.deepEqual(mergeRecords(m, a), m);
  assert.deepEqual(mergeRecords(b, a), m);
  assert.deepEqual(mergeRecords(m, null), m);
  assert.deepEqual(mergeRecords('junk', m), m);
});

test('sanitize drops invalid dates and prunes very old daily entries', () => {
  const daily = { 'nope': { best: 1, plays: 1 }, '2026-02-30': { best: 1, plays: 1 }, '2026-02-03': 'x' };
  for (let i = 0; i < MAX_DAILY_ENTRIES + 10; i++) daily[addDays('2020-01-01', i)] = { best: i, plays: 1 };
  const r = sanitizeRecords({ classic: {}, daily, dayStreak: 4, lastDailyKey: 'bad' });
  assert.equal(Object.keys(r.daily).length, MAX_DAILY_ENTRIES);
  assert.equal(r.daily['2020-01-01'], undefined, 'oldest dropped');
  assert.equal(r.lastDailyKey, null);
  assert.equal(r.dayStreak, 0);
});

test('Meta records API: get/bestFor/recordGame/playedToday, best never goes down through any path', async () => {
  const dev = device({ time: new Date(2026, 11, 18, 21, 30).getTime() });
  const m = await boot(dev);
  assert.equal(m.daily.todayKey(), '2026-12-18');
  assert.equal(m.daily.playedToday(), false);
  assert.deepEqual(m.records.recordGame({ mode: 'classic', score: 2000, stats: stats() }), { isBest: false, previousBest: 0, best: 2000, first: true });
  m.records.recordGame({ mode: 'daily', score: 300, stats: stats() });
  assert.equal(m.daily.playedToday(), true);
  assert.equal(m.records.bestFor('daily'), 300);
  assert.equal(m.records.bestFor('daily', '2026-12-17'), 0);
  assert.equal(m.records.bestFor('classic'), 2000);
  const got = m.records.get();
  got.classic.best = 0; // callers get a copy
  assert.equal(m.records.bestFor('classic'), 2000);
  // Next day, then a missed day.
  dev.time = new Date(2026, 11, 19, 8).getTime();
  m.records.recordGame({ mode: 'daily', score: 10 });
  assert.equal(m.records.get().dayStreak, 2);
  dev.time = new Date(2026, 11, 21, 8).getTime();
  assert.equal(m.records.get().dayStreak, 0, 'shown as broken');
  assert.equal(m.daily.playedToday(), false);
  // A backup made earlier (lower best) can't lower it.
  const m2 = await boot(device());
  m2.records.recordGame({ mode: 'classic', score: 50 });
  assert.equal(m.backup.importCode(m2.backup.exportCode()).ok, true);
  assert.equal(m.records.bestFor('classic'), 2000);
  assert.equal((await boot(dev)).records.bestFor('classic'), 2000);
});

test('date keys: local day, validation, arithmetic', () => {
  assert.equal(todayKey(new Date(2026, 0, 5, 0, 0, 1)), '2026-01-05');
  assert.equal(todayKey(new Date(2026, 11, 31, 23, 59, 59)), '2026-12-31');
  assert.equal(isDateKey('2026-02-29'), false);
  assert.equal(isDateKey('2028-02-29'), true);
  assert.equal(isDateKey('2026-13-01'), false);
  assert.equal(isDateKey('2026-1-01'), false);
  assert.equal(parseKey(42), null);
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  assert.equal(addDays('2024-03-01', -1), '2024-02-29');
  assert.equal(daysBetween('2026-01-01', '2027-01-01'), 365);
  assert.equal(daysBetween('2028-01-01', '2029-01-01'), 366);
  assert.equal(addDays('bad', 1), null);
});

test('todayKey and streaks are right around DST changes in real time zones', () => {
  const script = `
    import { todayKey, addDays } from './js/meta/daily.js';
    import { applyGame, emptyRecords } from './js/meta/records.js';
    const out = [];
    // Local midnights around the transitions, stepping by local calendar day (not 24h).
    for (const [y, m, d] of [[2026, 2, 7], [2026, 2, 28], [2026, 9, 24], [2026, 9, 31], [2026, 3, 4]]) {
      let r = emptyRecords();
      for (let i = 0; i < 4; i++) {
        const at = new Date(y, m, d + i, 0, 30);           // just after local midnight
        const late = new Date(y, m, d + i, 23, 50);        // just before the next one
        if (todayKey(at) !== todayKey(late)) throw new Error('day split ' + at);
        r = applyGame(r, { mode: 'daily', score: 1, dateKey: todayKey(at) }, todayKey(at)).records;
      }
      out.push(r.dayStreak);
    }
    console.log(JSON.stringify(out));
  `;
  const root = fileURLToPath(new URL('../..', import.meta.url));
  for (const tz of ['America/New_York', 'Europe/Berlin', 'Australia/Lord_Howe', 'America/Santiago', 'Pacific/Apia']) {
    const res = execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, env: { ...process.env, TZ: tz } });
    assert.deepEqual(JSON.parse(String(res)), [4, 4, 4, 4, 4], tz);
  }
});

test('daily seed: stable golden values, uint32, well spread', () => {
  // Golden values: must never change, or every device would get a different Daily.
  assert.equal(seedFor('2026-12-18'), 983000721);
  assert.equal(seedFor('2027-01-01'), seedFor('2027-01-01'));
  const seen = new Set();
  let bits = 0, prev = null;
  for (let i = 0; i < 3650; i++) {
    const s = seedFor(addDays('2026-01-01', i));
    assert.ok(Number.isInteger(s) && s >= 0 && s <= 0xffffffff);
    seen.add(s);
    if (prev !== null) { let x = (s ^ prev) >>> 0; while (x) { bits += x & 1; x >>>= 1; } }
    prev = s;
  }
  assert.equal(seen.size, 3650, 'no collisions over 10 years');
  const avg = bits / 3649;
  assert.ok(avg > 15 && avg < 17, `consecutive days differ in ~16 bits (got ${avg.toFixed(2)})`);
});
