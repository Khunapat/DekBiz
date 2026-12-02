// Upload one approved video to every platform its channel posts to.
// Each platform is tried on its own: one failing never stops the others, and a
// retry only re-sends the platforms that did not work yet.
//
// The same video never goes to the same platform twice:
//   1. Only one worker can take a video (Library.claim).
//   2. A platform that already has the video ("posted") is never sent again.
//   3. Before sending, an Uploads row says "sending". If the bot stops in the middle,
//      that row is still there: the next try does NOT send again by itself. The result
//      is "unconfirmed" and a person checks the account, then taps "It is there" or
//      "Post again".
//   4. A failed try is repeated automatically only when it failed BEFORE any video
//      bytes left the bot (so nothing can have been posted) and for a passing reason
//      (the platform was busy or unreachable). After a short pause, up to
//      UPLOAD_RETRIES more times. Everything else is reported to the team.

import { PLATFORMS, PLATFORM_NAME } from './library.js';
import { tokenKey } from './tokens.js';
import { explain } from './health.js';
import { quietActivity } from './activity.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const UNCONFIRMED = 'The last try was cut off before the platform answered, so the video may already be there. Check the account first.';
const title = (v) => v.title || v.episode || v.id;

export class Publisher {
  constructor({ cfg, library, drive, tokens, platforms, links = null, activity = quietActivity, care = null, wait = sleep, now = () => new Date() }) {
    Object.assign(this, { cfg, library, drive, tokens, platforms, links, activity, care, wait, now });
  }

  /** The video file for a platform. `touched()` tells whether the platform started to take the bytes. */
  fileOf(v) {
    let touched = false;
    const drive = this.drive;
    // Signed link to the bytes (/media/file, Range support) for platforms that fetch
    // the video themselves (Instagram). '' when the bot has no public address yet.
    const url = this.links?.url(`/media/file/${v.id}`, 2 * 3600_000) || '';
    return {
      id: v.video_file_id, size: Number(v.size) || 0, mimeType: /\.mov$/i.test(v.file_name) ? 'video/quicktime' : 'video/mp4',
      open: async () => { touched = true; return (await drive.stream(v.video_file_id)).stream; },
      get url() { if (url) touched = true; return url; },
      touched: () => touched,
    };
  }

  /**
   * Returns { video, channel, results: [{ platform, status, url, note, error, plain }] }
   * with status posted | failed | skipped | unconfirmed,
   * or { busy } when it is not this worker's turn (already uploading, not approved).
   * `force`: platforms a person asked to send again although the last try is unconfirmed.
   */
  async publish(id, { by = 'schedule', force = [] } = {}) {
    const claim = await this.library.claim(id);
    if (!claim.ok) return { busy: claim.why || 'not approved', video: claim.video };
    const v = claim.video;
    const ch = await this.library.channel(v.channel_id);
    const wanted = (ch?.platformList || []).filter((p) => PLATFORMS.includes(p));
    const before = new Map((await this.library.uploads(v.id)).map((u) => [u.platform, u]));
    const results = [];
    for (const p of wanted) {
      const prev = before.get(p);
      const name = PLATFORM_NAME[p];
      if (prev?.status === 'posted') { results.push({ platform: p, status: 'posted', url: prev.url, note: prev.error || '', earlier: true }); continue; }
      if (['sending', 'unconfirmed'].includes(prev?.status) && !force.includes(p)) {
        if (prev.status === 'sending') await this.library.recordUpload({ video_id: v.id, platform: p, status: 'unconfirmed', error: UNCONFIRMED, finished: this.now().toISOString() });
        results.push({ platform: p, status: 'unconfirmed', url: '', error: UNCONFIRMED, plain: UNCONFIRMED });
        await this.activity.warn('upload', `Did not send "${title(v)}" to ${name} again: an earlier try was cut off before ${name} answered, so it may already be posted there. Someone should look at the ${name} account, then choose "It is there" or "Post again".`, this.about(v, ch, p, by));
        continue;
      }
      results.push(await this.one(p, v, ch, by));
    }
    const ok = results.filter((r) => r.status === 'posted').length;
    const status = !wanted.length ? 'failed' : ok === wanted.length ? 'posted' : ok ? 'partial' : 'failed';
    const note = !wanted.length ? 'no platforms set for this channel' : '';
    if (!wanted.length) await this.activity.error('upload', `Could not post "${title(v)}": the channel ${ch?.name || v.channel} has no platforms switched on.`, this.about(v, ch, '', by));
    const video = await this.library.db.update('Videos', 'id', v.id, { status, note, updated: this.now().toISOString() });
    return { video, channel: ch, results };
  }

