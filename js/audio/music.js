// Original, calm generative music. The generator is pure (bar in → notes out) and testable in
// Node; the player schedules bars onto the engine's music bus with a look-ahead timer.
//
// Shape: slow (68 BPM) 4/4 bars on C major pentatonic. A soft pad changes chord every two bars
// following a gentle random walk over I, vi, IV, ii. Every 8 bars the texture changes between
// a sparse music-box melody, a quiet plucked arpeggio, and a near-silent "breath" with only the
// pad, so an hour of it keeps shifting without ever building tension. Melodies reuse their own
// previous two-bar motif now and then, which makes the random walk sound composed.

import { scaleMidi, midiToHz } from './pitch.js';

export const BPM = 68;
export const BEAT = 60 / BPM;
export const BAR = 4 * BEAT;
const EIGHTH = BEAT / 2;

/** Chord: pad voicing (MIDI), bass (MIDI), chord tones as pentatonic degrees (0=C 1=D 2=E 3=G 4=A). */
export const CHORDS = {
  I: { pad: [60, 64, 67, 74], bass: 48, tones: [0, 2, 3] },
  vi: { pad: [57, 60, 64, 67], bass: 45, tones: [4, 0, 2] },
  IV: { pad: [57, 60, 65, 74], bass: 53, tones: [4, 0, 1] },
  ii: { pad: [57, 62, 65, 72], bass: 50, tones: [1, 4, 0] },
};

const NEXT = {
  I: [['vi', 3], ['IV', 3], ['ii', 2]],
  vi: [['IV', 3], ['ii', 2], ['I', 1]],
  IV: [['I', 3], ['ii', 1], ['vi', 2]],
  ii: [['IV', 1], ['I', 3], ['vi', 1]],
};

const TEXTURES = [['melody', 4], ['arp', 2], ['breath', 1]];

/** Rhythms on an 8th-note grid (0..7). Mostly sparse; the empty one gives the melody room. */
const RHYTHMS = [
  [0, 3, 6], [0, 4], [0, 2, 4], [2, 4, 7], [0, 6], [0, 3, 4, 6], [4], [], [0, 2, 3, 6],
];

const MEL_LO = 5; // C5
const MEL_HI = 11; // D6

/** Pad, bass, tine and arp levels (before the music bus). */
export const MUSIC_GAINS = { pad: 0.032, bass: 0.07, tine: 0.085, arp: 0.045 };

function weighted(random, pairs) {
  let total = 0;
  for (const [, w] of pairs) total += w;
  let x = random() * total;
  for (const [v, w] of pairs) {
    x -= w;
    if (x < 0) return v;
  }
  return pairs[pairs.length - 1][0];
}

const deg = (i) => ((i % 5) + 5) % 5;

/** Nearest scale index (within MEL range) whose degree is a chord tone. */
function snapToChord(idx, tones) {
  for (let d = 0; d <= 3; d++) {
    for (const s of [idx - d, idx + d]) {
      if (s >= MEL_LO && s <= MEL_HI && tones.includes(deg(s))) return s;
    }
  }
  return idx;
}

/**
 * @param {() => number} random
 * @returns {{ nextBar(): { index: number, chord: string, texture: string, length: number,
 *            notes: import('./sounds.js').Note[] } }}
 */
