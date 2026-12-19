import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  lzwCompress, lzwDecompress, base32Encode, base32Decode, encodeCode, decodeCode, ERR, utf8Encode, utf8Decode,
} from '../../js/meta/backup.js';
import { createRng } from './rng.mjs';
import { device, boot, fakeGame } from './fakes.mjs';

const stats = { placed: 50, cellsPlaced: 150, lines: 30, clears: 20, bestCombo: 6, maxLines: 3, stars: 4, swaps: 1, hints: 2, allClears: 1 };

test('LZW round-trips random, repetitive, tiny and large inputs (incl. dictionary overflow)', () => {
  const rng = createRng(7);
  const cases = [
    new Uint8Array(0),
    Uint8Array.of(65),
    Uint8Array.of(65, 65, 65, 65, 65, 65, 65), // KwKwK
    utf8Encode('{"cells":[' + '0,'.repeat(5000) + '1]}'),
    Uint8Array.from({ length: 5000 }, () => Math.floor(rng() * 256)),
    Uint8Array.from({ length: 300_000 }, (_, i) => (i * 31 + Math.floor(rng() * 3)) & 0xff), // > 65536 codes
  ];
  for (const c of cases) {
    const packed = lzwCompress(c);
    assert.deepEqual(lzwDecompress(packed, c.length), c);
  }
  assert.throws(() => lzwDecompress(lzwCompress(cases[3]).slice(0, 10), cases[3].length));
});

test('base32 round-trips and decodes O/I/L aliases', () => {
  const rng = createRng(3);
  for (let n = 0; n < 40; n++) {
    const b = Uint8Array.from({ length: n }, () => Math.floor(rng() * 256));
    const s = base32Encode(b);
    assert.match(s, /^[0-9A-HJKMNP-TV-Z]*$/);
    assert.deepEqual(base32Decode(s), b);
  }
  assert.deepEqual(base32Decode('O1'), base32Decode('0I'));
  assert.deepEqual(base32Decode('0L'), base32Decode('01'));
  assert.throws(() => base32Decode('0U'));
});

test('utf8 helpers handle emoji and accents', () => {
  const s = 'Brickle ✨ héllo 🧱';
  assert.equal(utf8Decode(utf8Encode(s)), s);
});

test('code: prefix, alphabet, compression, and mangled-input tolerance', () => {
  const data = { hello: 'world', n: [1, 2, 3], board: new Array(64).fill(0), emoji: '🌈' };
  const code = encodeCode(data);
  assert.match(code, /^BRK1[0-9A-HJKMNP-TV-Z]+$/);
  assert.ok(code.length < JSON.stringify(data).length, 'compressed');
  const variants = [
    code,
    code.toLowerCase(),
    `  "${code}"  `,
    `“${code}”`,
    '`' + code + '`',
    code.match(/.{1,30}/g).join('\n'),
    code.match(/.{1,5}/g).join(' '),
    code.match(/.{1,5}/g).join('-'),
    code.split('').join('\u200b'),
    `Here is my Brickle backup:\n\n${code}\n\nSent from my phone`,
    `<${code}>.`,
  ];
  for (const v of variants) assert.deepEqual(decodeCode(v), { ok: true, data }, JSON.stringify(v.slice(0, 40)));
});

test('code: clear errors for empty, foreign, truncated, typo and newer-version input', () => {
  const code = encodeCode({ x: 'y'.repeat(200) });
  assert.deepEqual(decodeCode(''), { ok: false, error: ERR.empty });
  assert.deepEqual(decodeCode('   \n'), { ok: false, error: ERR.empty });
  assert.deepEqual(decodeCode(undefined), { ok: false, error: ERR.empty });
  assert.deepEqual(decodeCode('hello there'), { ok: false, error: ERR.notACode });
  assert.deepEqual(decodeCode('https://example.com/?q=1'), { ok: false, error: ERR.notACode });
  assert.deepEqual(decodeCode(code.slice(0, code.length - 3)), { ok: false, error: ERR.damaged });
  assert.deepEqual(decodeCode(code.slice(0, 8)), { ok: false, error: ERR.damaged });
  assert.deepEqual(decodeCode('BRK1'), { ok: false, error: ERR.damaged });
  const i = 20;
  const typo = code.slice(0, i) + (code[i] === 'A' ? 'B' : 'A') + code.slice(i + 1);
  assert.deepEqual(decodeCode(typo), { ok: false, error: ERR.damaged });
  assert.deepEqual(decodeCode(code.slice(0, 15) + 'U' + code.slice(16)), { ok: false, error: ERR.damaged });
  assert.deepEqual(decodeCode('BRK2' + code.slice(4)), { ok: false, error: ERR.newer });
  for (const e of Object.values(ERR)) assert.ok(e.length < 140 && /[.]$/.test(e));
});

async function playedDevice() {
  const dev = device({ time: new Date(2026, 11, 18, 17).getTime() });
  const m = await boot(dev);
  m.settings.set('music', true);
  m.settings.set('theme', 'night');
  m.settings.set('haptics', false);
  for (let i = 0; i < 12; i++) m.records.recordGame({ mode: 'classic', score: 1000 + i * 100, stats });
  m.records.recordGame({ mode: 'daily', score: 777, stats });
  m.achievements.handleEvents([{ type: 'cleared', rows: [0, 1, 2], cols: [], lines: 3, cells: [], points: 90, combo: 2 }], { mode: 'classic' });
  m.saves.save('classic', fakeGame(4321, 60));
  m.saves.save('daily', fakeGame(222, 9));
  return { dev, m };
}