  about(v, ch, p, by) {
    const auto = by === 'schedule';
    return { channel: ch?.name || v.channel, video: `${title(v)} (${v.id})`, platform: p ? PLATFORM_NAME[p] : '', who: auto ? 'bot' : by, chat: auto ? 'schedule' : 'button' };
  }

  async one(p, v, ch, by) {
    const platform = this.platforms[p];
    const name = PLATFORM_NAME[p];
    const started = this.now().toISOString();
    const row = { video_id: v.id, platform: p, started, by };
    const about = this.about(v, ch, p, by);
    const save = async (r) => { await this.library.recordUpload({ ...row, ...r, finished: this.now().toISOString() }); return { platform: p, ...r }; };
    if (!platform?.configured()) {
      await this.activity.warn('upload', `Skipped ${name} for "${title(v)}": the ${name} app keys are not set up on the server.`, about);
      return save({ status: 'skipped', error: `${name} app is not set up yet`, plain: `The ${name} app keys are not set up on the server yet.` });
    }
    const key = tokenKey(p, ch.id);
    const token = await this.tokens.get(key);
    if (!token) {
      await this.activity.warn('upload', `Skipped ${name} for "${title(v)}": no ${name} account is connected for ${ch.name}.`, about);
      return save({ status: 'skipped', error: `${name} account not connected`, plain: `No ${name} account is connected for this channel.` });
    }
    if (this.cfg.dryRun) {
      await this.activity.info('upload', `Dry run: pretended to post "${title(v)}" to ${name}. Nothing was sent.`, about);
      return save({ status: 'posted', url: '', note: 'dry run: nothing was sent', error: 'dry run' });
    }

    const tries = 1 + (this.cfg.care?.uploadRetries ?? 0);
    for (let n = 1; ; n++) {
      // Written BEFORE sending: if the bot stops now, the next try knows this one was under way.
      await this.library.recordUpload({ ...row, status: 'sending', url: '', remote_id: '', error: '', finished: '' });
      const file = this.fileOf(v);
      try {
        const out = await platform.upload({ token, video: v, file, onToken: (next) => this.tokens.set(key, next) });
        await this.activity.info('upload', `Posted "${title(v)}" to ${name}${ch[p] ? ` (account ${ch[p]})` : ''}${n > 1 ? ` on try ${n}` : ''}.${out.url ? ` Link: ${out.url}` : ''}${out.note ? ` Note: ${out.note}.` : ''}`, about);
        await this.care?.markFine(p, ch);
        return save({ status: 'posted', url: out.url || '', remote_id: out.remoteId || '', privacy: out.privacy || '', error: out.note || '', note: out.note || '' });
      } catch (err) {
        const why = explain(err, p);
        const raw = this.activity.clean(why.raw, 300);
        const status = Number(err?.status) || 0;
        const sent = file.touched();
        if (why.kind === 'temporary' && !sent && n < tries) {
          const pause = (this.cfg.care?.retryWaitSeconds ?? 0) * 3 ** (n - 1);
          await this.activity.warn('upload_retry', `${name} did not take "${title(v)}" on try ${n} of ${tries}: ${why.plain} Nothing had been sent yet, so the bot waits ${pause} seconds and tries again. (${name} said: ${raw})`, about);
          await this.wait(pause * 1000);
          continue;
        }
        if (why.kind === 'auth') await this.care?.markBroken(p, ch, why.plain);
        // The bytes had left and the platform gave no clear "no": it may have been posted.
        if (sent && !(status >= 400 && status < 500)) {
          await this.activity.error('upload', `Not sure whether "${title(v)}" reached ${name}: ${why.plain} The video had already been sent when this happened, so it may be posted. Someone should look at the ${name} account, then choose "It is there" or "Post again". (${name} said: ${raw})`, about);
          return save({ status: 'unconfirmed', error: raw, plain: `${why.plain} The video may already be there: check the account first.` });
        }
        await this.activity.error('upload', `Could not post "${title(v)}" to ${name}${n > 1 ? ` after ${n} tries` : ''}: ${why.plain} (${name} said: ${raw})`, about);
        return save({ status: 'failed', error: raw, plain: why.plain });
      }
    }
  }
}
