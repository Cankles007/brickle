// Storage schema: keys, per-key versions, ordered migrations, validation. Node-importable.
//
// Every stored value lives in an envelope {v, r, t, h, d} (see storage.js). `v` is the schema
// version of `d` for that key. To evolve a shape:
//   1. bump `version` for the key below,
//   2. append { from: <old>, to: <old + 1>, up(d) { return newShape } } to its `migrations`,
//   3. make `validate`/`sanitize` accept the new shape.
// Old data is migrated step by step on read; data from a *newer* version than this code is never
// overwritten silently (storage.js parks a copy under `<key>.future`).

import { isPlainObject } from './util.js';
import { sanitizeRecords, mergeRecords, isRecordsShape, emptyRecords } from './records.js';
import {
  sanitizeAchievements, mergeAchievements, isAchievementsShape, emptyAchievements,
} from './achievements.js';

export const PREFIX = 'brickle:';
export const KEYS = Object.freeze({
  settings: PREFIX + 'settings',
  records: PREFIX + 'records',
  achievements: PREFIX + 'achievements',
  saveClassic: PREFIX + 'save:classic',
  saveDaily: PREFIX + 'save:daily',
});
export const MODES = ['classic', 'daily'];
export const saveKey = (mode) => (mode === 'daily' ? KEYS.saveDaily : KEYS.saveClassic);

// ---- Settings --------------------------------------------------------------------------------

/** @typedef {{ sfx: boolean, music: boolean, haptics: boolean, theme: 'auto'|'day'|'night' }} Settings */

export const THEMES = ['auto', 'day', 'night'];

/**
 * Settings the product no longer has (v1 stored them): the volume slider (audio plays at a fixed
 * level), reduced motion (read from the operating system) and left-handed layout. Old stored
 * values and old backup codes may still contain them; they are dropped, never an error.
 */
export const RETIRED_SETTINGS = ['volume', 'reducedMotion', 'leftHanded'];

/** @returns {Settings} The argument is ignored (it used to seed reducedMotion). */
export function defaultSettings() {
  return { sfx: true, music: false, haptics: true, theme: 'auto' };
}

/** Validate/normalise one setting. Returns { ok, value }. */
export function checkSetting(key, value) {
  switch (key) {
    case 'sfx': case 'music': case 'haptics':
      return typeof value === 'boolean' ? { ok: true, value } : { ok: false };
    case 'theme':
      return THEMES.includes(value) ? { ok: true, value } : { ok: false };
    default:
      return { ok: false };
  }
}

/** Keep valid fields, replace invalid/missing ones with defaults, drop unknown ones. */
export function sanitizeSettings(raw, defaults = defaultSettings()) {
  const out = { ...defaults };
  if (!isPlainObject(raw)) return out;
  for (const k of Object.keys(defaults)) {
    if (!(k in raw)) continue;
    const r = checkSetting(k, raw[k]);
    if (r.ok) out[k] = r.value;
  }
  return out;
}

// ---- Specs -----------------------------------------------------------------------------------

/**
 * @typedef {{ from: number, to: number, up(d: any): any }} Migration
 * @typedef {{ version: number, migrations: Migration[], validate(d: any): boolean,
 *             sanitize(d: any): any, merge?: (newer: any, older: any) => any, empty(): any,
 *             persistDefault?: boolean, save?: boolean, mode?: 'classic'|'daily' }} KeySpec
 */

/** Ordered migration lists per key. */
export const MIGRATIONS = {
  [KEYS.settings]: [
    // v2: the volume, reducedMotion and leftHanded settings were removed from the product.
    {
      from: 1,
      to: 2,
      up(d) {
        if (!isPlainObject(d)) return d; // validate() rejects it next
        const out = { ...d };
        for (const k of RETIRED_SETTINGS) delete out[k];
        return out;
      },
    },
  ],
  [KEYS.records]: [],
  [KEYS.achievements]: [],
  [KEYS.saveClassic]: [],
  [KEYS.saveDaily]: [],
};

/**
 * Build the spec table. `validateSave(mode, data)` (optional) lets the integrator reject saved
 * games that core can no longer deserialize, so an older valid copy (.bak / IndexedDB) is used.
 * @returns {Record<string, KeySpec>}
 */
export function buildSpecs({ validateSave, overrides } = {}) {
  const saveSpec = (mode) => ({
    // Saves get extra protection in storage.js: content-based reconciliation with a late
    // IndexedDB copy, stale-window write detection and change notifications (saves.subscribe).
    save: true,
    mode,
    version: 1,
    migrations: MIGRATIONS[saveKey(mode)],
    // null is a tombstone: "no game in progress" must win over an older stored game.
    validate: (d) => d === null || (isPlainObject(d) && (!validateSave || safeBool(validateSave, mode, d))),
    sanitize: (d) => d,
    empty: () => null,
  });
  const specs = {
    [KEYS.settings]: {
      version: 2,
      migrations: MIGRATIONS[KEYS.settings],
      validate: isPlainObject,
      sanitize: (d) => sanitizeSettings(d),
      empty: () => defaultSettings(),
      persistDefault: true,
    },
    [KEYS.records]: {
      version: 1,
      migrations: MIGRATIONS[KEYS.records],
      validate: isRecordsShape,
      sanitize: sanitizeRecords,
      merge: mergeRecords,
      empty: emptyRecords,
    },
    [KEYS.achievements]: {
      version: 1,
      migrations: MIGRATIONS[KEYS.achievements],
      validate: isAchievementsShape,
      sanitize: sanitizeAchievements,
      merge: mergeAchievements,
      empty: emptyAchievements,
    },
    [KEYS.saveClassic]: saveSpec('classic'),
    [KEYS.saveDaily]: saveSpec('daily'),
  };
  if (overrides) {
    for (const k of Object.keys(overrides)) specs[k] = { ...specs[k], ...overrides[k] };
  }
  return specs;
}

function safeBool(fn, ...args) {
  try {
    return !!fn(...args);
  } catch {
    return false;
  }
}

/**
 * Run the ordered migrations from `fromV` up to `toV`. Throws if a step is missing or fails, so
 * the caller can fall back to another copy instead of using half-migrated data.
 */
export function migrate(data, fromV, toV, migrations) {
  let v = fromV;
  let d = data;
  while (v < toV) {
    const step = migrations.find((m) => m.from === v);
    if (!step || step.to !== v + 1) throw new Error(`no migration from v${v}`);
    d = step.up(d);
    v = step.to;
  }
  return d;
}
