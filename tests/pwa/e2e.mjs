#!/usr/bin/env node
// Real-browser check of the PWA mechanics (Playwright). Not part of `npm test` because it needs a
// browser and port 4317.
//
//   node tests/pwa/e2e.mjs            fixture app (tests/pwa/fixture): install, worker answers from
//                                     its cache, offline, proper deploy + version pinning,
//                                     half-propagated deploy, careless deploy (+ added module),
//                                     cold offline relaunch, manifest, iframe
//   node tests/pwa/e2e.mjs --real     the real game: install, offline play, half-propagated deploy,
//                                     proper deploy (no mixing, cleanup), update never mid-game,
//                                     save intact, cold offline relaunch
//                                     (add --shot <file.png> to keep a screenshot of the offline run)
//   node tests/pwa/e2e.mjs --site     runs tools/deploy.mjs on a copy of the project and serves the
//                                     assembled directory: only public files, installs, cold
//                                     offline relaunch, a real move played offline
//   --browser webkit                  run the chosen suite in WebKit (Chromium-only CDP steps skip)
//
// Everything is served by tools/serve.mjs --gh-pages under a sub-path
// (http://127.0.0.1:4317/brickle/) with `Cache-Control: max-age=600` + ETag/304 on every file,
// like GitHub Pages. Deploys are simulated by editing a temp copy; the project is never modified.
// In the copy, two sw.js timings are shortened so the run takes seconds, not minutes:
// VERIFY_RETRY_MS 2000 → 300 and DRIFT_SETTLE_MS 11 min → 4 s (the logic is unchanged; the real
// values are covered by tests/pwa/sw-lifecycle.test.mjs).
import { spawn, execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile, readdir, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';

const PORT = 4317;
const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const REAL = process.argv.includes('--real');
const SITE = process.argv.includes('--site');
const ENGINE = process.argv.includes('--browser') ? process.argv[process.argv.indexOf('--browser') + 1] : 'chromium';
const browserType = ENGINE === 'webkit' ? webkit : chromium;
const IS_CHROMIUM = ENGINE !== 'webkit';
const BASE = `http://127.0.0.1:${PORT}/brickle/`;
const SETTLE_MS = 4000;
const results = [];
const serverLog = [];
let server = null;
let serverRoot = null;

function step(name) {
  console.log(`\n▶ ${name}`);
  results.push(name);
}
function ok(msg) {
  console.log(`  ✓ ${msg}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------------------ site + server */

async function patchTimings(app) {
  const p = join(app, 'sw.js');
  const src = await readFile(p, 'utf8');
  const out = src
    .replace('const VERIFY_RETRY_MS = 2000;', 'const VERIFY_RETRY_MS = 300;')
    .replace('const DRIFT_SETTLE_MS = 11 * 60 * 1000;', `const DRIFT_SETTLE_MS = ${SETTLE_MS};`);
  assert.notEqual(out, src);
  assert.ok(out.includes('VERIFY_RETRY_MS = 300;') && out.includes(`DRIFT_SETTLE_MS = ${SETTLE_MS};`), 'timing constants patched');
  await writeFile(p, out);
}

async function setupSite() {
  const tmp = await mkdtemp(join(tmpdir(), 'brickle-pwa-e2e-'));
  const site = join(tmp, 'site');
  const app = join(site, 'brickle');
  await mkdir(join(tmp, 'tools'), { recursive: true });
  await cp(join(ROOT, 'tools/serve.mjs'), join(tmp, 'tools/serve.mjs'));
  if (SITE) {
    // A copy of the project, junk included, deployed with the real script.
    const proj = join(tmp, 'project');
    for (const p of ['index.html', 'sw.js', 'manifest.webmanifest', '.nojekyll', 'css', 'js', 'icons', 'fonts', 'tools', 'dev', 'docs', 'package.json']) {
      if (await exists(join(ROOT, p))) await cp(join(ROOT, p), join(proj, p), { recursive: true });
    }
    await writeFile(join(proj, '.env'), 'SECRET=must-not-ship');
    const out = execFileSync(process.execPath, [join(proj, 'tools/deploy.mjs'), '--skip-tests', '--out', app], { encoding: 'utf8' });
    console.log(out.trim().split('\n').map((l) => `  deploy: ${l}`).join('\n'));
    return { tmp, site, app };
  }
  await mkdir(join(app, 'tools'), { recursive: true });
  for (const p of ['sw.js', 'manifest.webmanifest', 'icons', 'tools/build-precache.mjs']) {
    await cp(join(ROOT, p), join(app, p), { recursive: true });
  }
  if (REAL) {
    for (const p of ['index.html', 'css', 'js', 'fonts']) {
      if (await exists(join(ROOT, p))) await cp(join(ROOT, p), join(app, p), { recursive: true });
    }
  } else {
    await cp(join(ROOT, 'js/pwa'), join(app, 'js/pwa'), { recursive: true });
    await cp(join(ROOT, 'tests/pwa/fixture'), app, { recursive: true });
  }
  await patchTimings(app);
  build(app);
  return { tmp, site, app };
}

const exists = (p) => access(p).then(() => true, () => false);

function build(app) {
  const out = execFileSync(process.execPath, [join(app, 'tools/build-precache.mjs')], { encoding: 'utf8' });
  console.log(`  build: ${out.trim()}`);
  return /version ([0-9a-f]{16})/.exec(out)[1];
}

/** Wait until the worker controlling `page` is the one built as `version`. */
async function waitBuild(page, version, timeout = 30000) {
  const t0 = Date.now();
  await poll(async () => {
    const d = await swDiag(page).catch(() => null);
    return d && d.reply && d.reply.build === version ? d : null;
  }, { timeout, interval: 500, message: `worker build ${version}` });
  return Date.now() - t0;
}

async function startServer(root = serverRoot) {
  serverRoot = root;
  server = spawn(process.execPath, [join(root, '..', 'tools/serve.mjs'), String(PORT), '--root', root, '--gh-pages', '--log'], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolveReady, reject) => {
    server.once('exit', (code) => reject(new Error(`server exited ${code}`)));
    let buf = '';
    server.stdout.on('data', (d) => {
      buf += String(d);
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (line.includes('dev server')) resolveReady();
        else if (line) serverLog.push(line);
      }
    });
  });
}
async function stopServer() {
  if (!server) return;
  const s = server;
  server = null;
  s.removeAllListeners('exit');
  await new Promise((r) => {
    s.once('exit', r);
    s.kill();
  });
}

/** Replace text in every app file of the copy except the tooling, icons and the pwa module. */
async function rewrite(app, from, to, filter = () => true) {
  const changed = [];
  async function walk(dir) {
    for (const ent of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!['tools', 'icons', 'pwa'].includes(ent.name)) await walk(full);
      } else if (/\.(html|js|css)$/.test(ent.name) && ent.name !== 'sw.js' && filter(full)) {
        const text = await readFile(full, 'utf8');
        if (text.includes(from)) {
          await writeFile(full, text.split(from).join(to));
          changed.push(full.slice(app.length + 1));
        }
      }
    }
  }
  await walk(app);
  return changed;
}

/* ---------------------------------------------------------------------------- page helpers */

const cacheNames = (page) => page.evaluate(() => caches.keys());
const appCaches = async (page) => (await cacheNames(page)).filter((n) => /-app-/.test(n));

async function waitControlled(page) {
  await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 30000 });
}

/** Wait until a complete generation exists (marker written). */
async function waitGeneration(page) {
  await page.waitForFunction(async () => {
    for (const n of await caches.keys()) {
      if (!/-app-/.test(n)) continue;
      const c = await caches.open(n);
      if ((await c.keys()).some((r) => r.url.endsWith('__brickle-sw/generation.json'))) return true;
    }
    return false;
  }, null, { timeout: 30000, polling: 250 });
}

async function poll(fn, { timeout = 20000, interval = 250, message = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(interval);
  }
  throw new Error(`timed out waiting for ${message} (last: ${JSON.stringify(last)})`);
}

/** reg.update() and the final state of the worker it installs ('activated' or 'redundant'). */
function updateOutcome(page) {
  return page.evaluate(
    () =>
      new Promise((resolveState) => {
        navigator.serviceWorker.getRegistration().then((reg) => {
          const timer = setTimeout(() => resolveState('timeout'), 60000);
          reg.addEventListener(
            'updatefound',
            () => {
              const w = reg.installing;
              w.addEventListener('statechange', () => {
                if (w.state === 'redundant' || w.state === 'activated') {
                  clearTimeout(timer);
                  resolveState(w.state);
                }
              });
            },
            { once: true },
          );
          reg.update().catch((e) => resolveState('update failed: ' + e));
        });
      }),
  );
}

/** What the worker says about the page (for failure messages). */
function swDiag(page) {
  return page.evaluate(async () => {
    const reg = await navigator.serviceWorker.getRegistration();
    const reply = await new Promise((resolveReply) => {
      const t = setTimeout(() => resolveReply('no reply'), 3000);
      navigator.serviceWorker.addEventListener('message', (e) => {
        if (e.data && e.data.type === 'brickle:version') {
          clearTimeout(t);
          resolveReply(e.data);
        }
      });
      navigator.serviceWorker.controller?.postMessage({ type: 'brickle:version' });
    });
    return {
      controlled: !!navigator.serviceWorker.controller,
      active: reg?.active?.state, installing: !!reg?.installing, waiting: !!reg?.waiting,
      reply, caches: await caches.keys(),
      meta: await (async () => {
        const name = (await caches.keys()).find((n) => n.endsWith('-meta'));
        if (!name) return null;
        const c = await caches.open(name);
        const out = {};
        for (const r of await c.keys()) out[r.url.replace(/^.*__brickle-sw\/meta\//, '')] = await (await c.match(r)).json().catch(() => '?');
        return out;
      })(),
      markers: await Promise.all((await caches.keys()).filter((n) => /-app-/.test(n)).map(async (n) => {
        const c = await caches.open(n);
        const keys = (await c.keys()).map((r) => r.url);
        return { n, entries: keys.length, marker: !!(await c.match(new URL('__brickle-sw/generation.json', location.href).href)), viaStorage: !!(await caches.match(new URL('__brickle-sw/generation.json', location.href).href, { cacheName: n })) };
      })),
      nav: performance.getEntriesByType('navigation')[0]?.transferSize,
    };
  });
}

async function goOffline(context) {
  await stopServer();
  await context.setOffline(true);
}
async function goOnline(context) {
  await context.setOffline(false);
  await startServer();
}

/** App requests that reached the server since `mark`, excluding sw.js update checks. */
function appRequestsSince(mark) {
  return serverLog.slice(mark).filter((l) => !/\/sw\.js /.test(l));
}

/**
 * Cold relaunch offline: a persistent profile visits online (install), the browser is closed,
 * the server is stopped, the browser starts again offline and opens the app.
 */
async function coldOfflineRelaunch(tmp, check) {
  const profile = await mkdtemp(join(tmp, 'profile-'));
  const opts = { serviceWorkers: 'allow', viewport: { width: 390, height: 844 } };
  let ctx = await browserType.launchPersistentContext(profile, opts);
  try {
    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto(BASE + '?sw=1');
    await waitControlled(page);
    await waitGeneration(page);
    await sleep(500);
  } finally {
    await ctx.close();
  }
  await stopServer();
  ctx = await browserType.launchPersistentContext(profile, { ...opts, offline: true });
  try {
    const page = ctx.pages()[0] || (await ctx.newPage());
    const failed = [];
    const errors = [];
    page.on('requestfailed', (r) => r.url().startsWith(BASE) && failed.push(`${r.url()} ${r.failure()?.errorText}`));
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(BASE + '?sw=1');
    await check(page);
    assert.deepEqual(failed, [], 'no same-origin request may fail on a cold offline start');
    assert.deepEqual(errors, [], errors.join('\n'));
  } finally {
    await ctx.close();
    await startServer();
  }
}

/* ------------------------------------------------------------------------------- fixture */

async function fixtureSuite(browser, { tmp, app }) {
  const context = await browser.newContext({ serviceWorkers: 'allow' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const version = () => page.textContent('#v');

  step('first visit: worker installs, activates and controls the page');
  await page.goto(BASE + '?sw=1');
  assert.equal(await version(), 'index:v1 a:v1 b:v1');
  await waitControlled(page);
  await waitGeneration(page);
  const scope = await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).scope);
  assert.equal(scope, BASE);
  ok(`controlled, scope ${scope}`);
  const firstGen = await appCaches(page);
  assert.equal(firstGen.length, 1);
  ok(`caches: ${(await cacheNames(page)).join(', ')}`);

  step('the worker answers from its cache: reloads send no app request to the server (max-age=600 server, no-cache responses)');
  await page.reload();
  await sleep(300);
  const mark = serverLog.length;
  for (let i = 0; i < 3; i++) {
    await page.reload();
    assert.equal(await version(), 'index:v1 a:v1 b:v1');
    assert.equal(await page.evaluate(() => window.__lazy()), 'lazy:v1');
  }
  await sleep(500);
  assert.deepEqual(appRequestsSince(mark), [], 'reloads were answered by the worker');
  const served = await page.evaluate(() => fetch('js/fixture/a.js').then((r) => r.headers.get('cache-control')));
  assert.equal(served, 'no-cache');
  ok(`3 reloads + lazy imports: 0 app requests reached the server; responses carry cache-control: ${served}`);

  if (IS_CHROMIUM) {
    step('manifest: parsed by Chromium without errors, icons resolve with the declared sizes');
    const cdp = await context.newCDPSession(page);
    const man = await cdp.send('Page.getAppManifest');
    assert.deepEqual(man.errors, [], JSON.stringify(man.errors));
    const parsed = JSON.parse(man.data);
    const m = man.manifest || {};
    assert.equal(m.startUrl, BASE);
    assert.equal(m.scope, BASE);
    ok(`computed id ${m.id}, start_url ${m.startUrl}, scope ${m.scope}, display ${m.display}`);
    for (const icon of parsed.icons) {
      const dims = await page.evaluate(async (src) => {
        const res = await fetch(new URL(src, document.baseURI));
        if (!res.ok) return { status: res.status };
        const bmp = await createImageBitmap(await res.blob()).catch(() => null);
        return { status: res.status, size: bmp ? `${bmp.width}x${bmp.height}` : 'svg' };
      }, icon.src);
      assert.equal(dims.status, 200, icon.src);
      if (icon.type === 'image/png') assert.equal(dims.size, icon.sizes, icon.src);
    }
    ok(`${parsed.icons.length} icons OK`);
    await cdp.detach();
  }

  step('error responses are never cached');
  const missing = await page.evaluate(() => fetch('js/fixture/missing.js').then((r) => r.status));
  assert.equal(missing, 404);
  const cachedMissing = await page.evaluate(async () => {
    for (const n of await caches.keys()) if (await (await caches.open(n)).match('js/fixture/missing.js')) return n;
    return null;
  });
  assert.equal(cachedMissing, null);
  ok('404 passed through and not stored');

  step('offline (server stopped + browser offline): reload still loads page and modules');
  await goOffline(context);
  await page.reload();
  assert.equal(await version(), 'index:v1 a:v1 b:v1');
  assert.equal(await page.evaluate(() => window.__lazy()), 'lazy:v1');
  await page.goto(BASE + 'index.html?sw=1&from=homescreen');
  assert.equal(await version(), 'index:v1 a:v1 b:v1');
  ok('./ and ./index.html?query both served from cache');

  step('proper deploy v2 (all files new + build re-run): old page keeps v1, update flow moves to v2');
  await goOnline(context);
  console.log(`  edited: ${(await rewrite(app, ':v1', ':v2')).join(', ')}`);
  const v2build = build(app);
  await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).update());
  await page.waitForFunction(() => window.__updateReady >= 1, null, { timeout: 20000 });
  await page.waitForFunction(async () => {
    const r = await navigator.serviceWorker.getRegistration();
    return !r.installing && !r.waiting && r.active.state === 'activated';
  }, null, { timeout: 20000, polling: 200 });
  const waited = await waitBuild(page, v2build);
  ok(`new worker (build ${v2build}) answers the open page${waited > 1000 ? ` after ${waited} ms more` : ''}`);
  assert.equal(await page.evaluate(() => window.__updateReady), 1, 'announced exactly once');
  assert.equal(await version(), 'index:v1 a:v1 b:v1');
  assert.equal(await page.evaluate(() => window.__lazy()), 'lazy:v1', 'lazy import on the old page must stay v1');
  assert.match(await page.evaluate(() => fetch('js/fixture/b.js').then((r) => r.text())), /b:v1/);
  ok('old page: lazy import and fetches still answered from v1 (no mixing)');
  const page2 = await context.newPage();
  await page2.goto(BASE + '?sw=1');
  if ((await page2.textContent('#v')) !== 'index:v2 a:v2 b:v2') console.log('  diag:', JSON.stringify(await swDiag(page2)));
  assert.equal(await page2.textContent('#v'), 'index:v2 a:v2 b:v2');
  assert.equal(await page2.evaluate(() => window.__lazy()), 'lazy:v2');
  ok('a new launch while the old page is open gets v2 throughout');
  assert.equal((await appCaches(page)).length, 2, 'both generations kept while a v1 page lives');
  await page2.close();
  await page.evaluate(() => window.__pwa.applyUpdate());
  await page.waitForFunction(() => document.querySelector('#v')?.textContent === 'index:v2 a:v2 b:v2', null, { timeout: 20000 });
  assert.equal(await page.evaluate(() => window.__lazy()), 'lazy:v2');
  ok('applyUpdate() reloaded once into v2 (modules not reused from the memory cache)');
  await page.evaluate(() => (window.__marker = 1));
  await page.evaluate(() => window.__pwa.applyUpdate());
  await sleep(1000);
  assert.equal(await page.evaluate(() => window.__marker), 1, 'no further reload');
  const left = await poll(async () => {
    const names = await appCaches(page);
    return names.length === 1 && !names.includes(firstGen[0]) ? names : null;
  }, { message: 'old generation cleanup' });
  ok(`old generation deleted; app caches now: ${left.join(', ')}`);

  step('half-propagated deploy v3: new sw.js + some old files → install fails, v2 keeps running');
  await page.evaluate(() => (window.__marker = 'v2-page'));
  const v2b = await readFile(join(app, 'js/fixture/b.js'), 'utf8');
  const v2lazy = await readFile(join(app, 'js/fixture/lazy.js'), 'utf8');
  console.log(`  edited: ${(await rewrite(app, ':v2', ':v3')).join(', ')}`);
  build(app);
  const v3b = await readFile(join(app, 'js/fixture/b.js'), 'utf8');
  const v3lazy = await readFile(join(app, 'js/fixture/lazy.js'), 'utf8');
  await writeFile(join(app, 'js/fixture/b.js'), v2b); // the CDN still serves these two
  await writeFile(join(app, 'js/fixture/lazy.js'), v2lazy);
  const gensBefore = await appCaches(page);
  const outcome = await updateOutcome(page);
  assert.equal(outcome, 'redundant', 'the new worker must refuse to install a mixed set');
  ok('new worker became redundant (install failed after its retries)');
  assert.equal(await page.evaluate(() => window.__marker), 'v2-page', 'no reload');
  assert.deepEqual(await appCaches(page), gensBefore, 'no new generation, nothing deleted');
  await page.reload();
  assert.equal(await version(), 'index:v2 a:v2 b:v2');
  assert.equal(await page.evaluate(() => window.__lazy()), 'lazy:v2');
  const page3 = await context.newPage();
  await page3.goto(BASE + '?sw=1');
  assert.equal(await page3.textContent('#v'), 'index:v2 a:v2 b:v2');
  await page3.close();
  ok('reload and a fresh launch: complete v2 (server has index:v3 a:v3 b:v2 — never shown)');
  await goOffline(context);
  await page.reload();
  assert.equal(await version(), 'index:v2 a:v2 b:v2');
  ok('offline: v2');
  await goOnline(context);

  step('…the deploy finishes propagating: v3 installs, complete');
  await writeFile(join(app, 'js/fixture/b.js'), v3b);
  await writeFile(join(app, 'js/fixture/lazy.js'), v3lazy);
  const before3 = await page.evaluate(() => window.__updateReady);
  assert.equal(await updateOutcome(page), 'activated');
  await page.waitForFunction((n) => window.__updateReady > n, before3, { timeout: 20000 });
  await page.evaluate(() => window.__pwa.applyUpdate());
  await page.waitForFunction(() => document.querySelector('#v')?.textContent === 'index:v3 a:v3 b:v3', null, { timeout: 20000 });
  assert.equal(await page.evaluate(() => window.__lazy()), 'lazy:v3');
  await poll(async () => ((await appCaches(page)).length === 1 ? true : null), { message: 'cleanup after v3' });
  ok('v3 everywhere, one app generation left');

  step('careless deploy v4: files edited and a module ADDED, build NOT re-run');
  console.log(`  edited: ${(await rewrite(app, ':v3', ':v4')).join(', ')}`);
  await writeFile(join(app, 'js/fixture/c.js'), `export const C = 'c:v4';\n`);
  await writeFile(
    join(app, 'js/fixture/a.js'),
    `import { B } from './b.js';\nimport { C } from './c.js';\nexport const A = 'a:v4';\nexport const CHAIN = \`\${A} \${B} \${C}\`;\n`,
  );
  const check = () => page.evaluate(() => navigator.serviceWorker.controller.postMessage({ type: 'brickle:check', force: true }));
  const before4 = await page.evaluate(() => window.__updateReady);
  await check();
  await sleep(1500);
  assert.equal(await page.evaluate(() => window.__updateReady), before4, 'first sighting is only recorded');
  assert.equal((await appCaches(page)).length, 1);
  ok(`first check: drift recorded, nothing switched (must stay unchanged for ${SETTLE_MS} ms here, 11 min in production)`);
  await sleep(SETTLE_MS + 200);
  await check();
  await page.waitForFunction((n) => window.__updateReady > n, before4, { timeout: 20000 });
  assert.equal(await version(), 'index:v3 a:v3 b:v3');
  ok('second check after the settle time: new version built, onUpdateReady fired, open page still v3');
  await page.evaluate(() => window.__pwa.applyUpdate());
  await page.waitForFunction(() => document.querySelector('#v')?.textContent?.startsWith('index:v4'), null, { timeout: 20000 });
  assert.equal(await version(), 'index:v4 a:v4 b:v4 c:v4', 'the reload must run the NEW modules');
  assert.equal(await page.evaluate(() => window.__lazy()), 'lazy:v4');
  ok('reloaded page runs v4 modules (incl. the added c.js), not v3 ones from the memory cache');
  await poll(async () => ((await appCaches(page)).length === 1 ? true : null), { message: 'cleanup after drift' });
  await goOffline(context);
  await page.reload();
  assert.equal(await version(), 'index:v4 a:v4 b:v4 c:v4');
  ok('offline: v4 incl. the module that was never in the precache list');
  await goOnline(context);

  if (IS_CHROMIUM) {
    step('restart of the worker keeps serving the same generation');
    const cdp = await context.newCDPSession(page);
    await cdp.send('ServiceWorker.enable').catch(() => {});
    await cdp.send('ServiceWorker.stopAllWorkers').catch(() => {});
    await page.reload();
    assert.equal(await version(), 'index:v4 a:v4 b:v4 c:v4');
    ok('after stopAllWorkers: still v4');
    await cdp.detach();
  }

  step('storage evicted under a live registration: served from network, then re-cached');
  await page.evaluate(async () => {
    for (const n of await caches.keys()) await caches.delete(n);
  });
  await page.reload();
  assert.equal(await version(), 'index:v4 a:v4 b:v4 c:v4');
  await poll(async () => ((await appCaches(page)).length === 1 ? true : null), { message: 're-cache' });
  await sleep(500);
  await goOffline(context);
  await page.reload();
  assert.equal(await version(), 'index:v4 a:v4 b:v4 c:v4');
  ok('re-cached (careless state, so from what the server has); offline works again');
  await goOnline(context);

  assert.deepEqual(errors, [], `page errors: ${errors.join('\n')}`);
  await context.close();

  step('a brand-new visitor during the careless deploy (stale sw.js): plays online, worker refuses to install');
  const ctxNew = await browser.newContext({ serviceWorkers: 'allow' });
  const fresh = await ctxNew.newPage();
  await fresh.goto(BASE + '?sw=1');
  await fresh.waitForFunction(() => document.querySelector('#v')?.textContent?.startsWith('index:'));
  assert.equal(await fresh.textContent('#v'), 'index:v4 a:v4 b:v4 c:v4');
  await poll(
    () => fresh.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      return (!reg || (!reg.active && !reg.installing && !reg.waiting)) && !navigator.serviceWorker.controller;
    }),
    { timeout: 20000, message: 'first install to fail' },
  );
  assert.equal((await appCaches(fresh)).length, 0);
  await ctxNew.close();
  ok('online it runs v4 from the network; no worker, no cache (the sw.js list does not match the files)');
  build(app);
  ok('…build re-run (the proper fix), next: cold relaunch');

  step('cold offline relaunch: browser closed, server stopped, browser restarted offline');
  await coldOfflineRelaunch(tmp, async (p) => {
    await p.waitForFunction(() => document.querySelector('#v')?.textContent?.startsWith('index:'), null, { timeout: 20000 });
    assert.equal(await p.textContent('#v'), 'index:v4 a:v4 b:v4 c:v4');
    assert.equal(await p.evaluate(() => window.__lazy()), 'lazy:v4');
  });
  ok('cold start offline: page, modules and a lazy import all from the cache');

  step('inside an iframe nothing is registered; on localhost without ?sw=1 neither');
  const ctx2 = await browser.newContext({ serviceWorkers: 'allow' });
  const host = await ctx2.newPage();
  await host.route(BASE + 'frame-host.html', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<iframe src="./?sw=1" width="300" height="200"></iframe>' }),
  );
  await host.goto(BASE + 'frame-host.html');
  const frame = await poll(async () => host.frames().find((f) => f.url().startsWith(BASE + '?sw')) || null, { message: 'iframe' });
  await frame.waitForFunction(() => document.querySelector('#v')?.textContent.startsWith('index:'));
  await sleep(1500);
  assert.equal(await host.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length), 0);
  ok('iframe: game loads, no registration');
  await ctx2.close();
  const ctx3 = await browser.newContext({ serviceWorkers: 'allow' });
  const plain = await ctx3.newPage();
  await plain.goto(BASE);
  await plain.waitForFunction(() => document.querySelector('#v')?.textContent.startsWith('index:'));
  await sleep(1500);
  assert.equal(await plain.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length), 0);
  ok('localhost without opt-in: no registration');
  await ctx3.close();
}

