# What each platform allows (checked 1 Dec 2026)

Official APIs only. These rules change often: check again before relying on them.
Some official pages could not be opened directly during the check. Items marked (?)
need a second look in each developer console.

| | YouTube | TikTok | Instagram | Facebook Page |
| --- | --- | --- | --- | --- |
| API | Data API v3 `videos.insert` (resumable) | Content Posting API (Direct Post or Upload to inbox) | Graph API Reels (`/media` + `/media_publish`), resumable upload | `/{page}/video_reels` start → upload → finish |
| Account | Any YouTube channel | Any TikTok account | Professional (Business or Creator); with Instagram Login no Page is needed | A Page (not a personal profile) |
| Review before full use | None for uploads: since 2 Nov 2026, uploads from unverified projects are no longer locked private (?). An audit is only for more quota | **Audit needed for public posts.** Before the audit: Direct Post is SELF_ONLY only, the account must be private, up to 5 users | Development mode works for accounts with a role on the Meta app, without App Review (?) | Same as Instagram |
| Native scheduling | `publishAt` | No (the bot posts at the time) | No (the bot posts at the time) | `scheduled_publish_time` |
| Limits | 100 uploads a day per project (separate bucket since 2026) | 6 starts a minute; daily cap per creator (number not published); inbox: 5 pending drafts in 24 h | 50–100 API posts in 24 h (docs disagree: the bot reads the real number) (?) | 30 Reels per Page in 24 h |
| File | Up to 256 GB; vertical ≤ 3 min = a Short | ≤ 10 min, chunks of 5–64 MB | MP4/MOV, about 3 s–15 min, ≤ 300 MB (?) | MP4, 9:16, 3–90 s, ≥ 720p |
| AI label | `status.containsSyntheticMedia` (the bot sets it) | `is_aigc` (the bot sets it in direct mode) | `is_ai_generated` reported in 2026 (?) (not sent yet; optional caption line `AI_CAPTION_NOTE`) | Same as Instagram |
| Tokens | Refresh token (app must be "In production", or it expires after 7 days) | 24 h access, 365-day refresh (bot refreshes and saves) | 60-day token (bot refreshes when under 20 days) | Page token from a long-lived user token does not expire |

## What DekBiz does about it

- **YouTube**: posts public by default (`YOUTUBE_PRIVACY`). If YouTube still makes it private, the report says so, and someone flips it public in YouTube Studio.
- **TikTok**: until the app passes TikTok's audit, `TIKTOK_MODE=inbox` (the default). The video lands in the TikTok app as a draft: open TikTok, tap the notification, post. After the audit, switch to `TIKTOK_MODE=direct` and `TIKTOK_PRIVACY=PUBLIC_TO_EVERYONE`. The audit also checks TikTok's posting UX rules (showing the account, privacy choice and consent before posting), which may need a small extra screen.
- **Instagram / Facebook**: automatic for your own accounts while the Meta app is in Development mode and the team members have roles on it.
- **Never** scraping or browser automation of logins. Every upload needs an Approve tap in the team group.

## Other platforms (later)

- Threads API: video posts from a public URL; your own account. Possible.
- Pinterest API v5: video Pins; Standard access must be approved first.
- X API: pay-per-use (about $0.015 a post), no free tier.
- Snapchat Spotlight: allow-listed partners only. Hard for now.
- LinkedIn: personal profile posting is self-serve; company pages need approval.
