// Input controller: pointer + keyboard → Drag for the renderer, place/swap actions for the game.
// Dependencies (layout helpers, board rules) are injected so tests can drive it with fakes;
// js/input/input.js binds the real ones.
//
// Latency rules:
// - A drop commits to the game in the same task as the pointerup, always. Nothing waits for an
//   animation: the renderer plays the previous move's effects underneath the next one.
// - Pointer handlers only store the newest position and ask for a frame. When the renderer offers
//   addFrameHook(), the position is turned into a Drag (lift ease, snapping) at the start of the
//   renderer's frame, so every frame draws the freshest input received before it. Renderers without
//   the hook get the Drag straight from the handler.
// - Nothing is allocated per pointer event or per frame.
//
// What is shown is what happens: a pointer drag shows a valid ghost only once it is "armed" (moved past
// TAP_SLOP_PX or held ARM_HOLD_MS). A release with a valid ghost on screen places exactly there; any
// other release puts the piece back. So a quick tap never places, and a visibly valid drop never fails.

import {
  PICKUP_EASE_MS, ARM_HOLD_MS, SWAP_TAP_SLOP_PX, NO_SNAP,
  grabPoint, initialOffset, targetOffset, easedOffset, snapPlacement, sameSnap,
  keyboardStart, stepCursor, jumpToValid, arrowDelta, slotForKey, isTap, clientToCanvas, minorRelayout,
} from './math.js';

/**
 * @typedef {{
 *   slotAtPoint: (layout: object, x: number, y: number) => number,
 *   pieceOriginInSlot: (layout: object, slot: number, piece: object) => { x: number, y: number, cell: number },
 *   canPlace: (board: object, piece: object, row: number, col: number) => boolean,
 *   validPlacements: (board: object, piece: object) => [number, number][],
 * }} InputDeps
 */

/**
 * @typedef {{
 *   onPickup?: (piece: object) => void,
 *   onSnap?: (row: number|null, col: number|null, valid: boolean) => void,
 *   onDrop?: (valid: boolean) => void,
 *   onCancel?: () => void,
 * }} InputHooks
 */

// Styles that stop the browser treating the canvas as a page surface (scroll, zoom, selection,
// callouts). Restored on destroy().
const CANVAS_STYLE = [
  ['touch-action', 'none'],
  ['user-select', 'none'],
  ['-webkit-user-select', 'none'],
  ['-webkit-touch-callout', 'none'],
  ['-webkit-tap-highlight-color', 'transparent'],
  ['overscroll-behavior', 'contain'],
];

const FORM_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const ACTIVATING_TAGS = new Set(['BUTTON', 'A', 'SUMMARY']);

/**
 * Keys typed into a form control belong to it; Enter/Space on a focused button activate it.
 * @returns {boolean} true when the key must be left alone
 */
function keyBelongsToTarget(target, key) {
  if (!target || typeof target !== 'object') return false;
  if (target.isContentEditable) return true;
  const tag = typeof target.tagName === 'string' ? target.tagName.toUpperCase() : '';
  if (FORM_TAGS.has(tag)) return true;
  if (ACTIVATING_TAGS.has(tag) || (target.getAttribute && target.getAttribute('role') === 'button')) {
    return key === 'Enter' || key === ' ' || key === 'Spacebar';
  }
  return false;
}

function report(err) {
  try {
    console.error('[input]', err);
  } catch { /* no console */ }
}

/**
 * @param {InputDeps} deps
 * @param {{
 *   canvas: HTMLCanvasElement, getState: () => any, getLayout: () => any, renderer: any,
 *   actions: { place(trayIndex: number, row: number, col: number): any, swap(trayIndex: number): any },
 *   isLocked?: () => boolean, hooks?: InputHooks,
 * }} opts
 * @returns {{ setSwapMode(on: boolean): void, cancel(): void, destroy(): void }}
 */
