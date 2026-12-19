// The real sw.js in a fake worker environment (tests/pwa/sw-harness.mjs): install verification
// against the build's hashes, the headers of what it stores/serves, discovery of files missing
// from its list, and the careless-deploy drift rule. Browser behaviour: tests/pwa/e2e.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadWorker, makeServer } from './sw-harness.mjs';

const SCOPE = 'https://user.github.io/brickle/';
const GH_HEADERS = { 'cache-control': 'max-age=600', expires: 'Sat, 19 Dec 2026 02:00:00 GMT', 'last-modified': 'Fri, 18 Dec 2026 10:00:00 GMT' };

function app(version, extra = {}) {
  return {
    'index.html': `<!doctype html><link rel="stylesheet" href="css/app.css"><script type="module" src="js/main.js"></script><!-- ${version} -->`,
    'css/app.css': `body{background:url(../icons/bg.svg)} /* ${version} */`,
    'icons/bg.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
    'js/main.js': `import { fmt } from './ui/format.js';\nconsole.log(fmt('${version}'));`,
    'js/ui/format.js': `import { pad } from '../meta/util.js';\nexport const fmt = (s) => pad(s); // ${version}`,
    'js/meta/util.js': `export const pad = (s) => ' ' + s; // ${version}`,
    ...extra,
  };
}

const MIXED_UTIL = 'export const pad = (s) => s.padStart(9); // v1 (old API)';

test('install refuses a half-propagated deploy, even when every download agrees', async () => {
  const v2 = app('v2');
  // The CDN serves the new sw.js and new modules, but still the old util.js — consistently.
  const server = makeServer(SCOPE, { ...v2, 'js/meta/util.js': MIXED_UTIL }, GH_HEADERS);
  const w = await loadWorker({ built: v2, server });
  const { done } = await w.dispatch('install');
  await assert.rejects(done, /deploy not complete.*js\/meta\/util\.js/s);
  for (const name of await w.appCaches()) assert.equal(await w.marker(name), null, 'no complete generation written');
  assert.equal(await w.meta('installed/' + w.get('BUILD.version')), null);
  const attempts = w.get('VERIFY_ATTEMPTS');
  assert.equal(server.count('js/meta/util.js'), attempts, 'the mismatching file was retried');
  assert.equal(server.count('js/main.js'), 1, 'files that matched are not fetched again');
});

test('install succeeds once the server catches up, with exactly the build’s bytes', async () => {
  const v2 = app('v2');
  const server = makeServer(SCOPE, { ...v2, 'js/meta/util.js': (n) => (n <= 2 ? MIXED_UTIL : v2['js/meta/util.js']) });
  const w = await loadWorker({ built: v2, server });
  await w.installAndActivate();
  const gen = await w.current();
  assert.ok(gen);
  const marker = await w.marker(gen);
  assert.deepEqual(marker.files, JSON.parse(w.get('JSON.stringify(BUILD.files)')));
  const util = await w.cacheStorage.match(SCOPE + 'js/meta/util.js', { cacheName: gen });
  assert.equal(await util.text(), v2['js/meta/util.js']);
  assert.equal(server.count('js/meta/util.js'), 3);
});

test('install fails when a listed file is missing on the server', async () => {
  const v2 = app('v2');
  const server = makeServer(SCOPE, { ...v2, 'js/ui/format.js': null });
  const w = await loadWorker({ built: v2, server });
  await assert.rejects((await w.dispatch('install')).done, /js\/ui\/format\.js \(404\)/);
});

