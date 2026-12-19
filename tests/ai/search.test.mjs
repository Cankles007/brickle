// bestMove / rankMoves: hand-built positions with an obvious right answer, plus properties.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Game, createRng, canPlace, validPlacements, findClears, SHAPES } from '../../js/core/index.js';
import { bestMove, rankMoves, traySolvable } from '../../tools/ai/index.js';
import { stateOf, linesOf, boardAfter, boardFrom, piece } from './helpers.mjs';

const at = (m) => m && { trayIndex: m.trayIndex, row: m.row, col: m.col };

test('takes the line clear', () => {
  const s = stateOf([
    '........', '........', '........', '........', '........', '........', '........', '#####...',
  ], ['i3h', null, null]);
  const m = bestMove(s);
  assert.deepEqual(at(m), { trayIndex: 0, row: 7, col: 5 });
  assert.equal(linesOf(s, m), 1);
});

test('takes the double over the single', () => {
  // o2 at (6,0) completes rows 6 and 7; at (0,6) it completes only column 7.
  const s = stateOf([
    '........',
    '........',
    '.......#',
    '.......#',
    '.......#',
    '.......#',
    '..######',
    '..######',
  ], [null, 'o2', null]);
  const m = bestMove(s);
  assert.deepEqual(at(m), { trayIndex: 1, row: 6, col: 0 });
  assert.equal(linesOf(s, m), 2);
});

test('looks ahead through clears and picks the right order', () => {
  // The 3×3 only fits once i3h clears row 5. i3h in the bottom-left would clear row 6 instead
  // and kill the 3×3's only room.
  const art = [
    '###.####',
    '######.#',
    '####.###',
    '#.######',
    '####.###',
    '#####...',
    '...#####',
    '...#####',
  ];
  const s = stateOf(art, ['o3', 'i3h', null]);
  assert.equal(validPlacements(s.board, s.tray[0]).length, 0, 'precondition: o3 does not fit yet');
  assert.deepEqual(at(bestMove(s)), { trayIndex: 1, row: 5, col: 5 });
});

// Positions found by searching random boards for cases where the one-ply greedy choice strands
// the second piece. The preconditions assert that the trap is real.
const STRAND_CASES = [
  {
    tray: ['tlt', 'tup'],
    art: ['#..####.', '.#..#...', '#####...', '#####.##', '####..#.', '##.#.#.#', '#.#..###', '.##.#..#'],
  },
  {
    tray: ['trt', 'c2br'],
    art: ['##..##..', '.####.##', '.....#..', '##.#.#.#', '####.##.', '.#######', '..###..#', '..###.#.'],
  },
  {
    tray: ['i3h', 'tdn'],
    art: ['#.#..##.', '#.##...#', '.###.#..', '...###.#', '##.##...', '.#.#..##', '##....##', '#####...'],
  },
];

for (const [k, c] of STRAND_CASES.entries()) {
  test(`does not strand the second piece (case ${k + 1})`, () => {
    const s = stateOf(c.art, [...c.tray, null]);
    const rest = (m) => s.tray.filter((p, i) => p && i !== m.trayIndex);
    const after = (m) => boardAfter(s.board, s.tray[m.trayIndex], m.row, m.col);
    assert.equal(traySolvable(s.board, s.tray), true, 'precondition: the tray can be fully placed');
    const greedy = bestMove(s, { lookahead: false });
    assert.equal(traySolvable(after(greedy), rest(greedy)), false, 'precondition: greedy falls into the trap');
    const m = bestMove(s);
    assert.equal(traySolvable(after(m), rest(m)), true, `move ${JSON.stringify(at(m))} strands a piece`);
  });
}

test('keeps the combo alive when the window is about to close', () => {
  // Without a combo the tidiest spot does not clear; with combo 3 and one placement left in the
  // window, the search takes the clear.
  const art = ['#.######', '#.....##', '.##.#.#.', '##....##', '###.#..#', '#####.##', '.##..###', '##.##..#'];
  const calm = stateOf(art, ['i3v', null, null]);
  const plain = bestMove(calm);
  assert.equal(linesOf(calm, plain), 0, 'precondition: without a combo the search does not clear');
  const hot = stateOf(art, ['i3v', null, null], { combo: 3, sinceClear: 2 });
  const m = bestMove(hot);
  assert.ok(linesOf(hot, m) > 0, 'with the combo about to end the search clears a line');
});

test('null when nothing fits, the tray is empty or the game is over', () => {
  const checker = [];
  for (let r = 0; r < 8; r++) checker.push(r % 2 ? '#.#.#.#.' : '.#.#.#.#');
  assert.equal(bestMove(stateOf(checker, ['o3', 'i5h', 'o2'])), null);
  assert.deepEqual(rankMoves(stateOf(checker, ['o3', 'i5h', 'o2'])), []);
  assert.equal(bestMove(stateOf(checker, [null, null, null])), null);
  const open = stateOf(['........', '........', '........', '........', '........', '........', '........', '........'], ['dot', null, null]);
  assert.notEqual(bestMove(open), null);
  assert.equal(bestMove({ ...open, status: 'over' }), null);
  assert.equal(bestMove(null), null);
  // a single piece that only fits in one spot
  assert.deepEqual(at(bestMove(stateOf(checker, [null, null, 'dot']))), { trayIndex: 2, row: 0, col: 0 });
});

