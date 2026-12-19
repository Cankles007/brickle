// Seeded PRNG (mulberry32). The whole state is one uint32 so a game can be saved and resumed
// with exactly the same future deals.

/**
 * @typedef {{ next(): number, int(n: number): number, pick<T>(arr: T[]): T,
 *             getState(): number, setState(n: number): void }} Rng
 */

/**
 * @param {number} seed any number; coerced to uint32
 * @returns {Rng}
 */
export function createRng(seed = 0) {
  let a = (Number(seed) >>> 0) || 0;

  function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Integer in [0, n). */
  function int(n) {
    return Math.floor(next() * n);
  }

  function pick(arr) {
    return arr[int(arr.length)];
  }

  return {
    next,
    int,
    pick,
    getState: () => a,
    setState(n) {
      a = (Number(n) >>> 0) || 0;
    },
  };
}

/** A random uint32 for default seeds (not reproducible; uses crypto when available). */
export function randomSeed() {
  try {
    const c = globalThis.crypto;
    if (c && typeof c.getRandomValues === 'function') {
      return c.getRandomValues(new Uint32Array(1))[0] >>> 0;
    }
  } catch {
    // fall through
  }
  return Math.floor(Math.random() * 4294967296) >>> 0;
}
