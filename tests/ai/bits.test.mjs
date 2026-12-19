// Cross-checks of the AI's bitboard tricks against the core rules and slow reference code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRng, createBoard, findClears, applyClears, validPlacements, SHAPES } from '../../js/core/index.js';
import { arrayToBits, popcount, piecePlacements, fullRowMask, fullColByte, bitAt } from '../../tools/ai/bits.js';
import { evaluateBits, evaluateBoard, DEFAULT_WEIGHTS } from '../../tools/ai/evaluate.js';
import { traySolvable } from '../../tools/ai/index.js';
import { boardFrom, piece, bruteSolvable } from './helpers.mjs';

function randomBoard(rng, fill) {
  const b = createBoard();
  for (let i = 0; i < 64; i++) if (rng.next() < fill) b.cells[i] = 1 + rng.int(7);
  return b;
}

test('popcount', () => {
  assert.equal(popcount(0), 0);
  assert.equal(popcount(-1), 32);
  assert.equal(popcount(0x80000001), 2);
  assert.equal(popcount(0xff000000 | 0), 8);
});

test('arrayToBits / bitAt agree with the board', () => {
  const rng = createRng(1);
  for (let k = 0; k < 50; k++) {
    const b = randomBoard(rng, 0.5);
    const { lo, hi } = arrayToBits(b.cells);
    for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) assert.equal(bitAt(lo, hi, r, c), b.cells[r * 8 + c] !== 0);
  }
  assert.throws(() => arrayToBits(new Array(49).fill(0), 7));
});

test('full rows/columns and clearing match core findClears/applyClears (every row incl. 3 and 7)', () => {
  const rng = createRng(2);
  for (let k = 0; k < 3000; k++) {
    const b = randomBoard(rng, 0.6);
    // force some full lines, including the top byte of each half
    for (let n = rng.int(3); n > 0; n--) {
      const line = rng.int(16);
      for (let i = 0; i < 8; i++) b.cells[line < 8 ? line * 8 + i : i * 8 + (line - 8)] = 1;
    }
    const want = findClears(b);
    const { lo, hi } = arrayToBits(b.cells);
    const rL = fullRowMask(lo);
    const rH = fullRowMask(hi);
    const cB = fullColByte(lo, hi);
    const rows = [];
    for (let r = 0; r < 8; r++) if (((r < 4 ? rL : rH) >>> ((r & 3) * 8)) & 1) rows.push(r);
    const cols = [];
    for (let c = 0; c < 8; c++) if (cB & (1 << c)) cols.push(c);
    assert.deepEqual({ rows, cols }, want);
    const colRep = cB * 0x01010101;
    const after = arrayToBits(applyClears(b, want).board.cells);
    assert.equal(lo & ~(rL | colRep), after.lo);
    assert.equal(hi & ~(rH | colRep), after.hi);
  }
});

test('piecePlacements: every in-bounds origin, masks match the cells', () => {
  for (const s of SHAPES) {
    const p = piece(s.id);
    const pl = piecePlacements(p);
    assert.equal(pl.count, validPlacements(createBoard(), p).length, s.id);
    assert.equal(pl.size, p.cells.length);
    for (let k = 0; k < pl.count; k++) {
      const [lo, hi, r, c] = pl.masks.slice(k * 4, k * 4 + 4);
      assert.equal(popcount(lo) + popcount(hi), p.cells.length);
      for (const [dr, dc] of p.cells) assert.ok(bitAt(lo, hi, r + dr, c + dc));
    }
  }
});

