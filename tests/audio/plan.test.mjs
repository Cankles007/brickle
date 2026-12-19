import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  planEvents, placeInMove, layerGain, COMBO_LEAD, STAR_AFTER, ALLCLEAR_AFTER, ACHIEVEMENT_AFTER, DEAL_OFFSET,
  MOVE_JOIN_WINDOW, GAME_OVER_OFFSET,
} from '../../js/audio/plan.js';
import { clearLanding, SOUNDS } from '../../js/audio/sounds.js';

const placed = (n = 4) => ({ type: 'placed', trayIndex: 0, piece: {}, row: 0, col: 0,
  cells: Array.from({ length: n }, (_, i) => [0, i]), points: n });
const cleared = (lines, combo) => ({ type: 'cleared', rows: [0], cols: [], lines, cells: [], points: 10, combo });
const names = (plan) => plan.sounds.map((s) => s.name);
const at = (plan, name) => plan.sounds.find((s) => s.name === name).at;

test('plain placement: thunk at the instant + light haptic, no reward phrase', () => {
  const p = planEvents([placed(3), { type: 'score', score: 3, delta: 3 }]);
  assert.deepEqual(names(p), ['place']);
  assert.deepEqual(p.sounds[0].params, { cells: 3 });
  assert.equal(p.sounds[0].at, 0);
  assert.equal(p.haptic, 'place');
  assert.equal(p.move, false);
});

test('first clear: place and clear both start at the move instant (no offset, no queue)', () => {
  const p = planEvents([placed(), cleared(1, 1), { type: 'score', score: 20, delta: 14 }]);
  assert.deepEqual(names(p), ['place', 'clear']);
  assert.deepEqual(p.sounds[1].params, { lines: 1, combo: 1 });
  assert.equal(at(p, 'place'), 0);
  assert.equal(at(p, 'clear'), 0);
  assert.equal(p.haptic, 'clear1');
  assert.equal(p.move, true);
  assert.equal(p.land, clearLanding({ lines: 1 }));
  assert.equal(p.gain, 1);
});

test('combo clear: the combo flourish crowns the landing; lines fall back to rows+cols', () => {
  const ev = { type: 'cleared', rows: [1, 2], cols: [5], cells: [], points: 90, combo: 3 };
  const p = planEvents([placed(), ev]);
  assert.deepEqual(names(p), ['place', 'clear', 'combo']);
  assert.deepEqual(p.sounds[1].params, { lines: 3, combo: 3 });
  assert.deepEqual(p.sounds[2].params, { combo: 3 });
  assert.equal(at(p, 'combo'), clearLanding({ lines: 3 }) - COMBO_LEAD);
  assert.equal(p.haptic, 'clear3');
  assert.equal(p.gain, layerGain(2));
});

test('full burst: every flourish layers within a tight window of the move', () => {
  const p = planEvents([
    placed(5), cleared(4, 5),
    { type: 'stars', collected: 3, gained: 2, total: 9, cells: [] },
    { type: 'allClear', points: 300 }, { type: 'score', score: 900, delta: 800 },
    { type: 'trayRefilled', tray: [] },
  ]);
  assert.deepEqual(names(p), ['place', 'clear', 'combo', 'star', 'allClear', 'deal']);
  assert.deepEqual(p.sounds[3].params, { count: 3, gained: 2 });
  const land = clearLanding({ lines: 4 });
  assert.equal(at(p, 'star'), land + STAR_AFTER);
  assert.equal(at(p, 'allClear'), land + ALLCLEAR_AFTER);
  assert.equal(at(p, 'deal'), DEAL_OFFSET);
  for (const s of p.sounds) assert.ok(s.at <= 0.25, `${s.name} starts ${s.at} s after the move`);
  assert.equal(p.haptic, 'allClear');
  assert.equal(p.gain, layerGain(4));
  assert.ok(layerGain(4) < layerGain(2) && layerGain(2) < layerGain(1));
});

test('groups: rewards are one phrase; finger sounds and the deal are not; end moments are separate', () => {
  const p = planEvents([placed(), cleared(2, 2), { type: 'stars', collected: 1, gained: 1, total: 1, cells: [] },
    { type: 'trayRefilled', tray: [] }]);
  const g = Object.fromEntries(p.sounds.map((s) => [s.name, s.group]));
  assert.deepEqual(g, { place: null, clear: 'move', combo: 'move', star: 'move', deal: null });
  const over = planEvents([placed(), { type: 'gameOver', score: 5, stats: {} }]);
  assert.equal(over.sounds.find((s) => s.name === 'gameOver').group, 'moment');
  assert.equal(at(over, 'gameOver'), GAME_OVER_OFFSET);
  assert.equal(over.move, false, 'a game-over batch does not cut the previous phrase');
  for (const n of ['gameOver', 'newBest', 'stuck']) assert.equal(SOUNDS[n].group, 'moment', n);
});

