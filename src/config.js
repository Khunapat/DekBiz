// All settings come from environment variables (see .env.example).
// Secrets (LINE, platform app secrets) come from .env through scripts/setup.sh;
// the platform accounts' OAuth tokens live in Secret Manager (src/tokens.js).

import { DEFAULT_NAME } from './brand.js';

const list = (v, d = '') => String(v ?? d).split(',').map((s) => s.trim()).filter(Boolean);
const num = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));
const bool = (v, d) => (v === undefined || v === '' ? d : /^(1|yes|true|on)$/i.test(String(v)));
const hhmm = (v, d) => (/^([01]?\d|2[0-3]):[0-5]\d$/.test(String(v || '')) ? String(v).padStart(5, '0') : d);

/** VIEWS_PERMISSIONS: "on"/"all" = tiktok, instagram, facebook; "off"/empty = none; or a list like "tiktok,instagram". */
export function viewsAsk(value) {
  const all = ['tiktok', 'instagram', 'facebook'];
  const t = String(value ?? '').trim().toLowerCase();
  if (/^(on|all|yes|true|1)$/.test(t)) return all;
  return all.filter((p) => t.split(/[\s,]+/).includes(p));
}

export function loadConfig(env = process.env) {
  return {
    port: num(env.PORT, 8080),
    // The system's name everywhere people see it (web, LINE cards, help). See src/brand.js.
    botName: String(env.BOT_NAME || '').trim() || DEFAULT_NAME,
    // The running Cloud Run revision (set by Cloud Run itself), written to the log at start-up.
    revision: env.K_REVISION || '',
    service: env.SERVICE_NAME || 'dekbiz-bot',
    // Public https address of this service. Needed for preview links and OAuth redirects;
    // setup.sh sets it after the first deploy. Found from requests if missing.
    publicUrl: (env.PUBLIC_URL || '').replace(/\/$/, ''),
    timeZone: env.TIMEZONE || 'Asia/Bangkok',

    line: {
      channelSecret: env.LINE_CHANNEL_SECRET || '',
      channelAccessToken: env.LINE_CHANNEL_ACCESS_TOKEN || '',
    },
    // One-time code the team types in the group to make it THE team group
    // ("@<name> use this group <code>"). setup.sh makes one and prints it.
    groupCode: env.GROUP_CODE || '',

    // The bot's Google Sheet (shared as Editor with the bot's service account).
    sheetId: env.SHEET_ID || '',
    // The top Drive folder: <Channel>/<Series>/<Episode>/video.mp4 + post.txt
    // (shared as Viewer with the bot's service account).
    driveFolderId: env.DRIVE_FOLDER_ID || '',
    // Secret Manager secret that holds the platform accounts' tokens (one JSON).
    tokenSecret: env.TOKEN_SECRET || '',
    gcpProject: env.GOOGLE_CLOUD_PROJECT || env.GCP_PROJECT || '',

    ai: {
      provider: (env.LLM_PROVIDER || '').toLowerCase(),
      geminiKey: env.GEMINI_API_KEY || '',
      geminiModels: list(env.GEMINI_MODELS, 'gemini-3.8-flash,gemini-3.6-flash,gemini-3-flash,gemini-2.5-flash,gemini-3.5-flash-lite,gemini-3.1-flash-lite'),
      anthropicKey: env.ANTHROPIC_API_KEY || '',
      claudeModel: env.CLAUDE_MODEL || 'claude-sonnet-5-5',
    },

    // Web board at /board (LIFF app on a LINE Login channel in the SAME provider).
    board: {
      liffId: env.LIFF_ID || '',
      loginChannelId: env.LINE_LOGIN_CHANNEL_ID || '',
      sessionSecret: env.SESSION_SECRET || '',
    },

    cronSecret: env.CRON_SECRET || '',
    schedule: {
      // the daily jobs (account check, summary, log tidy) and the morning card of channels that still need an approval
      reviewHour: num(env.REVIEW_HOUR, 8),
      // A channel's post time when it has none of its own (new channels start with it).
      // POST_TIME replaces UPLOAD_TIME, which is no longer read: its default was 13:00, the
      // hour approved videos used to go out; `oldUploadTime` is only for the one-time move
      // of channels still on that old default (Library.moveToPostTime).
      uploadTime: hhmm(env.POST_TIME, '08:00'),
      oldUploadTime: hhmm(env.UPLOAD_TIME, '13:00'),
      perChannelPerDay: num(env.PER_CHANNEL_PER_DAY, 1),
      // Auto-post: a post that could not be made at its hour is still made at one of the
      // next this-many hourly checks; after that the day is left out.
      autoLateHours: Math.max(0, Math.min(12, Math.floor(num(env.AUTO_LATE_HOURS, 2)))),
      // Auto-post waits until a video has been in Drive this long (its folder may still be filling up).
      autoSettleMinutes: Math.max(0, num(env.AUTO_SETTLE_MINUTES, 30)),
    },
    // Auto-post: a channel posts the day's video by itself at its post time, without waiting
    // for an approval. This is what a channel does while its own "auto_post" cell is empty;
    // AUTO_POST=off makes channels wait for an approval unless their cell says yes.
    // not set = on; a clear yes = on; anything else (off, no, a typo) = off, the careful side
  autoPost: !String(env.AUTO_POST ?? '').trim() || /^(on|yes|true|1)$/i.test(String(env.AUTO_POST).trim()),
    // 'all': report every upload in the group (one push per upload hour);
    // 'failures': only push when something failed (saves pushes).
    reportMode: env.REPORT_MODE === 'failures' ? 'failures' : 'all',

    platforms: {
      youtube: {
        clientId: env.YOUTUBE_CLIENT_ID || '',
        clientSecret: env.YOUTUBE_CLIENT_SECRET || '',
        privacy: ['public', 'unlisted', 'private'].includes(env.YOUTUBE_PRIVACY) ? env.YOUTUBE_PRIVACY : 'public',
        categoryId: env.YOUTUBE_CATEGORY || '24', // Entertainment
      },
      tiktok: {
        clientKey: env.TIKTOK_CLIENT_KEY || '',
        clientSecret: env.TIKTOK_CLIENT_SECRET || '',
        // 'inbox': the video lands in the TikTok app as a draft to finish there (works before audit).
        // 'direct': posted straight away (before TikTok's audit: private accounts / SELF_ONLY only).
        mode: env.TIKTOK_MODE === 'direct' ? 'direct' : 'inbox',
        privacy: env.TIKTOK_PRIVACY || 'SELF_ONLY',
      },
      // Instagram signs in with Facebook Login on the same Meta app as Facebook Pages
      // (new Meta apps no longer offer Instagram Login).
      instagram: {
        appId: env.META_APP_ID || '',
        appSecret: env.META_APP_SECRET || '',
        // Its own Login for Business configuration (Instagram permissions); empty = scopes
        configId: env.INSTAGRAM_LOGIN_CONFIG_ID || '',
      },
      facebook: {
        appId: env.META_APP_ID || '',
        appSecret: env.META_APP_SECRET || '',
        // "Facebook Login for Business" apps sign in with a configuration instead of scopes
        configId: env.META_LOGIN_CONFIG_ID || '',
      },
      graphVersion: env.META_GRAPH_VERSION || 'v24.0',
      // Page IDs to try when Facebook lists no Pages for the sign-in (not secret).
      metaPageIds: String(env.META_PAGE_IDS || '').split(/[\s,]+/).filter(Boolean),
    },
    // A line added to captions where the platform has no AI label field (empty = none).
    aiCaptionNote: env.AI_CAPTION_NOTE ?? '',

    // ---- views (read-only numbers of the videos the bot posted; src/views.js) ----
    views: {
      // Which platforms are ALSO asked, when an account is connected, for the permission to
      // read views: TikTok video.list, Instagram instagram_manage_insights, Facebook
      // read_insights. Empty (the default) = none: connecting asks only for what posting
      // needs, so it never breaks while a platform app does not have that permission yet.
      // Turn a platform on only after its app has the permission (docs/platforms.md),
      // e.g. VIEWS_PERMISSIONS=tiktok, or "on" for all three. YouTube needs nothing.
      ask: viewsAsk(env.VIEWS_PERMISSIONS),
      // Numbers are read for videos published in the last this-many days.
      days: Math.max(1, Math.min(365, num(env.VIEWS_DAYS, 60))),
    },

    // ---- running unattended ----
    // After taking a video for uploading, wait this long and check nobody else took it too.
    claimPauseMs: Math.max(0, num(env.CLAIM_PAUSE_MS, 1200)),
    care: {
      // Warn when a channel has this many days of videos left, or fewer.
      lowQueueDays: num(env.LOW_QUEUE_DAYS, 3),
      // Warn when an account's sign-in runs out within this many days.
      expiryWarnDays: num(env.EXPIRY_WARN_DAYS, 7),
      // How many more times to try an upload that failed for a passing reason
      // (the platform was busy or could not be reached) before giving up.
      uploadRetries: Math.max(0, Math.min(5, num(env.UPLOAD_RETRIES, 2))),
      // Seconds to wait before the first new try (the next wait is three times longer).
      retryWaitSeconds: Math.max(0, num(env.UPLOAD_RETRY_WAIT, 20)),
      // A video that did not post everywhere is listed under "needs attention" for this many days.
      failedAlertDays: Math.max(1, num(env.FAILED_ALERT_DAYS, 14)),
      // Log rows older than this many days move to the LogArchive tab.
      logKeepDays: Math.max(30, num(env.LOG_KEEP_DAYS, 365)),
      // The short daily summary card in LINE:
      //   'auto'   rides on the morning review card (no extra push); on a day with no
      //            review card it is sent on its own only when something needs attention
      //   'always' sent every morning   ·   'off' never sent (the log row is still written)
      dailySummary: ['always', 'off'].includes(env.DAILY_SUMMARY) ? env.DAILY_SUMMARY : 'auto',
    },

    // LINE free plan in Thailand: 300 pushes a month, counted per recipient.
    pushMonthlyLimit: num(env.PUSH_MONTHLY_LIMIT, 300),
    dryRun: bool(env.DRY_RUN, false), // log uploads instead of sending them
  };
}
