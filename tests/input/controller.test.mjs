// Controller behaviour with a minimal fake DOM, real core board rules and the real layout helpers.
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createInput } from '../../js/input/index.js';
import { liftGap, PICKUP_EASE_MS, TAP_SLOP_PX } from '../../js/input/math.js';
import * as inputMath from '../../js/input/math.js';
import { createBoard, placePiece, canPlace, SHAPE_BY_ID } from '../../js/core/index.js';
import { computeLayout, pieceOriginInSlot } from '../../js/render/layout.js';

// ---- fake environment ---------------------------------------------------------------------------

function makeEnv({ width = 390, height = 554, rectLeft = 0, rectTop = 100 } = {}) {
  let clock = 1000;
  let rafQueue = [];
  let rafSeq = 0;
  const win = new EventTarget();
  win.performance = { now: () => clock };
  win.requestAnimationFrame = (fn) => {
    rafSeq += 1;
    rafQueue.push({ id: rafSeq, fn });
    return rafSeq;
  };
  win.cancelAnimationFrame = (id) => {
    rafQueue = rafQueue.filter((f) => f.id !== id);
  };
  const doc = new EventTarget();
  doc.defaultView = win;
  doc.visibilityState = 'visible';

  const styles = new Map([['touch-action', 'auto']]);
  const canvas = new EventTarget();
  canvas.ownerDocument = doc;
  canvas.style = {
    setProperty: (k, v) => styles.set(k, v),
    getPropertyValue: (k) => styles.get(k) || '',
    getPropertyPriority: () => '',
    removeProperty: (k) => styles.delete(k),
  };
  const captured = new Set();
  canvas.setPointerCapture = (id) => captured.add(id);
  canvas.releasePointerCapture = (id) => captured.delete(id);
  canvas.hasPointerCapture = (id) => captured.has(id);
  let rectW = width;
  let rectH = height;
  canvas.getBoundingClientRect = () => ({ left: rectLeft, top: rectTop, width: rectW, height: rectH });

  const layout = computeLayout(width, height, 1);

  return {
    win, doc, canvas, styles, captured, layout, rectLeft, rectTop,
    /** The canvas box changes size (address bar, rotation…): new rect and layout. */
    resize(w, h, insets) {
      rectW = w;
      rectH = h;
      this.layout = computeLayout(w, h, 1, insets);
    },
    advance(ms) {
      clock += ms;
    },
    /** Run queued animation frames (each frame may queue the next). */
    frames(n = 1, ms = 16) {
      for (let i = 0; i < n; i++) {
        clock += ms;
        const q = rafQueue;
        rafQueue = [];
        for (const f of q) f.fn(clock);
      }
    },
    pendingFrames: () => rafQueue.length,
  };
}

function pointer(type, props) {
  const e = new Event(type, { cancelable: true });
  const { timeStamp = 0, ...rest } = props || {};
  // 0 = "no usable event time": the controller falls back to its own clock (the fake one here).
  Object.defineProperty(e, 'timeStamp', { value: timeStamp });
  return Object.assign(e, { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1 }, rest);
}

function key(k, props = {}) {
  const e = new Event('keydown', { cancelable: true });
  const { target, ...rest } = props;
  Object.assign(e, { key: k, code: '', repeat: false, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false }, rest);
  if (target) Object.defineProperty(e, 'target', { value: target });
  return e;
}

const piece = (shapeId, uid, star = -1) => {
  const s = SHAPE_BY_ID[shapeId];
  return { uid, shapeId, hue: 3, cells: s.cells.map((c) => [c[0], c[1]]), rows: s.rows, cols: s.cols, star };
};

/** A tiny game: real board rules, tray of three, place() empties the slot. */
function makeGame(tray = [piece('dot', 1), piece('o2', 2), piece('i3h', 3)]) {
  const state = { status: 'playing', board: createBoard(), tray: tray.slice(), stars: 5 };
  const log = [];
  return {
    state,
    log,
    actions: {
      place(i, r, c) {
        log.push(['place', i, r, c]);
        state.board = placePiece(state.board, state.tray[i], r, c);
        const tr = state.tray.slice();
        tr[i] = null;
        state.tray = tr;
        return [{ type: 'placed' }];
      },
      swap(i) {
        log.push(['swap', i]);
        const tr = state.tray.slice();
        tr[i] = piece('dot', 100 + log.length);
        state.tray = tr;
      },
    },
  };
}

/**
 * Fake renderer. `withHook`: also offers addFrameHook/requestFrame/isRunning like the real one, and
 * `frame(t)` runs the hooks the way the real renderer does at the start of each frame.
 */
function makeRenderer({ withHook = false, env = null } = {}) {
  const calls = [];
  let busy = false;
  const frameHooks = [];
  const r = {
    calls,
    requested: 0,
    drags: () => calls.filter((c) => c[0] === 'setDrag').map((c) => c[1]),
    lastDrag: () => {
      const d = calls.filter((c) => c[0] === 'setDrag');
      return d.length ? d[d.length - 1][1] : undefined;
    },
    count: (name) => calls.filter((c) => c[0] === name).length,
    setBusy: (b) => {
      busy = b;
    },
    // The input reuses one Drag object; record a copy like the real renderer copies the fields.
    setDrag(d) {
      calls.push(['setDrag', d ? { ...d } : d]);
    },
    cancelDrag() {
      calls.push(['cancelDrag']);
    },
    isBusy: () => {
      calls.push(['isBusy']);
      return busy;
    },
  };
  if (withHook) {
    r.addFrameHook = (fn) => {
      frameHooks.push(fn);
      return () => frameHooks.splice(frameHooks.indexOf(fn), 1);
    };
    r.requestFrame = () => {
      r.requested++;
    };
    r.isRunning = () => true;
    r.hookCount = () => frameHooks.length;
    /** One renderer frame: hooks run first (with the clock advanced by ms). */
    r.frame = (ms = 16) => {
      if (env) env.advance(ms);
      const t = env ? env.win.performance.now() : 0;
      let more = false;
      for (const fn of frameHooks.slice()) if (fn(t)) more = true;
      return more;
    };
  }
  return r;
}

