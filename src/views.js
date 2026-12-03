// Views: how many people watched what the bot published. Read-only and quiet.
//
// Once an hour (after the uploads, src/scheduler.js) the numbers of every PUBLISHED post
// of the last VIEWS_DAYS days (default 60) are read from the platforms and kept in the
// Sheet's Views tab: one row per video x platform, updated in place, with a small
// day-by-day record of the views (35 days) so the web can say how many were gained in the
// last 7 and 30 days.
//
//   - Only rows that are published (states.isPublished): never a TikTok inbox draft, a
//     private post, practice mode or a dry run. The web checks this again when it shows them.
//   - Quiet: no activity-log row, nothing in "needs attention", no LINE push. A problem is a
//     short note on the rows (e.g. "Views need a reconnect") and in the Kv key views:last.
//   - Never touches sign-ins: a stats error never marks an account broken (the daily
//     sign-in check does that), and the acct:* Kv keys are never written here.
//   - Fresh enough, cheap: a post of the last 3 days is read again after an hour, an
//     older one after 6 hours. One write to the Sheet per run (Db.upsertMany), and a run
//     stops after DEADLINE_MS (what is left waits for the next hour).

import { PLATFORMS, PLATFORM_NAME, isPublished } from './states.js';
import { SCHEMA } from './sheets.js';
import { tokenKey } from './tokens.js';
import { addDays, todayKey } from './dates.js';

export const VIEWS_TAB = 'Views';
export const VIEWS_KEY = 'views:last';
const HOUR = 3600_000;
const DEADLINE_MS = 90_000;
const CALL_TIMEOUT_MS = 15_000;
const KEEP_DAYS = 35;
const RECENT_MS = 3 * 24 * HOUR;
// the hourly check comes a few seconds early or late: a row read at 13:00:05 is due again at 14:00:02
const SLACK_MS = 10 * 60_000;
const FIELDS = ['views', 'likes', 'comments', 'shares'];

export const viewsKey = (o) => `${o.video_id}:${o.platform}`;
const isRemoved = (ch) => !!(ch?.isRemoved || String(ch?.removed_at || '').trim());
/** A number from a Sheet cell, or null when the cell is empty (not known). */
export const cellNum = (s) => { const t = String(s ?? '').trim().replace(/,/g, ''); return t === '' || !Number.isFinite(Number(t)) ? null : Number(t); };
const say = (n) => Number(n).toLocaleString('en-US');

/** The note on a row when a whole platform could not be read, in plain words. */
export function problemNote(kind, platform) {
  const name = PLATFORM_NAME[platform] || platform;
  if (kind === 'permission') return `Views need a reconnect: ${name} did not allow reading views yet`;
  if (kind === 'signin') return `No new numbers: the ${name} sign-in did not work`;
  if (kind === 'none') return `No numbers: ${name} is not connected`;
  if (kind === 'later') return `${name} was busy: numbers are read again later`;
  return `${name} did not give numbers this time`;
}

/**
 * The id the numbers are read with, or '' when there is none:
 *   YouTube   the video id (or from a youtube.com/shorts/<id> link)
 *   TikTok    a post id (digits): a direct post's id, the number in a pasted public link,
 *             or one found earlier (the Views row). Never an inbox draft's publish_id.
 *   Instagram the media id
 *   Facebook  the reel's video id (or from a facebook.com/reel/<id> link)
 */
