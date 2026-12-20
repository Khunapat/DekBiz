// Cloud Scheduler calls /cron/tick every hour on the hour (one job = free tier).
//   every tick   re-read Drive (no pushes); AUTO-POST: for each channel in auto-post mode
//                whose post time has come, the bot approves the day's video itself (the
//                plan's pick: folder order and the days people decided by hand); then
//                upload approved videos whose time has come and report in the group (one
//                push per tick that uploaded something; the "Next up" card rides in it, and
//                so does the daily summary when the daily jobs ran in the same check)
//   REVIEW_HOUR  (08:00) yesterday's unanswered videos go back to the queue, today's
//                videos are picked and posted to the group as one card, together with the
//                short daily summary (same push, so the summary costs nothing extra).
//                The daily jobs also run here: check that every account's sign-in still
//                works, write the daily summary to the log, move old log rows to the archive.
// The review and the daily jobs run at most once a day, so retries and extra calls are safe.
//
// The log gets a row when something happens (new videos, a card sent, an upload,
// an error). An hourly check that finds nothing writes no row: it is counted, and
// the count goes into the daily summary row.

import { zonedClock } from './dates.js';
import * as F from './flex.js';
import { scanSentence, logResets, logKids } from './actions.js';
import { noteLast } from './health.js';
import { quietActivity } from './activity.js';
import { statusFrom, countedPlatforms, missedWords } from './library.js';
import { refused, lineSaid } from './line.js';
import { AUTO_BY, ORDER_WORD, folderOf, folderName, foldersOf } from './plan.js';
import { PLATFORM_NAME } from './states.js';
import { randomUUID } from 'node:crypto';

const STUCK_MS = 70 * 60_000;
const ALERT_AGAIN_DAYS = 3;

/**
 * Did this run end in a failure a person must hear about? As before Round 2: whenever the
 * video is not posted, except when EVERY platform of the channel has a result of this run
 * that is posted, held (the same file was posted there before) or skipped because of a hold
 * (or because the channel was removed during the run).
 * A platform with no result (a run stopped part-way by an error) is a failure, as before.
 */
export function isFailure(r) {
  if (r?.video?.status === 'posted') return false;
  const results = r?.results || [];
  const calm = (x) => x?.status === 'posted' || x?.status === 'held' || (x?.status === 'skipped' && /on hold|channel was removed/i.test(String(x.error || '')));
  const wanted = r?.channel?.platformList?.length ? r.channel.platformList : results.map((x) => x.platform);
  if (!wanted.length || !results.length) return true;
  return !wanted.every((p) => calm(results.find((x) => x.platform === p)));
}

export class Scheduler {
  constructor({ cfg, db, line, bot, library, publisher, members, activity = quietActivity, care = null, views = null, now = () => new Date() }) {
    Object.assign(this, { cfg, db, line, bot, library, publisher, members, activity, care, views, now });
  }