/* ------------------------------------------------------------------------------- real game */

const MOBILE = { serviceWorkers: 'allow', viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true };

function watchPage(page) {
  const errors = [];
  const failed = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('requestfailed', (r) => failed.push(`${r.url()} ${r.failure()?.errorText}`));
  return { errors, failed };
}

const appErrors = (errors) => errors.filter((e) => !/ERR_INTERNET_DISCONNECTED|Failed to load resource/.test(e));

/** Start a classic game and place one piece with the keyboard (1 → Enter), as a player could. */
async function playOneMove(page) {
  await page.evaluate(() => window.__brickle.actions.start('classic'));
  await page.waitForFunction(() => window.__brickle.game?.state.status === 'playing');
  const before = await page.evaluate(() => window.__brickle.game.state.stats.placed);
  await page.focus('#stage');
  await page.keyboard.press('1');
  await page.keyboard.press('Enter');
  let placed = await poll(async () => {
    const n = await page.evaluate(() => window.__brickle.game.state.stats.placed);
    return n > before ? n : null;
  }, { timeout: 3000, message: 'keyboard placement' }).catch(() => null);
  let how = 'keyboard 1 + Enter';
  if (!placed) {
    for (const key of ['ArrowDown', 'ArrowRight', 'ArrowLeft', 'ArrowUp']) {
      await page.keyboard.press('1');
      await page.keyboard.press(key);
      await page.keyboard.press('Enter');
      placed = await page.evaluate((b) => (window.__brickle.game.state.stats.placed > b ? window.__brickle.game.state.stats.placed : null), before);
      if (placed) {
        how = `keyboard 1 + ${key} + Enter`;
        break;
      }
    }
  }
  assert.ok(placed, 'a piece was placed');
  const score = await page.evaluate(() => window.__brickle.game.state.score);
  return { placed, score, how };
}

