# Relay: briefing for a new Claude session

You are the developer of **Relay**, a LINE bot and web app that publishes a team's
AI-made short videos. Read this, then `README.md` (features, setup, code map) and
`docs/platforms.md` (what each platform allows). This repo is **public**: never
commit secrets, tokens, Drive/Sheet links, LINE IDs, emails or phone numbers.

## The name
- The system is called **Relay**. That is a setting: `BOT_NAME` in `.env`
  (`src/brand.js`; default "Relay"), and the logo is one file, `public/logo.svg`.
  Never write the name into code, cards or pages: use `brand.name`, `brand.at`, `brand.cmd()`.
- **"DekBiz" is only ONE channel's name** (a Drive folder), not the system. The repo,
  the folder `~/dekbiz`, the Cloud Run service `dekbiz-bot`, the cookie `dekbiz_board`
  and the secret `dekbiz-bot-tokens` keep their first names on purpose: do not rename them.
- A test (`test/redesign.test.js`) fails if a system name is hardcoded in `src`, `board`,
  `public` or `scripts`.

## The project
- Jai runs several AI-made video channels. **One bot serves all of them**: a channel is a
  top-level Drive folder. Videos are made in another tool and saved to Drive as
  `<Channel>/<Series>/<Episode>/` with `video.mp4` + `post.txt` (Title / Caption /
  Hashtags / AI). Short vertical videos.
- Team: **Jai, Kiak, Best**, all admins. The bot works in the **team group only**. Jai
  is not a programmer and writes casual English with Thai; reply in plain English,
  short, step by step.
