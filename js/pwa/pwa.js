// Page side of the PWA: service-worker registration, install prompt, update hand-off.
// See sw.js for the caching model. Nothing here throws and nothing here reloads on its own:
// the integrator calls applyUpdate() when no game is on screen.
import {
  cachePrefixForScope,
  devOptInFromSearch,
  isIOSSafari,
  isInIframe,
  isStandalone as detectStandalone,
  shouldReload,
  swSupport,
} from './detect.js';

const RELOAD_KEY = 'brickle:pwa:reload';
const DEV_KEY = 'brickle:pwa:dev-sw';
const RESUME_CHECK_MS = 30 * 60 * 1000;
const SKIP_WAITING_TIMEOUT_MS = 3000;
// Our worker activates itself once the old one finishes its current events (usually ~1–3 s).
// Only a worker still waiting after this long is reported as an update to apply.
const WAITING_GRACE_MS = 10000;

/**
 * @typedef {{ promptInstall(): Promise<boolean>, isStandalone(): boolean, applyUpdate(): void }} PWAHandle
 * @param {{ onInstallable?: (can: boolean, kind?: 'prompt'|'ios') => void, onUpdateReady?: () => void }} [opts]
 * @returns {PWAHandle}
 */
export function initPWA(opts = {}) {
  try {
    return init(opts || {});
  } catch (err) {
    warn('init failed', err);
    return {
      promptInstall: () => Promise.resolve(false),
      isStandalone: () => false,
      applyUpdate: () => {},
    };
  }
}

function init({ onInstallable, onUpdateReady }) {
  const win = window;
  const nav = navigator;
  const framed = isInIframe(win);

  let deferredPrompt = null;
  let registration = null;
  let myGen = null; // generation this page was loaded from (sw.js tells us)
  let readyTarget = null; // newer generation we have announced via onUpdateReady
  let reloading = false;
  let lastCheckAt = Date.now();

  const notifyInstallable = (can, kind) => safeCall(onInstallable, can, kind);
  const isStandalone = () => {
    try {
      return detectStandalone(win, nav);
    } catch {
      return false;
    }
  };

  function announce(target) {
    if (!target || target === readyTarget) return;
    const known = readyTarget === 'waiting'; // the same update, now identified by its generation
    readyTarget = target;
    if (!known) safeCall(onUpdateReady);
  }

  // ---- install ------------------------------------------------------------------------------

  if (!framed) {
    win.addEventListener('beforeinstallprompt', (event) => {
      event.preventDefault(); // we show our own "Add to Home Screen" button instead
      deferredPrompt = event;
      notifyInstallable(true, 'prompt');
    });
    win.addEventListener('appinstalled', () => {
      deferredPrompt = null;
      notifyInstallable(false);
    });
    if (isIOSSafari(nav) && !isStandalone()) {
      // iOS has no prompt API: the UI shows Share › Add to Home Screen instructions.
      setTimeout(() => notifyInstallable(true, 'ios'), 0);
    }
  }

  async function promptInstall() {
    const event = deferredPrompt;
    if (!event) return false;
    deferredPrompt = null; // a prompt event can be used once
    try {
      await event.prompt();
      const choice = await event.userChoice;
      notifyInstallable(false);
      return !!choice && choice.outcome === 'accepted';
    } catch (err) {
      warn('install prompt failed', err);
      return false;
    }
  }

  // ---- service worker -----------------------------------------------------------------------

  const session = sessionStore(win);
  let devOptIn = false;
  try {
    if (!framed) {
      devOptIn = devOptInFromSearch(win.location.search, session.get(DEV_KEY));
      if (devOptIn) session.set(DEV_KEY, true);
      else session.remove(DEV_KEY);
    }
  } catch {
    /* ignore */
  }
  const support = swSupport(win, nav, { devOptIn });
  const swUrl = new URL('../../sw.js', import.meta.url);
  const scope = new URL('./', swUrl).href;

  if (support.ok) {
    whenLoaded(win, () => register().catch((err) => warn('registration failed', err)));
  } else if (support.reason === 'localhost') {
    // Several people develop on localhost: a cache-first worker there would hide their edits.
    info('service worker off on localhost (add ?sw=1 to the URL to test it)');
    removeDevWorker().catch(() => {});
  }

  function post(message) {
    try {
      const controller = nav.serviceWorker.controller;
      if (controller) controller.postMessage(message);
    } catch {
      /* ignore */
    }
  }

  function onMessage(event) {
    const data = (event && event.data) || {};
    if (data.type === 'brickle:version') {
      if (data.pinned) myGen = data.pinned;
      if (myGen && data.current && data.current !== myGen) announce(data.current);
    } else if (data.type === 'brickle:updated') {
      if (!myGen) post({ type: 'brickle:version' });
      else if (data.current && data.current !== myGen) announce(data.current);
    }
  }

  function watchWaiting(reg) {
    // Our worker skips waiting by itself; this only matters if a worker is left waiting.
    if (reg.waiting && nav.serviceWorker.controller) announce('waiting');
    reg.addEventListener('updatefound', () => {
      const worker = reg.installing;
      if (!worker) return;
      worker.addEventListener('statechange', () => {
        if (worker.state === 'installed' && nav.serviceWorker.controller) {
          setTimeout(() => {
            if (reg.waiting === worker && !readyTarget) announce('waiting');
          }, WAITING_GRACE_MS);
        }
      });
    });
  }

  async function register() {
    const container = nav.serviceWorker;
    container.addEventListener('message', onMessage);
    container.addEventListener('controllerchange', () => post({ type: 'brickle:version' }));
    try {
      container.startMessages();
    } catch {
      /* ignore */
    }
    registration = await container.register(swUrl.href, { scope, updateViaCache: 'none' });
    watchWaiting(registration);
    post({ type: 'brickle:version' });
    post({ type: 'brickle:check' }); // throttled inside the worker
    win.document.addEventListener('visibilitychange', () => {
      if (win.document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastCheckAt < RESUME_CHECK_MS) return;
      lastCheckAt = now;
      // Phones resume an app without navigating, so the browser would not look for updates.
      registration.update().catch(() => {});
      post({ type: 'brickle:check' });
    });
  }

  async function removeDevWorker() {
    const container = nav.serviceWorker;
    if (!container || typeof container.getRegistrations !== 'function') return;
    for (const reg of await container.getRegistrations()) {
      if (reg.scope === scope) await reg.unregister();
    }
    if (win.caches) {
      const prefix = cachePrefixForScope(scope);
      for (const name of await win.caches.keys()) {
        if (name.startsWith(prefix)) await win.caches.delete(name);
      }
    }
  }

  // ---- update -------------------------------------------------------------------------------

  function applyUpdate() {
    try {
      if (reloading) return;
      const waiting = registration && registration.waiting;
      const target = readyTarget || (waiting ? 'waiting' : null);
      if (!target) return; // nothing newer than what is running
      const now = Date.now();
      if (!shouldReload(session.get(RELOAD_KEY), target, now)) {
        warn('update already applied once; not reloading again', target);
        return;
      }
      session.set(RELOAD_KEY, { target, at: now });
      reloading = true;
      const reload = () => win.location.reload();
      if (!waiting) {
        reload();
        return;
      }
      let done = false;
      const go = () => {
        if (done) return;
        done = true;
        reload();
      };
      nav.serviceWorker.addEventListener('controllerchange', go, { once: true });
      setTimeout(go, SKIP_WAITING_TIMEOUT_MS);
      waiting.postMessage({ type: 'brickle:skip-waiting' });
    } catch (err) {
      warn('applyUpdate failed', err);
    }
  }

  return { promptInstall, isStandalone, applyUpdate };
}