test('stored and served responses say no-cache (no expires); serving needs no network', async () => {
  const v1 = app('v1');
  const server = makeServer(SCOPE, v1, { ...GH_HEADERS, 'content-length': '999', 'content-encoding': 'gzip' });
  const w = await loadWorker({ built: v1, server });
  await w.installAndActivate();
  const gen = await w.current();
  const stored = await w.cacheStorage.match(SCOPE + 'js/main.js', { cacheName: gen });
  assert.equal(stored.headers.get('cache-control'), 'no-cache');
  assert.equal(stored.headers.get('expires'), null);
  assert.equal(stored.headers.get('content-encoding'), null);
  assert.ok(stored.headers.get('etag'), 'validators are kept');
  const before = server.log.length;
  const { res } = await w.request('js/main.js?v=1');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-cache');
  assert.match(await res.text(), /v1/);
  assert.equal(server.log.length, before, 'answered from the cache, not the network');
});

test('a module missing from a stale list is discovered through the module graph and cached', async () => {
  // The build that made this sw.js did not see js/meta/util.js (stale list). Everything listed
  // is unchanged on the server, so nothing can be mixed: the check adds the file at once.
  const v1 = app('v1');
  const { 'js/meta/util.js': _missing, ...listed } = v1;
  const server = makeServer(SCOPE, v1);
  const w = await loadWorker({ built: listed, server });
  await w.installAndActivate();
  const first = await w.current();
  assert.equal(await w.cacheStorage.match(SCOPE + 'js/meta/util.js', { cacheName: first }), undefined);
  assert.equal(await w.check(), true, 'check builds a new generation');
  const next = await w.current();
  assert.notEqual(next, first);
  assert.ok((await w.marker(next)).files['js/meta/util.js']);
  const util = await w.cacheStorage.match(SCOPE + 'js/meta/util.js', { cacheName: next });
  assert.equal(await util.text(), v1['js/meta/util.js']);
  assert.ok(w.posted.some((m) => m.type === 'brickle:updated' && m.current === next));
  assert.equal(await w.check(), false, 'nothing more to do');
});

test('an unlisted file a page loaded from the network is remembered for the next version; errors are not', async () => {
  const v1 = app('v1');
  const server = makeServer(SCOPE, { ...v1, 'js/extra/sounds.json': '{"a":1}' }, GH_HEADERS);
  const w = await loadWorker({ built: v1, server });
  await w.installAndActivate();
  const ok = await w.request('js/extra/sounds.json');
  assert.equal(ok.res.status, 200);
  assert.equal(ok.res.headers.get('cache-control'), 'no-cache');
  await ok.done;
  const missing = await w.request('js/extra/nope.json');
  assert.equal(missing.res.status, 404);
  await missing.done;
  const dev = await w.request('dev/harness.js'); // not shippable: never remembered
  await dev.done;
  assert.deepEqual([...(await w.meta('remembered'))], ['js/extra/sounds.json']);
  const gen = await w.current();
  assert.equal(await w.cacheStorage.match(SCOPE + 'js/extra/nope.json', { cacheName: gen }), undefined);
  assert.equal(await w.check(), true);
  const marker = await w.marker(await w.current());
  assert.ok(marker.files['js/extra/sounds.json']);
  assert.ok(!marker.files['js/extra/nope.json']);
  assert.deepEqual([...(await w.meta('remembered'))], [], 'listed now, no longer remembered');
});

test('changed files without a new sw.js are taken only after they stay unchanged past the CDN max-age', async () => {
  const v1 = app('v1');
  const server = makeServer(SCOPE, v1);
  const w = await loadWorker({ built: v1, server });
  await w.installAndActivate();
  const first = await w.current();
  const settle = w.get('DRIFT_SETTLE_MS');
  assert.ok(settle > 10 * 60 * 1000, 'longer than max-age=600');
  // Half-propagated proper deploy as seen by the old worker: sw.js not new yet, main.js is.
  server.files['js/main.js'] = v1['js/main.js'].replace('v1', 'v2');
  assert.equal(await w.check(), false, 'first sighting only records the drift');
  assert.equal(await w.current(), first);
  w.clock.now += settle / 2;
  // More files arrive: a different set, so the clock restarts.
  server.files['js/ui/format.js'] = v1['js/ui/format.js'].replace('v1', 'v2');
  assert.equal(await w.check(), false);
  w.clock.now += settle - 1000;
  assert.equal(await w.check(), false, 'not yet settled since the last change');
  assert.equal(await w.current(), first);
  w.clock.now += 2000;
  assert.equal(await w.check(), true, 'a careless deploy is adopted once it has settled');
  const next = await w.current();
  assert.notEqual(next, first);
  const main = await w.cacheStorage.match(SCOPE + 'js/main.js', { cacheName: next });
  assert.match(await main.text(), /v2/);
  assert.equal(await w.meta('drift'), null);
});