function setup(opts = {}) {
  const env = makeEnv(opts.env);
  const game = makeGame(opts.tray);
  const renderer = makeRenderer({ withHook: !!opts.hook, env });
  const hooks = [];
  let locked = false;
  const input = createInput({
    canvas: env.canvas,
    getState: () => game.state,
    getLayout: () => env.layout,
    renderer,
    actions: game.actions,
    isLocked: () => locked,
    hooks: {
      onPickup: (p) => hooks.push(['pickup', p.uid]),
      onSnap: (r, c, v) => hooks.push(['snap', r, c, v]),
      onDrop: (v) => hooks.push(['drop', v]),
      onCancel: () => hooks.push(['cancel']),
    },
  });
  const L = env.layout;
  const client = (x, y) => ({ clientX: x + env.rectLeft, clientY: y + env.rectTop });
  /** Canvas point at the centre of the top-left cell of the piece in slot i (tray pitch). */
  const slotGrab = (i) => {
    const p = game.state.tray[i];
    const o = pieceOriginInSlot(L, i, p);
    return { x: o.x + o.cell * 0.5, y: o.y + o.cell * 0.5 };
  };
  const api = {
    env, game, renderer, hooks, input, L,
    lock: (v) => {
      locked = v;
    },
    down(x, y, props = {}) {
      const e = pointer('pointerdown', { ...client(x, y), ...props });
      env.canvas.dispatchEvent(e);
      return e;
    },
    move(x, y, props = {}) {
      const e = pointer('pointermove', { ...client(x, y), ...props });
      env.win.dispatchEvent(e);
      return e;
    },
    up(x, y, props = {}) {
      env.win.dispatchEvent(pointer('pointerup', { ...client(x, y), ...props }));
      // Browsers release implicit/explicit capture after pointerup.
      const id = props.pointerId ?? 1;
      if (env.captured.has(id)) {
        env.captured.delete(id);
        env.canvas.dispatchEvent(pointer('lostpointercapture', { pointerId: id }));
      }
    },
    key(k, props) {
      const e = key(k, props);
      env.win.dispatchEvent(e);
      return e;
    },
    slotGrab,
    /** Mouse: drag slot i so the piece's top-left lands on (r, c), with a few intermediate moves. */
    mouseDrag(i, r, c, { release = true } = {}) {
      const g = slotGrab(i);
      api.down(g.x, g.y);
      const tx = L.board.x + (c + 0.5) * L.board.cell;
      const ty = L.board.y + (r + 0.5) * L.board.cell;
      for (let k = 1; k <= 4; k++) api.move(g.x + ((tx - g.x) * k) / 4, g.y + ((ty - g.y) * k) / 4);
      if (release) api.up(tx, ty);
      return { x: tx, y: ty };
    },
    /** Touch: finger position that puts the lifted piece's top-left exactly on (r, c). */
    touchPoint(p, r, c) {
      const cell = L.board.cell;
      return {
        x: L.board.x + c * cell + (p.cols * cell) / 2,
        y: L.board.y + r * cell + p.rows * cell + liftGap(p.rows, cell),
      };
    },
    touchDrag(i, r, c, { release = true, pointerId = 7 } = {}) {
      const p = game.state.tray[i];
      const g = slotGrab(i);
      const t = { pointerType: 'touch', pointerId };
      api.down(g.x, g.y, t);
      env.advance(PICKUP_EASE_MS + 10); // past the pickup ease
      const target = api.touchPoint(p, r, c);
      for (let k = 1; k <= 5; k++) api.move(g.x + ((target.x - g.x) * k) / 5, g.y + ((target.y - g.y) * k) / 5, t);
      if (release) api.up(target.x, target.y, t);
      return target;
    },
  };
  return api;
}

let h;
afterEach(() => {
  if (h) h.input.destroy();
  h = null;
});

// ---- tests --------------------------------------------------------------------------------------

describe('canvas guards', () => {
  test('sets touch-action etc. and restores them on destroy', () => {
    h = setup();
    assert.equal(h.env.styles.get('touch-action'), 'none');
    assert.equal(h.env.styles.get('-webkit-touch-callout'), 'none');
    assert.equal(h.env.styles.get('user-select'), 'none');
    h.input.destroy();
    assert.equal(h.env.styles.get('touch-action'), 'auto');
    assert.equal(h.env.styles.has('-webkit-touch-callout'), false);
  });
  test('touch, context menu and selection defaults are prevented on the canvas', () => {
    h = setup();
    for (const type of ['touchstart', 'touchmove', 'touchend', 'contextmenu', 'selectstart', 'dblclick']) {
      const e = new Event(type, { cancelable: true });
      h.env.canvas.dispatchEvent(e);
      assert.ok(e.defaultPrevented, type);
    }
    // pointerdown too (no focus steal / selection / compat mouse events)
    assert.ok(h.down(5, 5).defaultPrevented);
  });
  test('destroy removes every listener', () => {
    h = setup();
    h.input.destroy();
    const g = h.slotGrab(0);
    h.down(g.x, g.y);
    h.key('1');
    assert.equal(h.renderer.calls.length, 0);
    assert.equal(h.hooks.length, 0);
  });
});

