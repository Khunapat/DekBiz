# Relay: a LINE bot and web app that publishes a team's videos

Relay lives in the team's LINE group and on one web app. Each morning it shows the
videos waiting in Google Drive. Someone taps **Approve** (in LINE or on the web), and
at the planned time Relay uploads the video to the channel's platforms: **YouTube,
TikTok, Instagram and Facebook**. Then it reports back with links, or with what failed
and why.

One bot serves **many channels**. A channel is one top-level folder in Drive (for
example "DekBiz" or "Night Tales"), with its own accounts, post time and colour.

"Relay" is only a setting (`BOT_NAME` in `.env`), and the logo is one file
(`public/logo.svg`). Change either and every card and page follows. In this file
`@Relay` means `@<BOT_NAME>`.

Videos are made elsewhere (AI tools) and saved to Drive. Relay never makes videos, and
it never uploads anything without an Approve.

## How a day goes

1. **Every hour**: Relay re-reads the Drive folder and finds new episodes (no pushes).
2. **08:00** (`REVIEW_HOUR`): each active channel gets its next episode (`PER_CHANNEL_PER_DAY`,
   default 1). One card per video goes to the group, with the channel's colour band, a
   preview image, title, caption, hashtags, platforms and time (if the Sheet could not be
   reached at 08:00, the 09:00 or 10:00 check makes it instead; never twice a day). Buttons:
   - **Approve**: anyone in the group can approve; one tap is enough.
   - **Reject**: it won't be posted (Undo is possible).
   - **Change time**: date and time picker. Times are rounded up to the hour,
     because Relay posts on the hour.
   - **Swap**: pick another waiting episode of the same channel.
   - **Watch**: opens the video's page in the web app.
   A short **daily summary** card rides along in the same push (see "Running unattended").
