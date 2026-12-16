// HTTP routes. Kept apart from index.js so tests can run them without LINE or Google.
//   /webhook        LINE events (signature checked)
//   /health         can the bot open the Sheet?
//   /cron/tick      hourly job (Cloud Scheduler, secret header)
//   /jobs/publish   one upload started from a LINE button (secret header, called by the bot itself)
//   + web routes (previews, connecting accounts) and the board
// Cloud Run reserves paths ending in "z" (like /healthz), so the health check is /health.

import express from 'express';
import { middleware, HTTPFetchError } from '@line/bot-sdk';
import { setAssetBase, assetBase } from './flex.js';
import { quietActivity } from './activity.js';

const describe = (err) => (err instanceof HTTPFetchError ? `${err.status} ${err.body}` : err?.stack || String(err));

/** `init` opens the Sheet (and creates tabs) once; it may throw until the Sheet is shared. */
export function makeApp({ cfg, init, bot, scheduler, aiLabel = () => '', web = null, board = null, activity = quietActivity }) {
  const app = express();
  const said = (err) => activity.clean ? activity.clean(describe(err), 600) : describe(err);
  // Preview links and OAuth redirects need our public https address. PUBLIC_URL wins;
  // otherwise the first request's host (Cloud Run's own *.run.app address) is used.
  if (cfg.publicUrl) setAssetBase(cfg.publicUrl);
  app.use((req, _res, next) => {
    const host = req.get('x-forwarded-host') || req.get('host') || '';
    if (!assetBase() && /^[a-z0-9.-]+\.run\.app$/i.test(host)) setAssetBase(`https://${host}`);
    next();
  });
  if (web) app.use(web);
  if (board) app.use(board);
  app.get('/', (_req, res) => res.send(`${cfg.botName} ok`));

  app.get('/health', async (_req, res) => {
    try {
      await init();
      res.json({ ok: true, sheet: 'ok', ai: aiLabel() });
    } catch (err) {
      res.status(500).json({ ok: false, sheet: 'cannot open', error: String(err?.message || err) });
    }
  });

  // LINE needs the raw body to check the signature: no express.json() here.
  app.post('/webhook', middleware({ channelSecret: cfg.line.channelSecret }), async (req, res) => {
    const events = req.body.events ?? [];
    if (!events.length) return res.status(200).end(); // LINE's "Verify" button
    try { await init(); } catch (err) { console.error('init failed', said(err)); return res.status(500).end(); }
    const byChat = new Map();
    for (const e of events) {
      const k = e.source?.groupId || e.source?.userId || 'x';
      byChat.set(k, [...(byChat.get(k) || []), e]);
    }
    await Promise.all([...byChat.values()].map(async (list) => {
      for (const e of list) {
        try { await bot.handle(e); } catch (err) {
          console.error('event failed', e.type, said(err));
          await Promise.resolve(activity.error('webhook_error', `A LINE ${e.type === 'postback' ? 'button tap' : e.type === 'message' ? 'message' : `"${e.type}" event`} could not be handled: ${err?.message || err}${e.type === 'postback' ? ` (button: ${String(e.postback?.data || '').slice(0, 80)})` : ''}. The person may have seen no reply.`, { chat: 'LINE' })).catch(() => {});
        }
      }
    }));
    res.status(200).end();
  });

  const secret = (req, res, next) => (cfg.cronSecret && req.get('x-cron-secret') === cfg.cronSecret ? next() : res.status(401).send('unauthorized'));

  app.all('/cron/tick', secret, async (req, res) => {
    try {
      await init();
      res.json(await scheduler.tick({ force: req.query.force === 'review' ? 'review' : null }));
    } catch (err) {
      console.error('cron failed', said(err));
      await Promise.resolve(activity.error('cron_error', `The hourly check stopped with an error: ${err?.message || err}. Nothing was posted in this run; the next hourly check will try again.`, { chat: 'schedule' })).catch(() => {});
      res.status(500).json({ error: String(err?.message || err) });
    }
  });

  // Held open until the upload is done: Cloud Run only gives CPU while a request is open.
  app.post('/jobs/publish', secret, express.json(), async (req, res) => {
    try {
      await init();
      const ids = [].concat(req.body?.ids || req.body?.id || []).map(String).slice(0, 10);
      // Headers first, so the caller knows the job started; the body comes when it is done.
      res.status(202).type('application/json');
      res.flushHeaders();
      const force = [].concat(req.body?.force || []).map(String).slice(0, 4);
      const out = await scheduler.publishAndReport(ids, String(req.body?.by || 'button'), { force });
      res.end(JSON.stringify(out));
    } catch (err) {
      console.error('job failed', said(err));
      await Promise.resolve(activity.error('error', `An upload job stopped with an error: ${err?.message || err}`, { chat: 'button' })).catch(() => {});
      if (!res.headersSent) res.status(500);
      res.end(JSON.stringify({ error: String(err?.message || err) }));
    }
  });

  app.use((err, _req, res, _next) => {
    console.error('request failed', said(err));
    res.status(err?.name === 'SignatureValidationFailed' ? 401 : 500).end();
  });
  return app;
}

/**
 * Start an upload without holding up the LINE reply: the bot calls its own /jobs/publish.
 * That request stays open while uploading, so Cloud Run keeps the CPU on.
 * Without a public address (local runs) it runs in this process instead.
 */
export function selfRunner({ cfg, base, runLocal, fetchImpl = globalThis.fetch }) {
  return async (id, by, { force = [] } = {}) => {
    const url = base();
    if (!url) { runLocal([id], by, { force }).catch((err) => console.error('local publish failed', err?.message || err)); return; }
    // Wait only for the headers (the job has started), not for the upload itself.
    try {
      const r = await fetchImpl(`${url}/jobs/publish`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-cron-secret': cfg.cronSecret },
        body: JSON.stringify({ ids: [id], by, force }),
      });
      if (!r.ok) console.error('publish job answered', r.status);
      r.text().catch(() => {}); // read the result later, in the background
    } catch (err) { console.error('publish job failed to start', err?.message || err); }
  };
}
