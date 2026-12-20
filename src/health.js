// Looking after the bot while nobody is watching:
//   - explain()        turn a platform's error into plain words, and say what kind it is
//   - accountHealth()  is a connected account fine, about to expire, or broken?
//   - Care             gathers what needs attention (accounts, queues running low)
//                      and the numbers for the daily summary

import { PLATFORMS, PLATFORM_NAME, missedWords } from './library.js';
import { folderOf, folderName } from './plan.js';
import { tokenKey } from './tokens.js';
import { addDays, formatDay } from './dates.js';
import { videoState, isDraft, isPublished, nothingSent } from './states.js';

const DAY = 86400_000;

/**
 * What an upload error means.
 *   kind 'auth'      the account's sign-in no longer works: connect it again
 *   kind 'temporary' a passing problem (busy, unreachable): trying again later is fine
 *   kind 'refused'   the platform said no to this video or request
 *   kind 'setup'     something is not set up (app keys, account not connected)
 * `plain` is a sentence for people; `raw` is the platform's own text.
 */
export function explain(err, platform = '') {
  const raw = String(err?.message || err || '').trim();
  const status = Number(err?.status) || 0;
  const name = PLATFORM_NAME[platform] || platform || 'The platform';
  const is = (re) => re.test(raw);
  // refused by the bot itself before sending (longer than the platform takes): said as is
  if (err?.tooLong) return { kind: 'refused', plain: raw, raw };
  if (is(/not connected/i)) return { kind: 'setup', plain: `No ${name} account is connected for this channel.`, raw };
  if (is(/app is not set up/i)) return { kind: 'setup', plain: `The ${name} app keys are not set up on the server yet.`, raw };
  if (status === 401 || is(/connect(ed)? (the account )?again|invalid_grant|access (was removed|expired)|token (has )?expired|expired token|invalid.*access token|access_token_invalid|OAuthException|session has been invalidated|refused the refresh token|unauthorized/i)) {
    return { kind: 'auth', plain: `The ${name} sign-in for this channel has expired or was removed. Connect the account again.`, raw };
  }
  if (status === 429 || is(/rate.?limit|too many|quota|spam_risk/i)) return { kind: 'temporary', plain: `${name} says there were too many posts or requests for now. Try again later.`, raw };
  if (is(/timed out/i)) return { kind: 'temporary', plain: `${name} took too long to answer.`, raw };
  if (is(/network error|upload failed:|ECONNRESET|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed/i)) return { kind: 'temporary', plain: `${name} could not be reached (a network problem).`, raw };
  if (status >= 500) return { kind: 'temporary', plain: `${name} had a problem on its side.`, raw };
  if (err?.retry === true) return { kind: 'temporary', plain: `${name} had a passing problem.`, raw };
  if (is(/still processing/i)) return { kind: 'refused', plain: `${name} was still working on the video when the bot stopped waiting.`, raw };
  if (status === 403) return { kind: 'refused', plain: `${name} did not allow this. The account may lack a permission.`, raw };
  return { kind: 'refused', plain: raw ? `${name} refused the video.` : `${name} failed for an unknown reason.`, raw };
}

/**
 * The state of one connected account, from what is stored (no network call).
 *   none      no account connected            ok        nothing known to be wrong
 *   expiring  the sign-in ends within `warnDays`   expired / broken   it no longer works
 * `record` is what the bot remembered about the last sign-in problem (or null).
 */
export function accountHealth({ token, record = null, now = Date.now(), warnDays = 7 }) {
  if (!token) return { state: 'none', text: 'not connected' };
  if (record?.state === 'broken') return { state: 'broken', text: record.reason || 'the sign-in stopped working', since: record.at || '' };
  // A sign-in that ends for good: the refresh token's end, or the access token's end when there is no refresh token.
  const ends = Number(token.refresh_expires_at) || (!token.refresh_token && Number(token.expires_at)) || 0;
  if (ends) {
    const days = Math.floor((ends - now) / DAY);
    if (ends <= now) return { state: 'expired', text: 'the sign-in has expired', until: new Date(ends).toISOString() };
    if (days <= warnDays) return { state: 'expiring', text: `the sign-in ends in ${days <= 0 ? 'less than a day' : days === 1 ? '1 day' : days + ' days'}`, until: new Date(ends).toISOString(), days };
  }
  return { state: 'ok', text: 'working' };
}

