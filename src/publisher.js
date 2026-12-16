// Upload one approved video to every platform its channel posts to.
// Each platform is tried on its own: one failing never stops the others, and a
// retry only re-sends the platforms that did not work yet.
//
// The same video never goes to the same platform twice:
//   1. Only one worker can take a video (Library.claim), and right before EACH
//      platform it checks that it still holds the video and reads that platform's
//      row again (not a copy from the start of the run).
//   2. A platform that already has the video ("posted") is never sent again.
//   3. Before sending, an Uploads row says "sending". If the bot stops in the middle,
//      that row is still there: the next try does NOT send again by itself. The result
//      is "unconfirmed" and a person checks the account, then taps "It is there" or
//      "Post again".
//   4. Once any byte, or any publish / finish call, MAY have left the bot, the try is
//      never repeated automatically and never recorded as a plain failure: it is
//      "unconfirmed". The one exception is when the platform itself reported that this
//      video failed (PlatformError.definite): then it is "failed" and Retry is safe.
//   5. A try is repeated automatically only when nothing had left yet and the reason
//      was a passing one (the platform was busy or unreachable). After a short pause,
//      up to UPLOAD_RETRIES more times.
//   6. When the platform accepted the video, the result is "posted" with its link, even
//      if writing that down fails at first: the write is tried again, and a problem in
//      the bookkeeping never turns a posted video into a failed one. A result the Sheet
//      would not take is kept in memory and written later (flush), and the next try of
//      the same video uses it instead of asking a person.
//   7. "Post again" only sends again what the person looked at: each forced platform
//      carries the time of the try they checked ("instagram@<started>"). If another
//      try happened since, nothing is forced. A platform this copy of the bot is still
//      sending right now is never sent again, forced or not.
//   8. A TikTok inbox draft counts as sent ("posted" with privacy "draft"): it is never
//      sent again by Retry or "Post again". People see it as "Draft delivered".
//   9. The same file (Drive md5) already sent to a platform for ANOTHER video is not
//      sent there again: the platform is "held" (Needs checking) until a person says
//      "Post anyway" (Videos.dup_ok).
//  10. Nothing goes out on an old approval: right before the first platform the file
//      and its post text are looked at in Drive once more; if they changed since the OK
//      the video goes back to waiting for approval and nothing is sent.
//  11. A channel on hold sends nothing (checked before every platform); a channel in
//      practice mode sends nothing either and its results say "practice".
//  12. A removed channel (Channels.removed_at) sends nothing: the claim refuses it, and a run
//      that claimed just before the removal skips every platform and gives the video back.

import { PLATFORMS, PLATFORM_NAME, statusFrom, countedPlatforms, dupOk, fileChangedNote, REMOVED_NOTE } from './library.js';
import { sayChanges, isDraft, isPractice, audienceOf } from './states.js';
import { tokenKey } from './tokens.js';
import { explain } from './health.js';
import { quietActivity } from './activity.js';
import { readRange } from './drive.js';
import { withLock } from './lock.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const UNCONFIRMED = 'The last try was cut off before the platform answered, so the video may already be there. Check the account first.';
const title = (v) => v.title || v.episode || v.id;
/** The error a platform's row gets when its channel was removed during a run (scheduler.isFailure: calm). */
export const REMOVED_SKIP = 'this channel was removed';
/** An approved video of a channel removed during a run goes back to the queue, unplanned. */
const REMOVED_BACK = { status: 'queued', plan_date: '', plan_time: '', approved_sig: '', decided_by: '', decided_at: '', note: REMOVED_NOTE };

export class Publisher {
  constructor({ cfg, library, drive, tokens, platforms, links = null, activity = quietActivity, care = null, wait = sleep, now = () => new Date() }) {
    Object.assign(this, { cfg, library, drive, tokens, platforms, links, activity, care, wait, now });
    this.locks = new Map();
    this.sending = new Set(); // "<video>:<platform>" being sent by this copy right now
    this.unsaved = new Map(); // "<video>:<platform>" -> upload row the Sheet did not take yet
    this.unsavedVideos = new Map(); // video id -> { v, patch } final status the Sheet did not take yet
  }