3. **13:00** (`UPLOAD_TIME`, or the channel's own time): approved videos are uploaded.
   Each platform is tried on its own. One card reports each platform in plain words,
   with **Open** links and **Retry** (it re-sends only the failed platforms).
4. **Not approved by the next morning**: the video goes back to the queue and is
   proposed again. Nothing posts without approval.
5. **Post now** on an approved video uploads it right away.

## In the group (type `@Relay …`; normal chat is ignored)

| Type | What happens (no AI) |
| --- | --- |
| `@Relay use this group <code>` | Once: makes this the team group. The code is `GROUP_CODE`, shown at the end of `setup.sh`. Other groups are ignored. |
| `@Relay today` | Today's card again (free reply). |
| `@Relay queue` | What's waiting in Drive per channel, and what's planned. |
| `@Relay channels` | One card per channel: tap a platform to switch it on/off, set the post time, pause or resume. |
| `@Relay connect` | Signed links (30 min) to connect each channel's accounts. They open in the phone's browser. |
| `@Relay scan` | Re-read Drive now. |
| `@Relay status` | LINE pushes used this month, AI, Drive, channels. |
| `@Relay board` | Link to the web app. |
| `@Relay help` | The list above. |
| `@Relay <question>` | Short AI answer (Gemini). Team facts come only from the Sheet; general advice is labelled. |

1:1 chats and other groups only get "I work in the team group". Everyone in the
team group is on the team (all admins). Relay remembers people by LINE user id and
display name only: no emails and no phone numbers.

Every card has the channel's **colour band** with its name, a clear title, the status in
plain words and an **Open on the web** link.

## The web app (`/board`)

Everything a LINE command or button can do can also be done here (except the one-time
`use this group <code>`, which must be typed in the group). One layout on every page: a
sidebar (a strip on top on phones) with the channels in their colours, search, and a
light/dark switch.

- **Overview**: every channel as a card in its colour: connected accounts and their
  health, next post time, videos waiting, the last post's result, and anything that
  needs attention.
- **Channel**: the queue, past posts, and settings (platforms, post time, colour,
  on/off, connect / reconnect / disconnect accounts).
- **Video**: the player, the post text, each platform's status and link, and the
  actions (approve, reject, undo, change time, swap, post now, retry, "it is there",
  "post again"), with back / previous / next.
- **Activity**: the log, filtered by channel, kind, level, date or text, with a
  **Copy as text** button for pasting into a chat when something needs explaining.
- **Help**: the commands, how a day goes, and the bot's own status.

Sign-in is LINE's own (a LIFF app); only people in the team group get in, and every
page and API call checks it. Old links keep working: `/board` opens the Overview, and a
signed `/media/watch/<id>` link (the Watch button on older cards) opens that video's
page in a view-only mode without sign-in, just like before.

Setup: a **LINE Login channel in the same provider** as the bot, with a LIFF app whose
endpoint is `https://<service>/board`; put `LINE_LOGIN_CHANNEL_ID` and `LIFF_ID` in
`.env` and re-run `setup.sh`.

To look at the web app on your own computer with made-up data (no secrets, nothing
live is called): `npm run preview`, then open `http://localhost:8099/board`.

## Drive layout

```
Videos/                      ← DRIVE_FOLDER_ID (share as Viewer with the bot's service account)
  Night Tales/               ← a channel (folder name = channel name)
    Season 1/                ← series (optional, any depth)
      Episode 1/             ← any folder with a video in it = one episode
        video.mp4
        post.txt             ← or a Google Doc
        thumbnail.jpg        ← optional (otherwise Drive's own preview)
  _Old/                      ← folders starting with "_" are skipped
```

`post.txt`:

```
Title: The door
Caption: She waited by the door every night...
(the caption can run over many lines)
Hashtags: #story #horror #shorts
AI: yes
```

`AI: yes` is the default (the videos are AI-made). YouTube gets
`containsSyntheticMedia`, TikTok gets `is_aigc` (direct mode), and Instagram and
Facebook get the optional caption line `AI_CAPTION_NOTE`. Episodes are posted in
natural order (Episode 2 before Episode 10). Text edited in Drive is re-read until
the video is posted.

A new top-level folder becomes a new channel, with no platforms yet and the next free
colour. Pick the platforms with `@Relay channels` or on the channel's page on the web,
then connect the accounts (`@Relay connect`, or the channel's Settings on the web).

## Channel colours

Each channel has a colour (the `color` column of the Channels tab, a hex code such as
`#0F766E`). New channels get the next one from a fixed palette, in channel order; change
it on the channel's Settings page. The colour is the header band of every LINE card
about that channel and marks the channel everywhere on the web. The app's own frame
stays neutral (dark ink on cream), so colour always means "which channel".

## Platforms

See **[docs/platforms.md](docs/platforms.md)** for what each platform allows. In short:

- **YouTube**: automatic (resumable upload, a Short when vertical and ≤ 3 min). The Google
  OAuth app must be **In production**, or its tokens expire after 7 days.
- **TikTok**: until TikTok audits the app, uploads go to the TikTok app's **inbox as a
  draft** (`TIKTOK_MODE=inbox`). Someone finishes the post in TikTok. After the
  audit: `TIKTOK_MODE=direct`.
- **Instagram** (Business/Creator account linked to a Facebook Page) and **Facebook Page**:
  automatic while the Meta app is in Development mode, for team members with a role on the app.
  Both sign in with Facebook Login on the same Meta app (`META_APP_ID`, `META_APP_SECRET`):
  new Meta apps no longer offer Instagram Login. Optional Login for Business configuration
  IDs: `META_LOGIN_CONFIG_ID` (Facebook) and `INSTAGRAM_LOGIN_CONFIG_ID` (Instagram). The
  exact Meta dashboard steps are in [docs/platforms.md](docs/platforms.md#meta-app-setup-for-facebook-and-instagram).

**Tokens** are never in the Sheet or the repo. They live in one Secret Manager secret
(`<service>-tokens`), which only the bot's own service account can read and update.
Old versions are destroyed after each change. TikTok tokens are refreshed and saved
automatically. Instagram and Facebook keep a Page token, which does not expire.

**Big files**: video bytes are streamed from Drive straight to each platform, never
held in memory (TikTok gets 10 MB chunks). Cloud Run has 1 GiB of memory and a 60-minute
request limit, and uploads run inside an open request so the CPU stays on.

## Running unattended

- **Never twice.** Before anything goes to a platform, the Uploads row is marked
  `sending`. Once any byte, or any publish call, *may* have left the bot, the try is never
  repeated by itself and never called a plain failure: unless the platform itself said
  "this video failed", the row becomes `unconfirmed`, and the card and the video's page
  ask a person to look, then tap **It is there** or **Post again**. Right before each
  platform the run checks that it still holds the video and reads that platform's row
  again, so two runs (or a run and a person's tap) cannot both send it. **It is there**
  is refused while an upload is running. A platform that already has the video is
  skipped on every retry, and a video the platform accepted stays `posted` with its link
  even if writing that to the Sheet fails at first (the write is tried again; if the
  Sheet still refuses, the bot keeps the result in memory and writes it at its next
  hourly check, as long as that copy of the bot is still running. If it was stopped
  meanwhile, the row still says `sending`, so a person is asked to check: safe, and the
  link is in the log row and on the report card).
  **Post again** only re-sends the try the person checked (a double tap, or a newer try
  since, sends nothing more), and never a platform the bot is still sending right now.
  A video cut off part-way (the server restarted) is sorted out after 70 minutes from
  its upload rows: posted, posted on some platforms only, or not posted. A run writes
  its result over its own `sending` row, or, when nothing was sent (skipped, dry run),
  over the row as it read it just before: a person's **It is there** said meanwhile
  always stays. **It is there**, like **Post again**, only counts for the tries the
  person was shown (an older card's button asks them to look again). Every hourly check also moves a video
  marked "not posted" or "posted on some platforms only" up to what its upload rows now
  say (never down), with one log row saying why, so a late result or a tap at the same
  moment as a run is not lost. If a person said **It is there** before the run's own
  answer came back, their answer stays and the platform's link is still added to the row.
- **The Sheet is written cell by cell.** A change writes only the cells it changes, so
  formulas, numbers, dates and columns people added are never rewritten, and two writes
  to the same row at the same moment do not undo each other. Every change to a video is
  decided on its row as it is at that moment, not on a copy from a few seconds before.
- **A platform switched off keeps its videos "posted on some platforms only".** Retry then
  says there is nothing to send (no run, no push) and points to switching it back on or
  **Stop reminding**.
- **Passing failures are retried.** When a platform is busy or unreachable *and nothing
  was sent yet*, the bot waits (`UPLOAD_RETRY_WAIT` seconds, then three times longer)
  and tries again, up to `UPLOAD_RETRIES` more times. If it still fails, the report card
  says which platform failed and why in plain words, with a Retry button.
- **Sign-ins are watched.** Once a day each connected account is checked. A sign-in that
  stopped working, or ends within `EXPIRY_WARN_DAYS` days, shows on the Overview and in
  the daily summary, with what to do (connect it again).
- **Running out of videos.** A channel with `LOW_QUEUE_DAYS` days of videos left (or
  none) is flagged the same way.
- **Failed videos** are listed under "needs attention" for `FAILED_ALERT_DAYS` days
  (default 14), not for ever; **Stop reminding** on the video's page removes one sooner
  (it comes back if the video fails again).
- **One Drive scan at a time**, also across two running copies of the bot (a lock row in
  the Kv tab), and a Drive folder that already has a row is never added again. Should a
  folder ever have two rows, the one furthest along (posted beats queued) is the only one
  used. The Sheet cannot promise a perfect lock between two copies; this guard is strong,
  not perfect (a write slower than `CLAIM_PAUSE_MS` twice over can let both copies in;
  the Drive-ID check and the rule above are the back-ups).
- **One short daily summary** card: what was posted yesterday, what is planned today,
  and what needs attention. It costs no extra push on days with a review card. On a
  day without one it is pushed alone only when something *new* needs attention, or the
  same thing has been waiting for 3 days (`DAILY_SUMMARY=auto`; `always` and `off` exist).

## The activity log

Every meaningful event is one row in the Sheet's **Log** tab, and one structured line in
Cloud Logging: uploads and retries, approvals and other decisions, account connects and
sign-in problems, settings changes, scans that found something, alerts, errors. Each row
has the time, level (info / warning / error), channel, video, platform, who did it,
a short action word and a full sentence that can be read months later without the code.

Quiet hourly checks write nothing; one `daily_summary` row a day says how many ran. A
`startup` row is written once per new version, not on every cold start. Adding a row does
not read the whole tab. Rows older than `LOG_KEEP_DAYS` (default 365) move to the
**LogArchive** tab: one copy of the bot at a time, columns people added go along, and rows
are removed only if they are still exactly where they were when copied. Tokens, signed
links, app secrets and the group code are removed before anything is written or printed.
Read it on the web's Activity page, or in the Sheet.

## LINE push budget (free plan: 300 a month; a group push costs one per member)

| What | Pushes | With 3 people in the group |
| --- | --- | --- |
| 08:00 review card + daily summary (only when there's something to review) | 1 a day | 3 a day ≈ **90 / month** |
| Upload report (one card per upload hour) | 1 per upload hour | 3 a day ≈ **90 / month** |
| Daily summary on its own (only on a day with no review card, and only when something new needs attention or it has waited 3 days) | 0–1 a day | usually a few a month, at most 3 each |
| Taps, commands, questions, everything on the web | replies / none: free | 0 |

About **180 a month** when all channels post at the same hour. Each extra upload hour
in a day adds about 90 a month. `REPORT_MODE=failures` only pushes the report when
something failed (≈ 90 a month in total). `DAILY_SUMMARY=always` would add up to one push
per member on every day without a review card. The bot keeps its own count and LINE's,
and stops daily posts at 90% of the month (270), so it never goes over. Failure reports
may use the last 10%.

## Data (the Google Sheet)

The bot creates these tabs on first start. New columns are only ever **added at the
end**; existing columns and rows are never reordered or cleared.

- **Members**: line_user_id, name, role, first_seen, last_seen
- **Channels**: id (Drive folder id), name, platforms, time, active, youtube / tiktok / instagram /
  facebook (the connected account's *name*, never a token), updated, **color**
- **Videos**: one row per episode folder: Drive ids, channel, series, episode, title, caption,
  hashtags, ai, status, plan_date, plan_time, decided_by...
  Status is one of: `queued` → `proposed` → `approved` → `uploading` → `posted` / `partial` / `failed`;
  also `rejected` and `missing`.
- **Uploads**: one row per video × platform: status (`sending`, `posted`, `failed`,
  `unconfirmed`, `skipped`), url, remote id, privacy, error
- **Kv**: team group, push counter, notices, account health, dismissed reminders, the scan and archive locks
- **Log**: time, who, chat, action, detail, **level, channel, video, platform**
- **LogArchive**: the same columns; rows older than about a year

## Setup and update (Cloud Shell)

The bot is separate from the owner's other bots: its own folder `~/dekbiz`, its own `.env`,
its own Cloud Run service `dekbiz-bot`, service account, scheduler job, token secret, LINE
channel and Sheet. (The folder, repo and service keep their first names; only what people
see is named by `BOT_NAME`.) `setup.sh` refuses to run as `norse-bot` or `delta-edu-bot`.

```
git clone https://github.com/khunapat/dekbiz ~/dekbiz && cd ~/dekbiz && ./scripts/setup.sh
```

To update later: `cd ~/dekbiz && git pull && ./scripts/setup.sh`. Logs:
`gcloud run services logs read dekbiz-bot --region asia-southeast1 --limit 80`.

`./scripts/setup.sh --urls` prints the bot's fixed address (`https://<service>-<project number>.asia-southeast1.run.app`)
and every URL the platform apps ask for, even before the first deploy: privacy (`/privacy`),
terms (`/terms`), LINE webhook, LIFF endpoint (`/board`) and the OAuth redirects. So all apps can
be made first, their keys written into `~/dekbiz/.env` (with the Cloud Shell editor, never in a chat),
and then `NO_PROMPT=1 ./scripts/setup.sh` runs without asking anything.

`setup.sh` asks for missing values (secrets are typed hidden), enables the APIs, creates
the service account and token secret, and deploys. It also creates the hourly job
(`0 * * * *` Bangkok), sets the LINE webhook, asks LINE to validate every card, and
prints the redirect URLs for each platform app:
`https://<service>/oauth/youtube|tiktok|instagram|facebook`.

Settings added for running unattended (all optional, defaults shown in `.env.example`):
`BOT_NAME`, `LOW_QUEUE_DAYS`, `EXPIRY_WARN_DAYS`, `FAILED_ALERT_DAYS`, `UPLOAD_RETRIES`,
`UPLOAD_RETRY_WAIT`, `LOG_KEEP_DAYS`, `DAILY_SUMMARY`.

If the Sheet cannot be fully prepared on start (for example a tab whose grid is too narrow
and cannot be widened), the bot still starts and posts, writes one `setup_problem` row
saying which columns are missing, and tries again on every start.

## Development

- `npm test` runs every test offline: fake LINE, Drive, Sheet, AI and platforms.
- `npm run validate-cards` checks every card against LINE's Flex rules offline, and asks
  LINE itself when `LINE_CHANNEL_ACCESS_TOKEN` is set (as it is in Cloud Shell).
- `npm run preview` serves the web app with made-up channels on `http://localhost:8099/board`.
- `DRY_RUN=1` makes uploads pretend.

## Code map

- `src/brand.js`: the system's name and logo, from `BOT_NAME` and `public/logo.svg`
- `src/colors.js`: the channel palette and colour maths for cards
- `src/bot.js`: group handling, commands, buttons
- `src/actions.js`: every action a person can take (approve, retry, settings...); LINE buttons and the web both call it
- `src/scheduler.js`: hourly tick: Drive sync, 08:00 review + daily summary, uploads and reports, daily account check and log tidy
- `src/library.js`: channels and videos in the Sheet; plan, approve, reject, swap, time
- `src/drive.js`: Drive scan, `post.txt`, streaming
- `src/publisher.js`: one video → every platform, never twice, retries, results per platform
- `src/health.js`: failure reasons in plain words, account health, what needs attention, the daily summary
- `src/activity.js`: the activity log (Sheet rows + Cloud Logging lines, secrets removed, archive)
- `src/platforms/`: `youtube.js`, `tiktok.js`, `instagram.js`, `facebook.js`, `http.js` (timeouts, streaming upload)
- `src/tokens.js`: Secret Manager token store
- `src/routes.js`: previews (`/media/*`), connecting accounts (`/connect`, `/oauth`), `/privacy`, `/terms`
- `src/links.js`: signed expiring links and OAuth state
- `src/members.js`: team group and people
- `src/flex.js`: cards; `scripts/samples.mjs`: one of each; `scripts/flex-check.mjs`: LINE's card rules, offline
- `src/line.js`: replies, counted pushes (budget)
- `src/ai/`: Gemini / Claude with model fallback and timeouts; `ask.js` is the question prompt
- `src/board/` (sign-in and API), `board/index.html` (the whole web app in one file, no build step)
- `scripts/dev-preview.mjs`: the made-up-data preview
- `src/app.js`: HTTP routes (`/webhook`, `/health`, `/cron/tick`, `/jobs/publish`); `src/index.js` wires it up

## Next ideas

- TikTok audit, then direct posting; Instagram/Facebook AI-label field once confirmed
- More platforms: Threads, Pinterest (see docs/platforms.md)
- Per-platform captions in `post.txt` (e.g. `YouTube title:`), several episodes a day per channel by time slots
