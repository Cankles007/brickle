// Pure layout maths for the stage canvas: where the board and the tray slots go.
// Node-importable (no DOM). All values are CSS pixels relative to the canvas top-left; positions
// that tiles are drawn at are snapped to whole device pixels so sprites stay crisp.

import { BOARD_SIZE, TRAY_SIZE } from '../core/constants.js';

/** @typedef {[number, number]} Cell */
/** @typedef {{ x: number, y: number, width: number, height: number, cell: number }} SlotRect */
/** @typedef {{ top: number, bottom: number }} Insets  CSS px reserved for DOM overlays (HUD, action bar) */
/**
 * @typedef {{
 *   width: number, height: number, dpr: number, insets: Insets,
 *   board: { x: number, y: number, size: number, cell: number },
 *   tray: { x: number, y: number, width: number, height: number, slots: SlotRect[], boxY?: number }
 * }} Layout  tray.boxY: top of the 5-cell box the tray pieces are centred in (the slot top when absent)
 */

// Longest side of any shape's bounding box; every piece must fit its slot at tray pitch.
export const MAX_PIECE_SPAN = 5;
// Tray pitch relative to board pitch, when space allows (pickup grows from this to 1).
const TRAY_RATIO = 0.56;
// Free space around a 5-long piece inside its slot, as a fraction of the slot's smaller side.
const SLOT_MARGIN = 0.06;
// How much of the height the tray wants relative to the board, for the board-size solve.
const TRAY_SHARE = 0.36;
// Minimum CSS px between any tray piece and the canvas edge (fingers and rounded phone corners), and
// between the 5-wide boxes of neighbouring slots. On narrow phones the outer slots' pieces sit a
// little inward of their slot centre to keep the edge clear; the slots themselves (the touch
// targets) still tile the full tray width.
export const TRAY_EDGE_PX = 12;
const TRAY_GAP_PX = 12;

// With insets, the free band never shrinks below this share of the canvas height (overlays that
// would leave less are scaled down proportionally, so the board stays playable).
const MIN_BAND_SHARE = 0.45;

const snap = (v, dpr) => Math.round(v * dpr) / dpr;
const snapDown = (v, dpr) => Math.floor(v * dpr + 1e-6) / dpr;
const finite0 = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);

/**
 * Clean insets for a canvas of height `h`: non-negative numbers, and the band between them keeps at
 * least MIN_BAND_SHARE of the height.
 * @param {Partial<Insets>|null|undefined} insets
 * @param {number} h
 * @returns {Insets}
 */
export function normalizeInsets(insets, h) {
  let top = finite0(insets && insets.top);
  let bottom = finite0(insets && insets.bottom);
  const maxSum = Math.max(0, h * (1 - MIN_BAND_SHARE));
  if (top + bottom > maxSum) {
    const k = top + bottom > 0 ? maxSum / (top + bottom) : 0;
    top *= k;
    bottom *= k;
  }
  return { top, bottom };
}

/**
 * Board on top, tray of TRAY_SIZE slots underneath.
 *
 * With insets (CSS px the HUD covers at the canvas's top and the safe area at its bottom), the board
 * sits at the top of the free band between them, right under the score; the tray's touch area runs
 * from under the board to the band's bottom and its pieces are centred in that space. With zero
 * insets the layout is exactly the original one (board near the top, tray to the canvas bottom).
 * @param {number} width  canvas CSS width
 * @param {number} height canvas CSS height
 * @param {number} [dpr]
 * @param {Partial<Insets>} [insets]
 * @returns {Layout}
 */
