// The simulator: invariants hold on the real engine, the checker catches tampering, and the bot
// clearly outplays the random policy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Game } from '../../js/core/index.js';
import { runBatch, runGame, checkPlace, snapshot, Violations, formatReport } from '../../tools/simulate.mjs';
import { bestMove } from '../../js/ai/index.js';

test('bot clearly outscores the random policy over fixed seeds, no invariant violations', () => {
  const opts = { games: 8, seed: 500, maxTurns: 300 };
  const bot = runBatch('bot', opts);
  const random = runBatch('random', opts);
  const greedy = runBatch('greedy', { ...opts, games: 4 });
  const casual = runBatch('casual', { ...opts, games: 4 });
  assert.equal(casual.violations, 0, casual.violationSamples.join('\n'));
  assert.equal(bot.violations, 0, bot.violationSamples.join('\n'));
  assert.equal(random.violations, 0, random.violationSamples.join('\n'));
  assert.equal(greedy.violations, 0, greedy.violationSamples.join('\n'));
  assert.ok(bot.score.mean > 10 * random.score.mean, `bot ${bot.score.mean} vs random ${random.score.mean}`);
  assert.ok(bot.turns.median > 5 * random.turns.median);
  const text = formatReport([random, greedy, bot], opts);
  assert.match(text, /invariant violations\s+0 ✓/);
});

test('games are reproducible from the seed', () => {
  const a = runGame('bot', 77, { maxTurns: 120 });
  const b = runGame('bot', 77, { maxTurns: 120 });
  assert.deepEqual(a, b);
  const r1 = runGame('random', 78, { maxTurns: 120 });
  const r2 = runGame('random', 78, { maxTurns: 120 });
  assert.deepEqual(r1, r2);
});

test('the checker flags tampered events', () => {
  const game = new Game({ seed: 3 });
  const before = snapshot(game.state);
  const m = bestMove(game.state);
  const action = { type: 'place', trayIndex: m.trayIndex, row: m.row, col: m.col };
  const events = game.place(m.trayIndex, m.row, m.col);

  const ok = new Violations();
  checkPlace(ok, 't', game, before, action, events);
  assert.equal(ok.count, 0, ok.list.join('\n'));

  const badScore = new Violations();
  checkPlace(badScore, 't', game, before, action, events.map((e) => (e.type === 'score' ? { ...e, delta: e.delta + 1 } : e)));
  assert.ok(badScore.count > 0);

  const badOrder = new Violations();
  checkPlace(badOrder, 't', game, before, action, [...events].reverse());
  assert.ok(badOrder.list.some((s) => s.includes('event order')));
});

test('every game ends: even the look-ahead bot runs out of road, and score grows linearly', () => {
  const greedy = runBatch('greedy', { games: 6, seed: 900, maxTurns: 3000, check: false });
  assert.equal(greedy.capped, 0, 'greedy games end');
  assert.ok(greedy.turns.median > 250 && greedy.turns.median < 900, `greedy median ${greedy.turns.median}`);
  const bot = runBatch('bot', { games: 4, seed: 900, maxTurns: 4000, check: false });
  assert.equal(bot.capped, 0, 'bot games end');
  assert.ok(bot.turns.median > greedy.turns.median, 'better play lasts longer');
  // With the combo multiplier capped, points per placement stay in a sane band (no explosion).
  assert.ok(bot.score.max / bot.turns.max < 150, `bot ${bot.score.max} points in ${bot.turns.max} placements`);
});
