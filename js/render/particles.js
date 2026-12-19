// Fixed-size particle pool on typed arrays: no allocation while running, hard cap on count.

export const P_CHUNK = 0; // tumbling candy chip in a tile colour
export const P_SPARKLE = 1; // four-point twinkle
export const P_PUFF = 2; // soft round cloud (swap poof)

/**
 * @param {number} cap
 */
export function createParticles(cap = 260) {
  const x = new Float32Array(cap);
  const y = new Float32Array(cap);
  const vx = new Float32Array(cap);
  const vy = new Float32Array(cap);
  const grav = new Float32Array(cap);
  const life = new Float32Array(cap); // ms remaining
  const maxLife = new Float32Array(cap);
  const size = new Float32Array(cap);
  const rot = new Float32Array(cap);
  const vrot = new Float32Array(cap);
  const kind = new Uint8Array(cap);
  const color = new Uint8Array(cap);
  let count = 0;

  function copy(from, to) {
    x[to] = x[from]; y[to] = y[from]; vx[to] = vx[from]; vy[to] = vy[from];
    grav[to] = grav[from]; life[to] = life[from]; maxLife[to] = maxLife[from];
    size[to] = size[from]; rot[to] = rot[from]; vrot[to] = vrot[from];
    kind[to] = kind[from]; color[to] = color[from];
  }

  return {
    get count() {
      return count;
    },
    clear() {
      count = 0;
    },
    /** Returns false when the pool is full (the particle is dropped). */
    spawn(px, py, pvx, pvy, g, lifeMs, sz, k, colorIndex) {
      if (count >= cap) return false;
      const i = count++;
      x[i] = px; y[i] = py; vx[i] = pvx; vy[i] = pvy; grav[i] = g;
      life[i] = lifeMs; maxLife[i] = lifeMs; size[i] = sz;
      rot[i] = Math.random() * Math.PI; vrot[i] = (Math.random() - 0.5) * 12;
      kind[i] = k; color[i] = colorIndex;
      return true;
    },
    /** dt in ms. Dead particles are swap-removed. */
    update(dt) {
      const s = dt / 1000;
      for (let i = 0; i < count; ) {
        life[i] -= dt;
        if (life[i] <= 0) {
          count--;
          if (i !== count) copy(count, i);
          continue;
        }
        vy[i] += grav[i] * s;
        if (kind[i] === P_PUFF) {
          vx[i] *= 1 - Math.min(1, 4 * s);
          vy[i] *= 1 - Math.min(1, 4 * s);
        } else {
          vx[i] *= 1 - Math.min(1, 0.8 * s);
        }
        x[i] += vx[i] * s;
        y[i] += vy[i] * s;
        rot[i] += vrot[i] * s;
        i++;
      }
    },
    /**
     * Mark every particle's footprint on a dirty grid (device px), so scattered particles only
     * repaint the tiles they touch.
     * @param {{ mark(x: number, y: number, w: number, h: number): void }} grid
     * @param {number} dpr
     */
    mark(grid, dpr) {
      for (let i = 0; i < count; i++) {
        const k = kind[i];
        // Largest extent each kind is drawn at (see draw), plus a pixel of antialiasing.
        const r = (k === P_PUFF ? size[i] * 1.6 : k === P_SPARKLE ? size[i] : size[i] * 0.72) * dpr + 2;
        grid.mark(x[i] * dpr - r, y[i] * dpr - r, r * 2, r * 2);
      }
    },
    /**
     * @param {CanvasRenderingContext2D} ctx
     * @param {number} dpr
     * @param {string[]} palette colour strings indexed by `colorIndex`
     * @param {number} [cx0] optional clip box (CSS px): particles entirely outside it are skipped
     * @param {number} [cy0]
     * @param {number} [cx1]
     * @param {number} [cy1]
     */
    draw(ctx, dpr, palette, cx0 = -1e9, cy0 = -1e9, cx1 = 1e9, cy1 = 1e9) {
      let lastColor = -1;
      for (let i = 0; i < count; i++) {
        const k = kind[i];
        const ext = (k === P_PUFF ? size[i] * 1.6 : k === P_SPARKLE ? size[i] : size[i] * 0.72) + 2 / dpr;
        if (x[i] + ext < cx0 || x[i] - ext > cx1 || y[i] + ext < cy0 || y[i] - ext > cy1) continue;
        const t = life[i] / maxLife[i]; // 1 → 0
        if (color[i] !== lastColor) {
          lastColor = color[i];
          ctx.fillStyle = palette[lastColor] || '#fff';
        }
        if (k === P_PUFF) {
          ctx.globalAlpha = 0.55 * t;
          const r = size[i] * (1.6 - t * 0.6);
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          ctx.beginPath();
          ctx.arc(x[i], y[i], r, 0, Math.PI * 2);
          ctx.fill();
          continue;
        }
        ctx.globalAlpha = t < 0.4 ? t / 0.4 : 1;
        const sz = size[i] * (k === P_SPARKLE ? 0.6 + 0.4 * Math.sin(t * Math.PI) : 0.45 + 0.55 * t);
        if (k === P_SPARKLE) {
          // Upright four-point twinkle with pinched sides (does not spin, so it never reads as an X).
          ctx.setTransform(dpr, 0, 0, dpr, x[i] * dpr, y[i] * dpr);
          ctx.beginPath();
          ctx.moveTo(0, -sz);
          ctx.quadraticCurveTo(0, 0, sz * 0.7, 0);
          ctx.quadraticCurveTo(0, 0, 0, sz);
          ctx.quadraticCurveTo(0, 0, -sz * 0.7, 0);
          ctx.quadraticCurveTo(0, 0, 0, -sz);
          ctx.fill();
        } else {
          const c = Math.cos(rot[i]) * dpr;
          const sn = Math.sin(rot[i]) * dpr;
          ctx.setTransform(c, sn, -sn, c, x[i] * dpr, y[i] * dpr);
          ctx.fillRect(-sz / 2, -sz / 2, sz, sz);
        }
      }
      ctx.globalAlpha = 1;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    },
  };
}