// Slow, obvious reference for the board features.
function referenceEval(b, w = DEFAULT_WEIGHTS) {
  const filled = (r, c) => r < 0 || c < 0 || r > 7 || c > 7 || b.cells[r * 8 + c] !== 0;
  const empty = (r, c) => !filled(r, c);
  let empties = 0;
  let holes = 0;
  let trans = 0;
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      if (empty(r, c)) {
        empties++;
        if (!empty(r - 1, c) && !empty(r + 1, c) && !empty(r, c - 1) && !empty(r, c + 1)) holes++;
      }
    }
  }
  for (let r = 0; r < 8; r++) for (let c = -1; c < 8; c++) if (filled(r, c) !== filled(r, c + 1)) trans++;
  for (let c = 0; c < 8; c++) for (let r = -1; r < 8; r++) if (filled(r, c) !== filled(r + 1, c)) trans++;
  const fitsRect = (h, wd) => {
    let n = 0;
    for (let r = 0; r + h <= 8; r++) {
      for (let c = 0; c + wd <= 8; c++) {
        let ok = true;
        for (let i = 0; i < h && ok; i++) for (let j = 0; j < wd && ok; j++) if (filled(r + i, c + j)) ok = false;
        if (ok) n++;
      }
    }
    return n;
  };
  if (empties === 64) return w.empty * 64 - w.transition * 32 + w.room3x3 * w.room3x3Cap;
  const sq3 = fitsRect(3, 3);
  let s = w.empty * empties - w.hole * holes - w.transition * trans + w.room3x3 * Math.min(sq3, w.room3x3Cap);
  if (sq3 === 0) s -= w.no3x3;
  if (fitsRect(1, 5) === 0) s -= w.noLineH;
  if (fitsRect(5, 1) === 0) s -= w.noLineV;
  return s;
}

test('evaluateBits matches a slow reference implementation on random boards', () => {
  const rng = createRng(3);
  for (let k = 0; k < 3000; k++) {
    const b = randomBoard(rng, rng.next());
    const { lo, hi } = arrayToBits(b.cells);
    assert.ok(Math.abs(evaluateBits(lo, hi) - referenceEval(b)) < 1e-9, `board ${k}`);
  }
});

test('evaluateBoard prefers open, tidy boards', () => {
  const empty = evaluateBoard(createBoard());
  const tidy = evaluateBoard(boardFrom([
    '........', '........', '........', '........', '........', '........', '####....', '####....',
  ]));
  const ragged = evaluateBoard(boardFrom([
    '........', '........', '........', '........', '........', '........', '#.#.#.#.', '.#.#.#.#',
  ]));
  const holey = evaluateBoard(boardFrom([
    '########', '#.#.#.##', '########', '........', '........', '........', '........', '........',
  ]));
  const solid = evaluateBoard(boardFrom([
    '########', '#..#####', '########', '........', '........', '........', '........', '........',
  ]));
  assert.ok(empty > tidy, 'empty beats some blocks');
  assert.ok(tidy > ragged, 'same count, compact beats checkerboard');
  assert.ok(solid > holey, 'a 2-cell gap beats isolated holes');
  const noBig = evaluateBoard(boardFrom([
    '..#..#..', '..#..#..', '########', '..#..#..', '..#..#..', '########', '..#..#..', '..#..#..',
  ]));
  assert.ok(noBig < tidy);
});

test('traySolvable agrees with brute force', () => {
  const rng = createRng(4);
  const ids = SHAPES.map((s) => s.id);
  let yes = 0;
  let no = 0;
  for (let k = 0; k < 250; k++) {
    const b = randomBoard(rng, 0.45 + rng.next() * 0.3);
    const f = findClears(b);
    if (f.rows.length || f.cols.length) continue;
    const tray = [0, 1, 2].map(() => piece(ids[rng.int(ids.length)]));
    const want = bruteSolvable(b, tray);
    assert.equal(traySolvable(b, tray), want, `case ${k}`);
    if (want) yes++;
    else no++;
  }
  assert.ok(yes > 10 && no > 10, `both outcomes covered (${yes}/${no})`);
});

test('traySolvable: the row-7 clear case that once exposed a signed-int bug', () => {
  const b = boardFrom([
    '##.#....', '##.####.', '#######.', '.###.###', '#.#.#...', '#.##.###', '........', '####.###',
  ]);
  const tray = [piece('d2b'), piece('o3'), piece('trt')];
  assert.equal(traySolvable(b, tray), true);
  assert.equal(traySolvable(b, tray, { budget: 1 }), null);
});
