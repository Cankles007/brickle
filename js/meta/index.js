// Public API of the meta module (persistence, settings, records, achievements, daily, backup).

/**
 * @typedef {import('./schema.js').Settings} Settings
 * @typedef {import('./achievements.js').Achievement} Achievement
 * @typedef {import('./records.js').Records} Records
 * @typedef {{
 *   settings: { get(): Settings, set(key: keyof Settings, value: any): void,
 *               subscribe(fn: (s: Settings, key: string|null) => void): () => void },
 *   saves: { save(mode: 'classic'|'daily', data: object): void, load(mode: 'classic'|'daily'): object|null,
 *            clear(mode: 'classic'|'daily'): void, flush(): Promise<void>,
 *            subscribe(fn: (mode: 'classic'|'daily') => void): () => void },
 *   records: { get(): Records, bestFor(mode: 'classic'|'daily', dateKey?: string): number,
 *              recordGame(g: { mode: 'classic'|'daily', score: number, stats?: object, dateKey?: string }):
 *                { isBest: boolean, previousBest: number, best: number, first: boolean,
 *                  bestEver?: number, previousBestEver?: number, isBestEver?: boolean },
 *              restoreBest(score: number): boolean },
 *   achievements: { all(): Achievement[], handleEvents(events: object[], state: object|null): Achievement[],
 *                   bestScore(): number },
 *   daily: { todayKey(): string, seedFor(dateKey: string): number, playedToday(): boolean },
 *   backup: { exportCode(): string, importCode(code: string): { ok: boolean, error?: string } },
 *   storage: { status(): object },
 *   ready: true,
 * }} Meta
 */

export { createMeta } from './meta.js';
export { ACHIEVEMENTS } from './achievements.js';
export { defaultSettings, KEYS } from './schema.js';
export { todayKey, seedFor, addDays, daysBetween, isDateKey } from './daily.js';
