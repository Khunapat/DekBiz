// Everything a person can do to a video or a channel, in one place, so a tap on
// a LINE card and a click on the web do exactly the same thing and both are
// written to the activity log with the person's name.
//
// Each method returns { ok, text, video? / channel? }: `text` is one plain
// sentence saying what happened (shown in LINE and on the web).

import { PLATFORMS, PLATFORM_NAME } from './library.js';
import { roundUpHour, isDayKey, isTime } from './dates.js';
import { tokenKey } from './tokens.js';
import { normalizeColor } from './colors.js';
import { healthKey, DISMISSED } from './health.js';
import { quietActivity } from './activity.js';

const title = (v) => v?.title || v?.episode || 'the video';
const when = (v, today) => `${v.plan_date === today ? 'today' : v.plan_date} at ${v.plan_time}`;

export function whyNot(r) {
  const s = r?.why;
  if (s === 'gone') return 'That video is gone from the list.';
  if (s === 'uploading') return 'It is uploading right now ⏳';
  if (s === 'posted') return 'It is already posted ✓';
  if (s === 'rejected') return 'It was rejected. Tap Undo reject first.';
  if (s === 'missing') return 'The folder is no longer in Drive.';
  if (s === 'queued') return 'It is back in the queue (not planned).';
  if (s === 'past') return 'That time has passed. Pick a later one.';
  if (s === 'taken') return 'That one is already planned. Tap Swap again.';
  if (s === 'bad time') return 'Pick a date and time.';
  return `Can't do that now (status: ${s}).`;
}

export class Actions {
  /**
   * `runNow(videoId, by, opts)` starts an upload in the background.
   * `brand` gives the system's name for texts.
   */
  constructor({ cfg, db, library, tokens = null, activity = quietActivity, runNow = async () => {}, brand }) {
    Object.assign(this, { cfg, db, library, tokens, activity, runNow, brand });
  }

  about(v, by, via) { return { who: by, chat: via, channel: v?.channel || '', video: v ? `${title(v)} (${v.id})` : '' }; }
  no(r) { return { ok: false, why: r.why, text: whyNot(r), video: r.video || null }; }

  async platformText(v) {
    const ch = await this.library.channel(v.channel_id);
    const list = ch?.platformList || [];
    return list.length ? list.map((p) => PLATFORM_NAME[p]).join(', ') : `no platforms yet (set them: ${this.brand.cmd('channels')})`;
  }

  // ---- videos ----------------------------------------------------------------
  async approve(id, by, via = 'LINE') {
    const r = await this.library.approve(id, by);
    if (!r.ok) return this.no(r);
    if (r.same) return { ok: true, same: true, video: r.video, text: `Already approved by ${r.video.decided_by} ✓` };
    const where = await this.platformText(r.video);
    const at = when(r.video, this.library.clock().day);
    await this.activity.info('approve', `${by} approved "${title(r.video)}". It will be posted ${at} to ${where}.`, this.about(r.video, by, via));
    return { ok: true, video: r.video, text: `✓ ${by} approved it. Posting ${at} to ${where}.` };
  }

  async reject(id, by, via = 'LINE') {
    const r = await this.library.reject(id, by);
    if (!r.ok) return this.no(r);
    if (!r.same) await this.activity.info('reject', `${by} rejected "${title(r.video)}". It will not be posted unless someone undoes this.`, this.about(r.video, by, via));
    return { ok: true, video: r.video, text: `✗ ${by} rejected it. It won't be posted.` };
  }

  async undo(id, by, via = 'LINE') {
    const r = await this.library.undo(id, by);
    if (!r.ok) return this.no(r);
    await this.activity.info('undo', `${by} undid the decision on "${title(r.video)}" (it was ${r.before?.status}). It is now ${r.video.status === 'proposed' ? 'waiting for an OK again' : 'back in the queue'}.`, this.about(r.video, by, via));
    return { ok: true, video: r.video, text: `↩ Back to waiting for an OK (${by}).` };
  }

