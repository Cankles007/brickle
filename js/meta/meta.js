// createMeta: settings, saves, records, achievements, daily and backup on top of the durable store.
// Importable in Node: every browser API is reached through `opts` or feature-detected lazily.

import { isPlainObject, safeCall, toTime } from './util.js';
import {
  KEYS, MODES, saveKey, buildSpecs, checkSetting, sanitizeSettings, defaultSettings,
} from './schema.js';
import { createDurableStore, createLocalLayer, createIdbLayer } from './storage.js';
import { applyGame, effectiveStreak, mergeRecords, sanitizeRecords } from './records.js';
import {
  ACHIEVEMENTS, createAchievementEngine, describe, evaluateUnlocks, mergeAchievements,
  sanitizeAchievements, countersFromRecords,
} from './achievements.js';
import { todayKey as localDayKey, seedFor, isDateKey } from './daily.js';
import { encodeCode, decodeCode, ERR } from './backup.js';

export const BACKUP_VERSION = 1;

/**
 * @typedef {object} MetaOptions
 * @property {Storage|(() => Storage)|null} [localStorage]  default: globalThis.localStorage
 * @property {IDBFactory|(() => IDBFactory)|null} [indexedDB] default: globalThis.indexedDB
 * @property {string} [idbName]          default 'brickle'
 * @property {{ storage?: { persist?(): Promise<boolean>, persisted?(): Promise<boolean> } }|null} [navigator]
 * @property {EventTarget|null} [window]   pagehide / storage events (default: globalThis.window)
 * @property {Document|null} [document]    visibilitychange (default: globalThis.document)
 * @property {(q: string) => { matches: boolean }} [matchMedia]  ignored (reduced motion is no longer a stored setting)
 * @property {() => number} [now]
 * @property {number} [mirrorDelayMs]    IndexedDB write coalescing (default 250)
 * @property {number} [idbTimeoutMs]     max wait for IndexedDB at startup (default 2000)
 * @property {(mode: string, data: object) => boolean} [validateSave]  e.g. try Game.deserialize
 * @property {(mode: string, localData: object|null, lateData: object) => 'local'|'late'} [compareSaves]
 *   Only consulted when IndexedDB answered after `idbTimeoutMs` with a newer game than
 *   localStorage had, and this page had already saved over that mode without having seen it.
 *   Return which game to keep ('local' = the one written this session, 'late' = the IndexedDB
 *   one). Default (no hook / other return value / throw): 'late'. The loser is kept under
 *   `<save key>.conflict`; if 'late' wins, saves.subscribe listeners are told.
 * @property {object} [schemaOverrides]  tests only: per-key spec overrides (version, migrations…)
 */

/**
 * @param {MetaOptions} [opts]
 * @returns {Promise<import('./index.js').Meta>}
 */
