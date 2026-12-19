import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHaptics, hapticFor, strongestHaptic, HAPTICS, patternLength } from '../../js/audio/haptics.js';

function rig() {
  let t = 1000;
  const calls = [];
  const h = createHaptics({ vibrate: (p) => { calls.push({ t, p }); return true; }, now: () => t });
  return { h, calls, at: (ms) => { t = ms; }, step: (ms) => { t += ms; } };
}

test('sound → haptic mapping', () => {
  assert.equal(hapticFor('snap'), 'tick');
  assert.equal(hapticFor('pickup'), 'tick');
  assert.equal(hapticFor('place'), 'place');
  assert.equal(hapticFor('clear', { lines: 1 }), 'clear1');
  assert.equal(hapticFor('clear', { lines: 2 }), 'clear2');
  assert.equal(hapticFor('clear', { lines: 3 }), 'clear3');
  assert.equal(hapticFor('clear', { lines: 7 }), 'clear4');
  assert.equal(hapticFor('clear', {}), 'clear1');
  assert.equal(hapticFor('allClear'), 'allClear');
  assert.equal(hapticFor('gameOver'), 'gameOver');
  assert.equal(hapticFor('combo'), null);
  assert.equal(hapticFor('nope'), null);
});

test('clear patterns get stronger with lines; allClear and gameOver are distinct', () => {
  const lens = ['clear1', 'clear2', 'clear3', 'clear4'].map((k) => patternLength(HAPTICS[k].pattern));
  for (let i = 1; i < lens.length; i++) assert.ok(lens[i] > lens[i - 1]);
  const prios = ['clear1', 'clear2', 'clear3', 'clear4'].map((k) => HAPTICS[k].priority);
  for (let i = 1; i < prios.length; i++) assert.ok(prios[i] > prios[i - 1]);
  assert.notDeepEqual(HAPTICS.allClear.pattern, HAPTICS.gameOver.pattern);
  assert.ok(HAPTICS.tick.pattern[0] <= 10, 'snap tick is light');
  assert.equal(strongestHaptic(['tick', null, 'clear2', 'place']), 'clear2');
  assert.equal(strongestHaptic([null, undefined]), null);
});

test('rapid snaps are rate-limited (no continuous buzz)', () => {
  const { h, calls, step } = rig();
  for (let i = 0; i < 100; i++) { h.fire('tick', true); step(10); } // 1 second of snaps every 10 ms
  assert.ok(calls.length <= 18, `${calls.length} ticks in 1 s`);
  assert.ok(calls.length >= 12, 'distinct ticks keep coming during a fast drag');
  for (let i = 1; i < calls.length; i++) assert.ok(calls[i].t - calls[i - 1].t >= HAPTICS.tick.gap);
});

test('a clear overrides a tick; ticks do not cut into a running clear pattern', () => {
  const { h, calls, step } = rig();
  assert.ok(h.fire('tick', true));
  step(5);
  assert.ok(h.fire('clear3', true));
  step(100); // clear3 lasts 182 ms
  assert.ok(!h.fire('tick', true));
  assert.ok(!h.fire('place', true));
  assert.ok(!h.fire('clear1', true), 'weaker pattern does not interrupt');
  assert.ok(h.fire('allClear', true), 'stronger pattern does');
  step(400);
  assert.ok(h.fire('tick', true));
  assert.equal(calls.length, 4);
});

test('disabled, missing or throwing vibrate are silent no-ops', () => {
  const { h, calls } = rig();
  assert.equal(h.fire('clear1', false), false);
  assert.equal(calls.length, 0);
  const none = createHaptics({ vibrate: null, now: () => 0 });
  assert.equal(none.fire('clear1', true), false);
  const boom = createHaptics({ vibrate: () => { throw new Error('nope'); }, now: () => 0 });
  assert.equal(boom.fire('clear1', true), false);
  const refused = createHaptics({ vibrate: () => false, now: () => 0 });
  assert.equal(refused.fire('clear1', true), false);
  assert.equal(h.fire('unknown', true), false);
  assert.equal(h.fire(null, true), false);
});

test('patterns passed to vibrate are copies', () => {
  const { h, calls } = rig();
  h.fire('allClear', true);
  calls[0].p[0] = 9999;
  assert.notEqual(HAPTICS.allClear.pattern[0], 9999);
});

test('drag → drop: the place haptic is never swallowed by the last snap tick', () => {
  const { h, calls, step } = rig();
  assert.ok(h.fire('tick', true));
  step(3); // the drop lands 3 ms after the last snap
  assert.ok(h.fire('place', true), 'firmer place pulse fires at once');
  step(2);
  assert.ok(h.fire('clear2', true), 'a clear in the same instant upgrades it');
  assert.deepEqual(calls.map((c) => c.p.length), [1, 1, 3]);
});

test('a fast drag across the board yields evenly spaced distinct ticks', () => {
  const { h, calls, step } = rig();
  for (let i = 0; i < 30; i++) { h.fire('tick', true); step(31); } // ~32 snaps/s
  const gaps = calls.slice(1).map((c, i) => c.t - calls[i].t);
  assert.ok(gaps.every((g) => g >= HAPTICS.tick.gap && g <= HAPTICS.tick.gap + 31), JSON.stringify(gaps));
  assert.ok(HAPTICS.tick.pattern[0] < HAPTICS.tick.gap / 4, 'pulse is short relative to the gap: distinct, not a rumble');
});
