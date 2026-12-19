// Pure maths for the input module: lift offset, snapping, hysteresis, keyboard cursor.
// Node-importable, no DOM. Units: "cells" are board pitch; positions are relative to the board's
// top-left unless a name says px.

/** @typedef {[number, number]} Cell */
/** @typedef {{ row: number|null, col: number|null, valid: boolean }} Snap */

// Gap between a touch point and the bottom edge of the lifted piece, in board cells. ~1.75 cells
// (≈12 mm on a phone) keeps a fingertip off the piece while still letting the finger sit in the
// tray area when the piece is on the bottom row.
export const LIFT_CELLS = 1.75;
// The gap is a physical finger allowance, so it is clamped in CSS px for very small/large boards.
export const LIFT_MIN_PX = 40;
export const LIFT_MAX_PX = 104;
// Snap to the nearest valid placement within this many cells (per axis) of the piece's top-left.
export const SNAP_RADIUS = 0.6;
// A held snap survives until a rival is this many cells closer (≈0.15 cell past a boundary). Sized
// from the benchmark: a finger trembling ±0.15 cell on a boundary (≈±1 mm on a phone) must not make
// the ghost flicker, while a deliberate move still switches within a sixth of a cell of the midpoint.
export const SNAP_HYSTERESIS = 0.3;
// A valid snap is kept this far (cells) beyond SNAP_RADIUS before it gives way to "no fit here".
export const SNAP_EDGE_HYST = 0.1;
// The lift (touch) / grab-point correction eases in over this long. The piece follows the pointer
// 1:1 from the first frame; only this offset animates.
export const PICKUP_EASE_MS = 100;
// A press is "armed" (may show a valid ghost, and so may place on release) once it has moved more
// than TAP_SLOP_PX or been held ARM_HOLD_MS. Before that it is still a possible tap: the piece lifts
// and follows, but no valid ghost is shown and a release puts it back quietly. Rule for the player:
// a valid ghost on screen at release is exactly where the piece goes; no valid ghost, no placement.
export const TAP_SLOP_PX = 12;
// Quick taps on touch screens last ~70–120 ms (a child's a little longer); 150 ms clears nearly all of
// them while staying well under the ~200 ms at which a still press reads as a deliberate hold. It is
// longer than PICKUP_EASE_MS, so the lifted piece has settled by the time the ghost appears.
export const ARM_HOLD_MS = 150;
// A tap in swap mode may wander this far and still count.
export const SWAP_TAP_SLOP_PX = 28;

// A re-layout during a pointer drag (phone address bar / toolbar showing or hiding changes the canvas
// height) keeps the drag when it is minor for the player: same width, height changed by at most
// RESIZE_KEEP_DH_PX (iOS toolbars together ≈ 130 px), board pitch within RESIZE_KEEP_SCALE and board
// origin within RESIZE_KEEP_MOVE_CELLS of where they were. The held piece is then re-mapped to stay
// under the finger. Anything bigger (rotation, width change, real re-scale) cancels the drag.
export const RESIZE_KEEP_DH_PX = 140;
export const RESIZE_KEEP_SCALE = 0.1;
export const RESIZE_KEEP_MOVE_CELLS = 1.5;

export const NO_SNAP = Object.freeze({ row: null, col: null, valid: false });

/**
 * Is a re-layout from `a` to `b` minor enough for a pointer drag to survive it (see RESIZE_KEEP_*)?
 * @param {{ width: number, height: number, board: { x: number, y: number, cell: number } }} a
 * @param {{ width: number, height: number, board: { x: number, y: number, cell: number } }} b
 */
