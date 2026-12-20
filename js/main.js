// Brickle — integration. Wires core rules, renderer, input, audio, UI, persistence and the PWA
// shell together. Each module's contract lives in docs/ARCHITECTURE.md.
//
// Launch goes straight to the board: the most recent unfinished game if there is one, otherwise a
// new Classic game. There is no home screen; the pause button opens the one menu.
import { Game, BOARD_SIZE } from './core/index.js';
import { createRenderer } from './render/index.js';
import { createInput } from './input/index.js';
import { createAudio } from './audio/index.js';
import { createUI } from './ui/index.js';
import { createMeta } from './meta/index.js';

const MODES = ['classic', 'daily'];
// Time the board gets to play its game-over animation before the results sheet covers it.
const RESULTS_DELAY_MS = 1200;
const RESULTS_DELAY_REDUCED_MS = 350;
// There is no volume slider any more (the phone has volume buttons): audio plays at the level it
// was designed for, whatever an older version stored.
const VOLUME = 0.8;

async function boot() {
  const canvas = document.getElementById('stage');
  const meta = await createMeta({
    // An unreadable save falls back to an older good copy instead of being discarded.
    validateSave: (mode, data) => {
      try {
        Game.deserialize(data.game);
        return true;
      } catch {
        return false;
      }
    },
    // Two copies of a save disagree (storage was slow at launch): keep the game played further.
    compareSaves: (mode, local, late) => (placedIn(local) > placedIn(late) ? 'local' : 'late'),
  });

  // Settings as the other modules see them: stored values, motion from the operating system.
  const motionQuery = safe(() => window.matchMedia('(prefers-reduced-motion: reduce)'));
  let effective = null;
  const getSettings = () =>
    effective ||
    (effective = { ...meta.settings.get(), volume: VOLUME, reducedMotion: !!(motionQuery && motionQuery.matches) });
  const refreshSettings = () => {
    effective = null;
  };
  safe(() => meta.settings.subscribe(refreshSettings));
  if (motionQuery && motionQuery.addEventListener) motionQuery.addEventListener('change', refreshSettings);

  /** @type {Game|null} */
  let game = null;
  let dateKey = null; // set for daily games
  let resultsTimer = 0;
  let wonThisGame = []; // trophies unlocked during the current game, for the results sheet
  let pristine = true; // no move made since launch or since the current game started
  let touched = false; // the game on screen differs from what storage holds for it
  let updateReady = false;
  let pwa = null;

  const getState = () => (game ? game.state : null);
  const playing = () => !!game && game.state.status === 'playing';

  const renderer = createRenderer({ canvas, getState, getSettings });
  const audio = createAudio({ getSettings });

  // ---- persistence -------------------------------------------------------------------------

  function saveNow() {
    // Only a game the player has changed is written. A restored game is already in storage, and
    // an untouched new board must never overwrite a real game that slow storage has yet to deliver.
    if (!game || !touched) return;
    const state = game.state;
    if (state.status !== 'playing') {
      meta.saves.clear(state.mode);
      return;
    }
    meta.saves.save(state.mode, { game: game.serialize(), dateKey, savedAt: Date.now() });
  }

  /**
   * Returns a restored game for `mode`, or null. An unfinished Daily from an earlier day is kept:
   * it is played to the end and recorded under its own date, never thrown away overnight.
   */
  function loadSaved(mode) {
    const saved = meta.saves.load(mode);
    if (!saved || !saved.game) return null;
    try {
      const restored = Game.deserialize(saved.game);
      if (restored.state.status !== 'playing') {
        meta.saves.clear(mode);
        return null;
      }
      return { game: restored, dateKey: saved.dateKey ?? null };
    } catch {
      meta.saves.clear(mode);
      return null;
    }
  }

  // ---- event fan-out -----------------------------------------------------------------------

  function dispatch(events) {
    if (!events || events.length === 0) return;
    const state = game.state;
    const changed = !events.some((e) => e.type === 'invalid');
    if (changed) {
      pristine = false;
      touched = true;
    }
    const over = events.find((e) => e.type === 'gameOver');
    // Progress goes to storage before anything else runs: a failure in drawing, sound or the HUD
    // must never cost the player a move or a finished game's score.
    let record = null;
    if (over) record = safe(() => recordFinished(over));
    if (changed) safe(saveNow);

    safe(() => renderer.handleEvents(events));
    safe(() => audio.handleEvents(events));
    safe(() => ui.handleEvents(events, state));

    announce(safe(() => meta.achievements.handleEvents(events, state)));

    if (over) onGameOver(over, record);
  }

  /** Trophies just unlocked: a sound, a toast each, and a place on the results sheet. */
  function announce(unlocked) {
    if (!unlocked || !unlocked.length) return;
    safe(() => audio.play('achievement'));
    for (const a of unlocked) {
      wonThisGame.push(a);
      safe(() => ui.toast(a.title, { kind: 'achievement', achievement: a }));
    }
  }

  function recordFinished(event) {
    const state = game.state;
    return meta.records.recordGame({
      mode: state.mode,
      score: event.score,
      stats: event.stats,
      dateKey: dateKey ?? undefined,
    });
  }

  let pendingResults = null; // opens the results sheet once; set while the game-over fill plays

  function onGameOver(event, record) {
    const state = game.state;
    const best = meta.records.bestFor(state.mode, dateKey ?? undefined);
    const safeRecord = record || { isBest: false, previousBest: best, best };
    const finished = game;
    const won = wonThisGame;
    const finishedKey = dateKey;
    pendingResults = () => {
      pendingResults = null;
      clearTimeout(resultsTimer);
      if (game !== finished) return; // a new game started in the meantime
      if (celebrates(safeRecord, state.mode) && event.score > 0) audio.play('newBest');
      ui.show('results', {
        mode: state.mode,
        score: event.score,
        stats: event.stats,
        record: { ...safeRecord, isBest: celebrates(safeRecord, state.mode) },
        dateKey: finishedKey,
        dayStreak: meta.records.get().dayStreak,
        achievements: won,
      });
    };
    const delay = getSettings().reducedMotion ? RESULTS_DELAY_REDUCED_MS : RESULTS_DELAY_MS;
    clearTimeout(resultsTimer);
    resultsTimer = setTimeout(() => pendingResults && pendingResults(), delay);
  }

  /**
   * Whether a finished game earns the "New best!" celebration. Classic: any score that beats the
   * previous best, including the very first game. Daily: only beating an earlier try of that same
   * day's puzzle — the first play of each day is not a "new best".
   */
  function celebrates(record, mode) {
    if (record.isBest) return true;
    if (mode === 'classic') return record.first === true;
    return record.isBestEver === true && record.previousBestEver > 0;
  }

  // ---- game lifecycle ----------------------------------------------------------------------

  function adopt(nextGame, nextDateKey) {
    clearTimeout(resultsTimer);
    pendingResults = null;
    game = nextGame;
    dateKey = nextDateKey;
    wonThisGame = [];
    pristine = true;
    touched = false;
    input.cancel();
    renderer.reset();
    ui.sync(game.state, { dateKey });
    // Nothing is written here. A restored game is already in storage, and a brand-new one is
    // saved with its first move: writing an untouched board could overwrite a real game that
    // slow storage has not delivered yet.
    // A pending app update is applied only now, before the first move of a game.
    setTimeout(maybeApplyUpdate, 0);
  }

  /**
   * The Classic game in progress is being given up for a new one. It counts like a finished game:
   * its score and stats go to the records and trophies, so a best score is never lost by starting
   * over, and its save is removed so the same game cannot come back and be counted twice.
   */
  function endClassicInProgress() {
    let state = null;
    if (game && game.state.mode === 'classic') {
      if (game.state.status === 'playing') state = game.state;
    } else {
      const saved = loadSaved('classic');
      if (saved) state = saved.game.state;
    }
    if (!state || !state.stats || !(state.stats.placed > 0)) return;
    const ended = { type: 'gameOver', score: state.score, stats: { ...state.stats } };
    safe(() => meta.records.recordGame({ mode: 'classic', score: ended.score, stats: ended.stats }));
    const unlocked = safe(() => meta.achievements.handleEvents([ended], state));
    safe(() => meta.saves.clear('classic'));
    return unlocked;
  }

  /**
   * A best score the trophies saw but the records never got. Earlier versions threw away a game
   * ended from the menu without recording its score; the trophy counter still holds the highest
   * score reached. That counter covers both modes and games still being played, so it is used only
   * when no recorded score and no game in progress accounts for it.
   */
  function recoverLostBest() {
    const seen = meta.achievements.bestScore();
    const r = meta.records.get();
    let known = r.classic.best;
    for (const key of Object.keys(r.daily)) known = Math.max(known, r.daily[key].best);
    for (const mode of MODES) known = Math.max(known, scoreIn(meta.saves.load(mode)));
    if (seen > known) meta.records.restoreBest(seen);
  }

  function startFresh(mode) {
    if (mode === 'daily') {
      const key = meta.daily.todayKey();
      adopt(new Game({ mode: 'daily', seed: meta.daily.seedFor(key) }), key);
    } else {
      adopt(new Game({ mode: 'classic' }), null);
    }
    audio.play('deal');
  }

  /** The saved game for `mode` if there is one, otherwise a new game of that mode. */
  function continueMode(mode) {
    const safeMode = MODES.includes(mode) ? mode : 'classic';
    saveNow();
    const saved = loadSaved(safeMode);
    if (saved) adopt(saved.game, saved.dateKey);
    else startFresh(safeMode);
  }

  /** The most recently saved unfinished game, otherwise a new Classic game. */
  function resumeLatest() {
    const candidates = MODES.map((mode) => ({ mode, saved: meta.saves.load(mode) }))
      .filter((c) => c.saved)
      .sort((a, b) => (b.saved.savedAt || 0) - (a.saved.savedAt || 0));
    for (const c of candidates) {
      const saved = loadSaved(c.mode);
      if (saved) {
        adopt(saved.game, saved.dateKey);
        return;
      }
    }
    startFresh('classic');
  }

  // A save changed underneath this page: storage delivered a game late, or another window (the
  // installed app and a browser tab share storage) played on. Show the newest game rather than
  // let this page's older copy overwrite it.
  safe(() =>
    meta.saves.subscribe((mode) => {
      if (!game) return;
      if (!touched && game.state.turn === 0) {
        resumeLatest();
      } else if (game.state.mode === mode) {
        const saved = loadSaved(mode);
        if (saved) adopt(saved.game, saved.dateKey);
        else resumeLatest(); // that game was finished in the other window
      }
    }),
  );

  const actions = {
    /** Classic: always a new game. Daily: today's puzzle, continued if it is unfinished. */
    start(mode) {
      if (mode === 'daily') {
        continueMode('daily');
        return;
      }
      if (game && game.state.mode !== 'classic') saveNow(); // the Daily on screen is kept
      const unlocked = endClassicInProgress();
      startFresh('classic');
      announce(unlocked);
    },
    continueMode,
    /** Back to the board: the game in memory, or the most recent save when there is none. */
    resume() {
      if (playing()) setTimeout(maybeApplyUpdate, 0);
      else if (pendingResults) pendingResults();
      else resumeLatest();
    },
    /** Same mode again (Play again on the results sheet). */
    restart() {
      const mode = game ? game.state.mode : 'classic';
      const unlocked = mode === 'classic' ? endClassicInProgress() : null;
      startFresh(mode);
      announce(unlocked);
    },
    /** The menu is opening: drop any drag and make sure the game is on disk. */
    pause() {
      input.cancel();
      saveNow();
    },
    /**
     * Where the first-game coach shows a piece going: the first tray piece, at the lowest, then
     * leftmost, cell it fits. Never touches the game.
     */
    suggestMove() {
      if (!playing()) return null;
      const trayIndex = game.state.tray.findIndex(Boolean);
      for (let row = BOARD_SIZE - 1; row >= 0; row--) {
        for (let col = 0; col < BOARD_SIZE; col++) {
          if (game.canPlace(trayIndex, row, col)) return { trayIndex, row, col };
        }
      }
      return null;
    },
    setSetting(key, value) {
      meta.settings.set(key, value);
      refreshSettings();
      audio.refreshSettings();
      if (key === 'music') audio.setMusic(!!getSettings().music);
    },
    sound(name) {
      audio.play(name || 'ui');
    },
    install() {
      return pwa ? pwa.promptInstall() : Promise.resolve(false);
    },
    exportBackup() {
      saveNow();
      return meta.backup.exportCode();
    },
    importBackup(code) {
      // Import keeps whichever in-progress game is newer. A board nobody has played on (a new
      // phone starts one automatically) must lose to the game inside the code.
      if (game && game.state.turn === 0) meta.saves.clear(game.state.mode);
      else saveNow();
      const result = meta.backup.importCode(code);
      if (result && result.ok) {
        // Settings, records and saves were all replaced: show the imported game (or a new one)
        // and re-apply sound settings. The UI re-applies the theme itself.
        refreshSettings();
        game = null;
        resumeLatest();
        audio.refreshSettings();
        audio.setMusic(!!getSettings().music);
      }
      return result;
    },
  };

  const ui = createUI({ meta, getState, actions, getLayout: () => renderer.getLayout() });

  const input = createInput({
    canvas,
    getState,
    getLayout: () => renderer.getLayout(),
    renderer,
    actions: {
      place(trayIndex, row, col) {
        if (!playing()) return;
        const events = game.place(trayIndex, row, col);
        if (events[0] && events[0].type === 'invalid') ui.pieceReleased();
        dispatch(events);
        return events;
      },
    },
    isLocked: () => ui.isModalOpen() || !playing(),
    hooks: {
      onPickup: () => {
        pristine = false; // a held piece counts as playing: no app update may reload under it
        audio.play('pickup');
        ui.pieceLifted();
      },
      onSnap: (row, col, valid) => {
        if (valid) audio.play('snap');
      },
      onDrop: (valid) => {
        if (valid) return;
        audio.play('invalid');
        ui.pieceReleased();
      },
      onCancel: () => ui.pieceReleased(),
    },
  });

  // ---- layout and lifecycle ----------------------------------------------------------------

  function handleResize() {
    // The canvas spans the whole column; keep the board and tray in the band the HUD leaves free.
    renderer.setInsets(ui.getStageInsets());
    renderer.resize();
  }

  ui.onResize(handleResize);

  // Audio may only start from a user gesture (required on iOS).
  const unlock = () => {
    audio.unlock();
    audio.setMusic(!!getSettings().music);
    window.removeEventListener('pointerdown', unlock, true);
    window.removeEventListener('keydown', unlock, true);
  };
  window.addEventListener('pointerdown', unlock, true);
  window.addEventListener('keydown', unlock, true);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      input.cancel();
      saveNow();
      meta.saves.flush();
      audio.suspend();
    } else {
      audio.resume();
      handleResize();
    }
  });
  window.addEventListener('pagehide', () => {
    saveNow();
    meta.saves.flush();
  });

  function maybeApplyUpdate() {
    // Never mid-game: only while the game on screen has no move yet and no sheet is open. The game
    // is saved, so the reloaded page opens on exactly the same board.
    if (!updateReady || !pwa || !pristine || ui.isModalOpen()) return;
    updateReady = false;
    saveNow();
    Promise.resolve(meta.saves.flush()).finally(() => pwa.applyUpdate());
  }

  renderer.start();
  handleResize();
  safe(recoverLostBest);
  resumeLatest();

  // Not needed for the first frame: the service worker shell loads after it.
  requestAnimationFrame(() =>
    setTimeout(() => {
      import('./pwa/index.js')
        .then(({ initPWA }) => {
          pwa = initPWA({
            onInstallable: (can, kind) => ui.setInstallable(can, kind),
            onUpdateReady: () => {
              updateReady = true;
              maybeApplyUpdate();
            },
          });
        })
        .catch(() => {
          pwa = null;
        });
    }, 0),
  );

  // Test and debugging hook.
  window.__brickle = {
    get game() {
      return game;
    },
    actions,
    renderer,
    input,
    audio,
    ui,
    meta,
  };
}

/** Placements made in a stored save, for comparing two copies of the same game. */
function placedIn(saved) {
  const stats = saved && saved.game && (saved.game.stats || (saved.game.state && saved.game.state.stats));
  const n = (stats && stats.placed) ?? (saved && saved.game && saved.game.turn);
  return Number.isFinite(n) ? n : 0;
}

/** The score of a stored save (0 when there is none). */
function scoreIn(saved) {
  const g = saved && saved.game;
  const n = g && (g.score ?? (g.state && g.state.score));
  return Number.isFinite(n) ? n : 0;
}

function safe(fn) {
  try {
    return fn();
  } catch {
    return null;
  }
}

boot().catch((err) => {
  console.error('Brickle failed to start', err);
  const el = document.createElement('p');
  el.style.cssText = 'position:fixed;inset:auto 0 40%;margin:0;font:18px system-ui;color:var(--ink);text-align:center';
  el.textContent = 'Brickle could not start. Please reload the page.';
  document.body.appendChild(el);
});