  async tick({ force = null } = {}) {
    const now = this.now();
    const { hour, day } = zonedClock(this.cfg.timeZone, now);
    const out = { hour };
    out.drive = await this.library.sync().catch((err) => ({ error: String(err?.message || err) }));
    await this.noteScan(out.drive).catch(() => {});
    await this.library.ensureColors().catch(() => 0);
    // Results the Sheet would not take earlier are written first, so unstick() judges
    // a video from rows that are up to date.
    if (this.publisher?.flush) out.unsaved = await this.publisher.flush().catch(() => null);
    out.unstuck = await this.unstick().catch(() => 0);
    // a status left behind by a race (a late result, a tap at the same moment as a run) is put right
    out.reconciled = await this.reconcile().catch(() => 0);
    await this.db.kvUpdate('stats:ticks', (s) => ({ since: s?.since || now.toISOString(), n: (s?.n || 0) + 1 }), null).catch(() => {});
    await noteLast(this.db, 'tick', now);

    const key = `ran:review:${day}`;
    // The morning card is made at the review hour, or at one of the next two hourly checks
    // if that one could not reach the Sheet (once a day: the Kv row says it was done).
    const late = hour - this.cfg.schedule.reviewHour;
    let morning = force === 'review';
    if (!morning && late >= 0 && late <= 2) {
      morning = await this.db.kvGet(key, false, { fresh: true }).then((done) => !done, async (err) => {
        await Promise.resolve(this.activity.error('cron_error', `Could not read whether the morning card was already made today (${this.activity.clean?.(err?.message || err, 200) ?? err}). It is tried again at the next hourly check.`, { chat: 'schedule' })).catch(() => {});
        return false;
      });
    }
    if (morning) {
      // Marked done BEFORE the card goes (never two cards). If the write's answer is an
      // error, read it back: it may have landed (then the card is ours to make now).
      morning = await this.db.kvSet(key, true).then(() => true, async (err) => {
        const landed = await this.db.kvGet(key, false, { fresh: true }).catch(() => false);
        if (!landed) await Promise.resolve(this.activity.error('cron_error', `Could not mark the morning card as made (${this.activity.clean?.(err?.message || err, 200) ?? err}). It is tried again at the next hourly check.`, { chat: 'schedule' })).catch(() => {});
        return landed === true;
      });
    }
    if (morning) {
      out.daily = await this.daily().catch(async (err) => {
        await this.activity.error('cron_error', `The daily jobs (account check, summary, log archive) failed: ${err?.message || err}`, { chat: 'schedule' });
        return { error: String(err?.message || err) };
      });
    }
    // Once, when auto-post arrives with an update: the channels that post for real are
    // switched to it (from tomorrow) and the group is told with one message.
    const started = await this.startAutoPost().catch(async (err) => {
      await Promise.resolve(this.activity.error('cron_error', `Auto-post could not be switched on for the channels: ${this.activity.clean?.(err?.message || err, 200) ?? err}. It is tried again at the next hourly check.`, { chat: 'schedule' })).catch(() => {});
      return null;
    });
    if (started) out.started = started;
    // Auto-post: the bot approves today's video of every channel in auto-post mode whose
    // time has come. No push: what it approved goes out below like any approved video.
    // First, a video that waited for a new look on an earlier day goes back to the queue.
    await this.library.autoTidy().catch(() => 0);
    out.auto = await this.autoPost().catch(async (err) => {
      await Promise.resolve(this.activity.error('cron_error', `Auto-post could not pick today's videos: ${this.activity.clean?.(err?.message || err, 200) ?? err}. It is tried again at the next hourly check.`, { chat: 'schedule' })).catch(() => {});
      return { approved: [], error: String(err?.message || err) };
    });
    if (morning) {
      // Uploads will be reported in this very check: the daily summary waits for that push
      // (it rides along there) instead of going out on its own.
      const later = this.cfg.reportMode === 'all' && (out.auto.approved.length > 0 || (await this.library.due().catch(() => [])).length > 0);
      out.review = await this.review(out.daily, { later }).catch(async (err) => {
        await this.activity.error('cron_error', `The morning review card could not be made or sent: ${err?.message || err}`, { chat: 'schedule' });
        return { error: String(err?.message || err) };
      });
    }
    const due = await this.library.due();
    const waits = !!out.review?.waits; // the daily summary was kept back for the report push
    if (due.length) out.uploads = await this.publishAndReport(due.map((v) => v.id), 'schedule', { next: true, daily: waits ? out.daily : null });
    // it found no report to ride on (nothing was uploaded after all, or the report was not sent): the old rule decides
    // (never after a report push with no answer from LINE: the summary may have arrived with it)
    if (waits && !out.uploads?.summary && !out.uploads?.unknown) out.summary = await this.summaryAlone(out.daily).catch(() => false);
    // views of what was published (src/views.js): after the uploads, read-only and quiet (no
    // log row, no push, never a sign-in problem); a failure here changes nothing else
    if (this.views) out.views = await this.views.refresh().catch(() => null);
    return out;
  }

  /** Log a Drive scan only when it found something or failed (an empty scan is just counted). */
  async noteScan(r) {
    if (!r || r.skipped || r.busy) return;
    if (!r.error) await noteLast(this.db, 'scan', this.now());
    // an approved video whose file or post text changed went back to waiting: one row each
    if (r.reset?.length) await logResets(this.activity, r.reset, { who: 'bot', chat: 'schedule' });
    if (r.kidsSwitched?.length) await logKids(this.activity, r.kidsSwitched, { who: 'bot', chat: 'schedule' });
    if (r.error) {
      // the same error every hour would flood the log: write it once per day
      const key = `scan_error:${zonedClock(this.cfg.timeZone, this.now()).day}`;
      if (await this.db.kvGet(key, false)) return;
      await this.db.kvSet(key, true);
      await this.activity.error('scan', `The hourly Drive check could not read the folder: ${r.error} (this is logged once a day while it lasts).`, { chat: 'schedule' });
      return;
    }
    if (r.added || r.missing || r.newChannels?.length) await this.activity.info('scan', scanSentence(r, 'The hourly Drive check found changes.'), { chat: 'schedule' });
  }

