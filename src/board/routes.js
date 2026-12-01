// The web board (opened in LINE through a LIFF app): the publishing queue,
// channel settings and what was posted. Approving stays in LINE (on the cards).
//
//   GET  /board                 the page (board/index.html)
//   POST /api/board/login       LIFF ID token -> session cookie (team group only)
//   GET  /api/board/state       channels, today's plan, queue, recent uploads
//   POST /api/board/channel     { id, platforms?, time?, active? }

import express from 'express';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { PLATFORMS } from '../library.js';
import { isTime } from '../dates.js';

const PAGE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'board', 'index.html');

export function boardRouter({ auth, init, library, liffId = '', botName = 'DekBiz', onChange = async () => {}, pageFile = PAGE }) {
  const r = express.Router();
  let html = null;
  r.get('/board', (_req, res) => {
    html ||= readFileSync(pageFile, 'utf8').replace('</head>', `<script>window.DEKBIZ=${JSON.stringify({ liffId, botName })};</script>\n`
      + (liffId ? '<script charset="utf-8" src="https://static.line-scdn.net/liff/edge/2/sdk.js"></script>\n' : '') + '</head>');
    res.set('Cache-Control', 'no-cache').type('html').send(html);
  });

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

  api.get('/state', signedIn, async (req, res) => {
    try {
      const [channels, videos, uploads] = await Promise.all([library.channels(), library.videos(), library.uploads()]);
      const { day } = library.clock();
      res.set('Cache-Control', 'no-store').json({
        me: req.member, today: day,
        channels: channels.map((c) => ({
          id: c.id, name: c.name, platforms: c.platformList, time: c.time, active: c.isActive,
          connected: Object.fromEntries(PLATFORMS.map((p) => [p, c[p] || ''])),
          queued: videos.filter((v) => v.channel_id === c.id && v.status === 'queued').length,
        })),
        videos: videos.map((v) => ({
          id: v.id, channel: v.channel, series: v.series, episode: v.episode, title: v.title, status: v.status,
          plan_date: v.plan_date, plan_time: v.plan_time, decided_by: v.decided_by, note: v.note, ai: v.ai,
        })),
        uploads: uploads.slice(-200).map((u) => ({ video_id: u.video_id, platform: u.platform, status: u.status, url: u.url, error: u.error, finished: u.finished })),
      });
    } catch (err) {
      console.error('board state failed', err?.message || err);
      res.status(500).json({ error: 'Could not read the data' });
    }
  });

  api.post('/channel', signedIn, async (req, res) => {
    const { id, platforms, time, active } = req.body || {};
    const cur = await library.channel(String(id || ''));
    if (!cur) return res.status(404).json({ error: 'No such channel' });
    const patch = {};
    if (Array.isArray(platforms)) patch.platforms = PLATFORMS.filter((p) => platforms.includes(p)).join(', ');
    if (time !== undefined) {
      if (!isTime(String(time))) return res.status(400).json({ error: 'Time must be HH:MM' });
      patch.time = String(time);
    }
    if (active !== undefined) patch.active = active ? 'yes' : 'no';
    const next = await library.updateChannel(cur.id, patch);
    await onChange({ channel: next, before: cur, by: req.member.name }).catch(() => {});
    res.json({ ok: true });
  });

  r.use('/api/board', api);
  return r;
}