  /** Does this copy hold a result for video `id` that is not in the Sheet yet? */
  holdsUnsaved(id) {
    return this.unsavedVideos.has(id) || [...this.unsaved.values()].some((r) => r.video_id === id);
  }

  /**
   * Write down results the Sheet would not take earlier. Called at the start of every
   * hourly tick. A kept result is written only over the row of its own try while that
   * row still waits ("sending"/"unconfirmed"); if a newer try or a person's answer is
   * there now, the kept result is old news and is dropped. Returns how many still wait.
   */
  async flush() {
    for (const [k, row] of this.unsaved) {
      try {
        await withLock(this.locks, `send:${row.video_id}`, async () => {
          if (this.unsaved.get(k) !== row) return; // a try in the meantime dealt with it
          await this.library.recordKept(row);
          if (this.unsaved.get(k) === row) this.unsaved.delete(k); // a newer result kept meanwhile stays
        });
      } catch { /* still not possible: next time */ }
    }
    for (const [id, { v, patch }] of this.unsavedVideos) {
      try { await this.library.release(v, patch); this.unsavedVideos.delete(id); } catch { /* next time */ }
    }
    return this.unsaved.size + this.unsavedVideos.size;
  }

  /**
   * The video file for a platform. `touched()` says whether anything may have left
   * the bot for the platform: the bytes (open, range), a link the platform fetches
   * from (url), or whatever the platform code marks itself (mark).
   */
  fileOf(v) {
    let touched = false;
    const drive = this.drive;
    // Signed link to the bytes (/media/file, Range support) for platforms that fetch
    // the video themselves (Instagram). '' when the bot has no public address yet.
    const url = this.links?.url(`/media/file/${v.id}`, 2 * 3600_000) || '';
    return {
      id: v.video_file_id, size: Number(v.size) || 0, mimeType: /\.mov$/i.test(v.file_name) ? 'video/quicktime' : 'video/mp4',
      // Drive is read first: if Drive fails, nothing has gone to the platform yet.
      open: async () => { const s = (await drive.stream(v.video_file_id)).stream; touched = true; return s; },
      range: async (start, end) => { const b = await readRange(drive, v.video_file_id, start, end); touched = true; return b; },
      mark: () => { touched = true; },
      get url() { if (url) touched = true; return url; },
      touched: () => touched,
    };
  }

  /** Try a write to the Sheet a few times (2 s, 6 s, 18 s apart) before giving up. */
  async keep(fn, tries = 4) {
    for (let n = 1; ; n++) {
      try { return await fn(); } catch (err) {
        if (n >= tries) throw err;
        await this.wait(2000 * 3 ** (n - 1));
      }
    }
  }

