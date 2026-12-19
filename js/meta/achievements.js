// Achievements: definitions, pure data helpers and the per-move event engine. Node-importable.
//
// Every achievement is "counter >= target". Game events only bump counters; unlocking is one pass
// over the still-locked list. That keeps handleEvents cheap (called after every move) and makes
// unlocks retroactive: counters restored from records or merged from a backup unlock what they earn.

import { isPlainObject, toCount, toTime } from './util.js';
import { nextStreak, effectiveStreak } from './records.js';
import { addDays } from './daily.js';

/** Mirrors core's MAX_STARS (kept local so meta does not depend on core being loaded). */
const MAX_STARS = 9;

/**
 * @typedef {{ id: string, title: string, desc: string, icon: string, counter: string, target: number,
 *             progress?: boolean }} AchievementDef
 * @typedef {{ id: string, title: string, desc: string, icon: string, unlocked: boolean,
 *             unlockedAt: number|null, progress?: [number, number] }} Achievement
 */

/** @type {AchievementDef[]} Order = display order. */
export const ACHIEVEMENTS = [
  // First steps
  { id: 'first-clear', title: 'Squeaky Clean', desc: 'Clear your very first line.', icon: '🧽', counter: 'lines', target: 1 },
  { id: 'first-combo', title: 'Double Bubble', desc: 'Clear lines on two moves in a row.', icon: '💫', counter: 'bestCombo', target: 2 },
  { id: 'first-star', title: 'Star Catcher', desc: 'Clear a starred tile to grab a star.', icon: '⭐', counter: 'stars', target: 1 },
  { id: 'switcheroo', title: 'Switcheroo', desc: 'Use a Swap to trade a piece.', icon: '🔄', counter: 'swaps', target: 1 },
  { id: 'bright-idea', title: 'Bright Idea', desc: 'Ask for a Hint.', icon: '💡', counter: 'hints', target: 1 },
  { id: 'daily-first', title: 'Puzzle of the Day', desc: 'Finish a Daily game.', icon: '📅', counter: 'dailyGames', target: 1 },
  // Skill
  { id: 'hat-trick', title: 'Hat Trick', desc: 'Clear 3 lines with one piece.', icon: '🎩', counter: 'maxLines', target: 3 },
  { id: 'line-party', title: 'Line Party', desc: 'Clear 4 or more lines with one piece.', icon: '🎉', counter: 'maxLines', target: 4 },
  { id: 'combo-5', title: 'On a Roll', desc: 'Reach a combo of 5.', icon: '🔥', counter: 'bestCombo', target: 5, progress: true },
  { id: 'combo-10', title: 'Comet Tail', desc: 'Reach a combo of 10.', icon: '☄️', counter: 'bestCombo', target: 10, progress: true },
  { id: 'all-clear', title: 'Clean Sweep', desc: 'Empty the whole board.', icon: '✨', counter: 'allClears', target: 1 },
  { id: 'escape', title: 'Escape Artist', desc: 'Get unstuck with a Swap.', icon: '🗝️', counter: 'escapes', target: 1 },
  { id: 'score-1k', title: 'Thousand Club', desc: 'Score 1,000 points in one game.', icon: '🥉', counter: 'bestScore', target: 1000, progress: true },
  { id: 'score-5k', title: 'High Flyer', desc: 'Score 5,000 points in one game.', icon: '🥈', counter: 'bestScore', target: 5000, progress: true },
  { id: 'score-10k', title: 'Sky High', desc: 'Score 10,000 points in one game.', icon: '🥇', counter: 'bestScore', target: 10000, progress: true },
  // Collection
  { id: 'pocketful', title: 'Pocketful of Stars', desc: 'Hold 9 stars at once.', icon: '🌟', counter: 'maxStarsHeld', target: MAX_STARS, progress: true },
  { id: 'star-jar', title: 'Star Jar', desc: 'Collect 50 stars.', icon: '🍯', counter: 'stars', target: 50, progress: true },
  { id: 'swap-shop', title: 'Swap Shop', desc: 'Use 25 Swaps.', icon: '🛍️', counter: 'swaps', target: 25, progress: true },
  { id: 'tidy-champ', title: 'Tidy Champion', desc: 'Empty the whole board 5 times.', icon: '🏆', counter: 'allClears', target: 5, progress: true },
  // Habit
  { id: 'warming-up', title: 'Warming Up', desc: 'Finish 10 games.', icon: '🎮', counter: 'games', target: 10, progress: true },
  { id: 'brick-buddy', title: 'Brick Buddy', desc: 'Finish 100 games.', icon: '🧱', counter: 'games', target: 100, progress: true },
  { id: 'line-machine', title: 'Line Machine', desc: 'Clear 500 lines in total.', icon: '⚙️', counter: 'lines', target: 500, progress: true },
  { id: 'streak-3', title: 'Three-Day Spark', desc: 'Finish the Daily 3 days in a row.', icon: '🗓️', counter: 'bestStreak', target: 3, progress: true },
  { id: 'streak-7', title: 'Rainbow Week', desc: 'Finish the Daily 7 days in a row.', icon: '🌈', counter: 'bestStreak', target: 7, progress: true },
];

