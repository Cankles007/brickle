#!/usr/bin/env node
// Objective check of the real synthesis: renders every SFX (pre-rendered buffer path and the live
// synthesis fallback), single moves, a worst-case burst, ten moves in three seconds, a clear every
// 100 ms, voice stealing and a minute of music through OfflineAudioContext in Chromium (via
// dev/audio.html) and asserts the verdicts, including how long after a move anything still chimes
// ("-40dB@": seconds until the signal stays 40 dB under its peak). Not part of `npm test` (needs a
// browser). Usage: node tests/audio/verify-render.mjs
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';

const PORT = 4313;
const base = `http://127.0.0.1:${PORT}`;

async function up() {
  try {
    const r = await fetch(`${base}/dev/audio.html`);
    return r.ok;
  } catch {
    return false;
  }
}

let server = null;
if (!(await up())) {
  server = spawn(process.execPath, ['tools/serve.mjs', String(PORT)], { stdio: 'ignore' });
  for (let i = 0; i < 50 && !(await up()); i++) await new Promise((r) => setTimeout(r, 100));
}

const browser = await chromium.launch();
let failed = 0;
try {
  const page = await browser.newPage();
  const logs = [];
  page.on('console', (m) => logs.push(`${m.type()}: ${m.text()}`));
  page.on('pageerror', (e) => logs.push(`pageerror: ${e.message}`));
  await page.goto(`${base}/dev/audio.html`);
  await page.waitForFunction(() => !!window.audioLab);
  const rows = await page.evaluate(() => window.audioLab.report());
  const pad = (s, n) => String(s).padEnd(n);
  const f = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '-');
  console.log(pad('sound', 48), 'peakdB rawPk  rmsdB  dur/max     -40dB@ DC        onset  tail     <250 mid  >6k worstHF');
  for (const r of rows) {
    const bad = Object.entries(r.verdicts).filter(([, ok]) => !ok).map(([k]) => k);
    if (bad.length) failed++;
    console.log(
      pad(r.name.slice(0, 47), 48), pad(f(r.peakDb, 1), 6), pad(f(r.rawPeak), 6), pad(f(r.rmsDb, 1), 6),
      pad(`${f(r.dur)}/${f(r.maxDur)}`, 11), pad(r.tailLimit !== undefined ? f(r.tail40) : '', 6), pad(r.dc.toExponential(1), 9), pad(f(r.onsetJump, 3), 6),
      pad(r.tailMax.toExponential(1), 8), pad(`${f(r.low * 100, 0)}%`, 4), pad(`${f(r.mid * 100, 0)}%`, 4),
      pad(`${f(r.high * 100, 1)}%`, 4), f(r.worstHf * 100, 1) + '%',
      `d2=${f(r.d2, 3)}`,
      r.compPeak !== undefined ? `compOnlyPk=${f(r.compPeak)}` : '',
      r.peakVoices ? `voices<=${r.peakVoices}` : '',
      bad.length ? `  FAIL: ${bad.join(',')}` : '',
    );
  }
  if (logs.length) console.log('\nconsole output from page:\n' + logs.join('\n'));
  console.log(failed ? `\n${failed} render(s) failed a check` : '\nall renders passed');
} finally {
  await browser.close();
  if (server) server.kill();
}
process.exit(failed ? 1 : 0);
