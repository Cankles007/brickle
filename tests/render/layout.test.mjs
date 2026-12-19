import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeLayout, normalizeInsets, cellAtPoint, slotAtPoint, pieceOriginInSlot } from '../../js/render/layout.js';
import { BOARD_SIZE, TRAY_SIZE } from '../../js/core/constants.js';

const EPS = 1e-6;

// Portrait stages from the smallest supported phone up to tablets, plus odd shapes.
const SIZES = [
  [320, 454, 2], [320, 568, 2], [360, 511, 3], [375, 532, 2], [390, 554, 3], [414, 588, 3],
  [430, 611, 3], [480, 682, 1], [480, 682, 1.5], [600, 852, 2], [768, 1090, 2], [1024, 1454, 2],
  [480, 480, 1], [900, 500, 1], [320, 700, 2], [300, 426, 2.625],
];

function piece(rows, cols) {
  const cells = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) cells.push([r, c]);
  return { uid: 1, hue: 1, cells, rows, cols };
}

const isDevicePx = (v, dpr) => Math.abs(v * dpr - Math.round(v * dpr)) < 1e-6;

test('layout has the contract shape', () => {
  const L = computeLayout(390, 554, 3);
  assert.equal(L.width, 390);
  assert.equal(L.height, 554);
  assert.equal(L.dpr, 3);
  for (const k of ['x', 'y', 'size', 'cell']) assert.equal(typeof L.board[k], 'number');
  for (const k of ['x', 'y', 'width', 'height']) assert.equal(typeof L.tray[k], 'number');
  assert.equal(L.tray.slots.length, TRAY_SIZE);
  for (const s of L.tray.slots) for (const k of ['x', 'y', 'width', 'height', 'cell']) assert.equal(typeof s[k], 'number');
  assert.ok(Math.abs(L.board.size - L.board.cell * BOARD_SIZE) < EPS, 'size = 8 cells');
});

test('dpr defaults to 1', () => {
  assert.equal(computeLayout(390, 554).dpr, 1);
});

