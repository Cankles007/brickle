#!/usr/bin/env node
// Brickle simulator: plays complete seeded games through the real core `Game` with a bot, a
// greedy or a random policy, checks engine invariants on every action, and prints distributions
// that tell whether the piece generator feels fair and fun.
//
//   node tools/simulate.mjs                          # 200 games of each policy
//   node tools/simulate.mjs --games 300 --policy bot --seed 1
//   node tools/simulate.mjs --policy random,greedy --max-turns 1000 --json
//
// Options:
//   --games N        games per policy (default 200)
//   --policy P       random | casual | greedy | bot | all, or a comma list (default all)
//                    random = any legal move; casual = a sloppy human stand-in; greedy = best
//                    move without look-ahead; bot = the Hint search plus a Swap policy
//   --seed S         first game seed; game k uses seed S + k (default 1)
//   --max-turns T    stop a game after T placements and count it as "capped" (default 2000)
//   --no-check       skip the invariant checks (faster)
//   --json           print the summary as JSON instead of tables
//   --quiet          no progress line
// Exit code: 0 when every invariant held, 1 on any violation (the first few are printed), 2 on
// bad arguments.

import { pathToFileURL } from 'node:url';
import {
  Game, SWAP_COST, MAX_STARS, COMBO_WINDOW, COMBO_CAP, ALL_CLEAR_BONUS, TRAY_SIZE, createRng,
  fitsAnywhere, validPlacements, findClears,
} from '../js/core/index.js';
import { analyze, rankMoves, traySolvable } from '../js/ai/index.js';

// ---------------------------------------------------------------------------------------------
// Policies. Each returns { type: 'place', trayIndex, row, col } or { type: 'swap', trayIndex }.

function biggestPiece(tray, among) {
  let best = -1;
  let size = -1;
  for (let i = 0; i < tray.length; i++) {
    const p = tray[i];
    if (!p || (among && !among.includes(i))) continue;
    if (p.cells.length > size) {
      size = p.cells.length;
      best = i;
    }
  }
  return best;
}

export const POLICIES = {
  /** Uniformly random legal move; when stuck, swaps a random piece. */
  random: (rngSeed) => {
    const rng = createRng(rngSeed);
    return (state) => {
      if (state.stuck) {
        const slots = state.tray.map((p, i) => (p ? i : -1)).filter((i) => i >= 0);
        return { type: 'swap', trayIndex: slots[rng.int(slots.length)] };
      }
      const moves = [];
      state.tray.forEach((p, i) => {
        if (p) for (const [row, col] of validPlacements(state.board, p)) moves.push({ trayIndex: i, row, col });
      });
      return { type: 'place', ...moves[rng.int(moves.length)] };
    };
  },
  /** Best static move, no look-ahead; when stuck, swaps the biggest piece. */
  greedy: () => (state) => {
    if (state.stuck) return { type: 'swap', trayIndex: biggestPiece(state.tray) };
    const m = rankMoves(state, { lookahead: false })[0];
    return { type: 'place', trayIndex: m.trayIndex, row: m.row, col: m.col };
  },
  /**
   * A stand-in for a casual human: usually one of the 4 best-looking spots (no look-ahead),
   * sometimes (15%) any legal move; when stuck, swaps the biggest piece.
   */
  casual: (rngSeed) => {
    const rng = createRng(rngSeed);
    return (state) => {
      if (state.stuck) return { type: 'swap', trayIndex: biggestPiece(state.tray) };
      const moves = rankMoves(state, { lookahead: false });
      const m = rng.next() < 0.15 ? moves[rng.int(moves.length)] : moves[rng.int(Math.min(4, moves.length))];
      return { type: 'place', trayIndex: m.trayIndex, row: m.row, col: m.col };
    };
  },
  /**
   * The Hint search. Swap policy: when stuck, swap the biggest piece; when the best line still
   * strands a piece and stars allow it, swap that piece before it costs the game.
   */
  bot: () => (state) => {
    if (state.stuck) return { type: 'swap', trayIndex: biggestPiece(state.tray) };
    const a = analyze(state);
    if (a.strandedTrayIndexes.length && state.stars >= SWAP_COST) {
      return { type: 'swap', trayIndex: biggestPiece(state.tray, a.strandedTrayIndexes) };
    }
    const m = a.moves[0];
    return { type: 'place', trayIndex: m.trayIndex, row: m.row, col: m.col };
  },
};

