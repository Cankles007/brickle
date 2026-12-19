// Release sweep in a real browser: "what is shown is what happens".
//
// For every piece size, from every tray slot, to every board cell the piece can sit on (plus the ring
// just off the board), with a short (quick, two-move) and a long (slow, many-move) drag, at 320, 360,
// 390 and 430 CSS px wide, with the canvas covering the viewport and HUD/action-bar insets like the game:
//   - a release with a valid ghost on screen must place the piece exactly where the ghost was;
//   - a release without one must place nothing (the piece goes back to the tray).
// Plus, per slot and size: a still press held past the hold threshold (same rule) and a quick tap
// (must never show a valid ghost and never place).
//
// Run: node tests/input/sweep.e2e.mjs                  (Chromium: mouse + CDP touch)
//      BROWSER=webkit node tests/input/sweep.e2e.mjs   (WebKit: mouse only)
//      WIDTHS=390 KINDS=touch node tests/input/sweep.e2e.mjs   (subset; PAGES=n parallel pages per width)
// Not part of `npm test` (needs a browser + a port). Starts and stops its own server on $PORT (4312).
// Slow: ~14 min for Chromium (mouse + touch), ~18 min for WebKit; WIDTHS split across two ports
// (PORT=4311 / PORT=4312) halves the wall time.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as playwright from 'playwright';
import { pieceOriginInSlot } from '../../js/render/layout.js';
import * as inputMath from '../../js/input/math.js';

const { liftGap } = inputMath;
const ARM_HOLD_MS = inputMath.ARM_HOLD_MS ?? 150;

const PORT = Number(process.env.PORT || 4312);
// Pages per (pointer kind, width); the piece sizes are shared out between them.
const PAGES = Number(process.env.PAGES || 4);
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const BROWSER = process.env.BROWSER === 'webkit' ? 'webkit' : 'chromium';
const KINDS = (process.env.KINDS || (BROWSER === 'webkit' ? 'mouse' : 'mouse,touch')).split(',');
const VIEWPORTS = { 320: 568, 360: 740, 390: 844, 430: 932 };
const WIDTHS = (process.env.WIDTHS || '320,360,390,430').split(',').map(Number);
const INSETS = '112,88';
// One shape per bounding-box size in the catalogue.
const SIZES = ['dot', 'i2h', 'i2v', 'i3h', 'i3v', 'o2', 'i4h', 'i4v', 'r23', 'r32', 'i5h', 'i5v', 'o3'];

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