export function createInputWith(deps, opts) {
  const { canvas, getState, getLayout, renderer, actions } = opts;
  const isLockedFn = typeof opts.isLocked === 'function' ? opts.isLocked : null;
  const hooks = opts.hooks || {};
  const doc = canvas.ownerDocument || globalThis.document || null;
  const win = (doc && doc.defaultView) || globalThis;
  const now = () => (win.performance && win.performance.now ? win.performance.now() : Date.now());
  /**
   * When an event really happened, on the now() clock: its timeStamp when that is a plausible
   * high-resolution time (all current engines), else now(). Under main-thread lag a release can be
   * dispatched well after the finger lifted; the tap/hold decision uses the real times.
   */
  const stamp = (e) => {
    const n = now();
    const ts = e ? e.timeStamp : 0;
    return ts > 0 && ts <= n + 50 && n - ts < 2000 ? ts : n;
  };

  /** The one held piece, or null. */
  let drag = null;
  /** Pending swap-mode tap: { pointerId, slot, uid, x, y } */
  let swapTap = null;
  let swapMode = false;
  let destroyed = false;
  let rafId = 0;
  /** Last keyboard cursor (piece origin), remembered across pickups. */
  let kbCursor = null;
  let rect = { left: 0, top: 0, width: 0, height: 0 };
  const pt = { x: 0, y: 0 };
  // Last client-space position of the pointer that holds the piece (for re-mapping after a
  // re-layout). A typed array: storing doubles in it allocates nothing, per event.
  const lastClient = new Float64Array(2);
  const savedStyle = [];
  // The one Drag object handed to the renderer (it copies the fields; reused for every update).
  const out = { trayIndex: -1, piece: null, x: 0, y: 0, row: null, col: null, valid: false, source: 'pointer', ax: 0, ay: 0 };

  // ---- safe wrappers: a throwing hook/renderer must never leave a stuck drag --------------------
  // Fixed arity, no rest/bind: these run per pointer event.

  function hook0(name) {
    const fn = hooks[name];
    if (typeof fn !== 'function') return;
    try {
      fn();
    } catch (err) {
      report(err);
    }
  }
  function hook1(name, a) {
    const fn = hooks[name];
    if (typeof fn !== 'function') return;
    try {
      fn(a);
    } catch (err) {
      report(err);
    }
  }
  function hook3(name, a, b, c) {
    const fn = hooks[name];
    if (typeof fn !== 'function') return;
    try {
      fn(a, b, c);
    } catch (err) {
      report(err);
    }
  }
  function rSetDrag(d) {
    if (!renderer || typeof renderer.setDrag !== 'function') return;
    try {
      renderer.setDrag(d);
    } catch (err) {
      report(err);
    }
  }
  function rCancelDrag() {
    if (!renderer || typeof renderer.cancelDrag !== 'function') return;
    try {
      renderer.cancelDrag();
    } catch (err) {
      report(err);
    }
  }
  function isLocked() {
    if (!isLockedFn) return false;
    try {
      return !!isLockedFn();
    } catch (err) {
      report(err);
      return false;
    }
  }

  function state() {
    let s = null;
    try {
      s = getState();
    } catch (err) {
      report(err);
    }
    return s && s.board && Array.isArray(s.tray) ? s : null;
  }
  function layout() {
    let l = null;
    try {
      l = getLayout();
    } catch (err) {
      report(err);
    }
    return l && l.board && l.tray ? l : null;
  }
  function playable() {
    const s = state();
    return !!s && s.status === 'playing' && !isLocked() ? s : null;
  }

  // ---- renderer frame hook ----------------------------------------------------------------------
  let removeHook = null;
  if (renderer && typeof renderer.addFrameHook === 'function') {
    try {
      removeHook = renderer.addFrameHook(onRenderFrame);
    } catch (err) {
      report(err);
      removeHook = null;
    }
  }
  /** Is the renderer producing frames that will run our hook? */
  function hookLive() {
    if (!removeHook) return false;
    if (typeof renderer.isRunning === 'function') {
      try {
        return !!renderer.isRunning();
      } catch {
        return false;
      }
    }
    return true;
  }
  function requestFrame() {
    if (hookLive() && typeof renderer.requestFrame === 'function') {
      try {
        renderer.requestFrame();
        return;
      } catch (err) {
        report(err);
      }
    }
    ensureLoop();
  }

  // ---- drag lifecycle -------------------------------------------------------------------------

  function makeDrag(source, slot, piece, s) {
    const board = s.board;
    return {
      source,
      trayIndex: slot,
      piece,
      uid: piece.uid,
      size: board.size || 8,
      // Bound once per drag; reads the live board in case it is replaced mid-drag.
      fits: (row, col) => {
        const cur = state();
        return !!cur && !!deps.canPlace(cur.board, piece, row, col);
      },
      snap: NO_SNAP,
      // last values sent to the renderer
      sent: false, sx: 0, sy: 0, srow: null, scol: null, svalid: false,
      // pointer-only
      pointerId: -1,
      pointerType: '',
      px: 0, py: 0, startX: 0, startY: 0, moved: false, armed: false, pending: false,
      // t0: pickup (now() clock); downTs: when the press really began; armedAt: frame time at which
      // the drag first showed a ghost (armed)
      from: null, to: null, off: { dx: 0, dy: 0 }, t0: 0, downTs: 0, armedAt: 0, gu: 0, gv: 0,
      // layout signature + the layout it was taken from: a minor change (address bar) re-maps a
      // pointer drag, a real one (rotation, width, re-scale) cancels it
      sig: 0, lay: null,
    };
  }

  function layoutSig(l) {
    return l.width * 7 + l.height * 13 + l.board.x * 17 + l.board.y * 19 + l.board.cell * 23;
  }

  /** Push the drag to the renderer (only when something changed) and report snap changes. */
  function publish(d, x, y, snap) {
    const prevSnap = d.snap;
    d.snap = snap;
    if (!sameSnap(prevSnap, snap)) hook3('onSnap', snap.row, snap.col, snap.valid);
    if (drag !== d) return; // a hook cancelled it
    if (d.sent && d.sx === x && d.sy === y && d.srow === snap.row && d.scol === snap.col && d.svalid === snap.valid) return;
    d.sent = true;
    d.sx = x;
    d.sy = y;
    d.srow = snap.row;
    d.scol = snap.col;
    d.svalid = snap.valid;
    out.trayIndex = d.trayIndex;
    out.piece = d.piece;
    out.x = x;
    out.y = y;
    out.row = snap.row;
    out.col = snap.col;
    out.valid = snap.valid;
    out.source = d.source;
    out.ax = d.gu;
    out.ay = d.gv;
    rSetDrag(out);
  }

  function updatePointerDrag(t) {
    const d = drag;
    const l = layout();
    if (!d || !l) return;
    d.pending = false;
    if (!d.armed && (d.moved || t - d.downTs >= ARM_HOLD_MS)) {
      d.armed = true;
      d.armedAt = t;
    }
    const b = l.board;
    easedOffset(d.from, d.to, t - d.t0, d.off);
    const x = d.px + d.off.dx;
    const y = d.py + d.off.dy;
    // Not armed yet: could still be a tap, so no ghost (valid or not) and no onSnap.
    const snap = d.armed
      ? snapPlacement((x - b.x) / b.cell, (y - b.y) / b.cell, d.piece.rows, d.piece.cols, d.size, d.fits, d.snap)
      : NO_SNAP;
    publish(d, x, y, snap);
  }

  function updateKeyboardDrag(row, col) {
    const d = drag;
    const l = layout();
    if (!d || !l) return;
    const b = l.board;
    kbCursor = { row, col };
    const valid = d.fits(row, col);
    const snap = d.snap.row === row && d.snap.col === col && d.snap.valid === valid ? d.snap : { row, col, valid };
    publish(d, b.x + col * b.cell, b.y + row * b.cell, snap);
  }

  function releaseCapture(d) {
    if (d && d.pointerId >= 0 && canvas.releasePointerCapture) {
      try {
        if (!canvas.hasPointerCapture || canvas.hasPointerCapture(d.pointerId)) canvas.releasePointerCapture(d.pointerId);
      } catch { /* already released */ }
    }
  }

  /**
   * End the drag without placing. `hook`: 'cancel' → onCancel, 'drop' → onDrop(false), null → silent.
   * `animate` false skips cancelDrag (used when the same piece is handed to another drag).
   */
  function endDrag(hook, animate = true) {
    const d = drag;
    if (!d) return;
    drag = null;
    releaseCapture(d);
    if (animate) rCancelDrag();
    if (hook === 'drop') hook1('onDrop', false);
    else if (hook === 'cancel') hook0('onCancel');
  }

  function cancelAll(hook) {
    if (drag) endDrag(hook);
    swapTap = null;
  }

  /** Release on (row, col): the move is sent to the game right now, in this task. */
  function commitPlace(d, row, col) {
    releaseCapture(d);
    const s = state();
    const piece = s && s.tray[d.trayIndex];
    if (!s || s.status !== 'playing' || !piece || piece.uid !== d.uid || !deps.canPlace(s.board, piece, row, col)) {
      endDrag('drop');
      return;
    }
    drag = null;
    let ok = true;
    try {
      const res = actions.place(d.trayIndex, row, col);
      if (Array.isArray(res) && res.length && res[0] && res[0].type === 'invalid') ok = false;
    } catch (err) {
      report(err);
      ok = false;
    }
    if (ok) {
      // After place(): the renderer sees the placement events while it still knows where the piece is.
      rSetDrag(null);
      hook1('onDrop', true);
    } else {
      rCancelDrag();
      hook1('onDrop', false);
    }
  }

  function commitSwap(slot, uid) {
    const s = playable();
    if (!swapMode || !s || !s.tray[slot] || s.tray[slot].uid !== uid) return;
    try {
      actions.swap(slot);
    } catch (err) {
      report(err);
    }
  }

  // ---- per-frame work: lift ease, snapping, watchdogs ----------------------------------------------

  /** Cancel a drag whose world changed under it. Returns true when the drag is still valid. */
  function watchdog(s, l) {
    const d = drag;
    if (!d) return false;
    const piece = s && s.tray[d.trayIndex];
    // Modal opened, game ended/restarted, or the piece vanished: drop the drag cleanly.
    if (isLocked() || !s || s.status !== 'playing' || !piece || piece.uid !== d.uid || !l) {
      endDrag('cancel');
      return false;
    }
    if (layoutSig(l) !== d.sig) {
      if (d.source === 'pointer') {
        if (!remapPointerDrag(d, l)) {
          endDrag('cancel');
          return false;
        }
        return true;
      }
      d.sig = layoutSig(l);
      d.sent = false;
      updateKeyboardDrag(d.snap.row, d.snap.col);
    }
    return true;
  }

  /**
   * The layout changed under a pointer drag. Minor (address bar / toolbar): re-read the canvas rect,
   * re-map the pointer from its client position and rescale the lift to the new pitch, so the piece
   * stays under the finger and the ghost follows the new board. Returns false when the change is real
   * for the player (the caller cancels). Runs once per re-layout, not per frame.
   */
  function remapPointerDrag(d, l) {
    if (!d.lay || !minorRelayout(d.lay, l)) return false;
    try {
      rect = canvas.getBoundingClientRect();
    } catch { /* keep the last rect */ }
    const p = toCanvasXY(lastClient[0], lastClient[1], l);
    d.startX += p.x - d.px;
    d.startY += p.y - d.py;
    d.px = p.x;
    d.py = p.y;
    const cell = l.board.cell;
    const grab = { u: d.gu, v: d.gv };
    d.from = initialOffset(grab, cell);
    d.to = targetOffset(d.pointerType, d.piece, cell, grab);
    d.sig = layoutSig(l);
    d.lay = snapLayout(l);
    d.sent = false;
    d.pending = true;
    return true;
  }

  /** The bits of a layout a re-layout is compared against. */
  function snapLayout(l) {
    return { width: l.width, height: l.height, board: { x: l.board.x, y: l.board.y, cell: l.board.cell } };
  }

  /** Called by the renderer at the start of each frame, before it draws. */
  function onRenderFrame(t) {
    const d = drag;
    if (destroyed || !d) return false;
    if (!watchdog(state(), layout())) return false;
    if (d.source !== 'pointer') return false;
    if (d.pending || timedFrames(d, t)) updatePointerDrag(t);
    return drag === d && timedFrames(d, t);
  }

  /**
   * Does a pointer drag need frames without new input? While the lift eases in, and until the hold
   * arms it (the ghost then appears on the first frame past ARM_HOLD_MS). After that only input asks.
   */
  function timedFrames(d, t) {
    return t - d.t0 <= PICKUP_EASE_MS + 20 || !d.armed;
  }

  // Fallback loop for renderers without addFrameHook (and when the renderer is not running).
  function ensureLoop() {
    if (rafId || destroyed) return;
    if (win.requestAnimationFrame) rafId = win.requestAnimationFrame(loopFrame);
    else rafId = setTimeout(loopFrame, 16);
  }

  function loopFrame() {
    rafId = 0;
    if (destroyed || !drag) return;
    if (hookLive()) return; // the renderer drives us now
    const t = now();
    const d = drag;
    if (!watchdog(state(), layout())) return;
    if (d.source === 'pointer' && (d.pending || !d.armed || t - d.t0 <= PICKUP_EASE_MS + 34)) updatePointerDrag(t);
    if (drag) ensureLoop();
  }

  // ---- pointer --------------------------------------------------------------------------------

  function toCanvas(e, l) {
    return clientToCanvas(e.clientX, e.clientY, rect, l ? l.width : 0, l ? l.height : 0, pt);
  }
  function toCanvasXY(x, y, l) {
    return clientToCanvas(x, y, rect, l ? l.width : 0, l ? l.height : 0, pt);
  }

  function onPointerDown(e) {
    if (e.cancelable) e.preventDefault(); // no text selection / focus steal / compat mouse events
    // A second pointer while one is active (second finger, pen + finger): cancel, never guess.
    if (drag && drag.source === 'pointer') {
      if (e.pointerId !== drag.pointerId) endDrag('cancel');
      return;
    }
    if (swapTap) {
      if (e.pointerId !== swapTap.pointerId) swapTap = null;
      return;
    }
    if (!e.isPrimary && e.isPrimary !== undefined) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;

    const s = playable();
    if (!s) return;
    try {
      rect = canvas.getBoundingClientRect();
    } catch { /* keep the last rect */ }
    const l = layout();
    if (!l) return;
    const p = toCanvas(e, l);
    const slot = deps.slotAtPoint(l, p.x, p.y);
    if (slot < 0) return;
    const piece = s.tray[slot];
    if (!piece) return;

    if (swapMode) {
      swapTap = { pointerId: e.pointerId, slot, uid: piece.uid, x: p.x, y: p.y };
      capture(e.pointerId);
      return;
    }

    // Keyboard drag in progress: the same piece is handed over, another one goes back first.
    if (drag) endDrag(null, drag.trayIndex !== slot);

    const d = makeDrag('pointer', slot, piece, s);
    d.pointerId = e.pointerId;
    d.pointerType = e.pointerType || 'mouse';
    d.px = d.startX = p.x;
    d.py = d.startY = p.y;
    lastClient[0] = e.clientX;
    lastClient[1] = e.clientY;
    d.sig = layoutSig(l);
    d.lay = snapLayout(l);
    const origin = deps.pieceOriginInSlot(l, slot, piece);
    const grab = grabPoint(p.x, p.y, origin);
    d.gu = grab.u;
    d.gv = grab.v;
    d.from = initialOffset(grab, l.board.cell);
    d.to = targetOffset(d.pointerType, piece, l.board.cell, grab);
    d.t0 = now();
    d.downTs = stamp(e);
    drag = d;
    capture(e.pointerId);
    hook1('onPickup', piece);
    if (drag !== d) return;
    // The pickup itself is published at once: the piece reacts in the very next frame.
    updatePointerDrag(d.t0);
    requestFrame();
  }

  function capture(pointerId) {
    try {
      if (canvas.setPointerCapture) canvas.setPointerCapture(pointerId);
    } catch { /* synthetic or already-gone pointer: window listeners still track it */ }
  }

  /** pointermove / pointerrawupdate: remember the newest position, nothing else. */
  function onPointerMove(e) {
    const d = drag;
    if (!d || d.source !== 'pointer' || e.pointerId !== d.pointerId) return;
    if (e.cancelable) e.preventDefault();
    lastClient[0] = e.clientX;
    lastClient[1] = e.clientY;
    const l = layout();
    if (l && layoutSig(l) !== d.sig) {
      // Re-layout not yet seen by the frame: the watchdog re-maps (or cancels) from the client point.
      d.pending = true;
      if (hookLive()) requestFrame();
      else if (watchdog(state(), l)) {
        updatePointerDrag(now());
        ensureLoop();
      }
      return;
    }
    const p = toCanvas(e, l);
    if (p.x === d.px && p.y === d.py) return;
    d.px = p.x;
    d.py = p.y;
    if (!d.moved && !isTap(p.x - d.startX, p.y - d.startY)) d.moved = true;
    if (hookLive()) {
      d.pending = true;
      requestFrame();
      return;
    }
    // No frame hook: compute the Drag right here (the renderer draws it next frame).
    if (isLocked()) {
      endDrag('cancel');
      return;
    }
    updatePointerDrag(now());
    ensureLoop();
  }

  function onPointerUp(e) {
    if (swapTap && e.pointerId === swapTap.pointerId) {
      const tap = swapTap;
      swapTap = null;
      const l = layout();
      if (!l) return;
      const p = toCanvas(e, l);
      if (deps.slotAtPoint(l, p.x, p.y) === tap.slot || isTap(p.x - tap.x, p.y - tap.y, SWAP_TAP_SLOP_PX)) {
        if (playable()) commitSwap(tap.slot, tap.uid);
      }
      return;
    }
    const d = drag;
    if (!d || d.source !== 'pointer' || e.pointerId !== d.pointerId) return;
    if (isLocked()) {
      endDrag('cancel');
      return;
    }
    lastClient[0] = e.clientX;
    lastClient[1] = e.clientY;
    const l = layout();
    // A re-layout since the last frame: re-map first (or cancel when it is a real change).
    if (l && layoutSig(l) !== d.sig && !watchdog(state(), l)) return;
    const p = toCanvas(e, l);
    d.px = p.x;
    d.py = p.y;
    // A move past the slop that only arrives with the release is still a drag.
    if (!d.moved && !isTap(p.x - d.startX, p.y - d.startY)) d.moved = true;
    if (d.moved) d.armed = true;
    // A still press counts only if its ghost was on screen before the finger really lifted (a frame
    // armed it no later than the release's event time, so the press lasted ARM_HOLD_MS): under
    // main-thread lag a ghost drawn after the lift does not turn a tap into a drop. Otherwise it is a
    // tap: put back quietly, never placed.
    if (!d.armed || (!d.moved && d.armedAt > stamp(e))) {
      endDrag('cancel');
      return;
    }
    // Final position, snapped now (hysteresis keeps the ghost that is on screen if the pointer has
    // not moved since the last frame): the drop goes exactly where the ghost is.
    updatePointerDrag(now());
    if (drag !== d) return;
    if (d.snap.valid) {
      commitPlace(d, d.snap.row, d.snap.col);
      return;
    }
    // Dragged back onto the tray with the piece off the board: "never mind", not a failed drop.
    const t = l && l.tray;
    const overTray = !!t && p.x >= t.x && p.x < t.x + t.width && p.y >= t.y && p.y < t.y + t.height;
    endDrag(d.snap.row === null && overTray ? 'cancel' : 'drop');
  }

  function onPointerCancel(e) {
    if (swapTap && e.pointerId === swapTap.pointerId) swapTap = null;
    if (drag && drag.source === 'pointer' && e.pointerId === drag.pointerId) endDrag('cancel');
  }

  function onLostCapture(e) {
    // pointerup clears the drag before the implicit capture release, so this is a real loss.
    if (drag && drag.source === 'pointer' && e.pointerId === drag.pointerId) endDrag('cancel');
  }

  // ---- keyboard -------------------------------------------------------------------------------

  function onKeyDown(e) {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    const key = e.key;
    if (keyBelongsToTarget(e.target, key)) return;
    // A finger/mouse drag owns the piece; only Escape may interrupt it.
    if (drag && drag.source === 'pointer') {
      if (key === 'Escape') {
        e.preventDefault();
        endDrag('cancel');
      }
      return;
    }
    if (isLocked()) return;
    const s0 = state();
    const slot = slotForKey(key, e.code, s0 ? s0.tray.length : 0);

    if (slot >= 0) {
      e.preventDefault();
      if (e.repeat) return;
      const s = playable();
      if (!s) return;
      const piece = s.tray[slot];
      if (swapMode) {
        if (piece) commitSwap(slot, piece.uid);
        return;
      }
      if (drag && drag.trayIndex === slot) {
        endDrag('cancel'); // same key again: put it back
        return;
      }
      if (!piece) return;
      if (drag) endDrag(null);
      const l = layout();
      if (!l) return;
      const d = makeDrag('keyboard', slot, piece, s);
      d.sig = layoutSig(l);
      d.gu = piece.cols / 2;
      d.gv = piece.rows / 2;
      const start = keyboardStart(deps.validPlacements(s.board, piece), kbCursor, piece.rows, piece.cols, d.size);
      drag = d;
      hook1('onPickup', piece);
      if (drag !== d) return;
      updateKeyboardDrag(start.row, start.col);
      requestFrame();
      return;
    }

    const d = drag;
    if (!d || d.source !== 'keyboard') return;
    const delta = arrowDelta(key);
    if (delta) {
      e.preventDefault();
      const { rows, cols } = d.piece;
      let next = null;
      if (e.shiftKey) {
        const s = state();
        next = s ? jumpToValid(deps.validPlacements(s.board, d.piece), d.snap.row, d.snap.col, delta[0], delta[1]) : null;
      }
      if (!next) next = stepCursor(d.snap.row, d.snap.col, delta[0], delta[1], rows, cols, d.size);
      updateKeyboardDrag(next.row, next.col);
      return;
    }
    if (key === 'Enter' || key === ' ' || key === 'Spacebar') {
      e.preventDefault();
      if (e.repeat) return;
      // On an invalid spot the piece stays held: the ghost already shows it does not fit.
      if (d.snap.valid) commitPlace(d, d.snap.row, d.snap.col);
      return;
    }
    if (key === 'Escape') {
      e.preventDefault();
      endDrag('cancel');
    }
  }

  // ---- page-level guards ----------------------------------------------------------------------

  const prevent = (e) => {
    if (e.cancelable) e.preventDefault();
  };
  // Touch default actions (scroll, pull-to-refresh, double-tap zoom, callouts) are cancelled on the
  // canvas only; modals live outside it and keep scrolling.
  const onTouch = (e) => {
    if (e.cancelable) e.preventDefault();
  };
  // Focus loss can swallow the pointerup, so a finger/mouse drag is dropped. A keyboard drag cannot
  // get stuck that way and survives alt-tab; hiding the page drops either.
  const onBlur = () => {
    if (drag && drag.source === 'pointer') endDrag('cancel');
    swapTap = null;
  };
  const onVisibility = () => {
    if (doc && doc.visibilityState === 'hidden') {
      if (drag) endDrag('cancel');
      swapTap = null;
    }
  };

  // pointerrawupdate (Chromium, secure contexts) delivers positions as soon as they arrive instead
  // of once per frame; the handler is the same cheap store.
  const hasRaw = typeof win.onpointerrawupdate !== 'undefined' || (doc && typeof doc.onpointerrawupdate !== 'undefined');

  const listeners = [
    [canvas, 'pointerdown', onPointerDown, { passive: false }],
    [win, 'pointermove', onPointerMove, { passive: false }],
    [win, 'pointerup', onPointerUp, false],
    [win, 'pointercancel', onPointerCancel, false],
    [canvas, 'lostpointercapture', onLostCapture, false],
    [canvas, 'touchstart', onTouch, { passive: false }],
    [canvas, 'touchmove', onTouch, { passive: false }],
    [canvas, 'touchend', onTouch, { passive: false }],
    [canvas, 'contextmenu', prevent, false],
    [canvas, 'selectstart', prevent, false],
    [canvas, 'dragstart', prevent, false],
    [canvas, 'dblclick', prevent, false],
    [canvas, 'gesturestart', prevent, { passive: false }],
    [canvas, 'gesturechange', prevent, { passive: false }],
    [win, 'keydown', onKeyDown, false],
    [win, 'blur', onBlur, false],
    [doc, 'visibilitychange', onVisibility, false],
  ];
  if (hasRaw) listeners.push([win, 'pointerrawupdate', onPointerMove, { passive: true }]);

  if (canvas.style && canvas.style.setProperty) {
    for (const [prop, value] of CANVAS_STYLE) {
      savedStyle.push([prop, canvas.style.getPropertyValue(prop), canvas.style.getPropertyPriority(prop)]);
      canvas.style.setProperty(prop, value);
    }
  }
  for (const [target, type, fn, o] of listeners) if (target) target.addEventListener(type, fn, o);

  return {
    /** Swap mode: taps on tray pieces swap them, drags are disabled. Cancels a held piece. */
    setSwapMode(on) {
      swapMode = !!on;
      if (drag) endDrag(null);
      swapTap = null;
    },
    /** Put any held piece back (animated) and forget pending work. No hooks fire. */
    cancel() {
      cancelAll(null);
    },
    destroy() {
      if (destroyed) return;
      cancelAll(null);
      destroyed = true;
      if (rafId) {
        if (win.cancelAnimationFrame) win.cancelAnimationFrame(rafId);
        else clearTimeout(rafId);
      }
      rafId = 0;
      if (removeHook) {
        try {
          removeHook();
        } catch { /* ignore */ }
        removeHook = null;
      }
      for (const [target, type, fn, o] of listeners) if (target) target.removeEventListener(type, fn, o);
      if (canvas.style && canvas.style.setProperty) {
        for (const [prop, value, prio] of savedStyle) {
          if (value) canvas.style.setProperty(prop, value, prio);
          else canvas.style.removeProperty(prop);
        }
      }
    },
  };
}