// ---------------------------------------------------------------------------------------------
// Invariant checks.

const ORDER = /^placed (cleared (stars )?(allClear )?|comboLost )?score (trayRefilled )?(stuck |gameOver )?$/;

export class Violations {
  constructor(limit = 20) {
    this.list = [];
    this.count = 0;
    this.limit = limit;
  }
  add(ctx, msg) {
    this.count++;
    if (this.list.length < this.limit) this.list.push(`${ctx}: ${msg}`);
  }
}

export function snapshot(s) {
  return {
    board: s.board, tray: s.tray, score: s.score, combo: s.combo, sinceClear: s.sinceClear,
    stars: s.stars, status: s.status, stuck: s.stuck, turn: s.turn, stats: { ...s.stats },
  };
}

/** Our own resolution of a placement, independent of the engine. */
function expectPlacement(board, piece, row, col) {
  const cells = board.cells.slice();
  const stars = board.stars.slice();
  piece.cells.forEach(([r, c], i) => {
    const idx = (row + r) * 8 + (col + c);
    cells[idx] = piece.hue;
    stars[idx] = i === piece.star ? 1 : 0;
  });
  const rows = [];
  const cols = [];
  for (let r = 0; r < 8; r++) if ([0, 1, 2, 3, 4, 5, 6, 7].every((c) => cells[r * 8 + c])) rows.push(r);
  for (let c = 0; c < 8; c++) if ([0, 1, 2, 3, 4, 5, 6, 7].every((r) => cells[r * 8 + c])) cols.push(c);
  const clearedIdx = new Set();
  for (const r of rows) for (let c = 0; c < 8; c++) clearedIdx.add(r * 8 + c);
  for (const c of cols) for (let r = 0; r < 8; r++) clearedIdx.add(r * 8 + c);
  let starCount = 0;
  for (const i of clearedIdx) {
    if (stars[i]) starCount++;
    cells[i] = 0;
    stars[i] = 0;
  }
  return { cells, stars, rows, cols, clearedCount: clearedIdx.size, starCount };
}