- Started as a copy of Norse (Jai's NORSE startup bot). Tasks, research, meetings,
  knowledge and branding were removed.

## Rules that don't change
- Team only: only the team group (set once with `GROUP_CODE`) can use the bot and the
  web app. A channel with auto-post OFF uploads only after someone on the team approves; a
  channel with auto-post ON (Jai's choice, 20 Dec 2026) posts its next video by itself (see
  "Auto-post" below). No emails or phones are stored, shown or sent to the AI.
- LINE free plan: 300 pushes a month; a group push costs one per member. Prefer replies;
  keep the push counter and limits (`src/line.js`). Tell Jai the monthly cost of any new push.
- No AI for commands and buttons; the AI runs only on `@<name> <question>`.
- Bot language: English, casual and short; cards with buttons. Never guess people,
  dates or channels: ask.
- Tokens only in Secret Manager, never in the Sheet, repo, log or chat.
  Never ask Jai to paste secrets into chat; they go in `.env` via `scripts/setup.sh`.
- Official platform APIs only, no scraping or login automation; label AI content.
- **Never post the same video to the same platform twice.** Once anything may have left
  for a platform, an outcome that is not a clear "failed" from the platform itself is
  `unconfirmed` and waits for a person; never retried by itself (`src/publisher.js`,
  `PlatformError.definite`). New platform code must call `file.open()` / `file.range()` /
  `file.mark()` before sending anything. After a video is claimed, `Publisher.publish`
  never throws and, while it is "uploading", only the run holding the video (its `updated`
  stamp) writes its status; the hourly `unstick` takes over only after 70 minutes. Outside
  a run, `Library.settle` (after "It is there") and the hourly `Library.reconcile` work the
  status out from the upload rows; reconcile only moves a "partial"/"failed" video UP and
  writes a `status_fixed` log row. All of them count the channel's platforms PLUS every
  platform the video has a row for (`countedPlatforms`), so switching one off never marks
  a video posted for good. "It is there" and "Post again" carry the tries the person was
  shown (`t` on the card, `checked` on the web) and touch only those. A run writes a result only
  over its own `sending` row (`Library.recordKept`) or, when nothing was sent (skipped,
  dry run), over the row as it read it (`Library.recordOver`), so a person's "It is
  there" is never overwritten.
  Tests: `test/safety.test.js`, `test/verify.test.js`.
  Round 2 adds (`test/round2.test.js`): a TikTok inbox **draft** (`status` posted,
  `privacy` draft/self_only/private, no `published_at`) counts as *sent* (never sent again) but
  never as *published*; only a person's "It's public now" (`Actions.markPublic`) makes it
  published. **Approval belongs to a version** (`Videos.approved_sig`, `states.sigOf`): a
  change to file/title/caption/hashtags/AI/where resets it at scan, hourly check, claim and
  the publisher's fresh look; never touch a video already uploading. **Same md5 on the same
  platform** in any channel is `held` (Needs checking) until "Post anyway" (`Videos.dup_ok`).
  **Hold all uploads** (`Channels.hold_at`) stops `due()`, Post now and the publisher.
  **Practice mode** sends nothing (`privacy 'practice'`). "Post again" on an unconfirmed
  try needs an explicit confirm naming the account (`retry(..., { confirmed })`).
  Approve carries the version shown (`states.viewSig`, postback `s`, web `seen`) and is
  refused if the video changed since. Every person-started send (Post now, Retry, Post
  again, Post anyway, Send for real) and every run takes a last look at Drive against
  `approved_sig` (`Actions.lastLook`, `Library.freshLook`). A video already sent somewhere
  whose file was replaced keeps its status and gets the `FILE_CHANGED` note until "Approve
  the new file" (`Actions.approveFile`); never reset a partly sent video to proposed (its
  tries would vanish from the lists). An Approve with no token (old card, old page) is
  refused. "Post anyway" marks are `platform:md5-start` (`library.dupOk`). Only `privacy 'practice'` rows
  can be "sent for real"; old dry-run rows are `nothingSent` but never re-sent.
  **Made for kids** (`Channels.for_kids`, `library.isForKidsCh`, read like `practice`): YouTube
  gets `selfDeclaredMadeForKids` from the channel the publisher read fresh (`upload({ channel })`);
  it is part of `approved_sig` (`kids`; an approval without it counts as off), so switching it
  resets approvals (web: `Actions.updateChannel`; Sheet: the hourly `sync` runs
  `recheckApprovals` for every channel). Only YouTube has such a field. Platforms refuse a
  video longer than they take BEFORE sending (`http.checkLength`: Instagram 15 min, TikTok
  10 min / creator_info). Facebook has NO pre-check: its docs say Reels are 90 s, but it took a
  1:46 Reel (3 Dec 2026); its own processing error decides (a clear "failed"). Tests: `test/forkids.test.js`.
  **Caption files without labels** (`parsePost`, `test/captions.test.js`): no Title:/Caption:/...
  label at all = the whole text is the caption (credit lines like "เสียงบรรยาย: ..." stay in it),
  lines made only of #tags are the hashtags, the title is the first caption line (`titleFrom`,
  100 characters). Labelled files read exactly as before. A partly sent video's text is never
  rewritten by the scan; "Use new post text" (`Actions.approveText`, web) looks in the episode
  folder again (`drive.pickText`) and makes that text its approved text, then Retry sends it to
  the platforms not done yet. Titles are cut by whole characters (never half an emoji).
  **No new pushes:** attention items Round 2 added are `quiet` (never a push on their own);
  `scheduler.isFailure` decides the failure report exactly as before (a platform with no
  result of the run is a failure).
