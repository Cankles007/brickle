// Public API of Brickle's core rules. Pure logic, Node-importable, no DOM.

export {
  BOARD_SIZE, TRAY_SIZE, HUE_COUNT, SWAP_COST, HINT_COST, MAX_STARS, COMBO_WINDOW, ALL_CLEAR_BONUS,
  STAR_CHANCE, COMBO_CAP,
} from './constants.js';
export { SHAPES, SHAPE_BY_ID } from './shapes.js';
export { createRng } from './rng.js';
export {
  createBoard, cloneBoard, canPlace, placePiece, findClears, applyClears, previewPlacement,
  validPlacements, fitsAnywhere, isEmpty, filledCount,
} from './board.js';
export { placementPoints, clearPoints } from './scoring.js';
export { dealTray, dealRescue, isTraySolvable, difficultyFor } from './generator.js';
export { Game, SAVE_VERSION } from './game.js';