  /** `date` 'YYYY-MM-DD', `rawTime` 'HH:MM' (rounded up to the hour: the bot posts on the hour). */
  async setTime(id, date, rawTime, by, via = 'LINE') {
    const time = roundUpHour(rawTime);
    if (!isDayKey(date) || !isTime(time)) return { ok: false, why: 'bad time', text: via === 'LINE' ? 'Pick a date and time with the button.' : 'Pick a date and time.' };
    const r = await this.library.setTime(id, date, time);
    if (!r.ok) return this.no(r);
    const at = when(r.video, this.library.clock().day);
    const note = rawTime !== time ? ` (I post on the hour, so ${time})` : '';
    await this.activity.info('time', `${by} moved "${title(r.video)}" to ${at} (it was ${r.before?.plan_date} at ${r.before?.plan_time}).`, this.about(r.video, by, via));
    return { ok: true, video: r.video, text: `🕐 ${by} moved it to ${at}${note}.` };
  }

  async swap(id, otherId, by, via = 'LINE') {
    const r = await this.library.swap(id, otherId, by);
    if (!r.ok) return this.no(r);
    await this.activity.info('swap', `${by} swapped "${title(r.before)}" for "${title(r.video)}" on ${r.video.plan_date} at ${r.video.plan_time}. "${title(r.before)}" went back to the queue.`, this.about(r.video, by, via));
    return { ok: true, video: r.video, text: `⇄ ${by} swapped it. Approve the new one?` };
  }

  async postNow(id, by, via = 'LINE') {
    const v = await this.library.video(id);
    if (!v) return this.no({ why: 'gone' });
    if (v.status !== 'approved') return this.no({ why: v.status, video: v });
    const { day, time } = this.library.clock();
    await this.library.setTime(id, day, time);
    await this.activity.info('post_now', `${by} asked to post "${title(v)}" right now instead of waiting for ${v.plan_date} at ${v.plan_time}.`, this.about(v, by, via));
    return { ok: true, video: v, start: () => this.runNow(id, by), text: `⚡ Posting "${title(v)}" now (${by}). I'll report back here when it's done.` };
  }

  /** Try the platforms that did not work again. `again`: also re-send the ones whose last try is unconfirmed. */
  async retry(id, by, via = 'LINE', { again = false } = {}) {
    const v = await this.library.video(id);
    if (!v) return this.no({ why: 'gone' });
    if (!['partial', 'failed'].includes(v.status)) return this.no({ why: v.status, video: v });
    const ups = await this.library.uploads(id);
    const unsure = ups.filter((u) => ['sending', 'unconfirmed'].includes(u.status)).map((u) => u.platform);
    const force = again ? unsure : [];
    if (again) {
      await this.activity.warn('post_again', `${by} asked to send "${title(v)}" again to ${force.map((p) => PLATFORM_NAME[p]).join(', ') || 'no platform'}, after checking that the earlier try did not arrive.`, this.about(v, by, via));
    } else {
      await this.activity.info('retry', `${by} asked to try "${title(v)}" again on the platforms that failed.`, this.about(v, by, via));
    }
    return {
      ok: true, video: v, start: () => this.runNow(id, by, { force }),
      text: again ? `↻ Sending it again (${by}). I'll report back here.` : `↻ Trying the failed platforms again (${by}). I'll report back here.`,
    };
  }

  /**
   * A person looked at the account and the video IS there: mark the unconfirmed
   * platforms as posted. Only when no upload of this video is running: a run that
   * is still sending writes its own results, and nothing may change under it.
   */
  async confirmPosted(id, by, via = 'LINE') {
    const v = (await this.library.db.all('Videos', { fresh: true })).find((x) => x.id === id);
    if (!v) return this.no({ why: 'gone' });
    if (!['partial', 'failed'].includes(v.status)) return this.no({ why: v.status, video: v });
    const unsure = (await this.library.uploads(id, { fresh: true })).filter((u) => ['sending', 'unconfirmed'].includes(u.status));
    if (!unsure.length) return { ok: false, why: v.status, video: v, text: 'Nothing is waiting to be confirmed for this video.' };
    for (const u of unsure) {
      await this.library.recordUpload({ video_id: id, platform: u.platform, status: 'posted', error: `confirmed by ${by}`, finished: this.library.stamp() });
    }
    const names = unsure.map((u) => PLATFORM_NAME[u.platform]).join(', ');
    const done = await this.library.settle(id);
    await this.activity.info('confirm_posted', `${by} checked ${names} and confirmed that "${title(v)}" is there. Marked as posted; it will not be sent again.`, this.about(v, by, via));
    return { ok: true, video: done.video || v, text: `✓ ${by} confirmed it is on ${names}.` };
  }

