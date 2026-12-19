import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createAudio, PENDING_MS } from '../../js/audio/index.js';
import { MAX_VOICES, volumeToGain, SNAP_MIN_GAP_MS } from '../../js/audio/synth.js';
import { MOVE_FADE, ACHIEVEMENT_AFTER } from '../../js/audio/plan.js';
import { clearLanding } from '../../js/audio/sounds.js';
import { FakeAudioContext, FakeOfflineAudioContext, fakeTimers, fakeTarget, seeded, flush } from './fake-audio.mjs';

const ALL = ['pickup', 'snap', 'place', 'invalid', 'clear', 'combo', 'allClear', 'star', 'swap', 'hint',
  'stuck', 'gameOver', 'newBest', 'ui', 'deal', 'achievement'];
const FINGER = ['pickup', 'snap', 'place', 'invalid'];

function rig(settingsOverride = {}, depsOverride = {}) {
  const settings = { sfx: true, music: false, haptics: true, volume: 0.8, ...settingsOverride };
  const vib = [];
  const order = [];
  let ms = 0;
  const timers = fakeTimers();
  const target = fakeTarget();
  const audio = createAudio({
    getSettings: () => settings,
    deps: {
      AudioContext: FakeAudioContext,
      OfflineAudioContext: null,
      vibrate: (p) => { vib.push(p); order.push('vibrate'); return true; },
      now: () => ms,
      random: seeded(5),
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      idle: (fn) => timers.setTimeout(fn, 0),
      target,
      hasUserActivation: () => false,
      ...depsOverride,
    },
  });
  return {
    audio, settings, vib, order, timers, target,
    ctx: () => FakeAudioContext.instances.at(-1),
    tick: (d) => { ms += d; },
  };
}

/** Run the deferred pre-render to completion. */
async function bake(r) {
  for (let i = 0; i < 200 && !r.audio.debug().fastReady; i++) {
    r.timers.runAll();
    await flush();
  }
  assert.ok(r.audio.debug().fastReady, 'pre-render finished');
}

function bakedRig(settingsOverride, depsOverride) {
  return rig(settingsOverride, { OfflineAudioContext: FakeOfflineAudioContext, ...depsOverride });
}

beforeEach(() => FakeAudioContext.reset());

const placed = (n = 4) => ({ type: 'placed', trayIndex: 0, piece: {}, row: 0, col: 0,
  cells: Array.from({ length: n }, (_, i) => [0, i]), points: n });
const cleared = (lines, combo) => ({ type: 'cleared', rows: [0], cols: [], lines, cells: [], points: 10, combo });

const burst = [
  { type: 'placed', trayIndex: 0, piece: {}, row: 0, col: 0, cells: [[0, 0], [0, 1]], points: 2 },
  { type: 'cleared', rows: [0, 1], cols: [0, 1], lines: 4, cells: [], points: 800, combo: 5 },
  { type: 'stars', collected: 2, gained: 2, total: 4, cells: [] },
  { type: 'allClear', points: 300 },
  { type: 'score', score: 1000, delta: 1102 },
  { type: 'trayRefilled', tray: [] },
];

// ---- degradation --------------------------------------------------------------------------------

test('no Web Audio at all: every method is a silent no-op, haptics still work', () => {
  const { audio, vib } = rig({}, { AudioContext: null });
  audio.unlock();
  for (const n of ALL) audio.play(n, { lines: 2, combo: 3 });
  audio.handleEvents(burst);
  audio.setMusic(true);
  audio.refreshSettings();
  audio.suspend();
  audio.resume();
  audio.play('nope');
  assert.equal(audio.debug().available, false);
  assert.ok(vib.length > 0, 'haptics are independent of Web Audio');
});

test('AudioContext constructor that throws → no-op, no rethrow', () => {
  class Boom { constructor() { throw new Error('blocked'); } }
  const { audio } = rig({}, { AudioContext: Boom });
  audio.unlock();
  audio.play('clear');
  audio.handleEvents(burst);
  audio.setMusic(true);
  assert.equal(audio.debug().failed, true);
});

