// The shape catalogue. Fixed orientations: every rotation/reflection that can be dealt is its own
// entry, so the player never rotates pieces.
//
// weight: relative base frequency (the generator reshapes it by board fill and difficulty).
// Families that come in several orientations share one family weight, split between them.
// tier: how hard a shape is to fit — 1 easy, 2 medium, 3 hard.

/** @typedef {[number, number]} Cell */
/** @typedef {{ id: string, cells: Cell[], rows: number, cols: number, weight: number, tier: 1|2|3 }} Shape */

// [id, tier, weight, art]. '#' = filled.
const DEFS = [
  // --- tier 1: small and easy -------------------------------------------------------------
  ['dot', 1, 4, ['#']],
  ['i2h', 1, 5, ['##']],
  ['i2v', 1, 5, ['#', '#']],
  ['i3h', 1, 6, ['###']],
  ['i3v', 1, 6, ['#', '#', '#']],
  ['o2', 1, 9, ['##', '##']],
  // small corners, named after where the elbow is
  ['c2tl', 1, 3.5, ['##', '#.']],
  ['c2tr', 1, 3.5, ['##', '.#']],
  ['c2bl', 1, 3.5, ['#.', '##']],
  ['c2br', 1, 3.5, ['.#', '##']],

  // --- tier 2: medium ---------------------------------------------------------------------
  ['i4h', 2, 5, ['####']],
  ['i4v', 2, 5, ['#', '#', '#', '#']],
  ['r23', 2, 5, ['###', '###']],
  ['r32', 2, 5, ['##', '##', '##']],
  // T, named after where the stem points
  ['tdn', 2, 2.5, ['###', '.#.']],
  ['tup', 2, 2.5, ['.#.', '###']],
  ['trt', 2, 2.5, ['#.', '##', '#.']],
  ['tlt', 2, 2.5, ['.#', '##', '.#']],
  // S / Z
  ['sh', 2, 2, ['.##', '##.']],
  ['sv', 2, 2, ['#.', '##', '.#']],
  ['zh', 2, 2, ['##.', '.##']],
  ['zv', 2, 2, ['.#', '##', '#.']],
  // L tetrominoes
  ['l4a', 2, 2, ['#.', '#.', '##']],
  ['l4b', 2, 2, ['.#', '.#', '##']],
  ['l4c', 2, 2, ['###', '#..']],
  ['l4d', 2, 2, ['###', '..#']],
  // short diagonals
  ['d2a', 2, 2, ['#.', '.#']],
  ['d2b', 2, 2, ['.#', '#.']],

  // --- tier 3: big and awkward ------------------------------------------------------------
  ['i5h', 3, 3.5, ['#####']],
  ['i5v', 3, 3.5, ['#', '#', '#', '#', '#']],
  ['o3', 3, 5, ['###', '###', '###']],
  // big corners (3×3 L), named after where the elbow is
  ['c3tl', 3, 2.5, ['###', '#..', '#..']],
  ['c3tr', 3, 2.5, ['###', '..#', '..#']],
  ['c3bl', 3, 2.5, ['#..', '#..', '###']],
  ['c3br', 3, 2.5, ['..#', '..#', '###']],
  ['d3a', 3, 1.5, ['#..', '.#.', '..#']],
  ['d3b', 3, 1.5, ['..#', '.#.', '#..']],
];

function fromArt(id, tier, weight, art) {
  const cells = [];
  for (let r = 0; r < art.length; r++) {
    for (let c = 0; c < art[r].length; c++) {
      if (art[r][c] === '#') cells.push(Object.freeze([r, c]));
    }
  }
  const rows = art.length;
  const cols = Math.max(...art.map((s) => s.length));
  return Object.freeze({ id, cells: Object.freeze(cells), rows, cols, weight, tier });
}

/** @type {readonly Shape[]} frozen; copy `cells` before handing them out as mutable data. */
export const SHAPES = Object.freeze(DEFS.map((d) => fromArt(...d)));

/** @type {Readonly<Record<string, Shape>>} */
export const SHAPE_BY_ID = Object.freeze(Object.fromEntries(SHAPES.map((s) => [s.id, s])));