export const healthKey = (platform, channelId) => `acct:${platform}:${channelId}`;
/** Kv key: { scan, tick, ai } the times of the last good Drive check, hourly run and AI answer (status card). */
export const LAST_KEY = 'stats:last';
/** Write down that something just worked (never throws: it is only for the status card). */
export async function noteLast(db, what, at = new Date()) {
  await db.kvUpdate(LAST_KEY, (m) => ({ ...(m || {}), [what]: at.toISOString() }), {}).catch(() => {});
}
/** Kv key: { <video id>: time a person dismissed the reminder about that failed video }. */
export const DISMISSED = 'attention:dismissed';

export class Care {
  constructor({ cfg, db, library, tokens, platforms = {}, activity, now = () => new Date() }) {
    Object.assign(this, { cfg, db, library, tokens, platforms, activity, now });
  }

  // ---- what the bot remembers about each account ---------------------------
  async markBroken(platform, channel, reason) {
    const key = healthKey(platform, channel.id);
    const had = await this.db.kvGet(key, null);
    await this.db.kvSet(key, { state: 'broken', reason: String(reason).slice(0, 200), at: this.now().toISOString() });
    if (had?.state !== 'broken') {
      await this.activity.warn('sign_in_problem', `The ${PLATFORM_NAME[platform]} sign-in for ${channel.name} stopped working, so nothing can be posted there until someone connects the account again (on the channel's page on the web). What was seen: ${reason}`, { channel: channel.name, platform: PLATFORM_NAME[platform] });
    }
  }
  async markFine(platform, channel) {
    const key = healthKey(platform, channel.id);
    const had = await this.db.kvGet(key, null);
    if (!had) return;
    await this.db.kvDel(key);
    if (had.state === 'broken') await this.activity.info('sign_in_ok', `The ${PLATFORM_NAME[platform]} sign-in for ${channel.name} works again.`, { channel: channel.name, platform: PLATFORM_NAME[platform] });
  }

  /** Health of every platform of one channel: { youtube: { state, text, account }, ... } */
  async accountsOf(channel) {
    const out = {};
    for (const p of PLATFORMS) {
      const token = await this.tokens.get(tokenKey(p, channel.id)).catch(() => null);
      const record = await this.db.kvGet(healthKey(p, channel.id), null);
      const h = accountHealth({ token, record, now: this.now().getTime(), warnDays: this.cfg.care.expiryWarnDays });
      out[p] = { ...h, account: channel[p] || '', on: channel.platformList.includes(p) };
    }
    return out;
  }

  /**
   * Ask each platform whether the saved sign-in still works (one light request per
   * account, once a day). A clear "no" marks the account broken; a network problem
   * changes nothing.
   */
  async checkAccounts() {
    let checked = 0; let broken = 0;
    for (const ch of (await this.library.liveChannels()).filter((c) => c.isActive)) {
      for (const p of ch.platformList) {
        const platform = this.platforms[p];
        if (!platform?.check || !platform.configured()) continue;
        const key = tokenKey(p, ch.id);
        const token = await this.tokens.get(key).catch(() => null);
        if (!token) continue;
        checked++;
        try {
          await platform.check({ token, onToken: (next) => this.library.keepToken(this.tokens, ch.id, key, next) });
          await this.markFine(p, ch);
        } catch (err) {
          const why = explain(err, p);
          if (why.kind === 'auth') { broken++; await this.markBroken(p, ch, why.plain); }
        }
      }
    }
    return { checked, broken };
  }

