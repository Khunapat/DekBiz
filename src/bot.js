// Chat handling. DekBiz lives in ONE team group:
//   - normal chat is ignored (no AI, no reply);
//   - "@DekBiz <command>" runs a command (no AI);
//   - "@DekBiz <anything else>" gets a short AI answer;
//   - buttons on cards work for anyone in the team group (no AI, free replies).
// 1:1 chats and other groups only get a pointer to the team group.

import { AiOff, AiResting } from './ai/index.js';
import { ask } from './ai/ask.js';
import * as F from './flex.js';
import { PLATFORMS, PLATFORM_NAME } from './library.js';
import { roundUpHour, isDayKey, isTime } from './dates.js';
import { DAY } from './links.js';

/** Commands (after the @mention). Returns { cmd, ...args } or null. */
export function command(text) {
  const s = String(text || '').trim().replace(/\s+/g, ' ');
  let m;
  if ((m = /^use this group\s*(\S*)$/i.exec(s))) return { cmd: 'register', code: m[1] };
  if (/^(help|\?|menu|commands?)$/i.test(s)) return { cmd: 'help' };
  if (/^(today|plan|review)$/i.test(s)) return { cmd: 'today' };
  if (/^(queue|waiting|next)$/i.test(s)) return { cmd: 'queue' };
  if (/^channels?$/i.test(s)) return { cmd: 'channels' };
  if ((m = /^connect\b\s*(.*)$/i.exec(s))) return { cmd: 'connect', rest: m[1] };
  if (/^(scan|sync|refresh|check drive)$/i.test(s)) return { cmd: 'scan' };
  if (/^(status|settings|quota)$/i.test(s)) return { cmd: 'status' };
  if (/^board$/i.test(s)) return { cmd: 'board' };
  return null;
}

/** Remove the bot's @mention from the text. */
export function stripMention(text, mentionees, botName) {
  let s = String(text);
  for (const m of [...mentionees].filter((x) => x.isSelf).sort((a, b) => b.index - a.index)) s = s.slice(0, m.index) + s.slice(m.index + m.length);
  return s.replace(new RegExp(`^\\s*@?${botName}\\b`, 'i'), '').trim();
}

export class Bot {
  /**
   * `runNow(videoId, by)` starts an upload in the background (self-invoked job);
   * `links` signs preview / connect URLs.
   */
  constructor({ cfg, db, line, ai, members, library, links, runNow = async () => {}, drive = null }) {
    Object.assign(this, { cfg, db, line, ai, members, library, links, runNow, drive });
    this.name = cfg.botName;
  }

  async handle(event) {
    const src = event.source || {};
    const c = { event, uid: src.userId || '', groupId: src.groupId || '', replyToken: event.replyToken, type: src.type };
    if (src.type !== 'group') {
      if (event.type === 'message' || event.type === 'follow' || event.type === 'postback') {
        return this.reply(c, F.textMsg(`Hi! I only work in the DekBiz team group. Talk to me there with @${this.name}.`));
      }
      return;
    }
    const team = await this.members.teamGroup();
    c.isTeam = !!team && team === c.groupId;
    c.teamSet = !!team;

    if (event.type === 'join') {
      if (c.isTeam) return this.reply(c, F.helpMessage(this.name, { boardUrl: this.boardUrl() }));
      if (c.teamSet) return; // another group: stay quiet
      return this.reply(c, F.infoMessage({
        title: `Hi, I'm ${this.name} 👋`, sub: 'I post your videos after you approve them',
        steps: [{ text: `Type: @${this.name} use this group <code>` }, { text: 'The code is in Cloud Shell (end of setup)' }],
      }));
    }
    if (event.type === 'postback') {
      if (!c.isTeam) return;
      c.name = await this.members.touch(c.uid, c.groupId);
      return this.onPostback(c);
    }
    if (event.type !== 'message' || event.message?.type !== 'text') return;

    const msg = event.message;
    const mentionees = msg.mention?.mentionees || [];
    const mentioned = mentionees.some((m) => m.isSelf) || new RegExp(`^\\s*@${this.name}\\b`, 'i').test(msg.text);
    if (!mentioned) return; // normal chat: ignore
    const text = stripMention(msg.text, mentionees, this.name);
    const cmd = command(text);

    if (cmd?.cmd === 'register') return this.register(c, cmd.code);
    if (!c.isTeam) {
      if (!c.teamSet) return this.reply(c, F.textMsg(`This group isn't set up yet. Type: @${this.name} use this group <code>`));
      return;
    }
    c.name = await this.members.touch(c.uid, c.groupId);
    if (cmd) return this.onCommand(c, cmd);
    return this.onQuestion(c, text);
  }