export function minorRelayout(a, b) {
  if (Math.abs(a.width - b.width) > 0.5) return false;
  if (Math.abs(a.height - b.height) > RESIZE_KEEP_DH_PX) return false;
  const ca = a.board.cell;
  const cb = b.board.cell;
  if (!(ca > 0 && cb > 0) || Math.abs(cb / ca - 1) > RESIZE_KEEP_SCALE) return false;
  const reach = RESIZE_KEEP_MOVE_CELLS * ca;
  return Math.abs(a.board.x - b.board.x) <= reach && Math.abs(a.board.y - b.board.y) <= reach;
}

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/** Small pieces need less clearance: a 1-row piece floats a little lower so it does not feel detached. */
export function liftScale(rows) {
  return rows <= 1 ? 0.8 : rows === 2 ? 0.9 : 1;
}

/**
 * Px between the finger and the bottom edge of a lifted piece.
 * @param {number} rows piece height in cells
 * @param {number} cell board pitch in px
 */
export function liftGap(rows, cell) {
  return clamp(LIFT_CELLS * cell * liftScale(rows), LIFT_MIN_PX, LIFT_MAX_PX);
}

/**
 * Where in the piece (in piece cells, unclamped) a pointer grabbed it while it sat in the tray.
 * @param {number} px @param {number} py pointer, canvas px
 * @param {{ x: number, y: number, cell: number }} origin piece top-left in its slot + tray pitch
 */
export function grabPoint(px, py, origin) {
  const c = origin.cell > 0 ? origin.cell : 1;
  return { u: (px - origin.x) / c, v: (py - origin.y) / c };
}

/**
 * Pointer→piece-top-left offset (px, board pitch) right at pickup: the grabbed spot of the piece
 * stays under the pointer while it grows to board pitch.
 */
export function initialOffset(grab, cell) {
  return { dx: -grab.u * cell, dy: -grab.v * cell };
}

/**
 * Pointer→piece-top-left offset (px) the drag settles at.
 * Touch: piece centred horizontally on the finger, its bottom edge liftGap() above it.
 * Mouse/pen: the spot that was clicked stays under the cursor (clamped into the piece).
 * @param {string} pointerType
 * @param {{ rows: number, cols: number }} piece
 * @param {number} cell board pitch
 * @param {{ u: number, v: number }} grab
 */
export function targetOffset(pointerType, piece, cell, grab) {
  if (pointerType === 'touch') {
    return { dx: -(piece.cols * cell) / 2, dy: -(piece.rows * cell + liftGap(piece.rows, cell)) };
  }
  return { dx: -clamp(grab.u, 0, piece.cols) * cell, dy: -clamp(grab.v, 0, piece.rows) * cell };
}

/** easeOutCubic on [0,1]. */
export function easeOut(t) {
  const k = 1 - clamp(t, 0, 1);
  return 1 - k * k * k;
}

/**
 * Eased pickup offset `elapsed` ms after pickup. Writes into `out` (no allocation per frame).
 * @returns {{ dx: number, dy: number }} out
 */
export function easedOffset(from, to, elapsed, out = { dx: 0, dy: 0 }, duration = PICKUP_EASE_MS) {
  const k = duration > 0 ? easeOut(elapsed / duration) : 1;
  out.dx = from.dx + (to.dx - from.dx) * k;
  out.dy = from.dy + (to.dy - from.dy) * k;
  return out;
}

/** Does a rows×cols bounding box at (row, col) lie on a size×size board? */
export function inBounds(row, col, rows, cols, size) {
  return row >= 0 && col >= 0 && row + rows <= size && col + cols <= size;
}

/**
 * Forgiving snap for a piece whose top-left is at (fy, fx) cells from the board's top-left.
 *
 * 1. Best = the closest valid placement whose top-left is within `radius` cells on both axes
 *    (the nearest cell is always inside that window, so a valid nearest cell wins outright).
 * 2. Hysteresis: a previous valid snap is kept while it is still placeable, within
 *    radius + SNAP_EDGE_HYST, and not more than `hyst` cells farther than the new best. This stops
 *    the ghost flickering when the finger rests (or trembles) on a cell boundary.
 * 3. No valid spot → the nearest in-bounds cell with valid=false (same hysteresis), or NO_SNAP
 *    when the piece would hang off the board there.
 *
 * Returns `prev` itself when the snap is unchanged, so callers can compare by identity.
 *
 * @param {number} fx @param {number} fy continuous top-left, in cells
 * @param {number} rows @param {number} cols piece bounding box
 * @param {number} size board size
 * @param {(row: number, col: number) => boolean} fits validity test for an in-bounds origin
 * @param {Snap|null} [prev]
 * @returns {Snap}
 */
