// Scoring rules (see docs/ARCHITECTURE.md, "Scoring").

import { COMBO_CAP } from './constants.js';

/** Points for putting a piece on the board: one per cell. */
export function placementPoints(piece) {
  return piece.cells.length;
}

/**
 * Points for clearing `lines` lines at once.
 * The multiplier is the combo capped at COMBO_CAP, so a long streak keeps paying well but score
 * grows linearly with game length instead of exploding (and a best score stays comparable).
 * @param {number} lines
 * @param {number} combo the combo value AFTER this clear (>= 1); may exceed COMBO_CAP
 */
export function clearPoints(lines, combo) {
  if (lines <= 0) return 0;
  return 10 * lines * lines * Math.min(COMBO_CAP, Math.max(1, combo));
}
