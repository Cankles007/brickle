// Web Audio synthesis engine. Works on any BaseAudioContext (live AudioContext or
// OfflineAudioContext), so the exact same code is rendered offline for objective checks.
//
// Graph:  fast voices ─────────────┐
//         synth voices ─[move gain]┴→ sfxBus ─┐
//         voices → musicBus → musicFade → duck ─┴→ master → limiter (soft-knee shaper) → destination
//
// Zero added latency: nothing in the output chain looks ahead. (The first pass used a
// DynamicsCompressorNode, whose fixed ~6 ms pre-delay held back every sound; the mix is now
// headroom-managed — per-sound `level` trims, one reward phrase at a time — and a memoryless
// soft-knee shaper is the master limiter: transparent below 0.8, never above 0.98.)
//
// Click-free rules: every synthesised envelope starts at 0, ramps up linearly over >= 1 ms, decays
// exponentially, then ramps linearly to exactly 0 before the source stops. Finger-tied sounds are
// pre-rendered buffers with the envelope baked in, so they start clean even when the audio thread
// picks them up a quantum late. Anything cut short (choke, voice steal, superseded move) is faded.

import { PRESETS, SOUNDS, PARTIAL_CEILING_HZ, soundDucks, soundLevel, fastKey, wholeKey, bakeSpecs } from './sounds.js';
import { MOVE_FADE } from './plan.js';

export const MAX_VOICES = 64; // counts scheduled synth notes; fast (buffer) voices are slot-bounded
export const SFX_LEVEL = 0.9;
export const MUSIC_LEVEL = 0.78; // = the first pass's 0.42 plus the old compressor's ~5.4 dB make-up gain
const FLOOR = 0.0001;
/** Snaps closer together than this are dropped: past ~35/s they only blur into a buzz. */
export const SNAP_MIN_GAP_MS = 28;
/** Snaps get softer as they come faster (full level at >= SNAP_FULL_GAP_MS apart). */
export const SNAP_FULL_GAP_MS = 120;
const CHOKE = 0.012; // seconds: fade of a choked fast voice

/** Perceptual volume curve for settings.volume (0..1). */
export function volumeToGain(v) {
  const x = Math.max(0, Math.min(1, Number.isFinite(Number(v)) ? Number(v) : 0.8));
  return x * x;
}

/** Odd-length symmetric soft-knee curve: linear to 0.8, then eases toward 0.98. Never clips.
 *  This is the master limiter: memoryless, so it adds no latency. */
export function makeSafetyCurve(n = 2049) {
  const curve = new Float32Array(n);
  const knee = 0.8;
  const ceil = 0.98;
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    const a = Math.abs(x);
    const y = a <= knee ? a : knee + (ceil - knee) * Math.tanh((a - knee) / (ceil - knee));
    curve[i] = Math.sign(x) * y;
  }
  curve[(n - 1) / 2] = 0;
  return curve;
}

/** Envelope: 0 → peak (linear) → exponential decay → 0. Returns the time the gain reaches 0. */
function envelope(param, t, peak, attack, decay) {
  const pk = Math.max(peak, FLOOR * 10);
  param.setValueAtTime(0, t);
  param.linearRampToValueAtTime(pk, t + attack);
  param.exponentialRampToValueAtTime(FLOOR, t + attack + decay);
  param.linearRampToValueAtTime(0, t + attack + decay + 0.006);
  return t + attack + decay + 0.006;
}

function makeNoiseBuffer(ctx, seconds = 1) {
  const len = Math.max(1, Math.floor(ctx.sampleRate * seconds));
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  // Deterministic LCG so offline renders are reproducible; zero mean so no DC sneaks in.
  let s = 0x2468ace;
  let sum = 0;
  for (let i = 0; i < len; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    d[i] = s / 2147483648 - 1;
    sum += d[i];
  }
  const mean = sum / len;
  for (let i = 0; i < len; i++) d[i] -= mean;
  return buf;
}