for (const [w, h, dpr] of SIZES) {
  test(`sane layout at ${w}x${h}@${dpr}`, () => {
    const L = computeLayout(w, h, dpr);
    const b = L.board;
    const t = L.tray;
    // Board inside the canvas with room for the frame, and big enough to play on.
    assert.ok(b.x >= 6 && b.x + b.size <= w - 6 + EPS, 'board fits horizontally');
    assert.ok(b.y >= 6 && b.y + b.size <= h, 'board fits vertically');
    assert.ok(b.size >= Math.min(w, h) * 0.55, `board not tiny (${b.size})`);
    assert.ok(b.cell >= 24 || Math.min(w, h) < 300, 'cells are touchable');
    // Crisp: cell pitch and board origin on whole device pixels.
    assert.ok(isDevicePx(b.cell, dpr), 'cell on device px');
    assert.ok(isDevicePx(b.x, dpr) && isDevicePx(b.y, dpr), 'board origin on device px');
    // Tray below the board, inside the canvas, reaching the bottom edge.
    assert.ok(t.y >= b.y + b.size, 'tray under the board');
    assert.ok(Math.abs(t.y + t.height - h) < EPS, 'tray reaches the bottom');
    assert.ok(t.x >= -EPS && t.x + t.width <= w + EPS, 'tray inside the canvas');
    assert.ok(t.height >= b.cell * 2, 'tray has height');
    // Tray pitch is smaller than board pitch so pickup grows.
    const tc = t.slots[0].cell;
    assert.ok(tc > 0 && tc < b.cell, 'tray pitch < board pitch');
    assert.ok(tc >= b.cell * 0.3, 'tray pieces not microscopic');
    assert.ok(isDevicePx(tc, dpr), 'tray pitch on device px');
    for (const s of t.slots) assert.equal(s.cell, tc, 'one tray pitch for all slots');
  });

  test(`slots tile the tray at ${w}x${h}@${dpr}`, () => {
    const L = computeLayout(w, h, dpr);
    const t = L.tray;
    assert.ok(Math.abs(t.slots[0].x - t.x) < EPS);
    for (let i = 1; i < TRAY_SIZE; i++) {
      assert.ok(Math.abs(t.slots[i].x - (t.slots[i - 1].x + t.slots[i - 1].width)) < EPS, 'no gaps');
    }
    const last = t.slots[TRAY_SIZE - 1];
    assert.ok(Math.abs(last.x + last.width - (t.x + t.width)) < EPS, 'last slot ends at tray edge');
    for (const s of t.slots) {
      assert.equal(s.y, t.y);
      assert.equal(s.height, t.height);
    }
  });

  test(`every shape size up to 5x5 fits its slot at ${w}x${h}@${dpr}`, () => {
    const L = computeLayout(w, h, dpr);
    for (let i = 0; i < TRAY_SIZE; i++) {
      const s = L.tray.slots[i];
      for (let rows = 1; rows <= 5; rows++) {
        for (let cols = 1; cols <= 5; cols++) {
          const o = pieceOriginInSlot(L, i, piece(rows, cols));
          assert.equal(o.cell, s.cell);
          assert.ok(o.x >= s.x - EPS, `left edge ${rows}x${cols}`);
          assert.ok(o.x + cols * o.cell <= s.x + s.width + EPS, `right edge ${rows}x${cols}`);
          assert.ok(o.y >= s.y - EPS, `top edge ${rows}x${cols}`);
          assert.ok(o.y + rows * o.cell <= s.y + s.height + EPS, `bottom edge ${rows}x${cols}`);
          // Centred horizontally (within a device pixel of rounding), except that the outer slots'
          // pieces move inward just enough to keep their 5-wide box 12 px from the canvas edge.
          const mid = o.x + (cols * o.cell) / 2;
          const half = 2.5 * o.cell;
          const want = Math.min(Math.max(s.x + s.width / 2, 12 + half), w - 12 - half);
          assert.ok(Math.abs(mid - want) <= 1 / dpr + EPS, 'centred');
          if (i === 1) assert.ok(Math.abs(mid - (s.x + s.width / 2)) <= 1 / dpr + EPS, 'middle slot centred');
          assert.ok(isDevicePx(o.x, dpr) && isDevicePx(o.y, dpr), 'origin on device px');
        }
      }
    }
  });

  test(`cellAtPoint round-trips with the layout at ${w}x${h}@${dpr}`, () => {
    const L = computeLayout(w, h, dpr);
    const b = L.board;
    for (let r = 0; r < BOARD_SIZE; r++) {
      for (let c = 0; c < BOARD_SIZE; c++) {
        const x0 = b.x + c * b.cell;
        const y0 = b.y + r * b.cell;
        assert.deepEqual(cellAtPoint(L, x0 + b.cell / 2, y0 + b.cell / 2), [r, c]);
        assert.deepEqual(cellAtPoint(L, x0, y0), [r, c], 'top-left corner belongs to the cell');
        assert.deepEqual(cellAtPoint(L, x0 + b.cell - 0.01, y0 + b.cell - 0.01), [r, c]);
      }
    }
  });
}

test('cellAtPoint is null off the board', () => {
  const L = computeLayout(390, 554, 3);
  const b = L.board;
  assert.equal(cellAtPoint(L, b.x - 0.01, b.y + 5), null);
  assert.equal(cellAtPoint(L, b.x + 5, b.y - 0.01), null);
  assert.equal(cellAtPoint(L, b.x + b.size, b.y + 5), null);
  assert.equal(cellAtPoint(L, b.x + 5, b.y + b.size), null);
  assert.equal(cellAtPoint(L, NaN, 10), null);
  assert.equal(cellAtPoint(L, -1000, -1000), null);
});

test('slotAtPoint covers each whole slot rect and nothing else', () => {
  for (const [w, h, dpr] of SIZES) {
    const L = computeLayout(w, h, dpr);
    L.tray.slots.forEach((s, i) => {
      assert.equal(slotAtPoint(L, s.x + s.width / 2, s.y + s.height / 2), i);
      assert.equal(slotAtPoint(L, s.x + 0.01, s.y + 0.01), i, 'top-left');
      assert.equal(slotAtPoint(L, s.x + s.width - 0.01, s.y + s.height - 0.01), i, 'bottom-right');
      // A piece drawn in the slot is always hittable.
      const o = pieceOriginInSlot(L, i, piece(1, 1));
      assert.equal(slotAtPoint(L, o.x + o.cell / 2, o.y + o.cell / 2), i);
    });
    const t = L.tray;
    assert.equal(slotAtPoint(L, t.x + 5, t.y - 0.01), -1, 'above the tray');
    assert.equal(slotAtPoint(L, t.x + 5, t.y + t.height), -1, 'below the canvas');
    assert.equal(slotAtPoint(L, L.board.x + 5, L.board.y + 5), -1, 'on the board');
    if (t.x > 0) assert.equal(slotAtPoint(L, t.x - 0.01, t.y + 5), -1, 'left of a narrow tray');
  }
});

