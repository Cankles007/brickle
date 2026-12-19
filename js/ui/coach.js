// First-game coach and the one-line tip above the power-up bar.
//
// Coach: on the very first game a ghost of one tray piece glides from its slot to a good spot on
// the board, with "Drag a block onto the board". It hides the moment a piece is lifted, comes back
// if the piece goes back to the tray, and is gone for good after the first placement.
// Tips: one line of text above the power-up bar, either sticky (Swap mode) or transient (one-time tips, "why
// is this button off"). Only text and transform/opacity change; nothing here reads layout except
// the renderer's own Layout object.

import { pieceOriginInSlot } from '../render/layout.js';

const COACH_DELAY_MS = 700; // let the tray deal in first
const COACH_RETURN_MS = 1200;
const GLIDE_MS = 2600;
const SEEN_PREFIX = 'brickle:ui:seen:';
const memorySeen = new Set();

/** Durable "already shown" flags. Meta has no generic key-value API; localStorage is enough here. */
export function seen(key) {
  if (memorySeen.has(key)) return true;
  try {
    return localStorage.getItem(SEEN_PREFIX + key) === '1';
  } catch {
    return false;
  }
}

export function markSeen(key) {
  memorySeen.add(key);
  try {
    localStorage.setItem(SEEN_PREFIX + key, '1');
  } catch {
    /* memory only */
  }
}

/**
 * @param {{ layer: HTMLElement, tip: HTMLElement, getLayout?: () => any, getState: () => any,
 *           suggest: () => ({ trayIndex: number, row: number, col: number }|null),
 *           reducedMotion: () => boolean }} deps
 */
export function createCoach({ layer, tip, getLayout, getState, suggest, reducedMotion }) {
  let sticky = '';
  let transient = '';
  let transientTimer = 0;
  let shownText = null;

  let coaching = false; // the coach is wanted for this game
  let ghost = null;
  let label = null; // the coach's words sit on the (empty) board, away from where the ghost lands
  let anim = null;
  let timer = 0;

  function render() {
    const text = sticky || transient;
    if (text === shownText) return;
    shownText = text;
    if (text) tip.textContent = text;
    tip.classList.toggle('is-on', !!text);
  }

  function setSticky(text) {
    sticky = text || '';
    render();
  }

  function say(text, ms = 2400) {
    clearTimeout(transientTimer);
    transient = text;
    transientTimer = setTimeout(() => {
      transient = '';
      render();
    }, ms);
    render();
  }

  /** Drop the transient tip now (the situation it explained has changed). Sticky text stays. */
  function unsay() {
    clearTimeout(transientTimer);
    transient = '';
    render();
  }

  /** A tip that is shown once per device, the first time it is relevant. */
  function once(key, text, ms = 4200) {
    if (seen(key)) return;
    markSeen(key);
    say(text, ms);
  }

  // ---- coach ---------------------------------------------------------------------------------

  function clearGhost() {
    clearTimeout(timer);
    timer = 0;
    if (anim) anim.cancel();
    anim = null;
    if (ghost) ghost.remove();
    ghost = null;
    if (label) label.classList.remove('is-on');
  }

  function showGhost() {
    clearGhost();
    const state = getState();
    const layout = getLayout && getLayout();
    if (!coaching || !state || state.status !== 'playing' || !layout || !layout.board) return;
    let move = null;
    try {
      move = suggest();
    } catch {
      move = null;
    }
    const piece = move && state.tray[move.trayIndex];
    const b = layout.board;
    if (!label) {
      label = document.createElement('p');
      label.className = 'tip coach__text';
      label.textContent = 'Drag a block onto the board';
      layer.appendChild(label);
    }
    const lowHalf = !move || move.row + (piece ? piece.rows / 2 : 0) < 4;
    label.style.left = `${b.x + b.size / 2}px`;
    label.style.top = `${b.y + b.size * (lowHalf ? 0.78 : 0.22)}px`;
    label.classList.add('is-on');
    if (!piece) return;
    const cell = b.cell;
    ghost = document.createElement('div');
    ghost.className = 'ghost';
    const gap = Math.max(2, cell * 0.08);
    for (const [r, c] of piece.cells) {
      const i = document.createElement('i');
      i.style.cssText = `left:${c * cell + gap / 2}px;top:${r * cell + gap / 2}px;width:${cell - gap}px;height:${cell - gap}px;--h:var(--tile-${piece.hue})`;
      ghost.appendChild(i);
    }
    // a pointing finger under the piece, as if dragging it
    const ns = 'http://www.w3.org/2000/svg';
    const finger = document.createElementNS(ns, 'svg');
    const use = document.createElementNS(ns, 'use');
    use.setAttribute('href', '#i-finger');
    finger.appendChild(use);
    finger.style.left = `${(piece.cols * cell) / 2 - 10}px`;
    finger.style.top = `${piece.rows * cell - 8}px`;
    ghost.appendChild(finger);
    layer.appendChild(ghost);

    const to = `translate(${layout.board.x + move.col * cell}px, ${layout.board.y + move.row * cell}px)`;
    if (reducedMotion() || typeof ghost.animate !== 'function') {
      ghost.style.transform = to;
      ghost.style.opacity = '1';
      return;
    }
    const o = pieceOriginInSlot(layout, move.trayIndex, piece);
    const from = `translate(${o.x}px, ${o.y}px) scale(${o.cell / cell})`;
    anim = ghost.animate(
      [
        { offset: 0, opacity: 0, transform: from },
        { offset: 0.12, opacity: 1, transform: from, easing: 'cubic-bezier(0.45, 0, 0.25, 1)' },
        { offset: 0.55, opacity: 1, transform: to },
        { offset: 0.82, opacity: 1, transform: to },
        { offset: 1, opacity: 0, transform: to },
      ],
      { duration: GLIDE_MS, iterations: Infinity },
    );
  }

  function later(ms) {
    clearTimeout(timer);
    timer = setTimeout(showGhost, ms);
  }

  return {
    say,
    unsay,
    once,
    setSticky,

    /** Start coaching if this is the player's very first game (caller decides "first"). */
    begin() {
      if (seen('coach')) return;
      coaching = true;
      later(COACH_DELAY_MS);
    },

    /** Stop for now (a sheet opened, a new game, …) without marking anything seen. */
    pause() {
      clearGhost();
    },

    resume() {
      if (coaching) later(COACH_DELAY_MS);
    },

    lifted() {
      if (coaching) clearGhost();
    },

    released() {
      if (coaching) later(COACH_RETURN_MS);
    },

    placed() {
      if (!coaching) return;
      coaching = false;
      markSeen('coach');
      clearGhost();
      if (label) label.remove();
      label = null;
    },

    relayout() {
      if (ghost) showGhost();
    },

    get active() {
      return coaching;
    },
  };
}
