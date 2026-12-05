// Channels and videos on top of the Sheet, and the daily plan.
//
// Video status:
//   queued     found in Drive, waiting its turn
//   proposed   on today's review card (plan_date / plan_time set)
//   approved   a team member tapped Approve; uploads at plan_date plan_time
//   uploading  being sent to the platforms now
//   posted     every platform worked   · partial  some failed   · failed  all failed
//   rejected   a team member tapped Reject (never proposed again unless Undo)
//   missing    the folder is no longer in Drive
// A proposed video nobody approved goes back to queued the next morning.
// What people READ is worked out from these and the upload rows in src/states.js
// (Waiting for approval, Scheduled, Draft delivered, Published, Needs checking, ...).
//
// An approval belongs to one version of the video: the file, title, caption, hashtags,
// AI label and where it goes (Videos.approved_sig). If any of these change before the
// upload starts, the video goes back to "waiting for approval" (scan, recheckApprovals,
// claim and Publisher's last look at Drive all check this).

import { randomBytes } from 'node:crypto';
import { scanLibrary, parsePost, pickText } from './drive.js';
import { zonedClock, isDayKey, isTime, todayKey, formatDay, addDays } from './dates.js';
import { withLock } from './lock.js';
import { assignColors, normalizeColor, nextColor } from './colors.js';
import { PLATFORMS, PLATFORM_NAME, sigOf, sigChanges, sayChanges, viewChanges, isDraft, isSent, isPractice } from './states.js';

export { PLATFORMS, PLATFORM_NAME };
export const DONE = new Set(['posted', 'partial', 'failed']);
const OPEN = new Set(['queued', 'proposed', 'approved']);

export const newId = () => randomBytes(6).toString('base64url').replace(/[-_]/g, 'x').toLowerCase();
export const platformsOf = (ch) => String(ch?.platforms || '').toLowerCase().split(/[\s,]+/).filter((p) => PLATFORMS.includes(p));
export const isActive = (ch) => !/^(no|false|0|off|paused)$/i.test(String(ch?.active || '').trim());
/** All uploads of the channel are on hold (the emergency switch). */
export const isHeld = (ch) => !!String(ch?.hold_at || '').trim();
/**
 * The channel was removed from the system (Channels.removed_at). It is never planned, posted
 * or connected again until restored; its row and its videos stay as history, and its Drive
 * folder is not added again as a new channel. Lists use liveChannels(); look-ups by id
 * (channel()) still find it, so the bookkeeping of its old videos keeps working.
 */
export const isRemoved = (ch) => !!String(ch?.removed_at || '').trim();
/** The note a removed channel's planned videos get when they go back to the queue. */
export const REMOVED_NOTE = 'Channel removed';
/** Practice mode: nothing is really sent for this channel. */
export const isPracticeCh = (ch) => /^(yes|true|1|on)$/i.test(String(ch?.practice || '').trim());
/**
 * The practice cell holds something that is neither clearly on nor clearly off ("y", "ja"):
 * it counts as OFF, and the web says so, so nobody thinks practice mode is on when it is not.
 */
export const practiceNoteOf = (ch) => {
  const raw = String(ch?.practice || '').trim();
  if (!raw || isPracticeCh(ch) || /^(no|false|0|off)$/i.test(raw)) return '';
  return `The Sheet's practice cell says "${raw.slice(0, 20)}": treated as OFF (only "yes" turns practice mode on).`;
};
/**
 * Made for kids: the channel's videos are for children (YouTube: selfDeclaredMadeForKids).
 * Read the same way as practice: only a clear yes turns it on; anything unclear is OFF and
 * the web says so (`forKidsNoteOf`).
 */
export const KIDS_SEEN = 'kids_seen';
export const isForKidsCh = (ch) => /^(yes|true|1|on)$/i.test(String(ch?.for_kids || '').trim());
export const forKidsNoteOf = (ch) => {
  const raw = String(ch?.for_kids || '').trim();
  if (!raw || isForKidsCh(ch) || /^(no|false|0|off)$/i.test(raw)) return '';
  return `The Sheet's for_kids cell says "${raw.slice(0, 20)}": treated as OFF, so YouTube is told it is NOT made for kids (only "yes" turns it on).`;
};
/** Platforms a person allowed to get a file that was posted there before. */
/**
 * A person said "Post anyway" for platform `p`. Kept as "tiktok:<first 8 of the md5>" so it
 * counts only for that very file: a file replaced in Drive is checked for copies again.
 * A bare "tiktok" (the file's md5 was not known) counts for any file.
 */
export const dupOk = (v, p) => String(v?.dup_ok || '').toLowerCase().split(/[\s,]+/)
  .some((x) => x === p || (x.startsWith(`${p}:`) && !!v?.md5 && String(v.md5).toLowerCase().startsWith(x.slice(p.length + 1))));
/**
 * Note on a video already (partly) sent whose file in Drive was replaced after the OK: it
 * keeps its status and its upload rows; nothing more is sent until someone approves the new
 * file ("Approve the new file", Actions.approveFile).
 */
export const FILE_CHANGED = 'File changed in Drive after it was approved';
export const fileChangedNote = () => `${FILE_CHANGED}: nothing more is sent until someone approves the new file (web: "Approve the new file"), or the approved file is put back.`;
export const isFileChanged = (v) => String(v?.note || '').startsWith(FILE_CHANGED);
/** "Back to waiting for approval" patch, with the reason in the note. */
const unapprove = (what, stamp) => ({ status: 'proposed', approved_sig: '', decided_by: '', decided_at: '', note: `Back to waiting for approval: ${what} changed after it was approved.`, updated: stamp });
const natural = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
/** Rows in Sheet order, keeping only the first one for each value of `key` (rows without a value are all kept). */
const firstOf = (rows, key) => { const seen = new Set(); return rows.filter((r) => { if (!r[key]) return true; if (seen.has(r[key])) return false; seen.add(r[key]); return true; }); };
// When two Videos rows exist for one Drive folder, the one furthest along wins, so a
// copy that was already posted (or is being posted) can never be planned again.
const RANK = { uploading: 9, posted: 8, partial: 7, failed: 6, approved: 5, proposed: 4, rejected: 3, queued: 2, missing: 1 };
/** One row per folder: the furthest-along one, ties going to the first in Sheet order. */
const bestOf = (rows) => {
  const best = new Map();
  const loose = [];
  for (const r of rows) {
    if (!r.folder_id) { loose.push(r); continue; }
    const had = best.get(r.folder_id);
    if (!had || (RANK[r.status] || 0) > (RANK[had.status] || 0)) best.set(r.folder_id, r);
  }
  const keep = new Set([...best.values(), ...loose]);
  return rows.filter((r) => keep.has(r));
};
/** A video's status worked out from its upload rows: posted / partial / failed. */
/**
 * The platforms a video's status is judged on: the channel's platforms now, plus every
 * platform the video already has an upload row for. So switching a platform off for a
 * while never turns "posted on some platforms only" into "posted" (Retry then still
 * works once it is back on).
 */
export const countedPlatforms = (list, rows) => [...new Set([...(list || []), ...(rows || []).map((u) => u.platform)])];

