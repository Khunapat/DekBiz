// A colour per channel. The colour is stored in the Channels tab (column
// "color", like #2F6A9E) so a LINE card and the web show at a glance which
// channel something is about. New channels get the next free colour from the
// palette below, in order; anyone on the team can change it on the web.
//
// Every palette colour is dark enough for white text on top (contrast 4.5:1 or
// more) and they are far apart from each other, so two channels never look alike.

export const PALETTE = [
  { hex: '#0F766E', name: 'Teal' },
  { hex: '#C2410C', name: 'Orange' },
  { hex: '#6B52B8', name: 'Purple' },
  { hex: '#B4235A', name: 'Raspberry' },
  { hex: '#2F6A9E', name: 'Blue' },
  { hex: '#8A6A0C', name: 'Mustard' },
  { hex: '#3F7A22', name: 'Green' },
  { hex: '#55606E', name: 'Slate' },
];
export const PALETTE_HEX = PALETTE.map((p) => p.hex);

/** '#abc' or 'ABCDEF' -> '#AABBCC'; anything else -> ''. */
export function normalizeColor(value) {
  const s = String(value ?? '').trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(s)) return '#' + [...s].map((c) => c + c).join('').toUpperCase();
  if (/^[0-9a-f]{6}$/i.test(s)) return '#' + s.toUpperCase();
  return '';
}

function luminance(hex) {
  const n = normalizeColor(hex) || '#000000';
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(n.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
/** WCAG contrast ratio between two colours (1 to 21). */
export function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}
export const INK = '#1F2A1D';
export const CREAM = '#FDFCF4';
/** Text colour that reads well on top of `hex`: cream on dark colours, ink on light ones. */
export const textOn = (hex) => (contrast(hex, CREAM) >= contrast(hex, INK) ? CREAM : INK);

/** The first palette colour nobody uses yet; when all are used, the least used one. */
export function nextColor(used = []) {
  const taken = used.map(normalizeColor).filter(Boolean);
  const free = PALETTE_HEX.find((c) => !taken.includes(c));
  if (free) return free;
  const count = (c) => taken.filter((t) => t === c).length;
  return [...PALETTE_HEX].sort((a, b) => count(a) - count(b))[0];
}

/**
 * Colours for a list of channels, in the given order. A channel that already
 * has a valid colour keeps it; the others get the next free palette colour.
 * Returns Map(id -> hex). Nothing is written here.
 */
export function assignColors(channels) {
  const out = new Map();
  const used = channels.map((c) => normalizeColor(c.color)).filter(Boolean);
  for (const c of channels) {
    let hex = normalizeColor(c.color);
    if (!hex) { hex = nextColor(used); used.push(hex); }
    out.set(c.id, hex);
  }
  return out;
}
