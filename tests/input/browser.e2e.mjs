// Browser end-to-end checks for the input module: real pointer/touch/keyboard events on
// dev/input.html (real core + real renderer when present, else the harness stub).
// Run: node tests/input/browser.e2e.mjs                 (Chromium: mouse + CDP touch)
//      BROWSER=webkit node tests/input/browser.e2e.mjs  (WebKit: mouse only — Playwright cannot
//                                                        drive multi-step touch drags in WebKit)
//      RENDERER=stub to force the stub renderer.
// Not part of `npm test` (needs a browser + a port). Starts and stops its own server on 4312.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as playwright from 'playwright';
import { pieceOriginInSlot } from '../../js/render/layout.js';
import { liftGap, PICKUP_EASE_MS } from '../../js/input/math.js';

const PORT = 4312;
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const URL_ = `http://127.0.0.1:${PORT}/dev/input.html${process.env.RENDERER === 'stub' ? '?renderer=stub' : ''}`;
const SHOTS = process.env.SHOTS || '';
const BROWSER = process.env.BROWSER === 'webkit' ? 'webkit' : 'chromium';
const KINDS = BROWSER === 'webkit' ? ['mouse'] : ['mouse', 'touch'];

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

const errorsOf = new WeakMap();

async function open(kind, query = '') {
  const touch = kind === 'touch';
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, hasTouch: touch, isMobile: touch,
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  errorsOf.set(page, errors);
  await page.goto(URL_ + (query ? (URL_.includes('?') ? '&' : '?') + query : ''));
  await page.waitForFunction(() => window.__h && window.__h.ready);
  const cdp = touch ? await ctx.newCDPSession(page) : null;
  return { ctx, page, cdp, errors, kind };
}

/** Layout + canvas rect from the page, plus client-space helpers. */
async function geometry(page) {
  const g = await page.evaluate(() => ({ layout: __h.layout(), rect: __h.canvasRect() }));
  const L = g.layout;
  const toClient = (x, y) => ({ x: g.rect.left + x, y: g.rect.top + y });
  return { ...g, L, toClient };
}

async function state(page) {
  return page.evaluate(() => ({
    cells: Array.from(__h.game.state.board.cells),
    tray: __h.game.state.tray.map((p) => (p ? { uid: p.uid, shapeId: p.shapeId, rows: p.rows, cols: p.cols, cells: p.cells } : null)),
    log: __h.log.slice(),
    hooks: __h.hooks.slice(),
    cancels: __h.cancels,
    lastDrag: __h.lastDrag ? { ...__h.lastDrag, piece: undefined } : null,
  }));
}

async function scenario(page, { cells = [], tray }) {
  await page.evaluate(({ cells, tray }) => {
    __h.setScenario({ cells, tray: tray.map((t, i) => (t ? __h.piece(t, 1000 + i * 7 + Math.floor(Math.random() * 1e6)) : null)) });
    __h.log.length = 0;
    __h.hooks.length = 0;
    __h.cancels = 0;
    __h.lastDrag = null;
  }, { cells, tray });
}

/** Grab point at the centre of the piece's top-left bounding cell in slot i (client coords). */
async function slotGrab(page, i) {
  const { L, toClient } = await geometry(page);
  const st = await state(page);
  const p = st.tray[i];
  const o = pieceOriginInSlot(L, i, p);
  return toClient(o.x + o.cell / 2, o.y + o.cell / 2);
}

const frames = (page, n = 2) => page.evaluate((n) => new Promise((res) => {
  let k = 0;
  const f = () => (++k >= n ? res() : requestAnimationFrame(f));
  requestAnimationFrame(f);
}), n);

/**
 * Two frames. Nothing in the input path waits for animations any more (placements commit in the
 * pointerup task), so the tests deliberately do not wait for the renderer to go idle.
 */
async function settle(page) {
  await frames(page, 2);
}

// ---- mouse ----------------------------------------------------------------------------------

async function mouseDrag(page, i, r, c, { release = true, via = null } = {}) {
  const { L, toClient } = await geometry(page);
  const g = await slotGrab(page, i);
  await page.mouse.move(g.x, g.y);
  await page.mouse.down();
  if (via) await page.mouse.move(via.x, via.y, { steps: 6 });
  const t = toClient(L.board.x + (c + 0.5) * L.board.cell, L.board.y + (r + 0.5) * L.board.cell);
  await page.mouse.move(t.x, t.y, { steps: 8 });
  if (release) await page.mouse.up();
  return t;
}

