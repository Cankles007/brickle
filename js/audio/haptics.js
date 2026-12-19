// Haptic patterns and a rate limiter around navigator.vibrate. Pure apart from the injected
// `vibrate` function, so it is testable in Node.

/**
 * pattern: vibrate() pattern in ms (on, off, on, …). priority: higher wins while a pattern runs;
 * ticks (priority <= 1) are also spaced by `gap` ms so rapid snapping never becomes a buzz.
 * Haptics are always fired first, synchronously, in the same call as the sound — never queued.
 * A drag across the board snaps every ~30 ms; a 6 ms tick at most every 60 ms reads as distinct
 * ticks (≈16/s) rather than one long rumble.
 */
export const HAPTICS = {
  tick: { pattern: [6], priority: 0, gap: 60 },
  place: { pattern: [12], priority: 1, gap: 60 },
  soft: { pattern: [10, 50, 10], priority: 1, gap: 120 },
  clear1: { pattern: [22], priority: 2 },
  clear2: { pattern: [24, 40, 30], priority: 3 },
  clear3: { pattern: [26, 40, 30, 40, 36], priority: 4 },
  clear4: { pattern: [28, 36, 30, 36, 34, 36, 48], priority: 5 },
  stuck: { pattern: [18, 70, 18], priority: 3 },
  achievement: { pattern: [16, 50, 30], priority: 3 },
  newBest: { pattern: [24, 50, 24, 50, 60], priority: 5 },
  allClear: { pattern: [30, 40, 30, 40, 30, 60, 110], priority: 6 },
  gameOver: { pattern: [50, 90, 70, 110, 120], priority: 6 },
};

/** Which haptic (if any) goes with a sound. */
export function hapticFor(name, params) {
  switch (name) {
    case 'pickup':
    case 'snap':
    case 'ui':
      return 'tick';
    case 'place':
    case 'swap':
      return 'place';
    case 'invalid':
    case 'hint':
      return 'soft';
    case 'clear': {
      const lines = Math.max(1, Math.floor(Number(params?.lines) || 1));
      return lines >= 4 ? 'clear4' : `clear${lines}`;
    }
    case 'stuck':
    case 'achievement':
    case 'newBest':
    case 'allClear':
    case 'gameOver':
      return name;
    default:
      return null; // combo, star, deal ride on the clear/place haptic of the same batch
  }
}

/** Pick the strongest of several haptic keys (null-safe). */
export function strongestHaptic(keys) {
  let best = null;
  for (const k of keys) {
    if (!k || !HAPTICS[k]) continue;
    if (!best || HAPTICS[k].priority > HAPTICS[best].priority) best = k;
  }
  return best;
}

export function patternLength(pattern) {
  return pattern.reduce((a, b) => a + b, 0);
}

/**
 * @param {{ vibrate: ((p: number[]) => any) | null, now: () => number }} deps  now() in ms
 * @returns {{ fire(key: string|null, enabled: boolean): boolean, reset(): void }}
 */
export function createHaptics({ vibrate, now }) {
  let busyUntil = -Infinity;
  let busyPriority = -1;
  const lastByKey = new Map();

  function fire(key, enabled) {
    if (!enabled || !vibrate || !key) return false;
    const h = HAPTICS[key];
    if (!h) return false;
    const t = now();
    // A running pattern of higher priority is never interrupted by a lesser one.
    if (t < busyUntil && h.priority < busyPriority) return false;
    if (h.gap) {
      const last = lastByKey.get(key);
      if (last !== undefined && t - last < h.gap) return false;
      // Ticks also never cut into a same-priority pattern that is still running.
      if (t < busyUntil && h.priority <= busyPriority) return false;
    }
    let ok = false;
    try {
      ok = vibrate(h.pattern.slice()) !== false;
    } catch {
      ok = false;
    }
    if (!ok) return false;
    lastByKey.set(key, t);
    busyUntil = t + patternLength(h.pattern);
    busyPriority = h.priority;
    return true;
  }

  function reset() {
    busyUntil = -Infinity;
    busyPriority = -1;
    lastByKey.clear();
  }

  return { fire, reset };
}