  /** Once a day: check accounts, write the summary row, tidy the log. Returns the summary for the card. */
  async daily() {
    if (!this.care) return null;
    const checks = await this.care.checkAccounts().catch(() => ({ checked: 0, broken: 0 }));
    const s = await this.care.summary();
    const ticks = await this.db.kvGet('stats:ticks', null);
    await this.db.kvDel('stats:ticks').catch(() => {});
    const posted = s.channels.reduce((n, c) => n + c.posted, 0);
    const drafts = s.channels.reduce((n, c) => n + (c.drafts || 0), 0);
    const failed = s.channels.reduce((n, c) => n + c.failed, 0);
    const needs = s.attention.filter((a) => a.level !== 'info');
    // views gained in the last 7 days, per channel (only in this row: the card is not changed)
    const views = this.views ? await this.views.weekLine().catch(() => '') : '';
    const perChannel = s.channels.map((c) => `${c.name}: ${c.posted} published, ${c.drafts || 0} draft${c.drafts === 1 ? '' : 's'} to finish, ${c.failed} failed or to check, ${c.waiting} waiting${c.hold ? ' (ALL UPLOADS ON HOLD)' : c.active ? '' : ' (new planning paused)'}${c.practice ? ' (practice mode)' : ''}`).join('; ');
    await this.activity.log({
      // a summary is never an error row itself: the things it lists have their own rows
      level: needs.length ? 'warning' : 'info',
      action: 'daily_summary', chat: 'schedule',
      detail: `Daily summary for ${s.yesterday}: ${ticks?.n ?? 0} hourly checks ran since the last summary. `
        + `${posted} upload${posted === 1 ? '' : 's'} published, ${failed} failed or to check; ${drafts} draft${drafts === 1 ? '' : 's'} still to finish in the app (all days). ${perChannel || 'No channels yet'}. `
        + `${checks.checked} account sign-in${checks.checked === 1 ? '' : 's'} checked, ${checks.broken} not working. `
        + (needs.length ? `Needs attention: ${needs.map((a) => a.text).join(' ')}` : 'Nothing needs attention.')
        + (views ? ` Views gained in the last 7 days: ${views}.` : ''),
    });
    await this.activity.archive(this.cfg.care.logKeepDays, { pauseMs: this.cfg.claimPauseMs ?? 0 });
    return { summary: s, checks: ticks?.n ?? null, needs };
  }