  async reply(c, messages) {
    const list = (Array.isArray(messages) ? messages : [messages]).flat().filter(Boolean).slice(0, 5);
    if (c.isTeam && list.length < 5) {
      const notices = await this.takeNotices(); // e.g. "YouTube connected": rides on a free reply
      if (notices) list.push(F.textMsg(notices));
    }
    if (!list.length) return;
    try {
      await this.line.reply(c.replyToken, list);
    } catch (err) {
      if (c.slow && Number(err?.status) === 400 && c.groupId) return this.line.push(c.groupId, list, { kind: 'late_reply' });
      throw err;
    }
  }

  async register(c, code) {
    if (c.isTeam) return this.reply(c, F.textMsg('This is already the team group ✓'));
    if (c.teamSet) return this.reply(c, F.textMsg('I already have a team group. To move me, delete the team_group row in the Sheet\'s Kv tab first.'));
    if (!this.cfg.groupCode) return this.reply(c, F.textMsg('No group code is set. Re-run the setup script.'));
    if (code !== this.cfg.groupCode) return this.reply(c, F.textMsg('That code is not right. It is at the end of the setup in Cloud Shell (GROUP_CODE in .env).'));
    await this.db.kvSet('team_group', c.groupId);
    c.isTeam = true;
    c.name = await this.members.touch(c.uid, c.groupId);
    await this.db.log(c.name, c.groupId, 'register_group');
    return this.reply(c, [
      F.infoMessage({
        title: 'This is now the DekBiz team group ✓', sub: 'Everyone here can approve uploads',
        lines: [`Every day at ${String(this.cfg.schedule.reviewHour).padStart(2, '0')}:00 I post the videos to review. Nothing is uploaded until someone taps Approve.`],
        buttons: [F.say('Channels', `@${this.name} channels`), F.say('Help', `@${this.name} help`)],
      }),
    ]);
  }

  boardUrl() { return this.cfg.board.liffId ? `https://liff.line.me/${this.cfg.board.liffId}` : ''; }

  // ---- commands ------------------------------------------------------------
  async onCommand(c, cmd) {
    switch (cmd.cmd) {
      case 'help': return this.reply(c, F.helpMessage(this.name, { boardUrl: this.boardUrl() }));
      case 'today': {
        const msg = await this.todayMessage();
        return this.reply(c, msg || F.textMsg(`Nothing planned for today. Type "@${this.name} queue" to see what's waiting.`));
      }
      case 'queue': return this.reply(c, await this.queueMessage());
      case 'channels': return this.reply(c, await this.channelsMessage());
      case 'connect': return this.reply(c, await this.connectMessage(cmd.rest));
      case 'scan': {
        c.slow = true;
        const r = await this.library.sync().catch((err) => ({ error: String(err?.message || err) }));
        if (r.error) return this.reply(c, F.textMsg(`I can't read the Drive folder yet: ${r.error.slice(0, 200)}\nShare the folder with the bot's service account (Viewer).`));
        if (r.skipped) return this.reply(c, F.textMsg('No Drive folder is set (DRIVE_FOLDER_ID). Re-run the setup script.'));
        const lines = [`Drive checked ✓ ${r.channels} channel${r.channels === 1 ? '' : 's'}, ${r.added} new video${r.added === 1 ? '' : 's'}.`];
        if (r.newChannels.length) lines.push(`New channel${r.newChannels.length > 1 ? 's' : ''}: ${r.newChannels.join(', ')}. Pick platforms: @${this.name} channels`);
        if (r.missing) lines.push(`${r.missing} video${r.missing > 1 ? 's are' : ' is'} no longer in Drive.`);
        return this.reply(c, F.textMsg(lines.join('\n')));
      }
      case 'status': {
        const [push, ai, members, channels] = await Promise.all([this.line.quota(), this.ai.status().catch(() => ({ label: this.ai.label })), this.members.all(), this.library.channels()]);
        return this.reply(c, F.statusMessage({
          push, ai: { label: ai.label, resting: await this.ai.resting().catch(() => false) }, members: members.length,
          drive: this.cfg.driveFolderId ? 'folder set' : 'not set', channels: channels.map((ch) => ch.name).join(', ') || 'none yet',
        }));
      }
      case 'board': {
        const url = this.boardUrl();
        return this.reply(c, url ? F.infoMessage({ title: 'The DekBiz board', buttons: [F.link('Open the board', url)] }) : F.textMsg('The web board is not set up yet (README > Web board).'));
      }
      default: return undefined;
    }
  }

