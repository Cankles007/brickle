// Scoring rules (see docs/ARCHITECTURE.md, "Scoring").

/** Points for putting a piece on the board: one per cell. */
export function placementPoints(piece) {
  return piece.cells.length;
}

/**
 * Points for clearing `lines` lines at once: 10 × lines² × combo.
 * @param {number} lines
 * @param {number} combo the combo value AFTER this clear (>= 1); no upper limit
 */
export function clearPoints(lines, combo) {
  if (lines <= 0) return 0;
  return 10 * lines * lines * Math.max(1, combo);
}
