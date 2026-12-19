#!/usr/bin/env node
// Play-feel benchmark: drives the real core + renderer + input (dev/input.html?bench, canvas covering a
// 390×844 viewport at DPR 3) with scripted touch drags, placements, 1–4 line clears, combos, tray
// refills and a game over, and reports frame script cost, input latency, input deferral and idle cost.
// Not part of `npm test`.
//
//   node tests/render/bench.mjs                       Chromium, CPU throttle 4× and 6×
//   node tests/render/bench.mjs --browser webkit      WebKit (mouse drags, no throttling/CDP)
//   node tests/render/bench.mjs --root DIR --out f.json --throttle 4,6 --insets 112,88 --label before
//
// What is trustworthy (headless): rAF callback script time, counts, and latencies measured from
// event timestamps to the end of the rAF callback that draws them. NOT trustworthy: frame presentation
// (headless has no real compositor/vsync), so rAF interval numbers are printed only as a hint.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { chromium, webkit } from 'playwright';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : '1']);
  return acc;
}, []));
const ROOT = resolve(args.root || fileURLToPath(new URL('../..', import.meta.url)));
const BROWSER = args.browser || 'chromium';
const THROTTLES = BROWSER === 'chromium' ? String(args.throttle || '4,6').split(',').map(Number) : [1];
const PORT = Number(args.port || 4311);
const INSETS = args.insets || '';
const LABEL = args.label || '';
const RUNS = Number(args.runs || 1);
const DPR = args.dpr || ''; // pin the renderer's resolution cap (new renderer only)

const { liftGap } = await import(pathToFileURL(resolve(ROOT, 'js/input/math.js')).href);

// ---- page instrumentation (installed before any page script) ----------------------------------
const INIT = () => {
  const B = (window.__bench = { frames: [], ev: [], longtasks: [], rafCalls: 0 });
  const raf = window.requestAnimationFrame.bind(window);
  let cur = null;
  window.requestAnimationFrame = function (cb) {
    B.rafCalls++;
    return raf(function (ts) {
      const t0 = performance.now();
      try {
        cb(ts);
      } finally {
        const t1 = performance.now();
        if (!cur || cur.ts !== ts) {
          cur = { ts, start: t0, end: t1, script: 0, n: 0 };
          B.frames.push(cur);
        }
        cur.script += t1 - t0;
        cur.end = t1;
        cur.n++;
      }
    });
  };
  for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
    window.addEventListener(type, (e) => {
      let busy = false;
      try { busy = type === 'pointerup' && !!window.__h.renderer.isBusy(); } catch { /* not ready */ }
      B.ev.push({ type, ts: e.timeStamp, at: performance.now(), done: 0, busy });
    }, { capture: true });
  }
  // Registered once the app is up, so it runs after the app's own window listeners.
  B.armHandlerEnd = () => {
    for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
      window.addEventListener(type, () => {
        const last = B.ev[B.ev.length - 1];
        if (last && last.type === type && !last.done) last.done = performance.now();
      });
    }
  };
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) B.longtasks.push({ start: e.startTime, dur: e.duration });
    }).observe({ type: 'longtask', buffered: true });
  } catch { /* WebKit: no longtask */ }
};

// ---- helpers -----------------------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (arr, p) => {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
};
const stats = (arr) => ({ n: arr.length, p50: pct(arr, 50), p95: pct(arr, 95), p99: pct(arr, 99), max: arr.length ? Math.max(...arr) : NaN });

function startServer() {
  return new Promise((res, rej) => {
    const srv = spawn(process.execPath, ['tools/serve.mjs', String(PORT)], { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] });
    srv.stdout.on('data', (d) => String(d).includes('http://') && res(srv));
    srv.on('exit', (c) => rej(new Error('server exited ' + c)));
  });
}

