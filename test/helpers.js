import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { Db, MemoryBackend, SCHEMA } from '../src/sheets.js';
import { Line } from '../src/line.js';
import { Ai } from '../src/ai/index.js';
import { Bot } from '../src/bot.js';
import { Scheduler } from '../src/scheduler.js';
import { loadConfig } from '../src/config.js';
import { Members } from '../src/members.js';
import { Library } from '../src/library.js';
import { MemoryTokens } from '../src/tokens.js';
import { Publisher } from '../src/publisher.js';
import { Links } from '../src/links.js';
import { Activity } from '../src/activity.js';
import { Care } from '../src/health.js';
import { Actions } from '../src/actions.js';
import { makeBrand } from '../src/brand.js';
import { viewSig } from '../src/states.js';
import { Views } from '../src/views.js';

export class FakeLineClient {
  constructor() {
    this.replies = []; this.pushes = [];
    this.groupMembers = null; // Map groupId -> Set(userId); null = everyone is in every group
    this.lineQuota = null;
  }
  async replyMessage(r) { this.replies.push(r); }
  async pushMessage(r) { this.pushes.push(r); }
  async getGroupMemberCount() { return { count: 3 }; }
  async getRoomMemberCount() { return { count: 3 }; }
  async getMessageQuota() { if (!this.lineQuota) throw new Error('offline'); return { type: 'limited', value: this.lineQuota.limit }; }
  async getMessageQuotaConsumption() { if (!this.lineQuota) throw new Error('offline'); return { totalUsage: this.lineQuota.used }; }
  async getProfile() { return { displayName: 'x' }; }
  async getGroupMemberProfile(groupId, userId) {
    if (this.groupMembers && !this.groupMembers.get(groupId)?.has(userId)) throw Object.assign(new Error('Not found'), { status: 404 });
    return { displayName: { Ujai: 'Jai', Ukiak: 'Kiak', Ubest: 'Best' }[userId] || 'Someone' };
  }
  lastReply() { return this.replies.at(-1)?.messages || []; }
}

export class FakeProvider {
  constructor() { this.models = ['fake-model']; this.label = 'Fake'; this.queue = []; this.calls = []; }
  next(obj) { this.queue.push(obj); return this; }
  async extract({ system, parts, schema }) {
    this.calls.push({ system, text: parts.map((p) => p.text || '').join('\n'), schema });
    const r = this.queue.shift();
    if (r instanceof Error) throw r;
    if (!r) throw new Error('no scripted AI answer');
    return r;
  }
}

const FOLDER = 'application/vnd.google-apps.folder';
/**
 * Drive tree as nested objects: { 'Night Tales': { 'Season 1': { 'Ep 1': { 'video.mp4': 1000, 'post.txt': 'Title: x' } } } }
 * Numbers are video sizes, strings are text file contents.
 * Every file's md5 is made from its id (so no two files match), unless `md5[id]` says
 * otherwise (the same file copied into two folders); `modified[id]` likewise.
 */
export class FakeDrive {
  constructor(tree = {}) { this.md5 = {}; this.modified = {}; this.duration = {}; this.set(tree); this.reads = 0; }
  /** The id the fake gives a file at this path: idOf('Night Tales', 'Season 1', 'Episode 1', 'video.mp4'). */
  idOf(...path) { return 'id_' + path.join('/').replace(/[^a-z0-9]+/gi, '_'); }
  facts(f) {
    if (f.mimeType === FOLDER) return {};
    return {
      md5Checksum: this.md5[f.id] || createHash('md5').update(f.id + ':' + String(typeof f.content === 'number' ? f.content : f.content?.length)).digest('hex'), modifiedTime: this.modified[f.id] || '2026-11-01T00:00:00.000Z',
      ...(f.mimeType === 'video/mp4' ? { videoMediaMetadata: { durationMillis: String((this.duration[f.id] ?? 45) * 1000) } } : {}),
    };
  }
  async meta(id) { const f = this.files.get(id); if (!f) throw Object.assign(new Error('File not found'), { status: 404 }); const { content, ...rest } = f; return { ...rest, ...this.facts(f), trashed: false }; }
  set(tree) {
    this.files = new Map(); this.kids = new Map();
    const walk = (node, parent, path) => {
      for (const [name, val] of Object.entries(node)) {
        const id = 'id_' + [...path, name].join('/').replace(/[^a-z0-9]+/gi, '_');
        const isFolder = typeof val === 'object' && !Buffer.isBuffer(val);
        const f = {
          id, name,
          mimeType: isFolder ? FOLDER : /\.mp4$/.test(name) ? 'video/mp4' : /\.txt$/.test(name) ? 'text/plain' : /\.jpe?g$/.test(name) ? 'image/jpeg' : /\.png$/.test(name) ? 'image/png' : 'application/octet-stream',
          size: typeof val === 'number' ? String(val) : undefined, content: val,
        };
        this.files.set(id, f);
        this.kids.set(parent, [...(this.kids.get(parent) || []), f]);
        if (isFolder) walk(val, id, [...path, name]);
      }
    };
    walk(tree, 'root', []);
  }
  async children(id) { return (this.kids.get(id) || []).map((f) => { const { content, ...rest } = f; return { ...rest, ...this.facts(f) }; }); }
  async readText(file) { this.reads++; return String(this.files.get(file.id)?.content || ''); }
  async stream(id, { range } = {}) {
    const f = this.files.get(id);
    const size = typeof f?.content === 'number' ? f.content : Buffer.isBuffer(f?.content) ? f.content.length : Buffer.byteLength(String(f?.content || ''));
    let buf = Buffer.isBuffer(f?.content) ? f.content : Buffer.alloc(size, 7);
    let status = 200;
    const headers = { 'content-type': f?.mimeType || 'application/octet-stream', 'content-length': String(size) };
    const m = /bytes=(\d+)-(\d*)/.exec(range || '');
    if (m) {
      const start = Number(m[1]); const end = m[2] ? Number(m[2]) : size - 1;
      buf = buf.subarray(start, end + 1); status = 206;
      Object.assign(headers, { 'content-length': String(buf.length), 'content-range': `bytes ${start}-${end}/${size}` });
    }
    return { stream: Readable.from([buf]), headers, status };
  }
  async thumbnail() { return { body: Buffer.from('jpg'), type: 'image/jpeg' }; }
}