  /** Stop reminding about a video that did not post everywhere (it stays as it is; a new failure reminds again). */
  async dismiss(id, by, via = 'web') {
    const v = await this.library.video(id);
    if (!v) return this.no({ why: 'gone' });
    if (!['partial', 'failed'].includes(v.status)) return this.no({ why: v.status, video: v });
    await this.db.kvUpdate(DISMISSED, (m) => ({ ...(m || {}), [v.id]: this.library.stamp() }), {});
    await this.activity.info('dismiss', `${by} dismissed the reminder about "${title(v)}" (${v.status === 'partial' ? 'posted on some platforms only' : 'not posted'}). It is no longer listed under "needs attention"; nothing else changed.`, this.about(v, by, via));
    return { ok: true, video: v, text: `Reminder dismissed for "${title(v)}" (${by}).` };
  }

  // ---- channels --------------------------------------------------------------
  aboutCh(ch, by, via, p = '') { return { who: by, chat: via, channel: ch?.name || '', platform: p ? PLATFORM_NAME[p] : '' }; }

  async togglePlatform(channelId, platform, by, via = 'LINE') {
    const ch = await this.library.togglePlatform(channelId, platform);
    if (!ch) return { ok: false, text: 'That channel is gone.' };
    const on = String(ch.platforms).includes(platform);
    await this.activity.info('settings', `${by} switched ${PLATFORM_NAME[platform]} ${on ? 'on' : 'off'} for ${ch.name}. It now posts to: ${ch.platforms || 'nothing'}.`, this.aboutCh(ch, by, via, platform));
    return { ok: true, channel: ch, text: `${PLATFORM_NAME[platform]} is ${on ? 'on' : 'off'} for ${ch.name}.` };
  }

  /**
   * Change several settings at once (the web's settings form).
   * patch: { platforms?: [..], time?: 'HH:MM', active?: bool, color?: '#RRGGBB' }
   */
  async updateChannel(channelId, patch, by, via = 'web') {
    const cur = await this.library.channel(channelId);
    if (!cur) return { ok: false, status: 404, text: 'No such channel' };
    const next = {};
    const said = [];
    if (Array.isArray(patch.platforms)) {
      next.platforms = PLATFORMS.filter((p) => patch.platforms.includes(p)).join(', ');
      if (next.platforms !== cur.platformList.join(', ')) said.push(`platforms: ${next.platforms || 'none'} (was ${cur.platformList.join(', ') || 'none'})`);
    }
    if (patch.time !== undefined) {
      if (!isTime(String(patch.time))) return { ok: false, status: 400, text: 'Time must be HH:MM' };
      next.time = String(patch.time);
      if (next.time !== cur.time) said.push(`post time: ${next.time} (was ${cur.time})`);
    }
    if (patch.active !== undefined) {
      next.active = patch.active ? 'yes' : 'no';
      if (!!patch.active !== cur.isActive) said.push(patch.active ? 'switched back on' : 'paused (no videos are proposed)');
    }
    if (patch.color !== undefined) {
      const color = normalizeColor(patch.color);
      if (!color) return { ok: false, status: 400, text: 'Colour must look like #2F6A9E' };
      next.color = color;
      if (color !== cur.color) said.push(`colour: ${color} (was ${cur.color})`);
    }
    const channel = await this.library.updateChannel(cur.id, next);
    if (said.length) await this.activity.info('settings', `${by} changed ${cur.name}: ${said.join('; ')}.`, this.aboutCh(cur, by, via));
    return { ok: true, channel, before: cur, changed: said, text: said.length ? `${cur.name}: ${said.join('; ')}` : 'Nothing changed.' };
  }

  async setChannelTime(channelId, rawTime, by, via = 'LINE') {
    const time = roundUpHour(String(rawTime || ''));
    if (!isTime(time)) return { ok: false, text: 'Pick a time with the button.' };
    const r = await this.updateChannel(channelId, { time }, by, via);
    if (!r.ok) return { ok: false, text: 'That channel is gone.' };
    return { ok: true, channel: r.channel, text: `🕐 ${r.channel.name} now posts at ${time} (from the next review card).` };
  }

  async toggleActive(channelId, by, via = 'LINE') {
    const cur = await this.library.channel(channelId);
    if (!cur) return { ok: false, text: 'That channel is gone.' };
    const r = await this.updateChannel(cur.id, { active: !cur.isActive }, by, via);
    return { ok: true, channel: r.channel, text: cur.isActive ? `⏸ ${cur.name} is paused: no videos are proposed.` : `▶ ${cur.name} is back on.` };
  }

