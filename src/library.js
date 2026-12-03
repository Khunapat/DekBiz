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

import { randomBytes } from 'node:crypto';
import { scanLibrary, parsePost } from './drive.js';
import { zonedClock, isDayKey, isTime, todayKey } from './dates.js';
import { withLock } from './lock.js';
import { assignColors, normalizeColor, nextColor } from './colors.js';

export const PLATFORMS = ['youtube', 'tiktok', 'instagram', 'facebook'];
export const PLATFORM_NAME = { youtube: 'YouTube', tiktok: 'TikTok', instagram: 'Instagram', facebook: 'Facebook' };
export const DONE = new Set(['posted', 'partial', 'failed']);
const OPEN = new Set(['queued', 'proposed', 'approved']);

export const newId = () => randomBytes(6).toString('base64url').replace(/[-_]/g, 'x').toLowerCase();
export const platformsOf = (ch) => String(ch?.platforms || '').toLowerCase().split(/[\s,]+/).filter((p) => PLATFORMS.includes(p));
export const isActive = (ch) => !/^(no|false|0|off|paused)$/i.test(String(ch?.active || '').trim());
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

  // ---- reading ---------------------------------------------------------------
  async channels() {
    const rows = firstOf((await this.db.all('Channels')).filter((c) => c.id), 'id');
    // A channel with no colour in the Sheet yet still shows one (the next free palette
    // colour, in Sheet order); ensureColors() writes it down so it never changes.
    const colors = assignColors(rows);
    return rows.map((c) => ({
      ...c, platformList: platformsOf(c), isActive: isActive(c), time: isTime(c.time) ? c.time : this.cfg.schedule.uploadTime,
      color: colors.get(c.id),
    })).sort((a, b) => natural(a.name, b.name));
  }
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
  async channel(id) { return (await this.channels()).find((c) => c.id === id) || null; }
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
      const had = haveCh.get(c.id);
      if (had && had.name !== c.name) await this.db.update('Channels', 'id', c.id, { name: c.name, updated: stamp }); // renamed in Drive
    }

    const have = new Map();
    for (const v of await this.db.all('Videos', { fresh: true })) if (!have.has(v.folder_id)) have.set(v.folder_id, v);
    const seen = new Set();
    const added = [];
    for (const e of episodes) {
      seen.add(e.folderId);
      const v = have.get(e.folderId);
      const base = {
        video_file_id: e.video.id, thumb_file_id: e.thumb?.id || '', text_file_id: e.text?.id || '',
        channel_id: e.channelId, channel: e.channel, series: e.series, episode: e.episode, sort: e.sort,
        file_name: e.video.name, size: String(e.video.size || ''),
      };
      if (v && !OPEN.has(v.status) && v.status !== 'missing') continue; // posted / rejected: leave as is
      const post = e.text ? parsePost(await this.drive.readText(e.text).catch(() => '')) : parsePost('');
      const text = { title: post.title || e.episode, caption: post.caption, hashtags: post.hashtags, ai: post.ai };
      if (!v) {
        added.push({ id: newId(), folder_id: e.folderId, ...base, ...text, status: 'queued', found_at: stamp, updated: stamp });
      } else {
        const next = { ...base, ...text, ...(v.status === 'missing' ? { status: 'queued' } : {}) };
        if (Object.entries(next).some(([k, val]) => String(v[k] ?? '') !== String(val))) {
          // Decided on the row as it is NOW: a video someone started posting since the
          // scan began is left alone. Only a change of status moves `updated` (an
          // upload run uses it to know the video is still its own).
          await this.db.update('Videos', 'id', v.id, (cur) => {
            if (!OPEN.has(cur.status) && cur.status !== 'missing') return null;
            return cur.status === 'missing' ? { ...next, status: 'queued', updated: stamp } : { ...base, ...text };
          });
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
    let missing = 0;
    for (const v of have.values()) {
      if (!seen.has(v.folder_id) && OPEN.has(v.status)) {
        const r = await this.db.update('Videos', 'id', v.id, (cur) => (OPEN.has(cur.status) ? { status: 'missing', updated: stamp } : null));
        if (r?.status === 'missing') missing++;
      }
    }
    return { channels: channels.length, newChannels: newCh.map((c) => c.name), added: added.length, missing };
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
    for (const v of await this.videos()) {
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
    for (const ch of (await this.channels()).filter((c) => c.isActive)) {
      const mine = videos.filter((v) => v.channel_id === ch.id);
      const taken = mine.filter((v) => v.plan_date === day && v.status !== 'rejected' && v.status !== 'queued').length;
      const next = mine.filter((v) => v.status === 'queued').slice(0, Math.max(0, per - taken));
      for (const v of next) {
        await this.db.update('Videos', 'id', v.id, (cur) => (cur.status === 'queued' ? { status: 'proposed', plan_date: day, plan_time: ch.time, proposed_at: stamp, note: '', updated: stamp } : null));
      }
    }
    return { skipped, today: await this.today() };
  }

  /** Everything planned for today (any status), in channel order. */
  async today() {
    const { day } = this.clock();
    return (await this.videos()).filter((v) => v.plan_date === day && v.status !== 'queued');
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

  approve(id, by) {
    const { day, time } = this.clock();
    return this.change(id, (v) => {
      if (v.status === 'approved') return null;
      if (!['proposed', 'queued'].includes(v.status)) return v.status;
      const plan_date = isDayKey(v.plan_date) && v.plan_date >= day ? v.plan_date : day;
      let plan_time = isTime(v.plan_time) ? v.plan_time : this.cfg.schedule.uploadTime;
      if (plan_date === day && plan_time < time) plan_time = nextHour(time); // the planned time has passed
      return { status: 'approved', plan_date, plan_time, decided_by: by, decided_at: this.stamp(), note: '' };
    });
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
      if (v.plan_date && v.plan_date >= day) return { status: 'proposed', decided_by: by, decided_at: this.stamp() };
      return { status: 'queued', plan_date: '', plan_time: '', decided_by: by, decided_at: this.stamp() };
    });
  }

  setTime(id, date, time) {
    const { day, time: nowTime } = this.clock();
    return this.change(id, (v) => {
      if (!['proposed', 'approved'].includes(v.status)) return v.status;
      if (!isDayKey(date) || !isTime(time)) return 'bad time';
      if (date < day || (date === day && time < nowTime)) return 'past';
      return { plan_date: date, plan_time: time };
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

  /** Approved videos whose time has come (date+time <= now). */
  async due() {
    const { day, time } = this.clock();
    return (await this.videos()).filter((v) => v.status === 'approved' && (v.plan_date < day || (v.plan_date === day && v.plan_time <= time)));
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
    const r = await this.change(id, (v) => {
      if (v.status === 'uploading' && v.updated === stamp) return null; // our own claim already landed
      if (!['approved', 'partial', 'failed'].includes(v.status)) return v.status;
      this.claimedFrom.set(stamp, v.status); // what to give back if no answer ever comes
      return { status: 'uploading', updated: stamp };
    });
    if (!r.ok) return r;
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
  async togglePlatform(id, platform) {
    if (!PLATFORMS.includes(platform)) return null;
    return this.db.update('Channels', 'id', id, (c) => {
      const set = new Set(platformsOf(c));
      if (set.has(platform)) set.delete(platform); else set.add(platform);
      return { platforms: PLATFORMS.filter((p) => set.has(p)).join(', '), updated: this.stamp() };
    });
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
      return { status: 'posted', error: `confirmed by ${by}`, finished: this.stamp() };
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
      await this.db.updateWhere('Uploads', confirmed, { url: row.url || '', remote_id: row.remote_id || '' });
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
    const still = (u) => u.video_id === row.video_id && u.platform === row.platform && u.started === String(prev.started || '') && u.status !== 'posted';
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

function nextHour(time) {
  const h = Number(time.slice(0, 2)) + 1;
  return h > 23 ? '23:59' : `${String(h).padStart(2, '0')}:00`;
}
