// Data-driven sound design. Pure: no Web Audio here, so it can be unit-tested in Node.
//
// A sound is a list of notes. Each note names a PRESET (a voice recipe) plus pitch/gain/timing
// overrides. `synth.js` turns notes into Web Audio nodes. Tune sounds by editing the tables below.

import {
  scaleMidi, midiToHz, clearFigure, clearNoteCount, comboStep, comboOverflow, vary, CLEAR_TOP_BASE, COMBO_PITCH_CAP,
} from './pitch.js';

/** Highest partial frequency we ever synthesise — phone speakers and kids' ears both prefer soft. */
export const PARTIAL_CEILING_HZ = 5000;

/**
 * Voice recipes.
 * - mallet: summed sine partials, each with its own exponential decay ([ratio, gain, decayMul]).
 * - pluck:  triangle/saw through a lowpass whose cutoff falls (soft string/pluck).
 * - pop:    one oscillator with a fast pitch glide into the note (bend > 1 drops, < 1 rises).
 * - noise:  band-passed noise burst (wooden/rubbery tap transients).
 * - sweep:  band-passed noise whose band glides (whoosh).
 * - pad:    two detuned soft oscillators, slow attack and release (music only).
 * Times in seconds; `decay` is the time to fall ~80 dB, so audible length is roughly half.
 */
export const PRESETS = {
  mallet: { voice: 'mallet', attack: 0.004, decay: 0.42, cutoff: 4200,
    partials: [[1, 1, 1], [3.99, 0.16, 0.2], [2, 0.1, 0.45]] },
  bell: { voice: 'mallet', attack: 0.003, decay: 0.6, cutoff: 4800,
    partials: [[1, 1, 1], [2.76, 0.1, 0.3], [2, 0.08, 0.6]] },
  tine: { voice: 'mallet', attack: 0.008, decay: 1.2, cutoff: 3000,
    partials: [[1, 1, 1], [3, 0.05, 0.25], [2, 0.06, 0.5]] },
  woodTick: { voice: 'mallet', attack: 0.002, decay: 0.07, cutoff: 4000,
    partials: [[1, 1, 1], [2.3, 0.25, 0.6]] },
  pluck: { voice: 'pluck', wave: 'triangle', attack: 0.003, decay: 0.32, cutoffFrom: 3200, cutoffTo: 700, q: 0.8 },
  softPluck: { voice: 'pluck', wave: 'triangle', attack: 0.006, decay: 0.55, cutoffFrom: 1800, cutoffTo: 500, q: 0.5 },
  bass: { voice: 'pluck', wave: 'triangle', attack: 0.01, decay: 1.4, cutoffFrom: 900, cutoffTo: 300, q: 0.5 },
  pop: { voice: 'pop', wave: 'sine', attack: 0.002, decay: 0.09, bend: 1.8, bendTime: 0.03, cutoff: 0 },
  bubble: { voice: 'pop', wave: 'sine', attack: 0.003, decay: 0.12, bend: 0.62, bendTime: 0.05, cutoff: 0 },
  thunk: { voice: 'pop', wave: 'triangle', attack: 0.002, decay: 0.14, bend: 1.7, bendTime: 0.028, cutoff: 1600 },
  tap: { voice: 'noise', attack: 0.001, decay: 0.035, band: 1800, q: 2.2 },
  whoosh: { voice: 'sweep', attack: 0.08, decay: 0.22, from: 450, to: 2300, q: 1.4 },
  pad: { voice: 'pad', wave: 'triangle', attack: 1.6, release: 2.2, hold: 4, detune: 6, cutoff: 950 },
};

/** @typedef {{ t: number, p: keyof typeof PRESETS, hz: number, g: number,
 *              [override: string]: any }} Note  t = seconds from the sound's start */

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const S = (i) => midiToHz(scaleMidi(i)); // scale index → Hz
const M = (m) => midiToHz(m);

/**
 * Sound definitions.
 *  build(params, random) → Note[]
 *  maxDur: upper bound of the rendered length (checked by the offline render test)
 *  duck:  dip the music under it
 *  level: loudness trim (linear). The mix has no look-ahead compressor any more (it delayed every
 *         sound by 6 ms); these trims keep each sound at the loudness it had through the old one.
 *  fast:  finger-tied sounds. Pre-rendered once into AudioBuffers (see `bakeSpecs`) so a call costs
 *         one buffer source + one gain, starts at the context's current time, and cannot click even if
 *         the audio thread picks it up late. { variants, cents: playbackRate jitter, slots: how many
 *         may ring at once before the oldest is choked }.
 *  whole: pre-rendered as one buffer per `wholeKey` (deterministic sounds with few variants).
 *  group: 'move' — part of one move's reward phrase. Every sound of a move starts within a tight
 *         window of the move (see plan.js); the next rewarding move fades the previous phrase out.
 *         'moment' — deliberate end-of-game / new-best / stuck cues: never truncated, never truncate.
 */
