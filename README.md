# Relay: a LINE bot and web app that publishes a team's videos

Relay lives in the team's LINE group and on one web app. Every day, at each channel's
post time (08:00 unless changed), it posts the channel's next video from Google Drive to
the channel's platforms: **YouTube, TikTok, Instagram and Facebook**. Then it reports
back with links, or with what failed and why, and says what comes next. Nobody has to
approve anything (**auto-post**); a channel can be switched back to "ask for an approval
each morning" at any time.

One bot serves **many channels**. A channel is one top-level folder in Drive (for
example "DekBiz" or "Night Tales"), with its own accounts, post time and colour.

"Relay" is only a setting (`BOT_NAME` in `.env`), and the logo is one file
(`public/logo.svg`). Change either and every card and page follows. In this file
`@Relay` means `@<BOT_NAME>`.

Videos are made elsewhere (AI tools) and saved to Drive. Relay never makes videos. On a
channel with auto-post off it never uploads anything without an Approve.

## Auto-post, folder order and the calendar

- **Auto-post** (per channel; Channels column `auto_post` = `yes`): at the channel's post
  time the bot approves the day's video itself (in the log: "auto-post") and it goes out
  through the same pipeline as a video a person approved: never twice, hold, the last look
  at Drive, the duplicate-file hold, all as before. One push per hour that uploaded
  something: the **report card**, a **Next up** card (what each channel posts next, with
  a Change button) and, in the morning, the daily summary, all in the same push.
- **Folder order** (per channel; `folder_order`): a channel's videos sit in folders inside
  its Drive folder (three kinds of content = three folders). `turns` (the default): the
  folders take turns, A, B, C, A, B, C. `shuffle`: a different folder each day, as if by
  chance. `order`: finish the first folder, then the next (how it was before). Inside a
  folder the episodes always go in order.
- **The calendar** (web: Calendar; LINE: `@Relay plan`): what every channel posts on each
  day. Tap a day to pick **a certain video**, **the next video of a folder**, or **no post
  this day**; "Back to automatic" takes the decision back. A video picked for a later day
  is kept for that day (its folder goes on with the next episode meanwhile). Decisions are
  rows of the **Plan** tab. `@Relay post Story B` = the next post comes from that folder.
- **What auto-post will not post by itself**: a video with **no post text** (no `post.txt`
  with a caption, hashtags or a title of its own), and an episode that looks like a second
  copy of one already sent (same folder and episode name). Its **folder waits** there (the
  other folders go on) and the web says so; nothing is skipped over. "Never post this one"
  (Reject) on a queued video stops it for good; Undo brings it back.
- **A day with nothing posted is said out loud**: when a channel's post window ends with
  nothing sent and nobody chose that, one log row says why, and the next daily summary is
  pushed because of it ("DekBiz posted nothing yesterday: ...").
- **Late**: if the bot could not post at the post hour, it tries at the next
  `AUTO_LATE_HOURS` (2) hourly checks; later than that the day is left out. A video that
  came into Drive fewer than `AUTO_SETTLE_MINUTES` (30) ago waits one check.
- **Not in practice mode**: a channel in practice mode is not auto-posted (it would use up
  the queue without sending anything). **TikTok** still only gets a draft in the app's
  inbox until TikTok audits the app: someone has to publish it there.
- **Switching it on and off**: channel Settings > Auto-post on the web (an empty cell
  means "needs approval"). `AUTO_POST=off` in `.env` switches it off for every channel.
  The update that brought auto-post switched it on once for every channel that was
  posting for real (planning on, an account connected, not in practice mode), moved the
  old default 13:00 to 08:00, told the group with one message, and started the next day.

## How a day goes (a channel that still needs an approval)

