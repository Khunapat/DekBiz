// Small HTTP helpers for the platform APIs. Every call has a time limit; big
// video bodies are streamed with an exact Content-Length (no buffering).

import https from 'node:https';
import http from 'node:http';

export class PlatformError extends Error {
  /**
   * `definite`: the platform itself reported that THIS video was not posted (a status
   * of "failed" or "error" in an answer it gave). Only then may a try that had already
   * sent something be recorded as a plain failure. An HTTP error, a timeout or a
   * dropped connection is never definite: the video may have arrived all the same.
   */
  constructor(message, { status = 0, body = null, retry = false, definite = false } = {}) {
    super(message);
    this.status = status; this.body = body; this.retry = retry; this.definite = definite;
  }
}

/** fetch + JSON with a timeout. Throws PlatformError with the platform's own message. */
export async function call(fetchImpl, url, { method = 'GET', headers = {}, json, form, body, timeoutMs = 60_000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const h = { ...headers };
  let payload = body;
  if (json !== undefined) { h['Content-Type'] = 'application/json; charset=UTF-8'; payload = JSON.stringify(json); }
  if (form !== undefined) { h['Content-Type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(form).toString(); }
  let r;
  try {
    r = await fetchImpl(url, { method, headers: h, body: payload, signal: ctrl.signal });
  } catch (err) {
    throw new PlatformError(ctrl.signal.aborted ? `timed out after ${timeoutMs / 1000}s` : `network error: ${err?.message || err}`, { retry: true });
  } finally { clearTimeout(timer); }
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text.slice(0, 300) }; }
  if (!r.ok) throw new PlatformError(errorText(data) || `HTTP ${r.status}`, { status: r.status, body: data, retry: r.status >= 500 || r.status === 429 });
  // `text`: the answer as it came, for ids too long for a JS number (see parseBig)
  return { data, headers: r.headers, status: r.status, text };
}

/** A count as a number, or null when the platform did not give one (never 0 for "unknown"). */
export const count = (v) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/**
 * JSON.parse, but whole numbers of 16 digits or more stay exact, as strings. TikTok's
 * post ids are 19-digit numbers: JSON.parse would round them (only 2^53 is exact).
 */
export function parseBig(text) {
  try { return JSON.parse(String(text || '').replace(/([:[,]\s*)(-?\d{16,})(?=\s*[,\]}])/g, '$1"$2"')); } catch { return null; }
}

/** The most useful message out of Google / TikTok / Meta error bodies. */
export function errorText(d) {
  if (!d || typeof d !== 'object') return '';
  const e = d.error;
  if (typeof e === 'string') return [e, d.error_description].filter(Boolean).join(': ');
  if (e?.message) return [e.code && e.code !== 'ok' ? e.code : '', e.message, e.error_user_msg].filter(Boolean).join(': ');
  if (d.debug_info?.message) return [d.debug_info.type, d.debug_info.message].filter(Boolean).join(': ');
  return d.message || d.error_message || (typeof d.raw === 'string' ? d.raw.slice(0, 200) : '');
}

/** Send a Node stream as the request body. `transport` is injectable for tests. */
export function sendStream({ url, method = 'POST', headers = {}, body, size, timeoutMs = 30 * 60_000, transport = null }) {
  const u = new URL(url);
  const lib = transport || (u.protocol === 'http:' ? http : https);
  return new Promise((resolve, reject) => {
    const req = lib.request(u, { method, headers: { ...headers, 'Content-Length': String(size) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data = {};
        try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text.slice(0, 300) }; }
        if (res.statusCode >= 400) return reject(new PlatformError(errorText(data) || `upload HTTP ${res.statusCode}`, { status: res.statusCode, body: data, retry: res.statusCode >= 500 }));
        resolve({ status: res.statusCode, data, headers: res.headers });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new PlatformError('upload timed out', { retry: true })));
    req.on('error', (err) => reject(err instanceof PlatformError ? err : new PlatformError(`upload failed: ${err.message}`, { retry: true })));
    if (Buffer.isBuffer(body)) return req.end(body);
    body.on('error', (err) => req.destroy(err));
    body.pipe(req);
  });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Ask `check()` until it returns a value (not undefined), up to `timeoutMs`. */
export async function poll(check, { everyMs = 5000, timeoutMs = 10 * 60_000, wait = sleep } = {}) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const out = await check();
    if (out !== undefined) return out;
    if (Date.now() > until) throw new PlatformError('the platform is still processing the video; check the app later');
    await wait(everyMs);
  }
}

/** Caption text for platforms with one text field. */
/** "2:05" */
export const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
/**
 * A video longer than the platform takes is refused BEFORE anything is sent (a clear
 * "failed", Retry-safe), instead of an upload the platform throws away. Uses the length
 * Drive gave (Videos.duration, seconds); no length known = let the platform decide.
 * Used for Instagram (15 min) and TikTok (10 min / the account's own limit). Not for
 * Facebook: it took longer Reels than its documented 90 s, so its own answer decides.
 */
export function checkLength(video, maxSec, name) {
  const s = Number(video?.duration) || 0;
  if (s && maxSec && s > maxSec) {
    const e = new PlatformError(`${name} takes videos up to ${mmss(maxSec)} only; this one is ${mmss(s)}. Nothing was sent. Make it shorter, or switch this platform off for the channel.`, { status: 422, definite: true });
    e.tooLong = true;
    throw e;
  }
}

export function captionOf(v, { max = 2200, note = '' } = {}) {
  const parts = [v.caption, v.hashtags, v.ai === 'yes' && note ? note : ''].map((s) => String(s || '').trim()).filter(Boolean);
  return parts.join('\n\n').slice(0, max);
}
