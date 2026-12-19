// A fake service-worker global for running the real sw.js in Node (node:vm): Cache Storage, a
// scripted static server behind fetch(), a controllable clock, and the registration objects the
// worker inspects. Timers resolve immediately, so retry back-offs cost nothing in tests.
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { hashBytes, injectBuild, makeBuild } from '../../tools/build-precache.mjs';

const SW_PATH = new URL('../../sw.js', import.meta.url);

class FakeCache {
  constructor() {
    this.map = new Map();
  }
  static key(req) {
    return typeof req === 'string' ? req : req.url;
  }
  async put(req, res) {
    const body = Buffer.from(await res.arrayBuffer());
    this.map.set(FakeCache.key(req), { status: res.status, headers: [...res.headers], body });
  }
  async match(req) {
    const e = this.map.get(FakeCache.key(req));
    return e ? new Response(e.body, { status: e.status, headers: e.headers }) : undefined;
  }
  async keys() {
    return [...this.map.keys()].map((url) => ({ url }));
  }
  async delete(req) {
    return this.map.delete(FakeCache.key(req));
  }
}

export class FakeCacheStorage {
  constructor() {
    this.stores = new Map();
  }
  async open(name) {
    if (!this.stores.has(name)) this.stores.set(name, new FakeCache());
    return this.stores.get(name);
  }
  async has(name) {
    return this.stores.has(name);
  }
  async keys() {
    return [...this.stores.keys()];
  }
  async delete(name) {
    return this.stores.delete(name);
  }
  async match(req, opts = {}) {
    if (opts.cacheName) return this.stores.has(opts.cacheName) ? this.stores.get(opts.cacheName).match(req) : undefined;
    for (const c of this.stores.values()) {
      const hit = await c.match(req);
      if (hit) return hit;
    }
    return undefined;
  }
}

/**
 * A static server: `files` maps app-relative paths to contents (string/Buffer), or to a function
 * (n) => contents|null called with the 1-based request count for that path (null = 404).
 */
export function makeServer(scope, files, headers = {}) {
  const hits = new Map();
  const log = [];
  async function fetch(input) {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const root = new URL(scope);
    const rel = url.pathname.startsWith(root.pathname) ? url.pathname.slice(root.pathname.length) : null;
    const n = (hits.get(rel) || 0) + 1;
    hits.set(rel, n);
    log.push(rel);
    let body = rel !== null && Object.hasOwn(server.files, rel) ? server.files[rel] : null;
    if (typeof body === 'function') body = body(n);
    if (server.offline) throw new TypeError('Failed to fetch');
    const res =
      body === null || body === undefined
        ? new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } })
        : new Response(body, { status: 200, headers: { ...headers, etag: '"' + hashBytes(Buffer.from(body)) + '"' } });
    Object.defineProperty(res, 'type', { value: 'basic' });
    return res;
  }
  const server = { files: { ...files }, hits, log, fetch, offline: false, count: (p) => hits.get(p) || 0 };
  return server;
}

/**
 * Load sw.js with a BUILD block for `built` ({path: contents}) — the files the build "saw".
 * Returns handles to the worker's internals and its fake environment.
 */
export async function loadWorker({ scope = 'https://user.github.io/brickle/', built, server, source } = {}) {
  let sw = source || (await readFile(SW_PATH, 'utf8'));
  if (built) {
    const files = {};
    for (const [p, body] of Object.entries(built)) files[p] = hashBytes(Buffer.from(body));
    sw = injectBuild(sw, makeBuild(files, sw));
  }
  const clock = { now: Date.parse('2026-12-18T12:00:00Z') };
  class FakeDate extends Date {
    static now() {
      return clock.now;
    }
  }
  const listeners = {};
  const worker = { state: 'activated' };
  const posted = [];
  const registration = {
    scope,
    active: worker,
    installing: null,
    waiting: null,
    update: async () => registration,
  };
  const cacheStorage = new FakeCacheStorage();
  const self = {
    location: { href: scope + 'sw.js', origin: new URL(scope).origin },
    registration,
    serviceWorker: worker,
    addEventListener: (type, fn) => (listeners[type] = fn),
    skipWaiting: async () => {},
    clients: { claim: async () => {}, matchAll: async () => [{ id: 'page', postMessage: (m) => posted.push(m) }] },
  };
  const context = vm.createContext({
    self,
    caches: cacheStorage,
    fetch: (...a) => server.fetch(...a),
    crypto: globalThis.crypto,
    TextEncoder,
    TextDecoder,
    URL,
    Headers,
    Response,
    Request,
    console: { info() {}, log() {}, warn() {}, error() {} },
    setTimeout: (fn) => setImmediate(fn),
    Promise,
    Date: FakeDate,
  });
  vm.runInContext(sw, context, { filename: 'sw.js' });
  const get = (name) => vm.runInContext(name, context);

  async function dispatch(type, extra = {}) {
    const waits = [];
    let response;
    const event = {
      ...extra,
      waitUntil: (p) => waits.push(Promise.resolve(p)),
      respondWith: (p) => (response = Promise.resolve(p)),
    };
    listeners[type](event);
    const res = response ? await response : undefined;
    return { res, done: Promise.all(waits) };
  }

  /** install + activate, as the browser does for a first visit. */
  async function installAndActivate() {
    await (await dispatch('install')).done;
    await (await dispatch('activate')).done;
  }

  /** A subresource request from the page `clientId`. */
  function request(path, clientId = 'page') {
    return dispatch('fetch', {
      request: { url: scope + path, method: 'GET', mode: 'cors', cache: 'default', headers: new Headers() },
      clientId,
      resultingClientId: '',
    });
  }

  async function marker(gen) {
    const res = await cacheStorage.match(scope + '__brickle-sw/generation.json', { cacheName: gen });
    return res ? res.json() : null;
  }
  const appCaches = async () => (await cacheStorage.keys()).filter((n) => n.includes('-app-'));
  const meta = (key) => get(`metaGet(${JSON.stringify(key)})`);

  return {
    get, sw, listeners, clock, registration, cacheStorage, posted, dispatch, installAndActivate, request,
    marker, appCaches, meta, current: () => get('currentGen()'), check: () => get('runCheck(true)'),
  };
}
