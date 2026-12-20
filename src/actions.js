// Everything a person can do to a video or a channel, in one place, so a tap on
// a LINE card and a click on the web do exactly the same thing and both are
// written to the activity log with the person's name.
//
// Each method returns { ok, text, video? / channel? }: `text` is one plain
// sentence saying what happened (shown in LINE and on the web).

import { PLATFORMS, PLATFORM_NAME, dupOk, fileChangedNote, isFileChanged, resetNote } from './library.js';
import { roundUpHour, isDayKey, isTime, formatDay, addDays } from './dates.js';
import { ORDERS, ORDER_WORD, PIN_KINDS, folderOf, folderName } from './plan.js';
import { sayChanges, isDraft, isPractice, nothingSent, isPublished, postSlot } from './states.js';
import { tokenKey } from './tokens.js';
import { normalizeColor } from './colors.js';
import { healthKey, DISMISSED } from './health.js';
import { quietActivity } from './activity.js';

const title = (v) => v?.title || v?.episode || 'the video';
const when = (v, today) => `${v.plan_date === today ? 'today' : formatDay(v.plan_date, today) || v.plan_date} at ${v.plan_time}`;
const ep = (v) => [v?.series, v?.episode].filter(Boolean).join(' · ');
/** "https://..." only: a link someone pasted, never anything else. */
export const cleanUrl = (u) => { const s = String(u || '').trim(); return /^https:\/\/[^\s<>"']{4,400}$/i.test(s) ? s : ''; };

/** One log row per video that went back to waiting for approval because something changed after the OK. */
export async function logResets(activity, resets = [], { who = 'bot', chat = 'schedule', cause = '' } = {}) {
  for (const { video: v, changes, by, where } of resets) {
    await Promise.resolve(activity.warn('approval_reset', `"${title(v)}" went back to waiting for approval: ${sayChanges(changes)} changed${where ? ` ${where}` : cause ? ` (${cause})` : ' in Drive'} after ${by || 'someone'} approved it. Nothing is posted until someone approves it again.`, { who, chat, channel: v.channel || '', video: `${title(v)} (${v.id})` })).catch(() => {});
  }
}

/** One plain log row per channel whose "Made for kids" cell was switched by hand in the Sheet. */
export async function logKids(activity, switched = [], { who = 'bot', chat = 'schedule' } = {}) {
  for (const { channel: c, on } of switched) {
    await Promise.resolve(activity[on ? 'info' : 'warn']('settings', `The for_kids cell of ${c.name} was changed in the Sheet: made for kids is now ${on ? 'ON (YouTube is told the videos are made for children: no comments, no personalised ads)' : 'OFF (YouTube is told the videos are not made for children)'}.`, { who, chat, channel: c.name || '' })).catch(() => {});
  }
}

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
  if (s === 'on hold') return 'All uploads for this channel are on hold. Release the hold on the channel\'s Settings first.';
  if (s === 'removed') return 'This channel was removed: nothing is planned or posted for it. It can be restored on the web (Help).';
  if (s === 'no plan tab') return 'This could not be saved just now: the Sheet\'s "Plan" tab is busy or not there yet (the bot adds it at its next start). Try again in a minute.';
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
  /**
   * A refusal in plain words. "Already posted" is said as it really is: a video that a
   * platform has only as a draft (or privately), or that only went out in practice mode,
   * never gets "posted ✓".
   */
  async no(r) {
    let text = whyNot(r);
    if (r.why === 'posted' && r.video?.id) {
      const ups = r.ups || (await this.library.uploads(r.video.id, { fresh: true }).catch(() => []));
      const names = (f) => ups.filter(f).map((u) => PLATFORM_NAME[u.platform] || u.platform);
      const drafts = names(isDraft);
      const practice = names(nothingSent);
      if (drafts.length) text = `It was already sent, but ${drafts.join(', ')} ${drafts.length === 1 ? 'has' : 'have'} it only as a draft or private post: it is not public there yet. Publish it in the app, then tap "It's public now".`;
      else if (practice.length && !ups.some(isPublished)) text = 'It already went through in practice mode: nothing was really sent.';
    }
    return { ok: false, why: r.why, text, video: r.video || null };
  }

  /** The refusal for a video of a removed channel, or null. */
  async removedNo(v) {
    const ch = v?.channel_id ? await this.library.channel(v.channel_id) : null;
    return ch?.isRemoved ? this.no({ why: 'removed', video: v }) : null;
  }
  /** The refusal for a removed channel's settings or accounts, or null. */
  chRemovedNo(ch) {
    return ch?.isRemoved ? { ok: false, status: 409, why: 'removed', channel: ch, text: whyNot({ why: 'removed' }) } : null;
  }

  async platformText(v) {
    const ch = await this.library.channel(v.channel_id);
    const list = ch?.platformList || [];
    return list.length ? list.map((p) => PLATFORM_NAME[p]).join(', ') : `no platforms yet (set them: ${this.brand.cmd('channels')})`;
  }

  // ---- videos ----------------------------------------------------------------
  /** `seen`: the version the person was shown (states.viewSig), from the card or the web page. */
  async approve(id, by, via = 'LINE', { seen } = {}) {
    const v0 = await this.library.video(id);
    const gone = await this.removedNo(v0);
    if (gone) return gone;
    // A channel that posts by itself: an Approve from an old card on a video that is back in
    // the queue would send a second video today, on top of the automatic one. Days are
    // decided in the plan there.
    const ch0 = v0 ? await this.library.channel(v0.channel_id) : null;
    if (ch0?.isAuto && v0.status === 'queued') {
      return { ok: false, why: 'auto', video: v0, text: `${ch0.name} posts by itself now, so this old Approve button does nothing. To post "${title(v0)}" on a certain day, open it on the web and tap "Pick a day", or type "${this.brand?.cmd?.('plan') || 'plan'}".` };
    }
    const r = await this.library.approve(id, by, { seen });
    if (!r.ok && r.why === 'old card') {
      return { ok: false, why: 'changed', video: r.video, changes: [], text: via === 'LINE' ? 'Not approved: this button is from a card made before an update, so it cannot show which version you saw. Here is the video as it is now: approve it from this card if it looks right.' : 'Not approved: reload the page and look at the video again, then approve.' };
    }
    if (!r.ok && r.why === 'changed') {
      const what = sayChanges(r.changes || []);
      await this.activity.info('approve', `${by} tapped Approve on "${title(r.video)}", but ${what} had changed since it was shown, so it was NOT approved. The new version was shown instead.`, this.about(r.video, by, via));
      return { ok: false, why: 'changed', video: r.video, changes: r.changes, text: `Not approved: this video changed since it was shown (${what}). Here is the new version: approve it again if it looks right.` };
    }
    if (!r.ok) return this.no(r);
    if (r.same) return { ok: true, same: true, video: r.video, text: `Already approved by ${r.video.decided_by} ✓` };
    const where = await this.platformText(r.video);
    // the time it really goes out, in the same words as the cards ("today at 09:00", "tomorrow at 00:00")
    const clock = this.library.clock();
    const slot = postSlot(r.video, clock);
    const dayWord = (d) => { const f = formatDay(d, clock.day); return /^(today|tomorrow)$/i.test(f) ? f.toLowerCase() : f; };
    const at = slot ? `${dayWord(slot.day)} at ${slot.time}` : when(r.video, clock.day);
    const planned = r.before?.plan_time;
    const moved = planned && planned !== r.video.plan_time && r.before?.plan_date <= r.video.plan_date ? `, because ${planned} had passed` : '';
    const ch = await this.library.channel(r.video.channel_id);
    const hold = ch?.isHeld ? ' Uploads for this channel are ON HOLD: it goes out only after the hold is released.' : '';
    await this.activity.info('approve', `${by} approved "${title(r.video)}". It will be posted ${at}${moved} to ${where}.${hold}`, this.about(r.video, by, via));
    return { ok: true, video: r.video, text: `✓ ${by} approved it. Posting ${at}${moved} to ${where}.${hold}` };
  }

  async reject(id, by, via = 'LINE') {
    const gone = await this.removedNo(await this.library.video(id));
    if (gone) return gone;
    const r = await this.library.reject(id, by);
    if (!r.ok) return this.no(r);
    if (!r.same) await this.activity.info('reject', `${by} rejected "${title(r.video)}". It will not be posted unless someone undoes this.`, this.about(r.video, by, via));
    return { ok: true, video: r.video, text: `✗ ${by} rejected it. It won't be posted.` };
  }

  async undo(id, by, via = 'LINE') {
    const gone = await this.removedNo(await this.library.video(id));
    if (gone) return gone;
    const r = await this.library.undo(id, by);
    if (!r.ok) return this.no(r);
    await this.activity.info('undo', `${by} undid the decision on "${title(r.video)}" (it was ${r.before?.status}). It is now ${r.video.status === 'proposed' ? 'waiting for an OK again' : 'back in the queue'}.`, this.about(r.video, by, via));
    return { ok: true, video: r.video, text: `↩ Back to waiting for an OK (${by}).` };
  }

  /** `date` 'YYYY-MM-DD', `rawTime` 'HH:MM' (rounded up to the hour: the bot posts on the hour). */
  async setTime(id, date, rawTime, by, via = 'LINE') {
    const time = roundUpHour(rawTime);
    if (!isDayKey(date) || !isTime(time)) return { ok: false, why: 'bad time', text: via === 'LINE' ? 'Pick a date and time with the button.' : 'Pick a date and time.' };
    const gone = await this.removedNo(await this.library.video(id));
    if (gone) return gone;
    const r = await this.library.setTime(id, date, time);
    if (!r.ok) return this.no(r);
    const at = when(r.video, this.library.clock().day);
    const note = rawTime !== time ? ` (I post on the hour, so ${time})` : '';
    await this.activity.info('time', `${by} moved "${title(r.video)}" to ${at} (it was ${r.before?.plan_date} at ${r.before?.plan_time}).`, this.about(r.video, by, via));
    return { ok: true, video: r.video, text: `🕐 ${by} moved it to ${at}${note}.` };
  }

  async swap(id, otherId, by, via = 'LINE') {
    const gone = await this.removedNo(await this.library.video(id));
    if (gone) return gone;
    const r = await this.library.swap(id, otherId, by);
    if (!r.ok) return this.no(r);
    await this.activity.info('swap', `${by} swapped "${title(r.before)}" for "${title(r.video)}" on ${r.video.plan_date} at ${r.video.plan_time}. "${title(r.before)}" went back to the queue.`, this.about(r.video, by, via));
    return { ok: true, video: r.video, text: `⇄ ${by} swapped it. Approve the new one?` };
  }

  /**
   * One last look at Drive before a person sends a video (Post now, Retry, Post again, Post
   * anyway, Send for real): if the file or its text changed since the approval, nothing is
   * sent and the video goes back to waiting for a new OK. Returns null when it may go, or
   * the refusal to give the person. (The upload itself looks once more, right before it sends.)
   */
  async lastLook(v, ch, by, via, cause = 'in Drive, found before sending it') {
    if (!v.approved_sig) return null;
    let changes;
    // a video already (partly) sent: only its file counts (its approved text is what is sent)
    const sent = v.status !== 'approved';
    try { changes = await this.library.freshLook(v, ch, { content: sent }); } catch (err) {
      if (err?.status === 404 || err?.code === 404 || err?.response?.status === 404) {
        return { ok: false, why: 'file gone', video: v, text: 'Nothing was sent: the video file is no longer in Drive (deleted or moved). Put it back in its folder, then try again.' };
      }
      return { ok: false, why: 'drive', video: v, text: 'Could not check the video in Drive just now, so nothing was sent. Try again in a minute.' };
    }
    if (!changes.length) return null;
    const from = v.status;
    if (sent) {
      // it keeps its status and its upload rows (tries to check stay listed); only the new file waits
      const kept = await this.library.change(v.id, (cur) => (cur.status === from ? (isFileChanged(cur) ? null : { note: fileChangedNote() }) : cur.status));
      await this.activity.warn('approval_reset', `${by} tried to send "${title(v)}" again, but its video file in Drive was replaced after ${v.decided_by || 'someone'} approved it. Nothing was sent; it waits until someone approves the new file (or the approved file is put back).`, this.about(v, by, via));
      return { ok: false, why: 'changed', video: kept.video || v, text: `Nothing was sent: the video file in Drive was replaced after it was approved. ${via === 'LINE' ? 'Open the video on the web and tap "Approve the new file"' : 'Tap "Approve the new file"'} if the new file should go out, or put the approved file back.` };
    }
    const back = await this.library.change(v.id, (cur) => (cur.status === from ? { status: 'proposed', approved_sig: '', decided_by: '', decided_at: '', note: resetNote(sayChanges(changes), cur.decided_by) } : cur.status));
    await logResets(this.activity, [{ video: back.video || v, changes, by: v.decided_by }], { who: by, chat: via, cause });
    return { ok: false, why: 'changed', video: back.video || v, text: `Nothing was sent: ${sayChanges(changes)} changed after it was approved. It is back to waiting for approval.` };
  }

  async postNow(id, by, via = 'LINE') {
    const v = await this.library.video(id);
    if (!v) return this.no({ why: 'gone' });
    const chNow = await this.library.channel(v.channel_id);
    if (chNow?.isRemoved) return this.no({ why: 'removed', video: v });
    if (v.status !== 'approved') return this.no({ why: v.status, video: v });
    if (chNow?.isHeld) return this.no({ why: 'on hold', video: v });
    const stop = await this.lastLook(v, chNow, by, via);
    if (stop) return stop;
    const { day, time } = this.library.clock();
    await this.library.setTime(id, day, time);
    await this.activity.info('post_now', `${by} asked to post "${title(v)}" right now instead of waiting for ${v.plan_date} at ${v.plan_time}.`, this.about(v, by, via));
    return { ok: true, video: v, start: () => this.runNow(id, by), text: `⚡ Posting "${title(v)}" now (${by}). I'll report back here when it's done.` };
  }

  /**
   * Try the platforms that did not work again. `again`: also re-send the ones whose last
   * try is unconfirmed, but only the tries the person was shown (`checked`:
   * "tiktok@<started>,..." from the card or the page). A try made after that is never
   * re-sent unchecked: the person is asked to look again.
   */
  async retry(id, by, via = 'LINE', { again = false, checked = null, confirmed = false } = {}) {
    let v = await this.library.video(id);
    if (!v) return this.no({ why: 'gone' });
    const chNow = await this.library.channel(v.channel_id);
    if (chNow?.isRemoved) return this.no({ why: 'removed', video: v });
    let ups = await this.library.uploads(id, { fresh: true });
    // A video that only went out in practice mode (nothing really sent there) can be sent
    // for real once practice mode is off: it becomes "posted on some platforms only" again.
    const practiced = v.status === 'posted' && !again && ups.some(isPractice);
    if (practiced && chNow?.isPractice) return { ok: false, why: 'practice', video: v, text: `Practice mode is on for ${chNow.name}: nothing would be sent. Turn practice mode off on the channel's Settings first.` };
    if (!['partial', 'failed'].includes(v.status) && !practiced) return this.no({ why: v.status, video: v, ups });
    if (chNow?.isHeld) return this.no({ why: 'on hold', video: v });
    if (practiced) {
      // its first real upload: the same last look at Drive as any approved video gets
      const stop = await this.lastLook(v, chNow, by, via, 'in Drive, found before sending it for real');
      if (stop) return stop;
      const r = await this.library.change(id, (cur) => (cur.status === 'posted' ? { status: 'partial' } : cur.status));
      if (!r.ok) return this.no({ ...r, ups });
      v = r.video || v;
      ups = await this.library.uploads(id, { fresh: true });
    }
    const unsure = ups.filter((u) => ['sending', 'unconfirmed'].includes(u.status));
    let force = [];
    if (again) {
      if (checked === null) {
        return { ok: false, why: 'old button', video: v, text: via === 'LINE' ? 'This button is from a card made before an update, so it cannot tell which try you checked. Open the video in the web app and tap "Post again" there.' : 'Reload the page, then tap "Post again" again.' };
      }
      const seen = new Set(String(checked).split(',').map((s) => s.trim()).filter(Boolean));
      const still = unsure.filter((u) => seen.has(`${u.platform}@${u.started || ''}`));
      if (!still.length) {
        // Say what really happened to the tries this person looked at.
        const shown = [...seen].map((s) => s.split('@')[0]).filter((p) => PLATFORMS.includes(p));
        const now = (p) => ups.find((u) => u.platform === p);
        const marked = shown.filter((p) => now(p)?.status === 'posted');
        const failed = ups.filter((u) => ['failed', 'skipped'].includes(u.status)).map((u) => PLATFORM_NAME[u.platform]);
        const parts = [];
        if (marked.length) parts.push(`${marked.map((p) => PLATFORM_NAME[p]).join(', ')} ${marked.length === 1 ? 'is' : 'are'} already marked as done`);
        if (shown.some((p) => !marked.includes(p))) parts.push('another try was made after the one you checked, so check the account again first');
        if (failed.length) parts.push(`"Retry" sends it to ${failed.join(', ')}`);
        return { ok: false, why: 'newer try', video: v, text: `Nothing was sent: ${parts.join('; ') || 'nothing is waiting to be sent again'}.` };
      }
      // Sending again may make a copy: the person first says, for the exact account and
      // episode, that they looked and it is NOT there.
      const accts = still.map((u) => `${PLATFORM_NAME[u.platform]}${chNow?.[u.platform] ? ` account "${chNow[u.platform]}"` : ''}`);
      const what = `"${title(v)}"${ep(v) ? ` (${ep(v)}, ${v.channel})` : ` (${v.channel})`}`;
      if (!confirmed) {
        return { ok: false, why: 'confirm', video: v, checked: still.map((u) => `${u.platform}@${u.started || ''}`).join(','), text: `Post ${what} again to the ${accts.join(' and the ')}? Only if you looked there and it is NOT there: if it is, this makes a second copy.` };
      }
      force = still.map((u) => `${u.platform}@${u.started || ''}`);
      // Post again sends the approved video, or nothing: a file replaced in Drive needs a new OK first
      const stop = await this.lastLook(v, chNow, by, via);
      if (stop) return stop;
      await this.activity.warn('post_again', `${by} confirmed that the ${accts.join(' and the ')} does not have ${what} and asked to send it again.`, this.about(v, by, via));
    } else {
      // Nothing a run could send: every platform the channel posts to now has it (or waits
      // for a person). A platform that was switched off keeps the video "some platforms only".
      const on = chNow?.platformList || [];
      const rowOf = (p) => ups.find((u) => u.platform === p);
      // a practice result is not a real post: it is still to send (only while practice mode is off)
      const left = on.filter((p) => !['posted', 'sending', 'unconfirmed'].includes(rowOf(p)?.status) || (isPractice(rowOf(p)) && !chNow?.isPractice));
      // a platform held as a possible copy is sent only after "Post anyway"
      const held = left.filter((p) => ups.find((u) => u.platform === p)?.status === 'held' && !dupOk(v, p));
      if (held.length && held.length === left.length) {
        return { ok: false, why: 'held', video: v, text: `Nothing was sent: ${held.map((p) => PLATFORM_NAME[p]).join(', ')} ${held.length === 1 ? 'is' : 'are'} held because the same video file was posted there before. Check it; if it should go out again, tap "Post anyway".` };
      }
      if (on.length && !left.length && !unsure.some((u) => on.includes(u.platform))) {
        const off = ups.filter((u) => u.status !== 'posted' && !on.includes(u.platform)).map((u) => PLATFORM_NAME[u.platform]);
        return { ok: false, why: 'nothing to send', video: v, text: `Nothing to send: every platform this channel posts to has it.${off.length ? ` ${off.join(', ')} ${off.length === 1 ? 'is' : 'are'} switched off for this channel: switch ${off.length === 1 ? 'it' : 'them'} on again to send it there, or tap "Stop reminding" on the video's page.` : ''}` };
      }
      // Retry and Post anyway send the approved video, or nothing (Send for real looked above)
      if (!practiced) {
        const stop = await this.lastLook(v, chNow, by, via);
        if (stop) return stop;
      }
      await this.activity.info('retry', practiced
        ? `${by} asked to send "${title(v)}" for real (before, it went out only in practice mode, so nothing had been sent).`
        : `${by} asked to try "${title(v)}" again on the platforms that failed.`, this.about(v, by, via));
    }
    return {
      ok: true, video: v, start: () => this.runNow(id, by, { force }),
      text: again ? `↻ Sending it again (${by}). I'll report back here.` : practiced ? `↻ Sending it for real now (${by}). I'll report back here.` : `↻ Trying the failed platforms again (${by}). I'll report back here.`,
    };
  }

  /**
   * A person looked at the account and the video IS there: mark the unconfirmed
   * platforms as posted. Only when no upload of this video is running: a run that
   * is still sending writes its own results, and nothing may change under it.
   * Also for a video already marked posted whose row for a platform still says
   * "sending" (the bot could not write that result down at the time).
   * `checked`: the tries the person was shown ("tiktok@<started>,..." from the card or
   * the page), like "Post again": a newer try nobody looked at is never marked. null
   * means an old button that does not say (refused); left out (code, tests) means all.
   */
  async confirmPosted(id, by, via = 'LINE', { checked } = {}) {
    if (checked === null) {
      const v0 = await this.library.video(id);
      return { ok: false, why: 'old button', video: v0, text: via === 'LINE' ? 'This button is from a card made before an update, so it cannot tell which try you checked. Open the video in the web app and tap "It is there" there.' : 'Reload the page, then tap "It is there" again.' };
    }
    const v = (await this.library.db.all('Videos', { fresh: true })).find((x) => x.id === id);
    if (!v) return this.no({ why: 'gone' });
    if (!['partial', 'failed', 'posted'].includes(v.status)) return this.no({ why: v.status, video: v });
    const ups = await this.library.uploads(id, { fresh: true });
    const waiting = ups.filter((u) => ['sending', 'unconfirmed'].includes(u.status));
    if (!waiting.length) return { ok: false, why: v.status, video: v, text: 'Nothing is waiting to be confirmed for this video.' };
    const seen = checked === undefined ? null : new Set(String(checked).split(',').map((s) => s.trim()).filter(Boolean));
    const unsure = seen ? waiting.filter((u) => seen.has(`${u.platform}@${u.started || ''}`)) : waiting;
    if (!unsure.length) {
      const shown = [...seen].map((s) => s.split('@')[0]).filter((p) => PLATFORMS.includes(p));
      const posted = shown.filter((p) => ups.find((u) => u.platform === p)?.status === 'posted');
      if (posted.length && posted.length === shown.length) return { ok: true, same: true, video: v, text: `It is already marked as posted on ${posted.map((p) => PLATFORM_NAME[p]).join(', ')}.` };
      return { ok: false, why: 'newer try', video: v, text: 'Nothing was marked: another try was made after the one you checked. Look at the account again, then use the newest card or the video\'s page.' };
    }
    // Looked at again AFTER the rows: a run that started meanwhile may already be
    // sending one of them, and only that run may answer for it.
    const again = (await this.library.db.all('Videos', { fresh: true })).find((x) => x.id === id);
    if (!again || !['partial', 'failed', 'posted'].includes(again.status)) return this.no({ why: again?.status || 'gone', video: again || v });
    // Each row is marked only if it is still the try that was read just now: a "Post
    // again" that started a new try a moment ago is left alone (its own result counts).
    const done = [];
    for (const u of unsure) if (await this.library.confirmTry(u, by)) done.push(u);
    if (!done.length) {
      // Say what happened to those rows meanwhile.
      const now = await this.library.uploads(id, { fresh: true });
      const posted = unsure.filter((u) => now.find((x) => x.platform === u.platform)?.status === 'posted');
      if (posted.length === unsure.length) return { ok: true, same: true, video: v, text: `It is already marked as posted on ${posted.map((u) => PLATFORM_NAME[u.platform]).join(', ')}.` };
      return { ok: false, why: 'changed', video: v, text: 'A new try started a moment ago, so nothing was marked. Its result will show on the video; if it then says "not posted" although you saw it on the account, tell the team before anyone taps Retry.' };
    }
    const names = done.map((u) => PLATFORM_NAME[u.platform]).join(', ');
    // The answer is saved: say so in the log first; the video's own status follows (and
    // if the Sheet will not take that now, the hourly check puts it right).
    await Promise.resolve(this.activity.info('confirm_posted', `${by} checked ${names} and confirmed that "${title(v)}" is there. Marked as posted; it will not be sent again.`, this.about(v, by, via))).catch(() => {});
    const settled = await this.library.settle(id).catch(() => ({}));
    return { ok: true, video: settled.video || v, text: `✓ ${by} confirmed it is on ${names}.` };
  }

  /**
   * A person published a draft (TikTok inbox) in the app: it counts as published from
   * now on, with who and when, and the public link if they pasted one.
   */
  async markPublic(id, platform, by, via = 'LINE', { url = '' } = {}) {
    const v = await this.library.video(id);
    if (!v) return this.no({ why: 'gone' });
    if (!PLATFORMS.includes(platform)) return { ok: false, why: 'bad', video: v, text: 'Which platform?' };
    const link = cleanUrl(url);
    if (url && !link) return { ok: false, why: 'bad link', video: v, text: 'That link does not look right: paste the whole https:// address, or leave it empty.' };
    if (!(await this.db.headerOf('Uploads')).includes('published_at')) {
      return { ok: false, why: 'no column', video: v, text: 'This cannot be saved yet: the Uploads tab of the Sheet has no "published_at" column. Add a few empty columns at the right end of that tab; the bot adds it at its next start.' };
    }
    const r = await this.library.markPublic(id, platform, by, link);
    const name = PLATFORM_NAME[platform];
    if (!r.ok) {
      if (r.why === 'already') return { ok: true, same: true, video: v, text: `${name} was already marked public by ${r.row.published_by || 'someone'}.` };
      return { ok: false, why: r.why, video: v, text: `There is no ${name} draft to mark for this video${r.row ? ` (it says: ${r.row.status === 'posted' ? 'published' : r.row.status})` : ''}.` };
    }
    await this.activity.info('published', `${by} published "${title(v)}" in the ${name} app${v.channel ? ` (${v.channel})` : ''}: the draft is public now.${link ? ` Link: ${link}` : ''}`, { ...this.about(v, by, via), platform: name });
    return { ok: true, video: v, text: `✓ ${by}: "${title(v)}" is public on ${name} now.` };
  }

  /**
   * "Post anyway": a person checked that this video should go to `platform` although the
   * same file was posted there before. Saved on the video (dup_ok), then sent.
   */
  /** "Approve the new file": a (partly) sent video whose file in Drive was replaced after the OK. */
  async approveFile(id, by, via = 'web') {
    const gone = await this.removedNo(await this.library.video(id));
    if (gone) return gone;
    let r;
    try { r = await this.library.approveFile(id, by); } catch {
      return { ok: false, why: 'drive', text: 'Could not read the video file in Drive just now. Try again in a minute.' };
    }
    if (!r.ok && r.why === 'not changed') return { ok: false, why: r.why, video: r.video, text: 'Nothing to approve: the file has not changed since it was approved.' };
    if (!r.ok && r.why === 'file gone') return { ok: false, why: r.why, video: r.video, text: 'The video file is in the Drive trash: put it back first.' };
    if (!r.ok) return this.no(r);
    await this.activity.info('approve', `${by} approved the new video file of "${title(r.video)}" (it was replaced in Drive after the first OK). Platforms not done yet get the new file; platforms that already have the video keep what they have.`, this.about(r.video, by, via));
    return { ok: true, video: r.video, text: `✓ ${by} approved the new file. Tap Retry to send it to the platforms that do not have the video yet.` };
  }

  /** "Use the new post text": a (partly) sent video whose post text in Drive changed after the OK. */
  async approveText(id, by, via = 'web') {
    const gone = await this.removedNo(await this.library.video(id));
    if (gone) return gone;
    let r;
    try { r = await this.library.approveText(id, by); } catch {
      return { ok: false, why: 'drive', text: 'Could not read the post text in Drive just now. Try again in a minute.' };
    }
    if (!r.ok && r.why === 'not changed') return { ok: false, why: r.why, video: r.video, text: 'Nothing to change: the post text in Drive is the one it already has.' };
    if (!r.ok && r.why === 'no text') return { ok: false, why: r.why, video: r.video, text: 'Its folder in Drive has no post text file (a .txt or a Google Doc).' };
    if (!r.ok && r.why === 'folder gone') return { ok: false, why: r.why, video: r.video, text: 'Its folder is no longer in Drive (deleted or moved).' };
    if (!r.ok) return this.no(r);
    const was = r.before?.title && r.before.title !== r.video.title ? ` (title was "${r.before.title}")` : '';
    await this.activity.info('approve', `${by} approved the new post text of "${title(r.video)}"${was}, as it is in Drive now. Platforms not done yet get the new text; platforms that already have the video keep what they have.`, this.about(r.video, by, via));
    return { ok: true, video: r.video, text: `✓ ${by} approved the new post text. Tap "Try again" to send it to the platforms that do not have the video yet.` };
  }

  async allowDuplicate(id, platform, by, via = 'LINE') {
    const v = await this.library.video(id);
    if (!v) return this.no({ why: 'gone' });
    if (!PLATFORMS.includes(platform)) return { ok: false, why: 'bad', video: v, text: 'Which platform?' };
    const gone = await this.removedNo(v);
    if (gone) return gone;
    const u = (await this.library.uploads(id, { fresh: true })).find((x) => x.platform === platform);
    if (u?.status !== 'held') return { ok: false, why: 'not held', video: v, text: `${PLATFORM_NAME[platform]} is not held for this video.` };
    if (!(await this.db.headerOf('Videos')).includes('dup_ok')) return { ok: false, why: 'no column', video: v, text: 'This cannot be saved yet: the Videos tab of the Sheet has no "dup_ok" column. Add a few empty columns at the right end of that tab; the bot adds it at its next start.' };
    // "Post anyway" is for this very file: kept with the start of its md5, so a file replaced later is checked again
    const md5 = String(v.md5 || '') || (v.video_file_id ? await this.library.md5OfFile(v.video_file_id).catch(() => '') : '');
    const mark = md5 ? `${platform}:${md5.slice(0, 8).toLowerCase()}` : platform;
    const r = await this.library.change(id, (cur) => (dupOk({ ...cur, md5: cur.md5 || md5 }, platform) ? null : { dup_ok: [String(cur.dup_ok || '').trim(), mark].filter(Boolean).join(', '), ...(!cur.md5 && md5 ? { md5 } : {}) }));
    if (!r.ok) return this.no(r);
    await this.activity.warn('post_anyway', `${by} checked "${title(v)}" and said it should go to ${PLATFORM_NAME[platform]} although the same file was posted there before (${this.activity.clean(u.error || '', 200)}).`, { ...this.about(v, by, via), platform: PLATFORM_NAME[platform] });
    const again = await this.retry(id, by, via);
    if (!again.ok) return { ok: true, video: r.video, text: `OK, ${PLATFORM_NAME[platform]} may get it. ${again.text}` };
    return { ...again, text: `↻ Sending it to ${PLATFORM_NAME[platform]} anyway (${by}). I'll report back here.` };
  }

  /** Stop reminding about a video that did not post everywhere (it stays as it is; a new failure reminds again). */
  async dismiss(id, by, via = 'web') {
    const v = await this.library.video(id);
    if (!v) return this.no({ why: 'gone' });
    // also a video whose only reminder is a draft (e.g. a test post left in the TikTok inbox):
    // it stays a draft, and is NOT marked public
    const all = await this.library.uploads().catch(() => []);
    const withDraft = new Set(all.filter(isDraft).map((u) => u.video_id));
    const draftOnly = !['partial', 'failed'].includes(v.status) && ['posted', 'partial', 'failed'].includes(v.status) && withDraft.has(v.id);
    if (!['partial', 'failed'].includes(v.status) && !draftOnly) return this.no({ why: v.status, video: v });
    // Only videos that can still be listed are kept in this one Kv cell, so it never grows without end.
    // a draft reminder has its own key, so stopping one kind never hides the other
    const open = new Set((await this.library.videos()).filter((x) => ['partial', 'failed'].includes(x.status) || withDraft.has(x.id)).map((x) => x.id));
    const key = draftOnly ? `${v.id}:draft` : v.id;
    await this.db.kvUpdate(DISMISSED, (m) => ({ ...Object.fromEntries(Object.entries(m || {}).filter(([k]) => open.has(k.split(':')[0]))), [key]: this.library.stamp() }), {});
    const was = draftOnly ? 'a draft not made public' : v.status === 'partial' ? 'posted on some platforms only' : 'not posted';
    await this.activity.info('dismiss', `${by} dismissed the reminder about "${title(v)}" (${was}). It is no longer listed under "needs attention"; nothing else changed${draftOnly ? ' (it is still a draft, not public)' : ''}.`, this.about(v, by, via));
    return { ok: true, video: v, text: `Reminder dismissed for "${title(v)}" (${by}).` };
  }

  // ---- channels --------------------------------------------------------------
  aboutCh(ch, by, via, p = '') { return { who: by, chat: via, channel: ch?.name || '', platform: p ? PLATFORM_NAME[p] : '' }; }

  async togglePlatform(channelId, platform, by, via = 'LINE') {
    const gone = this.chRemovedNo(await this.library.channel(channelId));
    if (gone) return gone;
    const ch = await this.library.togglePlatform(channelId, platform);
    if (!ch) return { ok: false, text: 'That channel is gone.' };
    const on = String(ch.platforms).includes(platform);
    await this.activity.info('settings', `${by} switched ${PLATFORM_NAME[platform]} ${on ? 'on' : 'off'} for ${ch.name}. It now posts to: ${ch.platforms || 'nothing'}.`, this.aboutCh(ch, by, via, platform));
    await this.recheck(ch.id, by, via, `${PLATFORM_NAME[platform]} was switched ${on ? 'on' : 'off'}`);
    return { ok: true, channel: ch, text: `${PLATFORM_NAME[platform]} is ${on ? 'on' : 'off'} for ${ch.name}.` };
  }

  /** Approved videos of the channel whose platforms or accounts changed go back to waiting for approval (logged). */
  async recheck(channelId, by, via, cause) {
    const resets = await this.library.recheckApprovals(channelId).catch(() => []);
    await logResets(this.activity, resets, { who: by, chat: via, cause });
    return resets;
  }

  /**
   * Change several settings at once (the web's settings form).
   * patch: { platforms?: [..], time?: 'HH:MM', active?: bool, color?: '#RRGGBB', hold?: bool, practice?: bool }
   *   active   false = "Pause new planning": no new videos are proposed (approved ones still go)
   *   hold     true = "Hold all uploads": nothing at all is sent for this channel until released
   *   practice true = nothing is really sent; results say "practice"
   *   forKids  true = "Made for kids": YouTube is told the videos are made for children
   *            (selfDeclaredMadeForKids). Approved videos of the channel must be approved again.
   *   auto     true = auto-post: the channel posts the day's video by itself at its post time;
   *            false = its videos wait for an approval (the morning card), as before auto-post.
   *   folderOrder  'turns' | 'shuffle' | 'order': which of the channel's folders is next.
   */
  async updateChannel(channelId, patch, by, via = 'web') {
    const cur = await this.library.channel(channelId);
    if (!cur) return { ok: false, status: 404, text: 'No such channel' };
    const gone = this.chRemovedNo(cur);
    if (gone) return gone;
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
      if (!!patch.active !== cur.isActive) said.push(patch.active ? 'new planning switched back on' : cur.isAuto ? 'paused (nothing is posted by itself until it is started again)' : 'new planning paused (no new videos are proposed; approved ones still go out)');
    }
    const header = (patch.hold !== undefined || patch.practice !== undefined || patch.forKids !== undefined || patch.auto !== undefined || patch.folderOrder !== undefined) ? await this.db.headerOf('Channels') : [];
    if (patch.hold !== undefined && !!patch.hold !== cur.isHeld) {
      if (!header.includes('hold_at')) return { ok: false, status: 409, text: 'The hold cannot be saved yet: the Channels tab of the Sheet has no "hold_at" column. Add a few empty columns at the right end of that tab; the bot adds it at its next start.' };
      Object.assign(next, patch.hold ? { hold_at: this.library.stamp(), hold_by: by } : { hold_at: '', hold_by: '' });
      said.push(patch.hold ? 'ALL uploads put on hold (nothing is sent until released)' : 'hold released (uploads go out again)');
    }
    if (patch.practice !== undefined && !!patch.practice !== cur.isPractice) {
      if (!header.includes('practice')) return { ok: false, status: 409, text: 'Practice mode cannot be saved yet: the Channels tab of the Sheet has no "practice" column. Add a few empty columns at the right end of that tab; the bot adds it at its next start.' };
      next.practice = patch.practice ? 'yes' : '';
      said.push(patch.practice ? 'practice mode on (nothing is really sent)' : 'practice mode off (posts are real and public)');
    }
    const kidsChanged = patch.forKids !== undefined && !!patch.forKids !== !!cur.isForKids;
    if (kidsChanged) {
      if (!header.includes('for_kids')) return { ok: false, status: 409, text: '"Made for kids" cannot be saved yet: the Channels tab of the Sheet has no "for_kids" column. Add a few empty columns at the right end of that tab; the bot adds it at its next start.' };
      next.for_kids = patch.forKids ? 'yes' : '';
      said.push(patch.forKids ? 'made for kids ON (YouTube: no comments, no personalised ads)' : 'made for kids OFF (YouTube is told the videos are not for children)');
    }
    if (patch.auto === true && !this.cfg?.autoPost) return { ok: false, status: 409, text: 'Auto-post is switched off for the whole system (AUTO_POST=off in the settings file). Remove that line and run the setup script again to use it.' };
    if (patch.auto !== undefined && !!patch.auto !== !!cur.isAuto) {
      if (!header.includes('auto_post')) return { ok: false, status: 409, text: 'Auto-post cannot be saved yet: the Channels tab of the Sheet has no "auto_post" column. Add a few empty columns at the right end of that tab; the bot adds it at its next start.' };
      next.auto_post = patch.auto ? 'yes' : 'no';
      said.push(patch.auto ? `auto-post ON (it posts by itself every day at ${next.time || cur.time}; no approval is asked)` : 'auto-post OFF (its videos wait for an approval again)');
    }
    if (patch.folderOrder !== undefined) {
      const order = String(patch.folderOrder || '').trim().toLowerCase();
      if (!ORDERS.includes(order)) return { ok: false, status: 400, text: 'Folder order must be turns, shuffle or order.' };
      if (order !== cur.folderOrder) {
        if (!header.includes('folder_order')) return { ok: false, status: 409, text: 'The folder order cannot be saved yet: the Channels tab of the Sheet has no "folder_order" column. Add a few empty columns at the right end of that tab; the bot adds it at its next start.' };
        next.folder_order = order;
        said.push(`folder order: ${ORDER_WORD[order].toLowerCase()} (was: ${ORDER_WORD[cur.folderOrder].toLowerCase()})`);
      }
    }
    if (patch.color !== undefined) {
      const color = normalizeColor(patch.color);
      if (!color) return { ok: false, status: 400, text: 'Colour must look like #2F6A9E' };
      // The Sheet may not have its colour column yet (it could not be added at start-up): say so, never "done".
      if (!(await this.db.headerOf('Channels')).includes('color')) {
        return { ok: false, status: 409, text: 'The colour cannot be saved yet: the Channels tab of the Sheet has no "color" column. Add a few empty columns at the right end of that tab; the bot adds it at its next start.' };
      }
      next.color = color;
      if (color !== cur.color) said.push(`colour: ${color} (was ${cur.color})`);
    }
    const channel = await this.library.updateChannel(cur.id, next);
    // remembered at once, so the hourly check does not report it again as a Sheet edit
    if (kidsChanged) await this.library.seenKids([{ id: cur.id, isForKids: !!patch.forKids }]).catch(() => {});
    if (said.length) await this.activity[next.hold_at || next.practice === '' || next.for_kids === '' || next.auto_post === 'yes' ? 'warn' : 'info']('settings', `${by} changed ${cur.name}: ${said.join('; ')}.`, this.aboutCh(cur, by, via));
    if (next.platforms !== undefined && next.platforms !== cur.platformList.join(', ')) await this.recheck(cur.id, by, via, 'the platforms changed');
    // an approval was given for the setting as it was: approved videos are asked about again
    if (kidsChanged) await this.recheck(cur.id, by, via, '"Made for kids" was switched');
    return { ok: true, channel, before: cur, changed: said, text: said.length ? `${cur.name}: ${said.join('; ')}` : 'Nothing changed.' };
  }

  async setChannelTime(channelId, rawTime, by, via = 'LINE') {
    const time = roundUpHour(String(rawTime || ''));
    if (!isTime(time)) return { ok: false, text: 'Pick a time with the button.' };
    const r = await this.updateChannel(channelId, { time }, by, via);
    if (!r.ok) return { ok: false, why: r.why, text: r.why === 'removed' ? r.text : 'That channel is gone.' };
    return { ok: true, channel: r.channel, text: `🕐 ${r.channel.name} now posts at ${time}${r.channel.isAuto ? '' : ' (from the next review card)'}.` };
  }

  async toggleActive(channelId, by, via = 'LINE') {
    const cur = await this.library.channel(channelId);
    if (!cur) return { ok: false, text: 'That channel is gone.' };
    const gone = this.chRemovedNo(cur);
    if (gone) return gone;
    const r = await this.updateChannel(cur.id, { active: !cur.isActive }, by, via);
    const paused = cur.isAuto ? `⏸ ${cur.name} is paused: nothing is posted by itself until it is started again.` : `⏸ New planning paused for ${cur.name}: no new videos are proposed. Approved ones still go out.`;
    return { ok: true, channel: r.channel, text: cur.isActive ? paused : `▶ New planning is back on for ${cur.name}.` };
  }

  /** An account was connected (called after the platform's sign-in came back). */
  async connected(channelId, platform, { token, account }, by = 'someone', via = 'web') {
    const ch = await this.library.channel(channelId, { fresh: true });
    // a sign-in that started before the channel was removed saves nothing for it
    if (ch?.isRemoved) return this.refuseConnect(ch, platform, by, via);
    await this.tokens.set(tokenKey(platform, channelId), token);
    // removed while the token was being saved: it is deleted again at once
    if ((await this.library.channel(channelId, { fresh: true }).catch(() => null))?.isRemoved) {
      await this.tokens.del(tokenKey(platform, channelId)).catch(() => {});
      return this.refuseConnect(ch, platform, by, via);
    }
    await this.library.updateChannel(channelId, { [platform]: account });
    // removed while the account name was being written: both are undone at once
    if ((await this.library.channel(channelId, { fresh: true }).catch(() => null))?.isRemoved) {
      await this.tokens.del(tokenKey(platform, channelId)).catch(() => {});
      await this.library.updateChannel(channelId, { [platform]: '' }).catch(() => null);
      return this.refuseConnect(ch, platform, by, via);
    }
    await this.db.kvDel(healthKey(platform, channelId)).catch(() => {});
    await this.activity.info('connect', `${PLATFORM_NAME[platform]} account "${account}" was connected to ${ch?.name || 'a channel'}${ch?.[platform] && ch[platform] !== account ? ` (it replaced "${ch[platform]}")` : ''}.`, this.aboutCh(ch, by, via, platform));
    if (ch?.[platform] !== account) await this.recheck(channelId, by, via, `the ${PLATFORM_NAME[platform]} account changed`);
    return { ok: true, channel: ch, text: `✓ ${PLATFORM_NAME[platform]} connected for ${ch?.name || 'a channel'}: ${account}` };
  }

  async refuseConnect(ch, platform, by, via) {
    await this.activity.warn('connect_failed', `A ${PLATFORM_NAME[platform]} sign-in for ${ch.name} finished after the channel was removed, so nothing was saved and no account was connected.`, this.aboutCh(ch, by, via, platform));
    return { ok: false, why: 'removed', channel: ch, text: `Not connected: ${ch.name} was removed. Nothing was saved.` };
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
    if (had) await this.recheck(channelId, by, via, `the ${PLATFORM_NAME[platform]} account was disconnected`);
    return { ok: true, channel: ch, text: `${PLATFORM_NAME[platform]} disconnected from ${ch.name}.` };
  }

  /** Delete the channel's saved sign-ins for every platform in one write. Returns false when the token store said no. */
  async dropTokens(channelId) {
    if (!this.tokens) return true;
    const keys = PLATFORMS.map((p) => tokenKey(p, channelId));
    try {
      if (this.tokens.delMany) await this.tokens.delMany(keys);
      else for (const k of keys) if (await this.tokens.get(k)) await this.tokens.del(k);
      return true;
    } catch (err) {
      console.warn('could not delete the sign-ins', this.activity.clean?.(err?.message || err, 200) ?? '');
      return false;
    }
  }

  /**
   * Remove a channel from the system (web only). Safe and reversible:
   * - refused unless `confirm` is the channel's name exactly, while one of its videos is
   *   uploading, or when the Sheet has no "removed_at" column yet;
   * - writes removed_at / removed_by first (and pauses planning), so nothing new starts;
   * - its planned videos go back to the queue (quietly, note "Channel removed");
   * - its saved sign-ins are deleted (one write), its account names and sign-in health cleared;
   * - one log row. Nothing is deleted on any platform or in Drive; its videos and history stay.
   */
  async removeChannel(channelId, { confirm } = {}, by = 'someone', via = 'web') {
    const ch = await this.library.channel(channelId, { fresh: true });
    if (!ch) return { ok: false, status: 404, why: 'gone', text: 'No such channel.' };
    if (ch.isRemoved) return { ok: false, status: 409, why: 'removed', text: `${ch.name} was already removed.` };
    const typed = String(confirm ?? '').trim().normalize('NFC');
    if (!typed || typed !== String(ch.name).trim().normalize('NFC')) {
      return { ok: false, status: 400, why: 'confirm', text: `Not removed: type the channel name exactly as it is shown ("${ch.name}") to confirm.` };
    }
    if (!(await this.db.headerOf('Channels')).includes('removed_at')) {
      return { ok: false, status: 409, why: 'no column', text: 'The channel cannot be removed yet: the Channels tab of the Sheet has no "removed_at" column. Add a few empty columns at the right end of that tab; the bot adds it at its next start.' };
    }
    if ((await this.db.all('Videos', { fresh: true })).some((v) => v.channel_id === ch.id && v.status === 'uploading')) {
      return { ok: false, status: 409, why: 'uploading', text: 'A video of this channel is uploading right now. Try again when it is done.' };
    }
    // the mark first: from here on nothing is planned, claimed or sent for this channel
    const m = await this.library.markRemoved(ch.id, by);
    if (!m.ok) return m.why === 'removed' ? { ok: false, status: 409, why: 'removed', text: `${ch.name} was already removed.` } : { ok: false, status: 404, why: 'gone', text: 'No such channel.' };
    const moved = await this.library.requeueChannel(ch.id).catch(() => 0);
    // the days decided by hand are a plan too: none of them is left for a removed channel
    await this.library.clearPins(ch.id).catch(() => 0);
    const dropped = await this.dropTokens(ch.id);
    const had = PLATFORMS.filter((p) => ch[p]);
    await this.library.updateChannel(ch.id, Object.fromEntries(PLATFORMS.map((p) => [p, '']))).catch(() => null);
    for (const p of PLATFORMS) await this.db.kvDel(healthKey(p, ch.id)).catch(() => {});
    const system = this.brand?.name || 'the system';
    const where = via === 'web' ? 'on the web' : via === 'LINE' ? 'in LINE' : via;
    const signIns = dropped
      ? `Its sign-ins were deleted${had.length ? ` (${had.map((p) => PLATFORM_NAME[p]).join(', ')})` : ''} and nothing more is planned or posted.`
      : 'Nothing more is planned or posted, but its saved sign-ins could not be deleted just now (they are never used for a removed channel; restoring it tries again).';
    await this.activity.warn('channel_removed', `${by} removed the channel ${ch.name} from ${system} (${where}). ${signIns}${moved ? ` ${moved} planned video${moved === 1 ? '' : 's'} went back to the queue.` : ''} Its videos and history stay; nothing was deleted on YouTube, TikTok, Instagram, Facebook or in Drive. It can be restored from Help.`, this.aboutCh(ch, by, via));
    return { ok: true, channel: m.channel, text: `${ch.name} was removed. Nothing more is planned or posted for it${dropped ? ', and its sign-ins were deleted' : ''}. Its videos and history stay. It can be restored from Help.` };
  }

  /**
   * Bring a removed channel back: listed again, but paused and with no accounts connected
   * (its sign-ins, account names and sign-in health are cleared again, in case anything came
   * back while it was removed). One log row.
   */
  async restoreChannel(channelId, by = 'someone', via = 'web') {
    const ch = await this.library.channel(channelId, { fresh: true });
    if (!ch) return { ok: false, status: 404, why: 'gone', text: 'No such channel.' };
    if (!ch.isRemoved) return { ok: false, status: 409, why: 'not removed', text: `${ch.name} is not removed.` };
    const r = await this.library.unmarkRemoved(ch.id);
    if (!r.ok) return r.why === 'not removed' ? { ok: false, status: 409, why: r.why, text: `${ch.name} is not removed.` } : { ok: false, status: 404, why: 'gone', text: 'No such channel.' };
    // nothing of it may be left planned or signed in from before (no write when there is nothing)
    await this.library.requeueChannel(ch.id).catch(() => 0);
    await this.library.clearPins(ch.id).catch(() => 0);
    const dropped = await this.dropTokens(ch.id);
    if (PLATFORMS.some((p) => ch[p])) await this.library.updateChannel(ch.id, Object.fromEntries(PLATFORMS.map((p) => [p, '']))).catch(() => null);
    for (const p of PLATFORMS) await this.db.kvDel(healthKey(p, ch.id)).catch(() => {});
    const where = via === 'web' ? 'on the web' : via === 'LINE' ? 'in LINE' : via;
    const left = dropped ? '' : ' Old saved sign-ins could not be deleted just now; connecting an account again replaces them.';
    await this.activity.info('channel_restored', `${by} restored the channel ${ch.name} (${where}). It is back in the lists, but paused: nothing is planned until someone starts planning again, and its accounts must be connected again before anything is posted.${left}`, this.aboutCh(ch, by, via));
    return { ok: true, channel: r.channel, text: `${ch.name} is back. It is paused and has no accounts connected: connect its accounts and start planning again in its Settings.${left}` };
  }

  // ---- the plan (which video on which day) -----------------------------------------
  /** "today", "tomorrow" or "on Tue 22 Dec" for a day of the plan. */
  dayWord(date) {
    const f = formatDay(date, this.library.clock().day);
    return /^(today|tomorrow)$/i.test(f) ? f.toLowerCase() : `on ${f || date}`;
  }

  /**
   * Decide by hand what a channel posts on a day:
   *   { kind: 'video', video }    that video (it must be waiting in the channel's queue)
   *   { kind: 'folder', folder }  the next video of that folder (its name, as Drive has it)
   *   { kind: 'skip' }            nothing that day
   * `date` 'YYYY-MM-DD': today (only while today's video is not decided yet) up to 180
   * days ahead. A new decision replaces the day's old one. Returns { ok, text, channel, date }.
   */
  async pin(channelId, date, { kind, video = '', folder = '' } = {}, by = 'someone', via = 'LINE') {
    const ch = await this.library.channel(channelId);
    if (!ch) return { ok: false, status: 404, why: 'gone', text: 'That channel is gone.' };
    const gone = this.chRemovedNo(ch);
    if (gone) return gone;
    const { day } = this.library.clock();
    if (!PIN_KINDS.includes(kind)) return { ok: false, status: 400, why: 'bad', text: 'Pick a video, a folder, or "skip this day".' };
    if (!isDayKey(date)) return { ok: false, status: 400, why: 'bad day', text: 'Pick a day.' };
    if (date < day) return { ok: false, status: 409, why: 'past', text: 'That day has passed. Pick today or a later day.' };
    if (date > addDays(day, 180)) return { ok: false, status: 400, why: 'too far', text: 'That is more than 180 days ahead. Pick a nearer day.' };
    // a day takes a decision only while it can still get a video: the channel is on, it is
    // in time (today), and no video is already planned for that day
    const [row] = await this.library.plan(ch, { from: date, days: 1 });
    if (!row?.open) {
      const has = row?.taken?.[0];
      const text = !ch.isActive ? `${ch.name} is paused: nothing is planned for it. Start planning again in its settings first.`
        : date === day ? (has ? `Today's video for ${ch.name} is already chosen. Pick tomorrow or a later day.` : `It is too late to change today for ${ch.name}. Pick tomorrow or a later day.`)
          : `"${title(has)}" is already planned for ${ch.name} ${this.dayWord(date)}. Pick another day, or change that video's time first.`;
      return { ok: false, status: 409, why: 'closed', text };
    }
    const mine = (await this.library.videos()).filter((v) => v.channel_id === ch.id);
    const pickable = mine.filter((v) => this.library.pickable(v, ch));
    let v = null;
    let f = '';
    if (kind === 'video') {
      v = (await this.library.video(String(video))) || null;
      if (!v || v.channel_id !== ch.id) return { ok: false, status: 404, why: 'gone', text: `That video is not in ${ch.name}'s list.` };
      if (!pickable.some((x) => x.id === v.id)) {
        const text = v.status === 'queued'
          ? `"${title(v)}" has no post text in Drive yet, so auto-post will not post it. Add its post.txt first.`
          : `"${title(v)}" is not waiting in the queue any more, so it cannot be picked for a day.`;
        return { ok: false, status: 409, why: v.status === 'queued' ? 'no text' : v.status, video: v, text };
      }
    }
    if (kind === 'folder') {
      const hit = this.library.folders(ch, mine).find((x) => x.name === String(folder ?? ''));
      if (!hit) return { ok: false, status: 409, why: 'no folder', text: `${ch.name} has no folder "${folderName(folder)}" with videos waiting.` };
      f = hit.name;
      v = hit.next;
    }
    const before = (await this.library.pinsOf(ch.id)).get(date) || null;
    const saved = await this.library.setPin(ch.id, date, { kind, video_id: kind === 'video' ? v.id : '', folder: f }, by);
    if (!saved) return this.no({ why: 'no plan tab' });
    // a folder: name the video that day really gets (by then the folder may be further on than today's next one)
    if (kind === 'folder') {
      const [after] = await this.library.plan(ch, { from: date, days: 1 }).catch(() => []);
      v = after?.picks?.find((p) => p.source === 'folder')?.video || null;
    }
    const when = this.dayWord(date);
    const needsOk = ch.isAuto ? '' : ' It still needs an approval that morning.';
    const instead = before ? ` (instead of ${before.kind === 'skip' ? 'skipping the day' : before.kind === 'folder' ? `the folder "${folderName(before.folder)}"` : 'the video picked before'})` : '';
    const said = kind === 'skip' ? `${by} decided that ${ch.name} posts nothing ${when}${instead}.`
      : kind === 'folder' ? `${by} decided that ${ch.name} posts from the folder "${folderName(f)}" ${when}${instead}${v ? `: by the plan that is "${title(v)}"` : ''}.`
        : `${by} picked "${title(v)}" (${folderName(folderOf(v))}) to be posted ${when} for ${ch.name}${instead}.`;
    await this.activity.info('plan', `${said}${kind === 'skip' ? '' : needsOk}`, kind === 'video' ? { ...this.about(v, by, via), channel: ch.name } : this.aboutCh(ch, by, via));
    const text = kind === 'skip' ? `⏭ ${by}: ${ch.name} posts nothing ${when}.`
      : kind === 'folder' ? `📌 ${by}: ${ch.name} posts from "${folderName(f)}" ${when}${v ? ` (by the plan: "${title(v)}")` : ''}.${needsOk}`
        : `📌 ${by}: "${title(v)}" posts ${when} on ${ch.name}.${needsOk}`;
    return { ok: true, channel: ch, date, kind, video: v, text };
  }

  /** Back to the automatic pick for that day (the channel's folder order). */
  async unpin(channelId, date, by = 'someone', via = 'LINE') {
    const ch = await this.library.channel(channelId);
    if (!ch) return { ok: false, status: 404, why: 'gone', text: 'That channel is gone.' };
    const gone = this.chRemovedNo(ch);
    if (gone) return gone;
    if (!isDayKey(date)) return { ok: false, status: 400, why: 'bad day', text: 'Pick a day.' };
    let n;
    // the Plan tab could not be read: say so, never "nothing was picked"
    try { n = await this.library.clearPin(ch.id, date, by); } catch { return this.no({ why: 'no plan tab' }); }
    const when = this.dayWord(date);
    if (!n) return { ok: true, same: true, channel: ch, date, text: `Nothing was picked by hand for ${ch.name} ${when}: it already follows the folder order.` };
    await this.activity.info('plan', `${by} put ${ch.name} back to the automatic pick ${when} (${ORDER_WORD[ch.folderOrder].toLowerCase()}).`, this.aboutCh(ch, by, via));
    return { ok: true, channel: ch, date, text: `↩ ${by}: ${ch.name} is back to the automatic pick ${when}.` };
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
    await logResets(this.activity, r.reset, { who: by, chat: via });
    await logKids(this.activity, r.kidsSwitched, { who: by, chat: via });
    const inDrive = (r.reset || []).filter((x) => !x.where).length;
    const bySetting = (r.reset || []).length - inDrive;
    if (inDrive) lines.push(`${inDrive} approved video${inDrive === 1 ? '' : 's'} changed in Drive and need${inDrive === 1 ? 's' : ''} a new OK.`);
    if (bySetting) lines.push(`${bySetting} approved video${bySetting === 1 ? '' : 's'} need${bySetting === 1 ? 's' : ''} a new OK because a channel setting was changed in the Sheet.`);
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