test('a careless deploy that also adds a module gets the new module in the same version', async () => {
  const v1 = app('v1');
  const server = makeServer(SCOPE, v1);
  const w = await loadWorker({ built: v1, server });
  await w.installAndActivate();
  server.files['js/main.js'] = `import { fmt } from './ui/format.js';\nimport { coach } from './ui/coach.js';\nconsole.log(fmt('v2'), coach);`;
  server.files['js/ui/coach.js'] = `export const coach = 'tips';`;
  assert.equal(await w.check(), false);
  w.clock.now += w.get('DRIFT_SETTLE_MS') + 1;
  assert.equal(await w.check(), true);
  const gen = await w.current();
  assert.ok((await w.marker(gen)).files['js/ui/coach.js']);
  // …and the page loads it from the cache offline.
  server.offline = true;
  const { res } = await w.request('js/ui/coach.js');
  assert.equal(await res.text(), `export const coach = 'tips';`);
});

test('the check never adopts a set it cannot fetch twice identically', async () => {
  const v1 = app('v1');
  let flip = 0;
  const server = makeServer(SCOPE, v1);
  const w = await loadWorker({ built: v1, server });
  await w.installAndActivate();
  const first = await w.current();
  server.files['js/main.js'] = () => `console.log(${flip++})`; // different bytes every time
  for (let i = 0; i < 3; i++) {
    assert.equal(await w.check(), false);
    w.clock.now += w.get('DRIFT_SETTLE_MS') + 1;
  }
  assert.equal(await w.current(), first);
});

test('re-cache after eviction takes the exact build when the server has it', async () => {
  const v1 = app('v1');
  const server = makeServer(SCOPE, v1);
  const w = await loadWorker({ built: v1, server });
  await w.installAndActivate();
  for (const n of await w.cacheStorage.keys()) await w.cacheStorage.delete(n);
  w.get('currentMemo = null');
  await w.get('repair()');
  const gen = await w.current();
  assert.deepEqual((await w.marker(gen)).files, JSON.parse(w.get('JSON.stringify(BUILD.files)')));
});

test('two instances of the same worker agree on the current version (no stale in-memory pointer)', async () => {
  const v1 = app('v1');
  const server = makeServer(SCOPE, v1);
  const a = await loadWorker({ built: v1, server });
  await a.installAndActivate();
  const first = await a.current();
  // A second instance sharing the same storage (WebKit may run several) reads "current" now…
  const b = await loadWorker({ built: v1, server, source: a.sw });
  b.cacheStorage.stores = a.cacheStorage.stores;
  assert.equal(await b.current(), first);
  // …then instance A switches to a new generation (careless-deploy check).
  server.files['js/meta/util.js'] = 'export const pad = (s) => s; // v2';
  await a.check();
  a.clock.now += a.get('DRIFT_SETTLE_MS') + 1;
  assert.equal(await a.check(), true);
  const next = await a.current();
  assert.notEqual(next, first);
  assert.equal(await b.current(), next, 'B must not keep serving new launches from its memory');
  const nav = await b.dispatch('fetch', {
    request: { url: SCOPE, method: 'GET', mode: 'navigate', cache: 'default', headers: new Headers() },
    clientId: '', resultingClientId: 'new-page',
  });
  assert.equal(await nav.res.text(), v1['index.html']);
  assert.match(await (await b.request('js/meta/util.js', 'new-page')).res.text(), /v2/);
});
