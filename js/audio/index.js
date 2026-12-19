// Public API of the audio module. Main uses createAudio; the rest is exported for tests/dev tools.
export { createAudio, DEFAULT_SETTINGS, PENDING_MS } from './audio.js';
export { SFX_NAMES, SOUNDS, PRESETS, buildNotes, clearPlan, clearLanding, bakeSpecs, soundLevel, soundGroup } from './sounds.js';
export { planEvents, placeInMove, MOVE_FADE } from './plan.js';
export { HAPTICS, hapticFor, createHaptics } from './haptics.js';
export { createEngine, volumeToGain, bakeFastBuffers, snapGain } from './synth.js';
export { createMusicGen } from './music.js';
export { clearFigure, comboStep, comboOverflow, scaleMidi, midiToHz, COMBO_PITCH_CAP } from './pitch.js';
