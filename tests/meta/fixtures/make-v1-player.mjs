#!/usr/bin/env node
// Regenerates v1-player.json: what the live version (commit 8bec1b8, stars/Swap/Hint) stored on a
// phone, and a backup code it exported. Runs that commit's own js/ and tests/meta/fakes.mjs.
// Usage (from the project root): node tests/meta/fixtures/make-v1-player.mjs
import { execSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const COMMIT = '8bec1b8';
const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'brickle-v1-'));
try {
  execSync(`git archive ${COMMIT} js tests/meta/fakes.mjs | tar -x -C "${dir}"`, { cwd: ROOT });
  const imp = (p) => import(pathToFileURL(join(dir, p)).href);
  const { Game } = await imp('js/core/index.js');
  const { device, boot } = await imp('tests/meta/fakes.mjs');

  const DAY = 24 * 3600 * 1000;
  const dev = device({ time: new Date(2026, 11, 10, 17).getTime() });
  const meta = await boot(dev, {
    validateSave: (mode, data) => { Game.deserialize(data.game); return true; },
  });
  meta.settings.set('theme', 'night');
  meta.settings.set('sfx', false);
  meta.settings.set('music', true);

  /** Greedy player: most lines first; asks for one Hint per game and Swaps when stuck. */
  function play(game, { maxTurns = Infinity, dateKey } = {}) {
    let hinted = false;
    const feed = (events) => {
      meta.achievements.handleEvents(events, game.state);
      const over = events.find((e) => e.type === 'gameOver');
      if (over) meta.records.recordGame({ mode: game.state.mode, score: over.score, stats: over.stats, dateKey });
    };
    while (game.state.status === 'playing' && game.state.turn < maxTurns) {
      const s = game.state;
      if (s.stuck) { feed(game.swap(s.tray.findIndex(Boolean))); continue; }
      if (!hinted && s.stars >= 1) { hinted = true; feed(game.hint()); }
      let best = null;
      s.tray.forEach((p, i) => {
        if (!p) return;
        for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
          const pv = game.preview(i, r, c);
          if (!pv.valid) continue;
          const lines = pv.clears.rows.length + pv.clears.cols.length;
          if (!best || lines > best.lines) best = { i, r, c, lines };
        }
      });
      feed(game.place(best.i, best.r, best.c));
    }
    return game;
  }

  for (let g = 0; g < 4; g++) { play(new Game({ mode: 'classic', seed: 100 + g })); dev.time += 3600 * 1000; }
  for (let d = 0; d < 3; d++) {
    const key = meta.daily.todayKey();
    play(new Game({ mode: 'daily', seed: meta.daily.seedFor(key) }), { dateKey: key });
    dev.time += DAY;
  }
  // A Classic game left in progress, saved the way the live main.js saves it.
  const live = play(new Game({ mode: 'classic', seed: 777 }), { maxTurns: 25 });
  meta.saves.save('classic', { game: live.serialize(), dateKey: null, savedAt: dev.time });
  await meta.saves.flush();

  const out = {
    about: `Written by Brickle ${COMMIT} (the live version with stars, Swap and Hint). Regenerate with make-v1-player.mjs.`,
    time: dev.time,
    localStorage: Object.fromEntries(dev.ls.map),
    indexedDB: Object.fromEntries(dev.idb.store()),
    backupCode: meta.backup.exportCode(),
    expect: {
      settings: meta.settings.get(),
      records: meta.records.get(),
      unlocked: meta.achievements.all().filter((a) => a.unlocked).map((a) => a.id),
      save: meta.saves.load('classic'),
    },
  };
  writeFileSync(fileURLToPath(new URL('./v1-player.json', import.meta.url)), JSON.stringify(out, null, 1) + '\n');
  console.log('unlocked:', out.expect.unlocked.join(', '));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
