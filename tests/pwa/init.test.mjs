// initPWA() against a fake window/navigator: never throws, install offers, update hand-off,
// reload-loop guard. (The real browser behaviour is covered by tests/pwa/e2e.mjs.)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { initPWA } from '../../js/pwa/index.js';

const UA_IPHONE_SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const UA_ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';

const saved = {};
for (const key of ['window', 'navigator']) saved[key] = Object.getOwnPropertyDescriptor(globalThis, key);
afterEach(() => {
  for (const [key, desc] of Object.entries(saved)) {
    if (desc) Object.defineProperty(globalThis, key, desc);
    else delete globalThis[key];
  }
});

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

function makeEnv({ ua = UA_ANDROID, iframe = false, standalone = false, sw = true, hostname = 'user.github.io', search = '', session = new Map() } = {}) {
  const listeners = {};
  const on = (bag) => (type, fn) => (bag[type] ||= []).push(fn);
  const emit = (bag) => (type, ev) => (bag[type] || []).forEach((fn) => fn(ev));
  const win = {
    reloads: 0,
    location: { protocol: 'https:', hostname, search, reload: () => (win.reloads += 1) },
    isSecureContext: true,
    matchMedia: (q) => ({ matches: standalone && q === '(display-mode: standalone)' }),
    addEventListener: on(listeners),
    emit: emit(listeners),
    document: { readyState: 'complete', visibilityState: 'visible', referrer: '', addEventListener() {} },
    sessionStorage: {
      getItem: (k) => (session.has(k) ? session.get(k) : null),
      setItem: (k, v) => session.set(k, String(v)),
      removeItem: (k) => session.delete(k),
    },
  };
  win.self = win;
  win.top = iframe ? {} : win;
  const swListeners = {};
  const posted = [];
  const registration = { waiting: null, installing: null, addEventListener() {}, update: async () => {} };
  const container = {
    controller: { postMessage: (m) => posted.push(m) },
    registered: [],
    register: async (url, opts) => {
      container.registered.push({ url, opts });
      return registration;
    },
    addEventListener: on(swListeners),
    emit: emit(swListeners),
    startMessages() {},
    getRegistrations: async () => [],
  };
  const nav = { userAgent: ua, maxTouchPoints: 0 };
  if (sw) nav.serviceWorker = container;
  Object.defineProperty(globalThis, 'window', { value: win, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true, writable: true });
  return { win, nav, container, posted, registration, session };
}

function recorder() {
  const calls = { installable: [], updates: 0 };
  return {
    calls,
    opts: {
      onInstallable: (can, kind) => calls.installable.push([can, kind ?? null]),
      onUpdateReady: () => (calls.updates += 1),
    },
  };
}

test('no service worker support: returns a working inert handle', async () => {
  makeEnv({ sw: false });
  const { opts } = recorder();
  const pwa = initPWA(opts);
  assert.equal(typeof pwa.applyUpdate, 'function');
  assert.equal(await pwa.promptInstall(), false);
  assert.equal(pwa.isStandalone(), false);
  pwa.applyUpdate();
});

test('never throws even when the environment is hostile', () => {
  Object.defineProperty(globalThis, 'window', { get() { throw new Error('boom'); }, configurable: true });
  const pwa = initPWA({});
  assert.equal(typeof pwa.promptInstall, 'function');
});

test('registers sw.js next to the app root with updateViaCache none, after load', async () => {
  const env = makeEnv();
  initPWA({});
  assert.equal(env.container.registered.length, 0, 'deferred until after load');
  await tick();
  assert.equal(env.container.registered.length, 1);
  const { url, opts } = env.container.registered[0];
  assert.ok(url.endsWith('/sw.js'));
  assert.equal(opts.scope, new URL('./', url).href);
  assert.equal(opts.updateViaCache, 'none');
  assert.deepEqual(env.posted.map((m) => m.type), ['brickle:version', 'brickle:check']);
});

test('not registered in an iframe or on localhost without ?sw=1', async () => {
  const framed = makeEnv({ iframe: true });
  initPWA({});
  await tick();
  assert.equal(framed.container.registered.length, 0);
  const local = makeEnv({ hostname: 'localhost' });
  initPWA({});
  await tick();
  assert.equal(local.container.registered.length, 0);
  const optIn = makeEnv({ hostname: '127.0.0.1', search: '?sw=1' });
  initPWA({});
  await tick();
  assert.equal(optIn.container.registered.length, 1);
});

