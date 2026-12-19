// tools/serve.mjs: content types (manifest, fonts), the default no-store mode used by everyone's
// dev loop, and the --gh-pages mode the PWA e2e uses to behave like GitHub Pages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVE = fileURLToPath(new URL('../../tools/serve.mjs', import.meta.url));

async function withServer(args, fn) {
  const root = await mkdtemp(join(tmpdir(), 'brickle-serve-'));
  await mkdir(join(root, 'app', 'fonts'), { recursive: true });
  await writeFile(join(root, 'app', 'index.html'), '<!doctype html>');
  await writeFile(join(root, 'app', 'manifest.webmanifest'), '{}');
  await writeFile(join(root, 'app', 'fonts', 'a.woff2'), 'wOF2');
  const child = spawn(process.execPath, [SERVE, '0', '--root', root, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const base = await new Promise((resolve, reject) => {
      child.once('exit', (c) => reject(new Error('server exited ' + c)));
      child.stdout.on('data', (d) => {
        const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(String(d));
        if (m) resolve(`http://127.0.0.1:${m[1]}/`);
      });
    });
    await fn(base);
  } finally {
    child.kill();
    await rm(root, { recursive: true, force: true });
  }
}

test('content types for the manifest and self-hosted fonts; default mode is no-store', async () => {
  await withServer([], async (base) => {
    const man = await fetch(base + 'app/manifest.webmanifest');
    assert.equal(man.headers.get('content-type'), 'application/manifest+json');
    assert.equal(man.headers.get('cache-control'), 'no-store');
    const font = await fetch(base + 'app/fonts/a.woff2');
    assert.equal(font.headers.get('content-type'), 'font/woff2');
    assert.equal((await fetch(base + 'app/')).headers.get('content-type'), 'text/html; charset=utf-8');
  });
});

test('--gh-pages: max-age=600 with validators, 304 on revalidation, slash redirect', async () => {
  await withServer(['--gh-pages'], async (base) => {
    const res = await fetch(base + 'app/index.html');
    assert.equal(res.headers.get('cache-control'), 'max-age=600');
    assert.ok(res.headers.get('expires'));
    assert.ok(res.headers.get('last-modified'));
    const etag = res.headers.get('etag');
    assert.ok(etag);
    const again = await fetch(base + 'app/index.html', { headers: { 'if-none-match': etag } });
    assert.equal(again.status, 304);
    const dir = await fetch(base + 'app', { redirect: 'manual' });
    assert.equal(dir.status, 301);
    assert.equal(dir.headers.get('location'), '/app/');
  });
});
