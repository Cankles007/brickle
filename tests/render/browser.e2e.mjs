// Browser end-to-end checks for the renderer on dev/render.html (real core + real renderer).
// Run: node tests/render/browser.e2e.mjs                  (Chromium)
//      BROWSER=webkit node tests/render/browser.e2e.mjs   (WebKit ≈ iPhone Safari)
// Not part of `npm test` (needs a browser + a port). Starts and stops its own server on 4311.
//
// The core check: the renderer draws incrementally (cached layers + dirty rectangles). At many
// moments mid-animation, the pixels it left on the canvas must equal a from-scratch full repaint of
// the same instant (`debugFullRedraw()`), i.e. nothing stale, missing or double-drawn.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as playwright from 'playwright';

const PORT = 4311;
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const BROWSER = process.env.BROWSER === 'webkit' ? 'webkit' : 'chromium';
const BASE = `http://127.0.0.1:${PORT}/dev/render.html?bare`;

let server;
let browser;

before(async () => {
  server = spawn(process.execPath, ['tools/serve.mjs', String(PORT)], { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (d) => String(d).includes('http://') && resolve());
    server.on('exit', (code) => reject(new Error(`server exited ${code}`)));
  });
  browser = await playwright[BROWSER].launch();
});

after(async () => {
  if (browser) await browser.close();
  if (server) server.kill();
});

async function open(query = '', { width = 390, height = 844, dpr = 3 } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: dpr });
  const page = await ctx.newPage();
  // No external requests (the harness links a web font; tests run on the fallback font).
  await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => r.abort());
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && !/net::|Failed to load resource/.test(m.text()) && errors.push(m.text()));
  await page.goto(`${BASE}${query ? '&' + query : ''}`);
  await page.waitForFunction(() => window.H && window.H.renderer);
  await frames(page, 2);
  return { ctx, page, errors };
}

const frames = (page, n = 2) => page.evaluate((n) => new Promise((res) => {
  let k = 0;
  const f = () => (++k >= n ? res() : requestAnimationFrame(f));
  requestAnimationFrame(f);
}), n);

const info = (page) => page.evaluate(() => H.renderer.getDebugInfo());

/**
 * Compare what incremental drawing left on the canvas with a full repaint of the same instant.
 * n: pixels differing by more than ±2 on any channel (exact check, used once things settle).
 * solid: pixels where the whole 3×3 neighbourhood differs by more than 24 — a stale, missing or
 * double-drawn object (a tile, a particle, a glyph) always produces these. Mid-animation, Skia may
 * antialias an edge that crosses a dirty-rectangle seam slightly differently from an unclipped
 * draw (1-px fringes on strokes, sparkles); those never form solid blocks, so mid-animation the
 * check is solid === 0 and after settling it is n === 0.
 */
async function redrawDiff(page) {
  return page.evaluate(() => {
    const c = document.getElementById('stage');
    const g = c.getContext('2d');
    const W = c.width;
    const Hh = c.height;
    const a = g.getImageData(0, 0, W, Hh).data;
    H.renderer.debugFullRedraw();
    const b = g.getImageData(0, 0, W, Hh).data;
    const big = new Uint8Array(W * Hh);
    let n = 0;
    let first = -1;
    for (let i = 0, p = 0; i < a.length; i += 4, p++) {
      const m = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]),
        Math.abs(a[i + 3] - b[i + 3]));
      if (m > 2) {
        if (first < 0) first = p;
        n++;
      }
      if (m > 24) big[p] = 1;
    }
    let solid = 0;
    let firstSolid = -1;
    if (n) {
      for (let y = 1; y < Hh - 1; y++) {
        for (let x = 1; x < W - 1; x++) {
          const p = y * W + x;
          if (!big[p]) continue;
          if (big[p - 1] & big[p + 1] & big[p - W] & big[p + W] & big[p - W - 1] & big[p - W + 1] & big[p + W - 1] & big[p + W + 1]) {
            if (firstSolid < 0) firstSolid = p;
            solid++;
          }
        }
      }
    }
    const xy = (p) => (p < 0 ? null : [p % W, Math.floor(p / W)]);
    return { n, solid, at: xy(first), solidAt: xy(firstSolid) };
  });
}