// ---- touch (CDP → real touch + pointer events with pointerType 'touch') -----------------------

const touchEv = (cdp, type, pts) => cdp.send('Input.dispatchTouchEvent', {
  type, touchPoints: pts.map((p) => ({ x: p.x, y: p.y, id: p.id ?? 1, radiusX: 6, radiusY: 6, force: 1 })),
});

async function touchDrag(h, i, r, c, { release = true, steps = 10 } = {}) {
  const { page, cdp } = h;
  const { L, toClient } = await geometry(page);
  const st = await state(page);
  const p = st.tray[i];
  const g = await slotGrab(page, i);
  await touchEv(cdp, 'touchStart', [g]);
  await page.waitForTimeout(PICKUP_EASE_MS + 30);
  const cell = L.board.cell;
  const t = toClient(L.board.x + c * cell + (p.cols * cell) / 2, L.board.y + r * cell + p.rows * cell + liftGap(p.rows, cell));
  for (let k = 1; k <= steps; k++) {
    await touchEv(cdp, 'touchMove', [{ x: g.x + ((t.x - g.x) * k) / steps, y: g.y + ((t.y - g.y) * k) / steps }]);
  }
  await frames(page, 1);
  if (release) await touchEv(cdp, 'touchEnd', []);
  return t;
}

const filled = (cells, r, c) => cells[r * 8 + c] !== 0;
function assertPlaced(st, piece, r, c, msg) {
  for (const [dr, dc] of piece.cells) assert.ok(filled(st.cells, r + dr, c + dc), `${msg}: cell ${r + dr},${c + dc}`);
}

// ---- tests ----------------------------------------------------------------------------------

