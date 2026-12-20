// The web app (opened in LINE through a LIFF app, or in any browser once signed in).
// One page (board/index.html) with five views: Overview, Channel, Video, Activity, Help.
// Everything a LINE command or card button can do can be done here too, through
// the same code (src/actions.js), and is written to the activity log.
//
//   GET  /board, /board/...            the page
//   POST /api/board/login              LIFF ID token -> session cookie (team group only)
//   POST /api/board/logout
//   GET  /api/board/state              every channel, video and upload, plus what needs attention,
//                                      and the views of published posts (`views`, src/views.js)
//                                      (a removed channel and its videos are left out; `removed` lists them)
//   GET  /api/board/video/:id          one video: text, per-platform results (and views), signed media links
//   POST /api/board/video/:id/act      { action: approve|reject|undo|time|swap|now|retry|again|confirm|public|dupok, ... }
//                                      "again" without confirmed:true answers 409 { confirm: text, checked }
//   POST /api/board/channel            { id, platforms?, time?, active?, color?, hold?, practice?, forKids?, auto?, folderOrder? }
//   GET  /api/board/plan?from=&days=   the calendar: what each channel posts on each day from today on
//                                      (the plan, src/plan.js), its folders and the videos that can be picked
//   POST /api/board/plan               { channel, date, kind: video|folder|skip|auto, video?, folder? }
//                                      decide a day by hand ("auto": back to the folder order)
//   POST /api/board/channel/:id/connect     { platform } -> { url } (a 30-minute sign-in link)
//   POST /api/board/channel/:id/disconnect  { platform }
//   POST /api/board/channel/:id/remove      { confirm: the channel's name } remove it from the system (reversible)
//   POST /api/board/channel/:id/restore     bring a removed channel back (paused, not connected)
//   POST /api/board/scan               re-read Drive now
//   GET  /api/board/activity           the log, filtered
//   GET  /api/board/status             LINE message allowance, AI, team size, Drive
//   POST /api/board/ask                { text } -> a short AI answer (same as asking in LINE)
//   GET  /api/board/preview/:id?e=&s=  one video for someone holding a signed link from a LINE card
//
// Every route except login, logout and preview needs the session cookie, and the
// person must still be in the team group. Preview needs the link's signature and
// shows that one video only.

import express from 'express';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { PLATFORMS, PLATFORM_NAME, blockedWord } from '../library.js';
import { ORDER_WORD, folderOf, folderName } from '../plan.js';
import { isDayKey, addDays, diffDays } from '../dates.js';
import { makeBrand } from '../brand.js';
import { Actions } from '../actions.js';
import { quietActivity, KINDS, rowText } from '../activity.js';
import { explain, noteLast, LAST_KEY } from '../health.js';
import { videoState, postSlot, platformState, viewSig, WORDS, MEANING } from '../states.js';
import { logoPath } from '../logos.js';
import { PALETTE } from '../colors.js';
import { DAY } from '../links.js';
import { ask } from '../ai/ask.js';
import { boardViews, VIEWS_TAB, VIEWS_KEY, problemNote, askedFor } from '../views.js';
import { AiOff, AiResting } from '../ai/index.js';

const PAGE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'board', 'index.html');
const json = (s) => JSON.stringify(s).replace(/</g, '\\u003c');

