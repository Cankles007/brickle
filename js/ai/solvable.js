// "Can every piece of this tray be placed, in some order, clears included?"
// Used by the simulator to judge the generator's fairness and by the bot's Swap policy.

import { arrayToBits, piecePlacements, fullRowMask, fullColByte } from './bits.js';

/**
 * @param {{ size: number, cells: number[] }} board
 * @param {({ cells: [number, number][] }|null)[]} pieces  null entries are ignored
 * @param {{ budget?: number }} [opts] node budget; past it the answer is `null` (unknown)
 * @returns {boolean|null}
 */
export function traySolvable(board, pieces, opts) {
  const { lo, hi } = arrayToBits(board.cells, board.size);
  const list = pieces.filter((p) => p && p.cells && p.cells.length).map(piecePlacements);
  let budget = opts && opts.budget ? opts.budget : 200000;
  const seen = new Set();

  function fits(P, blo, bhi) {
    const m = P.masks;
    for (let k = 0; k < P.count; k++) if (((blo & m[k * 4]) | (bhi & m[k * 4 + 1])) === 0) return true;
    return false;
  }

  function dfs(blo, bhi, rem) {
    let left = 0;
    let last = -1;
    for (let i = 0; i < list.length; i++) if (rem & (1 << i)) { left++; last = i; }
    if (left === 0) return true;
    if (left === 1) return fits(list[last], blo, bhi);
    const key = `${blo},${bhi},${rem}`;
    if (seen.has(key)) return false;
    seen.add(key);
    for (let i = 0; i < list.length; i++) {
      if (!(rem & (1 << i))) continue;
      const P = list[i];
      const m = P.masks;
      for (let k = 0; k < P.count; k++) {
        const mlo = m[k * 4];
        const mhi = m[k * 4 + 1];
        if ((blo & mlo) | (bhi & mhi)) continue;
        if (--budget < 0) throw BUDGET;
        let nlo = blo | mlo;
        let nhi = bhi | mhi;
        const colRep = fullColByte(nlo, nhi) * 0x01010101;
        nlo &= ~(fullRowMask(nlo) | colRep);
        nhi &= ~(fullRowMask(nhi) | colRep);
        if (dfs(nlo, nhi, rem & ~(1 << i))) return true;
      }
    }
    return false;
  }

  try {
    return dfs(lo, hi, (1 << list.length) - 1);
  } catch (e) {
    if (e === BUDGET) return null;
    throw e;
  }
}

const BUDGET = new Error('budget');