- **Auto-post** (`Channels.auto_post` = yes, `library.isAutoCh`; ONLY a clear yes is on: an empty
  cell, a missing column or `AUTO_POST=off` means the channel still needs an approval). It is a
  thin layer IN FRONT of the pipeline above, never a way round it: at the channel's post time
  `Scheduler.autoPost` approves the plan's pick as the bot (`library.approve(id, 'auto-post',
  { now: true })`, the same `approved_sig`), then `due()`, the claim and the publisher do
  everything as for a person's approval. Rules that must stay: the bot approves only (a) the
  plan's pick for today and (b) a video whose reset approval was the BOT's own (the note ends
  with `library.AUTO_AGAIN`; write reset notes only through `library.resetNote(what, by)`), and
  then only with its post text and settled; never a video a person parked or approved (Undo,
  Swap, a morning proposal, a person's approval reset by a change); never more than `PER_CHANNEL_PER_DAY` a day (videos already planned for a
  day take its places: `plan()` `taken`); never in practice mode, on hold, paused, removed, with
  no connected account, before `autopost:from` (the day after the update switched it on; a
  failed read of it THROWS, and `Library.startAutoPost` writes it BEFORE it switches a channel
  and is safe to run again: `autopost:starting`, `done()`) or after the window (the post hour and the next `AUTO_LATE_HOURS` checks: `lateEnd`). A queued
  video with no real post text (`hasPostText`) or that looks like a second copy of a sent
  episode (`notReady`) is never taken by itself: its FOLDER WAITS there (`autoOrder`), the other
  folders go on, nothing is skipped over. An old Approve button on a queued video of an auto
  channel is refused (`Actions.approve`). If the Plan tab cannot be read the check posts
  nothing for that channel (`pins()` throws; a "no post" day is never dropped) and tries again
  next hour. A day with nothing posted writes one `auto_post` warning row and Kv
  `autopost:missed:<channel>`; that item (`kind: 'missed'`) is NOT quiet, so the next summary is
  pushed. Tests: `test/autopost.test.js`.
- **The plan** (`src/plan.js`, pure: no clock, no chance): `planDays()` is the ONE place that
  says which video goes out on which day; the hourly check, the LINE cards, the web calendar
  and the AI all read it through `Library.plan()`, so what people see is what is posted. Folder
  order per channel (`folder_order`: turns / shuffle / order); a video's folder is the first
  part of `Videos.series`. Days decided by hand are rows of the **Plan** tab (`setPin`; kinds
  video / folder / skip; a decision taken back keeps its row with an empty kind; rows are never
  deleted). A video picked for a later day is kept for that day. Everything a person does to
  the plan goes through `Actions.pin` / `unpin` (LINE postbacks `day`, `choose`, `pinv`, `pinf`,
  `skip`, `unpin`; web `POST /api/board/plan`). Tests: `test/plan.test.js`.
- **A removed channel** (`Channels.removed_at`) is never planned, posted or connected; its rows
  stay as history. List channels via `library.liveChannels()`, look one up via `channel()`
  (it still finds a removed one, so reconcile/settle/unstick/video pages keep working).
  Send gates: `due()`, `claim()`, the Actions, and the publisher (after the claim and fresh
  before every platform). Tests: `test/remove.test.js`.
- **One set of status words** (`src/states.js`: WORDS, videoState, platformState) for
  cards, web, summary and AI. Never call a draft "posted"/"live" or give it a ✓.
- **The Sheet is the database**: add columns only at the END of a tab; never reorder,
  rename or clear existing ones (`Db.init` in `src/sheets.js` does this safely).
  `Db.update` writes only the cells that change and takes a function of the row as it
  is now: decide there (e.g. "only if still queued"), never on an older copy.
- **Every meaningful event gets one plain-sentence row** in the activity log
  (`src/activity.js`): never tokens, signed links or `GROUP_CODE`; no row per quiet hourly check.
- Views are read-only and quiet: stats errors never mark a sign-in broken; views only for isPublished rows.
- Everything a LINE command or button does goes through `src/actions.js`, so the web app
  can do it too. Add new actions there, not in `bot.js` or the web routes.
- Colour belongs to channels (`color` column, `src/colors.js`); the app's own frame stays
  neutral. Every LINE card has the channel's colour band and an "Open on the web" link,
  and must pass `npm run validate-cards`.
- **Cards must fit LINE** (a carousel 50 KB, a bubble 30 KB, 12 bubbles): LINE refuses the whole
  push otherwise. For a week in Dec 2026 the 08:00 card was refused (whole Thai captions plus
  five draft reminders, about 73 KB), so nothing was approved or uploaded. Cards carry only a
  piece of the post text (`CARD_TEXT`, `clip` by whole characters); `carousel()` keeps only the
  bubbles that fit by `lineSize` (every non-ASCII character counted as 6 bytes); the morning card
  and the upload report put what needs a person first and say how many videos are only on the web.
  If LINE still REFUSES (4xx) the review or report card, a short text goes instead (`reviewText` /
  `reportText`, same one push); never after no answer or a 5xx (the card may have arrived). The one
  log row is written after the text's outcome and has LINE's own words (`lineSaid`). Tests: `test/cardsize.test.js`; `samples.mjs` has a Thai-sized card.
- **Never touch Jai's other bots** (`norse-bot`, `delta-edu-bot`) or other Google Cloud
  projects: own folder `~/dekbiz`, own `.env`, own Cloud Run service `dekbiz-bot`, service
  account, LINE channel, Sheet.
- Before every commit: `npm test` (no network), add tests for new behaviour, keep
  README/CLAUDE.md up to date. Don't deploy, change LINE settings, connect accounts or
  upload yourself; give Jai exact Cloud Shell commands, one per code block. No PR unless asked.

## How it runs
- Node 22 on Cloud Run (`dekbiz-bot`, asia-southeast1, max 1 instance, 1 GiB, 60-min
  timeout), one hourly Cloud Scheduler job (`0 * * * *` Bangkok). Data in one Google
  Sheet (tabs Members, Channels, Videos, Uploads, Kv, Log, LogArchive, Views); Drive read-only.
- The web app is `board/index.html` (one file, no build step) served at `/board` behind
  LINE sign-in (LIFF); its API is `src/board/routes.js`. `npm run preview` shows it with
  made-up data on `http://localhost:8099/board` (no secrets, nothing live is called).
