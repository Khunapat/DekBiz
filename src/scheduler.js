// Cloud Scheduler calls /cron/tick every hour on the hour (one job = free tier).
//   every tick   re-read Drive (no pushes), then upload approved videos whose time has come
//                and report in the group (one push per tick that uploaded something)
//   REVIEW_HOUR  (08:00) yesterday's unanswered videos go back to the queue, today's
//                videos are picked and posted to the group as one card (one push)
// The review runs at most once a day, so retries and extra calls are safe.

import { zonedClock } from './dates.js';
import * as F from './flex.js';

const STUCK_MS = 70 * 60_000;

export class Scheduler {
  constructor({ cfg, db, line, bot, library, publisher, members, now = () => new Date() }) {
    Object.assign(this, { cfg, db, line, bot, library, publisher, members, now });
  }

  async tick({ force = null } = {}) {
    const now = this.now();
    const { hour, day } = zonedClock(this.cfg.timeZone, now);
    const out = { hour };
    out.drive = await this.library.sync().catch((err) => ({ error: String(err?.message || err) }));
    out.unstuck = await this.unstick();

    const key = `ran:review:${day}`;
    if (force === 'review' || (hour === this.cfg.schedule.reviewHour && !(await this.db.kvGet(key, false)))) {
      await this.db.kvSet(key, true);
      out.review = await this.review().catch((err) => { console.error('review failed', err?.message || err); return { error: String(err?.message || err) }; });
    }
    const due = await this.library.due();
    if (due.length) out.uploads = await this.publishAndReport(due.map((v) => v.id), 'schedule');
    return out;
  }

  async review() {
    const { skipped, today } = await this.library.planToday();
    const group = await this.members.teamGroup();
    const waiting = today.filter((v) => v.status === 'proposed');
    if (!group) return { planned: today.length, sent: false, why: 'no team group' };
    if (!waiting.length) return { planned: today.length, sent: false, why: 'nothing to review' };
    const msg = await this.bot.todayMessage({ skipped });
    const sent = await this.line.push(group, msg, { kind: 'review' });
    return { planned: today.length, waiting: waiting.length, sent };
  }

  /** Upload each video (one after another) and post one report card. */
  async publishAndReport(ids, by) {
    const reports = [];
    for (const id of ids) {
      try {
        const r = await this.publisher.publish(id, { by });
        if (!r.busy) reports.push(r);
      } catch (err) {
        console.error('publish failed', id, err?.message || err);
        await this.library.db.update('Videos', 'id', id, { status: 'failed', note: String(err?.message || err).slice(0, 200) });
      }
    }
    if (!reports.length) return { uploaded: 0 };
    const failed = reports.some((r) => r.video.status !== 'posted');
    const group = await this.members.teamGroup();
    let sent = false;
    if (group && (this.cfg.reportMode === 'all' || failed)) {
      sent = await this.line.push(group, F.reportMessage(reports), { kind: 'report', essential: failed });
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
      }
    }
    return n;
  }
}