test('iOS Safari, not installed: offers the iOS instructions', async () => {
  makeEnv({ ua: UA_IPHONE_SAFARI });
  const { calls, opts } = recorder();
  initPWA(opts);
  await tick();
  assert.deepEqual(calls.installable, [[true, 'ios']]);
});

test('iOS Safari already on the home screen: no offer, isStandalone true', async () => {
  const env = makeEnv({ ua: UA_IPHONE_SAFARI });
  env.nav.standalone = true;
  const { calls, opts } = recorder();
  const pwa = initPWA(opts);
  await tick();
  assert.deepEqual(calls.installable, []);
  assert.equal(pwa.isStandalone(), true);
});

test('beforeinstallprompt is captured and promptInstall resolves with the choice', async () => {
  const env = makeEnv();
  const { calls, opts } = recorder();
  const pwa = initPWA(opts);
  let prevented = false;
  let prompted = 0;
  env.win.emit('beforeinstallprompt', {
    preventDefault: () => (prevented = true),
    prompt: async () => (prompted += 1),
    userChoice: Promise.resolve({ outcome: 'accepted' }),
  });
  assert.ok(prevented);
  assert.deepEqual(calls.installable, [[true, 'prompt']]);
  assert.equal(await pwa.promptInstall(), true);
  assert.equal(prompted, 1);
  assert.deepEqual(calls.installable.at(-1), [false, null]);
  assert.equal(await pwa.promptInstall(), false, 'the event is single-use');
});

test('update hand-off: announced once per new generation, applyUpdate reloads once', async () => {
  const env = makeEnv();
  const { calls, opts } = recorder();
  const pwa = initPWA(opts);
  await tick();
  pwa.applyUpdate();
  assert.equal(env.win.reloads, 0, 'nothing to apply yet');
  const msg = (data) => env.container.emit('message', { data });
  msg({ type: 'brickle:version', pinned: 'gen-a', current: 'gen-a' });
  assert.equal(calls.updates, 0);
  msg({ type: 'brickle:updated', current: 'gen-b' });
  msg({ type: 'brickle:updated', current: 'gen-b' });
  msg({ type: 'brickle:version', pinned: 'gen-a', current: 'gen-b' });
  assert.equal(calls.updates, 1);
  pwa.applyUpdate();
  pwa.applyUpdate();
  assert.equal(env.win.reloads, 1);
});

test('reload-loop guard: after reloading for gen-b, a page still on the old version does not reload again', async () => {
  const session = new Map();
  let env = makeEnv({ session });
  let pwa = initPWA({});
  await tick();
  env.container.emit('message', { data: { type: 'brickle:version', pinned: 'gen-a', current: 'gen-b' } });
  pwa.applyUpdate();
  assert.equal(env.win.reloads, 1);
  // "After the reload" — same tab session, but (hypothetically) still served the old version.
  env = makeEnv({ session });
  const { calls, opts } = recorder();
  pwa = initPWA(opts);
  await tick();
  env.container.emit('message', { data: { type: 'brickle:version', pinned: 'gen-a', current: 'gen-b' } });
  assert.equal(calls.updates, 1);
  pwa.applyUpdate();
  assert.equal(env.win.reloads, 0, 'guard stops the loop');
  // A different, newer update is still allowed.
  env.container.emit('message', { data: { type: 'brickle:updated', current: 'gen-c' } });
  pwa.applyUpdate();
  assert.equal(env.win.reloads, 1);
});

test('a worker left waiting is activated before the reload', async () => {
  const env = makeEnv();
  const { calls, opts } = recorder();
  let skipped = 0;
  env.registration.waiting = { postMessage: (m) => m.type === 'brickle:skip-waiting' && (skipped += 1) };
  const pwa = initPWA(opts);
  await tick();
  assert.equal(calls.updates, 1);
  pwa.applyUpdate();
  assert.equal(skipped, 1);
  assert.equal(env.win.reloads, 0, 'waits for controllerchange');
  env.container.emit('controllerchange', {});
  assert.equal(env.win.reloads, 1);
});