export function createMusicGen(random = Math.random) {
  let bar = 0;
  let chord = 'I';
  let texture = 'melody';
  let mel = 7;
  let motif = null; // [{ e, step }] from the previous two-bar phrase
  let phrase = [];

  function human(t) {
    return Math.max(0, t + (random() - 0.5) * 0.016);
  }

  function nextBar() {
    const notes = [];
    if (bar % 8 === 0 && bar > 0) {
      const options = TEXTURES.filter(([t]) => t !== texture || t === 'melody');
      texture = weighted(random, options);
    }
    if (bar % 2 === 0) {
      if (bar > 0) chord = weighted(random, NEXT[chord]);
      const c = CHORDS[chord];
      const hold = 2 * BAR - 1.6 + 0.4; // overlap into the next chord's attack
      for (const m of c.pad) notes.push({ t: 0, p: 'pad', hz: midiToHz(m), g: MUSIC_GAINS.pad, hold });
      if (texture !== 'breath') notes.push({ t: human(0), p: 'bass', hz: midiToHz(c.bass), g: MUSIC_GAINS.bass });
    }
    const c = CHORDS[chord];

    if (texture === 'melody') {
      const second = bar % 2 === 1;
      let plan;
      if (second && motif && random() < 0.45) {
        plan = motif; // answer the last phrase with the same contour
      } else {
        const rhythm = RHYTHMS[Math.floor(random() * RHYTHMS.length)];
        plan = rhythm.map((e) => ({ e, step: weighted(random, [[-2, 1], [-1, 3], [0, 1], [1, 3], [2, 1]]) }));
      }
      for (const { e, step } of plan) {
        mel = Math.max(MEL_LO, Math.min(MEL_HI, mel + step));
        if (e === 0 || e === 4) mel = snapToChord(mel, c.tones);
        const vel = 0.8 + random() * 0.3;
        notes.push({ t: human(e * EIGHTH), p: 'tine', hz: midiToHz(scaleMidi(mel)), g: MUSIC_GAINS.tine * vel });
      }
      phrase.push(...plan);
      if (second) {
        motif = phrase.length ? phrase.slice(0, 6) : motif;
        phrase = [];
      }
    } else if (texture === 'arp') {
      // Chord tones inside C5..A5 rolling up and down on 8ths; a few are skipped so it breathes.
      const pool = [];
      for (let i = 5; i <= 9; i++) if (c.tones.includes(deg(i))) pool.push(i);
      const order = [...pool, ...pool.slice(1, -1).reverse()];
      for (let e = 0; e < 8; e++) {
        if (e > 0 && random() < 0.25) continue;
        const idx = order[(e + bar) % order.length];
        notes.push({ t: human(e * EIGHTH), p: 'softPluck', hz: midiToHz(scaleMidi(idx)), g: MUSIC_GAINS.arp * (e % 4 === 0 ? 1.15 : 0.85) });
      }
    } else if (random() < 0.5) {
      // breath: a single high tine now and then
      const idx = snapToChord(8 + Math.floor(random() * 3), c.tones);
      notes.push({ t: human(BEAT * (1 + Math.floor(random() * 2))), p: 'tine', hz: midiToHz(scaleMidi(idx)), g: MUSIC_GAINS.tine * 0.7 });
    }

    const out = { index: bar, chord, texture, length: BAR, notes };
    bar++;
    return out;
  }

  return { nextBar };
}

export const LOOKAHEAD = 1.5; // seconds of music scheduled ahead
const TICK_MS = 250;

/**
 * @param {ReturnType<import('./synth.js').createEngine>} engine
 * @param {{ random: () => number, setTimeout: Function, clearTimeout: Function }} deps
 */
export function createMusicPlayer(engine, deps) {
  const ctx = engine.ctx;
  const gen = createMusicGen(deps.random);
  let nextBarAt = 0;
  let timer = null;
  let killTimer = null;
  let playing = false;

  function schedule() {
    timer = null;
    if (!playing) return;
    try {
      const now = ctx.currentTime;
      if (nextBarAt < now + 0.05) nextBarAt = now + 0.1;
      while (nextBarAt < now + LOOKAHEAD) {
        const bar = gen.nextBar();
        engine.playNotes(bar.notes, nextBarAt, { bus: engine.musicBus, cls: 0 });
        nextBarAt += bar.length;
      }
    } catch { /* never let the music loop throw */ }
    timer = deps.setTimeout(schedule, TICK_MS);
  }

  return {
    /** Fade in (or keep playing). */
    start() {
      if (killTimer) {
        deps.clearTimeout(killTimer);
        killTimer = null;
      }
      if (!playing) engine.fadeMusic(true, 0.9);
      playing = true;
      if (!timer) schedule(); // also restarts the loop after pause()
    },
    /** Fade out, then release the already-scheduled music voices. */
    stop() {
      if (!playing && !timer) return;
      playing = false;
      if (timer) deps.clearTimeout(timer);
      timer = null;
      engine.fadeMusic(false, 0.35);
      if (killTimer) deps.clearTimeout(killTimer);
      killTimer = deps.setTimeout(() => {
        killTimer = null;
        if (!playing) {
          engine.stopClass(0);
          nextBarAt = 0;
        }
      }, 1800);
    },
    /** Stop scheduling while the context is suspended (keeps position). */
    pause() {
      if (timer) deps.clearTimeout(timer);
      timer = null;
    },
    /** Continue scheduling after pause() if still playing. */
    unpause() {
      if (playing && !timer) schedule();
    },
    isPlaying: () => playing,
  };
}