test('degenerate sizes do not throw or produce NaN', () => {
  for (const [w, h] of [[0, 0], [1, 1], [10, 2000], [2000, 10], [NaN, 100]]) {
    const L = computeLayout(w, h, 2);
    const nums = [L.board.x, L.board.y, L.board.size, L.board.cell, L.tray.y, L.tray.height, L.tray.slots[0].cell];
    for (const n of nums) assert.ok(Number.isFinite(n), `finite at ${w}x${h}`);
  }
});

// ---- Insets: the HUD and action bar overlap the canvas top and bottom (full-viewport canvas). ----

// Whole viewports from the smallest supported phone to tablets, and one landscape phone.
const VIEWPORTS = [
  [320, 568, 2], [360, 640, 3], [375, 667, 2], [390, 844, 3], [414, 896, 3], [430, 932, 3],
  [412, 915, 2.625], [600, 960, 2], [768, 1024, 2], [820, 1180, 2], [1024, 1366, 2], [844, 390, 3],
];
// [top, bottom] as fixed CSS px and as shares of the height.
const INSETS = [
  (h) => ({ top: 112, bottom: 76 }),
  (h) => ({ top: Math.round(h * 0.12), bottom: Math.round(h * 0.1) }),
  (h) => ({ top: 0, bottom: 88 }),
  (h) => ({ top: 96, bottom: 0 }),
  (h) => ({ top: 60.5, bottom: 34.25 }),
];

// The 5x5 box tray pieces are centred in (as pieceOriginInSlot): [top, bottom].
function trayBox(L) {
  const s = L.tray.slots[0];
  const boxH = Math.min(s.height, (5 * s.cell) / (1 - 0.06 * 3));
  return [L.tray.boxY, L.tray.boxY + boxH];
}

test('zero insets reproduce the legacy layout exactly', () => {
  for (const [w, h, dpr] of [...SIZES, ...VIEWPORTS]) {
    const legacy = computeLayout(w, h, dpr);
    for (const z of [undefined, { top: 0, bottom: 0 }, {}, null, { top: -5, bottom: NaN }]) {
      const L = computeLayout(w, h, dpr, z);
      assert.deepEqual(L.board, legacy.board, `board ${w}x${h} ${JSON.stringify(z)}`);
      assert.deepEqual(L.tray, legacy.tray, `tray ${w}x${h}`);
      assert.deepEqual(L.insets, { top: 0, bottom: 0 });
    }
  }
});