async function waitIdle(page, ms = 5000) {
  // A state change made outside a frame is only drawn by the next frame: let one run first.
  await frames(page, 2);
  await page.waitForFunction(() => {
    const d = H.renderer.getDebugInfo();
    return d.animating === 0 && d.cellFx === 0 && d.slotAnims === 0 && d.particles === 0 && d.texts === 0 && d.flyers === 0;
  }, null, { timeout: ms });
}

// Scenarios in dev/render.html and moments (ms after start) to compare at.
const SCENARIOS = ['place', 'clear1', 'clear2', 'clear3', 'clear4', 'combo', 'cross', 'allclear', 'deal', 'swap',
  'stuck', 'gameover', 'dragValid', 'dragInvalid', 'cancel', 'hint', 'swapMode', 'bigTray'];
const MOMENTS = [0, 17, 45, 90, 160, 260, 420, 700, 1100];

for (const [label, query] of [['default DPR cap', ''], ['DPR 3', 'dpr=3'], ['insets 112/76', 'insets=112,76']]) {
  describe(`incremental = full repaint (${label})`, () => {
    let h;
    before(async () => {
      h = await open(query);
    });
    after(async () => {
      assert.deepEqual(h.errors, [], 'no page errors');
      await h.ctx.close();
    });

    for (const name of SCENARIOS) {
      test(name, async () => {
        await h.page.evaluate((n) => { H.SCEN.fresh(); H.SCEN[n](); }, name);
        const t0 = Date.now();
        for (const ms of MOMENTS) {
          const wait = ms - (Date.now() - t0);
          if (wait > 0) await h.page.waitForTimeout(wait);
          else await frames(h.page, 1);
          const d = await redrawDiff(h.page);
          assert.equal(d.solid, 0, `${name} @${ms}ms: ${d.solid} px stale/missing, first at ${JSON.stringify(d.solidAt)}`);
        }
        if (!['hint', 'swapMode', 'stuck', 'dragValid', 'dragInvalid'].includes(name)) {
          await waitIdle(h.page);
          await frames(h.page, 1);
          const d = await redrawDiff(h.page);
          assert.equal(d.n, 0, `${name} settled: ${d.n} px differ, first at ${JSON.stringify(d.at)}`);
        }
      });
    }

    test('a moving drag over the board, then release (place) and settle', async () => {
      await h.page.evaluate(() => H.SCEN.mixed());
      for (let k = 0; k < 24; k++) {
        await h.page.evaluate((k) => {
          const L = H.renderer.getLayout();
          const p = H.game.state.tray[2];
          const x = L.board.x + (k % 12) * 0.37 * L.board.cell;
          const y = L.board.y + (2 + Math.sin(k) * 1.5) * L.board.cell;
          const col = Math.round((x - L.board.x) / L.board.cell);
          const row = Math.round((y - L.board.y) / L.board.cell);
          const ok = H.game.canPlace(2, row, col);
          H.renderer.setDrag({ trayIndex: 2, piece: p, x, y, row: ok ? row : null, col: ok ? col : null, valid: ok, source: 'pointer', ax: 0.5, ay: 0.5 });
        }, k);
        await frames(h.page, 1);
        if (k % 4 === 0) assert.equal((await redrawDiff(h.page)).solid, 0, `drag step ${k}`);
      }
      await h.page.evaluate(() => {
        const L = H.renderer.getLayout();
        const p = H.game.state.tray[2];
        H.renderer.setDrag({ trayIndex: 2, piece: p, x: L.board.x, y: L.board.y, row: 0, col: 0, valid: true, source: 'pointer' });
        H.renderer.setDrag(null);
        H.renderer.handleEvents(H.game.place(2, 0, 0));
      });
      for (const ms of [0, 30, 120]) {
        // The state changed outside a frame: compare only once a frame has drawn it.
        if (ms) await h.page.waitForTimeout(ms);
        else await frames(h.page, 1);
        assert.equal((await redrawDiff(h.page)).solid, 0, `after place +${ms}`);
      }
      await waitIdle(h.page);
      assert.equal((await redrawDiff(h.page)).n, 0, 'settled');
    });
  });
}