/** The page with the system's name, logo and settings put in. `extra` adds to window.APP. */
export function makeShell({ brand, liffId = '', pageFile = PAGE }) {
  let template = null;
  return (extra = {}) => {
    template ||= readFileSync(pageFile, 'utf8');
    const app = { name: brand.name, at: brand.at, liffId, palette: PALETTE, platforms: PLATFORM_NAME, kinds: Object.fromEntries(Object.entries(KINDS).map(([k, v]) => [k, v.label])), ...extra };
    return template
      .replaceAll('%NAME%', brand.name.replace(/[&<>"']/g, ''))
      .replace('<!--LOGO-->', brand.logoSvg())
      .replace('</head>', `<script>window.APP=${json(app)};</script>\n`
        + (liffId ? '<script charset="utf-8" src="https://static.line-scdn.net/liff/edge/2/sdk.js"></script>\n' : '') + '</head>');
  };
}

export function boardRouter({
  auth, init, library, liffId = '', brand = null, cfg = {}, actions = null, activity = quietActivity, care = null, links = null,
  line = null, ai = null, members = null, onNotice = async () => {}, onChange = null, pageFile = PAGE, shell = null,
}) {
  const r = express.Router();
  const B = brand || makeBrand(cfg);
  const A = actions || new Actions({ cfg, db: library.db, library, activity, brand: B });
  const page = shell || makeShell({ brand: B, liffId, pageFile });
  const notice = (text) => Promise.resolve(onNotice(text)).catch(() => {});

  r.get(['/board', '/board/*'], (_req, res) => res.set('Cache-Control', 'no-cache').type('html').send(page()));

  const api = express.Router();
  api.use(express.json({ limit: '64kb' }));
  api.use(async (_req, res, next) => {
    try { await init(); next(); } catch { res.status(503).json({ error: 'The bot cannot open its Sheet yet. Try again soon.' }); }
  });
  api.post('/login', async (req, res) => {
    try {
      const { cookie, member } = await auth.login(req.body?.idToken);
      res.set('Set-Cookie', auth.cookieHeader(cookie)).json({ member });
    } catch (err) { res.status(err.status || 500).json({ error: err.status ? err.message : 'Sign-in failed' }); }
  });
  api.post('/logout', (_req, res) => res.set('Set-Cookie', auth.cookieHeader('', { clear: true })).json({ ok: true }));
  const signedIn = async (req, res, next) => {
    const member = await auth.member(req).catch(() => null);
    if (!member) return res.status(401).json({ error: 'Not signed in' });
    req.member = member;
    next();
  };
  /** Run a handler; an unexpected error becomes a logged row and a plain message. */
  const safe = (what, fn) => async (req, res) => {
    try { await fn(req, res); } catch (err) {
      console.error(`web ${what} failed`, activity.clean(err?.message || err));
      await activity.error('error', `The web app could not ${what}: ${err?.message || err}`, { who: req.member?.name || 'bot', chat: 'web' });
      if (!res.headersSent) res.status(500).json({ error: `Could not ${what}. It was written to the activity log.` });
    }
  };

  // ---- reading ---------------------------------------------------------------
  const uploadOut = (u) => ({
    video_id: u.video_id, platform: u.platform, status: u.status, url: u.url || '', error: tidy(u.error), started: u.started || '', finished: u.finished || '', by: u.by || '',
    plain: u.status === 'posted' ? '' : explain(u.error || '', u.platform).plain,
    // the shared state word (src/states.js): a TikTok inbox draft is "draft", never "published"
    state: platformState(u) || '', privacy: u.privacy || '', published_at: u.published_at || '', published_by: u.published_by || '',
  });
  /** The video's state in the shared words, with one line per platform and what is left to do. */
  const stateOut = (v, ups, ch) => {
    const st = videoState(v, ups, { platforms: ch?.platformList || [], accounts: ch || {}, hold: ch?.isHeld });
    return { key: st.key, label: st.label, tone: st.tone, todo: st.todo || '', lines: st.lines.map((l) => ({ platform: l.platform, key: l.key, label: l.label, tone: l.tone, todo: l.todo || '' })) };
  };
  const perDay = Math.max(1, cfg.schedule?.perChannelPerDay || 1);
  /** This month's LINE messages: used so far, the month's likely total at this pace, and what is left. */
  const pushForecast = (q, day) => {
    if (!q || !q.limit) return null;
    const [y, m, d] = String(day).split('-').map(Number);
    const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const expected = Math.round(((q.used || 0) / Math.max(1, d)) * days);
    return { used: q.used || 0, limit: q.limit, expected, left: Math.max(0, q.limit - (q.used || 0)), stopAt: Math.floor(q.limit * 0.9) };
  };
  /** Text a platform or an error left on a row: cleaned again on the way out, whatever wrote it. */
  const tidy = (s, max = 300) => (s ? activity.clean(s, max) : '');
  /**
   * Views of published posts, read from the Views tab (src/views.js). Only where the
   * upload row is published now: a draft, practice or a removed channel shows none.
   * Empty when the tab cannot be read (an older Sheet, or a library without a db).
   */
  const viewsData = async ({ uploads, videos, channels }) => {
    const db = library.db;
    if (!db?.all) return { videos: {}, channels: {}, checkedAt: '', notes: [] };
    const [rows, last] = await Promise.all([db.all(VIEWS_TAB).catch(() => []), db.kvGet ? db.kvGet(VIEWS_KEY, null).catch(() => null) : null]);
    return boardViews({ rows, uploads, videos, channels, today: library.clock().day, dayOf: (iso) => library.dayOf(iso), last, cfg });
  };
  const videoOut = (v) => ({
    id: v.id, channel_id: v.channel_id, channel: v.channel, series: v.series, episode: v.episode, title: v.title, status: v.status,
    plan_date: v.plan_date, plan_time: v.plan_time, decided_by: v.decided_by, note: tidy(v.note, 200), ai: v.ai, updated: v.updated,
    duration: Number(v.duration) || 0,
    // its folder inside the channel (the folders take turns), and whether it has a post text (auto-post needs one)
    folder: folderOf(v), hasText: !!String(v.text_file_id || '').trim(),
  });
  // ---- the plan: what goes out on which day (src/plan.js) ----
  const briefOf = (v) => ({ id: v.id, title: v.title || v.episode, folder: folderOf(v), episode: v.episode || '' });
  const pinOut = (p) => (p ? { kind: p.kind, by: p.by || '', folder: p.kind === 'folder' ? p.folder || '' : '', video_id: p.kind === 'video' ? p.video_id || '' : '' } : null);
  const dayOut = (row) => ({
    date: row.date, open: !!row.open, skip: !!row.skip, stale: !!row.stale, pin: pinOut(row.pin),
    picks: row.picks.map((p) => ({ ...briefOf(p.video), source: p.source })), taken: (row.taken || []).map((v) => v.id),
  });
  const FAR = 180; // how many days ahead a day can be decided (as src/actions.js pin)

  api.get('/state', signedIn, safe('read the data', async (req, res) => {
    // pins: null when the Plan tab cannot be read just now (the page then says so instead of showing a plan without the picked days)
    const [all, everyVideo, everyUpload, quota, pins] = await Promise.all([library.channels(), library.videos(), library.uploads(), line ? line.quota().catch(() => null) : null, library.pins().catch(() => null)]);
    // A removed channel is not shown anywhere but in `removed` (Help: who, when, Restore);
    // its videos stay reachable one by one (the video page, as history).
    const channels = all.filter((c) => !c.isRemoved);
    const live = new Set(channels.map((c) => c.id));
    const videos = everyVideo.filter((v) => live.has(v.channel_id));
    const shown = new Set(videos.map((v) => v.id));
    const uploads = everyUpload.filter((u) => shown.has(u.video_id));
    const removed = all.filter((c) => c.isRemoved).map((c) => ({ id: c.id, name: c.name, color: c.color, logo: logoPath(c), removed_at: c.removed_at || '', removed_by: c.removed_by || '' }));
    const { day, time } = library.clock();
    const attention = care ? await care.attention() : [];
    const views = await viewsData({ uploads, videos, channels });
    const upsOf = new Map();
    for (const u of uploads) upsOf.set(u.video_id, [...(upsOf.get(u.video_id) || []), u]);
    const chOf = new Map(channels.map((c) => [c.id, c]));
    const out = [];
    for (const c of channels) {
      const mine = videos.filter((v) => v.channel_id === c.id);
      const planned = mine.filter((v) => ['proposed', 'approved', 'uploading'].includes(v.status) && v.plan_date >= day)
        .sort((a, b) => `${a.plan_date} ${a.plan_time}`.localeCompare(`${b.plan_date} ${b.plan_time}`));
      const done = mine.filter((v) => ['posted', 'partial', 'failed'].includes(v.status)).sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
      const accounts = care ? await care.accountsOf(c) : Object.fromEntries(PLATFORMS.map((p) => [p, { state: c[p] ? 'ok' : 'none', text: c[p] ? 'working' : 'not connected', account: c[p] || '', on: c.platformList.includes(p) }]));
      const keys = done.map((v) => stateOut(v, upsOf.get(v.id) || [], c).key);
      const queued = mine.filter((v) => v.status === 'queued').length;
      // the next 7 days by the plan (the folder order and the days people decided by hand)
      const upcoming = pins ? (await library.plan(c, { days: 7, videos: everyVideo, pins }).catch(() => [])).map(dayOut) : [];
      const first = upcoming.find((d) => d.picks.length && d.open);
      const pickable = mine.filter((v) => library.pickable(v, c));
      out.push({
        id: c.id, name: c.name, color: c.color, platforms: c.platformList, time: c.time, active: c.isActive,
        // auto-post: it posts by itself at its post time; otherwise each video waits for an approval
        auto: !!c.isAuto, autoNote: c.autoNote || '', folderOrder: c.folderOrder, orderWord: ORDER_WORD[c.folderOrder], blocked: blockedWord(c),
        folders: library.folders(c, mine).map((f) => ({ name: f.name, label: folderName(f.name), waiting: f.waiting })),
        // queued videos auto-post cannot post: they have no post text in Drive
        noText: c.isAuto ? mine.filter((v) => v.status === 'queued' && !library.pickable(v, c)).length : 0,
        // how many videos it can post by itself (on auto-post a folder waits at a video that is not ready)
        ready: library.autoOrder(c, mine).inOrder.length, tiktokDrafts: c.platformList.includes('tiktok') && (cfg.platforms?.tiktok?.mode || 'inbox') === 'inbox',
        upcoming,
        hold: c.isHeld ? { at: c.hold_at, by: c.hold_by || '' } : null, practice: !!c.isPractice, practiceNote: c.practiceNote || '', forKids: !!c.isForKids, forKidsNote: c.forKidsNote || '', logo: logoPath(c),
        // days of videos left in Drive at this channel's pace (the web warns at 3, more strongly at 1)
        daysLeft: Math.floor((c.isAuto ? library.autoOrder(c, mine).inOrder.length : queued) / perDay),
        counts: { published: keys.filter((k) => k === 'published').length, drafts: keys.filter((k) => k === 'draft').length, checking: keys.filter((k) => k === 'checking' || k === 'failed').length },
        connected: Object.fromEntries(PLATFORMS.map((p) => [p, c[p] || ''])),
        accounts,
        queued,
        waitingOk: mine.filter((v) => v.status === 'proposed').length,
        next: planned[0] ? { id: planned[0].id, title: planned[0].title || planned[0].episode, date: planned[0].plan_date, time: planned[0].plan_time, status: planned[0].status }
          // nothing planned yet: what the plan says comes next (not decided until its day)
          : first ? { id: first.picks[0].id, title: first.picks[0].title, date: first.date, time: c.time, status: 'queued', plan: true, auto: !!c.isAuto, source: first.picks[0].source } : null,
        last: done[0] ? { id: done[0].id, title: done[0].title || done[0].episode, status: done[0].status, at: done[0].updated } : null,
        attention: attention.filter((a) => a.channelId === c.id).length,
      });
    }
    res.set('Cache-Control', 'no-store').json({
      me: req.member, name: B.name, today: day, time, timeZone: cfg.timeZone || '', reviewHour: cfg.schedule?.reviewHour ?? 8,
      // auto-post: the post time new channels get, how long after it a post is still made, the last day that can be decided
      postTime: cfg.schedule?.uploadTime || '', lateHours: cfg.schedule?.autoLateHours ?? 2, maxDay: addDays(day, FAR), planError: !pins,
      channels: out,
      videos: videos.map((v) => {
        const ch = chOf.get(v.channel_id);
        const o = { ...videoOut(v), state: stateOut(v, upsOf.get(v.id) || [], ch), slot: postSlot(v, { day, time }) };
        // past posts show a small picture (a signed link that lasts a day)
        if (links && ['posted', 'partial', 'failed'].includes(v.status)) o.thumb = links.url(`/media/thumb/${v.id}`, DAY);
        return o;
      }),
      uploads: uploads.slice(-400).map(uploadOut),
      attention,
      removed,
      words: Object.fromEntries(Object.entries(WORDS).map(([k, w]) => [k, { label: w.label, tone: w.tone, meaning: MEANING[k] || '' }])),
      push: pushForecast(quota, day),
      views,
    });
  }));

  /** One video with everything its page shows. `viewer` null = someone with only a signed link. */
  const videoDetail = async (id, viewer) => {
    const v = await library.video(id);
    if (!v) return null;
    const ch = await library.channel(v.channel_id);
    // Someone with only a signed link gets what is needed to watch this one video:
    // no account names, no error text, no notes, no names of people.
    const raw = await library.uploads(v.id);
    const ups = raw.map(uploadOut).map((u) => (viewer ? u : { video_id: u.video_id, platform: u.platform, status: u.status, state: u.state, url: u.status === 'posted' ? u.url : '' }));
    const base = viewer ? videoOut(v) : { ...videoOut(v), note: '', decided_by: '' };
    const { day, time } = library.clock();
    // previous / next: the channel's videos in the order they are posted
    const list = (await library.videos()).filter((x) => x.channel_id === v.channel_id);
    const i = list.findIndex((x) => x.id === v.id);
    const st = stateOut(v, raw, ch);
    if (!viewer) st.lines = st.lines.map((l) => ({ ...l, todo: '' }));
    const brief = (x) => (x ? { id: x.id, title: x.title || x.episode } : null);
    // views of this video, per platform (published posts only); someone with only a signed link gets the numbers, no notes
    const vd = await viewsData({ uploads: raw, videos: [v], channels: ch ? [ch] : [] });
    const vw = vd.videos[v.id] || null;
    if (vw && !viewer) for (const x of Object.values(vw.platforms)) x.note = '';
    // a video that waits in the queue: the day the plan gives it (the next 60 days), and whether it can be picked for a day
    let plan = null;
    const canPick = !!(viewer && ch && !ch.isRemoved && v.status === 'queued' && library.pickable(v, ch));
    if (canPick) {
      // a day someone picked for it (any day ahead), else where the next 60 days of the plan put it
      const pin = [...(await library.pinsOf(ch.id).catch(() => new Map())).values()].find((p) => p.kind === 'video' && p.video_id === v.id);
      if (pin) plan = { date: pin.date, source: 'pin', by: pin.by || '' };
      else {
        const hit = (await library.plan(ch, { days: 60 }).catch(() => [])).find((d) => d.picks.some((p) => p.video.id === v.id));
        if (hit) { const p = hit.picks.find((x) => x.video.id === v.id); plan = { date: hit.date, source: p.source, by: p.source === 'auto' ? '' : hit.pin?.by || '' }; }
      }
    }
    // a fact, not a permission: also someone with only a signed link is told the truth about the post text
    const noText = !!(ch?.isAuto && v.status === 'queued' && !library.pickable(v, ch));
    const swap = viewer && ['proposed', 'approved'].includes(v.status)
      ? list.filter((x) => x.status === 'queued').slice(0, 20).map((x) => ({ id: x.id, title: x.title || x.episode, episode: [x.series, x.episode].filter(Boolean).join(' · ') })) : [];
    return {
      video: { ...base, caption: v.caption, hashtags: v.hashtags, state: st, slot: postSlot(v, { day, time }), ...(viewer ? { file_name: v.file_name, found_at: v.found_at, decided_at: v.decided_at, seen: ch ? viewSig(v, ch) : '' } : {}) },
      // "Video 3 of 12": where it sits in the channel's list
      position: { n: i + 1, of: list.length },
      channel: ch ? { id: ch.id, name: ch.name, color: ch.color, logo: logoPath(ch), hold: !!ch.isHeld, removed: !!ch.isRemoved, practice: !!ch.isPractice, forKids: !!ch.isForKids, auto: !!ch.isAuto, time: ch.time, platforms: ch.platformList, connected: viewer ? Object.fromEntries(PLATFORMS.map((p) => [p, ch[p] || ''])) : {} } : null,
      plan, pickable: canPick, noText, maxDay: addDays(day, FAR),
      uploads: ups,
      media: links ? { thumb: links.url(`/media/thumb/${v.id}`, DAY), file: links.url(`/media/file/${v.id}`, DAY) } : { thumb: '', file: '' },
      prev: viewer ? brief(list[i - 1]) : null, next: viewer ? brief(list[i + 1]) : null,
      swap, today: library.clock().day, signedIn: !!viewer,
      views: vw ? { total: vw.total, platforms: vw.platforms, days: vd.days } : { total: null, platforms: {}, days: vd.days ?? 60 },
    };
  };

  api.get('/video/:id', signedIn, safe('read the video', async (req, res) => {
    const out = await videoDetail(req.params.id, req.member);
    if (!out) return res.status(404).json({ error: 'This video is no longer in the list.' });
    res.set('Cache-Control', 'no-store').json(out);
  }));

  // Someone opened a signed "watch" link from a LINE card and is not signed in:
  // they may see that one video (as the old watch page allowed), nothing else.
  api.get('/preview/:id', safe('read the video', async (req, res) => {
    if (!links?.check(`/media/watch/${req.params.id}`, req.query)) return res.status(403).json({ error: 'This link has expired.' });
    const out = await videoDetail(req.params.id, null);
    if (!out) return res.status(404).json({ error: 'This video is no longer in the list.' });
    res.set('Cache-Control', 'no-store').json(out);
  }));

  // The calendar: each live channel's plan from `from` (today when left out or past) for
  // `days` days, its folders and the videos that can be picked for a day. Days that have
  // passed are not here: the page shows those from the videos' own plan dates.
  api.get('/plan', signedIn, safe('read the plan', async (req, res) => {
    const { day } = library.clock();
    const want = String(req.query.from || '');
    const from = isDayKey(want) && want > day ? want : day;
    const days = Math.max(1, Math.min(62, Number(req.query.days) || 42));
    let channels; let videos; let pins;
    // a Plan tab that cannot be read is an error on the page, never a plan without the days decided by hand
    try { [channels, videos, pins] = await Promise.all([library.liveChannels(), library.videos(), library.pins()]); } catch {
      return res.status(503).json({ error: 'The plan could not be read from the Sheet just now. Try again in a minute.' });
    }
    const out = [];
    for (const c of channels) {
      const mine = videos.filter((v) => v.channel_id === c.id);
      const pickable = mine.filter((v) => library.pickable(v, c));
      // nothing is worked out further ahead than a day can be decided
      const rows = diffDays(day, from) > FAR ? [] : await library.plan(c, { from, days: Math.min(days, FAR - diffDays(day, from) + 1), videos, pins });
      out.push({
        id: c.id, auto: !!c.isAuto, order: c.folderOrder, orderWord: ORDER_WORD[c.folderOrder], time: c.time, active: c.isActive, blocked: blockedWord(c),
        folders: library.folders(c, mine).map((f) => ({ name: f.name, label: folderName(f.name), waiting: f.waiting, next: briefOf(f.next) })),
        pickable: pickable.slice(0, 300).map(briefOf), more: Math.max(0, pickable.length - 300),
        days: rows.map(dayOut),
      });
    }
    res.set('Cache-Control', 'no-store').json({ today: day, from, days, maxDay: addDays(day, FAR), channels: out });
  }));

  api.get('/activity', signedIn, safe('read the activity log', async (req, res) => {
    const q = req.query;
    const str = (v) => String(v || '').slice(0, 80);
    const rows = await activity.read({
      channel: str(q.channel), kind: str(q.kind), level: str(q.level), from: str(q.from), to: str(q.to), q: str(q.q),
      limit: Math.max(1, Math.min(1000, Number(q.limit) || 300)),
    }, (iso) => library.dayOf(iso));
    res.set('Cache-Control', 'no-store').json({ rows, text: rows.map(rowText).join('\n') });
  }));

  api.get('/status', signedIn, safe('read the status', async (_req, res) => {
    const [push, people, last, chans, vlast] = await Promise.all([
      line ? line.quota().catch(() => null) : null,
      members ? members.all().catch(() => []) : [],
      library.db?.kvGet ? library.db.kvGet(LAST_KEY, {}).catch(() => ({})) : {},
      library.liveChannels().catch(() => []),
      library.db?.kvGet ? library.db.kvGet(VIEWS_KEY, null).catch(() => null) : null,
    ]);
    const when = (iso) => library.when?.(iso) || '';
    res.set('Cache-Control', 'no-store').json({
      push, ai: ai ? { label: ai.label, resting: await ai.resting().catch(() => false) } : null,
      last: { scan: when(last?.scan), tick: when(last?.tick), ai: when(last?.ai) },
      members: people.map((m) => m.name), drive: cfg.driveFolderId ? 'folder set' : 'not set',
      revision: cfg.revision || '', timeZone: cfg.timeZone || '', reviewHour: cfg.schedule?.reviewHour ?? 8,
      dryRun: !!cfg.dryRun, tiktokMode: cfg.platforms?.tiktok?.mode || '',
      // practice mode per channel, as the Sheet says it: on, and any cell that is not clearly on or off
      practice: chans.filter((c) => c.isPractice || c.practiceNote).map((c) => ({ name: c.name, on: !!c.isPractice, note: c.practiceNote || '' })),
      // views: when the numbers were last read, and what keeps some from being read
      views: {
        at: when(vlast?.at),
        problems: Object.entries(vlast?.problems || {}).map(([k, kind]) => {
          const [id, p] = k.split(':');
          const c = chans.find((x) => x.id === id);
          return c ? { channel: c.name, platform: PLATFORM_NAME[p] || p, kind, text: problemNote(kind, p, askedFor(cfg, p)) } : null;
        }).filter(Boolean),
      },
    });
  }));

  // ---- doing -----------------------------------------------------------------
  api.post('/video/:id/act', signedIn, safe('change the video', async (req, res) => {
    const id = req.params.id;
    const by = req.member.name;
    const b = req.body || {};
    let r;
    switch (String(b.action || '')) {
      // the version on the page: a video changed since is not approved unseen
      case 'approve': r = await A.approve(id, by, 'web', { seen: b.seen === undefined ? null : String(b.seen) }); break;
      case 'reject': r = await A.reject(id, by, 'web'); break;
      case 'undo': r = await A.undo(id, by, 'web'); break;
      case 'time': r = await A.setTime(id, String(b.date || ''), String(b.time || ''), by, 'web'); break;
      case 'swap': r = await A.swap(id, String(b.other || ''), by, 'web'); break;
      case 'now': r = await A.postNow(id, by, 'web'); break;
      case 'retry': r = await A.retry(id, by, 'web'); break;
      case 'again': r = await A.retry(id, by, 'web', { again: true, checked: b.checked === undefined ? null : String(b.checked), confirmed: b.confirmed === true }); break;
      case 'confirm': r = await A.confirmPosted(id, by, 'web', { checked: b.checked === undefined ? null : String(b.checked) }); break;
      case 'public': r = await A.markPublic(id, String(b.platform || ''), by, 'web', { url: String(b.url || '').slice(0, 500) }); break;
      case 'dupok': r = await A.allowDuplicate(id, String(b.platform || ''), by, 'web'); break;
      case 'approvefile': r = await A.approveFile(id, by, 'web'); break;
      case 'approvetext': r = await A.approveText(id, by, 'web'); break;
      case 'dismiss': r = await A.dismiss(id, by, 'web'); break;
      default: return res.status(400).json({ error: 'Unknown action' });
    }
    // "Post again" first asks, naming the exact account and episode: the page shows this and sends confirmed:true
    if (!r.ok && r.why === 'confirm') return res.status(409).json({ error: r.text, confirm: r.text, checked: r.checked });
    if (!r.ok) return res.status(r.why === 'gone' ? 404 : 409).json({ error: r.text, ...(r.why === 'changed' ? { changed: true } : {}) });
    // the upload runs in the background; the page shows "Posting now" and refreshes
    if (r.start) Promise.resolve(r.start()).catch((err) => console.error('web start failed', activity.clean(err?.message || err, 200)));
    if (!r.same) await notice(`${r.text} (on the web)`);
    res.json({ ok: true, text: r.text, id: r.video?.id || id, started: !!r.start });
  }));

  api.post('/channel', signedIn, safe('save the channel', async (req, res) => {
    const { id, platforms, time, active, color, hold, practice, forKids, auto, folderOrder } = req.body || {};
    const patch = { platforms, time, active, color };
    if (typeof hold === 'boolean') patch.hold = hold;
    if (typeof practice === 'boolean') patch.practice = practice;
    if (typeof forKids === 'boolean') patch.forKids = forKids;
    if (typeof auto === 'boolean') patch.auto = auto;
    if (typeof folderOrder === 'string') patch.folderOrder = folderOrder;
    const r = await A.updateChannel(String(id || ''), patch, req.member.name, 'web');
    if (!r.ok) return res.status(r.status || 400).json({ error: r.text });
    if (r.changed.length) {
      await notice(`🛠 ${req.member.name} changed ${r.text} (on the web)`);
      if (onChange) await Promise.resolve(onChange({ channel: r.channel, before: r.before, by: req.member.name })).catch(() => {});
    }
    res.json({ ok: true, text: r.text });
  }));

  // Decide a day by hand: that video, the next one of a folder, nothing ("skip"), or back
  // to the folder order ("auto"). Through src/actions.js, like the LINE buttons.
  api.post('/plan', signedIn, safe('change the plan', async (req, res) => {
    const b = req.body || {};
    const by = req.member.name;
    const kind = String(b.kind || '');
    const ch = String(b.channel || '');
    const date = String(b.date || '');
    const r = kind === 'auto' ? await A.unpin(ch, date, by, 'web')
      : await A.pin(ch, date, { kind, video: String(b.video || ''), folder: String(b.folder ?? '') }, by, 'web');
    if (!r.ok) return res.status(r.status || 409).json({ error: r.text });
    // no notice in the group: the log row, the calendar and "picked by ..." on the cards say it
    res.json({ ok: true, text: r.text });
  }));

  api.post('/channel/:id/connect', signedIn, safe('make the sign-in link', async (req, res) => {
    const p = String(req.body?.platform || '');
    const ch = await library.channel(req.params.id);
    if (!ch || !PLATFORMS.includes(p)) return res.status(404).json({ error: 'No such channel or platform' });
    if (ch.isRemoved) return res.status(409).json({ error: 'This channel was removed. Restore it first (Help), then connect its accounts.' });
    const url = links?.url(`/connect/${p}/${ch.id}`, 30 * 60_000, { by: req.member.name });
    if (!url) return res.status(503).json({ error: 'The server does not know its public address yet, so it cannot make a sign-in link.' });
    res.json({ url });
  }));

  api.post('/channel/:id/disconnect', signedIn, safe('disconnect the account', async (req, res) => {
    const r = await A.disconnect(req.params.id, String(req.body?.platform || ''), req.member.name, 'web');
    if (!r.ok) return res.status(r.status || 400).json({ error: r.text });
    await notice(`${r.text} (${req.member.name}, on the web)`);
    res.json({ ok: true, text: r.text });
  }));

  // Remove a channel (the person typed its name to confirm) and bring one back. Both go
  // through src/actions.js and write one log row; the group hears about it with the next reply.
  api.post('/channel/:id/remove', signedIn, safe('remove the channel', async (req, res) => {
    const r = await A.removeChannel(req.params.id, { confirm: String(req.body?.confirm ?? '').slice(0, 200) }, req.member.name, 'web');
    if (!r.ok) return res.status(r.status || 400).json({ error: r.text });
    await notice(`🗑 ${r.text} (${req.member.name}, on the web)`);
    res.json({ ok: true, text: r.text });
  }));

  api.post('/channel/:id/restore', signedIn, safe('restore the channel', async (req, res) => {
    const r = await A.restoreChannel(req.params.id, req.member.name, 'web');
    if (!r.ok) return res.status(r.status || 400).json({ error: r.text });
    await notice(`↩ ${r.text} (${req.member.name}, on the web)`);
    res.json({ ok: true, text: r.text });
  }));

  api.post('/scan', signedIn, safe('re-read Drive', async (req, res) => {
    const r = await A.scan(req.member.name, 'web');
    await library.ensureColors().catch(() => 0);
    res.status(r.ok ? 200 : 502).json(r.ok ? { ok: true, text: r.text } : { error: r.text });
  }));

  api.post('/ask', signedIn, safe('ask the AI', async (req, res) => {
    const text = String(req.body?.text || '').trim().slice(0, 500);
    if (!text) return res.status(400).json({ error: 'Type a question first.' });
    if (!ai) return res.status(503).json({ error: 'The AI is not set up.' });
    try {
      const answer = await ask(ai, { botName: B.name, text, data: await library.aiData() });
      if (answer && library.db) await noteLast(library.db, 'ai', library.now?.() || new Date());
      res.json({ answer: answer || `Hmm, not sure.` });
    } catch (err) {
      if (err instanceof AiResting || err instanceof AiOff) return res.json({ answer: ai.restingText(err) });
      throw err;
    }
  }));

  r.use('/api/board', api);
  return r;
}