function randomStates(count, seed) {
  // States from real games (random play) plus random boards with random trays and combos.
  const out = [];
  const rng = createRng(seed);
  const ids = SHAPES.map((s) => s.id);
  while (out.length < count) {
    if (out.length % 2) {
      const g = new Game({ seed: rng.int(1e9) });
      for (let t = 0; t < 40 && g.state.status === 'playing'; t++) {
        const s = g.state;
        out.push(structuredClone(s));
        const moves = [];
        s.tray.forEach((p, i) => p && validPlacements(s.board, p).forEach(([r, c]) => moves.push([i, r, c])));
        const [i, r, c] = moves[rng.int(moves.length)];
        g.place(i, r, c);
      }
    } else {
      const art = [];
      const fill = rng.next() * 0.8;
      for (let r = 0; r < 8; r++) {
        let row = '';
        for (let c = 0; c < 8; c++) row += rng.next() < fill ? '#' : '.';
        art.push(row);
      }
      const b = boardFrom(art);
      const f = findClears(b);
      if (f.rows.length || f.cols.length) continue;
      const tray = [0, 1, 2].map(() => (rng.next() < 0.2 ? null : piece(ids[rng.int(ids.length)])));
      out.push(stateOf(b, tray, { combo: rng.int(4), sinceClear: rng.int(3) }));
    }
  }
  return out.slice(0, count);
}

test('every ranked move is legal, all legal moves are ranked, best first (thousands of states)', () => {
  let withMoves = 0;
  for (const s of randomStates(3000, 11)) {
    const moves = rankMoves(s);
    const legal = new Set();
    s.tray.forEach((p, i) => p && validPlacements(s.board, p).forEach(([r, c]) => legal.add(`${i},${r},${c}`)));
    const seen = new Set();
    for (const m of moves) {
      assert.ok(canPlace(s.board, s.tray[m.trayIndex], m.row, m.col), 'legal');
      assert.ok(Number.isFinite(m.value));
      seen.add(`${m.trayIndex},${m.row},${m.col}`);
    }
    assert.equal(seen.size, moves.length, 'no duplicates');
    assert.equal(seen.size, legal.size, 'every legal move is ranked');
    for (let i = 1; i < moves.length; i++) assert.ok(moves[i - 1].value >= moves[i].value, 'sorted');
    const best = bestMove(s);
    if (moves.length) {
      withMoves++;
      assert.deepEqual(best, moves[0]);
      assert.deepEqual(Object.keys(best).sort(), ['col', 'row', 'trayIndex', 'value']);
    } else assert.equal(best, null);
  }
  assert.ok(withMoves > 2500);
});

test('deterministic: same state, same answer, regardless of calls in between', () => {
  const states = randomStates(300, 12);
  const first = states.map((s) => rankMoves(s));
  const again = states.slice().reverse().map((s) => rankMoves(s)).reverse();
  assert.deepEqual(again, first);
  for (const s of states.slice(0, 50)) assert.deepEqual(bestMove(structuredClone(s)), bestMove(s));
});

test('does not mutate the state', () => {
  for (const s of randomStates(100, 13)) {
    const copy = structuredClone(s);
    rankMoves(s);
    assert.deepEqual(s, copy);
  }
});

test('rarely strands a piece when the whole tray can be placed', () => {
  let solvable = 0;
  let stranded = 0;
  for (const s of randomStates(1500, 14)) {
    const pieces = s.tray.filter(Boolean);
    if (pieces.length < 2 || traySolvable(s.board, s.tray) !== true) continue;
    solvable++;
    const m = bestMove(s);
    const rest = s.tray.filter((p, i) => p && i !== m.trayIndex);
    if (traySolvable(boardAfter(s.board, s.tray[m.trayIndex], m.row, m.col), rest) !== true) stranded++;
  }
  assert.ok(solvable > 400, `enough solvable cases (${solvable})`);
  if (process.env.AI_VERBOSE) console.log(`stranded ${stranded}/${solvable}`);
  assert.ok(stranded / solvable < 0.01, `stranded ${stranded}/${solvable}`);
});

test('pruned search matches the exhaustive search almost always', () => {
  let same = 0;
  let n = 0;
  let worstGap = 0;
  for (const s of randomStates(300, 15)) {
    const fast = bestMove(s);
    if (!fast) continue;
    const full = rankMoves(s, { exhaustive: true });
    n++;
    const fastInFull = full.find((m) => m.trayIndex === fast.trayIndex && m.row === fast.row && m.col === fast.col);
    if (fastInFull.value === full[0].value) same++;
    worstGap = Math.max(worstGap, full[0].value - fastInFull.value);
  }
  if (process.env.AI_VERBOSE) console.log(`optimal in ${same}/${n} (worst gap ${worstGap})`);
  assert.ok(same / n > 0.9, `optimal in ${same}/${n} (worst gap ${worstGap})`);
});
