#!/usr/bin/env bash
# One-shot setup for the publishing bot on YOUR Google Cloud project.
# (The system's name shown to people is BOT_NAME in .env; the Cloud Run service
# keeps the name it was first deployed with.)
# Run it in Google Cloud Shell (https://shell.cloud.google.com), from ~/dekbiz:
#
#   ./scripts/setup.sh           set up / update (asks only for what is missing in .env)
#   ./scripts/setup.sh --urls    only print the bot's web address and the redirect URLs
#                                for the platform apps (works before the first deploy)
#   NO_PROMPT=1 ./scripts/setup.sh   never ask: optional values missing from .env are skipped
#
# It asks for what is missing (secrets are typed hidden and kept in .env, never
# committed), then: enables the APIs, creates the bot's OWN service account and
# token secret, deploys the Cloud Run service "dekbiz-bot", creates ONE hourly
# Cloud Scheduler job and points the LINE webhook at the bot.
# Safe to re-run: values already in .env are reused; re-running redeploys.
#
# It never touches other services (norse-bot, delta-edu-bot): everything it
# creates is named after $SERVICE.
set -euo pipefail
cd "$(dirname "$0")/.."

SERVICE="${SERVICE:-dekbiz-bot}"
REGION="${REGION:-asia-southeast1}"
JOB="${SERVICE}-tick"
SECRET="${SERVICE}-tokens"
ENV_FILE=".env"

bold() { printf '\n\033[1m%s\033[0m\n' "$*"; }
note() { printf '   %s\n' "$*"; }
die()  { printf '\033[31mERROR:\033[0m %s\n' "$*" >&2; exit 1; }

case "$SERVICE" in
  norse-bot|delta-edu-bot) die "SERVICE=$SERVICE is another bot. This bot must use its own name (default dekbiz-bot).";;
esac
case "$(pwd)" in
  */norse-bot|*/norse-bot/*|*/delta-edu-bot|*/delta-edu-bot/*) die "This is another bot's folder. Clone this repo into ~/dekbiz and run it there.";;
esac
command -v gcloud >/dev/null || die "gcloud is not installed. Open https://shell.cloud.google.com and run this there."
command -v node   >/dev/null || die "node is not installed."
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' || die "Node.js 20+ is required."

touch "$ENV_FILE"; chmod 600 "$ENV_FILE"
getenv() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- || true; }
setenv() {
  local key="$1" val="$2" tmp
  if grep -qE "^$key=" "$ENV_FILE"; then
    tmp="$(mktemp)"; awk -v k="$key" -v v="$val" 'BEGIN{FS=OFS="="} $1==k{print k"="v; next} {print}' "$ENV_FILE" > "$tmp" && mv "$tmp" "$ENV_FILE"
  else printf '%s=%s\n' "$key" "$val" >> "$ENV_FILE"; fi
}
ask() { # ask KEY "question" [secret] [optional]
  local key="$1" q="$2" secret="${3:-}" optional="${4:-}" val
  if [ -n "$(getenv "$key")" ]; then note "$key: already set"; return; fi
  if [ -n "${NO_PROMPT:-}" ]; then
    [ -n "$optional" ] && { note "$key: skipped"; return; }
    die "$key is missing in .env"
  fi
  if [ -n "$secret" ]; then read -r -s -p "   $q: " val; echo; else read -r -p "   $q: " val; fi
  if [ -z "$val" ] && [ -z "$optional" ]; then die "$key is required."; fi
  [ -n "$val" ] && setenv "$key" "$val" || true
}
rand() { node -e "console.log(require('crypto').randomBytes($1).toString('hex'))"; }

bold "1/7  Google Cloud project"
PROJECT="${PROJECT:-$(gcloud config get-value project 2>/dev/null || true)}"
if [ -z "$PROJECT" ]; then read -r -p "   Project ID: " PROJECT; fi
[ -n "$PROJECT" ] || die "No project."
gcloud config set project "$PROJECT" >/dev/null
note "project: $PROJECT   service: $SERVICE"
# Cloud Run's fixed address for this service: https://<service>-<project number>.<region>.run.app
PROJECT_NUMBER="$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')"
[ -n "$PROJECT_NUMBER" ] || die "Could not read the project number of $PROJECT."
[ -n "$(getenv PUBLIC_URL)" ] || setenv PUBLIC_URL "https://${SERVICE}-${PROJECT_NUMBER}.${REGION}.run.app"
URL="$(getenv PUBLIC_URL)"
if [ "${1:-}" = "--urls" ]; then
  bold "The bot's web address (before or after deploying)"
  note "Bot:              $URL"
  note "Privacy policy:   $URL/privacy"
  note "Terms of service: $URL/terms"
  note "LINE webhook:     $URL/webhook"
  note "LIFF endpoint:    $URL/board"
  for p in youtube tiktok instagram facebook; do note "Redirect $p:  $URL/oauth/$p"; done
  note "Service account:  ${SERVICE}@${PROJECT}.iam.gserviceaccount.com"
  exit 0
fi
BILLING="$(gcloud billing projects describe "$PROJECT" --format='value(billingEnabled)' 2>/dev/null || true)"
[ "$BILLING" = "True" ] || note "⚠ Billing looks OFF. Cloud Run needs a billing account even for the free tier: https://console.cloud.google.com/billing/linkedaccount?project=$PROJECT"

bold "2/7  Settings (kept in .env, never committed)"
ask LINE_CHANNEL_SECRET       "The bot's LINE channel secret (LINE Developers > channel > Basic settings)" secret
ask LINE_CHANNEL_ACCESS_TOKEN "The bot's LINE channel access token (Messaging API tab > Issue)" secret
if [ -z "$(getenv SHEET_ID)" ]; then
  read -r -p "   The bot's Google Sheet URL or ID (an empty Sheet is fine): " v
  v="$(printf '%s' "$v" | sed -E 's#.*/spreadsheets/d/([^/?]+).*#\1#')"
  [ -n "$v" ] || die "SHEET_ID is required."; setenv SHEET_ID "$v"
