// Pure helpers for the UI: number/date formatting, roll-up easing, combo maths, results stats.
// No DOM access, so these run (and are unit-tested) in Node.

/** @typedef {{ placed: number, cellsPlaced: number, lines: number, clears: number, bestCombo: number,
 *              maxLines: number, stars: number, swaps: number, hints: number, allClears: number }} Stats */

const clamp01 = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t);

/**
 * Whole number with comma thousands separators. Locale-independent on purpose: the HUD font and
 * width budget are tuned for these glyphs, and kids read "12,345" more easily than "12 345".
 * @param {number} n
 * @returns {string}
 */
export function formatNumber(n) {
  const v = Math.round(Number(n));
  if (!Number.isFinite(v)) return '0';
  const sign = v < 0 ? '-' : '';
  const digits = String(Math.abs(v));
  let out = '';
  for (let i = 0; i < digits.length; i++) {
    if (i > 0 && (digits.length - i) % 3 === 0) out += ',';
    out += digits[i];
  }
  return sign + out;
}

/** @param {number} t 0..1 */
export function easeOutCubic(t) {
  const u = 1 - clamp01(t);
  return 1 - u * u * u;
}

/**
 * How long the score takes to roll up for a given gain: quick for small placements, a little longer
 * for big combo clears so the number visibly races. Milliseconds.
 * @param {number} delta
 */
export function rollupDuration(delta) {
  const d = Math.abs(Number(delta)) || 0;
  if (d === 0) return 0;
  return Math.round(Math.min(900, 240 + 150 * Math.log10(d + 1)));
}

/**
 * Value shown at progress t of a roll-up from `from` to `to` (eased, integer).
 * @param {number} from
 * @param {number} to
 * @param {number} t 0..1
 */
export function rollupValue(from, to, t) {
  if (t >= 1) return to;
  return Math.round(from + (to - from) * easeOutCubic(t));
}

/**
 * Combo indicator state. `movesLeft` counts placements without a clear the player still has before
 * the combo ends (core: the combo ends when sinceClear reaches the window).
 * @param {number} combo
 * @param {number} sinceClear
 * @param {number} [window]
 */
export function comboInfo(combo, sinceClear, window = 3) {
  const c = Math.max(0, Math.floor(Number(combo) || 0));
  const since = Math.max(0, Math.floor(Number(sinceClear) || 0));
  const active = c > 0;
  const movesLeft = active ? Math.max(0, window - since) : 0;
  return { active, multiplier: c, movesLeft, lastChance: active && movesLeft === 1 };
}

/**
 * The (at most three) supporting numbers on the results sheet, picked for meaning: lines cleared,
 * best combo, and the day streak for Daily (biggest clear for Classic).
 * @param {Partial<Stats>|null|undefined} stats
 * @param {{ mode?: string, dayStreak?: number }} [ctx]
 * @returns {{ key: string, label: string, value: string }[]}
 */