  /**
   * Once after the update that brings auto-post (Library.startAutoPost): one log row and one
   * message to the group saying which channels post by themselves from tomorrow, at what
   * time, and how to change or stop it. One push, once (one message per person in the group).
   * If it cannot be pushed, it is said with the next reply instead.
   */
  async startAutoPost() {
    const r = await this.library.startAutoPost();
    if (!r) return null;
    if (!r.on.length && !r.off.length) { await r.done(); return null; }
    const videos = await this.library.videos().catch(() => []);
    const foldersText = (ch) => {
      const fs = foldersOf(videos.filter((v) => v.channel_id === ch.id && v.status === 'queued')).filter((f) => f.name);
      return fs.length > 1 ? `, ${fs.length} folders take turns (${fs.slice(0, 5).map((f) => F.clip(f.name, 24)).join(', ')}${fs.length > 5 ? ', …' : ''})` : '';
    };
    const where = (ch) => ch.platformList.filter((p) => ch[p]).map((p) => PLATFORM_NAME[p]).join(', ');
    const onLines = r.on.map(({ channel: ch, was }) => `• ${ch.name}: every day at ${ch.time}${was ? ` (was ${was})` : ''} to ${where(ch)}${foldersText(ch)}${ch.isForKids ? ', made for kids' : ''}`);
    const offLines = r.off.map(({ channel: ch, why }) => `• ${ch.name}: still asks for an approval (${why})`);
    // the group was already told by an earlier try of this step (only marking it finished failed then)
    if (r.told) { await r.done(); return { ...r, told: true }; }
    await Promise.resolve(this.activity.warn('settings', `Auto-post was switched on with this update. From ${r.from || 'now'} these channels post by themselves, with no approval: ${r.on.map(({ channel: ch, was }) => `${ch.name} at ${ch.time}${was ? ` (was ${was})` : ''}`).join(', ') || 'none'}.${r.off.length ? ` Left on approval: ${r.off.map(({ channel: ch, why }) => `${ch.name} (${why})`).join(', ')}.` : ''} Each channel has an Auto-post switch in its Settings on the web.`, { who: 'bot', chat: 'schedule' })).catch(() => {});
    if (!r.on.length) { await r.done(); return r; }
    const name = this.bot?.brand?.name || 'The bot';
    const cmd = (c) => this.bot?.brand?.cmd?.(c) || c;
    const text = [
      `📣 New: ${name} now posts by itself.`,
      'From tomorrow these channels post their next video every day. Nobody has to tap Approve:',
      ...onLines,
      ...(offLines.length ? ['Not changed:', ...offLines] : []),
      'After each post you get one card: what went out and what is next.',
      `To pick another video or folder for a day, or to skip a day: type "${cmd('plan')}" or open the Calendar on the web.`,
      'To stop it for a channel: its Settings on the web > Auto-post. TikTok still arrives as a draft someone has to publish in the app.',
    ].join('\n').slice(0, 4500);
    const group = await this.members.teamGroup().catch(() => null);
    await r.telling();
    const sent = group ? await this.line.push(group, F.textMsg(text), { kind: 'notice' }).catch(() => false) : false;
    if (!sent) await Promise.resolve(this.bot?.queueNotice?.(text)).catch(() => {});
    // only now is the step finished: cut short before this, it is done again at the next check
    await r.done();
    return { ...r, told: !!sent };
  }

  /**
   * For every channel in auto-post mode whose post time has come (and for the next
   * AUTO_LATE_HOURS hourly checks, if that one failed): approve today's pick as the bot, with
   * the same fingerprint a person's approval gets, planned for this minute. Nothing else
   * changes: due(), the claim and the publisher treat it like any approved video (hold,
   * practice, removed, duplicates, the last look at Drive). One log row per video. No push.
   * Returns { approved: [ids], waiting: [channel names whose video is still settling] }.
   */
  async autoPost() {
    const out = { approved: [], waiting: [], missed: [] };
    // read fresh: a hold, a pause or auto-post switched off a moment ago counts
    const channels = (await this.library.liveChannels({ fresh: true })).filter((c) => c.isAuto);
    for (const ch of channels) {
      let r;
      try { r = await this.library.autoPicks(ch); } catch (err) {
        await Promise.resolve(this.activity.error('cron_error', `Auto-post could not pick today's video for ${ch.name}: ${this.activity.clean?.(err?.message || err, 200) ?? err}. It is tried again at the next hourly check.`, { chat: 'schedule', channel: ch.name })).catch(() => {});
        continue;
      }
      if (r.why === 'settling') out.waiting.push(ch.name);
      // the day's window is over and nothing went out, though nobody chose that: said once, in the log and (not quietly) in the next summary
      if (['late', 'not time'].includes(r.why)) {
        const rec = await this.library.noteMissed(ch).catch(() => null);
        if (rec) {
          out.missed.push(ch.name);
          const today = rec.day === this.library.clock().day;
          await Promise.resolve(this.activity.warn('auto_post', `Nothing was posted for ${ch.name} ${today ? 'today' : 'yesterday'}: ${missedWords(rec, ch, this.cfg.schedule.autoLateHours)}. Auto-post carries on ${today ? 'tomorrow' : 'today'} at ${ch.time}.`, { who: 'bot', chat: 'schedule', channel: ch.name })).catch(() => {});
        }
      }
      for (const pick of r.picks) {
        let a;
        try { a = await this.library.approve(pick.video.id, AUTO_BY, { now: true }); } catch (err) {
          await Promise.resolve(this.activity.error('cron_error', `Auto-post could not approve "${pick.video.title || pick.video.episode}" for ${ch.name}: ${this.activity.clean?.(err?.message || err, 200) ?? err}. Nothing was sent; it is tried again at the next hourly check.`, { chat: 'schedule', channel: ch.name })).catch(() => {});
          continue;
        }
        if (!a.ok || a.same) continue;
        out.approved.push(a.video.id);
        const v = a.video;
        const f = folderName(folderOf(v));
        const why = pick.source === 'pin' ? `picked for today by ${pick.pin?.by || 'someone'}`
          : pick.source === 'folder' ? `the next one of the folder "${f}", which ${pick.pin?.by || 'someone'} picked for today`
            : pick.source === 'again' ? 'it had changed just before it was sent, so it was looked at again'
              : `${ORDER_WORD[ch.folderOrder].toLowerCase()}: folder "${f}"`;
        const stale = r.stale && pick.source === 'auto' ? ` What ${r.stale.by || 'someone'} had picked for today could not be used (it was posted, removed or has nothing left), so the folder order chose.` : '';
        const where = ch.platformList.map((p) => PLATFORM_NAME[p]).join(', ') || 'no platform yet';
        await Promise.resolve(this.activity.info('auto_post', `Auto-post chose "${v.title || v.episode}" for ${ch.name} today (${why}) and approved it by itself. It goes out now to ${where}.${stale}`, { who: 'bot', chat: 'schedule', channel: ch.name, video: `${v.title || v.episode} (${v.id})` })).catch(() => {});
      }
    }
    return out;
  }