describe('celebration banners get out of the way', () => {
  let h;
  before(async () => {
    h = await open();
  });
  after(async () => {
    assert.deepEqual(h.errors, [], 'no page errors');
    await h.ctx.close();
  });
  // Banners (text + ms left until gone, measured from the move) right after the move's events.
  const banners = (page) => page.evaluate(() => H.renderer.getDebugInfo().banners);

  for (const rm of [false, true]) {
    test(`every banner is gone well within a second of the move${rm ? ' (reduced motion)' : ''}`, async () => {
      await h.page.evaluate((v) => { H.settings.reducedMotion = v; }, rm);
      for (const name of ['clear2', 'clear4', 'combo', 'comboMax', 'allclear', 'allclearCombo']) {
        const b = await h.page.evaluate((n) => { H.SCEN.fresh(); H.SCEN[n](); return H.renderer.getDebugInfo().banners; }, name);
        assert.ok(b.length > 0, `${name}: has a banner`);
        for (const x of b) assert.ok(x.endsIn <= 900, `${name}: "${x.text}" lasts ${Math.round(x.endsIn)} ms`);
        // Mostly see-through again by ~600 ms: what is left is a fading tail.
        for (const x of b) assert.ok(x.solidUntil <= 620, `${name}: "${x.text}" fully opaque until ${Math.round(x.solidUntil)} ms`);
      }
      await h.page.evaluate(() => { H.settings.reducedMotion = false; });
    });
  }

  test('picking up a piece fades the banners out at once', async () => {
    await h.page.evaluate(() => { H.SCEN.fresh(); H.SCEN.allclearCombo(); });
    await h.page.waitForTimeout(250);
    assert.ok((await banners(h.page)).length > 0, 'banners showing');
    const b = await h.page.evaluate(() => {
      const L = H.renderer.getLayout();
      const p = H.game.state.tray.find(Boolean);
      const i = H.game.state.tray.indexOf(p);
      H.renderer.setDrag({ trayIndex: i, piece: p, x: L.board.x, y: L.board.y + L.board.size, row: null, col: null, valid: false, source: 'pointer' });
      return H.renderer.getDebugInfo().banners;
    });
    for (const x of b) assert.ok(x.endsIn <= 200, `"${x.text}" still ${Math.round(x.endsIn)} ms after pickup`);
    await frames(h.page, 3);
    assert.equal((await redrawDiff(h.page)).solid, 0, 'fading banners redraw cleanly');
    await h.page.evaluate(() => H.renderer.cancelDrag());
  });

  test('the combo banner shows the capped multiplier, with a max flourish at the cap', async () => {
    const at = async (name) => (await h.page.evaluate((n) => { H.SCEN.fresh(); H.SCEN[n](); return H.renderer.getDebugInfo().banners; }, name)).map((x) => x.text);
    const combo = await at('combo'); // streak 5 → 6
    assert.ok(combo.includes('Combo ×6'), JSON.stringify(combo));
    const max = await at('comboMax'); // streak 13 → 14, multiplier capped at 10
    const line = max.find((t) => /Combo/i.test(t));
    assert.ok(line && line.includes('×10') && !line.includes('14') && /max/i.test(line), JSON.stringify(max));
    const pts = await h.page.evaluate(() => H.game.state.score);
    assert.ok(pts > 0);
  });
});

