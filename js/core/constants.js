// Brickle core constants. Values are part of the architecture contract.

export const BOARD_SIZE = 8;
export const TRAY_SIZE = 3;
export const HUE_COUNT = 7;      // tile colours are 1..7; 0 means empty
export const SWAP_COST = 3;
export const HINT_COST = 1;
export const MAX_STARS = 9;
export const COMBO_WINDOW = 3;   // placements in a row without a clear that end a combo
export const ALL_CLEAR_BONUS = 300;
export const COMBO_CAP = 10;     // the combo multiplier used for points never exceeds this
export const STAR_CHANCE = 0.22; // chance a dealt piece carries one star