/** Snap level vs the time since the previous snap: quieter when the finger is flying. */
export function snapGain(dtMs) {
  if (!(dtMs < SNAP_FULL_GAP_MS)) return 1;
  const x = Math.max(0, (dtMs - SNAP_MIN_GAP_MS) / (SNAP_FULL_GAP_MS - SNAP_MIN_GAP_MS));
  return 0.6 + 0.4 * x;
}

/**
 * @param {BaseAudioContext} ctx
 * @param {{ random?: () => number, maxVoices?: number, volume?: number, safety?: boolean,
 *           dynamics?: boolean, sfxLevel?: number, now?: () => number }} [opts]
 *   dynamics/safety false: no limiter (offline analysis of raw headroom, and baking).
 *   now: ms clock for snap rate limiting (performance.now in the browser).
 */
export function createEngine(ctx, opts = {}) {
  const random = opts.random || Math.random;
  const maxVoices = opts.maxVoices || MAX_VOICES;
  const sfxLevel = opts.sfxLevel ?? SFX_LEVEL;
  const nowMs = opts.now || (() => ctx.currentTime * 1000);

  const master = ctx.createGain();
  master.gain.value = volumeToGain(opts.volume ?? 0.8);
  let tail = master;
  if (opts.safety !== false && opts.dynamics !== false) {
    try {
      const safety = ctx.createWaveShaper();
      safety.curve = makeSafetyCurve();
      safety.oversample = 'none';
      master.connect(safety);
      tail = safety;
    } catch {
      tail = master;
    }
  }
  tail.connect(ctx.destination);

  const sfxBus = ctx.createGain();
  sfxBus.gain.value = sfxLevel;
  sfxBus.connect(master);
  const duckNode = ctx.createGain();
  duckNode.gain.value = 1;
  duckNode.connect(master);
  const musicFade = ctx.createGain();
  musicFade.gain.value = 0;
  musicFade.connect(duckNode);
  const musicBus = ctx.createGain();
  musicBus.gain.value = MUSIC_LEVEL;
  musicBus.connect(musicFade);

  let noise = null;
  const voices = new Set();
  let peakVoices = 0;
  /** Reward phrases: the latest 'move' group (others are fading or done). */
  let currentMove = null;
  const moves = new Set();

  function getNoise() {
    if (!noise) noise = makeNoiseBuffer(ctx);
    return noise;
  }

  // ---- synthesised voices ------------------------------------------------------------------

  function osc(type, hz, t) {
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(hz, t);
    return o;
  }

  /** Build one note's nodes. Returns { out, sources, nodes, end }. */
  function buildVoice(note, t) {
    const p = { ...PRESETS[note.p], ...note };
    const nodes = [];
    const sources = [];
    const out = ctx.createGain();
    out.gain.value = 1;
    nodes.push(out);
    let end = t;
    const g = Math.max(0, p.g ?? 0.2);

    switch (p.voice) {
      case 'mallet': {
        let dest = out;
        if (p.cutoff) {
          const lp = ctx.createBiquadFilter();
          lp.type = 'lowpass';
          lp.frequency.value = p.cutoff;
          lp.Q.value = 0.5;
          lp.connect(out);
          nodes.push(lp);
          dest = lp;
        }
        for (const [ratio, rel, decMul] of p.partials) {
          const f = p.hz * ratio;
          if (f > PARTIAL_CEILING_HZ) continue;
          const o = osc('sine', f, t);
          const e = ctx.createGain();
          end = Math.max(end, envelope(e.gain, t, g * rel, p.attack, p.decay * decMul));
          o.connect(e);
          e.connect(dest);
          nodes.push(o, e);
          sources.push(o);
        }
        break;
      }
      case 'pluck': {
        const o = osc(p.wave || 'triangle', p.hz, t);
        const lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.Q.value = p.q ?? 0.7;
        lp.frequency.setValueAtTime(Math.min(p.cutoffFrom, PARTIAL_CEILING_HZ), t);
        lp.frequency.exponentialRampToValueAtTime(Math.max(p.cutoffTo, 60), t + p.attack + p.decay * 0.6);
        const e = ctx.createGain();
        end = envelope(e.gain, t, g, p.attack, p.decay);
        o.connect(lp);
        lp.connect(e);
        e.connect(out);
        nodes.push(o, lp, e);
        sources.push(o);
        break;
      }
      case 'pop': {
        const o = osc(p.wave || 'sine', p.hz * (p.bend || 1), t);
        o.frequency.exponentialRampToValueAtTime(p.hz, t + (p.bendTime || 0.03));
        const e = ctx.createGain();
        end = envelope(e.gain, t, g, p.attack, p.decay);
        o.connect(e);
        if (p.cutoff) {
          const lp = ctx.createBiquadFilter();
          lp.type = 'lowpass';
          lp.frequency.value = p.cutoff;
          lp.Q.value = 0.5;
          e.connect(lp);
          lp.connect(out);
          nodes.push(lp);
        } else {
          e.connect(out);
        }
        nodes.push(o, e);
        sources.push(o);
        break;
      }
      case 'noise':
      case 'sweep': {
        const src = ctx.createBufferSource();
        src.buffer = getNoise();
        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.Q.value = p.q ?? 2;
        const e = ctx.createGain();
        if (p.voice === 'noise') {
          bp.frequency.value = Math.min(p.band, PARTIAL_CEILING_HZ);
          end = envelope(e.gain, t, g, p.attack, p.decay);
        } else {
          const dur = p.attack + p.decay;
          bp.frequency.setValueAtTime(p.from, t);
          bp.frequency.exponentialRampToValueAtTime(Math.min(p.to, PARTIAL_CEILING_HZ), t + dur);
          end = envelope(e.gain, t, g, p.attack, p.decay);
        }
        src.connect(bp);
        bp.connect(e);
        e.connect(out);
        nodes.push(src, bp, e);
        sources.push(src);
        const offset = random() * 0.5;
        src.start(t, offset);
        src.stop(end + 0.01);
        return { out, sources, nodes, end };
      }
      case 'pad': {
        const lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.value = p.cutoff || 900;
        lp.Q.value = 0.4;
        const e = ctx.createGain();
        const hold = Math.max(0, p.hold ?? 4);
        e.gain.setValueAtTime(0, t);
        e.gain.linearRampToValueAtTime(g, t + p.attack);
        e.gain.setValueAtTime(g, t + p.attack + hold);
        e.gain.linearRampToValueAtTime(0, t + p.attack + hold + p.release);
        end = t + p.attack + hold + p.release;
        for (const cents of [-p.detune, p.detune]) {
          const o = osc(p.wave || 'triangle', p.hz * Math.pow(2, cents / 1200), t);
          o.connect(lp);
          nodes.push(o);
          sources.push(o);
        }
        lp.connect(e);
        e.connect(out);
        nodes.push(lp, e);
        break;
      }
      default:
        return null;
    }
    if (!sources.length) return null;
    for (const s of sources) {
      s.start(t);
      s.stop(end + 0.01);
    }
    return { out, sources, nodes, end };
  }

  /** A note with a pre-rendered twin: one buffer source + one gain, pitch/level scaled to the note. */
  function bufferVoice(note, t) {
    const list = fastBuffers && fastBuffers.get(note.bake);
    if (!list || !list.length || !(note.bakeHz > 0) || !(note.bakeG > 0)) return null;
    const buf = list[0];
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const rate = note.hz / note.bakeHz;
    if (rate !== 1) src.playbackRate.value = rate;
    const out = ctx.createGain();
    out.gain.value = Math.max(0, note.g ?? note.bakeG) / note.bakeG;
    src.connect(out);
    const end = t + buf.duration / rate;
    src.start(t);
    src.stop(end + 0.01);
    return { out, sources: [src], nodes: [src, out], end };
  }

  /** Fade a voice out quickly (voice stealing) without a click. */
  function steal(v) {
    voices.delete(v);
    const now = ctx.currentTime;
    try {
      v.out.gain.cancelScheduledValues(now);
      v.out.gain.setValueAtTime(v.out.gain.value, now);
      v.out.gain.linearRampToValueAtTime(0, now + 0.02);
      for (const s of v.sources) s.stop(now + 0.03);
    } catch {
      /* already stopped */
    }
  }

  function startNote(note, t, bus, cls, group) {
    const preset = note && PRESETS[note.p];
    if (!preset) return null;
    const noisy = preset.voice === 'noise' || preset.voice === 'sweep';
    if (!noisy && !(note.hz > 0)) return null;
    // Cap simultaneous voices: steal the oldest voice of the least important class first.
    while (voices.size >= maxVoices) {
      let victim = null;
      for (const v of voices) {
        if (!victim || v.cls < victim.cls || (v.cls === victim.cls && v.t < victim.t)) victim = v;
      }
      if (!victim) break;
      steal(victim);
    }
    const built = (note.bake && bufferVoice(note, t)) || buildVoice(note, t);
    if (!built) return null;
    built.out.connect(group ? group.node : bus);
    const v = { ...built, t, cls, group };
    voices.add(v);
    if (group) group.voices.add(v);
    if (voices.size > peakVoices) peakVoices = voices.size;
    built.sources[0].onended = () => {
      voices.delete(v);
      for (const n of built.nodes) {
        try { n.disconnect(); } catch { /* ignore */ }
      }
      if (group) {
        group.voices.delete(v);
        if (!group.voices.size) retireGroup(group);
      }
    };
    return v;
  }

  /**
   * Play notes starting at context time `when`. cls: 0 music, 1 sfx, 2 reward, 3 moment (steal
   * priority, lowest first). `group` routes them through a move phrase's gain.
   * @returns {number} end time
   */
  function playNotes(notes, when, { bus = sfxBus, cls = 1, gain = 1, group = null } = {}) {
    let end = when;
    for (const n of notes) {
      const v = startNote(gain === 1 ? n : { ...n, g: (n.g ?? 0.2) * gain }, when + (n.t || 0), bus, cls, group);
      if (v) end = Math.max(end, v.end);
    }
    return end;
  }

  // ---- move phrases ------------------------------------------------------------------------

  /**
   * Open the reward phrase of a new move at context time `t` (its clear starts at `t`). Any earlier
   * phrase still sounding is faded out over MOVE_FADE from `t`, and its notes that have not started
   * yet are cancelled, so a fast player always hears the newest move, never a backlog.
   * @param {number} t
   * @param {number} land  offset of the clear's landing note (for flourishes that join later)
   * @param {AudioNode} [bus]
   * @param {number} [gain]  phrase gain (see plan.layerGain)
   */
  function beginMove(t, land = 0, bus = sfxBus, gain = 1) {
    for (const g of moves) if (g.open) fadeGroup(g, t);
    const node = ctx.createGain();
    node.gain.value = gain;
    node.connect(bus);
    const group = { node, gain, t0: t, land, open: true, dead: false, voices: new Set() };
    moves.add(group);
    currentMove = group;
    return group;
  }

  function fadeGroup(g, t) {
    g.open = false;
    const at = Math.max(t, ctx.currentTime);
    const until = at + MOVE_FADE;
    try {
      g.node.gain.cancelScheduledValues(at);
      g.node.gain.setValueAtTime(g.gain, at);
      g.node.gain.linearRampToValueAtTime(0, until);
    } catch { /* ignore */ }
    for (const v of g.voices) {
      if (v.end <= until) continue;
      for (const s of v.sources) {
        try { s.stop(until + 0.005); } catch { /* ignore */ }
      }
      v.end = until;
    }
  }

  function retireGroup(g) {
    if (g.dead) return;
    g.dead = true;
    g.open = false;
    moves.delete(g);
    if (currentMove === g) currentMove = null;
    try { g.node.disconnect(); } catch { /* ignore */ }
  }

  // ---- fast (pre-rendered) voices ----------------------------------------------------------

  let fastBuffers = null; // Map key → AudioBuffer[]
  const slots = new Map(); // name → { src[], g[], lvl[], end[], i }
  let lastSnapMs = -Infinity;

  function slotsFor(name) {
    let s = slots.get(name);
    if (!s) {
      const n = SOUNDS[name].fast.slots || 2;
      s = { src: new Array(n).fill(null), g: new Array(n).fill(null), lvl: new Array(n).fill(0), end: new Array(n).fill(0), i: 0 };
      slots.set(name, s);
    }
    return s;
  }

  /**
   * Play a finger-tied sound from its pre-rendered buffer. One buffer source + one gain node,
   * scheduled at `when` (normally ctx.currentTime). Returns null if no buffer is ready (the caller
   * then synthesises it live), or { start, end, dropped }.
   */
  function playFast(name, params, when, bus = sfxBus) {
    if (!fastBuffers) return null;
    const list = fastBuffers.get(fastKey(name, params));
    if (!list || !list.length) return null;
    const def = SOUNDS[name];
    let level = soundLevel(name);
    if (name === 'snap') {
      const t = nowMs();
      const dt = t - lastSnapMs;
      if (dt < SNAP_MIN_GAP_MS) return { start: when, end: when, dropped: true };
      lastSnapMs = t;
      level *= snapGain(dt);
    }
    const buf = list.length === 1 ? list[0] : list[Math.floor(random() * list.length) % list.length];
    const src = ctx.createBufferSource();
    src.buffer = buf;
    let rate = 1;
    if (def.fast.cents) {
      rate = Math.pow(2, ((random() * 2 - 1) * def.fast.cents) / 1200);
      src.playbackRate.value = rate;
    }
    const g = ctx.createGain();
    g.gain.value = level;
    src.connect(g);
    g.connect(bus);
    // Choke: at most `slots` of one sound ring at once; the oldest is faded, never cut.
    const s = slotsFor(name);
    const i = s.i;
    s.i = (i + 1) % s.src.length;
    if (s.src[i] && s.end[i] > when) choke(s.src[i], s.g[i], s.lvl[i], when);
    const end = when + buf.duration / rate;
    s.src[i] = src;
    s.g[i] = g;
    s.lvl[i] = level;
    s.end[i] = end;
    src.onended = onFastEnded;
    src._g = g;
    src.start(when);
    return { start: when, end, dropped: false };
  }

  function choke(src, g, level, t) {
    try {
      g.gain.cancelScheduledValues(t);
      g.gain.setValueAtTime(level, t);
      g.gain.linearRampToValueAtTime(0, t + CHOKE);
      src.stop(t + CHOKE + 0.003);
    } catch { /* already ended */ }
  }

  function fastVoiceCount() {
    const now = ctx.currentTime;
    let n = 0;
    for (const s of slots.values()) for (let i = 0; i < s.end.length; i++) if (s.src[i] && s.end[i] > now) n++;
    return n;
  }

  // ---- public sound entry point ------------------------------------------------------------

  /**
   * Play a named SFX at context time `when` (defaults to now). Finger-tied sounds use their
   * pre-rendered buffer when ready. `group` puts a reward sound into a move phrase.
   * @returns {{ start: number, end: number } | null}
   */
  function playSound(name, params = {}, when, { bus = sfxBus, group = null } = {}) {
    const def = SOUNDS[name];
    if (!def) return null;
    const start = Math.max(Number.isFinite(when) ? when : ctx.currentTime, ctx.currentTime);
    if (def.fast) {
      const r = playFast(name, params, start, bus);
      if (r) return r;
    }
    const cls = def.group === 'moment' ? 3 : def.group === 'move' ? 2 : 1;
    const g = group && !group.dead ? group : null;
    const key = def.whole ? wholeKey(name, params) : null;
    const notes = key && fastBuffers && fastBuffers.has(key)
      ? [{ t: 0, p: 'pop', hz: 1, g: 1, bake: key, bakeHz: 1, bakeG: 1 }] // the whole sound as one buffer
      : def.build(params, random);
    const end = playNotes(notes, start, { bus, cls, gain: soundLevel(name), group: g });
    if (soundDucks(name, params)) duck(start, end);
    return { start, end };
  }

  /** Dip the music by ~5 dB under a big sound, then recover. */
  function duck(start, end) {
    const p = duckNode.gain;
    const hold = Math.min(end, start + 0.5);
    try {
      p.cancelScheduledValues(start);
      p.setTargetAtTime(0.55, start, 0.03);
      p.setTargetAtTime(1, hold, 0.3);
    } catch { /* ignore */ }
  }

  function setVolume(v, smooth = true) {
    const target = volumeToGain(v);
    rampTo(master.gain, target, smooth ? 0.05 : 0);
  }

  function setSfxEnabled(on) {
    rampTo(sfxBus.gain, on ? sfxLevel : 0, 0.02);
  }

  function rampTo(param, value, tc) {
    const now = ctx.currentTime;
    try {
      param.cancelScheduledValues(now);
      param.setValueAtTime(param.value, now);
      if (tc > 0) param.setTargetAtTime(value, now, tc);
      else param.setValueAtTime(value, now);
    } catch {
      param.value = value;
    }
  }

  /** Fade the music bus in or out (time constant seconds). */
  function fadeMusic(on, tc) {
    rampTo(musicFade.gain, on ? 1 : 0, tc);
  }

  /** A gate for sounds requested while the context is starting: open = pass, drop = never heard. */
  function makeGate() {
    const g = ctx.createGain();
    g.gain.value = 1;
    g.connect(sfxBus);
    return g;
  }

  function dropGate(g) {
    try {
      g.gain.cancelScheduledValues(0);
      g.gain.setValueAtTime(0, ctx.currentTime);
      g.gain.value = 0;
    } catch { /* ignore */ }
    try { g.disconnect(); } catch { /* ignore */ }
  }

  return {
    ctx,
    playSound,
    playFast,
    playNotes,
    beginMove,
    /** The latest move phrase, for joining stand-alone flourishes (null if none is open). */
    currentMove: () => (currentMove && currentMove.open && !currentMove.dead ? currentMove : null),
    duck,
    setVolume,
    setSfxEnabled,
    fadeMusic,
    makeGate,
    dropGate,
    sfxBus,
    musicBus,
    /** Install pre-rendered buffers (Map key → AudioBuffer[]) from bakeFastBuffers. */
    setFastBuffers(map) { fastBuffers = map && map.size ? map : null; },
    hasFastBuffers: () => !!fastBuffers,
    voiceCount: () => voices.size + fastVoiceCount(),
    synthVoiceCount: () => voices.size,
    peakVoices: () => peakVoices,
    moveCount: () => moves.size,
    stopAll() {
      for (const v of [...voices]) steal(v);
    },
    /** Silence every voice of one class (0 = music). */
    stopClass(cls) {
      for (const v of [...voices]) if (v.cls === cls) steal(v);
    },
  };
}