for (const kind of KINDS) {
  describe(`${kind}`, () => {
    let h;
    before(async () => {
      h = await open(kind);
    });
    after(async () => {
      assert.deepEqual(h.errors, [], 'no page errors');
      await h.ctx.close();
    });
    const drag = (i, r, c, o) => (kind === 'mouse' ? mouseDrag(h.page, i, r, c, o) : touchDrag(h, i, r, c, o));

    test('canvas has touch-action none and the other guards', async () => {
      const css = await h.page.evaluate(() => {
        const s = getComputedStyle(document.getElementById('stage'));
        return { ta: s.touchAction, us: s.userSelect || s.webkitUserSelect };
      });
      assert.equal(css.ta, 'none');
      assert.equal(css.us, 'none');
    });

    test('drag-and-place from each slot', async () => {
      await scenario(h.page, { tray: ['o2', 'i3v', 'l4a'] });
      const st0 = await state(h.page);
      const targets = [[1, 1], [2, 6], [4, 3]];
      for (let i = 0; i < 3; i++) {
        await drag(i, ...targets[i]);
        await settle(h.page);
        const st = await state(h.page);
        assert.ok(st.log.some((x) => x[0] === 'place' && x[1] === i && x[2] === targets[i][0] && x[3] === targets[i][1]),
          `slot ${i} placed: ${JSON.stringify(st.log)}`);
        assertPlaced(st, st0.tray[i], ...targets[i], `slot ${i}`);
      }
      const st = await state(h.page);
      assert.deepEqual(st.hooks.filter((x) => x[0] === 'drop'), [['drop', true], ['drop', true], ['drop', true]]);
      assert.equal(st.cancels, 0);
      // A full tray placed → the game dealt a fresh one.
      assert.ok(st.tray.every((p) => p !== null));
    });

    test('edges, corners and the bottom row', async () => {
      const cases = [['o3', 5, 5], ['o3', 0, 0], ['o3', 0, 5], ['o3', 5, 0], ['i5v', 3, 7], ['i5v', 0, 0], ['i5h', 7, 3],
        ['i5h', 0, 0], ['dot', 7, 7], ['dot', 7, 0], ['i3h', 7, 5]];
      for (const [shape, r, c] of cases) {
        await scenario(h.page, { tray: [shape, 'dot', 'dot'] });
        const st0 = await state(h.page);
        const t = await drag(0, r, c);
        await settle(h.page);
        const st = await state(h.page);
        assert.deepEqual(st.log.find((x) => x[0] === 'place')?.slice(0, 4), ['place', 0, r, c], `${shape} → ${r},${c}`);
        assertPlaced(st, st0.tray[0], r, c, shape);
        if (kind === 'touch') assert.ok(t.y < 844 && t.y > 0 && t.x > 0 && t.x < 390, `finger on screen for ${shape} ${r},${c}`);
      }
    });

    test('invalid drop returns the piece to the tray', async () => {
      const block = [];
      for (let r = 2; r < 6; r++) for (let c = 2; c < 6; c++) block.push([r, c, 3]);
      await scenario(h.page, { cells: block, tray: ['o2', 'dot', 'dot'] });
      const before = await state(h.page);
      await drag(0, 3, 3);
      await settle(h.page);
      const st = await state(h.page);
      assert.deepEqual(st.cells, before.cells);
      assert.equal(st.log.filter((x) => x[0] === 'place').length, 0);
      assert.deepEqual(st.hooks.at(-1), ['drop', false]);
      assert.equal(st.cancels, 1);
      assert.equal(st.tray[0].uid, before.tray[0].uid);
      assert.equal(st.lastDrag, null);
    });

    test('tap without moving puts the piece back quietly', async () => {
      await scenario(h.page, { tray: ['o2', 'dot', 'dot'] });
      const g = await slotGrab(h.page, 0);
      if (kind === 'mouse') {
        await h.page.mouse.click(g.x, g.y);
      } else {
        await touchEv(h.cdp, 'touchStart', [g]);
        await h.page.waitForTimeout(80);
        await touchEv(h.cdp, 'touchEnd', []);
      }
      await settle(h.page);
      const st = await state(h.page);
      assert.deepEqual(st.hooks.map((x) => x[0]).filter((x) => x !== 'snap'), ['pickup', 'cancel']);
      assert.equal(st.log.filter((x) => x[0] === 'place').length, 0);
    });

    test('swap mode: tap swaps, drags are disabled', async () => {
      await scenario(h.page, { tray: ['o2', 'dot', 'i3h'] });
      await h.page.evaluate(() => __h.setSwapMode(true));
      const before = await state(h.page);
      // Drag attempt does nothing.
      await drag(0, 3, 3);
      await settle(h.page);
      let st = await state(h.page);
      assert.equal(st.log.length, 0);
      assert.equal(st.hooks.length, 0);
      // Tap on slot 2 swaps it.
      const g = await slotGrab(h.page, 2);
      if (kind === 'mouse') await h.page.mouse.click(g.x, g.y);
      else {
        await touchEv(h.cdp, 'touchStart', [g]);
        await touchEv(h.cdp, 'touchEnd', []);
      }
      await settle(h.page);
      st = await state(h.page);
      assert.deepEqual(st.log.map((x) => x.slice(0, 2)), [['swap', 2]]);
      assert.notEqual(st.tray[2].uid, before.tray[2].uid);
      assert.equal(st.tray[0].uid, before.tray[0].uid);
      // The harness's swap action leaves swap mode; drags work again.
      await drag(0, 3, 3);
      await settle(h.page);
      st = await state(h.page);
      assert.ok(st.log.some((x) => x[0] === 'place'));
    });

    test('nothing waits for the renderer: the place commits in the pointerup task', async () => {
      await scenario(h.page, { tray: ['dot', 'dot', 'dot'] });
      await h.page.evaluate(() => {
        // The input never asks the renderer whether it is busy.
        __h.busyAsked = 0;
        if (__h.renderer.isBusy && !__h.busySpy) {
          const real = __h.renderer.isBusy.bind(__h.renderer);
          __h.renderer.isBusy = () => { __h.busyAsked++; return real(); };
          __h.busySpy = true;
        }
        // Registered after the controller's window listener → runs right after it, same task.
        __h.upPlaced = [];
        if (!__h.upHook) {
          __h.upHook = () => __h.upPlaced.push(__h.placeTimes.length);
          window.addEventListener('pointerup', __h.upHook);
        }
      });
      const n0 = await h.page.evaluate(() => __h.placeTimes.length);
      await drag(0, 6, 6);
      const st = await state(h.page);
      const up = await h.page.evaluate(() => __h.upPlaced.slice());
      assert.equal(await h.page.evaluate(() => __h.busyAsked), 0, 'isBusy() never asked');
      assert.equal(st.hooks[0][0], 'pickup');
      assert.deepEqual(st.log.find((x) => x[0] === 'place').slice(0, 4), ['place', 0, 6, 6]);
      assert.deepEqual(up, [n0 + 1], 'placed before the pointerup task ended');
    });

    test('lock turning on mid-drag cancels; locked input is ignored', async () => {
      await scenario(h.page, { tray: ['dot', 'dot', 'dot'] });
      await drag(0, 3, 3, { release: false });
      await h.page.evaluate(() => { __h.locked = true; });
      await settle(h.page);
      if (kind === 'mouse') await h.page.mouse.up();
      else await touchEv(h.cdp, 'touchEnd', []);
      let st = await state(h.page);
      assert.deepEqual(st.hooks.at(-1), ['cancel']);
      assert.equal(st.log.length - st.log.filter((x) => x[0] !== 'place').length, 0);
      await drag(1, 3, 3);
      st = await state(h.page);
      assert.equal(st.log.filter((x) => x[0] === 'place').length, 0, 'ignored while locked');
      await h.page.evaluate(() => { __h.locked = false; });
      await drag(1, 3, 3);
      await settle(h.page);
      st = await state(h.page);
      assert.equal(st.log.filter((x) => x[0] === 'place').length, 1, 'works after unlock');
    });

    test('window blur mid-drag cancels cleanly', async () => {
      await scenario(h.page, { tray: ['dot', 'dot', 'dot'] });
      await drag(0, 3, 3, { release: false });
      await h.page.evaluate(() => window.dispatchEvent(new Event('blur')));
      if (kind === 'mouse') await h.page.mouse.up();
      else await touchEv(h.cdp, 'touchEnd', []);
      await settle(h.page);
      let st = await state(h.page);
      assert.deepEqual(st.hooks.at(-1), ['cancel']);
      assert.equal(st.log.filter((x) => x[0] === 'place').length, 0);
      await drag(0, 3, 3);
      await settle(h.page);
      st = await state(h.page);
      assert.equal(st.log.filter((x) => x[0] === 'place').length, 1);
    });
  });
}

