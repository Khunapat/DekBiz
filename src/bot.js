// Chat handling. The bot lives in ONE team group and serves every channel from it:
//   - normal chat is ignored (no AI, no reply);
//   - "@<name> <command>" runs a command (no AI);
//   - "@<name> <anything else>" gets a short AI answer;
//   - buttons on cards work for anyone in the team group (no AI, free replies).
// 1:1 chats and other groups only get a pointer to the team group.

import { AiOff, AiResting } from './ai/index.js';
import { ask } from './ai/ask.js';
import * as F from './flex.js';
import { PLATFORMS, PLATFORM_NAME, blockedWord } from './library.js';
import { isDraft, videoState } from './states.js';
import { logoPath } from './logos.js';
import { noteLast, LAST_KEY } from './health.js';
import { DAY } from './links.js';
import { makeBrand } from './brand.js';
import { Actions, whyNot } from './actions.js';
import { quietActivity } from './activity.js';
import { folderName } from './plan.js';
import { isDayKey, addDays, formatDay } from './dates.js';

/** Commands (after the @mention). Returns { cmd, ...args } or null. */
export function command(text) {
  const s = String(text || '').trim().replace(/\s+/g, ' ');
  let m;
  if ((m = /^use this group\s*(\S*)$/i.exec(s))) return { cmd: 'register', code: m[1] };
  if (/^(help|\?|menu|commands?)$/i.test(s)) return { cmd: 'help' };
  if (/^(today|review)$/i.test(s)) return { cmd: 'today' };
  // the plan: the next days of every channel ("next" used to mean the queue, "plan" today's card)
  if (/^(plan|next|week|calendar|schedule|coming up)$/i.test(s)) return { cmd: 'plan' };
  // "post Story B": the next post comes from that folder
  if ((m = /^post\b\s*(.*)$/i.exec(s))) return { cmd: 'post', rest: m[1] };
  if (/^(problems?|issues?|attention|todo)$/i.test(s)) return { cmd: 'problems' };
  if (/^drafts?$/i.test(s)) return { cmd: 'drafts' };
  if (/^(queue|waiting)$/i.test(s)) return { cmd: 'queue' };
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
  constructor({ cfg, db, line, ai, members, library, links, runNow = async () => {}, drive = null, brand = null, activity = quietActivity, actions = null, tokens = null, care = null }) {
    Object.assign(this, { cfg, db, line, ai, members, library, links, runNow, drive, activity, care });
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
        title: `Hi, I'm ${this.name} 👋`, sub: this.cfg.autoPost ? 'I post your videos from Drive every day' : 'I post your videos after you approve them',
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
        title: `This is now the ${this.name} team group ✓`, sub: this.cfg.autoPost ? 'Everyone here can change the plan' : 'Everyone here can approve uploads',
        lines: [this.cfg.autoPost
          ? `Each channel posts its next video by itself every day at its post time (${this.cfg.schedule.uploadTime} unless you change it), then I report here. Type "${this.brand.cmd('plan')}" to see what is next, pick another video or skip a day.`
          : `Every day at ${String(this.cfg.schedule.reviewHour).padStart(2, '0')}:00 I post the videos to review. Nothing is uploaded until someone taps Approve.`],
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
        // today's videos and what needs a person, then what the auto-post channels post next
        const [msg, next] = [await this.todayMessage(), await this.nextUpMessage().catch(() => null)];
        if (msg || next) return this.reply(c, [msg, next]);
        return this.reply(c, F.textMsg(`Nothing planned for today and nothing needs you. Type "@${this.name} queue" to see what's waiting.`));
      }
      case 'plan': return this.reply(c, await this.planMessage());
      case 'post': return this.postFrom(c, cmd.rest);
      case 'problems': {
        const items = this.care ? await this.care.attention() : [];
        return this.reply(c, F.problemsMessage(items));
      }
      case 'drafts': return this.reply(c, await this.draftsMessage());
      case 'queue': return this.reply(c, await this.queueMessage());
      case 'channels': return this.reply(c, await this.channelsMessage());
      case 'connect': return this.reply(c, await this.connectMessage(cmd.rest));
      case 'scan': {
        c.slow = true;
        const r = await this.actions.scan(c.name || 'someone', 'LINE');
        return this.reply(c, F.textMsg(r.text));
      }
      case 'status': {
        const [push, members, channels, last] = await Promise.all([this.line.quota(), this.members.all(), this.library.liveChannels(), this.db.kvGet(LAST_KEY, {}).catch(() => ({}))]);
        const off = /^off|none$/i.test(String(this.ai.label || ''));
        return this.reply(c, F.statusMessage({
          push, ai: { off, resting: off ? false : await this.ai.resting().catch(() => false) }, members: members.length,
          drive: this.cfg.driveFolderId ? 'folder set' : 'not set', channels: channels.map((ch) => ch.name).join(', ') || 'none yet',
          practice: channels.filter((ch) => ch.isPractice || ch.practiceNote).map((ch) => ({ name: ch.name, on: !!ch.isPractice, note: ch.practiceNote || '' })),
          last: last || {}, when: (iso) => this.library.when(iso) || 'not yet',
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
      const answer = await ask(this.ai, { botName: this.name, text, data: await this.library.aiData() });
      if (answer) await noteLast(this.db, 'ai', this.library.now());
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
    const results = withResults && ['posted', 'partial', 'failed', 'uploading'].includes(v.status) ? await this.library.uploads(v.id) : [];
    const now = this.library.clock();
    return {
      today: now.day, now: { day: now.day, time: now.time }, color: ch?.color || '', logo: logoPath(ch), platforms, connected, links, results,
      accounts: Object.fromEntries(PLATFORMS.map((p) => [p, ch?.[p] || ''])), hold: !!ch?.isHeld,
    };
  }

  mediaLinks(v) {
    const thumb = this.links.url(`/media/thumb/${v.id}`, 7 * DAY);
    const watch = this.links.url(`/media/watch/${v.id}`, 7 * DAY);
    return thumb || watch ? { thumb, watch } : null;
  }

  /**
   * The Today card, from what is true now: today's videos, plus videos from other days
   * that still need a person (drafts to publish, uploads to check), plus channels low on videos.
   */
  async todayMessage({ skipped = 0, only = null } = {}) {
    // `only`: which of today's videos to show (the morning card leaves out auto-post channels)
    const list = (await this.library.today()).filter((v) => !only || only(v));
    const now = this.library.clock();
    const items = [];
    for (const video of list) items.push({ video, ...(await this.viewOf(video)) });
    const attention = this.care ? await this.care.attention().catch(() => []) : [];
    const needIds = [...new Set(attention.filter((a) => a.videoId && ['draft', 'checking', 'failed'].includes(a.kind)).map((a) => a.videoId))].filter((id) => !list.some((v) => v.id === id));
    const needs = [];
    for (const id of needIds.slice(0, 6)) {
      const video = await this.library.video(id);
      if (video) needs.push({ video, ...(await this.viewOf(video)) });
    }
    const channels = await this.library.liveChannels();
    const per = Math.max(1, this.cfg.schedule.perChannelPerDay || 1);
    const low = attention.filter((a) => /^(low|empty):/.test(a.key)).map((a) => {
      const ch = channels.find((x) => x.id === a.channelId);
      const waiting = Number(/only (\d+)/.exec(a.text)?.[1] || 0);
      return { name: a.channel, color: ch?.color || '', waiting, days: Math.floor(waiting / per) };
    });
    if (!items.length && !needs.length) return null;
    return F.reviewMessage(items, { today: now.day, now: { day: now.day, time: now.time }, skipped, needs, low });
  }

  /** "@<name> drafts": every inbox draft or private post still to be made public by hand. */
  async draftsMessage() {
    const [all, uploads, channels] = await Promise.all([this.library.videos(), this.library.uploads(), this.library.liveChannels()]);
    // only videos of channels still in use (a removed channel's drafts are history)
    const live = new Set(channels.map((c) => c.id));
    const byId = new Map(all.filter((v) => live.has(v.channel_id)).map((v) => [v.id, v]));
    const drafts = uploads.filter(isDraft).map((u) => ({ video: byId.get(u.video_id), platform: u.platform, at: u.finished || u.started, privacy: u.privacy }))
      .filter((d) => d.video).map((d) => ({ ...d, color: channels.find((c) => c.id === d.video.channel_id)?.color || '' }))
      .sort((a, b) => String(a.at).localeCompare(String(b.at)));
    return F.draftsMessage(drafts, { when: (iso) => this.library.when(iso) || 'a while' });
  }

  async videoReply(c, v, headline) {
    const o = await this.viewOf(v);
    return this.reply(c, [headline ? F.textMsg(headline) : null, F.videoMessage(v, o, headline)]);
  }

  async queueMessage() {
    const [channels, videos] = await Promise.all([this.library.liveChannels(), this.library.videos()]);
    const { day } = this.library.clock();
    const pins = await this.library.pins().catch(() => []);
    const nextOf = async (channel) => {
      const row = this.nextRow(await this.library.plan(channel, { days: 2, videos, pins }).catch(() => [{ picks: [] }, { picks: [] }]));
      return row?.picks?.[0] ? { date: row.date, time: channel.time, video: row.picks[0].video } : null;
    };
    const nexts = new Map();
    for (const channel of channels) nexts.set(channel.id, await nextOf(channel));
    return F.queueMessage(channels.map((channel) => ({
      channel,
      // its folders (they take turns) and what the plan says goes out next
      folders: this.library.folders(channel, videos.filter((v) => v.channel_id === channel.id)), next: nexts.get(channel.id),
      queued: videos.filter((v) => v.channel_id === channel.id && v.status === 'queued'),
      planned: videos.filter((v) => v.channel_id === channel.id && ['proposed', 'approved', 'uploading'].includes(v.status) && v.plan_date >= day),
    })), day);
  }

  async channelsMessage(only = null) {
    const [channels, videos] = await Promise.all([this.library.liveChannels(), this.library.videos()]);
    const list = channels.filter((ch) => !only || ch.id === only).map((channel) => ({
      channel,
      connected: Object.fromEntries(PLATFORMS.map((p) => [p, channel[p] || ''])),
      queued: videos.filter((v) => v.channel_id === channel.id && v.status === 'queued').length,
    }));
    return F.channelsMessage(list);
  }

  connectUrl(ch, p) {
    // openExternalBrowser: Google and others refuse to sign in inside LINE's own browser
    return this.links.url(`/connect/${p}/${ch.id}`, 30 * 60_000, { openExternalBrowser: '1' });
  }

  async connectMessage(rest = '') {
    const words = String(rest).toLowerCase().split(/\s+/).filter(Boolean);
    const want = PLATFORMS.find((p) => words.includes(p));
    // never a sign-in link for a removed channel
    const channels = await this.library.liveChannels();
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

  // ---- the plan ---------------------------------------------------------------
  /** The day a channel's next post is decided for: today while today can still get one, else tomorrow. */
  nextRow(rows) {
    const [today, tomorrow] = rows;
    return today.open && (today.picks.length || today.skip) ? today : tomorrow || today;
  }

  /** Why a channel with videos waiting has nothing to post: its folders wait at a video that is not ready ('' otherwise). */
  waitWord(ch, mine) {
    const { inOrder, waits } = this.library.autoOrder(ch, mine);
    if (inOrder.length || !waits[0]) return '';
    const name = F.clip(waits[0].video.title || waits[0].video.episode || 'a video', 40);
    return waits[0].why === 'copy' ? `Waiting: "${name}" looks like a second copy` : `Waiting: "${name}" has no post text`;
  }

  /** "Next up": what each channel in auto-post mode posts next (null when no channel is). */
  async nextUpMessage() {
    const [channels, videos, pins] = await Promise.all([this.library.liveChannels(), this.library.videos(), this.library.pins()]);
    const items = [];
    // every channel that posts by itself, also one that cannot right now (paused, on hold): the card says so
    for (const ch of channels.filter((c) => c.isAuto)) {
      const row = this.nextRow(await this.library.plan(ch, { days: 2, videos, pins }));
      const mine = videos.filter((v) => v.channel_id === ch.id);
      const left = mine.filter((v) => this.library.pickable(v, ch)).length;
      items.push({ channel: ch, date: row.date, row, blocked: blockedWord(ch), left, wait: this.waitWord(ch, mine) });
    }
    return F.nextUpMessage(items, { today: this.library.clock().day });
  }

  /** "@<name> plan": the next 7 days of every channel. */
  async planMessage() {
    const [channels, videos, pins] = await Promise.all([this.library.liveChannels(), this.library.videos(), this.library.pins()]);
    const list = [];
    const ups = await this.library.uploads().catch(() => []);
    for (const ch of channels) {
      const rows = await this.library.plan(ch, { days: 7, videos, pins });
      // the real state of a video already planned or posted for a day (a draft or a failure is never shown as done)
      const states = {};
      for (const v of rows.flatMap((r) => r.taken || [])) {
        const st = videoState(v, ups.filter((u) => u.video_id === v.id), { platforms: ch.platformList, accounts: ch, hold: ch.isHeld });
        states[v.id] = { key: st.key, label: st.label };
      }
      list.push({ channel: ch, rows, logo: logoPath(ch), blocked: ch.isActive ? blockedWord(ch) : '', wait: this.waitWord(ch, videos.filter((v) => v.channel_id === ch.id)), states });
    }
    return F.planMessage(list, { today: this.library.clock().day });
  }

  /** One day of one channel, with the buttons to change it. Today's video, once it is decided, is shown as it is. */
  async dayMessage(channelId, date) {
    const ch = await this.library.channel(channelId);
    if (!ch) return F.textMsg('That channel is gone.');
    if (ch.isRemoved) return F.textMsg(whyNot({ why: 'removed' }));
    const { day } = this.library.clock();
    if (!isDayKey(date)) return F.textMsg('Pick a day.');
    if (date < day) return F.textMsg('That day has passed. Pick today or a later day.');
    if (date > addDays(day, 180)) return F.textMsg('That is more than 180 days ahead. Pick a nearer day.');
    const [row] = await this.library.plan(ch, { from: date, days: 1 });
    if (!row.picks.length && !row.skip && row.taken.length) {
      // a video is already planned or posted for that day: it is shown as it is
      const v = row.taken[0];
      return F.videoMessage(v, await this.viewOf(v), `${date === day ? 'Today' : formatDay(date, day)} on ${ch.name}`);
    }
    const v = row.picks[0]?.video || null;
    const mine = (await this.library.videos()).filter((x) => x.channel_id === ch.id);
    return F.dayMessage({ channel: ch, date, row, today: day, links: v ? this.mediaLinks(v) : null, logo: logoPath(ch), blocked: ch.isActive ? blockedWord(ch) : '', wait: this.waitWord(ch, mine) });
  }

  /** The folders and videos a channel can post on `date` (the pick list). */
  async chooseMessage(channelId, date) {
    const ch = await this.library.channel(channelId);
    if (!ch) return F.textMsg('That channel is gone.');
    if (ch.isRemoved) return F.textMsg(whyNot({ why: 'removed' }));
    const { day } = this.library.clock();
    const mine = (await this.library.videos()).filter((v) => v.channel_id === ch.id);
    const pickable = mine.filter((v) => this.library.pickable(v, ch));
    const folders = this.library.folders(ch, mine);
    const [row] = isDayKey(date) && date >= day ? await this.library.plan(ch, { from: date, days: 1 }) : [null];
    const cur = row?.picks?.[0]?.video?.id || '';
    // the next video of each folder first, then the ones after them
    const firsts = folders.map((f) => f.next);
    const videos = [...firsts, ...pickable.filter((v) => !firsts.includes(v))].filter((v) => v.id !== cur);
    return F.chooseMessage({ channel: ch, date, today: day, folders, videos, logo: logoPath(ch) });
  }

  /**
   * "@<name> post <folder>": the channel's next post comes from that folder. The name must
   * match one folder of one channel; otherwise the choices are shown as buttons (never a guess).
   */
  async postFrom(c, rest = '') {
    const want = String(rest || '').trim().toLowerCase();
    const [channels, videos, pins] = await Promise.all([this.library.liveChannels(), this.library.videos(), this.library.pins()]);
    const all = [];
    for (const ch of channels.filter((x) => x.isActive)) {
      for (const f of this.library.folders(ch, videos.filter((v) => v.channel_id === ch.id))) all.push({ ch, f });
    }
    if (!all.length) {
      const active = channels.filter((x) => x.isActive);
      const waits = active.map((ch) => this.waitWord(ch, videos.filter((v) => v.channel_id === ch.id))).filter(Boolean);
      return this.reply(c, F.textMsg(!active.length && channels.length ? 'Every channel is paused, so there is nothing to pick.'
        : waits.length ? `Nothing can be picked right now. ${waits[0]}. Add its post text in Drive, or pick a certain video on the Calendar on the web.`
          : 'No videos are waiting in Drive, so there is nothing to pick.'));
    }
    const nameOf = (x) => folderName(x.f.name).toLowerCase();
    const exact = all.filter((x) => want && (nameOf(x) === want || `${x.ch.name} ${folderName(x.f.name)}`.toLowerCase() === want));
    // otherwise only a name that STARTS with what was typed, at a word's end ("story c" for "Story C part 2"); anything looser is asked, never guessed
    const starts = (name) => name.startsWith(want) && (name.length === want.length || /\s/.test(name[want.length]));
    const pool = exact.length ? exact : all.filter((x) => want && (starts(nameOf(x)) || starts(`${x.ch.name} ${folderName(x.f.name)}`.toLowerCase())));
    const dayOf = async (ch) => this.nextRow(await this.library.plan(ch, { days: 2, videos, pins })).date;
    if (pool.length === 1) {
      const { ch, f } = pool[0];
      const date = await dayOf(ch);
      const r = await this.actions.pin(ch.id, date, { kind: 'folder', folder: f.name }, c.name || 'someone', 'LINE');
      return r.ok ? this.reply(c, [F.textMsg(r.text), await this.dayMessage(ch.id, date)]) : this.reply(c, F.textMsg(r.text));
    }
    // none or several: the choices as buttons
    const shown = (pool.length ? pool : all).slice(0, 12);
    const buttons = [];
    for (const { ch, f } of shown) {
      buttons.push(F.postback(F.clip(channels.length > 1 ? `${ch.name}: ${folderName(f.name)}` : folderName(f.name), 20), F.data('pinf', { c: ch.id, d: await dayOf(ch), f: f.key }), `${ch.name}: post from ${folderName(f.name)}`));
    }
    const lead = !want ? 'Which folder should the next post come from?' : pool.length ? `More than one folder fits "${F.clip(rest.trim(), 40)}". Which one?` : `No folder is called "${F.clip(rest.trim(), 40)}". Which one did you mean?`;
    return this.reply(c, F.textMsg(`${lead}\n${shown.map(({ ch, f }) => `• ${ch.name}: ${folderName(f.name)} (${f.waiting} waiting)`).join('\n')}`, F.quickReply(buttons)));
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
        const r = a === 'approve' ? await A.approve(id, by, 'LINE', { seen: p.has('s') ? p.get('s') : null }) : await A[a](id, by, 'LINE');
        // changed since this card was sent: the new version, as a reply (no push), to approve again
        if (!r.ok && r.why === 'changed' && r.video) return this.videoReply(c, r.video, r.text);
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
        const ch = await this.library.channel(cur.channel_id);
        if (ch?.isRemoved) return this.reply(c, F.textMsg(whyNot({ why: 'removed' })));
        const options = (await this.library.queueOf(cur.channel_id)).filter((v) => v.id !== cur.id);
        return this.reply(c, F.swapMessage(cur, options, { color: ch?.color, logo: logoPath(ch) }));
      }
      case 'pick': {
        const r = await A.swap(id, p.get('o'), by, 'LINE');
        return r.ok ? this.videoReply(c, r.video, r.text) : say(r);
      }
      case 'now': case 'retry': case 'again': {
        // "Post again" asks once more, naming the account and the episode, before anything is sent
        const r = a === 'now' ? await A.postNow(id, by, 'LINE') : await A.retry(id, by, 'LINE', { again: a === 'again', checked: p.has('t') ? p.get('t') : null, confirmed: p.get('ok') === '1' });
        if (!r.ok && r.why === 'confirm') {
          const ch = await this.library.channel(r.video.channel_id);
          return this.reply(c, F.againConfirmMessage(r.video, { text: r.text, checked: r.checked, color: ch?.color, logo: logoPath(ch) }));
        }
        if (!r.ok) return say(r);
        await say(r);
        return r.start();
      }
      case 'public': {
        const r = await A.markPublic(id, p.get('p'), by, 'LINE');
        return r.ok ? this.videoReply(c, await this.library.video(id) || r.video, r.text) : say(r);
      }
      case 'dupok': {
        if (p.get('ok') !== '1') {
          const v = await this.library.video(id);
          const u = v ? (await this.library.uploads(id)).find((x) => x.platform === p.get('p')) : null;
          if (!v || u?.status !== 'held') return this.reply(c, F.textMsg(`${PLATFORM_NAME[p.get('p')] || 'That platform'} is not held for this video.`));
          const ch = await this.library.channel(v.channel_id);
          if (ch?.isRemoved) return this.reply(c, F.textMsg(whyNot({ why: 'removed' })));
          return this.reply(c, F.dupConfirmMessage(v, { platform: p.get('p'), said: this.activity.clean(u.error || '', 300), color: ch?.color, logo: logoPath(ch) }));
        }
        const r = await A.allowDuplicate(id, p.get('p'), by, 'LINE');
        if (!r.ok) return say(r);
        await say(r);
        return r.start?.();
      }
      case 'confirm': {
        const r = await A.confirmPosted(id, by, 'LINE', { checked: p.has('t') ? p.get('t') : null });
        return r.ok ? this.videoReply(c, r.video, r.text) : say(r);
      }
      // ---- the plan: open a day, pick a video or a folder for it, skip it, back to automatic
      case 'day': return this.reply(c, await this.dayMessage(p.get('c'), String(params.date || p.get('d') || '')));
      case 'choose': return this.reply(c, await this.chooseMessage(p.get('c'), String(p.get('d') || '')));
      case 'pinv': case 'pinf': case 'skip': case 'unpin': {
        const ch = p.get('c');
        const date = String(p.get('d') || '');
        let r;
        if (a === 'unpin') r = await A.unpin(ch, date, by, 'LINE');
        else if (a === 'skip') r = await A.pin(ch, date, { kind: 'skip' }, by, 'LINE');
        else if (a === 'pinv') r = await A.pin(ch, date, { kind: 'video', video: p.get('v') }, by, 'LINE');
        else {
          // the button carries a short key of the folder's name (a Thai name would not fit)
          const channel = await this.library.channel(ch);
          const mine = channel ? (await this.library.videos()).filter((v) => v.channel_id === ch) : [];
          const f = (channel ? this.library.folders(channel, mine) : []).find((x) => x.key === p.get('f'));
          if (!f) return this.reply(c, F.textMsg('That folder has no videos waiting any more. Open the day again to see what can be picked.'));
          r = await A.pin(ch, date, { kind: 'folder', folder: f.name }, by, 'LINE');
        }
        return r.ok ? this.reply(c, [F.textMsg(r.text), await this.dayMessage(ch, date)]) : say(r);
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