for (const [w, h, dpr] of VIEWPORTS) {
  for (const mk of INSETS) {
    const ins = mk(h);
    const tag = `${w}x${h}@${dpr} insets ${ins.top}/${ins.bottom}`;
    test(`band layout at ${tag}`, () => {
      const L = computeLayout(w, h, dpr, ins);
      const n = normalizeInsets(ins, h);
      assert.deepEqual(L.insets, n);
      const bandTop = n.top;
      const bandBottom = h - n.bottom;
      const b = L.board;
      const t = L.tray;
      // Board inside the band and the canvas, crisp.
      assert.ok(b.y >= bandTop - EPS, `board below the top inset (${b.y} < ${bandTop})`);
      assert.ok(b.y + b.size <= bandBottom + EPS, 'board above the bottom inset');
      assert.ok(b.x >= 6 && b.x + b.size <= w - 6 + EPS, 'board fits horizontally');
      assert.ok(isDevicePx(b.cell, dpr) && isDevicePx(b.x, dpr) && isDevicePx(b.y, dpr), 'device px');
      assert.ok(b.cell >= 24 || Math.min(w, bandBottom - bandTop) < 300, `cells touchable (${b.cell})`);
      // Tray under the board, ending exactly at the band bottom (its touch area stops at the bar).
      assert.ok(t.y >= b.y + b.size, 'tray under the board');
      assert.ok(Math.abs(t.y + t.height - bandBottom) < EPS, 'tray ends at the band bottom');
      const tc = t.slots[0].cell;
      assert.ok(tc > 0 && tc < b.cell && tc >= b.cell * 0.3, 'tray pitch sane');
      // The board sits at the top of the band, one frame padding under the top inset.
      const pad = Math.min(28, Math.max(8, Math.min(w, bandBottom - bandTop) * 0.04));
      assert.ok(Math.abs(b.y - bandTop - pad) <= 1 / dpr + 1e-6, `board at the band top (${b.y - bandTop} vs ${pad})`);
      // The tray pieces' box is inside the tray, between the board and the band bottom, and
      // centred there: level, or lower by at most half the bottom inset (the empty safe area).
      const [boxTop, boxBottom] = trayBox(L);
      const above = boxTop - t.y;
      const below = bandBottom - boxBottom;
      assert.ok(above >= -EPS && below >= -EPS, `tray box inside the tray (${above}, ${below})`);
      const lean = above - below;
      assert.ok(lean >= -EPS && lean <= Math.min(n.bottom, 48) * 0.5 + EPS || below < EPS, `tray box centred (${above} vs ${below})`);
      const mid = pieceOriginInSlot(L, 1, piece(5, 5));
      // (pieces also keep 12px clear of the canvas bottom, which can lift them when there is no inset)
      const wantY = Math.min(boxTop + (boxBottom - boxTop - 5 * tc) / 2, h - 12 - 5 * tc);
      assert.ok(Math.abs(mid.y - wantY) <= 1 / dpr + 1e-6, `pieces drawn in the box (${mid.y} vs ${wantY})`);
      // Every piece size still fits its slot.
      for (let i = 0; i < TRAY_SIZE; i++) {
        const s = t.slots[i];
        for (let rows = 1; rows <= 5; rows++) {
          for (let cols = 1; cols <= 5; cols++) {
            const o = pieceOriginInSlot(L, i, piece(rows, cols));
            assert.ok(o.x >= s.x - EPS && o.x + cols * o.cell <= s.x + s.width + EPS, 'piece x in slot');
            assert.ok(o.y >= s.y - EPS && o.y + rows * o.cell <= s.y + s.height + EPS, 'piece y in slot');
          }
        }
      }
      // Hit testing agrees with the drawn board.
      assert.deepEqual(cellAtPoint(L, b.x + b.cell / 2, b.y + b.cell / 2), [0, 0]);
      assert.equal(slotAtPoint(L, t.slots[1].x + 2, bandBottom - 0.5), 1);
      assert.equal(slotAtPoint(L, t.slots[1].x + 2, bandBottom + 1), -1, 'not under the bar');
    });
  }
}

test('insets: the board grows into a taller band, not past it', () => {
  // A tall phone with a slim HUD gets the full-width board; a heavy HUD shrinks it to fit.
  const slim = computeLayout(390, 844, 3, { top: 80, bottom: 60 });
  const heavy = computeLayout(390, 844, 3, { top: 250, bottom: 180 });
  assert.ok(slim.board.size >= 390 - 2 * 16 - 1, `slim board ${slim.board.size}`);
  assert.ok(heavy.board.size < slim.board.size);
  assert.ok(heavy.board.y >= 250 - EPS && heavy.tray.y + heavy.tray.height <= 844 - 180 + EPS);
});

test('normalizeInsets cleans values and keeps a usable band', () => {
  assert.deepEqual(normalizeInsets(undefined, 800), { top: 0, bottom: 0 });
  assert.deepEqual(normalizeInsets({ top: -10, bottom: 'x' }, 800), { top: 0, bottom: 0 });
  assert.deepEqual(normalizeInsets({ top: 100, bottom: 50 }, 800), { top: 100, bottom: 50 });
  assert.deepEqual(normalizeInsets({ top: '20', bottom: Infinity }, 800), { top: 20, bottom: 0 });
  // Insets eating the canvas are scaled down proportionally so 45% of the height stays free.
  const n = normalizeInsets({ top: 600, bottom: 400 }, 800);
  assert.ok(Math.abs(n.top + n.bottom - 800 * 0.55) < 1e-9);
  assert.ok(Math.abs(n.top / n.bottom - 1.5) < 1e-9);
});

