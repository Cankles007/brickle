// HUD controller: score roll-up, best and the combo indicator.
// Writes only what changed and never reads layout, so it is safe to run during a drag.
// Every animation is a CSS class on transform/opacity.

import { COMBO_WINDOW } from '../core/constants.js';
import { formatNumber, rollupDuration, rollupValue, comboInfo } from './format.js';

const ONE_SHOTS = ['is-bump', 'is-fresh'];

/**
 * @param {{ reducedMotion: () => boolean }} env
 */
export function createHud(env) {
  const $ = (id) => document.getElementById(id);
  const el = {
    score: $('hud-score'),
    best: $('hud-best'),
    bestLabel: $('hud-best-label'),
    bestText: $('hud-best-text'),
    combo: $('hud-combo'),
    comboX: $('hud-combo-x'),
    comboLeft: Array.from($('hud-combo').querySelectorAll('i')),
  };

  // What is on screen now, so updates skip untouched nodes.
  const shown = { score: -1, size: '', bestText: '', isNew: false, combo: -1, left: -1, last: false };

  let bestBase = 0; // best for this mode when the game was loaded
  const roll = { from: 0, to: 0, t0: 0, dur: 0, raf: 0 };

  // ---- score -------------------------------------------------------------------------------

  function writeScore(v) {
    if (v === shown.score) return;
    shown.score = v;
    const scoreText = formatNumber(v);
    el.score.textContent = scoreText;
    // A score too long for a narrow phone at full size steps down once.
    const size = scoreText.length >= 10 ? 'xl' : '';
    if (size !== shown.size) {
      shown.size = size;
      el.score.dataset.size = size;
    }
    // The best to beat, top left; once passed it follows the score and turns gold. Nothing to
    // beat yet on a first game: it stays empty rather than show 0.
    const isNew = bestBase > 0 && v > bestBase;
    const text = bestBase > 0 ? formatNumber(Math.max(bestBase, v)) : '';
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

  // ---- combo -------------------------------------------------------------------------------

  function writeCombo(state, bump) {
    const info = comboInfo(state ? state.combo : 0, state ? state.sinceClear : 0, COMBO_WINDOW);
    // One clear is not a combo yet: the indicator appears from ×2.
    const mult = info.active && info.multiplier >= 2 ? info.multiplier : 0;
    if (mult !== shown.combo) {
      const was = shown.combo;
      shown.combo = mult;
      if (mult) el.comboX.textContent = `×${mult}`;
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

  function oneShot(node, cls) {
    if (env.reducedMotion()) return;
    restartClass(node, cls);
  }

  return {
    /** Full refresh with no animation (new game / restore). */
    sync(state, best, label = 'Best') {
      bestBase = Math.max(0, best | 0);
      el.bestLabel.textContent = label;
      shown.score = -1;
      shown.bestText = null;
      rollTo(state ? state.score : 0, false);
      writeCombo(state, false);
    },

    /** Events from one action, already applied to `state`. */
    update(events, state) {
      let scored = false;
      let cleared = false;
      for (const e of events) {
        if (e.type === 'score') scored = true;
        else if (e.type === 'cleared') cleared = true;
      }
      if (scored) {
        rollTo(state.score, true);
        oneShot(el.score, 'is-bump');
      }
      writeCombo(state, cleared);
    },

    get bestBase() {
      return bestBase;
    },
  };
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