export function checkPlace(v, ctx, game, before, action, events) {
  const s = game.state;
  const types = events.map((e) => e.type).join(' ') + ' ';
  if (!ORDER.test(types)) {
    v.add(ctx, `event order "${types.trim()}"`);
    return;
  }
  const by = (t) => events.find((e) => e.type === t);
  const piece = before.tray[action.trayIndex];
  const placed = events[0];
  if (placed.trayIndex !== action.trayIndex || placed.row !== action.row || placed.col !== action.col) v.add(ctx, 'placed: wrong slot/position');
  if (placed.piece !== piece) v.add(ctx, 'placed.piece is not the tray piece');
  if (placed.points !== piece.cells.length) v.add(ctx, `placed.points ${placed.points}`);
  const absCells = piece.cells.map(([r, c]) => [action.row + r, action.col + c]);
  if (JSON.stringify(placed.cells) !== JSON.stringify(absCells)) v.add(ctx, 'placed.cells wrong');

  const exp = expectPlacement(before.board, piece, action.row, action.col);
  const lines = exp.rows.length + exp.cols.length;
  const cleared = by('cleared');
  let delta = placed.points;
  let combo = before.combo;
  let stars = before.stars;
  if (lines > 0) {
    combo += 1;
    if (!cleared) v.add(ctx, `expected a clear of ${lines} lines`);
    else {
      if (JSON.stringify(cleared.rows) !== JSON.stringify(exp.rows) || JSON.stringify(cleared.cols) !== JSON.stringify(exp.cols)) v.add(ctx, 'cleared rows/cols wrong');
      if (cleared.lines !== lines) v.add(ctx, 'cleared.lines wrong');
      if (cleared.combo !== combo) v.add(ctx, `cleared.combo ${cleared.combo}, expected ${combo}`);
      if (cleared.points !== 10 * lines * lines * Math.min(combo, COMBO_CAP)) v.add(ctx, 'cleared.points wrong');
      if (cleared.cells.length !== exp.clearedCount) v.add(ctx, `cleared.cells ${cleared.cells.length} != ${exp.clearedCount}`);
      const keys = new Set(cleared.cells.map((c) => c.row * 8 + c.col));
      if (keys.size !== cleared.cells.length) v.add(ctx, 'cleared.cells has duplicates');
      delta += cleared.points;
    }
    const st = by('stars');
    if (exp.starCount > 0) {
      const gained = Math.min(exp.starCount, MAX_STARS - before.stars);
      stars += gained;
      if (!st) v.add(ctx, 'missing stars event');
      else if (st.collected !== exp.starCount || st.gained !== gained || st.total !== stars) v.add(ctx, `stars event ${JSON.stringify(st)}`);
    } else if (st) v.add(ctx, 'unexpected stars event');
    const empty = exp.cells.every((x) => x === 0);
    const ac = by('allClear');
    if (empty !== !!ac) v.add(ctx, 'allClear mismatch');
    if (ac) {
      if (ac.points !== ALL_CLEAR_BONUS) v.add(ctx, 'allClear.points');
      delta += ac.points;
    }
  } else {
    if (cleared) v.add(ctx, 'unexpected clear');
    const lost = before.combo > 0 && before.sinceClear + 1 >= COMBO_WINDOW;
    const cl = by('comboLost');
    if (lost !== !!cl) v.add(ctx, 'comboLost mismatch');
    if (cl && cl.previous !== before.combo) v.add(ctx, 'comboLost.previous');
    if (lost) combo = 0;
  }
  const sc = by('score');
  if (sc.delta !== delta) v.add(ctx, `score.delta ${sc.delta}, expected ${delta}`);
  if (sc.score !== before.score + delta || s.score !== sc.score) v.add(ctx, 'score total inconsistent');
  if (s.combo !== combo) v.add(ctx, `state.combo ${s.combo}, expected ${combo}`);
  if (s.sinceClear !== (lines > 0 ? 0 : before.sinceClear + 1)) v.add(ctx, 'sinceClear');
  if (s.stars !== stars) v.add(ctx, `state.stars ${s.stars}, expected ${stars}`);
  if (s.turn !== before.turn + 1) v.add(ctx, 'turn');
  if (s.stats.placed !== before.stats.placed + 1 || s.stats.lines !== before.stats.lines + lines) v.add(ctx, 'stats');

  if (s.board === before.board) v.add(ctx, 'board object reused');
  if (JSON.stringify(s.board.cells) !== JSON.stringify(exp.cells) || JSON.stringify(s.board.stars) !== JSON.stringify(exp.stars)) v.add(ctx, 'board differs from expected');
  const full = findClears(s.board);
  if (full.rows.length || full.cols.length) v.add(ctx, 'a full line is left on the board');

  const emptied = before.tray.map((p, i) => (i === action.trayIndex ? null : p));
  const refill = by('trayRefilled');
  if (emptied.every((p) => p === null)) {
    if (!refill) v.add(ctx, 'tray empty but not refilled');
    else {
      if (refill.tray.length !== TRAY_SIZE || refill.tray.some((p) => !p)) v.add(ctx, 'refilled tray malformed');
      if (s.tray.some((p, i) => p !== refill.tray[i])) v.add(ctx, 'state.tray != trayRefilled.tray');
    }
  } else {
    if (refill) v.add(ctx, 'refill while pieces remain');
    if (s.tray.some((p, i) => p !== emptied[i])) v.add(ctx, 'tray slot not emptied correctly');
  }
  const anyFits = s.tray.some((p) => p && fitsAnywhere(s.board, p));
  const stuck = by('stuck');
  const over = by('gameOver');
  if (anyFits) {
    if (stuck || over || s.stuck || s.status !== 'playing') v.add(ctx, 'stuck/over while a piece fits');
  } else if (s.stars >= SWAP_COST) {
    if (!stuck || !s.stuck || s.status !== 'playing') v.add(ctx, 'should be stuck');
  } else if (!over || s.status !== 'over' || over.score !== s.score) v.add(ctx, 'should be game over');
}

