#!/usr/bin/env node
// Renders the app icons from icons/icon.svg with Playwright/Chromium.
//
//   node tools/make-icons.mjs                     write the PNGs into icons/
//   node tools/make-icons.mjs --preview out.png   also write a contact sheet (sizes, masks, themes)
//
// icon.svg has two parts: #bg (rounded plum square) and #art (the tiles). Variants:
//   icon-192.png, icon-512.png   purpose "any": the SVG as drawn, transparent corners
//   icon-maskable-512.png        full-bleed plum, art scaled into the 80% safe circle, opaque
//   apple-touch-icon.png (180)   full-bleed plum (iOS rounds it itself), opaque, no alpha channel
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';

export const BG = '#1B1426';
export const VARIANTS = [
  { file: 'icon-192.png', size: 192, mode: 'any' },
  { file: 'icon-512.png', size: 512, mode: 'any' },
  { file: 'icon-maskable-512.png', size: 512, mode: 'maskable' },
  { file: 'apple-touch-icon.png', size: 180, mode: 'apple' },
];
// Radius (fraction of the icon size) the art's bounding box must fit in.
// Maskable safe zone is a circle of radius 0.40; we keep a little margin inside it.
const ART_RADIUS = { maskable: 0.37, apple: 0.43 };

// ---- minimal PNG codec (8-bit RGB/RGBA, non-interlaced) — enough for our own renders ----------

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** @returns {{ width, height, bitDepth, colorType, interlace }} */
export function readPngHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('not a PNG');
  }
  if (buf.toString('latin1', 12, 16) !== 'IHDR') throw new Error('PNG without IHDR');
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bitDepth: buf[24],
    colorType: buf[25],
    interlace: buf[28],
  };
}

/** Decode to RGBA pixels. */
export function decodePng(buf) {
  const h = readPngHeader(buf);
  const channels = { 2: 3, 6: 4 }[h.colorType];
  if (h.bitDepth !== 8 || !channels || h.interlace !== 0) throw new Error('unsupported PNG format');
  const idat = [];
  for (let off = 8; off < buf.length; ) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    if (type === 'IDAT') idat.push(buf.subarray(off + 8, off + 8 + len));
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = h.width * channels;
  const out = Buffer.alloc(h.width * h.height * 4);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h.height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? line[i - channels] : 0;
      const b = prev[i];
      const c = i >= channels ? prev[i - channels] : 0;
      let v = line[i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      line[i] = v & 0xff;
    }
    for (let x = 0; x < h.width; x++) {
      const o = (y * h.width + x) * 4;
      out[o] = line[x * channels];
      out[o + 1] = line[x * channels + 1];
      out[o + 2] = line[x * channels + 2];
      out[o + 3] = channels === 4 ? line[x * channels + 3] : 255;
    }
    prev = line;
  }
  return { width: h.width, height: h.height, rgba: out, colorType: h.colorType };
}

