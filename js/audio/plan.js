// Game events → what to play and when. Pure (no Web Audio), unit-tested in Node.
//
// Timing model (second pass): one batch of events is one move, and everything it triggers is laid
// out relative to the instant the move lands — there is no queue between moves any more.
//  - Finger-tied sounds (place, invalid) and the first note of the clear start at offset 0.
//  - Secondary flourishes (combo, star, allClear, a same-move achievement) are placed around the clear's
//    landing note, so the whole reward is one phrase that is over ~0.5 s after the move.
//  - The engine gives each move's reward phrase its own gain; the next rewarding move fades the
//    previous phrase out over MOVE_FADE while its own clear starts at once (see synth.js beginMove).
//  - 'moment' sounds (gameOver, newBest, stuck) are deliberate and are never cut short.

import { hapticFor, strongestHaptic } from './haptics.js';
import { clearLanding, soundGroup } from './sounds.js';

/** @typedef {{ name: string, params: object, at: number, group: 'move'|'moment'|null }} PlannedSound
 *  at = seconds after the move lands (context time offset; never a timer) */

/** Combo bubbles start this long before the clear's landing note, so the last bubble crowns it. */
export const COMBO_LEAD = 0.03;
/** Star bells and the all-clear bloom follow the landing note by this much. */
export const STAR_AFTER = 0.03;
export const ALLCLEAR_AFTER = 0.02;
/** An achievement earned by a move chimes just after that move's landing. */
export const ACHIEVEMENT_AFTER = 0.05;
/** A play() of a 'move' sound joins the current move if it landed less than this long ago. */
export const MOVE_JOIN_WINDOW = 0.25;
/** The new tray deals in after the placement; "stuck" follows the deal. */
export const DEAL_OFFSET = 0.16;
export const STUCK_OFFSET = 0.36;
export const GAME_OVER_OFFSET = 0.25;
/** How fast a superseded move's phrase fades out (linear, click-free). */
export const MOVE_FADE = 0.07;
/** Phrase gain by number of reward layers (clear, combo, star, allClear): stacked layers are trimmed
 *  so a big move stays below the limiter's knee instead of leaning on it. */
export function layerGain(layers) {
  return layers <= 1 ? 1 : layers === 2 ? 0.78 : 0.72;
}

/**
 * Map one batch of game events (one action) to sounds and a single haptic.
 * @param {any[]} events
 * @returns {{ sounds: PlannedSound[], haptic: string|null, land: number, move: boolean, gain: number }}
 *   land = offset of the clear's landing note (0 when nothing cleared); move = the batch has a
 *   reward phrase ('move' group sounds), so it supersedes the previous one; gain = phrase gain.
 */
export function planEvents(events) {
  const sounds = [];
  let land = 0;
  if (!Array.isArray(events)) return { sounds, haptic: null, land, move: false, gain: 1 };
  let cleared = false;
  const push = (name, params, at) => sounds.push({ name, params, at, group: soundGroup(name) });
  for (const ev of events) {
    if (!ev || typeof ev.type !== 'string') continue;
    switch (ev.type) {
      case 'invalid':
        push('invalid', {}, 0);
        break;
      case 'placed': {
        const cells = Array.isArray(ev.cells) ? ev.cells.length
          : Array.isArray(ev.piece?.cells) ? ev.piece.cells.length : 4;
        push('place', { cells }, 0);
        break;
      }
      case 'cleared': {
        const lines = Number(ev.lines) || ((ev.rows?.length || 0) + (ev.cols?.length || 0)) || 1;
        const combo = Math.max(1, Number(ev.combo) || 1);
        cleared = true;
        land = clearLanding({ lines });
        push('clear', { lines, combo }, 0);
        if (combo >= 2) push('combo', { combo }, Math.max(0, land - COMBO_LEAD));
        break;
      }
      case 'stars': {
        const count = Number(ev.collected) || Number(ev.gained) || 0;
        if (count > 0) push('star', { count, gained: Number(ev.gained) || 0 }, land + STAR_AFTER);
        break;
      }
      case 'allClear':
        push('allClear', {}, land + ALLCLEAR_AFTER);
        break;
      case 'trayRefilled':
        push('deal', {}, DEAL_OFFSET);
        break;
      case 'swap':
        push('swap', {}, 0);
        break;
      case 'hint':
        push('hint', {}, 0);
        break;
      case 'stuck':
        push('stuck', {}, cleared ? Math.max(STUCK_OFFSET, land + 0.2) : STUCK_OFFSET);
        break;
      case 'gameOver':
        push('gameOver', {}, GAME_OVER_OFFSET);
        break;
      // 'comboLost' and 'score' are intentionally silent: losing a combo should not feel like a
      // penalty, and the score is already carried by the clear sound.
      default:
        break;
    }
  }
  const haptic = strongestHaptic(sounds.map((s) => hapticFor(s.name, s.params)));
  const layers = sounds.filter((s) => s.group === 'move').length;
  return { sounds, haptic, land, move: layers > 0, gain: layerGain(layers) };
}

/**
 * Where a stand-alone play() of a 'move' sound goes (e.g. main.js plays 'achievement' right after
 * handleEvents for the move that earned it).
 * @param {{ t0: number, land: number, open: boolean } | null} current  the latest move phrase
 * @param {number} now  context time
 * @param {string} name
 * @returns {{ join: boolean, at: number }}  join the current phrase at context time `at`, or start a
 *   new phrase at `now`
 */
export function placeInMove(current, now, name) {
  if (name !== 'clear' && current && current.open && now - current.t0 <= MOVE_JOIN_WINDOW) {
    const slot = current.t0 + current.land + (name === 'achievement' ? ACHIEVEMENT_AFTER : STAR_AFTER);
    return { join: true, at: Math.max(now, slot) };
  }
  return { join: false, at: now };
}
