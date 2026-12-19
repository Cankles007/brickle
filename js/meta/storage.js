// Durable key/value store: localStorage + IndexedDB mirror. Node-importable (backends injected).
//
// Why two stores:
// - localStorage is synchronous, so the in-progress game can be written after every move and is
//   already on disk if the tab is killed a moment later; it is also readable at startup without
//   waiting. But it is small (~5 MB per origin, shared with anything else on the same host) and
//   on iOS Safari all script-writable storage can be evicted after weeks without a visit (ITP).
// - IndexedDB has a much larger quota, survives some localStorage failures (quota, private-mode
//   quirks) and is what `navigator.storage.persist()` and home-screen installs protect best.
// Each write goes to localStorage at once and is mirrored to IndexedDB, coalesced (one
// transaction per burst) and pushed out immediately by flush() on pagehide/visibilitychange.
// On load every copy (localStorage main + `.bak`, IndexedDB) is validated; the one with the
// highest revision wins, monotonic data (records, achievements) is merged from all copies, and any
// store that is missing or behind is repaired. If both stores are unusable everything keeps
// working in memory for the session.
//
// Saved games (specs with `save: true`) get three extra protections, because losing a game in
// progress is the one thing a player notices most:
// - Late IndexedDB: if IndexedDB answers after the startup timeout, the app has already been
//   running on localStorage alone and has probably written a game for the mode ("blind"). A late
//   copy that is newer than what localStorage held at startup is then judged by content
//   (`compareSaves`), not by which was written last; the loser is parked under `<key>.conflict`.
// - Stale windows: two windows of the app share storage. Before each save, localStorage is read
//   back; if another window wrote a strictly newer revision since we last looked, our write is
//   refused (parked under `<key>.conflict`) and the newer game is adopted instead.
// - Every change that did not come from this page's own save/clear is reported through
//   `onChange`, so the app can show the game that arrived.
// Copies that decode cleanly but fail validation (e.g. written by a newer app, or a deserialize
// bug) are parked under `<key>.invalid` before any repair overwrites them.

import { hashHex, safeCall } from './util.js';
import { migrate } from './schema.js';

const BAK = '.bak';
const FUTURE = '.future';
const CONFLICT = '.conflict';
const INVALID = '.invalid';
const PROBE = 'brickle:__probe';

// ---- Envelope --------------------------------------------------------------------------------

/**
 * Serialise one value. `json` is JSON.stringify(data); the hash covers it so a torn or edited
 * value is detected even when it still parses.
 */
export function encodeEnvelope(v, r, t, json) {
  return '{"v":' + v + ',"r":' + r + ',"t":' + t + ',"h":"' + hashHex(json) + '","d":' + json + '}';
}

/** @returns {{ ok: true, v: number, r: number, t: number, d: any, json: string } | { ok: false, reason: string }} */
export function decodeEnvelope(str) {
  if (typeof str !== 'string' || str.length === 0) return { ok: false, reason: 'empty' };
  let o;
  try {
    o = JSON.parse(str);
  } catch {
    return { ok: false, reason: 'parse' };
  }
  if (!o || typeof o !== 'object' || !Number.isInteger(o.v) || o.v < 1 || !Number.isInteger(o.r) || o.r < 0 ||
      typeof o.t !== 'number' || typeof o.h !== 'string' || !('d' in o)) {
    return { ok: false, reason: 'shape' };
  }
  const json = JSON.stringify(o.d);
  if (hashHex(json) !== o.h) return { ok: false, reason: 'hash', r: o.r };
  return { ok: true, v: o.v, r: o.r, t: o.t, d: o.d, json };
}

// ---- localStorage layer ----------------------------------------------------------------------

/**
 * Wrap a Storage-like object. `getStorage` is a function because merely reading
 * `window.localStorage` throws in sandboxed iframes and some privacy modes.
 */
export function createLocalLayer(getStorage) {
  let ls = null;
  try {
    ls = typeof getStorage === 'function' ? getStorage() : getStorage;
    if (ls) {
      ls.setItem(PROBE, '1');
      ls.removeItem(PROBE);
    }
  } catch {
    ls = null;
  }
  return {
    available: !!ls,
    get(key) {
      if (!ls) return null;
      try {
        const v = ls.getItem(key);
        return typeof v === 'string' ? v : null;
      } catch {
        return null;
      }
    },
    /** @returns {boolean} */
    set(key, value) {
      if (!ls) return false;
      try {
        ls.setItem(key, value);
        return true;
      } catch {
        return false; // QuotaExceededError, SecurityError, …
      }
    },
    remove(key) {
      if (!ls) return;
      try {
        ls.removeItem(key);
      } catch {}
    },
  };
}