fi
if [ -z "$(getenv DRIVE_FOLDER_ID)" ]; then
  read -r -p "   The Drive folder URL or ID (the folder with one sub-folder per channel): " v
  v="$(printf '%s' "$v" | sed -E 's#.*/folders/([^/?]+).*#\1#; s#.*[?&]id=([^&]+).*#\1#')"
  [ -n "$v" ] || die "DRIVE_FOLDER_ID is required."; setenv DRIVE_FOLDER_ID "$v"
fi
ask GEMINI_API_KEY "Gemini API key for questions (free: https://aistudio.google.com/apikey), Enter to skip" secret optional
note "Platform apps (Enter to skip any; re-run this script later to add them):"
ask YOUTUBE_CLIENT_ID      "YouTube: OAuth client ID (Google Cloud > APIs & Services > Credentials)" "" optional
ask YOUTUBE_CLIENT_SECRET  "YouTube: OAuth client secret" secret optional
ask TIKTOK_CLIENT_KEY      "TikTok: client key (developers.tiktok.com > your app)" "" optional
ask TIKTOK_CLIENT_SECRET   "TikTok: client secret" secret optional
ask META_APP_ID            "Facebook + Instagram: Meta app ID (Meta app > Settings > Basic)" "" optional
ask META_APP_SECRET        "Facebook + Instagram: Meta app secret" secret optional
ask META_LOGIN_CONFIG_ID   "Facebook: Login for Business configuration ID for Pages (only if Meta made you create one)" "" optional
ask INSTAGRAM_LOGIN_CONFIG_ID "Instagram: Login for Business configuration ID for Instagram (see docs/platforms.md)" "" optional
ask META_PAGE_IDS          "Facebook + Instagram: Page ID(s) to use if Facebook lists no Pages (see docs/platforms.md)" "" optional
note "Web app (see README > Web app; without these two the web app cannot sign anyone in):"
ask LINE_LOGIN_CHANNEL_ID "LINE Login channel ID (numbers), Enter to skip" "" optional
ask LIFF_ID "LIFF ID (looks like 2001234567-AbCdEfGh), Enter to skip" "" optional
[ -n "$(getenv BOT_NAME)" ]       || setenv BOT_NAME "Relay"
[ -n "$(getenv TIMEZONE)" ]       || setenv TIMEZONE "Asia/Bangkok"
[ -n "$(getenv REVIEW_HOUR)" ]    || setenv REVIEW_HOUR "8"
[ -n "$(getenv POST_TIME)" ]      || setenv POST_TIME "08:00"
[ -n "$(getenv TIKTOK_MODE)" ]    || setenv TIKTOK_MODE "inbox"
[ -n "$(getenv GEMINI_MODELS)" ]  || setenv GEMINI_MODELS "gemini-3.8-flash,gemini-3.6-flash,gemini-3-flash,gemini-2.5-flash,gemini-3.5-flash-lite,gemini-3.1-flash-lite"
[ -n "$(getenv CRON_SECRET)" ]    || setenv CRON_SECRET "$(rand 16)"
[ -n "$(getenv SESSION_SECRET)" ] || setenv SESSION_SECRET "$(rand 32)"
[ -n "$(getenv GROUP_CODE)" ]     || setenv GROUP_CODE "$(rand 3)"
setenv SERVICE_NAME "$SERVICE"
setenv TOKEN_SECRET "$SECRET"
setenv GCP_PROJECT "$PROJECT"