describe('mouse drag', () => {
  test('drag-and-place from each slot', () => {
    h = setup();
    const targets = [[0, 0], [5, 6], [7, 0]];
    for (let i = 0; i < 3; i++) {
      const [r, c] = targets[i];
      h.mouseDrag(i, r, c);
      assert.deepEqual(h.game.log.at(-1), ['place', i, r, c]);
      assert.equal(h.game.state.tray[i], null);
    }
    assert.deepEqual(h.hooks.filter((x) => x[0] === 'drop'), [['drop', true], ['drop', true], ['drop', true]]);
    assert.equal(h.renderer.lastDrag(), null);
    assert.equal(h.renderer.count('cancelDrag'), 0);
    assert.equal(h.env.captured.size, 0);
  });
  test('pickup is instant on pointerdown and the grabbed spot stays under the cursor', () => {
    h = setup();
    const g = h.slotGrab(1); // o2 grabbed at its top-left cell centre
    h.down(g.x, g.y);
    assert.deepEqual(h.hooks[0], ['pickup', 2]);
    const d = h.renderer.lastDrag();
    assert.equal(d.source, 'pointer');
    assert.equal(d.trayIndex, 1);
    const cell = h.L.board.cell;
    assert.ok(Math.abs(d.x - (g.x - cell / 2)) < 1e-9 && Math.abs(d.y - (g.y - cell / 2)) < 1e-9);
    h.move(200, 100);
    const d2 = h.renderer.lastDrag();
    assert.ok(Math.abs(d2.x - (200 - cell / 2)) < 1e-9, '1:1 follow');
    assert.ok(Math.abs(d2.y - (100 - cell / 2)) < 1e-9);
  });
  test('whole slot rect is the hit area, empty slots and non-left buttons do nothing', () => {
    h = setup();
    const s = h.L.tray.slots[2];
    h.down(s.x + 2, s.y + s.height - 2); // far corner of the slot
    assert.deepEqual(h.hooks[0], ['pickup', 3]);
    h.up(s.x + 2, s.y + s.height - 2);
    h.hooks.length = 0;
    h.mouseDrag(0, 3, 3);
    h.hooks.length = 0;
    const g = h.L.tray.slots[0];
    h.down(g.x + 10, g.y + 10);
    assert.equal(h.hooks.length, 0, 'empty slot');
    h.up(g.x + 10, g.y + 10);
    const g1 = h.slotGrab(1);
    h.down(g1.x, g1.y, { button: 2 });
    assert.equal(h.hooks.length, 0, 'right button');
    h.down(10, 10); // on the board, not the tray
    assert.equal(h.hooks.length, 0);
  });
  test('tap without movement puts the piece back quietly', () => {
    h = setup();
    const g = h.slotGrab(0);
    h.down(g.x, g.y);
    h.move(g.x + 3, g.y + 2);
    h.up(g.x + 3, g.y + 2);
    assert.equal(h.game.log.length, 0);
    assert.equal(h.renderer.count('cancelDrag'), 1);
    assert.deepEqual(h.hooks, [['pickup', 1], ['cancel']]);
  });
  test('invalid drop returns to the tray with onDrop(false)', () => {
    h = setup();
    h.game.state.board = placePiece(h.game.state.board, piece('o3', 50), 2, 2);
    h.mouseDrag(1, 3, 3);
    assert.equal(h.game.log.length, 0);
    assert.equal(h.renderer.count('cancelDrag'), 1);
    assert.deepEqual(h.hooks.at(-1), ['drop', false]);
    assert.ok(h.game.state.tray[1]);
  });
  test('dropping off the board back over the tray is a quiet put-back', () => {
    h = setup();
    const g = h.slotGrab(0);
    h.down(g.x, g.y);
    const s = h.L.tray.slots[2];
    h.move(s.x + 20, s.y + 40);
    h.up(s.x + 20, s.y + 40);
    assert.deepEqual(h.hooks.at(-1), ['cancel']);
  });
  test('dropping off the board above it is a failed drop', () => {
    h = setup({ env: { height: 700 } });
    const g = h.slotGrab(0);
    h.down(g.x, g.y);
    h.move(g.x, -50);
    h.up(g.x, -50);
    assert.deepEqual(h.hooks.at(-1), ['drop', false]);
  });
  test('forgiving snap: near-miss next to a hole lands in the hole', () => {
    h = setup();
    let b = h.game.state.board;
    // Fill row 4 except col 3.
    for (let c = 0; c < 8; c++) if (c !== 3) b = placePiece(b, piece('dot', 60 + c), 4, c);
    h.game.state.board = b;
    const g = h.slotGrab(0);
    h.down(g.x, g.y);
    const cell = h.L.board.cell;
    // Top-left 0.55 cell right of the hole → nearest is col 4 (filled) → snaps to col 3.
    const x = h.L.board.x + (3.55 + 0.5) * cell;
    const y = h.L.board.y + (4 + 0.5) * cell;
    h.move(x, y);
    assert.deepEqual(h.hooks.at(-1), ['snap', 4, 3, true]);
    h.up(x, y);
    assert.deepEqual(h.game.log.at(-1), ['place', 0, 4, 3]);
  });
  test('onSnap fires only when the snapped cell changes', () => {
    h = setup();
    const g = h.slotGrab(0);
    h.down(g.x, g.y);
    const cell = h.L.board.cell;
    const at = (c, dx) => [h.L.board.x + (c + 0.5 + dx) * cell, h.L.board.y + 2.5 * cell];
    for (const dx of [0, 0.1, -0.1, 0.2, 0.05]) h.move(...at(2, dx));
    // Resting on the 2|3 boundary with jitter must not flicker.
    for (let i = 0; i < 20; i++) h.move(...at(2, 0.5 + (i % 2 ? 0.04 : -0.04)));
    const snaps = h.hooks.filter((x) => x[0] === 'snap');
    assert.deepEqual(snaps, [['snap', 2, 2, true]]);
    h.move(...at(3, 0));
    assert.deepEqual(h.hooks.at(-1), ['snap', 2, 3, true]);
    h.move(10, 1000); // off-board
    assert.deepEqual(h.hooks.at(-1), ['snap', null, null, false]);
  });
  test('tracks the pointer outside the canvas (window listeners + capture)', () => {
    h = setup();
    const g = h.slotGrab(0);
    h.down(g.x, g.y);
    assert.ok(h.env.captured.has(1));
    h.move(-200, 2000);
    const d = h.renderer.lastDrag();
    assert.ok(d.x < -200 && d.y > 1900);
    assert.equal(d.row, null);
  });
});

