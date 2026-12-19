// Records: pure functions over the records object. Node-importable.
//
// Merge rules are monotonic wherever that matters: a best score, a counter or a daily best can
// never go down through any path (dual-store reconciliation, a second tab, a backup import).

import { isPlainObject, toCount } from './util.js';
import { isDateKey, daysBetween } from './daily.js';

/**
 * @typedef {{ best: number, games: number, totalScore: number, bestCombo: number, maxLines: number,
 *             lines: number, allClears: number }} ClassicRecords
 * @typedef {{ classic: ClassicRecords, daily: Record<string, { best: number, plays: number }>,
 *             dayStreak: number, lastDailyKey: string|null }} Records
 */

export const CLASSIC_FIELDS = ['best', 'games', 'totalScore', 'bestCombo', 'maxLines', 'lines', 'allClears'];

/** Oldest daily entries are dropped beyond this (≈ 5½ years of daily play, ~30 bytes each). */
export const MAX_DAILY_ENTRIES = 2000;

/** @returns {Records} */
export function emptyRecords() {
  return {
    classic: { best: 0, games: 0, totalScore: 0, bestCombo: 0, maxLines: 0, lines: 0, allClears: 0 },
    daily: {},
    dayStreak: 0,
    lastDailyKey: null,
  };
}

/** Rebuild a clean Records object from anything; invalid fields become 0/null, never throw. */
export function sanitizeRecords(raw) {
  const out = emptyRecords();
  if (!isPlainObject(raw)) return out;
  if (isPlainObject(raw.classic)) {
    for (const f of CLASSIC_FIELDS) out.classic[f] = toCount(raw.classic[f]);
  }
  if (isPlainObject(raw.daily)) {
    for (const key of Object.keys(raw.daily)) {
      const e = raw.daily[key];
      if (!isDateKey(key) || !isPlainObject(e)) continue;
      out.daily[key] = { best: toCount(e.best), plays: toCount(e.plays) };
    }
    pruneDaily(out.daily);
  }
  out.lastDailyKey = isDateKey(raw.lastDailyKey) ? raw.lastDailyKey : null;
  out.dayStreak = out.lastDailyKey ? toCount(raw.dayStreak) : 0;
  return out;
}

export function isRecordsShape(raw) {
  return isPlainObject(raw) && isPlainObject(raw.classic);
}

function pruneDaily(daily) {
  const keys = Object.keys(daily);
  if (keys.length <= MAX_DAILY_ENTRIES) return;
  keys.sort();
  for (let i = 0; i < keys.length - MAX_DAILY_ENTRIES; i++) delete daily[keys[i]];
}

/**
 * Monotonic merge. `a` is the preferred (newer) copy: it decides the streak when both copies end
 * on the same day. Counters take the max (not the sum) so importing the same code twice, or
 * reconciling two copies of the same history, never double-counts.
 */
export function mergeRecords(a, b) {
  const A = sanitizeRecords(a);
  const B = sanitizeRecords(b);
  const out = emptyRecords();
  for (const f of CLASSIC_FIELDS) out.classic[f] = Math.max(A.classic[f], B.classic[f]);
  for (const src of [A.daily, B.daily]) {
    for (const key of Object.keys(src)) {
      const cur = out.daily[key];
      const e = src[key];
      out.daily[key] = cur
        ? { best: Math.max(cur.best, e.best), plays: Math.max(cur.plays, e.plays) }
        : { best: e.best, plays: e.plays };
    }
  }
  pruneDaily(out.daily);
  // The streak belongs to whichever copy saw the later day.
  const la = A.lastDailyKey, lb = B.lastDailyKey;
  if (la && (!lb || la > lb)) {
    out.lastDailyKey = la; out.dayStreak = A.dayStreak;
  } else if (lb && (!la || lb > la)) {
    out.lastDailyKey = lb; out.dayStreak = B.dayStreak;
  } else if (la) {
    out.lastDailyKey = la; out.dayStreak = Math.max(A.dayStreak, B.dayStreak);
  }
  return out;
}

