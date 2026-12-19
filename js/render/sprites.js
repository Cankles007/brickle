// Offscreen sprites for tiles and grid cells, cached per hue/size/shape so frames only blit.
// A sprite covers one full cell pitch at device-pixel resolution. Tiles fill the whole pitch and
// know what their four sides touch, so squares that touch never show the board between them:
// a corner is rounded only where both of its sides face empty board, and squares of one shape form
// one slab with a lip along its bottom edge and fine seams inside.

import { mix, rgba } from './theme.js';

export const HUE_EMPTY = 0; // empty grid cell
export const HUE_DIM = 8; // greyed tile: unplaceable tray piece, game-over fill
export const HUE_WHITE = 9; // white tile silhouette, for flashes and highlights

// Neighbour bits: which sides of a square touch another square. The diagonal bits are only used by
// outlines, to close the rim around an inside corner.
export const NB_N = 1;
export const NB_E = 2;
export const NB_S = 4;
export const NB_W = 8;
export const NB_NE = 16;
export const NB_SE = 32;
export const NB_SW = 64;
export const NB_NW = 128;

/** Radius of a rounded tile corner, for a cell of `p` px. */
export const cornerRadius = (p) => p * 0.2;

/**
 * Path of one square inside (x, y, w, h): a corner is rounded (radius `r`) only where neither of
 * the two sides meeting there is in `nb`.
 */
export function slabPath(ctx, x, y, w, h, r, nb) {
  const tl = nb & (NB_N | NB_W) ? 0 : r;
  const tr = nb & (NB_N | NB_E) ? 0 : r;
  const br = nb & (NB_S | NB_E) ? 0 : r;
  const bl = nb & (NB_S | NB_W) ? 0 : r;
  ctx.beginPath();
  ctx.moveTo(x + tl, y);
  ctx.lineTo(x + w - tr, y);
  if (tr) ctx.arcTo(x + w, y, x + w, y + tr, tr);
  ctx.lineTo(x + w, y + h - br);
  if (br) ctx.arcTo(x + w, y + h, x + w - br, y + h, br);
  ctx.lineTo(x + bl, y + h);
  if (bl) ctx.arcTo(x, y + h, x, y + h - bl, bl);
  ctx.lineTo(x, y + tl);
  if (tl) ctx.arcTo(x, y, x + tl, y, tl);
  ctx.closePath();
}

export function roundRectPath(ctx, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.arcTo(x + w, y, x + w, y + rr, rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
  ctx.lineTo(x + rr, y + h);
  ctx.arcTo(x, y + h, x, y + h - rr, rr);
  ctx.lineTo(x, y + rr);
  ctx.arcTo(x, y, x + rr, y, rr);
  ctx.closePath();
}

export function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.ceil(w));
  c.height = Math.max(1, Math.ceil(h));
  return c;
}

// Lip and shade colours lean towards a deep plum rather than black so tiles stay candy-like.
const DEEP = '#2A0B3A';