// ---- small utilities --------------------------------------------------------------------------

function whenLoaded(win, fn) {
  // Register after load so the worker's precache never competes with the first paint.
  if (win.document.readyState === 'complete') setTimeout(fn, 0);
  else win.addEventListener('load', () => setTimeout(fn, 0), { once: true });
}

/** sessionStorage with an in-memory fallback (blocked storage, private modes). */
function sessionStore(win) {
  const memory = new Map();
  let storage = null;
  try {
    storage = win.sessionStorage;
    const probe = '__brickle_probe__';
    storage.setItem(probe, '1');
    storage.removeItem(probe);
  } catch {
    storage = null;
  }
  return {
    get(key) {
      try {
        if (storage) {
          const raw = storage.getItem(key);
          return raw == null ? null : JSON.parse(raw);
        }
      } catch {
        /* fall through */
      }
      return memory.has(key) ? memory.get(key) : null;
    },
    set(key, value) {
      memory.set(key, value);
      try {
        if (storage) storage.setItem(key, JSON.stringify(value));
      } catch {
        /* ignore */
      }
    },
    remove(key) {
      memory.delete(key);
      try {
        if (storage) storage.removeItem(key);
      } catch {
        /* ignore */
      }
    },
  };
}

function safeCall(fn, ...args) {
  if (typeof fn !== 'function') return;
  try {
    fn(...args);
  } catch (err) {
    warn('callback threw', err);
  }
}

function info(...args) {
  try {
    console.info('[brickle-pwa]', ...args);
  } catch {
    /* ignore */
  }
}

function warn(...args) {
  try {
    console.warn('[brickle-pwa]', ...args);
  } catch {
    /* ignore */
  }
}
