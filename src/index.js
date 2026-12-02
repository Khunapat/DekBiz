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
import { boardRouter } from './board/routes.js';
import { assetBase } from './flex.js';

const cfg = loadConfig();
const backend = cfg.sheetId ? new GoogleSheetsBackend(cfg.sheetId) : new MemoryBackend();
if (!cfg.sheetId) console.warn('SHEET_ID not set: using an in-memory sheet (data is lost on restart)');
const db = new Db(backend);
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
const publisher = new Publisher({ cfg, library, drive, tokens, platforms, links });

let scheduler = null;
const runNow = selfRunner({ cfg, base, runLocal: (ids, by) => scheduler.publishAndReport(ids, by) });
const bot = new Bot({ cfg, db, line, ai, members, library, links, runNow, drive });
scheduler = new Scheduler({ cfg, db, line, bot, library, publisher, members });

let ready = null;
function init() {
  ready ||= db.init().catch((err) => { ready = null; throw err; });
  return ready;
}

const web = webRoutes({ cfg, init, library, drive, tokens, platforms, links, bot, base });
const auth = new BoardAuth({ secret: cfg.board.sessionSecret, channelId: cfg.board.loginChannelId, members });
const board = boardRouter({
  auth, init, library, liffId: cfg.board.liffId, botName: cfg.botName,
  onChange: ({ channel, by }) => bot.queueNotice(`🛠 ${by} changed ${channel.name} on the board: ${channel.platforms || 'no platforms'} at ${channel.time}`),
});
const app = makeApp({ cfg, init, bot, scheduler, aiLabel: () => ai.label, web, board });
app.listen(cfg.port, () => console.log(`${cfg.botName} listening on ${cfg.port} (${ai.label})`));