  async onQuestion(c, text) {
    if (!text) return this.reply(c, F.helpMessage(this.name, { boardUrl: this.boardUrl() }));
    c.slow = true;
    try {
      const [channels, videos, uploads] = await Promise.all([this.library.channels(), this.library.videos(), this.library.uploads()]);
      const answer = await ask(this.ai, { botName: this.name, text, data: { today: this.library.clock().day, channels, videos, uploads } });
      return this.reply(c, F.textMsg(answer || 'Hmm, not sure. Try "@DekBiz help".'));
    } catch (err) {
      if (err instanceof AiResting || err instanceof AiOff) return this.reply(c, F.textMsg(this.ai.restingText(err)));
      console.error('ai failed', err?.message || err);
      return this.reply(c, F.textMsg('The AI had a problem. Buttons and commands still work (@DekBiz help).'));
    }
  }

  // ---- cards ---------------------------------------------------------------
  /** Everything a video card needs: channel platforms, connected accounts, signed links, last results. */
  async viewOf(v, { withResults = true } = {}) {
    const ch = await this.library.channel(v.channel_id);
    const platforms = ch?.platformList || [];
    const connected = new Set(PLATFORMS.filter((p) => ch?.[p]));
    const links = this.mediaLinks(v);
    const results = withResults && ['posted', 'partial', 'failed'].includes(v.status) ? await this.library.uploads(v.id) : [];
    return { today: this.library.clock().day, platforms, connected, links, results };
  }

  mediaLinks(v) {
    const thumb = this.links.url(`/media/thumb/${v.id}`, 7 * DAY);
    const watch = this.links.url(`/media/watch/${v.id}`, 7 * DAY);
    return thumb || watch ? { thumb, watch } : null;
  }

  async todayMessage({ skipped = 0 } = {}) {
    const list = await this.library.today();
    if (!list.length) return null;
    const items = [];
    for (const video of list) items.push({ video, ...(await this.viewOf(video)) });
    return F.reviewMessage(items, { today: this.library.clock().day, skipped });
  }

  async videoReply(c, v, headline) {
    const o = await this.viewOf(v);
    return this.reply(c, [headline ? F.textMsg(headline) : null, F.videoMessage(v, o, headline)]);
  }

  async queueMessage() {
    const [channels, videos] = await Promise.all([this.library.channels(), this.library.videos()]);
    const { day } = this.library.clock();
    return F.queueMessage(channels.map((channel) => ({
      channel,
      queued: videos.filter((v) => v.channel_id === channel.id && v.status === 'queued'),
      planned: videos.filter((v) => v.channel_id === channel.id && ['proposed', 'approved', 'uploading'].includes(v.status) && v.plan_date >= day),
    })), day);
  }

