# What each platform allows (checked 1 Dec 2026; kids fields and lengths 3 Dec 2026)

Official APIs only. These rules change often: check again before relying on them.
Some official pages could not be opened directly during the check. Items marked (?)
need a second look in each developer console.

| | YouTube | TikTok | Instagram | Facebook Page |
| --- | --- | --- | --- | --- |
| API | Data API v3 `videos.insert` (resumable) | Content Posting API (Direct Post or Upload to inbox) | Instagram API with Facebook Login: `graph.facebook.com/{ig-user-id}/media` (Reels; Instagram fetches the bot's 2-hour signed `/media/file` link as `video_url`, or a resumable upload when the bot has no public address) + `/media_publish` | `/{page}/video_reels` start → upload → finish |
| Account | Any YouTube channel | Any TikTok account | Professional (Business or Creator), linked to a Facebook Page the person manages | A Page (not a personal profile) |
| Review before full use | None for uploads: since 2 Nov 2026, uploads from unverified projects are no longer locked private (?). An audit is only for more quota | **Audit needed for public posts.** Before the audit: Direct Post is SELF_ONLY only, the account must be private, up to 5 users | Development mode works for accounts with a role on the Meta app, without App Review (?) | Same as Instagram |
| Native scheduling | `publishAt` | No (the bot posts at the time) | No (the bot posts at the time) | `scheduled_publish_time` |
| Limits | 100 uploads a day per project (separate bucket since 2026) | 6 starts a minute; daily cap per creator (number not published); inbox: 5 pending drafts in 24 h | 50–100 API posts in 24 h (docs disagree: the bot reads the real number) (?) | 30 Reels per Page in 24 h |
| File | Up to 256 GB; square/vertical ≤ 3 min = a Short (help centre; how an API upload is classed is not documented (?)) | ≤ 10 min for the API; each account's own limit is `max_video_post_duration_sec` in creator_info (all accounts take 3 min, some 5 or 10); chunks of 5–64 MB | MP4/MOV, 3 s–15 min, ≤ 300 MB | MP4, 9:16, 3–90 s (error 1363128 when longer), ≥ 720p |
| Made for kids | `status.selfDeclaredMadeForKids` (the bot sets it from the channel's `for_kids`); `status.madeForKids` is YouTube's own answer (read-only, YouTube may override) | No field in the Content Posting API (checked 3 Dec 2026) | No field in the IG User Media API (`children` means carousel items, not kids) | No field in the Page video / Reels API |
| AI label | `status.containsSyntheticMedia` (the bot sets it) | `is_aigc` (the bot sets it in direct mode) | `is_ai_generated` reported in 2026 (?) (not sent yet; optional caption line `AI_CAPTION_NOTE`) | Same as Instagram |
| Tokens | Refresh token (app must be "In production", or it expires after 7 days) | 24 h access, 365-day refresh (bot refreshes and saves) | The linked Page's token, taken from a long-lived user token: does not expire | Page token from a long-lived user token does not expire |

## What the bot does about it

- **YouTube**: posts public by default (`YOUTUBE_PRIVACY`). If YouTube still makes it private, the report says so, and someone flips it public in YouTube Studio.
- **TikTok**: until the app passes TikTok's audit, `TIKTOK_MODE=inbox` (the default). The video lands in the TikTok app as a draft: open TikTok, tap the notification, post. After the audit, switch to `TIKTOK_MODE=direct` and `TIKTOK_PRIVACY=PUBLIC_TO_EVERYONE`. The audit also checks TikTok's posting UX rules (showing the account, privacy choice and consent before posting), which may need a small extra screen.
- **Instagram / Facebook**: automatic for your own accounts while the Meta app is in Development mode and the team members have roles on it. Both use the same Meta app and Facebook Login; see the steps below.
- **Never** scraping or browser automation of logins. On a channel with auto-post OFF every upload needs an Approve tap in the team group. On a channel with **auto-post ON** the bot posts the team's own next video from Drive by itself at the post time; a team member can pick, skip or stop any video (LINE `plan`, the web Calendar).
- **Auto-post and TikTok**: while `TIKTOK_MODE=inbox`, auto-post only delivers a **draft** to the TikTok app every day; someone still has to open TikTok and post it (TikTok keeps only a few unfinished drafts: finish them, or later ones are refused). Keep auto-post channels in inbox mode: TikTok's audit for direct posting looks for a person choosing the privacy and agreeing before each upload (from TikTok's Content Sharing Guidelines, read through search snippets (?)), which an 08:00 auto-post does not have.
- **Removing a channel** (web: channel Settings > "Remove this channel") deletes only the bot's own saved
  sign-ins for it. Nothing is deleted on any platform, and the platforms' own grants stay: to cut the bot
  off completely, also remove the app's access in each account (Google account > Third-party access;
  TikTok > Settings > Security > Manage app permissions; Facebook > Settings > Business integrations,
  which also covers Instagram; menu names not checked (?)). Restoring the channel later needs a new sign-in for every account.