  /**
   * Returns { video, channel, results: [{ platform, status, url, note, error, plain }] }
   * with status posted | failed | skipped | unconfirmed,
   * or { busy } when it is not this worker's turn (already uploading, not approved,
   * or another run took the video over part-way).
   * `force`: platforms a person asked to send again although the last try is
   * unconfirmed: "instagram@<started of the try they checked>" (Actions.retry only
   * ever passes this form; a bare "instagram" forces whatever the last try was).
   * After the video is claimed this never throws: whatever goes wrong, the run ends
   * by writing the video's result (or keeping it to write later) and returns it.
   */
  async publish(id, { by = 'schedule', force = [] } = {}) {
    // The claim is tried again on a lost answer: with the same stamp, so a claim that
    // did land is recognised as this run's own.
    const stamp = this.library.uniqueStamp ? this.library.uniqueStamp() : this.now().toISOString();
    const before = await this.library.video(id).catch(() => null);
    let claim;
    try {
      claim = await this.keep(() => this.library.claim(id, { stamp }));
    } catch (err) {
      // Not one answer came back. If the claim did land, give the video back as it was,
      // so it is not left "uploading" for 70 minutes with nothing sent.
      const was = this.library.claimedFrom?.get(stamp) || before?.status;
      if (was) await this.library.change(id, (cur) => (cur.status === 'uploading' && cur.updated === stamp ? { status: was, updated: this.now().toISOString() } : null)).catch(() => {});
      this.library.claimedFrom?.delete(stamp);
      throw err;
    }
    const was = this.library.claimedFrom?.get(stamp) || before?.status || 'approved';
    this.library.claimedFrom?.delete(stamp);
    if (!claim.ok) {
      if (claim.why === 'changed') await this.say('warn', 'approval_reset', `"${title(claim.video || before || { id })}" was not posted: ${sayChanges(claim.changes || [])} changed after it was approved, so it went back to waiting for approval. Nothing was sent.`, this.about(claim.video || before || { id }, null, '', by));
      return { busy: claim.why || 'not approved', video: claim.video };
    }
    const v = claim.video;
    let ch = null;
    let wanted = [];
    const results = [];
    let lost = false;
    let broke = '';
    /** Nothing was sent: the video goes back to what it was (only if this run still holds it). */
    const giveBack = (patch = {}) => this.library.change(v.id, (cur) => (cur.status === 'uploading' && cur.updated === v.updated ? { status: was, updated: this.now().toISOString(), ...patch } : null)).catch(() => null);
    try {
      ch = await this.keep(() => this.library.channel(v.channel_id));
      if (ch?.isRemoved) {
        // removed after the claim: nothing was sent; an approved video goes back to the queue
        await giveBack(was === 'approved' ? REMOVED_BACK : {});
        await this.say('warn', 'upload', `Did not post "${title(v)}": the channel ${ch.name} was removed. Nothing was sent.`, this.about(v, ch, '', by));
        return { busy: 'removed', video: v };
      }
      if (ch?.isHeld) {
        await giveBack();
        await this.say('warn', 'upload', `Did not post "${title(v)}": all uploads for ${ch.name} are on hold${ch.hold_by ? ` (${ch.hold_by})` : ''}. Nothing was sent; it goes out once the hold is released.`, this.about(v, ch, '', by));
        return { busy: 'on hold', video: v };
      }
      // one last look at the file and its text in Drive before anything is sent: the first
      // upload of an approval, and also Retry, Post again, Post anyway and Send for real (a
      // file replaced in Drive under the same id must never go out unapproved)
      if (v.approved_sig) {
        const changes = await this.library.freshLook(v, ch, { content: was !== 'approved' }).catch(() => []);
        if (changes.length && was !== 'approved') {
          // already (partly) sent: it keeps its status and rows; the new file waits for "Approve the new file"
          const back = await giveBack({ note: fileChangedNote() });
          await this.say('warn', 'approval_reset', `"${title(v)}" was not sent again: its video file in Drive was replaced after ${v.decided_by || 'someone'} approved it. Nothing was sent; it stays as it was until someone approves the new file (or the approved file is put back).`, this.about(v, ch, '', by));
          return { busy: 'changed', video: back?.video || v };
        }
        if (changes.length) {
          const back = await this.library.change(v.id, (cur) => (cur.status === 'uploading' && cur.updated === v.updated ? { status: 'proposed', approved_sig: '', decided_by: '', decided_at: '', note: `Back to waiting for approval: ${sayChanges(changes)} changed after it was approved.`, updated: this.now().toISOString() } : null)).catch(() => null);
          await this.say('warn', 'approval_reset', `"${title(v)}" was not posted: ${sayChanges(changes)} changed in Drive after ${v.decided_by || 'someone'} approved it, so it went back to waiting for approval. Nothing was sent.`, this.about(v, ch, '', by));
          return { busy: 'changed', video: back?.video || v };
        }
      }
      // a row from before md5 was written down: take it from Drive now, so the duplicate
      // check and its per-file lock below work on this very file
      if (!v.md5 && v.video_file_id && this.library.md5OfFile) {
        const m = await this.library.md5OfFile(v.video_file_id).catch(() => '');
        if (m) v.md5 = m;
      }
      wanted = (ch?.platformList || []).filter((p) => PLATFORMS.includes(p));
      for (const p of wanted) {
        const asked = force.map(String).find((f) => f === p || f.startsWith(`${p}@`));
        const r = await this.one(p, v, ch, by, asked ? (asked.includes('@') ? asked.slice(p.length + 1) : true) : false);
        if (r.lost) { lost = true; break; }
        results.push(r);
      }
      // The channel was removed while this run held the video and nothing at all was sent:
      // the video is given back (an approved one to the queue), with no report and no push.
      if (results.length && results.every((r) => r.status === 'skipped' && r.error === REMOVED_SKIP)) {
        await giveBack(was === 'approved' ? REMOVED_BACK : {});
        return { busy: 'removed', video: v, results };
      }
    } catch (err) {
      broke = this.activity.clean(err?.message || err, 200);
      await Promise.resolve(this.activity.error('upload', `Posting "${title(v)}" stopped with an unexpected error: ${broke}. Done before it stopped: ${results.map((r) => `${PLATFORM_NAME[r.platform]} ${r.status}`).join(', ') || 'nothing'}. Nothing was sent after the error.`, this.about(v, ch, '', by))).catch(() => {});
    }
    // A platform counts as posted when this run posted it, or its row says so now
    // (an older, cut-off run may have finished it in the meantime).
    const rows = await this.keep(() => this.library.uploads(v.id, { fresh: true })).catch(() => []);
    const status = wanted.length ? statusFrom(countedPlatforms(wanted, rows), [...results, ...rows.filter((u) => u.status === 'posted')]) : 'failed';
    const note = !wanted.length ? (broke ? `stopped: ${broke}` : 'no platforms set for this channel') : broke ? `stopped part-way: ${broke}` : '';
    if (lost) {
      await Promise.resolve(this.activity.warn('upload', `Stopped posting "${title(v)}" part-way: the video is no longer held by this run (it was marked as cut off, or another try took it over). Nothing more was sent by this run. Done before it stopped: ${results.map((r) => `${PLATFORM_NAME[r.platform]} ${r.status}`).join(', ') || 'nothing'}.`, this.about(v, ch, '', by))).catch(() => {});
      return { busy: 'taken over', video: await this.settleLate(v, results), results };
    }
    // The video's own status is written only by the run that still holds it. The
    // stamp is fixed once, so a write that was saved although its answer got lost
    // is recognised on the next try as already done.
    const patch = { status, note, updated: this.now().toISOString() };
    let video;
    try {
      video = await this.keep(() => this.library.release(v, patch));
    } catch (err) {
      this.unsavedVideos.set(v.id, { v, patch });
      await Promise.resolve(this.activity.error('upload', `"${title(v)}" finished (${status}) but its new status could not be written to the Sheet: ${this.activity.clean(err?.message || err, 200)}. The bot writes it at its next hourly check; the results per platform are below.`, this.about(v, ch, '', by))).catch(() => {});
      video = { ...v, ...patch };
    }
    if (!video) {
      await Promise.resolve(this.activity.warn('upload', `Finished posting "${title(v)}" (${status}), but meanwhile the video had been marked as cut off or taken by another try, so this run did not write its status. Done: ${results.map((r) => `${PLATFORM_NAME[r.platform]} ${r.status}`).join(', ') || 'nothing'}.`, this.about(v, ch, '', by))).catch(() => {});
      return { busy: 'taken over', video: await this.settleLate(v, results), results };
    }
    if (!wanted.length && !broke) await Promise.resolve(this.activity.error('upload', `Could not post "${title(v)}": the channel ${ch?.name || v.channel} has no platforms switched on.`, this.about(v, ch, '', by))).catch(() => {});
    return { video, channel: ch, results };
  }