test('engine that throws while building (missing node types) → no-op', () => {
  class Partial extends FakeAudioContext { createGain() { throw new Error('unsupported'); } }
  const { audio } = rig({}, { AudioContext: Partial });
  audio.unlock();
  audio.play('clear');
  audio.handleEvents(burst);
  assert.equal(audio.debug().available, false);
});

test('pre-render failure (offline context throws / rejects) leaves live synthesis working', async () => {
  class BadOffline extends FakeOfflineAudioContext { startRendering() { return Promise.reject(new Error('nope')); } }
  for (const Off of [BadOffline, function Throws() { throw new Error('no'); }]) {
    FakeAudioContext.reset();
    const r = rig({}, { OfflineAudioContext: Off });
    for (let i = 0; i < 50; i++) { r.timers.runAll(); await flush(); }
    assert.equal(r.audio.debug().fastReady, false);
    r.audio.unlock();
    r.audio.play('snap');
    assert.ok(r.ctx().sources.some((s) => s.kind === 'osc'), 'synthesised instead');
  }
});

test('no context is created before unlock() without user activation', () => {
  const { audio } = rig();
  audio.play('place');
  audio.handleEvents(burst);
  assert.equal(FakeAudioContext.instances.length, 0);
  audio.unlock();
  assert.equal(FakeAudioContext.instances.length, 1);
  assert.deepEqual(FakeAudioContext.instances[0].opts, { latencyHint: 'interactive' });
  audio.unlock();
  assert.equal(FakeAudioContext.instances.length, 1, 'only one context ever');
});

test('with user activation play() may create the context lazily', () => {
  const { audio, ctx } = rig({}, { hasUserActivation: () => true });
  audio.play('place');
  assert.equal(FakeAudioContext.instances.length, 1);
  assert.ok(ctx().stats.started > 0);
});

// ---- latency ------------------------------------------------------------------------------------

test('finger-tied sounds start exactly at ctx.currentTime, in the same call (synth and buffer paths)', async () => {
  for (const baked of [false, true]) {
    FakeAudioContext.reset();
    const r = baked ? bakedRig() : rig();
    if (baked) await bake(r);
    r.audio.unlock();
    const ctx = r.ctx();
    for (const name of FINGER) {
      ctx.currentTime += 0.4321; // let the previous sound finish; arbitrary, non-quantised time
      ctx.advance(0);
      r.tick(200);
      const before = ctx.sources.length;
      if (name === 'place') r.audio.handleEvents([placed(3)]);
      else r.audio.play(name);
      const mine = ctx.sources.slice(before);
      assert.ok(mine.length > 0, `${name} scheduled synchronously`);
      const first = Math.min(...mine.map((s) => s.startAt));
      assert.equal(first, ctx.currentTime, `${name} (${baked ? 'buffer' : 'synth'}) starts at currentTime, no padding`);
      if (baked) assert.ok(mine.every((s) => s.kind === 'buffer'), `${name} plays from its pre-rendered buffer`);
    }
  }
});

test('a clearing move: place and the first clear note start at the move instant; the phrase is tight', async () => {
  const r = bakedRig();
  await bake(r);
  r.audio.unlock();
  const ctx = r.ctx();
  ctx.currentTime = 7.25;
  const before = ctx.sources.length;
  r.audio.handleEvents([placed(4), cleared(2, 4), { type: 'stars', collected: 2, gained: 2, total: 2, cells: [] }]);
  const mine = ctx.sources.slice(before);
  const starts = mine.map((s) => s.startAt - 7.25);
  assert.ok(starts.filter((t) => t === 0).length >= 2, 'place + first clear note at offset 0');
  assert.ok(Math.max(...starts) <= 0.3, `last note of the move starts ${Math.max(...starts).toFixed(3)} s after it`);
  const lastStop = Math.max(...mine.map((s) => s.stopAt ?? (s.startAt + s.buffer.duration))) - 7.25;
  assert.ok(lastStop <= 0.9, `scheduled tail ${lastStop.toFixed(3)} s`);
});

