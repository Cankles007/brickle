// Canvas renderer for the board and tray.
//
// Drawing is proportional to what changes:
// - Two offscreen layers hold everything at rest: the board (frame, sockets, settled tiles) and the
//   tray (pieces sitting in their slots). They are patched one cell / one slot at a time when the
//   state changes, never rebuilt per frame.
// - Everything that moves (held piece, ghost, highlights, cell animations, particles, texts…) is drawn
//   each frame on top. A measure pass runs the same draw code with drawing switched off to collect
//   each item's bounds into a tile grid; only tiles touched this frame or last frame are restored from
//   the layers and redrawn (under a clip). A held piece costs its own area, not the canvas.
// - The loop sleeps when nothing moves, and looping decorations (hint, swap mode, stuck) tick at
//   DECOR_MS instead of every display frame.
// State transitions (animation ends, particle bursts, sparkle trails) happen in update(), never in
// draw code, so the measure and draw passes see the same scene.

import { previewPlacement, fitsAnywhere } from '../core/board.js';
import { BOARD_SIZE, TRAY_SIZE, COMBO_CAP } from '../core/constants.js';
import { computeLayout, pieceOriginInSlot, normalizeInsets } from './layout.js';
import { readTheme, mix } from './theme.js';
import { createSprites, makeCanvas, roundRectPath, HUE_EMPTY, HUE_DIM, HUE_WHITE } from './sprites.js';
import { createParticles, P_CHUNK, P_SPARKLE, P_PUFF } from './particles.js';
import { createDirtyGrid, DIRTY_FULL } from './dirty.js';

/** @typedef {import('./layout.js').Layout} Layout */
/**
 * @typedef {{ trayIndex: number, piece: object, x: number, y: number, row: number|null,
 *   col: number|null, valid: boolean, source: 'pointer'|'keyboard', ax?: number, ay?: number }} Drag
 *   ax/ay (optional): the grabbed point in piece cells; the pickup grows around it so it stays under
 *   the finger. Without them the piece grows around its centre.
 */

const N_CELLS = BOARD_SIZE * BOARD_SIZE;
// Backing-store resolution cap. Partial redraws make raster cost follow the area that changes, but
// every changed frame still hands the whole backing store to the compositor, so its size matters
// (see tests/render/bench.mjs). Measured at 390x844 / 4x CPU throttle: DPR 3 = 10.9 ms main-thread
// per drag frame, DPR 2 = 5.6 ms; side-by-side DPR 3 vs DPR 2 screenshots on a 3x device show no
// visible difference on the chunky tiles and only a hair of softness on text when magnified. So the
// default is DEFAULT_DPR. maxDpr: 'auto' opts into native DPR up to MAX_DPR with a governor that
// drops to GOVERNED_DPR when animated frames are measurably being missed.
export const DEFAULT_DPR = 2;
export const MAX_DPR = 3;
export const GOVERNED_DPR = 2;
// Governor: over GOV_WINDOW consecutive animated frames, more than GOV_MISS_SHARE intervals longer
// than 1.7 refresh periods → step down (applied at the next idle moment, never mid-gesture).
const GOV_WINDOW = 90;
const GOV_MISS_SHARE = 0.2;
// Dirty-tile side in CSS px.
const TILE_CSS = 24;
// Looping decorations (hint pulse, swap wiggle, stuck glow) tick at ~30 fps.
export const DECOR_MS = 33;

// Cell animation kinds.
const FX_NONE = 0;
const FX_PLACE = 1;
const FX_CLEAR = 2;

// Slot animation kinds.
const S_NONE = 0;
const S_DEAL = 1;
const S_SWAP = 2;
const S_RETURN = 3;

// Text kinds.
const T_FLOAT = 0;
const T_BANNER = 1;

// Static cell codes in the board layer.
const C_SOCKET = 0;
const C_DIM = 8;
const C_STARBIT = 16;
const C_UNKNOWN = 255;

// Timings (ms). Nothing here blocks input: a new move simply starts while these play.
export const PICKUP_MS = 110;
const SLIDE_MS = 80;
const SQUASH_MS = 280;
const CLEAR_STAGGER = 14;
const CLEAR_POP = 210;
const CLEAR_RM = 140;
const DEAL_MS = 220;
const DEAL_STAGGER = 40;
const SWAP_OUT = 120;
const SWAP_IN = 240;
const RETURN_MS = 200;
const STAR_FLY = 540;
const STAR_LAND = 200;
const STAR_SPARK_MS = 45;
const SHAKE_MS = 420;
const THUMP_MS = 300;
const GO_ROW = 45;
const GO_CELL = 200;
// Celebration banners sit over the board the player is about to aim at, so they are short: pop in,
// hold, then drift up and fade from BANNER_FADE_AT of their life; all gone well within a second of the
// move (All Clear included). Picking up a piece fades any banner out over BANNER_CUT_MS.
const BANNER_MS = 640;
const ALLCLEAR_MS = 700;
const ALLCLEAR_DELAY = 140;
const BANNER_FADE_AT = 0.58;
const BANNER_RM_FADE_AT = 0.7;
const BANNER_CUT_MS = 160;
// Banners are drawn a touch see-through so the tiles underneath still read.
const BANNER_ALPHA = 0.9;
const FLOAT_MS = 800;
const BAND_MS = 360;

const PRAISE = ['', '', 'Nice!', 'Sweet!', 'Whoa!', 'Unreal!'];

// Particle palette slots: 1..7 hues, then these.
const C_STAR = 8;
const C_PUFF = 9;
const C_WHITE = 10;
const C_ACCENT = 11;

const TEXT_OUTLINE = '#2A1238';
const DASH = [6, 4];
const NO_DASH = [];

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const lerp = (a, b, t) => a + (b - a) * t;
const easeOutCubic = (t) => 1 - (1 - t) * (1 - t) * (1 - t);
const easeInCubic = (t) => t * t * t;
const easeOutBack = (t, s = 1.70158) => 1 + (s + 1) * Math.pow(t - 1, 3) + s * Math.pow(t - 1, 2);

/**
 * @param {{ canvas: HTMLCanvasElement, getState: () => any, getSettings: () => any,
 *   maxDpr?: number|'auto' }} opts  maxDpr (optional): a number pins the backing-store resolution
 *   cap (1–3, default DEFAULT_DPR); 'auto' = native DPR up to 3 with the adaptive governor.
 */