export function snapPlacement(fx, fy, rows, cols, size, fits, prev = null, radius = SNAP_RADIUS,
  hyst = SNAP_HYSTERESIS) {
  if (!Number.isFinite(fx) || !Number.isFinite(fy)) return NO_SNAP;
  let bestR = -1;
  let bestC = -1;
  let bestD = Infinity;
  const r0 = Math.max(0, Math.ceil(fy - radius));
  const r1 = Math.min(size - rows, Math.floor(fy + radius));
  const c0 = Math.max(0, Math.ceil(fx - radius));
  const c1 = Math.min(size - cols, Math.floor(fx + radius));
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      const dr = r - fy;
      const dc = c - fx;
      const d = dr * dr + dc * dc;
      // Strict < keeps the first (top-most, then left-most) on exact ties: deterministic.
      if (d < bestD && fits(r, c)) {
        bestD = d;
        bestR = r;
        bestC = c;
      }
    }
  }
  const best = bestD === Infinity ? Infinity : Math.sqrt(bestD);

  const hasPrev = !!prev && prev.row !== null && prev.col !== null;
  if (hasPrev && prev.valid) {
    const dr = prev.row - fy;
    const dc = prev.col - fx;
    const reach = radius + Math.min(hyst / 2, SNAP_EDGE_HYST);
    if (Math.abs(dr) <= reach && Math.abs(dc) <= reach && inBounds(prev.row, prev.col, rows, cols, size)
      && Math.hypot(dr, dc) <= best + hyst && fits(prev.row, prev.col)) {
      return prev;
    }
  }
  if (bestD !== Infinity) {
    if (hasPrev && prev.valid && prev.row === bestR && prev.col === bestC) return prev;
    return { row: bestR, col: bestC, valid: true };
  }

  // Nothing valid nearby: report the nearest spot as invalid so the renderer can show it.
  const nr = Math.round(fy);
  const nc = Math.round(fx);
  if (hasPrev && !prev.valid && inBounds(prev.row, prev.col, rows, cols, size)
    && Math.hypot(prev.row - fy, prev.col - fx) <= Math.hypot(nr - fy, nc - fx) + hyst
    && !fits(prev.row, prev.col)) {
    return prev;
  }
  if (!inBounds(nr, nc, rows, cols, size)) {
    return prev && prev.row === null ? prev : NO_SNAP;
  }
  if (hasPrev && !prev.valid && prev.row === nr && prev.col === nc) return prev;
  return { row: nr, col: nc, valid: false };
}

/** True when two snaps target the same spot with the same validity. */
export function sameSnap(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.row === b.row && a.col === b.col && a.valid === b.valid;
}

/** Clamp a piece origin so its bounding box stays on the board. */
export function clampOrigin(row, col, rows, cols, size) {
  return {
    row: clamp(Math.round(row), 0, Math.max(0, size - rows)),
    col: clamp(Math.round(col), 0, Math.max(0, size - cols)),
  };
}

/** Origin that centres a rows×cols piece on the board. */
export function centreOrigin(rows, cols, size) {
  return { row: Math.max(0, Math.floor((size - rows) / 2)), col: Math.max(0, Math.floor((size - cols) / 2)) };
}

/**
 * The placement closest (Euclidean) to (row, col); first in list order on ties. null if empty.
 * @param {Cell[]} placements
 * @returns {Cell|null}
 */
export function nearestPlacement(placements, row, col) {
  let best = null;
  let bestD = Infinity;
  for (let i = 0; i < placements.length; i++) {
    const p = placements[i];
    const dr = p[0] - row;
    const dc = p[1] - col;
    const d = dr * dr + dc * dc;
    if (d < bestD) {
      bestD = d;
      best = p;
    }
  }
  return best;
}

