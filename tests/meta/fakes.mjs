// Test doubles for the meta module: a Storage-like localStorage and a small async IndexedDB.
import { createMeta } from '../../js/meta/index.js';

export function quotaError() {
  const e = new Error('The quota has been exceeded.');
  e.name = 'QuotaExceededError';
  e.code = 22;
  return e;
}

/** Map-backed Storage with an optional size quota (in UTF-16 chars, keys + values). */
export function fakeLocalStorage({ quota = Infinity } = {}) {
  const map = new Map();
  const ls = {
    map,
    quota,
    throwAll: false,
    writes: 0,
    used() {
      let n = 0;
      for (const [k, v] of map) n += k.length + v.length;
      return n;
    },
    getItem(k) {
      if (ls.throwAll) throw new Error('SecurityError');
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      if (ls.throwAll) throw new Error('SecurityError');
      v = String(v);
      const before = map.has(k) ? k.length + map.get(k).length : 0;
      if (ls.used() - before + k.length + v.length > ls.quota) throw quotaError();
      map.set(k, v);
      ls.writes++;
    },
    removeItem(k) {
      if (ls.throwAll) throw new Error('SecurityError');
      map.delete(k);
    },
    clear() { map.clear(); },
    key(i) { return [...map.keys()][i] ?? null; },
    get length() { return map.size; },
  };
  return ls;
}

const tick = (fn) => setTimeout(fn, 0);

/**
 * Minimal IndexedDB: open (with upgrade), transaction → objectStore get/put/clear, atomic commit at
 * the end of the transaction. Knobs: failOpen ('error' | 'throw'), hangOpen, failWrites.
 */
export function fakeIndexedDB() {
  const dbs = new Map();
  const fake = {
    failOpen: null,
    hangOpen: false,
    failWrites: false,
    writeTx: 0,
    pendingOpens: [],
    store(name = 'brickle', storeName = 'kv') {
      const db = dbs.get(name);
      return db ? db.stores.get(storeName) : undefined;
    },
    wipe() { dbs.clear(); },
    /** Fill a database as an earlier session left it (`entries`: key → stored value). */
    seed(entries, name = 'brickle', storeName = 'kv') {
      dbs.set(name, { version: 1, stores: new Map([[storeName, new Map(Object.entries(entries))]]) });
    },
    /** Release opens that were held by hangOpen. */
    release() {
      fake.hangOpen = false;
      const list = fake.pendingOpens.splice(0);
      for (const f of list) f();
    },
    open(name, version) {
      if (fake.failOpen === 'throw') throw new Error('SecurityError');
      const req = { result: undefined, error: null };
      const finish = () => {
        if (fake.failOpen === 'error') {
          req.error = new Error('UnknownError');
          req.onerror && req.onerror();
          return;
        }
        let db = dbs.get(name);
        if (!db) dbs.set(name, (db = { version: 0, stores: new Map() }));
        const conn = connection(db);
        req.result = conn;
        if (db.version < version) {
          db.version = version;
          req.onupgradeneeded && req.onupgradeneeded();
        }
        req.onsuccess && req.onsuccess();
      };
      tick(() => (fake.hangOpen ? fake.pendingOpens.push(finish) : finish()));
      return req;
    },
  };

  function connection(db) {
    let closed = false;
    return {
      objectStoreNames: { contains: (n) => db.stores.has(n) },
      createObjectStore(n) { db.stores.set(n, new Map()); },
      close() { closed = true; },
      transaction(storeName, mode) {
        if (closed) {
          const e = new Error('The database connection is closing.');
          e.name = 'InvalidStateError';
          throw e;
        }
        const ops = [];
        const staged = [];
        const tx = { error: null };
        const os = {
          get(k) {
            const r = {};
            ops.push(() => { r.result = db.stores.get(storeName)?.get(k); r.onsuccess && r.onsuccess(); });
            return r;
          },
          put(v, k) {
            if (mode !== 'readwrite') throw new Error('ReadOnlyError');
            staged.push(['put', k, v]);
          },
          clear() { staged.push(['clear']); },
        };
        tx.objectStore = () => os;
        if (mode === 'readwrite') fake.writeTx++;
        tick(() => {
          if (mode === 'readwrite' && fake.failWrites) {
            tx.error = quotaError();
            tx.onerror && tx.onerror();
            tx.onabort && tx.onabort();
            return;
          }
          for (const op of ops) op();
          const s = db.stores.get(storeName);
          for (const [kind, k, v] of staged) {
            if (kind === 'clear') s.clear();
            else s.set(k, structuredClone(v));
          }
          tx.oncomplete && tx.oncomplete();
        });
        return tx;
      },
    };
  }
  return fake;
}

/** A device: one localStorage + one IndexedDB + a controllable clock. */
export function device({ quota, time = Date.UTC(2026, 11, 18, 12) } = {}) {
  return { ls: fakeLocalStorage({ quota }), idb: fakeIndexedDB(), time };
}

/** Boot meta on a device ("open the app"). */
export function boot(dev, extra = {}) {
  return createMeta({
    localStorage: dev.ls,
    indexedDB: dev.idb,
    window: null,
    document: null,
    navigator: null,
    matchMedia: () => ({ matches: false }),
    now: () => dev.time,
    idbTimeoutMs: 300,
    ...extra,
  });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A plausible serialized game (core's shape is opaque to meta). */
export function fakeGame(score = 0, turn = 0) {
  return {
    v: 2, mode: 'classic', seed: 12345, score, turn, combo: 0, sinceClear: 0, status: 'playing',
    board: { size: 8, cells: Array.from({ length: 64 }, (_, i) => (i * 7 + turn) % 5 === 0 ? (i % 7) + 1 : 0) },
    tray: [{ uid: 1, shapeId: 'L3', hue: 2, cells: [[0, 0], [1, 0], [1, 1]], rows: 2, cols: 2 }, null, null],
    rng: 987654321,
    stats: { placed: turn, cellsPlaced: turn * 3, lines: 0, clears: 0, bestCombo: 0, maxLines: 0, allClears: 0 },
  };
}
