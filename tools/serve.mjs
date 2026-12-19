#!/usr/bin/env node
// Zero-dependency static file server for local play and tests.
//
//   node tools/serve.mjs [port]                 serves the project root, `cache-control: no-store`
//   node tools/serve.mjs [port] --root _site    serves another directory (e.g. the assembled site)
//   node tools/serve.mjs [port] --gh-pages      caching like GitHub Pages: `max-age=600`, ETag,
//                                               Last-Modified, Expires, 304 on revalidation
//   node tools/serve.mjs [port] --log           prints one line per request: `GET /path 200`
//
// The first positional argument is the port (default $PORT or 4300).
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const positional = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--root');

const root = option('--root')
  ? resolve(option('--root'))
  : resolve(fileURLToPath(new URL('..', import.meta.url)));
const port = Number(positional[0] || process.env.PORT || 4300);
const GH_PAGES = flag('--gh-pages');
const LOG = flag('--log');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.txt': 'text/plain; charset=utf-8',
};

function send(req, res, status, headers, body) {
  res.writeHead(status, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
  if (LOG) console.log(`${req.method} ${req.url} ${status}`);
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const rel = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '');
    let file = resolve(join(root, rel));
    if (file !== root && !file.startsWith(root + sep)) {
      send(req, res, 403, { 'content-type': 'text/plain' }, 'Forbidden');
      return;
    }
    let info = await stat(file).catch(() => null);
    if (info && info.isDirectory()) {
      if (!url.pathname.endsWith('/')) {
        // Like GitHub Pages: /brickle → /brickle/ (relative URLs need the trailing slash).
        send(req, res, 301, { location: url.pathname + '/' + url.search }, '');
        return;
      }
      file = join(file, 'index.html');
      info = await stat(file).catch(() => null);
    }
    if (!info || !info.isFile()) {
      send(req, res, 404, { 'content-type': 'text/plain', 'cache-control': GH_PAGES ? 'max-age=600' : 'no-store' }, 'Not found');
      return;
    }
    const body = await readFile(file);
    const headers = { 'content-type': TYPES[extname(file).toLowerCase()] || 'application/octet-stream' };
    if (GH_PAGES) {
      const etag = `"${createHash('sha1').update(body).digest('hex').slice(0, 16)}"`;
      Object.assign(headers, {
        'cache-control': 'max-age=600',
        expires: new Date(Date.now() + 600 * 1000).toUTCString(),
        etag,
        'last-modified': info.mtime.toUTCString(),
        vary: 'Accept-Encoding',
      });
      if (req.headers['if-none-match'] === etag) {
        send(req, res, 304, headers, '');
        return;
      }
    } else headers['cache-control'] = 'no-store';
    send(req, res, 200, headers, body);
  } catch (err) {
    send(req, res, 500, { 'content-type': 'text/plain' }, String(err));
  }
});

server.listen(port, '127.0.0.1', () => {
  const actual = server.address().port; // port 0 = any free port
  console.log(`Brickle dev server: http://127.0.0.1:${actual}/ (root ${root}${GH_PAGES ? ', GitHub Pages caching' : ''})`);
});
