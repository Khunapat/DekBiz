// Chat handling. The bot lives in ONE team group and serves every channel from it:
//   - normal chat is ignored (no AI, no reply);
//   - "@<name> <command>" runs a command (no AI);
//   - "@<name> <anything else>" gets a short AI answer;
//   - buttons on cards work for anyone in the team group (no AI, free replies).
// 1:1 chats and other groups only get a pointer to the team group.

import { AiOff, AiResting } from './ai/index.js';
import { ask } from './ai/ask.js';
import * as F from './flex.js';
import { PLATFORMS } from './library.js';
import { DAY } from './links.js';
import { makeBrand } from './brand.js';
import { Actions } from './actions.js';
import { quietActivity } from './activity.js';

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
  constructor({ cfg, db, line, ai, members, library, links, runNow = async () => {}, drive = null, brand = null, activity = quietActivity, actions = null, tokens = null }) {
    Object.assign(this, { cfg, db, line, ai, members, library, links, runNow, drive, activity });
    this.brand = brand || makeBrand(cfg);
    this.name = this.brand.name;
    this.actions = actions || new Actions({ cfg, db, library, tokens, activity, runNow, brand: this.brand });
    F.configure({ brand: this.brand, web: (path) => this.webUrl(path) });
  }

  async handle(event) {
    const src = event.source || {};
    const c = { event, uid: src.userId || '', groupId: src.groupId || '', replyToken: event.replyToken, type: src.type };
    if (src.type !== 'group') {
      if (event.type === 'message' || event.type === 'follow' || event.type === 'postback') {
        return this.reply(c, F.textMsg(`Hi! I only work in the ${this.name} team group. Talk to me there with @${this.name}.`));
      }
      return;
    }
    const team = await this.members.teamGroup();
    c.isTeam = !!team && team === c.groupId;
    c.teamSet = !!team;

    if (event.type === 'join') {
      if (c.isTeam) return this.reply(c, F.helpMessage());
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
    await this.activity.info('register_group', `${c.name} made this LINE group the team group. Everyone in it can now approve uploads and use the web app.`, { who: c.name, chat: 'LINE' });
    return this.reply(c, [
      F.infoMessage({
        title: `This is now the ${this.name} team group ✓`, sub: 'Everyone here can approve uploads',
        lines: [`Every day at ${String(this.cfg.schedule.reviewHour).padStart(2, '0')}:00 I post the videos to review. Nothing is uploaded until someone taps Approve.`],
        buttons: [F.say('Channels', `@${this.name} channels`), F.say('Help', `@${this.name} help`)],
      }),
    ]);
  }

  /**
   * Address of a web app page for links on cards: '' (overview), '/video/<id>',
   * '/channel/<id>', '/activity', '/help'. Inside LINE the LIFF address signs the
   * person in by itself; without LIFF there is no sign-in, so there is no link.
   */
  webUrl(path = '') { return this.cfg.board.liffId ? `https://liff.line.me/${this.cfg.board.liffId}${path}` : ''; }
  boardUrl() { return this.webUrl(''); }

  // ---- commands ------------------------------------------------------------
  async onCommand(c, cmd) {
    switch (cmd.cmd) {
      case 'help': return this.reply(c, F.helpMessage());
      case 'today': {
        const msg = await this.todayMessage();
        return this.reply(c, msg || F.textMsg(`Nothing planned for today. Type "@${this.name} queue" to see what's waiting.`));
      }
      case 'queue': return this.reply(c, await this.queueMessage());
      case 'channels': return this.reply(c, await this.channelsMessage());
      case 'connect': return this.reply(c, await this.connectMessage(cmd.rest));
      case 'scan': {
        c.slow = true;
        const r = await this.actions.scan(c.name || 'someone', 'LINE');
        return this.reply(c, F.textMsg(r.text));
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
        return this.reply(c, url
          ? F.infoMessage({ title: `${this.name} on the web`, sub: 'Every channel, the queue, settings and the activity log', buttons: [F.link('Open the web app', url)], web: null })
          : F.textMsg('The web app is not set up yet (README > Web app).'));
      }
      default: return undefined;
    }
  }

  async onQuestion(c, text) {
    if (!text) return this.reply(c, F.helpMessage());
    c.slow = true;
    try {
      const [channels, videos, uploads] = await Promise.all([this.library.channels(), this.library.videos(), this.library.uploads()]);
      const answer = await ask(this.ai, { botName: this.name, text, data: { today: this.library.clock().day, channels, videos, uploads } });
      return this.reply(c, F.textMsg(answer || `Hmm, not sure. Try "${this.brand.cmd('help')}".`));
    } catch (err) {
      if (err instanceof AiResting || err instanceof AiOff) return this.reply(c, F.textMsg(this.ai.restingText(err)));
      console.error('ai failed', err?.message || err);
      return this.reply(c, F.textMsg(`The AI had a problem. Buttons and commands still work (${this.brand.cmd('help')}).`));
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
    return { today: this.library.clock().day, color: ch?.color || '', platforms, connected, links, results };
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
    if (!channels.length) return F.textMsg(`No channels yet. Put channel folders in the Drive folder, then type "@${this.name} scan".`);
    if (!rows.length) return F.textMsg(`Pick platforms first: @${this.name} channels`);
    const open = rows.filter((r) => !r.connected || want);
    return F.connectMessage(open.map((r) => ({ ...r, ready: r.ready })));
  }

  // ---- buttons -------------------------------------------------------------
  // Every button goes through src/actions.js, the same code the web app uses,
  // so a tap is written to the activity log with the person's name.
  async onPostback(c) {
    const p = new URLSearchParams(c.event.postback?.data || '');
    const params = c.event.postback?.params || {};
    const a = p.get('a');
    const id = p.get('v');
    const by = c.name || 'someone';
    const A = this.actions;
    const say = (r) => this.reply(c, F.textMsg(r.text));
    switch (a) {
      case 'approve': case 'reject': case 'undo': {
        const r = await A[a](id, by, 'LINE');
        return r.ok ? this.videoReply(c, r.video, r.text) : say(r);
      }
      case 'time': {
        const [date, rawTime] = String(params.datetime || '').split('T');
        const r = await A.setTime(id, date, rawTime, by, 'LINE');
        return r.ok ? this.videoReply(c, r.video, r.text) : say(r);
      }
      case 'swap': {
        const cur = await this.library.video(id);
        if (!cur) return this.reply(c, F.textMsg('That video is gone from the list.'));
        const options = (await this.library.queueOf(cur.channel_id)).filter((v) => v.id !== cur.id);
        const ch = await this.library.channel(cur.channel_id);
        return this.reply(c, F.swapMessage(cur, options, { color: ch?.color }));
      }
      case 'pick': {
        const r = await A.swap(id, p.get('o'), by, 'LINE');
        return r.ok ? this.videoReply(c, r.video, r.text) : say(r);
      }
      case 'now': case 'retry': case 'again': {
        const r = a === 'now' ? await A.postNow(id, by, 'LINE') : await A.retry(id, by, 'LINE', { again: a === 'again', checked: p.has('t') ? p.get('t') : null });
        if (!r.ok) return say(r);
        await say(r);
        return r.start();
      }
      case 'confirm': {
        const r = await A.confirmPosted(id, by, 'LINE', { checked: p.has('t') ? p.get('t') : null });
        return r.ok ? this.videoReply(c, r.video, r.text) : say(r);
      }
      case 'plat': {
        const r = await A.togglePlatform(p.get('c'), p.get('p'), by, 'LINE');
        return r.ok ? this.reply(c, await this.channelsMessage(r.channel.id)) : say(r);
      }
      case 'ctime': {
        const r = await A.setChannelTime(p.get('c'), params.time, by, 'LINE');
        return r.ok ? this.reply(c, [F.textMsg(r.text), await this.channelsMessage(r.channel.id)]) : say(r);
      }
      case 'active': {
        const r = await A.toggleActive(p.get('c'), by, 'LINE');
        return r.ok ? this.reply(c, [F.textMsg(r.text), await this.channelsMessage(r.channel.id)]) : say(r);
      }
      default: return undefined;
    }
  }

  // ---- small notices that ride on the next free reply ----------------------
  async queueNotice(text) { await this.db.kvUpdate('group_notices', (l) => [...(l || []), text].slice(-10), []); }
  async takeNotices() {
    // read and cleared in one step, under the same lock as queueNotice: a notice added at that moment is never lost
    let list = [];
    await this.db.kvUpdate('group_notices', (l) => { list = l || []; return list.length ? null : undefined; }, []);
    return list.length ? list.join('\n') : '';
  }
}