  /**
   * The morning card for channels that need an approval. `later`: an upload report goes out
   * in this same check, so when there is no review card the daily summary waits for that
   * push ({ waits: true }) instead of going alone.
   */
  async review(daily = null, { later = false } = {}) {
    const { skipped, today } = await this.library.planToday();
    const group = await this.members.teamGroup();
    // a channel in auto-post mode is never on the morning card: its video is approved by the bot
    const auto = new Set((await this.library.liveChannels().catch(() => [])).filter((c) => c.isAuto).map((c) => c.id));
    const waiting = today.filter((v) => v.status === 'proposed' && !auto.has(v.channel_id));
    if (skipped) await this.activity.info('review_sent', `${skipped} video${skipped === 1 ? '' : 's'} from yesterday got no answer and went back to the queue.`, { chat: 'schedule' });
    const mode = this.cfg.care.dailySummary;
    const summaryCard = daily?.summary && mode !== 'off' ? F.summaryMessage(daily.summary, { checks: daily.checks }) : null;
    if (!group) return { planned: today.length, sent: false, why: 'no team group' };
    if (!waiting.length) {
      // No review card today. The summary rides in the upload report of this check when
      // there is one; otherwise it goes out alone only when it is worth a push.
      if (later && summaryCard) return { planned: today.length, sent: false, why: 'nothing to review', summary: false, waits: true };
      const sentSummary = await this.summaryAlone(daily);
      return { planned: today.length, sent: false, why: 'nothing to review', summary: sentSummary };
    }
    const msg = await this.bot.todayMessage({ skipped, only: (v) => !auto.has(v.channel_id) });
    // The summary card rides along in the same push. If LINE itself turns the pair
    // down (a 4xx), the review card must still go out: it is sent again on its own.
    // Any other trouble (no answer, LINE busy) is tried once more with the SAME retry
    // key, so LINE delivers it at most once even if the first try had arrived.
    let withSummary = !!summaryCard;
    let sent;
    const retryKey = randomUUID();
    let err = null;
    try {
      sent = await this.line.push(group, [msg, summaryCard], { kind: 'review', retryKey });
    } catch (e) { err = e; }
    if (err && !refused(err)) {
      // no clear answer: the same push again, same key (LINE drops it if the first one arrived)
      try { sent = await this.line.push(group, [msg, summaryCard], { kind: 'review', retryKey }); err = null; } catch (e) { err = e; }
    }
    let plain = false;
    if (err) {
      // LINE turned the pair down (it cannot have delivered it): the review card goes alone
      if (!refused(err)) throw err;
      withSummary = false;
      if (summaryCard) {
        await this.activity.error('push_failed', `LINE did not accept the review card together with the daily summary card (${this.activity.clean(lineSaid(err), 300)}). The review card is sent again without the summary.`, { chat: 'schedule' });
        try { sent = await this.line.push(group, msg, { kind: 'review' }); err = null; } catch (e) { err = e; }
      }
      if (err) {
        // LINE turned the card itself down (a refused push is not delivered and costs nothing):
        // a short text with the videos goes instead, so the team still hears about them and
        // can approve on the web. Without it one bad card stopped every upload (Dec 2026).
        if (!refused(err)) throw err;
        const why = this.activity.clean(lineSaid(err), 300);
        try {
          sent = await this.line.push(group, F.reviewText(waiting, { skipped }), { kind: 'review' });
        } catch (e) {
          // not even the text (the bot left the group, a token problem...): one row says both
          await this.activity.error('push_failed', `LINE did not accept the review card (${why}), nor the short text sent in its place (${this.activity.clean(lineSaid(e), 300)}). The ${waiting.length} video${waiting.length === 1 ? "" : "s"} to approve can still be approved on the web.`, { chat: 'schedule' });
          return { planned: today.length, waiting: waiting.length, sent: false, summary: false, error: String(e?.message || e) };
        }
        await this.activity.error('push_failed', `LINE did not accept the review card (${why}).${sent ? ' A short text message with the videos to approve was sent instead; they can be approved on the web.' : ''}`, { chat: 'schedule' });
        plain = true;
      }
    }
    if (sent) {
      if (daily?.needs && withSummary) await this.rememberAlerts(daily.needs);
      await this.activity.info('review_sent', `Sent the review ${plain ? 'text (the card was refused by LINE)' : 'card'} to the LINE group with ${waiting.length} video${waiting.length === 1 ? '' : 's'} to approve: ${waiting.map((v) => `"${v.title || v.episode}" (${v.channel}, ${v.plan_time})`).join(', ')}.${withSummary ? ' The daily summary card went with it.' : ''}`, { chat: 'schedule' });
    } else {
      await this.activity.warn('push_skipped', `The review card for ${waiting.length} video${waiting.length === 1 ? '' : 's'} was NOT sent: the month's LINE message allowance is nearly used up. The videos can still be approved on the web.`, { chat: 'schedule' });
    }
    return { planned: today.length, waiting: waiting.length, sent, summary: sent && withSummary, ...(plain ? { plain: true } : {}) };
  }