export function statsIdOf(platform, u, row = null) {
  const rid = String(u?.remote_id || '').trim();
  const url = String(u?.url || '');
  if (platform === 'youtube') return rid || (/(?:shorts\/|[?&]v=|youtu\.be\/)([\w-]{6,})/.exec(url) || [])[1] || '';
  if (platform === 'tiktok') {
    if (/^\d+$/.test(rid)) return rid;
    const m = /tiktok\.com\/(?:@[^/?#]+\/video|embed\/v2|embed|video)\/(\d+)/.exec(url);
    if (m) return m[1];
    const found = String(row?.remote_id || '').trim();
    return /^\d+$/.test(found) ? found : '';
  }
  if (platform === 'facebook') return rid || (/facebook\.com\/(?:reel|[^/]+\/videos|watch\/?\?v=)\/?(\d+)/.exec(url) || [])[1] || '';
  return rid;
}
/** A TikTok inbox draft that a person marked public: its publish_id may give the public post id. */
const publishIdOf = (platform, u) => (platform === 'tiktok' && u?.published_at && String(u.remote_id || '').trim() && !/^\d+$/.test(String(u.remote_id).trim()) ? String(u.remote_id).trim() : '');

// ---- the day-by-day record ------------------------------------------------------------
/** { "YYYY-MM-DD": views } from the cell ({} when empty or unreadable). */
export function parseDaily(s) {
  try { const o = JSON.parse(String(s || '') || '{}'); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch { return {}; }
}
/** The record with today's views, without days older than `keep` days, as compact JSON. */
export function withSnapshot(cell, day, views, keep = KEEP_DAYS) {
  const d = parseDaily(cell);
  if (views !== null && views !== undefined) d[day] = Number(views);
  const from = addDays(day, -keep);
  const out = {};
  for (const k of Object.keys(d).sort()) if (k >= from && Number.isFinite(Number(d[k]))) out[k] = Number(d[k]);
  return JSON.stringify(out);
}

/**
 * Views gained in the last `days` days, for one Views row:
 *   - published inside the window: all its views;
 *   - else: views now minus the record at day (today - days), or the latest record
 *     before it; when no record is that old: minus the earliest record, and `since`
 *     says from which day (a partial window).
 * { gained: number|null, since: 'YYYY-MM-DD'|null }. Never below 0.
 */
export function gainedViews(row, { today, days, dayOf = (iso) => String(iso || '').slice(0, 10) }) {
  const now = cellNum(row?.views);
  if (now === null) return { gained: null, since: null };
  const start = addDays(today, -days);
  const pub = dayOf(row.published_at);
  if (pub && pub > start) return { gained: now, since: null };
  const daily = parseDaily(row.daily);
  const keys = Object.keys(daily).filter((k) => k <= today && Number.isFinite(Number(daily[k]))).sort();
  if (!keys.length) return { gained: null, since: null };
  const before = keys.filter((k) => k <= start);
  if (before.length) return { gained: Math.max(0, now - Number(daily[before.at(-1)])), since: null };
  return { gained: Math.max(0, now - Number(daily[keys[0]])), since: keys[0] };
}

/** One channel's views gained in the last 7 and 30 days: { d7, d30, since7, since30 } (since: the latest partial start, or null). */
export function channelTotals(rows, { today, dayOf }) {
  const out = { d7: 0, d30: 0, since7: null, since30: null };
  for (const r of rows) {
    for (const days of [7, 30]) {
      const g = gainedViews(r, { today, days, dayOf });
      if (g.gained === null) continue;
      out[`d${days}`] += g.gained;
      if (g.since && (!out[`since${days}`] || g.since > out[`since${days}`])) out[`since${days}`] = g.since;
    }
  }
  return out;
}

/** Per video: { [videoId]: { total, d30, platforms: { [p]: { views, likes, comments, shares, at, note } } } }. */
export function videoTotals(rows, { today, dayOf, notes = true } = {}) {
  const out = {};
  for (const r of rows) {
    const v = (out[r.video_id] ||= { total: 0, d30: 0, platforms: {} });
    const n = Object.fromEntries(FIELDS.map((f) => [f, cellNum(r[f])]));
    v.platforms[r.platform] = { ...n, at: r.fetched_at || '', note: notes ? String(r.note || '') : '' };
    if (n.views !== null) v.total += n.views;
    if (today) v.d30 += gainedViews(r, { today, days: 30, dayOf }).gained || 0;
  }
  return out;
}

/**
 * The Views rows that may be shown: only where the platform's upload row is published
 * NOW (a row that became a draft again, practice, or a removed channel shows nothing).
 */
export function liveRows(rows, uploads, { channels = null } = {}) {
  const latest = new Map();
  for (const u of uploads || []) latest.set(viewsKey(u), u);
  const ok = channels ? new Set(channels.filter((c) => !isRemoved(c)).map((c) => c.id)) : null;
  return (rows || []).filter((r) => r.video_id && PLATFORMS.includes(r.platform) && isPublished(latest.get(viewsKey(r))) && (!ok || ok.has(r.channel_id)));
}

/**
 * The web's numbers (GET /api/board/state): small, and only for published posts.
 * { videos: { [id]: { total, d30, platforms } }, channels: { [id]: { d7, d30, since7, since30, top } }, checkedAt, notes }
 */
export function boardViews({ rows, uploads, videos = [], channels = [], today, dayOf, last = null }) {
  const known = new Set(videos.map((v) => v.id));
  const live = liveRows(rows, uploads, { channels }).filter((r) => known.has(r.video_id));
  const vids = videoTotals(live, { today, dayOf });
  const out = { videos: vids, channels: {}, checkedAt: last?.at || '', notes: [] };
  for (const c of channels) {
    const mine = live.filter((r) => r.channel_id === c.id);
    if (!mine.length) continue;
    const ids = [...new Set(mine.map((r) => r.video_id))];
    out.channels[c.id] = { ...channelTotals(mine, { today, dayOf }), top: ids.sort((a, b) => vids[b].total - vids[a].total).slice(0, 5) };
  }
  const names = new Set(channels.filter((c) => !isRemoved(c)).map((c) => c.id));
  for (const [k, kind] of Object.entries(last?.problems || {})) {
    const [channelId, platform] = k.split(':');
    if (names.has(channelId) && ['permission', 'signin'].includes(kind)) out.notes.push({ channelId, platform, kind, text: problemNote(kind, platform) });
  }
  return out;
}

export class Views {
  constructor({ db, library, tokens, platforms = {}, cfg = {}, now = () => new Date(), timer = () => Date.now() }) {
    Object.assign(this, { db, library, tokens, platforms, cfg, now, timer });
    this.tz = cfg.timeZone || 'Asia/Bangkok';
  }

  dayOf(iso) { const d = new Date(iso || ''); return !iso || Number.isNaN(d.getTime()) ? '' : todayKey(this.tz, d); }

  /**
   * Read the numbers that are due and write them to the Views tab (one write). Quiet: no
   * log row, no attention item, no push. Returns a short summary for the hourly run's answer.
   */
  async refresh({ deadlineMs = DEADLINE_MS } = {}) {
    const stopAt = this.timer() + deadlineMs;
    const more = () => this.timer() < stopAt;
    const now = this.now();
    const nowIso = now.toISOString();
    const today = this.dayOf(nowIso);
    const days = Math.max(1, Number(this.cfg.views?.days) || 60);
    const t = await this.db.table(VIEWS_TAB).catch(() => null);
    // the tab or a column could not be made yet (see Db.init): nothing to do, quietly
    if (!t || !SCHEMA.Views.every((c) => t.header.includes(c))) return { skipped: 'no Views tab yet' };
    const have = new Map();
    for (const r of t.rows) { const k = viewsKey(r.obj); if (!have.has(k)) have.set(k, r.obj); }
    const [channels, videos, uploads] = await Promise.all([this.library.channels(), this.library.videos(), this.library.uploads()]);
    const chOf = new Map(channels.map((c) => [c.id, c]));
    const vidOf = new Map(videos.map((v) => [v.id, v]));
    const latest = new Map();
    for (const u of uploads) latest.set(viewsKey(u), u);
    const from = addDays(today, -days);

    // what is due, per channel x platform (one token each)
    const groups = new Map();
    for (const u of latest.values()) {
      if (!PLATFORMS.includes(u.platform) || !isPublished(u)) continue;
      const v = vidOf.get(u.video_id);
      const ch = v && chOf.get(v.channel_id);
      if (!ch || isRemoved(ch)) continue;
      const pubIso = u.published_at || u.finished || u.started || '';
      const pubDay = this.dayOf(pubIso);
      if (!pubDay || pubDay < from) continue;
      const row = have.get(viewsKey(u)) || null;
      const id = statsIdOf(u.platform, u, row);
      const publishId = id ? '' : publishIdOf(u.platform, u);
      const fetched = Date.parse(row?.fetched_at || '');
      // a TikTok post whose id is still being looked for is asked at most every 6 hours
      const every = !id && publishId ? 6 * HOUR : now - Date.parse(pubIso) < RECENT_MS ? HOUR : 6 * HOUR;
      const due = !row?.fetched_at || Number.isNaN(fetched) || now - fetched >= every - SLACK_MS;
      if (!due) continue;
      const g = `${ch.id}:${u.platform}`;
      if (!groups.has(g)) groups.set(g, { ch, platform: u.platform, items: [] });
      groups.get(g).items.push({ key: viewsKey(u), id, url: u.url || '', publishId, u, row, pubIso, fetched: Number.isNaN(fetched) ? 0 : fetched });
    }

    const saved = await this.db.kvGet(VIEWS_KEY, null).catch(() => null);
    const problems = {};
    for (const [k, kind] of Object.entries(saved?.problems || {})) if (chOf.has(k.split(':')[0])) problems[k] = kind;
    const writes = [];
    let tried = 0; let got = 0;
    // the longest-waiting first, so a run cut short by the time limit is fair
    const order = [...groups.entries()].map(([k, g]) => { g.items.sort((a, b) => a.fetched - b.fetched); return [k, g]; }).sort((a, b) => a[1].items[0].fetched - b[1].items[0].fetched);
    for (const [gk, { ch, platform, items }] of order) {
      const p = this.platforms[platform];
      if (!p?.stats || (p.configured && !p.configured())) continue;
      if (!more()) break;
      const key = tokenKey(platform, ch.id);
      const token = await this.tokens.get(key).catch(() => null);
      const base = (it) => ({
        video_id: it.u.video_id, platform, channel_id: ch.id, published_at: it.pubIso,
        ...Object.fromEntries(['remote_id', ...FIELDS, 'fetched_at', 'note', 'daily'].map((f) => [f, it.row?.[f] ?? ''])),
      });
      if (!token) {
        // nothing to ask with: only the note (no fetched_at, so nothing is written again and again)
        for (const it of items) writes.push({ ...base(it), note: problemNote('none', platform) });
        delete problems[gk];
        continue;
      }
      tried++;
      const res = await Promise.resolve(p.stats({
        token, items: items.map(({ key: k, id, url, publishId }) => ({ key: k, id, url, publishId })),
        onToken: (next) => this.tokens.set(key, next), more, timeoutMs: CALL_TIMEOUT_MS,
      })).catch((err) => ({ got: {}, problem: { kind: 'error', text: String(err?.message || err) } }));
      const problem = res?.problem || null;
      if (problem) {
        problems[gk] = problem.kind;
        console.warn(`views: ${PLATFORM_NAME[platform]} numbers for one channel could not be read (${problem.kind}): ${String(problem.text || '').replace(/access_token=[^&\s]+/g, 'access_token=...').slice(0, 160)}`);
      } else delete problems[gk];
      for (const it of items) {
        const r = res?.got?.[it.key];
        const b = base(it);
        if (r) {
          const next = { ...b, fetched_at: nowIso, remote_id: String(r.id || it.id || b.remote_id || '') };
          for (const f of FIELDS) {
            const n = r[f] === null || r[f] === undefined || !Number.isFinite(Number(r[f])) ? null : Number(r[f]);
            // views kept from before while a permission is missing; otherwise unknown is an empty cell
            if (n !== null) next[f] = String(n); else if (!(f === 'views' && problem?.kind === 'permission')) next[f] = '';
          }
          if (r.views !== null && r.views !== undefined) { next.daily = withSnapshot(b.daily, today, r.views); got++; }
          // views not given because a permission is missing: say so, also next to older numbers kept from before
          next.note = String(r.note || '') || (problem?.kind === 'permission' && (r.views === null || r.views === undefined) ? problemNote('permission', platform) : '');
          writes.push(next);
        } else if (problem && ['permission', 'signin'].includes(problem.kind)) {
          writes.push({ ...b, fetched_at: nowIso, note: problemNote(problem.kind, platform) });
        }
        // otherwise not tried (out of time, busy): the row stays as it is, and is due next hour
      }
    }
    const out = { checked: tried, numbers: got };
    if (writes.length) {
      const w = await this.db.upsertMany(VIEWS_TAB, viewsKey, writes).catch((err) => { console.warn('views: could not write the Views tab', String(err?.message || err).slice(0, 160)); return null; });
      out.rows = w ? w.updated + w.added : 0;
    }
    // for the Help page: when numbers were last read, and what stops some (not a log row)
    const same = JSON.stringify(problems) === JSON.stringify(saved?.problems || {});
    const stale = !saved?.at || now - Date.parse(saved.at) >= HOUR - SLACK_MS;
    if (!same || (tried && stale)) {
      await this.db.kvSet(VIEWS_KEY, { at: tried ? nowIso : saved?.at || '', ok: tried ? got : saved?.ok ?? 0, problems }).catch(() => {});
    }
    out.problems = Object.keys(problems).length;
    return out;
  }

  /** "Night Tales 1,234; Cat Facts 56 (since 2026-12-02)" for the daily summary row ('' when there are no numbers). */
  async weekLine() {
    const [rows, uploads, channels] = await Promise.all([this.db.all(VIEWS_TAB).catch(() => []), this.library.uploads(), this.library.channels()]);
    const today = this.dayOf(this.now().toISOString());
    const live = liveRows(rows, uploads, { channels });
    const parts = [];
    for (const c of channels) {
      const mine = live.filter((r) => r.channel_id === c.id);
      if (!mine.length) continue;
      const t = channelTotals(mine, { today, dayOf: (iso) => this.dayOf(iso) });
      parts.push(`${c.name} ${say(t.d7)}${t.since7 ? ` (since ${t.since7})` : ''}`);
    }
    return parts.join('; ');
  }
}
