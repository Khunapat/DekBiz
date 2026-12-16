// Channel logos: a file named logo.png (or logo.jpg) at the top of a channel's Drive
// folder. The Drive scan writes its file id and a short fingerprint into the Channels
// tab (logo, logo_v); this file serves it from the bot at a stable public address,
//
//   /assets/logos/<key>.png?v=<fingerprint>
//
// so LINE (which fetches card pictures itself) and the web app can show it without
// Drive being shared publicly. <key> is a hash of the channel id, so the address does
// not reveal the Drive folder. The picture is made square and fitted for a round spot
// (squareLogo: the visible part fills about 92% of the circle and is never cut),
// 256 x 256, kept as PNG with its transparency, and cached in memory. A missing or broken logo is a 404 and never stops anything else: the web
// app and the cards then show the channel's first letter on its colour.
//
// Platform marks (YouTube, TikTok, Instagram, Facebook) are fixed files in
// public/platforms (SVG for the web, PNG for LINE): see public/platforms/SOURCE.md.

import { createHash } from 'node:crypto';
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';
import { readSmall } from './drive.js';

export const logoKey = (channelId) => createHash('sha256').update(`logo:${channelId}`).digest('base64url').replace(/[-_]/g, 'x').slice(0, 16);
/** The logo's address (path only), or '' when the channel has no logo. */
export const logoVersion = (ch) => `${String(ch?.logo_v || '1').slice(0, 24)}.${LOGO_FIT}`;
export const logoPath = (ch) => (ch?.logo ? `/assets/logos/${logoKey(ch.id)}.png?v=${encodeURIComponent(logoVersion(ch))}` : '');
/** The platform mark's address (path only). `png` for LINE. */
export const platformMark = (p, { png = false } = {}) => `/assets/platforms/${p}.${png ? 'png' : 'svg'}`;
/** The channel's first letter (for when there is no logo). */
export const initialOf = (name) => (String(name || '?').trim().match(/[\p{L}\p{N}]/u)?.[0] || '?').toUpperCase();

/** Decode a PNG or JPEG into { width, height, data: RGBA bytes }. */
export function decodeImage(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    const png = PNG.sync.read(buf);
    return { width: png.width, height: png.height, data: png.data };
  }
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) {
    const img = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 40, maxMemoryUsageInMB: 256 });
    return { width: img.width, height: img.height, data: img.data };
  }
  throw new Error('not a PNG or JPEG picture');
}

// How a logo is fitted into the round spots (web 20/28/52 px, LINE 30 px). The visible part
// (not the clear margin, and not a plain background colour) is centred and scaled so its
// farthest pixel from the centre sits at REACH of the side: about 92% of the circle's
// diameter, so a round crop never cuts it. A picture with a plain one-colour background
// (e.g. a cartoon on mint) is fitted the same way, and that colour fills the whole
// square, so the circle shows the background to its edge. A busy full picture (a photo,
// a gradient) is fitted whole, corners included. Change LOGO_FIT when this changes, so
// browsers and LINE fetch the new picture instead of their cached copy.
export const REACH = 0.46;
export const LOGO_FIT = 'f2';
const CLEAR = 8; // alpha below this counts as clear (invisible)
const PLAIN = 12; // border pixels this close to their middle colour = a plain background
const SAME = 24; // pixels this close to the plain background are background

const near = (d, i, c, t) => Math.abs(d[i] - c[0]) <= t && Math.abs(d[i + 1] - c[1]) <= t && Math.abs(d[i + 2] - c[2]) <= t;

/** The picture's plain background colour [r, g, b], or null (clear or busy edges). */
export function plainBackground(src) {
  const { width: W, height: H, data: d } = src;
  const idx = [];
  for (let x = 0; x < W; x++) idx.push(x, (H - 1) * W + x);
  for (let y = 1; y < H - 1; y++) idx.push(y * W, y * W + W - 1);
  if (idx.filter((p) => d[p * 4 + 3] >= 250).length < idx.length * 0.98) return null;
  const mid = (k) => { const v = idx.map((p) => d[p * 4 + k]).sort((m, n) => m - n); return v[v.length >> 1]; };
  const c = [mid(0), mid(1), mid(2)];
  return idx.filter((p) => near(d, p * 4, c, PLAIN)).length >= idx.length * 0.98 ? c : null;
}

/**
 * Where the visible part is: its box centre (cx, cy) and the distance from there to its
 * farthest pixel corner (r), in source pixels. Visible = not clear and, on a plain
 * background, not that colour. Nothing visible: the whole picture (none: true).
 */