describe('lifecycle and robustness', () => {
  let h;
  before(async () => {
    h = await open();
  });
  after(async () => {
    assert.deepEqual(h.errors, [], 'no page errors');
    await h.ctx.close();
  });

  test('idle: no frames scheduled, frame counter frozen', async () => {
    await h.page.evaluate(() => H.SCEN.mixed());
    await waitIdle(h.page);
    await h.page.waitForTimeout(100);
    const a = await info(h.page);
    await h.page.waitForTimeout(600);
    const b = await info(h.page);
    assert.equal(b.scheduled, false);
    assert.equal(b.frames, a.frames, 'no frames while idle');
  });

  test('decorations (hint, swap mode) loop at a reduced rate and stop when hidden', async () => {
    for (const name of ['hint', 'swapMode']) {
      await h.page.evaluate((n) => H.SCEN[n](), name);
      await h.page.waitForTimeout(300);
      const a = await info(h.page);
      await h.page.waitForTimeout(1000);
      const b = await info(h.page);
      const fps = b.frames - a.frames;
      assert.ok(fps >= 15 && fps <= 45, `${name}: ${fps} frames/s (≈30 expected)`);
      const hidden = await h.page.evaluate(async () => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
        const f0 = H.renderer.getDebugInfo().frames;
        await new Promise((r) => setTimeout(r, 500));
        const f1 = H.renderer.getDebugInfo().frames;
        delete document.hidden;
        delete document.visibilityState;
        document.dispatchEvent(new Event('visibilitychange'));
        return f1 - f0;
      });
      assert.equal(hidden, 0, `${name}: no frames while hidden`);
      await frames(h.page, 3);
      assert.equal((await redrawDiff(h.page)).solid, 0, `${name}: correct after becoming visible`);
    }
    await h.page.evaluate(() => H.SCEN.mixed());
  });

  test('resize (rotation) mid-drag and mid-clear → clean state', async () => {
    await h.page.evaluate(() => H.SCEN.clear4());
    await h.page.waitForTimeout(60);
    await h.page.evaluate(() => {
      const L = H.renderer.getLayout();
      const p = H.game.state.tray[0];
      H.renderer.setDrag({ trayIndex: 0, piece: p, x: L.board.x + 20, y: L.board.y + 30, row: null, col: null, valid: false, source: 'pointer' });
    });
    await h.page.setViewportSize({ width: 844, height: 390 });
    await frames(h.page, 3);
    assert.equal((await redrawDiff(h.page)).solid, 0, 'landscape mid-animation');
    await h.page.evaluate(() => H.renderer.cancelDrag());
    await h.page.setViewportSize({ width: 390, height: 844 });
    await frames(h.page, 2);
    assert.equal((await redrawDiff(h.page)).solid, 0, 'portrait again');
    await waitIdle(h.page);
    const d = await info(h.page);
    assert.equal(d.dragOn, false);
    assert.equal((await redrawDiff(h.page)).n, 0, 'settled');
    const L = await h.page.evaluate(() => H.renderer.getLayout());
    assert.equal(L.width, 390);
  });

  test('reset() mid-animation drops everything', async () => {
    for (const name of ['clear4', 'allclear', 'gameover', 'deal', 'swap']) {
      await h.page.evaluate((n) => H.SCEN[n](), name);
      await h.page.waitForTimeout(90);
      await h.page.evaluate(() => H.SCEN.fresh());
      await frames(h.page, 2);
      const d = await info(h.page);
      assert.equal(d.cellFx + d.slotAnims + d.particles + d.texts + d.flyers, 0, `${name}: nothing left after reset`);
      assert.equal((await redrawDiff(h.page)).n, 0, `${name}: pixels after reset`);
    }
  });

  test('context loss and restore → full rebuild, same pixels', async () => {
    await h.page.evaluate(() => H.SCEN.mixed());
    await waitIdle(h.page);
    const before = await h.page.evaluate(() => document.getElementById('stage').toDataURL());
    const prevented = await h.page.evaluate(() => {
      const c = document.getElementById('stage');
      const e = new Event('contextlost', { cancelable: true });
      c.dispatchEvent(e);
      // While lost, events and state changes must not throw.
      H.SCEN.clear1();
      c.getContext('2d').clearRect(0, 0, c.width, c.height); // what a real loss leaves behind
      return e.defaultPrevented;
    });
    assert.equal(prevented, true, 'asks the browser for a restore');
    await frames(h.page, 2);
    await h.page.evaluate(() => {
      H.SCEN.mixed();
      document.getElementById('stage').dispatchEvent(new Event('contextrestored'));
    });
    await waitIdle(h.page);
    await frames(h.page, 2);
    const after = await h.page.evaluate(() => document.getElementById('stage').toDataURL());
    if (after !== before) {
      const d = await h.page.evaluate(async (urls) => {
        const load = (u) => new Promise((r) => { const i = new Image(); i.onload = () => r(i); i.src = u; });
        const [a, b] = await Promise.all(urls.map(load));
        const c = document.createElement('canvas');
        c.width = a.width; c.height = a.height;
        const g = c.getContext('2d');
        g.drawImage(a, 0, 0); const A = g.getImageData(0, 0, c.width, c.height).data;
        g.clearRect(0, 0, c.width, c.height); g.drawImage(b, 0, 0); const B = g.getImageData(0, 0, c.width, c.height).data;
        let n = 0; let first = -1;
        for (let i = 0; i < A.length; i += 4) if (Math.abs(A[i] - B[i]) > 2 || Math.abs(A[i + 1] - B[i + 1]) > 2 || Math.abs(A[i + 2] - B[i + 2]) > 2 || Math.abs(A[i + 3] - B[i + 3]) > 2) { n++; if (first < 0) first = i / 4; }
        return { n, at: first < 0 ? null : [first % c.width, Math.floor(first / c.width)] };
      }, [before, after]);
      assert.equal(d.n, 0, `restored canvas differs: ${JSON.stringify(d)}`);
    }
  });

  test('DPR change (moving to another screen) re-renders at the new resolution', async () => {
    if (BROWSER !== 'chromium') return; // needs CDP device-metrics emulation
    // Own page: CDP metric overrides outlive the test otherwise.
    const own = await open('dpr=3');
    try {
      const cdp = await own.ctx.newCDPSession(own.page);
      await own.page.evaluate(() => H.SCEN.mixed());
      await frames(own.page, 2);
      const css = await own.page.evaluate(() => { const r = document.getElementById('stage').getBoundingClientRect(); return [r.width, r.height]; });
      const near = (got, k) => got.every((v, i) => Math.abs(v - css[i] * k) <= 1);
      assert.ok(near((await info(own.page)).backing, 3), 'backing at DPR 3');
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: false });
      await own.page.waitForFunction(() => H.renderer.getDebugInfo().dpr === 2, null, { timeout: 3000 });
      await frames(own.page, 2);
      assert.ok(near((await info(own.page)).backing, 2), 'backing at DPR 2');
      assert.equal((await redrawDiff(own.page)).n, 0);
      assert.deepEqual(own.errors, []);
    } finally {
      await own.ctx.close();
    }
  });

  test('default resolution cap is 2; setMaxDpr pins, null restores', async () => {
    const r = await h.page.evaluate(async () => {
      const out = [];
      const f = () => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
      out.push(H.renderer.getDebugInfo());
      H.renderer.setMaxDpr(3);
      await f();
      out.push(H.renderer.getDebugInfo());
      H.renderer.setMaxDpr('auto');
      await f();
      out.push(H.renderer.getDebugInfo());
      H.renderer.setMaxDpr(null);
      await f();
      out.push(H.renderer.getDebugInfo());
      return out.map((d) => [d.dpr, d.governed, d.backing[0]]);
    });
    if (BROWSER === 'chromium') assert.deepEqual(r, [[2, false, 780], [3, false, 1170], [3, true, 1170], [2, false, 780]]);
  });
});