describe('touch drag', () => {
  test('piece floats ~1.75 cells above the finger, centred, after easing in', () => {
    h = setup();
    const g = h.slotGrab(2); // i3h, 1x3
    const t = { pointerType: 'touch', pointerId: 7 };
    h.down(g.x, g.y, t);
    const first = h.renderer.lastDrag();
    const cell = h.L.board.cell;
    // Starts at the grab point (no jump)...
    assert.ok(Math.abs(first.x - (g.x - cell / 2)) < 1e-9);
    // ...eases over a few frames...
    const ys = [];
    for (let i = 0; i < 12; i++) {
      h.env.frames(1);
      ys.push(h.renderer.lastDrag().y);
    }
    for (let i = 1; i < ys.length; i++) assert.ok(ys[i] <= ys[i - 1] + 1e-9, 'monotonic lift');
    const d = h.renderer.lastDrag();
    assert.ok(Math.abs(d.x - (g.x - 1.5 * cell)) < 1e-6, 'centred horizontally');
    assert.ok(Math.abs(g.y - (d.y + cell) - liftGap(1, cell)) < 1e-6, 'bottom edge lifted');
    // ...and then follows 1:1.
    h.move(g.x - 30, g.y - 100, t);
    const d2 = h.renderer.lastDrag();
    assert.ok(Math.abs(d2.x - (d.x - 30)) < 1e-6 && Math.abs(d2.y - (d.y - 100)) < 1e-6);
  });
  test('every corner and the bottom row are reachable with the finger on the canvas', () => {
    for (const [shape, r, c] of [['o3', 5, 5], ['o3', 0, 0], ['o3', 0, 5], ['o3', 5, 0], ['i5v', 3, 7], ['i5h', 7, 3],
      ['dot', 7, 7], ['dot', 7, 0]]) {
      h = setup({ tray: [piece(shape, 1), piece('dot', 2), piece('dot', 3)] });
      const target = h.touchDrag(0, r, c);
      assert.deepEqual(h.game.log.at(-1), ['place', 0, r, c], `${shape} at ${r},${c}`);
      assert.ok(target.y <= h.L.height && target.y >= 0, 'finger stays on the canvas');
      h.input.destroy();
    }
  });
  test('second finger cancels the drag; a fresh drag works afterwards', () => {
    h = setup();
    h.touchDrag(0, 3, 3, { release: false });
    h.down(10, 10, { pointerType: 'touch', pointerId: 8, isPrimary: false });
    assert.deepEqual(h.hooks.at(-1), ['cancel']);
    assert.equal(h.renderer.count('cancelDrag'), 1);
    // lifting both fingers is harmless
    h.up(10, 10, { pointerType: 'touch', pointerId: 8 });
    h.up(10, 10, { pointerType: 'touch', pointerId: 7 });
    assert.equal(h.game.log.length, 0);
    h.touchDrag(0, 3, 3);
    assert.deepEqual(h.game.log.at(-1), ['place', 0, 3, 3]);
  });
  test('pointercancel, lost capture and blur cancel cleanly', () => {
    for (const kill of [
      (x) => x.env.win.dispatchEvent(pointer('pointercancel', { pointerId: 7, pointerType: 'touch' })),
      (x) => x.env.canvas.dispatchEvent(pointer('lostpointercapture', { pointerId: 7 })),
      (x) => x.env.win.dispatchEvent(new Event('blur')),
      (x) => {
        x.env.doc.visibilityState = 'hidden';
        x.env.doc.dispatchEvent(new Event('visibilitychange'));
      },
    ]) {
      h = setup();
      h.touchDrag(0, 3, 3, { release: false });
      kill(h);
      assert.deepEqual(h.hooks.at(-1), ['cancel']);
      assert.equal(h.renderer.count('cancelDrag'), 1);
      h.up(100, 100, { pointerType: 'touch', pointerId: 7 }); // late up must not place
      assert.equal(h.game.log.length, 0);
      h.env.doc.visibilityState = 'visible';
      h.touchDrag(1, 0, 0, { pointerId: 9 });
      assert.deepEqual(h.game.log.at(-1), ['place', 1, 0, 0]);
      h.input.destroy();
    }
  });
  test('lock turning true mid-drag cancels on the next frame; locked input is ignored', () => {
    h = setup();
    h.touchDrag(0, 3, 3, { release: false });
    h.lock(true);
    h.env.frames(1);
    assert.deepEqual(h.hooks.at(-1), ['cancel']);
    const n = h.hooks.length;
    const g = h.slotGrab(1);
    h.down(g.x, g.y);
    assert.equal(h.hooks.length, n);
    h.key('2');
    assert.equal(h.hooks.length, n);
    h.lock(false);
    h.mouseDrag(1, 0, 0);
    assert.deepEqual(h.game.log.at(-1), ['place', 1, 0, 0]);
  });
  test('the piece vanishing from the tray (new game) cancels the drag', () => {
    h = setup();
    h.touchDrag(0, 3, 3, { release: false });
    h.game.state.tray = [piece('dot', 90), piece('dot', 91), piece('dot', 92)];
    h.env.frames(1);
    assert.deepEqual(h.hooks.at(-1), ['cancel']);
  });
  test('address bar collapsing/expanding mid-drag keeps the drag; the piece stays under the finger', () => {
    for (const hook of [false, true]) {
      for (const dh of [56, -48, 90]) {
        h = setup({ hook, tray: [piece('o2', 1), piece('dot', 2), piece('dot', 3)] });
        const t = { pointerType: 'touch', pointerId: 7 };
        const finger = h.touchDrag(0, 3, 3, { release: false });
        if (hook) h.renderer.frame(16);
        else h.env.frames(1);
        const before = h.renderer.lastDrag();
        const L0 = h.env.layout;
        assert.equal(before.valid, true);
        h.env.resize(390, 554 + dh);
        const L1 = h.env.layout;
        assert.notEqual(L1.board.y, L0.board.y, 'precondition: the board moved');
        if (hook) h.renderer.frame(16);
        else h.env.frames(1);
        assert.equal(h.hooks.filter((x) => x[0] === 'cancel').length, 0, `dh ${dh}: not cancelled`);
        const d = h.renderer.lastDrag();
        // Same finger, same client point: the piece keeps its place relative to the finger.
        const cell = L1.board.cell;
        assert.ok(Math.abs(d.x - (finger.x - cell)) < 1e-6, `dh ${dh}: x under the finger`);
        assert.ok(Math.abs(finger.y - (d.y + 2 * cell) - liftGap(2, cell)) < 1e-6, `dh ${dh}: lifted the same`);
        // The ghost follows the new geometry, and the release goes exactly where it is.
        // (Hysteresis may keep the previous cell while it is still within reach: no flicker.)
        const fy = (d.y - L1.board.y) / cell;
        const fx = (d.x - L1.board.x) / cell;
        assert.equal(d.valid, true);
        assert.ok(Math.abs(d.row - fy) <= 0.7 && Math.abs(d.col - fx) <= 0.7, `dh ${dh}: ghost re-mapped near the piece`);
        h.up(finger.x, finger.y, t);
        assert.deepEqual(h.game.log, [['place', 0, d.row, d.col]], `dh ${dh}: placed at the ghost`);
        h.input.destroy();
      }
    }
  });
  test('a modest height change during a mouse drag is re-mapped too', () => {
    h = setup({ tray: [piece('dot', 1), piece('dot', 2), piece('dot', 3)] });
    h.mouseDrag(0, 2, 2, { release: false });
    h.env.resize(390, 600);
    h.env.frames(1);
    assert.equal(h.hooks.filter((x) => x[0] === 'cancel').length, 0);
  });
  test('width change, rotation or a big re-scale mid-drag still cancels', () => {
    for (const [w, ht] of [[400, 554], [554, 390], [390, 900], [390, 380]]) {
      h = setup();
      h.touchDrag(0, 3, 3, { release: false });
      h.env.resize(w, ht);
      h.env.frames(1);
      assert.deepEqual(h.hooks.at(-1), ['cancel'], `${w}x${ht}`);
      h.input.destroy();
    }
  });
  test('a layout change (rotation/resize) cancels a pointer drag', () => {
    h = setup();
    h.touchDrag(0, 3, 3, { release: false });
    h.env.layout = computeLayout(500, 700, 1);
    h.L.board = h.env.layout.board; // keep helper in sync (unused after)
    h.env.frames(1);
    assert.deepEqual(h.hooks.at(-1), ['cancel']);
  });
});