bold "3/7  APIs, the bot's own service account, and its token secret"
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  cloudscheduler.googleapis.com sheets.googleapis.com drive.googleapis.com secretmanager.googleapis.com \
  youtube.googleapis.com >/dev/null
SA="${SERVICE}@${PROJECT}.iam.gserviceaccount.com"
gcloud iam service-accounts describe "$SA" >/dev/null 2>&1 || \
  gcloud iam service-accounts create "$SERVICE" --display-name "Publishing LINE bot" >/dev/null
note "service account: $SA"
ME="$(gcloud config get-value account 2>/dev/null)"
for i in 1 2 3 4 5 6 7 8; do
  if gcloud iam service-accounts add-iam-policy-binding "$SA" --member "user:$ME" \
      --role roles/iam.serviceAccountUser --condition None >/dev/null 2>&1; then
    note "you can deploy as the bot's account"; break
  fi
  [ "$i" = 8 ] && die "Could not give $ME the Service Account User role on $SA. Wait a minute and re-run."
  note "waiting for the new service account to be ready... ($i)"; sleep 15
done
# Platform tokens: ONE secret, only this bot can read it and add/destroy its versions.
gcloud secrets describe "$SECRET" >/dev/null 2>&1 || \
  gcloud secrets create "$SECRET" --replication-policy automatic --labels app=dekbiz >/dev/null
for role in roles/secretmanager.secretAccessor roles/secretmanager.secretVersionManager; do
  gcloud secrets add-iam-policy-binding "$SECRET" --member "serviceAccount:$SA" --role "$role" --condition None >/dev/null
done
note "token secret: $SECRET (tokens are never in the Sheet or the repo)"
sleep 5