export function createSprites() {
  /** @type {import('./theme.js').Theme|null} */
  let theme = null;
  const cache = new Map();

  function faceColor(hue) {
    if (hue === HUE_DIM) {
      return theme.dark ? mix(theme.cellEmptyEdge, theme.inkSoft, 0.32) : mix(theme.cellEmptyEdge, theme.inkSoft, 0.42);
    }
    return theme.tiles[hue] || theme.tiles[1];
  }

  function buildCell(p) {
    const c = makeCanvas(p, p);
    const ctx = c.getContext('2d');
    // A flat square with half a grid line on each side: neighbours complete the line.
    ctx.fillStyle = theme.dark ? mix(theme.cellEmpty, '#05010C', 0.34) : theme.cellEmptyEdge;
    ctx.fillRect(0, 0, p, p);
    const hw = Math.max(1, Math.round(p * 0.014));
    ctx.fillStyle = theme.cellEmpty;
    ctx.fillRect(hw, hw, p - hw * 2, p - hw * 2);
    return c;
  }

  /**
   * @param {number} nb sides touching a square of the same slab (no lip, a seam instead)
   * @param {number} touch sides touching any square (their corners stay square)
   */
  function buildTile(hue, p, nb, touch) {
    const c = makeCanvas(p, p);
    const ctx = c.getContext('2d');
    const r = cornerRadius(p);
    slabPath(ctx, 0, 0, p, p, r, touch);
    ctx.clip();
    if (hue === HUE_WHITE) {
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, p, p);
      return c;
    }
    const face = faceColor(hue);
    const dim = hue === HUE_DIM;
    // Lip: a darker band under the face, along the bottom edge of the slab.
    const lip = nb & NB_S ? 0 : Math.max(1, Math.round(p * 0.12));
    const fh = p - lip;
    if (lip) {
      ctx.fillStyle = mix(face, DEEP, dim ? 0.24 : 0.38);
      ctx.fillRect(0, 0, p, p);
    }
    ctx.save();
    slabPath(ctx, 0, 0, p, fh, r, touch);
    ctx.clip();
    const body = ctx.createLinearGradient(0, 0, 0, fh);
    body.addColorStop(0, mix(face, '#ffffff', dim ? 0.1 : 0.22));
    body.addColorStop(0.55, face);
    body.addColorStop(1, mix(face, DEEP, dim ? 0.06 : 0.12));
    ctx.fillStyle = body;
    ctx.fillRect(0, 0, p, fh);
    // Gloss: a soft lens across the upper part of every square, which keeps squares countable.
    const gloss = ctx.createLinearGradient(0, 0, 0, fh * 0.46);
    gloss.addColorStop(0, dim ? 'rgba(255,255,255,0.14)' : 'rgba(255,255,255,0.36)');
    gloss.addColorStop(1, dim ? 'rgba(255,255,255,0.02)' : 'rgba(255,255,255,0.05)');
    ctx.fillStyle = gloss;
    ctx.beginPath();
    ctx.ellipse(p * 0.5, -fh * 0.1, p * 0.8, fh * 0.52, 0, 0, Math.PI * 2);
    ctx.fill();
    // Seams inside a slab: a line of shade on this square's right and bottom sides.
    const e = Math.max(1, Math.round(p * 0.024));
    ctx.fillStyle = rgba(DEEP, dim ? 0.18 : 0.28);
    if (nb & NB_E) ctx.fillRect(p - e, 0, e, fh);
    if (nb & NB_S) ctx.fillRect(0, fh - e, p, e);
    ctx.restore();
    // A line of light along the top and left sides, following a rounded top-left corner.
    ctx.lineWidth = e * 2;
    ctx.strokeStyle = dim ? 'rgba(255,255,255,0.13)' : 'rgba(255,255,255,0.3)';
    slabPath(ctx, 0, 0, p * 3, p * 3, r, touch | NB_E | NB_S);
    ctx.stroke();
    return c;
  }

  function buildOutline(kind, color, p, lw, nb) {
    const c = makeCanvas(p, p);
    const g = c.getContext('2d');
    const r = cornerRadius(p);
    slabPath(g, 0, 0, p, p, r, nb);
    g.clip();
    g.fillStyle = color;
    if (kind === 0) {
      g.fillRect(0, 0, p, p);
      return c;
    }
    // The rim runs just inside the open edges only: closed sides are pushed off the sprite.
    const x0 = nb & NB_W ? -lw * 2 : 0;
    const y0 = nb & NB_N ? -lw * 2 : 0;
    const x1 = nb & NB_E ? p + lw * 2 : p;
    const y1 = nb & NB_S ? p + lw * 2 : p;
    g.strokeStyle = color;
    g.lineWidth = lw * 2;
    slabPath(g, x0, y0, x1 - x0, y1 - y0, r, nb);
    g.stroke();
    // Inside corners of the shape: the rim turns through this square's corner.
    if ((nb & (NB_N | NB_E)) === (NB_N | NB_E) && !(nb & NB_NE)) g.fillRect(p - lw, 0, lw, lw);
    if ((nb & (NB_S | NB_E)) === (NB_S | NB_E) && !(nb & NB_SE)) g.fillRect(p - lw, p - lw, lw, lw);
    if ((nb & (NB_S | NB_W)) === (NB_S | NB_W) && !(nb & NB_SW)) g.fillRect(0, p - lw, lw, lw);
    if ((nb & (NB_N | NB_W)) === (NB_N | NB_W) && !(nb & NB_NW)) g.fillRect(0, 0, lw, lw);
    return c;
  }

  return {
    setTheme(t) {
      theme = t;
      cache.clear();
    },
    clear() {
      cache.clear();
    },
    /**
     * Tile (hue 1..7, HUE_DIM, HUE_WHITE) or grid cell (HUE_EMPTY) sprite at `p` device px.
     * `nb` (NB_N | NB_E | NB_S | NB_W): sides touching a square of the same slab. `touch`: sides
     * touching any square; a shape on its own passes the same value for both.
     */
    tile(hue, p, nb = 0, touch = nb) {
      const px = Math.max(1, Math.round(p));
      const key = px * 4096 + hue * 256 + (touch & 15) * 16 + (nb & 15);
      let s = cache.get(key);
      if (!s) {
        s = hue === HUE_EMPTY ? buildCell(px) : buildTile(hue, px, nb & 15, touch & 15);
        cache.set(key, s);
      }
      return s;
    },
    /**
     * Outline sprites for the ghost (cached instead of stroking paths every frame).
     * kind 0: the filled square of a slab; kind 1: a rim of width `lwPx` along its open edges.
     * `nb` takes all eight neighbour bits. Numeric cache key: no strings per call.
     */
    outline(kind, colorIndex, color, p, lwPx, nb = 0) {
      const px = Math.max(1, Math.round(p));
      const lw = Math.max(1, Math.round(lwPx));
      const key = -(1 + (nb & 255) + 256 * (kind + 2 * (colorIndex + 16 * (Math.min(63, lw) + 64 * px))));
      let s = cache.get(key);
      if (!s) {
        s = buildOutline(kind, color, px, lw, nb & 255);
        cache.set(key, s);
      }
      return s;
    },
    /**
     * A soft drop shadow for a whole piece (one blurred silhouette, so overlaps don't darken).
     * `nbs[i]` holds the neighbour bits of piece.cells[i]. Returned canvas is padded by `blur` px
     * on every side. Built on pickup, not per frame.
     */
    pieceShadow(piece, nbs, cellPx, blurPx, reuse) {
      const pad = Math.ceil(blurPx * 2);
      const w = Math.max(1, Math.ceil(piece.cols * cellPx + pad * 2));
      const h = Math.max(1, Math.ceil(piece.rows * cellPx + pad * 2));
      // Reuse a canvas handed back by the caller (setting width/height also clears it).
      const c = reuse || makeCanvas(w, h);
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d');
      // Draw the shapes far off-canvas and keep only their shadow.
      const off = c.width + 50;
      ctx.shadowColor = theme.dark ? 'rgba(4,0,12,0.8)' : 'rgba(90,45,20,0.42)';
      ctx.shadowBlur = blurPx;
      ctx.shadowOffsetX = off;
      ctx.fillStyle = '#000';
      const r = cornerRadius(cellPx);
      for (let i = 0; i < piece.cells.length; i++) {
        const [dr, dc] = piece.cells[i];
        slabPath(ctx, pad + dc * cellPx - off, pad + dr * cellPx, cellPx, cellPx, r, nbs[i]);
        ctx.fill();
      }
      return { canvas: c, pad };
    },
  };
}