describe('api', () => {
  test('cancel() puts the piece back silently', () => {
    h = setup();
    h.touchDrag(0, 3, 3, { release: false });
    const n = h.hooks.length;
    h.input.cancel();
    assert.equal(h.hooks.length, n);
    assert.equal(h.renderer.count('cancelDrag'), 1);
    h.up(1, 1, { pointerType: 'touch', pointerId: 7 });
    assert.equal(h.game.log.length, 0);
  });
  test('throwing hooks never leave a stuck drag', () => {
    const env = makeEnv();
    const game = makeGame();
    const renderer = makeRenderer();
    const errors = console.error;
    console.error = () => {};
    try {
      const input = createInput({
        canvas: env.canvas, getState: () => game.state, getLayout: () => env.layout, renderer,
        actions: game.actions, isLocked: () => false,
        hooks: { onPickup: () => { throw new Error('x'); }, onSnap: () => { throw new Error('y'); } },
      });
      const o = pieceOriginInSlot(env.layout, 0, game.state.tray[0]);
      const b = env.layout.board;
      env.canvas.dispatchEvent(pointer('pointerdown', { clientX: o.x + 2, clientY: o.y + 2 + 100 }));
      env.win.dispatchEvent(pointer('pointermove', { clientX: b.x + 10, clientY: b.y + 10 + 100 }));
      env.win.dispatchEvent(pointer('pointerup', { clientX: b.x + 10, clientY: b.y + 10 + 100 }));
      assert.deepEqual(game.log.at(-1), ['place', 0, 0, 0]);
      input.destroy();
    } finally {
      console.error = errors;
    }
  });
});

describe('swap mode', () => {
  test('tap on a piece swaps it; drags are disabled', () => {
    h = setup();
    h.input.setSwapMode(true);
    const g = h.slotGrab(1);
    h.down(g.x, g.y);
    h.up(g.x + 4, g.y + 4);
    assert.deepEqual(h.game.log, [['swap', 1]]);
    assert.equal(h.hooks.length, 0, 'no pickup in swap mode');
    assert.equal(h.renderer.calls.length, 0, 'no drag shown');
    // A drag in swap mode does nothing.
    h.mouseDrag(0, 3, 3);
    assert.deepEqual(h.game.log, [['swap', 1]]);
    // Empty slot does nothing.
    h.game.state.tray = [null, h.game.state.tray[1], h.game.state.tray[2]];
    const s = h.L.tray.slots[0];
    h.down(s.x + 10, s.y + 10);
    h.up(s.x + 10, s.y + 10);
    assert.deepEqual(h.game.log, [['swap', 1]]);
  });
  test('entering swap mode cancels a held piece; leaving re-enables drags', () => {
    h = setup();
    h.touchDrag(0, 3, 3, { release: false });
    h.input.setSwapMode(true);
    assert.equal(h.renderer.count('cancelDrag'), 1);
    h.up(1, 1, { pointerType: 'touch', pointerId: 7 });
    assert.equal(h.game.log.length, 0);
    h.input.setSwapMode(false);
    h.mouseDrag(0, 3, 3);
    assert.deepEqual(h.game.log.at(-1), ['place', 0, 3, 3]);
  });
  test('keys 1-3 swap in swap mode', () => {
    h = setup();
    h.input.setSwapMode(true);
    h.key('3');
    assert.deepEqual(h.game.log, [['swap', 2]]);
  });
});

describe('nothing ever waits', () => {
  test('a busy renderer is never consulted: the release places in the same task', () => {
    h = setup();
    h.renderer.setBusy(true);
    const g = h.slotGrab(0);
    h.down(g.x, g.y);
    assert.deepEqual(h.hooks[0], ['pickup', 1], 'immediate pickup');
    const cell = h.L.board.cell;
    const x = h.L.board.x + 2.5 * cell;
    const y = h.L.board.y + 6.5 * cell;
    h.move(x, y);
    h.up(x, y);
    assert.deepEqual(h.game.log, [['place', 0, 6, 2]], 'placed before up() returned');
    assert.deepEqual(h.hooks.at(-1), ['drop', true]);
    assert.equal(h.renderer.count('isBusy'), 0, 'isBusy() is never asked');
    assert.equal(h.renderer.lastDrag(), null);
  });
  test('back-to-back placements with zero delay all commit at once', () => {
    h = setup({ tray: [piece('dot', 1), piece('dot', 2), piece('dot', 3)] });
    h.renderer.setBusy(true);
    const spots = [[7, 0], [7, 1], [7, 2]];
    for (let i = 0; i < 3; i++) {
      h.mouseDrag(i, ...spots[i]);
      assert.deepEqual(h.game.log.at(-1), ['place', i, ...spots[i]], `move ${i} committed immediately`);
    }
    assert.equal(h.game.log.length, 3);
    assert.equal(h.renderer.count('cancelDrag'), 0);
    assert.equal(h.env.pendingFrames() <= 1, true);
  });
  test('swap tap applies immediately even while the renderer is busy', () => {
    h = setup();
    h.input.setSwapMode(true);
    h.renderer.setBusy(true);
    const g = h.slotGrab(2);
    h.down(g.x, g.y);
    h.up(g.x, g.y);
    assert.deepEqual(h.game.log, [['swap', 2]]);
  });
});