test('clear landing arrives quickly for every size of clear', () => {
  for (let lines = 1; lines <= 8; lines++) {
    const land = clearLanding({ lines });
    assert.ok(land > 0 && land <= 0.2, `lines ${lines}: landing at ${land}`);
  }
});

test('stand-alone flourishes join the move that just landed, else start their own phrase', () => {
  const cur = { t0: 10, land: 0.1, open: true };
  assert.deepEqual(placeInMove(cur, 10, 'achievement'), { join: true, at: 10 + 0.1 + ACHIEVEMENT_AFTER });
  // Late in the window: never scheduled in the past.
  const late = placeInMove(cur, 10 + MOVE_JOIN_WINDOW, 'achievement');
  assert.equal(late.join, true);
  assert.ok(late.at >= 10 + MOVE_JOIN_WINDOW);
  assert.deepEqual(placeInMove(cur, 10 + MOVE_JOIN_WINDOW + 0.01, 'achievement'), { join: false, at: 10 + MOVE_JOIN_WINDOW + 0.01 });
  assert.deepEqual(placeInMove({ ...cur, open: false }, 10, 'star'), { join: false, at: 10 });
  assert.deepEqual(placeInMove(null, 3, 'star'), { join: false, at: 3 });
  assert.deepEqual(placeInMove(cur, 10, 'clear'), { join: false, at: 10 }, 'a clear always starts a new phrase');
});

test('rapid moves: planning is stateless, so ten moves plan ten identical immediate starts', () => {
  for (let i = 1; i <= 10; i++) {
    const p = planEvents([placed(3), cleared(1 + (i % 3), i)]);
    assert.equal(at(p, 'place'), 0);
    assert.equal(at(p, 'clear'), 0);
    assert.ok(Math.max(...p.sounds.map((s) => s.at)) <= 0.25);
  }
});

test('other events', () => {
  assert.deepEqual(names(planEvents([{ type: 'invalid', action: 'swap', reason: 'stars' }])), ['invalid']);
  assert.equal(planEvents([{ type: 'invalid', action: 'swap', reason: 'x' }]).haptic, 'soft');
  assert.equal(at(planEvents([{ type: 'invalid' }]), 'invalid'), 0);
  assert.deepEqual(names(planEvents([{ type: 'swap', trayIndex: 1, oldPiece: {}, newPiece: {}, stars: 3 }])), ['swap']);
  assert.deepEqual(names(planEvents([{ type: 'hint', stars: 2 }])), ['hint']);
  const stuck = planEvents([placed(), { type: 'score', score: 1, delta: 1 }, { type: 'trayRefilled', tray: [] }, { type: 'stuck' }]);
  assert.deepEqual(names(stuck), ['place', 'deal', 'stuck']);
  assert.ok(at(stuck, 'stuck') > at(stuck, 'deal'), 'stuck follows the deal');
  assert.equal(stuck.haptic, 'stuck');
  const over = planEvents([placed(), { type: 'comboLost', previous: 4 }, { type: 'score', score: 5, delta: 1 },
    { type: 'gameOver', score: 5, stats: {} }]);
  assert.deepEqual(names(over), ['place', 'gameOver'], 'comboLost is silent');
  assert.equal(over.haptic, 'gameOver');
  // stars capped at MAX_STARS: collected but none gained still sparkles
  assert.deepEqual(names(planEvents([{ type: 'stars', collected: 1, gained: 0, total: 9, cells: [] }])), ['star']);
  assert.deepEqual(names(planEvents([{ type: 'stars', collected: 0, gained: 0, total: 9, cells: [] }])), []);
});

test('garbage input is ignored', () => {
  for (const bad of [null, undefined, 42, 'x', {}, [null, 1, 'a', { type: 7 }, { nope: true }]]) {
    const p = planEvents(bad);
    assert.deepEqual(p.sounds, []);
    assert.equal(p.haptic, null);
    assert.equal(p.move, false);
  }
});
