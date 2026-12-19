import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  dealTray, dealRescue, isTraySolvable, difficultyFor, createRng, createBoard, fitsAnywhere, filledCount,
  SHAPE_BY_ID, TRAY_SIZE, HUE_COUNT, STAR_CHANCE, Game,
} from '../../js/core/index.js';
import {
  GRACE_TURNS, RAMP_TURNS, STRICT_TURNS, relaxChance, starChanceFor,
} from '../../js/core/generator.js';
import { randomBoard, boardFrom, allMoves } from './helpers.mjs';

/** Can piece `i` of `tray` be placed in at least one order (alone first, or after others)? */
function reachable(board, tray, i) {
  if (fitsAnywhere(board, tray[i])) return true;
  const others = tray.filter((_, j) => j !== i);
  return others.some((o) => isTraySolvable(board, [tray[i], o, null], 5_000_000))
    || isTraySolvable(board, tray, 5_000_000) === true;
}

function assertValidPiece(p, uid) {
  assert.deepEqual(Object.keys(p), ['uid', 'shapeId', 'hue', 'cells', 'rows', 'cols', 'star']);
  if (uid !== undefined) assert.equal(p.uid, uid);
  const s = SHAPE_BY_ID[p.shapeId];
  assert.ok(s, p.shapeId);
  assert.deepEqual(p.cells, s.cells.map((c) => [...c]));
  assert.notEqual(p.cells, s.cells, 'cells are a fresh copy');
  assert.equal(p.rows, s.rows);
  assert.equal(p.cols, s.cols);
  assert.ok(Number.isInteger(p.hue) && p.hue >= 1 && p.hue <= HUE_COUNT);
  assert.ok(Number.isInteger(p.star) && p.star >= -1 && p.star < p.cells.length);
}

/** Boards from real play plus random fills of every density. */
function sampleBoards(count, seed) {
  const rng = createRng(seed);
  const boards = [];
  for (let i = 0; i < count; i++) boards.push(randomBoard(rng, 0.1 + 0.75 * rng.next()));
  for (let k = 0; k < 15; k++) {
    const g = new Game({ seed: seed + k });
    while (g.state.status === 'playing' && boards.length < count * 2) {
      const s = g.state;
      boards.push(s.board);
      if (s.stuck) { g.swap(s.tray.findIndex(Boolean)); continue; }
      g.place(...rng.pick(allMoves(s)));
    }
  }
  return boards;
}

test('dealTray: shape of the result, uids, valid pieces', () => {
  const rng = createRng(1);
  const tray = dealTray(createBoard(), rng, { turn: 0, score: 0, nextUid: 40 });
  assert.equal(tray.length, TRAY_SIZE);
  tray.forEach((p, i) => assertValidPiece(p, 40 + i));
  assert.equal(new Set(tray.map((p) => p.hue)).size, TRAY_SIZE, 'distinct hues in a tray');
  // ctx is optional
  assert.equal(dealTray(createBoard(), createRng(2)).length, TRAY_SIZE);
});

test('dealTray / dealRescue are deterministic and leave the board untouched', () => {
  const board = randomBoard(createRng(3), 0.5);
  const frozen = JSON.stringify(board);
  const a = createRng(77);
  const b = createRng(77);
  for (let i = 0; i < 20; i++) {
    assert.deepEqual(dealTray(board, a, { score: i * 500, turn: i, nextUid: 1 }), dealTray(board, b, { score: i * 500, turn: i, nextUid: 1 }));
    assert.deepEqual(dealRescue(board, a, 9), dealRescue(board, b, 9));
  }
  assert.equal(a.getState(), b.getState());
  assert.equal(JSON.stringify(board), frozen);
});

test('fairness, early game: every tray dealt before STRICT_TURNS can be fully placed in some order', () => {
  const boards = sampleBoards(400, 1000);
  const rng = createRng(4242);
  let checked = 0;
  for (const board of boards) {
    for (const turn of [0, GRACE_TURNS, STRICT_TURNS - 1]) {
      const tray = dealTray(board, rng, { turn, score: 40000, nextUid: 1 });
      tray.forEach((p) => assertValidPiece(p));
      assert.ok(tray.some((p) => fitsAnywhere(board, p)), 'at least one piece fits');
      const solvable = isTraySolvable(board, tray, 5_000_000);
      assert.equal(solvable, true, `turn ${turn}: tray ${tray.map((p) => p.shapeId)} on board ${JSON.stringify(board.cells)}`);
      checked++;
    }
  }
  assert.ok(checked > 1500);
});