describe('renderer frame hook (freshest position per frame)', () => {
  test('registers one hook and removes it on destroy', () => {
    h = setup({ hook: true });
    assert.equal(h.renderer.hookCount(), 1);
    h.input.destroy();
    assert.equal(h.renderer.hookCount(), 0);
  });
  test('pickup is published at once; moves only store the position until the frame', () => {
    h = setup({ hook: true });
    const g = h.slotGrab(1);
    h.down(g.x, g.y);
    assert.equal(h.renderer.count('setDrag'), 1, 'pickup shown on the next frame');
    const first = h.renderer.lastDrag();
    assert.ok(Number.isFinite(first.ax) && Number.isFinite(first.ay), 'grab anchor sent');
    const n = h.renderer.calls.length;
    const req = h.renderer.requested;
    h.move(150, 120);
    h.move(160, 130);
    h.move(170, 140);
    assert.equal(h.renderer.calls.length, n, 'handlers do not touch the renderer');
    assert.ok(h.renderer.requested > req, 'a frame was requested');
    h.renderer.frame(PICKUP_EASE_MS + 30);
    const d = h.renderer.lastDrag();
    const cell = h.L.board.cell;
    assert.ok(Math.abs(d.x - (170 - cell / 2)) < 1e-9 && Math.abs(d.y - (140 - cell / 2)) < 1e-9, 'latest move drawn');
    assert.equal(h.renderer.drags().length, 2, 'one update for three moves');
    // No new input → the hook adds nothing and asks for no more frames.
    assert.equal(h.renderer.frame(), false);
    assert.equal(h.renderer.drags().length, 2);
  });
  test('the hook keeps frames coming only while the lift eases in and the hold has not armed yet', () => {
    h = setup({ hook: true });
    const g = h.slotGrab(0);
    h.down(g.x, g.y, { pointerType: 'touch', pointerId: 4 });
    assert.equal(h.renderer.frame(16), true);
    assert.equal(h.renderer.frame(PICKUP_EASE_MS + 10), true, 'eased in, but not armed yet');
    assert.equal(h.renderer.frame(ARM_MS - PICKUP_EASE_MS), false, 'armed and settled: idle');
    // A drag that moved past the slop is armed at once, so it stops after the ease alone.
    h.input.destroy();
    h = setup({ hook: true });
    h.down(g.x, g.y, { pointerType: 'touch', pointerId: 4 });
    h.move(g.x, g.y - TAP_SLOP_PX - 2, { pointerType: 'touch', pointerId: 4 });
    assert.equal(h.renderer.frame(16), true);
    assert.equal(h.renderer.frame(PICKUP_EASE_MS + 10), false);
  });
  test('release uses the release point even if no frame ran since the last move', () => {
    h = setup({ hook: true });
    const g = h.slotGrab(0);
    h.down(g.x, g.y);
    h.renderer.frame(PICKUP_EASE_MS + 30);
    const cell = h.L.board.cell;
    h.move(h.L.board.x + 1.5 * cell, h.L.board.y + 1.5 * cell);
    const x = h.L.board.x + 4.5 * cell;
    const y = h.L.board.y + 5.5 * cell;
    h.move(x, y);
    h.up(x, y);
    assert.deepEqual(h.game.log, [['place', 0, 5, 4]]);
    assert.deepEqual(h.hooks.at(-1), ['drop', true]);
  });
  test('watchdogs run in the renderer frame: lock, vanished piece, layout change', () => {
    for (const kill of [
      (x) => x.lock(true),
      (x) => { x.game.state.tray = [piece('dot', 90), piece('dot', 91), piece('dot', 92)]; },
      (x) => { x.env.layout = computeLayout(500, 700, 1); },
    ]) {
      h = setup({ hook: true });
      h.touchDrag(0, 3, 3, { release: false });
      kill(h);
      h.renderer.frame();
      assert.deepEqual(h.hooks.at(-1), ['cancel']);
      assert.equal(h.renderer.count('cancelDrag'), 1);
      h.input.destroy();
    }
  });
  test('falls back to handler-time updates when the renderer is not running', () => {
    h = setup({ hook: true });
    h.renderer.isRunning = () => false;
    const g = h.slotGrab(1);
    h.down(g.x, g.y);
    h.move(200, 100);
    const cell = h.L.board.cell;
    assert.ok(Math.abs(h.renderer.lastDrag().x - (200 - cell / 2)) < 1e-9);
  });
});

describe('keyboard', () => {
  test('1 picks up at the valid spot nearest the centre, arrows move, Enter places', () => {
    h = setup();
    h.key('2'); // o2
    let d = h.renderer.lastDrag();
    assert.equal(d.source, 'keyboard');
    assert.equal(d.trayIndex, 1);
    assert.deepEqual([d.row, d.col, d.valid], [3, 3, true]);
    const cell = h.L.board.cell;
    assert.equal(d.x, h.L.board.x + 3 * cell);
    for (let i = 0; i < 10; i++) h.key('ArrowDown');
    for (let i = 0; i < 10; i++) h.key('ArrowRight');
    d = h.renderer.lastDrag();
    assert.deepEqual([d.row, d.col], [6, 6], 'clamped to the board');
    const e = h.key('Enter');
    assert.ok(e.defaultPrevented);
    assert.deepEqual(h.game.log, [['place', 1, 6, 6]]);
    assert.equal(h.renderer.lastDrag(), null);
  });
  test('cursor is remembered; invalid Enter keeps the piece held; Esc cancels', () => {
    h = setup();
    h.key('1');
    h.key('ArrowUp');
    h.key('ArrowUp');
    h.key('ArrowUp'); // dot at (0,3)
    h.key(' ');
    assert.deepEqual(h.game.log, [['place', 0, 0, 3]]);
    h.key('3'); // i3h starts nearest to the remembered (0,3) → (0,4)? (0,3) is filled
    let d = h.renderer.lastDrag();
    assert.equal(d.valid, true);
    assert.equal(d.row, 0);
    h.key('ArrowLeft');
    h.key('ArrowLeft');
    h.key('ArrowLeft');
    h.key('ArrowLeft'); // (0,0..2) overlaps (0,3)? i3h at col 0 covers 0-2 → valid; col 1 covers 1-3 → invalid
    h.key('ArrowRight');
    d = h.renderer.lastDrag();
    assert.deepEqual([d.row, d.col, d.valid], [0, 1, false]);
    h.key('Enter');
    assert.equal(h.game.log.length, 1, 'invalid Enter does nothing');
    assert.equal(h.renderer.lastDrag().trayIndex, 2, 'still held');
    h.key('Escape');
    assert.equal(h.renderer.count('cancelDrag'), 1);
    assert.deepEqual(h.hooks.at(-1), ['cancel']);
  });
  test('shift+arrow jumps over filled cells to the next valid placement', () => {
    h = setup();
    let b = h.game.state.board;
    // Rows 4 and 5 are full: plain ArrowDown from row 3 lands on an invalid spot, Shift skips it.
    for (const r of [4, 5]) for (let c = 0; c < 8; c++) b = placePiece(b, piece('dot', 70 + r * 8 + c), r, c);
    h.game.state.board = b;
    h.key('1');
    let d = h.renderer.lastDrag();
    assert.deepEqual([d.row, d.col, d.valid], [3, 3, true]);
    h.key('ArrowDown');
    d = h.renderer.lastDrag();
    assert.deepEqual([d.row, d.col, d.valid], [4, 3, false]);
    h.key('ArrowUp');
    h.key('ArrowDown', { shiftKey: true });
    d = h.renderer.lastDrag();
    assert.deepEqual([d.row, d.col, d.valid], [6, 3, true]);
    // Nothing valid further down than row 7 → Shift+Down at the bottom falls back to a clamped step.
    h.key('ArrowDown', { shiftKey: true });
    h.key('ArrowDown', { shiftKey: true });
    d = h.renderer.lastDrag();
    assert.deepEqual([d.row, d.col, d.valid], [7, 3, true]);
  });
  test('same digit again puts the piece back; another digit switches piece', () => {
    h = setup();
    h.key('1');
    h.key('3');
    assert.equal(h.renderer.lastDrag().trayIndex, 2);
    h.key('3');
    assert.equal(h.renderer.count('cancelDrag'), 2);
  });
  test('ignored in form controls, with modifiers, while locked; Enter/Space on buttons belong to them', () => {
    h = setup();
    h.key('1', { target: { tagName: 'INPUT' } });
    h.key('1', { ctrlKey: true });
    h.lock(true);
    h.key('1');
    h.lock(false);
    assert.equal(h.renderer.calls.length, 0);
    h.key('1', { target: { tagName: 'BUTTON' } }); // digits still work with a button focused
    assert.equal(h.renderer.lastDrag().source, 'keyboard');
    h.key('Enter', { target: { tagName: 'BUTTON' } });
    assert.equal(h.game.log.length, 0);
    h.key('Enter');
    assert.equal(h.game.log.length, 1);
  });
  test('a pointer pickup of the same piece takes over the keyboard drag', () => {
    h = setup();
    h.key('1');
    const g = h.slotGrab(0);
    h.down(g.x, g.y);
    assert.equal(h.renderer.count('cancelDrag'), 0);
    assert.equal(h.renderer.lastDrag().source, 'pointer');
    h.key('ArrowLeft'); // keyboard is ignored during a pointer drag
    assert.equal(h.renderer.lastDrag().source, 'pointer');
    h.key('Escape');
    assert.deepEqual(h.hooks.at(-1), ['cancel']);
  });
});