  async channelsMessage(only = null) {
    const [channels, videos] = await Promise.all([this.library.channels(), this.library.videos()]);
    const list = channels.filter((ch) => !only || ch.id === only).map((channel) => ({
      channel,
      connected: Object.fromEntries(PLATFORMS.map((p) => [p, channel[p] || ''])),
      queued: videos.filter((v) => v.channel_id === channel.id && v.status === 'queued').length,
    }));
    return F.channelsMessage(list, { connectLink: (ch, p) => this.connectUrl(ch, p) });
  }

  connectUrl(ch, p) {
    // openExternalBrowser: Google and others refuse to sign in inside LINE's own browser
    return this.links.url(`/connect/${p}/${ch.id}`, 30 * 60_000, { openExternalBrowser: '1' });
  }

  async connectMessage(rest = '') {
    const words = String(rest).toLowerCase().split(/\s+/).filter(Boolean);
    const want = PLATFORMS.find((p) => words.includes(p));
    const channels = await this.library.channels();
    const rows = [];
    for (const ch of channels) {
      const named = !words.filter((w) => !PLATFORMS.includes(w)).length || ch.name.toLowerCase().includes(words.filter((w) => !PLATFORMS.includes(w)).join(' '));
      if (!named) continue;
      for (const p of (want ? [want] : ch.platformList)) {
        rows.push({ channel: ch, platform: p, url: this.connectUrl(ch, p), ready: !!this.connectUrl(ch, p), connected: !!ch[p] });
      }
    }
    if (!channels.length) return F.textMsg(`No channels yet. Put channel folders in the DekBiz Drive folder, then type "@${this.name} scan".`);
    if (!rows.length) return F.textMsg(`Pick platforms first: @${this.name} channels`);
    const open = rows.filter((r) => !r.connected || want);
    return F.connectMessage(open.map((r) => ({ ...r, ready: r.ready })));
  }

