// Randomised soak: thousands of legal (and some illegal) actions, checking invariants throughout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  Game, findClears, fitsAnywhere, previewPlacement, SHAPE_BY_ID, HUE_COUNT, MAX_STARS, TRAY_SIZE, SWAP_COST,
  HINT_COST, BOARD_SIZE,
} from '../../js/core/index.js';
import { allMoves, createRng } from './helpers.mjs';

const PLACE_ORDER = /^placed( cleared( stars)?( allClear)?| comboLost)? score( trayRefilled)?( stuck| gameOver)?$/;

function checkPiece(p) {
  const s = SHAPE_BY_ID[p.shapeId];
  assert.ok(s, `known shape ${p.shapeId}`);
  assert.deepEqual(p.cells, s.cells.map((c) => [...c]));
  assert.equal(p.rows, s.rows);
  assert.equal(p.cols, s.cols);
  assert.ok(p.hue >= 1 && p.hue <= HUE_COUNT);
  assert.ok(p.star >= -1 && p.star < p.cells.length);
}

function checkState(g, state) {
  const s = g.state;
  assert.equal(s, state, 'state identity');
  const cl = findClears(s.board);
  assert.equal(cl.rows.length + cl.cols.length, 0, 'no full line remains');
  assert.equal(s.board.cells.length, BOARD_SIZE * BOARD_SIZE);
  for (let i = 0; i < s.board.cells.length; i++) {
    if (s.board.stars[i]) assert.ok(s.board.cells[i] > 0, 'stars only on filled cells');
  }
  assert.equal(s.tray.length, TRAY_SIZE);
  for (const p of s.tray) if (p) checkPiece(p);
  assert.ok(s.stars >= 0 && s.stars <= MAX_STARS);
  assert.ok(s.combo >= 0 && s.sinceClear >= 0);
  assert.equal(s.stats.placed, s.turn);
  if (s.status === 'playing') {
    assert.ok(s.tray.some(Boolean), 'tray never empty while playing');
    const anyFits = s.tray.some((p) => p && fitsAnywhere(s.board, p));
    assert.equal(s.stuck, !anyFits, 'stuck exactly when nothing fits');
    if (s.stuck) assert.ok(s.stars >= SWAP_COST, 'stuck only when a Swap is affordable');
  } else {
    assert.equal(s.stuck, false);
    assert.ok(!s.tray.some((p) => p && fitsAnywhere(s.board, p)), 'over only when nothing fits');
  }
}