test('haptic is issued before any audio node is created, in the same call', () => {
  const r = rig();
  r.audio.unlock();
  const ctx = r.ctx();
  const orig = ctx.createGain.bind(ctx);
  ctx.createGain = () => { r.order.push('node'); return orig(); };
  r.order.length = 0;
  r.audio.handleEvents([placed(4), cleared(1, 1)]);
  assert.equal(r.order[0], 'vibrate');
  assert.ok(r.order.includes('node'));
  r.order.length = 0;
  r.tick(500);
  r.audio.play('snap');
  assert.equal(r.order[0], 'vibrate');
});

// ---- rapid play ---------------------------------------------------------------------------------

test('ten clearing moves in three seconds: each clear starts at once, the previous phrase fades out', async () => {
  const r = bakedRig();
  await bake(r);
  r.audio.unlock();
  const ctx = r.ctx();
  const moves = [];
  for (let i = 0; i < 10; i++) {
    const t = ctx.currentTime;
    const gainsBefore = new Set(ctx.nodes.filter((n) => n.kind === 'gain'));
    const before = ctx.sources.length;
    r.audio.handleEvents([placed(3), cleared(1 + (i % 2), i + 1)]);
    const mine = ctx.sources.slice(before);
    const phrase = ctx.nodes.filter((n) => n.kind === 'gain' && !gainsBefore.has(n))[0]; // first new gain = phrase
    moves.push({ t, mine, phrase });
    assert.equal(Math.min(...mine.map((s) => s.startAt)), t, `move ${i}: no delay`);
    if (i > 0) {
      const prev = moves[i - 1];
      const ev = prev.phrase.gain.events;
      const ramp = ev.find((e) => e[0] === 'lin' && e[1] === 0);
      assert.ok(ramp, `move ${i - 1} phrase faded`);
      assert.ok(Math.abs(ramp[2] - (t + MOVE_FADE)) < 1e-9, 'fade ends MOVE_FADE after the new move');
      for (const s of prev.mine) {
        // The previous move's place thunk is a finger sound, not part of its phrase: it just ends.
        if (s.stopAt === null && s.kind === 'buffer' && s.startAt + s.buffer.duration <= prev.t + 0.3) continue;
        const stop = s.stopAt ?? Infinity;
        assert.ok(stop <= t + MOVE_FADE + 0.011, `move ${i - 1} voice stops by ${stop.toFixed(3)} (≤ ${(t + MOVE_FADE).toFixed(3)})`);
      }
    }
    ctx.advance(0.3);
  }
  ctx.advance(5);
  assert.equal(ctx.liveSources().length, 0);
  assert.equal(r.audio.debug().moves, 0, 'phrase gains released');
  assert.equal(r.audio.debug().voices, 0);
});

test('an achievement earned by a move joins that move just after its landing', async () => {
  const r = bakedRig();
  await bake(r);
  r.audio.unlock();
  const ctx = r.ctx();
  ctx.currentTime = 3;
  r.audio.handleEvents([placed(4), cleared(1, 1)]);
  const before = ctx.sources.length;
  r.audio.play('achievement');
  const starts = ctx.sources.slice(before).map((s) => s.startAt);
  const expect = 3 + clearLanding({ lines: 1 }) + ACHIEVEMENT_AFTER;
  assert.ok(Math.abs(Math.min(...starts) - expect) < 1e-9, `achievement at ${Math.min(...starts)} vs ${expect}`);
  // Much later (no recent move): it plays at once, on its own.
  ctx.advance(2);
  const b2 = ctx.sources.length;
  r.audio.play('achievement');
  assert.equal(Math.min(...ctx.sources.slice(b2).map((s) => s.startAt)), ctx.currentTime);
});

test('end-of-game and new-best moments are never cut short by a later move', () => {
  const r = rig();
  r.audio.unlock();
  const ctx = r.ctx();
  r.audio.play('newBest');
  const nb = ctx.sources.slice();
  const stops = nb.map((s) => s.stopAt);
  ctx.advance(0.1);
  r.audio.handleEvents([placed(4), cleared(2, 2)]);
  assert.deepEqual(nb.map((s) => s.stopAt), stops, 'newBest untouched');
});