export const SOUNDS = {
  // Picking a piece up: a small rising rubbery "bloop".
  pickup: {
    maxDur: 0.15, level: 0.71, fast: { variants: 3, cents: 45, slots: 2 },
    build: (_, r) => {
      const v = vary(r, 45);
      return [
        { t: 0, p: 'bubble', hz: 560 * v, g: 0.26, decay: 0.08 + r() * 0.02 },
        { t: 0, p: 'tap', hz: 0, g: 0.05, band: 2400 * vary(r, 120) },
      ];
    },
  },

  // Snapped to a new cell while dragging: the quietest, shortest tick.
  snap: {
    maxDur: 0.1, level: 0.67, fast: { variants: 3, cents: 60, slots: 2 },
    build: (params, r) => {
      const valid = params?.valid !== false;
      const v = vary(r, 60);
      return [
        { t: 0, p: 'tap', hz: 0, g: valid ? 0.12 : 0.08, band: (valid ? 1500 : 1000) * vary(r, 150), decay: 0.025 },
        { t: 0, p: 'woodTick', hz: (valid ? 1180 : 880) * v, g: valid ? 0.09 : 0.06, decay: 0.05 },
      ];
    },
  },

  // Piece set down: a soft rubbery thunk with a wooden knock. Bigger pieces sit a little lower.
  place: {
    maxDur: 0.28, level: 0.77, fast: { variants: 1, cents: 40, slots: 2 },
    build: (params, r) => {
      const cells = clamp(num(params?.cells, 4), 1, 9);
      const v = vary(r, 40);
      const hz = 330 * (1 + (4 - cells) * 0.035) * v;
      return [
        { t: 0, p: 'thunk', hz, g: 0.44 * (0.92 + r() * 0.16), decay: 0.12 + cells * 0.006 },
        { t: 0, p: 'tap', hz: 0, g: 0.13, band: 950 * vary(r, 100), q: 1.6, decay: 0.045 },
        { t: 0.004, p: 'woodTick', hz: hz * 2.01, g: 0.08, decay: 0.08 },
      ];
    },
  },

  // Rejected action: two soft rubbery notes stepping down. A shrug, not a buzzer.
  invalid: {
    maxDur: 0.35, level: 1.74, fast: { variants: 1, cents: 0, slots: 1 },
    build: () => [
      { t: 0, p: 'thunk', hz: S(4), g: 0.2, bend: 1.25, decay: 0.1, cutoff: 1400 },
      { t: 0.09, p: 'thunk', hz: S(3), g: 0.18, bend: 1.2, decay: 0.16, cutoff: 1200 },
    ],
  },

  // The core reward. See clearPlan().
  clear: {
    group: 'move', maxDur: 0.8, level: 1.75,
    duck: (p) => num(p?.lines, 1) >= 2 || num(p?.combo, 1) >= 3,
    build: (p, r) => clearPlan(p, r).notes,
  },

  // Combo flourish (combo >= 2): a triple bubble-up, a distinct rubbery timbre over the mallets.
  // Placed so its last bubble lands just after the clear's landing note.
  combo: {
    group: 'move', maxDur: 0.4, level: 1.98, duck: () => true, whole: true,
    build: (p) => {
      const base = 5 + comboStep(p?.combo);
      return [
        { t: 0, p: 'bubble', hz: S(base), g: 0.2, decay: 0.1 },
        { t: 0.045, p: 'bubble', hz: S(base + 2), g: 0.2, decay: 0.1 },
        { t: 0.09, p: 'bubble', hz: S(base + 4), g: 0.22, decay: 0.14 },
        { t: 0.09, p: 'softPluck', hz: S(base + 4) / 2, g: 0.1, decay: 0.28 },
      ];
    },
  },

  // Stars collected: one small bell per star (up to 4), climbing.
  star: {
    group: 'move', maxDur: 0.6, level: 1.6,
    build: (p) => {
      const n = clamp(num(p?.count, 1), 1, 4);
      const notes = [];
      for (let i = 0; i < n; i++) {
        notes.push({ t: i * 0.05, p: 'bell', hz: S(11 + i), g: 0.16, decay: 0.32 });
      }
      return notes;
    },
  },

  // Whole board cleared: an upward pluck sweep over two octaves blooming into a warm chord.
  allClear: {
    group: 'move', maxDur: 0.85, level: 1.88, duck: () => true,
    build: () => {
      const notes = [];
      for (let i = 0; i < 8; i++) notes.push({ t: i * 0.022, p: 'pluck', hz: S(5 + i), g: 0.13 + i * 0.01, decay: 0.2 });
      const at = 8 * 0.022 + 0.015;
      notes.push(
        { t: at, p: 'mallet', hz: S(5), g: 0.16, decay: 0.4 },
        { t: at, p: 'mallet', hz: S(7), g: 0.14, decay: 0.4 },
        { t: at, p: 'mallet', hz: S(8), g: 0.14, decay: 0.4 },
        { t: at + 0.02, p: 'bell', hz: S(10), g: 0.12, decay: 0.42 },
        { t: at + 0.07, p: 'bell', hz: S(12), g: 0.07, decay: 0.32 },
      );
      return notes;
    },
  },

  // Swap: a soft whoosh that lands on a pop.
  swap: {
    maxDur: 0.5, level: 1.88,
    build: () => [
      { t: 0, p: 'whoosh', hz: 0, g: 0.12 },
      { t: 0.14, p: 'bubble', hz: S(8), g: 0.16 },
      { t: 0.14, p: 'woodTick', hz: S(13), g: 0.04, decay: 0.08 },
    ],
  },

  // Hint: a quick two-bell glint.
  hint: {
    maxDur: 0.6, level: 1.59,
    build: () => [
      { t: 0, p: 'bell', hz: S(9), g: 0.11, decay: 0.4 },
      { t: 0.07, p: 'bell', hz: S(12), g: 0.09, decay: 0.45 },
    ],
  },

  // Nothing fits but a Swap is affordable: a friendly "hm?" — falling fourth, then a little glint
  // that points at the Swap button.
  stuck: {
    group: 'moment', maxDur: 0.75, level: 1.88,
    build: () => [
      { t: 0, p: 'softPluck', hz: S(6), g: 0.2, decay: 0.3 },
      { t: 0.13, p: 'softPluck', hz: S(4), g: 0.18, decay: 0.38 },
      { t: 0.28, p: 'bell', hz: S(11), g: 0.07, decay: 0.3 },
    ],
  },

  // Game over: a gentle settling phrase that resolves to a warm major chord, not a "fail" sting.
  gameOver: {
    group: 'moment', maxDur: 2.0, level: 1.89, duck: () => true,
    build: () => [
      { t: 0, p: 'softPluck', hz: S(7), g: 0.2 },
      { t: 0.17, p: 'softPluck', hz: S(6), g: 0.19 },
      { t: 0.34, p: 'softPluck', hz: S(4), g: 0.18 },
      { t: 0.52, p: 'mallet', hz: S(5), g: 0.17, decay: 1.2 },
      { t: 0.52, p: 'mallet', hz: S(2), g: 0.12, decay: 1.2 },
      { t: 0.54, p: 'softPluck', hz: S(3), g: 0.1, decay: 1.0 },
      { t: 0.54, p: 'bass', hz: M(48), g: 0.12, decay: 1.2 },
    ],
  },

  // New best score: a short "ta-da-DAA" with pluck + mallet doubling, landing on a chord.
  newBest: {
    group: 'moment', maxDur: 1.4, level: 1.89, duck: () => true,
    build: () => [
      { t: 0, p: 'pluck', hz: S(8), g: 0.16 },
      { t: 0, p: 'mallet', hz: S(8), g: 0.1, decay: 0.25 },
      { t: 0.11, p: 'pluck', hz: S(10), g: 0.16 },
      { t: 0.11, p: 'mallet', hz: S(10), g: 0.1, decay: 0.25 },
      { t: 0.24, p: 'mallet', hz: S(12), g: 0.18, decay: 0.9 },
      { t: 0.24, p: 'mallet', hz: S(10), g: 0.12, decay: 0.9 },
      { t: 0.24, p: 'pluck', hz: S(8), g: 0.1, decay: 0.6 },
      { t: 0.3, p: 'bell', hz: S(14), g: 0.06, decay: 0.6 },
    ],
  },

  // UI button: a tiny wooden tick.
  ui: {
    maxDur: 0.1, level: 0.65, fast: { variants: 2, cents: 30, slots: 2 },
    build: (_, r) => [
      { t: 0, p: 'tap', hz: 0, g: 0.1, band: 2100 * vary(r, 100), decay: 0.02 },
      { t: 0, p: 'woodTick', hz: 1320 * vary(r, 30), g: 0.08, decay: 0.045 },
    ],
  },

  // New tray dealt: three soft rising pops, one per piece.
  deal: {
    maxDur: 0.35, level: 1.88,
    build: (_, r) => [0, 1, 2].map((i) => ({
      t: i * 0.07, p: 'pop', hz: S(8 + i) * vary(r, 20), g: 0.13, bend: 1.4, decay: 0.07,
    })),
  },

  // Achievement unlocked: an ascending two-bell chime over a soft mallet. Rides on the move that
  // earned it (see plan.js ACHIEVEMENT_AFTER).
  achievement: {
    group: 'move', maxDur: 0.65, level: 2.1, duck: () => true,
    build: () => [
      { t: 0, p: 'bell', hz: S(9), g: 0.13, decay: 0.36 },
      { t: 0, p: 'mallet', hz: S(5), g: 0.08, decay: 0.3 },
      { t: 0.08, p: 'bell', hz: S(12), g: 0.13, decay: 0.42 },
      { t: 0.08, p: 'mallet', hz: S(7), g: 0.07, decay: 0.34 },
    ],
  },
};