/** A platform that records uploads; `fail` makes it throw. */
export function fakePlatform(id, { fail = null, configured = true } = {}) {
  const p = {
    id, name: id, uploads: [], fail,
    configured: () => configured,
    authUrl: ({ redirectUri, state }) => `https://auth.example/${id}?redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}`,
    exchange: async ({ code }) => ({ token: { refresh_token: `rt-${code}` }, account: `${id}-account` }),
    async upload({ token, video, file, channel }) {
      if (p.fail) throw new Error(p.fail);
      let bytes = 0;
      for await (const c of await file.open()) bytes += c.length;
      p.uploads.push({ token, video: video.id, bytes, forKids: !!channel?.isForKids });
      return { url: `https://${id}.example/${video.id}`, remoteId: `r-${video.id}`, privacy: 'public', note: '' };
    },
    /** Made-up numbers that grow by 100 views each time a post is read (deterministic, quiet). */
    statsCalls: [],
    async stats({ items }) {
      p.statsCalls.push(items.map((it) => it.key));
      if (p.statsProblem) return { got: {}, problem: p.statsProblem };
      const got = {};
      for (const it of items) {
        const n = (p.seen[it.key] = (p.seen[it.key] || 0) + 1);
        got[it.key] = { id: it.id || '', views: 100 * n, likes: 10 * n, comments: n, shares: id === 'tiktok' ? n : null, note: '' };
      }
      return { got, problem: null };
    },
    seen: {},
    statsProblem: null,
  };
  return p;
}

export const TREE = {
  'Night Tales': {
    'Season 1': {
      'Episode 1': { 'video.mp4': 2000, 'post.txt': 'Title: The door\nCaption: She waited.\nEvery night.\nHashtags: story, #horror\nAI: yes' },
      'Episode 2': { 'video.mp4': 3000, 'post.txt': 'Title: The key' },
      'Episode 10': { 'video.mp4': 3000 },
    },
    _Posted: { 'Old': { 'video.mp4': 10 } },
  },
  'Cat Facts': { 'Ep 1': { 'clip.mp4': 1500, 'thumbnail.jpg': 'img' } },
};