export function computeLayout(width, height, dpr = 1, insets = { top: 0, bottom: 0 }) {
  const w = Math.max(1, Number(width) || 0);
  const h = Math.max(1, Number(height) || 0);
  const d = Math.max(1, Number(dpr) || 1);
  const ins = normalizeInsets(insets, h);
  if (ins.top > 0 || ins.bottom > 0) return bandLayout(w, h, d, ins);

  // Outer padding leaves room for the board frame (drawn ~0.2 cell outside the grid).
  const pad = Math.min(28, Math.max(8, Math.min(w, h) * 0.04));
  const gap = pad;
  const availW = w - pad * 2;
  const availH = h - pad * 2 - gap;

  const rawSize = Math.max(BOARD_SIZE, Math.min(availW, availH / (1 + TRAY_SHARE)));
  // Whole device pixels per cell → every cell edge lands on a device pixel.
  const cell = Math.max(1 / d, snapDown(rawSize / BOARD_SIZE, d));
  const size = cell * BOARD_SIZE;

  // Spare height is split so the board sits a little high and the tray gets the rest.
  const trayWant = size * TRAY_SHARE;
  const spare = Math.max(0, availH - size - trayWant);
  const boardY = snap(pad + spare * 0.3, d);
  const boardX = snap((w - size) / 2, d);

  // The tray spans the full width on portrait screens (huge touch targets) but stays close to the
  // board's width on wide ones so pieces do not drift far from it.
  const trayW = Math.min(w, Math.max(size + pad * 2, size * 1.2));
  const trayX = (w - trayW) / 2;
  const trayY = boardY + size + gap * 0.5;
  const trayH = Math.max(1, h - trayY);

  const slotW = trayW / TRAY_SIZE;
  const fitW = Math.min((slotW * (1 - SLOT_MARGIN * 2)) / MAX_PIECE_SPAN, edgeFitW(w));
  // Vertical room: keep a margin at the bottom so pieces are not under the very edge.
  const fitH = Math.min((trayH * (1 - SLOT_MARGIN * 3)) / MAX_PIECE_SPAN, edgeFitH(trayH, h - trayY - trayH));
  const trayCell = Math.max(1 / d, snapDown(Math.min(cell * TRAY_RATIO, fitW, fitH), d));

  const slots = [];
  for (let i = 0; i < TRAY_SIZE; i++) {
    // Edges computed from the tray edges so the slots tile it exactly.
    const x0 = trayX + (trayW * i) / TRAY_SIZE;
    const x1 = trayX + (trayW * (i + 1)) / TRAY_SIZE;
    slots.push({ x: x0, y: trayY, width: x1 - x0, height: trayH, cell: trayCell });
  }

  return {
    width: w,
    height: h,
    dpr: d,
    insets: { top: 0, bottom: 0 },
    board: { x: boardX, y: boardY, size, cell },
    tray: { x: trayX, y: trayY, width: trayW, height: trayH, slots },
  };
}

/** Largest tray pitch that leaves TRAY_EDGE_PX at both canvas edges and TRAY_GAP_PX between the
 * three 5-wide boxes. */
function edgeFitW(w) {
  return Math.max(0, w - 2 * TRAY_EDGE_PX - (TRAY_SIZE - 1) * TRAY_GAP_PX) / (TRAY_SIZE * MAX_PIECE_SPAN);
}

/** Largest tray pitch whose 5-tall box keeps TRAY_EDGE_PX above the canvas bottom, given `belowPx`
 * of canvas under the tray area (a bottom inset). */
function edgeFitH(trayH, belowPx) {
  const need = Math.max(0, TRAY_EDGE_PX - Math.max(0, belowPx));
  if (need === 0) return Infinity;
  // The box is centred SLOT_MARGIN·1.5 of its height below the slot top (see pieceOriginInSlot).
  return Math.max(0, trayH - need) * (1 - SLOT_MARGIN * 1.5) / MAX_PIECE_SPAN;
}

// Share of the bottom inset (up to this many px of it) that counts as free space when centring the
// tray pieces: the safe area under the band is empty screen, so the pieces look centred between the
// board and the screen's bottom edge rather than high in the band.
const TRAY_INSET_SHARE = 0.5;
const TRAY_INSET_MAX = 48;

/** Layout inside the band [insets.top, h - insets.bottom]: board at the top, tray pieces centred in
 * the space under it. */