function checkSwap(v, ctx, game, before, action, events) {
  const s = game.state;
  if (events.length !== 1 || events[0].type !== 'swap') {
    v.add(ctx, `swap events ${events.map((e) => e.type).join(',')}`);
    return;
  }
  const e = events[0];
  if (e.trayIndex !== action.trayIndex || e.oldPiece !== before.tray[action.trayIndex]) v.add(ctx, 'swap.oldPiece/trayIndex');
  if (e.stars !== before.stars - SWAP_COST || s.stars !== e.stars) v.add(ctx, 'swap.stars');
  if (s.tray[action.trayIndex] !== e.newPiece) v.add(ctx, 'swap.newPiece not in tray');
  if (!fitsAnywhere(s.board, e.newPiece)) v.add(ctx, 'rescue piece does not fit');
  if (s.stuck) v.add(ctx, 'still stuck after swap');
  if (s.stats.swaps !== before.stats.swaps + 1) v.add(ctx, 'stats.swaps');
}

const serial = (g) => JSON.stringify(g.serialize());

// ---------------------------------------------------------------------------------------------
// One game.

/**
 * @param {'bot'|'greedy'|'casual'|'random'} policyName
 * @param {number} seed
 * @param {{ maxTurns?: number, check?: boolean, violations?: Violations }} [opts]
 */