/** Shared `onended` for fast voices (no closure per call). */
function onFastEnded() {
  try {
    this.disconnect();
    if (this._g) this._g.disconnect();
    this._g = null;
  } catch { /* ignore */ }
}

/**
 * Pre-render every finger-tied sound (see `bakeSpecs`) into AudioBuffers with an
 * OfflineAudioContext, one sound per scheduled chunk so no single task is long.
 * Works without a user gesture (offline contexts never touch the audio device).
 * @param {any} Offline  OfflineAudioContext constructor (or webkitOfflineAudioContext)
 * @param {number} sampleRate
 * @param {{ schedule?: (fn: () => void) => void }} [opts]  how to run each chunk (idle callback)
 * @returns {Promise<Map<string, AudioBuffer[]>>}  resolves with whatever rendered (may be empty)
 */
export function bakeFastBuffers(Offline, sampleRate, { schedule = (fn) => fn() } = {}) {
  const specs = bakeSpecs();
  // Chunks of at most CHUNK specs: each is one short main-thread task (graph building) followed
  // by rendering on the offline render thread.
  const CHUNK = 4;
  const byName = new Map();
  for (const s of specs) {
    let n = 0;
    while ((byName.get(`${s.chunk}#${n}`)?.length || 0) >= CHUNK) n++;
    const k = `${s.chunk}#${n}`;
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(s);
  }
  const out = new Map();
  const names = [...byName.keys()];
  const sr = Math.max(8000, Math.round(Number(sampleRate) || 48000));
  // Pipelined: each scheduled task builds one chunk's graph and starts its render; the renders run
  // on the offline thread while the next chunk is built in a later task.
  return new Promise((resolve) => {
    const pending = [];
    let k = 0;
    const next = () => {
      if (k >= names.length) {
        Promise.all(pending).then(() => resolve(out));
        return;
      }
      const list = byName.get(names[k++]);
      schedule(() => {
        pending.push(renderChunk(Offline, sr, list).then((bufs) => {
          for (let i = 0; i < list.length; i++) {
            if (!bufs[i]) continue;
            if (!out.has(list[i].key)) out.set(list[i].key, []);
            out.get(list[i].key).push(bufs[i]);
          }
        }, () => {}));
        next();
      });
    };
    next();
  });
}