// ---- what is shown is what happens -----------------------------------------------------------------
// A valid ghost on screen at release always places there; a release without one is a quiet put-back.
// A quick tap (no move past the slop, released before the hold threshold) never shows a valid ghost.
const ARM_MS = inputMath.ARM_HOLD_MS ?? 150;

describe('ghost on screen = what the release does', () => {
  /** Touch press on slot i's grab point, held `holdMs` (frames running), no movement. */
  function touchHold(x, i, holdMs, { hook = false } = {}) {
    const g = x.slotGrab(i);
    const t = { pointerType: 'touch', pointerId: 5 };
    x.down(g.x, g.y, t);
    const step = 16;
    for (let el = 0; el + step <= holdMs; el += step) {
      if (hook) x.renderer.frame(step);
      else x.env.frames(1, step);
    }
    return { g, t };
  }
  const shownValid = (x) => x.renderer.drags().filter((d) => d && d.valid);

  test('touch press held still past the hold threshold shows the ghost and the release places there', () => {
    // The reported case: a 2×2 in the left slot, touch lift alone carries it onto rows 6–7, cols 0–1.
    h = setup({ tray: [piece('o2', 1), piece('dot', 2), piece('o2', 3)] });
    const { g, t } = touchHold(h, 0, ARM_MS + 40);
    const d = h.renderer.lastDrag();
    assert.deepEqual([d.row, d.col, d.valid], [6, 0, true], 'precondition: valid ghost on screen');
    h.up(g.x, g.y, t);
    assert.deepEqual(h.game.log, [['place', 0, 6, 0]], 'placed exactly where the ghost was');
    assert.deepEqual(h.hooks.at(-1), ['drop', true]);
  });
  test('same with a few px of finger wobble, right slot, frame-hook renderer', () => {
    h = setup({ tray: [piece('dot', 1), piece('dot', 2), piece('o2', 3)], hook: true });
    const { g, t } = touchHold(h, 2, ARM_MS + 40, { hook: true });
    h.move(g.x + 5, g.y - 4, t);
    h.renderer.frame(16);
    const d = h.renderer.lastDrag();
    assert.equal(d.valid, true, 'precondition: valid ghost on screen');
    h.up(g.x + 5, g.y - 4, t);
    assert.deepEqual(h.game.log, [['place', 2, d.row, d.col]]);
  });
  test('a quick tap never shows a valid ghost and never places (touch and mouse)', () => {
    for (const pointerType of ['touch', 'mouse']) {
      for (const hook of [false, true]) {
        h = setup({ tray: [piece('o2', 1), piece('dot', 2), piece('o2', 3)], hook });
        const g = h.slotGrab(0);
        const t = { pointerType, pointerId: 5 };
        h.down(g.x, g.y, t);
        for (let el = 16; el < ARM_MS - 20; el += 16) {
          if (hook) h.renderer.frame(16);
          else h.env.frames(1, 16);
        }
        h.move(g.x + 4, g.y + 3, t);
        if (hook) h.renderer.frame(8);
        assert.deepEqual(shownValid(h), [], `${pointerType}/${hook}: no valid ghost before the hold threshold`);
        assert.equal(h.hooks.filter((x) => x[0] === 'snap' && x[3]).length, 0, 'no valid onSnap either');
        h.up(g.x + 4, g.y + 3, t);
        assert.equal(h.game.log.length, 0, `${pointerType}/${hook}: tap must not place`);
        assert.deepEqual(h.hooks.at(-1), ['cancel']);
        h.input.destroy();
      }
    }
  });
  test('the ghost appears on the first frame at the hold threshold (frames are kept coming until then)', () => {
    h = setup({ tray: [piece('o2', 1), piece('dot', 2), piece('dot', 3)], hook: true });
    const g = h.slotGrab(0);
    h.down(g.x, g.y, { pointerType: 'touch', pointerId: 5 });
    let el = 0;
    let firstValidAt = -1;
    while (el < ARM_MS + 100) {
      const more = h.renderer.frame(10);
      el += 10;
      const d = h.renderer.lastDrag();
      if (d.valid && firstValidAt < 0) firstValidAt = el;
      if (el < ARM_MS) assert.equal(more, true, `frames requested at ${el} ms while not yet armed`);
    }
    assert.ok(firstValidAt >= ARM_MS && firstValidAt < ARM_MS + 10, `ghost at ${firstValidAt} ms`);
    // Once armed and settled, idle again: no more frames requested.
    assert.equal(h.renderer.frame(10), false);
  });
  test('moving past the slop shows the ghost at once, even before the hold threshold', () => {
    h = setup({ tray: [piece('dot', 1), piece('dot', 2), piece('dot', 3)] });
    const g = h.slotGrab(0);
    h.down(g.x, g.y);
    const cell = h.L.board.cell;
    const x = h.L.board.x + 2.5 * cell;
    const y = h.L.board.y + 6.5 * cell;
    h.move(x, y);
    const d = h.renderer.lastDrag();
    assert.deepEqual([d.row, d.col, d.valid], [6, 2, true]);
    h.up(x, y);
    assert.deepEqual(h.game.log, [['place', 0, 6, 2]]);
  });
  test('main-thread lag: a ghost drawn after the finger already lifted does not turn a tap into a drop', () => {
    // [frame that draws the ghost, real lift time] (ms after the press), and whether it places.
    for (const [frameAt, liftAt, placed] of [[ARM_MS + 40, ARM_MS - 30, false], [ARM_MS + 40, ARM_MS + 20, false],
      [ARM_MS + 10, ARM_MS + 30, true]]) {
      h = setup({ tray: [piece('o2', 1), piece('dot', 2), piece('dot', 3)], hook: true });
      const g = h.slotGrab(0);
      const t = { pointerType: 'touch', pointerId: 5 };
      const t0 = h.env.win.performance.now();
      h.down(g.x, g.y, { ...t, timeStamp: t0 });
      // The page was busy: this frame (ghost drawn) may run before a lift that already happened is
      // dispatched.
      h.renderer.frame(frameAt);
      assert.equal(h.renderer.lastDrag().valid, true, 'precondition: ghost drawn');
      h.env.advance(Math.max(0, liftAt - frameAt) + 30); // dispatched later still
      h.up(g.x, g.y, { ...t, timeStamp: t0 + liftAt });
      assert.equal(h.game.log.length, placed ? 1 : 0, `ghost at ${frameAt}, lift at ${liftAt} ms`);
      h.input.destroy();
    }
  });
  test('a held press over no valid spot is still a quiet put-back', () => {
    h = setup({ tray: [piece('o2', 1), piece('dot', 2), piece('dot', 3)] });
    // Block rows 5..7, cols 0..2 so the lifted 2×2 has nowhere valid near.
    let b = h.game.state.board;
    for (let r = 4; r < 8; r++) for (let c = 0; c < 3; c++) b = placePiece(b, piece('dot', 200 + r * 8 + c), r, c);
    h.game.state.board = b;
    const { g, t } = touchHold(h, 0, ARM_MS + 40);
    assert.equal(h.renderer.lastDrag().valid, false);
    h.up(g.x, g.y, t);
    assert.equal(h.game.log.length, 0);
    assert.equal(h.game.state.tray[0].uid, 1);
  });
});

