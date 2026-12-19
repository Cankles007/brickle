#!/usr/bin/env node
// Real-browser durability checks for js/meta (not part of `npm test`; needs Playwright browsers).
// Usage: node tests/meta/browser.pw.mjs [chromium,webkit,firefox]
// Starts tools/serve.mjs on the meta port (4315) and stops it at the end.
import { chromium, webkit, firefox } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const PORT = 4315;
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const URL_ = `http://127.0.0.1:${PORT}/dev/meta.html`;
// Only Chromium is guaranteed to be installed for this project; others are tried if requested.
const which = (process.argv[2] || 'chromium').split(',');
const engines = { chromium, webkit, firefox };
const results = [];

const server = spawn(process.execPath, ['tools/serve.mjs', String(PORT)], { cwd: ROOT, stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await sleep(400);

async function open(ctx) {
  const page = ctx.pages()[0] || (await ctx.newPage());
  page.on('pageerror', (e) => console.error('  pageerror:', e.message));
  await page.goto(URL_);
  await page.waitForFunction(() => window.__metaReady === true);
  return page;
}
const status = (page) => page.evaluate(() => window.__meta.storage.status());
const snapshot = (page) => page.evaluate(() => {
  const m = window.__meta;
  return {
    theme: m.settings.get().theme,
    save: m.saves.load('classic'),
    best: m.records.bestFor('classic'),
    unlocked: m.achievements.all().filter((a) => a.unlocked).map((a) => a.id).sort(),
  };
});
// score-1k/5k unlock retroactively from the recorded best on the next load.
const EXPECT = { theme: 'night', save: { game: { v: 1, score: 4321, turn: 77 } }, best: 9876,
  unlocked: ['first-clear', 'first-combo', 'hat-trick', 'score-1k', 'score-5k'] };
// What the live version (stars, Swap, Hint) left on a phone; see fixtures/make-v1-player.mjs.
const OLD_PHONE = JSON.parse(readFileSync(new URL('./fixtures/v1-player.json', import.meta.url), 'utf8'));

async function step(name, fn) {
  try {
    await fn();
    results.push(['ok', name]);
    console.log('  ✔', name);
  } catch (err) {
    results.push(['FAIL', name]);
    console.log('  ✖', name, '\n   ', err.actual !== undefined ? 'actual: ' + JSON.stringify(err.actual) : String(err.message).split('\n').slice(0, 6).join('\n    '));
  }
}

for (const name of which) {
  const engine = engines[name];
  console.log(`\n${name}`);
  const dir = mkdtempSync(join(tmpdir(), `brickle-meta-${name}-`));
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  let ctx = await engine.launchPersistentContext(dir, { headless: true });
  let page = await open(ctx);

  await step('fresh start: both stores available, persist() requested', async () => {
    const s = await status(page);
    assert.equal(s.local, 'ok');
    assert.equal(s.idb, 'ok');
    console.log('    persisted =', s.persisted);
  });

  await step('write data, reload page → data still there', async () => {
    await page.evaluate(async () => {
      const m = window.__meta;
      m.settings.set('theme', 'night');
      m.saves.save('classic', { game: { v: 1, score: 4321, turn: 77 } });
      m.records.recordGame({ mode: 'classic', score: 9876, stats: {} });
      m.achievements.handleEvents([{ type: 'cleared', lines: 3, combo: 2 }], { mode: 'classic' });
      await m.saves.flush();
    });
    await page.reload();
    await page.waitForFunction(() => window.__metaReady === true);
    assert.deepEqual(await snapshot(page), EXPECT);
    assert.deepEqual((await status(page)).repaired, []);
  });

  await step('close the whole browser, relaunch with the same profile → data still there', async () => {
    await ctx.close();
    ctx = await engine.launchPersistentContext(dir, { headless: true });
    page = await open(ctx);
    assert.deepEqual(await snapshot(page), EXPECT);
  });

  await step('localStorage wiped → restored from IndexedDB, localStorage repaired', async () => {
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await page.waitForFunction(() => window.__metaReady === true);
    assert.deepEqual(await snapshot(page), EXPECT);
    const s = await status(page);
    assert.ok(s.recovered.some((r) => r.endsWith('<-idb')), JSON.stringify(s.recovered));
    assert.ok(await page.evaluate(() => !!localStorage.getItem('brickle:records') && !!localStorage.getItem('brickle:save:classic')));
  });

  await step('IndexedDB deleted → restored from localStorage, IndexedDB repaired', async () => {
    const deleted = await page.evaluate(() => new Promise((res) => {
      const r = indexedDB.deleteDatabase('brickle'); // our open connection closes on versionchange
      r.onsuccess = () => res('deleted'); r.onerror = () => res('error'); r.onblocked = () => res('blocked');
    }));
    assert.equal(deleted, 'deleted');
    await page.reload();
    await page.waitForFunction(() => window.__metaReady === true);
    assert.deepEqual(await snapshot(page), EXPECT);
    await page.evaluate(() => window.__meta.saves.flush());
    const keys = await page.evaluate(() => new Promise((res) => {
      const r = indexedDB.open('brickle');
      r.onsuccess = () => {
        const tx = r.result.transaction('kv', 'readonly');
        const q = tx.objectStore('kv').getAllKeys();
        q.onsuccess = () => { res(q.result); r.result.close(); };
      };
      r.onerror = () => res(null);
    }));
    for (const k of ['brickle:records', 'brickle:save:classic', 'brickle:settings', 'brickle:achievements']) {
      assert.ok(keys && keys.includes(k), `${k} back in IndexedDB (${keys})`);
    }
  });

  await step('IndexedDB deleted while the page is open → next writes recreate it', async () => {
    await page.evaluate(() => new Promise((res) => { const r = indexedDB.deleteDatabase('brickle'); r.onsuccess = r.onerror = r.onblocked = res; }));
    await page.evaluate(async () => {
      window.__meta.saves.save('classic', { game: { v: 1, score: 4321, turn: 77 } });
      await window.__meta.saves.flush();
      await new Promise((r) => setTimeout(r, 50));
      await window.__meta.saves.flush();
    });
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await page.waitForFunction(() => window.__metaReady === true);
    await page.evaluate(() => window.__meta.saves.flush());
    assert.deepEqual(await snapshot(page), EXPECT, 'all keys were re-mirrored, not only the one written');
  });

  await step('corrupt localStorage values (truncated / garbage) → no crash, data recovered', async () => {
    await page.evaluate(() => {
      localStorage.setItem('brickle:records', localStorage.getItem('brickle:records').slice(0, 30));
      localStorage.setItem('brickle:settings', '💥 not json');
      localStorage.setItem('brickle:save:classic', '{"v":1,"r":999999,"t":1,"h":"00000000","d":{"game":"evil"}}');
    });
    await page.reload();
    await page.waitForFunction(() => window.__metaReady === true);
    const snap = await snapshot(page);
    assert.equal(snap.best, EXPECT.best);
    assert.deepEqual(snap.save, EXPECT.save);
  });

  await step('two windows: storage event notifies saves.subscribe; a stale window cannot clobber', async () => {
    const pageB = await ctx.newPage();
    pageB.on('pageerror', (e) => console.error('  pageerror (B):', e.message));
    await pageB.goto(URL_);
    await pageB.waitForFunction(() => window.__metaReady === true);
    await pageB.evaluate(() => {
      window.__heard = [];
      window.__meta.saves.subscribe((mode) => window.__heard.push([mode, window.__meta.saves.load(mode)?.game?.turn ?? null]));
    });
    await page.evaluate(() => window.__meta.saves.save('classic', { game: { v: 1, score: 1, turn: 101 } }));
    await pageB.waitForFunction(() => window.__heard.length > 0, null, { timeout: 3000 });
    assert.deepEqual(await pageB.evaluate(() => window.__heard), [['classic', 101]], 'real storage event reached B');
    // Make B stale deterministically: another window's newer write lands in localStorage, but B
    // has not processed its storage event yet (a raw setItem from B itself fires no event in B).
    const res = await pageB.evaluate(async () => {
      const { encodeEnvelope } = await import('../js/meta/storage.js');
      const m = window.__meta;
      const env = JSON.parse(localStorage.getItem('brickle:save:classic'));
      const newer = { game: { v: 1, score: 150, turn: 150 } };
      localStorage.setItem('brickle:save:classic', encodeEnvelope(env.v, env.r + 49, Date.now(), JSON.stringify(newer)));
      window.__heard.length = 0;
      m.saves.save('classic', { game: { v: 1, score: 2, turn: 102 } }); // one move in the stale game
      await new Promise((r) => setTimeout(r, 0));
      return {
        stored: JSON.parse(localStorage.getItem('brickle:save:classic')).d.game.turn,
        mine: m.saves.load('classic').game.turn,
        parked: JSON.parse(localStorage.getItem('brickle:save:classic.conflict')).d.game.turn,
        heard: window.__heard,
      };
    });
    assert.deepEqual(res, { stored: 150, mine: 150, parked: 102, heard: [['classic', 150]] }, 'B adopted the newer game instead of overwriting it');
    // Leave the shared state as the rest of the checks expect it.
    await page.evaluate(async () => {
      window.__meta.saves.save('classic', { game: { v: 1, score: 4321, turn: 77 } });
      await window.__meta.saves.flush();
    });
    await pageB.close();
  });

  await step('saves.save cost per call (one localStorage write + one read-back)', async () => {
    const us = await page.evaluate(() => {
      const m = window.__meta;
      const game = { v: 2, mode: 'classic', seed: 1, score: 0, turn: 0, board: { size: 8, cells: new Array(64).fill(1) },
        tray: [{ uid: 1, shapeId: 'L3', hue: 2, cells: [[0, 0], [1, 0], [1, 1]] }, null, null], stats: { placed: 0 } };
      const N = 2000;
      const t0 = performance.now();
      for (let i = 0; i < N; i++) m.saves.save('daily', { game: { ...game, turn: i }, savedAt: i });
      const per = ((performance.now() - t0) * 1000) / N;
      m.saves.clear('daily');
      return per;
    });
    console.log(`    saves.save ≈ ${us.toFixed(1)} µs/call`);
    assert.ok(us < 500, `${us} µs`);
  });

  await step('backup: export → import into a fresh profile via the page UI', async () => {
    await page.click('#export');
    const code = await page.inputValue('#code');
    assert.match(code, /^BRK1[0-9A-Z]+$/);
    const dir2 = mkdtempSync(join(tmpdir(), `brickle-meta-${name}-b-`));
    const ctx2 = await engine.launchPersistentContext(dir2, { headless: true });
    process.on('exit', () => rmSync(dir2, { recursive: true, force: true }));
    const p2 = await open(ctx2);
    await p2.fill('#code', `Here's my code:\n"${code.match(/.{1,40}/g).join('\n')}"`);
    await p2.click('#import');
    assert.equal(await p2.textContent('#importResult'), '{"ok":true}');
    await p2.reload();
    await p2.waitForFunction(() => window.__metaReady === true);
    assert.deepEqual(await snapshot(p2), EXPECT);
    await ctx2.close();
    rmSync(dir2, { recursive: true, force: true });
  });

  await step('a phone with data from the live version (stars, Swap, Hint) loads it all, nothing parked', async () => {
    const dir3 = mkdtempSync(join(tmpdir(), `brickle-meta-${name}-old-`));
    process.on('exit', () => rmSync(dir3, { recursive: true, force: true }));
    const ctx3 = await engine.launchPersistentContext(dir3, { headless: true });
    const p3 = await open(ctx3);
    await p3.evaluate((old) => new Promise((res, rej) => {
      const del = indexedDB.deleteDatabase('brickle');
      del.onerror = del.onblocked = () => rej(new Error('could not reset IndexedDB'));
      del.onsuccess = () => {
        localStorage.clear();
        for (const [k, v] of Object.entries(old.localStorage)) localStorage.setItem(k, v);
        const r = indexedDB.open('brickle', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('kv');
        r.onerror = () => rej(r.error);
        r.onsuccess = () => {
          const tx = r.result.transaction('kv', 'readwrite');
          for (const [k, v] of Object.entries(old.indexedDB)) tx.objectStore('kv').put(v, k);
          tx.oncomplete = () => { r.result.close(); res(); };
          tx.onerror = () => rej(tx.error);
        };
      };
    }), OLD_PHONE);
    await p3.reload();
    await p3.waitForFunction(() => window.__metaReady === true);
    const got = await p3.evaluate(() => {
      const m = window.__meta;
      return {
        settings: m.settings.get(),
        records: m.records.get(),
        save: m.saves.load('classic'),
        ids: m.achievements.all().map((a) => a.id),
        unlocked: m.achievements.all().filter((a) => a.unlocked).map((a) => a.id),
        parked: m.storage.status().parked,
      };
    });
    const removed = OLD_PHONE.expect.unlocked.filter((id) => !got.ids.includes(id));
    assert.equal(removed.length, 7, `removed trophies not shown: ${removed}`);
    assert.deepEqual(got.unlocked.sort(), OLD_PHONE.expect.unlocked.filter((id) => !removed.includes(id)).sort());
    assert.deepEqual(got.settings, OLD_PHONE.expect.settings);
    assert.deepEqual(got.records.classic, OLD_PHONE.expect.records.classic);
    assert.deepEqual(got.records.daily, OLD_PHONE.expect.records.daily);
    assert.deepEqual(got.save, OLD_PHONE.expect.save);
    assert.deepEqual(got.parked, []);
    await ctx3.close();
    rmSync(dir3, { recursive: true, force: true });
  });

  await ctx.close();

  await step('localStorage and IndexedDB both blocked → works in memory', async () => {
    const b = await engine.launch({ headless: true });
    const c = await b.newContext();
    await c.addInitScript(() => {
      const deny = () => { throw new DOMException('denied', 'SecurityError'); };
      Object.defineProperty(window, 'localStorage', { get: deny, configurable: true });
      Object.defineProperty(window, 'indexedDB', { get: deny, configurable: true });
    });
    const p = await c.newPage();
    const errors = [];
    p.on('pageerror', (e) => errors.push(e.message));
    await p.goto(URL_);
    await p.waitForFunction(() => window.__metaReady === true, null, { timeout: 5000 });
    const s = await status(p);
    assert.equal(s.local, 'unavailable');
    assert.equal(s.idb, 'unavailable');
    const snap = await p.evaluate(async () => {
      const m = window.__meta;
      m.settings.set('music', true);
      m.saves.save('daily', { game: { score: 5 } });
      const r = m.records.recordGame({ mode: 'classic', score: 70 });
      await m.saves.flush();
      return { v: m.settings.get().music, s: m.saves.load('daily'), r, code: m.backup.exportCode().slice(0, 4) };
    });
    assert.deepEqual(snap, { v: true, s: { game: { score: 5 } }, r: { isBest: false, previousBest: 0, best: 70, first: true }, code: 'BRK1' });
    assert.deepEqual(errors, []);
    await b.close();
  });

  await step('sandboxed iframe (opaque origin, storage throws) → works in memory', async () => {
    const b = await engine.launch({ headless: true });
    const p = await b.newPage();
    // An opaque-origin frame may only load module scripts with CORS; the dev server sends none,
    // so add the header here (a static host would be configured to, or the app would not run).
    await p.route(`http://127.0.0.1:${PORT}/**`, async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, headers: { ...res.headers(), 'access-control-allow-origin': '*' } });
    });
    await p.setContent(`<iframe id="f" sandbox="allow-scripts" src="${URL_}" style="width:400px;height:600px"></iframe>`);
    const frame = await (await p.waitForSelector('#f')).contentFrame();
    await frame.waitForFunction(() => window.__metaReady === true, null, { timeout: 8000 });
    const s = await frame.evaluate(() => window.__meta.storage.status());
    console.log('    iframe status:', JSON.stringify({ local: s.local, idb: s.idb }));
    assert.equal(s.local, 'unavailable');
    const r = await frame.evaluate(() => {
      window.__meta.saves.save('classic', { game: { score: 1 } });
      return window.__meta.saves.load('classic');
    });
    assert.deepEqual(r, { game: { score: 1 } });
    await b.close();
  });

  if (name === 'chromium') {
    // Hard kill (SIGKILL) of the browser process right after a write, then relaunch.
    for (const variant of ['immediate', 'after-400ms', 'after-flush']) {
      await step(`SIGKILL right after a save (${variant}) → what survives`, async () => {
        const kdir = mkdtempSync(join(tmpdir(), 'brickle-meta-kill-'));
        process.on('exit', () => rmSync(kdir, { recursive: true, force: true }));
        const run = async (fn) => {
          const port = 9300 + Math.floor(Math.random() * 500);
          const proc = spawn(chromium.executablePath(), [
            '--headless=new', '--no-sandbox', `--user-data-dir=${kdir}`, `--remote-debugging-port=${port}`, '--no-first-run', 'about:blank',
          ], { stdio: 'ignore' });
          let b;
          for (let i = 0; i < 50 && !b; i++) {
            await sleep(100);
            b = await chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null);
          }
          const p = b.contexts()[0].pages()[0] || (await b.contexts()[0].newPage());
          await p.goto(URL_);
          await p.waitForFunction(() => window.__metaReady === true);
          const out = await fn(p);
          proc.kill('SIGKILL');
          await new Promise((r) => proc.once('exit', r));
          return out;
        };
        await run(async (p) => {
          await p.evaluate(async (v) => {
            const m = window.__meta;
            m.records.recordGame({ mode: 'classic', score: 5555 });
            m.saves.save('classic', { game: { score: 42, turn: 9 } });
            if (v === 'after-flush') await m.saves.flush();
            if (v === 'after-400ms') await new Promise((r) => setTimeout(r, 400));
          }, variant);
        });
        const got = await run((p) => p.evaluate(() => ({
          best: window.__meta.records.bestFor('classic'),
          save: window.__meta.saves.load('classic'),
          recovered: window.__meta.storage.status().recovered,
        })));
        rmSync(kdir, { recursive: true, force: true });
        console.log('    survived:', JSON.stringify(got));
        if (variant !== 'immediate') {
          assert.equal(got.best, 5555);
          assert.deepEqual(got.save, { game: { score: 42, turn: 9 } });
        }
      });
    }
  }
  rmSync(dir, { recursive: true, force: true });
}

server.kill();
const failed = results.filter((r) => r[0] === 'FAIL');
console.log(`\n${results.length - failed.length}/${results.length} browser checks passed`);
process.exit(failed.length ? 1 : 0);