export function createRenderer({ canvas, getState, getSettings, maxDpr }) {
  let ctx = openContext();
  const sprites = createSprites();
  const particles = createParticles(260);
  const grid = createDirtyGrid();
  /** @type {string[]} */
  let palette = [];
  let theme = readTheme();

  /** @type {Layout} */
  let layout = computeLayout(300, 426, 1);
  let insets = { top: 0, bottom: 0 };
  let dpr = 1;
  let hasSize = false;
  let layoutGen = 0;
  let boardPx = 1; // board cell in device px
  let trayPx = 1;

  // Offscreen layers (device px) and where they sit on the canvas (device px, before board offset).
  let boardLayer = null;
  let bctx = null;
  const BL = { x: 0, y: 0, w: 0, h: 0, cellX: 0, cellY: 0 };
  let trayLayer = null;
  let tctx = null;
  const TL = { x: 0, y: 0, w: 0, h: 0 };
  let layersOk = false;
  const staticCode = new Uint8Array(N_CELLS).fill(C_UNKNOWN);
  const slotCode = new Float64Array(TRAY_SIZE).fill(-2);
  const fr = { x: 0, y: 0, w: 0, h: 0, r: 0, lip: 0 }; // board frame, CSS px

  let running = false;
  let destroyed = false;
  let raf = 0;
  let idleTimer = 0;
  let decorTimer = 0;
  let lastFrame = 0;
  let lastT = 0;
  let wasContinuous = false;
  let activeUntil = 0;
  let measuring = false;
  // Current partial-redraw clip rectangle (CSS px): draws entirely outside it are skipped in JS.
  let clipX0 = -1e9;
  let clipY0 = -1e9;
  let clipX1 = 1e9;
  let clipY1 = 1e9;
  /** Does a CSS-px box (plus an antialiasing margin) miss the current clip rectangle? */
  function culled(x, y, w, h) {
    return x + w < clipX0 - 2 || y + h < clipY0 - 2 || x > clipX1 + 2 || y > clipY1 + 2;
  }
  let contextLost = false;
  const frameHooks = [];

  // Debug/benchmark counters (read through getDebugInfo()).
  const dbg = { frames: 0, drawn: 0, full: 0, pxDrawn: 0, rects: 0, lastN: 0 };

  // ---- interaction state --------------------------------------------------------------------
  const drag = { on: false, trayIndex: -1, piece: null, x: 0, y: 0, row: null, col: null, valid: false, source: 'pointer' };
  const lastDrag = { trayIndex: -1, uid: -1, piece: null, x: 0, y: 0, cell: 0, t: -1e9, gen: -1 };
  // Pickup: grows from tray pitch around the grab anchor (u, v piece cells); (dx, dy) is the gap
  // between where the piece was drawn and where the growth starts, closed over the pickup.
  const pick = { t0: -1e9, x: 0, y: 0, cell: 0, u: 0, v: 0, dx: 0, dy: 0, anchored: false };
  let dragShadow = null; // { canvas, pad } for the held piece
  let dragShadowUid = -1;
  let hint = null;
  let hintT0 = 0;
  let swapMode = false;
  let starTarget = null;

  // ---- per-cell animation grid (event data, so it never depends on the current board) --------
  const fxType = new Uint8Array(N_CELLS);
  const fxHue = new Uint8Array(N_CELLS);
  const fxStar = new Uint8Array(N_CELLS);
  const fxSpawned = new Uint8Array(N_CELLS);
  const fxT0 = new Float64Array(N_CELLS);
  const fxDelay = new Float32Array(N_CELLS);
  const fxDx = new Float32Array(N_CELLS);
  const fxDy = new Float32Array(N_CELLS);

  const bands = Array.from({ length: 16 }, () => ({ on: false, isRow: true, index: 0, t0: 0 }));
  // Texts are pre-rendered into their own small canvas when they appear; frames only blit them.
  const texts = Array.from({ length: 10 }, () => ({
    on: false, kind: T_FLOAT, text: '', x: 0, y: 0, t0: 0, dur: 0, size: 0, rm: false,
    // end: when it is switched off (t0 + dur, or earlier once cut); cut: when a pickup started its
    // quick fade-out (0 = not cut)
    end: 0, cut: 0,
    canvas: null, cw: 0, ch: 0, sw: 0, sh: 0,
  }));
  const flyers = Array.from({ length: 12 }, () => ({
    on: false, sx: 0, sy: 0, t0: 0, dur: 0, landed: false, rm: false, nextSpark: 0, x: 0, y: 0, k: 0,
  }));
  const slotFx = Array.from({ length: TRAY_SIZE }, () => ({
    kind: S_NONE, t0: 0, dur: 0, piece: null, oldPiece: null, fx: 0, fy: 0, fcell: 0, rm: false, shadow: null,
  }));
  const fx = { shakeT0: -1e9, thumpT0: -1e9, thumpAmp: 0, goT0: -1e9, ringT0: -1e9, ringX: 0, ringY: 0 };
  const pendingBurst = { on: false, t: 0 };
  let batchAllClear = false;
  let bOx = 0; // board offset this frame (shake / thump), CSS px, device-aligned
  let bOy = 0;

  // ---- state tracking -------------------------------------------------------------------------
  let lastState = null;
  let lastSeed = null;
  let lastMode = null;
  let lastTurn = null;
  const fits = [true, true, true];
  let fitsBoard = null;
  let fitsTray = null;
  // previewPlacement cache for the held piece.
  const pv = { board: null, uid: -1, row: -99, col: -99, result: null };
  const lineMask = new Uint8Array(N_CELLS); // cells in lines the held piece would complete
  let preview = null; // valid preview for the held piece this frame, or null
  let previewClears = false;
  const placedAt = { r: 3.5, c: 3.5, x: 0, y: 0 };
  // Scratch objects reused every frame.
  const o1 = { x: 0, y: 0, cell: 0 };
  const o2 = { x: 0, y: 0, cell: 0 };
  const sv = { x: 0, y: 0, cell: 0, alpha: 1, scale: 1, flash: 0, hide: false };
  const flyTarget = { x: 0, y: 0, inside: false };

  // ---- settings, time -------------------------------------------------------------------------
  function reducedMotion() {
    try {
      const s = getSettings && getSettings();
      return !!(s && s.reducedMotion === true);
    } catch {
      return false;
    }
  }
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const extend = (t) => {
    if (t > activeUntil) activeUntil = t;
  };

  function safeState() {
    try {
      return getState ? getState() : null;
    } catch {
      return null;
    }
  }

  function openContext() {
    try {
      // alpha stays on: the canvas sits over the page background. `desynchronized` is not used:
      // it trades tearing for latency and is ignored by Safari.
      return canvas.getContext('2d', { alpha: true }) || canvas.getContext('2d');
    } catch {
      return canvas.getContext('2d');
    }
  }

  // ---- theme & sizing -------------------------------------------------------------------------
  function applyTheme() {
    theme = readTheme();
    sprites.setTheme(theme);
    palette = theme.tiles.slice();
    palette[0] = theme.tiles[1];
    palette[C_STAR] = theme.star;
    palette[C_PUFF] = theme.dark ? mix(theme.inkSoft, theme.surface2, 0.4) : mix(theme.inkSoft, '#ffffff', 0.55);
    palette[C_WHITE] = '#ffffff';
    palette[C_ACCENT] = theme.accent;
    try {
      // Make sure the display face is ready for canvas text (no-op when already loaded).
      if (typeof document !== 'undefined' && document.fonts && document.fonts.load) {
        document.fonts.load(`32px ${theme.font}`).then(() => wake(), () => {});
      }
    } catch {
      /* optional */
    }
    dragShadow = null;
    dragShadowUid = -1;
    invalidateAll();
  }

  function invalidateAll() {
    layersOk = false;
    grid.markAll();
  }

  let dprCap = DEFAULT_DPR;
  let governed = false;
  /** Apply a maxDpr value: a number pins the cap (1–3), 'auto' = native up to MAX_DPR, governed. */
  function applyMaxDpr(n) {
    if (n === 'auto') {
      dprCap = MAX_DPR;
      governed = true;
    } else {
      dprCap = Number(n) >= 1 ? Math.min(MAX_DPR, Number(n)) : DEFAULT_DPR;
      governed = false;
    }
  }
  applyMaxDpr(maxDpr);
  const gov = { last: 0, min: 1e9, n: 0, miss: 0, pending: false, steppedDown: false };

  /** Feed the governor with one animated frame's start time. */
  function governFrame(t, consecutive) {
    if (!governed || dprCap <= GOVERNED_DPR || dpr <= GOVERNED_DPR) return;
    if (consecutive && gov.last) {
      const iv = t - gov.last;
      if (iv > 3 && iv < gov.min) gov.min = iv;
      const period = Math.min(gov.min, 16.7);
      gov.n++;
      if (iv > period * 1.7) gov.miss++;
      if (gov.n >= GOV_WINDOW) {
        if (gov.miss > GOV_WINDOW * GOV_MISS_SHARE) gov.pending = true;
        gov.n = 0;
        gov.miss = 0;
      }
    }
    gov.last = t;
  }

  // Native devicePixelRatio at the last resize. The matchMedia watcher below does not fire in
  // every engine/emulation, so frames and the idle poll also compare this cheap property read.
  let rawDpr = 0;
  function nativeDpr() {
    try {
      return (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    } catch {
      return 1;
    }
  }
  function readDpr() {
    rawDpr = nativeDpr();
    return Math.min(dprCap, Math.max(1, rawDpr));
  }
  /** Re-layout if the native DPR changed since the last resize. */
  function checkDpr() {
    if (rawDpr && nativeDpr() !== rawDpr) {
      resize();
      return true;
    }
    return false;
  }

  function resize() {
    const w = canvas.clientWidth || 0;
    const h = canvas.clientHeight || 0;
    const nextDpr = readDpr();
    watchDpr(nextDpr);
    if (w < 2 || h < 2) {
      hasSize = false;
      return;
    }
    const bw = Math.round(w * nextDpr);
    const bh = Math.round(h * nextDpr);
    const ins = normalizeInsets(insets, h);
    const changed = !hasSize || bw !== canvas.width || bh !== canvas.height || nextDpr !== dpr
      || w !== layout.width || h !== layout.height
      || ins.top !== layout.insets.top || ins.bottom !== layout.insets.bottom;
    hasSize = true;
    if (!changed) return;
    dpr = nextDpr;
    if (canvas.width !== bw) canvas.width = bw;
    if (canvas.height !== bh) canvas.height = bh;
    layout = computeLayout(w, h, dpr, insets);
    layoutGen++;
    boardPx = Math.round(layout.board.cell * dpr);
    trayPx = Math.round(layout.tray.slots[0].cell * dpr);
    grid.resize(bw, bh, TILE_CSS * dpr);
    sprites.clear();
    dragShadow = null;
    dragShadowUid = -1;
    dropPositional();
    invalidateAll();
    wake();
  }

  // A DPR change (zoom, moving the window to another screen) does not always resize the canvas box.
  let dprQuery = null;
  let dprWatched = 0;
  const onDprChange = () => resize();
  function watchDpr(ratio) {
    if (ratio === dprWatched || typeof matchMedia !== 'function') return;
    try {
      if (dprQuery && dprQuery.removeEventListener) dprQuery.removeEventListener('change', onDprChange);
      const raw = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
      dprQuery = matchMedia(`(resolution: ${raw}dppx)`);
      if (dprQuery.addEventListener) dprQuery.addEventListener('change', onDprChange);
      dprWatched = ratio;
    } catch {
      dprQuery = null;
    }
  }

  /** Effects positioned in canvas px are meaningless after a re-layout: finish them now. */
  function dropPositional() {
    particles.clear();
    for (const tx of texts) tx.on = false;
    for (const f of flyers) f.on = false;
    for (const b of bands) b.on = false;
    fx.ringT0 = -1e9;
    pendingBurst.on = false;
    for (const sf of slotFx) if (sf.kind === S_RETURN) sf.kind = S_NONE;
    fxDx.fill(0);
    fxDy.fill(0);
  }

  function computeFrame() {
    const b = layout.board;
    const f = Math.round(b.cell * 0.17 * dpr) / dpr;
    fr.x = b.x - f;
    fr.y = b.y - f;
    fr.w = b.size + f * 2;
    fr.h = b.size + f * 2;
    fr.r = b.cell * 0.36;
    fr.lip = Math.max(2, b.cell * 0.09);
  }

  // ---- layers ---------------------------------------------------------------------------------
  function buildLayers() {
    computeFrame();
    // Board layer: frame with its lip, sockets; tiles are patched in by syncStatic().
    const bx = Math.round(fr.x * dpr);
    const by = Math.round(fr.y * dpr);
    const bw = Math.ceil(fr.w * dpr);
    const bh = Math.ceil((fr.h + fr.lip) * dpr) + 1;
    if (!boardLayer) boardLayer = makeCanvas(1, 1);
    boardLayer.width = bw;
    boardLayer.height = bh;
    bctx = boardLayer.getContext('2d');
    BL.x = bx;
    BL.y = by;
    BL.w = bw;
    BL.h = bh;
    BL.cellX = Math.round(layout.board.x * dpr) - bx;
    BL.cellY = Math.round(layout.board.y * dpr) - by;
    const g = bctx;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, bw, bh);
    roundRectPath(g, 0, fr.lip, fr.w, fr.h, fr.r);
    g.fillStyle = theme.dark ? mix(theme.boardBg, '#05010C', 0.45) : mix(theme.boardBg, '#B98A5A', 0.45);
    g.fill();
    roundRectPath(g, 0, 0, fr.w, fr.h, fr.r);
    g.fillStyle = theme.boardBg;
    g.fill();
    g.setTransform(1, 0, 0, 1, 0, 0);
    const socket = sprites.tile(HUE_EMPTY, 0, boardPx);
    for (let r = 0; r < BOARD_SIZE; r++) {
      for (let c = 0; c < BOARD_SIZE; c++) g.drawImage(socket, BL.cellX + c * boardPx, BL.cellY + r * boardPx);
    }
    staticCode.fill(C_SOCKET);

    // Tray layer: the tray rect, empty; slots are patched in by syncStatic().
    const t = layout.tray;
    const tx = Math.floor(t.x * dpr);
    const ty = Math.floor(t.y * dpr);
    const tw = Math.max(1, Math.ceil((t.x + t.width) * dpr) - tx);
    const th = Math.max(1, Math.ceil((t.y + t.height) * dpr) - ty);
    if (!trayLayer) trayLayer = makeCanvas(1, 1);
    trayLayer.width = tw;
    trayLayer.height = th;
    tctx = trayLayer.getContext('2d');
    TL.x = tx;
    TL.y = ty;
    TL.w = tw;
    TL.h = th;
    slotCode.fill(-1);
    layersOk = true;
    grid.markAll();
  }

  /** Board code wanted in the static layer for cell i at time t. */
  function wantedCell(i, s, t, rm) {
    if (fxType[i] !== FX_NONE) return C_SOCKET;
    const hue = s.board.cells[i];
    if (hue) {
      if (previewClears && lineMask[i]) return C_SOCKET; // lifted and glowing: drawn on top
      return hue + (s.board.stars[i] ? C_STARBIT : 0);
    }
    if (s.status === 'over' && goCellK(i, t, rm) >= 1) return C_DIM;
    return C_SOCKET;
  }

  function patchCell(i, code) {
    const r = (i / BOARD_SIZE) | 0;
    const c = i - r * BOARD_SIZE;
    const x = BL.cellX + c * boardPx;
    const y = BL.cellY + r * boardPx;
    const g = bctx;
    g.fillStyle = theme.boardBg;
    g.fillRect(x, y, boardPx, boardPx);
    g.drawImage(sprites.tile(HUE_EMPTY, 0, boardPx), x, y);
    if (code === C_DIM) g.drawImage(sprites.tile(HUE_DIM, 0, boardPx), x, y);
    else if (code !== C_SOCKET) g.drawImage(sprites.tile(code & 15, code & C_STARBIT ? 1 : 0, boardPx), x, y);
    staticCode[i] = code;
    grid.mark(BL.x + x + Math.round(bOx * dpr), BL.y + y + Math.round(bOy * dpr), boardPx, boardPx);
  }

  function slotIsDynamic(i, s) {
    if (drag.on && drag.trayIndex === i) return true;
    if (slotFx[i].kind !== S_NONE) return true;
    if (hint && hint.trayIndex === i) return true;
    if (swapMode && s && s.status === 'playing') return true;
    return false;
  }

  function patchSlot(i, piece, dim, code) {
    const sl = layout.tray.slots[i];
    const x0 = Math.max(0, Math.floor(sl.x * dpr) - TL.x);
    const x1 = Math.min(TL.w, Math.ceil((sl.x + sl.width) * dpr) - TL.x);
    const g = tctx;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(x0, 0, x1 - x0, TL.h);
    if (piece) {
      const o = pieceOriginInSlot(layout, i, piece, o2);
      g.setTransform(dpr, 0, 0, dpr, -TL.x, -TL.y);
      drawPieceOn(g, piece, o.x, o.y, o.cell, dim ? 0.85 : 1, 1, dim ? HUE_DIM : 0, 0);
      g.setTransform(1, 0, 0, 1, 0, 0);
    }
    slotCode[i] = code;
    grid.mark(TL.x + x0, TL.y, x1 - x0, TL.h);
  }

  function syncStatic(s, t, rm) {
    if (!layersOk) buildLayers();
    if (s && s.board && s.board.cells) {
      for (let i = 0; i < N_CELLS; i++) {
        const code = wantedCell(i, s, t, rm);
        if (code !== staticCode[i]) patchCell(i, code);
      }
    } else {
      for (let i = 0; i < N_CELLS; i++) if (staticCode[i] !== C_SOCKET) patchCell(i, C_SOCKET);
    }
    const tray = s && s.tray;
    for (let i = 0; i < TRAY_SIZE; i++) {
      const piece = tray ? tray[i] : null;
      let code = -1;
      if (piece && !slotIsDynamic(i, s)) code = piece.uid * 2 + (fits[i] ? 0 : 1);
      if (code !== slotCode[i]) patchSlot(i, code >= 0 ? piece : null, code >= 0 && !fits[i], code);
    }
  }

  // ---- loop -----------------------------------------------------------------------------------
  function isHidden() {
    try {
      return typeof document !== 'undefined' && document.hidden === true;
    } catch {
      return false;
    }
  }

  function clearTimers() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = 0;
    if (decorTimer) clearTimeout(decorTimer);
    decorTimer = 0;
  }

  function schedule() {
    if (!running || destroyed || raf || isHidden()) return;
    clearTimers();
    raf = requestAnimationFrame(frame);
  }

  function wake() {
    schedule();
  }

  function scheduleDecor(t) {
    if (!running || destroyed || raf || decorTimer || isHidden()) return;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = 0;
    }
    const wait = Math.max(0, DECOR_MS - (now() - t) - 4);
    decorTimer = setTimeout(onDecor, wait);
  }
  function onDecor() {
    decorTimer = 0;
    schedule();
  }

  // While idle, a cheap timer notices state changes that arrived without events (e.g. a restore
  // without reset()); it never draws by itself.
  function armIdle() {
    if (idleTimer || !running || destroyed || isHidden()) return;
    idleTimer = setTimeout(onIdle, 300);
  }
  function onIdle() {
    idleTimer = 0;
    if (!running || destroyed) return;
    if (checkDpr() || checkState(safeState())) wake();
    else armIdle();
  }

  let seenBoard = null;
  let seenTray = null;
  let seenStatus = null;
  let seenStuck = null;
  /** Notices a different game or changed board/tray. Returns true when a redraw is needed. */
  function checkState(s) {
    let changed = false;
    if (s !== lastState) {
      // A new Game object means a new game or a restore: animations from the old one must go.
      // Tolerates getState() returning fresh wrappers of the same snapshot.
      if (lastState && (!s || s.seed !== lastSeed || s.mode !== lastMode || s.turn !== lastTurn)) dropAnimations();
      lastState = s;
      changed = true;
    }
    if (s) {
      lastSeed = s.seed;
      lastMode = s.mode;
      lastTurn = s.turn;
      if (s.board !== seenBoard || s.tray !== seenTray || s.status !== seenStatus || s.stuck !== seenStuck) {
        seenBoard = s.board;
        seenTray = s.tray;
        seenStatus = s.status;
        seenStuck = s.stuck;
        changed = true;
      }
    }
    return changed;
  }

  function frame() {
    raf = 0;
    if (!running || destroyed) return;
    const t = now();
    const dt = lastFrame ? Math.min(50, Math.max(0, t - lastFrame)) : 0;
    lastFrame = t;
    // Hooks first (the input module turns the freshest pointer position into a Drag here), so this
    // frame draws input received up to its start.
    let want = false;
    for (let i = 0; i < frameHooks.length; i++) {
      try {
        if (frameHooks[i](t)) want = true;
      } catch (err) {
        if (typeof console !== 'undefined') console.error('render: frame hook', err);
      }
    }
    checkDpr();
    const s = safeState();
    checkState(s);
    const rm = reducedMotion();
    update(t, dt, s, rm);
    if (hasSize && !contextLost) render(t, s, rm);
    lastT = t;
    const mode = animMode(t, s, rm);
    governFrame(t, wasContinuous);
    wasContinuous = want || mode === 2;
    if (!wasContinuous) gov.last = 0;
    if (gov.pending && mode === 0 && !drag.on) {
      // Idle and nothing held: the resolution change (a full repaint) cannot interrupt anything.
      gov.pending = false;
      gov.steppedDown = true;
      dprCap = GOVERNED_DPR;
      resize();
    }
    if (want || mode === 2) schedule();
    else if (mode === 1) scheduleDecor(t);
    else {
      lastFrame = 0;
      armIdle();
    }
  }

  /** 2: something moves every frame; 1: only looping decorations; 0: nothing — sleep. */
  function animMode(t, s, rm) {
    if (t < activeUntil || particles.count > 0) return 2;
    if (drag.on && (t - pick.t0 < PICKUP_MS || (previewClears && !rm))) return 2;
    if (rm) return 0;
    if (hint || (swapMode && s && s.status === 'playing') || (s && s.stuck && s.status === 'playing')) return 1;
    return 0;
  }

  // ---- update: every state transition of the animations lives here --------------------------------
  function update(t, dt, s, rm) {
    particles.update(dt);
    const b = layout.board;
    const cell = b.cell;
    for (let i = 0; i < N_CELLS; i++) {
      const type = fxType[i];
      if (type === FX_NONE) continue;
      const el = t - fxT0[i];
      if (type === FX_PLACE) {
        if (rm || el >= SQUASH_MS) fxType[i] = FX_NONE;
        continue;
      }
      if (rm) {
        if (el >= CLEAR_RM) fxType[i] = FX_NONE;
        continue;
      }
      const lt = el - fxDelay[i];
      if (lt >= 0 && !fxSpawned[i]) {
        fxSpawned[i] = 1;
        const r = (i / BOARD_SIZE) | 0;
        const c = i - r * BOARD_SIZE;
        spawnBurst(b.x + (c + 0.5) * cell, b.y + (r + 0.5) * cell, fxHue[i], cell);
      }
      if (lt >= CLEAR_POP) fxType[i] = FX_NONE;
    }
    for (let i = 0; i < bands.length; i++) {
      if (bands[i].on && t - bands[i].t0 >= (rm ? 200 : BAND_MS)) bands[i].on = false;
    }
    for (let i = 0; i < texts.length; i++) {
      if (texts[i].on && t >= texts[i].end) texts[i].on = false;
    }
    updateFlyers(t);
    // Slot animations apply only while the state still holds the piece they were made for.
    const tray = s && s.tray;
    for (let i = 0; i < TRAY_SIZE; i++) {
      const sf = slotFx[i];
      if (sf.kind === S_NONE) continue;
      const piece = tray ? tray[i] : null;
      if (!piece || !sf.piece || piece.uid !== sf.piece.uid) {
        sf.kind = S_NONE;
        continue;
      }
      const el = t - sf.t0;
      if (sf.kind === S_SWAP) {
        if (el >= (sf.rm ? 160 : SWAP_OUT + SWAP_IN)) sf.kind = S_NONE;
      } else if (el >= sf.dur) sf.kind = S_NONE;
    }
    if (pendingBurst.on && t >= pendingBurst.t) {
      pendingBurst.on = false;
      allClearBurst();
    }
    updateFits(s);
    updatePreview(s);
    // Board offsets: stuck shake (sideways) and multi-line thump (down then back).
    let ox = 0;
    let oy = 0;
    if (!rm) {
      const st = t - fx.shakeT0;
      if (st >= 0 && st < SHAKE_MS) {
        const k = st / SHAKE_MS;
        ox = Math.sin(k * Math.PI * 7) * (1 - k) * cell * 0.13;
      }
      const tt = t - fx.thumpT0;
      if (tt >= 0 && tt < THUMP_MS) {
        const k = tt / THUMP_MS;
        oy = Math.sin(k * Math.PI * 2.5) * Math.exp(-k * 4) * cell * fx.thumpAmp;
      }
    }
    bOx = Math.round(ox * dpr) / dpr;
    bOy = Math.round(oy * dpr) / dpr;
  }

  function updateFits(s) {
    const tray = s && s.tray;
    if (tray === fitsTray && (s ? s.board : null) === fitsBoard) return;
    fitsTray = tray;
    fitsBoard = s ? s.board : null;
    for (let i = 0; i < TRAY_SIZE; i++) {
      const piece = tray && tray[i];
      let ok = true;
      if (piece && s.board) {
        try {
          ok = fitsAnywhere(s.board, piece);
        } catch {
          ok = true;
        }
      }
      fits[i] = ok;
    }
  }

  function updatePreview(s) {
    preview = null;
    previewClears = false;
    if (!drag.on || !s || !s.board || drag.row == null || drag.col == null || !drag.valid) return;
    const uid = drag.piece.uid;
    if (!(pv.board === s.board && pv.uid === uid && pv.row === drag.row && pv.col === drag.col)) {
      pv.board = s.board;
      pv.uid = uid;
      pv.row = drag.row;
      pv.col = drag.col;
      try {
        pv.result = previewPlacement(s.board, drag.piece, drag.row, drag.col);
      } catch {
        pv.result = null;
      }
      lineMask.fill(0);
      const res = pv.result;
      if (res && res.valid) {
        for (let k = 0; k < res.clears.rows.length; k++) {
          const r = res.clears.rows[k];
          for (let c = 0; c < BOARD_SIZE; c++) lineMask[r * BOARD_SIZE + c] = 1;
        }
        for (let k = 0; k < res.clears.cols.length; k++) {
          const c = res.clears.cols[k];
          for (let r = 0; r < BOARD_SIZE; r++) lineMask[r * BOARD_SIZE + c] = 1;
        }
      }
    }
    const res = pv.result;
    if (res && res.valid) {
      preview = res;
      previewClears = res.clears.rows.length > 0 || res.clears.cols.length > 0;
    }
  }

  // ---- render -------------------------------------------------------------------------------------
  function render(t, s, rm) {
    if (!ctx) return;
    syncStatic(s, t, rm);
    // Measure pass: the same draw code, collecting bounds into the dirty grid.
    measuring = true;
    try {
      drawDynamic(t, s, rm);
    } finally {
      measuring = false;
    }
    const n = grid.build();
    dbg.lastN = n;
    dbg.frames++;
    if (n === 0) {
      grid.commit();
      return;
    }
    const W = canvas.width;
    const H = canvas.height;
    const boX = Math.round(bOx * dpr);
    const boY = Math.round(bOy * dpr);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    dbg.drawn++;
    if (n === DIRTY_FULL) {
      dbg.full++;
      dbg.pxDrawn += W * H;
      dbg.rects = 1;
      ctx.clearRect(0, 0, W, H);
      if (boardLayer) ctx.drawImage(boardLayer, BL.x + boX, BL.y + boY);
      if (trayLayer) ctx.drawImage(trayLayer, TL.x, TL.y);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.imageSmoothingEnabled = true;
      drawDynamic(t, s, rm);
    } else {
      dbg.rects = n;
      dbg.pxDrawn += grid.area();
      const { rx, ry, rw, rh } = grid;
      for (let i = 0; i < n; i++) {
        ctx.clearRect(rx[i], ry[i], rw[i], rh[i]);
        copyLayer(boardLayer, BL.x + boX, BL.y + boY, BL.w, BL.h, rx[i], ry[i], rw[i], rh[i]);
        copyLayer(trayLayer, TL.x, TL.y, TL.w, TL.h, rx[i], ry[i], rw[i], rh[i]);
      }
      // One pass per rectangle, each clipped to that single rectangle. A single clip made of the
      // union of several rectangles is a complex clip region, and Skia then rasterizes dashed
      // strokes and scaled images slightly differently from an unclipped draw (dash ends move a
      // pixel, tile edges shift), so moving things would shimmer at rect seams. Simple rect clips
      // give pixels identical to a full repaint (tests/render/browser.e2e.mjs checks this).
      ctx.imageSmoothingEnabled = true;
      for (let i = 0; i < n; i++) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(rx[i], ry[i], rw[i], rh[i]);
        ctx.clip();
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        clipX0 = rx[i] / dpr;
        clipY0 = ry[i] / dpr;
        clipX1 = (rx[i] + rw[i]) / dpr;
        clipY1 = (ry[i] + rh[i]) / dpr;
        drawDynamic(t, s, rm);
        ctx.restore();
      }
      clipX0 = -1e9;
      clipY0 = -1e9;
      clipX1 = 1e9;
      clipY1 = 1e9;
    }
    ctx.globalAlpha = 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    grid.commit();
  }

  /** Copy the part of a layer placed at (lx, ly) that falls inside the device rect (x, y, w, h). */
  function copyLayer(layer, lx, ly, lw, lh, x, y, w, h) {
    if (!layer) return;
    const x0 = Math.max(x, lx);
    const y0 = Math.max(y, ly);
    const x1 = Math.min(x + w, lx + lw);
    const y1 = Math.min(y + h, ly + lh);
    if (x1 <= x0 || y1 <= y0) return;
    ctx.drawImage(layer, x0 - lx, y0 - ly, x1 - x0, y1 - y0, x0, y0, x1 - x0, y1 - y0);
  }

  // ---- drawing primitives (measure-aware) -------------------------------------------------------------
  /** Bounds of something about to be drawn, CSS px (padded for antialiasing). */
  function mark(x, y, w, h) {
    const p = 2;
    grid.mark(x * dpr - p, y * dpr - p, w * dpr + p * 2, h * dpr + p * 2);
  }

  /** Blit a cell-sized sprite with its top-left at (x, y) and side `size` CSS px. */
  function blit(sprite, x, y, size) {
    if (measuring) return mark(x, y, size, size);
    if (culled(x, y, size, size)) return;
    ctx.drawImage(sprite, x, y, size, size);
  }
  function blitWH(sprite, x, y, w, h) {
    if (measuring) return mark(x, y, w, h);
    if (culled(x, y, w, h)) return;
    ctx.drawImage(sprite, x, y, w, h);
  }

  /** Blit centred at (cx, cy), scaled and rotated. Restores the base transform. */
  function blitXf(sprite, cx, cy, w, h, angle) {
    if (measuring) {
      const r = angle ? Math.hypot(w, h) / 2 : 0;
      if (r) mark(cx - r, cy - r, r * 2, r * 2);
      else mark(cx - w / 2, cy - h / 2, w, h);
      return;
    }
    const rr = Math.max(w, h);
    if (culled(cx - rr, cy - rr, rr * 2, rr * 2)) return;
    if (angle) {
      const c = Math.cos(angle) * dpr;
      const s = Math.sin(angle) * dpr;
      ctx.setTransform(c, s, -s, c, cx * dpr, cy * dpr);
      ctx.drawImage(sprite, -w / 2, -h / 2, w, h);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    } else {
      ctx.drawImage(sprite, cx - w / 2, cy - h / 2, w, h);
    }
  }

  function fillRR(x, y, w, h, r) {
    if (measuring) return mark(x, y, w, h);
    if (culled(x, y, w, h)) return;
    roundRectPath(ctx, x, y, w, h, r);
    ctx.fill();
  }

  /** Stroked round rect; measured as four edge strips so the inside is not repainted. */
  function strokeRR(x, y, w, h, r, lw) {
    if (measuring) {
      const e = lw / 2 + 1;
      const band = Math.max(r, lw) + e;
      mark(x - e, y - e, w + e * 2, band);
      mark(x - e, y + h - band + e, w + e * 2, band);
      mark(x - e, y - e, band, h + e * 2);
      mark(x + w - band + e, y - e, band, h + e * 2);
      return;
    }
    if (culled(x - lw, y - lw, w + lw * 2, h + lw * 2)) return;
    roundRectPath(ctx, x, y, w, h, r);
    ctx.stroke();
  }

  function spritePxFor(cell) {
    const tc = layout.tray.slots[0].cell;
    return cell * 2 < layout.board.cell + tc ? trayPx : boardPx;
  }

  /**
   * Draw a piece with its bounding-box top-left at (x, y) and pitch `cell`, on any context.
   * `scale` is applied about the piece centre.
   */
  function drawPieceOn(g, piece, x, y, cell, alpha, scale, hueOverride, flash) {
    if (!piece || alpha <= 0) return;
    const px = spritePxFor(cell);
    const hue = hueOverride || piece.hue;
    const cells = piece.cells;
    const cx = x + (piece.cols * cell) / 2;
    const cy = y + (piece.rows * cell) / 2;
    const sc = cell * scale;
    if (measuring && g === ctx) {
      for (let i = 0; i < cells.length; i++) {
        mark(cx + (x + cells[i][1] * cell - cx) * scale, cy + (y + cells[i][0] * cell - cy) * scale, sc, sc);
      }
      return;
    }
    g.globalAlpha = alpha;
    const white = flash > 0 ? sprites.tile(HUE_WHITE, 0, px) : null;
    // Every square's edges land on device pixels and a neighbour starts exactly where this one
    // ends, so a shape never shows a hairline between its squares, whatever its size or position.
    const ox = cx + (x - cx) * scale;
    const oy = cy + (y - cy) * scale;
    for (let i = 0; i < cells.length; i++) {
      const tx = Math.round((ox + cells[i][1] * sc) * dpr) / dpr;
      const ty = Math.round((oy + cells[i][0] * sc) * dpr) / dpr;
      const tw = Math.round((ox + (cells[i][1] + 1) * sc) * dpr) / dpr - tx;
      const th = Math.round((oy + (cells[i][0] + 1) * sc) * dpr) / dpr - ty;
      if (g === ctx && culled(tx, ty, tw, th)) continue;
      g.drawImage(sprites.tile(hue, i === piece.star ? 1 : 0, px), tx, ty, tw, th);
      if (white) {
        g.globalAlpha = alpha * flash;
        g.drawImage(white, tx, ty, tw, th);
        g.globalAlpha = alpha;
      }
    }
    g.globalAlpha = 1;
  }
  function drawPiece(piece, x, y, cell, alpha, scale, hueOverride, flash) {
    drawPieceOn(ctx, piece, x, y, cell, alpha, scale, hueOverride, flash);
  }

  // ---- dynamic scene --------------------------------------------------------------------------------
  function drawDynamic(t, s, rm) {
    if (measuring && (bOx || bOy)) {
      // The whole board layer moves.
      mark(fr.x + bOx, fr.y + bOy, fr.w, fr.h + fr.lip);
    }
    drawBoard(t, s, rm);
    drawTray(t, s, rm);
    drawRing(t);
    drawDrag(t, rm);
    if (measuring) particles.mark(grid, dpr);
    else if (particles.count) particles.draw(ctx, dpr, palette, clipX0, clipY0, clipX1, clipY1);
    drawFlyers(t);
    drawTexts(t);
    if (!measuring) ctx.globalAlpha = 1;
  }

  function goCellK(i, t, rm) {
    const r = (i / BOARD_SIZE) | 0;
    const c = i - r * BOARD_SIZE;
    const delay = rm ? 0 : (BOARD_SIZE - 1 - r) * GO_ROW + c * 7;
    return clamp01((t - fx.goT0 - delay) / (rm ? 220 : GO_CELL));
  }

  function drawBoard(t, s, rm) {
    const b = layout.board;
    const cell = b.cell;
    const bx = b.x + bOx;
    const by = b.y + bOy;

    // Stuck: the frame breathes in the danger colour.
    if (s && s.stuck && s.status === 'playing') {
      const a = rm ? 0.7 : 0.45 + 0.35 * Math.sin(t / 260);
      ctx.globalAlpha = a;
      ctx.lineWidth = Math.max(2, cell * 0.07);
      ctx.strokeStyle = theme.danger;
      strokeRR(fr.x + bOx, fr.y + bOy, fr.w, fr.h, fr.r, ctx.lineWidth);
      ctx.globalAlpha = 1;
    }
    if (s && s.board && s.board.cells) {
      const cells = s.board.cells;
      const stars = s.board.stars;
      const pulse = rm ? 0.5 : 0.5 + 0.5 * Math.sin(t / 140);

      // Would-clear lines: a soft band behind their (lifted) tiles.
      if (previewClears) {
        const rows = preview.clears.rows;
        const cols = preview.clears.cols;
        ctx.fillStyle = theme.accent;
        ctx.globalAlpha = 0.16 + 0.12 * pulse;
        const pad = cell * 0.02;
        for (let i = 0; i < rows.length; i++) fillRR(bx - pad, by + rows[i] * cell - pad, b.size + pad * 2, cell + pad * 2, cell * 0.3);
        for (let i = 0; i < cols.length; i++) fillRR(bx + cols[i] * cell - pad, by - pad, cell + pad * 2, b.size + pad * 2, cell * 0.3);
        ctx.globalAlpha = 1;
      }

      // Game-over fill: grey tiles rise row by row from the bottom (settled ones are static).
      if (s.status === 'over') {
        const dim = sprites.tile(HUE_DIM, 0, boardPx);
        for (let i = 0; i < N_CELLS; i++) {
          if (cells[i] || fxType[i] !== FX_NONE) continue;
          const k = goCellK(i, t, rm);
          if (k <= 0 || k >= 1) continue;
          const r = (i / BOARD_SIZE) | 0;
          const c = i - r * BOARD_SIZE;
          const x = bx + c * cell;
          const y = by + r * cell;
          if (rm) {
            ctx.globalAlpha = k;
            blit(dim, x, y, cell);
            ctx.globalAlpha = 1;
          } else {
            const sc = easeOutBack(k, 2.2);
            blitXf(dim, x + cell / 2, y + cell / 2, cell * sc, cell * sc, 0);
          }
        }
      }

      // Ghost of the held piece: tinted socket with a coloured rim (reads on both themes).
      if (preview) {
        const hue = drag.piece.hue;
        const color = theme.tiles[hue] || theme.accent;
        const pc = preview.cells;
        const lwPx = Math.max(2, cell * 0.075) * dpr;
        const fill = sprites.outline(0, hue, color, boardPx, lwPx);
        const rim = sprites.outline(1, hue, color, boardPx, lwPx);
        const fa = previewClears ? 0.45 + 0.15 * pulse : 0.3;
        for (let i = 0; i < pc.length; i++) {
          const x = bx + pc[i][1] * cell;
          const y = by + pc[i][0] * cell;
          ctx.globalAlpha = fa;
          blit(fill, x, y, cell);
          ctx.globalAlpha = 0.95;
          blit(rim, x, y, cell);
        }
        ctx.globalAlpha = 1;
      }

      // Would-clear lines: their tiles hop in a wave along the line and glow.
      if (previewClears) {
        const white = sprites.tile(HUE_WHITE, 0, boardPx);
        for (let i = 0; i < N_CELLS; i++) {
          if (!lineMask[i] || !cells[i] || fxType[i] !== FX_NONE) continue;
          const r = (i / BOARD_SIZE) | 0;
          const c = i - r * BOARD_SIZE;
          const wave = rm ? 0.5 : 0.5 + 0.5 * Math.sin(t / 110 - (c + r) * 0.8);
          const x = bx + c * cell;
          const y = by + r * cell - (rm ? 0 : Math.round(cell * 0.07 * wave * dpr) / dpr);
          blit(sprites.tile(cells[i], stars[i], boardPx), x, y, cell);
          ctx.globalAlpha = 0.22 + 0.28 * wave;
          blit(white, x, y, cell);
          ctx.globalAlpha = 1;
        }
      }

      // Hint: pulsing outline where the suggested piece goes.
      if (hint && s.tray && s.tray[hint.trayIndex]) {
        const piece = s.tray[hint.trayIndex];
        const hp = rm ? 0.6 : 0.5 + 0.5 * Math.sin((t - hintT0) / 200);
        ctx.globalAlpha = 0.16 + 0.14 * hp;
        const ghost = sprites.tile(piece.hue, 0, boardPx);
        for (let i = 0; i < piece.cells.length; i++) {
          blit(ghost, bx + (hint.col + piece.cells[i][1]) * cell, by + (hint.row + piece.cells[i][0]) * cell, cell);
        }
        ctx.globalAlpha = 0.55 + 0.45 * hp;
        const rim = sprites.outline(2, 10, theme.accent, boardPx, Math.max(2, cell * 0.07) * dpr);
        for (let i = 0; i < piece.cells.length; i++) {
          blit(rim, bx + (hint.col + piece.cells[i][1]) * cell, by + (hint.row + piece.cells[i][0]) * cell, cell);
        }
        ctx.globalAlpha = 1;
      }
    }

    drawCellFx(t, rm, bx, by);
    drawBands(t, rm, bx, by);
  }

  function drawCellFx(t, rm, bx, by) {
    const cell = layout.board.cell;
    const white = sprites.tile(HUE_WHITE, 0, boardPx);
    for (let i = 0; i < N_CELLS; i++) {
      const type = fxType[i];
      if (type === FX_NONE) continue;
      const r = (i / BOARD_SIZE) | 0;
      const c = i - r * BOARD_SIZE;
      const el = Math.max(0, t - fxT0[i]);
      const sprite = sprites.tile(fxHue[i], fxStar[i], boardPx);
      let x = bx + c * cell;
      let y = by + r * cell;
      if (!rm && el < SLIDE_MS && (fxDx[i] || fxDy[i])) {
        const k = 1 - easeOutCubic(el / SLIDE_MS);
        x += fxDx[i] * k;
        y += fxDy[i] * k;
      }
      if (type === FX_PLACE) {
        // Squash-and-settle: a damped wobble anchored at the tile's bottom, plus a quick flash.
        const q = clamp01((el - SLIDE_MS * 0.5) / (SQUASH_MS - SLIDE_MS * 0.5));
        let v = Math.exp(-4.5 * q) * Math.sin(q * Math.PI * 3);
        // Snap the tail of the wobble to rest: sub-pixel scale changes only shimmer.
        if (Math.abs(v * 0.2 * cell * dpr) < 0.5) v = 0;
        const w = cell * (1 + 0.2 * v);
        const h = cell * (1 - 0.2 * v);
        const dx = x + (cell - w) / 2;
        const dy = y + cell - h;
        blitWH(sprite, dx, dy, w, h);
        const flash = 0.55 * (1 - clamp01(el / 150));
        if (flash > 0) {
          ctx.globalAlpha = flash;
          blitWH(white, dx, dy, w, h);
          ctx.globalAlpha = 1;
        }
        continue;
      }
      // FX_CLEAR
      if (rm) {
        ctx.globalAlpha = 1 - clamp01(el / CLEAR_RM);
        blit(sprite, x, y, cell);
        ctx.globalAlpha = 1;
        continue;
      }
      const delay = fxDelay[i];
      const lt = el - delay;
      if (lt < 0) {
        // Lit up at once, waiting for the pop to ripple to this cell.
        blit(sprite, x, y, cell);
        ctx.globalAlpha = 0.3 + 0.3 * clamp01(el / Math.max(1, delay));
        blit(white, x, y, cell);
        ctx.globalAlpha = 1;
        continue;
      }
      const p = lt / CLEAR_POP;
      let sc;
      let a = 1;
      let ang = 0;
      let wh;
      if (p < 0.3) {
        sc = 1 + 0.18 * easeOutCubic(p / 0.3);
        wh = 0.6 + 0.25 * (p / 0.3);
      } else {
        const k = (p - 0.3) / 0.7;
        sc = 1.18 * (1 - easeInCubic(k));
        a = 1 - k * 0.5;
        ang = ((r + c) % 2 ? 1 : -1) * 0.6 * k;
        wh = 0.85 * (1 - k);
      }
      if (sc <= 0.01) continue;
      ctx.globalAlpha = a;
      blitXf(sprite, x + cell / 2, y + cell / 2, cell * sc, cell * sc, ang);
      ctx.globalAlpha = a * wh;
      blitXf(white, x + cell / 2, y + cell / 2, cell * sc, cell * sc, ang);
      ctx.globalAlpha = 1;
    }
  }

  function drawBands(t, rm, bx, by) {
    const b = layout.board;
    const dur = rm ? 200 : BAND_MS;
    ctx.fillStyle = '#ffffff';
    for (let i = 0; i < bands.length; i++) {
      const band = bands[i];
      if (!band.on) continue;
      const k = (t - band.t0) / dur;
      if (k < 0 || k >= 1) continue;
      const grow = rm ? 0 : easeOutCubic(k) * b.cell * 0.25;
      ctx.globalAlpha = 0.55 * (1 - k) * (1 - k);
      if (band.isRow) fillRR(bx - grow, by + band.index * b.cell - grow * 0.6, b.size + grow * 2, b.cell + grow * 1.2, b.cell * 0.4);
      else fillRR(bx + band.index * b.cell - grow * 0.6, by - grow, b.cell + grow * 1.2, b.size + grow * 2, b.cell * 0.4);
    }
    ctx.globalAlpha = 1;
  }

  /**
   * Where slot i's piece is drawn right now (deal / swap-in / return / hint / swap-mode effects
   * included). Writes `sv`; sv.hide when nothing is drawn for it.
   */
  function slotVisual(i, piece, t, rm, s) {
    const slot = layout.tray.slots[i];
    const sf = slotFx[i];
    const o = pieceOriginInSlot(layout, i, piece, o1);
    sv.x = o.x;
    sv.y = o.y;
    sv.cell = o.cell;
    sv.alpha = 1;
    sv.scale = 1;
    sv.flash = 0;
    sv.hide = false;
    if (hint && hint.trayIndex === i && !rm) sv.scale = 1 + 0.05 * (0.5 + 0.5 * Math.sin((t - hintT0) / 200));
    if (swapMode && s && s.status === 'playing' && !rm) sv.scale *= 1 + 0.04 * Math.sin(t / 160 + i * 2);
    if (sf.kind === S_DEAL) {
      const el = t - sf.t0;
      if (el < 0) {
        sv.hide = true;
        return sv;
      }
      const k = clamp01(el / sf.dur);
      if (sf.rm) sv.alpha = k;
      else {
        const e = easeOutBack(k, 1.8);
        sv.y += (1 - e) * Math.min(slot.height * 0.3, layout.board.cell * 1.2);
        sv.scale *= 0.6 + 0.4 * e;
        sv.alpha = clamp01(k * 5);
      }
    } else if (sf.kind === S_SWAP) {
      const el = t - sf.t0;
      if (sf.rm) sv.alpha = clamp01(el / 160);
      else if (el < SWAP_OUT) sv.hide = true;
      else {
        const k = clamp01((el - SWAP_OUT) / SWAP_IN);
        sv.scale *= easeOutBack(k, 2.6);
        sv.flash = 0.6 * (1 - k);
      }
    } else if (sf.kind === S_RETURN) {
      const k = clamp01((t - sf.t0) / sf.dur);
      const e = easeOutBack(k, 1.4);
      sv.x = lerp(sf.fx, o.x, e);
      sv.y = lerp(sf.fy, o.y, e);
      sv.cell = lerp(sf.fcell, o.cell, easeOutCubic(k));
    }
    return sv;
  }

  function drawTray(t, s, rm) {
    const tray = s && s.tray;
    if (!tray) return;
    const slots = layout.tray.slots;
    for (let i = 0; i < TRAY_SIZE; i++) {
      const piece = tray[i];
      if (!piece || !slotIsDynamic(i, s)) continue;
      if (drag.on && drag.trayIndex === i) continue;
      const slot = slots[i];
      const sf = slotFx[i];
      const dim = !fits[i] ? HUE_DIM : 0;
      const o = pieceOriginInSlot(layout, i, piece, o2);
      const cell = o.cell;

      // Hint glow and swap-mode invitation sit behind the piece.
      if (hint && hint.trayIndex === i) {
        const hp = rm ? 0.6 : 0.5 + 0.5 * Math.sin((t - hintT0) / 200);
        const pad = cell * 0.45;
        ctx.globalAlpha = 0.18 + 0.2 * hp;
        ctx.fillStyle = theme.accent;
        fillRR(o.x - pad, o.y - pad, piece.cols * cell + pad * 2, piece.rows * cell + pad * 2, cell * 0.7);
        ctx.globalAlpha = 1;
      }
      if (swapMode && s.status === 'playing') {
        const sp = rm ? 0.7 : 0.5 + 0.5 * Math.sin(t / 220 + i * 1.3);
        const inset = Math.min(slot.width, slot.height) * 0.06;
        // Every piece shares one centre line, so rings around it match across slots.
        const pieceMid = o.y + (piece.rows * cell) / 2;
        const sh = Math.min(slot.height - inset, 2 * (pieceMid - slot.y - inset) + inset);
        ctx.globalAlpha = 0.45 + 0.4 * sp;
        ctx.strokeStyle = theme.accent;
        ctx.lineWidth = Math.max(2, cell * 0.14);
        if (!measuring) {
          DASH[0] = cell * 0.5;
          DASH[1] = cell * 0.35;
          ctx.setLineDash(DASH);
          ctx.lineDashOffset = rm ? 0 : -t / 40;
        }
        strokeRR(slot.x + inset, slot.y + inset, slot.width - inset * 2, sh - inset, cell * 0.9, ctx.lineWidth);
        if (!measuring) ctx.setLineDash(NO_DASH);
        ctx.globalAlpha = 1;
      }

      if (sf.kind === S_SWAP) {
        // Old piece puffs up and vanishes.
        const el = t - sf.t0;
        const oo = pieceOriginInSlot(layout, i, sf.oldPiece, o1);
        if (sf.rm) {
          const k = clamp01(el / 160);
          if (k < 1) drawPiece(sf.oldPiece, oo.x, oo.y, oo.cell, 1 - k, 1, 0, 0);
        } else if (el < SWAP_OUT) {
          const k = el / SWAP_OUT;
          drawPiece(sf.oldPiece, oo.x, oo.y, oo.cell, 1 - k, 1 + 0.35 * easeOutCubic(k), 0, 0.6 * k);
        }
      }
      const v = slotVisual(i, piece, t, rm, s);
      if (v.hide || v.scale <= 0.01) continue;
      if (sf.kind === S_RETURN && sf.shadow) {
        drawShadow(sf.shadow, v.x, v.y, v.cell, 1 - clamp01((t - sf.t0) / sf.dur));
      }
      drawPiece(piece, v.x, v.y, v.cell, v.alpha * (dim ? 0.85 : 1), v.scale, dim, v.flash);
    }
  }

  function drawShadow(sh, x, y, cell, alpha) {
    if (!sh || alpha <= 0) return;
    const k = cell / layout.board.cell;
    const pad = (sh.pad / dpr) * k;
    const w = (sh.canvas.width / dpr) * k;
    const h = (sh.canvas.height / dpr) * k;
    const dx = x - pad + cell * 0.05;
    const dy = y - pad + cell * 0.3;
    if (measuring) return mark(dx, dy, w, h);
    ctx.globalAlpha = alpha;
    ctx.drawImage(sh.canvas, dx, dy, w, h);
    ctx.globalAlpha = 1;
  }

  function drawDrag(t, rm) {
    if (!drag.on || !drag.piece) return;
    const bc = layout.board.cell;
    const k = rm ? 1 : clamp01((t - pick.t0) / PICKUP_MS);
    let x = drag.x;
    let y = drag.y;
    let cell = bc;
    let pop = 1;
    if (k < 1) {
      const e = easeOutCubic(k);
      cell = lerp(pick.cell, bc, e);
      if (pick.anchored) {
        // The piece follows the finger 1:1 from the first frame; only its pitch grows, around the
        // grabbed point, and any gap to where it was drawn in the tray closes.
        x = drag.x + pick.u * (bc - cell) + pick.dx * (1 - e);
        y = drag.y + pick.v * (bc - cell) + pick.dy * (1 - e);
      } else {
        x = lerp(pick.x, drag.x, e);
        y = lerp(pick.y, drag.y, e);
      }
      pop = 1 + 0.07 * Math.sin(k * Math.PI); // springy swell, drawn only (ghost math unaffected)
    }
    if (!measuring) {
      lastDrag.x = x;
      lastDrag.y = y;
      lastDrag.cell = cell;
    }
    if (!dragShadow || dragShadowUid !== drag.piece.uid) {
      dragShadow = sprites.pieceShadow(drag.piece, boardPx, boardPx * 0.18);
      dragShadowUid = drag.piece.uid;
    }
    drawShadow(dragShadow, x, y, cell, drag.source === 'keyboard' ? 0.5 * k : k);
    drawPiece(drag.piece, x, y, cell, 1, pop, 0, 0);
  }

  // ---- stars --------------------------------------------------------------------------------------
  function resolveStarTarget() {
    const cell = layout.board.cell;
    if (starTarget) {
      const inside = starTarget.x >= 0 && starTarget.y >= 0 && starTarget.x <= layout.width && starTarget.y <= layout.height;
      if (inside) {
        flyTarget.x = starTarget.x;
        flyTarget.y = starTarget.y;
        flyTarget.inside = true;
        return flyTarget;
      }
      // Counter outside the canvas (HUD above it): fly to the edge right under it and fade there.
      flyTarget.x = Math.max(cell * 0.5, Math.min(layout.width - cell * 0.5, starTarget.x));
      flyTarget.y = Math.max(cell * 0.45, Math.min(layout.height - cell * 0.5, starTarget.y));
      flyTarget.inside = false;
      return flyTarget;
    }
    const b = layout.board;
    flyTarget.x = b.x + b.size - b.cell * 0.5;
    flyTarget.y = b.y - b.cell * 0.2;
    flyTarget.inside = true;
    return flyTarget;
  }

  /** Position of flyer f at progress k (0..1) → f.x, f.y. */
  function flyerPos(f, k, target) {
    const cell = layout.board.cell;
    const e = easeInCubic(k) * 0.6 + easeOutCubic(k) * 0.4;
    const cx = lerp(f.sx, target.x, 0.25) - cell * 0.8;
    const cy = Math.max(cell * 0.3, Math.min(f.sy, target.y) - cell * 2.2);
    const u = 1 - e;
    f.x = u * u * f.sx + 2 * u * e * cx + e * e * target.x;
    f.y = u * u * f.sy + 2 * u * e * cy + e * e * target.y;
  }

  function updateFlyers(t) {
    const target = resolveStarTarget();
    const cell = layout.board.cell;
    for (let i = 0; i < flyers.length; i++) {
      const f = flyers[i];
      if (!f.on) continue;
      const el = t - f.t0;
      if (el < 0) continue;
      if (f.rm) {
        if (el >= f.dur) f.on = false;
        continue;
      }
      if (el >= f.dur + STAR_LAND) {
        f.on = false;
        continue;
      }
      const k = Math.min(1, el / f.dur);
      // Sparkle trail by elapsed time, so it is the same at 60, 90 or 120 Hz.
      while (f.nextSpark <= Math.min(t, f.t0 + f.dur)) {
        const sk = clamp01((f.nextSpark - f.t0) / f.dur);
        flyerPos(f, sk, target);
        particles.spawn(f.x, f.y, (Math.random() - 0.5) * cell, (Math.random() - 0.5) * cell, 0, 300, cell * 0.16, P_SPARKLE, C_STAR);
        f.nextSpark += STAR_SPARK_MS;
      }
      flyerPos(f, k, target);
      if (k >= 1 && !f.landed) {
        f.landed = true;
        for (let j = 0; j < 8; j++) {
          const a = (j / 8) * Math.PI * 2;
          particles.spawn(target.x, target.y, Math.cos(a) * cell * 3.5, Math.sin(a) * cell * 3.5, 0, 340, cell * 0.22, P_SPARKLE, C_STAR);
        }
      }
    }
  }

  function drawFlyers(t) {
    const target = flyTarget;
    const cell = layout.board.cell;
    const spr = sprites.star(Math.round(cell * dpr));
    for (let i = 0; i < flyers.length; i++) {
      const f = flyers[i];
      if (!f.on) continue;
      const el = t - f.t0;
      if (el < 0) continue;
      if (f.rm) {
        const k = clamp01(el / f.dur);
        ctx.globalAlpha = 1 - k;
        const sz = cell * 0.8;
        blitWH(spr, f.sx - sz / 2, f.sy - sz / 2 - k * cell * 0.4, sz, sz);
        ctx.globalAlpha = 1;
        continue;
      }
      if (el >= f.dur) {
        // Landed: a small pop in the counter (or a fade at the canvas edge when it is outside).
        const q = clamp01((el - f.dur) / STAR_LAND);
        const sz = cell * 0.62 * (q < 0.35 ? 1 + 0.5 * easeOutCubic(q / 0.35) : 1.5 * (1 - easeInCubic((q - 0.35) / 0.65)));
        if (sz <= 0.5) continue;
        ctx.globalAlpha = target.inside ? 1 : 0.6 * (1 - q);
        blitXf(spr, target.x, target.y, sz, sz, 0);
        ctx.globalAlpha = 1;
        continue;
      }
      const k = el / f.dur;
      const sz = cell * (0.75 + 0.55 * Math.sin(Math.min(1, k * 1.2) * Math.PI)) * (k > 0.8 ? 1 - ((k - 0.8) / 0.2) * 0.38 : 1);
      if (!target.inside && k > 0.75) ctx.globalAlpha = 1 - (k - 0.75) / 0.25;
      blitXf(spr, f.x, f.y, sz, sz, k * Math.PI * 1.5);
      ctx.globalAlpha = 1;
    }
  }

  function drawTexts(t) {
    const cell = layout.board.cell;
    for (let i = 0; i < texts.length; i++) {
      const tx = texts[i];
      if (!tx.on || !tx.canvas) continue;
      const el = t - tx.t0;
      if (el < 0 || t >= tx.end) continue;
      const k = el / tx.dur;
      if (k >= 1) continue;
      let sc = 1;
      let a = 1;
      let dy = 0;
      if (tx.kind === T_FLOAT) {
        dy = -cell * 1.1 * easeOutCubic(k);
        a = k < 0.65 ? 1 : 1 - (k - 0.65) / 0.35;
        if (!tx.rm) sc = el < 150 ? easeOutBack(el / 150, 3) : 1;
      } else {
        if (tx.rm) {
          a = k < 0.15 ? k / 0.15 : k > BANNER_RM_FADE_AT ? 1 - (k - BANNER_RM_FADE_AT) / (1 - BANNER_RM_FADE_AT) : 1;
        } else {
          sc = 0.3 + 0.7 * easeOutBack(clamp01(el / 220), 3);
          if (k > BANNER_FADE_AT) {
            const q = (k - BANNER_FADE_AT) / (1 - BANNER_FADE_AT);
            a = 1 - q;
            dy = -cell * 0.6 * easeInCubic(q);
            sc *= 1 + 0.08 * q;
          }
        }
        a *= BANNER_ALPHA;
        if (tx.cut) a *= clamp01(1 - (t - tx.cut) / BANNER_CUT_MS);
      }
      if (a <= 0 || sc <= 0) continue;
      const w = tx.sw * sc;
      const h = tx.sh * sc;
      const x = tx.x - w / 2;
      const y = tx.y + dy - h / 2;
      if (measuring) {
        mark(x, y, w, h);
        continue;
      }
      ctx.globalAlpha = a;
      ctx.drawImage(tx.canvas, 0, 0, tx.cw, tx.ch, x, y, w, h);
    }
    if (!measuring) ctx.globalAlpha = 1;
  }

  // ---- spawning helpers -------------------------------------------------------------------------
  function spawnBurst(x, y, hue, cell) {
    for (let j = 0; j < 5; j++) {
      const a = Math.random() * Math.PI * 2;
      const sp = cell * (2.5 + Math.random() * 5);
      particles.spawn(
        x + (Math.random() - 0.5) * cell * 0.5,
        y + (Math.random() - 0.5) * cell * 0.5,
        Math.cos(a) * sp,
        Math.sin(a) * sp - cell * 4,
        cell * 26,
        420 + Math.random() * 300,
        cell * (0.14 + Math.random() * 0.14),
        P_CHUNK,
        hue >= 1 && hue <= 7 ? hue : C_WHITE,
      );
    }
    if (Math.random() < 0.5) particles.spawn(x, y, (Math.random() - 0.5) * cell * 3, -cell * 3, 0, 380, cell * 0.26, P_SPARKLE, C_WHITE);
  }

  /** Render a text once into its slot's canvas (candy gradient + outline); frames only blit it. */
  function renderText(slot, text, size, fill) {
    // A little headroom over device resolution: banners overshoot to ~1.08× while popping.
    const scale = dpr * 1.1;
    if (!slot.canvas) slot.canvas = makeCanvas(1, 1);
    const g = slot.canvas.getContext('2d');
    const font = `${Math.round(size)}px ${theme.font}`;
    g.font = font;
    const tw = g.measureText(text).width;
    const lw = size * 0.24;
    const cssW = tw + lw * 2 + 4;
    const cssH = size * 1.5 + lw * 2;
    const cw = Math.ceil(cssW * scale);
    const ch = Math.ceil(cssH * scale);
    if (slot.canvas.width < cw || slot.canvas.height < ch) {
      slot.canvas.width = Math.max(slot.canvas.width, cw);
      slot.canvas.height = Math.max(slot.canvas.height, ch);
    }
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, slot.canvas.width, slot.canvas.height);
    g.setTransform(scale, 0, 0, scale, cw / 2, ch / 2);
    g.font = font;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.lineJoin = 'round';
    g.miterLimit = 2;
    g.strokeStyle = TEXT_OUTLINE;
    g.lineWidth = lw;
    g.strokeText(text, 0, size * 0.09);
    g.strokeText(text, 0, 0);
    const grad = g.createLinearGradient(0, -size / 2, 0, size / 2);
    grad.addColorStop(0, mix(fill, '#ffffff', 0.45));
    grad.addColorStop(0.55, fill);
    grad.addColorStop(1, mix(fill, '#2A0B3A', 0.12));
    g.fillStyle = grad;
    g.fillText(text, 0, 0);
    g.setTransform(1, 0, 0, 1, 0, 0);
    slot.cw = cw;
    slot.ch = ch;
    slot.sw = cw / scale;
    slot.sh = ch / scale;
  }

  function addText(kind, text, x, y, size, fill, delay, dur, rm) {
    let slot = null;
    for (let i = 0; i < texts.length; i++) {
      if (!texts[i].on) {
        slot = texts[i];
        break;
      }
    }
    if (!slot) slot = texts[0];
    slot.on = true;
    slot.kind = kind;
    slot.text = text;
    slot.x = x;
    slot.y = y;
    slot.size = size;
    slot.t0 = now() + delay;
    slot.dur = dur;
    slot.end = slot.t0 + dur;
    slot.cut = 0;
    slot.rm = rm;
    try {
      renderText(slot, text, size, fill);
    } catch {
      slot.on = false;
      return;
    }
    extend(slot.t0 + dur);
  }

  function addBand(isRow, index, t0) {
    for (let i = 0; i < bands.length; i++) {
      if (!bands[i].on) {
        bands[i].on = true;
        bands[i].isRow = isRow;
        bands[i].index = index;
        bands[i].t0 = t0;
        extend(t0 + BAND_MS + 20);
        return;
      }
    }
  }

  // ---- events -----------------------------------------------------------------------------------
  /** A new move lands on cells still playing an older animation: finish that one first. */
  function fastForwardCell(i) {
    if (fxType[i] === FX_CLEAR && !fxSpawned[i]) {
      fxSpawned[i] = 1;
      const b = layout.board;
      const r = (i / BOARD_SIZE) | 0;
      const c = i - r * BOARD_SIZE;
      spawnBurst(b.x + (c + 0.5) * b.cell, b.y + (r + 0.5) * b.cell, fxHue[i], b.cell);
    }
    fxType[i] = FX_NONE;
  }

  function onPlaced(ev, t, rm) {
    const piece = ev.piece;
    const b = layout.board;
    const cells = ev.cells || [];
    if (!piece || !cells.length) return;
    let sr = 0;
    let sc = 0;
    for (let k = 0; k < cells.length; k++) {
      sr += cells[k][0];
      sc += cells[k][1];
    }
    placedAt.r = sr / cells.length;
    placedAt.c = sc / cells.length;
    placedAt.x = b.x + (placedAt.c + 0.5) * b.cell;
    placedAt.y = b.y + (placedAt.r + 0.5) * b.cell;

    // Slide in from where the held piece was drawn, so a forgiving snap still reads as continuous.
    let dx = 0;
    let dy = 0;
    if (!rm && lastDrag.trayIndex === ev.trayIndex && lastDrag.uid === piece.uid && t - lastDrag.t < 400 && lastDrag.gen === layoutGen) {
      dx = lastDrag.x - (b.x + ev.col * b.cell);
      dy = lastDrag.y - (b.y + ev.row * b.cell);
      const lim = b.cell * 2.5;
      if (Math.abs(dx) > lim || Math.abs(dy) > lim) dx = dy = 0;
    }
    for (let k = 0; k < cells.length; k++) {
      const r = cells[k][0];
      const c = cells[k][1];
      if (r < 0 || c < 0 || r >= BOARD_SIZE || c >= BOARD_SIZE) continue;
      const i = r * BOARD_SIZE + c;
      fastForwardCell(i);
      if (rm) continue;
      fxType[i] = FX_PLACE;
      fxHue[i] = piece.hue;
      fxStar[i] = k === piece.star ? 1 : 0;
      fxT0[i] = t;
      fxDelay[i] = 0;
      fxDx[i] = dx;
      fxDy[i] = dy;
      fxSpawned[i] = 0;
    }
    if (drag.on && drag.trayIndex === ev.trayIndex) drag.on = false;
    if (slotFx[ev.trayIndex]) slotFx[ev.trayIndex].kind = S_NONE;
    lastDrag.t = -1e9;
    extend(t + SQUASH_MS + 20);
  }

  function onCleared(ev, t, rm) {
    const rows = ev.rows || [];
    const cols = ev.cols || [];
    const cells = ev.cells || [];
    let maxDelay = 0;
    for (let k = 0; k < cells.length; k++) {
      const cl = cells[k];
      const r = cl.row;
      const c = cl.col;
      if (r < 0 || c < 0 || r >= BOARD_SIZE || c >= BOARD_SIZE) continue;
      const i = r * BOARD_SIZE + c;
      // Distance along the line from where the piece landed: the pop ripples outwards, starting at
      // once on the nearest tiles.
      let dist = 99;
      if (rows.indexOf(r) >= 0) dist = Math.min(dist, Math.abs(c - placedAt.c));
      if (cols.indexOf(c) >= 0) dist = Math.min(dist, Math.abs(r - placedAt.r));
      if (dist === 99) dist = 0;
      const delay = rm ? 0 : Math.round(dist) * CLEAR_STAGGER;
      if (delay > maxDelay) maxDelay = delay;
      // A tile placed by this same move keeps its clock, so its slide-in finishes while it pops.
      // One still settling from an earlier move restarts, or its pop would be cut short.
      if (fxType[i] !== FX_PLACE || fxT0[i] !== t) {
        fxDx[i] = 0;
        fxDy[i] = 0;
        fxT0[i] = t;
      }
      fxType[i] = FX_CLEAR;
      fxHue[i] = cl.hue;
      fxStar[i] = cl.star ? 1 : 0;
      fxDelay[i] = delay;
      fxSpawned[i] = rm ? 1 : 0;
    }
    const end = t + (rm ? CLEAR_RM : maxDelay + CLEAR_POP);
    extend(end + 20);
    for (let k = 0; k < rows.length; k++) addBand(true, rows[k], t);
    for (let k = 0; k < cols.length; k++) addBand(false, cols[k], t);

    const b = layout.board;
    const lines = ev.lines || rows.length + cols.length;
    const combo = ev.combo || 0;
    const cx = b.x + b.size / 2;
    const cy = b.y + b.size * 0.42;
    // All Clear takes the praise word's place; the combo line sits under it.
    const hasPraise = lines >= 2 && !batchAllClear;
    if (hasPraise) {
      const word = PRAISE[Math.min(lines, PRAISE.length - 1)];
      const fill = lines >= 5 ? theme.star : theme.tiles[lines === 2 ? 4 : lines === 3 ? 5 : 7];
      addText(T_BANNER, word, cx, cy, b.size * 0.16, fill, rm ? 0 : 40, BANNER_MS, rm);
      if (!rm) {
        fx.thumpT0 = t;
        fx.thumpAmp = Math.min(0.12, 0.04 * lines);
        extend(fx.thumpT0 + THUMP_MS);
      }
    }
    if (combo >= 2) {
      // `combo` is the real streak; points use it capped at COMBO_CAP, so the banner shows the
      // multiplier that applies, with a "max" flourish once it is reached.
      const atCap = combo >= COMBO_CAP;
      const label = atCap ? `Max combo ×${COMBO_CAP}!` : `Combo ×${combo}`;
      const comboY = batchAllClear ? b.y + b.size * 0.48 + b.size * 0.17 : hasPraise ? cy + b.size * 0.17 : cy;
      const delay = rm ? 0 : batchAllClear ? ALLCLEAR_DELAY + 80 : 120;
      addText(T_BANNER, label, cx, comboY, b.size * (atCap ? 0.1 : 0.09), atCap ? theme.star : theme.accent, delay,
        batchAllClear ? ALLCLEAR_MS - 80 : BANNER_MS, rm);
    }
  }

  function onStars(ev, t, rm) {
    const cells = ev.cells || [];
    const b = layout.board;
    let n = 0;
    for (let k = 0; k < cells.length; k++) {
      const r = cells[k][0];
      const c = cells[k][1];
      const i = r * BOARD_SIZE + c;
      const popAt = i >= 0 && i < N_CELLS && fxType[i] === FX_CLEAR ? fxT0[i] + fxDelay[i] : t;
      for (let j = 0; j < flyers.length; j++) {
        const f = flyers[j];
        if (f.on) continue;
        f.on = true;
        f.sx = b.x + (c + 0.5) * b.cell;
        f.sy = b.y + (r + 0.5) * b.cell;
        f.x = f.sx;
        f.y = f.sy;
        f.rm = rm;
        f.t0 = rm ? t : popAt + 30 + n * 60;
        f.dur = rm ? 320 : STAR_FLY;
        f.nextSpark = f.t0;
        f.landed = false;
        extend(f.t0 + f.dur + STAR_LAND + 20);
        n++;
        break;
      }
    }
  }

  function onAllClear(ev, t, rm) {
    const b = layout.board;
    const cx = b.x + b.size / 2;
    const cy = b.y + b.size / 2;
    const delay = rm ? 0 : ALLCLEAR_DELAY;
    addText(T_BANNER, 'All Clear!', cx, cy - b.size * 0.02, b.size * 0.17, theme.star, delay, ALLCLEAR_MS, rm);
    if (rm) return;
    fx.ringT0 = t + delay;
    fx.ringX = cx;
    fx.ringY = cy;
    pendingBurst.t = t + delay;
    pendingBurst.on = true;
    extend(t + delay + 900);
  }

  function allClearBurst() {
    const b = layout.board;
    const cx = b.x + b.size / 2;
    const cy = b.y + b.size / 2;
    for (let j = 0; j < 90; j++) {
      const a = (j / 90) * Math.PI * 2 + Math.random() * 0.2;
      const sp = b.cell * (5 + Math.random() * 9);
      particles.spawn(cx, cy, Math.cos(a) * sp, Math.sin(a) * sp, b.cell * 10, 700 + Math.random() * 400, b.cell * (0.16 + Math.random() * 0.16), j % 4 === 0 ? P_SPARKLE : P_CHUNK, j % 4 === 0 ? C_STAR : 1 + (j % 7));
    }
  }

  function drawRing(t) {
    const el = t - fx.ringT0;
    const dur = 650;
    if (el < 0 || el > dur) return;
    const k = el / dur;
    const b = layout.board;
    const rad = b.size * 0.75 * easeOutCubic(k);
    const lw = b.cell * 0.35 * (1 - k) + 1;
    if (measuring) {
      // A ring: mark its four sides rather than the whole disc.
      const e = rad + lw;
      const band = lw + rad * 0.3;
      mark(fx.ringX - e, fx.ringY - e, e * 2, band);
      mark(fx.ringX - e, fx.ringY + e - band, e * 2, band);
      mark(fx.ringX - e, fx.ringY - e, band, e * 2);
      mark(fx.ringX + e - band, fx.ringY - e, band, e * 2);
      return;
    }
    ctx.globalAlpha = 1 - k;
    ctx.strokeStyle = theme.star;
    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.arc(fx.ringX, fx.ringY, rad, 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  function onScore(ev, t, rm, hadClear) {
    const delta = ev.delta | 0;
    if (delta <= 0) return;
    const b = layout.board;
    const size = b.cell * (hadClear ? 0.72 : 0.55);
    const x = Math.max(b.x + size * 1.2, Math.min(b.x + b.size - size * 1.2, placedAt.x));
    let y = Math.max(b.y + size, placedAt.y - b.cell * 0.4);
    // Floats rise; if that path crosses a praise/combo banner, start above the banners instead.
    const rise = b.cell * 1.1;
    let top = Infinity;
    let bottom = -Infinity;
    for (let i = 0; i < texts.length; i++) {
      const tx = texts[i];
      if (!tx.on || tx.kind !== T_BANNER) continue;
      if (Math.abs(x - tx.x) > tx.text.length * tx.size * 0.3 + size * 1.5) continue;
      top = Math.min(top, tx.y - tx.size * 0.7);
      bottom = Math.max(bottom, tx.y + tx.size * 0.7);
    }
    if (top !== Infinity && y + size * 0.6 > top && y - rise - size * 0.6 < bottom) {
      y = Math.max(b.y + size * 0.8, top - size * 0.8);
    }
    addText(T_FLOAT, `+${delta}`, x, y, size, hadClear ? theme.star : '#ffffff', hadClear && !rm ? 100 : 0, FLOAT_MS, rm);
  }

  function onTrayRefilled(ev, t, rm) {
    const tray = ev.tray || [];
    for (let i = 0; i < TRAY_SIZE; i++) {
      const sf = slotFx[i];
      if (!tray[i]) continue;
      sf.kind = S_DEAL;
      sf.piece = tray[i];
      sf.rm = rm;
      sf.t0 = t + (rm ? 0 : i * DEAL_STAGGER);
      sf.dur = rm ? 120 : DEAL_MS;
      extend(sf.t0 + sf.dur);
    }
  }

  function onSwap(ev, t, rm) {
    const i = ev.trayIndex;
    const sf = slotFx[i];
    if (!sf || !ev.newPiece) return;
    sf.kind = S_SWAP;
    sf.piece = ev.newPiece;
    sf.oldPiece = ev.oldPiece || ev.newPiece;
    sf.t0 = t;
    sf.rm = rm;
    extend(t + SWAP_OUT + SWAP_IN + 20);
    if (rm) return;
    const o = pieceOriginInSlot(layout, i, sf.oldPiece, o1);
    const cx = o.x + (sf.oldPiece.cols * o.cell) / 2;
    const cy = o.y + (sf.oldPiece.rows * o.cell) / 2;
    const cell = layout.board.cell;
    for (let j = 0; j < 14; j++) {
      const a = (j / 14) * Math.PI * 2;
      const sp = cell * (2 + Math.random() * 2.5);
      particles.spawn(cx, cy, Math.cos(a) * sp, Math.sin(a) * sp, -cell * 2, 420 + Math.random() * 200, cell * (0.3 + Math.random() * 0.25), P_PUFF, C_PUFF);
    }
    for (let j = 0; j < 6; j++) {
      const a = Math.random() * Math.PI * 2;
      particles.spawn(cx, cy, Math.cos(a) * cell * 4, Math.sin(a) * cell * 4, 0, 400, cell * 0.28, P_SPARKLE, C_ACCENT);
    }
  }

  function handleEvents(events) {
    if (!Array.isArray(events) || !events.length) return;
    const t = now();
    const rm = reducedMotion();
    // Events describe a state change that already happened; make sure we track that state.
    checkState(safeState());
    let hadClear = false;
    batchAllClear = false;
    for (let k = 0; k < events.length; k++) if (events[k] && events[k].type === 'allClear') batchAllClear = true;
    for (let k = 0; k < events.length; k++) {
      const ev = events[k];
      if (!ev || typeof ev.type !== 'string') continue;
      try {
        switch (ev.type) {
          case 'placed': onPlaced(ev, t, rm); break;
          case 'cleared': hadClear = true; onCleared(ev, t, rm); break;
          case 'stars': onStars(ev, t, rm); break;
          case 'allClear': onAllClear(ev, t, rm); break;
          case 'score': onScore(ev, t, rm, hadClear); break;
          case 'trayRefilled': onTrayRefilled(ev, t, rm); break;
          case 'swap': onSwap(ev, t, rm); break;
          case 'stuck':
            if (!rm) {
              fx.shakeT0 = t + 100;
              extend(fx.shakeT0 + SHAKE_MS);
            }
            break;
          case 'gameOver':
            fx.goT0 = t + (rm ? 0 : 180);
            extend(fx.goT0 + (rm ? 240 : BOARD_SIZE * GO_ROW + BOARD_SIZE * 7 + GO_CELL));
            break;
          default:
            break;
        }
      } catch (err) {
        // A malformed event must never take the renderer down.
        if (typeof console !== 'undefined') console.warn('render: bad event', ev, err);
      }
    }
    wake();
  }

  // ---- reset ------------------------------------------------------------------------------------
  function dropAnimations() {
    fxType.fill(FX_NONE);
    particles.clear();
    for (const b of bands) b.on = false;
    for (const tx of texts) tx.on = false;
    for (const f of flyers) f.on = false;
    for (const sf of slotFx) sf.kind = S_NONE;
    fx.shakeT0 = -1e9;
    fx.thumpT0 = -1e9;
    fx.goT0 = -1e9; // a restored finished game shows its fill at once
    fx.ringT0 = -1e9;
    pendingBurst.on = false;
    activeUntil = 0;
    drag.on = false;
    lastDrag.t = -1e9;
    hint = null;
    pv.board = null;
    pv.result = null;
    preview = null;
    previewClears = false;
    fitsTray = null;
    fitsBoard = null;
    // Piece uids restart with every new game, so the uid-keyed tray and shadow caches would
    // otherwise keep showing the previous game's pieces in the same slots.
    slotCode.fill(-2);
    dragShadow = null;
    dragShadowUid = -1;
    grid.markAll();
  }

  // ---- lifecycle wiring -------------------------------------------------------------------------
  const visibility = () => {
    if (isHidden()) {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      clearTimers();
    } else {
      // Browsers may drop canvas backing stores of hidden pages: rebuild and repaint everything.
      lastFrame = 0;
      gov.last = 0;
      sprites.clear();
      invalidateAll();
      wake();
    }
  };
  const onContextLost = (e) => {
    contextLost = true;
    if (e && e.preventDefault) e.preventDefault(); // ask for a restore
  };
  const onContextRestored = () => {
    contextLost = false;
    ctx = openContext();
    sprites.clear();
    dragShadow = null;
    dragShadowUid = -1;
    invalidateAll();
    wake();
  };

  let resizeObserver = null;
  let themeObserver = null;
  let schemeQuery = null;
  const onScheme = () => api.refreshTheme();
  try {
    document.addEventListener('visibilitychange', visibility);
  } catch {
    /* no document events */
  }
  try {
    canvas.addEventListener('contextlost', onContextLost);
    canvas.addEventListener('contextrestored', onContextRestored);
  } catch {
    /* optional */
  }
  try {
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(() => resize());
      resizeObserver.observe(canvas);
    }
  } catch {
    resizeObserver = null;
  }
  try {
    // Theme switches by attribute (data-theme) or by system scheme are picked up automatically.
    if (typeof MutationObserver === 'function') {
      themeObserver = new MutationObserver(() => api.refreshTheme());
      themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    }
    if (typeof matchMedia === 'function') {
      schemeQuery = matchMedia('(prefers-color-scheme: light)');
      if (schemeQuery.addEventListener) schemeQuery.addEventListener('change', onScheme);
    }
  } catch {
    /* optional */
  }

  /** The player picked up a piece: celebration banners fade out quickly so the board reads again. */
  function cutBanners(t) {
    for (let i = 0; i < texts.length; i++) {
      const tx = texts[i];
      if (!tx.on || tx.kind !== T_BANNER || tx.cut) continue;
      if (t < tx.t0) {
        tx.on = false; // not shown yet: skip it rather than pop it in under the held piece
        continue;
      }
      tx.cut = t;
      if (tx.end > t + BANNER_CUT_MS) tx.end = t + BANNER_CUT_MS;
    }
  }

  function startPickup(d, t) {
    const i = d.trayIndex;
    const sf = slotFx[i];
    const bc = layout.board.cell;
    const s = safeState();
    // Where the piece is drawn right now: in its slot (possibly mid deal-in / mid return).
    let fx0 = d.x;
    let fy0 = d.y;
    let fcell = bc;
    let fromSlot = false;
    if (i >= 0 && i < TRAY_SIZE && d.piece) {
      const v = slotVisual(i, d.piece, t, reducedMotion(), s);
      const cs = v.cell * v.scale;
      fx0 = v.x + (d.piece.cols * v.cell * (1 - v.scale)) / 2;
      fy0 = v.y + (d.piece.rows * v.cell * (1 - v.scale)) / 2;
      fcell = cs;
      fromSlot = true;
    }
    if (sf) sf.kind = S_NONE;
    cutBanners(t);
    pick.t0 = t;
    pick.x = fx0;
    pick.y = fy0;
    pick.cell = fcell;
    pick.anchored = d.source !== 'keyboard' && fromSlot;
    if (pick.anchored) {
      const cols = d.piece.cols;
      const rows = d.piece.rows;
      pick.u = Number.isFinite(d.ax) ? Math.max(0, Math.min(cols, d.ax)) : cols / 2;
      pick.v = Number.isFinite(d.ay) ? Math.max(0, Math.min(rows, d.ay)) : rows / 2;
      // Growth starts at x = drag.x + u·(bc − cell0); close the gap to where it really was.
      pick.dx = fx0 - (d.x + pick.u * (bc - fcell));
      pick.dy = fy0 - (d.y + pick.v * (bc - fcell));
    }
  }

  const api = {
    resize,
    /** @returns {Layout} */
    getLayout() {
      return layout;
    },
    /**
     * CSS px the DOM overlays (HUD, action bar) cover at the canvas's top and bottom. The board and
     * tray are laid out in the band between them; the canvas itself still spans everything, so
     * pieces and effects can travel under the overlays.
     * @param {{ top?: number, bottom?: number }} next
     */
    setInsets(next) {
      const top = Number(next && next.top) > 0 ? Number(next.top) : 0;
      const bottom = Number(next && next.bottom) > 0 ? Number(next.bottom) : 0;
      if (top === insets.top && bottom === insets.bottom) return;
      insets = { top, bottom };
      if (hasSize) {
        hasSize = false; // force a re-layout
        resize();
      }
    },
    /** @param {Drag|null} d */
    setDrag(d) {
      const t = now();
      if (!d || !d.piece) {
        if (drag.on) lastDrag.t = t;
        drag.on = false;
        wake();
        return;
      }
      const fresh = !drag.on || drag.trayIndex !== d.trayIndex || !drag.piece || drag.piece.uid !== d.piece.uid;
      if (fresh) startPickup(d, t);
      drag.on = true;
      drag.trayIndex = d.trayIndex;
      drag.piece = d.piece;
      drag.x = d.x;
      drag.y = d.y;
      drag.row = d.row == null ? null : d.row;
      drag.col = d.col == null ? null : d.col;
      drag.valid = !!d.valid;
      drag.source = d.source === 'keyboard' ? 'keyboard' : 'pointer';
      lastDrag.trayIndex = d.trayIndex;
      lastDrag.uid = d.piece.uid;
      lastDrag.piece = d.piece;
      lastDrag.t = t;
      lastDrag.gen = layoutGen;
      if (fresh) {
        // Seed the drawn position so a drop before the first frame still slides from the right spot.
        lastDrag.x = pick.anchored ? pick.x : d.x;
        lastDrag.y = pick.anchored ? pick.y : d.y;
        lastDrag.cell = pick.cell;
      }
      wake();
    },
    cancelDrag() {
      const t = now();
      // Works whether the input cleared the drag just before calling this or not.
      const active = drag.on || t - lastDrag.t < 250;
      const i = drag.on ? drag.trayIndex : lastDrag.trayIndex;
      const piece = drag.on ? drag.piece : lastDrag.piece;
      drag.on = false;
      lastDrag.t = -1e9;
      // After a re-layout the last drawn position belongs to the old geometry: just snap home.
      if (!active || i < 0 || i >= TRAY_SIZE || !piece || lastDrag.gen !== layoutGen) {
        wake();
        return;
      }
      const sf = slotFx[i];
      const rm = reducedMotion();
      sf.kind = rm ? S_NONE : S_RETURN;
      sf.piece = piece;
      sf.t0 = t;
      sf.dur = RETURN_MS;
      sf.fx = lastDrag.x;
      sf.fy = lastDrag.y;
      sf.fcell = lastDrag.cell || layout.board.cell;
      sf.shadow = dragShadowUid === piece.uid ? dragShadow : null;
      extend(t + RETURN_MS);
      wake();
    },
    setHint(move) {
      hint = move && Number.isInteger(move.trayIndex) ? { trayIndex: move.trayIndex, row: move.row, col: move.col } : null;
      hintT0 = now();
      wake();
    },
    setSwapMode(on) {
      swapMode = !!on;
      wake();
    },
    /** Where collected stars fly to (canvas CSS px). Defaults to the board's top-right. */
    setStarTarget(x, y) {
      starTarget = Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
    },
    handleEvents,
    reset() {
      dropAnimations();
      checkState(safeState());
      wake();
    },
    refreshTheme() {
      applyTheme();
      wake();
    },
    start() {
      if (destroyed) return;
      running = true;
      lastFrame = 0;
      grid.markAll();
      wake();
    },
    stop() {
      running = false;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      clearTimers();
    },
    destroy() {
      api.stop();
      destroyed = true;
      try {
        document.removeEventListener('visibilitychange', visibility);
        canvas.removeEventListener('contextlost', onContextLost);
        canvas.removeEventListener('contextrestored', onContextRestored);
        if (resizeObserver) resizeObserver.disconnect();
        if (themeObserver) themeObserver.disconnect();
        if (schemeQuery && schemeQuery.removeEventListener) schemeQuery.removeEventListener('change', onScheme);
        if (dprQuery && dprQuery.removeEventListener) dprQuery.removeEventListener('change', onDprChange);
      } catch {
        /* ignore */
      }
      frameHooks.length = 0;
      sprites.clear();
      particles.clear();
      boardLayer = null;
      trayLayer = null;
      dragShadow = null;
    },
    /**
     * Informational only (benchmarks and tests report it): a line clear or tray deal-in is still
     * playing. Nothing in the input path asks; derived from the animation state, no bookkeeping.
     */
    isBusy() {
      const t = now();
      for (let i = 0; i < N_CELLS; i++) if (fxType[i] === FX_CLEAR) return true;
      for (let i = 0; i < TRAY_SIZE; i++) if (slotFx[i].kind === S_DEAL && t < slotFx[i].t0 + slotFx[i].dur) return true;
      return false;
    },
    /**
     * Run `fn(now)` at the start of every frame, before drawing (the input module turns the latest
     * pointer position into a Drag here). Return true to ask for another frame.
     * @param {(now: number) => boolean|void} fn
     * @returns {() => void} remove
     */
    addFrameHook(fn) {
      if (typeof fn !== 'function') return () => {};
      frameHooks.push(fn);
      return () => {
        const i = frameHooks.indexOf(fn);
        if (i >= 0) frameHooks.splice(i, 1);
      };
    },
    /** Ask for a frame soon (cheap; safe to call from input handlers). */
    requestFrame() {
      schedule();
    },
    /** Whether frames are being produced (started, not destroyed, page visible). */
    isRunning() {
      return running && !destroyed && !isHidden();
    },
    /**
     * Resolution cap: a number 1–3 pins it; 'auto' = native DPR up to MAX_DPR with the adaptive
     * governor (steps down to GOVERNED_DPR when frames are missed); null restores DEFAULT_DPR.
     */
    setMaxDpr(n) {
      applyMaxDpr(n);
      gov.steppedDown = false;
      gov.pending = false;
      gov.n = 0;
      gov.miss = 0;
      resize();
    },
    /** Counters for tests and benchmarks. */
    getDebugInfo() {
      let cellFx = 0;
      for (let i = 0; i < N_CELLS; i++) if (fxType[i] !== FX_NONE) cellFx++;
      let slotAnims = 0;
      for (const sf of slotFx) if (sf.kind !== S_NONE) slotAnims++;
      return {
        frames: dbg.frames, drawn: dbg.drawn, full: dbg.full, pxDrawn: dbg.pxDrawn, rects: dbg.rects,
        dpr, dprCap, governed, governorSteppedDown: gov.steppedDown, backing: [canvas.width, canvas.height], cellFx, slotAnims,
        particles: particles.count, texts: texts.filter((x) => x.on).length,
        // Banners on (or about to be on) screen: text, ms until gone, ms until they start fading.
        banners: texts.filter((x) => x.on && x.kind === T_BANNER).map((x) => {
          const t = now();
          const fadeAt = x.cut ? x.cut : x.t0 + x.dur * (x.rm ? BANNER_RM_FADE_AT : BANNER_FADE_AT);
          return { text: x.text, endsIn: x.end - t, solidUntil: Math.min(x.end, fadeAt) - t };
        }),
        flyers: flyers.filter((x) => x.on).length, dragOn: drag.on, animating: animMode(now(), safeState(), reducedMotion()),
        scheduled: !!raf || !!decorTimer,
      };
    },
    /**
     * Test aid: repaint the whole canvas from scratch for the last frame's time, with no animation
     * step in between. A partial frame and this must produce the same pixels.
     */
    /** Device-px rectangles the last partial frame repainted (empty after a full or idle frame). */
    debugRects() {
      const out = [];
      if (dbg.lastN > 0) for (let i = 0; i < dbg.lastN; i++) out.push([grid.rx[i], grid.ry[i], grid.rw[i], grid.rh[i]]);
      return { n: dbg.lastN, rects: out };
    },
    debugFullRedraw() {
      if (!hasSize || !ctx) return;
      layersOk = false;
      grid.markAll();
      const s = safeState();
      const t = lastT || now();
      render(t, s, reducedMotion());
      // A second, partial pass at the same instant (same pixels) leaves the dirty grid as a normal
      // frame would, so the next frame is not forced full by the layer rebuild: per-frame checks
      // stay representative.
      render(t, s, reducedMotion());
    },
  };

  applyTheme();
  resize();
  return api;
}