export const SFX_NAMES = /** @type {const} */ ([
  'pickup', 'snap', 'place', 'invalid', 'clear', 'combo', 'allClear', 'star', 'swap', 'hint',
  'stuck', 'gameOver', 'newBest', 'ui', 'deal', 'achievement',
]);

/**
 * The clear figure.
 * - Rising mallet run of 2+lines notes (3..7) ending on a top note one pentatonic step higher per
 *   combo level, capped at combo 8 (A6). The first note sounds the instant the move lands; the run
 *   is quick (32–38 ms per note) so the landing arrives within ~0.2 s.
 * - The landing note rings a little longer, doubled by a pluck. More lines add a landing harmony:
 *   2+ lines a third below, 3+ an octave sparkle (or a fifth below if that would be too high),
 *   4+ a soft low root.
 * - Past the pitch cap the pitch holds; each extra combo level adds one more quick twinkle (up to 3)
 *   on top of the landing, so long combos still feel like they are growing without getting shrill.
 * - Everything has decayed ~40 dB below the move's peak by ~0.5 s after the move.
 * @returns {{ notes: Note[], land: number, top: number, lines: number, combo: number }}
 *   land = seconds from the first note to the landing note
 */
export function clearPlan(params, random = () => 0.5) {
  const lines = Math.max(1, Math.floor(num(params?.lines, 1)));
  const combo = Math.max(1, Math.floor(num(params?.combo, 1)));
  const idx = clearFigure(lines, combo);
  const n = idx.length;
  const step = clearStep(n);
  const notes = [];
  for (let i = 0; i < n; i++) {
    const last = i === n - 1;
    // Each note has a pre-rendered twin (see NOTE_FAMILIES); the engine plays that buffer, scaled
    // and pitched to this note, when it is ready — the first one sounds at the move's instant.
    const note = familyNote(last ? 'land' : 'run', idx[i], i * step, vary(random, 6));
    if (!last) note.g = 0.15 + 0.08 * (i / (n - 1));
    notes.push(note);
  }
  const top = idx[n - 1];
  const land = (n - 1) * step;
  notes.push(familyNote('landPluck', top, land));
  if (lines >= 2) notes.push(familyNote('harmony', top - 2, land));
  if (lines >= 3) {
    const sparkle = S(top + 5) <= 2700 ? S(top + 5) : S(top - 3);
    notes.push({ t: land + 0.025, p: 'bell', hz: sparkle, g: 0.07, decay: 0.36 });
  }
  if (lines >= 4) notes.push({ t: land, p: 'bass', hz: S(top - 10) / 2 >= 120 ? S(top - 10) / 2 : S(top - 10), g: 0.1, decay: 0.45 });
  const extra = Math.min(3, comboOverflow(combo));
  for (let k = 0; k < extra; k++) {
    // Alternate between the two scale notes just under the top: a twinkle, not a climb.
    notes.push({ t: land + 0.055 + k * 0.045, p: 'bell', hz: S(top - 1 - (k % 2)), g: 0.06, decay: 0.2 });
  }
  return { notes, land, top, lines, combo };
}