/** Team group set up, Drive scanned. Clock: Tue 1 Dec 2026 07:30 Bangkok. */
export async function makeWorld({ now = '2026-12-01T00:30:00Z', tree = TREE, register = true, env = {} } = {}) {
  const cfg = loadConfig({
    // The system's name is a setting: tests use their own, so a hardcoded name would show up.
    BOT_NAME: 'Helper', CRON_SECRET: 's', GROUP_CODE: 'abc123', DRIVE_FOLDER_ID: 'root', SESSION_SECRET: 'sess',
    PUBLIC_URL: 'https://bot.example', CLAIM_PAUSE_MS: '0', UPLOAD_RETRY_WAIT: '0', LIFF_ID: '2000000000-testliff',
    // Auto-post has its own tests (test/autopost.test.js: env AUTO_POST 'on'). Everywhere else
    // channels wait for an approval and post at 13:00, as before, so the approval flow stays tested.
    AUTO_POST: 'off', POST_TIME: '13:00', ...env,
  });
  let clock = new Date(now).getTime();
  const nowFn = () => new Date(clock);
  const backend = new MemoryBackend();
  const db = new Db(backend, { ttlMs: 0, clock: () => clock });
  await db.init(SCHEMA);
  const client = new FakeLineClient();
  const line = new Line({ client, db, monthlyLimit: 300, timeZone: cfg.timeZone, now: nowFn });
  const provider = new FakeProvider();
  const ai = new Ai({ cfg, db, provider });
  const drive = new FakeDrive(tree);
  const tokens = new MemoryTokens();
  const platforms = { youtube: fakePlatform('youtube'), tiktok: fakePlatform('tiktok'), instagram: fakePlatform('instagram'), facebook: fakePlatform('facebook') };
  const members = new Members({ db, line, now: nowFn });
  const library = new Library({ db, drive, cfg, now: nowFn });
  const links = new Links({ secret: 'sess', base: () => 'https://bot.example', now: () => clock });
  const brand = makeBrand(cfg);
  const printed = [];
  const activity = new Activity({ db, secrets: [cfg.groupCode, cfg.cronSecret, cfg.board.sessionSecret], now: nowFn, print: (l) => printed.push(l), revision: 'test-00001' });
  const care = new Care({ cfg, db, library, tokens, platforms, activity, now: nowFn });
  const waits = [];
  const publisher = new Publisher({ cfg, library, drive, tokens, platforms, activity, care, now: nowFn, wait: async (ms) => { waits.push(ms); } });
  const ran = [];
  let scheduler;
  const runNow = async (id, by, opts) => { ran.push(id); await scheduler.publishAndReport([id], by, opts); };
  const actions = new Actions({ cfg, db, library, tokens, activity, runNow, brand });
  const bot = new Bot({ cfg, db, line, ai, members, library, links, drive, runNow, brand, activity, actions, tokens, care });
  const views = new Views({ db, library, tokens, platforms, cfg, now: nowFn });
  scheduler = new Scheduler({ cfg, db, line, bot, library, publisher, members, activity, care, views, now: nowFn });
  const w = {
    cfg, db, backend, client, line, provider, ai, drive, tokens, platforms, members, library, publisher, links, bot, scheduler, ran,
    brand, activity, care, actions, printed, waits, views,
    /** The activity log rows, oldest first. */
    async log() { return db.all('Log'); },
    setNow(d) { clock = new Date(d).getTime(); },
    group: 'Cteam',
    async say(who, text, { mention = true, group = w.group } = {}) {
      const full = mention ? `@Helper ${text}` : text;
      await bot.handle({
        type: 'message', replyToken: 'r', source: { type: 'group', groupId: group, userId: `U${who.toLowerCase()}` },
        message: { type: 'text', text: full, mention: mention ? { mentionees: [{ index: 0, length: 7, isSelf: true, type: 'user' }] } : undefined },
      });
      return client.lastReply();
    },
    async tap(who, d, params, { group = w.group } = {}) {
      await bot.handle({ type: 'postback', replyToken: 'r', source: { type: 'group', groupId: group, userId: `U${who.toLowerCase()}` }, postback: { data: d, params } });
      return client.lastReply();
    },
    /** The Approve button's data as a card drawn now would carry it (the version shown, Round 2). */
    async approveTap(id) {
      const v = await library.video(id);
      const ch = v ? await library.channel(v.channel_id) : null;
      return new URLSearchParams({ a: 'approve', v: id, ...(v && ch ? { s: viewSig(v, ch) } : {}) }).toString();
    },
    async channel(name) { return library.channelByName(name); },
    async video(title) { return (await library.videos()).find((v) => v.title === title || v.episode === title); },
    /** Turn platforms on for a channel and connect them. */
    async connect(name, list = ['youtube', 'tiktok', 'instagram', 'facebook']) {
      const ch = await library.channelByName(name);
      await library.updateChannel(ch.id, { platforms: list.join(', '), ...Object.fromEntries(list.map((p) => [p, `${p}-acct`])) });
      for (const p of list) await tokens.set(`${p}:${ch.id}`, { refresh_token: 'rt' });
    },
  };
  if (register) {
    await w.say('Jai', 'use this group abc123');
    await library.sync();
  }
  client.replies.length = 0;
  return w;
}

export const flat = (msgs) => JSON.stringify(msgs);
export function postbacks(msgs) {
  const out = [];
  JSON.stringify(msgs, (k, v) => { if (k === 'data' && typeof v === 'string') out.push(v); return v; });
  return out;
}
export const tapData = (a, fields) => new URLSearchParams({ a, ...fields }).toString();