bold "4/7  Deploy to Cloud Run ($REGION)"
deploy() {
  local env_yaml; env_yaml="$(mktemp --suffix .yaml)"
  node -e '
    const fs = require("fs");
    const keep = ["LINE_CHANNEL_SECRET","LINE_CHANNEL_ACCESS_TOKEN","SHEET_ID","DRIVE_FOLDER_ID","GROUP_CODE","GEMINI_API_KEY",
      "GEMINI_MODELS","ANTHROPIC_API_KEY","CLAUDE_MODEL","LLM_PROVIDER","BOT_NAME","TIMEZONE","CRON_SECRET","SESSION_SECRET",
      "REVIEW_HOUR","UPLOAD_TIME","POST_TIME","AUTO_POST","AUTO_LATE_HOURS","AUTO_SETTLE_MINUTES","PER_CHANNEL_PER_DAY","REPORT_MODE","PUSH_MONTHLY_LIMIT","PUBLIC_URL","SERVICE_NAME",
      "TOKEN_SECRET","GCP_PROJECT","YOUTUBE_CLIENT_ID","YOUTUBE_CLIENT_SECRET","YOUTUBE_PRIVACY","YOUTUBE_CATEGORY",
      "TIKTOK_CLIENT_KEY","TIKTOK_CLIENT_SECRET","TIKTOK_MODE","TIKTOK_PRIVACY",
      "META_APP_ID","META_APP_SECRET","META_LOGIN_CONFIG_ID","INSTAGRAM_LOGIN_CONFIG_ID","META_PAGE_IDS","META_GRAPH_VERSION","AI_CAPTION_NOTE","LIFF_ID","LINE_LOGIN_CHANNEL_ID","DRY_RUN",
      "LOW_QUEUE_DAYS","EXPIRY_WARN_DAYS","FAILED_ALERT_DAYS","UPLOAD_RETRIES","UPLOAD_RETRY_WAIT","LOG_KEEP_DAYS","DAILY_SUMMARY","CLAIM_PAUSE_MS","VIEWS_PERMISSIONS","VIEWS_DAYS"];
    const env = Object.fromEntries(fs.readFileSync(".env","utf8").split("\n").filter(l => l.includes("=") && !l.startsWith("#"))
      .map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    console.log(keep.filter(k => env[k]).map(k => k + ": " + JSON.stringify(env[k])).join("\n"));
  ' > "$env_yaml"
  # 1 GiB and a 60-minute request limit: uploads stream from Drive while a request is open.
  gcloud run deploy "$SERVICE" --source . --region "$REGION" --service-account "$SA" \
    --allow-unauthenticated --max-instances 1 --min-instances 0 --memory 1Gi --cpu 1 --timeout 3600 \
    --env-vars-file "$env_yaml" --quiet
  rm -f "$env_yaml"
}
deploy
note "URL: $URL  (also: $(gcloud run services describe "$SERVICE" --region "$REGION" --format='value(status.url)'))"

bold "5/7  Hourly scheduler job (one job = free tier)"
HDR="X-Cron-Secret=$(getenv CRON_SECRET)"
if gcloud scheduler jobs describe "$JOB" --location "$REGION" >/dev/null 2>&1; then
  gcloud scheduler jobs update http "$JOB" --location "$REGION" --schedule "0 * * * *" --time-zone "Asia/Bangkok" \
    --uri "$URL/cron/tick" --http-method POST --update-headers "$HDR" --attempt-deadline 1800s >/dev/null
else
  gcloud scheduler jobs create http "$JOB" --location "$REGION" --schedule "0 * * * *" --time-zone "Asia/Bangkok" \
    --uri "$URL/cron/tick" --http-method POST --headers "$HDR" --attempt-deadline 1800s >/dev/null
fi
note "$JOB: every hour on the hour (channels post by themselves at their post time, $(getenv POST_TIME) unless changed; the card for channels that need an approval goes out at $(getenv REVIEW_HOUR):00 Bangkok)"

bold "6/7  LINE webhook and card check"
LINE_CHANNEL_ACCESS_TOKEN="$(getenv LINE_CHANNEL_ACCESS_TOKEN)" node scripts/set-webhook.js "$URL/webhook" || note "Set it by hand: $URL/webhook"
PUBLIC_URL="$URL" BOT_NAME="$(getenv BOT_NAME)" LINE_CHANNEL_ACCESS_TOKEN="$(getenv LINE_CHANNEL_ACCESS_TOKEN)" node scripts/validate-cards.mjs || note "LINE rejected a card (see above); tell your developer"

bold "7/7  Checks"
if curl -fsS "$URL/health" >/dev/null 2>&1; then
  note "✓ the bot can open the Sheet and has created its tabs"
else
  note "✗ the bot cannot open the Sheet yet: share it with $SA as Editor, then open $URL/health"
fi

bold "Copy these into each platform's developer app (redirect / callback URLs):"
for p in youtube tiktok instagram facebook; do note "$p:  $URL/oauth/$p"; done

bold "Almost done. In the browser / LINE:"
note "1. LINE Developers > Messaging API: turn ON 'Use webhook' and 'Allow bot to join group chats'."
note "2. LINE Official Account Manager > Response settings: turn OFF auto-reply and greeting messages."
note "3. Share the Sheet with $SA as Editor, and the Drive folder as Viewer."
note "4. Add the bot to the team LINE group and type:  @$(getenv BOT_NAME) use this group $(getenv GROUP_CODE)"
note "5. Then:  @$(getenv BOT_NAME) scan   and   @$(getenv BOT_NAME) channels"
if [ -n "$(getenv LIFF_ID)" ]; then
  note "6. Web app: https://liff.line.me/$(getenv LIFF_ID)  (LIFF endpoint must be $URL/board)"
fi
