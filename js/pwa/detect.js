// Pure environment checks. Everything takes the window/navigator to inspect as arguments so it can
// be unit-tested in Node, and nothing here throws.

/** True when the page is framed (or the frame check itself is blocked, which means framed). */
export function isInIframe(win) {
  try {
    return win.self !== win.top;
  } catch {
    return true;
  }
}

export function isLocalhost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    /^127(\.\d{1,3}){3}$/.test(h) ||
    h === '[::1]' ||
    h === '::1'
  );
}

/** iPhone/iPod/iPad, including iPadOS which reports a Mac user agent but has a touch screen. */
export function isIOS(nav) {
  try {
    const ua = String((nav && nav.userAgent) || '');
    if (/iPhone|iPad|iPod/.test(ua)) return true;
    return /Macintosh/.test(ua) && Number(nav.maxTouchPoints || 0) > 1;
  } catch {
    return false;
  }
}

// Other iOS browsers and in-app web views put their own token in the UA; Safari has "Version/".
const NOT_SAFARI = /CriOS|FxiOS|EdgiOS|OPiOS|OPT\/|YaBrowser|DuckDuckGo|Ddg\/|GSA\/|FBAN|FBAV|FB_IAB|Instagram|Line\/|Snapchat|Twitter|musical_ly|Bytedance/;

/** Mobile Safari on iPhone/iPad — the browser whose Share › "Add to Home Screen" we explain. */
export function isIOSSafari(nav) {
  if (!isIOS(nav)) return false;
  const ua = String(nav.userAgent || '');
  return /Safari\//.test(ua) && /Version\//.test(ua) && !NOT_SAFARI.test(ua);
}

/** Running as an installed app (home-screen icon) rather than in a browser tab. */
export function isStandalone(win, nav) {
  try {
    if (nav && nav.standalone === true) return true; // iOS
  } catch {
    /* ignore */
  }
  try {
    if (win && typeof win.matchMedia === 'function') {
      for (const mode of ['standalone', 'fullscreen', 'minimal-ui', 'window-controls-overlay']) {
        const mq = win.matchMedia(`(display-mode: ${mode})`);
        if (mq && mq.matches) return true;
      }
    }
  } catch {
    /* ignore */
  }
  try {
    if (String((win && win.document && win.document.referrer) || '').startsWith('android-app://')) {
      return true; // Trusted Web Activity
    }
  } catch {
    /* ignore */
  }
  return false;
}

/**
 * Whether to register the service worker here.
 * reason: 'iframe' | 'file' | 'insecure' | 'unsupported' | 'localhost' (dev: opt in with ?sw=1)
 * @returns {{ ok: boolean, reason: string|null }}
 */
export function swSupport(win, nav, { devOptIn = false } = {}) {
  const no = (reason) => ({ ok: false, reason });
  try {
    if (isInIframe(win)) return no('iframe');
    const loc = win.location;
    if (loc.protocol !== 'https:' && loc.protocol !== 'http:') return no('file');
    if (win.isSecureContext === false) return no('insecure');
    if (!nav || !('serviceWorker' in nav) || !nav.serviceWorker) return no('unsupported');
    if (isLocalhost(loc.hostname) && !devOptIn) return no('localhost');
    return { ok: true, reason: null };
  } catch {
    return no('unsupported');
  }
}

/** Reload-loop guard: refuse a second reload for the same update target within `windowMs`. */
export function shouldReload(record, target, now, windowMs = 60000) {
  if (!record || record.target !== target || typeof record.at !== 'number') return true;
  const age = now - record.at;
  return !(age >= 0 && age < windowMs);
}

/** Dev opt-in from the query string: ?sw=1 turns the worker on for this tab, ?sw=0 off. */
export function devOptInFromSearch(search, stored) {
  try {
    const value = new URLSearchParams(search || '').get('sw');
    if (value === '1' || value === 'on' || value === 'true') return true;
    if (value === '0' || value === 'off' || value === 'false') return false;
  } catch {
    /* ignore */
  }
  return !!stored;
}

/** Cache-name prefix sw.js uses for a registration scope (keep in sync with fnv1a in sw.js). */
export function cachePrefixForScope(scope) {
  const str = String(scope);
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `brickle-${h.toString(16).padStart(8, '0')}-`;
}