export function runGame(policyName, seed, opts = {}) {
  const maxTurns = opts.maxTurns ?? 2000;
  const check = opts.check !== false;
  const v = opts.violations || new Violations();
  const decide = POLICIES[policyName]((seed * 2654435761) >>> 0);
  const game = new Game({ seed });
  const state = game.state;
  const rec = {
    seed, score: 0, turns: 0, trays: 0, ended: 'over', linesPerClear: [], combos: [],
    stars: 0, swaps: 0, stuck: 0, allClears: 0, trayFits: [0, 0, 0, 0], traySolvable: [0, 0, 0],
  };
  const noteTray = (tray) => {
    rec.trays++;
    const fits = tray.filter((p) => p && fitsAnywhere(state.board, p)).length;
    rec.trayFits[fits]++;
    const ok = traySolvable(state.board, tray);
    rec.traySolvable[ok === true ? 0 : ok === false ? 1 : 2]++;
  };
  noteTray(state.tray);

  let lastEvents = null;
  let subCalls = 0;
  game.subscribe((events, st) => {
    lastEvents = events;
    subCalls++;
    if (st !== state) v.add(`seed ${seed}`, 'subscriber got a different state object');
  });

  // Serialization check: at one point per game, clone and play the next stretch on both.
  const checkAt = check ? (seed * 7919) % 40 : -1;
  let twin = null;
  let twinLeft = 0;

  let steps = 0;
  while (state.status === 'playing' && state.turn < maxTurns) {
    const ctx = `${policyName} seed ${seed} turn ${state.turn}`;
    if (++steps > maxTurns * 4 + 100) {
      v.add(ctx, 'no progress (policy loop?)');
      break;
    }
    if (check && state.turn === checkAt && !twin) {
      const data = JSON.parse(serial(game));
      twin = Game.deserialize(data);
      twinLeft = 30;
      if (serial(twin) !== JSON.stringify(data)) v.add(ctx, 'serialize(deserialize(x)) != x');
    }
    if (check && steps % 97 === 0) {
      // Probe: rejected actions return one invalid event and change nothing.
      const snap = serial(game);
      const bad = game.place(0, -3, 9);
      if (bad.length !== 1 || bad[0].type !== 'invalid' || bad[0].action !== 'place' || serial(game) !== snap) v.add(ctx, 'invalid place changed state');
    }

    const before = snapshot(state);
    const action = decide(state);
    const events = action.type === 'swap'
      ? game.swap(action.trayIndex)
      : game.place(action.trayIndex, action.row, action.col);
    if (game.state !== state) v.add(ctx, 'state identity changed');
    if (lastEvents !== events) v.add(ctx, 'subscriber did not get the returned events array');
    if (events[0] && events[0].type === 'invalid') {
      v.add(ctx, `policy action rejected: ${JSON.stringify(events[0])} for ${JSON.stringify(action)}`);
      break;
    }
    if (check) {
      if (action.type === 'swap') checkSwap(v, ctx, game, before, action, events);
      else checkPlace(v, ctx, game, before, action, events);
    }
    if (twin) {
      const tev = action.type === 'swap'
        ? twin.swap(action.trayIndex)
        : twin.place(action.trayIndex, action.row, action.col);
      if (JSON.stringify(tev) !== JSON.stringify(events) || serial(twin) !== serial(game)) {
        v.add(ctx, 'deserialized game diverged from the original');
        twin = null;
      } else if (--twinLeft <= 0) twin = null;
    }

    for (const e of events) {
      if (e.type === 'cleared') rec.linesPerClear.push(e.lines);
      else if (e.type === 'comboLost') rec.combos.push(e.previous);
      else if (e.type === 'stuck') rec.stuck++;
      else if (e.type === 'trayRefilled') noteTray(e.tray);
    }
  }
  if (state.status === 'playing') rec.ended = 'capped';
  if (state.combo > 0) rec.combos.push(state.combo);
  rec.score = state.score;
  rec.turns = state.turn;
  rec.stars = state.stats.stars;
  rec.swaps = state.stats.swaps;
  rec.allClears = state.stats.allClears;
  rec.bestCombo = state.stats.bestCombo;
  if (check) {
    const lines = rec.linesPerClear.reduce((a, b) => a + b, 0);
    if (lines !== state.stats.lines || rec.linesPerClear.length !== state.stats.clears) v.add(`seed ${seed}`, 'stats.lines/clears disagree with events');
    if (subCalls < steps) v.add(`seed ${seed}`, 'subscriber missed actions');
  }
  return rec;
}

// ---------------------------------------------------------------------------------------------
// Batches and reporting.

function quantile(sorted, q) {
  if (!sorted.length) return 0;
  const i = (sorted.length - 1) * q;
  const a = Math.floor(i);
  const b = Math.ceil(i);
  return sorted[a] + (sorted[b] - sorted[a]) * (i - a);
}

function dist(values) {
  const s = values.slice().sort((a, b) => a - b);
  const mean = s.reduce((a, b) => a + b, 0) / (s.length || 1);
  return { mean, p10: quantile(s, 0.1), median: quantile(s, 0.5), p90: quantile(s, 0.9), max: s.length ? s[s.length - 1] : 0 };
}

function histogram(values, buckets) {
  const out = new Array(buckets.length).fill(0);
  for (const x of values) {
    let k = buckets.findIndex(([lo, hi]) => x >= lo && x <= hi);
    if (k < 0) k = buckets.length - 1;
    out[k]++;
  }
  return out;
}

