import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatNumber,
  easeOutCubic,
  rollupDuration,
  rollupValue,
  comboInfo,
  resultStats,
  formatDateKey,
  milestoneCrossed,
  plural,
  savedScore,
  comboLabel,
  resultCopy,
} from '../../js/ui/format.js';

test('formatNumber groups thousands and survives junk', () => {
  assert.equal(formatNumber(0), '0');
  assert.equal(formatNumber(7), '7');
  assert.equal(formatNumber(999), '999');
  assert.equal(formatNumber(1000), '1,000');
  assert.equal(formatNumber(12345), '12,345');
  assert.equal(formatNumber(1234567), '1,234,567');
  assert.equal(formatNumber(-4200), '-4,200');
  assert.equal(formatNumber(12.6), '13');
  assert.equal(formatNumber(NaN), '0');
  assert.equal(formatNumber(undefined), '0');
  assert.equal(formatNumber(Infinity), '0');
});

test('easings hit their end points and stay monotone where expected', () => {
  assert.equal(easeOutCubic(0), 0);
  assert.equal(easeOutCubic(1), 1);
  assert.equal(easeOutCubic(-1), 0);
  assert.equal(easeOutCubic(2), 1);
  let prev = -1;
  for (let i = 0; i <= 20; i++) {
    const v = easeOutCubic(i / 20);
    assert.ok(v >= prev);
    prev = v;
  }
});

test('rollupDuration grows with the gain but is capped', () => {
  assert.equal(rollupDuration(0), 0);
  const small = rollupDuration(4);
  const mid = rollupDuration(120);
  const big = rollupDuration(5000);
  assert.ok(small >= 240 && small < mid && mid < big);
  assert.ok(big <= 900);
  assert.equal(rollupDuration(1e9), 900);
  assert.equal(rollupDuration(-50), rollupDuration(50));
});

test('rollupValue starts at from, ends exactly at to, and is integer', () => {
  assert.equal(rollupValue(100, 340, 0), 100);
  assert.equal(rollupValue(100, 340, 1), 340);
  assert.equal(rollupValue(100, 340, 1.5), 340);
  const mid = rollupValue(100, 340, 0.5);
  assert.ok(Number.isInteger(mid) && mid > 220 && mid < 340, 'eased past the linear midpoint');
});

test('comboInfo counts moves left in the combo window', () => {
  assert.deepEqual(comboInfo(0, 0), { active: false, multiplier: 0, movesLeft: 0, lastChance: false });
  assert.deepEqual(comboInfo(2, 0), { active: true, multiplier: 2, movesLeft: 3, lastChance: false });
  assert.equal(comboInfo(2, 1).movesLeft, 2);
  const last = comboInfo(3, 2);
  assert.equal(last.movesLeft, 1);
  assert.equal(last.lastChance, true);
  assert.equal(comboInfo(3, 5).movesLeft, 0);
  assert.equal(comboInfo(4, 1, 4).movesLeft, 3);
  assert.equal(comboInfo('x', null).active, false);
});

test('resultStats picks at most three meaningful numbers', () => {
  const classic = resultStats({ lines: 1234, bestCombo: 4, maxLines: 3, placed: 88, stars: 6 });
  assert.deepEqual(classic.map((r) => r.key), ['lines', 'bestCombo', 'maxLines']);
  assert.deepEqual(classic.map((r) => r.value), ['1,234', '×4', '3 lines']);
  const daily = resultStats({ lines: 2, bestCombo: 0, maxLines: 1 }, { mode: 'daily', dayStreak: 1 });
  assert.deepEqual(daily.map((r) => r.key), ['lines', 'bestCombo', 'dayStreak']);
  assert.deepEqual(daily.map((r) => r.value), ['2', '–', '1 day']);
  assert.equal(resultStats(null, { mode: 'daily', dayStreak: 5 })[2].value, '5 days');
  const empty = resultStats(undefined);
  assert.equal(empty.length, 3);
  assert.equal(empty[0].value, '0');
  assert.equal(empty[2].value, '–');
  for (const r of empty) assert.equal(typeof r.label, 'string');
});

test('formatDateKey', () => {
  assert.equal(formatDateKey('2026-12-18'), 'Dec 18');
  assert.equal(formatDateKey('2027-01-05'), 'Jan 5');
  assert.equal(formatDateKey('nope'), 'nope');
  assert.equal(formatDateKey('2026-13-01'), '2026-13-01');
  assert.equal(formatDateKey(null), '');
});