export async function createMeta(opts = {}) {
  const now = opts.now || (() => Date.now());
  const pick = (name) => (name in opts ? opts[name] : () => globalThis[name]);
  const win = 'window' in opts ? opts.window : safeGlobal('window');
  const doc = 'document' in opts ? opts.document : safeGlobal('document');
  const nav = 'navigator' in opts ? opts.navigator : safeGlobal('navigator');
  const todayKey = () => localDayKey(new Date(now()));

  const specs = buildSpecs({
    validateSave: opts.validateSave,
    overrides: opts.schemaOverrides,
  });

  const settingsSubs = new Set();
  const saveSubs = new Set();
  // Save listeners run on a microtask, never inside the call that caused the change (a refused
  // saves.save, a storage event, a late IndexedDB answer), so a listener may load/save freely.
  const queuedModes = new Set();
  function notifySave(mode) {
    if (queuedModes.has(mode)) return;
    queuedModes.add(mode);
    Promise.resolve().then(() => {
      queuedModes.delete(mode);
      for (const fn of [...saveSubs]) safeCall(fn, mode);
    });
  }
  let settings = Object.freeze(sanitizeSettings(null));

  const store = createDurableStore({
    local: createLocalLayer(pick('localStorage')),
    idb: createIdbLayer(pick('indexedDB'), { name: opts.idbName || 'brickle' }),
    specs,
    now,
    mirrorDelayMs: opts.mirrorDelayMs,
    idbTimeoutMs: opts.idbTimeoutMs,
    compareSaves: typeof opts.compareSaves === 'function' ? opts.compareSaves : undefined,
    onChange: (key, value) => adopt(key, value),
  });
  await store.load();

  settings = Object.freeze(store.get(KEYS.settings));
  let records = store.get(KEYS.records);
  let achData = store.get(KEYS.achievements);

  // Late copies (IndexedDB answered after the timeout, or another tab wrote) land here.
  function adopt(key, value) {
    if (key === KEYS.settings) {
      settings = Object.freeze(value);
      notifySettings(null);
    } else if (key === KEYS.records) {
      records = value;
    } else if (key === KEYS.achievements) {
      achData = value;
    } else if (specs[key] && specs[key].save) {
      notifySave(specs[key].mode);
    }
  }

  // Counters the records already prove (e.g. achievements copy lost, records survived).
  if (countersFromRecords(achData, records, todayKey()) | !!evaluateUnlocks(achData, now())) {
    store.set(KEYS.achievements, achData);
  }

  // ---- persistence hooks -------------------------------------------------------------------
  let persisted = null;
  try {
    const st = nav && nav.storage;
    if (st && typeof st.persist === 'function') {
      // Fire and forget: never delay startup. Ask only if not already persistent (Firefox prompts).
      Promise.resolve(typeof st.persisted === 'function' ? st.persisted() : false)
        .then((already) => (already ? true : st.persist()))
        .then((v) => { persisted = !!v; }, () => { persisted = false; });
    }
  } catch {}

  const flush = () => store.flush().catch(() => {});
  try {
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('pagehide', flush);
      win.addEventListener('freeze', flush);
      win.addEventListener('storage', (e) => {
        try {
          if (e && typeof e.key === 'string' && e.key in specs) store.external(e.key, e.newValue);
        } catch {}
      });
    }
    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('visibilitychange', () => {
        if (doc.visibilityState === 'hidden') flush();
      });
    }
  } catch {}

  // ---- settings ----------------------------------------------------------------------------
  function notifySettings(key) {
    for (const fn of [...settingsSubs]) safeCall(fn, settings, key);
  }

  const settingsApi = {
    /** Same frozen object until something changes (safe to call every frame). */
    get: () => settings,
    set(key, value) {
      if (!Object.prototype.hasOwnProperty.call(settings, key)) return;
      const r = checkSetting(key, value);
      if (!r.ok || settings[key] === r.value) return;
      settings = Object.freeze({ ...settings, [key]: r.value });
      store.set(KEYS.settings, settings);
      notifySettings(key);
    },
    subscribe(fn) {
      if (typeof fn !== 'function') return () => {};
      settingsSubs.add(fn);
      return () => settingsSubs.delete(fn);
    },
  };

  // ---- saves -------------------------------------------------------------------------------
  const savesApi = {
    save(mode, data) {
      if (!MODES.includes(mode)) return;
      if (data == null) return savesApi.clear(mode);
      if (!isPlainObject(data)) return;
      store.set(saveKey(mode), data);
    },
    load(mode) {
      if (!MODES.includes(mode)) return null;
      store.markSeen(saveKey(mode));
      const json = store.getJson(saveKey(mode));
      if (!json || json === 'null') return null;
      try {
        return JSON.parse(json); // fresh copy every time
      } catch {
        return null;
      }
    },
    clear(mode) {
      if (!MODES.includes(mode)) return;
      // A tombstone (not removeItem) so an older copy in the other store can't resurrect the game.
      if (store.getJson(saveKey(mode)) !== 'null') store.set(saveKey(mode), null);
    },
    flush: () => flush(),
    /**
     * `fn(mode)` is called (asynchronously) whenever the stored save for `mode` changes for a
     * reason other than this page's own save/clear: a late IndexedDB copy was adopted, another
     * tab/window wrote it, or this page's save was refused because another window had already
     * written a newer game. Call `load(mode)` to get it (null = that game was finished/cleared).
     * @returns {() => void} unsubscribe
     */
    subscribe(fn) {
      if (typeof fn !== 'function') return () => {};
      saveSubs.add(fn);
      return () => { saveSubs.delete(fn); };
    },
  };

  // ---- records -----------------------------------------------------------------------------
  const recordsApi = {
    get() {
      const r = sanitizeRecords(records); // a copy the caller may keep
      r.dayStreak = effectiveStreak(records, todayKey());
      return r;
    },
    bestFor(mode, dateKey) {
      if (mode === 'daily') {
        const e = records.daily[isDateKey(dateKey) ? dateKey : todayKey()];
        return e ? e.best : 0;
      }
      return records.classic.best;
    },
    recordGame(game) {
      const { records: next, result } = applyGame(records, game, todayKey());
      records = next;
      store.set(KEYS.records, records);
      return result;
    },
    /**
     * Raise the Classic best to a score the player is known to have reached, without counting a
     * game. Never lowers it. Returns true when the best changed.
     */
    restoreBest(score) {
      const n = Math.floor(Number(score));
      if (!Number.isSafeInteger(n) || n <= records.classic.best) return false;
      const next = sanitizeRecords(records);
      next.classic.best = n;
      records = next;
      store.set(KEYS.records, records);
      return true;
    },
  };

  // ---- achievements ------------------------------------------------------------------------
  const engine = createAchievementEngine({
    getData: () => achData,
    persist: (d) => store.set(KEYS.achievements, d),
    getRecords: () => records,
    now,
    todayKey,
    seedFor,
  });
  const achievementsApi = {
    all: () => ACHIEVEMENTS.map((def) => describe(def, achData)),
    handleEvents: (events, state) => engine.handleEvents(events, state),
    /** Highest score ever seen in any game of either mode, finished or not. */
    bestScore: () => (achData && achData.counters && achData.counters.bestScore) || 0,
  };

  // ---- daily -------------------------------------------------------------------------------
  const dailyApi = {
    todayKey,
    seedFor,
    playedToday: () => {
      const e = records.daily[todayKey()];
      return !!e && e.plays > 0;
    },
  };

  // ---- backup ------------------------------------------------------------------------------
  function exportPayload() {
    const g = {};
    for (const mode of MODES) {
      const json = store.getJson(saveKey(mode));
      g[mode] = json && json !== 'null' ? { t: store.info(saveKey(mode)).t, d: JSON.parse(json) } : null;
    }
    return { v: BACKUP_VERSION, at: now(), s: settings, r: records, a: achData, g };
  }

  const backupApi = {
    exportCode() {
      return encodeCode(exportPayload());
    },
    importCode(code) {
      const dec = decodeCode(code);
      if (!dec.ok) return { ok: false, error: dec.error };
      const p = dec.data;
      if (!isPlainObject(p) || !Number.isInteger(p.v)) return { ok: false, error: ERR.unreadable };
      if (p.v > BACKUP_VERSION) return { ok: false, error: ERR.newer };
      try {
        applyImport(p);
      } catch {
        return { ok: false, error: ERR.unreadable };
      }
      flush();
      return { ok: true };
    },
  };

  function applyImport(p) {
    if (isPlainObject(p.r)) {
      records = mergeRecords(records, sanitizeRecords(p.r));
      store.set(KEYS.records, records);
    }
    const nextAch = mergeAchievements(achData, isPlainObject(p.a) ? sanitizeAchievements(p.a) : null);
    countersFromRecords(nextAch, records, todayKey());
    evaluateUnlocks(nextAch, now());
    achData = nextAch;
    store.set(KEYS.achievements, achData);
    if (isPlainObject(p.s)) {
      const next = Object.freeze(sanitizeSettings(p.s, settings));
      if (JSON.stringify(next) !== JSON.stringify(settings)) {
        settings = next;
        store.set(KEYS.settings, settings);
        notifySettings(null);
      }
    }
    if (isPlainObject(p.g)) {
      for (const mode of MODES) {
        const s = p.g[mode];
        if (!isPlainObject(s) || !isPlainObject(s.d)) continue;
        if (opts.validateSave && !safeBoolean(opts.validateSave, mode, s.d)) continue;
        const k = saveKey(mode);
        const hasLocal = store.getJson(k) !== 'null';
        // Never replace a newer game in progress on this device with an older one from the code.
        if (!hasLocal || (toTime(s.t) || 0) > store.info(k).t) store.set(k, s.d);
      }
    }
  }

  return {
    settings: settingsApi,
    saves: savesApi,
    records: recordsApi,
    achievements: achievementsApi,
    daily: dailyApi,
    backup: backupApi,
    /** Extension (not in the contract): diagnostics for dev pages and support. */
    storage: {
      status: () => ({ ...store.status(), persisted }),
    },
    ready: true,
  };
}

function safeGlobal(name) {
  try {
    return globalThis[name] ?? null;
  } catch {
    return null;
  }
}

function safeBoolean(fn, ...args) {
  try {
    return !!fn(...args);
  } catch {
    return false;
  }
}

export { defaultSettings };