  /**
   * The daily summary card on its own (a day with no review card and no report to ride on):
   * only when it is worth a push (something new needs attention, or DAILY_SUMMARY=always).
   * Returns whether it was sent.
   */
  async summaryAlone(daily = null) {
    const mode = this.cfg.care.dailySummary;
    if (!daily?.summary || mode === 'off') return false;
    const group = await this.members.teamGroup().catch(() => null);
    if (!group || !(mode === 'always' || await this.worthAlerting(daily.needs))) return false;
    const sent = await this.line.push(group, F.summaryMessage(daily.summary, { checks: daily.checks }), { kind: 'summary' }).catch(async (err) => {
      await this.activity.error('push_failed', `LINE did not accept the daily summary card, so it was not sent: ${this.activity.clean(lineSaid(err), 300)}`, { chat: 'schedule' });
      return false;
    });
    if (sent) {
      await this.rememberAlerts(daily.needs);
      await this.activity.info('alert', `Sent the daily summary card to the LINE group on its own (no videos to review today) because something needs attention: ${daily.needs.map((a) => a.text).join(' ') || 'daily summary is set to always'}`, { chat: 'schedule' });
    }
    return !!sent;
  }

  /** A stand-alone alert is worth a push only when something is new, or was last said 3+ days ago. */
  async worthAlerting(needs = []) {
    // Only what made a push before Round 2 still does (Round 2 adds no new pushes). Drafts to
    // finish, a channel hold (set by the team itself), tries to check on a posted video and a
    // paused channel's videos are marked `quiet`: they ride along with the morning card and
    // show on the web and in LINE replies, but never send the summary card on their own.
    needs = needs.filter((a) => !a.quiet && !['draft', 'hold'].includes(a.kind));
    if (!needs.length) return false;
    const said = await this.db.kvGet('alerts:said', {});
    const today = Math.floor(this.now().getTime() / 86400_000);
    return needs.some((a) => !(a.key in said) || today - said[a.key] >= ALERT_AGAIN_DAYS);
  }
  async rememberAlerts(needs = []) {
    const today = Math.floor(this.now().getTime() / 86400_000);
    // only what still needs attention is kept, so a problem that comes back counts as new
    await this.db.kvSet('alerts:said', Object.fromEntries(needs.map((a) => [a.key, today])));
  }