test('snaps: ≥ SNAP_MIN_GAP_MS apart or dropped; at most two ring at once; 2 nodes each', async () => {
  const r = bakedRig();
  await bake(r);
  r.audio.unlock();
  const ctx = r.ctx();
  ctx.currentTime = 1;
  const nodes0 = ctx.stats.created;
  r.audio.play('snap');
  assert.equal(ctx.stats.created - nodes0, 2, 'buffer source + gain');
  const n1 = ctx.sources.length;
  r.tick(SNAP_MIN_GAP_MS - 1);
  r.audio.play('snap');
  assert.equal(ctx.sources.length, n1, 'too soon: dropped');
  for (let i = 0; i < 5; i++) {
    r.tick(SNAP_MIN_GAP_MS + 2);
    ctx.currentTime += 0.002; // the snaps overlap in context time
    r.audio.play('snap');
  }
  const snaps = ctx.sources.filter((s) => s.kind === 'buffer' && s.startAt >= 1);
  const now = ctx.currentTime;
  const ringing = snaps.filter((s) => (s.stopAt ?? Infinity) > now + 0.02);
  assert.ok(ringing.length <= 2, `${ringing.length} snaps ringing`);
  const choked = snaps.filter((s) => s.stopAt !== null);
  assert.ok(choked.length >= 3, 'older snaps choked');
  // Choke is a fade, not a cut.
  const g = ctx.nodes.filter((n) => n.kind === 'gain' && n.gain.events.some((e) => e[0] === 'lin' && e[1] === 0));
  assert.ok(g.length >= 3);
});

test('fast drag: snap level drops as snaps speed up, back to full when slow', async () => {
  const r = bakedRig();
  await bake(r);
  r.audio.unlock();
  const ctx = r.ctx();
  const levels = [];
  for (const gap of [500, 30, 30, 200]) {
    r.tick(gap);
    ctx.currentTime += gap / 1000;
    const before = ctx.nodes.length;
    r.audio.play('snap');
    levels.push(ctx.nodes.slice(before).find((n) => n.kind === 'gain').gain.value);
  }
  assert.ok(levels[1] < levels[0] * 0.75 && levels[2] < levels[0] * 0.75);
  assert.equal(levels[3], levels[0]);
});

test('nodes are disconnected and voices released after they finish (no leaks)', async () => {
  for (const baked of [false, true]) {
    FakeAudioContext.reset();
    const r = baked ? bakedRig() : rig();
    if (baked) await bake(r);
    r.audio.unlock();
    const ctx = r.ctx();
    for (let i = 0; i < 200; i++) {
      r.tick(50);
      r.audio.play('snap');
      r.audio.handleEvents([placed(3), cleared(1, 1 + (i % 9))]);
      if (i % 7 === 0) r.audio.play('achievement');
      ctx.advance(0.05);
    }
    ctx.advance(10);
    assert.equal(ctx.liveSources().length, 0);
    assert.equal(r.audio.debug().voices, 0);
    assert.equal(r.audio.debug().moves, 0);
    const voiceNodes = ctx.nodes.filter((n) => n.kind === 'osc' || (n.kind === 'buffer' && n.buffer?.length > 1));
    assert.ok(voiceNodes.every((n) => n.disconnected), `${baked ? 'buffer' : 'synth'} path disconnects`);
  }
});

test('simultaneous voices are capped', () => {
  const { audio, ctx } = rig();
  audio.unlock();
  for (let i = 0; i < 30; i++) audio.handleEvents(burst); // no time passes
  for (let i = 0; i < 30; i++) audio.play('gameOver');
  assert.ok(audio.debug().voices <= MAX_VOICES + 10, `${audio.debug().voices} voices`);
  ctx().advance(10);
  assert.equal(audio.debug().voices, 0);
});

// ---- context start-up and state ---------------------------------------------------------------

/** A context whose resume() resolves only when the test says so. */
function slowStart() {
  let release = null;
  class Slow extends FakeAudioContext {
    resume() {
      this.stats.resumeCalls++;
      return new Promise((res) => { release = () => { this._setState('running'); res(); }; });
    }
  }
  return { Slow, start: () => release && release() };
}