export const COUNTERS = ['lines', 'bestCombo', 'maxLines', 'stars', 'maxStarsHeld', 'allClears', 'swaps',
  'hints', 'escapes', 'games', 'dailyGames', 'bestScore', 'bestStreak'];

const DEF_BY_ID = new Map(ACHIEVEMENTS.map((d) => [d.id, d]));

/** @typedef {{ unlocked: Record<string, number>, counters: Record<string, number> }} AchievementData */

/** @returns {AchievementData} */
export function emptyAchievements() {
  const counters = {};
  for (const c of COUNTERS) counters[c] = 0;
  return { unlocked: {}, counters };
}

export function isAchievementsShape(raw) {
  return isPlainObject(raw) && isPlainObject(raw.unlocked);
}

export function sanitizeAchievements(raw) {
  const out = emptyAchievements();
  if (!isPlainObject(raw)) return out;
  if (isPlainObject(raw.unlocked)) {
    for (const id of Object.keys(raw.unlocked)) {
      // Unknown ids are kept so a newer version's achievements survive a round-trip through this one.
      if (typeof id !== 'string' || id.length > 64) continue;
      const at = toTime(raw.unlocked[id]);
      out.unlocked[id] = at ?? 1;
    }
  }
  if (isPlainObject(raw.counters)) {
    for (const c of COUNTERS) out.counters[c] = toCount(raw.counters[c]);
  }
  return out;
}

/** Monotonic merge: union of unlocks (earliest time wins), max of every counter. */
export function mergeAchievements(a, b) {
  const A = sanitizeAchievements(a);
  const B = sanitizeAchievements(b);
  const out = emptyAchievements();
  for (const src of [A.unlocked, B.unlocked]) {
    for (const id of Object.keys(src)) {
      const cur = out.unlocked[id];
      out.unlocked[id] = cur ? Math.min(cur, src[id]) : src[id];
    }
  }
  for (const c of COUNTERS) out.counters[c] = Math.max(A.counters[c], B.counters[c]);
  return out;
}

/** Raise counters to what the records prove (records may be newer, e.g. after a lost write). */
export function countersFromRecords(data, records, today) {
  const c = data.counters;
  let changed = false;
  const bump = (k, v) => {
    if (v > c[k]) { c[k] = v; changed = true; }
  };
  if (!records) return false;
  const cl = records.classic || {};
  let dailyPlays = 0, dailyBest = 0;
  for (const k of Object.keys(records.daily || {})) {
    dailyPlays += records.daily[k].plays;
    dailyBest = Math.max(dailyBest, records.daily[k].best);
  }
  bump('games', (cl.games || 0) + dailyPlays);
  bump('dailyGames', dailyPlays);
  bump('bestScore', Math.max(cl.best || 0, dailyBest));
  bump('bestCombo', cl.bestCombo || 0);
  bump('maxLines', cl.maxLines || 0);
  bump('lines', cl.lines || 0);
  bump('allClears', cl.allClears || 0);
  bump('bestStreak', Math.max(records.dayStreak || 0, effectiveStreak(records, today)));
  return changed;
}