/**
 * Sweep, fake DOM, real layout and board rules: every slot × piece size × every reachable target cell,
 * short and long drags, mouse and touch, frame hook on/off, at 320/360/390/430 wide. Each release must
 * do exactly what the last frame showed: valid ghost → placed there; anything else → nothing placed.
 */
describe('release sweep', () => {
  const SHAPES = ['dot', 'i2h', 'i2v', 'o2', 'i3h', 'i3v', 'o3', 'i4h', 'i4v', 'i5h', 'i5v'];
  for (const width of [320, 360, 390, 430]) {
    test(`every release matches the ghost on screen at ${width} wide`, () => {
      let placed = 0;
      let returned = 0;
      for (const hook of [false, true]) {
        for (const pointerType of ['mouse', 'touch']) {
          for (const shape of SHAPES) {
            for (let slot = 0; slot < 3; slot++) {
              const tray = [piece('dot', 1), piece('dot', 2), piece('dot', 3)];
              tray[slot] = piece(shape, 10 + slot);
              const x = setup({ env: { width, height: Math.round(width * 1.42) }, tray, hook });
              const p = tray[slot];
              const cell = x.L.board.cell;
              const g = x.slotGrab(slot);
              const t = { pointerType, pointerId: 3 };
              const lift = pointerType === 'touch';
              // Finger/cursor point that would put the piece's top-left on (r, c) once settled.
              const pointFor = (r, c) => (lift ? x.touchPoint(p, r, c) : {
                x: x.L.board.x + (c + 0.5) * cell, y: x.L.board.y + (r + 0.5) * cell,
              });
              for (let r = -1; r <= 8; r++) {
                for (let c = -1; c <= 8; c++) {
                  for (const kind of ['short', 'long', 'tap']) {
                    x.game.state.tray = tray.slice();
                    x.game.state.board = createBoard();
                    x.game.log.length = 0;
                    x.down(g.x, g.y, t);
                    let target = pointFor(r, c);
                    if (kind === 'tap') target = { x: g.x + ((r * 7 + c) % 9) - 4, y: g.y + ((r * 5 + c) % 7) - 3 };
                    const steps = kind === 'long' ? 6 : 1;
                    const dt = kind === 'tap' ? 10 : kind === 'short' ? 15 : 40;
                    for (let k = 1; k <= steps; k++) {
                      x.env.advance(dt);
                      x.move(g.x + ((target.x - g.x) * k) / steps, g.y + ((target.y - g.y) * k) / steps, t);
                      if (hook) x.renderer.frame(1);
                      else x.env.frames(1, 1);
                    }
                    if (kind === 'long') {
                      // Rest a moment so the ease has settled (what the player sees is final).
                      for (let k = 0; k < 8; k++) if (hook) x.renderer.frame(16); else x.env.frames(1, 16);
                    }
                    const shown = x.renderer.lastDrag();
                    const ghost = shown && shown.valid ? [shown.row, shown.col] : null;
                    x.up(target.x, target.y, t);
                    const places = x.game.log.filter((e) => e[0] === 'place');
                    const where = `${width} ${pointerType} hook=${hook} ${shape} slot ${slot} → (${r},${c}) ${kind}`;
                    if (ghost) {
                      assert.deepEqual(places, [['place', slot, ghost[0], ghost[1]]], `${where}: ghost ${ghost} on screen`);
                      placed++;
                    } else {
                      assert.deepEqual(places, [], `${where}: no ghost on screen, nothing may be placed`);
                      returned++;
                    }
                    if (kind === 'tap') assert.equal(ghost, null, `${where}: a tap never shows a valid ghost`);
                  }
                }
              }
              x.input.destroy();
            }
          }
        }
      }
      assert.ok(placed > 1000 && returned > 100, `exercised both outcomes (placed ${placed}, returned ${returned})`);
    });
  }
});

// Keep canPlace import meaningful: sanity that the fake game uses the real rules.
test('fake game uses the real canPlace', () => {
  assert.equal(canPlace(createBoard(), piece('o3', 1), 6, 6), false);
});
