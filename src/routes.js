// Web routes besides the LINE webhook and the web app's own API:
//   /media/thumb/:id   preview image for the review card (signed link; LINE fetches it)
//   /media/watch/:id   the video's page inside the web app (signed link from a LINE card)
//   /media/file/:id    the video bytes from Drive, with Range support (signed link;
//                      the browser and Instagram fetch it)
//   /connect/:p/:c     start connecting a platform account to a channel (signed link)
//   /oauth/:p          where the platform sends the person back; tokens go to Secret Manager
//   /privacy, /terms   public pages the platform apps ask for
//   /assets/logos/:key.png  a channel's logo (logo.png at the top of its Drive folder), resized
//   /assets/*          the app logo and the platform marks (public/)
// Nothing else here is open without a valid, unexpired signature or OAuth state.

import express from 'express';
import { randomBytes } from 'node:crypto';
import { PLATFORMS, PLATFORM_NAME } from './library.js';
import { makeBrand, PUBLIC_DIR } from './brand.js';
import { Actions } from './actions.js';
import { quietActivity } from './activity.js';
import { logoHandler } from './logos.js';

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

/**
 * A small stand-alone page (privacy, terms, "connected", errors) in the same look
 * as the web app: cream page, one white card, the logo and name on top, and links
 * to the other pages so it is never a dead end.
 */
export function simplePage(brand, title, body, { status = '' } = {}) {
  return `<!doctype html><html lang="en" data-ui="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · ${esc(brand.name)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Nunito:wght@400;500;600;700;800&display=swap" rel="stylesheet">
<script>try{var u=localStorage.getItem('app-ui');if(u==='dark'||u==='light')document.documentElement.setAttribute('data-ui',u)}catch(e){}</script>
<style>
:root{--bg:#FDFCF4;--panel:#fff;--panel-2:#F4F5EE;--ink:#1F2430;--muted:#5F6B5B;--line:#DFE4D8;--on-ink:#FDFCF4;--bad:#C8462F;--ok:#2F8F3A;color-scheme:light}
:root[data-ui="dark"]{--bg:#10140F;--panel:#181D17;--panel-2:#20261F;--ink:#ECEFE6;--muted:#A3AD9F;--line:#2C342B;--on-ink:#10140F;--bad:#F07A60;--ok:#7BD08A;color-scheme:dark}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 "Nunito",system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
.wrap{max-width:640px;margin:0 auto;padding:22px 16px 48px;display:grid;gap:16px}
.top{display:flex;align-items:center;gap:10px;justify-content:space-between;flex-wrap:wrap}
.logo{display:flex;align-items:center;gap:10px;color:var(--ink);text-decoration:none}.logo svg{width:30px;height:30px}.logo b{font-size:20px;font-weight:800;letter-spacing:.02em}
nav{display:flex;gap:8px;flex-wrap:wrap}
a.btn{border:1px solid var(--line);background:var(--panel);border-radius:999px;padding:8px 16px;font-weight:600;font-size:14px;color:var(--ink);text-decoration:none;display:inline-block}
a.btn:hover{border-color:var(--ink)}a.btn.primary{background:var(--ink);border-color:var(--ink);color:var(--on-ink)}
.card{background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:20px 22px;display:grid;gap:12px}
h1{font-size:24px;font-weight:800;letter-spacing:-.02em;margin:0}p{margin:0}.muted{color:var(--muted);font-size:14px}
.list{display:grid;gap:8px}.ok h1{color:var(--ok)}.bad h1{color:var(--bad)}
</style></head><body><div class="wrap">
<div class="top"><a class="logo" href="/board">${brand.logoSvg()}<b>${esc(brand.name)}</b></a>
<nav><a class="btn" href="/board">Open the web app</a><a class="btn" href="/privacy">Privacy</a><a class="btn" href="/terms">Terms</a></nav></div>
<div class="card ${esc(status)}">${body}</div></div></body></html>`;
}