  /**
   * Upload each video (one after another) and post one report card.
   * `next`: the "Next up" card (what the auto-post channels post next) rides in the same push.
   * `daily`: the daily jobs ran in this check and the summary card was kept back for this
   * push: it rides along too (read again, now that today's uploads are done).
   * One push whatever rides along. Returns { uploaded, failed, sent, summary, results }.
   */
  async publishAndReport(ids, by, { force = [], next = false, daily = null } = {}) {
    const reports = [];
    for (const id of ids) {
      try {
        const r = await this.publisher.publish(id, { by, force });
        if (!r.busy) reports.push(r);
      } catch (err) {
        // Only before the video was taken (publish never throws after that), so nothing
        // was sent and the video's status is NOT touched here: it may belong to another
        // run by now. A video left as "uploading" is sorted out by unstick().
        // The error text may hold a link or a token from a platform: cleaned before it goes anywhere.
        const why = this.activity.clean(err?.message || err, 200);
        console.error('publish failed', id, why);
        const v = await this.library.video(id).catch(() => null);
        await Promise.resolve(this.activity.error('upload', `Posting "${v?.title || v?.episode || id}" could not start: ${why}. Nothing was sent. ${v?.status === 'uploading' ? 'It may show as "uploading" until the bot sorts it out by itself (within about 70 minutes); then Retry works.' : v?.status === 'approved' ? 'It is tried again at the next hourly check.' : 'Someone can tap Retry.'}`, { channel: v?.channel || '', video: v ? `${v.title || v.episode} (${v.id})` : id, chat: by === 'schedule' ? 'schedule' : 'button' })).catch(() => {});
      }
    }
    if (!reports.length) return { uploaded: 0 };
    // A report counts as "something failed" (sent even near the month's limit, and on its own
    // when REPORT_MODE is failures) exactly as before Round 2: a copy held for checking, a
    // channel put on hold during the run and practice results are not failures.
    const failed = reports.some(isFailure);
    const group = await this.members.teamGroup().catch(() => null);
    let sent = false;
    let summary = false;
    let unknown = false;
    if (group && (this.cfg.reportMode === 'all' || failed)) {
      // The uploads are done whatever happens to this card: a LINE problem here is logged, not thrown.
      const results = reports.map((r) => `"${r.video.title || r.video.episode}" ${r.video.status}`).join(', ');
      const report = F.reportMessage(reports);
      // What rides along in the same push (it costs nothing more): what the auto-post
      // channels post next, and the daily summary when it was kept back for this report.
      const extras = [];
      if (next) {
        const up = await Promise.resolve(this.bot?.nextUpMessage?.()).catch(() => null);
        if (up) extras.push(up);
      }
      let summaryCard = null;
      if (daily?.summary && this.cfg.care.dailySummary !== 'off') {
        // a rider that cannot be made is left out: it never costs the report
        try {
          const s = this.care ? await this.care.summary().catch(() => daily.summary) : daily.summary;
          summaryCard = F.summaryMessage(s, { checks: daily.checks });
          extras.push(summaryCard);
        } catch { summaryCard = null; }
      }
      let rode = extras.length > 0;
      const row = (text) => Promise.resolve(this.activity.error('push_failed', text, { chat: 'schedule' })).catch(() => {});
      sent = await this.line.push(group, [report, ...extras], { kind: 'report', essential: failed }).catch(async (first) => {
        let err = first;
        if (refused(err) && extras.length) {
          // LINE turned the whole push down (nothing was delivered): the report card is tried
          // on its own before anything else, so a card that rides along never costs the report
          rode = false;
          try {
            const ok = await this.line.push(group, report, { kind: 'report', essential: failed });
            await row(`LINE did not accept the upload report together with the ${[next ? '"Next up" card' : '', summaryCard ? 'daily summary card' : ''].filter(Boolean).join(' and the ')} (${this.activity.clean(lineSaid(err), 300)}). The report card was sent again on its own.`);
            return ok;
          } catch (e) { err = e; }
        }
        const why = this.activity.clean(lineSaid(err), 300);
        if (!refused(err)) {
          rode = false;
          unknown = true; // no clear "no" from LINE: the push (and what rode in it) may have arrived
          await row(`The upload report card could not be sent to LINE (${why}). The uploads themselves are done: ${results}. See the web app for details.`);
          return null;
        }
        // LINE turned the card itself down (not delivered, costs nothing): the same news as a short text
        rode = false;
        let ok;
        try { ok = await this.line.push(group, F.reportText(reports), { kind: 'report', essential: failed }); } catch (e) {
          await row(`LINE did not accept the upload report card (${why}), nor the short text sent in its place (${this.activity.clean(lineSaid(e), 300)}). The uploads themselves are done: ${results}. See the web app for details.`);
          return null;
        }
        await row(`LINE did not accept the upload report card (${why}). The uploads themselves are done: ${results}.${ok ? ' A short text report was sent instead.' : ''}`);
        return ok;
      });
      if (sent === false) await this.activity.warn('push_skipped', `The upload report card was NOT sent to LINE (the month's message allowance is used up). Results: ${results}.`, { chat: 'schedule' });
      sent = !!sent;
      summary = sent && rode && !!summaryCard;
      if (summary) await this.rememberAlerts(daily.needs || []).catch(() => {});
    }
    return { uploaded: reports.length, failed, sent, summary, ...(unknown ? { unknown: true } : {}), results: reports.map((r) => ({ id: r.video.id, status: r.video.status })) };
  }