test('degenerate sizes with insets do not throw or produce NaN', () => {
  for (const [w, h] of [[0, 0], [1, 1], [10, 2000], [2000, 10], [NaN, 100], [320, 200]]) {
    for (const ins of [{ top: 100, bottom: 100 }, { top: 5000, bottom: 0 }, { top: 1, bottom: 1 }]) {
      const L = computeLayout(w, h, 3, ins);
      const nums = [L.board.x, L.board.y, L.board.size, L.board.cell, L.tray.y, L.tray.height, L.tray.slots[0].cell];
      for (const v of nums) assert.ok(Number.isFinite(v), `finite at ${w}x${h} ${JSON.stringify(ins)}`);
      assert.ok(L.tray.height > 0 && L.board.cell > 0);
    }
  }
});

// ---- Tray pieces keep clear of the screen edge (narrow phones) -------------------------------------

const EDGE_MIN = 12;
test(`every tray piece keeps >= ${EDGE_MIN} px from the canvas edges, pieces stay large`, () => {
  const cases = [];
  for (const [w, h, dpr] of SIZES) cases.push([w, h, dpr, undefined]);
  for (const [w, h, dpr] of VIEWPORTS) for (const mk of INSETS) cases.push([w, h, dpr, mk(h)]);
  for (let w = 300; w <= 480; w += 10) cases.push([w, Math.round(w * 2.16), 3, { top: 112, bottom: 88 }], [w, Math.round(w * 1.42), 2, undefined]);
  for (const [w, h, dpr, ins] of cases) {
    const L = computeLayout(w, h, dpr, ins);
    const tc = L.tray.slots[0].cell;
    // As large as the edge allowance permits: three 5-wide boxes, two 12 px edges, two 12 px gaps.
    const roomW = (w - 4 * EDGE_MIN) / 15;
    if (L.tray.width >= w - EPS && w <= 480) {
      // Full-width tray on a phone: the edge allowance may only cost what it needs.
      const slotFit = (L.tray.slots[0].width * 0.88) / 5; // the pre-existing in-slot margin
      assert.ok(tc >= Math.min(L.board.cell * 0.56, roomW, slotFit) - 1 / dpr - 1e-9,
        `${w}x${h}: tray pitch ${tc} not needlessly small (room ${roomW.toFixed(2)})`);
    }
    let minGap = Infinity;
    for (let i = 0; i < TRAY_SIZE; i++) {
      for (let rows = 1; rows <= 5; rows++) {
        for (let cols = 1; cols <= 5; cols++) {
          const o = pieceOriginInSlot(L, i, piece(rows, cols));
          const tag = `${w}x${h}@${dpr} ${JSON.stringify(ins)} slot ${i} ${rows}x${cols}`;
          assert.ok(o.x >= EDGE_MIN - EPS, `${tag}: left ${o.x}`);
          assert.ok(w - (o.x + cols * o.cell) >= EDGE_MIN - EPS, `${tag}: right ${w - (o.x + cols * o.cell)}`);
          assert.ok(h - (o.y + rows * o.cell) >= EDGE_MIN - EPS, `${tag}: bottom ${h - (o.y + rows * o.cell)}`);
          // Still inside its own slot (the slot is the touch target).
          const s = L.tray.slots[i];
          assert.ok(o.x >= s.x - EPS && o.x + cols * o.cell <= s.x + s.width + EPS, `${tag}: inside its slot`);
          if (i < TRAY_SIZE - 1 && rows === 1 && cols === 5) {
            const n = pieceOriginInSlot(L, i + 1, piece(1, 5));
            minGap = Math.min(minGap, n.x - (o.x + 5 * o.cell));
          }
        }
      }
    }
    // Moving the outer pieces inward must not squeeze them against the middle one (narrow landscape
    // trays already have smaller in-slot margins: there the old slot margin is the floor).
    const slotGap = 2 * 0.06 * L.tray.slots[0].width;
    assert.ok(minGap >= Math.min(EDGE_MIN, slotGap) - 2 / dpr - EPS, `${w}x${h}: neighbouring 5-long pieces ${minGap} px apart`);
  }
});