/** Wait until the real renderer has nothing left to animate (or give up after `ms`). */
async function waitIdle(page, ms = 4000) {
  await frames(page, 2);
  await page.waitForFunction(() => {
    const r = __h.renderer;
    if (!r.getDebugInfo) return true;
    const d = r.getDebugInfo();
    return d.animating === 0 && d.cellFx === 0 && d.slotAnims === 0 && d.particles === 0 && !d.dragOn;
  }, null, { timeout: ms });
}

/** Differing pixels between what incremental drawing left on the canvas and a full repaint. */
async function redrawDiff(page) {
  return page.evaluate(() => {
    const r = __h.renderer;
    if (!r.debugFullRedraw) return 0;
    const c = document.getElementById('stage');
    const g = c.getContext('2d');
    const a = g.getImageData(0, 0, c.width, c.height).data;
    r.debugFullRedraw();
    const b = g.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < a.length; i += 4) {
      if (Math.abs(a[i] - b[i]) > 2 || Math.abs(a[i + 1] - b[i + 1]) > 2 || Math.abs(a[i + 2] - b[i + 2]) > 2
        || Math.abs(a[i + 3] - b[i + 3]) > 2) n++;
    }
    return n;
  });
}

describe('fast player, full motion (nothing ever waits)', () => {
  let h;
  before(async () => {
    h = await open('mouse', 'motion');
  });
  after(async () => {
    assert.deepEqual(h.errors, [], 'no page errors');
    await h.ctx.close();
  });

  test('back-to-back real-pointer placements with zero delay all commit at once and leave nothing behind', async () => {
    // Rows 5, 6, 7 are full except column 0: each dot clears a line (clear + stars + deal-in
    // animations running) and the third empties the tray → a fresh deal is mid-animation when the
    // fourth piece is grabbed.
    const cells = [];
    for (const r of [5, 6, 7]) for (let c = 1; c < 8; c++) cells.push([r, c, 1 + ((r + c) % 7), c === 3 ? 1 : 0]);
    await scenario(h.page, { cells, tray: ['dot', 'dot', 'dot'] });
    await h.page.evaluate(() => {
      __h.upPlaced = [];
      window.addEventListener('pointerup', () => __h.upPlaced.push(__h.placeTimes.length));
    });
    const n0 = await h.page.evaluate(() => __h.placeTimes.length);
    const { L, toClient } = await geometry(h.page);
    const cellC = (r, c) => toClient(L.board.x + (c + 0.5) * L.board.cell, L.board.y + (r + 0.5) * L.board.cell);
    const grabs = [];
    for (let i = 0; i < 3; i++) grabs.push(await slotGrab(h.page, i));
    // Three placements, no frames awaited in between: down, 3 moves, up.
    const targets = [[5, 0], [6, 0], [7, 0]];
    for (let i = 0; i < 3; i++) {
      const t = cellC(...targets[i]);
      await h.page.mouse.move(grabs[i].x, grabs[i].y);
      await h.page.mouse.down();
      await h.page.mouse.move(t.x, t.y, { steps: 3 });
      await h.page.mouse.up();
    }
    // The tray was refilled by the third placement; grab the new slot-0 piece mid deal-in.
    const st1 = await state(h.page);
    const p = st1.tray.findIndex((x) => x && x.rows <= 3 && x.cols <= 3);
    assert.ok(p >= 0, 'a small piece was dealt');
    const g = await slotGrab(h.page, p);
    const t = cellC(1, 1);
    await h.page.mouse.move(g.x, g.y);
    await h.page.mouse.down();
    await h.page.mouse.move(t.x, t.y, { steps: 3 });
    await h.page.mouse.up();
    const up = await h.page.evaluate(() => __h.upPlaced.slice());
    const st = await state(h.page);
    const places = st.log.filter((x) => x[0] === 'place');
    assert.equal(places.length, 4, JSON.stringify(st.log));
    assert.deepEqual(up, [n0 + 1, n0 + 2, n0 + 3, n0 + 4], 'every place committed inside its own pointerup');
    assert.deepEqual(places.slice(0, 3).map((x) => x.slice(1, 4)), [[0, 5, 0], [1, 6, 0], [2, 7, 0]]);
    assert.ok(places.slice(0, 3).every((x) => x[4].includes('cleared')), 'each one cleared a line');
    // Rows 5-7 are empty again; the 4th piece sits at 1,1.
    for (const r of [5, 6, 7]) for (let c = 0; c < 8; c++) assert.equal(st.cells[r * 8 + c], 0, `row ${r} cleared`);
    // Let every animation finish: nothing orphaned, no stuck highlight or drag, pixels = full repaint.
    await waitIdle(h.page);
    const info = await h.page.evaluate(() => __h.renderer.getDebugInfo && __h.renderer.getDebugInfo());
    if (info) {
      assert.equal(info.dragOn, false);
      assert.equal(info.texts, 0);
      assert.equal(info.flyers, 0);
      assert.equal(info.scheduled, false, 'no frames scheduled when idle');
    }
    assert.equal(await redrawDiff(h.page), 0, 'incremental pixels equal a full repaint');
  });

  test('a piece grabbed during its deal-in animation is held immediately', async () => {
    await scenario(h.page, { tray: [null, 'dot', null] });
    // Place the last piece → the game deals three new ones; grab slot 2 in the same task burst.
    const { L, toClient } = await geometry(h.page);
    const g = await slotGrab(h.page, 1);
    const t = toClient(L.board.x + 3.5 * L.board.cell, L.board.y + 3.5 * L.board.cell);
    await h.page.mouse.move(g.x, g.y);
    await h.page.mouse.down();
    await h.page.mouse.move(t.x, t.y, { steps: 2 });
    await h.page.mouse.up();
    const g2 = await slotGrab(h.page, 2);
    await h.page.mouse.move(g2.x, g2.y);
    await h.page.mouse.down();
    await h.page.mouse.move(g2.x, g2.y - 120, { steps: 2 });
    const st = await state(h.page);
    assert.equal(st.hooks.filter((x) => x[0] === 'pickup').length, 2, 'second pickup accepted mid deal-in');
    assert.equal(st.lastDrag && st.lastDrag.trayIndex, 2);
    await h.page.mouse.up();
    await waitIdle(h.page);
    assert.equal(await redrawDiff(h.page), 0);
  });
});