- **Made for kids**: a channel with `for_kids` = yes tells YouTube `selfDeclaredMadeForKids: true` (YouTube then turns off comments, personalised ads and more on those videos). An official YouTube help page still says to use YouTube Studio for made-for-kids uploads, while the API reference lists the field as writable on insert (?): after the first upload of a kids channel, check in YouTube Studio that the video shows "Made for kids". The other three platforms have no such field.
- **Length**: the bot refuses, before sending, a video longer than the platform takes (Instagram Reels 15 min, TikTok 10 min or the account's own limit). Facebook is not checked before sending: Meta's docs say Page Reels are 3–90 s (error 1363128 when longer), but Facebook took a 1:46 Reel from the bot on 3 Dec 2026 (?), so Facebook's own answer decides; if it refuses while processing, the try is a clear "failed".

## Meta app setup for Facebook and Instagram

New Meta apps no longer offer "API setup with Instagram login" (the dashboard only
offers Unified login, that is Facebook Login for Business). So the bot signs in to
Instagram **with Facebook**, on the same Meta app as Facebook Pages. There is no
separate Instagram app ID or secret. Instagram is set up as soon as `META_APP_ID` and
`META_APP_SECRET` are set.

| Setting | Used for | Where |
| --- | --- | --- |
| `META_APP_ID`, `META_APP_SECRET` | Facebook and Instagram | Meta app > App settings > Basic |
| `META_LOGIN_CONFIG_ID` | Facebook Page posting only (optional) | Facebook Login for Business > Configurations |
| `INSTAGRAM_LOGIN_CONFIG_ID` | Instagram posting only (optional) | Facebook Login for Business > Configurations |
| `META_PAGE_IDS` | Facebook and Instagram (optional, not secret) | The Page ID: Page > About > Page transparency, or the number under the Page name on the sign-in Pages step |

Instagram has its own configuration ID because a configuration is a fixed list of
permissions, and the Facebook one has no Instagram permissions. When
`INSTAGRAM_LOGIN_CONFIG_ID` is empty, the sign-in asks for the four permissions as
plain scopes instead. If you would rather have one configuration with the permissions
of both lists, put the same ID in both settings.

All of this works in **Development mode**, for people with a role on the app. Do not
submit anything for App Review.

Steps in the Meta dashboard (developers.facebook.com > My Apps > your app). Menu names
move around between dashboard versions; look for the same words nearby.

1. **App settings > Basic**: copy the App ID and App secret into `~/dekbiz/.env` as
   `META_APP_ID` and `META_APP_SECRET` (with the Cloud Shell editor, never in a chat).
   Fill in Privacy policy URL (`https://<service>/privacy`), Terms of service URL
   (`https://<service>/terms`) and App domains (`<service>`). `./scripts/setup.sh --urls`
   prints these.
2. **Permissions**: in the Instagram use case (Use cases > "Manage messaging & content on
   Instagram" > Customize, the **API setup with Facebook login** part), add
   `instagram_basic` and `instagram_content_publish` (and `instagram_manage_insights` for views).
   Make sure `pages_show_list` and
   `pages_read_engagement` are added too (the Facebook Page use case usually has them).
   In Development mode "Standard access" is enough.
3. **Facebook Login for Business > Settings**: under Valid OAuth Redirect URIs add both
   `https://<service>/oauth/facebook` and `https://<service>/oauth/instagram`. Keep
   Client OAuth login, Web OAuth login and Enforce HTTPS on.
4. **Facebook Login for Business > Configurations > Create configuration** (for Instagram):
   - Name: anything, for example `Instagram posting`. Login variation: General.
   - Access token: **User access token**.
   - Permissions: `instagram_basic`, `instagram_content_publish`, `pages_show_list`,
     `pages_read_engagement`, and `instagram_manage_insights` for views.
   - Assets, if it asks: Pages and Instagram accounts.
   - Create, then copy the **Configuration ID** into `.env` as `INSTAGRAM_LOGIN_CONFIG_ID`.
5. **Link the Instagram account to the Page.** The Instagram account must be Professional
   (in Instagram: Settings > Account type and tools > Switch to professional account,
   Business or Creator). Link it to the Facebook Page that the bot posts to: on Facebook,
   open the Page > Settings > Linked accounts > Instagram > Connect (or Meta Business
   Suite > Settings > Instagram accounts). If the Page is in a business
   portfolio, add the Instagram account to the same portfolio, and give the person who
   signs in full control of the Page.
6. **App roles > Roles**:
   - The **Facebook** account that signs in must be an Administrator, Developer or
     Tester of the app. Development mode only lets these people sign in.
   - **Instagram Tester**: Add People > Instagram Tester > the Instagram username. Then
     accept it in Instagram (instagram.com > Settings > Apps and websites > Tester
     invites). Facebook Login checks the Facebook role, not this one; add it anyway
     if the dashboard offers it, so the account is covered in Development mode.
7. Run `./scripts/setup.sh` again (or `NO_PROMPT=1 ./scripts/setup.sh` once `.env` is
   filled in) so Cloud Run gets the new settings.
8. In the LINE group: `@<bot name> connect` (or the channel's Settings page on the web), pick Instagram, sign in **with Facebook**, and
   tick both the Page **and** its Instagram account. If several Pages have an Instagram
   account, the bot asks which one to use.

If something goes wrong:

- "No Instagram account found": the Instagram account is personal, not linked to a Page,
  or its Page or Instagram account was not ticked when signing in. Fix it and connect again.
- "Invalid Scopes" on the Facebook sign-in page: the app only accepts configurations.
  Set `INSTAGRAM_LOGIN_CONFIG_ID` (step 4).
- "(#10)" or "(#200)" permission errors when posting: the configuration is missing
  `instagram_content_publish`, or the person has no role on the app (step 6).
- An Instagram account connected with the old Instagram Login must be connected again.
- With Login for Business, `me/accounts` can come back empty even when the Page was
  granted. The bot then reads the granted Page IDs from the token (`debug_token`,
  `granular_scopes`) and loads each Page by ID. If the person chose "Opt in to all
  current and future Pages", Facebook lists no Page IDs at all; then set `META_PAGE_IDS`
  to the Page ID and run the setup script again.

## Views (read-only numbers)

Once an hour, after the uploads, the bot reads the views (and likes, comments, shares when
the platform gives them) of every **published** post of the last `VIEWS_DAYS` days (60).
It only reads: nothing is posted, changed or deleted. A TikTok inbox draft, a private
post, practice mode and a dry run have no views and are never read.

| | YouTube | TikTok | Instagram | Facebook Page |
| --- | --- | --- | --- | --- |
| Call | `videos.list?part=statistics` (up to 50 ids per call, 1 quota unit) | Display API `POST /v2/video/query/` (up to 20 ids; fields `view_count`, `like_count`, `comment_count`, `share_count`) | `GET /{media-id}?fields=like_count,comments_count,total_views_count`, else `/{media-id}/insights?metric=views` | `GET /{video-id}?fields=likes.summary(true),comments.summary(true)` and `/{video-id}/video_insights?metric=blue_reels_play_count` |
| Permission | `youtube.readonly` (the bot already asks for it) | `video.list` scope (?) | `instagram_manage_insights` (?) | `read_insights` (?) |
| Without it | - | "Views for TikTok are not switched on yet" (or, once in `VIEWS_PERMISSIONS`, "Views need a reconnect") | Likes and comments still show; views say the same | Likes and comments still show; views say the same |
| Notes | Likes can be hidden by the channel | Only a post that is public and whose TikTok post id is known: a pasted `tiktok.com/@x/video/<id>` link first, then the post id; for a post known only by its `publish_id` (an inbox draft someone marked public) the bot asks `status/fetch` for the id, at most every 6 hours (?). Ids are 19 digits and kept as exact text | `total_views_count` may need the Page token (the bot uses it) (?) | Reels plays; `pages_manage_engagement` may also be needed for comment counts (?) |

Problems (a missing permission, a broken sign-in, a slow or busy platform) become a short
note on the video's numbers and on the Help page ("Views" line). They **never** mark a
sign-in broken, never add a "needs attention" item, never write an activity-log row and
never send a LINE message. The daily sign-in check stays the only thing that decides an
account is broken.

What Jai must do once, in each platform's dashboard, then **reconnect** each account
(the old sign-in does not have the new permission):

- **YouTube**: nothing.
- **TikTok** (developers.tiktok.com > your app): add the **Display API** product and the
  `video.list` scope, and submit it with the next app review if it asks (?). Then add
  `VIEWS_PERMISSIONS=tiktok` to `.env`, run `setup.sh`, and reconnect TikTok. Until then
  TikTok rows say "Views for TikTok are not switched on yet".
- **Meta** (Facebook and Instagram): in the use cases add `instagram_manage_insights`
  (Instagram use case) and `read_insights` (Facebook Page use case). If
  `INSTAGRAM_LOGIN_CONFIG_ID` / `META_LOGIN_CONFIG_ID` are set, edit those configurations
  and tick the same permissions (a configuration is a fixed list: the bot cannot add them).
  Then add `instagram,facebook` to `VIEWS_PERMISSIONS` in `.env`, run `setup.sh`, and
  reconnect Instagram and Facebook.
- `VIEWS_PERMISSIONS` empty (the default) asks no platform for anything new: deploying
  this never changes a sign-in screen, and a platform app without the permission keeps
  connecting as before. A platform is added only after its app has the permission.

## Other platforms (later)

- Threads API: video posts from a public URL; your own account. Possible.
- Pinterest API v5: video Pins; Standard access must be approved first.
- X API: pay-per-use (about $0.015 a post), no free tier.
- Snapchat Spotlight: allow-listed partners only. Hard for now.
- LinkedIn: personal profile posting is self-serve; company pages need approval.
