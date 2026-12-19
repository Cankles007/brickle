// Theme tokens for the canvas: read from CSS custom properties on :root, with the contract's
// values baked in as fallbacks. Also small colour helpers used when building sprites.

export const FONT_FALLBACK = '"Lilita One", "Arial Rounded MT Bold", system-ui, sans-serif';

const NIGHT = {
  bg: '#1B1426', surface: '#261C36', surface2: '#32264A', ink: '#FFF6E9', inkSoft: '#B9A9CF',
  line: '#3E3058', accent: '#FFB52E', accentInk: '#2A1800', star: '#FFD84A', danger: '#FF5D73',
  boardBg: '#231A33', cellEmpty: '#2F2445', cellEmptyEdge: '#3A2D55',
  tiles: ['#D71332', '#FB7813', '#FBE533', '#0EB562', '#66F0F4', '#4888F4', '#EC1ACD'],
};
const DAY = {
  bg: '#FFF4E4', surface: '#FFFFFF', surface2: '#FBE8CF', ink: '#2B1B3D', inkSoft: '#7A6890',
  line: '#EBD5B8', accent: '#7A3FF2', accentInk: '#FFFFFF', star: '#F5B400', danger: '#E03A55',
  boardBg: '#F6E3C8', cellEmpty: '#EED6B5', cellEmptyEdge: '#E4C8A0',
  tiles: ['#D01030', '#F06A0A', '#F2B705', '#0A9E55', '#14B8D4', '#2E6BE8', '#D916B8'],
};
export const FALLBACK_THEMES = { night: NIGHT, day: DAY };

const TOKENS = [
  ['bg', '--bg'], ['surface', '--surface'], ['surface2', '--surface-2'], ['ink', '--ink'],
  ['inkSoft', '--ink-soft'], ['line', '--line'], ['accent', '--accent'],
  ['accentInk', '--accent-ink'], ['star', '--star'], ['danger', '--danger'],
  ['boardBg', '--board-bg'], ['cellEmpty', '--cell-empty'], ['cellEmptyEdge', '--cell-empty-edge'],
];

/** Which theme applies when a token is missing: explicit attribute, else the system scheme. */
function detectThemeName(root) {
  try {
    const attr = root && root.getAttribute && root.getAttribute('data-theme');
    if (attr === 'day' || attr === 'night') return attr;
    if (typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: light)').matches) {
      return 'day';
    }
  } catch {
    /* fall through */
  }
  return 'night';
}

/**
 * @typedef {{ name: 'day'|'night', bg: string, surface: string, surface2: string, ink: string,
 *   inkSoft: string, line: string, accent: string, accentInk: string, star: string, danger: string,
 *   boardBg: string, cellEmpty: string, cellEmptyEdge: string, tiles: string[], font: string,
 *   dark: boolean }} Theme   tiles[0] is unused (empty); tiles[1..7] are the hues.
 */

/** @returns {Theme} */
export function readTheme() {
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  const name = detectThemeName(root);
  const fb = FALLBACK_THEMES[name];
  let cs = null;
  try {
    cs = root ? getComputedStyle(root) : null;
  } catch {
    cs = null;
  }
  const get = (prop, fallback) => {
    const v = cs ? cs.getPropertyValue(prop).trim() : '';
    return v && parseColor(v) ? v : fallback;
  };
  const theme = { name };
  for (const [key, prop] of TOKENS) theme[key] = get(prop, fb[key]);
  theme.tiles = [''];
  for (let i = 1; i <= 7; i++) theme.tiles.push(get(`--tile-${i}`, fb.tiles[i - 1]));
  const font = cs ? cs.getPropertyValue('--font-display').trim() : '';
  theme.font = font || FONT_FALLBACK;
  // The board background decides whether lighting cues should be tuned for dark or light.
  theme.dark = luminance(theme.boardBg) < 0.4;
  return /** @type {Theme} */ (theme);
}

// ---- colour helpers -------------------------------------------------------------------------

/** @returns {[number, number, number]|null} 0..255 channels */
export function parseColor(str) {
  if (typeof str !== 'string') return null;
  const s = str.trim();
  let m = /^#([0-9a-f]{3,8})$/i.exec(s);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = h.slice(0, 3).split('').map((c) => c + c).join('');
    if (h.length !== 6 && h.length !== 8) return null;
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(s);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  return null;
}

const clamp255 = (v) => Math.max(0, Math.min(255, Math.round(v)));

export function toHex([r, g, b]) {
  return '#' + [r, g, b].map((v) => clamp255(v).toString(16).padStart(2, '0')).join('');
}

/** Mix two colours; t = 0 → a, 1 → b. */
export function mix(a, b, t) {
  const ca = parseColor(a) || [0, 0, 0];
  const cb = parseColor(b) || [0, 0, 0];
  return toHex([ca[0] + (cb[0] - ca[0]) * t, ca[1] + (cb[1] - ca[1]) * t, ca[2] + (cb[2] - ca[2]) * t]);
}

export function rgba(color, alpha) {
  const c = parseColor(color) || [0, 0, 0];
  return `rgba(${clamp255(c[0])},${clamp255(c[1])},${clamp255(c[2])},${alpha})`;
}

/** Relative luminance 0..1 (sRGB). */
export function luminance(color) {
  const c = parseColor(color) || [0, 0, 0];
  const lin = (v) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
}