const PRIVACY = (name) => `<h1>${esc(name)} privacy policy</h1>
<p>${esc(name)} is a private tool used by one small team to publish its own videos to its own YouTube, TikTok, Instagram and Facebook accounts.</p>
<p><b>What it stores:</b> the team's LINE user ids and display names, the team's video titles, captions and upload results, and a log of what the tool did (in the team's own Google Sheet), and the sign-in tokens of the team's own platform accounts (in Google Cloud Secret Manager). It does not collect data about anyone else, and it does not sell or share data.</p>
<p><b>What it does with your platform account:</b> only uploads the team's own videos from its Google Drive folder, on the daily schedule the team set or after a team member approved them, to the account that was connected, reads the account name to show which account is connected, and reads the view, like, comment and share counts of the videos it posted there, to show them to the team (kept in the team's Google Sheet).</p>
<p><b>Removing access:</b> disconnect the account in the web app, or remove the app in your platform account settings (Google: myaccount.google.com/permissions; TikTok, Instagram and Facebook: Settings &gt; Apps), and the tokens stop working. Ask the team to delete the stored rows and tokens at any time.</p>`;
const TERMS = (name) => `<h1>${esc(name)} terms</h1>
<p>${esc(name)} is a private publishing tool for one team. Only members of the team's LINE group can use it. Videos are uploaded on the schedule the team set up (a team member can pick, skip or stop any of them) or after a team member's approval. Users are responsible for the content they publish and for following each platform's rules, including labelling AI-generated content. The tool is provided as is, without warranty.</p>`;

/**
 * `shell({ preview })` gives the web app's page (from src/board/routes.js);
 * `actions` writes connect / disconnect to the activity log.
 */