/**
 * Clear-figure notes that share a fixed recipe, pre-rendered once per scale index so the engine can
 * play them as buffers (cheaper, and click-free even if the audio thread picks them up late).
 * range = the scale indices the figure can ask for (top note 7..14, run notes below it).
 */
export const NOTE_FAMILIES = {
  run: { recipe: { p: 'mallet', g: 0.15, decay: 0.22 }, range: [1, 13], seconds: 0.25 },
  land: { recipe: { p: 'mallet', g: 0.24, decay: 0.48 }, range: [7, 14], seconds: 0.5 },
  landPluck: { recipe: { p: 'pluck', g: 0.08, decay: 0.3 }, range: [7, 14], seconds: 0.33 },
  harmony: { recipe: { p: 'mallet', g: 0.12, decay: 0.42 }, range: [5, 12], seconds: 0.45 },
};
export const RUN_NOTE = NOTE_FAMILIES.run.recipe;
export const noteKey = (family, idx) => `${family}:${idx}`;

/** A family note at scale index `idx` (pitch-varied by `ratio`), tagged with its pre-rendered twin. */
function familyNote(family, idx, t, ratio = 1) {
  const r = NOTE_FAMILIES[family].recipe;
  return { t, ...r, hz: S(idx) * ratio, bake: noteKey(family, idx), bakeHz: S(idx), bakeG: r.g };
}

