import { loadConfig } from './config.js';
import { Db, GoogleSheetsBackend, MemoryBackend } from './sheets.js';
import { Line } from './line.js';
import { Ai } from './ai/index.js';
import { Bot } from './bot.js';
import { Scheduler } from './scheduler.js';
import { makeApp, selfRunner } from './app.js';
import { Members } from './members.js';
import { Library } from './library.js';
import { GoogleDrive } from './drive.js';
import { SecretManagerTokens, MemoryTokens } from './tokens.js';
import { makePlatforms } from './platforms/index.js';
import { Publisher } from './publisher.js';
import { Links } from './links.js';
import { webRoutes } from './routes.js';
import { BoardAuth } from './board/auth.js';
import { boardRouter, makeShell } from './board/routes.js';
import { assetBase } from './flex.js';
import { makeBrand } from './brand.js';
import { Activity } from './activity.js';
import { Actions } from './actions.js';
import { Care } from './health.js';
import { greet, keepReady } from './startup.js';
import { Views } from './views.js';

const cfg = loadConfig();
const brand = makeBrand(cfg);
const backend = cfg.sheetId ? new GoogleSheetsBackend(cfg.sheetId) : new MemoryBackend();
if (!cfg.sheetId) console.warn('SHEET_ID not set: using an in-memory sheet (data is lost on restart)');
const db = new Db(backend);
// Values that must never appear in the log or in Cloud Logging.
const secrets = [
  cfg.line.channelSecret, cfg.line.channelAccessToken, cfg.groupCode, cfg.cronSecret, cfg.board.sessionSecret,
  cfg.ai.geminiKey, cfg.ai.anthropicKey, cfg.platforms.youtube.clientSecret, cfg.platforms.tiktok.clientSecret, cfg.platforms.facebook.appSecret,
];
const activity = new Activity({ db, secrets, revision: cfg.revision });
const line = new Line({ token: cfg.line.channelAccessToken, db, monthlyLimit: cfg.pushMonthlyLimit, timeZone: cfg.timeZone });
const ai = new Ai({ cfg, db });
const drive = cfg.driveFolderId ? new GoogleDrive() : null;
const tokens = cfg.tokenSecret && cfg.gcpProject ? new SecretManagerTokens({ project: cfg.gcpProject, secret: cfg.tokenSecret }) : new MemoryTokens();
if (!cfg.tokenSecret) console.warn('TOKEN_SECRET not set: platform tokens are kept in memory only');
const members = new Members({ db, line });
const library = new Library({ db, drive, cfg });
const platforms = makePlatforms({ cfg, drive });
const base = () => cfg.publicUrl || assetBase();
const links = new Links({ secret: cfg.board.sessionSecret || cfg.cronSecret, base });
const care = new Care({ cfg, db, library, tokens, platforms, activity });
const publisher = new Publisher({ cfg, library, drive, tokens, platforms, links, activity, care });

let scheduler = null;
const runNow = selfRunner({ cfg, base, runLocal: (ids, by, opts) => scheduler.publishAndReport(ids, by, opts) });
const actions = new Actions({ cfg, db, library, tokens, activity, runNow, brand });
const bot = new Bot({ cfg, db, line, ai, members, library, links, runNow, drive, brand, activity, actions, tokens, care });
// views of what was published: read once an hour, quietly (never marks a sign-in broken)
const views = new Views({ db, library, tokens, platforms, cfg });
scheduler = new Scheduler({ cfg, db, line, bot, library, publisher, members, activity, care, views });

// Part of the Sheet could not be prepared: tried again every 10 minutes in the background.
const init = keepReady(async ({ again }) => {
  const problems = await db.init();
  await greet({ db, library, activity, cfg, brand, aiLabel: ai.label, problems, again });
  return problems;
});

const shell = makeShell({ brand, liffId: cfg.board.liffId });
const web = webRoutes({ cfg, init, library, drive, tokens, platforms, links, bot, base, brand, shell, actions, activity });
const auth = new BoardAuth({ secret: cfg.board.sessionSecret, channelId: cfg.board.loginChannelId, members });
const board = boardRouter({
  auth, init, library, liffId: cfg.board.liffId, brand, cfg, actions, activity, care, links, line, ai, members, shell,
  // what was done on the web is told to the group on the next free reply (no push)
  onNotice: (text) => bot.queueNotice(text),
});
const app = makeApp({ cfg, init, bot, scheduler, aiLabel: () => ai.label, web, board, activity });
// A stray error must never stop the bot: an upload may be running in this copy. It is
// written to Cloud Logging (cleaned of secrets) and the bot carries on.
process.on('unhandledRejection', (err) => console.error('unhandled error (the bot carries on)', activity.clean(err?.stack || err?.message || err, 600)));
app.listen(cfg.port, () => console.log(`${brand.name} listening on ${cfg.port} (${ai.label})`));