/**
 * Where a keyboard pickup starts: the valid placement nearest the remembered cursor (or the board
 * centre), so 1 → Enter always works when the piece fits anywhere. Falls back to the clamped cursor.
 * @param {Cell[]} placements valid origins for the piece
 * @param {{ row: number, col: number }|null} cursor last keyboard position, if any
 * @returns {{ row: number, col: number }}
 */
export function keyboardStart(placements, cursor, rows, cols, size) {
  const target = cursor ? clampOrigin(cursor.row, cursor.col, rows, cols, size) : centreOrigin(rows, cols, size);
  const near = nearestPlacement(placements, target.row, target.col);
  return near ? { row: near[0], col: near[1] } : target;
}

/** One arrow-key step, clamped so the piece stays on the board. */
export function stepCursor(row, col, dr, dc, rows, cols, size) {
  return clampOrigin(row + dr, col + dc, rows, cols, size);
}

/**
 * Shift+arrow: the nearest valid placement strictly in direction (dr, dc). Distance along the
 * direction counts most, sideways drift breaks ties. null when there is none.
 * @param {Cell[]} placements
 * @returns {{ row: number, col: number }|null}
 */
export function jumpToValid(placements, row, col, dr, dc) {
  let best = null;
  let bestAlong = Infinity;
  let bestSide = Infinity;
  for (let i = 0; i < placements.length; i++) {
    const p = placements[i];
    const along = dr !== 0 ? (p[0] - row) * dr : (p[1] - col) * dc;
    if (along <= 0) continue;
    const side = dr !== 0 ? Math.abs(p[1] - col) : Math.abs(p[0] - row);
    if (along < bestAlong || (along === bestAlong && side < bestSide)) {
      best = p;
      bestAlong = along;
      bestSide = side;
    }
  }
  return best ? { row: best[0], col: best[1] } : null;
}

/** Arrow key → [dr, dc], or null. */
export function arrowDelta(key) {
  switch (key) {
    case 'ArrowUp': return [-1, 0];
    case 'ArrowDown': return [1, 0];
    case 'ArrowLeft': return [0, -1];
    case 'ArrowRight': return [0, 1];
    default: return null;
  }
}

/**
 * Tray slot for a digit key ('1'..'9' or Digit/Numpad codes, so AZERTY works), or -1.
 * @param {string} key @param {string} code @param {number} traySize
 */
export function slotForKey(key, code, traySize) {
  let n = -1;
  if (typeof key === 'string' && key.length === 1 && key >= '1' && key <= '9') n = key.charCodeAt(0) - 49;
  else if (typeof code === 'string') {
    const m = /^(?:Digit|Numpad)([1-9])$/.exec(code);
    if (m) n = Number(m[1]) - 1;
  }
  return n >= 0 && n < traySize ? n : -1;
}

/** Was the pointer movement small enough to be a tap? */
export function isTap(dx, dy, slop = TAP_SLOP_PX) {
  return dx * dx + dy * dy <= slop * slop;
}

/**
 * Canvas CSS px for a client point. `rect` is the canvas bounding rect; `layoutW/H` the layout's
 * CSS size. Those differ by a fraction of a px from rounding (ignored) or a lot when the canvas is
 * CSS-transformed (then the point is scaled into layout space).
 */
export function clientToCanvas(clientX, clientY, rect, layoutW, layoutH, out = { x: 0, y: 0 }) {
  const sx = scaleFor(layoutW, rect.width);
  const sy = scaleFor(layoutH, rect.height);
  out.x = (clientX - rect.left) * sx;
  out.y = (clientY - rect.top) * sy;
  return out;
}

function scaleFor(layoutSize, rectSize) {
  if (!(rectSize > 0 && layoutSize > 0)) return 1;
  const k = layoutSize / rectSize;
  return Math.abs(k - 1) > 0.01 ? k : 1;
}