/** Render several specs back to back in one offline context and slice them apart. */
function renderChunk(Offline, sr, list) {
  try {
    const gap = 0.01;
    const offsets = [];
    let total = 0;
    for (const s of list) {
      offsets.push(total);
      total += s.seconds + gap;
    }
    const length = Math.ceil(total * sr);
    let off;
    try {
      off = new Offline({ numberOfChannels: 1, length, sampleRate: sr });
    } catch {
      off = new Offline(1, length, sr);
    }
    let seed = 0x9e3779b1 ^ list.length;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const engine = createEngine(off, { dynamics: false, volume: 1, sfxLevel: 1, random: rand });
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      // Variants differ in noise grain and by a few cents; per-play jitter comes from playbackRate.
      const centred = () => 0.5 + (rand() - 0.5) * 0.3;
      engine.playNotes(s.build(centred), offsets[i], { gain: 1 });
    }
    return startRendering(off).then((rendered) => {
      const data = rendered.getChannelData(0);
      return list.map((s, i) => {
        const from = Math.round(offsets[i] * sr);
        // Trim to where the envelope has reached exactly 0 (saves ~40% memory).
        let len = Math.min(Math.ceil(s.seconds * sr), data.length - from);
        while (len > 64 && Math.abs(data[from + len - 1]) < 1e-6) len--;
        len = Math.min(len + 32, data.length - from);
        const buf = off.createBuffer(1, len, sr);
        const ch = buf.getChannelData(0);
        ch.set(data.subarray(from, from + len));
        ch[0] = 0; // envelopes start at exactly 0; make sure no denormal crumb survives the slice
        return buf;
      });
    });
  } catch (e) {
    return Promise.reject(e);
  }
}

function startRendering(off) {
  return new Promise((resolve, reject) => {
    let done = false;
    off.oncomplete = (e) => {
      if (!done) { done = true; resolve(e.renderedBuffer); }
    };
    let p;
    try {
      p = off.startRendering();
    } catch (e) {
      reject(e);
      return;
    }
    if (p && typeof p.then === 'function') {
      p.then((b) => { if (!done) { done = true; resolve(b); } }, (e) => { if (!done) { done = true; reject(e); } });
    }
  });
}