describe('insets and the star target', () => {
  let h;
  before(async () => {
    h = await open('insets=112,76');
  });
  after(async () => {
    assert.deepEqual(h.errors, [], 'no page errors');
    await h.ctx.close();
  });

  test('layout uses the band between the insets', async () => {
    const L = await h.page.evaluate(() => H.renderer.getLayout());
    assert.deepEqual(L.insets, { top: 112, bottom: 76 });
    assert.ok(L.board.y >= 112);
    assert.ok(Math.abs(L.tray.y + L.tray.height - (L.height - 76)) < 1e-6);
    // setInsets again → re-layout without a resize() call.
    const L2 = await h.page.evaluate(async () => {
      H.renderer.setInsets({ top: 0, bottom: 0 });
      H.renderer.resize();
      return H.renderer.getLayout();
    });
    assert.deepEqual(L2.insets, { top: 0, bottom: 0 });
    assert.ok(Math.abs(L2.tray.y + L2.tray.height - L2.height) < 1e-6);
    await h.page.evaluate(() => { H.renderer.setInsets({ top: 112, bottom: 76 }); H.renderer.resize(); });
  });

  test('stars fly to an in-canvas target, land, and leave nothing behind', async () => {
    const target = { x: 330, y: 60 }; // inside the canvas, in the HUD band
    await h.page.evaluate((t) => { H.renderer.setStarTarget(t.x, t.y); H.SCEN.clear3(); }, target);
    let sawFlyers = false;
    for (const ms of [100, 250, 450, 650]) {
      await h.page.waitForTimeout(ms === 100 ? 100 : 180);
      const d = await info(h.page);
      if (d.flyers > 0) sawFlyers = true;
      assert.equal((await redrawDiff(h.page)).solid, 0, `stars @${ms}`);
    }
    assert.ok(sawFlyers, 'stars were flying');
    await waitIdle(h.page);
    assert.equal((await redrawDiff(h.page)).n, 0, 'settled');
    // Nothing left drawn at the target once settled: the HUD band there is plain background.
    const px = await h.page.evaluate((t) => {
      const c = document.getElementById('stage');
      const k = c.width / c.getBoundingClientRect().width;
      return Array.from(c.getContext('2d').getImageData(Math.round(t.x * k), Math.round(t.y * k), 1, 1).data);
    }, target);
    assert.equal(px[3], 0, `transparent at the target after landing (${px})`);
  });
});