1. **Every hour**: Relay re-reads the Drive folder and finds new episodes (no pushes).
2. **08:00** (`REVIEW_HOUR`): each active channel gets its next episode (`PER_CHANNEL_PER_DAY`,
   default 1). One card per video goes to the group, with the channel's colour band, a
   preview image, title, caption, hashtags, platforms and time (if the Sheet could not be
   reached at 08:00, the 09:00 or 10:00 check makes it instead; never twice a day). Buttons:
   - **Approve**: anyone in the group can approve; one tap is enough. If the planned
     time has already passed, the reply says when it really goes out ("Today 09:00,
     because 01:00 had passed"). An approval is for *this version*: if the video file,
     title, caption, hashtags, AI label or the channel's platforms/accounts change before
     the upload starts, the video goes back to **Waiting for approval** (one log row says
     what changed). Nothing is posted on an old approval.
   - **Reject**: it won't be posted (Undo is possible).
   - **Change time**: date and time picker. Times are rounded up to the hour,
     because Relay posts on the hour.
   - **Swap**: pick another waiting episode of the same channel.
   - **Watch**: opens the video's page in the web app.
   A short **daily summary** card rides along in the same push (see "Running unattended").
3. **13:00** (`UPLOAD_TIME`, or the channel's own time): approved videos are uploaded.
   Each platform is tried on its own. One card reports each platform in plain words,
   with **Open** links and **Retry** (it re-sends only the failed platforms). A TikTok
   upload that lands in the TikTok inbox is **Draft delivered · finish in TikTok**: never
   green, never counted as published, and it stays under "needs attention" until someone
   publishes it in TikTok and taps **It's public now** (in LINE or on the web, optionally
   with the public link; who and when are written down).
4. **Not approved by the next morning**: the video goes back to the queue and is
   proposed again. Nothing posts without approval.
5. **Post now** on an approved video uploads it right away.

## In the group (type `@Relay …`; normal chat is ignored)

| Type | What happens (no AI) |
| --- | --- |
| `@Relay use this group <code>` | Once: makes this the team group. The code is `GROUP_CODE`, shown at the end of `setup.sh`. Other groups are ignored. |
| `@Relay today` | Today's card again (free reply): what needs the team first, then today's videos with one line per platform, then channels running low; then the **Next up** card (what each auto-post channel posts next). |
| `@Relay plan` (or `next`, `week`, `calendar`) | The next 7 days of every channel, one card per channel. Tap a day to open it: **Pick another** (a folder or a video), **No post this day**, **Back to automatic**, **Never post this**. The 📅 button opens any other day. |
| `@Relay post <folder>` | The channel's next post comes from that folder ("post Story B"). An unclear name shows the choices as buttons; nothing is guessed. |
| `@Relay problems` | Everything that needs a person: drafts to finish, tries to check, failures, holds, sign-ins, low queues. |
| `@Relay drafts` | Every draft still to be published by hand, with an "It's public now" button each. |
| `@Relay queue` | What's waiting in Drive per channel (per folder when a channel has several), what's planned and what the plan posts next. An empty channel gets an **Open in Drive** button and the folder layout. |
| `@Relay channels` | One summary card per channel (platforms, accounts, post time, hold/paused) with **Manage on the web**. Settings are changed on the web. |
| `@Relay connect` | Signed links (30 min) to connect each channel's accounts. They open in the phone's browser. |
| `@Relay scan` | Re-read Drive now. |
| `@Relay status` | LINE pushes used this month (and what stops at 90%), AI, the last Drive check, hourly run and AI answer. |
| `@Relay board` | Link to the web app. |
| `@Relay help` | The list above ("Tap a command below"). |
| `@Relay <question>` | Short AI answer (Gemini). Team facts come only from the Sheet, in the same status words as the cards, with the real start and finish times; a draft is never called live, and the AI says when something is not confirmed. General advice is labelled. |

1:1 chats and other groups only get "I work in the team group". Everyone in the
team group is on the team (all admins). Relay remembers people by LINE user id and
display name only: no emails and no phone numbers.

Every card has the channel's **colour band** with its name, a clear title, the status in
plain words and an **Open on the web** link.

## Going back to approvals

Fastest, for every channel: add `AUTO_POST=off` to `~/dekbiz/.env` and run
`./scripts/setup.sh` again. For one channel: its Settings on the web > Auto-post off.
Post times stay where they are (08:00 after the update): change them per channel in
Settings > Post time. Days picked on the calendar stay in the Plan tab and apply again
when auto-post is switched back on.

## The web app (`/board`)

Everything a LINE command or button can do can also be done here (except the one-time
`use this group <code>`, which must be typed in the group). One layout on every page: a
sidebar (a strip on top on phones) with the channels in their colours, search, and a
light/dark switch.

- **Overview**: every channel as a card in its colour (with its logo): connected
  accounts and their health, next post time, videos waiting, **days of content left**
  (warning at 3, stronger at 1), what was published / delivered as a draft / needs
  checking, and anything that needs attention. A channel on hold is shown in a loud
  banner. A **LINE messages** card shows this month's pushes: used, expected by month end,
  and left.
- **Channel**: the queue, past posts (with thumbnails), and settings: a "Connected to
  real accounts: posts are public" notice, platforms (folded on phones), post time,
  colour, **Pause new planning**, **Hold all uploads** (nothing at all is sent for the
  channel until released, shown loudly everywhere), **Practice mode** (built, off by
  default: runs everything but sends nothing), **Made for kids (YouTube)** (off by default),
  connect / reconnect / disconnect accounts, and at the end a red **Remove this channel**
  card (see "Removing a channel" below).
- **Video**: the player, "Video N of M", its length, the real post time, the post text
  (a **Post text ↓** jump on phones), each platform's status in the shared words, what is
  exactly left to do, and the actions (approve, reject, undo, change time, swap, post now,
  retry, "it is there", "post again" (asks first, naming the account and the episode),
  "It's public now", "Post anyway" for a held duplicate), with back / previous / next.
- **Activity**: the log with live search and a match count, filtered by channel, kind,
  level or date, "From/To" dates in Bangkok time, older id-only rows shown by title (the
  ids under **Details**), and **Copy as text** (exactly the rows shown).
- **Help**: the commands, what each status word means, how a day goes, and the bot's own
  status with the time of the last Drive check, hourly run, AI answer and views check. When a channel was
  removed, a **Removed channels** card lists it (who removed it and when) with **Restore**.
- **Views** (published posts only, see [Views](#views)): on each video, the channel page
  (last 7 / 30 days and a Views tab) and the Overview ("Views this week", Top videos).

Sign-in is LINE's own (a LIFF app); only people in the team group get in, and every
page and API call checks it. Old links keep working: `/board` opens the Overview, and a
signed `/media/watch/<id>` link (the Watch button on older cards) opens that video's
page in a view-only mode without sign-in, just like before.

Setup: a **LINE Login channel in the same provider** as the bot, with a LIFF app whose
endpoint is `https://<service>/board`; put `LINE_LOGIN_CHANNEL_ID` and `LIFF_ID` in
`.env` and re-run `setup.sh`.

To look at the web app on your own computer with made-up data (no secrets, nothing
live is called): `npm run preview`, then open `http://localhost:8099/board`.

## Removing a channel (and bringing it back)

On the web, open the channel, **Settings**, and at the end **Remove this channel** >
**Remove channel…**. Type the channel's name exactly (the button stays off until it
matches). It is refused while one of its videos is uploading.

What happens: nothing more is planned or posted for the channel (also not Post now, Retry
or a run that had already started: it skips every platform and sends nothing), its saved
sign-ins are deleted (one write to the token secret), its account names and sign-in health
are cleared, its planned videos go back to the queue (note "Channel removed"), and it is
hidden from the Overview, the LINE cards and commands, the daily summary, the problems list
and the AI. Its Drive folder is ignored by the hourly scan (no new videos, nothing marked
missing) and is never added again as a new channel. One `channel_removed` row in the log.

What does NOT happen: nothing is deleted on YouTube, TikTok, Instagram, Facebook or in
Drive; its videos, upload rows and log rows stay. Its old video pages still open (marked
"This channel was removed: nothing is posted"), and "It is there" / "It's public now" still
work on them, so the record stays right. The Activity filter still lists its name.

To restore: **Help** > **Removed channels** > **Restore** (tap twice). It comes back
**paused and with no accounts connected**: connect its accounts and press **Start planning
again** in its Settings. One `channel_restored` row in the log. (In the Sheet, emptying its
`removed_at` cell does the same, without the log row and without clearing old sign-ins.)

## Drive layout

```
Videos/                      ← DRIVE_FOLDER_ID (share as Viewer with the bot's service account)
  Night Tales/               ← a channel (folder name = channel name)
    logo.png                 ← optional channel logo (or logo.jpg), right at the top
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

A file **without any of these labels** (for example `caption_th.txt` with plain caption
lines, a credit line and a last line of hashtags) is read as a whole: all of it is the
caption (credit lines stay in it, as CC-BY needs), lines made only of `#tags` become the
hashtags, and the title is the first caption line (at most 100 characters). Any file whose
name has post, caption, info or text in it is used (`.txt` or a Google Doc).

`AI: yes` is the default (the videos are AI-made). YouTube gets
`containsSyntheticMedia`, TikTok gets `is_aigc` (direct mode), and Instagram and
Facebook get the optional caption line `AI_CAPTION_NOTE`. Episodes are posted in
natural order (Episode 2 before Episode 10). Text edited in Drive is re-read until
the video is posted.

A new top-level folder becomes a new channel, with no platforms yet and the next free
colour. Pick the platforms with `@Relay channels` or on the channel's page on the web,
then connect the accounts (`@Relay connect`, or the channel's Settings on the web).

## Channel logos and platform marks

A `logo.png` or `logo.jpg` at the top of a channel's Drive folder becomes the channel's
logo on cards and on the web. The bot serves it as a 256×256 PNG at a stable
address (`/assets/logos/<key>.png?v=<version>`, the key is a hash: the Drive folder id is
not shown), cached, and shown on a white circle so it reads in dark mode. The picture is
fitted for the round spots: clear margins are trimmed, a plain one-colour background is
kept as the fill, and the visible part is centred and scaled to reach about 92% of the
circle, so the round crop never cuts it. A busy full picture (a photo, a gradient) is
fitted whole, corners inside the circle. Best results: a logo on a clear (transparent)
or plain background. No logo, or a picture that
cannot be read, shows the channel's first letter instead; a broken logo never stops a scan
or an upload. Platform marks (YouTube, TikTok, Instagram, Facebook) sit next to the
platform's name; they come from Simple Icons (CC0), see `public/platforms/SOURCE.md`.

## Status words

One set of words everywhere (cards, web, daily summary, AI answers; `src/states.js`):
**Waiting for approval**, **Scheduled**, **Uploading**, **Draft delivered · finish in
<app>** (sent to the app's inbox, not public yet), **Published**, **Needs checking** (not
known whether it arrived, or held because the same file was posted before), **Failed**,
**Skipped**. A draft counts as *sent* (it is never sent twice) but not as *published*.

## Channel colours

Each channel has a colour (the `color` column of the Channels tab, a hex code such as
`#0F766E`). New channels get the next one from a fixed palette, in channel order; change
it on the channel's Settings page. The colour is the header band of every LINE card
about that channel and marks the channel everywhere on the web. The app's own frame
stays neutral (dark ink on cream), so colour always means "which channel".

## Platforms

See **[docs/platforms.md](docs/platforms.md)** for what each platform allows. In short:

- **YouTube**: automatic (resumable upload, a Short when vertical and ≤ 3 min; a longer
  video is a normal one and its link is `youtube.com/watch`). The Google OAuth app must be
  **In production**, or its tokens expire after 7 days.
- **Made for kids** (per channel, off unless turned on): a channel for children (for example
  a fairy-tale cartoon channel) must be set to "Made for kids". YouTube is then told
  `selfDeclaredMadeForKids: true` on every upload, and turns off comments and personalised
  ads on those videos (YouTube rules and US law, COPPA). Turn it on in the channel's
  Settings on the web, or type `yes` in the channel's `for_kids` cell in the Channels tab.
  Only "yes", "true", "on" or "1" turn it on; anything else that is not clearly off (for
  example "y") counts as OFF, and the channel's Settings say so. It is part of what an
  approval covers: switching it (on the web, or in the Sheet, noticed at the next hourly
  check) sends that channel's approved videos back for a new OK; a video already uploading
  is left alone. TikTok, Instagram and Facebook have no such field in their APIs (checked
  3 Dec 2026), so nothing is sent to them for it. The activity log gets one row per switch:
  who switched it on the web, or "changed in the Sheet" at the next hourly check for a hand
  edit. A video's page shows "YouTube: made for kids" next to Approve. After the first
  upload of a kids channel, check in YouTube Studio that the video shows "Made for kids"
  (one YouTube help page still says to use Studio for this; the API documents the field).
- **Video length**: a video longer than a platform takes is refused before anything is
  sent, with a plain reason (a clear "failed", Retry-safe): Instagram Reels 15 minutes,
  TikTok 10 minutes or the account's own lower limit (direct mode). Facebook is not
  checked before sending: its documents say Page Reels are up to 90 seconds, but it took a
  1:46 Reel from the bot, so Facebook's own answer decides (if it refuses, the try is a
  clear "failed"). YouTube has no limit that matters here. The length comes from Drive; a video
  whose length Drive does not give is sent as before.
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

## Views

How many people watched what the bot published, read-only and quiet (`src/views.js`).

- **When**: once an hour, right after the uploads. A post of the last 3 days is read again
  after an hour, an older one after 6 hours; posts older than `VIEWS_DAYS` (60) are left
  alone. A run stops after about 90 seconds; what is left waits for the next hour.
- **What**: views, likes, comments and shares (when the platform gives them) of every
  **published** post only. A TikTok inbox draft, a private post, practice mode and a dry
  run have no views and are never read or shown (`states.isPublished`).
- **Where it shows**: on each video (per platform, with the total), on the channel page
  (views of the last 7 and 30 days, and a **Views** tab), on the Overview ("Views this
  week" per channel and **Top videos (30 days)**), on the Help page (last check and any
  problem), in `@<name>` answers, and one line in the daily summary when there is
  something ("Views gained in the last 7 days").
- **Quiet**: no LINE push, no activity-log row, nothing in "needs attention". A missing
  permission or a broken sign-in only becomes a short note on the numbers and on the Help
  page ("Views for TikTok are not switched on yet", or "Views need a reconnect" once it is
  switched on); it never marks a sign-in broken. A number not known yet shows as "–", never 0.
- **Permissions**: YouTube needs nothing new: its views work as soon as this is deployed.
  TikTok (`video.list`), Instagram (`instagram_manage_insights`) and Facebook
  (`read_insights`) need one more permission in each platform app; see
  [docs/platforms.md](docs/platforms.md#views-read-only-numbers). Connecting asks for it
  only for the platforms listed in `VIEWS_PERMISSIONS` (default: none), e.g.
  `VIEWS_PERMISSIONS=tiktok`; then reconnect that account. Instagram and Facebook likes and
  comments show without it.
- **When**: a post of the last 3 days is read every hour, an older one every 6 hours.
  `fetched_at` on a Views row is when numbers were last read, `tried_at` when it was last
  asked (even when the answer was "no permission"); a busy platform moves neither, so it
  is asked again the next hour.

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
  **Post again** on a try that is not confirmed first asks "post ... again to the
  <platform> account "<name>"?" and writes down who confirmed.
- **Approval belongs to a version.** At approval the bot stores a fingerprint of the file,
  title, caption, hashtags, AI label and where it goes (`approved_sig`). It is checked at
  every scan, every hourly check, when a run claims the video, and right before the first
  byte leaves (a fresh look at Drive). Any change sends the video back to Waiting for
  approval. A video already uploading is left alone. Approvals from before this existed
  get their fingerprint at the next scan, without a reset.
  **Approve is for the version the person saw.** The Approve button on a card and on the
  web carries a short token of what it showed (`states.viewSig`, about 31 characters).
  If the video changed since (for example the 09:00 scan read a new caption after the
  08:00 card), nothing is approved: the reply shows the new version to approve (a reply,
  not a push). A button from a card made before this update has no token: it approves
  nothing and the reply is the video as it is now, with a new Approve button. On the web,
  the token is the one of the version the page drew (a background refresh does not change
  it; if the video changed while the page was open, the page redraws and says so).
  When the row does not know the file's md5 yet, the bot asks Drive at approval, so a file
  replaced in Drive under the same id ("Manage versions") still counts as a change.
  **Every way of sending looks at Drive first:** Post now, Retry, Post again, Post anyway
  and Send for real. A file that is gone from Drive sends nothing and says so. For a video
  not sent anywhere yet (Post now), any change sends it back to waiting for an OK. For a
  video already sent somewhere (Retry, Post again, Post anyway, Send for real), only a
  replaced **file** counts (a Retry follows the channel's platforms as they are now): then
  nothing is sent, the video keeps its status, its earlier posts and the tries to check stay
  listed, and its page shows **Approve the new file**. After someone taps it, Retry sends
  the new file to the platforms that do not have the video yet; putting the approved file
  back works too. The hourly run follows the same rule. Its **post text** is not re-read
  either: if the text in Drive was changed (or fixed) after the OK, tap **Use new post text**
  on the video's page first, then **Try again**: the platforms not done yet get the new text;
  the ones that already have the video keep what they have.
- **The same file is not posted twice from two folders.** Before a platform, the bot
  compares the file's Drive md5 with every earlier upload to that platform, in any
  channel. A match is held as **Needs checking** naming the earlier post; **Post anyway**
  (with a confirm) lets a person send it. "Post anyway" is kept for that file only (the start
  of its md5): a file replaced later is checked again. Older rows with no md5 written down yet (from
  before this was added) are looked up in Drive right then (8 at a time, answers kept for
  10 minutes, up to 10 found md5s written back to the Videos tab per check), so they are
  compared too.
- **Hold all uploads** (per channel) stops every upload, also Post now; the hold, who set
  it and when are shown on the Overview, in "needs attention" and in the daily summary.
- **Practice mode** (per channel, off everywhere unless turned on) runs the whole flow and
  sends nothing; results say "Practice · nothing sent". It is checked, read fresh from the
  Sheet, right before the one place that uploads, so Post now, Retry, Post again and Post
  anyway send nothing either. Turn it on in the channel's Settings on the web, or type
  `yes` in the channel's `practice` cell in the Channels tab (empty = off). Practice
  results never count as posted elsewhere (no duplicate hold). Only "yes", "true", "on" or
  "1" turn it on; anything else that is not clearly off (for example "y") counts as OFF,
  and the channel's Settings, the web Help page and `@<name> status` say so. Old
  `DRY_RUN` rows also say "Practice · nothing sent" but are never sent again by a Retry
  (only rows written by practice mode get **Send for real**). The daily sign-in check
  still asks each platform whether the connection works (read-only; nothing is posted).
  After practice mode is turned off, a video that only went out in practice shows **Send
  for real** on its page; it takes the same last look at Drive first (a replaced file sends
  nothing and asks for **Approve the new file**).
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
  (it comes back if the video fails again). Drafts and private posts still to make public
  are listed the same way and can be stopped the same way (the video stays a draft; it is
  never marked public). The two reminders are kept apart: stopping one never hides the
  other. A draft reminder never causes a LINE push by itself.
- **No new LINE pushes in Round 2.** What Round 2 added to "needs attention" (drafts, a
  hold, tries to check on a posted video, a paused channel's failed videos, a copy held
  for checking, a platform skipped because of a hold) is marked quiet: it rides along with
  the morning card and shows on the web and in replies, but never sends the daily summary
  card on its own. A run whose only gaps are a held copy or a hold is not a "failure"
  report (`scheduler.isFailure`). Real failures push exactly as before.
- **Private posts.** A YouTube upload set to private (`YOUTUBE_PRIVACY`) or a TikTok direct
  post before the audit is "Posted privately · make it public in ...", never Published ✓,
  until someone taps **It's public now**. A TikTok post for friends or followers only
  (`MUTUAL_FOLLOW_FRIENDS`, `FOLLOWER_OF_CREATOR`) is "Friends/followers only · make it
  public in TikTok" in the same way. A YouTube **unlisted** video counts as published.
- **One Drive scan at a time**, also across two running copies of the bot (a lock row in
  the Kv tab), and a Drive folder that already has a row is never added again. Should a
  folder ever have two rows, the one furthest along (posted beats queued) is the only one
  used. The Sheet cannot promise a perfect lock between two copies; this guard is strong,
  not perfect (a write slower than `CLAIM_PAUSE_MS` twice over can let both copies in;
  the Drive-ID check and the rule above are the back-ups).
- **One short daily summary** card: what was published yesterday, drafts still to finish,
  what failed or needs checking, holds, what is planned today, and what needs attention. It costs no extra push on days with a review card. On a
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
| Auto-post: upload report + Next up + (in the morning) the daily summary, all in ONE push per upload hour | 1 per upload hour | 3 a day ≈ **90 / month** |
| Channels that need an approval: the 08:00 review card + daily summary (only when there's something to review) | 1 a day | 3 a day ≈ **90 / month** more |
| ...and their own upload report when it is at another hour than the auto-post channels | 1 per upload hour | 3 a day ≈ **90 / month** more |
| The one-time "now posts by itself" message at the update | once | 3, once |
| Daily summary on its own (only on a day with no review card, and only when something new needs attention or it has waited 3 days) | 0–1 a day | usually a few a month, at most 3 each |
| Taps, commands (also `problems` and `drafts`), questions, everything on the web | replies / none: free | 0 |

About **90 a month** when every channel is on auto-post at the same hour (it was about
180 with the morning card). Each extra upload hour in a day adds about 90 a month, and
so does keeping channels on approval (the morning card). A day on which an auto-post
channel posted nothing costs one summary push the next morning (3). `REPORT_MODE=failures` only pushes the report when
something failed (≈ 90 a month in total). `DAILY_SUMMARY=always` would add up to one push
per member on every day without a review card. The bot keeps its own count and LINE's,
and stops daily posts at 90% of the month (270), so it never goes over. Failure reports
may use the last 10%.

## Data (the Google Sheet)

The bot creates these tabs on first start. New columns are only ever **added at the
end**; existing columns and rows are never reordered or cleared.

- **Members**: line_user_id, name, role, first_seen, last_seen
- **Channels**: id (Drive folder id), name, platforms, time, active, youtube / tiktok / instagram /
  facebook (the connected account's *name*, never a token), updated, **color**, then (round 2)
  **logo** (Drive file id of logo.png/jpg), **logo_v** (its version), **hold_at** / **hold_by**
  ("Hold all uploads": when and who; empty = not on hold), **practice** (`yes` = practice mode),
  then **for_kids** (`yes` = made for kids: YouTube is told so),
  then **removed_at** / **removed_by** (the channel was removed from the system: when and who;
  empty = in use. The row stays as history; see "Removing a channel"),
  then **auto_post** (`yes` = the channel posts by itself; empty or `no` = it asks for an approval)
  and **folder_order** (`turns`, `shuffle` or `order`; empty = `turns`)
- **Plan**: the days decided by hand, one row per channel and day: id (`<channel>|<date>`), date,
  channel_id, kind (`video`, `folder`, `skip`; empty = taken back), video_id, folder, by, at
- **Videos**: one row per episode folder: Drive ids, channel, series, episode, title, caption,
  hashtags, ai, status, plan_date, plan_time, decided_by..., then (round 2) **md5**, **modified**,
  **duration** (the video file as Drive sees it), **approved_sig** (what was approved),
  **dup_ok** (a person allowed a duplicate file, per platform)
  Status is one of: `queued` → `proposed` → `approved` → `uploading` → `posted` / `partial` / `failed`;
  also `rejected` and `missing`.
- **Uploads**: one row per video × platform: status (`sending`, `posted`, `failed`,
  `unconfirmed`, `skipped`, `held`), url, remote id, privacy (`draft` / `self_only` = an inbox
  draft, `practice` = practice mode), error, then (round 2) **md5** (the file that was sent),
  **published_at** / **published_by** (who tapped "It's public now", and when)
- **Views**: one row per published video × platform, updated in place: video_id, platform,
  channel_id, remote_id, views, likes, comments, shares (empty = not known, never 0),
  fetched_at, note (e.g. "Views need a reconnect"), daily (views per day, last 35 days, for
  "gained in the last 7/30 days"), published_at. Read-only numbers; see [Views](#views)
- **Kv**: team group, push counter, notices, account health, dismissed reminders, the scan and
  archive locks, `stats:last` (time of the last Drive check, hourly run and AI answer) and
  `views:last` (time of the last views check and its problems per channel and platform),
  `autopost:started` / `autopost:from` (when the update switched auto-post on, and the first
  day it may post) and `autopost:missed:<channel>` (the last day a channel posted nothing, and why)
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
`UPLOAD_RETRY_WAIT`, `LOG_KEEP_DAYS`, `DAILY_SUMMARY`. For views: `VIEWS_PERMISSIONS`
(empty = none; `tiktok`, `instagram`, `facebook` or `on`), `VIEWS_DAYS` (60).

If the Sheet cannot be fully prepared on start (for example a tab whose grid is too narrow
and cannot be widened), the bot still starts and posts, writes one `setup_problem` row
saying which columns are missing, and tries again on every start.

## Development

- `npm test` runs every test offline: fake LINE, Drive, Sheet, AI and platforms.
- `npm run validate-cards` checks every card against LINE's Flex rules offline, and asks
  LINE itself when `LINE_CHANNEL_ACCESS_TOKEN` is set (as it is in Cloud Shell). One sample is a
  morning card the size of a real Thai one (LINE refuses a carousel over 50 KB).
- If LINE ever refuses the morning card or an upload report, the group gets a short text
  instead (the videos, and the web app's address), and the Log row quotes LINE's reason.
- `npm run preview` serves the web app with made-up channels on `http://localhost:8099/board`.
- `npm run cards > cards.html` draws every sample card as a web page (close to LINE, not
  exact); add `-- --assets http://localhost:8099` while the preview runs to see the marks.
- `DRY_RUN=1` makes uploads pretend.

## Code map

- `src/brand.js`: the system's name and logo, from `BOT_NAME` and `public/logo.svg`
- `src/colors.js`: the channel palette and colour maths for cards
- `src/states.js`: the status words, what each video/platform state is, the real post time, the approval fingerprint
- `src/logos.js`: channel logos (square PNG fitted for a round spot; served at `/assets/logos/`); `public/platforms/`: platform marks
- `src/bot.js`: group handling, commands, buttons
- `src/actions.js`: every action a person can take (approve, retry, settings...); LINE buttons and the web both call it
- `src/plan.js`: the plan: which video a channel posts on which day (`planDays`: folder order, the days decided by hand); pure, no clock
- `src/scheduler.js`: hourly tick: Drive sync, auto-post (the bot approves the day's pick), 08:00 review + daily summary for channels that need an approval, uploads and reports (with Next up), daily account check and log tidy
- `src/library.js`: channels and videos in the Sheet; plan, approve, reject, swap, time;
  `liveChannels()` (every channel not removed: use it for lists) and `channel(id)` (also a removed one)
- `src/drive.js`: Drive scan, `post.txt`, streaming
- `src/publisher.js`: one video → every platform, never twice, retries, results per platform
- `src/views.js`: views of published posts: the hourly read-only check, the Views tab, "gained in the last 7/30 days" (each platform's `stats()` reads the numbers)
- `src/health.js`: failure reasons in plain words, account health, what needs attention, the daily summary
- `src/activity.js`: the activity log (Sheet rows + Cloud Logging lines, secrets removed, archive)
- `src/platforms/`: `youtube.js`, `tiktok.js`, `instagram.js`, `facebook.js`, `http.js` (timeouts, streaming upload)
- `src/tokens.js`: Secret Manager token store (`delMany`: several sign-ins deleted in one write)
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
- Not in round 2: a calendar with approve-ahead, analytics, assigning a reviewer, "request
  changes", a Thai interface, Sheet backups, a downtime monitor
- More platforms: Threads, Pinterest (see docs/platforms.md)
- Per-platform captions in `post.txt` (e.g. `YouTube title:`), several episodes a day per channel by time slots
