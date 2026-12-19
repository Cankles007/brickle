import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SOUNDS, SFX_NAMES, PRESETS, buildNotes, PARTIAL_CEILING_HZ, soundDucks, soundGroup, isFastSound, bakeSpecs, fastKey,
  wholeKey, clearPlan, NOTE_FAMILIES, soundLevel,
} from '../../js/audio/sounds.js';
import { seeded } from './fake-audio.mjs';

const CONTRACT = ['pickup', 'snap', 'place', 'invalid', 'clear', 'combo', 'allClear', 'star', 'swap', 'hint',
  'stuck', 'gameOver', 'newBest', 'ui', 'deal', 'achievement'];

test('every contract SfxName has a definition, and nothing extra', () => {
  assert.deepEqual([...SFX_NAMES].sort(), [...CONTRACT].sort());
  assert.deepEqual(Object.keys(SOUNDS).sort(), [...CONTRACT].sort());
});

const PARAMS = [{}, { lines: 1, combo: 1 }, { lines: 4, combo: 9 }, { count: 4 }, { cells: 1 }, { cells: 9 },
  { valid: false }, { lines: 'x', combo: null, count: -2, cells: NaN }];

test('every sound builds sane notes for any params', () => {
  for (const name of CONTRACT) {
    for (const p of PARAMS) {
      const notes = buildNotes(name, p, seeded(3));
      assert.ok(notes.length > 0, name);
      for (const n of notes) {
        const preset = PRESETS[n.p];
        assert.ok(preset, `${name}: unknown preset ${n.p}`);
        assert.ok(Number.isFinite(n.t) && n.t >= 0 && n.t < 1.5, `${name}: t ${n.t}`);
        assert.ok(n.g > 0 && n.g <= 0.5, `${name}: gain ${n.g}`);
        if (preset.voice !== 'noise' && preset.voice !== 'sweep') {
          assert.ok(n.hz >= 100 && n.hz <= PARTIAL_CEILING_HZ, `${name}: hz ${n.hz}`);
        }
      }
      assert.ok(SOUNDS[name].maxDur > 0 && SOUNDS[name].maxDur <= 2, name);
    }
  }
});

test('frequent sounds vary slightly between plays (pitch within ±60 cents)', () => {
  for (const name of ['pickup', 'snap', 'place']) {
    const r = seeded(11);
    const pitches = new Set();
    const ref = buildNotes(name, {}, () => 0.5).find((n) => n.hz > 0).hz;
    for (let i = 0; i < 20; i++) {
      const hz = buildNotes(name, {}, r).find((n) => n.hz > 0).hz;
      pitches.add(hz.toFixed(2));
      const cents = 1200 * Math.log2(hz / ref);
      assert.ok(Math.abs(cents) <= 60, `${name} drifted ${cents.toFixed(1)} cents`);
    }
    assert.ok(pitches.size >= 15, `${name} should not repeat identically`);
  }
});

test('bigger pieces land a little lower', () => {
  const hz = (cells) => buildNotes('place', { cells }, () => 0.5)[0].hz;
  assert.ok(hz(1) > hz(4) && hz(4) > hz(9));
});

test('rewards form move phrases; finger-tied sounds are pre-rendered; end moments stand alone', () => {
  for (const n of ['clear', 'combo', 'star', 'allClear', 'achievement']) assert.equal(soundGroup(n), 'move', n);
  for (const n of ['gameOver', 'newBest', 'stuck']) assert.equal(soundGroup(n), 'moment', n);
  for (const n of ['pickup', 'snap', 'place', 'ui', 'deal', 'invalid', 'swap', 'hint']) assert.equal(soundGroup(n), null, n);
  for (const n of ['pickup', 'snap', 'place', 'invalid', 'ui']) assert.ok(isFastSound(n), n);
  for (const n of ['clear', 'deal', 'swap', 'gameOver']) assert.ok(!isFastSound(n), n);
  for (const n of CONTRACT) assert.ok(soundLevel(n) > 0 && soundLevel(n) <= 2.5, n);
});

test('every buffer the player can ask for is pre-rendered', () => {
  const keys = new Set(bakeSpecs().map((s) => s.key));
  for (const p of [{}, { valid: false }, { valid: true }, { cells: 1 }, { cells: 9 }, { cells: 99 }, { cells: 'x' }]) {
    for (const n of ['pickup', 'snap', 'place', 'invalid', 'ui']) assert.ok(keys.has(fastKey(n, p)), `${n} ${JSON.stringify(p)}`);
  }
  for (let lines = 1; lines <= 8; lines++) {
    for (let combo = 1; combo <= 20; combo++) {
      for (const note of clearPlan({ lines, combo }).notes) {
        if (note.bake) assert.ok(keys.has(note.bake), `clear ${lines}/${combo}: ${note.bake}`);
      }
    }
  }
  for (let combo = 2; combo <= 20; combo++) assert.ok(keys.has(wholeKey('combo', { combo })), `combo ${combo}`);
  for (const s of bakeSpecs()) {
    assert.ok(s.seconds > 0 && s.seconds <= 0.6, s.key);
    assert.ok(s.build(() => 0.5).length > 0, s.key);
  }
});

test('pre-rendered clear notes are the same recipe as the live ones (pitch within ±6 cents)', () => {
  for (const note of clearPlan({ lines: 4, combo: 6 }, () => 0.9).notes) {
    if (!note.bake) continue;
    const family = NOTE_FAMILIES[note.bake.split(':')[0]];
    assert.equal(note.p, family.recipe.p);
    assert.equal(note.decay, family.recipe.decay);
    assert.equal(note.bakeG, family.recipe.g);
    assert.ok(Math.abs(1200 * Math.log2(note.hz / note.bakeHz)) <= 6.01);
  }
});

test('big sounds duck the music; a single-line first clear does not', () => {
  assert.ok(soundDucks('allClear'));
  assert.ok(soundDucks('clear', { lines: 2, combo: 1 }));
  assert.ok(!soundDucks('clear', { lines: 1, combo: 1 }));
  assert.ok(!soundDucks('snap'));
});