test('fairness, any time: at least one piece fits, and every piece is placeable in some order', () => {
  const boards = sampleBoards(300, 1500);
  const rng = createRng(4343);
  let checked = 0;
  let relaxed = 0;
  for (const board of boards) {
    for (const turn of [STRICT_TURNS, 300, GRACE_TURNS + RAMP_TURNS, 1500, 5000]) {
      const tray = dealTray(board, rng, { turn, nextUid: 1 });
      tray.forEach((p) => assertValidPiece(p));
      const fits = tray.map((p) => fitsAnywhere(board, p));
      assert.ok(fits.some(Boolean), 'at least one piece fits');
      const solvable = isTraySolvable(board, tray, 5_000_000);
      // Either the whole tray is solvable, or it is a relaxed tray whose pieces all fit right now.
      assert.ok(solvable === true || fits.every(Boolean), `turn ${turn}: ${tray.map((p) => p.shapeId)} on ${JSON.stringify(board.cells)}`);
      for (let i = 0; i < tray.length; i++) assert.ok(reachable(board, tray, i), `piece ${i} can be placed in some order`);
      if (solvable !== true) relaxed++;
      checked++;
    }
  }
  assert.ok(checked > 1500);
  // The guarantee really is relaxed late in a game (that is what lets every game end).
  assert.ok(relaxed > 0, 'some late trays are not fully placeable');
});

test('dealRescue always fits (many seeded boards)', () => {
  const boards = sampleBoards(400, 2000);
  const rng = createRng(9);
  for (const board of boards) {
    const p = dealRescue(board, rng, 12);
    assertValidPiece(p, 12);
    assert.ok(fitsAnywhere(board, p), `${p.shapeId} must fit`);
  }
  // nearly full board with only one empty cell in each of a few rows
  const tight = boardFrom(['1111111.', '11111111'.slice(0, 7) + '.', '.1111111', '1111.111', '11111111'.replace(/1$/, '.'),
    '1.111111', '111.1111', '11.11111']);
  const p = dealRescue(tight, createRng(1), 1);
  assert.ok(fitsAnywhere(tight, p));
});

test('isTraySolvable takes clears between placements into account', () => {
  // Every row and column has a hole; the only 2x2 space appears once rows 0 and 1 are cleared.
  const b = boardFrom([
    '1111111.',
    '1111111.',
    '.111.111',
    '11.111.1',
    '1.111.11',
    '111.1111',
    '111111.1',
    '1111.111',
  ]);
  const mk = (id, uid) => ({ uid, shapeId: id, hue: 1, cells: SHAPE_BY_ID[id].cells.map((c) => [...c]),
    rows: SHAPE_BY_ID[id].rows, cols: SHAPE_BY_ID[id].cols, star: -1 });
  const o2 = mk('o2', 1);
  assert.equal(fitsAnywhere(b, o2), false);
  assert.equal(isTraySolvable(b, [o2, mk('i2v', 2), null]), true, 'i2v clears rows 0+1 at once');
  assert.equal(isTraySolvable(b, [o2, mk('dot', 2), mk('dot', 3)]), true, 'two dots clear rows 0 then 1');
  assert.equal(isTraySolvable(b, [o2, mk('dot', 2), null]), false, 'one dot is not enough');
  assert.equal(isTraySolvable(b, [null, null, null]), true);
});

test('difficulty is driven by placements: grace period, slow linear ramp, keeps rising', () => {
  assert.equal(difficultyFor(0), 0);
  assert.equal(difficultyFor(GRACE_TURNS), 0);
  assert.equal(difficultyFor(-5), 0);
  assert.equal(difficultyFor(undefined), 0);
  assert.ok(difficultyFor(GRACE_TURNS + 1) > 0);
  assert.equal(difficultyFor(GRACE_TURNS + RAMP_TURNS / 2), 0.5);
  assert.equal(difficultyFor(GRACE_TURNS + RAMP_TURNS), 1);
  assert.ok(difficultyFor(5000) > difficultyFor(2000), 'still rising long after the ramp');
  let prev = 0;
  for (let t = GRACE_TURNS + 10; t <= 5000; t += 10) { assert.ok(difficultyFor(t) > prev); prev = difficultyFor(t); }

  // The guarantee holds strictly at first, then relaxes gradually (difficulty²) up to always.
  for (let t = 0; t < STRICT_TURNS; t++) assert.equal(relaxChance(t), 0, `turn ${t}`);
  assert.ok(relaxChance(STRICT_TURNS) > 0 && relaxChance(STRICT_TURNS) < 0.05);
  assert.ok(relaxChance(300) > relaxChance(200) && relaxChance(300) < 0.3);
  assert.equal(relaxChance(GRACE_TURNS + RAMP_TURNS), 1);
  assert.equal(relaxChance(9000), 1);

  // Stars (Swaps) only get scarcer in overdrive, and never vanish.
  for (const t of [0, 100, 300, GRACE_TURNS + RAMP_TURNS]) assert.equal(starChanceFor(t), STAR_CHANCE);
  assert.ok(starChanceFor(GRACE_TURNS + 1.5 * RAMP_TURNS) < STAR_CHANCE);
  assert.ok(Math.abs(starChanceFor(GRACE_TURNS + 2 * RAMP_TURNS) - 0.4 * STAR_CHANCE) < 1e-12);
  assert.equal(starChanceFor(20000), starChanceFor(GRACE_TURNS + 2 * RAMP_TURNS));
});