test('first touch: a sound requested while the context starts is scheduled, and plays if it starts in time', async () => {
  FakeAudioContext.initialState = 'suspended';
  const { Slow, start } = slowStart();
  const r = rig({}, { AudioContext: Slow });
  r.audio.unlock(); // inside the gesture
  r.audio.play('pickup'); // same gesture, context still 'suspended'
  const ctx = r.ctx();
  assert.ok(ctx.sources.some((s) => s.startAt === 0 && s.kind === 'osc'), 'scheduled at the context\'s first instant');
  assert.equal(r.audio.debug().gatePending, true);
  start(); // context runs within the window
  await flush();
  assert.equal(r.audio.debug().gatePending, false);
  r.timers.runAll(); // the expiry timer (if any) must not drop it now
  assert.equal(r.audio.debug().gateDropped, 0);
  const gate = ctx.nodes.find((n) => n.kind === 'gain' && n.gain.events.length === 0 && n.outputs.size === 1 && !n.disconnected);
  assert.ok(gate, 'gate still connected');
});

test('first touch that cannot start audio: the touch-up retries, and the drop is heard', async () => {
  FakeAudioContext.initialState = 'suspended';
  let allowed = false;
  class Picky extends FakeAudioContext {
    resume() {
      this.stats.resumeCalls++;
      if (!allowed) return new Promise(() => {}); // touch-down: no activation, never settles
      this._setState('running');
      return Promise.resolve();
    }
  }
  const r = rig({}, { AudioContext: Picky });
  r.audio.unlock(); // pointerdown
  r.audio.play('pickup');
  assert.ok(r.target.listeners.get('pointerup')?.size && r.target.listeners.get('touchend')?.size, 'armed for touch-up');
  r.timers.runAll(); // pickup waited too long: dropped, never late
  assert.equal(r.audio.debug().gateDropped, 1);
  allowed = true;
  r.target.dispatch('pointerup'); // the drop's gesture (capture listener runs before the game's handler)
  const before = r.ctx().sources.length;
  r.audio.handleEvents([placed(4)]);
  assert.equal(r.ctx().state, 'running');
  const placeSrcs = r.ctx().sources.slice(before);
  assert.ok(placeSrcs.length > 0, 'the drop is scheduled');
  assert.equal(Math.min(...placeSrcs.map((x) => x.startAt)), r.ctx().currentTime);
  await flush();
  assert.equal(r.target.count(), 0, 'listeners removed once running');
});

test('a context that does not start within PENDING_MS never plays the waiting sound late', async () => {
  FakeAudioContext.initialState = 'suspended';
  const { Slow, start } = slowStart();
  const r = rig({}, { AudioContext: Slow });
  r.audio.unlock();
  r.audio.play('pickup');
  assert.ok([...r.timers.pending.values()].some((t) => t.ms === PENDING_MS));
  r.timers.runAll(); // PENDING_MS elapse, still suspended
  assert.equal(r.audio.debug().gateDropped, 1);
  const dropped = r.ctx().nodes.filter((n) => n.kind === 'gain' && n.disconnected && n.gain.value === 0);
  assert.ok(dropped.length >= 1, 'gate disconnected and muted');
  start();
  await flush();
  // Later sounds play normally.
  const before = r.ctx().sources.length;
  r.audio.play('snap');
  assert.ok(r.ctx().sources.length > before);
  assert.equal(r.audio.debug().gatePending, false);
});