  /**
   * Everything that needs a person, most serious first:
   *   [{ key, level, channel, channelId, platform, videoId?, kind?, text }]
   * kind: 'hold', 'checking', 'failed', 'draft' (the rest are account and queue notes).
   */
  async attention() {
    // a removed channel needs nothing from anyone: it and its videos are left out
    const [channels, videos, allUps] = await Promise.all([this.library.liveChannels(), this.library.videos(), this.library.uploads().catch(() => [])]);
    const upsOf = new Map();
    for (const u of allUps) upsOf.set(u.video_id, [...(upsOf.get(u.video_id) || []), u]);
    const items = [];
    const per = Math.max(1, this.cfg.schedule.perChannelPerDay || 1);
    const nowMs = this.now().getTime();
    const keepMs = (this.cfg.care.failedAlertDays ?? 14) * 86400_000;
    const dismissed = await this.db.kvGet(DISMISSED, {}).catch(() => ({})) || {};
    // When did each video last fail? (the newest failed or unclear try) A dismissed
    // reminder comes back only after a failure newer than the dismissal.
    const lastBad = new Map();
    if (Object.keys(dismissed).length) {
      for (const u of allUps) {
        if (!['failed', 'unconfirmed', 'sending'].includes(u.status)) continue;
        const t = Date.parse(u.finished || u.started || '') || 0;
        if (t > (lastBad.get(u.video_id) || 0)) lastBad.set(u.video_id, t);
      }
    }
    const today = this.library.clock().day;
    for (const ch of channels) {
      if (ch.isHeld) {
        const since = ch.hold_at ? formatDay(this.library.dayOf(ch.hold_at), today) : '';
        items.push({ key: `hold:${ch.id}`, kind: 'hold', quiet: true, level: 'error', channel: ch.name, channelId: ch.id, platform: '', text: `${ch.name}: ALL uploads are on hold${since ? ` since ${since.toLowerCase() === 'today' ? 'today' : since}` : ''}${ch.hold_by ? ` (${ch.hold_by})` : ''}. Nothing is sent until someone releases it.` });
      }
      // what a person still has to do about videos that went out: drafts to publish, tries to check
      for (const v of videos.filter((x) => x.channel_id === ch.id && ['posted', 'partial', 'failed'].includes(x.status))) {
        const st = videoState(v, upsOf.get(v.id) || [], { platforms: ch.platformList, accounts: ch });
        for (const l of st.lines.filter((x) => x.key === 'draft')) {
          // listed for FAILED_ALERT_DAYS after it was delivered, and not after someone tapped
          // "Stop reminding" (it stays a draft; it is never called public)
          const at = Date.parse(l.at || '') || 0;
          if (at && nowMs - at > keepMs) continue;
          // its own dismissal (key "<video>:draft"): stopping a failure reminder never hides a draft
          const off = dismissed[`${v.id}:draft`];
          if (off && Date.parse(off) >= at) continue;
          items.push({ key: `draft:${v.id}:${l.platform}`, kind: 'draft', quiet: true, level: 'warning', channel: ch.name, channelId: ch.id, videoId: v.id, platform: l.platform, text: `${ch.name}: "${v.title || v.episode}": ${l.label}. ${l.todo}` });
        }
        if (v.status === 'posted' && st.lines.some((x) => x.key === 'checking')) {
          items.push({ key: `check:${v.id}`, kind: 'checking', quiet: true, level: 'warning', channel: ch.name, channelId: ch.id, videoId: v.id, platform: '', text: `${ch.name}: "${v.title || v.episode}" needs checking on ${st.lines.filter((x) => x.key === 'checking').map((x) => PLATFORM_NAME[x.platform]).join(', ')}.` });
        }
      }
      // A video that did not post everywhere is listed for a while (FAILED_ALERT_DAYS, default 14),
      // not for ever, and not after someone dismissed it (until it fails again). Also for a
      // channel whose new planning is paused: what already went out still needs a person.
      for (const v of videos.filter((x) => x.channel_id === ch.id && ['partial', 'failed'].includes(x.status))) {
        const at = Date.parse(v.updated || '') || 0;
        if (nowMs - at > keepMs) continue;
        if (dismissed[v.id] && Date.parse(dismissed[v.id]) >= (lastBad.get(v.id) || at)) continue;
        const st = videoState(v, upsOf.get(v.id) || [], { platforms: ch.platformList, accounts: ch });
        const check = st.lines.filter((x) => x.key === 'checking').map((x) => PLATFORM_NAME[x.platform]);
        const failed = st.lines.filter((x) => ['failed', 'skipped'].includes(x.key)).map((x) => PLATFORM_NAME[x.platform]);
        if (!check.length && !failed.length) continue; // only drafts or practice left: said above
        const text = check.length
          ? `${ch.name}: "${v.title || v.episode}" needs checking on ${check.join(', ')}${failed.length ? ` and failed on ${failed.join(', ')}` : ''}. Open it.`
          : `${ch.name}: "${v.title || v.episode}" failed on ${failed.join(', ')}. Open it to retry.`;
        // `quiet`: shown everywhere, but never a reason for a LINE push of its own. Only what
        // made a push before this round still does (a paused channel's videos did not).
        // what Round 2 brought (a copy held for checking, a platform skipped because of a hold)
        // is never a reason for a push either: only real failures and unclear tries are
        const rowOf = new Map((upsOf.get(v.id) || []).map((u) => [u.platform, u]));
        const calm = st.lines.filter((x) => ['checking', 'failed', 'skipped'].includes(x.key)).every((x) => {
          const u = rowOf.get(x.platform);
          return u?.status === 'held' || (u?.status === 'skipped' && /on hold|channel was removed/i.test(String(u.error || '')));
        });
        items.push({ key: `failed:${v.id}`, kind: check.length ? 'checking' : 'failed', ...(ch.isActive && !calm ? {} : { quiet: true }), level: 'error', channel: ch.name, channelId: ch.id, videoId: v.id, platform: '', text });
      }
      if (!ch.isActive) continue;
      if (!ch.platformList.length) {
        items.push({ key: `noplat:${ch.id}`, level: 'warning', channel: ch.name, channelId: ch.id, platform: '', text: `${ch.name} has no platforms switched on, so nothing can be posted.` });
      }
      const acc = await this.accountsOf(ch);
      for (const p of ch.platformList) {
        const a = acc[p];
        const name = PLATFORM_NAME[p];
        if (a.state === 'none') items.push({ key: `none:${p}:${ch.id}`, level: 'warning', channel: ch.name, channelId: ch.id, platform: p, text: `${ch.name}: no ${name} account is connected.` });
        if (a.state === 'broken' || a.state === 'expired') items.push({ key: `broken:${p}:${ch.id}`, level: 'error', channel: ch.name, channelId: ch.id, platform: p, text: `${ch.name}: the ${name} sign-in stopped working. Connect it again.` });
        if (a.state === 'expiring') items.push({ key: `expiring:${p}:${ch.id}`, level: 'warning', channel: ch.name, channelId: ch.id, platform: p, text: `${ch.name}: ${a.text.replace('the sign-in', `the ${name} sign-in`)}. Connect it again before then.` });
      }
      const mine = videos.filter((v) => v.channel_id === ch.id);
      const queued = mine.filter((v) => v.status === 'queued').length;
      let waiting = queued;
      if (ch.isAuto) {
        // A channel that posts by itself: a day on which it posted nothing is said out loud
        // (the one thing here that may cause a push), and so is what keeps a folder waiting.
        const rec = await this.library.missed(ch).catch(() => null);
        if (rec) {
          items.push({ key: `missed:${ch.id}:${rec.day}`, kind: 'missed', level: 'error', channel: ch.name, channelId: ch.id, platform: '', text: `${ch.name} posted nothing ${rec.day === today ? 'today' : 'yesterday'}: ${missedWords(rec, ch, this.cfg.schedule.autoLateHours)}.` });
        }
        const { inOrder, waits } = this.library.autoOrder(ch, mine);
        for (const w of waits.slice(0, 3)) {
          const f = folderName(folderOf(w.video));
          items.push({ key: `notready:${w.video.id}`, kind: 'notready', quiet: true, level: 'warning', channel: ch.name, channelId: ch.id, videoId: w.video.id, platform: '', text: w.why === 'copy'
            ? `${ch.name}: "${w.video.title || w.video.episode}" looks like a second copy of an episode that was already sent, so "${f}" waits. Open it: pick a day for it, or tap "Don't post this one".`
            : `${ch.name}: "${w.video.title || w.video.episode}" has no post text in Drive, so "${f}" waits: nothing after it is posted by itself. Add its post.txt.` });
        }
        // only what it can really post by itself counts as "left"
        waiting = inOrder.length;
        if (!waiting && queued) items.push({ key: `stuck:${ch.id}`, level: 'error', channel: ch.name, channelId: ch.id, platform: '', text: `${ch.name} has nothing it can post by itself: ${queued} video${queued === 1 ? ' waits' : 's wait'} in Drive, but none is ready.` });
      }
      const days = Math.floor(waiting / per);
      if (days <= this.cfg.care.lowQueueDays && (waiting || !queued)) {
        items.push({
          key: waiting ? `low:${ch.id}` : `empty:${ch.id}`, level: waiting ? 'warning' : 'error', channel: ch.name, channelId: ch.id, platform: '',
          text: waiting ? `${ch.name} has only ${waiting} video${waiting === 1 ? '' : 's'} left in Drive (about ${days} day${days === 1 ? '' : 's'}).` : `${ch.name} has no videos left in Drive.`,
        });
      }
    }
    const rank = { error: 0, warning: 1, info: 2 };
    return items.sort((a, b) => rank[a.level] - rank[b.level]);
  }

