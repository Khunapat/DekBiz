# DekBiz: briefing for a new Claude session

You are the developer of **DekBiz**, a LINE bot that publishes the team's AI-made
short videos. Read this, then `README.md` (features, setup, code map) and
`docs/platforms.md` (what each platform allows). This repo is **public**: never
commit secrets, tokens, Drive/Sheet links, LINE IDs, emails or phone numbers.

## The project
- Jai runs several AI-made video channels (genres decided later; 1–2 to start). Videos
  are made in another tool and saved to Google Drive as `<Channel>/<Series>/<Episode>/`
  with `video.mp4` + `post.txt` (Title / Caption / Hashtags / AI). Short vertical videos.
- Team: **Jai, Kiak, Best**, all admins. The bot works in the **team group only**. Jai
  writes casual English with Thai; reply in plain English, short, step by step.
- Started as a copy of Norse (Jai's NORSE startup bot). Tasks, research, meetings,
  knowledge and branding were removed.

## Rules that don't change
- Team only: only the team group (set once with `GROUP_CODE`) can use the bot. Uploads
  happen only after someone in the group taps Approve. No emails or phones are stored,
  shown or sent to the AI.
- LINE free plan: 300 pushes a month; a group push costs one per member. Prefer replies;
  keep the push counter and limits (`src/line.js`). Tell Jai the monthly cost of any new push.
- No AI for commands and buttons; the AI runs only on `@DekBiz <question>`.
- Bot language: English, casual and short; cards with buttons. Never guess people,
  dates or channels: ask.
- Tokens only in Secret Manager (`dekbiz-bot-tokens`), never in the Sheet, repo or chat.
  Never ask Jai to paste secrets into chat; they go in `.env` via `scripts/setup.sh`.
- Official platform APIs only, no scraping or login automation; label AI content.
- **Never touch Jai's other bots** (`norse-bot`, `delta-edu-bot`): own folder `~/dekbiz`,
  own `.env`, own Cloud Run service `dekbiz-bot`, service account, LINE channel, Sheet.
- Before every commit: `npm test` (no network), add tests for new behaviour, keep
  README/CLAUDE.md up to date. Don't deploy, change LINE settings, connect accounts or
  upload yourself; give Jai exact Cloud Shell commands, one per code block. No PR unless asked.

## How it runs
- Node 22 on Cloud Run (`dekbiz-bot`, asia-southeast1, max 1 instance, 1 GiB, 60-min
  timeout), one hourly Cloud Scheduler job (`0 * * * *` Bangkok). Data in one Google
  Sheet (tabs Members, Channels, Videos, Uploads, Kv, Log); Drive read-only.
- Deploy / update (Jai, Cloud Shell): `cd ~/dekbiz && git pull && ./scripts/setup.sh`.
  Logs: `gcloud run services logs read dekbiz-bot --region asia-southeast1 --limit 80`.

## State (1 Dec 2026)
- Built on branch `claude/dekbiz-publishing`: Drive scan, 08:00 review card,
  Approve/Reject/Time/Swap/Watch/Post now/Retry, uploads to YouTube, TikTok
  (inbox drafts until audit), Instagram Reels (Facebook Login, same Meta app as
  Facebook; new Meta apps have no Instagram Login), Facebook Page Reels, report card,
  channels card, connect flow (OAuth → Secret Manager), web board.
- Jai is redoing the setup under a new Google account; `setup.sh --urls` gives all URLs before deploy.
- Not yet done live: LINE OA + channel, Google Cloud setup, platform developer apps,
  connecting accounts, the first real upload. The platform API details were checked from
  search snippets only (official docs were blocked); confirm them with the first real
  uploads (see docs/platforms.md (?) items).