  /**
   * A run that lost its video still posted something: the video's status is worked out
   * again from its upload rows (unless another run is uploading it right now, which then
   * does that itself), so it does not stay "posted on some platforms only" by mistake.
   */
  async settleLate(v, results) {
    if (results.some((r) => r.status === 'posted' && !r.earlier)) await this.library.settle(v.id).catch(() => null);
    return this.library.video(v.id).catch(() => null);
  }

  /** A log row that cannot be written never changes what happens to a video. */
  async say(level, ...args) {
    try { await this.activity[level](...args); } catch (err) { console.warn('log row not written:', this.activity.clean?.(err?.message || err, 200) ?? ''); }
  }

  about(v, ch, p, by) {
    const auto = by === 'schedule';
    return { channel: ch?.name || v.channel, video: `${title(v)} (${v.id})`, platform: p ? PLATFORM_NAME[p] : '', who: auto ? 'bot' : by, chat: auto ? 'schedule' : 'button' };
  }

  /**
   * One platform. Returns a result row, or { lost: true } when this run no longer holds the video.
   * `forced`: false, true (send again whatever the last try was) or the `started` time of the
   * unconfirmed try a person checked (send again only if that is still the last try).
   */
  async one(p, v, ch, by, forced = false) {
    const platform = this.platforms[p];
    const name = PLATFORM_NAME[p];
    const started = this.now().toISOString();
    const row = { video_id: v.id, platform: p, started, by, md5: v.md5 || '' };
    const about = this.about(v, ch, p, by);
    const k = `${v.id}:${p}`;
    /** The platform's row as it is in the Sheet now (null when it cannot be read). */
    const rowNow = () => this.library.uploads(v.id, { fresh: true }).then((ups) => ups.find((u) => u.platform === p) || null, () => null);
    /**
     * Write a result down. A result of a try this run started (its "sending" row) goes
     * only over that very row while it still waits: if a person answered meanwhile
     * ("It is there") or a newer try started, their row stays and this result is only
     * logged. A write that keeps failing is reported, never thrown: the row then still
     * says "sending", which is safe, and the result is kept to be written at the next
     * hourly check (and used by the next try of this video).
     */
    const save = async (r) => {
      const { plain, ...fields } = r;
      const full = { ...row, ...fields, finished: this.now().toISOString() };
      const own = wroteSending;
      try {
        // own try: only over its own "sending" row. Nothing sent (skipped, dry run): only
        // over the row as begin() read it, never over a person's "It is there" said meanwhile.
        const written = own ? await this.keep(() => this.library.recordKept(full)) : await this.keep(() => this.library.recordOver(full, seen));
        if (this.unsaved.get(k)?.started === full.started || !own) this.unsaved.delete(k);
        if (!written) {
          const now = await rowNow();
          await Promise.resolve(this.activity.warn('upload', `The result of this try on ${name} for "${title(v)}" (${r.status}${r.url ? `: ${r.url}` : ''}) was not written over its row, because the row had already been answered meanwhile (it now says "${now?.status || 'unknown'}"${now?.error ? `, ${this.activity.clean(now.error, 80)}` : ''}). That answer is kept.`, about)).catch(() => {});
          if (now?.status === 'posted') return { platform: p, started, ...r, status: 'posted', url: r.url || now.url || '', privacy: now.privacy || r.privacy || '', published_at: now.published_at || '', earlier: r.status !== 'posted' };
        }
      } catch (err) {
        this.unsaved.set(k, full);
        await Promise.resolve(this.activity.error('upload', `The result for "${title(v)}" on ${name} (${r.status}) could not be written to the Sheet yet: ${this.activity.clean(err?.message || err, 200)}. The bot keeps it and writes it at its next hourly check; until then the row says "sending", so nothing is sent again by itself.${r.status === 'posted' ? ` The video IS posted${r.url ? `: ${r.url}` : ''}.` : ''}`, about)).catch(() => {});
      }
      return { platform: p, started, ...r };
    };

    // Check and mark in one step, so two runs in this copy of the bot cannot both
    // decide to send. Always from the row as it is NOW.
    const key = tokenKey(p, ch.id);
    let wroteSending = false;
    let seen = null; // this platform's row as begin() last read it
    let changed = 0;
    // The duplicate check below and the "sending" write are one step per FILE too (lock on
    // its md5 and platform): two videos with the same file, started at the same moment,
    // cannot both find "not sent yet". Always taken inside the video's own lock, so the two
    // locks are always taken in the same order.
    const begin = () => withLock(this.locks, `send:${v.id}`, () => (v.md5 ? withLock(this.locks, `md5:${p}:${v.md5}`, beginNow) : beginNow()));
    const beginNow = async () => {
      if (!(await this.keep(() => this.library.holds(v)))) return { lost: true };
      let prev = (await this.keep(() => this.library.uploads(v.id, { fresh: true }))).find((u) => u.platform === p);
      // posted = done, never sent again. Except a practice result: nothing really left the
      // bot then, so once practice mode is off a Retry may send it for real.
      if (prev?.status === 'posted' && !isPractice(prev)) return { result: { platform: p, status: 'posted', url: prev.url, note: prev.error || '', started: prev.started || '', privacy: prev.privacy || '', published_at: prev.published_at || '', error: prev.error || '', earlier: true } };
      // A result this copy got but could not write down yet. It is the real answer for
      // its try, but only while the Sheet's row is still that try's and still waiting;
      // otherwise the row has moved on (a newer try, a person's answer) and it is dropped.
      const kept = this.unsaved.get(k);
      if (kept) {
        const ours = prev && String(prev.started || '') === String(kept.started || '');
        if (ours && ['sending', 'unconfirmed'].includes(prev.status)) {
          await this.keep(() => this.library.recordKept(kept)).then(() => { if (this.unsaved.get(k) === kept) this.unsaved.delete(k); }, () => {});
          prev = { ...prev, ...kept };
          if (kept.status === 'posted') return { result: { platform: p, status: 'posted', url: kept.url || '', note: kept.note || '', started: kept.started, privacy: kept.privacy || '', earlier: true } };
          // unconfirmed: a person's "Post again" for this very try still sends it (checked below);
          // failed or skipped: nothing left the bot then, so this try may go ahead
        } else {
          this.unsaved.delete(k);
        }
      }
      seen = prev;
      if (this.sending.has(k)) {
        await this.say('warn', 'upload', `Did not send "${title(v)}" to ${name} again: an earlier try is still sending it right now. Wait for that try to finish, then look at the ${name} account.`, about);
        return { result: { platform: p, status: 'unconfirmed', url: '', started: prev?.started || '', error: 'an earlier try is still sending it', plain: `An earlier try is still sending it to ${name} right now. Wait for it to finish, then check the account.` } };
      }
      const unsure = ['sending', 'unconfirmed'].includes(prev?.status);
      // "Post again" counts only for the try the person looked at: if another try happened since, it is not forced.
      const allowed = forced === true || (typeof forced === 'string' && forced === String(prev?.started || ''));
      if (unsure && !allowed) {
        if (prev.status === 'sending') await this.keep(() => this.library.recordKept({ video_id: v.id, platform: p, started: prev.started || '', status: 'unconfirmed', error: UNCONFIRMED, finished: this.now().toISOString() }));
        await this.say('warn', 'upload', forced
          ? `Did not send "${title(v)}" to ${name} again: another try was made after the one that was checked, so ${name} must be checked again before "Post again".`
          : `Did not send "${title(v)}" to ${name} again: an earlier try was cut off before ${name} answered, so it may already be posted there. Someone should look at the ${name} account, then choose "It is there" or "Post again".`, about);
        return { result: { platform: p, status: 'unconfirmed', url: '', started: prev.started || '', error: UNCONFIRMED, plain: UNCONFIRMED } };
      }
      // the channel as it is now (read fresh from the Sheet, also after a hand edit there):
      // a hold or practice mode switched on during the run counts. This is the only way
      // to platform.upload(), so Post now, Retry, Post again and Post anyway all stop here.
      // (no row found: fall back to the run's own copy, never to "not on hold, not practice")
      const chNow = (await this.keep(() => this.library.channel(ch.id, { fresh: true }))) || ch;
      if (chNow?.isRemoved) {
        await this.say('warn', 'upload', `Skipped ${name} for "${title(v)}": the channel ${ch.name} was removed. Nothing was sent.`, about);
        return { result: await save({ status: 'skipped', error: REMOVED_SKIP, plain: `The channel ${ch.name} was removed, so nothing is posted for it.` }) };
      }
      if (chNow?.isHeld) {
        await this.say('warn', 'upload', `Skipped ${name} for "${title(v)}": all uploads for ${ch.name} are on hold. Nothing was sent.`, about);
        return { result: await save({ status: 'skipped', error: 'uploads are on hold for this channel', plain: `All uploads for ${ch.name} are on hold. Release the hold, then Retry.` }) };
      }
      if (chNow?.isPractice) {
        await this.say('info', 'upload', `Practice: "${title(v)}" was NOT sent to ${name} (${ch.name} is in practice mode).`, about);
        return { result: await save({ status: 'posted', url: '', privacy: 'practice', note: 'practice: nothing was sent', error: 'practice' }) };
      }
      if (p === 'youtube' && v.approved_sig) {
        let okd = 'no';
        try { okd = JSON.parse(v.approved_sig).kids || 'no'; } catch { okd = 'no'; }
        const now = chNow?.isForKids ? 'yes' : 'no';
        if (okd !== now) await this.say('warn', 'upload', `"${title(v)}" goes to YouTube marked ${now === 'yes' ? 'MADE for kids' : 'NOT made for kids'}: the channel's "Made for kids" setting was switched after ${v.decided_by || 'someone'} approved it (YouTube always gets the setting as it is at the moment of sending).`, about);
      }
      if (!dupOk(v, p)) {
        const dup = await this.keep(() => this.library.duplicateOf(v, p));
        if (dup) {
          const d = dup.video;
          const at = new Date(dup.upload.finished || dup.upload.started || '');
          let when = '';
          try { when = Number.isNaN(at.getTime()) ? '' : at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: this.cfg.timeZone || 'Asia/Bangkok' }); } catch { when = ''; }
          const said = `The same video file was already sent to ${name} as "${d ? d.title || d.episode : dup.upload.video_id}"${d?.channel ? ` (${d.channel})` : ''}${when ? ` on ${when}` : ''}`;
          await this.say('warn', 'duplicate_held', `Did not send "${title(v)}" to ${name}: ${said}. Someone should check, then tap "Post anyway" if it really should go out again.`, about);
          return { result: await save({ status: 'held', error: `${said}.${dup.upload.url ? ` Earlier post: ${dup.upload.url}` : ''}`, plain: `${said}. Check it, then tap "Post anyway" if it should go out again.` }) };
        }
      }
      if (!platform?.configured()) {
        await this.say('warn', 'upload', `Skipped ${name} for "${title(v)}": the ${name} app keys are not set up on the server.`, about);
        return { result: await save({ status: 'skipped', error: `${name} app is not set up yet`, plain: `The ${name} app keys are not set up on the server yet.` }) };
      }
      const token = await this.tokens.get(key);
      if (!token) {
        await this.say('warn', 'upload', `Skipped ${name} for "${title(v)}": no ${name} account is connected for ${ch.name}.`, about);
        return { result: await save({ status: 'skipped', error: `${name} account not connected`, plain: `No ${name} account is connected for this channel.` }) };
      }
      if (this.cfg.dryRun) {
        await this.say('info', 'upload', `Dry run: pretended to post "${title(v)}" to ${name}. Nothing was sent.`, about);
        return { result: await save({ status: 'posted', url: '', note: 'dry run: nothing was sent', error: 'dry run' }) };
      }
      // Written BEFORE sending: if the bot stops now, the next try knows this one was under way.
      // Only over the row as it was just read: if a person's answer or another try
      // landed in between, nothing is sent and the row is read again.
      wroteSending = true;
      // a new try starts clean: nothing of an earlier practice or draft result is carried over
      const mine = await this.keep(() => this.library.startTry({ ...row, status: 'sending', url: '', remote_id: '', error: '', finished: '', privacy: '', published_at: '', published_by: '' }, prev));
      if (!mine) { wroteSending = false; return { again: true }; }
      this.sending.add(k);
      return { token, ch: chNow };
    };

    const tries = 1 + (this.cfg.care?.uploadRetries ?? 0);
    for (let n = 1; ; n++) {
      let go;
      try {
        go = await begin();
      } catch (err) {
        // The Sheet (or the token store) did not answer before anything was sent.
        const why = this.activity.clean(err?.message || err, 200);
        // only over this try's own "sending" row: a person's answer that landed meanwhile stays
        if (wroteSending) await this.keep(() => this.library.recordKept({ ...row, status: 'failed', error: `nothing was sent: ${why}`, finished: this.now().toISOString() }, { orAdd: true })).catch(() => {});
        await Promise.resolve(this.activity.error('upload', `Did not post "${title(v)}" to ${name}: the bot could not read or write the Sheet first (${why}). Nothing was sent to ${name}; Retry is safe.`, about)).catch(() => {});
        return { platform: p, status: 'failed', url: '', started, error: `nothing was sent: ${why}`, plain: 'The bot could not reach its Sheet before sending, so nothing was sent. Retry is safe.' };
      }
      if (go.lost) return go;
      if (go.result) return go.result;
      if (go.again) {
        if (++changed > 3) return { platform: p, status: 'failed', url: '', started, error: 'the row kept changing; nothing was sent', plain: 'Its row in the Sheet kept changing while the bot tried to start, so nothing was sent. Retry is safe.' };
        n--; continue;
      }
      // From here until its result is written (or kept), this platform counts as being
      // sent by this copy: a "Post again" in between never sends it again.
      try {
        const file = this.fileOf(v);
        let out;
        try {
          // a refreshed token is not saved back if the channel was removed meanwhile
          out = await platform.upload({ token: go.token, video: v, file, channel: go.ch || ch, onToken: (next) => this.library.keepToken(this.tokens, v.channel_id, key, next) });
        } catch (err) {
          const why = explain(err, p);
          const raw = this.activity.clean(why.raw, 300);
          const sent = file.touched();
          if (why.kind === 'temporary' && !sent && n < tries) {
            const pause = (this.cfg.care?.retryWaitSeconds ?? 0) * 3 ** (n - 1);
            await this.say('warn', 'upload_retry', `${name} did not take "${title(v)}" on try ${n} of ${tries}: ${why.plain} Nothing had been sent yet, so the bot waits ${pause} seconds and tries again. (${name} said: ${raw})`, about);
            // nothing left the bot: the row goes back to "not sent" so the next try may send
            const back = await this.keep(() => this.library.recordKept({ ...row, status: 'failed', error: raw, finished: this.now().toISOString() })).then((w) => (w ? 'ok' : 'moved'), () => 'error');
            if (back === 'error') return await save({ status: 'failed', error: raw, plain: why.plain }); // kept and written later; not tried again now
            if (back === 'moved') return await save({ status: 'failed', error: raw, plain: why.plain }); // someone answered meanwhile: their answer stays, no new try
            this.sending.delete(k);
            await this.wait(pause * 1000);
            wroteSending = false;
            continue;
          }
          if (why.kind === 'auth') await Promise.resolve(this.care?.markBroken(p, ch, why.plain)).catch(() => {});
          // Something had left the bot and the platform did not itself say "this video failed":
          // it may have been posted. Never a plain failure, never an automatic new try.
          if (sent && !err?.definite) {
            await this.say('error', 'upload', `Not sure whether "${title(v)}" reached ${name}: ${why.plain} The video had already been sent when this happened, so it may be posted. Someone should look at the ${name} account, then choose "It is there" or "Post again". (${name} said: ${raw})`, about);
            return await save({ status: 'unconfirmed', error: raw, plain: `${why.plain} The video may already be there: check the account first.` });
          }
          await this.say('error', 'upload', `Could not post "${title(v)}" to ${name}${n > 1 ? ` after ${n} tries` : ''}: ${why.plain}${err?.tooLong ? '' : ` (${name} said: ${raw})`}`, about);
          return await save({ status: 'failed', error: raw, plain: why.plain });
        }
        // The platform took the video. From here on nothing may turn this into a failure.
        // still "being sent" until the result is written (or kept): a "Post again" in between must not send again
        const done = await save({ status: 'posted', url: out?.url || '', remote_id: out?.remoteId || '', privacy: out?.privacy || '', error: out?.note || '', note: out?.note || '' });
        // said in the shared words: an inbox draft or a private post is not "posted" for the team
        const acct = ch[p] ? ` (account ${ch[p]})` : '';
        const tryN = n > 1 ? ` on try ${n}` : '';
        const said = isDraft({ status: 'posted', privacy: out?.privacy || '' })
          ? (['private', 'limited'].includes(audienceOf(out))
            ? `Sent "${title(v)}" to ${name}${acct}${tryN}, but only ${audienceOf(out) === 'limited' ? 'friends or followers' : 'the account'} can see it: it is NOT public yet. Make it public in ${name}, then tap "It's public now".`
            : `Delivered "${title(v)}" to the ${name} inbox as a draft${acct}${tryN}. It is NOT public yet: publish it in the ${name} app, then tap "It's public now".`)
          : `Posted "${title(v)}" to ${name}${acct}${tryN}.`;
        await Promise.resolve(this.activity.info('upload', `${said}${out?.url ? ` Link: ${out.url}` : ''}${out?.note ? ` Note: ${out.note}.` : ''}`, about)).catch(() => {});
        await Promise.resolve(this.care?.markFine(p, ch)).catch((err) => console.warn('account note not updated:', this.activity.clean(err?.message || err, 200)));
        return done;
      } finally {
        this.sending.delete(k);
      }
    }
  }
}
