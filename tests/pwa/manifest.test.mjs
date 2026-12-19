import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';
import { readPngHeader, decodePng } from '../../tools/make-icons.mjs';

const root = new URL('../../', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('manifest.webmanifest', root), 'utf8'));
const isRelative = (u) => typeof u === 'string' && !/^[a-z][a-z0-9+.-]*:/i.test(u) && !u.startsWith('/');

test('manifest has the installability fields with relative URLs', () => {
  assert.equal(manifest.name, 'Brickle');
  assert.equal(manifest.short_name, 'Brickle');
  assert.ok(manifest.description && manifest.description.length > 20);
  assert.equal(manifest.start_url, './');
  assert.equal(manifest.scope, './');
  // The app's identity: resolved against the origin it becomes https://<user>.github.io/brickle.
  // It must NEVER change once anyone has installed the app (a new id = a different app).
  assert.equal(manifest.id, 'brickle');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.orientation, 'portrait');
  assert.equal(manifest.background_color, '#1B1426');
  assert.equal(manifest.theme_color, '#1B1426');
  assert.ok(Array.isArray(manifest.categories) && manifest.categories.includes('games'));
});

test('manifest icons exist, are relative, and declared sizes match the PNGs', async () => {
  const purposes = new Set();
  for (const icon of manifest.icons) {
    assert.ok(isRelative(icon.src), icon.src);
    const buf = await readFile(new URL(icon.src, root));
    for (const p of String(icon.purpose || 'any').split(/\s+/)) purposes.add(`${p}:${icon.sizes}`);
    if (icon.type === 'image/png') {
      const { width, height } = readPngHeader(buf);
      assert.equal(icon.sizes, `${width}x${height}`, icon.src);
    } else {
      assert.equal(icon.type, 'image/svg+xml');
      assert.match(buf.toString('utf8'), /<svg[\s>]/);
    }
  }
  for (const need of ['any:192x192', 'any:512x512', 'maskable:512x512']) assert.ok(purposes.has(need), need);
});

test('maskable and apple-touch icons are fully opaque; apple-touch is 180x180', async () => {
  for (const [file, size] of [['icons/icon-maskable-512.png', 512], ['icons/apple-touch-icon.png', 180]]) {
    const buf = await readFile(new URL(file, root));
    const head = readPngHeader(buf);
    assert.equal(head.width, size);
    assert.equal(head.height, size);
    assert.equal(head.colorType, 2, `${file} should be RGB without an alpha channel`);
    const { rgba } = decodePng(buf);
    // Corners must be the plum background (a dark violet), not transparent or black.
    for (const [x, y] of [[0, 0], [size - 1, 0], [0, size - 1], [size - 1, size - 1]]) {
      const o = (y * size + x) * 4;
      const [r, g, b] = [rgba[o], rgba[o + 1], rgba[o + 2]];
      assert.ok(b > r && r > g && b < 80 && g > 10, `${file} corner is plum, got ${r},${g},${b}`);
    }
  }
});

test('maskable art stays inside the 80% safe circle', async () => {
  const size = 512;
  const { rgba } = decodePng(await readFile(new URL('icons/icon-maskable-512.png', root)));
  let worst = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = (y * size + x) * 4;
      // "Art" = any pixel clearly brighter/more saturated than the plum background gradient.
      const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
      if (Math.max(r, g, b) - Math.min(r, g, b) > 90 || r + g + b > 330) {
        worst = Math.max(worst, Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2) / size);
      }
    }
  }
  assert.ok(worst > 0.2, 'found the art');
  assert.ok(worst <= 0.4, `art reaches ${worst.toFixed(3)} of the size from the centre`);
});

test('"any" icons keep transparent corners', async () => {
  for (const [file, size] of [['icons/icon-192.png', 192], ['icons/icon-512.png', 512]]) {
    const { rgba } = decodePng(await readFile(new URL(file, root)));
    assert.equal(rgba[3], 0, `${file} top-left is transparent`);
    const c = ((size / 2) * size + size / 2) * 4;
    assert.equal(rgba[c + 3], 255, `${file} centre is opaque`);
  }
});

test('index.html head points at the PWA files (when the UI has landed)', async () => {
  let html;
  try {
    html = await readFile(new URL('index.html', root), 'utf8');
  } catch {
    return; // ui module not there yet
  }
  for (const href of ['manifest.webmanifest', 'icons/icon.svg', 'icons/apple-touch-icon.png']) {
    assert.ok(html.includes(`href="${href}"`), href);
    await access(new URL(href, root));
  }
  assert.ok(html.includes('content="#1B1426"'));
});