test('the deal ignores score and depends on turn', () => {
  const board = randomBoard(createRng(5), 0.4);
  for (const turn of [0, 150, 700]) {
    const a = dealTray(board, createRng(11), { turn, score: 0, nextUid: 1 });
    const b = dealTray(board, createRng(11), { turn, score: 987654, nextUid: 1 });
    assert.deepEqual(a, b);
  }
  // Before the grace period ends, difficulty is 0, so turn makes no difference either.
  assert.deepEqual(dealTray(board, createRng(12), { turn: 0, nextUid: 1 }), dealTray(board, createRng(12), { turn: GRACE_TURNS, nextUid: 1 }));
});

test('the deal reacts to board fill early, and pieces get bigger as the game goes on', () => {
  const avgCells = (board, turn, n = 400) => {
    const rng = createRng(31);
    let cells = 0;
    for (let i = 0; i < n; i++) for (const p of dealTray(board, rng, { turn, nextUid: 1 })) cells += p.cells.length;
    return cells / (n * TRAY_SIZE);
  };
  const empty = createBoard();
  const crowded = randomBoard(createRng(8), 0.62);
  assert.ok(filledCount(crowded) > 30);
  const eEmpty = avgCells(empty, 0);
  const eCrowded = avgCells(crowded, 0);
  assert.ok(eEmpty > eCrowded + 0.7, `empty board gets bigger pieces (${eEmpty} vs ${eCrowded})`);
  const mid = avgCells(empty, 300);
  const late = avgCells(empty, 1200);
  assert.ok(mid > eEmpty + 0.3 && late > mid + 0.3, `pieces get bigger with placements (${eEmpty} < ${mid} < ${late})`);
  // Late in a game the generator stops shrinking pieces for crowded boards.
  assert.ok(avgCells(crowded, 1200) > eCrowded + 1, 'late deals ignore the crowding');
});

test('star rate: STAR_CHANCE for most of a game, 40% of it deep into overdrive', () => {
  const rate = (turn, n = 4000) => {
    const rng = createRng(77);
    let stars = 0;
    for (let i = 0; i < n; i++) for (const p of dealTray(createBoard(), rng, { turn, nextUid: 1 })) if (p.star >= 0) stars++;
    return stars / (n * TRAY_SIZE);
  };
  assert.ok(Math.abs(rate(200) - STAR_CHANCE) < 0.02, `rate at 200: ${rate(200)}`);
  assert.ok(Math.abs(rate(3000) - 0.4 * STAR_CHANCE) < 0.015, `rate at 3000: ${rate(3000)}`);
});

test('generosity: regular chances for (multi-)line clears and star rate', () => {
  // On boards from real play that have near-complete lines, how often does a tray offer a clear?
  const boards = sampleBoards(300, 3000).filter((b) => filledCount(b) >= 20);
  const rng = createRng(55);
  let offers = 0, multi = 0, pieces = 0, stars = 0;
  for (const board of boards) {
    const tray = dealTray(board, rng, { score: 0, nextUid: 1 });
    let best = 0;
    for (const p of tray) {
      pieces++;
      if (p.star >= 0) stars++;
      for (let r = 0; r <= 8 - p.rows; r++) {
        for (let c = 0; c <= 8 - p.cols; c++) {
          const ok = p.cells.every(([dr, dc]) => board.cells[(r + dr) * 8 + c + dc] === 0);
          if (!ok) continue;
          const filled = new Set(p.cells.map(([dr, dc]) => (r + dr) * 8 + c + dc));
          let lines = 0;
          for (let i = 0; i < 8; i++) {
            let row = true, col = true;
            for (let j = 0; j < 8; j++) {
              if (!board.cells[i * 8 + j] && !filled.has(i * 8 + j)) row = false;
              if (!board.cells[j * 8 + i] && !filled.has(j * 8 + i)) col = false;
            }
            lines += row + col;
          }
          best = Math.max(best, lines);
        }
      }
    }
    if (best >= 1) offers++;
    if (best >= 2) multi++;
  }
  const n = boards.length;
  assert.ok(n > 100);
  if (process.env.CORE_DEBUG) console.log({ n, offers, multi, rate: stars / pieces });
  assert.ok(offers / n > 0.5, `a clear is on offer often (${offers}/${n})`);
  assert.ok(multi / n > 0.1, `multi-line clears on offer regularly (${multi}/${n})`);
  const rate = stars / pieces;
  assert.ok(Math.abs(rate - STAR_CHANCE) < 0.06, `star rate ${rate}`);
});

test('dealTray is fast, early and late in a game', () => {
  const boards = sampleBoards(300, 4000);
  for (const turn of [0, 300, 1500]) {
    const rng = createRng(1);
    const t0 = performance.now();
    let worst = 0;
    for (const board of boards) {
      const t = performance.now();
      dealTray(board, rng, { turn, nextUid: 1 });
      worst = Math.max(worst, performance.now() - t);
    }
    const avg = (performance.now() - t0) / boards.length;
    assert.ok(avg < 2, `turn ${turn}: average ${avg.toFixed(3)} ms`);
    assert.ok(worst < 50, `turn ${turn}: worst ${worst.toFixed(2)} ms`);
  }
});