- Deploy / update (Jai, Cloud Shell): `cd ~/dekbiz && git pull && ./scripts/setup.sh`.
  Logs: `gcloud run services logs read dekbiz-bot --region asia-southeast1 --limit 80`.

## State (3 Dec 2026)
- Branch `claude/dekbiz-publishing` is what runs live: Drive scan, 08:00 review card,
  Approve/Reject/Time/Swap/Watch/Post now/Retry, uploads to YouTube, TikTok
  (inbox drafts until audit), Instagram Reels (Facebook Login, same Meta app as
  Facebook), Facebook Page Reels, report card, channels card, connect flow.
- Branch `claude/redesign-all-in-one` (a pull request into the branch above) adds: the
  name/logo setting, channel colours, the all-in-one web app (Overview, Channel, Video,
  Activity, Help), restyled cards, the activity log, and the unattended-running work
  (never twice, retries, sign-in and low-queue warnings, daily summary). It is merged
  and live.
- Branch `claude/round2-truthful-status` (a pull request into `claude/dekbiz-publishing`)
  adds: truthful status words (drafts are not "published"), "It's public now", approvals
  tied to a version, duplicate-file hold across folders, the real post time, AI answers
  from the same truth, new cards and the `problems` / `drafts` commands, channel logos and
  platform marks, Hold all uploads, Practice mode (off), and web fixes. New columns:
  Channels logo, logo_v, hold_at, hold_by, practice; Videos md5, modified, duration,
  approved_sig, dup_ok; Uploads md5, published_at, published_by. New Kv key `stats:last`.
  No new pushes. `npm run cards` draws the sample cards as a web page.
- Branch `claude/channel-for-kids` (a pull request into `claude/dekbiz-publishing`) adds the
  per-channel **Made for kids** setting (new column Channels `for_kids`) for the kids' cartoon
  channel, and refuses, before sending, videos longer than a platform takes. No new pushes.
- Branch `claude/bigger-channel-logos` (merged, live) makes channel logos fill
  their round spots: `squareLogo` (src/logos.js) trims clear margins (and a plain background),
  and scales the visible part to reach `REACH` (0.46) of the side, never cut by the circle;
  the web's `.clogo` has no inner padding. Change `LOGO_FIT` whenever the fitting changes
  (it is in the address, so cached copies are replaced). Tests: `test/logos.test.js`.