test('a blocked context (resume rejected, no gesture) never plays a backlog when it finally starts', async () => {
  FakeAudioContext.initialState = 'suspended';
  class Stubborn extends FakeAudioContext { resume() { this.stats.resumeCalls++; return Promise.reject(new Error('no gesture')); } }
  const { audio, ctx, tick, timers } = rig({}, { AudioContext: Stubborn });
  audio.unlock();
  await flush();
  for (let i = 0; i < 5; i++) {
    tick(2000);
    audio.play('clear');
    audio.handleEvents(burst);
    await flush();
    timers.runAll(); // PENDING_MS pass without the context running
  }
  assert.ok(ctx().stats.resumeCalls >= 2, 'keeps trying to resume');
  assert.equal(audio.debug().gatePending, false);
  const gates = ctx().nodes.filter((n) => n.kind === 'gain' && n.disconnected && n.gain.value === 0);
  assert.equal(gates.length, audio.debug().gateDropped, 'every waiting batch was cut off from the output');
  assert.ok(audio.debug().gateDropped >= 1);
  // Nothing was ever connected to the live bus while blocked: every sfx path ends in a dropped gate.
  const sfxBus = ctx().nodes.filter((n) => n.kind === 'gain')[1];
  const reachesBus = (n, seen = new Set()) => {
    if (n === sfxBus) return true;
    if (seen.has(n) || n.disconnected) return false;
    seen.add(n);
    for (const o of n.outputs || []) if (reachesBus(o, seen)) return true;
    return false;
  };
  assert.ok(ctx().sources.every((s) => !reachesBus(s)), 'no source can reach the output');
});

test('sfx off: no sound nodes, but haptics still fire; haptics off: no vibrate', () => {
  const r = rig({ sfx: false });
  r.audio.unlock();
  const started = r.ctx().stats.started;
  r.audio.handleEvents(burst);
  r.audio.play('place');
  assert.equal(r.ctx().stats.started, started);
  assert.ok(r.vib.length >= 1);
  const q = rig({ haptics: false });
  q.audio.unlock();
  q.audio.handleEvents(burst);
  q.audio.play('snap');
  assert.equal(q.vib.length, 0);
  assert.ok(q.ctx().stats.started > 0);
});

test('one haptic per event batch, the strongest one', () => {
  const { audio, vib } = rig();
  audio.handleEvents(burst);
  assert.equal(vib.length, 1);
  assert.deepEqual(vib[0], [30, 40, 30, 40, 30, 60, 110]);
});

test('refreshSettings applies volume and sfx toggle live, without clicks (ramped)', () => {
  const { audio, settings, ctx } = rig({ volume: 0.5 });
  audio.unlock();
  const gains = ctx().nodes.filter((n) => n.kind === 'gain');
  const master = gains.find((g) => g.gain.value === volumeToGain(0.5));
  assert.ok(master, 'master gain starts at volume curve');
  settings.volume = 1;
  audio.refreshSettings();
  const ev = master.gain.events.at(-1);
  assert.equal(ev[0], 'target', 'volume change is smoothed');
  assert.equal(ev[1], 1);
  settings.sfx = false;
  audio.refreshSettings();
  assert.ok(gains.some((g) => g.gain.events.some((e) => e[0] === 'target' && e[1] === 0)), 'sfx bus faded out');
});

test('getSettings that throws or returns junk falls back to defaults', () => {
  const vib = [];
  const audio = createAudio({
    getSettings: () => { throw new Error('meta not ready'); },
    deps: { AudioContext: FakeAudioContext, OfflineAudioContext: null, vibrate: (p) => { vib.push(p); return true; }, now: () => 0,
      target: null, hasUserActivation: () => false, setTimeout: () => 0, clearTimeout: () => {} },
  });
  audio.unlock();
  audio.play('place');
  audio.refreshSettings();
  assert.ok(FakeAudioContext.instances[0].stats.started > 0);
  assert.equal(vib.length, 1);
  const a2 = createAudio({ getSettings: () => ({ volume: 'loud', sfx: true }), deps: { AudioContext: FakeAudioContext, OfflineAudioContext: null, target: null } });
  a2.unlock();
  a2.play('ui');
  const a3 = createAudio(); // no options at all, Node has no AudioContext
  a3.unlock();
  a3.play('clear');
  a3.handleEvents(burst);
});