export function resultStats(stats, ctx = {}) {
  const s = stats || {};
  const n = (v) => Math.max(0, Math.floor(Number(v) || 0));
  const rows = [
    { key: 'lines', label: 'Lines', value: formatNumber(n(s.lines)) },
    { key: 'bestCombo', label: 'Best combo', value: n(s.bestCombo) > 0 ? `×${n(s.bestCombo)}` : '–' },
  ];
  if (ctx.mode === 'daily') {
    const d = n(ctx.dayStreak);
    rows.push({ key: 'dayStreak', label: 'Day streak', value: d > 0 ? plural(d, 'day') : '–' });
  } else {
    const m = n(s.maxLines);
    rows.push({ key: 'maxLines', label: 'Biggest clear', value: m > 0 ? plural(m, 'line') : '–' });
  }
  return rows;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * "2026-12-18" → "Dec 18". Returns the input unchanged if it is not a date key.
 * @param {string} key
 */
export function formatDateKey(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
  if (!m) return String(key || '');
  const month = MONTHS[Number(m[2]) - 1];
  if (!month) return String(key);
  return `${month} ${Number(m[3])}`;
}

const MILESTONES = [500, 1000, 2500, 5000, 10000, 20000, 30000, 50000, 75000, 100000];

/**
 * The highest score milestone crossed going from `prev` to `next`, or 0 when none was (announced
 * to screen readers). Past the table, every further 50,000 counts.
 */
export function milestoneCrossed(prev, next) {
  const a = Number(prev) || 0;
  const b = Number(next) || 0;
  if (b <= a) return 0;
  let hit = 0;
  for (const m of MILESTONES) if (a < m && b >= m) hit = m;
  const last = MILESTONES[MILESTONES.length - 1];
  if (b > last) {
    const step = 50000;
    const top = Math.floor(b / step) * step;
    if (top > last && a < top) hit = Math.max(hit, top);
  }
  return hit;
}

/** "1 star" / "3 stars". */
export function plural(n, one, many = one + 's') {
  return `${formatNumber(n)} ${Math.abs(n) === 1 ? one : many}`;
}

/**
 * Best-effort score from a saved game blob (the Daily row in the menu). The blob's shape belongs to
 * whoever saved it, so look in the likely places and give up quietly.
 * @param {any} saved
 * @returns {number|null}
 */
export function savedScore(saved) {
  if (!saved || typeof saved !== 'object') return null;
  const candidates = [saved.score, saved.game && saved.game.score, saved.game && saved.game.state && saved.game.state.score, saved.state && saved.state.score];
  for (const c of candidates) if (Number.isFinite(c)) return c;
  return null;
}

/**
 * The combo pill's text. Points use min(combo, cap) (core COMBO_CAP), so the pill never shows more;
 * at the cap it says so.
 * @param {number} combo
 * @param {number} cap
 * @returns {{ text: string, max: boolean }}
 */
export function comboLabel(combo, cap) {
  const c = Math.max(0, Math.floor(Number(combo) || 0));
  const k = Math.max(1, Math.floor(Number(cap) || 0)) || Infinity;
  const shown = Math.min(c, k);
  return { text: `×${shown}`, max: c >= k };
}

/**
 * Words on the results sheet. The headline is the celebration when there is one, otherwise the
 * reason the game ended; when it celebrates, the line under the score still says why the game
 * stopped, so a player never wonders.
 *
 * `record.isBest` is the integrator's verdict "celebrate this" (js/main.js), `record.first` means
 * there was no earlier play in this scope (first Classic game ever, or first play of that date's
 * Daily).
 * @param {{ mode?: string, score?: number, record?: { isBest?: boolean, first?: boolean,
 *           previousBest?: number, best?: number }, dateKey?: string|null, todayKey?: string|null,
 *           fallbackBest?: number }} d
 * @returns {{ kicker: string, title: string, line: string, celebrate: boolean, announce: string }}
 */
export function resultCopy(d) {
  const daily = d.mode === 'daily';
  const score = Math.max(0, Number(d.score) || 0);
  const rec = d.record || {};
  const celebrate = !!rec.isBest && score > 0;
  const first = rec.first === true;
  const fallback = Math.max(0, Number(d.fallbackBest) || 0);
  const prev = Number.isFinite(rec.previousBest) ? rec.previousBest : fallback;
  const best = Number.isFinite(rec.best) ? rec.best : Math.max(prev, score);
  const key = d.dateKey || d.todayKey || '';
  const isToday = !d.dateKey || !d.todayKey || d.dateKey === d.todayKey;
  const kicker = daily ? `Daily puzzle · ${formatDateKey(key)}` : '';
  const noRoom = 'No more room on the board.';

  let title;
  let line;
  if (celebrate && (first || prev <= 0)) {
    title = 'Your first score!';
    line = daily ? (isToday ? `${noRoom} Play again to beat it!` : noRoom) : `${noRoom} Now try to beat it!`;
  } else if (celebrate) {
    title = 'New best!';
    const more = formatNumber(score - prev);
    line = daily ? `${noRoom} That’s ${more} more than your earlier try!` : `${noRoom} That’s ${more} more than your old best!`;
  } else {
    title = 'Out of room!';
    if (first && score > 0) {
      if (daily) line = isToday ? 'Your score for today. Play again to beat it!' : `Your score for ${formatDateKey(key)}.`;
      else line = 'Your first score. Now try to beat it!';
    } else {
      const label = daily ? (isToday ? 'Today’s best' : `Best for ${formatDateKey(key)}`) : 'Best';
      line = best > 0 ? `${label} ${formatNumber(best)}` : '';
    }
  }
  const announce = `${kicker ? `${kicker}. ` : ''}${title} ${formatNumber(score)} points.${line ? ` ${line}` : ''}`;
  return { kicker, title, line, celebrate, announce };
}
