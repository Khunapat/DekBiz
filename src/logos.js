// Channel logos: a file named logo.png (or logo.jpg) at the top of a channel's Drive
// folder. The Drive scan writes its file id and a short fingerprint into the Channels
// tab (logo, logo_v); this file serves it from the bot at a stable public address,
//
//   /assets/logos/<key>.png?v=<fingerprint>
//
// so LINE (which fetches card pictures itself) and the web app can show it without
// Drive being shared publicly. <key> is a hash of the channel id, so the address does
// not reveal the Drive folder. The picture is made square, padded (so a round crop
// never cuts it), at most 256 x 256, kept as PNG with its transparency, and cached in
// memory. A missing or broken logo is a 404 and never stops anything else: the web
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
export const logoPath = (ch) => (ch?.logo ? `/assets/logos/${logoKey(ch.id)}.png?v=${encodeURIComponent(String(ch.logo_v || '1').slice(0, 24))}` : '');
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

/**
 * A square PNG of `size` px with the picture centred and `pad` (a share of the side) of
 * clear space around it, scaled with an area average (alpha-weighted, so transparent
 * edges stay clean). Never scales up past the picture's own size.
 */
export function squareLogo(buf, { size = 256, pad = 0.12 } = {}) {
  const src = decodeImage(buf);
  if (!src.width || !src.height) throw new Error('empty picture');
  if (src.width * src.height > 40e6) throw new Error('picture too large');
  const room = Math.max(1, Math.round(size * (1 - 2 * pad)));
  const scale = Math.min(room / src.width, room / src.height, 1);
  const w = Math.max(1, Math.round(src.width * scale));
  const h = Math.max(1, Math.round(src.height * scale));
  const ox = Math.floor((size - w) / 2);
  const oy = Math.floor((size - h) / 2);
  const out = new PNG({ width: size, height: size });
  out.data.fill(0);
  for (let y = 0; y < h; y++) {
    const y0 = (y / h) * src.height; const y1 = ((y + 1) / h) * src.height;
    for (let x = 0; x < w; x++) {
      const x0 = (x / w) * src.width; const x1 = ((x + 1) / w) * src.width;
      let r = 0; let g = 0; let b = 0; let a = 0; let area = 0;
      for (let sy = Math.floor(y0); sy < Math.min(src.height, Math.ceil(y1)); sy++) {
        const fy = Math.min(y1, sy + 1) - Math.max(y0, sy);
        for (let sx = Math.floor(x0); sx < Math.min(src.width, Math.ceil(x1)); sx++) {
          const f = fy * (Math.min(x1, sx + 1) - Math.max(x0, sx));
          const i = (sy * src.width + sx) * 4;
          const al = src.data[i + 3] / 255;
          r += src.data[i] * al * f; g += src.data[i + 1] * al * f; b += src.data[i + 2] * al * f; a += al * f; area += f;
        }
      }
      const o = ((oy + y) * size + ox + x) * 4;
      if (a > 0) { out.data[o] = Math.round(r / a); out.data[o + 1] = Math.round(g / a); out.data[o + 2] = Math.round(b / a); }
      out.data[o + 3] = area ? Math.round((a / area) * 255) : 0;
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
      const v = String(ch.logo_v || '');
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