  // ---- buttons -------------------------------------------------------------
  async onPostback(c) {
    const p = new URLSearchParams(c.event.postback?.data || '');
    const params = c.event.postback?.params || {};
    const a = p.get('a');
    const id = p.get('v');
    const by = c.name || 'someone';
    switch (a) {
      case 'approve': {
        const r = await this.library.approve(id, by);
        if (!r.ok) return this.reply(c, F.textMsg(why(r)));
        if (r.same) return this.videoReply(c, r.video, `Already approved by ${r.video.decided_by} ✓`);
        await this.db.log(by, c.groupId, 'approve', id);
        return this.videoReply(c, r.video, `✓ ${by} approved it. Posting ${when(r.video, this.library.clock().day)} to ${await this.platformText(r.video)}.`);
      }
      case 'reject': {
        const r = await this.library.reject(id, by);
        if (!r.ok) return this.reply(c, F.textMsg(why(r)));
        await this.db.log(by, c.groupId, 'reject', id);
        return this.videoReply(c, r.video, `✗ ${by} rejected it. It won't be posted.`);
      }
      case 'undo': {
        const r = await this.library.undo(id, by);
        if (!r.ok) return this.reply(c, F.textMsg(why(r)));
        await this.db.log(by, c.groupId, 'undo', id);
        return this.videoReply(c, r.video, `↩ Back to waiting for an OK (${by}).`);
      }
      case 'time': {
        const [date, rawTime] = String(params.datetime || '').split('T');
        const time = roundUpHour(rawTime);
        if (!isDayKey(date) || !isTime(time)) return this.reply(c, F.textMsg('Pick a date and time with the button.'));
        const r = await this.library.setTime(id, date, time);
        if (!r.ok) return this.reply(c, F.textMsg(r.why === 'past' ? 'That time has passed. Pick a later one.' : why(r)));
        const note = rawTime !== time ? ` (I post on the hour, so ${time})` : '';
        return this.videoReply(c, r.video, `🕐 ${by} moved it to ${when(r.video, this.library.clock().day)}${note}.`);
      }
      case 'swap': {
        const cur = await this.library.video(id);
        if (!cur) return this.reply(c, F.textMsg('That video is gone from the list.'));
        const options = (await this.library.queueOf(cur.channel_id)).filter((v) => v.id !== cur.id);
        return this.reply(c, F.swapMessage(cur, options));
      }
      case 'pick': {
        const r = await this.library.swap(id, p.get('o'), by);
        if (!r.ok) return this.reply(c, F.textMsg(r.why === 'taken' ? 'That one is already planned. Tap Swap again.' : why(r)));
        await this.db.log(by, c.groupId, 'swap', `${id} -> ${r.video.id}`);
        return this.videoReply(c, r.video, `⇄ ${by} swapped it. Approve the new one?`);
      }
      case 'now': {
        const v = await this.library.video(id);
        if (!v || v.status !== 'approved') return this.reply(c, F.textMsg(v ? why({ why: v.status }) : 'That video is gone from the list.'));
        const { day, time } = this.library.clock();
        await this.library.setTime(id, day, time);
        await this.reply(c, F.textMsg(`⚡ Posting "${v.title || v.episode}" now (${by}). I'll report back here when it's done.`));
        await this.db.log(by, c.groupId, 'post_now', id);
        return this.runNow(id, by);
      }
      case 'retry': {
        const v = await this.library.video(id);
        if (!v || !['partial', 'failed'].includes(v.status)) return this.reply(c, F.textMsg(v ? why({ why: v.status }) : 'That video is gone.'));
        await this.reply(c, F.textMsg(`↻ Trying the failed platforms again (${by}). I'll report back here.`));
        await this.db.log(by, c.groupId, 'retry', id);
        return this.runNow(id, by);
      }
      case 'plat': {
        const ch = await this.library.togglePlatform(p.get('c'), p.get('p'));
        if (!ch) return this.reply(c, F.textMsg('That channel is gone.'));
        await this.db.log(by, c.groupId, 'platforms', `${ch.name}: ${ch.platforms}`);
        return this.reply(c, await this.channelsMessage(ch.id));
      }
      case 'ctime': {
        const time = roundUpHour(String(params.time || ''));
        if (!isTime(time)) return this.reply(c, F.textMsg('Pick a time with the button.'));
        const ch = await this.library.updateChannel(p.get('c'), { time });
        if (!ch) return this.reply(c, F.textMsg('That channel is gone.'));
        return this.reply(c, [F.textMsg(`🕐 ${ch.name} now posts at ${time} (from the next review card).`), await this.channelsMessage(ch.id)]);
      }
      case 'active': {
        const cur = await this.library.channel(p.get('c'));
        if (!cur) return this.reply(c, F.textMsg('That channel is gone.'));
        const ch = await this.library.updateChannel(cur.id, { active: cur.isActive ? 'no' : 'yes' });
        return this.reply(c, [F.textMsg(cur.isActive ? `⏸ ${ch.name} is paused: no videos are proposed.` : `▶ ${ch.name} is back on.`), await this.channelsMessage(ch.id)]);
      }
      default: return undefined;
    }
  }

  async platformText(v) {
    const ch = await this.library.channel(v.channel_id);
    const list = ch?.platformList || [];
    return list.length ? list.map((p) => PLATFORM_NAME[p]).join(', ') : 'no platforms yet (set them: @DekBiz channels)';
  }

  // ---- small notices that ride on the next free reply ----------------------
  async queueNotice(text) { await this.db.kvUpdate('group_notices', (l) => [...(l || []), text].slice(-10), []); }
  async takeNotices() {
    const list = await this.db.kvGet('group_notices', []);
    if (!list?.length) return '';
    await this.db.kvDel('group_notices');
    return list.join('\n');
  }
}

const when = (v, today) => `${v.plan_date === today ? 'today' : v.plan_date} at ${v.plan_time}`;
function why(r) {
  const s = r.why;
  if (s === 'gone') return 'That video is gone from the list.';
  if (s === 'uploading') return 'It is uploading right now ⏳';
  if (s === 'posted') return 'It is already posted ✓';
  if (s === 'rejected') return 'It was rejected. Tap Undo reject first.';
  if (s === 'missing') return 'The folder is no longer in Drive.';
  if (s === 'queued') return 'It is back in the queue (not planned).';
  return `Can't do that now (status: ${s}).`;
}