test('milestoneCrossed reports the highest milestone crossed', () => {
  assert.equal(milestoneCrossed(0, 400), 0);
  assert.equal(milestoneCrossed(400, 520), 500);
  assert.equal(milestoneCrossed(400, 1100), 1000);
  assert.equal(milestoneCrossed(1000, 1200), 0);
  assert.equal(milestoneCrossed(1200, 1000), 0);
  assert.equal(milestoneCrossed(99000, 101000), 100000);
  assert.equal(milestoneCrossed(140000, 151000), 150000);
  assert.equal(milestoneCrossed(151000, 160000), 0);
});

test('plural', () => {
  assert.equal(plural(1, 'star'), '1 star');
  assert.equal(plural(3, 'star'), '3 stars');
  assert.equal(plural(0, 'line'), '0 lines');
});

test('savedScore digs the score out of likely save shapes', () => {
  assert.equal(savedScore(null), null);
  assert.equal(savedScore({ score: 10 }), 10);
  assert.equal(savedScore({ game: { score: 20 } }), 20);
  assert.equal(savedScore({ game: { state: { score: 30 } } }), 30);
  assert.equal(savedScore({ game: { v: 1 } }), null);
});

test('comboLabel caps the shown multiplier and flags the cap', () => {
  assert.deepEqual(comboLabel(3, 10), { text: '×3', max: false });
  assert.deepEqual(comboLabel(10, 10), { text: '×10', max: true });
  assert.deepEqual(comboLabel(14, 10), { text: '×10', max: true });
  assert.deepEqual(comboLabel('x', 10), { text: '×0', max: false });
});

test('resultCopy: every end-of-game case says why the game ended and what it means', () => {
  const today = '2026-12-18';
  const firstClassic = resultCopy({ mode: 'classic', score: 840, record: { isBest: true, first: true, previousBest: 0, best: 840 }, todayKey: today });
  assert.equal(firstClassic.title, 'Your first score!');
  assert.match(firstClassic.line, /No more room/);
  assert.equal(firstClassic.celebrate, true);
  assert.equal(firstClassic.kicker, '');

  const best = resultCopy({ mode: 'classic', score: 15230, record: { isBest: true, first: false, previousBest: 12480, best: 15230 }, todayKey: today });
  assert.equal(best.title, 'New best!');
  assert.match(best.line, /^No more room on the board\. That’s 2,750 more than your old best!$/);

  const plain = resultCopy({ mode: 'classic', score: 900, record: { isBest: false, first: false, previousBest: 12480, best: 12480 }, todayKey: today });
  assert.equal(plain.title, 'Out of room!');
  assert.equal(plain.line, 'Best 12,480');
  assert.equal(plain.celebrate, false);

  const dailyFirst = resultCopy({ mode: 'daily', score: 2890, record: { isBest: false, first: true, previousBest: 0, best: 2890 }, dateKey: today, todayKey: today });
  assert.equal(dailyFirst.kicker, 'Daily puzzle · Dec 18');
  assert.equal(dailyFirst.title, 'Out of room!');
  assert.equal(dailyFirst.line, 'Your score for today. Play again to beat it!');

  const dailyBest = resultCopy({ mode: 'daily', score: 4100, record: { isBest: true, first: false, previousBest: 3210, best: 4100 }, dateKey: today, todayKey: today });
  assert.equal(dailyBest.title, 'New best!');
  assert.match(dailyBest.line, /No more room.*890 more than your earlier try/);

  const dailyAgain = resultCopy({ mode: 'daily', score: 1000, record: { isBest: false, first: false, previousBest: 3210, best: 3210 }, dateKey: today, todayKey: today });
  assert.equal(dailyAgain.line, 'Today’s best 3,210');

  const oldDay = resultCopy({ mode: 'daily', score: 1000, record: { isBest: false, first: false, previousBest: 3210, best: 3210 }, dateKey: '2026-12-17', todayKey: today });
  assert.equal(oldDay.kicker, 'Daily puzzle · Dec 17');
  assert.equal(oldDay.line, 'Best for Dec 17 3,210');

  // A zero score is never celebrated; an older record shape (no `first`) still reads right.
  assert.equal(resultCopy({ mode: 'classic', score: 0, record: { isBest: true } }).celebrate, false);
  assert.equal(resultCopy({ mode: 'classic', score: 50, record: { isBest: true, previousBest: 20 } }).title, 'New best!');
  for (const c of [firstClassic, best, plain, dailyFirst, dailyBest, dailyAgain]) assert.match(c.announce, /points\./);
});