export function webRoutes({ cfg, init, library, drive, tokens, platforms, links, bot, base, brand = null, shell = null, actions = null, activity = null }) {
  const r = express.Router();
  activity ||= bot?.activity || quietActivity;
  const B = brand || bot?.brand || makeBrand(cfg);
  const A = actions || new Actions({ cfg, db: library.db, library, tokens, activity, brand: B });
  const page = (title, body, o) => simplePage(B, title, body, o);
  const again = `Start again from LINE (${esc(B.cmd('connect'))}) or from the channel's page in the web app.`;

  // a broken or missing channel logo is a 404 (the cards and the web show the first letter instead)
  r.get('/assets/logos/:key.png', logoHandler({ library, drive }));
  r.use('/assets', express.static(PUBLIC_DIR, { maxAge: '1h', index: false, fallthrough: true }));
  // The front door: a public page that says what this is and links on (the platform apps list it as the home page).
  r.get('/', (_req, res) => res.send(page('Home', `<h1>${esc(B.name)}</h1>
    <p>A private tool one small team uses to publish its own short videos to YouTube, TikTok, Instagram and Facebook, on a daily schedule the team controls from LINE.</p>
    <p class="muted">Only members of the team's LINE group can sign in.</p>
    <p><a class="btn primary" href="/board">Open the web app</a></p>`)));
  r.get('/privacy', (_req, res) => res.send(page('Privacy', PRIVACY(B.name))));
  r.get('/terms', (_req, res) => res.send(page('Terms', TERMS(B.name))));
  // Express 4 does not catch an error thrown inside an async route: it would stop the
  // whole bot (and any upload it is doing). Every async page goes through this.
  const guard = (fn) => async (req, res, next) => {
    try { await fn(req, res, next); } catch (err) {
      console.error('page failed', req.path.split('/').slice(0, 3).join('/'), activity.clean?.(err?.message || err, 200) ?? '');
      if (!res.headersSent) res.status(503).send(page('Try again', '<h1>Something went wrong for a moment.</h1><p class="muted">Try again in a minute.</p>', { status: 'bad' }));
    }
  };
  const ready = async (_req, res, next) => { try { await init(); next(); } catch { res.status(503).send(page('Not ready', '<h1>The bot is starting, try again in a moment.</h1>')); } };
  const signed = (req, res, next) => (links.check(req.path, req.query) ? next() : res.status(403).send(page('Link expired', `<h1>This link has expired.</h1><p class="muted">Get a new one from the ${esc(B.name)} card in LINE, or open the web app.</p>`, { status: 'bad' })));

  // ---- previews ----------------------------------------------------------
  r.get('/media/thumb/:id', signed, ready, async (req, res) => {
    try {
      const v = await library.video(req.params.id);
      if (!v) return res.status(404).end();
      if (v.thumb_file_id) {
        const { stream, headers } = await drive.stream(v.thumb_file_id);
        res.set('Content-Type', headers['content-type'] || 'image/jpeg').set('Cache-Control', 'public, max-age=86400');
        return stream.pipe(res);
      }
      const img = await drive.thumbnail(v.video_file_id);
      if (!img) return res.status(404).end();
      res.set('Content-Type', img.type).set('Cache-Control', 'public, max-age=86400').send(img.body);
    } catch (err) { console.warn('thumb failed', activity.clean(err?.message || err, 200)); res.status(502).end(); }
  });

  // The old "watch" link from LINE cards. It used to be a page on its own with no way
  // out; now it opens the web app on that video's page. The signature in the link lets
  // the page show this one video even before the person has signed in.
  r.get('/media/watch/:id', signed, ready, guard(async (req, res) => {
    const v = await library.video(req.params.id);
    if (!v) return res.status(404).send(page('Not found', '<h1>This video is no longer in the list.</h1><p class="muted">It may have been removed from Drive.</p>', { status: 'bad' }));
    if (!shell) return res.redirect(`/board/video/${encodeURIComponent(v.id)}`);
    const q = new URLSearchParams({ e: String(req.query.e || ''), s: String(req.query.s || '') }).toString();
    res.set('Cache-Control', 'no-store').type('html').send(shell({ preview: { id: v.id, q } }));
  }));

  r.get('/media/file/:id', signed, ready, async (req, res) => {
    try {
      const v = await library.video(req.params.id);
      if (!v) return res.status(404).end();
      const range = /^bytes=\d*-\d*$/.test(req.get('range') || '') ? req.get('range') : undefined;
      const { stream, headers, status } = await drive.stream(v.video_file_id, { range });
      res.status(status === 206 ? 206 : 200);
      for (const h of ['content-type', 'content-length', 'content-range']) if (headers[h]) res.set(h, headers[h]);
      res.set('Accept-Ranges', 'bytes').set('Cache-Control', 'private, max-age=3600');
      req.on('close', () => stream.destroy?.());
      stream.pipe(res);
    } catch (err) { console.warn('video stream failed', activity.clean(err?.message || err, 200)); res.status(502).end(); }
  });

  // ---- connecting accounts -----------------------------------------------
  const picks = new Map(); // one-time choices (e.g. which Facebook Page), in memory for 10 min
  const redirectUri = (p) => `${base()}/oauth/${p}`;
  const who = (v) => String(v || '').replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, 40);

  r.get('/connect/:p/:c', signed, ready, guard(async (req, res) => {
    const { p, c } = req.params;
    const platform = platforms[p];
    const ch = PLATFORMS.includes(p) ? await library.channel(c) : null;
    if (!platform || !ch) return res.status(404).send(page('Not found', '<h1>Unknown channel or platform.</h1>', { status: 'bad' }));
    // a removed channel is never connected (an old link from before the removal)
    if (ch.isRemoved) return res.status(409).send(page('Removed', `<h1>${esc(ch.name)} was removed.</h1><p class="muted">Nothing is connected for a removed channel. Restore it on the web (Help) first, then connect its accounts.</p>`, { status: 'bad' }));
    if (!platform.configured()) return res.status(503).send(page('Not set up', `<h1>The ${PLATFORM_NAME[p]} app is not set up yet.</h1><p class="muted">Add its keys with the setup script, then try again.</p>`, { status: 'bad' }));
    // `by` is only a label for the activity log (who started the sign-in from the web app)
    const state = links.pack({ p, c, by: who(req.query.by) }, 15 * 60_000);
    res.redirect(platform.authUrl({ redirectUri: redirectUri(p), state }));
  }));

  const finish = async (p, c, { token, account }, by) => {
    const out = await A.connected(c, p, { token, account }, by || 'A team member', by ? 'web' : 'LINE link');
    if (!out.ok) return page('Not connected', `<h1>Not connected</h1><p class="muted">${esc(out.text)}</p>`, { status: 'bad' });
    await bot.queueNotice(out.text);
    const ch = out.channel;
    return page('Connected', `<h1>✓ ${esc(PLATFORM_NAME[p])} connected</h1><p>${esc(ch?.name)} will post to <b>${esc(account)}</b>.</p>
      <p class="muted">You can close this and go back to LINE, or carry on in the web app.</p>
      <p><a class="btn primary" href="/board/channel/${esc(c)}">Open ${esc(ch?.name || 'the channel')}</a></p>`, { status: 'ok' });
  };
  const failed = async (p, c, reason) => {
    const ch = c ? await library.channel(c).catch(() => null) : null;
    await Promise.resolve(activity.warn('connect_failed', `Connecting a ${PLATFORM_NAME[p] || p} account${ch ? ` to ${ch.name}` : ''} did not work: ${reason}`, { channel: ch?.name || '', platform: PLATFORM_NAME[p] || '', chat: 'web' })).catch(() => {});
  };

  r.get('/oauth/:p', ready, guard(async (req, res) => {
    const st = links.unpack(req.query.state);
    const { p } = req.params;
    if (!st || st.p !== p) return res.status(403).send(page('Expired', `<h1>This sign-in took too long or the link is wrong.</h1><p class="muted">${again}</p>`, { status: 'bad' }));
    if (req.query.error || !req.query.code) {
      const reason = String(req.query.error_description || req.query.error || 'No permission was given.');
      await failed(p, st.c, reason);
      return res.status(400).send(page('Cancelled', `<h1>Not connected</h1><p class="muted">${esc(reason)}</p><p class="muted">${again}</p>`, { status: 'bad' }));
    }
    try {
      const out = await platforms[p].exchange({ code: String(req.query.code), redirectUri: redirectUri(p) });
      if (out.choices) {
        const n = randomBytes(16).toString('hex');
        picks.set(n, { p, c: st.c, by: st.by || '', choices: out.choices, until: Date.now() + 10 * 60_000 });
        const items = out.choices.map((o, i) => `<a class="btn" href="/oauth-pick/${n}/${i}">${esc(o.account)}</a>`).join('');
        return res.send(page('Pick one', `<h1>Which ${esc(PLATFORM_NAME[p])} account?</h1><div class="list">${items}</div>`));
      }
      res.send(await finish(p, st.c, out, st.by));
    } catch (err) {
      console.error(`connect ${p} failed`, activity.clean?.(err?.message || err) ?? '');
      const reason = activity.clean ? activity.clean(err?.message || err, 400) : String(err?.message || err);
      await failed(p, st.c, reason);
      res.status(400).send(page('Not connected', `<h1>${esc(PLATFORM_NAME[p])} did not connect</h1><p class="muted">${esc(reason)}</p><p class="muted">${again}</p>`, { status: 'bad' }));
    }
  }));

  r.get('/oauth-pick/:n/:i', ready, guard(async (req, res) => {
    const pick = picks.get(req.params.n);
    picks.delete(req.params.n);
    for (const [k, v] of picks) if (v.until < Date.now()) picks.delete(k);
    const choice = pick && pick.until > Date.now() ? pick.choices[Number(req.params.i)] : null;
    if (!choice) return res.status(403).send(page('Expired', `<h1>Expired.</h1><p class="muted">${again}</p>`, { status: 'bad' }));
    res.send(await finish(pick.p, pick.c, choice, pick.by));
  }));

  return r;
}
