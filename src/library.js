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

export class Library {
  constructor({ db, drive, cfg, now = () => new Date(), wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
    Object.assign(this, { db, drive, cfg, now, wait });
    this.tz = cfg.timeZone;
    this.locks = new Map();
  }

  clock() { return zonedClock(this.tz, this.now()); }
  stamp() { return this.now().toISOString(); }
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
   * scans at the very same moment), only the first one counts everywhere: it is the
   * only one that can be planned, approved or posted.
   */
  async videos() {
    return firstOf((await this.db.all('Videos')).filter((v) => v.id), 'folder_id').sort((a, b) => natural(a.channel, b.channel) || natural(a.sort, b.sort));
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
          await this.db.update('Videos', 'id', v.id, { ...next, updated: stamp });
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
      if (!seen.has(v.folder_id) && OPEN.has(v.status)) { missing++; await this.db.update('Videos', 'id', v.id, { status: 'missing', updated: stamp }); }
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
      if (v.status === 'proposed' && v.plan_date < day) {
        skipped++;
        await this.db.update('Videos', 'id', v.id, { status: 'queued', plan_date: '', plan_time: '', note: 'skipped: not approved', updated: stamp });
      }
      if (v.status === 'approved' && v.plan_date < day) {
        // approved for a day that has passed without uploading (bot was down): post today
        await this.db.update('Videos', 'id', v.id, { plan_date: day, updated: stamp });
      }
    }
    const videos = await this.videos();
    const per = Math.max(1, this.cfg.schedule.perChannelPerDay || 1);
    for (const ch of (await this.channels()).filter((c) => c.isActive)) {
      const mine = videos.filter((v) => v.channel_id === ch.id);
      const taken = mine.filter((v) => v.plan_date === day && v.status !== 'rejected' && v.status !== 'queued').length;
      const next = mine.filter((v) => v.status === 'queued').slice(0, Math.max(0, per - taken));
      for (const v of next) {
        await this.db.update('Videos', 'id', v.id, { status: 'proposed', plan_date: day, plan_time: ch.time, proposed_at: stamp, note: '', updated: stamp });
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
  /** Change one video under a lock; `fn(cur)` returns a patch or a string (why not). */
  change(id, fn) {
    return withLock(this.locks, 'video:' + id, async () => {
      const cur = await this.video(id);
      if (!cur) return { ok: false, why: 'gone' };
      const patch = await fn(cur);
      if (typeof patch === 'string') return { ok: false, why: patch, video: cur };
      if (!patch) return { ok: true, video: cur, same: true };
      const next = await this.db.update('Videos', 'id', id, { ...patch, updated: this.stamp() });
      return { ok: true, video: next, before: cur };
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
    const stamp = this.stamp();
    await this.db.update('Videos', 'id', cur.id, { status: 'queued', plan_date: '', plan_time: '', note: `swapped by ${by}`, updated: stamp });
    const next = await this.db.update('Videos', 'id', other.id, {
      status: 'proposed', plan_date: cur.plan_date, plan_time: cur.plan_time, proposed_at: stamp, note: '', updated: stamp,
    });
    return { ok: true, video: next, before: cur };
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
  async claim(id) {
    const r = await this.change(id, (v) => (['approved', 'partial', 'failed'].includes(v.status) ? { status: 'uploading' } : v.status));
    if (!r.ok) return r;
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

  /** The run that holds `v` is done: write the video's result. Returns null when the run no longer holds it (nothing is written). */
  async release(v, patch) {
    await this.db.table('Videos', { fresh: true });
    const r = await this.change(v.id, (cur) => (cur.status === 'uploading' && cur.updated === v.updated ? patch : 'taken over'));
    return r.ok ? r.video : null;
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
    const wanted = (ch?.platformList || []);
    const ups = await this.uploads(id, { fresh: true });
    const ok = wanted.filter((p) => ups.some((u) => u.platform === p && u.status === 'posted')).length;
    const status = wanted.length && ok === wanted.length ? 'posted' : ok ? 'partial' : 'failed';
    return this.change(id, (cur) => (cur.status === 'uploading' ? 'uploading' : { status }));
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
  async recordUpload(row) {
    const hit = (await this.uploads(row.video_id)).find((u) => u.platform === row.platform);
    if (hit) return this.db.replaceRows('Uploads', (u) => u.video_id === row.video_id && u.platform === row.platform, [{ ...hit, ...row }]);
    return this.db.insert('Uploads', row);
  }
}

function nextHour(time) {
  const h = Number(time.slice(0, 2)) + 1;
  return h > 23 ? '23:59' : `${String(h).padStart(2, '0')}:00`;
}