/** Play `games` games with one policy and summarise. */
export function runBatch(policyName, { games = 200, seed = 1, maxTurns = 2000, check = true, onProgress } = {}) {
  const violations = new Violations();
  const recs = [];
  const t0 = performance.now();
  for (let k = 0; k < games; k++) {
    recs.push(runGame(policyName, (seed + k) >>> 0, { maxTurns, check, violations }));
    if (onProgress) onProgress(policyName, k + 1, games);
  }
  const ms = performance.now() - t0;
  const lines = recs.flatMap((r) => r.linesPerClear);
  const combos = recs.flatMap((r) => r.combos);
  const sum = (f) => recs.reduce((a, r) => a + f(r), 0);
  const trays = sum((r) => r.trays);
  return {
    policy: policyName,
    games,
    seconds: ms / 1000,
    score: dist(recs.map((r) => r.score)),
    turns: dist(recs.map((r) => r.turns)),
    capped: recs.filter((r) => r.ended === 'capped').length,
    shortGames: recs.filter((r) => r.ended === 'over' && r.turns <= 10).length,
    clearsPerTurn: lines.length / Math.max(1, sum((r) => r.turns)),
    linesPerClear: { buckets: ['1', '2', '3', '4+'], counts: histogram(lines, [[1, 1], [2, 2], [3, 3], [4, 99]]) },
    comboLength: { buckets: ['1', '2', '3-4', '5-9', '10-19', '20+'], counts: histogram(combos, [[1, 1], [2, 2], [3, 4], [5, 9], [10, 19], [20, 1e9]]) },
    bestCombo: dist(recs.map((r) => r.bestCombo)),
    stars: dist(recs.map((r) => r.stars)),
    swaps: dist(recs.map((r) => r.swaps)),
    allClears: sum((r) => r.allClears),
    gamesStuck: recs.filter((r) => r.stuck > 0).length,
    stuckEvents: sum((r) => r.stuck),
    trays,
    trayFits: [0, 1, 2, 3].map((k) => sum((r) => r.trayFits[k])),
    traySolvable: { yes: sum((r) => r.traySolvable[0]), no: sum((r) => r.traySolvable[1]), unknown: sum((r) => r.traySolvable[2]) },
    violations: violations.count,
    violationSamples: violations.list,
  };
}

const fmt = (x, d = 0) => (Number.isFinite(x) ? x.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d }) : String(x));
const pct = (n, of) => `${of ? ((100 * n) / of).toFixed(1) : '0.0'}%`;


export function formatReport(results, { maxTurns }) {
  const rows = [];
  const section = (title) => rows.push({ title });
  const add = (label, f) => rows.push({ cells: [label, ...results.map(f)] });
  const dist5 = (label, key, digits = 0) => {
    section(label);
    for (const [name, k] of [['mean', 'mean'], ['median', 'median'], ['p10', 'p10'], ['p90', 'p90'], ['max', 'max']]) {
      add(`  ${name}`, (r) => fmt(r[key][k], digits));
    }
  };
  const histRows = (label, key) => {
    section(label);
    results[0][key].buckets.forEach((b, i) => {
      add(`  ${b}`, (r) => pct(r[key].counts[i], r[key].counts.reduce((a, x) => a + x, 0)));
    });
  };
  add('games played', (r) => `${r.games} in ${fmt(r.seconds, 1)} s`);
  dist5('score', 'score');
  dist5('placements survived', 'turns');
  add(`  ended within 10 placements`, (r) => pct(r.shortGames, r.games));
  add(`  still alive at the ${maxTurns} cap`, (r) => pct(r.capped, r.games));
  section('clearing');
  add('  clears per placement', (r) => fmt(r.clearsPerTurn, 3));
  add('  All Clears (total)', (r) => String(r.allClears));
  histRows('lines per clear', 'linesPerClear');
  histRows('combo lengths (clears in one combo)', 'comboLength');
  dist5('best combo per game', 'bestCombo', 1);
  dist5('stars earned per game', 'stars', 1);
  dist5('swaps used per game', 'swaps', 1);
  section('stuck (nothing fits, Swap affordable)');
  add('  games that hit it', (r) => pct(r.gamesStuck, r.games));
  add('  times in total', (r) => String(r.stuckEvents));
  section('freshly dealt trays: pieces that fit');
  for (let k = 0; k <= 3; k++) add(`  ${k} of 3`, (r) => pct(r.trayFits[k], r.trays));
  add('  all 3, in some order', (r) => pct(r.traySolvable.yes, r.trays));
  add('  (trays dealt)', (r) => fmt(r.trays));
  add('invariant violations', (r) => (r.violations ? `${r.violations} ✗` : '0 ✓'));

  const header = ['', ...results.map((r) => r.policy)];
  const widths = header.map((h) => h.length);
  for (const row of rows) if (row.cells) row.cells.forEach((c, i) => { widths[i] = Math.max(widths[i], c.length); });
  widths.forEach((w, i) => { if (i > 0) widths[i] = Math.max(w, 10); });
  const line = (cells) => cells.map((c, i) => (i === 0 ? c.padEnd(widths[0]) : c.padStart(widths[i]))).join('   ');
  const out = [line(header), widths.map((w) => '─'.repeat(w)).join('   ')];
  for (const row of rows) out.push(row.title ? row.title : line(row.cells));
  for (const r of results) for (const v of r.violationSamples) out.push(`  ✗ [${r.policy}] ${v}`);
  return out.join('\n');
}