test('export → import on a fresh device restores everything; code stays compact', async () => {
  const { m } = await playedDevice();
  const code = m.backup.exportCode();
  assert.ok(code.length < 2500, `code is ${code.length} chars`);
  const fresh = await boot(device());
  assert.deepEqual(fresh.backup.importCode(code), { ok: true });
  assert.deepEqual(fresh.settings.get(), m.settings.get());
  assert.deepEqual(fresh.records.get(), m.records.get());
  assert.deepEqual(fresh.saves.load('classic'), m.saves.load('classic'));
  assert.deepEqual(fresh.saves.load('daily'), m.saves.load('daily'));
  const unlocked = (x) => x.achievements.all().filter((a) => a.unlocked).map((a) => a.id).sort();
  // Superset: the importer also unlocks what the imported records prove (retroactive unlocks).
  for (const id of unlocked(m)) assert.ok(unlocked(fresh).includes(id), id);
  assert.ok(unlocked(fresh).includes('hat-trick') && unlocked(fresh).includes('warming-up'));
});

test('import persists: it survives a reload of the importing device', async () => {
  const { m } = await playedDevice();
  const dev = device();
  const fresh = await boot(dev);
  fresh.backup.importCode(m.backup.exportCode());
  await fresh.saves.flush();
  const again = await boot(dev);
  assert.equal(again.records.bestFor('classic'), 2100);
  assert.equal(again.saves.load('classic').score, 4321);
  dev.ls.clear();
  assert.equal((await boot(dev)).records.bestFor('classic'), 2100, 'IndexedDB got it too');
});

test('import merges safely: never lowers a best, never re-locks, never replaces a newer game', async () => {
  const { m: older } = await playedDevice();
  const oldCode = older.backup.exportCode();

  const dev = device({ time: new Date(2026, 11, 20, 12).getTime() });
  const me = await boot(dev);
  me.records.recordGame({ mode: 'classic', score: 9000, stats });
  me.achievements.handleEvents([{ type: 'allClear', points: 300 }], { mode: 'classic' });
  me.saves.save('classic', fakeGame(50, 3)); // newer than the code's game
  const notify = [];
  me.settings.subscribe((s, key) => notify.push(key));

  assert.deepEqual(me.backup.importCode(oldCode), { ok: true });
  assert.equal(me.records.bestFor('classic'), 9000, 'best kept');
  assert.equal(me.records.get().classic.games, 12, 'max, not sum');
  assert.equal(me.records.bestFor('daily', '2026-12-18'), 777, 'daily history merged');
  const on = new Set(me.achievements.all().filter((a) => a.unlocked).map((a) => a.id));
  assert.ok(on.has('all-clear') && on.has('hat-trick') && on.has('score-5k'));
  assert.equal(me.saves.load('classic').score, 50, 'newer local game kept');
  assert.equal(me.saves.load('daily').score, 222, 'empty slot filled');
  assert.equal(me.settings.get().music, true, 'settings restored');
  assert.deepEqual(notify, [null], 'subscribers told once');

  // Importing twice changes nothing.
  const snap = JSON.stringify([me.records.get(), me.achievements.all()]);
  me.backup.importCode(oldCode);
  assert.equal(JSON.stringify([me.records.get(), me.achievements.all()]), snap);

  // An older local game is replaced by the code's newer one.
  const dev2 = device({ time: new Date(2026, 11, 1).getTime() });
  const stale = await boot(dev2);
  stale.saves.save('classic', fakeGame(1, 1));
  stale.backup.importCode(oldCode);
  assert.equal(stale.saves.load('classic').score, 4321);
});

test('import rejects payloads that decode but are not Brickle backups, changing nothing', async () => {
  const m = await boot(device());
  m.records.recordGame({ mode: 'classic', score: 10 });
  assert.equal(m.backup.importCode(encodeCode([1, 2, 3])).ok, false);
  assert.equal(m.backup.importCode(encodeCode({ v: 99 })).error, ERR.newer);
  assert.equal(m.backup.importCode(encodeCode('just a string')).error, ERR.unreadable);
  const weird = m.backup.importCode(encodeCode({ v: 1, r: { classic: { best: 'x' } }, a: 5, s: { volume: 9 }, g: { classic: 'nope' } }));
  assert.equal(weird.ok, true, 'partial junk is sanitised, not fatal');
  assert.equal(m.records.bestFor('classic'), 10);
  assert.equal('volume' in m.settings.get(), false, 'retired setting dropped');
});

test('validateSave hook filters imported games', async () => {
  const { m } = await playedDevice();
  const fresh = await boot(device(), { validateSave: (mode) => mode !== 'daily' });
  fresh.backup.importCode(m.backup.exportCode());
  assert.equal(fresh.saves.load('daily'), null);
  assert.equal(fresh.saves.load('classic').score, 4321);
});
