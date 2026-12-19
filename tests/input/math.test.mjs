import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  LIFT_CELLS, LIFT_MIN_PX, LIFT_MAX_PX, SNAP_RADIUS, SNAP_HYSTERESIS, PICKUP_EASE_MS, NO_SNAP,
  liftScale, liftGap, grabPoint, initialOffset, targetOffset, easeOut, easedOffset, inBounds,
  snapPlacement, sameSnap, clampOrigin, centreOrigin, nearestPlacement, keyboardStart, stepCursor,
  jumpToValid, arrowDelta, slotForKey, isTap, clientToCanvas,
} from '../../js/input/math.js';

const SIZE = 8;
const always = () => true;
/** fits() for a board given as a set of blocked origins. */
const blocked = (...cells) => {
  const set = new Set(cells.map(([r, c]) => `${r},${c}`));
  return (r, c) => !set.has(`${r},${c}`);
};
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`);

describe('lift', () => {
  test('about 1.75 cells for normal pieces on a phone-sized board', () => {
    close(liftGap(3, 44), 1.75 * 44);
    close(liftGap(5, 44), 1.75 * 44);
    assert.equal(LIFT_CELLS, 1.75);
  });
  test('scaled down for 1- and 2-row pieces', () => {
    assert.ok(liftGap(1, 44) < liftGap(2, 44));
    assert.ok(liftGap(2, 44) < liftGap(3, 44));
    assert.equal(liftScale(1), 0.8);
    assert.equal(liftScale(4), 1);
  });
  test('clamped to a finger-sized range in px', () => {
    assert.equal(liftGap(3, 10), LIFT_MIN_PX);
    assert.equal(liftGap(3, 200), LIFT_MAX_PX);
  });
});

describe('pickup offsets', () => {
  const origin = { x: 100, y: 400, cell: 24 };
  test('grabPoint is in piece cells, unclamped', () => {
    assert.deepEqual(grabPoint(124, 436, origin), { u: 1, v: 1.5 });
    assert.deepEqual(grabPoint(88, 400, origin), { u: -0.5, v: 0 });
    // A zero pitch never divides by zero.
    const g = grabPoint(5, 5, { x: 0, y: 0, cell: 0 });
    assert.ok(Number.isFinite(g.u) && Number.isFinite(g.v));
  });
  test('initialOffset keeps the grabbed spot under the pointer at board pitch', () => {
    assert.deepEqual(initialOffset({ u: 1, v: 1.5 }, 40), { dx: -40, dy: -60 });
  });
  test('touch target: centred horizontally, bottom edge liftGap above the finger', () => {
    const piece = { rows: 2, cols: 3 };
    const o = targetOffset('touch', piece, 40, { u: 0, v: 0 });
    assert.equal(o.dx, -60);
    close(o.dy, -(80 + liftGap(2, 40)));
    // The whole piece is above the finger.
    assert.ok(o.dy + piece.rows * 40 < 0);
  });
  test('touch target keeps tall pieces fully above the finger', () => {
    const o = targetOffset('touch', { rows: 5, cols: 1 }, 44, { u: 0, v: 0 });
    assert.ok(o.dy + 5 * 44 <= -LIFT_MIN_PX);
  });
  test('mouse/pen target: grab point under the cursor, clamped into the piece', () => {
    assert.deepEqual(targetOffset('mouse', { rows: 2, cols: 2 }, 40, { u: 1.5, v: 0.5 }), { dx: -60, dy: -20 });
    assert.deepEqual(targetOffset('mouse', { rows: 2, cols: 2 }, 40, { u: -1, v: 3 }), { dx: -0, dy: -80 });
    assert.deepEqual(targetOffset('pen', { rows: 1, cols: 1 }, 40, { u: 0.5, v: 0.5 }), { dx: -20, dy: -20 });
  });
  test('easeOut is monotonic from 0 to 1 and clamps', () => {
    assert.equal(easeOut(0), 0);
    assert.equal(easeOut(1), 1);
    assert.equal(easeOut(-1), 0);
    assert.equal(easeOut(2), 1);
    let prev = 0;
    for (let t = 0.05; t <= 1; t += 0.05) {
      const v = easeOut(t);
      assert.ok(v >= prev);
      prev = v;
    }
    assert.ok(easeOut(0.5) > 0.5, 'front-loaded');
  });
  test('easedOffset interpolates over PICKUP_EASE_MS and reuses out', () => {
    const from = { dx: 0, dy: 0 };
    const to = { dx: -100, dy: -200 };
    const out = { dx: 1, dy: 1 };
    assert.equal(easedOffset(from, to, 0, out), out);
    assert.deepEqual(out, { dx: 0, dy: 0 });
    easedOffset(from, to, PICKUP_EASE_MS, out);
    assert.deepEqual(out, { dx: -100, dy: -200 });
    easedOffset(from, to, PICKUP_EASE_MS * 10, out);
    assert.deepEqual(out, { dx: -100, dy: -200 });
    easedOffset(from, to, PICKUP_EASE_MS / 2, out);
    assert.ok(out.dx < -50 && out.dx > -100);
    // Zero duration jumps straight to the target.
    assert.deepEqual(easedOffset(from, to, 0, {}, 0), { dx: -100, dy: -200 });
  });
});

describe('inBounds', () => {
  test('bounding box must lie on the board', () => {
    assert.ok(inBounds(0, 0, 1, 1, SIZE));
    assert.ok(inBounds(7, 7, 1, 1, SIZE));
    assert.ok(inBounds(5, 3, 3, 5, SIZE));
    assert.ok(!inBounds(6, 0, 3, 1, SIZE));
    assert.ok(!inBounds(0, 4, 1, 5, SIZE));
    assert.ok(!inBounds(-1, 0, 1, 1, SIZE));
    assert.ok(!inBounds(0, -1, 1, 1, SIZE));
  });
});

describe('snapPlacement', () => {
  test('nearest cell to the top-left when valid', () => {
    assert.deepEqual(snapPlacement(3.2, 4.4, 1, 1, SIZE, always), { row: 4, col: 3, valid: true });
    assert.deepEqual(snapPlacement(2.6, 0.49, 2, 2, SIZE, always), { row: 0, col: 3, valid: true });
  });
  test('edges and corners snap for every piece size', () => {
    for (const [rows, cols] of [[1, 1], [1, 5], [5, 1], [3, 3], [2, 3]]) {
      for (const [r, c] of [[0, 0], [0, SIZE - cols], [SIZE - rows, 0], [SIZE - rows, SIZE - cols]]) {
        // Slightly outside the board still snaps onto the edge cell.
        const fx = c === 0 ? -0.4 : c + 0.4;
        const fy = r === 0 ? -0.4 : r + 0.4;
        assert.deepEqual(snapPlacement(fx, fy, rows, cols, SIZE, always), { row: r, col: c, valid: true },
          `${rows}x${cols} at ${r},${c}`);
      }
    }
  });
  test('off the board → NO_SNAP', () => {
    assert.equal(snapPlacement(-0.7, 3, 1, 1, SIZE, always), NO_SNAP);
    assert.equal(snapPlacement(3, 8.6, 1, 1, SIZE, always), NO_SNAP);
    assert.equal(snapPlacement(5.7, 0, 1, 3, SIZE, always), NO_SNAP); // would hang 0.7 off the right
    assert.deepEqual(snapPlacement(5.4, 0, 1, 3, SIZE, always), { row: 0, col: 5, valid: true });
    assert.equal(snapPlacement(NaN, 0, 1, 1, SIZE, always), NO_SNAP);
  });
  test('an invalid nearest cell falls to a valid neighbour within the radius', () => {
    const fits = blocked([4, 4]);
    // 0.45 right of col 4 → nearest is col 4 (blocked); col 5 is 0.55 away → taken.
    assert.deepEqual(snapPlacement(4.45, 4, 1, 1, SIZE, fits), { row: 4, col: 5, valid: true });
    // Diagonal neighbour inside the per-axis window.
    const fits2 = blocked([4, 4], [4, 5], [5, 4]);
    assert.deepEqual(snapPlacement(4.45, 4.45, 1, 1, SIZE, fits2), { row: 5, col: 5, valid: true });
  });
  test('valid spots farther than the radius are not used: invalid nearest is reported', () => {
    const fits = blocked([4, 4]);
    // Exactly on col 4: neighbours are 1.0 away > SNAP_RADIUS.
    assert.deepEqual(snapPlacement(4, 4, 1, 1, SIZE, fits), { row: 4, col: 4, valid: false });
    assert.equal(SNAP_RADIUS, 0.6);
    // 0.35 off: neighbour col 5 is 0.65 away → out of radius.
    assert.deepEqual(snapPlacement(4.35, 4, 1, 1, SIZE, fits), { row: 4, col: 4, valid: false });
  });
  test('picks the closest of several valid candidates', () => {
    const fits = blocked([3, 3]);
    // (4,3) is 0.69 away, (3,4) 0.73, (4,4) 0.80 → (4,3).
    assert.deepEqual(snapPlacement(3.42, 3.45, 1, 1, SIZE, fits), { row: 4, col: 3, valid: true });
    // Exact tie between (3,4) and (4,3): top-most first, deterministically.
    assert.deepEqual(snapPlacement(3.45, 3.45, 1, 1, SIZE, fits), { row: 3, col: 4, valid: true });
  });
  test('nothing fits anywhere near → invalid snap, never a far jump', () => {
    const none = () => false;
    assert.deepEqual(snapPlacement(2.2, 2.2, 2, 2, SIZE, none), { row: 2, col: 2, valid: false });
  });
  test('only calls fits() for in-bounds origins', () => {
    const seen = [];
    snapPlacement(6.5, 6.5, 2, 2, SIZE, (r, c) => {
      seen.push([r, c]);
      assert.ok(inBounds(r, c, 2, 2, SIZE));
      return false;
    });
    assert.ok(seen.length > 0);
  });
});

describe('snap hysteresis', () => {
  test('holds the previous cell across a boundary until clearly past it', () => {
    let s = snapPlacement(3.45, 2, 1, 1, SIZE, always);
    assert.deepEqual(s, { row: 2, col: 3, valid: true });
    // Just past the boundary (3.5 + 0.05): would round to 4, but hysteresis keeps 3.
    const held = snapPlacement(3.55, 2, 1, 1, SIZE, always, s);
    assert.equal(held, s, 'returns prev by identity');
    // Clearly past (> 0.5 + H/2): switches.
    s = snapPlacement(3.5 + SNAP_HYSTERESIS / 2 + 0.01, 2, 1, 1, SIZE, always, s);
    assert.deepEqual(s, { row: 2, col: 4, valid: true });
    // And back again needs the same margin the other way.
    assert.equal(snapPlacement(3.45, 2, 1, 1, SIZE, always, s), s);
    assert.deepEqual(snapPlacement(3.5 - SNAP_HYSTERESIS / 2 - 0.01, 2, 1, 1, SIZE, always, s), { row: 2, col: 3, valid: true });
  });
  test('jittering on a boundary never flickers (tremble up to ±0.14 cell)', () => {
    let s = snapPlacement(3.5, 2.5, 2, 2, SIZE, always);
    const first = s;
    for (let i = 0; i < 400; i++) {
      const j = (i % 2 ? 1 : -1) * 0.14 * Math.random();
      s = snapPlacement(3.5 + j, 2.5 - j, 2, 2, SIZE, always, s);
      assert.equal(s, first);
    }
  });
  test('a valid snap wins immediately over a held invalid one', () => {
    const fits = blocked([4, 4]);
    const inv = snapPlacement(4, 4, 1, 1, SIZE, fits);
    assert.equal(inv.valid, false);
    assert.deepEqual(snapPlacement(4.42, 4, 1, 1, SIZE, fits, inv), { row: 4, col: 5, valid: true });
  });
  test('outer edge: a valid snap is kept a little beyond the radius, then released', () => {
    const fits = blocked([4, 4]);
    const v = snapPlacement(4.45, 4, 1, 1, SIZE, fits);
    assert.deepEqual(v, { row: 4, col: 5, valid: true });
    // 0.65 from col 5 > radius, but within radius + H/2 → held.
    assert.equal(snapPlacement(4.35, 4, 1, 1, SIZE, fits, v), v);
    // 0.75 away → released to the invalid nearest.
    assert.deepEqual(snapPlacement(4.25, 4, 1, 1, SIZE, fits, v), { row: 4, col: 4, valid: false });
  });
  test('previous snap that no longer fits is dropped', () => {
    const prev = { row: 2, col: 3, valid: true };
    assert.deepEqual(snapPlacement(3.4, 2, 1, 1, SIZE, blocked([2, 3]), prev), { row: 2, col: 4, valid: true });
  });
  test('held invalid snap and NO_SNAP are returned by identity when unchanged', () => {
    const none = () => false;
    const inv = snapPlacement(2, 2, 1, 1, SIZE, none);
    assert.equal(snapPlacement(2.1, 2.1, 1, 1, SIZE, none, inv), inv);
    assert.equal(snapPlacement(2.55, 2, 1, 1, SIZE, none, inv), inv); // invalid hysteresis
    const off = snapPlacement(-3, 0, 1, 1, SIZE, always);
    assert.equal(snapPlacement(-2.5, 0, 1, 1, SIZE, always, off), off);
  });
  test('sameSnap', () => {
    assert.ok(sameSnap(NO_SNAP, { row: null, col: null, valid: false }));
    assert.ok(!sameSnap({ row: 1, col: 1, valid: true }, { row: 1, col: 1, valid: false }));
    assert.ok(!sameSnap(null, NO_SNAP));
  });
});

describe('keyboard cursor', () => {
  test('clampOrigin keeps the bounding box on the board', () => {
    assert.deepEqual(clampOrigin(-2, 9, 2, 3, SIZE), { row: 0, col: 5 });
    assert.deepEqual(clampOrigin(7, 7, 5, 1, SIZE), { row: 3, col: 7 });
    assert.deepEqual(clampOrigin(3.6, 1.2, 1, 1, SIZE), { row: 4, col: 1 });
  });
  test('centreOrigin', () => {
    assert.deepEqual(centreOrigin(1, 1, SIZE), { row: 3, col: 3 });
    assert.deepEqual(centreOrigin(3, 3, SIZE), { row: 2, col: 2 });
    assert.deepEqual(centreOrigin(1, 5, SIZE), { row: 3, col: 1 });
  });
  test('stepCursor moves one cell and clamps at every edge', () => {
    assert.deepEqual(stepCursor(0, 0, -1, 0, 1, 1, SIZE), { row: 0, col: 0 });
    assert.deepEqual(stepCursor(0, 0, 0, -1, 1, 1, SIZE), { row: 0, col: 0 });
    assert.deepEqual(stepCursor(7, 7, 1, 0, 1, 1, SIZE), { row: 7, col: 7 });
    assert.deepEqual(stepCursor(7, 7, 0, 1, 1, 1, SIZE), { row: 7, col: 7 });
    assert.deepEqual(stepCursor(5, 5, 1, 0, 3, 3, SIZE), { row: 5, col: 5 });
    assert.deepEqual(stepCursor(4, 5, 1, 0, 3, 3, SIZE), { row: 5, col: 5 });
    assert.deepEqual(stepCursor(3, 3, 0, 1, 1, 1, SIZE), { row: 3, col: 4 });
  });
  test('nearestPlacement: closest, first on ties, null when empty', () => {
    assert.equal(nearestPlacement([], 3, 3), null);
    assert.deepEqual(nearestPlacement([[0, 0], [3, 4], [7, 7]], 3, 3), [3, 4]);
    assert.deepEqual(nearestPlacement([[3, 2], [3, 4]], 3, 3), [3, 2]);
  });
  test('keyboardStart: nearest valid to the remembered cursor, else centre, else clamped target', () => {
    assert.deepEqual(keyboardStart([[0, 0], [3, 3], [7, 7]], null, 1, 1, SIZE), { row: 3, col: 3 });
    assert.deepEqual(keyboardStart([[0, 0], [3, 3], [7, 7]], { row: 6, col: 7 }, 1, 1, SIZE), { row: 7, col: 7 });
    assert.deepEqual(keyboardStart([], { row: 7, col: 7 }, 3, 3, SIZE), { row: 5, col: 5 });
    assert.deepEqual(keyboardStart([], null, 2, 2, SIZE), { row: 3, col: 3 });
  });
  test('jumpToValid finds the next valid spot strictly in the direction', () => {
    const p = [[0, 0], [2, 5], [2, 1], [6, 3], [3, 3]];
    assert.deepEqual(jumpToValid(p, 3, 3, 1, 0), { row: 6, col: 3 });
    // Up from (3,3): row 2 is closest along; (2,5) side 2, (2,1) side 2 → first wins (2,5).
    assert.deepEqual(jumpToValid(p, 3, 3, -1, 0), { row: 2, col: 5 });
    assert.deepEqual(jumpToValid(p, 3, 3, 0, 1), { row: 2, col: 5 });
    assert.deepEqual(jumpToValid(p, 3, 3, 0, -1), { row: 2, col: 1 });
    assert.equal(jumpToValid(p, 6, 3, 1, 0), null);
  });
  test('arrowDelta', () => {
    assert.deepEqual(arrowDelta('ArrowUp'), [-1, 0]);
    assert.deepEqual(arrowDelta('ArrowDown'), [1, 0]);
    assert.deepEqual(arrowDelta('ArrowLeft'), [0, -1]);
    assert.deepEqual(arrowDelta('ArrowRight'), [0, 1]);
    assert.equal(arrowDelta('a'), null);
  });
  test('slotForKey: digits by key or code, within the tray', () => {
    assert.equal(slotForKey('1', 'Digit1', 3), 0);
    assert.equal(slotForKey('3', 'Numpad3', 3), 2);
    assert.equal(slotForKey('4', 'Digit4', 3), -1);
    assert.equal(slotForKey('0', 'Digit0', 3), -1);
    assert.equal(slotForKey('&', 'Digit1', 3), 0); // AZERTY
    assert.equal(slotForKey('x', 'KeyX', 3), -1);
    assert.equal(slotForKey(undefined, undefined, 3), -1);
  });
});

describe('pointer helpers', () => {
  test('isTap within the slop', () => {
    assert.ok(isTap(0, 0));
    assert.ok(isTap(8, 8));
    assert.ok(!isTap(10, 10));
    assert.ok(isTap(20, 0, 28));
  });
  test('clientToCanvas subtracts the rect and corrects CSS scaling', () => {
    const rect = { left: 10, top: 20, width: 200, height: 300 };
    assert.deepEqual(clientToCanvas(110, 170, rect, 200, 300), { x: 100, y: 150 });
    assert.deepEqual(clientToCanvas(110, 170, rect, 400, 600), { x: 200, y: 300 });
    assert.deepEqual(clientToCanvas(110, 170, { left: 10, top: 20, width: 0, height: 0 }, 0, 0), { x: 100, y: 150 });
    // Sub-pixel rounding between the layout and the CSS box is not a transform.
    assert.deepEqual(clientToCanvas(110, 170, { left: 10, top: 20, width: 390, height: 553.8 }, 390, 554), { x: 100, y: 150 });
  });
});

test('minorRelayout: address-bar sized height changes survive, real changes do not', async () => {
  const { minorRelayout, RESIZE_KEEP_DH_PX } = await import('../../js/input/math.js');
  const { computeLayout } = await import('../../js/render/layout.js');
  const ins = { top: 112, bottom: 88 };
  const base = computeLayout(390, 844, 3, ins);
  for (const dh of [-120, -90, -56, 48, 90, 120]) {
    assert.equal(minorRelayout(base, computeLayout(390, 844 + dh, 3, ins)), true, `dh ${dh}`);
  }
  assert.equal(minorRelayout(base, computeLayout(390, 844 + RESIZE_KEEP_DH_PX + 1, 3, ins)), false, 'too tall a change');
  assert.equal(minorRelayout(base, computeLayout(391, 844, 3, ins)), false, 'width change');
  assert.equal(minorRelayout(base, computeLayout(844, 390, 3, ins)), false, 'rotation');
  // A short canvas whose board is height-limited re-scales a lot for the same height change.
  const short = computeLayout(390, 520, 3, ins);
  assert.equal(minorRelayout(short, computeLayout(390, 420, 3, ins)), false, 'board re-scaled');
  assert.equal(minorRelayout(base, base), true);
});
