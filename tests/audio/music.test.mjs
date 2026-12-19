import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMusicGen, CHORDS, BAR, MUSIC_GAINS } from '../../js/audio/music.js';
import { PRESETS } from '../../js/audio/sounds.js';
import { seeded } from './fake-audio.mjs';

const pc = (hz) => ((Math.round(69 + 12 * Math.log2(hz / 440)) % 12) + 12) % 12;

test('generator is deterministic for a seed', () => {
  const a = createMusicGen(seeded(9));
  const b = createMusicGen(seeded(9));
  for (let i = 0; i < 50; i++) assert.deepEqual(a.nextBar(), b.nextBar());
});

test('an hour+ of music: valid notes, chord changes on even bars, every texture, gentle levels', () => {
  const gen = createMusicGen(seeded(4));
  const bars = Math.ceil(3700 / BAR); // > 1 hour
  const textures = new Map();
  const chords = new Map();
  const melodyPcs = new Set();
  let prevChord = null;
  let maxNotes = 0;
  let silentRun = 0;
  let maxSilentRun = 0;
  for (let i = 0; i < bars; i++) {
    const bar = gen.nextBar();
    assert.equal(bar.index, i);
    assert.equal(bar.length, BAR);
    textures.set(bar.texture, (textures.get(bar.texture) || 0) + 1);
    chords.set(bar.chord, (chords.get(bar.chord) || 0) + 1);
    if (i % 2 === 1) assert.equal(bar.chord, prevChord, 'chords last two bars');
    prevChord = bar.chord;
    maxNotes = Math.max(maxNotes, bar.notes.length);
    const voiced = bar.notes.filter((n) => n.p !== 'pad');
    silentRun = voiced.length ? 0 : silentRun + 1;
    maxSilentRun = Math.max(maxSilentRun, silentRun);
    for (const n of bar.notes) {
      assert.ok(PRESETS[n.p], n.p);
      assert.ok(n.t >= 0 && n.t < BAR, `note at ${n.t}`);
      assert.ok(n.hz >= 100 && n.hz <= 1250, `music note ${n.hz} Hz out of the soft range`);
      assert.ok(n.g > 0 && n.g <= 0.1, `music gain ${n.g}`);
      if (n.p === 'tine') {
        melodyPcs.add(pc(n.hz));
        assert.ok([0, 2, 4, 7, 9].includes(pc(n.hz)), 'melody stays pentatonic');
      }
      if (n.p === 'pad') assert.ok(CHORDS[bar.chord].pad.some((m) => pc(n.hz) === m % 12));
    }
  }
  assert.ok(maxNotes <= 13, `busiest bar has ${maxNotes} notes`);
  for (const t of ['melody', 'arp', 'breath']) assert.ok(textures.get(t) > 0, `texture ${t} used`);
  for (const c of Object.keys(CHORDS)) assert.ok(chords.get(c) > bars / 12, `chord ${c} used enough`);
  assert.equal(melodyPcs.size, 5, 'melody uses the whole scale');
  assert.ok(maxSilentRun <= 8, 'never long stretches of only pad');
  assert.ok(Object.values(MUSIC_GAINS).every((g) => g < 0.1));
});

test('melody phrases vary: many distinct bars over an hour', () => {
  const gen = createMusicGen(seeded(21));
  const seen = new Set();
  let melodyBars = 0;
  for (let i = 0; i < 1100; i++) {
    const bar = gen.nextBar();
    const tines = bar.notes.filter((n) => n.p === 'tine');
    if (bar.texture !== 'melody' || tines.length < 2) continue;
    melodyBars++;
    seen.add(tines.map((n) => `${Math.round(n.t / (BAR / 8))}:${pc(n.hz)}`).join(' '));
  }
  assert.ok(seen.size > melodyBars * 0.3, `${seen.size} distinct of ${melodyBars}`);
});