/**
 * Streak after finishing a Daily for `dateKey`. Consecutive local calendar days count; finishing
 * the same day again changes nothing; finishing an older day than the last one changes nothing.
 */
export function nextStreak(lastDailyKey, dayStreak, dateKey) {
  if (!isDateKey(dateKey)) return { dayStreak, lastDailyKey };
  if (!isDateKey(lastDailyKey)) return { dayStreak: 1, lastDailyKey: dateKey };
  const gap = daysBetween(lastDailyKey, dateKey);
  if (gap === 0) return { dayStreak: Math.max(1, dayStreak), lastDailyKey };
  if (gap < 0) return { dayStreak, lastDailyKey };
  if (gap === 1) return { dayStreak: dayStreak + 1, lastDailyKey: dateKey };
  return { dayStreak: 1, lastDailyKey: dateKey };
}

/** The streak as the player should see it today: 0 once a whole day has been missed. */
export function effectiveStreak(records, today) {
  const last = records.lastDailyKey;
  if (!last || !isDateKey(today)) return 0;
  const gap = daysBetween(last, today);
  return gap === 0 || gap === 1 ? records.dayStreak : 0;
}

/** Highest Daily score on any day, and whether any Daily was ever played. */
function dailyBestEver(daily) {
  let best = 0;
  let played = false;
  for (const key of Object.keys(daily)) {
    const e = daily[key];
    if (e.best > best) best = e.best;
    if (e.plays > 0 || e.best > 0) played = true;
  }
  return { best, played };
}

/**
 * Apply a finished game. Returns a new Records object plus the result for the results screen.
 *
 * Result fields (all modes):
 * - `best`          best score for this scope after the game (classic, or this date's Daily)
 * - `previousBest`  best score for this scope before the game (0 when there was none)
 * - `isBest`        the game beat a previous score in this scope. Always false for the first
 *                   play in a scope: there was nothing to beat.
 * - `first`         there was no previous play in this scope (first Classic game ever, or the
 *                   first play of that date's Daily)
 * Daily only:
 * - `bestEver`      highest Daily score across all days, after the game
 * - `previousBestEver`  the same before the game
 * - `isBestEver`    the game beat every earlier Daily score (false when no Daily was played before)
 *
 * @param {Records} records
 * @param {{ mode: 'classic'|'daily', score: number, stats?: object, dateKey?: string }} game
 * @param {string} today  fallback dateKey for daily games
 */
export function applyGame(records, game, today) {
  const r = sanitizeRecords(records);
  const g = isPlainObject(game) ? game : {};
  const score = toCount(g.score);
  const stats = isPlainObject(g.stats) ? g.stats : {};
  if (g.mode === 'daily') {
    const dateKey = isDateKey(g.dateKey) ? g.dateKey : today;
    const ever = dailyBestEver(r.daily);
    const prev = r.daily[dateKey] || { best: 0, plays: 0 };
    const first = prev.plays === 0 && prev.best === 0;
    const best = Math.max(prev.best, score);
    r.daily[dateKey] = { best, plays: prev.plays + 1 };
    pruneDaily(r.daily);
    const s = nextStreak(r.lastDailyKey, r.dayStreak, dateKey);
    r.dayStreak = s.dayStreak;
    r.lastDailyKey = s.lastDailyKey;
    return {
      records: r,
      result: {
        isBest: !first && score > prev.best, previousBest: prev.best, best, first,
        bestEver: Math.max(ever.best, score), previousBestEver: ever.best,
        isBestEver: ever.played && score > ever.best,
      },
    };
  }
  const c = r.classic;
  const previousBest = c.best;
  const first = c.games === 0 && c.best === 0;
  c.best = Math.max(c.best, score);
  c.games += 1;
  c.totalScore = Math.min(c.totalScore + score, Number.MAX_SAFE_INTEGER);
  c.bestCombo = Math.max(c.bestCombo, toCount(stats.bestCombo));
  c.maxLines = Math.max(c.maxLines, toCount(stats.maxLines));
  c.lines += toCount(stats.lines);
  c.allClears += toCount(stats.allClears);
  return { records: r, result: { isBest: !first && score > previousBest, previousBest, best: c.best, first } };
}
