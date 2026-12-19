// Dirty-region tracking for partial canvas redraws. Node-importable, no DOM.
//
// The canvas is divided into square tiles. Each frame the renderer marks the tiles covered by every
// moving thing it is about to draw (`mark`); the region to repaint is this frame's tiles OR last
// frame's (where those things were drawn before and must now be erased). `build` turns that tile set
// into a few rectangles: runs of tiles per row, with identical runs on consecutive rows merged.
// Everything lives in preallocated typed arrays: no allocation per frame.

export const DIRTY_FULL = -1;

/**
 * @param {{ maxRects?: number, fullShare?: number }} [opts]
 *   maxRects: more rectangles than this → one bounding box; fullShare: a dirty share of tiles above
 *   this → repaint everything (cheaper than many partial copies).
 */
export function createDirtyGrid({ maxRects = 24, fullShare = 0.6 } = {}) {
  let W = 0; // device px
  let H = 0;
  let tile = 1; // device px per tile side
  let cols = 0;
  let rows = 0;
  let cur = new Uint8Array(0);
  let prev = new Uint8Array(0);
  // Per-row run scratch for vertical merging: open rects by column range.
  let openC0 = new Int32Array(0);
  let openC1 = new Int32Array(0);
  let openIdx = new Int32Array(0);
  let nextC0 = new Int32Array(0);
  let nextC1 = new Int32Array(0);
  let nextIdx = new Int32Array(0);
  const CAP = 512;
  const rx = new Int32Array(CAP);
  const ry = new Int32Array(CAP);
  const rw = new Int32Array(CAP);
  const rh = new Int32Array(CAP);
  let nRects = 0;
  let curAny = false;
  let prevAny = false;
  let forceFull = true;

  const api = {
    /** rects of the last build(), device px */
    rx, ry, rw, rh,
    get count() {
      return nRects;
    },
    get tile() {
      return tile;
    },
    get cols() {
      return cols;
    },
    get rows() {
      return rows;
    },
    /** Called on canvas resize (allocates; not per frame). */
    resize(widthPx, heightPx, tilePx) {
      W = Math.max(1, Math.ceil(widthPx));
      H = Math.max(1, Math.ceil(heightPx));
      tile = Math.max(8, Math.round(tilePx));
      cols = Math.ceil(W / tile);
      rows = Math.ceil(H / tile);
      cur = new Uint8Array(cols * rows);
      prev = new Uint8Array(cols * rows);
      openC0 = new Int32Array(cols);
      openC1 = new Int32Array(cols);
      openIdx = new Int32Array(cols);
      nextC0 = new Int32Array(cols);
      nextC1 = new Int32Array(cols);
      nextIdx = new Int32Array(cols);
      forceFull = true;
    },
    /** Mark a device-px rectangle (any floats) for this frame. */
    mark(x, y, w, h) {
      if (!(w > 0 && h > 0) || cols === 0) return;
      let c0 = Math.floor(x / tile);
      let r0 = Math.floor(y / tile);
      let c1 = Math.floor((x + w) / tile);
      let r1 = Math.floor((y + h) / tile);
      if (c1 < 0 || r1 < 0 || c0 >= cols || r0 >= rows) return;
      if (c0 < 0) c0 = 0;
      if (r0 < 0) r0 = 0;
      if (c1 >= cols) c1 = cols - 1;
      if (r1 >= rows) r1 = rows - 1;
      for (let r = r0; r <= r1; r++) {
        const base = r * cols;
        for (let c = c0; c <= c1; c++) cur[base + c] = 1;
      }
      curAny = true;
    },
    /** Next build() repaints everything. */
    markAll() {
      forceFull = true;
    },
    /**
     * Rectangles to repaint (cur ∪ prev). Returns the rect count, 0 when nothing is dirty, or
     * DIRTY_FULL for a whole-canvas repaint.
     */
    build() {
      nRects = 0;
      if (forceFull) return DIRTY_FULL;
      if (!curAny && !prevAny) return 0;
      let dirtyTiles = 0;
      let nOpen = 0;
      let minC = cols;
      let minR = rows;
      let maxC = -1;
      let maxR = -1;
      let overflow = false;
      for (let r = 0; r <= rows; r++) {
        let nNext = 0;
        if (r < rows) {
          const base = r * cols;
          let c = 0;
          while (c < cols) {
            if (!(cur[base + c] | prev[base + c])) {
              c++;
              continue;
            }
            const c0 = c;
            while (c < cols && (cur[base + c] | prev[base + c])) c++;
            const c1 = c - 1;
            dirtyTiles += c1 - c0 + 1;
            if (c0 < minC) minC = c0;
            if (c1 > maxC) maxC = c1;
            if (r < minR) minR = r;
            if (r > maxR) maxR = r;
            // Continue an open rect with the same column range, else start one.
            let idx = -1;
            for (let k = 0; k < nOpen; k++) {
              if (openC0[k] === c0 && openC1[k] === c1) {
                idx = openIdx[k];
                openC0[k] = -1; // consumed
                break;
              }
            }
            if (idx >= 0) {
              rh[idx] += 1;
            } else if (nRects < CAP) {
              idx = nRects++;
              rx[idx] = c0;
              ry[idx] = r;
              rw[idx] = c1 - c0 + 1;
              rh[idx] = 1;
            } else {
              overflow = true;
            }
            nextC0[nNext] = c0;
            nextC1[nNext] = c1;
            nextIdx[nNext] = idx;
            nNext++;
          }
        }
        for (let k = 0; k < nNext; k++) {
          openC0[k] = nextC0[k];
          openC1[k] = nextC1[k];
          openIdx[k] = nextIdx[k];
        }
        nOpen = nNext;
      }
      if (dirtyTiles === 0) return 0;
      if (dirtyTiles > cols * rows * fullShare) return DIRTY_FULL;
      if (overflow || nRects > maxRects) {
        nRects = 1;
        rx[0] = minC;
        ry[0] = minR;
        rw[0] = maxC - minC + 1;
        rh[0] = maxR - minR + 1;
      }
      // Tiles → device px, clamped to the canvas.
      for (let i = 0; i < nRects; i++) {
        const x = rx[i] * tile;
        const y = ry[i] * tile;
        rx[i] = x;
        ry[i] = y;
        rw[i] = Math.min(W, x + rw[i] * tile) - x;
        rh[i] = Math.min(H, y + rh[i] * tile) - y;
      }
      return nRects;
    },
    /** End of frame: this frame's tiles become "previous", the new frame starts empty. */
    commit() {
      const t = prev;
      prev = cur;
      cur = t;
      cur.fill(0);
      prevAny = curAny;
      curAny = false;
      forceFull = false;
    },
    /** Area (device px²) of the last build's rects. */
    area() {
      let a = 0;
      for (let i = 0; i < nRects; i++) a += rw[i] * rh[i];
      return a;
    },
  };
  return api;
}
