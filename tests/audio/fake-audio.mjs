// Minimal fake Web Audio graph for Node tests. Records what was created/started/stopped and lets a
// test advance time to fire `onended`, so node cleanup and scheduling can be checked.

class FakeParam {
  constructor(v = 0) {
    this.value = v;
    this.events = [];
  }
  setValueAtTime(v, t) { this.events.push(['set', v, t]); this.value = v; return this; }
  linearRampToValueAtTime(v, t) { this.events.push(['lin', v, t]); return this; }
  exponentialRampToValueAtTime(v, t) {
    if (!(v > 0)) throw new RangeError('exponential ramp to non-positive value');
    this.events.push(['exp', v, t]);
    return this;
  }
  setTargetAtTime(v, t, tc) { this.events.push(['target', v, t, tc]); return this; }
  cancelScheduledValues(t) { this.events.push(['cancel', t]); return this; }
  /** Last target value scheduled (what the param is heading to). */
  get last() {
    for (let i = this.events.length - 1; i >= 0; i--) if (this.events[i][0] !== 'cancel') return this.events[i][1];
    return this.value;
  }
}

class FakeNode {
  constructor(ctx, kind) {
    this.ctx = ctx;
    this.kind = kind;
    this.outputs = new Set();
    this.disconnected = false;
    ctx.stats.created++;
    ctx.nodes.push(this);
  }
  connect(n) { this.outputs.add(n); return n; }
  disconnect() { this.outputs.clear(); this.disconnected = true; }
}

class FakeSource extends FakeNode {
  constructor(ctx, kind) {
    super(ctx, kind);
    this.startAt = null;
    this.stopAt = null;
    this.onended = null;
    this.ended = false;
  }
  start(t = 0) {
    if (this.startAt !== null) throw new Error('start twice');
    this.startAt = t;
    this.ctx.stats.started++;
    this.ctx.sources.push(this);
  }
  stop(t = 0) {
    if (this.startAt === null) throw new Error('stop before start');
    this.stopAt = this.stopAt === null ? t : Math.min(this.stopAt, t);
  }
}

export class FakeAudioContext {
  static instances = [];
  constructor(opts) {
    this.opts = opts;
    this.sampleRate = 48000;
    this.currentTime = 0;
    this.state = FakeAudioContext.initialState;
    this.onstatechange = null;
    this.stats = { created: 0, started: 0, resumeCalls: 0, suspendCalls: 0 };
    this.nodes = [];
    this.sources = [];
    this.destination = { kind: 'destination' };
    FakeAudioContext.instances.push(this);
  }
  static initialState = 'running';
  static reset() {
    FakeAudioContext.instances = [];
    FakeAudioContext.initialState = 'running';
  }
  _setState(s) {
    this.state = s;
    if (this.onstatechange) this.onstatechange();
  }
  resume() { this.stats.resumeCalls++; if (this.state !== 'running') this._setState('running'); return Promise.resolve(); }
  suspend() { this.stats.suspendCalls++; this._setState('suspended'); return Promise.resolve(); }
  close() { this._setState('closed'); return Promise.resolve(); }
  createGain() { const n = new FakeNode(this, 'gain'); n.gain = new FakeParam(1); return n; }
  createOscillator() {
    const n = new FakeSource(this, 'osc'); n.type = 'sine'; n.frequency = new FakeParam(440); n.detune = new FakeParam(0); return n;
  }
  createBiquadFilter() {
    const n = new FakeNode(this, 'biquad'); n.type = 'lowpass'; n.frequency = new FakeParam(350); n.Q = new FakeParam(1); n.gain = new FakeParam(0); return n;
  }
  createBufferSource() {
    const n = new FakeSource(this, 'buffer'); n.buffer = null; n.playbackRate = new FakeParam(1); return n;
  }
  createBuffer(ch, len, sr) {
    const data = Array.from({ length: ch }, () => new Float32Array(len));
    this.stats.buffers = (this.stats.buffers || 0) + 1;
    return { numberOfChannels: ch, length: len, sampleRate: sr, duration: len / sr, getChannelData: (i) => data[i] };
  }
  createDynamicsCompressor() {
    const n = new FakeNode(this, 'compressor');
    for (const k of ['threshold', 'knee', 'ratio', 'attack', 'release']) n[k] = new FakeParam(0);
    return n;
  }
  createWaveShaper() { const n = new FakeNode(this, 'shaper'); n.curve = null; n.oversample = 'none'; return n; }
  /** Move time forward and fire onended for every source that has stopped by then. */
  advance(seconds) {
    this.currentTime += seconds;
    for (const s of this.sources) {
      const natural = s.kind === 'buffer' && s.buffer && s.stopAt === null
        ? s.startAt + s.buffer.length / s.buffer.sampleRate : null; // one-shot buffers end by themselves
      const endAt = s.stopAt ?? natural;
      if (!s.ended && endAt !== null && endAt <= this.currentTime) {
        s.ended = true;
        if (s.onended) s.onended();
      }
    }
  }
  liveSources() { return this.sources.filter((s) => !s.ended); }
}

/** Offline context for the pre-render path: startRendering resolves with a buffer of steady signal
 *  (so slicing/trimming keeps full lengths). */
export class FakeOfflineAudioContext extends FakeAudioContext {
  static renders = 0;
  constructor(a, b, c) {
    super({});
    FakeAudioContext.instances.pop(); // not a live context
    const o = typeof a === 'object' ? a : { numberOfChannels: a, length: b, sampleRate: c };
    this.length = o.length;
    this.sampleRate = o.sampleRate;
    this.state = 'suspended';
  }
  startRendering() {
    FakeOfflineAudioContext.renders++;
    const buf = this.createBuffer(1, this.length, this.sampleRate);
    buf.getChannelData(0).fill(0.1);
    return Promise.resolve(buf);
  }
}

/** Let pending promise callbacks run. */
export const flush = async (n = 20) => { for (let i = 0; i < n; i++) await Promise.resolve(); };

/** Manually driven timers. */
export function fakeTimers() {
  let id = 0;
  const pending = new Map();
  return {
    setTimeout: (fn, ms) => { pending.set(++id, { fn, ms }); return id; },
    clearTimeout: (i) => { pending.delete(i); },
    pending,
    runAll() {
      const list = [...pending.entries()];
      pending.clear();
      for (const [, t] of list) t.fn();
    },
  };
}

/** Event target recording listeners. */
export function fakeTarget() {
  const listeners = new Map();
  return {
    listeners,
    addEventListener(t, fn) { if (!listeners.has(t)) listeners.set(t, new Set()); listeners.get(t).add(fn); },
    removeEventListener(t, fn) { listeners.get(t)?.delete(fn); },
    dispatch(t) { for (const fn of [...(listeners.get(t) || [])]) fn({ type: t }); },
    count() { let n = 0; for (const s of listeners.values()) n += s.size; return n; },
  };
}

export function seeded(seed = 1) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