function parseArgs(argv) {
  const o = { games: 200, policy: 'all', seed: 1, maxTurns: 2000, check: true, json: false, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--games') o.games = Number(next());
    else if (a === '--policy') o.policy = next();
    else if (a === '--seed') o.seed = Number(next());
    else if (a === '--max-turns') o.maxTurns = Number(next());
    else if (a === '--no-check') o.check = false;
    else if (a === '--json') o.json = true;
    else if (a === '--quiet') o.quiet = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`unknown option ${a}`);
  }
  const policies = o.policy === 'all' ? ['random', 'casual', 'greedy', 'bot'] : o.policy.split(',');
  for (const p of policies) if (!POLICIES[p]) throw new Error(`unknown policy ${p}`);
  if (!(o.games > 0) || !Number.isInteger(o.games)) throw new Error('--games must be a positive integer');
  if (!Number.isInteger(o.seed)) throw new Error('--seed must be an integer');
  if (!(o.maxTurns > 0)) throw new Error('--max-turns must be positive');
  o.policies = policies;
  return o;
}

async function main() {
  let o;
  try {
    o = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`simulate: ${e.message}`);
    process.exit(2);
  }
  if (o.help) {
    console.log('usage: node tools/simulate.mjs [--games N] [--policy random|casual|greedy|bot|all] [--seed S] [--max-turns T] [--no-check] [--json] [--quiet]');
    return;
  }
  const tty = process.stderr.isTTY && !o.quiet;
  const results = o.policies.map((p) => runBatch(p, {
    games: o.games, seed: o.seed, maxTurns: o.maxTurns, check: o.check,
    onProgress: tty ? (name, k, n) => process.stderr.write(`\r${name}: ${k}/${n} games`.padEnd(40)) : null,
  }));
  if (tty) process.stderr.write('\r'.padEnd(41) + '\r');
  if (o.json) console.log(JSON.stringify({ options: { games: o.games, seed: o.seed, maxTurns: o.maxTurns }, results }, null, 2));
  else {
    console.log(`Brickle simulator — ${o.games} games per policy, seeds ${o.seed}…${o.seed + o.games - 1}, cap ${o.maxTurns} placements${o.check ? ', invariants checked' : ''}\n`);
    console.log(formatReport(results, o));
  }
  const bad = results.reduce((a, r) => a + r.violations, 0);
  if (bad) {
    console.error(`\nsimulate: ${bad} invariant violation(s)`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
