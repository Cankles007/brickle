// HUD controller: score roll-up, best, stars, combo indicator, Hint/Swap state.
// Writes only what changed and never reads layout, so it is safe to run during a drag.
// Every animation is a CSS class on transform/opacity.

import { COMBO_WINDOW, COMBO_CAP, SWAP_COST, HINT_COST, MAX_STARS } from '../core/constants.js';
import { formatNumber, rollupDuration, rollupValue, comboInfo, comboLabel } from './format.js';

// Collected stars fly from the board to the counter (renderer animation); the count ticks when
// they land.
const STAR_FLY_MS = 560;
const ONE_SHOTS = ['is-bump', 'is-nope', 'is-gain', 'is-spend', 'is-fresh'];

/**
 * @param {{ reducedMotion: () => boolean }} env
 */
export function createHud(env) {
  const $ = (id) => document.getElementById(id);
  const el = {
    score: $('hud-score'),
    best: $('hud-best'),
    bestText: $('hud-best-text'),
    stars: $('hud-stars'),
    starsN: $('hud-stars-n'),
    combo: $('hud-combo'),
    comboX: $('hud-combo-x'),
    comboLeft: Array.from($('hud-combo').querySelectorAll('i')),
    swap: $('btn-swap'),
    swapLabel: $('swap-label'),
    hint: $('btn-hint'),
  };

  // What is on screen now, so updates skip untouched nodes.
  const shown = { score: -1, bestText: '', isNew: false, stars: -1, combo: -1, max: false, left: -1, last: false,
    swapOff: null, hintOff: null, stuck: false, swapMode: false };

  let bestBase = 0; // best for this mode when the game was loaded
  let bestLabel = 'Best';
  const roll = { from: 0, to: 0, t0: 0, dur: 0, raf: 0 };
  let starTimer = 0;
  let swapMode = false;
  let lastState = null;

  // ---- score -------------------------------------------------------------------------------

  function writeScore(v) {
    if (v === shown.score) return;
    shown.score = v;
    el.score.textContent = formatNumber(v);
    const isNew = bestBase > 0 && v > bestBase;
    const best = Math.max(bestBase, v);
    // Nothing to beat yet on a first game: leave the line empty rather than show "Best 0".
    const text = isNew ? 'New best!' : bestBase > 0 ? `${bestLabel} ${formatNumber(best)}` : '';
    if (text !== shown.bestText) {
      el.best.classList.toggle('is-empty', !text);
      shown.bestText = text;
      el.bestText.textContent = text;
    }
    if (isNew !== shown.isNew) {
      shown.isNew = isNew;
      el.best.classList.toggle('is-new', isNew);
      if (isNew) oneShot(el.best, 'is-fresh');
    }
  }

  function step(now) {
    const t = roll.dur > 0 ? (now - roll.t0) / roll.dur : 1;
    writeScore(rollupValue(roll.from, roll.to, t));
    roll.raf = t < 1 ? requestAnimationFrame(step) : 0;
  }

  function rollTo(value, animate) {
    if (!animate || env.reducedMotion() || shown.score < 0) {
      if (roll.raf) cancelAnimationFrame(roll.raf);
      roll.raf = 0;
      writeScore(value);
      return;
    }
    roll.from = shown.score;
    roll.to = value;
    roll.t0 = performance.now();
    roll.dur = rollupDuration(value - shown.score);
    if (!roll.raf) roll.raf = requestAnimationFrame(step);
  }

  // ---- stars -------------------------------------------------------------------------------

  function writeStars(n, effect) {
    const count = Math.max(0, Math.min(MAX_STARS, n | 0));
    if (count === shown.stars) return;
    shown.stars = count;
    el.starsN.textContent = String(count);
    el.stars.setAttribute('aria-label', count === 1 ? '1 star' : `${count} stars`);
    if (effect) oneShot(el.stars, effect);
  }

  // ---- combo -------------------------------------------------------------------------------

  function writeCombo(state, bump) {
    const info = comboInfo(state ? state.combo : 0, state ? state.sinceClear : 0, COMBO_WINDOW);
    // One clear is not a combo yet: the indicator appears from ×2.
    const mult = info.active && info.multiplier >= 2 ? info.multiplier : 0;
    if (mult !== shown.combo) {
      const was = shown.combo;
      shown.combo = mult;
      // The pill shows the multiplier that scores (capped), and a "max" badge at the cap.
      const label = comboLabel(mult, COMBO_CAP);
      if (mult) el.comboX.textContent = label.text;
      if (label.max !== shown.max) {
        shown.max = label.max;
        el.combo.classList.toggle('is-max', label.max);
      }
      el.combo.classList.toggle('is-on', mult > 0);
      if (mult > 0 && was > 0 && bump) oneShot(el.combo, 'is-bump');
    }
    if (info.movesLeft !== shown.left) {
      shown.left = info.movesLeft;
      for (let i = 0; i < el.comboLeft.length; i++) el.comboLeft[i].classList.toggle('is-on', i < info.movesLeft);
    }
    if (info.lastChance !== shown.last) {
      shown.last = info.lastChance;
      el.combo.classList.toggle('is-last', info.lastChance);
    }
  }

  // ---- power-ups ---------------------------------------------------------------------------

  function writeActions(state) {
    const playing = !!state && state.status === 'playing';
    const stars = state ? state.stars : 0;
    const swapOff = !swapMode && !(playing && stars >= SWAP_COST);
    // Stuck: nothing fits, so a hint cannot help (the tap explains and points at Swap).
    const hintOff = swapMode || !(playing && stars >= HINT_COST) || (playing && !!state.stuck);
    if (swapOff !== shown.swapOff) {
      shown.swapOff = swapOff;
      el.swap.setAttribute('aria-disabled', String(swapOff));
    }
    if (hintOff !== shown.hintOff) {
      shown.hintOff = hintOff;
      el.hint.setAttribute('aria-disabled', String(hintOff));
    }
    const stuck = playing && !!state.stuck && !swapMode;
    if (stuck !== shown.stuck) {
      shown.stuck = stuck;
      el.swap.classList.toggle('is-stuck', stuck);
    }
    if (swapMode !== shown.swapMode) {
      shown.swapMode = swapMode;
      el.swap.classList.toggle('is-active', swapMode);
      el.swap.setAttribute('aria-pressed', String(swapMode));
      el.swap.setAttribute('aria-label', swapMode ? 'Cancel swap' : 'Swap, costs 3 stars');
      el.swapLabel.textContent = swapMode ? 'Cancel' : 'Swap';
    }
  }

  function oneShot(node, cls) {
    if (env.reducedMotion()) return;
    restartClass(node, cls);
  }

  return {
    /** Full refresh with no animation (new game / restore). */
    sync(state, best, label = 'Best') {
      clearTimeout(starTimer);
      starTimer = 0;
      lastState = state;
      bestBase = Math.max(0, best | 0);
      bestLabel = label;
      shown.score = -1;
      shown.bestText = null;
      rollTo(state ? state.score : 0, false);
      writeStars(state ? state.stars : 0, null);
      writeCombo(state, false);
      writeActions(state);
    },

    /** Events from one action, already applied to `state`. */
    update(events, state) {
      lastState = state;
      let scored = false;
      let cleared = false;
      let gained = false;
      let spent = false;
      for (const e of events) {
        if (e.type === 'score') scored = true;
        else if (e.type === 'cleared') cleared = true;
        else if (e.type === 'stars' && e.gained > 0) gained = true;
        else if (e.type === 'swap' || e.type === 'hint') spent = true;
        else if (e.type === 'invalid') {
          if (e.action === 'swap') nope(el.swap);
          if (e.action === 'hint') nope(el.hint);
        }
      }
      if (scored) {
        rollTo(state.score, true);
        oneShot(el.score, 'is-bump');
      }
      writeCombo(state, cleared);
      if (spent) {
        clearTimeout(starTimer);
        starTimer = 0;
        writeStars(state.stars, 'is-spend');
      } else if (gained) {
        clearTimeout(starTimer);
        const land = () => {
          starTimer = 0;
          writeStars(lastState ? lastState.stars : 0, 'is-gain');
        };
        if (env.reducedMotion()) land();
        else starTimer = setTimeout(land, STAR_FLY_MS);
      } else if (!starTimer) {
        writeStars(state.stars, null);
      }
      writeActions(state);
    },

    setSwapMode(on) {
      swapMode = !!on;
      writeActions(lastState);
    },

    /** Shake a power-up button that cannot be used right now. */
    nope,

    get bestBase() {
      return bestBase;
    },
    starAnchor: () => el.stars.querySelector('.i'),
  };

  function nope(button) {
    oneShot(button, 'is-nope');
  }
}

/**
 * Restart a one-shot CSS animation class without forcing a synchronous layout: remove now, add
 * back two frames later, and drop it again when the animation ends.
 */
export function restartClass(node, cls) {
  if (node.classList.contains(cls)) {
    node.classList.remove(cls);
    requestAnimationFrame(() => requestAnimationFrame(() => node.classList.add(cls)));
  } else {
    node.classList.add(cls);
  }
  if (!node.__brickleEnd) {
    node.__brickleEnd = true;
    node.addEventListener('animationend', () => {
      for (const c of ONE_SHOTS) if (node.classList.contains(c)) node.classList.remove(c);
    });
  }
}