test('music needs setMusic(true) AND settings.music; it schedules bars and fades out on stop', () => {
  const { audio, settings, timers, ctx } = rig({ music: false });
  audio.unlock();
  audio.setMusic(true);
  assert.equal(audio.debug().musicPlaying, false, 'settings.music off wins');
  settings.music = true;
  audio.refreshSettings();
  assert.equal(audio.debug().musicPlaying, true);
  const started = ctx().stats.started;
  assert.ok(started > 0, 'first bar scheduled immediately');
  ctx().advance(3);
  timers.runAll();
  assert.ok(ctx().stats.started > started, 'look-ahead scheduler keeps adding bars');
  audio.setMusic(false);
  assert.equal(audio.debug().musicPlaying, false);
  timers.runAll(); // fade-out completes, remaining music voices released
  ctx().advance(0.1);
  ctx().advance(10);
  assert.equal(audio.debug().voices, 0);
});

test('suspend/resume: context suspended, scheduler paused, resumed after', () => {
  const { audio, settings, timers, ctx } = rig({ music: true });
  audio.unlock();
  audio.setMusic(true);
  audio.suspend();
  assert.equal(ctx().state, 'suspended');
  assert.equal(timers.pending.size, 0, 'no music timer while hidden');
  const started = ctx().stats.started;
  audio.play('clear');
  assert.equal(ctx().stats.started, started, 'no sounds while suspended');
  audio.resume();
  assert.equal(ctx().state, 'running');
  assert.ok(timers.pending.size >= 1, 'music scheduler restarted');
  settings.music = false;
  audio.refreshSettings();
  assert.equal(audio.debug().musicPlaying, false);
});

test('iOS interruption: resume is retried on the next user gesture', async () => {
  const { audio, ctx, target } = rig();
  audio.unlock();
  ctx()._setState('interrupted');
  assert.ok(target.count() > 0, 'gesture listeners armed');
  assert.equal(audio.debug().gestureArmed, true);
  target.dispatch('touchend');
  await Promise.resolve();
  assert.equal(ctx().state, 'running');
  assert.equal(target.count(), 0, 'listeners removed once running');
});

test('iOS interruption with a resume() that never settles: a later gesture still retries', async () => {
  class Hanging extends FakeAudioContext {
    resume() { this.stats.resumeCalls++; if (this.stats.resumeCalls < 3) return new Promise(() => {}); return super.resume(); }
  }
  const { audio, ctx, target, tick } = rig({}, { AudioContext: Hanging });
  audio.unlock();
  ctx()._setState('interrupted');
  audio.play('snap'); // outside a gesture: resume() hangs
  tick(10);
  audio.play('snap');
  target.dispatch('touchend'); // gesture forces a fresh resume()
  await flush();
  target.dispatch('touchend');
  await flush();
  assert.equal(ctx().state, 'running');
});

test('an explicit suspend() does not arm gesture resume', () => {
  const { audio, ctx, target } = rig();
  audio.unlock();
  audio.suspend();
  assert.equal(ctx().state, 'suspended');
  assert.equal(target.count(), 0);
});

test('every SFX schedules sources after unlock, all start now or later and stop', async () => {
  const r = bakedRig();
  await bake(r);
  r.audio.unlock();
  const ctx = r.ctx();
  for (const n of ALL) {
    const before = ctx.sources.length;
    r.tick(500);
    r.audio.play(n, { lines: 3, combo: 4, count: 2 });
    const mine = ctx.sources.slice(before);
    assert.ok(mine.length > 0, `${n} produced no sources`);
    for (const s of mine) {
      assert.ok(s.startAt >= ctx.currentTime, `${n} starts in the past`);
      const end = s.stopAt ?? (s.startAt + s.buffer.duration / s.playbackRate.value);
      assert.ok(end > s.startAt, `${n} never stops`);
      assert.ok(end - ctx.currentTime < 2.5, `${n} rings too long`);
    }
    ctx.advance(3);
  }
});

test('unknown names and junk params never throw', () => {
  const { audio } = rig();
  audio.unlock();
  for (const n of [undefined, null, 3, 'constructor', '__proto__', 'toString', 'CLEAR']) audio.play(n);
  for (const p of [null, 7, 'x', { lines: Infinity, combo: -Infinity }, { count: 1e9 }]) audio.play('clear', p);
  audio.handleEvents('nope');
  audio.handleEvents([{ type: 'cleared' }, { type: 'stars' }, { type: 'placed' }]);
});
