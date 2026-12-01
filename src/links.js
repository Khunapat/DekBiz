// Signed, expiring links: preview pages in LINE and "connect an account" links.
// Only someone who got the link from the team group can open it, and only for a while.

import { createHmac, timingSafeEqual } from 'node:crypto';

export class Links {
  constructor({ secret, base = () => '', now = () => Date.now() }) {
    this.secret = secret || '';
    this.base = base;
    this.now = now;
  }

  sig(path, exp) { return createHmac('sha256', this.secret).update(`${path}|${exp}`).digest('base64url').slice(0, 32); }

  /** Full URL for `path` valid `ttlMs`, or '' when no secret / public address yet. */
  url(path, ttlMs, extra = {}) {
    const base = this.base();
    if (!this.secret || !base) return '';
    const exp = Math.floor((this.now() + ttlMs) / 1000);
    const q = new URLSearchParams({ ...extra, e: String(exp), s: this.sig(path, exp) });
    return `${base}${path}?${q}`;
  }

  check(path, query) {
    const exp = Number(query?.e);
    if (!this.secret || !exp || exp * 1000 < this.now()) return false;
    const want = Buffer.from(this.sig(path, exp));
    const got = Buffer.from(String(query?.s || ''));
    return got.length === want.length && timingSafeEqual(got, want);
  }

  /** A small signed blob (OAuth state). */
  pack(obj, ttlMs) {
    const body = Buffer.from(JSON.stringify({ ...obj, x: Math.floor((this.now() + ttlMs) / 1000) })).toString('base64url');
    return `${body}.${createHmac('sha256', this.secret).update(body).digest('base64url').slice(0, 32)}`;
  }
  unpack(s) {
    const [body, mac] = String(s || '').split('.');
    if (!body || !mac || !this.secret) return null;
    const want = Buffer.from(createHmac('sha256', this.secret).update(body).digest('base64url').slice(0, 32));
    const got = Buffer.from(mac);
    if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
    try {
      const o = JSON.parse(Buffer.from(body, 'base64url').toString());
      return o.x * 1000 > this.now() ? o : null;
    } catch { return null; }
  }
}

export const DAY = 86400_000;
