// Pitch helpers. Everything Brickle plays lives on one C major pentatonic scale, so any sounds that
// overlap (a clear figure, a combo flourish, stars, the music) are consonant with each other.

export const ROOT_MIDI = 60; // C4; scale index 0
export const PENTATONIC = [0, 2, 4, 7, 9]; // C D E G A

/** Scale index of the clear figure's top note at combo 1 (index 7 = E5). */
export const CLEAR_TOP_BASE = 7;
/**
 * How many combo levels still raise the pitch. Combo 1 → +0 … combo 8 → +7 (top note A6, 1760 Hz).
 * Past the cap the pitch holds and the reward grows in texture instead (see `clearPlan`).
 */
export const COMBO_PITCH_CAP = 7;
/** Clear figure length: 2 + lines notes, clamped. */
export const CLEAR_MIN_NOTES = 3;
export const CLEAR_MAX_NOTES = 7;

export function midiToHz(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/** MIDI note for a (possibly negative) index on the pentatonic scale. */
export function scaleMidi(index, root = ROOT_MIDI, scale = PENTATONIC) {
  const n = scale.length;
  const i = Math.round(index);
  const oct = Math.floor(i / n);
  const deg = ((i % n) + n) % n;
  return root + 12 * oct + scale[deg];
}

export function scaleHz(index) {
  return midiToHz(scaleMidi(index));
}

function toInt(v, fallback) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? n : fallback;
}

/** Combo multiplier (>= 1) → number of scale steps the reward is raised (0..COMBO_PITCH_CAP). */
export function comboStep(combo) {
  const c = Math.max(1, toInt(combo, 1));
  return Math.min(c - 1, COMBO_PITCH_CAP);
}

/** How many combo levels beyond the pitch cap (0 while still climbing). */
export function comboOverflow(combo) {
  const c = Math.max(1, toInt(combo, 1));
  return Math.max(0, c - 1 - COMBO_PITCH_CAP);
}

export function clearNoteCount(lines) {
  const l = Math.max(1, toInt(lines, 1));
  return Math.min(CLEAR_MAX_NOTES, Math.max(CLEAR_MIN_NOTES, 2 + l));
}

/**
 * Scale indices of the rising clear figure. The top note is set by the combo; more lines add notes
 * below it, so a bigger clear is a longer run that lands on the same combo-defined pitch.
 * @returns {number[]} ascending scale indices
 */
export function clearFigure(lines, combo) {
  const n = clearNoteCount(lines);
  const top = CLEAR_TOP_BASE + comboStep(combo);
  const out = [];
  for (let i = 0; i < n; i++) out.push(top - (n - 1) + i);
  return out;
}

/** Random pitch ratio within ±cents. */
export function vary(random, cents) {
  return Math.pow(2, ((random() * 2 - 1) * cents) / 1200);
}
