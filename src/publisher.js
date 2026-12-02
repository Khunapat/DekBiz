// Upload one approved video to every platform its channel posts to.
// Each platform is tried on its own: one failing never stops the others, and a
// retry only re-sends the platforms that did not work yet.

import { PLATFORMS, PLATFORM_NAME } from './library.js';
import { tokenKey } from './tokens.js';

export class Publisher {
  constructor({ cfg, library, drive, tokens, platforms, links = null, now = () => new Date() }) {
    Object.assign(this, { cfg, library, drive, tokens, platforms, links, now });
  }

  fileOf(v) {
    return {
      id: v.video_file_id, size: Number(v.size) || 0, mimeType: /\.mov$/i.test(v.file_name) ? 'video/quicktime' : 'video/mp4',
      open: async () => (await this.drive.stream(v.video_file_id)).stream,
      // Signed link to the bytes (/media/file, Range support) for platforms that fetch
      // the video themselves (Instagram). '' when the bot has no public address yet.
      url: this.links?.url(`/media/file/${v.id}`, 2 * 3600_000) || '',
    };
  }

  /**
   * Returns { video, results: [{ platform, status: posted|failed|skipped, url, note, error }] }
   * or { busy } when it is not this worker's turn (already uploading, not approved).
   */
  async publish(id, { by = 'schedule' } = {}) {
    const claim = await this.library.claim(id);
    if (!claim.ok) return { busy: claim.why || 'not approved', video: claim.video };
    const v = claim.video;
    const ch = await this.library.channel(v.channel_id);
    const wanted = (ch?.platformList || []).filter((p) => PLATFORMS.includes(p));
    const before = new Map((await this.library.uploads(v.id)).map((u) => [u.platform, u]));
    const results = [];
    for (const p of wanted) {
      const prev = before.get(p);
      if (prev?.status === 'posted') { results.push({ platform: p, status: 'posted', url: prev.url, note: prev.error || '', earlier: true }); continue; }
      results.push(await this.one(p, v, ch, by));
    }
    const ok = results.filter((r) => r.status === 'posted').length;
    const status = !wanted.length ? 'failed' : ok === wanted.length ? 'posted' : ok ? 'partial' : 'failed';
    const note = !wanted.length ? 'no platforms set for this channel' : '';
    const video = await this.library.db.update('Videos', 'id', v.id, { status, note, updated: this.now().toISOString() });
    return { video, channel: ch, results };
  }

  async one(p, v, ch, by) {
    const platform = this.platforms[p];
    const started = this.now().toISOString();
    const row = { video_id: v.id, platform: p, started, by };
    const save = async (r) => { await this.library.recordUpload({ ...row, ...r, finished: this.now().toISOString() }); return { platform: p, ...r }; };
    if (!platform?.configured()) return save({ status: 'skipped', error: `${PLATFORM_NAME[p]} app is not set up yet` });
    const key = tokenKey(p, ch.id);
    const token = await this.tokens.get(key);
    if (!token) return save({ status: 'skipped', error: `${PLATFORM_NAME[p]} account not connected` });
    if (this.cfg.dryRun) return save({ status: 'posted', url: '', note: 'dry run: nothing was sent', error: 'dry run' });
    try {
      const out = await platform.upload({
        token, video: v, file: this.fileOf(v),
        onToken: (next) => this.tokens.set(key, next),
      });
      console.log(`posted ${v.id} to ${p}: ${out.url || out.remoteId}`);
      return save({ status: 'posted', url: out.url || '', remote_id: out.remoteId || '', privacy: out.privacy || '', error: out.note || '', note: out.note || '' });
    } catch (err) {
      console.error(`upload ${v.id} to ${p} failed`, err?.message || err);
      return save({ status: 'failed', error: String(err?.message || err).slice(0, 300) });
    }
  }
}