function play(policy, games, seed) {
  const rng = createRng(seed);
  let moves = 0;
  let longest = 0;
  for (let k = 0; k < games; k++) {
    const g = new Game({ seed: seed * 1000 + k, mode: k % 2 ? 'daily' : 'classic' });
    const state = g.state;
    let lastEvents = null;
    let scoreSum = 0;
    g.subscribe((ev, st) => {
      lastEvents = ev;
      assert.equal(st, state);
      for (const e of ev) if (e.type === 'score') scoreSum += e.delta;
    });
    const uids = new Set(state.tray.map((p) => p.uid));
    let maxUid = Math.max(...uids);
    checkState(g, state);
    while (state.status === 'playing') {
      const prevBoard = state.board;
      const prevBoardJson = JSON.stringify(prevBoard);
      const prevTray = state.tray;
      const prevTrayJson = JSON.stringify(prevTray);
      const prevScore = state.score;

      // Sprinkle in illegal actions: they must change nothing.
      if (rng.next() < 0.1) {
        const before = JSON.stringify(g.serialize());
        const ev = rng.next() < 0.5 ? g.place(rng.int(5) - 1, rng.int(10) - 1, rng.int(10) - 1) : g.swap(rng.int(5) - 1);
        if (ev[0].type === 'invalid') {
          assert.equal(ev.length, 1);
          assert.equal(JSON.stringify(g.serialize()), before);
          assert.equal(state.board, prevBoard);
          assert.equal(lastEvents, ev);
          continue;
        }
        // a random action happened to be legal; fall through to the checks below
      } else if (state.stuck) {
        const idx = rng.pick([0, 1, 2].filter((i) => state.tray[i]));
        const ev = g.swap(idx);
        assert.deepEqual(ev.map((e) => e.type), ['swap']);
        assert.equal(ev[0].oldPiece, prevTray[idx]);
        assert.ok(fitsAnywhere(state.board, ev[0].newPiece));
      } else if (state.stars >= HINT_COST && rng.next() < 0.03) {
        const ev = g.hint();
        assert.deepEqual(ev, [{ type: 'hint', stars: state.stars }]);
      } else {
        const options = allMoves(state);
        assert.ok(options.length > 0);
        let move = rng.pick(options);
        if (policy === 'clearer' && rng.next() < 0.8) {
          let best = -1;
          for (const m of options) {
            const pv = previewPlacement(state.board, state.tray[m[0]], m[1], m[2]);
            const l = pv.clears.rows.length + pv.clears.cols.length;
            if (l > best || (l === best && rng.next() < 0.3)) { best = l; move = m; }
          }
        }
        const pv = g.preview(...move);
        assert.equal(pv.valid, true);
        const ev = g.place(...move);
        moves++;
        const typesStr = ev.map((e) => e.type).join(' ');
        assert.match(typesStr, PLACE_ORDER);
        assert.equal(lastEvents, ev);
        assert.notEqual(state.board, prevBoard, 'new board object after a placement');
        assert.notEqual(state.tray, prevTray);
        const cleared = ev.find((e) => e.type === 'cleared');
        assert.deepEqual(cleared ? [cleared.rows, cleared.cols] : [[], []], [pv.clears.rows, pv.clears.cols], 'preview predicted the clears');
        if (cleared) {
          assert.equal(new Set(cleared.cells.map((c) => c.row * 8 + c.col)).size, cleared.cells.length);
          assert.equal(cleared.cells.length, 8 * cleared.lines - cleared.rows.length * cleared.cols.length);
          assert.equal(cleared.combo, state.combo);
        }
        const sc = ev.find((e) => e.type === 'score');
        assert.equal(sc.score, state.score);
        assert.equal(sc.delta, state.score - prevScore);
        const parts = ev.filter((e) => 'points' in e).reduce((a, e) => a + e.points, 0);
        assert.equal(sc.delta, parts, 'delta = placed + cleared + allClear points');
        const refill = ev.find((e) => e.type === 'trayRefilled');
        if (refill) {
          for (const p of refill.tray) {
            assert.ok(!uids.has(p.uid), 'fresh uid');
            assert.equal(p.uid, maxUid + 1);
            maxUid = p.uid;
            uids.add(p.uid);
          }
        }
      }
      // old objects untouched; score monotonic
      assert.equal(JSON.stringify(prevBoard), prevBoardJson);
      assert.equal(JSON.stringify(prevTray), prevTrayJson);
      assert.ok(state.score >= prevScore, 'score never decreases');
      for (const p of state.tray) {
        if (p && !uids.has(p.uid)) { assert.ok(p.uid > maxUid); maxUid = p.uid; uids.add(p.uid); }
      }
      checkState(g, state);

      // Occasionally round-trip through JSON and make sure nothing is lost.
      if (rng.next() < 0.05) {
        const data = JSON.parse(JSON.stringify(g.serialize()));
        assert.deepEqual(Game.deserialize(data).serialize(), data);
      }
      if (state.turn > 3000) break; // safety net
    }
    if (state.status === 'over') {
      assert.equal(lastEvents.at(-1).type, 'gameOver');
      assert.equal(lastEvents.at(-1).stats, state.stats);
    }
    assert.equal(state.score, scoreSum);
    longest = Math.max(longest, state.turn);
  }
  return { moves, longest };
}

test('soak: random policy, thousands of moves', () => {
  const { moves } = play('random', 250, 17);
  if (process.env.CORE_DEBUG) console.log({ moves });
  assert.ok(moves > 3000, `moves ${moves}`);
});

test('soak: line-hungry policy reaches long games and high difficulty', () => {
  const { moves, longest } = play('clearer', 40, 23);
  if (process.env.CORE_DEBUG) console.log({ moves, longest });
  assert.ok(moves > 3000, `moves ${moves}`);
  assert.ok(longest > 100, `longest ${longest}`);
});