async function runOnce(browserType, throttle) {
  const browser = await browserType.launch();
  const touch = BROWSER === 'chromium';
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, hasTouch: touch, isMobile: touch });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.addInitScript(INIT);
  const q = `bench=1&seed=11${INSETS ? `&insets=${INSETS}` : ''}${DPR ? `&dpr=${DPR}` : ''}`;
  await page.goto(`http://127.0.0.1:${PORT}/dev/input.html?${q}`);
  await page.waitForFunction(() => window.__h && window.__h.ready);
  await page.evaluate(() => window.__bench.armHandlerEnd());
  const cdp = touch ? await ctx.newCDPSession(page) : null;
  if (cdp && throttle > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  await sleep(500);

  const geo = await page.evaluate(() => ({ L: __h.layout(), rect: __h.canvasRect(), dpr: devicePixelRatio, cw: document.getElementById('stage').width, ch: document.getElementById('stage').height }));
  const { L, rect } = geo;
  const client = (x, y) => ({ x: rect.left + x, y: rect.top + y });

  // Pointer primitives: CDP touch in Chromium (pointerType 'touch'), mouse in WebKit.
  const P = {
    async down(p) {
      if (cdp) await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: p.x, y: p.y, id: 1, radiusX: 6, radiusY: 6, force: 1 }] });
      else { await page.mouse.move(p.x, p.y); await page.mouse.down(); }
    },
    async move(p) {
      if (cdp) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: p.x, y: p.y, id: 1, radiusX: 6, radiusY: 6, force: 1 }] });
      else await page.mouse.move(p.x, p.y);
    },
    async up() {
      if (cdp) await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      else await page.mouse.up();
    },
  };

  const piece = async (i) => page.evaluate((i) => {
    const p = __h.game.state.tray[i];
    return p && { rows: p.rows, cols: p.cols, uid: p.uid };
  }, i);
  const grabOf = async (i) => {
    const p = await page.evaluate((i) => {
      const L = __h.layout();
      const p = __h.game.state.tray[i];
      const s = L.tray.slots[i];
      return { x: s.x + s.width / 2, y: s.y + Math.min(s.height * 0.4, s.cell * 3), p };
    }, i);
    return client(p.x, p.y);
  };
  /** Finger point that puts piece (rows, cols) with its top-left on (r, c). */
  const fingerFor = (pc, r, c) => {
    const cell = L.board.cell;
    if (touch) return client(L.board.x + c * cell + (pc.cols * cell) / 2, L.board.y + r * cell + pc.rows * cell + liftGap(pc.rows, cell));
    return null; // mouse: computed from the grab offset below
  };

  /**
   * Drag slot i so the piece lands at (r, c). `moves` steps, `gap` ms between moves. With a mouse
   * the grabbed spot stays under the cursor, so the end point is offset by the grab position.
   */
  async function drag(i, r, c, { moves = 10, gap = 16, release = true, jitter = 0, hold = 0, minDuration = 0 } = {}) {
    const pc = await piece(i);
    if (!pc) return false;
    const g = await grabOf(i);
    let t;
    if (touch) t = fingerFor(pc, r, c);
    else {
      // Mouse: the grabbed point keeps its offset inside the piece (at board pitch once grown).
      const o = await page.evaluate(({ i }) => {
        const L = __h.layout();
        const p = __h.game.state.tray[i];
        const s = L.tray.slots[i];
        const cell = s.cell;
        const ox = s.x + (s.width - p.cols * cell) / 2;
        const boxH = Math.min(s.height, 5 * cell / (1 - 0.18));
        const oy = s.y + boxH / 2 - (p.rows * cell) / 2;
        return { o: { x: ox, y: oy, cell } };
      }, { i });
      const gx = g.x - rect.left;
      const gy = g.y - rect.top;
      const u = Math.max(0, Math.min(pc.cols, (gx - o.o.x) / o.o.cell));
      const v = Math.max(0, Math.min(pc.rows, (gy - o.o.y) / o.o.cell));
      t = client(L.board.x + (c + u) * L.board.cell, L.board.y + (r + v) * L.board.cell);
    }
    const tDown = Date.now();
    await P.down(g);
    for (let k = 1; k <= moves; k++) {
      const f = k / moves;
      let x = g.x + (t.x - g.x) * f;
      let y = g.y + (t.y - g.y) * f;
      if (jitter && k > moves / 2) {
        x += (k % 2 ? 1 : -1) * jitter;
        y += (k % 3 ? 1 : -1) * jitter * 0.5;
      }
      await P.move({ x, y });
      if (gap) await sleep(gap);
    }
    if (jitter) await P.move(t);
    if (hold) await sleep(hold);
    const left = minDuration - (Date.now() - tDown);
    if (left > 0) await sleep(left);
    if (release) await P.up();
    return true;
  }

  const scenario = (spec) => page.evaluate((spec) => {
    __h.setScenario({
      cells: spec.cells || [], stars: spec.stars,
      tray: spec.tray.map((t, i) => (t ? __h.piece(t[0], 5000 + i + Math.floor(Math.random() * 1e6), t[1] || 5) : null)),
    });
  }, spec);
  const rowsExcept = (rows, missingCol, hue0 = 1) => {
    const cells = [];
    for (const r of rows) for (let c = 0; c < 8; c++) if (c !== missingCol) cells.push([r, c, 1 + ((r + c + hue0) % 7)]);
    return cells;
  };

  if (cdp) await cdp.send('Performance.enable', { timeDomain: 'threadTicks' });
  /** Main-thread task time (includes canvas raster/paint done on the main thread, unlike rAF script time). */
  const taskMs = async () => {
    if (!cdp) return 0;
    const { metrics } = await cdp.send('Performance.getMetrics');
    const m = Object.fromEntries(metrics.map((x) => [x.name, x.value]));
    return (m.TaskDuration || 0) * 1000;
  };
  const mark = async () => ({ task: await taskMs(), ...(await page.evaluate(() => ({ t: performance.now(), f: __bench.frames.length, e: __bench.ev.length, lt: __bench.longtasks.length, p: __h.placeTimes.length, hooks: __h.hooks.length }))) });
  const dump = async () => page.evaluate(() => ({ frames: __bench.frames, ev: __bench.ev, longtasks: __bench.longtasks, placeTimes: __h.placeTimes, hooks: __h.hooks, log: __h.log.map((x) => x.slice(0, 4)) }));

  const phases = {};
  async function phase(name, fn) {
    const m0 = await mark();
    await fn();
    const m1 = await mark();
    phases[name] = { m0, m1 };
  }
  const settle = (ms = 900) => sleep(ms);

  // --- heap sampling across the long drag (Chromium) ---
  async function heapStart() {
    if (!cdp) return;
    await cdp.send('HeapProfiler.enable');
    await cdp.send('HeapProfiler.collectGarbage');
    await cdp.send('HeapProfiler.startSampling', { samplingInterval: 128, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
  }
  async function heapStop() {
    if (!cdp) return null;
    const { profile } = await cdp.send('HeapProfiler.stopSampling');
    const by = { render: 0, input: 0, other: 0, total: 0 };
    const walk = (n) => {
      const url = n.callFrame.url || '';
      const k = url.includes('/js/render/') ? 'render' : url.includes('/js/input/') ? 'input' : 'other';
      by[k] += n.selfSize;
      by.total += n.selfSize;
      for (const ch of n.children) walk(ch);
    };
    walk(profile.head);
    return by;
  }

  // ---------------- scenario ----------------
  // Warm-up (not measured): JIT tiers up the draw and input paths, sprites get built.
  await scenario({ tray: [['o3', 6], ['i3h', 2], ['l4a', 4]] });
  await settle(200);
  await drag(0, 2, 2, { moves: 240, gap: 4 });
  await settle(400);
  await scenario({ tray: [['o3', 6], ['i3h', 2], ['l4a', 4]] });
  await settle(400);
  let heap = null;
  await phase('drag-slow', async () => {
    await heapStart();
    await drag(0, 1, 1, { moves: 90, gap: 16, hold: 50 });
    heap = await heapStop();
    await settle(500);
  });
  await phase('drag-fast', async () => {
    await drag(1, 6, 4, { moves: 6, gap: 8 });
    await settle(500);
  });
  await phase('drag-jitter', async () => {
    // Rest the finger on a cell boundary and tremble: the ghost must not flicker. Amplitudes in cells.
    phases.jitterSnaps = {};
    for (const amp of [0.05, 0.1, 0.15]) {
      await scenario({ tray: [['o2', 3], ['dot', 4], ['dot', 1]] });
      await sleep(100);
      const pc = await piece(0);
      const g = await grabOf(0);
      const cell = L.board.cell;
      const base = touch ? fingerFor(pc, 3, 3) : client(L.board.x + 3.5 * cell, L.board.y + 3.5 * cell);
      await P.down(g);
      for (let k = 1; k <= 8; k++) { await P.move({ x: g.x + (base.x + cell * 0.5 - g.x) * k / 8, y: g.y + (base.y - g.y) * k / 8 }); await sleep(16); }
      await sleep(150);
      const h0 = await page.evaluate(() => __h.hooks.length);
      for (let k = 0; k < 60; k++) {
        const jx = (k % 2 ? 1 : -1) * cell * amp;
        const jy = ((k >> 1) % 2 ? 1 : -1) * cell * amp * 0.5;
        await P.move({ x: base.x + cell * 0.5 + jx, y: base.y + jy });
        await sleep(8);
      }
      phases.jitterSnaps[amp] = await page.evaluate((h0) => __h.hooks.slice(h0).filter((x) => x[0] === 'snap').length, h0);
      await P.up();
      await settle(400);
    }
  });

  // Clears 1–4 lines + cross + combo chain, one placement each, animations allowed to play out.
  const clearCases = [
    ['clear1', rowsExcept([7], 0), [['dot', 4]], 7, 0],
    ['clear2', rowsExcept([6, 7], 5), [['i2v', 4]], 6, 5],
    ['clear3', rowsExcept([5, 6, 7], 0), [['i3v', 6]], 5, 0],
    ['clear4', rowsExcept([4, 5, 6, 7], 7), [['i4v', 3]], 4, 7],
  ];
  await phase('effects', async () => {
    for (const [, cells, tray, r, c] of clearCases) {
      await scenario({ cells: cells.map((x, k) => (k % 9 === 4 ? [...x, 1] : x)), tray: [tray[0], ['dot', 2], ['o2', 1]], stars: 2 });
      await sleep(150);
      await drag(0, r, c, { moves: 8, gap: 16 });
      await settle(1100);
    }
    // Tray refill: last piece in the tray.
    await scenario({ tray: [null, ['o2', 3], null] });
    await sleep(100);
    await drag(1, 2, 2, { moves: 8, gap: 16 });
    await settle(900);
    // Game over: holes everywhere, nothing big fits after the dot.
    const cells = [];
    for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) if ((r + c) % 3 !== 0) cells.push([r, c, 1 + ((r * 3 + c) % 7)]);
    await scenario({ cells, tray: [['dot', 5], ['o3', 3], ['o2', 6]], stars: 0 });
    await sleep(100);
    await drag(0, 0, 0, { moves: 8, gap: 16 });
    await settle(1500);
  });

  // Back-to-back: three clearing placements and then a piece from the freshly dealt tray, each drag
  // started the moment the previous finger lifted (a fast player).
  await phase('rapid', async () => {
    await scenario({ cells: rowsExcept([5, 6, 7], 0), tray: [['dot', 4], ['dot', 2], ['dot', 6]], stars: 1 });
    await sleep(200);
    // ~150 ms per drag (pickup ease done): well inside the previous move's line-clear / deal animation.
    const fast = { moves: 3, gap: 0, minDuration: 150 };
    await drag(0, 7, 0, fast);
    await drag(1, 6, 0, fast);
    await drag(2, 5, 0, fast);
    // Tray just refilled (deal-in animating): grab the first new piece right away, place on an empty spot.
    const pc = await piece(0);
    if (pc) await drag(0, 0, 8 - pc.cols, fast);
    await settle(1200);
  });

  // Idle: nothing moving → frames requested.
  await settle(600);
  await phase('idle', async () => sleep(2000));
  await page.evaluate(() => __h.renderer.setHint({ trayIndex: 0, row: 0, col: 0 }));
  await phase('hint-loop', async () => sleep(2000));
  await page.evaluate(() => { __h.renderer.setHint(null); __h.setSwapMode(true); });
  await phase('swap-loop', async () => sleep(2000));
  await page.evaluate(() => __h.setSwapMode(false));
  await settle(300);
  await phase('idle-after', async () => sleep(1500));
  // Hidden page: no frames at all.
  const hiddenFrames = await page.evaluate(async () => {
    __h.renderer.setHint({ trayIndex: 0, row: 0, col: 0 });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    const f0 = __bench.frames.length;
    await new Promise((r) => setTimeout(r, 1000));
    const n = __bench.frames.length - f0;
    delete document.hidden;
    delete document.visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
    __h.renderer.setHint(null);
    return n;
  });

  const D = await dump();
  const rinfo = await page.evaluate(() => (__h.renderer.getDebugInfo ? __h.renderer.getDebugInfo() : null));
  if (cdp) await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await browser.close();

  // ---------------- analysis ----------------
  const framesIn = (m) => D.frames.slice(m.m0.f, m.m1.f);
  const evIn = (m) => D.ev.slice(m.m0.e, m.m1.e);
  function frameAfter(t) {
    // First rAF frame whose callbacks start after t.
    for (const f of D.frames) if (f.start >= t) return f;
    return null;
  }
  function frameStats(fr) {
    const s = fr.map((f) => f.script);
    const iv = [];
    for (let i = 1; i < fr.length; i++) iv.push(fr[i].ts - fr[i - 1].ts);
    return { ...stats(s), over16: s.filter((x) => x > 16.7).length, over8: s.filter((x) => x > 8.3).length, intervalP95: pct(iv, 95) };
  }
  function moveLatency(evs) {
    const lat = [];
    const queue = [];
    const toFrame = [];
    const handler = [];
    for (const e of evs) {
      if (e.type !== 'pointermove') continue;
      const f = frameAfter(e.done || e.at);
      if (f) {
        lat.push(f.end - e.ts);
        toFrame.push(f.end - (e.done || e.at));
      }
      queue.push(e.at - e.ts);
      if (e.done) handler.push(e.done - e.at);
    }
    return { latency: stats(lat), queue: stats(queue), handlerToDrawn: stats(toFrame), handler: stats(handler) };
  }
  function placeLatency(m) {
    const ups = evIn(m).filter((e) => e.type === 'pointerup');
    const places = D.placeTimes.slice(m.m0.p, m.m1.p);
    const toDraw = [];
    const deferral = [];
    for (const p of places) {
      // The pointerup that caused this place: the last one at or before it.
      let up = null;
      for (const u of ups) if (u.at <= p + 0.001) up = u;
      if (!up) continue;
      deferral.push(Math.max(0, p - up.at));
      const f = frameAfter(p);
      if (f) toDraw.push(f.end - up.ts);
    }
    return { toDraw: stats(toDraw), deferral: stats(deferral), places: places.length, ups: ups.length, busyAtUp: ups.filter((u) => u.busy).length };
  }
  const lt = (m) => D.longtasks.filter((x) => x.start >= m.m0.t && x.start < m.m1.t);
  const taskPerSec = (m) => (m.m1.task - m.m0.task) / ((m.m1.t - m.m0.t) / 1000);

  const out = { label: LABEL, browser: BROWSER, throttle, canvas: { css: [L.width, L.height], backing: [geo.cw, geo.ch], dpr: geo.dpr }, errors, heap, phases: {}, renderer: rinfo };
  const dragFrames = ['drag-slow', 'drag-fast', 'drag-jitter'].flatMap((k) => framesIn(phases[k]));
  const dragEv = ['drag-slow', 'drag-fast', 'drag-jitter'].flatMap((k) => evIn(phases[k]));
  const sumTask = (ks) => ks.reduce((a, k) => a + (phases[k].m1.task - phases[k].m0.task), 0);
  const sumDur = (ks) => ks.reduce((a, k) => a + (phases[k].m1.t - phases[k].m0.t), 0) / 1000;
  const DRAG = ['drag-slow', 'drag-fast', 'drag-jitter'];
  out.drag = { frames: frameStats(dragFrames), ...moveLatency(dragEv), taskMsPerSec: sumTask(DRAG) / sumDur(DRAG), taskMsPerFrame: sumTask(DRAG) / Math.max(1, dragFrames.length), longtasks: ['drag-slow', 'drag-fast', 'drag-jitter'].flatMap((k) => lt(phases[k])).length, jitterSnapChanges: phases.jitterSnaps };
  out.heapPerFrame = heap ? { renderInput: (heap.render + heap.input) / Math.max(1, framesIn(phases['drag-slow']).length), render: heap.render, input: heap.input, frames: framesIn(phases['drag-slow']).length } : null;
  out.effects = { frames: frameStats(framesIn(phases.effects)), ...placeLatency(phases.effects), longtasks: lt(phases.effects).length, taskMsPerSec: taskPerSec(phases.effects), taskMsPerFrame: (phases.effects.m1.task - phases.effects.m0.task) / Math.max(1, framesIn(phases.effects).length) };
  out.rapid = { taskMsPerSec: taskPerSec(phases.rapid), frames: frameStats(framesIn(phases.rapid)), ...placeLatency(phases.rapid), longtasks: lt(phases.rapid).length, log: D.log.filter((x) => x[0] === 'place').slice(-4) };
  const fps = (k) => {
    const fr = framesIn(phases[k]);
    const dur = (phases[k].m1.t - phases[k].m0.t) / 1000;
    return { frames: fr.length, perSec: +(fr.length / dur).toFixed(1), taskMsPerSec: +taskPerSec(phases[k]).toFixed(1), scriptP50: pct(fr.map((f) => f.script), 50), scriptMs_perSec: +(fr.reduce((a, f) => a + f.script, 0) / dur).toFixed(1) };
  };
  out.idle = { idle: fps('idle'), idleAfter: fps('idle-after'), hint: fps('hint-loop'), swap: fps('swap-loop'), hiddenFrames };
  return out;
}

