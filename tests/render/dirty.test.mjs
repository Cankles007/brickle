import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDirtyGrid, DIRTY_FULL } from '../../js/render/dirty.js';

function rects(g, n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push([g.rx[i], g.ry[i], g.rw[i], g.rh[i]]);
  return out.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
}

/** Every marked device pixel is inside some rect. */
function covers(g, n, x, y, w, h) {
  const pts = [[x, y], [x + w - 0.01, y], [x, y + h - 0.01], [x + w - 0.01, y + h - 0.01], [x + w / 2, y + h / 2]];
  return pts.every(([px, py]) => {
    for (let i = 0; i < n; i++) {
      if (px >= g.rx[i] && px < g.rx[i] + g.rw[i] && py >= g.ry[i] && py < g.ry[i] + g.rh[i]) return true;
    }
    return false;
  });
}

function fresh(w = 1000, h = 2000, tile = 50, opts) {
  const g = createDirtyGrid(opts);
  g.resize(w, h, tile);
  assert.equal(g.build(), DIRTY_FULL, 'first frame after resize is full');
  g.commit();
  assert.equal(g.build(), 0, 'then nothing');
  return g;
}

test('nothing marked → nothing to draw', () => {
  const g = fresh();
  for (let i = 0; i < 3; i++) {
    assert.equal(g.build(), 0);
    g.commit();
  }
});

test('a mark becomes tile-aligned rects that cover it', () => {
  const g = fresh();
  g.mark(120, 130, 60, 40);
  const n = g.build();
  assert.equal(n, 1);
  assert.deepEqual(rects(g, n), [[100, 100, 100, 100]]);
  assert.ok(covers(g, n, 120, 130, 60, 40));
});

test('previous frame is repainted once (erasing what moved away), then dropped', () => {
  const g = fresh();
  g.mark(10, 10, 20, 20);
  assert.equal(g.build(), 1);
  g.commit();
  g.mark(510, 1010, 20, 20);
  const n = g.build();
  assert.equal(n, 2, 'old + new position');
  assert.ok(covers(g, n, 10, 10, 20, 20) && covers(g, n, 510, 1010, 20, 20));
  g.commit();
  const n2 = g.build();
  assert.equal(n2, 1, 'only the last position remains to erase');
  assert.ok(covers(g, n2, 510, 1010, 20, 20));
  g.commit();
  assert.equal(g.build(), 0);
});

test('identical column runs on consecutive rows merge vertically', () => {
  const g = fresh();
  g.mark(0, 0, 149, 290); // cols 0-2, rows 0-5
  const n = g.build();
  assert.equal(n, 1);
  assert.deepEqual(rects(g, n), [[0, 0, 150, 300]]);
});

test('an L shape stays two rects, not its bounding box', () => {
  const g = fresh();
  g.mark(0, 0, 40, 140); // col 0, rows 0-2
  g.mark(0, 150, 240, 40); // row 3, cols 0-4
  const n = g.build();
  assert.equal(n, 2);
  assert.equal(g.area(), 50 * 150 + 250 * 50);
});

test('rects are clamped to the canvas, marks outside are ignored', () => {
  const g = fresh(1000, 1990, 50);
  g.mark(-500, -500, 10, 10);
  g.mark(5000, 0, 10, 10);
  assert.equal(g.build(), 0);
  g.mark(980, 1980, 100, 100);
  const n = g.build();
  assert.equal(n, 1);
  assert.deepEqual(rects(g, n), [[950, 1950, 50, 40]]);
  g.mark(-20, -20, 40, 40);
  assert.deepEqual(rects(g, g.build())[0], [0, 0, 50, 50]);
});

test('zero, negative and NaN sizes mark nothing', () => {
  const g = fresh();
  g.mark(10, 10, 0, 10);
  g.mark(10, 10, 10, -1);
  g.mark(10, 10, NaN, 10);
  g.mark(NaN, NaN, 10, 10);
  assert.equal(g.build(), 0);
});

test('too many rects collapse to one bounding box', () => {
  const g = fresh(1000, 2000, 50, { maxRects: 4 });
  for (let i = 0; i < 6; i++) g.mark(i * 150 + 5, i * 300 + 5, 10, 10);
  const n = g.build();
  assert.equal(n, 1);
  assert.deepEqual(rects(g, n), [[0, 0, 800, 1550]]);
});

test('a large dirty share repaints everything', () => {
  const g = fresh(1000, 1000, 50, { fullShare: 0.6 });
  g.mark(0, 0, 1000, 590);
  assert.notEqual(g.build(), DIRTY_FULL, '~60% is still partial');
  g.mark(0, 0, 1000, 700);
  assert.equal(g.build(), DIRTY_FULL);
});

test('markAll forces one full frame and then returns to partial', () => {
  const g = fresh();
  g.markAll();
  assert.equal(g.build(), DIRTY_FULL);
  g.commit();
  assert.equal(g.build(), 0);
});

test('resize starts over with a full frame and new tile size', () => {
  const g = fresh();
  g.mark(0, 0, 10, 10);
  g.resize(300, 300, 24);
  assert.equal(g.tile, 24);
  assert.equal(g.cols, 13);
  assert.equal(g.build(), DIRTY_FULL);
  g.commit();
  g.mark(30, 30, 1, 1);
  assert.deepEqual(rects(g, g.build()), [[24, 24, 24, 24]]);
});

test('random marks are always covered and rects never overlap', () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const g = fresh(1170, 2532, 72);
  for (let frame = 0; frame < 300; frame++) {
    const marks = [];
    const k = 1 + Math.floor(rnd() * 8);
    for (let i = 0; i < k; i++) {
      const m = [rnd() * 1300 - 60, rnd() * 2700 - 60, rnd() * 300, rnd() * 300];
      marks.push(m);
      g.mark(...m);
    }
    const n = g.build();
    if (n === DIRTY_FULL) {
      g.commit();
      continue;
    }
    for (const [x, y, w, h] of marks) {
      // Clip to the canvas; only the visible part must be covered.
      const x0 = Math.max(0, x);
      const y0 = Math.max(0, y);
      const x1 = Math.min(1170, x + w);
      const y1 = Math.min(2532, y + h);
      if (x1 > x0 && y1 > y0) assert.ok(covers(g, n, x0, y0, x1 - x0, y1 - y0), `frame ${frame}`);
    }
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const sep = g.rx[i] + g.rw[i] <= g.rx[j] || g.rx[j] + g.rw[j] <= g.rx[i]
          || g.ry[i] + g.rh[i] <= g.ry[j] || g.ry[j] + g.rh[j] <= g.ry[i];
        assert.ok(sep, `rects ${i} and ${j} overlap at frame ${frame}`);
      }
      assert.ok(g.rx[i] >= 0 && g.ry[i] >= 0 && g.rx[i] + g.rw[i] <= 1170 && g.ry[i] + g.rh[i] <= 2532);
    }
    g.commit();
  }
});