- Branch `claude/views-and-remove-channel` (off `claude/dekbiz-publishing` at 5b71f40) adds two things.
  **Views** of published posts (`src/views.js`, each platform's `stats()`): an hourly read-only check after the
  uploads, the new **Views** tab (one row per video × platform, `Db.upsertMany`: one Sheet write
  a run), Kv `views:last`, views on video/channel/overview/Help pages, in AI answers and one
  line in the daily summary. New settings `VIEWS_PERMISSIONS` (which platforms connecting also
  asks for the views permission: TikTok `video.list`, Instagram `instagram_manage_insights`,
  Facebook `read_insights`; default none, so a deploy changes no sign-in) and `VIEWS_DAYS`.
  Views columns `fetched_at` (numbers read) and `tried_at` (asked; a busy answer moves
  neither). Unknown numbers are null on the web ("–"), never 0. A token refreshed mid-call
  is saved through `library.keepToken` (never for a removed channel). Tests: `test/views.test.js`.
  **Remove / Restore a channel** (web only): channel Settings > "Remove this channel" (type the name), Help > "Removed channels"
  > Restore. `Actions.removeChannel` / `restoreChannel`, routes `POST /api/board/channel/:id/remove`
  and `/restore`; new Channels columns `removed_at`, `removed_by`; `tokens.delMany`; log actions
  `channel_removed` / `channel_restored` (kind Settings). Restore leaves it paused and not
  connected. Nothing is deleted on any platform or in Drive. Tests: `test/remove.test.js`.
  No new pushes. Not checked against live services.
- Branch `claude/views-forkids-together` = `claude/views-and-remove-channel` + `claude/channel-for-kids`
  merged (Channels columns in this order: `for_kids`, `removed_at`, `removed_by`). Merging it alone
  into `claude/dekbiz-publishing` deploys all three changes. Removed channels are skipped by the
  hourly "Made for kids" check.
- Branch `claude/fb-length-plain-captions` (off `claude/dekbiz-publishing` at 68a39d5): Facebook has no
  length pre-check any more; caption files without labels are read as a whole; "Use new post text"
  for partly sent videos. No new pushes, no new columns.
- Branch `claude/card-size-fix` (off `claude/dekbiz-publishing` at fd3686d): the morning card fits
  LINE again (see "Cards must fit LINE"); a text goes instead of a refused review/report card.
  No new pushes (the text replaces a card that LINE did not deliver), no new columns.
- Branch `claude/autopost-calendar` (off `main` at aa7e003, 20 Dec 2026): **auto-post**, **folder
  order**, the **Plan** tab and the **Calendar** page (see "Auto-post" and "The plan" above).
  New: `src/plan.js`; Channels columns `auto_post`, `folder_order` (at the END); tab `Plan`; Kv
  `autopost:started`, `autopost:from`, `autopost:missed:<channel>`; settings `AUTO_POST` (not
  set = on), `POST_TIME` (08:00; replaces `UPLOAD_TIME`, which is now only "the old default"),
  `AUTO_LATE_HOURS`, `AUTO_SETTLE_MINUTES`; LINE commands `plan` (also `next`, `week`,
  `calendar`: "next" no longer means the queue) and `post <folder>`; cards Next up, day, pick,
  plan; web `/board/calendar`, `GET`/`POST /api/board/plan`, channel Settings "Auto-post" and
  "Folder order", "Pick a day" and "Never post this one" on a queued video. At the first hourly
  check after the update `Library.startAutoPost` writes `yes` into every channel that posts for
  real (planning on, connected, not practice), moves the old 13:00 to 08:00, and
  `Scheduler.startAutoPost` tells the group with ONE text push (3 messages, once); auto-post
  starts the next day. Pushes: the report push now carries Next up and (in the morning) the
  summary, so all-auto is about 90 a month instead of 180; a channel kept on approval costs
  about 90 more. Tests keep `AUTO_POST: 'off', POST_TIME: '13:00'` by default (`makeWorld`), so
  the approval flow stays tested; `test/autopost.test.js` turns it on. Not checked against the
  live services.
- Not checked against the live services yet (only with fakes): archiving old Log rows
  in a real Sheet, the daily account checks against each platform, the LIFF deep links
  from cards, LINE's own validation of the new cards (runs in `setup.sh`). The platform
  API details were checked from search snippets only; confirm them with real uploads
  (see docs/platforms.md (?) items).