  /**
   * An upload cut off by a restart stays 'uploading'. After 70 min its status is
   * worked out from its upload rows (posted / partial / failed), so a video that did
   * reach every platform is not shown as failed. Retry works; a platform that was in
   * the middle of sending asks a person to check before it is sent again.
   */
  /** Put right a status left behind by a race, with one log row per video. */
  async reconcile() {
    const moved = (await this.library.reconcile?.()) || [];
    const word = { posted: 'done on every platform', partial: 'done on some platforms only', failed: 'not posted' };
    for (const { video: v, from, to } of moved) {
      await Promise.resolve(this.activity.info('status_fixed', `"${v.title || v.episode}" was marked as ${word[from]}, but its upload rows now show more: it is now marked as ${word[to]}. (A result was written down late, or someone said "It is there" while a try was running.)`, { channel: v.channel, video: `${v.title || v.episode} (${v.id})`, chat: 'schedule' })).catch(() => {});
    }
    return moved.length;
  }

  async unstick() {
    const nowMs = this.now().getTime();
    let n = 0;
    for (const v of await this.library.videos()) {
      if (v.status !== 'uploading' || nowMs - Date.parse(v.updated || 0) <= STUCK_MS) continue;
      if (this.publisher?.holdsUnsaved?.(v.id)) continue; // this copy knows the real result and writes it as soon as the Sheet takes it
      const ch = await this.library.channel(v.channel_id);
      const rows = await this.library.uploads(v.id, { fresh: true });
      const status = statusFrom(countedPlatforms(ch?.platformList, rows), rows);
      // only the very same stuck run (same stamp): a run that started since is left alone
      const r = await this.library.change(v.id, (cur) => (cur.status === 'uploading' && cur.updated === v.updated
        ? { status, note: status === 'posted' ? 'upload was interrupted after every platform had it' : 'upload was interrupted: tap Retry', updated: new Date(nowMs).toISOString() } : null));
      if (!r.ok || r.same) continue;
      n++;
      const said = status === 'posted' ? 'Every platform had already got it, so it is now marked as posted.'
        : status === 'partial' ? 'Some platforms had already got it, so it is now marked as posted on some platforms only.'
          : 'It is now marked as not posted.';
      await this.activity.error('upload_stuck', `"${v.title || v.episode}" was still marked as uploading after more than 70 minutes, so the upload was cut off (most likely the server restarted). ${said} A platform that was in the middle of sending will ask a person to check before it is sent again.`, { channel: v.channel, video: `${v.title || v.episode} (${v.id})`, chat: 'schedule' });
    }
    return n;
  }
}
