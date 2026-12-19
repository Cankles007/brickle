// createAudio — the public audio + haptics facade (see docs/ARCHITECTURE.md "Audio").
//
// Everything degrades to a silent no-op: no Web Audio, a constructor that throws, a context the
// browser keeps suspended, no navigator.vibrate. Nothing here throws or logs.
//
// Latency rules (second pass):
//  - Every sound is scheduled in the same task as the call, at ctx.currentTime (+ its planned
//    offset inside a move). No timers, no promises, no queue, no padding.
//  - The haptic is issued first, before any audio work.
//  - Finger-tied sounds play from buffers pre-rendered at load (offline, no gesture needed).
//  - A sound requested while the context is starting/resuming is scheduled into it behind a gate:
//    if the context is running within PENDING_MS it plays (from the context's first samples); if not,
//    the gate is dropped, so it can never play late.

import { SOUNDS, soundGroup } from './sounds.js';
import { planEvents, placeInMove } from './plan.js';
import { createHaptics, hapticFor } from './haptics.js';
import { createEngine, bakeFastBuffers } from './synth.js';
import { createMusicPlayer } from './music.js';

/** How long a sound requested while the context starts may wait before it is dropped instead.
 *  WebKit took 60–67 ms from the gesture to "running" in testing; real devices may differ. */
export const PENDING_MS = 100;
/** Pre-rendering starts this long after createAudio (or when the browser is idle), off the boot path. */
const BAKE_DELAY_MS = 120;
/** Pre-rendering happens before any AudioContext exists (no gesture needed), so at a fixed rate. */
const BAKE_RATE = 48000;

/** @typedef {'pickup'|'snap'|'place'|'invalid'|'clear'|'combo'|'allClear'|'star'|'swap'|'hint'
 *  |'stuck'|'gameOver'|'newBest'|'ui'|'deal'|'achievement'} SfxName */

export const DEFAULT_SETTINGS = Object.freeze({ sfx: true, music: false, haptics: true, volume: 0.8 });

// Gestures that may (depending on the engine) carry the user activation needed to start audio.
// A touch pointerdown does not on every engine; its pointerup/touchend/click does.
const GESTURES = ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown', 'mousedown'];

/**
 * Optional dependency injection (tests, offline rendering). Every field defaults to the browser.
 * @typedef {{
 *   AudioContext?: any,                 // constructor, or null to force "no Web Audio"
 *   OfflineAudioContext?: any,          // for pre-rendering finger-tied sounds (null: synthesise live)
 *   idle?: (fn: () => void) => void,    // run a low-priority chunk of work
 *   vibrate?: ((pattern: number[]) => boolean) | null,
 *   now?: () => number,                 // ms clock for haptic rate limiting
 *   random?: () => number,
 *   setTimeout?: Function, clearTimeout?: Function,
 *   target?: { addEventListener: Function, removeEventListener: Function } | null,
 *   hasUserActivation?: () => boolean,  // may a context be created outside unlock()?
 * }} AudioDeps
 */

function defaultDeps() {
  const g = typeof globalThis !== 'undefined' ? globalThis : {};
  const nav = g.navigator;
  let AC = null;
  let Offline = null;
  try {
    AC = g.AudioContext || g.webkitAudioContext || null;
    Offline = g.OfflineAudioContext || g.webkitOfflineAudioContext || null;
  } catch { AC = null; Offline = null; }
  let vibrate = null;
  try {
    if (nav && typeof nav.vibrate === 'function') {
      vibrate = (p) => {
        // Chrome logs a warning for vibrate() before the first tap; stay quiet instead.
        const ua = nav.userActivation;
        if (ua && !ua.hasBeenActive) return false;
        return nav.vibrate(p);
      };
    }
  } catch { vibrate = null; }
  return {
    AudioContext: AC,
    OfflineAudioContext: Offline,
    idle: typeof g.requestIdleCallback === 'function'
      ? (fn) => g.requestIdleCallback(() => fn(), { timeout: 150 })
      : (fn) => g.setTimeout(fn, 16),
    vibrate,
    now: () => (g.performance && typeof g.performance.now === 'function' ? g.performance.now() : Date.now()),
    random: Math.random,
    setTimeout: (fn, ms) => g.setTimeout(fn, ms),
    clearTimeout: (id) => g.clearTimeout(id),
    target: typeof g.addEventListener === 'function' ? g : null,
    hasUserActivation: () => {
      try {
        return !!nav?.userActivation?.hasBeenActive;
      } catch { return false; }
    },
  };
}