async function realSuite(browser, { tmp, site, app }) {
  const context = await browser.newContext({ ...MOBILE, isMobile: IS_CHROMIUM });
  const page = await context.newPage();
  const { errors, failed } = watchPage(page);
  const html = join(app, 'index.html');
  const deployMarker = () => page.evaluate(() => document.querySelector('meta[name="e2e-deploy"]')?.content ?? '1');
  /** Every file named here carries the deploy number; the page must see one number throughout. */
  const MARKED = ['js/main.js', 'js/ui/format.js', 'js/meta/util.js', 'js/core/board.js', 'css/app.css'];
  const markDeploy = async (n) => {
    await writeFile(html, (await readFile(html, 'utf8')).replace(/<meta name="e2e-deploy" content="\d+">\n|<title>/, (m) => `<meta name="e2e-deploy" content="${n}">\n${m === '<title>' ? '<title>' : ''}`));
    for (const f of MARKED) {
      const p = join(app, f);
      const text = (await readFile(p, 'utf8')).replace(/\n\/\* e2e-deploy: \d+ \*\/\n$/, '');
      await writeFile(p, `${text}\n/* e2e-deploy: ${n} */\n`);
    }
  };
  const seenDeploys = () =>
    page.evaluate(async (files) => {
      const out = {};
      for (const f of files) out[f] = (/e2e-deploy: (\d+)/.exec(await (await fetch(f)).text()) || [])[1] ?? '1';
      return out;
    }, MARKED);
  const expectDeploy = async (n) => {
    assert.equal(await deployMarker(), String(n), 'index.html');
    const seen = await seenDeploys();
    for (const [f, v] of Object.entries(seen)) assert.equal(v, String(n), `${f} must be deploy ${n} (no mixing)`);
  };

  step('real app: first visit installs and controls');
  await page.goto(BASE + '?sw=1');
  await page.waitForFunction(() => !!window.__brickle, null, { timeout: 20000 });
  await waitControlled(page);
  await waitGeneration(page);
  const precached = await page.evaluate(async () => {
    const name = (await caches.keys()).find((n) => /-app-/.test(n));
    return (await (await caches.open(name)).keys()).length;
  });
  ok(`controlled; ${precached} entries in the app generation`);

  step('real app: offline reload plays');
  await goOffline(context);
  failed.length = 0;
  await page.reload();
  await page.waitForFunction(() => !!window.__brickle, null, { timeout: 20000 });
  const move = await playOneMove(page);
  ok(`offline: placed a piece (${move.how}), score ${move.score}`);
  assert.deepEqual(failed.filter((f) => f.startsWith(BASE)), [], 'no same-origin request may fail offline');
  ok(`failed requests offline: ${failed.length ? failed.join(' | ') : 'none'}`);
  await page.screenshot({ path: join(site, 'offline.png') });
  // A fresh game with no move yet: the integrator applies updates only then (never mid-game).
  await page.evaluate(() => window.__brickle.actions.start('classic'));
  await page.waitForFunction(() => window.__brickle.game?.state.status === 'playing');
  const pristineSeed = await page.evaluate(() => window.__brickle.game.state.seed);
  await page.evaluate(() => window.__brickle.meta.saves.flush());
  await page.reload();
  await page.waitForFunction(() => !!window.__brickle, null, { timeout: 20000 });
  await goOnline(context);

  step('real app: half-propagated deploy 2 — new sw.js, util.js still old on the CDN → deploy 1 keeps running');
  const oldUtil = await readFile(join(app, 'js/meta/util.js'), 'utf8');
  await markDeploy(2);
  build(app);
  const newUtil = await readFile(join(app, 'js/meta/util.js'), 'utf8');
  await writeFile(join(app, 'js/meta/util.js'), oldUtil);
  await page.evaluate(() => (window.__marker = 'deploy-1-page'));
  assert.equal(await updateOutcome(page), 'redundant');
  await sleep(1000);
  assert.equal(await page.evaluate(() => window.__marker), 'deploy-1-page', 'no reload');
  await page.reload();
  await page.waitForFunction(() => !!window.__brickle, null, { timeout: 20000 });
  await expectDeploy(1);
  assert.equal((await appCaches(page)).length, 1);
  ok('install refused; reload runs complete deploy 1 and the game starts');

  step('real app: …deploy 2 completes → installs, page reloads itself into it, nothing mixed, old caches gone');
  const seedBefore = await page.evaluate(() => {
    window.__brickle.meta.saves.flush();
    return { onScreen: window.__brickle.game?.state.seed, saved: window.__brickle.meta.saves.load('classic')?.game?.seed };
  });
  await writeFile(join(app, 'js/meta/util.js'), newUtil);
  await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).update());
  await page.waitForFunction(() => document.querySelector('meta[name="e2e-deploy"]')?.content === '2', null, { timeout: 30000 });
  await page.waitForFunction(() => !!window.__brickle, null, { timeout: 20000 });
  await expectDeploy(2);
  await poll(async () => ((await appCaches(page)).length === 1 ? true : null), { message: 'cleanup' });
  ok('deploy 2 throughout (index.html + 5 marked modules/CSS); one app generation left');
  const saved1 = await page.evaluate(() => window.__brickle.meta.saves.load('classic'));
  assert.ok(saved1 && saved1.game, 'the game saved before the update survived it');
  console.log(`  seeds: started ${pristineSeed}, before update ${JSON.stringify(seedBefore)}, after: saved ${saved1.game.seed}, on screen ${await page.evaluate(() => window.__brickle.game?.state.seed)}`);
  assert.equal(saved1.game.seed, seedBefore.saved, 'the save is the one from before the update');
  assert.equal(await page.evaluate(() => window.__brickle.game?.state.seed), seedBefore.onScreen, 'reopened on the same board');
  ok('the classic game saved before the update is still there and on screen');

  step('real app: an update during a game never reloads; the next launch gets it, save intact');
  await playOneMove(page); // a move on the board = mid-game (a game with no move may be reloaded)
  const seed = await page.evaluate(() => window.__brickle.game.state.seed);
  const placedBefore = await page.evaluate(() => window.__brickle.game.state.stats.placed);
  await page.evaluate(() => (window.__marker = 'same-document'));
  await markDeploy(3);
  build(app);
  await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).update());
  await poll(async () => ((await appCaches(page)).length === 2 ? true : null), { message: 'new generation' });
  await sleep(4000);
  assert.equal(await page.evaluate(() => window.__marker), 'same-document', 'no reload mid-game');
  assert.equal(await deployMarker(), '2');
  ok('new version cached and active, game page untouched');
  await page.evaluate(() => window.__brickle.meta.saves.flush());
  await page.reload(); // = next launch
  await page.waitForFunction(() => !!window.__brickle, null, { timeout: 20000 });
  await expectDeploy(3);
  const saved = await page.evaluate(() => window.__brickle.meta.saves.load('classic'));
  assert.ok(saved && saved.game, 'saved game survives the update');
  assert.equal(saved.game.seed ?? seed, seed);
  assert.equal(await page.evaluate(() => window.__brickle.game?.state.seed), seed, 'same game on screen');
  assert.equal(await page.evaluate(() => window.__brickle.game?.state.stats.placed), placedBefore, 'with its move');
  await poll(async () => ((await appCaches(page)).length === 1 ? true : null), { message: 'cleanup after deploy 3' });
  ok('next launch runs deploy 3 throughout, the game save is there, old generation removed');

  assert.deepEqual(appErrors(errors), [], appErrors(errors).join('\n'));
  await context.close();

  step('real app: cold offline relaunch (browser closed, server stopped, restarted offline)');
  await coldOfflineRelaunch(tmp, async (p) => {
    await p.waitForFunction(() => !!window.__brickle, null, { timeout: 20000 });
    const m = await playOneMove(p);
    ok(`cold start offline: game booted, placed a piece (${m.how}), score ${m.score}`);
  });
  return join(site, 'offline.png');
}