// ---- IndexedDB layer -------------------------------------------------------------------------

export function createIdbLayer(getFactory, { name = 'brickle', store = 'kv' } = {}) {
  let opens = 0;
  let factory = null;
  try {
    factory = typeof getFactory === 'function' ? getFactory() : getFactory;
  } catch {
    factory = null;
  }
  let dbPromise = null;
  let openFailures = 0;

  function open() {
    if (dbPromise) return dbPromise;
    if (!factory || typeof factory.open !== 'function' || openFailures >= 3) return Promise.resolve(null);
    dbPromise = new Promise((resolve) => {
      let req;
      try {
        req = factory.open(name, 1);
      } catch {
        resolve(null);
        return;
      }
      const isReopen = opens++ > 0;
      req.onupgradeneeded = () => {
        try {
          const db = req.result;
          if (!db.objectStoreNames.contains(store)) db.createObjectStore(store);
        } catch {}
        // The database vanished while we were running (evicted / deleted): it is empty now, so
        // every key has to be mirrored again, not just the ones written next.
        if (isReopen && layer.onRecreated) safeCall(layer.onRecreated);
      };
      req.onsuccess = () => {
        const db = req.result;
        try {
          db.onversionchange = () => {
            try { db.close(); } catch {}
            dbPromise = null;
          };
          // Safari may drop the connection while the app is in the background.
          db.onclose = () => { dbPromise = null; };
        } catch {}
        resolve(db);
      };
      req.onerror = () => resolve(null);
    }).then((db) => {
      if (!db) {
        openFailures++;
        dbPromise = null;
      }
      return db;
    });
    return dbPromise;
  }

  async function run(mode, body, durability) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const db = await open();
      if (!db) return null;
      try {
        return await new Promise((resolve, reject) => {
          // 'relaxed' = handed to the OS (survives a killed tab/process); 'strict' also waits for
          // the disk flush (survives power loss) and is used for the pagehide flush.
          const tx = durability ? db.transaction(store, mode, { durability }) : db.transaction(store, mode);
          const finish = body(tx.objectStore(store));
          tx.oncomplete = () => resolve(finish());
          tx.onerror = () => reject(tx.error || new Error('idb error'));
          tx.onabort = () => reject(tx.error || new Error('idb abort'));
        });
      } catch {
        // Stale/closed connection ("InvalidStateError") or a failed transaction: reopen once.
        try { db.close(); } catch {}
        dbPromise = null;
      }
    }
    return null;
  }

  const layer = {
    available: !!factory,
    /** @type {null | (() => void)} called when a reopen had to create the database afresh */
    onRecreated: null,
    /** @returns {Promise<Map<string,string>|null>} null = IndexedDB unusable */
    readAll(keys) {
      return run('readonly', (os) => {
        const out = new Map();
        for (const k of keys) {
          const r = os.get(k);
          r.onsuccess = () => {
            if (typeof r.result === 'string') out.set(k, r.result);
          };
        }
        return () => out;
      });
    },
    /** @returns {Promise<boolean>} */
    async writeAll(entries, strict = false) {
      const ok = await run('readwrite', (os) => {
        for (const [k, v] of entries) os.put(v, k);
        return () => true;
      }, strict ? 'strict' : 'relaxed');
      return ok === true;
    },
    /** Test/dev helper. */
    async clear() {
      return (await run('readwrite', (os) => { os.clear(); return () => true; })) === true;
    },
  };
  return layer;
}

/** Revision of an envelope string, -1 when it has none. */
function revOf(str) {
  const d = decodeEnvelope(str);
  return Number.isInteger(d.r) ? d.r : -1;
}

// ---- Durable store ---------------------------------------------------------------------------