export const statusFrom = (wanted, ups) => {
  const ok = wanted.filter((p) => ups.some((u) => u.platform === p && u.status === 'posted')).length;
  return wanted.length && ok === wanted.length ? 'posted' : ok ? 'partial' : 'failed';
};

export class Library {
  constructor({ db, drive, cfg, now = () => new Date(), wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
    Object.assign(this, { db, drive, cfg, now, wait });
    this.tz = cfg.timeZone;
    this.locks = new Map();
    this.claimedFrom = new Map(); // claim stamp -> the status the video had just before
  }

  clock() { return zonedClock(this.tz, this.now()); }
  stamp() { return this.now().toISOString(); }
  /** A time stamp no other claim in this copy of the bot has used (one millisecond later if needed). */
  uniqueStamp() {
    let ms = this.now().getTime();
    if (this.lastStamp !== undefined && ms <= this.lastStamp) ms = this.lastStamp + 1;
    this.lastStamp = ms;
    return new Date(ms).toISOString();
  }
  /** The team's local day ('YYYY-MM-DD') of a UTC time stamp. */
  dayOf(iso) { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : todayKey(this.tz, d); }
  /** "Today 09:00", "Yesterday 21:14", "Tue 1 Dec 08:00" for a UTC time stamp ('' when there is none). */
  when(iso) {
    const d = new Date(iso || '');
    if (!iso || Number.isNaN(d.getTime())) return '';
    return `${formatDay(todayKey(this.tz, d), this.clock().day)} ${zonedClock(this.tz, d).time}`;
  }
  /** Everything the AI is told, as it is now (src/ai/ask.js). */
  async aiData() {
    // views: the Views tab (src/views.js); the AI shows them only on published platform lines
    const [all, videos, uploads, views] = await Promise.all([this.channels(), this.videos(), this.uploads(), this.db.all('Views').catch(() => [])]);
    const { day, time } = this.clock();
    // a removed channel and its videos are left out: the AI never plans or reports on them
    const gone = new Set(all.filter((c) => c.isRemoved).map((c) => c.id));
    const vids = videos.filter((v) => !gone.has(v.channel_id));
    const ids = new Set(vids.map((v) => v.id));
    return { today: day, now: time, timeZone: this.tz, channels: all.filter((c) => !c.isRemoved), videos: vids, uploads: uploads.filter((u) => ids.has(u.video_id)), views: views.filter((r) => ids.has(r.video_id)) };
  }

  // ---- reading ---------------------------------------------------------------
  /** `fresh`: read the Sheet now, not the copy of the last few seconds (hold / practice right before a send). */
  async channels({ fresh = false } = {}) {
    const rows = firstOf((await this.db.all('Channels', fresh ? { fresh: true } : undefined)).filter((c) => c.id), 'id');
    // A channel with no colour in the Sheet yet still shows one (the next free palette
    // colour, in Sheet order); ensureColors() writes it down so it never changes.
    const colors = assignColors(rows);
    return rows.map((c) => ({
      ...c, platformList: platformsOf(c), isActive: isActive(c), time: isTime(c.time) ? c.time : this.cfg.schedule.uploadTime,
      color: colors.get(c.id), isHeld: isHeld(c), isPractice: isPracticeCh(c), practiceNote: practiceNoteOf(c), isRemoved: isRemoved(c),
      isForKids: isForKidsCh(c), forKidsNote: forKidsNoteOf(c),
    })).sort((a, b) => natural(a.name, b.name));
  }
  /**
   * The channels that are in use: every one except those removed from the system. Use this
   * for anything that lists, plans, checks or connects channels. channels() keeps every row
   * (colours are worked out over all of them, and an old video still finds its channel).
   */
  async liveChannels(opts) { return (await this.channels(opts)).filter((c) => !c.isRemoved); }
  /** Ids of the removed channels. */
  async removedIds(opts) { return new Set((await this.channels(opts)).filter((c) => c.isRemoved).map((c) => c.id)); }
  /** Write a colour into the Sheet for every channel that has none. Returns how many were written. */
  async ensureColors() {
    const t = await this.db.table('Channels', { fresh: true });
    if (!t.header.includes('color')) return 0; // the column could not be added yet: colours are worked out on the fly
    const rows = firstOf(t.rows.map((r) => ({ ...r.obj })).filter((c) => c.id), 'id');
    const colors = assignColors(rows);
    let n = 0;
    for (const c of rows) {
      if (normalizeColor(c.color)) continue;
      await this.db.update('Channels', 'id', c.id, { color: colors.get(c.id) });
      n++;
    }
    return n;
  }
  async channel(id, opts) { return (await this.channels(opts)).find((c) => c.id === id) || null; }
  /**
   * Save a token a platform refreshed in the middle of a call (TikTok's refresh token can
   * change), unless the channel was removed meanwhile: Remove deletes its tokens, and a late
   * save must not bring one back. When the Sheet cannot be read it is saved (losing a
   * changed refresh token would break the sign-in).
   */
  async keepToken(tokens, channelId, key, next) {
    const ch = await this.channel(channelId, { fresh: true }).catch(() => null);
    if (ch?.isRemoved) return false;
    await tokens.set(key, next);
    return true;
  }
  async channelByName(name) {
    const n = String(name || '').trim().toLowerCase();
    return (await this.channels()).find((c) => c.name.toLowerCase() === n) || null;
  }
  /**
   * One row per Drive folder. Should two rows ever exist for the same folder (two
   * scans at the very same moment, or rows copied by hand), only the one furthest
   * along counts everywhere (posted beats queued): it is the only one that can be
   * planned, approved or posted.
   */
  async videos() {
    return bestOf((await this.db.all('Videos')).filter((v) => v.id)).sort((a, b) => natural(a.channel, b.channel) || natural(a.sort, b.sort));
  }
  async video(id) { return (await this.videos()).find((v) => v.id === id) || null; }
  async queueOf(channelId) { return (await this.videos()).filter((v) => v.channel_id === channelId && v.status === 'queued'); }
  async uploads(videoId, opts) { return (await this.db.all('Uploads', opts)).filter((u) => !videoId || u.video_id === videoId); }

  // ---- Drive -> Sheet ------------------------------------------------------
  /** New channels and episodes are added; text of open videos is refreshed; vanished ones marked missing. */
  async sync() {
    if (!this.drive || !this.cfg.driveFolderId) return { skipped: 'no Drive folder set' };
    // One scan at a time. Inside this copy of the bot a second caller waits for the
    // first and then finds nothing new. Another copy (a new revision starting) is
    // kept out by a lease in the Kv tab that both can see.
    return withLock(this.locks, 'sync', async () => {
      let release = null;
      for (let n = 0; n < 4 && !release; n++) {
        if (n) await this.wait(5000);
        release = await this.db.lease('scan', { pauseMs: this.cfg.claimPauseMs ?? 0 });
      }
      if (!release) return { busy: true };
      try { return await this.scan(); } finally { await release().catch(() => {}); }
    });
  }

  async scan() {
    const { channels, episodes } = await scanLibrary(this.drive, this.cfg.driveFolderId);
    const stamp = this.stamp();
    const haveCh = new Map();
    for (const c of await this.db.all('Channels', { fresh: true })) if (!haveCh.has(c.id)) haveCh.set(c.id, c);
    // A removed channel's folder is ignored: no new videos, no text rewrites, no rename or
    // logo change, and its videos are never marked missing because of this skip. Its row
    // stays, so the folder is never added again as a new channel.
    const gone = new Set([...haveCh.values()].filter(isRemoved).map((c) => c.id));
    const newCh = channels.filter((c) => !haveCh.has(c.id));
    if (newCh.length) {
      const used = [...assignColors([...haveCh.values()].filter((c) => c.id)).values()];
      const rows = newCh.map((c) => {
        const color = nextColor(used);
        used.push(color);
        return { id: c.id, name: c.name, platforms: '', time: this.cfg.schedule.uploadTime, active: 'yes', updated: stamp, color };
      });
      // Look once more right before writing: a channel that got a row in the meantime is not added again.
      const now = new Set((await this.db.all('Channels', { fresh: true })).map((c) => c.id));
      const fresh = rows.filter((c) => !now.has(c.id));
      if (fresh.length) await this.db.insert('Channels', fresh);
    }
    for (const c of channels) {
      if (gone.has(c.id)) continue;
      const had = haveCh.get(c.id);
      if (had && had.name !== c.name) await this.db.update('Channels', 'id', c.id, { name: c.name, updated: stamp }); // renamed in Drive
      // the channel's logo (logo.png in its folder): its file and a fingerprint, so a new logo shows at once
      const logo = c.logo ? c.logo.id : '';
      const logoV = c.logo ? (c.logo.md5 || c.logo.modified || String(c.logo.size || '')).replace(/[^\w-]/g, '').slice(-12) : '';
      if (had ? String(had.logo || '') !== logo || String(had.logo_v || '') !== logoV : logo) {
        await this.db.update('Channels', 'id', c.id, { logo, logo_v: logoV }).catch(() => null); // a logo never stops a scan
      }
    }
    const chNow = new Map((await this.channels()).map((c) => [c.id, c]));

    const have = new Map();
    for (const v of await this.db.all('Videos', { fresh: true })) if (!have.has(v.folder_id)) have.set(v.folder_id, v);
    const seen = new Set();
    const added = [];
    const reset = [];
    // Writing down the new file facts (md5 / modified / duration) on rows from before they
    // existed is spread over a few hourly scans: each write reads the whole tab, and the
    // first scan after an update would otherwise make one per video (Sheets quota).
    let backfills = 0;
    const BACKFILL_MAX = 25;
    const onlyFacts = (v, next) => Object.entries(next).every(([k, val]) => String(v[k] ?? '') === String(val) || (['md5', 'modified', 'duration'].includes(k) && !String(v[k] ?? '')));
    for (const e of episodes) {
      if (gone.has(e.channelId)) continue;
      seen.add(e.folderId);
      const v = have.get(e.folderId);
      const base = {
        video_file_id: e.video.id, thumb_file_id: e.thumb?.id || '', text_file_id: e.text?.id || '',
        channel_id: e.channelId, channel: e.channel, series: e.series, episode: e.episode, sort: e.sort,
        file_name: e.video.name, size: String(e.video.size || ''),
        md5: e.video.md5 || '', modified: e.video.modified || '', duration: e.video.duration ? String(e.video.duration) : '',
      };
      if (v && !OPEN.has(v.status) && v.status !== 'missing') {
        // posted / rejected: left as is, except that the file's fingerprint is written down
        // once (older rows have none), so a later copy of the same file is recognised
        if (!v.md5 && base.md5 && v.video_file_id === base.video_file_id && backfills++ < BACKFILL_MAX) {
          await this.db.update('Videos', 'id', v.id, (cur) => (!cur.md5 && cur.video_file_id === base.video_file_id ? { md5: base.md5, modified: base.modified, duration: base.duration } : null));
        }
        continue;
      }
      // post.txt could not be read this time (Drive busy, a Doc export timing out): the
      // text the row already has stays, and nothing about the approval is decided on it.
      let textOk = true;
      let post = parsePost('');
      if (e.text) {
        try { post = parsePost(await this.drive.readText(e.text)); } catch { textOk = false; }
      }
      const text = textOk || !v
        ? { title: post.title || e.episode, caption: post.caption, hashtags: post.hashtags, ai: post.ai }
        : { title: v.title, caption: v.caption, hashtags: v.hashtags, ai: v.ai };
      if (!v) {
        added.push({ id: newId(), folder_id: e.folderId, ...base, ...text, status: 'queued', found_at: stamp, updated: stamp });
      } else {
        const next = { ...base, ...text, ...(v.status === 'missing' ? { status: 'queued' } : {}) };
        const legacy = textOk && v.status === 'approved' && !v.approved_sig; // approved before approvals had a fingerprint
        const differs = Object.entries(next).some(([k, val]) => String(v[k] ?? '') !== String(val));
        if (differs && !legacy && v.status !== 'missing' && onlyFacts(v, next) && backfills++ >= BACKFILL_MAX) continue; // next hour
        if (legacy || differs) {
          // Decided on the row as it is NOW: a video someone started posting since the
          // scan began is left alone. Only a change of status moves `updated` (an
          // upload run uses it to know the video is still its own).
          let changed = [];
          const after = await this.db.update('Videos', 'id', v.id, (cur) => {
            if (!OPEN.has(cur.status) && cur.status !== 'missing') return null;
            if (cur.status === 'missing') return { ...next, status: 'queued', updated: stamp };
            if (!textOk) {
              // text unknown this time: only the file facts are written; a changed FILE
              // still sends an approved video back (the text is compared as it was)
              const mergedFile = { ...cur, ...base };
              if (cur.status === 'approved' && cur.approved_sig) {
                changed = sigChanges(cur.approved_sig, mergedFile, chNow.get(cur.channel_id)).filter((k) => k === 'file' || k === 'where');
                if (changed.length) return { ...base, ...unapprove(sayChanges(changed), stamp) };
              }
              return { ...base };
            }
            const merged = { ...cur, ...base, ...text };
            if (cur.status === 'approved') {
              const ch = chNow.get(cur.channel_id);
              // an approval from before fingerprints: it covers the video as it is now
              if (!cur.approved_sig) return { ...base, ...text, approved_sig: JSON.stringify(sigOf(merged, ch)) };
              changed = sigChanges(cur.approved_sig, merged, ch);
              if (changed.length) return { ...base, ...text, ...unapprove(sayChanges(changed), stamp) };
            }
            return { ...base, ...text };
          });
          if (changed.length && after?.status === 'proposed') reset.push({ video: after, changes: changed, by: v.decided_by || '' });
        }
      }
    }
    if (added.length) {
      // Look once more right before writing: a folder that got a row in the meantime is not added again.
      const now = new Set((await this.db.all('Videos', { fresh: true })).map((v) => v.folder_id));
      const fresh = added.filter((v) => !now.has(v.folder_id));
      added.length = 0; added.push(...fresh);
      if (added.length) await this.db.insert('Videos', added);
    }
    // a channel setting changed by hand in the Sheet since the OK (platforms, accounts, "Made
    // for kids"): asked again at this hourly check, not only when the upload starts
    const recheckErrors = [];
    for (const ch of [...chNow.values()].filter((c) => !gone.has(c.id))) {
      const got = await this.recheckApprovals(ch.id, { ch, errors: recheckErrors }).catch(() => []);
      reset.push(...got.map((x) => ({ ...x, where: 'in the Sheet' })));
    }
    // "Made for kids" switched by hand in the Sheet: one plain log row each (the web logs its own)
    const kidsSwitched = await this.noteKids([...chNow.values()].filter((c) => !gone.has(c.id))).catch(() => []);
    let missing = 0;
    for (const v of have.values()) {
      if (gone.has(v.channel_id)) continue; // its folder was skipped on purpose, not lost
      if (!seen.has(v.folder_id) && OPEN.has(v.status)) {
        const r = await this.db.update('Videos', 'id', v.id, (cur) => (OPEN.has(cur.status) ? { status: 'missing', updated: stamp } : null));
        if (r?.status === 'missing') missing++;
      }
    }
    return { channels: channels.filter((c) => !gone.has(c.id)).length, newChannels: newCh.map((c) => c.name), added: added.length, missing, reset, kidsSwitched, recheckErrors };
  }

  /**
   * Which channels' "Made for kids" setting is different from the last time it was seen
   * (Kv `kids_seen`), and remember it. A change made on the web is remembered there at once
   * (`seenKids`), so only hand edits in the Sheet come back here. Returns [{ channel, on }].
   */
  async noteKids(channels) {
    const seen = await this.db.kvGet(KIDS_SEEN, {}).catch(() => ({})) || {};
    const switched = channels.filter((c) => (seen[c.id] || 'no') !== (c.isForKids ? 'yes' : 'no'));
    if (switched.length) await this.seenKids(switched);
    return switched.map((c) => ({ channel: c, on: !!c.isForKids }));
  }
  async seenKids(channels) {
    await this.db.kvUpdate(KIDS_SEEN, (cur) => ({ ...(cur || {}), ...Object.fromEntries(channels.map((c) => [c.id, c.isForKids ? 'yes' : 'no'])) }), {});
  }

  /**
   * Approved videos of a channel whose platforms or accounts changed since the OK go back
   * to waiting for approval. Returns [{ video, changes, by }] for the log.
   */
  async recheckApprovals(channelId, { ch: given = null, errors = [] } = {}) {
    const ch = given || await this.channel(channelId);
    const out = [];
    for (const v of (await this.videos()).filter((x) => x.channel_id === channelId && x.status === 'approved' && x.approved_sig)) {
      // judged first on the copy in hand: a write (which reads the whole tab) only when
      // something changed; the row as it is now decides again inside change()
      if (!sigChanges(v.approved_sig, v, ch).length) continue;
      let changed = [];
      try {
        const r = await this.change(v.id, (cur) => {
          if (cur.status !== 'approved' || !cur.approved_sig) return null;
          changed = sigChanges(cur.approved_sig, cur, ch);
          return changed.length ? unapprove(sayChanges(changed), this.stamp()) : null;
        });
        if (r.ok && !r.same && changed.length) out.push({ video: r.video, changes: changed, by: v.decided_by || '' });
      } catch (err) {
        // the resets already made are still returned (and logged); this one is tried again next hour
        errors.push({ video: v, error: String(err?.message || err) });
      }
    }
    return out;
  }

  // ---- the daily plan --------------------------------------------------------
  /**
   * Morning: yesterday's unanswered proposals go back to the queue, then each active
   * channel gets its next episode(s) for today (up to PER_CHANNEL_PER_DAY, counting
   * ones already planned or posted today). Returns today's videos to review.
   */
  async planToday() {
    const { day } = this.clock();
    const stamp = this.stamp();
    let skipped = 0;
    const gone = await this.removedIds();
    for (const v of await this.videos()) {
      if (gone.has(v.channel_id)) continue; // a removed channel: nothing of it is planned or moved
      // Each change is decided on the row as it is NOW, so a tap a moment ago is not undone.
      if (v.status === 'proposed' && v.plan_date < day) {
        const r = await this.db.update('Videos', 'id', v.id, (cur) => (cur.status === 'proposed' && cur.plan_date < day ? { status: 'queued', plan_date: '', plan_time: '', note: 'skipped: not approved', updated: stamp } : null));
        if (r?.status === 'queued') skipped++;
      }
      if (v.status === 'approved' && v.plan_date < day) {
        // approved for a day that has passed without uploading (bot was down): post today
        await this.db.update('Videos', 'id', v.id, (cur) => (cur.status === 'approved' && cur.plan_date < day ? { plan_date: day, updated: stamp } : null));
      }
    }
    const videos = await this.videos();
    const per = Math.max(1, this.cfg.schedule.perChannelPerDay || 1);
    for (const ch of (await this.liveChannels()).filter((c) => c.isActive)) {
      const mine = videos.filter((v) => v.channel_id === ch.id);
      const taken = mine.filter((v) => v.plan_date === day && v.status !== 'rejected' && v.status !== 'queued').length;
      const next = mine.filter((v) => v.status === 'queued').slice(0, Math.max(0, per - taken));
      for (const v of next) {
        await this.db.update('Videos', 'id', v.id, (cur) => (cur.status === 'queued' ? { status: 'proposed', plan_date: day, plan_time: ch.time, proposed_at: stamp, note: '', updated: stamp } : null));
      }
    }
    return { skipped, today: await this.today() };
  }

  /** Everything planned for today (any status), in channel order. A removed channel's videos are left out. */
  async today() {
    const { day } = this.clock();
    const gone = await this.removedIds();
    return (await this.videos()).filter((v) => v.plan_date === day && v.status !== 'queued' && !gone.has(v.channel_id));
  }

  // ---- decisions (buttons) ---------------------------------------------------
  /**
   * Change one video; `fn(cur)` returns a patch, null (nothing to change) or a
   * string (why not). `fn` sees the row as it is in the Sheet NOW (read fresh, under
   * the tab's lock), never a copy from a few seconds ago. `fn` must not read or
   * write the Videos tab itself.
   */
  change(id, fn) {
    return withLock(this.locks, 'video:' + id, async () => {
      if (!(await this.video(id))) return { ok: false, why: 'gone' };
      let out = null;
      const next = await this.db.update('Videos', 'id', id, async (cur) => {
        const patch = await fn(cur);
        if (typeof patch === 'string') { out = { ok: false, why: patch, video: cur }; return null; }
        if (!patch) { out = { ok: true, video: cur, same: true }; return null; }
        out = { ok: true, before: cur };
        return { updated: this.stamp(), ...patch };
      });
      if (!next) return { ok: false, why: 'gone' };
      return out.ok && !out.same ? { ...out, video: next } : out;
    });
  }

  /**
   * `seen`: the version the person was shown (states.viewSig, carried by the button). When
   * the video changed since (a scan rewrote the caption, a new file...), nothing is approved:
   * { ok: false, why: 'changed', changes, video } so the person is shown the new version.
   * `seen` null: a button without one (a card or page from before this check): nothing is
   * approved either, { why: 'old card' }, and the person is shown the video as it is now.
   * `seen` left out: code that approves on purpose (scripts, tests), no check.
   */
  async approve(id, by, { seen } = {}) {
    const { day, time } = this.clock();
    const v0 = await this.video(id);
    const ch = v0 ? await this.channel(v0.channel_id) : null;
    // The approval must know the file's content, or a file replaced in Drive under the same
    // id would never count as a change: ask Drive when the row does not know it yet.
    let facts = {};
    if (v0 && !v0.md5 && v0.video_file_id && this.drive?.meta && ['proposed', 'queued'].includes(v0.status)) {
      const meta = await this.drive.meta(v0.video_file_id).catch(() => null);
      if (meta?.md5Checksum) facts.md5 = String(meta.md5Checksum);
      if (meta?.modifiedTime && !v0.modified) facts.modified = String(meta.modifiedTime);
    }
    let changes = [];
    const r = await this.change(id, (v) => {
      if (v.status === 'approved') return null;
      if (!['proposed', 'queued'].includes(v.status)) return v.status;
      if (seen === null) return 'old card';
      if (seen !== undefined && ch?.id === v.channel_id) {
        changes = viewChanges(seen, v, ch);
        if (changes.length) return 'changed';
      }
      const fill = Object.fromEntries(Object.entries(facts).filter(([k]) => !v[k]));
      v = { ...v, ...fill };
      const plan_date = isDayKey(v.plan_date) && v.plan_date >= day ? v.plan_date : day;
      const planned = isTime(v.plan_time) ? v.plan_time : this.cfg.schedule.uploadTime;
      let plan_time = planned;
      let note = '';
      if (plan_date === day && plan_time < time) { // the planned time has passed: the next hourly check
        const h = Number(time.slice(0, 2)) + 1;
        // After 23:00 the next check is midnight: the day stays today (23:59) so tomorrow's
        // own video still gets planned; due() picks it up at 00:00 (plan_date < day).
        plan_time = h >= 24 ? '23:59' : `${String(h).padStart(2, '0')}:00`;
        note = `Goes out at ${h >= 24 ? 'the midnight check' : plan_time} because ${planned} had passed when it was approved.`;
      }
      // what this OK is for: if any of it changes before the upload, it needs a new OK
      const approved_sig = JSON.stringify(sigOf(v, ch?.id === v.channel_id ? ch : null));
      return { ...fill, status: 'approved', plan_date, plan_time, decided_by: by, decided_at: this.stamp(), note, approved_sig };
    });
    return !r.ok && r.why === 'changed' ? { ...r, changes } : r;
  }

  reject(id, by) {
    return this.change(id, (v) => {
      if (v.status === 'rejected') return null;
      if (!['proposed', 'approved', 'queued'].includes(v.status)) return v.status;
      return { status: 'rejected', decided_by: by, decided_at: this.stamp() };
    });
  }

  /** Undo a reject: back to today's card (proposed), or to the queue if it was never planned. */
  undo(id, by) {
    const { day } = this.clock();
    return this.change(id, (v) => {
      if (!['rejected', 'approved'].includes(v.status)) return v.status;
      const late = String(v.note || '').startsWith('Goes out ') ? { note: '' } : {}; // the approval's "goes out at" note no longer holds
      if (v.plan_date && v.plan_date >= day) return { status: 'proposed', decided_by: by, decided_at: this.stamp(), ...late };
      return { status: 'queued', plan_date: '', plan_time: '', decided_by: by, decided_at: this.stamp(), ...late };
    });
  }

  setTime(id, date, time) {
    const { day, time: nowTime } = this.clock();
    return this.change(id, (v) => {
      if (!['proposed', 'approved'].includes(v.status)) return v.status;
      if (!isDayKey(date) || !isTime(time)) return 'bad time';
      if (date < day || (date === day && time < nowTime)) return 'past';
      return { plan_date: date, plan_time: time, ...(String(v.note || '').startsWith('Goes out ') ? { note: '' } : {}) };
    });
  }

  /** Swap a planned video for `otherId` (a queued episode of the same channel), keeping date and time. */
  async swap(id, otherId, by) {
    const cur = await this.video(id);
    const other = await this.video(otherId);
    if (!cur || !other) return { ok: false, why: 'gone' };
    if (!['proposed', 'approved'].includes(cur.status)) return { ok: false, why: cur.status, video: cur };
    if (other.status !== 'queued' || other.channel_id !== cur.channel_id) return { ok: false, why: 'taken', video: other };
    // The newcomer is taken first, and only while it is still queued; then the old
    // one goes back, only if it is still planned (nothing started posting it meanwhile).
    const took = await this.change(other.id, (o) => (o.status === 'queued' ? { status: 'proposed', plan_date: cur.plan_date, plan_time: cur.plan_time, proposed_at: this.stamp(), note: '' } : 'taken'));
    if (!took.ok) return took;
    const back = await this.change(cur.id, (c) => (['proposed', 'approved'].includes(c.status) ? { status: 'queued', plan_date: '', plan_time: '', note: `swapped by ${by}` } : c.status));
    if (!back.ok) {
      await this.change(other.id, (o) => (o.status === 'proposed' ? { status: 'queued', plan_date: '', plan_time: '', note: '' } : null));
      return back;
    }
    return { ok: true, video: took.video, before: cur };
  }

  /** Approved videos whose time has come (date+time <= now). Never of a channel on hold or removed. */
  async due() {
    const { day, time } = this.clock();
    const held = new Set((await this.channels()).filter((c) => c.isHeld || c.isRemoved).map((c) => c.id));
    return (await this.videos()).filter((v) => v.status === 'approved' && !held.has(v.channel_id) && (v.plan_date < day || (v.plan_date === day && v.plan_time <= time)));
  }

  /**
   * Take a video for uploading (only one worker wins). Inside one running copy of
   * the bot the lock in change() decides. In the rare moment two copies run at once
   * (a new revision starting while the old one finishes), both could write
   * 'uploading': so we wait a moment, read the row again, and only the copy whose
   * own time stamp is still there goes on.
   */
  async claim(id, { stamp = this.uniqueStamp() } = {}) {
    // `stamp` is fixed by the caller, so a claim tried again after a lost answer
    // recognises its own earlier write instead of finding the video "uploading".
    // An approval whose video (or where it goes) changed since is not used: the video
    // goes back to waiting for approval instead.
    const v0 = await this.video(id);
    const ch = v0 ? await this.channel(v0.channel_id) : null;
    // a removed channel's video is never taken for uploading (Post now, Retry, a run)
    if (ch?.isRemoved) return { ok: false, why: 'removed', video: v0 };
    let changed = [];
    const r = await this.change(id, (v) => {
      if (v.status === 'uploading' && v.updated === stamp) return null; // our own claim already landed
      if (!['approved', 'partial', 'failed'].includes(v.status)) return v.status;
      // also for Retry / Post again / Post anyway / Send for real (partial, failed): what goes
      // out to the platforms left is always the version that was approved
      // (a Retry may follow the channel's platforms as they are now: only the content counts then)
      // A video already partly sent keeps its status and rows: only its FILE can differ from
      // the approval then (the row's text is the approved text: the scan leaves it alone), and
      // a new file waits for "Approve the new file".
      if (v.approved_sig && ch?.id === v.channel_id) {
        changed = sigChanges(v.approved_sig, v, ch).filter((k) => v.status === 'approved' || k === 'file');
        if (changed.length) return v.status === 'approved' ? unapprove(sayChanges(changed), this.stamp()) : { note: fileChangedNote() };
      }
      changed = [];
      this.claimedFrom.set(stamp, v.status); // what to give back if no answer ever comes
      return { status: 'uploading', updated: stamp };
    });
    if (!r.ok) return r;
    if (changed.length) return { ok: false, why: 'changed', changes: changed, video: r.video };
    if (r.same && r.video?.updated !== stamp) return { ok: false, why: r.video?.status || 'uploading', video: r.video };
    const pause = this.cfg.claimPauseMs ?? 0;
    if (pause > 0) {
      await new Promise((done) => setTimeout(done, pause));
      const again = (await this.db.all('Videos', { fresh: true })).find((v) => v.id === id);
      if (!again || again.status !== 'uploading' || again.updated !== r.video.updated) return { ok: false, why: 'uploading', video: again || r.video };
    }
    return r;
  }

  /** Does the run that claimed `v` still hold it? (read from the Sheet now, not from memory) */
  async holds(v) {
    const cur = (await this.db.all('Videos', { fresh: true })).find((x) => x.id === v.id);
    return !!cur && cur.status === 'uploading' && cur.updated === v.updated;
  }

  /**
   * The run that holds `v` is done: write the video's result. Returns null when the
   * run no longer holds it (nothing is written). `patch.updated` must be set by the
   * caller and kept the same on every try: if an earlier try was saved although its
   * answer got lost, the row already carries this very result and that counts as done.
   */
  async release(v, patch) {
    const r = await this.change(v.id, (cur) => {
      if (cur.status === 'uploading' && cur.updated === v.updated) return patch;
      if (patch.updated && cur.updated === patch.updated && cur.status === patch.status) return null; // our own result is already there
      return 'taken over';
    });
    return r.ok ? r.video : null;
  }

  /**
   * Every hourly check: a video marked "not posted" or "posted on some platforms only"
   * whose upload rows now show more platforms posted (a late result written down, a
   * person's "It is there" that raced a run) is moved up to what the rows say. Only
   * ever up (failed -> partial -> posted), never while uploading. Every platform the
   * video has an upload row for counts, as well as the channel's platforms now: switching
   * a platform off never turns an old "posted on some platforms only" into "posted".
   * Returns the videos moved, as { video, from, to }, also when a Sheet error stopped it
   * part-way (the rest waits for the next hourly check).
   */
  async reconcile() {
    const rank = { failed: 0, partial: 1, posted: 2 };
    const vids = (await this.videos()).filter((v) => v.status === 'partial' || v.status === 'failed');
    if (!vids.length) return [];
    const [chs, ups] = await Promise.all([this.channels(), this.uploads(null, { fresh: true })]);
    const moved = [];
    for (const v of vids) {
      const mine = ups.filter((u) => u.video_id === v.id);
      const wanted = countedPlatforms(chs.find((c) => c.id === v.channel_id)?.platformList, mine);
      const status = statusFrom(wanted, mine);
      if (rank[status] <= rank[v.status]) continue;
      let r;
      try {
        r = await this.change(v.id, (cur) => (cur.status === v.status ? { status } : null));
      } catch {
        // The Sheet said no (or its answer got lost after the write landed): what was
        // moved so far is still reported and logged, this one too if it did land.
        const now = (await this.db.all('Videos', { fresh: true }).catch(() => [])).find((x) => x.id === v.id);
        if (now?.status === status) moved.push({ video: now, from: v.status, to: status });
        break;
      }
      if (r.ok && !r.same) moved.push({ video: r.video, from: v.status, to: status });
    }
    return moved;
  }

  /**
   * Work out a video's status again from its upload rows (after a person confirmed a
   * post by hand). Never while it is uploading: that run writes the status itself.
   * Returns { ok, video } or { ok: false, why }.
   */
  async settle(id) {
    const v = await this.video(id);
    if (!v) return { ok: false, why: 'gone' };
    const ch = await this.channel(v.channel_id);
    const rows = await this.uploads(id, { fresh: true });
    const status = statusFrom(countedPlatforms(ch?.platformList, rows), rows);
    return this.change(id, (cur) => (cur.status === 'uploading' ? 'uploading' : cur.status === status ? null : { status }));
  }

  // ---- channel settings ------------------------------------------------------
  async updateChannel(id, patch) {
    const next = { ...patch };
    if ('color' in next) {
      next.color = normalizeColor(next.color);
      if (!next.color) delete next.color; // not a colour: keep the old one
    }
    return this.db.update('Channels', 'id', id, { ...next, updated: this.stamp() });
  }
  /**
   * Mark a channel removed (when and who) and pause its planning, decided on the row as it is
   * NOW: a channel already removed is left as it is. Returns { ok, channel } or { ok: false, why }.
   */
  async markRemoved(id, by) {
    let why = 'gone';
    const row = await this.db.update('Channels', 'id', id, (c) => {
      if (isRemoved(c)) { why = 'removed'; return null; }
      why = '';
      return { removed_at: this.stamp(), removed_by: by, active: 'no', updated: this.stamp() };
    });
    return row && !why ? { ok: true, channel: row } : { ok: false, why: row ? why : 'gone' };
  }
  /** Bring a removed channel back: its removal mark is cleared; it stays paused and not connected. */
  async unmarkRemoved(id) {
    let why = 'gone';
    const row = await this.db.update('Channels', 'id', id, (c) => {
      if (!isRemoved(c)) { why = 'not removed'; return null; }
      why = '';
      return { removed_at: '', removed_by: '', active: 'no', updated: this.stamp() };
    });
    return row && !why ? { ok: true, channel: row } : { ok: false, why: row ? why : 'gone' };
  }
  /**
   * A removed channel's planned videos (waiting for approval or approved, not uploading) go
   * back to the queue, with no plan and no approval, and the note "Channel removed". Each
   * decided on the row as it is now. Returns how many moved (no log row per video).
   */
  async requeueChannel(channelId) {
    let n = 0;
    for (const v of (await this.videos()).filter((x) => x.channel_id === channelId && ['proposed', 'approved'].includes(x.status))) {
      const r = await this.change(v.id, (cur) => (['proposed', 'approved'].includes(cur.status) && cur.channel_id === channelId
        ? { status: 'queued', plan_date: '', plan_time: '', approved_sig: '', decided_by: '', decided_at: '', note: REMOVED_NOTE } : null)).catch(() => null);
      if (r?.ok && !r.same) n++;
    }
    return n;
  }
  async togglePlatform(id, platform) {
    if (!PLATFORMS.includes(platform)) return null;
    return this.db.update('Channels', 'id', id, (c) => {
      const set = new Set(platformsOf(c));
      if (set.has(platform)) set.delete(platform); else set.add(platform);
      return { platforms: PLATFORMS.filter((p) => set.has(p)).join(', '), updated: this.stamp() };
    });
  }

  /**
   * One last look at Drive before the first upload of an approval: the video file and its
   * post text as they are NOW. Returns what changed since the OK ([] when nothing did, or
   * when Drive could not say: the upload then uses the approved version in the Sheet).
   */
  async freshLook(v, ch, { content = false } = {}) {
    if (!this.drive?.meta || !v.approved_sig) return [];
    const meta = await this.drive.meta(v.video_file_id);
    if (meta?.trashed) return ['file'];
    const now = { ...v, md5: meta?.md5Checksum || v.md5, modified: meta?.modifiedTime || v.modified };
    if (v.text_file_id) {
      const tm = await this.drive.meta(v.text_file_id).catch(() => null);
      // text that cannot be read right now is compared as the last scan saw it; the file still counts
      const txt = tm ? await this.drive.readText({ id: v.text_file_id, mimeType: tm.mimeType }).then(String, () => null) : null;
      if (txt !== null) {
        const post = parsePost(txt);
        Object.assign(now, { title: post.title || v.episode, caption: post.caption, hashtags: post.hashtags, ai: post.ai });
      }
    }
    // `content`: a video already (partly) sent: only its FILE counts. What is sent from its
    // row is the approved text (the scan does not rewrite it), and a Retry follows the
    // channel's platforms as they are now.
    return sigChanges(v.approved_sig, now, ch).filter((k) => !content || k === 'file');
  }

  /**
   * "Approve the new file": a video already (partly) sent whose file in Drive was replaced
   * after the OK. The new file (as Drive has it now) becomes the approved one; its text and
   * status stay; "Post anyway" given for the old file no longer counts. Nothing is sent here.
   */
  async approveFile(id, by) {
    const v0 = await this.video(id);
    if (!v0) return { ok: false, why: 'gone' };
    const ch = await this.channel(v0.channel_id);
    const meta = await this.drive.meta(v0.video_file_id);
    if (meta?.trashed) return { ok: false, why: 'file gone', video: v0 };
    return this.change(id, (cur) => {
      if (!['partial', 'failed', 'posted'].includes(cur.status) || !cur.approved_sig) return cur.status;
      if (!isFileChanged(cur)) return 'not changed';
      const now = { ...cur, md5: String(meta?.md5Checksum || ''), modified: String(meta?.modifiedTime || cur.modified || '') };
      const old = (() => { try { return JSON.parse(cur.approved_sig); } catch { return {}; } })();
      const sig = { ...old, file: sigOf(now, ch).file, content: sigOf(now, ch).content };
      return { md5: now.md5, modified: now.modified, approved_sig: JSON.stringify(sig), decided_by: by, decided_at: this.stamp(), note: '', ...('dup_ok' in cur ? { dup_ok: '' } : {}) };
    });
  }

  /**
   * "Use the new post text": a video already (partly) sent whose post text in Drive changed
   * after the OK (the hourly scan never rewrites the text of such a video, so a Retry sends
   * the approved text). The text as Drive has it NOW becomes the approved text: title,
   * caption, hashtags and AI label on the row and in approved_sig. Platforms that already
   * have the video keep what they have; nothing is sent here. Only for "partial" / "failed".
   */
  async approveText(id, by) {
    const v0 = await this.video(id);
    if (!v0) return { ok: false, why: 'gone' };
    // the text file is looked for again in the episode's folder (the scan does not follow a
    // partly sent video): a caption file added, renamed or replaced after the OK is found too
    let file;
    try {
      file = v0.folder_id ? pickText(await this.drive.children(v0.folder_id)) : null;
    } catch (err) {
      if (err?.status === 404 || err?.code === 404 || err?.response?.status === 404) return { ok: false, why: 'folder gone', video: v0 };
      throw err;
    }
    if (!file) return { ok: false, why: 'no text', video: v0 };
    const post = parsePost(String(await this.drive.readText({ id: file.id, mimeType: file.mimeType })));
    const text = { title: post.title || v0.episode, caption: post.caption, hashtags: post.hashtags, ai: post.ai };
    const ch = await this.channel(v0.channel_id);
    return this.change(id, (cur) => {
      if (!['partial', 'failed'].includes(cur.status)) return cur.status;
      if (Object.keys(text).every((k) => String(cur[k] ?? '') === String(text[k]))) return 'not changed';
      const old = (() => { try { return JSON.parse(cur.approved_sig || '{}') || {}; } catch { return {}; } })();
      const s = sigOf({ ...cur, ...text }, ch);
      const sig = { ...old, title: s.title, caption: s.caption, hashtags: s.hashtags, ai: s.ai };
      return { ...text, text_file_id: file.id, ...(cur.approved_sig ? { approved_sig: JSON.stringify(sig) } : {}), decided_by: by, decided_at: this.stamp() };
    });
  }

  /**
   * Drive's md5 of a file ('' when Drive has none, or the file is gone for good). Kept in
   * memory for 10 minutes, the "none" answers too (a file can be replaced in Drive). Other
   * Drive errors throw (and are not kept).
   */
  async md5OfFile(fileId) {
    this.md5s ||= new Map();
    const hit = this.md5s.get(fileId);
    if (hit && this.now().getTime() - hit.at < 10 * 60_000) return hit.md5;
    let md5 = '';
    try {
      md5 = String((await this.drive.meta(fileId))?.md5Checksum || '');
    } catch (err) {
      if (!(err?.status === 404 || err?.code === 404 || err?.response?.status === 404)) throw err;
    }
    this.md5s.set(fileId, { md5, at: this.now().getTime() });
    return md5;
  }

  /**
   * Was this very file (same Drive md5) already sent to platform `p` for ANOTHER video,
   * in any channel? Returns { upload, video } for the earliest such post, or null.
   */
  async duplicateOf(v, p) {
    // the file's md5 as Drive gives it now when the row has none yet (a Drive error throws:
    // then nothing is sent and Retry is safe)
    const md5 = String(v?.md5 || '') || (v?.video_file_id ? await this.md5OfFile(v.video_file_id) : '');
    if (!md5) return null;
    const [vids, ups] = await Promise.all([this.db.all('Videos', { fresh: true }), this.uploads(null, { fresh: true })]);
    const md5Of = new Map(vids.filter((x) => x.id).map((x) => [x.id, x.md5 || '']));
    const sent = ups.filter((u) => u.platform === p && u.video_id !== v.id && isSent(u));
    // Rows from before md5 was written down (the scan fills it in over a few hours): ask
    // Drive about those files now, so a copy of an old post is never missed meanwhile.
    // Asked 8 at a time; what Drive tells is written back to the video's row (a few per
    // call), so after the first days no one has to be asked again.
    const ask = [...new Set(sent.filter((u) => !u.md5 && !md5Of.get(u.video_id)).map((u) => u.video_id))]
      .map((id) => vids.find((x) => x.id === id)).filter((x) => x?.video_file_id);
    const learned = [];
    for (let i = 0; i < ask.length; i += 8) {
      const part = ask.slice(i, i + 8);
      const got = await Promise.all(part.map((x) => this.md5OfFile(x.video_file_id)));
      part.forEach((x, j) => { md5Of.set(x.id, got[j]); if (got[j]) learned.push([x.id, x.video_file_id, got[j]]); });
    }
    // Each write reads the whole tab: at most 10 an hour in all (not per platform or per video),
    // on top of the scan's own capped backfill, so the first days stay inside the Sheets quota.
    const hour = Math.floor(this.now().getTime() / 3_600_000);
    if (this.md5Writes?.hour !== hour) this.md5Writes = { hour, n: 0 };
    for (const [id, fileId, m] of learned) {
      if (this.md5Writes.n >= 10) break;
      this.md5Writes.n += 1;
      // only a fact, only while the row still has no md5 and the same file
      await this.db.update('Videos', 'id', id, (cur) => (!cur.md5 && cur.video_file_id === fileId ? { md5: m } : null)).catch(() => {});
    }
    const hits = sent.filter((u) => (u.md5 ? u.md5 === md5 : md5Of.get(u.video_id) === md5));
    if (!hits.length) return null;
    hits.sort((a, b) => String(a.finished || a.started).localeCompare(String(b.finished || b.started)));
    return { upload: hits[0], video: vids.find((x) => x.id === hits[0].video_id) || null };
  }

  /**
   * A person published a draft (TikTok inbox) in the app: its row says who and when, and
   * the public link if they pasted one. Only for a draft. Returns { ok, row } or { ok: false, why }.
   */
  async markPublic(id, platform, by, url = '') {
    let why = 'none';
    const row = await this.db.updateWhere('Uploads', (u) => u.video_id === id && u.platform === platform, (cur) => {
      if (cur.status !== 'posted') { why = cur.status; return null; }
      if (!isDraft(cur)) { why = cur.published_at ? 'already' : 'not a draft'; return null; }
      why = '';
      return { published_at: this.stamp(), published_by: by, ...(url ? { url } : {}) };
    });
    if (!row) return { ok: false, why: 'none' };
    return why ? { ok: false, why, row } : { ok: true, row };
  }

  // ---- upload results --------------------------------------------------------
  /**
   * A person says the video IS on the platform: mark that very try (`u`, as they were
   * shown it) posted, only while its row still says so. Returns false when the row has
   * moved on (a new try started, or it was settled) and nothing was written.
   */
  async confirmTry(u, by) {
    let ok = false;
    await this.db.updateWhere('Uploads', (x) => x.video_id === u.video_id && x.platform === u.platform, (cur) => {
      if (cur.started !== String(u.started || '') || !['sending', 'unconfirmed'].includes(cur.status)) return null;
      ok = true;
      // What the person found is what TikTok makes of an upload: in inbox mode a draft to
      // finish in the app, in direct mode before the audit a private post. Never "public".
      const tk = this.cfg?.platforms?.tiktok || {};
      // TikTok direct before the audit can only post privately; a person's "it is there" does
      // not say more, so it is taken as private (one "It's public now" tap if it is public).
      // YouTube: what the bot asked for (YOUTUBE_PRIVACY), so a private upload stays private.
      const yt = this.cfg?.platforms?.youtube || {};
      const privacy = cur.platform === 'tiktok' ? (tk.mode === 'direct' ? 'SELF_ONLY' : 'draft')
        : cur.platform === 'youtube' && yt.privacy && yt.privacy !== 'public' ? String(yt.privacy) : '';
      return { status: 'posted', error: `confirmed by ${by}`, finished: this.stamp(), privacy };
    });
    return ok;
  }

  /**
   * Write a result that could not be written at the time, but only over the row of
   * that very try (same `started`) and only while it still says "sending" or
   * "unconfirmed": a newer try, or a person's "It is there", always wins. Decided on
   * the row as it is now, under the tab's lock. Returns true when it was written.
   */
  async recordKept(row, { orAdd = false } = {}) {
    const same = (u) => u.video_id === row.video_id && u.platform === row.platform && u.started === String(row.started || '') && ['sending', 'unconfirmed'].includes(u.status);
    if (await this.db.updateWhere('Uploads', same, row)) return true;
    if (row.status === 'posted' && (row.url || row.remote_id)) {
      // A person already said "It is there" for this very try: their answer stays, but
      // the link the platform gave is still worth keeping on the row.
      const confirmed = (u) => u.video_id === row.video_id && u.platform === row.platform && u.started === String(row.started || '') && u.status === 'posted' && !u.url && !u.remote_id;
      // the platform's own word on privacy is more exact than the person's guess
      await this.db.updateWhere('Uploads', confirmed, { url: row.url || '', remote_id: row.remote_id || '', ...(row.privacy && row.privacy !== 'practice' ? { privacy: row.privacy } : {}) });
    }
    if (!orAdd) return false;
    // the platform has no row at all yet (its first "sending" write never landed): add one
    const any = (await this.uploads(row.video_id, { fresh: true })).some((u) => u.platform === row.platform);
    if (any) return false;
    await this.db.insert('Uploads', row);
    return true;
  }

  /**
   * Write a result for which nothing was sent (skipped, dry run), only over the row as
   * the caller read it (`prev`: same try, and not marked posted since): a person's "It
   * is there" or a newer try that landed meanwhile stays. With no `prev`, a row is added
   * only if none appeared meanwhile. Returns true when it was written.
   */
  async recordOver(row, prev) {
    if (!prev) {
      if ((await this.uploads(row.video_id, { fresh: true })).some((u) => u.platform === row.platform)) return false;
      await this.db.insert('Uploads', row);
      return true;
    }
    // a practice result may be written over again (nothing was really sent then)
    const still = (u) => u.video_id === row.video_id && u.platform === row.platform && u.started === String(prev.started || '') && (u.status !== 'posted' || isPractice(u));
    return !!(await this.db.updateWhere('Uploads', still, row));
  }

  /**
   * Start a new try on a platform: its row says "sending" from now on. Only if the row
   * is still what the caller saw (`prev`: same try, same status), so a person's answer
   * or another try that landed a moment ago is never overwritten; then false is
   * returned and the caller looks again. A try whose own write already landed (its
   * answer got lost) counts as started.
   */
  async startTry(row, prev) {
    if (!prev) { await this.recordUpload(row); return true; }
    let ok = false;
    await this.db.updateWhere('Uploads', (u) => u.video_id === row.video_id && u.platform === row.platform, (cur) => {
      if (cur.started === String(row.started) && cur.status === 'sending') { ok = true; return null; } // ours already
      if (cur.started !== String(prev.started || '') || cur.status !== prev.status) return null; // moved on
      ok = true;
      return row;
    });
    return ok;
  }

  /** Write the fields of `row` into the platform's row as it is NOW (only the cells that change), or add the row. */
  async recordUpload(row) {
    const hit = await this.db.updateWhere('Uploads', (u) => u.video_id === row.video_id && u.platform === row.platform, row);
    return hit || this.db.insert('Uploads', row);
  }
}
