// Brickle UI: the DOM around the canvas (see docs/ARCHITECTURE.md → "UI", as revised for the
// simplification pass). The board is the product: launch goes straight to it, one menu sheet holds
// everything else, and the HUD only shows score, best, stars and a combo while one is running.
// Never touches game rules: everything goes through `actions`; it reacts to events and state.

import { SWAP_COST, HINT_COST } from '../core/constants.js';
import { createHud } from './hud.js';
import { createCoach } from './coach.js';
import { formatNumber, formatDateKey, resultStats, resultCopy, milestoneCrossed, plural, savedScore, easeOutCubic } from './format.js';

/** @typedef {'menu'|'results'|'trophies'|'backup'|'install'} SheetName */

const SUBS = new Set(['trophies', 'backup', 'install']);
const THEME_BG = { night: '#1B1426', day: '#FFF4E4' };
const SHEET_Z = 40; // sheets stack upwards from here, one step per level (css/screens.css)
const TOAST_MS = 2200; // a trophy toast on its own
const TOAST_QUEUED_MS = 1500; // ...when more are waiting behind it
const TOAST_OUT_MS = 200;
const CONFIRM_ARM_MS = 450;
const CONFETTI = ['--tile-1', '--tile-2', '--tile-3', '--tile-4', '--tile-5', '--tile-6', '--tile-7', '--star'];

/**
 * @param {{ meta: any, getState: () => any, actions: Record<string, Function>,
 *           getLayout?: () => any }} deps
 */
