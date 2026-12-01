// Web routes besides the LINE webhook:
//   /media/thumb/:id   preview image for the review card (signed link)
//   /media/watch/:id   a page that plays the video with its title and caption (signed link)
//   /media/file/:id    the video bytes from Drive, with Range support (signed link)
//   /connect/:p/:c     start connecting a platform account to a channel (signed link from LINE)
//   /oauth/:p          where the platform sends the person back; tokens go to Secret Manager
//   /privacy, /terms   public pages the platform apps ask for
// Nothing else here is open without a valid, unexpired signature or OAuth state.

import express from 'express';
import { randomBytes } from 'node:crypto';
import { PLATFORMS, PLATFORM_NAME } from './library.js';
import { tokenKey } from './tokens.js';
import { DAY } from './links.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>
:root{color-scheme:dark}body{margin:0;background:#0C1112;color:#E7EFED;font:16px/1.5 system-ui,sans-serif;padding:20px;max-width:560px;margin:auto}
h1{font-size:20px}a.btn{display:block;background:#8FD9C6;color:#0C1715;text-align:center;padding:12px;border-radius:24px;font-weight:700;text-decoration:none;margin:10px 0}
video{width:100%;max-height:70vh;background:#000;border-radius:12px}.muted{color:#8C9A98;font-size:14px}.tags{color:#8FD9C6}pre{white-space:pre-wrap;font:inherit}
</style></head><body>${body}</body></html>`;

const PRIVACY = (name) => `<h1>${esc(name)} privacy policy</h1>
<p>${esc(name)} is a private tool used by one small team to publish its own videos to its own YouTube, TikTok, Instagram and Facebook accounts.</p>
<p><b>What it stores:</b> the team's LINE user ids and display names, the team's video titles, captions and upload results (in the team's own Google Sheet), and the sign-in tokens of the team's own platform accounts (in Google Cloud Secret Manager). It does not collect data about anyone else, and it does not sell or share data.</p>
<p><b>What it does with your platform account:</b> only uploads videos that a team member approved, to the account that was connected, and reads the account name to show which account is connected.</p>
<p><b>Removing access:</b> disconnect the app in your platform account settings (Google: myaccount.google.com/permissions; TikTok, Instagram and Facebook: Settings &gt; Apps), and the tokens stop working. Ask the team to delete the stored rows and tokens at any time.</p>`;
const TERMS = (name) => `<h1>${esc(name)} terms</h1>
<p>${esc(name)} is a private publishing tool for one team. Only members of the team's LINE group can use it. Every upload needs a team member's approval. Users are responsible for the content they publish and for following each platform's rules, including labelling AI-generated content. The tool is provided as is, without warranty.</p>`;

export function webRoutes({ cfg, init, library, drive, tokens, platforms, links, bot, base }) {
  const r = express.Router();
  r.get('/privacy', (_req, res) => res.send(page('DekBiz privacy', PRIVACY(cfg.botName))));
  r.get('/terms', (_req, res) => res.send(page('DekBiz terms', TERMS(cfg.botName))));
  const ready = async (_req, res, next) => { try { await init(); next(); } catch { res.status(503).send(page('Not ready', '<h1>The bot is starting, try again in a moment.</h1>')); } };
  const signed = (req, res, next) => (links.check(req.path, req.query) ? next() : res.status(403).send(page('Link expired', '<h1>This link has expired.</h1><p class="muted">Get a new one from the DekBiz card in LINE.</p>')));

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
    } catch (err) { console.warn('thumb failed', err?.message || err); res.status(502).end(); }
  });

  r.get('/media/watch/:id', signed, ready, async (req, res) => {
    const v = await library.video(req.params.id);
    if (!v) return res.status(404).send(page('Not found', '<h1>This video is no longer in the list.</h1>'));
    const src = links.url(`/media/file/${v.id}`, DAY);
    res.set('Cache-Control', 'no-store').send(page(v.title || v.episode, `
      <p class="muted">${esc(v.channel)}${v.series ? ' · ' + esc(v.series) : ''} · ${esc(v.episode)}</p>
      <video src="${esc(src)}" controls playsinline preload="metadata"></video>
      <h1>${esc(v.title || v.episode)}</h1><pre>${esc(v.caption)}</pre><p class="tags">${esc(v.hashtags)}</p>
      <p class="muted">${v.ai === 'yes' ? 'Marked as AI-made on upload.' : 'Not marked as AI-made.'} Approve or reject in LINE.</p>`));
  });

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
    } catch (err) { console.warn('video stream failed', err?.message || err); res.status(502).end(); }
  });

  // ---- connecting accounts -----------------------------------------------
  const picks = new Map(); // one-time choices (e.g. which Facebook Page), in memory for 10 min
  const redirectUri = (p) => `${base()}/oauth/${p}`;

  r.get('/connect/:p/:c', signed, ready, async (req, res) => {
    const { p, c } = req.params;
    const platform = platforms[p];
    const ch = PLATFORMS.includes(p) ? await library.channel(c) : null;
    if (!platform || !ch) return res.status(404).send(page('Not found', '<h1>Unknown channel or platform.</h1>'));
    if (!platform.configured()) return res.status(503).send(page('Not set up', `<h1>The ${PLATFORM_NAME[p]} app is not set up yet.</h1><p class="muted">Add its keys with the setup script, then try again.</p>`));
    const state = links.pack({ p, c }, 15 * 60_000);
    res.redirect(platform.authUrl({ redirectUri: redirectUri(p), state }));
  });

  const finish = async (p, c, { token, account }) => {
    const ch = await library.channel(c);
    await tokens.set(tokenKey(p, c), token);
    await library.updateChannel(c, { [p]: account });
    await bot.queueNotice(`✓ ${PLATFORM_NAME[p]} connected for ${ch?.name || 'a channel'}: ${account}`);
    return page('Connected', `<h1>✓ ${esc(PLATFORM_NAME[p])} connected</h1><p>${esc(ch?.name)} will post to <b>${esc(account)}</b>.</p><p class="muted">You can close this and go back to LINE.</p>`);
  };

  r.get('/oauth/:p', ready, async (req, res) => {
    const st = links.unpack(req.query.state);
    const { p } = req.params;
    if (!st || st.p !== p) return res.status(403).send(page('Expired', '<h1>This sign-in took too long or the link is wrong.</h1><p class="muted">Start again from LINE: @DekBiz connect</p>'));
    if (req.query.error || !req.query.code) return res.status(400).send(page('Cancelled', `<h1>Not connected</h1><p class="muted">${esc(req.query.error_description || req.query.error || 'No permission was given.')}</p>`));
    try {
      const out = await platforms[p].exchange({ code: String(req.query.code), redirectUri: redirectUri(p) });
      if (out.choices) {
        const n = randomBytes(16).toString('hex');
        picks.set(n, { p, c: st.c, choices: out.choices, until: Date.now() + 10 * 60_000 });
        const items = out.choices.map((o, i) => `<a class="btn" href="/oauth-pick/${n}/${i}">${esc(o.account)}</a>`).join('');
        return res.send(page('Pick one', `<h1>Which ${esc(PLATFORM_NAME[p])} account?</h1>${items}`));
      }
      res.send(await finish(p, st.c, out));
    } catch (err) {
      console.error(`connect ${p} failed`, err?.message || err);
      res.status(400).send(page('Not connected', `<h1>${esc(PLATFORM_NAME[p])} did not connect</h1><p class="muted">${esc(err?.message || err)}</p>`));
    }
  });

  r.get('/oauth-pick/:n/:i', ready, async (req, res) => {
    const pick = picks.get(req.params.n);
    picks.delete(req.params.n);
    for (const [k, v] of picks) if (v.until < Date.now()) picks.delete(k);
    const choice = pick && pick.until > Date.now() ? pick.choices[Number(req.params.i)] : null;
    if (!choice) return res.status(403).send(page('Expired', '<h1>Expired. Start again from LINE: @DekBiz connect</h1>'));
    res.send(await finish(pick.p, pick.c, choice));
  });

  return r;
}
