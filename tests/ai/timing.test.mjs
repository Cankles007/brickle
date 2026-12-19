// Timing budget: bestMove must stay well under 30 ms on a phone. Node on a desktop is roughly
// 4–6× faster than a mid-range phone, so typical calls must stay under 3 ms here (measured: ~0.5 ms
// median, ~2 ms worst; Chromium at 6× CPU throttle: ~4 ms median, ~10 ms worst, ~20 ms for the
// very first, un-JITted call). The max bounds are loose so a GC pause or a busy CI box does not
// make the test flaky; the medians are what catch a real regression.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBoard, createRng, SHAPES } from '../../js/core/index.js';
import { bestMove, analyze } from '../../js/ai/index.js';
import { stateOf } from './helpers.mjs';

function time(fn, reps) {
  const t = [];
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now();
    fn();
    t.push(performance.now() - t0);
  }
  t.sort((a, b) => a - b);
  return { median: t[t.length >> 1], max: t[t.length - 1] };
}

test('worst-case trays (many small pieces on an open board) stay inside the budget', () => {
  const empty = createBoard();
  for (let i = 0; i < 20; i++) bestMove(stateOf(empty, ['dot', 'i2h', 'c2tl'])); // warm up the JIT
  const cases = [['dot', 'dot', 'dot'], ['dot', 'i2h', 'i2v'], ['c2tl', 'c2br', 'dot'], ['i3h', 'i3v', 'o2']];
  for (const tray of cases) {
    const s = stateOf(empty, tray);
    const { median, max } = time(() => bestMove(s), 30);
    assert.ok(analyze(s).nodes < 12000, 'search size is budgeted');
    assert.ok(median < 3 && max < 15, `${tray}: median ${median.toFixed(2)} ms, max ${max.toFixed(2)} ms`);
  }
});

test('random positions: p99 and worst call inside the budget', () => {
  const rng = createRng(21);
  const ids = SHAPES.filter((s) => s.cells.length <= 4).map((s) => s.id);
  const times = [];
  for (let k = 0; k < 600; k++) {
    const b = createBoard();
    const fill = rng.next() * 0.5;
    for (let i = 0; i < 64; i++) if (rng.next() < fill) b.cells[i] = 1;
    const s = stateOf(b, [0, 1, 2].map(() => ids[rng.int(ids.length)]));
    const t0 = performance.now();
    bestMove(s);
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const p99 = times[Math.floor(times.length * 0.99)];
  const max = times[times.length - 1];
  // Limits leave headroom for a loaded machine (the suite runs test files in parallel); a real
  // regression in the search shows up as an order of magnitude, not a few milliseconds.
  assert.ok(p99 < 10 && max < 30, `p99 ${p99.toFixed(2)} ms, max ${max.toFixed(2)} ms`);
});