const server = await startServer();
const results = [];
try {
  const type = BROWSER === 'webkit' ? webkit : chromium;
  for (const th of THROTTLES) {
    for (let r = 0; r < RUNS; r++) {
      const res = await runOnce(type, th);
      results.push(res);
      printOne(res);
    }
  }
} finally {
  server.kill();
}
if (args.out) writeFileSync(args.out, JSON.stringify(results, null, 2));

function f(n, d = 1) {
  return Number.isFinite(n) ? n.toFixed(d) : '–';
}
function printOne(r) {
  const s = (x) => `p50 ${f(x.p50, 2)} p95 ${f(x.p95, 2)} p99 ${f(x.p99, 2)} max ${f(x.max, 2)} (n=${x.n})`;
  console.log(`\n=== ${r.label} ${r.browser} CPU×${r.throttle}  canvas ${r.canvas.css.join('×')} css, backing ${r.canvas.backing.join('×')} ===`);
  if (r.errors.length) console.log('PAGE ERRORS', r.errors);
  if (r.renderer) console.log(`renderer: frames ${r.renderer.frames}, drawn ${r.renderer.drawn}, full repaints ${r.renderer.full}, avg px/drawn frame ${Math.round(r.renderer.pxDrawn / Math.max(1, r.renderer.drawn))} (canvas ${r.canvas.backing[0] * r.canvas.backing[1]}), dpr ${r.renderer.dpr} cap ${r.renderer.dprCap} governed ${r.renderer.governed} stepped ${r.renderer.governorSteppedDown}`);
  console.log(`drag   frame script ms: ${s(r.drag.frames)}  >16.7: ${r.drag.frames.over16}  >8.3: ${r.drag.frames.over8}  longtasks: ${r.drag.longtasks}`);
  console.log(`drag   move→drawn ms:   ${s(r.drag.latency)}`);
  console.log(`drag     = queue before handler: ${s(r.drag.queue)}`);
  console.log(`drag     + handler start→drawn: ${s(r.drag.handlerToDrawn)}`);
  console.log(`drag   move handler ms: ${s(r.drag.handler)}`);
  console.log(`drag   main-thread task ms/s: ${f(r.drag.taskMsPerSec)}  per frame: ${f(r.drag.taskMsPerFrame, 2)}`);
  console.log(`drag   jitter snap changes (60 moves) by amplitude: ${JSON.stringify(r.drag.jitterSnapChanges)}`);
  if (r.heapPerFrame) console.log(`drag   alloc bytes/frame (render+input): ${f(r.heapPerFrame.renderInput, 0)}  [render ${r.heapPerFrame.render} B, input ${r.heapPerFrame.input} B over ${r.heapPerFrame.frames} frames]`);
  console.log(`effects frame script ms: ${s(r.effects.frames)}  >16.7: ${r.effects.frames.over16}  >8.3: ${r.effects.frames.over8}  longtasks: ${r.effects.longtasks}`);
  console.log(`effects main-thread task ms/s: ${f(r.effects.taskMsPerSec)}  per frame: ${f(r.effects.taskMsPerFrame, 2)}`);
  console.log(`effects up→placed drawn ms: ${s(r.effects.toDraw)}  deferral: ${s(r.effects.deferral)}`);
  console.log(`rapid  frame script ms: ${s(r.rapid.frames)}  >16.7: ${r.rapid.frames.over16}`);
  console.log(`rapid  up→placed drawn ms: ${s(r.rapid.toDraw)}  deferral: ${s(r.rapid.deferral)}  places ${r.rapid.places}/${r.rapid.ups} ups, renderer busy at ${r.rapid.busyAtUp} ups`);
  console.log(`idle   frames/s idle ${r.idle.idle.perSec} (task ${r.idle.idle.taskMsPerSec} ms/s) after ${r.idle.idleAfter.perSec} | hint ${r.idle.hint.perSec}/s (script ${r.idle.hint.scriptMs_perSec}, task ${r.idle.hint.taskMsPerSec} ms/s) | swap ${r.idle.swap.perSec}/s (script ${r.idle.swap.scriptMs_perSec}, task ${r.idle.swap.taskMsPerSec} ms/s) | hidden ${r.idle.hiddenFrames}`);
}