export function visibleReach(src, bg = null) {
  const { width: W, height: H, data: d } = src;
  const rows = [];
  let x0 = W; let x1 = -1; let y0 = H; let y1 = -1;
  for (let y = 0; y < H; y++) {
    let l = -1; let r = -1;
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      if (d[i + 3] < CLEAR || (bg && near(d, i, bg, SAME))) continue;
      if (l < 0) l = x;
      r = x;
    }
    if (l < 0) continue;
    rows.push([y, l, r]);
    x0 = Math.min(x0, l); x1 = Math.max(x1, r); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  if (!rows.length) return { cx: W / 2, cy: H / 2, r: Math.hypot(W, H) / 2, none: true };
  const cx = (x0 + x1 + 1) / 2; const cy = (y0 + y1 + 1) / 2;
  let r = 0;
  for (const [y, l, rt] of rows) {
    const dy = Math.max(Math.abs(y - cy), Math.abs(y + 1 - cy));
    const dx = Math.max(Math.abs(l - cx), Math.abs(rt + 1 - cx));
    r = Math.max(r, Math.hypot(dx, dy));
  }
  return { cx, cy, r };
}

/**
 * A square PNG of `size` px with the logo fitted for a round spot (see REACH above),
 * scaled with an area average (alpha-weighted, so clear edges stay clean). Never scales
 * up past the picture's own size. `reach` is a share of the side.
 */
export function squareLogo(buf, { size = 256, reach = REACH } = {}) {
  const src = decodeImage(buf);
  if (!src.width || !src.height) throw new Error('empty picture');
  if (src.width * src.height > 40e6) throw new Error('picture too large');
  const { width: W, height: H, data: d } = src;
  let bg = plainBackground(src);
  let fit = visibleReach(src, bg);
  if (bg && fit.none) { bg = null; fit = visibleReach(src); } // one colour only: fit it whole, clear corners
  const { cx, cy, r } = fit;
  const s = Math.min((reach * size) / Math.max(r, 0.5), 1); // output px per source px
  const ox = size / 2 - cx * s; const oy = size / 2 - cy * s;
  const out = new PNG({ width: size, height: size });
  out.data.fill(0);
  const full = 1 / (s * s); // source area under one output pixel
  for (let y = 0; y < size; y++) {
    const y0 = (y - oy) / s; const y1 = (y + 1 - oy) / s;
    for (let x = 0; x < size; x++) {
      const x0 = (x - ox) / s; const x1 = (x + 1 - ox) / s;
      let rr = 0; let g = 0; let b = 0; let a = 0; let area = 0;
      for (let sy = Math.max(0, Math.floor(y0)); sy < Math.min(H, Math.ceil(y1)); sy++) {
        const fy = Math.min(y1, sy + 1) - Math.max(y0, sy);
        for (let sx = Math.max(0, Math.floor(x0)); sx < Math.min(W, Math.ceil(x1)); sx++) {
          const f = fy * (Math.min(x1, sx + 1) - Math.max(x0, sx));
          const i = (sy * W + sx) * 4;
          const al = d[i + 3] / 255;
          rr += d[i] * al * f; g += d[i + 1] * al * f; b += d[i + 2] * al * f; a += al * f; area += f;
        }
      }
      if (bg && area < full) { const f = full - area; rr += bg[0] * f; g += bg[1] * f; b += bg[2] * f; a += f; }
      const o = (y * size + x) * 4;
      if (a > 0) { out.data[o] = Math.round(rr / a); out.data[o + 1] = Math.round(g / a); out.data[o + 2] = Math.round(b / a); }
      out.data[o + 3] = Math.min(255, Math.round((a / full) * 255));
    }
  }
  return PNG.sync.write(out);
}

/**
 * The route for /assets/logos/:key.png. `library` gives the channels (logo, logo_v);
 * `drive` reads the file. Cached per channel and fingerprint; at most `max` logos kept.
 */
export function logoHandler({ library, drive, max = 50, log = (...a) => console.warn(...a) }) {
  const cache = new Map(); // key -> { v, png }
  const failed = new Map(); // key -> { v, until } a broken logo is not fetched again for a while
  return async (req, res) => {
    try {
      const key = String(req.params.key || '');
      const ch = (await library.channels()).find((c) => c.logo && logoKey(c.id) === key);
      if (!ch || !drive) return res.status(404).end();
      const v = logoVersion(ch);
      let hit = cache.get(key);
      if (!hit || hit.v !== v) {
        const bad = failed.get(key);
        if (bad && bad.v === v && bad.until > Date.now()) return res.status(404).end();
        try {
          hit = { v, png: squareLogo(await readSmall(drive, ch.logo, 8 * 1024 * 1024)) };
        } catch (err) {
          failed.set(key, { v, until: Date.now() + 10 * 60_000 });
          log('channel logo could not be used', ch.name, String(err?.message || err).slice(0, 160));
          return res.status(404).end();
        }
        cache.set(key, hit);
        while (cache.size > max) cache.delete(cache.keys().next().value);
      }
      // the address changes when the logo does (?v=), so it may be kept a long time
      res.set('Content-Type', 'image/png').set('Cache-Control', req.query.v === v ? 'public, max-age=2592000, immutable' : 'public, max-age=3600').send(hit.png);
    } catch (err) {
      log('channel logo failed', String(err?.message || err).slice(0, 160));
      if (!res.headersSent) res.status(404).end();
    }
  };
}