describe('mouse only', () => {
  let h;
  before(async () => {
    h = await open('mouse');
  });
  after(async () => {
    assert.deepEqual(h.errors, []);
    await h.ctx.close();
  });

  test('grab point stays under the cursor, 1:1', async () => {
    await scenario(h.page, { tray: ['o3', 'dot', 'dot'] });
    const { L, rect } = await geometry(h.page);
    const g = await slotGrab(h.page, 0);
    // Expected positions come from the coordinates the events actually carried (float32 in
    // Chromium, whole CSS px in WebKit), not from what the test asked for.
    await h.page.evaluate(() => {
      __h.ev = {};
      if (!__h.evHook) {
        __h.evHook = (e) => { __h.ev[e.type] = { x: e.clientX, y: e.clientY }; };
        window.addEventListener('pointerdown', __h.evHook, true);
        window.addEventListener('pointermove', __h.evHook, true);
      }
    });
    await h.page.mouse.move(g.x, g.y);
    await h.page.mouse.down();
    try {
      await h.page.mouse.move(g.x - 40, g.y - 200, { steps: 4 });
      // Moves are stored by the handler and applied at the start of the next rendered frame.
      await frames(h.page, 1);
      const st = await state(h.page);
      const ev = await h.page.evaluate(() => __h.ev);
      const cell = L.board.cell;
      const o = pieceOriginInSlot(L, 0, st.tray[0]);
      const gu = (ev.pointerdown.x - rect.left - o.x) / o.cell;
      const gv = (ev.pointerdown.y - rect.top - o.y) / o.cell;
      const ex = ev.pointermove.x - rect.left - gu * cell;
      const ey = ev.pointermove.y - rect.top - gv * cell;
      assert.ok(Math.abs(st.lastDrag.x - ex) < 0.05, `x ${st.lastDrag.x} vs ${ex}`);
      assert.ok(Math.abs(st.lastDrag.y - ey) < 0.05, `y ${st.lastDrag.y} vs ${ey}`);
      assert.ok(Math.abs(gu - 0.5) < 0.05 && Math.abs(gv - 0.5) < 0.05, 'grabbed the top-left cell centre');
    } finally {
      await h.page.mouse.up();
    }
  });

  test('drag keeps tracking outside the canvas and back', async () => {
    await scenario(h.page, { tray: ['dot', 'dot', 'dot'] });
    await mouseDrag(h.page, 0, 0, 7, { via: { x: 389, y: 2 } });
    await settle(h.page);
    const st = await state(h.page);
    assert.deepEqual(st.log.find((x) => x[0] === 'place').slice(0, 4), ['place', 0, 0, 7]);
  });

  test('keyboard: pick, move, place, cancel', async () => {
    await scenario(h.page, { tray: ['o2', 'dot', 'i3h'] });
    await h.page.keyboard.press('1');
    let st = await state(h.page);
    assert.equal(st.lastDrag.source, 'keyboard');
    assert.deepEqual([st.lastDrag.row, st.lastDrag.col, st.lastDrag.valid], [3, 3, true]);
    for (let i = 0; i < 9; i++) await h.page.keyboard.press('ArrowDown');
    for (let i = 0; i < 9; i++) await h.page.keyboard.press('ArrowLeft');
    st = await state(h.page);
    assert.deepEqual([st.lastDrag.row, st.lastDrag.col], [6, 0]);
    await h.page.keyboard.press('Enter');
    await settle(h.page);
    st = await state(h.page);
    assert.deepEqual(st.log.find((x) => x[0] === 'place').slice(0, 4), ['place', 0, 6, 0]);
    assert.ok(filled(st.cells, 7, 1));
    await h.page.keyboard.press('3');
    await h.page.keyboard.press('Escape');
    st = await state(h.page);
    assert.deepEqual(st.hooks.at(-1), ['cancel']);
    assert.equal(st.lastDrag, null);
    // Space also places; the page must not scroll from Space/arrows.
    await h.page.keyboard.press('2');
    await h.page.keyboard.press('ArrowUp');
    await h.page.keyboard.press('Space');
    await settle(h.page);
    st = await state(h.page);
    assert.equal(st.log.filter((x) => x[0] === 'place').length, 2);
    assert.equal(await h.page.evaluate(() => window.scrollY), 0);
  });

  test('keyboard ignored while locked and in form controls', async () => {
    await scenario(h.page, { tray: ['dot', 'dot', 'dot'] });
    await h.page.evaluate(() => { __h.locked = true; });
    await h.page.keyboard.press('1');
    let st = await state(h.page);
    assert.equal(st.lastDrag, null);
    await h.page.evaluate(() => {
      __h.locked = false;
      const i = document.createElement('input');
      i.id = 'tmp';
      document.body.appendChild(i);
      i.focus();
    });
    await h.page.keyboard.press('1');
    st = await state(h.page);
    assert.equal(st.lastDrag, null);
    assert.equal(await h.page.evaluate(() => document.getElementById('tmp').value), '1');
    await h.page.evaluate(() => document.getElementById('tmp').remove());
    await h.page.keyboard.press('1');
    st = await state(h.page);
    assert.equal(st.lastDrag.source, 'keyboard');
    await h.page.keyboard.press('Escape');
  });

  test('context menu is suppressed on the canvas', async () => {
    const prevented = await h.page.evaluate(() => {
      const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      document.getElementById('stage').dispatchEvent(e);
      return e.defaultPrevented;
    });
    assert.equal(prevented, true);
  });
});

