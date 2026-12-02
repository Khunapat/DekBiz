# DekBiz: the team's LINE publishing bot

DekBiz lives in the team's LINE group. Each morning it posts the videos waiting in
Google Drive. Someone taps **Approve**, and at the planned time DekBiz uploads the
video to the channel's platforms: **YouTube, TikTok, Instagram and Facebook**. Then it
reports back in the group with links, or with what failed.

Videos are made elsewhere (AI tools) and saved to Drive. DekBiz never makes videos,
and it never uploads anything without an Approve tap.

## How a day goes

1. **Every hour**: DekBiz re-reads the Drive folder and finds new episodes (no pushes).
2. **08:00** (`REVIEW_HOUR`): each active channel gets its next episode (`PER_CHANNEL_PER_DAY`,
   default 1). One card goes to the group with a preview image, title, caption,
   hashtags, platforms (⚠ = not connected) and time. Buttons:
   - **✓ Approve**: anyone in the group can approve; one tap is enough.
   - **✗ Reject**: it won't be posted (Undo is possible).
   - **🕐 Change time**: date and time picker. Times are rounded up to the hour,
     because DekBiz posts on the hour.
   - **⇄ Swap**: pick another waiting episode of the same channel.
   - **▶ Watch**: plays the video in LINE's browser, with its caption.
