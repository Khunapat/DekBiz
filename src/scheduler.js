// Cloud Scheduler calls /cron/tick every hour on the hour (one job = free tier).
//   every tick   re-read Drive (no pushes), then upload approved videos whose time has come
//                and report in the group (one push per tick that uploaded something)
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
import { scanSentence } from './actions.js';
import { quietActivity } from './activity.js';

const STUCK_MS = 70 * 60_000;
const ALERT_AGAIN_DAYS = 3;

export class Scheduler {
  constructor({ cfg, db, line, bot, library, publisher, members, activity = quietActivity, care = null, now = () => new Date() }) {
    Object.assign(this, { cfg, db, line, bot, library, publisher, members, activity, care, now });
  }

  async tick({ force = null } = {}) {
    const now = this.now();
    const { hour, day } = zonedClock(this.cfg.timeZone, now);
    const out = { hour };
    out.drive = await this.library.sync().catch((err) => ({ error: String(err?.message || err) }));
    await this.noteScan(out.drive);
    await this.library.ensureColors().catch(() => 0);
    out.unstuck = await this.unstick();
    await this.db.kvUpdate('stats:ticks', (s) => ({ since: s?.since || now.toISOString(), n: (s?.n || 0) + 1 }), null).catch(() => {});

    const key = `ran:review:${day}`;
    if (force === 'review' || (hour === this.cfg.schedule.reviewHour && !(await this.db.kvGet(key, false)))) {
      await this.db.kvSet(key, true);
      out.daily = await this.daily().catch(async (err) => {
        await this.activity.error('cron_error', `The daily jobs (account check, summary, log archive) failed: ${err?.message || err}`, { chat: 'schedule' });
        return { error: String(err?.message || err) };
      });
      out.review = await this.review(out.daily).catch(async (err) => {
        await this.activity.error('cron_error', `The morning review card could not be made or sent: ${err?.message || err}`, { chat: 'schedule' });
        return { error: String(err?.message || err) };
      });
    }
    const due = await this.library.due();
    if (due.length) out.uploads = await this.publishAndReport(due.map((v) => v.id), 'schedule');
    return out;
  }

  /** Log a Drive scan only when it found something or failed (an empty scan is just counted). */
  async noteScan(r) {
    if (!r || r.skipped || r.busy) return;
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
    const failed = s.channels.reduce((n, c) => n + c.failed, 0);
    const needs = s.attention.filter((a) => a.level !== 'info');
    const perChannel = s.channels.map((c) => `${c.name}: ${c.posted} posted, ${c.failed} failed, ${c.waiting} waiting${c.active ? '' : ' (paused)'}`).join('; ');
    await this.activity.log({
      // a summary is never an error row itself: the things it lists have their own rows
      level: needs.length ? 'warning' : 'info',
      action: 'daily_summary', chat: 'schedule',
      detail: `Daily summary for ${s.yesterday}: ${ticks?.n ?? 0} hourly checks ran since the last summary. `
        + `${posted} upload${posted === 1 ? '' : 's'} worked and ${failed} failed. ${perChannel || 'No channels yet'}. `
        + `${checks.checked} account sign-in${checks.checked === 1 ? '' : 's'} checked, ${checks.broken} not working. `
        + (needs.length ? `Needs attention: ${needs.map((a) => a.text).join(' ')}` : 'Nothing needs attention.'),
    });
    await this.activity.archive(this.cfg.care.logKeepDays, { pauseMs: this.cfg.claimPauseMs ?? 0 });
    return { summary: s, checks: ticks?.n ?? null, needs };
  }