function bandLayout(w, h, d, ins) {
  const bandTop = ins.top;
  const bandBottom = h - ins.bottom;
  const bandH = bandBottom - bandTop;
  const pad = Math.min(28, Math.max(8, Math.min(w, bandH) * 0.04));
  const gap = pad;
  const availW = w - pad * 2;
  const availH = bandH - pad * 2 - gap;

  const rawSize = Math.max(BOARD_SIZE, Math.min(availW, availH / (1 + TRAY_SHARE)));
  const cell = Math.max(1 / d, snapDown(rawSize / BOARD_SIZE, d));
  const size = cell * BOARD_SIZE;

  const trayW = Math.min(w, Math.max(size + pad * 2, size * 1.2));
  const trayX = (w - trayW) / 2;
  const slotW = trayW / TRAY_SIZE;
  const fitW = Math.min((slotW * (1 - SLOT_MARGIN * 2)) / MAX_PIECE_SPAN, edgeFitW(w));
  // Most tray height available (board at the top of the band); pieces never need more than this.
  const roomH = Math.max(1, bandBottom - (bandTop + pad + size + gap * 0.5));
  const fitH = Math.min((roomH * (1 - SLOT_MARGIN * 3)) / MAX_PIECE_SPAN, edgeFitH(roomH, ins.bottom));
  const trayCell = Math.max(1 / d, snapDown(Math.min(cell * TRAY_RATIO, fitW, fitH), d));
  // The visible cluster: board, the half gap, and the 5-cell box tray pieces are centred in.
  const boxH = Math.min(roomH, (MAX_PIECE_SPAN * trayCell) / (1 - SLOT_MARGIN * 3));
  const clusterH = size + gap * 0.5 + boxH;
  // The board keeps its frame padding under the top inset (less only if the band cannot hold it).
  const boardY = snap(bandTop + Math.min(pad, Math.max(0, bandH - clusterH)), d);
  const boardX = snap((w - size) / 2, d);
  const trayY = boardY + size + gap * 0.5;
  const trayH = Math.max(1, bandBottom - trayY);
  const boxFit = Math.min(trayH, boxH);
  const lean = Math.min(ins.bottom, TRAY_INSET_MAX) * TRAY_INSET_SHARE;
  const boxY = trayY + Math.min(trayH - boxFit, Math.max(0, (trayH + lean - boxFit) / 2));

  const slots = [];
  for (let i = 0; i < TRAY_SIZE; i++) {
    const x0 = trayX + (trayW * i) / TRAY_SIZE;
    const x1 = trayX + (trayW * (i + 1)) / TRAY_SIZE;
    slots.push({ x: x0, y: trayY, width: x1 - x0, height: trayH, cell: trayCell });
  }
  return {
    width: w,
    height: h,
    dpr: d,
    insets: { top: ins.top, bottom: ins.bottom },
    board: { x: boardX, y: boardY, size, cell },
    tray: { x: trayX, y: trayY, width: trayW, height: trayH, slots, boxY },
  };
}

/**
 * The board cell under a point, or null off the board.
 * @param {Layout} layout
 * @returns {Cell|null}
 */
export function cellAtPoint(layout, x, y) {
  const b = layout.board;
  // The epsilon keeps exact cell edges (x = board.x + c * cell) in cell c despite float error.
  const c = Math.floor((x - b.x) / b.cell + 1e-9);
  const r = Math.floor((y - b.y) / b.cell + 1e-9);
  if (!(r >= 0 && c >= 0 && r < BOARD_SIZE && c < BOARD_SIZE)) return null;
  return [r, c];
}

/**
 * Tray slot under a point; the hit area is the whole slot rect. -1 when outside the tray.
 * @param {Layout} layout
 * @returns {number}
 */
export function slotAtPoint(layout, x, y) {
  const t = layout.tray;
  if (!(x >= t.x && x < t.x + t.width && y >= t.y && y < t.y + t.height)) return -1;
  const slots = t.slots;
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    if (x >= s.x && x < s.x + s.width) return i;
  }
  return slots.length - 1;
}

/**
 * Top-left of a piece drawn centred in its slot at tray pitch: horizontally on the slot, vertically
 * on the 5-cell box the layout placed for the tray (tray.boxY; the top of the slot without one).
 * @param {Layout} layout
 * @param {number} slotIndex
 * @param {{ rows: number, cols: number }} piece
 * @param {{ x: number, y: number, cell: number }} [out] written and returned instead of a new object
 * @returns {{ x: number, y: number, cell: number }}
 */
export function pieceOriginInSlot(layout, slotIndex, piece, out) {
  const s = layout.tray.slots[slotIndex];
  const cell = s.cell;
  const d = layout.dpr || 1;
  const pw = piece.cols * cell;
  const ph = piece.rows * cell;
  // Centre on the middle of the 5×5 box the slot was sized for, so different shapes in the
  // three slots share one visual centre line.
  const boxH = Math.min(s.height, MAX_PIECE_SPAN * cell / (1 - SLOT_MARGIN * 3));
  const boxY = layout.tray.boxY;
  let cy = (boxY === undefined ? s.y : boxY) + boxH / 2;
  // Keep the whole 5×5 box clear of the canvas edges (TRAY_EDGE_PX); the computeLayout pitch makes
  // room for it, so these clamps only move the outer slots' pieces a few px inward.
  const half = (MAX_PIECE_SPAN * cell) / 2;
  const w = layout.width;
  const h = layout.height;
  let cx = s.x + s.width / 2;
  if (w > 2 * (TRAY_EDGE_PX + half)) cx = Math.min(Math.max(cx, TRAY_EDGE_PX + half), w - TRAY_EDGE_PX - half);
  if (h > 0) cy = Math.max(Math.min(cy, h - TRAY_EDGE_PX - half), s.y + half);
  const x = snap(cx - pw / 2, d);
  const y = snap(cy - ph / 2, d);
  if (out) {
    out.x = x;
    out.y = y;
    out.cell = cell;
    return out;
  }
  return { x, y, cell };
}