(BROWSER === 'webkit' ? describe.skip : describe)('touch only', () => {
  let h;
  before(async () => {
    h = await open('touch');
  });
  after(async () => {
    assert.deepEqual(h.errors, []);
    await h.ctx.close();
  });

  test('piece floats above the finger and follows it 1:1', async () => {
    await scenario(h.page, { tray: ['i5v', 'dot', 'dot'] });
    const { L, rect } = await geometry(h.page);
    const g = await slotGrab(h.page, 0);
    await touchEv(h.cdp, 'touchStart', [g]);
    await h.page.waitForTimeout(PICKUP_EASE_MS + 40);
    await touchEv(h.cdp, 'touchMove', [{ x: g.x - 20, y: g.y - 150 }]);
    const st = await state(h.page);
    const cell = L.board.cell;
    const fx = g.x - 20 - rect.left;
    const fy = g.y - 150 - rect.top;
    try {
      // CDP touch points land on whole device pixels (1/3 CSS px here): allow that much.
      assert.ok(Math.abs(st.lastDrag.x - (fx - cell / 2)) < 0.4, `centred on the finger ${st.lastDrag.x} vs ${fx}`);
      const bottom = st.lastDrag.y + 5 * cell;
      assert.ok(Math.abs(fy - bottom - liftGap(5, cell)) < 0.4, `bottom ${bottom} lifted above finger ${fy}`);
      assert.ok(Math.abs(liftGap(5, cell) / cell - 1.75) < 0.01);
    } finally {
      await touchEv(h.cdp, 'touchEnd', []);
    }
  });

  test('a second touch outside the canvas (grip, HUD) is ignored', async () => {
    await scenario(h.page, { tray: ['dot', 'dot', 'dot'] });
    const t = await touchDrag(h, 0, 3, 3, { release: false });
    const outside = await h.page.evaluate(() => ({ x: 20, y: __h.canvasRect().top - 30 }));
    assert.ok(outside.y > 0);
    await touchEv(h.cdp, 'touchStart', [{ ...t, id: 1 }, { ...outside, id: 2 }]);
    await touchEv(h.cdp, 'touchEnd', [{ ...t, id: 1 }]);
    await touchEv(h.cdp, 'touchEnd', []);
    await settle(h.page);
    const st = await state(h.page);
    assert.deepEqual(st.log.find((x) => x[0] === 'place').slice(0, 4), ['place', 0, 3, 3]);
  });

  test('second finger on the canvas cancels; then a fresh drag works', async () => {
    await scenario(h.page, { tray: ['dot', 'dot', 'dot'] });
    const t = await touchDrag(h, 0, 3, 3, { release: false });
    const { L, toClient } = await geometry(h.page);
    const second = toClient(L.board.x + 10, L.board.y + 10);
    await touchEv(h.cdp, 'touchStart', [{ ...t, id: 1 }, { ...second, id: 2 }]);
    await touchEv(h.cdp, 'touchEnd', []);
    await settle(h.page);
    let st = await state(h.page);
    assert.deepEqual(st.hooks.at(-1), ['cancel']);
    assert.equal(st.log.filter((x) => x[0] === 'place').length, 0);
    await touchDrag(h, 0, 3, 3);
    await settle(h.page);
    st = await state(h.page);
    assert.equal(st.log.filter((x) => x[0] === 'place').length, 1);
  });

  test('touchcancel (pointercancel) cancels cleanly', async () => {
    await scenario(h.page, { tray: ['dot', 'dot', 'dot'] });
    await touchDrag(h, 0, 3, 3, { release: false });
    await touchEv(h.cdp, 'touchCancel', []);
    await settle(h.page);
    let st = await state(h.page);
    assert.deepEqual(st.hooks.at(-1), ['cancel']);
    assert.equal(st.log.filter((x) => x[0] === 'place').length, 0);
    assert.equal(st.cancels, 1);
    await touchDrag(h, 1, 0, 0);
    await settle(h.page);
    st = await state(h.page);
    assert.equal(st.log.filter((x) => x[0] === 'place').length, 1);
  });

  test('a vertical swipe on the canvas does not scroll the page; the scroller outside still scrolls', async () => {
    await scenario(h.page, { tray: ['dot', 'dot', 'dot'] });
    const { L, toClient } = await geometry(h.page);
    const a = toClient(L.board.x + L.board.size / 2, L.board.y + L.board.size * 0.8);
    await touchEv(h.cdp, 'touchStart', [a]);
    for (let k = 1; k <= 10; k++) await touchEv(h.cdp, 'touchMove', [{ x: a.x, y: a.y - k * 30 }]);
    await touchEv(h.cdp, 'touchEnd', []);
    await h.page.waitForTimeout(150);
    assert.equal(await h.page.evaluate(() => window.scrollY), 0, 'page did not scroll');
    // Same swipe on the scroll area below the canvas scrolls normally.
    const box = await h.page.evaluate(() => {
      const el = document.getElementById('scroller');
      el.scrollIntoView();
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + Math.min(r.height, 280) - 20 };
    });
    await h.page.waitForTimeout(100);
    // Chromium's touch scrolling needs a gesture; use synthesizeScrollGesture via CDP.
    await h.cdp.send('Input.synthesizeScrollGesture', { x: Math.round(box.x), y: Math.round(box.y), yDistance: -150, gestureSourceType: 'touch', speed: 800 });
    const top = await h.page.evaluate(() => document.getElementById('scroller').scrollTop + window.scrollY);
    assert.ok(top > 0, `outside scroll works (${top})`);
    await h.page.evaluate(() => window.scrollTo(0, 0));
  });

  test('canvas gesture on the board is blocked from scrolling via synthesized touch scroll', async () => {
    const { L, toClient } = await geometry(h.page);
    const a = toClient(L.board.x + L.board.size / 2, L.board.y + L.board.size * 0.7);
    await h.cdp.send('Input.synthesizeScrollGesture', { x: Math.round(a.x), y: Math.round(a.y), yDistance: -200, gestureSourceType: 'touch', speed: 800 });
    assert.equal(await h.page.evaluate(() => window.scrollY), 0);
  });

  test('screenshot mid-drag', async () => {
    if (!SHOTS) return;
    await scenario(h.page, { cells: [[7, 0, 1], [7, 1, 2], [6, 0, 3]], tray: ['c3br', 'i4h', 'dot'] });
    await touchDrag(h, 0, 5, 5, { release: false });
    await frames(h.page, 3);
    await h.page.screenshot({ path: `${SHOTS}/touch-drag.png` });
    await touchEv(h.cdp, 'touchEnd', []);
  });
});