  async review(daily = null) {
    const { skipped, today } = await this.library.planToday();
    const group = await this.members.teamGroup();
    const waiting = today.filter((v) => v.status === 'proposed');
    if (skipped) await this.activity.info('review_sent', `${skipped} video${skipped === 1 ? '' : 's'} from yesterday got no answer and went back to the queue.`, { chat: 'schedule' });
    const mode = this.cfg.care.dailySummary;
    const summaryCard = daily?.summary && mode !== 'off' ? F.summaryMessage(daily.summary, { checks: daily.checks }) : null;
    if (!group) return { planned: today.length, sent: false, why: 'no team group' };
    if (!waiting.length) {
      // No review card today. The summary goes out alone only when it is worth a push.
      let sentSummary = false;
      if (summaryCard && (mode === 'always' || await this.worthAlerting(daily.needs))) {
        sentSummary = await this.line.push(group, summaryCard, { kind: 'summary' }).catch(async (err) => {
          await this.activity.error('push_failed', `LINE did not accept the daily summary card, so it was not sent: ${err?.message || err}`, { chat: 'schedule' });
          return false;
        });
      }
      if (sentSummary) {
        await this.rememberAlerts(daily.needs);
        await this.activity.info('alert', `Sent the daily summary card to the LINE group on its own (no videos to review today) because something needs attention: ${daily.needs.map((a) => a.text).join(' ') || 'daily summary is set to always'}`, { chat: 'schedule' });
      }
      return { planned: today.length, sent: false, why: 'nothing to review', summary: sentSummary };
    }
    const msg = await this.bot.todayMessage({ skipped });
    // The summary card rides along in the same push. If LINE turns the pair down, the
    // review card must still go out: it is sent again on its own.
    let withSummary = !!summaryCard;
    let sent;
    try {
      sent = await this.line.push(group, [msg, summaryCard], { kind: 'review' });
    } catch (err) {
      if (!summaryCard) throw err;
      withSummary = false;
      await this.activity.error('push_failed', `LINE did not accept the review card together with the daily summary card (${err?.message || err}). The review card is sent again without the summary.`, { chat: 'schedule' });
      sent = await this.line.push(group, msg, { kind: 'review' });
    }
    if (sent) {
      if (daily?.needs && withSummary) await this.rememberAlerts(daily.needs);
      await this.activity.info('review_sent', `Sent the review card to the LINE group with ${waiting.length} video${waiting.length === 1 ? '' : 's'} to approve: ${waiting.map((v) => `"${v.title || v.episode}" (${v.channel}, ${v.plan_time})`).join(', ')}.${withSummary ? ' The daily summary card went with it.' : ''}`, { chat: 'schedule' });
    } else {
      await this.activity.warn('push_skipped', `The review card for ${waiting.length} video${waiting.length === 1 ? '' : 's'} was NOT sent: the month's LINE message allowance is nearly used up. The videos can still be approved on the web.`, { chat: 'schedule' });
    }
    return { planned: today.length, waiting: waiting.length, sent, summary: sent && withSummary };
  }

  /** A stand-alone alert is worth a push only when something is new, or was last said 3+ days ago. */
  async worthAlerting(needs = []) {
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

  /** Upload each video (one after another) and post one report card. */
  async publishAndReport(ids, by, { force = [] } = {}) {
    const reports = [];
    for (const id of ids) {
      try {
        const r = await this.publisher.publish(id, { by, force });
        if (!r.busy) reports.push(r);
      } catch (err) {
        // the error text may hold a link or a token from a platform: cleaned before it goes anywhere
        const why = this.activity.clean(err?.message || err, 200);
        console.error('publish failed', id, why);
        const v = await this.library.db.update('Videos', 'id', id, (cur) => (cur.status === 'uploading' ? { status: 'failed', note: why } : {})).catch(() => null);
        await this.activity.error('upload', `Posting "${v?.title || v?.episode || id}" stopped with an unexpected error: ${err?.message || err}. It is marked as not posted; someone can tap Retry.`, { channel: v?.channel || '', video: v ? `${v.title || v.episode} (${v.id})` : id, chat: by === 'schedule' ? 'schedule' : 'button' });
      }
    }
    if (!reports.length) return { uploaded: 0 };
    const failed = reports.some((r) => r.video.status !== 'posted');
    const group = await this.members.teamGroup();
    let sent = false;
    if (group && (this.cfg.reportMode === 'all' || failed)) {
      sent = await this.line.push(group, F.reportMessage(reports), { kind: 'report', essential: failed });
      if (!sent) await this.activity.warn('push_skipped', `The upload report card was NOT sent to LINE (the month's message allowance is used up). Results: ${reports.map((r) => `"${r.video.title || r.video.episode}" ${r.video.status}`).join(', ')}.`, { chat: 'schedule' });
    }
    return { uploaded: reports.length, failed, sent, results: reports.map((r) => ({ id: r.video.id, status: r.video.status })) };
  }

  /** An upload cut off by a restart stays 'uploading': after 70 min it becomes 'failed' (Retry works). */
  async unstick() {
    const nowMs = this.now().getTime();
    let n = 0;
    for (const v of await this.library.videos()) {
      if (v.status === 'uploading' && nowMs - Date.parse(v.updated || 0) > STUCK_MS) {
        n++;
        await this.library.db.update('Videos', 'id', v.id, { status: 'failed', note: 'upload was interrupted: tap Retry', updated: new Date(nowMs).toISOString() });
        await this.activity.error('upload_stuck', `"${v.title || v.episode}" was still marked as uploading after more than 70 minutes, so the upload was cut off (most likely the server restarted). It is now marked as not posted. A platform that was in the middle of sending will ask a person to check before it is sent again.`, { channel: v.channel, video: `${v.title || v.episode} (${v.id})`, chat: 'schedule' });
      }
    }
    return n;
  }
}
