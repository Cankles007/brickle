import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  selectPrecacheFiles,
  hashBytes,
  setHash,
  makeBuild,
  injectBuild,
  extractBuild,
  swTemplate,
  computeBuild,
} from '../../tools/build-precache.mjs';

const SW = new URL('../../sw.js', import.meta.url);

test('selectPrecacheFiles keeps css/ js/ icons/ fonts/ + root files; drops dev/tooling/_site/dotfiles/unknown dirs', () => {
  const all = [
    'index.html', 'manifest.webmanifest', 'sw.js', 'package.json', 'package-lock.json', 'README.md',
    'CLAUDE.md', '.gitignore', '.github/workflows/x.yml',
    'css/app.css', 'css/.DS_Store', 'css/notes.md',
    'js/main.js', 'js/core/board.js', 'js/core/board.test.mjs', 'js/core/board.js.map',
    'js/.hidden/x.js', 'icons/icon.svg', 'icons/icon-192.png',
    'dev/render.html', 'tests/pwa/e2e.mjs', 'tools/serve.mjs', 'docs/ARCHITECTURE.md',
    'node_modules/playwright/index.js', 'fonts/brand.woff2', 'fonts/OFL.txt',
    '_site/index.html', '_site/js/main.js', 'img/stray.png', 'favicon.ico', '.env', '.env.local',
  ];
  assert.deepEqual(selectPrecacheFiles(all), [
    'css/app.css',
    'fonts/OFL.txt',
    'fonts/brand.woff2',
    'icons/icon-192.png',
    'icons/icon.svg',
    'index.html',
    'js/core/board.js',
    'js/main.js',
    'manifest.webmanifest',
  ]);
});

test('selectPrecacheFiles normalises Windows separators and de-duplicates', () => {
  assert.deepEqual(selectPrecacheFiles(['js\\core\\a.js', 'js/core/a.js', 'tests\\x.js']), ['js/core/a.js']);
});

test('hashBytes is the first 16 hex chars of SHA-256', () => {
  const full = createHash('sha256').update('hello').digest('hex');
  assert.equal(hashBytes(Buffer.from('hello')), full.slice(0, 16));
  assert.match(hashBytes(Buffer.alloc(0)), /^[0-9a-f]{16}$/);
});

test('setHash is order-independent and sensitive to paths and contents', () => {
  const a = setHash({ 'a.js': '1', 'b.js': '2' });
  assert.equal(a, setHash({ 'b.js': '2', 'a.js': '1' }));
  assert.notEqual(a, setHash({ 'a.js': '1', 'b.js': '3' }));
  assert.notEqual(a, setHash({ 'a.js': '1', 'c.js': '2' }));
  assert.notEqual(a, setHash({ 'a.js': '1' }));
});

test('version changes with file contents and with worker code, not with the old block', async () => {
  const sw = await readFile(SW, 'utf8');
  const files = { 'index.html': 'aaaa', 'js/main.js': 'bbbb' };
  const b1 = makeBuild(files, sw);
  assert.equal(b1.set, setHash(files));
  // Re-injecting does not change the version (the block is blanked before hashing).
  const injected = injectBuild(sw, b1);
  assert.equal(makeBuild(files, injected).version, b1.version);
  assert.notEqual(makeBuild({ ...files, 'js/main.js': 'cccc' }, sw).version, b1.version);
  assert.notEqual(makeBuild(files, sw.replace("'use strict';", "'use strict'; // edit")).version, b1.version);
  assert.equal(swTemplate(injected), swTemplate(sw));
});

test('injectBuild / extractBuild round-trip, sorted keys', async () => {
  const sw = await readFile(SW, 'utf8');
  const build = { version: 'v', set: 's', files: { 'z.js': '1', 'a.js': '2' } };
  const out = injectBuild(sw, build);
  assert.deepEqual(extractBuild(out), build);
  assert.deepEqual(Object.keys(extractBuild(out).files), ['a.js', 'z.js']);
  assert.throws(() => injectBuild('no markers here', build), /missing/);
});

test('the BUILD block committed in sw.js is well-formed', async () => {
  const build = extractBuild(await readFile(SW, 'utf8'));
  assert.equal(typeof build.version, 'string');
  assert.equal(typeof build.set, 'string');
  for (const [path, hash] of Object.entries(build.files)) {
    assert.ok(!path.startsWith('/') && !path.startsWith('.'), `relative path: ${path}`);
    assert.match(hash, /^[0-9a-f]{16}$/);
  }
});

test('computeBuild scans a project tree and is idempotent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'brickle-precache-'));
  try {
    await cp(SW, join(root, 'sw.js'));
    for (const [p, body] of Object.entries({
      'index.html': '<!doctype html>',
      'manifest.webmanifest': '{}',
      'js/main.js': 'export {}',
      'js/pwa/index.js': 'export {}',
      'css/app.css': 'body{}',
      'dev/x.html': 'dev',
      'tests/x.test.mjs': 'test',
      'tools/serve.mjs': 'tool',
      '.env': 'secret',
      '_site/index.html': 'previous deploy output',
      '_site/js/main.js': 'previous deploy output',
      'fonts/lilita.woff2': 'woff2',
    })) {
      await mkdir(join(root, ...p.split('/').slice(0, -1)), { recursive: true });
      await writeFile(join(root, ...p.split('/')), body);
    }
    const first = await computeBuild(root);
    assert.deepEqual(Object.keys(first.build.files), [
      'css/app.css', 'fonts/lilita.woff2', 'index.html', 'js/main.js', 'js/pwa/index.js', 'manifest.webmanifest',
    ]);
    assert.equal(first.build.files['js/main.js'], hashBytes(Buffer.from('export {}')));
    await writeFile(join(root, 'sw.js'), first.output);
    const second = await computeBuild(root);
    assert.equal(second.output, second.swSource, 'running twice changes nothing');
    await writeFile(join(root, 'js/main.js'), 'export const changed = 1;');
    const third = await computeBuild(root);
    assert.notEqual(third.build.version, first.build.version);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