export function createUI({ meta, getState, actions, getLayout }) {
  const doc = document;
  const root = doc.documentElement;
  const $ = (id) => doc.getElementById(id);

  const canvas = $('stage');
  const game = $('game');
  const col = $('col');
  const band = $('band');
  const announcer = $('announcer');
  const toastsEl = $('toasts');
  const hudEl = $('hud');
  let placeholder = $('board-ph');

  /** @type {Record<string, HTMLElement>} */
  const sheets = {};
  for (const s of doc.querySelectorAll('.sheet')) sheets[s.dataset.sheet] = s;

  const mqReduce = safe(() => window.matchMedia('(prefers-reduced-motion: reduce)'), null);
  const mqLight = safe(() => window.matchMedia('(prefers-color-scheme: light)'), null);
  const reducedMotion = () => !!(mqReduce && mqReduce.matches);

  const hud = createHud({ reducedMotion });
  const coach = createCoach({
    layer: $('coach'),
    tip: $('tip'),
    getLayout,
    getState,
    suggest: () => (actions.suggestMove ? actions.suggestMove() : null),
    reducedMotion,
  });

  const top = () => (stack.length ? stack[stack.length - 1] : null);
  const stack = []; // open sheets, bottom first, e.g. ['results', 'menu', 'trophies']
  const openers = []; // focus to restore for each level
  let keyboardMode = false;
  let installKind = /** @type {null|'prompt'|'ios'} */ (null);
  let resultsData = null; // the results on screen for the finished game, if any
  let lastScore = 0;
  let bestAnnounced = false;
  let gameDateKey = null; // the Daily's date for the game on the board
  let settings = readSettings();
  const resizeFns = [];

  // ---- helpers -----------------------------------------------------------------------------

  function safe(fn, fallback) {
    try {
      const v = fn();
      return v === undefined ? fallback : v;
    } catch {
      return fallback;
    }
  }

  function readSettings() {
    return Object.assign({ sfx: true, music: false, haptics: true, theme: 'auto' }, safe(() => meta.settings.get(), {}));
  }

  function setText(node, text) {
    if (node.textContent !== text) node.textContent = text;
  }

  function announce(text) {
    announcer.textContent = '';
    // a fresh text node in a later frame makes screen readers re-read identical messages
    requestAnimationFrame(() => {
      announcer.textContent = text;
    });
  }

  const sound = (name) => safe(() => actions.sound && actions.sound(name));
  const todayKey = () => safe(() => meta.daily.todayKey(), null);
  const state = () => getState();
  const isPlaying = () => {
    const s = getState();
    return !!s && s.status === 'playing';
  };

  function bestFor(mode, dateKey) {
    if (mode === 'daily') return safe(() => meta.records.bestFor('daily', dateKey || todayKey()), 0) || 0;
    return safe(() => meta.records.bestFor('classic'), 0) || 0;
  }

  function loadSave(mode) {
    const s = safe(() => meta.saves.load(mode), null);
    if (!s || typeof s !== 'object') return null;
    return s;
  }

  // ---- settings ----------------------------------------------------------------------------

  const resolvedTheme = (theme) =>
    theme === 'day' || theme === 'night' ? theme : mqLight && mqLight.matches ? 'day' : 'night';

  function applySettings(s) {
    settings = s;
    if (s.theme === 'day' || s.theme === 'night') root.setAttribute('data-theme', s.theme);
    else root.removeAttribute('data-theme');
    // index.html has one theme-color per colour scheme. A forced theme sets both; "auto" puts back
    // each one's own colour, so the browser bar follows the system again.
    const forced = s.theme === 'day' || s.theme === 'night' ? THEME_BG[s.theme] : null;
    for (const tc of doc.querySelectorAll('meta[name="theme-color"]')) {
      const media = tc.getAttribute('media') || '';
      const own = /light/.test(media) ? THEME_BG.day : /dark/.test(media) ? THEME_BG.night : THEME_BG[resolvedTheme(s.theme)];
      tc.setAttribute('content', forced || own);
    }
    if (top() === 'menu') renderToggles();
  }

  applySettings(settings);
  safe(() => meta.settings.subscribe(() => applySettings(readSettings())));
  if (mqLight && mqLight.addEventListener) mqLight.addEventListener('change', () => applySettings(settings));

  function changeSetting(key, value) {
    // Optimistic: the control answers at once even if the store notifies later (or never).
    applySettings(Object.assign({}, settings, { [key]: value }));
    safe(() => actions.setSetting(key, value));
    sound('ui');
  }

  // ---- sheets ------------------------------------------------------------------------------

  /** Show or hide one sheet. A sheet opened over another goes above it (z-index by depth). */
  function setOpen(name, open, over = null) {
    const s = sheets[name];
    if (open) {
      s.classList.remove('is-covered');
      s.classList.toggle('is-stacked', !!over);
      s.style.zIndex = String(SHEET_Z + stack.length);
    }
    s.classList.toggle('is-open', open);
    s.toggleAttribute('inert', !open);
  }

  /** The sheet under the top one is not painted and takes no input while covered. */
  function cover(name, covered) {
    const s = sheets[name];
    s.classList.toggle('is-covered', covered);
    s.toggleAttribute('inert', covered);
  }

  function focusInto(name) {
    const s = sheets[name];
    // Keyboard users land on the main action; touch/screen-reader users on the title.
    const target = keyboardMode ? s.querySelector('button:not([hidden]):not([data-close])') : s.querySelector('h2');
    if (!target) return;
    if (!keyboardMode) target.setAttribute('tabindex', '-1');
    requestAnimationFrame(() => safe(() => target.focus({ preventScroll: true })));
  }

  function open(name, data) {
    const sub = SUBS.has(name) || (name === 'menu' && top() === 'results');
    if (!sub) closeAll(false);
    const parent = top();
    if (parent) cover(parent, true);
    openers.push(doc.activeElement);
    stack.push(name);
    renderers[name](data);
    setOpen(name, true, parent);
    game.setAttribute('inert', '');
    coach.pause();
    clearToasts(); // the results sheet lists new trophies; no toast should sit under a sheet
    focusInto(name);
    armHistory();
  }

  /** Close every sheet. `toBoard` returns focus to the board. */
  function closeAll(toBoard = true) {
    while (stack.length) setOpen(stack.pop(), false);
    const back = openers[0];
    openers.length = 0;
    if (!toBoard) return;
    game.removeAttribute('inert');
    coach.resume();
    requestAnimationFrame(() => {
      // Touch players get no focus ring; keyboard players land back on the canvas or the button.
      const ok = back && back.isConnected && !back.closest('[inert]') && back !== doc.body;
      if (keyboardMode) safe(() => (ok ? back : canvas).focus({ preventScroll: true }));
      else if (doc.activeElement && doc.activeElement !== doc.body) safe(() => doc.activeElement.blur());
    });
  }

  /** Close the top sheet and return to the one below (or the board). */
  function back() {
    const name = stack.pop();
    if (!name) return;
    setOpen(name, false);
    const opener = openers.pop();
    const parent = top();
    if (!parent) {
      openers.length = 0;
      game.removeAttribute('inert');
      coach.resume();
    } else {
      cover(parent, false);
      if (parent === 'menu') renderMenu();
    }
    requestAnimationFrame(() => {
      if (opener && opener.isConnected && !opener.closest('[inert]')) safe(() => opener.focus({ preventScroll: true }));
    });
  }

  /** Escape / Android back. Returns true when handled. */
  function handleBack() {
    const t = top();
    if (t && t !== 'results' && (SUBS.has(t) || stack.length > 1)) back();
    else if (t === 'menu') resume();
    else if (t === 'results') open('menu');
    else if (isPlaying()) openMenu();
    else return false;
    return true;
  }

  // One history entry in hand so the hardware back button closes sheets instead of leaving the
  // app. Skipped inside iframes, where it would step on the host page's history.
  let historyArmed = false;
  const canUseHistory = safe(() => window.top === window && !!history.pushState, false);
  function armHistory() {
    if (!canUseHistory || historyArmed) return;
    try {
      history.pushState({ brickle: true }, '');
      historyArmed = true;
    } catch {
      /* not allowed here */
    }
  }
  if (canUseHistory) {
    window.addEventListener('popstate', () => {
      historyArmed = false;
      const wasOpen = stack.length > 0;
      if (handleBack() && (!wasOpen || stack.length)) armHistory();
    });
  }

  // ---- navigation --------------------------------------------------------------------------

  function openMenu() {
    safe(() => actions.pause());
    open('menu');
  }

  function resume() {
    safe(() => actions.resume());
    closeAll();
  }

  function play(fn) {
    safe(fn);
    closeAll();
  }

  // ---- menu --------------------------------------------------------------------------------

  const confirmBox = $('m-confirm');
  const btnNew = $('m-new');
  let armTimer = 0;
  let newAction = null;

  function renderMenu() {
    const s = state();
    const playing = isPlaying();
    // Opened from the results sheet: the first button goes back to the score (no dead end), and
    // "New game" is the main action.
    const overResults = stack.indexOf('menu') > 0 && stack[stack.indexOf('menu') - 1] === 'results';
    const btnResume = $('m-resume');
    btnResume.hidden = !playing && !overResults;
    btnResume.classList.toggle('btn--primary', playing);
    setText($('m-resume-label'), playing ? 'Resume' : 'Back to score');
    $('m-resume-icon').firstElementChild.setAttribute('href', playing ? '#i-play' : '#i-back');
    hideConfirm();

    // "New game" starts a fresh Classic game. From a Daily with a Classic game saved, it goes back
    // to that game instead, so switching modes never throws one away.
    const inDaily = !!s && s.mode === 'daily';
    const classicSave = inDaily ? loadSave('classic') : null;
    if (classicSave) {
      setText($('m-new-label'), 'Back to Classic');
      newAction = { confirm: false, run: () => actions.continueMode('classic') };
    } else {
      setText($('m-new-label'), 'New game');
      newAction = { confirm: playing && !inDaily && s.stats && s.stats.placed > 0, run: () => actions.start('classic') };
    }
    btnNew.classList.toggle('btn--primary', !playing);

    // Daily: today's state and the day streak.
    const dailySave = loadSave('daily');
    const played = safe(() => meta.daily.playedToday(), false);
    let sub;
    if (playing && inDaily) sub = 'Playing now';
    else if (dailySave) {
      // An unfinished puzzle from an earlier day is kept so it can be finished, and says which day.
      const old = dailySave.dateKey && dailySave.dateKey !== todayKey();
      const sc = savedScore(dailySave);
      const lead = old ? `Finish ${formatDateKey(dailySave.dateKey)}` : 'Keep going';
      sub = sc != null ? `${lead} · ${formatNumber(sc)}` : lead;
    } else if (played) sub = `Done · best ${formatNumber(bestFor('daily'))}`;
    else sub = `New puzzle · ${formatDateKey(todayKey() || '')}`;
    setText($('m-daily-sub'), sub);
    const streak = safe(() => meta.records.get().dayStreak, 0) || 0;
    $('m-streak').hidden = !(streak > 0);
    setText($('m-streak-n'), String(streak));
    $('m-daily').setAttribute('aria-label', `Daily puzzle. ${sub}.${streak > 0 ? ` ${plural(streak, 'day')} in a row.` : ''}`);

    const all = safe(() => meta.achievements.all(), []) || [];
    setText($('m-trophies-sub'), all.length ? `${all.filter((a) => a.unlocked).length} of ${all.length}` : '');
    $('m-install').hidden = !installKind;
    renderToggles();
  }

  function renderToggles() {
    for (const b of sheets.menu.querySelectorAll('[data-setting]')) {
      const key = b.dataset.setting;
      const on = key === 'dark' ? resolvedTheme(settings.theme) === 'night' : !!settings[key];
      b.setAttribute('aria-checked', String(on));
    }
  }

  function hideConfirm() {
    clearTimeout(armTimer);
    confirmBox.hidden = true;
    btnNew.hidden = false;
  }

  $('m-resume').addEventListener('click', () => {
    if (!isPlaying() && top() === 'menu' && stack.length > 1) back();
    else resume();
  });
  btnNew.addEventListener('click', () => {
    if (!newAction) return;
    if (!newAction.confirm) {
      play(newAction.run);
      return;
    }
    // Ending a game in progress takes a second, deliberate tap on a different button.
    btnNew.hidden = true;
    confirmBox.hidden = false;
    confirmBox.classList.add('is-arming');
    clearTimeout(armTimer);
    armTimer = setTimeout(() => confirmBox.classList.remove('is-arming'), CONFIRM_ARM_MS);
    const s = state();
    setText($('m-confirm-q'), s && s.score > 0 ? `End this game (${formatNumber(s.score)} points) and start a new one?` : 'End this game and start a new one?');
    if (keyboardMode) $('m-confirm-no').focus();
  });
  $('m-confirm-no').addEventListener('click', () => {
    hideConfirm();
    btnNew.focus({ preventScroll: true });
  });
  $('m-confirm-yes').addEventListener('click', () => play(() => actions.start('classic')));
  $('m-daily').addEventListener('click', () => {
    const s = state();
    if (isPlaying() && s.mode === 'daily') resume();
    else play(() => actions.start('daily'));
  });
  $('m-trophies').addEventListener('click', () => open('trophies'));
  $('m-backup').addEventListener('click', () => open('backup'));
  $('m-install').addEventListener('click', () => {
    if (installKind === 'ios') {
      open('install');
      return;
    }
    Promise.resolve(safe(() => actions.install(), false)).then((ok) => {
      if (ok) setInstallable(false);
    });
  });
  sheets.menu.querySelector('.toggles').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-setting]');
    if (!b) return;
    const key = b.dataset.setting;
    const next = b.getAttribute('aria-checked') !== 'true';
    if (key === 'dark') changeSetting('theme', next ? 'night' : 'day');
    else changeSetting(key, next);
  });

  // ---- results -----------------------------------------------------------------------------

  let resultsRaf = 0;

  function renderResults(data) {
    const s = state();
    const d = data || resultsData || {};
    resultsData = d;
    const mode = d.mode || (s && s.mode) || 'classic';
    const score = Number.isFinite(d.score) ? d.score : s ? s.score : 0;
    const copy = resultCopy({
      mode,
      score,
      record: d.record,
      dateKey: d.dateKey || (mode === 'daily' ? gameDateKey : null),
      todayKey: todayKey(),
      fallbackBest: hud.bestBase,
    });
    const isBest = copy.celebrate;
    const panel = sheets.results.querySelector('.results');

    panel.classList.toggle('is-best', isBest);
    const kicker = $('r-mode');
    kicker.hidden = !copy.kicker;
    setText(kicker, copy.kicker);
    setText($('r-title'), copy.title);
    setText($('r-best'), copy.line);
    $('r-best').hidden = !copy.line;

    const dl = $('r-stats');
    dl.textContent = '';
    const dayStreak = Number.isFinite(d.dayStreak) ? d.dayStreak : safe(() => meta.records.get().dayStreak, 0);
    for (const row of resultStats(d.stats || (s && s.stats), { mode, dayStreak })) {
      const div = doc.createElement('div');
      const dt = doc.createElement('dt');
      const dd = doc.createElement('dd');
      dt.textContent = row.label;
      dd.textContent = row.value;
      div.append(dt, dd);
      dl.appendChild(div);
    }

    const won = Array.isArray(d.achievements) ? d.achievements : [];
    const tr = $('r-trophies');
    tr.hidden = !won.length;
    if (won.length) {
      tr.textContent = won.length === 1 ? 'New trophy: ' : 'New trophies: ';
      const b = doc.createElement('b');
      b.textContent = won.map((a) => a.title || String(a)).join(', ');
      tr.appendChild(b);
    }

    // The score races up from zero.
    const el = $('r-score');
    cancelAnimationFrame(resultsRaf);
    if (reducedMotion()) setText(el, formatNumber(score));
    else {
      setText(el, '0');
      const t0 = performance.now() + 160;
      const dur = Math.min(1000, 400 + score * 0.15);
      const tick = (now) => {
        const t = Math.max(0, (now - t0) / dur);
        setText(el, formatNumber(Math.round(score * easeOutCubic(t))));
        resultsRaf = t < 1 ? requestAnimationFrame(tick) : 0;
      };
      resultsRaf = requestAnimationFrame(tick);
      if (isBest) confetti();
    }
    announce(copy.announce);
  }

  function confetti() {
    const box = $('r-confetti');
    box.textContent = '';
    for (let i = 0; i < 28; i++) {
      const p = doc.createElement('i');
      const ang = (Math.PI * 2 * i) / 28 + Math.random() * 0.3;
      const dist = 90 + Math.random() * 130;
      p.style.cssText = `--c:var(${CONFETTI[i % CONFETTI.length]});--x:${Math.cos(ang) * dist}px;--y:${Math.sin(ang) * dist * 0.8 + 50}px;--rot:${(Math.random() * 2 - 1) * 540}deg;--d:${900 + Math.random() * 500}ms`;
      box.appendChild(p);
    }
    setTimeout(() => {
      box.textContent = '';
    }, 2000);
  }

  $('r-again').addEventListener('click', () => play(() => actions.restart()));
  $('r-menu').addEventListener('click', () => open('menu'));

  // ---- trophies ----------------------------------------------------------------------------

  function renderTrophies() {
    const list = $('t-grid');
    list.textContent = '';
    const all = safe(() => meta.achievements.all(), []) || [];
    setText($('t-count'), all.length ? `${all.filter((a) => a.unlocked).length}/${all.length}` : '');
    // Unlocked first (newest first), then locked closest-to-done first.
    const progress = (a) => (Array.isArray(a.progress) && a.progress[1] > 0 ? a.progress[0] / a.progress[1] : 0);
    const sorted = all.slice().sort((a, b) => {
      if (a.unlocked !== b.unlocked) return a.unlocked ? -1 : 1;
      return a.unlocked ? (b.unlockedAt || 0) - (a.unlockedAt || 0) : progress(b) - progress(a);
    });
    for (const a of sorted) {
      const li = doc.createElement('li');
      if (!a.unlocked) li.className = 'is-locked';
      const glyph = doc.createElement('span');
      glyph.className = 'glyph';
      glyph.setAttribute('aria-hidden', 'true');
      glyph.textContent = isGlyph(a.icon) ? a.icon : '🏆';
      const title = doc.createElement('b');
      title.textContent = a.title || '';
      li.append(glyph, title, doc.createTextNode(a.desc || ''));
      if (!a.unlocked && Array.isArray(a.progress) && a.progress[1] > 0) {
        const bar = doc.createElement('progress');
        bar.max = a.progress[1];
        bar.value = Math.min(a.progress[0], a.progress[1]);
        bar.setAttribute('aria-label', `${formatNumber(bar.value)} of ${formatNumber(bar.max)}`);
        li.appendChild(bar);
      }
      li.setAttribute('aria-label', `${a.title}. ${a.unlocked ? 'Unlocked' : 'Locked'}. ${a.desc || ''}`);
      list.appendChild(li);
    }
  }

  // emoji or a short symbol; anything longer is probably an icon name we do not have
  const isGlyph = (icon) => typeof icon === 'string' && icon.length > 0 && [...icon].length <= 3;

  // ---- backup ------------------------------------------------------------------------------

  const codeOut = /** @type {HTMLTextAreaElement} */ ($('b-code'));
  const codeIn = /** @type {HTMLTextAreaElement} */ ($('b-input'));
  const msg = $('b-msg');

  function setMsg(kind, text) {
    msg.className = kind ? `msg is-${kind}` : 'msg';
    msg.textContent = text || '';
  }

  function renderBackup() {
    setMsg();
    setText($('b-copy-label'), 'Copy code');
    codeOut.value = String(safe(() => actions.exportBackup(), '') || '');
    if (!codeOut.value) setMsg('err', 'Could not make a save code right now. Try again in a moment.');
  }

  function selectCode() {
    safe(() => {
      codeOut.focus({ preventScroll: true });
      codeOut.setSelectionRange(0, codeOut.value.length);
    });
  }

  function copied() {
    setText($('b-copy-label'), 'Copied!');
    setMsg('ok', 'Copied! Paste it somewhere safe, like a note.');
    sound('ui');
  }

  function copyFallback() {
    selectCode();
    if (safe(() => doc.execCommand('copy'), false)) copied();
    else setMsg('ok', 'The code is selected. Use Copy to copy it.');
  }

  $('b-copy').addEventListener('click', () => {
    if (!codeOut.value) return;
    // The clipboard write must start inside the click handler (user activation).
    try {
      navigator.clipboard.writeText(codeOut.value).then(copied, copyFallback);
    } catch {
      copyFallback();
    }
  });
  codeOut.addEventListener('focus', () => requestAnimationFrame(selectCode));

  $('b-restore').addEventListener('click', () => {
    const code = codeIn.value.trim();
    if (!code) {
      setMsg('err', 'Paste a save code in the box first.');
      codeIn.focus();
      return;
    }
    let res;
    try {
      res = actions.importBackup(code);
    } catch (err) {
      res = { ok: false, error: String((err && err.message) || err) };
    }
    if (res && res.ok) {
      codeIn.value = '';
      applySettings(readSettings());
      renderBackup();
      setMsg('ok', 'Restored! Your progress is back.');
      sound('achievement');
      announce('Progress restored.');
    } else {
      setMsg('err', 'That code didn’t work. Check you copied all of it.');
      sound('invalid');
    }
  });

  const renderers = { menu: renderMenu, results: renderResults, trophies: renderTrophies, backup: renderBackup, install() {} };

  for (const s of Object.values(sheets)) {
    for (const b of s.querySelectorAll('[data-back]')) b.addEventListener('click', back);
    const scrim = s.querySelector('[data-close]');
    if (scrim) scrim.addEventListener('click', () => top() === s.dataset.sheet && handleBack());
  }

  // ---- toasts (trophies) -------------------------------------------------------------------

  const toastQueue = [];
  let toastEl = null;
  let toastTimer = 0;

  /**
   * Trophy unlocks get a small toast in the HUD's lower row, one at a time (the rest wait their
   * turn); any other message becomes a one-line tip above the power-up bar.
   * @param {string} message
   * @param {{ kind?: string, achievement?: { title?: string, icon?: string }, duration?: number }} [opts]
   */
  function toast(message, opts = {}) {
    const ach = opts.achievement || null;
    if ((opts.kind || (ach ? 'achievement' : 'info')) !== 'achievement') {
      coach.say(String(message), opts.duration || 2600);
      return;
    }
    if (stack.length) return; // a sheet is up: the results sheet lists the game's new trophies
    toastQueue.push({
      icon: ach && isGlyph(ach.icon) ? ach.icon : '🏆',
      text: `Trophy: ${(ach && ach.title) || message}`,
      duration: opts.duration || 0,
    });
    if (!toastEl) nextToast();
  }

  function nextToast() {
    const t = toastQueue.shift();
    if (!t) {
      hudEl.classList.remove('has-toast');
      return;
    }
    const el = doc.createElement('p');
    el.className = 'toast';
    const icon = doc.createElement('b');
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = t.icon;
    const text = doc.createElement('span');
    text.textContent = t.text;
    el.append(icon, text);
    toastsEl.appendChild(el);
    toastEl = el;
    hudEl.classList.add('has-toast');
    // Shown for TOAST_MS, or only TOAST_QUEUED_MS once another trophy is waiting (even one that
    // arrives while this one is up).
    const shownAt = performance.now();
    const full = t.duration || TOAST_MS;
    const check = () => {
      const limit = toastQueue.length ? Math.min(TOAST_QUEUED_MS, full) : full;
      const left = limit - (performance.now() - shownAt);
      if (left > 1) {
        toastTimer = setTimeout(check, left);
        return;
      }
      el.classList.add('is-out');
      toastTimer = setTimeout(() => {
        el.remove();
        toastEl = null;
        nextToast();
      }, reducedMotion() ? 0 : TOAST_OUT_MS);
    };
    toastTimer = setTimeout(check, Math.min(TOAST_QUEUED_MS, full));
  }

  function clearToasts() {
    toastQueue.length = 0;
    clearTimeout(toastTimer);
    toastTimer = 0;
    if (toastEl) toastEl.remove();
    toastEl = null;
    hudEl.classList.remove('has-toast');
  }

  // ---- HUD buttons -------------------------------------------------------------------------

  $('btn-menu').addEventListener('click', () => {
    sound('ui');
    openMenu();
  });

  let explainAt = 0;
  function explain(button, text) {
    hud.nope(button);
    sound('invalid');
    const now = performance.now();
    if (now - explainAt < 400) return; // double taps should not restart the tip
    explainAt = now;
    coach.say(text, 2400);
    announce(text);
  }

  $('btn-swap').addEventListener('click', (ev) => {
    const s = state();
    if (ev.currentTarget.classList.contains('is-active')) {
      safe(() => actions.cancelSwap());
      return;
    }
    if (!s || s.status !== 'playing') return;
    if (s.stars < SWAP_COST) {
      explain(ev.currentTarget, `Swap needs ${SWAP_COST} stars. Clear ★ blocks to earn them!`);
      return;
    }
    safe(() => actions.requestSwap());
  });

  $('btn-hint').addEventListener('click', (ev) => {
    const s = state();
    if (!s || s.status !== 'playing') return;
    if (s.stuck) {
      explain(ev.currentTarget, 'No block fits. Try a Swap!');
      return;
    }
    if (s.stars < HINT_COST) {
      explain(ev.currentTarget, 'Hint needs 1 star. Clear a ★ block to earn one!');
      return;
    }
    safe(() => actions.requestHint());
  });

  // ---- keyboard ----------------------------------------------------------------------------

  doc.addEventListener(
    'keydown',
    (ev) => {
      if (ev.key === 'Tab' || ev.key === 'Enter' || String(ev.key).startsWith('Arrow')) keyboardMode = true;
      if (ev.key === 'Escape' && stack.length) {
        if (handleBack()) ev.preventDefault();
      } else if ((ev.key === 'p' || ev.key === 'P') && !stack.length && isPlaying() && !ev.metaKey && !ev.ctrlKey) {
        openMenu();
      }
    },
    true,
  );
  doc.addEventListener('pointerdown', () => (keyboardMode = false), true);

  // ---- size --------------------------------------------------------------------------------

  let resizeRaf = 0;
  let lastKey = '';
  function onSizeChange() {
    resizeRaf = 0;
    const ins = getStageInsets();
    const key = `${col.clientWidth}x${col.clientHeight}|${ins.top}|${ins.bottom}`;
    if (key === lastKey) return;
    lastKey = key;
    for (const fn of resizeFns) safe(() => fn({ width: col.clientWidth, height: col.clientHeight }));
    coach.relayout();
  }
  const queueResize = () => {
    if (!resizeRaf) resizeRaf = requestAnimationFrame(onSizeChange);
  };
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(queueResize);
    ro.observe(col);
    ro.observe(band);
  } else {
    window.addEventListener('resize', queueResize);
  }

  /**
   * Heights (CSS px, from the canvas's top and bottom edges) covered by the HUD and the power-up
   * bar including their margins and safe areas: everything outside the free band.
   */
  function getStageInsets() {
    const t = band.offsetTop;
    return { top: t, bottom: Math.max(0, col.clientHeight - t - band.offsetHeight) };
  }

  // ---- public API --------------------------------------------------------------------------

  function firstGameEver(s) {
    if (!s || (s.stats && s.stats.placed > 0)) return false;
    const rec = safe(() => meta.records.get(), null);
    if (!rec) return true;
    return !((rec.classic && rec.classic.games) || Object.keys(rec.daily || {}).length);
  }

  /**
   * A new or restored game is on the board.
   * @param {any} s game state
   * @param {{ dateKey?: string|null }} [info] the Daily's date; when left out it is read from the
   *   Daily save, else today.
   */
  function sync(s, info) {
    resultsData = null;
    const mode = s ? s.mode : 'classic';
    gameDateKey = null;
    if (mode === 'daily') {
      const saved = loadSave('daily');
      gameDateKey = (info && info.dateKey) || (saved && saved.dateKey) || todayKey();
    }
    const today = !gameDateKey || gameDateKey === todayKey();
    hud.sync(s, bestFor(mode, gameDateKey), mode === 'daily' && today ? "Today's best" : 'Best');
    const chip = $('hud-daily');
    chip.hidden = mode !== 'daily';
    if (mode === 'daily') setText($('hud-daily-text'), formatDateKey(gameDateKey || ''));
    lastScore = s ? s.score : 0;
    bestAnnounced = false;
    coach.pause();
    coach.unsay();
    clearToasts();
    if (firstGameEver(s)) coach.begin();
    dropPlaceholder();
  }

  /**
   * The static board in index.html covers the wait for the modules. The renderer's first frame is
   * already queued when the first game is synced (main.js starts the renderer first), and frame
   * callbacks run in order, so two frames from now the canvas has drawn over it.
   */
  function dropPlaceholder() {
    if (!placeholder) return;
    const el = placeholder;
    placeholder = null;
    requestAnimationFrame(() => requestAnimationFrame(() => el.remove()));
  }

  function handleEvents(events, s) {
    if (!events || !events.length || !s) return;
    hud.update(events, s);
    for (const e of events) {
      if (e.type === 'placed') {
        coach.placed();
        coach.unsay(); // a tip about the last situation ("nothing fits", "needs stars") is stale now
      } else if (e.type === 'swap') coach.unsay();
      else if (e.type === 'score') {
        const m = milestoneCrossed(lastScore, s.score);
        if (m) announce(`${formatNumber(m)} points!`);
        if (!bestAnnounced && hud.bestBase > 0 && s.score > hud.bestBase) {
          bestAnnounced = true;
          announce('New best score!');
        }
        lastScore = s.score;
      } else if (e.type === 'stars' && e.gained > 0) {
        coach.once('stars', `Stars buy a Hint (${HINT_COST}★) or a Swap (${SWAP_COST}★)`);
      } else if (e.type === 'stuck') {
        announce('No block fits. Use Swap to get a new one.');
        coach.once('stuck', 'No room! Tap Swap to trade a block', 5000);
      }
    }
  }

  function setSwapMode(on) {
    hud.setSwapMode(on);
    coach.setSticky(on ? 'Tap a block to swap it' : '');
    if (on) announce('Swap: tap a block to trade it for a new one.');
  }

  function getStarTarget() {
    const a = hud.starAnchor().getBoundingClientRect();
    const c = canvas.getBoundingClientRect();
    return { x: a.left + a.width / 2 - c.left, y: a.top + a.height / 2 - c.top };
  }

  function setInstallable(can, kind) {
    installKind = can ? (kind === 'ios' ? 'ios' : 'prompt') : null;
    $('m-install').hidden = !installKind;
    if (!installKind && top() === 'install') back();
  }

  /**
   * @param {string|null} name 'menu' | 'results' | 'trophies' | 'backup' | 'install' | null
   * @param {any} [data] results: { mode, score, stats, record, dateKey, dayStreak, achievements }
   */
  function show(name, data) {
    const n = name == null ? null : name;
    if (n === null) closeAll();
    else if (renderers[n]) {
      if (top() === n) renderers[n](data);
      else open(n, data);
    }
  }

  hud.sync(null, bestFor('classic'));
  armHistory(); // so the first hardware back on the board opens the menu instead of leaving

  return {
    handleEvents,
    sync,
    show,
    isModalOpen: () => stack.length > 0,
    toast,
    setSwapMode,
    getStarTarget,
    getStageInsets,
    setInstallable,
    onResize(fn) {
      if (typeof fn === 'function') resizeFns.push(fn);
    },
    /** Input hooks: a piece was picked up / went back to the tray (the first-game coach). */
    pieceLifted: () => coach.lifted(),
    pieceReleased: () => coach.released(),
  };
}