/** Seconds between clear-run notes (long runs go a touch faster). */
export function clearStep(noteCount) {
  return noteCount >= 6 ? 0.032 : 0.038;
}

/** Seconds from a clear's first note to its landing note (pure, cheap — used by the planner). */
export function clearLanding(params) {
  const n = clearNoteCount(Math.max(1, Math.floor(num(params?.lines, 1))));
  return (n - 1) * clearStep(n);
}

/** 'move' | 'moment' | null — see SOUNDS. */
export function soundGroup(name) {
  return SOUNDS[name]?.group || null;
}

/** Finger-tied sounds that are pre-rendered and played from buffers. */
export function isFastSound(name) {
  return !!SOUNDS[name]?.fast;
}

/** Loudness trim of a sound (linear). */
export function soundLevel(name) {
  const l = SOUNDS[name]?.level;
  return Number.isFinite(l) && l > 0 ? l : 1;
}

/**
 * What to pre-render: every fast sound (per param set and variant) and every clear-run note.
 * `key` is how the player looks a buffer up (see `fastKey`, `noteKey`, `wholeKey`); `chunk` groups specs
 * rendered together in one offline context; build(random) returns the notes (gain 1, level not
 * applied — the player applies `soundLevel` / the note's own gain at play time).
 * Variants differ in the noise grain and by a few cents; playbackRate adds the per-play jitter.
 * @returns {{ key: string, chunk: string, seconds: number, build: (random: () => number) => Note[] }[]}
 */
export function bakeSpecs() {
  const out = [];
  for (const name of SFX_NAMES) {
    const def = SOUNDS[name];
    if (!def.fast) continue;
    for (const params of fastParamSets(name)) {
      for (let v = 0; v < def.fast.variants; v++) {
        out.push({ key: fastKey(name, params), chunk: name, seconds: def.maxDur, build: (r) => def.build(params, r) });
      }
    }
  }
  for (const [family, f] of Object.entries(NOTE_FAMILIES)) {
    for (let i = f.range[0]; i <= f.range[1]; i++) {
      out.push({ key: noteKey(family, i), chunk: family, seconds: f.seconds, build: () => [{ t: 0, ...f.recipe, hz: S(i) }] });
    }
  }
  // The combo flourish depends only on the combo step, so it is baked whole (one buffer per step).
  for (let step = 1; step <= COMBO_PITCH_CAP; step++) {
    out.push({ key: wholeKey('combo', { combo: step + 1 }), chunk: 'combo', seconds: SOUNDS.combo.maxDur,
      build: () => SOUNDS.combo.build({ combo: step + 1 }) });
  }
  return out;
}

function fastParamSets(name) {
  if (name === 'snap') return [{ valid: true }, { valid: false }];
  if (name === 'place') return [1, 2, 3, 4, 5, 6, 7, 8, 9].map((cells) => ({ cells }));
  return [{}];
}

/** Key of a whole-sound buffer (sounds with `whole: true`), or null. */
export function wholeKey(name, params) {
  if (name === 'combo') return `combo:${comboStep(params?.combo)}`;
  return null;
}

/** Buffer lookup key for a fast sound + its params (only the params that change the sound). */
export function fastKey(name, params) {
  if (name === 'snap') return params?.valid === false ? 'snap:x' : 'snap';
  if (name === 'place') return `place:${clamp(Math.round(num(params?.cells, 4)), 1, 9)}`;
  return name;
}

export function soundDucks(name, params) {
  const def = SOUNDS[name];
  return !!(def?.duck && def.duck(params || {}));
}

/** Build the note list for a sound (pure; random defaults to a fixed midpoint for determinism). */
export function buildNotes(name, params, random = () => 0.5) {
  const def = SOUNDS[name];
  if (!def) return [];
  return def.build(params || {}, random);
}

export { CLEAR_TOP_BASE, COMBO_PITCH_CAP };