/**
 * @param {{
 *   local: ReturnType<typeof createLocalLayer>, idb: ReturnType<typeof createIdbLayer>|null,
 *   specs: Record<string, import('./schema.js').KeySpec>, now?: () => number,
 *   mirrorDelayMs?: number, idbTimeoutMs?: number,
 *   setTimer?: (fn: Function, ms: number) => any, clearTimer?: (h: any) => void,
 *   onChange?: (key: string, value: any) => void,
 *   compareSaves?: (mode: string, localData: any, lateData: any) => 'local'|'late',
 * }} o
 *
 * `onChange(key, value)` is called whenever a stored value changes for a reason other than this
 * page's own `set` (a late IndexedDB copy was merged/adopted, another tab wrote it, or a save was
 * refused because another window had written a newer one).
 *
 * `compareSaves(mode, localData, lateData)` decides between a game this page wrote before it had
 * seen IndexedDB and a newer game that IndexedDB delivered late. Return 'local' or 'late';
 * anything else (or a throw, or no hook) keeps the late copy.
 */
export function createDurableStore(o) {
  const { local, specs } = o;
  const idb = o.idb && o.idb.available ? o.idb : null;
  const now = o.now || (() => Date.now());
  // Short on purpose: a browser killed mid-game can lose recent localStorage writes (Chromium
  // commits them to disk lazily), so the IndexedDB copy should trail by well under a second.
  // Moves are ~1 s apart, so this is about one small async transaction per move.
  const mirrorDelayMs = o.mirrorDelayMs ?? 250;
  const idbTimeoutMs = o.idbTimeoutMs ?? 2000;
  const setTimer = o.setTimer || ((fn, ms) => {
    const h = setTimeout(fn, ms);
    if (h && typeof h.unref === 'function') h.unref(); // never keep Node (tests) alive
    return h;
  });
  const clearTimer = o.clearTimer || ((h) => clearTimeout(h));
  const keys = Object.keys(specs);
  if (idb) {
    idb.onRecreated = () => {
      for (const key of keys) {
        const e = entries[key];
        if (e && e.rev > 0 && !pending.has(key)) pending.set(key, encodeEnvelope(specs[key].version, e.rev, e.t, e.json));
      }
      if (!timer) timer = setTimer(() => { timer = null; flushIdb(); }, 0);
    };
  }

  /**
   * rev: highest revision known; baseRev: highest revision localStorage held at startup;
   * lsStr: what localStorage main holds as far as we know (our last write or read);
   * touched: written by this page this session; blind: touched while IndexedDB was still pending;
   * unseen: (saves) adopted from elsewhere and not read by the app yet.
   * @type {Record<string, { value: any, json: string, rev: number, baseRev: number, t: number,
   *   lsStr: string|null, touched: boolean, blind: boolean, unseen: boolean }>}
   */
  const entries = {};
  const pending = new Map();
  let timer = null;
  let chain = Promise.resolve();
  let idbFailures = 0;
  const failing = new Set(); // keys whose latest localStorage write failed
  const status = {
    local: local.available ? 'ok' : 'unavailable',
    idb: idb ? 'pending' : 'unavailable',
    repaired: [],   // keys rewritten during load, with the reason (diagnostics / dev page)
    recovered: [],  // keys whose winning copy was not localStorage main
    parked: [],     // copies moved aside instead of being overwritten ('<key>.conflict' / '.invalid')
    conflicts: [],  // save conflicts resolved this session: '<key>:late|local|refused'
  };
  const notify = (key, value) => { if (o.onChange) safeCall(o.onChange, key, value); };
  const schedule = (ms = mirrorDelayMs) => {
    if (!timer) timer = setTimer(() => { timer = null; flushIdb(); }, ms);
  };
  const parkable = (c) => !!c && !c.ok && (c.reason === 'invalid' || c.reason === 'migrate');

  /**
   * Move a copy aside under `key + suffix`, in both stores. Only one copy is kept per suffix:
   * `.conflict` holds the most recent conflict loser; `.invalid` the highest revision seen (so an
   * older invalid `.bak` never replaces a newer invalid main copy on a later load).
   */
  function park(key, suffix, str) {
    if (typeof str !== 'string' || !str) return;
    const k = key + suffix;
    if (local.available) {
      const old = local.get(k);
      if (old === str) return;
      if (old != null && suffix === INVALID && revOf(old) > revOf(str)) return;
      local.set(k, str); // best effort: a full localStorage still has the IndexedDB copy below
    }
    if (idb && status.idb !== 'unavailable') {
      pending.set(k, str);
      if (status.idb !== 'pending') schedule();
    }
    status.parked.push(k);
  }
  function candidate(str, spec, src, key) {
    if (str == null) return null;
    const env = decodeEnvelope(str);
    if (!env.ok) return { ok: false, src, r: env.r ?? -1, reason: env.reason };
    if (env.v > spec.version) {
      // Written by a newer app version (e.g. the player opened an old cached build). Park it so a
      // later update can still read it, and carry on with what this version understands.
      if (local.available && local.get(key + FUTURE) == null) local.set(key + FUTURE, str);
      return { ok: false, src, r: env.r, reason: 'future' };
    }
    let value;
    try {
      const d = env.v < spec.version ? migrate(env.d, env.v, spec.version, spec.migrations) : env.d;
      if (!spec.validate(d)) return { ok: false, src, r: env.r, reason: 'invalid' };
      value = spec.sanitize(d);
    } catch {
      return { ok: false, src, r: env.r, reason: 'migrate' };
    }
    return { ok: true, src, r: env.r, t: env.t, value, json: JSON.stringify(value), migrated: env.v < spec.version };
  }

  /** Pick the newest valid copy; fold the others in for monotonic keys. */
  function reconcile(spec, cands) {
    let maxRev = 0;
    const valid = [];
    for (const c of cands) {
      if (!c) continue;
      if (c.r > maxRev) maxRev = c.r;
      if (c.ok) valid.push(c);
    }
    valid.sort((a, b) => b.r - a.r || b.t - a.t);
    if (!valid.length) return { value: spec.empty(), maxRev, winner: null };
    let value = valid[0].value;
    if (spec.merge) for (let i = 1; i < valid.length; i++) value = spec.merge(value, valid[i].value);
    return { value, maxRev, winner: valid[0] };
  }

  function writeLocal(key, env, prev) {
    if (!local.available) return false;
    // Keep the previous good value as .bak, written first so a torn main write still leaves it.
    if (prev != null && !local.set(key + BAK, prev)) local.remove(key + BAK);
    let ok = local.set(key, env);
    if (!ok) {
      // Probably quota (shared with other apps on this host): drop our backups and retry once.
      for (const k of keys) local.remove(k + BAK);
      ok = local.set(key, env);
    }
    if (ok) failing.delete(key);
    else failing.add(key); // IndexedDB still gets the value
    status.local = failing.size ? 'degraded' : 'ok';
    return ok;
  }

  function persist(key, value, touched) {
    const spec = specs[key];
    let json;
    try {
      json = JSON.stringify(value === undefined ? null : value);
    } catch {
      return false;
    }
    const e = entries[key];
    if (touched && spec.save) {
      if (local.available) {
        // Cheap in the normal case: one getItem and a string compare against our own last write.
        const cur = local.get(key);
        if (cur !== null && cur !== e.lsStr && !checkStale(key, spec, e, cur, json)) return false;
      }
      if (e.unseen) {
        // The app is overwriting a game that arrived from elsewhere without having read it
        // (it did not act on onChange): keep that game aside rather than losing it.
        e.unseen = false;
        if (e.json !== 'null') park(key, CONFLICT, encodeEnvelope(spec.version, e.rev, e.t, e.json));
      }
    }
    const rev = e.rev + 1;
    const t = Math.max(now(), e.t); // t is only a tie-breaker; keep it non-decreasing
    const env = encodeEnvelope(spec.version, rev, t, json);
    e.value = value;
    e.json = json;
    e.rev = rev;
    e.t = t;
    if (touched) {
      e.touched = true;
      if (status.idb === 'pending') e.blind = true;
    }
    const ok = writeLocal(key, env, e.lsStr);
    if (ok) e.lsStr = env;
    if (idb && status.idb !== 'unavailable') {
      pending.set(key, env);
      schedule();
    }
    return ok;
  }

  /**
   * localStorage main changed behind our back (`cur` is not what we last wrote or read).
   * Returns true if our write may go ahead, false if it must not: another window wrote a
   * strictly newer revision, so writing ours would silently replace a newer game. Then the newer
   * game is adopted (and reported through onChange) and ours is parked under `.conflict`.
   * Anything else (cleared, corrupt, older, same revision) lets the write proceed, so a single
   * window is never blocked from saving its own game.
   */
  function checkStale(key, spec, e, cur, json) {
    const c = candidate(cur, spec, 'tab', key);
    if (!c || !c.ok) {
      if (parkable(c)) park(key, INVALID, cur); // a newer app's game we cannot read: keep it
      return true;
    }
    if (c.r <= e.rev) return true;
    if (json !== 'null' && json !== c.json) park(key, CONFLICT, encodeEnvelope(spec.version, e.rev + 1, Math.max(now(), e.t), json));
    status.conflicts.push(key + ':refused');
    const changed = c.json !== e.json;
    e.value = c.value;
    e.json = c.json;
    e.rev = c.r;
    e.t = Math.max(e.t, c.t);
    e.lsStr = cur;
    e.unseen = changed;
    if (idb && status.idb !== 'unavailable') {
      pending.set(key, cur); // the other window mirrors it too; this is just belt and braces
      schedule();
    }
    if (changed) notify(key, c.value);
    return false;
  }

  /** Should the late IndexedDB copy replace a game written before IndexedDB was seen? */
  function keepLateCopy(spec, e, c) {
    if (typeof o.compareSaves === 'function') {
      try {
        const r = o.compareSaves(spec.mode, JSON.parse(e.json), JSON.parse(c.json));
        if (r === 'local') return false;
        if (r === 'late') return true;
      } catch {}
    }
    return true; // the local game was written only because the app had not seen this one yet
  }

  function flushIdb(strict = false) {
    if (timer) {
      clearTimer(timer);
      timer = null;
    }
    chain = chain.then(async () => {
      if (!idb || !pending.size || status.idb === 'unavailable') return;
      const batch = [...pending];
      pending.clear();
      let ok = false;
      try {
        ok = await idb.writeAll(batch, strict);
      } catch {
        ok = false;
      }
      if (ok) {
        idbFailures = 0;
        if (status.idb === 'error') status.idb = 'ok';
        return;
      }
      // Put back whatever was not superseded meanwhile and retry with backoff.
      for (const [k, v] of batch) if (!pending.has(k)) pending.set(k, v);
      idbFailures++;
      status.idb = 'error';
      if (idbFailures < 6 && !timer) timer = setTimer(() => { timer = null; flushIdb(); }, mirrorDelayMs * 2 ** idbFailures);
    });
    return chain;
  }

  function withTimeout(p, ms) {
    return new Promise((resolve) => {
      let done = false;
      const h = setTimer(() => { if (!done) { done = true; resolve({ timeout: true }); } }, ms);
      p.then(
        (v) => { if (!done) { done = true; clearTimer(h); resolve({ value: v }); } },
        () => { if (!done) { done = true; clearTimer(h); resolve({ value: null }); } },
      );
    });
  }

  function lateIdb(map) {
    if (!map) {
      status.idb = 'unavailable';
      pending.clear();
      return;
    }
    status.idb = 'ok';
    for (const key of keys) {
      const spec = specs[key];
      const e = entries[key];
      const str = map.get(key) ?? null;
      const c = candidate(str, spec, 'idb', key);
      const blind = e.blind;
      e.blind = false;
      if (!c || !c.ok) {
        if (parkable(c)) park(key, INVALID, str);
        if (e.rev > 0) pending.set(key, encodeEnvelope(spec.version, e.rev, e.t, e.json)); // repair
        continue;
      }
      if (spec.save && blind && c.value !== null && c.r > e.baseRev && c.json !== e.json) {
        // IndexedDB had a game localStorage did not (evicted / rolled back), and this page has
        // already written over the slot without knowing. Decide by content, keep the loser.
        const late = keepLateCopy(spec, e, c);
        status.conflicts.push(key + (late ? ':late' : ':local'));
        e.rev = Math.max(e.rev, c.r);
        if (late) {
          if (e.json !== 'null') park(key, CONFLICT, encodeEnvelope(spec.version, e.rev, e.t, e.json));
          persist(key, c.value, false);
          e.unseen = true;
          notify(key, c.value);
        } else {
          park(key, CONFLICT, str);
          persist(key, e.value, false);
        }
        continue;
      }
      let value = e.value;
      if (spec.merge) value = c.r > e.rev ? spec.merge(c.value, e.value) : spec.merge(e.value, c.value);
      // What the player did this session beats a copy that arrived late; untouched data follows revs.
      else if (c.r > e.rev && !e.touched) value = c.value;
      e.rev = Math.max(e.rev, c.r);
      if (JSON.stringify(value) !== e.json || c.json !== e.json) {
        const changed = JSON.stringify(value) !== e.json;
        persist(key, value, false);
        if (changed) {
          if (spec.save) e.unseen = true;
          notify(key, value);
        }
      }
    }
    flushIdb();
  }

  async function load() {
    const ls = {};
    for (const key of keys) ls[key] = [local.get(key), local.get(key + BAK)];

    let idbMap = null;
    let idbTimedOut = false;
    if (idb) {
      const p = idb.readAll(keys);
      const r = await withTimeout(p, idbTimeoutMs);
      if (r.timeout) {
        idbTimedOut = true; // keep going on localStorage; reconcile when IndexedDB answers
        p.then(lateIdb, () => lateIdb(null));
      } else {
        idbMap = r.value;
        status.idb = idbMap ? 'ok' : 'unavailable';
      }
    }

    for (const key of keys) {
      const spec = specs[key];
      const main = candidate(ls[key][0], spec, 'local', key);
      const bak = candidate(ls[key][1], spec, 'local.bak', key);
      const db = idbMap ? candidate(idbMap.get(key) ?? null, spec, 'idb', key) : null;
      const { value, maxRev, winner } = reconcile(spec, [main, bak, db]);
      const json = JSON.stringify(value);
      let localRev = 0;
      for (const c of [main, bak]) if (c && c.r > localRev) localRev = c.r;
      entries[key] = {
        value, json, rev: maxRev, baseRev: localRev, t: winner ? winner.t : 0,
        lsStr: main && main.ok ? ls[key][0] : null, touched: false, blind: false, unseen: false,
      };
      if (winner && winner.src !== 'local') status.recovered.push(key + '<-' + winner.src);
      // Copies that decode but fail validation are about to be overwritten (main and IndexedDB by
      // the repair below, .bak by the next write): park the newest so a later version can read it.
      const cands = [main, bak, db];
      const raw = [ls[key][0], ls[key][1], idbMap ? idbMap.get(key) ?? null : null];
      let bad = -1;
      for (let i = 0; i < 3; i++) if (parkable(cands[i]) && (bad < 0 || cands[i].r > cands[bad].r)) bad = i;
      if (bad >= 0) park(key, INVALID, raw[bad]);
      if (!winner && !spec.persistDefault && !main && !bak && !db) continue; // nothing stored yet
      const localOk = !local.available || (main && main.ok && !main.migrated && main.r === maxRev && main.json === json);
      const idbOk = !idbMap || (db && db.ok && !db.migrated && db.r === maxRev && db.json === json);
      if (!localOk || !idbOk) {
        status.repaired.push(key + (localOk ? '' : ':local') + (idbOk ? '' : ':idb'));
        persist(key, value, false);
      }
    }
    if (!idbTimedOut && pending.size) flushIdb();
  }

  /** A `storage` event from another tab of the same app. */
  function external(key, str) {
    const spec = specs[key];
    const e = entries[key];
    if (!spec || !e || typeof str !== 'string') return;
    const c = candidate(str, spec, 'tab', key);
    if (!c || !c.ok) return;
    e.lsStr = str;
    let value = e.value;
    if (spec.merge) value = c.r >= e.rev ? spec.merge(c.value, e.value) : spec.merge(e.value, c.value);
    else if (c.r > e.rev) value = c.value;
    const changed = JSON.stringify(value) !== e.json;
    if (c.r >= e.rev) {
      e.rev = c.r;
      e.t = Math.max(e.t, c.t);
      if (JSON.stringify(value) === c.json) {
        e.value = value;
        e.json = c.json;
      } else {
        persist(key, value, false); // we knew more (e.g. a best score): write the merge back
      }
    } else if (changed) {
      persist(key, value, false);
    }
    if (changed) {
      if (spec.save) e.unseen = true;
      notify(key, value);
    }
  }

  return {
    load,
    get: (key) => entries[key].value,
    getJson: (key) => entries[key].json,
    info: (key) => ({ rev: entries[key].rev, t: entries[key].t }),
    /** Synchronous: written to localStorage before returning; IndexedDB mirror is coalesced. */
    set: (key, value) => persist(key, value, true),
    flush: () => flushIdb(true),
    /** The app has read `key` (saves.load): an adopted copy is no longer "unseen". */
    markSeen: (key) => { if (entries[key]) entries[key].unseen = false; },
    external,
    status: () => ({ ...status, pendingIdb: pending.size }),
  };
}
