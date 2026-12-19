import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isIOS, isIOSSafari, isStandalone, isInIframe, isLocalhost, swSupport, shouldReload,
  devOptInFromSearch, cachePrefixForScope,
} from '../../js/pwa/detect.js';

const UA = {
  iphoneSafari: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  iphoneChrome: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0.6478.54 Mobile/15E148 Safari/604.1',
  iphoneFirefox: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/127.0 Mobile/15E148 Safari/605.1.15',
  iphoneInstagram: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 337.0.3.23.54',
  iphoneWebView: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
  ipadOS: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
  macSafari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
  androidChrome: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
};

test('iOS detection, including iPadOS desktop-class UA', () => {
  assert.ok(isIOS({ userAgent: UA.iphoneSafari }));
  assert.ok(isIOS({ userAgent: UA.ipadOS, maxTouchPoints: 5 }));
  assert.ok(!isIOS({ userAgent: UA.macSafari, maxTouchPoints: 0 }));
  assert.ok(!isIOS({ userAgent: UA.androidChrome }));
  assert.ok(!isIOS(null));
});

test('iOS Safari only (not other iOS browsers or in-app web views)', () => {
  assert.ok(isIOSSafari({ userAgent: UA.iphoneSafari }));
  assert.ok(isIOSSafari({ userAgent: UA.ipadOS, maxTouchPoints: 5 }));
  for (const ua of [UA.iphoneChrome, UA.iphoneFirefox, UA.iphoneInstagram, UA.iphoneWebView, UA.androidChrome]) {
    assert.ok(!isIOSSafari({ userAgent: ua }), ua);
  }
  assert.ok(!isIOSSafari({ userAgent: UA.macSafari, maxTouchPoints: 0 }));
});

const mm = (modes) => (q) => ({ matches: modes.some((m) => q === `(display-mode: ${m})`) });

test('standalone detection', () => {
  assert.ok(!isStandalone({ matchMedia: mm([]) }, {}));
  assert.ok(isStandalone({ matchMedia: mm(['standalone']) }, {}));
  assert.ok(isStandalone({ matchMedia: mm(['fullscreen']) }, {}));
  assert.ok(isStandalone({}, { standalone: true }), 'iOS home-screen web app');
  assert.ok(!isStandalone({}, { standalone: false }));
  assert.ok(isStandalone({ document: { referrer: 'android-app://com.example' } }, {}), 'TWA');
  assert.ok(!isStandalone({ matchMedia() { throw new Error('nope'); } }, {}), 'never throws');
  assert.ok(!isStandalone(undefined, undefined));
});

test('iframe detection, including cross-origin access errors', () => {
  const top = {};
  const win = { top };
  win.self = win;
  assert.ok(isInIframe(win));
  const solo = {};
  solo.self = solo;
  solo.top = solo;
  assert.ok(!isInIframe(solo));
  const blocked = { get self() { throw new Error('SecurityError'); } };
  assert.ok(isInIframe(blocked));
});

test('localhost detection', () => {
  for (const h of ['localhost', 'LOCALHOST', 'app.localhost', '127.0.0.1', '127.1.2.3', '[::1]']) assert.ok(isLocalhost(h), h);
  for (const h of ['user.github.io', '192.168.1.10', '10.0.0.2', '', undefined, '127.0.0.1.example.com']) assert.ok(!isLocalhost(h), String(h));
});

function env({ protocol = 'https:', hostname = 'user.github.io', secure = true, framed = false, sw = true } = {}) {
  const win = { location: { protocol, hostname }, isSecureContext: secure };
  win.self = win;
  win.top = framed ? {} : win;
  const nav = sw ? { serviceWorker: {} } : {};
  return [win, nav];
}

test('swSupport decides when to register', () => {
  assert.deepEqual(swSupport(...env()), { ok: true, reason: null });
  assert.equal(swSupport(...env({ framed: true })).reason, 'iframe');
  assert.equal(swSupport(...env({ protocol: 'file:' })).reason, 'file');
  assert.equal(swSupport(...env({ protocol: 'http:', hostname: '192.168.1.5', secure: false })).reason, 'insecure');
  assert.equal(swSupport(...env({ sw: false })).reason, 'unsupported');
  assert.equal(swSupport(...env({ protocol: 'http:', hostname: 'localhost' })).reason, 'localhost');
  assert.deepEqual(swSupport(...env({ protocol: 'http:', hostname: '127.0.0.1' }), { devOptIn: true }), { ok: true, reason: null });
  assert.equal(swSupport(null, null).ok, false, 'never throws');
});

test('devOptInFromSearch: ?sw=1 on, ?sw=0 off, otherwise remembered value', () => {
  assert.equal(devOptInFromSearch('?sw=1', false), true);
  assert.equal(devOptInFromSearch('?a=b&sw=on', false), true);
  assert.equal(devOptInFromSearch('?sw=0', true), false);
  assert.equal(devOptInFromSearch('', true), true);
  assert.equal(devOptInFromSearch('', null), false);
});

test('shouldReload guards against reload loops for the same target', () => {
  const now = 1_000_000;
  assert.ok(shouldReload(null, 'gen-b', now));
  assert.ok(!shouldReload({ target: 'gen-b', at: now - 5000 }, 'gen-b', now), 'same target, just reloaded');
  assert.ok(shouldReload({ target: 'gen-b', at: now - 61_000 }, 'gen-b', now), 'old record');
  assert.ok(shouldReload({ target: 'gen-a', at: now - 5000 }, 'gen-b', now), 'a different update');
  assert.ok(shouldReload({ target: 'gen-b', at: now + 5000 }, 'gen-b', now), 'clock went backwards');
  assert.ok(shouldReload({ target: 'gen-b' }, 'gen-b', now), 'malformed record');
});

test('cachePrefixForScope is stable and scope-specific', () => {
  assert.match(cachePrefixForScope('https://a.example/x/'), /^brickle-[0-9a-f]{8}-$/);
  assert.equal(cachePrefixForScope('https://a.example/x/'), cachePrefixForScope('https://a.example/x/'));
  assert.notEqual(cachePrefixForScope('https://a.example/x/'), cachePrefixForScope('https://a.example/y/'));
});
