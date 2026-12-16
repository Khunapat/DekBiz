// The system's name and logo, in ONE place.
//
// The name comes from BOT_NAME (.env). The logo is one SVG file: public/logo.svg.
// To rename the system or change its logo, change those two things and nothing else:
// every web page, LINE card, help text, privacy and terms page reads from here.
//
// A channel's own name (a Drive folder, like "DekBiz") is data and has nothing
// to do with this file.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
export const LOGO_FILE = join(PUBLIC_DIR, 'logo.svg');
/** The system's name when BOT_NAME is not set. */
export const DEFAULT_NAME = 'Relay';

// A plain mark used only if public/logo.svg is missing or is not an SVG.
const FALLBACK_LOGO = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none"><rect width="32" height="32" rx="9" fill="currentColor"/></svg>';

let logoCache = null;
/** The logo as inline SVG text (so it takes the page's ink colour in light and dark). */
export function logoSvg(file = LOGO_FILE) {
  if (file === LOGO_FILE && logoCache) return logoCache;
  let svg = FALLBACK_LOGO;
  try {
    const raw = readFileSync(file, 'utf8').replace(/<\?xml[^>]*\?>/g, '').replace(/<!--[\s\S]*?-->/g, '').trim();
    // Only a plain drawing is accepted: no scripts, no event handlers, no outside files.
    if (/^<svg[\s>]/i.test(raw) && !/<script|\son\w+\s*=|<foreignObject|javascript:/i.test(raw)) svg = raw;
  } catch { /* keep the fallback */ }
  if (file === LOGO_FILE) logoCache = svg;
  return svg;
}

/**
 * Everything that names the system.
 *   name     "Relay"
 *   at       "@Relay"            how people call the bot in the LINE group
 *   cmd(x)   "@Relay scan"       a command example
 *   kicker(x) "Relay · today"    the small line on LINE cards
 */
export function makeBrand(cfg = {}) {
  const name = String(cfg.botName || DEFAULT_NAME).trim() || DEFAULT_NAME;
  const at = `@${name}`;
  return {
    name,
    at,
    cmd: (words = '') => `${at} ${words}`.trim(),
    kicker: (what = '') => (what ? `${name} · ${what}` : name),
    logoPath: '/assets/logo.svg',
    logoSvg: () => logoSvg(),
  };
}