/** Unlock every locked achievement whose counter reached its target. Returns the new ids. */
export function evaluateUnlocks(data, now) {
  let fresh = null;
  for (const def of ACHIEVEMENTS) {
    if (data.unlocked[def.id]) continue;
    if ((data.counters[def.counter] || 0) >= def.target) {
      data.unlocked[def.id] = now;
      (fresh || (fresh = [])).push(def.id);
    }
  }
  return fresh;
}

/** Public view of one achievement. */
export function describe(def, data) {
  const at = data.unlocked[def.id] || null;
  /** @type {Achievement} */
  const a = { id: def.id, title: def.title, desc: def.desc, icon: def.icon, unlocked: !!at, unlockedAt: at };
  if (def.progress) {
    a.progress = [at ? def.target : Math.min(data.counters[def.counter] || 0, def.target), def.target];
  }
  return a;
}

const NONE = Object.freeze([]);

/**
 * Event engine. Holds per-game transient state (was the player stuck?) and mutates `data` in
 * place through the accessors so the owner can persist it.
 * @param {{ getData(): AchievementData, persist(data: AchievementData): void, getRecords(): object,
 *           now(): number, todayKey(): string, seedFor(k: string): number }} deps
 */
export function createAchievementEngine(deps) {
  let lastState = null;
  let stuck = false;

  function dailyKeyFor(state) {
    const today = deps.todayKey();
    if (!state || typeof state.seed !== 'number') return today;
    // A Daily started before midnight and finished after it belongs to the day it was dealt for.
    for (const k of [today, addDays(today, -1)]) if (k && deps.seedFor(k) === state.seed >>> 0) return k;
    return today;
  }

  /** @returns {Achievement[]} newly unlocked */
  function handleEvents(events, state) {
    if (!Array.isArray(events) || events.length === 0) return NONE;
    if (state && state !== lastState) {
      lastState = state;
      stuck = !!state.stuck;
    }
    const data = deps.getData();
    const c = data.counters;
    let dirty = false; // must be persisted now
    let soft = false;  // worth persisting, but only alongside something else (score climbs every move)
    const bump = (k, v) => {
      if (typeof v === 'number' && v > c[k]) { c[k] = Math.min(Math.floor(v), Number.MAX_SAFE_INTEGER); return true; }
      return false;
    };
    const add = (k, n) => {
      if (typeof n === 'number' && n > 0) { c[k] = Math.min(c[k] + Math.floor(n), Number.MAX_SAFE_INTEGER); dirty = true; }
    };

    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (!ev || typeof ev.type !== 'string') continue;
      switch (ev.type) {
        case 'cleared':
          add('lines', ev.lines);
          if (bump('maxLines', ev.lines)) dirty = true;
          if (bump('bestCombo', ev.combo)) dirty = true;
          break;
        case 'stars':
          add('stars', ev.collected);
          if (bump('maxStarsHeld', ev.total)) dirty = true;
          break;
        case 'allClear':
          add('allClears', 1);
          break;
        case 'swap':
          add('swaps', 1);
          if (stuck) add('escapes', 1);
          stuck = false;
          break;
        case 'hint':
          add('hints', 1);
          break;
        case 'stuck':
          stuck = true;
          break;
        case 'placed':
          stuck = false;
          break;
        case 'score':
          if (bump('bestScore', ev.score)) soft = true;
          break;
        case 'gameOver': {
          add('games', 1);
          bump('bestScore', ev.score);
          const st = isPlainObject(ev.stats) ? ev.stats : {};
          bump('bestCombo', st.bestCombo);
          bump('maxLines', st.maxLines);
          if (state && state.mode === 'daily') {
            add('dailyGames', 1);
            // Same result whether the caller records the game before or after this call.
            const r = deps.getRecords();
            const s = nextStreak(r.lastDailyKey, r.dayStreak, dailyKeyFor(state));
            bump('bestStreak', s.dayStreak);
          }
          stuck = false;
          dirty = true;
          break;
        }
        default:
          break;
      }
    }
    if (!dirty && !soft) return NONE;
    const fresh = evaluateUnlocks(data, deps.now());
    if (dirty || fresh) deps.persist(data);
    if (!fresh) return NONE;
    return fresh.map((id) => describe(DEF_BY_ID.get(id), data));
  }

  return { handleEvents };
}
