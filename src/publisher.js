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
//      the bookkeeping never turns a posted video into a failed one.

import { PLATFORMS, PLATFORM_NAME } from './library.js';
import { tokenKey } from './tokens.js';
import { explain } from './health.js';
import { quietActivity } from './activity.js';
import { readRange } from './drive.js';
import { withLock } from './lock.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const UNCONFIRMED = 'The last try was cut off before the platform answered, so the video may already be there. Check the account first.';
const title = (v) => v.title || v.episode || v.id;

export class Publisher {
  constructor({ cfg, library, drive, tokens, platforms, links = null, activity = quietActivity, care = null, wait = sleep, now = () => new Date() }) {
    Object.assign(this, { cfg, library, drive, tokens, platforms, links, activity, care, wait, now });
    this.locks = new Map();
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
   * `force`: platforms a person asked to send again although the last try is unconfirmed.
   */
  async publish(id, { by = 'schedule', force = [] } = {}) {
    const claim = await this.library.claim(id);
    if (!claim.ok) return { busy: claim.why || 'not approved', video: claim.video };
    const v = claim.video;
    const ch = await this.library.channel(v.channel_id);
    const wanted = (ch?.platformList || []).filter((p) => PLATFORMS.includes(p));
    const results = [];
    let lost = false;
    for (const p of wanted) {
      const r = await this.one(p, v, ch, by, force.includes(p));
      if (r.lost) { lost = true; break; }
      results.push(r);
    }
    const ok = results.filter((r) => r.status === 'posted').length;
    const status = !wanted.length ? 'failed' : ok === wanted.length ? 'posted' : ok ? 'partial' : 'failed';
    const note = !wanted.length ? 'no platforms set for this channel' : '';
    // The video's own status is written only by the run that still holds it.
    const video = lost ? null : await this.keep(() => this.library.release(v, { status, note }));
    if (!video) {
      await this.activity.warn('upload', `Stopped posting "${title(v)}" part-way: the video is no longer held by this run (it was marked as cut off, or another try took it over). Nothing more was sent by this run. Done before it stopped: ${results.map((r) => `${PLATFORM_NAME[r.platform]} ${r.status}`).join(', ') || 'nothing'}.`, this.about(v, ch, '', by));
      return { busy: 'taken over', video: await this.library.video(v.id) };
    }
    if (!wanted.length) await this.activity.error('upload', `Could not post "${title(v)}": the channel ${ch?.name || v.channel} has no platforms switched on.`, this.about(v, ch, '', by));
    return { video, channel: ch, results };
  }

  about(v, ch, p, by) {
    const auto = by === 'schedule';
    return { channel: ch?.name || v.channel, video: `${title(v)} (${v.id})`, platform: p ? PLATFORM_NAME[p] : '', who: auto ? 'bot' : by, chat: auto ? 'schedule' : 'button' };
  }

  /** One platform. Returns a result row, or { lost: true } when this run no longer holds the video. */
  async one(p, v, ch, by, forced = false) {
    const platform = this.platforms[p];
    const name = PLATFORM_NAME[p];
    const started = this.now().toISOString();
    const row = { video_id: v.id, platform: p, started, by };
    const about = this.about(v, ch, p, by);
    /** Write a result down. A write that keeps failing is reported, never thrown: the row then still says "sending", which is safe. */
    const save = async (r) => {
      try {
        await this.keep(() => this.library.recordUpload({ ...row, ...r, finished: this.now().toISOString() }));
      } catch (err) {
        await this.activity.error('upload', `The result for "${title(v)}" on ${name} (${r.status}) could not be written to the Sheet: ${err?.message || err}. Its row still says "sending", so the bot will not send it again by itself.${r.status === 'posted' ? ' The video IS posted: open it on the web and tap "It is there".' : ''}`, about);
      }
      return { platform: p, ...r };
    };

    // Check and mark in one step, so two runs in this copy of the bot cannot both
    // decide to send. Always from the row as it is NOW.
    const key = tokenKey(p, ch.id);
    const begin = () => withLock(this.locks, `send:${v.id}`, async () => {
      if (!(await this.library.holds(v))) return { lost: true };
      const prev = (await this.library.uploads(v.id, { fresh: true })).find((u) => u.platform === p);
      if (prev?.status === 'posted') return { result: { platform: p, status: 'posted', url: prev.url, note: prev.error || '', earlier: true } };
      if (['sending', 'unconfirmed'].includes(prev?.status) && !forced) {
        if (prev.status === 'sending') await this.library.recordUpload({ video_id: v.id, platform: p, status: 'unconfirmed', error: UNCONFIRMED, finished: this.now().toISOString() });
        await this.activity.warn('upload', `Did not send "${title(v)}" to ${name} again: an earlier try was cut off before ${name} answered, so it may already be posted there. Someone should look at the ${name} account, then choose "It is there" or "Post again".`, about);
        return { result: { platform: p, status: 'unconfirmed', url: '', error: UNCONFIRMED, plain: UNCONFIRMED } };
      }
      if (!platform?.configured()) {
        await this.activity.warn('upload', `Skipped ${name} for "${title(v)}": the ${name} app keys are not set up on the server.`, about);
        return { result: await save({ status: 'skipped', error: `${name} app is not set up yet`, plain: `The ${name} app keys are not set up on the server yet.` }) };
      }
      const token = await this.tokens.get(key);
      if (!token) {
        await this.activity.warn('upload', `Skipped ${name} for "${title(v)}": no ${name} account is connected for ${ch.name}.`, about);
        return { result: await save({ status: 'skipped', error: `${name} account not connected`, plain: `No ${name} account is connected for this channel.` }) };
      }
      if (this.cfg.dryRun) {
        await this.activity.info('upload', `Dry run: pretended to post "${title(v)}" to ${name}. Nothing was sent.`, about);
        return { result: await save({ status: 'posted', url: '', note: 'dry run: nothing was sent', error: 'dry run' }) };
      }
      // Written BEFORE sending: if the bot stops now, the next try knows this one was under way.
      await this.library.recordUpload({ ...row, status: 'sending', url: '', remote_id: '', error: '', finished: '' });
      return { token };
    });

    const tries = 1 + (this.cfg.care?.uploadRetries ?? 0);
    for (let n = 1; ; n++) {
      const go = await begin();
      if (go.lost) return go;
      if (go.result) return go.result;
      const file = this.fileOf(v);
      let out;
      try {
        out = await platform.upload({ token: go.token, video: v, file, onToken: (next) => this.tokens.set(key, next) });
      } catch (err) {
        const why = explain(err, p);
        const raw = this.activity.clean(why.raw, 300);
        const sent = file.touched();
        if (why.kind === 'temporary' && !sent && n < tries) {
          const pause = (this.cfg.care?.retryWaitSeconds ?? 0) * 3 ** (n - 1);
          await this.activity.warn('upload_retry', `${name} did not take "${title(v)}" on try ${n} of ${tries}: ${why.plain} Nothing had been sent yet, so the bot waits ${pause} seconds and tries again. (${name} said: ${raw})`, about);
          // nothing left the bot: the row goes back to "not sent" so the next try may send
          await this.keep(() => this.library.recordUpload({ ...row, status: 'failed', error: raw, finished: this.now().toISOString() }));
          await this.wait(pause * 1000);
          continue;
        }
        if (why.kind === 'auth') await Promise.resolve(this.care?.markBroken(p, ch, why.plain)).catch(() => {});
        // Something had left the bot and the platform did not itself say "this video failed":
        // it may have been posted. Never a plain failure, never an automatic new try.
        if (sent && !err?.definite) {
          await this.activity.error('upload', `Not sure whether "${title(v)}" reached ${name}: ${why.plain} The video had already been sent when this happened, so it may be posted. Someone should look at the ${name} account, then choose "It is there" or "Post again". (${name} said: ${raw})`, about);
          return save({ status: 'unconfirmed', error: raw, plain: `${why.plain} The video may already be there: check the account first.` });
        }
        await this.activity.error('upload', `Could not post "${title(v)}" to ${name}${n > 1 ? ` after ${n} tries` : ''}: ${why.plain} (${name} said: ${raw})`, about);
        return save({ status: 'failed', error: raw, plain: why.plain });
      }
      // The platform took the video. From here on nothing may turn this into a failure.
      const done = await save({ status: 'posted', url: out?.url || '', remote_id: out?.remoteId || '', privacy: out?.privacy || '', error: out?.note || '', note: out?.note || '' });
      await this.activity.info('upload', `Posted "${title(v)}" to ${name}${ch[p] ? ` (account ${ch[p]})` : ''}${n > 1 ? ` on try ${n}` : ''}.${out?.url ? ` Link: ${out.url}` : ''}${out?.note ? ` Note: ${out.note}.` : ''}`, about);
      await Promise.resolve(this.care?.markFine(p, ch)).catch((err) => console.warn('account note not updated:', this.activity.clean(err?.message || err, 200)));
      return done;
    }
  }
}