  /** An account was connected (called after the platform's sign-in came back). */
  async connected(channelId, platform, { token, account }, by = 'someone', via = 'web') {
    const ch = await this.library.channel(channelId);
    await this.tokens.set(tokenKey(platform, channelId), token);
    await this.library.updateChannel(channelId, { [platform]: account });
    await this.db.kvDel(healthKey(platform, channelId)).catch(() => {});
    await this.activity.info('connect', `${PLATFORM_NAME[platform]} account "${account}" was connected to ${ch?.name || 'a channel'}${ch?.[platform] && ch[platform] !== account ? ` (it replaced "${ch[platform]}")` : ''}.`, this.aboutCh(ch, by, via, platform));
    return { ok: true, channel: ch, text: `✓ ${PLATFORM_NAME[platform]} connected for ${ch?.name || 'a channel'}: ${account}` };
  }

  /** Forget an account: the saved sign-in is deleted and the channel stops posting there until someone connects again. */
  async disconnect(channelId, platform, by, via = 'web') {
    const ch = await this.library.channel(channelId);
    if (!ch || !PLATFORMS.includes(platform)) return { ok: false, status: 404, text: 'No such channel or platform' };
    const had = ch[platform];
    await this.tokens.del(tokenKey(platform, channelId));
    await this.library.updateChannel(channelId, { [platform]: '' });
    await this.db.kvDel(healthKey(platform, channelId)).catch(() => {});
    await this.activity.warn('disconnect', `${by} disconnected the ${PLATFORM_NAME[platform]} account${had ? ` "${had}"` : ''} from ${ch.name}. The saved sign-in was deleted; nothing is posted to ${PLATFORM_NAME[platform]} for this channel until an account is connected again.`, this.aboutCh(ch, by, via, platform));
    return { ok: true, channel: ch, text: `${PLATFORM_NAME[platform]} disconnected from ${ch.name}.` };
  }

  // ---- Drive -----------------------------------------------------------------
  /** Re-read the Drive folder now. Always logged when a person asks for it. */
  async scan(by, via = 'LINE') {
    const r = await this.library.sync().catch((err) => ({ error: String(err?.message || err) }));
    if (r.error) {
      await this.activity.error('scan', `${by} asked to re-read Drive, but the folder could not be read: ${r.error}`, { who: by, chat: via });
      return { ok: false, result: r, text: `I can't read the Drive folder yet: ${r.error.slice(0, 200)}\nShare the folder with the bot's service account (Viewer).` };
    }
    if (r.skipped) return { ok: false, result: r, text: 'No Drive folder is set (DRIVE_FOLDER_ID). Re-run the setup script.' };
    if (r.busy) return { ok: true, result: r, text: 'Drive is being re-read right now by another check. Look again in a minute.' };
    const lines = [`Drive checked ✓ ${r.channels} channel${r.channels === 1 ? '' : 's'}, ${r.added} new video${r.added === 1 ? '' : 's'}.`];
    if (r.newChannels.length) lines.push(`New channel${r.newChannels.length > 1 ? 's' : ''}: ${r.newChannels.join(', ')}. Pick platforms: ${this.brand.cmd('channels')}`);
    if (r.missing) lines.push(`${r.missing} video${r.missing > 1 ? 's are' : ' is'} no longer in Drive.`);
    await this.activity.info('scan', scanSentence(r, `${by} asked to re-read Drive.`), { who: by, chat: via });
    return { ok: true, result: r, text: lines.join('\n') };
  }
}

/** One sentence about what a Drive scan found. */
export function scanSentence(r, lead = 'Drive was re-read.') {
  const parts = [`${lead} Found ${r.channels} channel folder${r.channels === 1 ? '' : 's'}`];
  parts.push(r.added ? `${r.added} new video${r.added === 1 ? '' : 's'} added to the queue` : 'no new videos');
  if (r.newChannels?.length) parts.push(`new channel${r.newChannels.length > 1 ? 's' : ''}: ${r.newChannels.join(', ')}`);
  if (r.missing) parts.push(`${r.missing} video${r.missing === 1 ? '' : 's'} no longer in Drive (marked missing)`);
  return parts.join('; ') + '.';
}