// The canvas covers the viewport (like the game): a phone's address bar showing/hiding changes its
// height mid-drag. That must not cancel the drag; a real change (width / rotation) still does.
describe('viewport height change mid-drag (address bar)', () => {
  for (const kind of KINDS) {
    test(`${kind}: small height change keeps the drag, the release goes to the ghost; width change cancels`, async () => {
      const h = await open(kind, 'bench&rm&insets=112,88');
      try {
        const drag = (i, r, c, o) => (kind === 'mouse' ? mouseDrag(h.page, i, r, c, o) : touchDrag(h, i, r, c, o));
        const release = () => (kind === 'mouse' ? h.page.mouse.up() : touchEv(h.cdp, 'touchEnd', []));
        for (const dh of [-60, 48]) {
          await h.page.setViewportSize({ width: 390, height: 844 });
          await settle(h.page);
          await scenario(h.page, { tray: ['o2', 'dot', 'dot'] });
          const L0 = (await geometry(h.page)).L;
          await drag(0, 3, 3, { release: false });
          await settle(h.page);
          await h.page.setViewportSize({ width: 390, height: 844 + dh });
          await frames(h.page, 4);
          const L1 = (await geometry(h.page)).L;
          assert.notEqual(L1.board.y, L0.board.y, 'precondition: the board moved');
          const st = await state(h.page);
          assert.ok(!st.hooks.some((x) => x[0] === 'cancel'), `dh ${dh}: drag kept (${JSON.stringify(st.hooks)})`);
          const ghost = st.lastDrag;
          assert.ok(ghost && ghost.valid, `dh ${dh}: a valid ghost on screen`);
          await release();
          await settle(h.page);
          const after = await state(h.page);
          assert.deepEqual(after.log.filter((x) => x[0] === 'place').map((x) => x.slice(1, 4)), [[0, ghost.row, ghost.col]], `dh ${dh}: placed at the ghost`);
        }
        await h.page.setViewportSize({ width: 390, height: 844 });
        await settle(h.page);
        await scenario(h.page, { tray: ['o2', 'dot', 'dot'] });
        await drag(0, 3, 3, { release: false });
        await settle(h.page);
        await h.page.setViewportSize({ width: 430, height: 844 });
        await frames(h.page, 4);
        const st = await state(h.page);
        assert.deepEqual(st.hooks.at(-1), ['cancel'], 'width change cancels');
        await release();
        assert.equal((await state(h.page)).log.filter((x) => x[0] === 'place').length, 0);
        assert.deepEqual(h.errors, []);
      } finally {
        await h.ctx.close();
      }
    });
  }
});
