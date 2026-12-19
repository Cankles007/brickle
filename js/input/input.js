// createInput bound to the real layout helpers and board rules.
import { slotAtPoint, pieceOriginInSlot } from '../render/layout.js';
import { canPlace, validPlacements } from '../core/board.js';
import { createInputWith } from './controller.js';

const DEPS = Object.freeze({ slotAtPoint, pieceOriginInSlot, canPlace, validPlacements });

/**
 * @param {Parameters<typeof createInputWith>[1]} opts see docs/ARCHITECTURE.md › Input
 * @returns {{ setSwapMode(on: boolean): void, cancel(): void, destroy(): void }}
 */
export function createInput(opts) {
  return createInputWith(DEPS, opts);
}
