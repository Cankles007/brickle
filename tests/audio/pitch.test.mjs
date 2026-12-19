import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  comboStep, comboOverflow, clearFigure, clearNoteCount, scaleMidi, midiToHz, PENTATONIC,
  COMBO_PITCH_CAP, CLEAR_TOP_BASE,
} from '../../js/audio/pitch.js';
import { clearPlan, PARTIAL_CEILING_HZ } from '../../js/audio/sounds.js';

const inPentatonic = (midi) => PENTATONIC.includes(((midi - 60) % 12 + 12) % 12);

test('scaleMidi walks C major pentatonic, also below index 0', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((i) => scaleMidi(i)), [60, 62, 64, 67, 69, 72]);
  assert.equal(scaleMidi(-1), 57);
  assert.equal(scaleMidi(-5), 48);
  assert.equal(Math.round(midiToHz(69)), 440);
});

test('combo raises the clear one pentatonic step per level, then holds at the cap', () => {
  let prevTop = -Infinity;
  for (let c = 1; c <= COMBO_PITCH_CAP + 1; c++) {
    const fig = clearFigure(1, c);
    const top = fig[fig.length - 1];
    assert.equal(top, CLEAR_TOP_BASE + c - 1);
    assert.ok(top > prevTop);
    prevTop = top;
  }
  for (const c of [COMBO_PITCH_CAP + 2, 20, 500]) {
    assert.equal(comboStep(c), COMBO_PITCH_CAP);
    assert.equal(clearFigure(1, c).at(-1), prevTop, `combo ${c} must not climb past the cap`);
  }
  assert.equal(comboOverflow(COMBO_PITCH_CAP + 1), 0);
  assert.equal(comboOverflow(COMBO_PITCH_CAP + 3), 2);
});

test('bad combo values are treated as combo 1', () => {
  for (const c of [0, -3, undefined, null, NaN, 'x']) assert.equal(comboStep(c), 0);
});

test('figure length grows with lines (3..7 notes) and stays a rising scale run', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 10].map(clearNoteCount), [3, 4, 5, 6, 7, 7, 7]);
  for (let lines = 1; lines <= 8; lines++) {
    const fig = clearFigure(lines, 3);
    for (let i = 1; i < fig.length; i++) assert.equal(fig[i], fig[i - 1] + 1);
    assert.equal(fig.at(-1), CLEAR_TOP_BASE + 2, 'more lines extend downward, top stays combo-defined');
  }
});

test('clear plan is never shrill and stays on the scale for any lines/combo', () => {
  for (let lines = 1; lines <= 10; lines++) {
    for (let combo = 1; combo <= 40; combo++) {
      const { notes } = clearPlan({ lines, combo });
      for (const n of notes) {
        assert.ok(n.hz < 2700, `lines ${lines} combo ${combo}: ${n.hz.toFixed(0)} Hz too high`);
        assert.ok(n.hz >= 120, `too low: ${n.hz}`);
        assert.ok(n.hz <= PARTIAL_CEILING_HZ);
        const midi = 69 + 12 * Math.log2(n.hz / 440);
        // bass note may sit an octave down; everything is still a pentatonic pitch class
        assert.ok(inPentatonic(Math.round(midi)), `off-scale ${midi}`);
        assert.ok(Math.abs(midi - Math.round(midi)) < 0.1, 'within ±10 cents of the scale');
      }
    }
  }
  // The top of the figure at the cap is A6 (1760 Hz).
  assert.equal(Math.round(midiToHz(scaleMidi(clearFigure(1, 99).at(-1)))), 1760);
});

test('past the cap the clear grows in texture (twinkles), up to 3 extra notes', () => {
  const base = clearPlan({ lines: 1, combo: COMBO_PITCH_CAP + 1 }).notes.length;
  assert.equal(clearPlan({ lines: 1, combo: COMBO_PITCH_CAP + 2 }).notes.length, base + 1);
  assert.equal(clearPlan({ lines: 1, combo: COMBO_PITCH_CAP + 4 }).notes.length, base + 3);
  assert.equal(clearPlan({ lines: 1, combo: COMBO_PITCH_CAP + 30 }).notes.length, base + 3);
});

test('more lines add landing harmony', () => {
  const counts = [1, 2, 3, 4].map((l) => clearPlan({ lines: l, combo: 1 }).notes.length);
  // notes = run (2+lines) + pluck + harmony layers
  assert.deepEqual(counts, [4, 6, 8, 10]);
});