3. **13:00** (`UPLOAD_TIME`, or the channel's own time): approved videos are uploaded.
   Each platform is tried on its own. One card reports ✓ / ✗ per platform, with
   **Open** links and **↻ Retry** (it re-sends only the failed platforms).
4. **Not approved by the next morning**: the video goes back to the queue and is
   proposed again. Nothing posts without approval.
5. **⚡ Post now** on an approved video uploads it right away.

## In the group (type `@DekBiz …`; normal chat is ignored)

| Type | What happens (no AI) |
| --- | --- |
| `@DekBiz use this group <code>` | Once: makes this the team group. The code is `GROUP_CODE`, shown at the end of `setup.sh`. Other groups are ignored. |
| `@DekBiz today` | Today's card again (free reply). |
| `@DekBiz queue` | What's waiting in Drive per channel, and what's planned. |
| `@DekBiz channels` | One card per channel: tap a platform to switch it on/off, set the post time, pause or resume. |
| `@DekBiz connect` | Signed links (30 min) to connect each channel's accounts. They open in the phone's browser. |
| `@DekBiz scan` | Re-read Drive now. |
| `@DekBiz status` | LINE pushes used this month, AI, Drive, channels. |
| `@DekBiz board` | Link to the web board (if set up). |
| `@DekBiz help` | The list above. |
| `@DekBiz <question>` | Short AI answer (Gemini). Team facts come only from the Sheet; general advice is labelled. |

1:1 chats and other groups only get "I work in the team group". Everyone in the
team group is on the team (all admins). DekBiz remembers people by LINE user id and
display name only: no emails and no phone numbers.

## Drive layout

```
DekBiz/                      ← DRIVE_FOLDER_ID (share as Viewer with the bot's service account)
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

A new top-level folder becomes a new channel, with no platforms yet. Pick them with
`@DekBiz channels` (or on the board, or in the Sheet's Channels tab), then `@DekBiz connect`.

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
(`dekbiz-bot-tokens`), which only the bot's own service account can read and update.
Old versions are destroyed after each change. TikTok tokens are refreshed and saved
automatically. Instagram and Facebook keep a Page token, which does not expire.

**Big files**: video bytes are streamed from Drive straight to each platform, never
held in memory (TikTok gets 10 MB chunks). Cloud Run has 1 GiB of memory and a 60-minute
request limit, and uploads run inside an open request so the CPU stays on.

## LINE push budget (free plan: 300 a month; a group push costs one per member)

| What | Pushes | With 3 people in the group |
| --- | --- | --- |
| 08:00 review card (only when there's something to review) | 1 a day | 3 a day ≈ **90 / month** |
| Upload report (one card per upload hour) | 1 per upload hour | 3 a day ≈ **90 / month** |
| Taps, commands, questions | replies: free | 0 |

About **180 a month** when all channels post at the same hour. Each extra upload hour
in a day adds about 90 a month. `REPORT_MODE=failures` only pushes the report when
something failed (≈ 90 a month in total). The bot keeps its own count and LINE's, and
stops daily posts at 90% of the month (270), so it never goes over. Failure reports may
use the last 10%.

## Data (the DekBiz Google Sheet)

The bot creates these tabs on first start:

- **Members**: line_user_id, name, role, first_seen, last_seen
- **Channels**: id (Drive folder id), name, platforms, time, active, and youtube / tiktok / instagram /
  facebook (the connected account's *name*, never a token)
- **Videos**: one row per episode folder: Drive ids, channel, series, episode, title, caption,
  hashtags, ai, status, plan_date, plan_time, decided_by...
  Status is one of: `queued` → `proposed` → `approved` → `uploading` → `posted` / `partial` / `failed`;
  also `rejected` and `missing`.
- **Uploads**: one row per video × platform: status, url, remote id, privacy, error
- **Kv**: team group, push counter, notices · **Log**: who approved/rejected what

## Web board (optional)

`/board`, opened in LINE through a LIFF app. It has four tabs: **Today**, **Queue**,
**Channels** (platforms, post time, active) and **Posted** (with links). Approving
stays in LINE. Sign-in needs a **LINE Login channel in the same provider** as the
bot; only people in the team group get in. Set the LIFF endpoint to `https://<service>/board`,
put `LINE_LOGIN_CHANNEL_ID` and `LIFF_ID` in `.env`, and re-run `setup.sh`.

## Setup and update (Cloud Shell)

DekBiz is separate from the other bots: its own folder `~/dekbiz`, its own `.env`, its own
Cloud Run service `dekbiz-bot`, service account, scheduler job, token secret, LINE channel and Sheet.
`setup.sh` refuses to run as `norse-bot` or `delta-edu-bot`.

```
git clone https://github.com/khunapat/dekbiz ~/dekbiz && cd ~/dekbiz && ./scripts/setup.sh
```

To update later: `cd ~/dekbiz && git pull && ./scripts/setup.sh`. Logs:
`gcloud run services logs read dekbiz-bot --region asia-southeast1 --limit 80`.

`./scripts/setup.sh --urls` prints the bot's fixed address (`https://dekbiz-bot-<project number>.asia-southeast1.run.app`)
and every URL the platform apps ask for, even before the first deploy: privacy (`/privacy`),
terms (`/terms`), LINE webhook, LIFF endpoint (`/board`) and the OAuth redirects. So all apps can
be made first, their keys written into `~/dekbiz/.env` (with the Cloud Shell editor, never in a chat),
and then `NO_PROMPT=1 ./scripts/setup.sh` runs without asking anything.

`setup.sh` asks for missing values (secrets are typed hidden), enables the APIs, creates
the service account and token secret, and deploys. It also creates the hourly job
(`0 * * * *` Bangkok), sets the LINE webhook, asks LINE to validate every card, and
prints the redirect URLs for each platform app:
`https://<service>/oauth/youtube|tiktok|instagram|facebook`.

## Development

`npm test` runs every test offline: fake LINE, Drive, Sheet, AI and platforms.
`DRY_RUN=1` makes uploads pretend.

## Code map

- `src/bot.js`: group handling, commands, buttons
- `src/scheduler.js`: hourly tick: Drive sync, 08:00 review, uploads and reports
- `src/library.js`: channels and videos in the Sheet; plan, approve, reject, swap, time
- `src/drive.js`: Drive scan, `post.txt`, streaming
- `src/publisher.js`: one video → every platform, results per platform
- `src/platforms/`: `youtube.js`, `tiktok.js`, `instagram.js`, `facebook.js`, `http.js` (timeouts, streaming upload)
- `src/tokens.js`: Secret Manager token store
- `src/routes.js`: previews (`/media/*`), connecting accounts (`/connect`, `/oauth`), `/privacy`, `/terms`
- `src/links.js`: signed expiring links and OAuth state
- `src/members.js`: team group and people
- `src/flex.js`: cards; `scripts/samples.mjs`: one of each (checked by LINE at setup)
- `src/line.js`: replies, counted pushes (budget)
- `src/ai/`: Gemini / Claude with model fallback and timeouts; `ask.js` is the question prompt
- `src/board/`, `board/index.html`: the web board
- `src/app.js`: HTTP routes (`/webhook`, `/health`, `/cron/tick`, `/jobs/publish`); `src/index.js` wires it up

## Next ideas

- TikTok audit, then direct posting; Instagram/Facebook AI-label field once confirmed
- More platforms: Threads, Pinterest (see docs/platforms.md)
- Per-platform captions in `post.txt` (e.g. `YouTube title:`), several episodes a day per channel by time slots