/**
 * @param {{ getSettings?: () => any, deps?: AudioDeps }} [opts]
 */
export function createAudio({ getSettings, deps } = {}) {
  const d = { ...defaultDeps(), ...(deps || {}) };
  const haptics = createHaptics({ vibrate: d.vibrate, now: d.now });

  let ctx = null;
  let engine = null;
  let music = null;
  let failed = false;
  let unlocked = false;
  let userSuspended = false;
  let musicWanted = false;
  let gestureArmed = false;
  let resumePending = false;
  let resumeAt = 0;
  let applied = { volume: NaN, sfx: null };
  // Start-up gate (see header).
  let gate = null;
  let gateTimer = null;
  let gateDropped = 0;
  // Pre-rendered fast buffers.
  let baked = null;
  let bakedRate = 0;
  let baking = false;

  // Settings are read on every call (they can change at any time) into one reused object.
  const cur = { sfx: true, music: false, haptics: true, volume: DEFAULT_SETTINGS.volume };
  function settings() {
    let s = null;
    try {
      s = typeof getSettings === 'function' ? getSettings() : null;
    } catch { s = null; }
    const ok = s && typeof s === 'object';
    cur.sfx = ok && s.sfx !== undefined ? !!s.sfx : DEFAULT_SETTINGS.sfx;
    cur.music = ok && s.music !== undefined ? !!s.music : DEFAULT_SETTINGS.music;
    cur.haptics = ok && s.haptics !== undefined ? !!s.haptics : DEFAULT_SETTINGS.haptics;
    const v = ok ? Number(s.volume) : NaN;
    cur.volume = Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : DEFAULT_SETTINGS.volume;
    return cur;
  }

  // ---- pre-rendering ---------------------------------------------------------------------------

  function bake(rate) {
    if (baking || !d.OfflineAudioContext || failed) return;
    baking = true;
    const schedule = (fn) => {
      try { (d.idle || ((f) => d.setTimeout(f, 16)))(fn); } catch { fn(); }
    };
    let p;
    try {
      p = bakeFastBuffers(d.OfflineAudioContext, rate, { schedule });
    } catch {
      baking = false;
      return;
    }
    p.then((map) => {
      baking = false;
      if (!map || !map.size) return;
      baked = map;
      bakedRate = rate;
      if (engine) engine.setFastBuffers(map);
      // If the device runs at another rate the buffer sources resample on the fly; the content is
      // all below 5 kHz, so that is transparent and not worth a second render during play.
    }, () => { baking = false; });
  }

  if (d.AudioContext && d.OfflineAudioContext) {
    try { d.setTimeout(() => bake(ctx?.sampleRate || BAKE_RATE), BAKE_DELAY_MS); } catch { /* ignore */ }
  }

  /** Create the context lazily. Only when allowed (a gesture happened) to avoid autoplay warnings. */
  function ensure(allowCreate) {
    if (ctx || failed || !allowCreate || !d.AudioContext) return ctx;
    try {
      try {
        ctx = new d.AudioContext({ latencyHint: 'interactive' });
      } catch {
        ctx = new d.AudioContext();
      }
      engine = createEngine(ctx, { random: d.random, volume: settings().volume, now: d.now });
      if (baked) engine.setFastBuffers(baked);
      music = createMusicPlayer(engine, d);
      ctx.onstatechange = onStateChange;
      applySettings(settings(), false);
    } catch {
      failed = true;
      try { ctx && ctx.close && ctx.close(); } catch { /* ignore */ }
      ctx = null;
      engine = null;
      music = null;
    }
    return ctx;
  }

  const isRunning = () => !!ctx && ctx.state === 'running';

  function onStateChange() {
    if (!ctx) return;
    if (ctx.state === 'running') {
      resumePending = false;
      openGate();
      disarm();
      syncMusic();
    } else if (ctx.state !== 'closed' && unlocked && !userSuspended) {
      // iOS 'interrupted' (call, Siri, other app) or an OS suspension: resume on the next tap.
      music?.pause();
      arm();
    }
  }

  /** @param {boolean} [force] from a user gesture: always call resume(), even if one is pending */
  function tryResume(force = false) {
    if (!ctx || userSuspended || ctx.state === 'running' || ctx.state === 'closed') return;
    // A resume() outside a gesture can hang forever on iOS; don't let that block later attempts.
    if (resumePending && !force && d.now() - resumeAt < 1000) return;
    try {
      const p = ctx.resume();
      if (p && typeof p.then === 'function') {
        resumePending = true;
        resumeAt = d.now();
        p.then(() => {
          resumePending = false;
          if (isRunning()) { openGate(); disarm(); syncMusic(); } else if (unlocked) arm();
        }, () => {
          resumePending = false;
          if (unlocked) arm();
        });
      }
    } catch {
      resumePending = false;
      if (unlocked) arm();
    }
  }

  // ---- start-up gate -----------------------------------------------------------------------

  /** Where a sound goes right now: the normal bus (null), the start-up gate, or nowhere (false). */
  function route() {
    if (isRunning()) return null;
    if (userSuspended || !ctx || ctx.state === 'closed') return false;
    tryResume();
    if (!resumePending || d.now() - resumeAt > 1000) return false; // blocked (no gesture yet): drop rather than build a backlog
    if (!gate) {
      try {
        gate = engine.makeGate();
        gateTimer = d.setTimeout(expireGate, PENDING_MS);
      } catch {
        gate = null;
        return false;
      }
    }
    return gate;
  }

  /** Context is running: what waited behind the gate plays from the first samples. */
  function openGate() {
    if (!gate) return;
    if (gateTimer !== null) { try { d.clearTimeout(gateTimer); } catch { /* ignore */ } }
    gateTimer = null;
    gate = null; // stays connected; its voices disconnect themselves when they end
  }

  /** Still not running after PENDING_MS: those sounds would now be late. Never let them play. */
  function expireGate() {
    gateTimer = null;
    if (!gate) return;
    if (isRunning()) { openGate(); return; }
    engine.dropGate(gate);
    gate = null;
    gateDropped++;
  }

  function onGesture() {
    tryResume(true);
    primeIOS();
  }

  function arm() {
    if (gestureArmed || !d.target) return;
    gestureArmed = true;
    for (const t of GESTURES) {
      try { d.target.addEventListener(t, onGesture, { capture: true, passive: true }); } catch { /* ignore */ }
    }
  }

  function disarm() {
    if (!gestureArmed || !d.target) return;
    gestureArmed = false;
    for (const t of GESTURES) {
      try { d.target.removeEventListener(t, onGesture, { capture: true }); } catch { /* ignore */ }
    }
  }

  /** Old iOS only unmutes Web Audio after a buffer is started inside a gesture. */
  function primeIOS() {
    if (!ctx) return;
    try {
      const buf = ctx.createBuffer(1, 1, ctx.sampleRate);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      src.onended = () => { try { src.disconnect(); } catch { /* ignore */ } };
      src.start(0);
    } catch { /* ignore */ }
  }

  function applySettings(s, smooth = true) {
    if (!engine) return;
    try {
      if (s.volume !== applied.volume) {
        engine.setVolume(s.volume, smooth);
        applied.volume = s.volume;
      }
      if (s.sfx !== applied.sfx) {
        engine.setSfxEnabled(!!s.sfx);
        applied.sfx = !!s.sfx;
      }
    } catch { /* ignore */ }
  }

  function syncMusic() {
    if (!music) return;
    const s = settings();
    try {
      if (musicWanted && s.music && !userSuspended && isRunning()) {
        music.start();
      } else if (userSuspended) {
        music.pause();
      } else {
        music.stop();
      }
    } catch { /* ignore */ }
  }

  /** Engine + bus for a sound about to be scheduled now, or null to skip it. */
  function prepare(s) {
    if (!s.sfx) return null;
    ensure(unlocked || d.hasUserActivation());
    if (!engine) return null;
    const bus = route();
    if (bus === false) return null;
    applySettings(s);
    return bus || engine.sfxBus;
  }

  return {
    unlock() {
      unlocked = true;
      ensure(true);
      if (!ctx) return;
      primeIOS();
      tryResume(true);
      // If this gesture could not start the audio (e.g. a touch-down on an engine that only grants
      // activation on touch-up), the very next gesture retries — so at the latest the drop of the
      // first drag is heard, through the start-up gate.
      if (!isRunning()) arm();
      syncMusic();
    },

    /** @param {SfxName} name */
    play(name, params) {
      if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(SOUNDS, name)) return;
      const s = settings();
      haptics.fire(hapticFor(name, params), s.haptics);
      const bus = prepare(s);
      if (!bus) return;
      try {
        const now = ctx.currentTime;
        const p = params || {};
        if (soundGroup(name) === 'move') {
          const cur = engine.currentMove();
          const where = placeInMove(cur, now, name);
          const group = where.join ? cur : engine.beginMove(now, 0, bus);
          engine.playSound(name, p, where.at, { bus, group });
        } else {
          engine.playSound(name, p, now, { bus });
        }
      } catch { /* ignore */ }
    },

    handleEvents(events) {
      const plan = planEvents(events);
      if (!plan.sounds.length) return;
      const s = settings();
      haptics.fire(plan.haptic, s.haptics);
      const bus = prepare(s);
      if (!bus) return;
      try {
        const t0 = ctx.currentTime;
        const group = plan.move ? engine.beginMove(t0, plan.land, bus, plan.gain) : null;
        for (const p of plan.sounds) {
          engine.playSound(p.name, p.params, t0 + p.at, { bus, group: p.group === 'move' ? group : null });
        }
      } catch { /* ignore */ }
    },

    setMusic(on) {
      musicWanted = !!on;
      if (musicWanted && settings().music) ensure(d.hasUserActivation() || unlocked);
      syncMusic();
    },

    refreshSettings() {
      const s = settings();
      applySettings(s);
      syncMusic();
    },

    suspend() {
      userSuspended = true;
      disarm();
      try { music?.pause(); } catch { /* ignore */ }
      if (gate) expireGateNow();
      if (ctx && ctx.state === 'running') {
        try {
          const p = ctx.suspend();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch { /* ignore */ }
      }
    },

    resume() {
      userSuspended = false;
      if (!ctx) return;
      tryResume(true);
      if (isRunning()) {
        music?.unpause();
        syncMusic();
      }
    },

    /** Dev/diagnostics only (not part of the contract). */
    debug() {
      return {
        available: !!ctx,
        failed,
        state: ctx ? ctx.state : 'none',
        unlocked,
        suspended: userSuspended,
        musicWanted,
        musicPlaying: !!music?.isPlaying(),
        voices: engine ? engine.voiceCount() : 0,
        peakVoices: engine ? engine.peakVoices() : 0,
        moves: engine ? engine.moveCount() : 0,
        gestureArmed,
        fastReady: !!baked,
        bakedRate,
        gatePending: !!gate,
        gateDropped,
        baseLatency: ctx && Number.isFinite(ctx.baseLatency) ? ctx.baseLatency : null,
        outputLatency: ctx && Number.isFinite(ctx.outputLatency) ? ctx.outputLatency : null,
      };
    },
  };

  function expireGateNow() {
    if (gateTimer !== null) { try { d.clearTimeout(gateTimer); } catch { /* ignore */ } }
    gateTimer = null;
    if (gate) { engine.dropGate(gate); gate = null; gateDropped++; }
  }
}