  /** Numbers for the daily summary: what happened yesterday, what is planned, what is waiting. */
  async summary() {
    const { day } = this.library.clock();
    const yesterday = addDays(day, -1);
    const [channels, videos, uploads] = await Promise.all([this.library.liveChannels(), this.library.videos(), this.library.uploads()]);
    const dayOf = (iso) => (iso ? this.library.dayOf(iso) : '');
    const rows = channels.map((ch) => {
      const mine = videos.filter((v) => v.channel_id === ch.id);
      const ids = new Set(mine.map((v) => v.id));
      const all = uploads.filter((u) => ids.has(u.video_id));
      const ups = all.filter((u) => dayOf(u.finished) === yesterday);
      return {
        id: ch.id, name: ch.name, color: ch.color, active: ch.isActive, time: ch.time, hold: ch.isHeld, practice: ch.isPractice,
        // "published" counts only what is really public: what went out public yesterday, plus
        // drafts a person made public yesterday. A draft waiting in the TikTok inbox is not.
        posted: all.filter((u) => isPublished(u) && (u.published_at ? dayOf(u.published_at) === yesterday : dayOf(u.finished) === yesterday)).length,
        // every draft still to finish, however old (the same list as "@<name> drafts")
        drafts: all.filter(isDraft).length,
        practiced: ups.filter(nothingSent).length,
        failed: ups.filter((u) => ['failed', 'unconfirmed', 'held'].includes(u.status)).length,
        today: mine.filter((v) => v.plan_date === day && ['proposed', 'approved', 'uploading'].includes(v.status)).length,
        waiting: mine.filter((v) => v.status === 'queued').length,
      };
    });
    const attention = await this.attention();
    return { day, yesterday, channels: rows, attention };
  }
}
