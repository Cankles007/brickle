// Offscreen sprites for tiles, sockets and stars, cached per hue/size so frames only blit.
// A sprite covers one full cell pitch at device-pixel resolution. Tiles fill the whole pitch, so the
// squares of a shape touch with no board showing between them; only empty sockets are inset.

import { mix, rgba } from './theme.js';

export const HUE_EMPTY = 0; // empty board socket
export const HUE_DIM = 8; // greyed tile: unplaceable tray piece, game-over fill
export const HUE_WHITE = 9; // white tile silhouette, for flashes and highlights

/** Empty-socket geometry inside a cell of `p` px: a rounded well with a margin around it. */
export function socketGeom(p) {
  const m = Math.max(1, p * 0.05);
  const tw = p - m * 2;
  return { m, tw, r: tw * 0.25 };
}

/**
 * Tile geometry inside a cell of `p` px: the full square, edge to edge. `lip` is the darker band
 * along the bottom, `edge` the width of the bevel strips that keep touching squares readable.
 */
export function tileGeom(p) {
  return { lip: Math.max(1, Math.round(p * 0.13)), edge: Math.max(1, Math.round(p * 0.045)) };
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

export function starPath(ctx, cx, cy, outer, inner) {
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const rad = i % 2 === 0 ? outer : inner;
    const x = cx + Math.cos(a) * rad;
    const y = cy + Math.sin(a) * rad;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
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

/** Draws the gold stamp used on tiles and for flying stars. */
function drawStar(ctx, theme, cx, cy, outer, unit, shadowColor) {
  const inner = outer * 0.5;
  const rim = mix(theme.star, '#6B2F00', 0.5);
  ctx.lineJoin = 'round';
  if (shadowColor) {
    // Pressed-in shadow under the stamp.
    starPath(ctx, cx, cy + unit * 0.04, outer, inner);
    ctx.fillStyle = shadowColor;
    ctx.strokeStyle = shadowColor;
    ctx.lineWidth = unit * 0.1;
    ctx.fill();
    ctx.stroke();
  }
  starPath(ctx, cx, cy, outer, inner);
  ctx.strokeStyle = rim;
  ctx.lineWidth = unit * 0.1;
  ctx.stroke();
  ctx.fillStyle = theme.star;
  ctx.strokeStyle = theme.star;
  ctx.lineWidth = unit * 0.035;
  ctx.fill();
  ctx.stroke();
  // Little shine on the upper-left arm.
  ctx.fillStyle = 'rgba(255,255,255,0.65)';
  ctx.beginPath();
  ctx.ellipse(cx - outer * 0.22, cy - outer * 0.2, outer * 0.16, outer * 0.09, -0.7, 0, Math.PI * 2);
  ctx.fill();
}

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

  function buildSocket(p) {
    const c = makeCanvas(p, p);
    const ctx = c.getContext('2d');
    const { m, tw, r } = socketGeom(p);
    roundRectPath(ctx, m, m, tw, tw, r);
    ctx.fillStyle = theme.cellEmpty;
    ctx.fill();
    // Recessed socket: shaded top wall, lighter rim along the bottom.
    ctx.save();
    roundRectPath(ctx, m, m, tw, tw, r);
    ctx.clip();
    ctx.fillStyle = theme.dark ? 'rgba(8,2,20,0.32)' : 'rgba(120,70,20,0.14)';
    roundRectPath(ctx, m - tw, m - tw * 0.93, tw * 3, tw, r);
    ctx.fill();
    ctx.restore();
    ctx.lineWidth = Math.max(1, p * 0.025);
    ctx.strokeStyle = theme.cellEmptyEdge;
    roundRectPath(ctx, m + ctx.lineWidth / 2, m + ctx.lineWidth / 2, tw - ctx.lineWidth, tw - ctx.lineWidth, r);
    ctx.stroke();
    return c;
  }

  function buildTile(hue, star, p) {
    const c = makeCanvas(p, p);
    const ctx = c.getContext('2d');
    const { lip, edge } = tileGeom(p);
    if (hue === HUE_WHITE) {
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, p, p);
      return c;
    }
    const face = faceColor(hue);
    const dim = hue === HUE_DIM;
    const lipColor = mix(face, DEEP, dim ? 0.22 : 0.34);
    const fh = p - lip;
    // Lip: a darker band along the bottom; the face sits above it.
    ctx.fillStyle = lipColor;
    ctx.fillRect(0, fh, p, lip);
    ctx.fillStyle = face;
    ctx.fillRect(0, 0, p, fh);
    // A gentle lighter band along the top of the face (soft, not a bevel).
    const g = ctx.createLinearGradient(0, 0, 0, fh);
    g.addColorStop(0, 'rgba(255,255,255,0.20)');
    g.addColorStop(0.45, 'rgba(255,255,255,0)');
    g.addColorStop(1, 'rgba(0,0,0,0.04)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, p, fh);
    // Edge strips: light along the top and left, shaded along the right. Squares that touch stay
    // countable without any gap between them.
    ctx.fillStyle = dim ? 'rgba(255,255,255,0.14)' : 'rgba(255,255,255,0.30)';
    ctx.fillRect(0, 0, p, edge);
    ctx.fillRect(0, edge, edge, fh - edge);
    ctx.fillStyle = rgba(DEEP, dim ? 0.16 : 0.24);
    ctx.fillRect(p - edge, edge, edge, p - edge);
    // Gummy sheen: a soft capsule near the top-left.
    if (!dim) {
      ctx.fillStyle = 'rgba(255,255,255,0.42)';
      roundRectPath(ctx, p * 0.17, p * 0.14, p * 0.38, p * 0.11, p * 0.055);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(p * 0.67, p * 0.195, p * 0.055, 0, Math.PI * 2);
      ctx.fill();
    }
    if (star) {
      drawStar(ctx, theme, p / 2, fh / 2 + p * 0.04, p * 0.28, p * 0.92, rgba(lipColor, 0.7));
    }
    return c;
  }

  function buildFreeStar(p) {
    const c = makeCanvas(p, p);
    const ctx = c.getContext('2d');
    drawStar(ctx, theme, p / 2, p / 2 + p * 0.03, p * 0.4, p * 1.2, null);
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
    /** Tile (hue 1..7, HUE_DIM, HUE_WHITE) or socket (HUE_EMPTY) sprite at `p` device px. */
    tile(hue, star, p) {
      const px = Math.max(1, Math.round(p));
      const key = px * 32 + hue * 2 + (star ? 1 : 0);
      let s = cache.get(key);
      if (!s) {
        s = hue === HUE_EMPTY ? buildSocket(px) : buildTile(hue, !!star, px);
        cache.set(key, s);
      }
      return s;
    },
    /**
     * Outline sprites for the ghost / hint (cached instead of stroking paths every frame).
     * kind 0: the filled square; kind 1 and 2: a rim of width `lwPx` just inside its edge.
     * Squares are full cells, like tiles. Numeric cache key: no strings per call.
     */
    outline(kind, colorIndex, color, p, lwPx) {
      const px = Math.max(1, Math.round(p));
      const lw = Math.max(1, Math.round(lwPx));
      const key = -(1e9 + kind * 1e8 + colorIndex * 1e6 + px * 1e3 + Math.min(999, lw));
      let s = cache.get(key);
      if (!s) {
        s = makeCanvas(px, px);
        const g = s.getContext('2d');
        g.fillStyle = color;
        g.strokeStyle = color;
        g.lineWidth = lw;
        if (kind === 0) g.fillRect(0, 0, px, px);
        else g.strokeRect(lw / 2, lw / 2, px - lw, px - lw);
        cache.set(key, s);
      }
      return s;
    },
    /** Free-standing star (flying to the counter). */
    star(p) {
      const px = Math.max(1, Math.round(p));
      const key = -px;
      let s = cache.get(key);
      if (!s) {
        s = buildFreeStar(px);
        cache.set(key, s);
      }
      return s;
    },
    /**
     * A soft drop shadow for a whole piece (one blurred silhouette, so overlaps don't darken).
     * Returned canvas is padded by `blur` px on every side. Built on pickup, not per frame.
     */
    pieceShadow(piece, cellPx, blurPx, reuse) {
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
      for (const [dr, dc] of piece.cells) {
        ctx.fillRect(pad + dc * cellPx - off, pad + dr * cellPx, cellPx, cellPx);
      }
      return { canvas: c, pad };
    },
  };
}