async function open(kind, width) {
  const touch = kind === 'touch';
  const ctx = await browser.newContext({
    viewport: { width, height: VIEWPORTS[width] }, deviceScaleFactor: 3, hasTouch: touch, isMobile: touch,
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto(`http://127.0.0.1:${PORT}/dev/input.html?bench&rm&insets=${INSETS}`);
  await page.waitForFunction(() => window.__h && window.__h.ready);
  await page.evaluate(() => {
    const h = window.__h;
    // Every Drag handed to the renderer since the last reset, with when (it is drawn in that frame).
    const prev = h.renderer.setDrag;
    h.dragLog = [];
    h.renderer.setDrag = (d) => {
      h.dragLog.push({ t: performance.now(), d: d ? { row: d.row, col: d.col, valid: !!d.valid } : null });
      prev(d);
    };
    h.reset = (tray) => {
      h.setScenario({ cells: [], tray: tray.map((t, i) => h.piece(t, 5000 + i + Math.floor(Math.random() * 1e6))) });
      h.log.length = 0;
      h.dragLog = [];
      h.lastDrag = null;
    };
    // On screen when the finger/button really went up (the release's event time; under load it can
    // be dispatched later, after more frames ran).
    h.shownAtLift = () => {
      let shown = null;
      for (const x of h.dragLog) if (x.t <= h.upTs) shown = x.d;
      return shown;
    };
    h.validBeforeLift = () => h.dragLog.some((x) => x.t <= h.upTs && x.d && x.d.valid);
    // Real press duration of the last pointer (a "tap" slowed by a loaded machine is not a tap).
    h.pressMs = 0;
    let downAt = 0;
    window.addEventListener('pointerdown', (e) => { downAt = e.timeStamp; }, true);
    window.addEventListener('pointerup', (e) => { h.upTs = e.timeStamp; h.pressMs = e.timeStamp - downAt; }, true);
    h.places = () => h.log.filter((x) => x[0] === 'place').map((x) => x.slice(1, 4));
    // After one frame: what the renderer has on screen (the last Drag it was given).
    // The renderer's frame (which turns the latest input into the drawn Drag) was requested by the
    // moves before this callback was, so it has run when this fires.
    h.shownAfterFrame = () => new Promise((res) => requestAnimationFrame(() => {
      const d = h.lastDrag;
      res(d ? { row: d.row, col: d.col, valid: !!d.valid } : null);
    }));
  });
  const geo = await page.evaluate(() => ({ L: __h.layout(), rect: __h.canvasRect() }));
  const cdp = touch ? await ctx.newCDPSession(page) : null;
  return { ctx, page, cdp, errors, kind, L: geo.L, rect: geo.rect };
}

function touchEv(cdp, type, p) {
  return cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: p ? [{ x: p.x, y: p.y, id: 1, radiusX: 6, radiusY: 6, force: 1 }] : [],
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Pointer helpers that work the same for mouse and touch. */
function pointerOps(h) {
  if (h.kind === 'touch') {
    return {
      down: (p) => touchEv(h.cdp, 'touchStart', p),
      move: (p) => touchEv(h.cdp, 'touchMove', p),
      up: () => touchEv(h.cdp, 'touchEnd', null),
    };
  }
  return {
    down: async (p) => {
      await h.page.mouse.move(p.x, p.y);
      await h.page.mouse.down();
    },
    move: (p) => h.page.mouse.move(p.x, p.y),
    up: () => h.page.mouse.up(),
  };
}

async function sweep(kind, width, part) {
  const h = await open(kind, width);
  const { page, L, rect } = h;
  const ops = pointerOps(h);
  const cell = L.board.cell;
  const client = (x, y) => ({ x: rect.left + x, y: rect.top + y });
  const stats = { placed: 0, returned: 0, holdsPlaced: 0, taps: 0, slowTaps: 0, failures: [] };
  const fail = (msg) => {
    if (stats.failures.length < 20) stats.failures.push(msg);
  };
  let shapes;
  {
    const { SHAPE_BY_ID } = await import('../../js/core/index.js');
    shapes = SIZES.filter((_, i) => i % PAGES === part).map((id) => SHAPE_BY_ID[id]);
  }
  for (const sh of shapes) {
    for (let slot = 0; slot < 3; slot++) {
      const tray = ['dot', 'dot', 'dot'];
      tray[slot] = sh.id;
      const o = pieceOriginInSlot(L, slot, sh);
      const grab = client(o.x + o.cell / 2, o.y + o.cell / 2);
      // Where the pointer must be for the settled piece's top-left to sit on (r, c).
      const pointFor = (r, c) => (kind === 'touch'
        ? client(L.board.x + c * cell + (sh.cols * cell) / 2, L.board.y + r * cell + sh.rows * cell + liftGap(sh.rows, cell))
        : client(L.board.x + (c + 0.5) * cell, L.board.y + (r + 0.5) * cell));

      const run = async (label, drive) => {
        await page.evaluate((t) => __h.reset(t), tray);
        await drive(); // ends one frame after the last move, so what the release sees is drawn
        await ops.up();
        const res = await page.evaluate(() => ({
          places: __h.places(), shown: __h.shownAtLift(), validShown: __h.validBeforeLift(), pressMs: __h.pressMs,
        }));
        return { ...res, label };
      };
      const check = (r, where) => {
        if (r.shown && r.shown.valid) {
          const want = JSON.stringify([[slot, r.shown.row, r.shown.col]]);
          if (JSON.stringify(r.places) !== want) fail(`${where}: ghost (${r.shown.row},${r.shown.col}) on screen, got ${JSON.stringify(r.places)}`);
          else stats.placed++;
        } else if (r.places.length) fail(`${where}: no valid ghost on screen, but placed ${JSON.stringify(r.places)}`);
        else stats.returned++;
      };

      for (let r = -1; r <= 9 - sh.rows; r++) {
        for (let c = -1; c <= 9 - sh.cols; c++) {
          const target = pointFor(r, c);
          if (target.x < 1 || target.y < 1 || target.x > width - 1 || target.y > VIEWPORTS[width] - 1) continue;
          for (const speed of ['short', 'long']) {
            const res = await run(speed, async () => {
              await ops.down(grab);
              const steps = speed === 'short' ? 2 : 8;
              for (let k = 1; k <= steps; k++) {
                await ops.move({ x: grab.x + ((target.x - grab.x) * k) / steps, y: grab.y + ((target.y - grab.y) * k) / steps });
                if (speed === 'long') await sleep(6);
              }
              return page.evaluate(() => __h.shownAfterFrame());
            });
            check(res, `${kind} ${width} ${sh.id} slot ${slot} → (${r},${c}) ${speed}`);
          }
        }
      }
      // A still press held past the hold threshold: the ghost it shows is where it goes.
      const hold = await run('hold', async () => {
        await ops.down(grab);
        await sleep(ARM_HOLD_MS + 60);
        return page.evaluate(() => __h.shownAfterFrame());
      });
      check(hold, `${kind} ${width} ${sh.id} slot ${slot} still hold`);
      if (hold.places.length) stats.holdsPlaced++;
      // A quick tap (and a tap with a little wobble): never a valid ghost, never a placement.
      for (const wobble of [0, 5]) {
        const tap = await run('tap', async () => {
          await ops.down(grab);
          if (wobble) await ops.move({ x: grab.x + wobble, y: grab.y - wobble });
          return null;
        });
        if (tap.pressMs >= ARM_HOLD_MS - 10) {
          stats.slowTaps++; // the machine stretched it into a hold: the hold rule (checked above) applies
          continue;
        }
        stats.taps++;
        if (tap.validShown) fail(`${kind} ${width} ${sh.id} slot ${slot} tap: a valid ghost was shown`);
        if (tap.places.length) fail(`${kind} ${width} ${sh.id} slot ${slot} tap: placed ${JSON.stringify(tap.places)}`);
      }
    }
  }
  if (h.errors.length) stats.failures.push(`page errors: ${h.errors.join(' | ')}`);
  await h.ctx.close();
  return stats;
}

for (const kind of KINDS) {
  test(`${BROWSER} ${kind}: every release does what the ghost on screen shows (${WIDTHS.join('/')} wide)`, async () => {
    const parts = await Promise.all(WIDTHS.flatMap((w) => Array.from({ length: PAGES }, (_, p) => sweep(kind, w, p))));
    const all = WIDTHS.map((w, i) => {
      const s = { placed: 0, returned: 0, holdsPlaced: 0, taps: 0, slowTaps: 0, failures: [] };
      for (const x of parts.slice(i * PAGES, (i + 1) * PAGES)) {
        for (const k of ['placed', 'returned', 'holdsPlaced', 'taps', 'slowTaps']) s[k] += x[k];
        s.failures.push(...x.failures);
      }
      return s;
    });
    WIDTHS.forEach((w, i) => {
      const s = all[i];
      console.log(`# ${BROWSER} ${kind} ${w}: placed ${s.placed}, returned ${s.returned} (holds placed ${s.holdsPlaced}), taps ${s.taps} (+${s.slowTaps} too slow to count), failures ${s.failures.length}`);
    });
    const failures = all.flatMap((s) => s.failures);
    assert.deepEqual(failures, []);
    for (const s of all) assert.ok(s.placed > 200 && s.returned > 20, 'both outcomes exercised');
  });
}