/** Encode RGBA pixels; `alpha: false` writes RGB (colour type 2), for icons that must be opaque. */
export function encodePng({ width, height, rgba }, { alpha = true } = {}) {
  const channels = alpha ? 4 : 3;
  const raw = Buffer.alloc(height * (width * channels + 1));
  for (let y = 0; y < height; y++) {
    const row = y * (width * channels + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 4;
      const d = row + 1 + x * channels;
      raw[d] = rgba[s];
      raw[d + 1] = rgba[s + 1];
      raw[d + 2] = rgba[s + 2];
      if (alpha) raw[d + 3] = rgba[s + 3];
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = alpha ? 6 : 2;
  return Buffer.concat([
    PNG_SIG,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---- rendering --------------------------------------------------------------------------------

function pageFor(svg, size, mode) {
  return `<!doctype html><html><head><style>
    html,body{margin:0;padding:0;background:${mode === 'any' ? 'transparent' : BG}}
    svg{display:block;width:${size}px;height:${size}px}
  </style></head><body>${svg}</body></html>`;
}

/** In-page: make #bg full-bleed and fit #art's bounding box into a centred circle. */
function fitArt({ mode, radius }) {
  const svg = document.querySelector('svg');
  if (mode === 'any') return;
  const bg = svg.querySelector('#bg');
  bg.setAttribute('rx', '0');
  const art = svg.querySelector('#art');
  const vb = svg.viewBox.baseVal;
  const box = art.getBBox();
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const half = Math.hypot(box.width, box.height) / 2;
  const k = (radius * vb.width) / half;
  art.setAttribute(
    'transform',
    `translate(${vb.x + vb.width / 2} ${vb.y + vb.height / 2}) scale(${k}) translate(${-cx} ${-cy})`,
  );
}

async function renderVariant(page, svg, { size, mode }) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(pageFor(svg, size, mode));
  await page.evaluate(fitArt, { mode, radius: ART_RADIUS[mode] || 0 });
  const shot = await page.locator('svg').screenshot({ omitBackground: mode === 'any', type: 'png' });
  const img = decodePng(shot);
  if (img.width !== size || img.height !== size) throw new Error(`rendered ${img.width}x${img.height}, wanted ${size}`);
  return encodePng(img, { alpha: mode === 'any' });
}

async function contactSheet(page, dir, outFile) {
  const src = (f) => `data:image/png;base64,${Buffer.from(f).toString('base64')}`;
  const files = {};
  for (const v of VARIANTS) files[v.file] = src(await readFile(join(dir, v.file)));
  const svgData = `data:image/svg+xml;base64,${(await readFile(join(dir, 'icon.svg'))).toString('base64')}`;
  const row = (bg, ink) => `<div class="row" style="background:${bg};color:${ink}">
      ${[16, 32, 48, 72, 96].map((s) => `<figure><img src="${svgData}" width="${s}" height="${s}"><figcaption>svg ${s}</figcaption></figure>`).join('')}
      ${[48, 96, 192].map((s) => `<figure><img src="${files['icon-192.png']}" width="${s}" height="${s}"><figcaption>any ${s}</figcaption></figure>`).join('')}
      ${[48, 96, 192].map((s) => `<figure><img class="circle" src="${files['icon-maskable-512.png']}" width="${s}" height="${s}"><figcaption>mask circle ${s}</figcaption></figure>`).join('')}
      <figure><img class="squircle" src="${files['icon-maskable-512.png']}" width="96" height="96"><figcaption>mask squircle</figcaption></figure>
      <figure><img class="safe" src="${files['icon-maskable-512.png']}" width="192" height="192"><figcaption>safe zone</figcaption></figure>
      <figure><img class="ios" src="${files['apple-touch-icon.png']}" width="60" height="60"><figcaption>iOS 60</figcaption></figure>
      <figure><img class="ios" src="${files['apple-touch-icon.png']}" width="180" height="180"><figcaption>iOS 180</figcaption></figure>
    </div>`;
  await page.setViewportSize({ width: 1500, height: 560 });
  await page.setContent(`<!doctype html><html><head><style>
    body{margin:0;font:11px system-ui}
    .row{display:flex;gap:14px;align-items:flex-end;padding:16px;flex-wrap:nowrap}
    figure{margin:0;text-align:center} figcaption{margin-top:4px;opacity:.7}
    .circle{border-radius:50%} .squircle{border-radius:28%} .ios{border-radius:22.5%}
    .safe{border-radius:0;box-shadow:inset 0 0 0 1px red;
          -webkit-mask:radial-gradient(circle closest-side at 50% 50%, #000 80%, rgba(0,0,0,.35) 80.4%)}
  </style></head><body>${row('#FFF4E4', '#2B1B3D')}${row('#1B1426', '#FFF6E9')}${row('#4a4a4a', '#fff')}</body></html>`);
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  await page.screenshot({ path: outFile, fullPage: true });
}

async function main(argv) {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const dir = join(root, 'icons');
  const svg = (await readFile(join(dir, 'icon.svg'), 'utf8')).replace(/<\?xml[^>]*>/, '');
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ deviceScaleFactor: 1 });
    for (const v of VARIANTS) {
      const png = await renderVariant(page, svg, v);
      await writeFile(join(dir, v.file), png);
      const h = readPngHeader(png);
      console.log(`${v.file}: ${h.width}x${h.height} ${h.colorType === 2 ? 'RGB (opaque)' : 'RGBA'} ${png.length} bytes`);
    }
    const i = argv.indexOf('--preview');
    if (i >= 0 && argv[i + 1]) {
      await contactSheet(page, dir, resolve(argv[i + 1]));
      console.log(`preview: ${resolve(argv[i + 1])}`);
    }
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