/* ------------------------------------------------------------------------- assembled site */

async function siteSuite(browser, { tmp, site, app }) {
  step('assembled site: only public files are served');
  const listing = [];
  async function walk(d, pre = '') {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (e.isDirectory()) await walk(join(d, e.name), `${pre}${e.name}/`);
      else listing.push(pre + e.name);
    }
  }
  await walk(app);
  const top = [...new Set(listing.map((p) => p.split('/')[0]))].sort();
  ok(`top level: ${top.join(' ')}`);
  for (const t of top) assert.ok(['.nojekyll', 'css', 'fonts', 'icons', 'index.html', 'js', 'manifest.webmanifest', 'sw.js'].includes(t), t);
  for (const p of ['dev/ui.html', 'tests/pwa/e2e.mjs', 'tools/deploy.mjs', 'docs/ARCHITECTURE.md', 'package.json', '.env']) {
    const status = await fetch(BASE + p).then((r) => r.status);
    assert.equal(status, 404, p);
  }
  ok('dev/, tests/, tools/, docs/, package.json, .env → 404');

  const context = await browser.newContext({ ...MOBILE, isMobile: IS_CHROMIUM });
  const page = await context.newPage();
  const { errors, failed } = watchPage(page);
  step('assembled site: first visit installs every file of the precache list');
  await page.goto(BASE + '?sw=1');
  await page.waitForFunction(() => !!window.__brickle, null, { timeout: 20000 });
  await waitControlled(page);
  await waitGeneration(page);
  const { listed, cached } = await page.evaluate(async () => {
    const marker = await (await caches.match('__brickle-sw/generation.json')).json();
    const name = (await caches.keys()).find((n) => /-app-/.test(n));
    const keys = (await (await caches.open(name)).keys()).map((r) => r.url);
    return { listed: Object.keys(marker.files), cached: keys };
  });
  for (const p of listed) assert.ok(cached.includes(BASE + p), p);
  ok(`${listed.length} files precached`);

  step('assembled site: offline reload plays');
  await goOffline(context);
  failed.length = 0;
  await page.reload();
  await page.waitForFunction(() => !!window.__brickle, null, { timeout: 20000 });
  const move = await playOneMove(page);
  assert.deepEqual(failed.filter((f) => f.startsWith(BASE)), []);
  ok(`offline: placed a piece (${move.how}), score ${move.score}`);
  await page.screenshot({ path: join(site, 'offline.png') });
  await goOnline(context);
  assert.deepEqual(appErrors(errors), [], appErrors(errors).join('\n'));
  await context.close();

  step('assembled site: cold offline relaunch (browser closed, server stopped, restarted offline)');
  await coldOfflineRelaunch(tmp, async (p) => {
    await p.waitForFunction(() => !!window.__brickle, null, { timeout: 20000 });
    const m = await playOneMove(p);
    ok(`cold start offline: game booted, placed a piece (${m.how}), score ${m.score}`);
  });
  return join(site, 'offline.png');
}

/* ------------------------------------------------------------------------------------ main */

async function main() {
  const ctx = await setupSite();
  let browser;
  try {
    await startServer(ctx.site);
    browser = await browserType.launch();
    console.log(`browser: ${ENGINE} ${browser.version()}`);
    let shot = null;
    if (SITE) shot = await siteSuite(browser, ctx);
    else if (REAL) shot = await realSuite(browser, ctx);
    else await fixtureSuite(browser, ctx);
    const i = process.argv.indexOf('--shot');
    if (shot && i > 0 && process.argv[i + 1]) {
      await cp(shot, resolve(process.argv[i + 1]));
      console.log(`\nscreenshot of the offline run: ${resolve(process.argv[i + 1])}`);
    }
    console.log(`\nPASS — ${results.length} steps (${ENGINE}${SITE ? ', assembled site' : REAL ? ', real game' : ', fixture'})`);
  } catch (err) {
    console.error('\nFAIL:', err);
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close();
    await stopServer();
    await rm(ctx.tmp, { recursive: true, force: true });
  }
}

main().finally(() => setTimeout(() => process.exit(process.exitCode ?? 0), 500).unref());
