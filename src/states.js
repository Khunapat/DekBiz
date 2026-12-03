// What a video and each of its platforms "is", in ONE vocabulary used everywhere
// people read it: the web app, the LINE cards, the activity log, the AI's data and
// the daily summary. The Sheet keeps its own short words (Videos.status,
// Uploads.status); this file turns them into what is true for a person:
//
//   Waiting for approval   planned for a day; nothing goes out without an OK
//   Scheduled              approved; goes out at its (effective) time
//   Uploading              being sent right now
//   Draft delivered        the platform has it as a DRAFT (TikTok inbox): a person
//                          still has to publish it in the app. Never "published",
//                          never green, until someone taps "It's public now".
//   Published              the platform said it is posted (or a person confirmed it)
//   Needs checking         the bot cannot know: a try was cut off, or the same file
//                          was posted before (held). A person looks first.
//   Failed                 the platform said no; nothing is there. Retry is safe.
//   Skipped                not sent on purpose (no account, rejected, on hold)
// plus "In the queue", "Gone from Drive" and "Practice" (nothing was really sent).
//
// Also here: when a video will really go out (postSlot) and what an approval
// covered (sigOf / sigChanges).

import { createHash } from 'node:crypto';
import { formatDay, isDayKey, isTime, addDays } from './dates.js';

export const PLATFORMS = ['youtube', 'tiktok', 'instagram', 'facebook'];
export const PLATFORM_NAME = { youtube: 'YouTube', tiktok: 'TikTok', instagram: 'Instagram', facebook: 'Facebook' };

/** tone: ok (green), warn (amber), bad (red), ink (busy), plain (grey). */
export const WORDS = {
  queued: { label: 'In the queue', tone: 'plain' },
  waiting: { label: 'Waiting for approval', tone: 'warn' },
  scheduled: { label: 'Scheduled', tone: 'ink' },
  uploading: { label: 'Uploading', tone: 'ink' },
  draft: { label: 'Draft delivered', tone: 'warn' },
  published: { label: 'Published', tone: 'ok' },
  checking: { label: 'Needs checking', tone: 'warn' },
  failed: { label: 'Failed', tone: 'bad' },
  skipped: { label: 'Skipped', tone: 'plain' },
  practice: { label: 'Practice', tone: 'plain' },
  missing: { label: 'Gone from Drive', tone: 'plain' },
};
/** One sentence per word, for the Help page and the AI. */
export const MEANING = {
  queued: 'In Drive, not planned for a day yet.',
  waiting: 'Planned for a day; nothing goes out until someone approves it.',
  scheduled: 'Approved; it goes out at the time shown.',
  uploading: 'Being sent to the platforms right now.',
  draft: 'The platform has it only as a draft (TikTok inbox) or as a private post (shown as "Posted privately"). Someone must publish it or make it public in the app, then tap "It\'s public now". It is not public yet.',
  published: 'The platform said it is posted, or a person checked and confirmed it.',
  checking: 'The bot cannot know for sure (a try was cut off, or the same file was posted before). A person looks first.',
  failed: 'The platform said no, so nothing is there. Retry is safe.',
  skipped: 'Not sent on purpose (rejected, no account connected, or uploads on hold).',
  practice: 'Practice mode: nothing was really sent.',
  missing: 'Its folder was removed from Drive.',
};

/**
 * Who can see a post the platform has, from the privacy word on its row:
 *   'draft'   a TikTok inbox draft (a person still has to post it in the app)
 *   'private' only the account (TikTok SELF_ONLY, YouTube "private")
 *   'limited' only friends or followers (TikTok MUTUAL_FOLLOW_FRIENDS, FOLLOWER_OF_CREATOR, FRIENDS)
 *   ''        public (YouTube "unlisted" counts as public: anyone with the link)
 */
export function audienceOf(u) {
  const p = String(u?.privacy || '').toLowerCase();
  if (p === 'draft') return 'draft';
  if (p === 'self_only' || p === 'private') return 'private';
  if (['mutual_follow_friends', 'follower_of_creator', 'friends', 'followers'].includes(p)) return 'limited';
  return '';
}
/** Sent, but not public: a person still has to publish it, or make it public, in the app. */
export const isDraft = (u) => u?.status === 'posted' && !!audienceOf(u) && !u.published_at;
/** Posted, but only the account can see it (not an inbox draft). */
const isPrivate = (u) => audienceOf(u) === 'private';
/** Posted for friends or followers only. */
const isLimited = (u) => audienceOf(u) === 'limited';
/**
 * Went out in practice mode: nothing was really sent, and once practice mode is off a person
 * may send it for real. Only rows written by practice mode count, never an old dry run.
 */
export const isPractice = (u) => u?.status === 'posted' && u.privacy === 'practice';
/**
 * Nothing was really sent (practice mode, or the server's DRY_RUN). A dry-run row is never
 * sent again by itself or by a plain Retry: only its words say "nothing sent".
 */
export const nothingSent = (u) => isPractice(u) || (u?.status === 'posted' && u.error === 'dry run');
/** Really out there and public (as far as anyone can tell). */
export const isPublished = (u) => u?.status === 'posted' && !isDraft(u) && !nothingSent(u);
/** The platform has the video in some form: sending it again would make a copy. */
export const isSent = (u) => ['posted', 'sending', 'unconfirmed'].includes(u?.status) && !nothingSent(u);

/** The word for one platform's row. `uploading`: the video is being uploaded right now. */
export function platformState(u, { uploading = false } = {}) {
  if (!u) return null;
  switch (u.status) {
    case 'sending': return uploading ? 'uploading' : 'checking';
    case 'unconfirmed': case 'held': return 'checking';
    case 'failed': return 'failed';
    case 'skipped': return 'skipped';
    case 'posted': return nothingSent(u) ? 'practice' : isDraft(u) ? 'draft' : 'published';
    default: return 'checking';
  }
}

/** "Draft delivered · finish in TikTok": the label, with the platform when it says what to do. */
export function platformLabel(u, key, p = u?.platform) {
  const name = PLATFORM_NAME[p] || p;
  if (key === 'draft') return isPrivate(u) ? `Posted privately · make it public in ${name}` : isLimited(u) ? `Friends/followers only · make it public in ${name}` : `Draft delivered · finish in ${name}`;
  if (key === 'checking' && u?.status === 'held') return 'Needs checking · posted before?';
  if (key === 'practice') return 'Practice · nothing sent';
  return WORDS[key]?.label || key;
}

/** What a person has to do about one platform, or ''. `account`: the connected account's name. */
export function platformTodo(u, key, account = '') {
  const name = PLATFORM_NAME[u?.platform] || u?.platform;
  const acct = account ? ` (${account})` : '';
  if (key === 'draft' && isPrivate(u)) return `Only the account can see it: make it public in ${u?.platform === 'youtube' ? 'YouTube Studio' : `the ${name} app`}${acct}, then tap "It's public now".`;
  if (key === 'draft' && isLimited(u)) return `Only friends or followers can see it: make it public in the ${name} app${acct}, then tap "It's public now".`;
  if (key === 'draft') return `Publish it in the ${name} app${acct}, then tap "It's public now".`;
  if (key === 'checking' && u?.status === 'held') return `${String(u.error || 'The same file was posted before').replace(/\.?$/, '.')} Look at it first; "Post anyway" sends it.`;
  if (key === 'checking') return `Check the ${name} account${acct}: tap "It is there" or "Post again".`;
  if (key === 'failed') return `${name} did not take it: "Retry" sends it again.`;
  return '';
}

const ORDER = ['checking', 'failed', 'draft', 'skipped', 'practice', 'published'];
const BEFORE = { queued: 'queued', proposed: 'waiting', approved: 'scheduled', uploading: 'uploading', rejected: 'skipped', missing: 'missing' };

/**
 * Everything true about one video, in the shared words:
 *   { key, label, tone, lines: [{ platform, key, label, tone, todo, url, at }], todo: [..] }
 * `ups`: its upload rows. `platforms`: the channel's platforms now. `accounts`: { youtube: 'name', ... }.
 * `hold`: uploads are on hold for its channel.
 */
export function videoState(v, ups = [], { platforms = [], accounts = {}, hold = false } = {}) {
  const uploading = v.status === 'uploading';
  const rows = new Map();
  for (const u of ups) if (u.video_id === v.id || !u.video_id) rows.set(u.platform, u);
  // Not finished (partial / failed / uploading): the channel's platforms now count too, so
  // a platform still to send shows. A posted video lists only what it was sent to: a
  // platform switched on later is not "missing" from an old post.
  const done = ['partial', 'failed'].includes(v.status);
  const list = done || uploading ? [...new Set([...platforms, ...rows.keys()])] : [...rows.keys()];
  const lines = list.filter((p) => PLATFORMS.includes(p)).map((p) => {
    const u = rows.get(p);
    const key = u ? platformState(u, { uploading }) : uploading ? 'uploading' : 'skipped';
    return {
      platform: p, key, label: u ? platformLabel(u, key) : uploading ? 'Waiting its turn' : 'Not sent yet', tone: WORDS[key].tone,
      todo: u ? platformTodo(u, key, accounts[p]) : done ? `Not sent to ${PLATFORM_NAME[p]} yet: "Retry" sends it.` : '',
      url: u?.url || '', at: u?.finished || u?.started || '', started: u?.started || '', status: u?.status || '',
      publishedBy: u?.published_by || '', publishedAt: u?.published_at || '',
    };
  });
  let key = BEFORE[v.status];
  let label = '';
  if (!key) {
    key = ORDER.find((k) => lines.some((l) => l.key === k)) || (v.status === 'posted' ? 'published' : 'failed');
    if (key === 'draft') {
      // an inbox draft and a private post are both "not public yet", said as what they are
      const d = lines.filter((l) => l.key === 'draft');
      const names = d.map((l) => PLATFORM_NAME[l.platform]).join(', ');
      const kinds = d.map((l) => audienceOf(rows.get(l.platform)));
      const out = kinds.every((k) => k === 'private') ? { label: `Posted privately · make it public in ${names}`, short: 'Private' }
        : kinds.every((k) => k === 'draft') ? { label: `Draft delivered · finish in ${names}`, short: 'Draft' }
          : { label: `Not public yet · finish in ${names}`, short: 'Not public' };
      return { key, label: out.label, short: out.short, tone: WORDS[key].tone, lines, todo: lines.map((l) => l.todo).filter(Boolean) };
    }
    if (key === 'practice') label = 'Practice · nothing sent';
    // published somewhere, and a platform was left out on purpose (no account, switched off later)
    if (key === 'skipped' && lines.some((l) => l.key === 'published')) {
      label = `Partly published · not sent to ${lines.filter((l) => l.key === 'skipped').map((l) => PLATFORM_NAME[l.platform]).join(', ')}`;
      return { key, label, short: 'Partly published', tone: 'warn', lines, todo: lines.map((l) => l.todo).filter(Boolean) };
    }
  }
  if (v.status === 'rejected') label = `Skipped · rejected${v.decided_by ? ` by ${v.decided_by}` : ''}`;
  if (v.status === 'approved' && hold) label = 'Scheduled · on hold';
  const todo = lines.map((l) => l.todo).filter(Boolean);
  if (v.status === 'proposed') todo.unshift('Approve or reject it.');
  return { key, label: label || WORDS[key].label, tone: WORDS[key].tone, lines, todo };
}

// ---- when it really goes out ---------------------------------------------------------
const pad = (n) => String(n).padStart(2, '0');
/** The hourly check runs on the hour: the first one at or after `t` ('13:30' -> 13:00 is too early, so '14:00'). */
function onTheHour(day, t) {
  const [h, m] = t.split(':').map(Number);
  const hh = m ? h + 1 : h;
  return hh >= 24 ? { day: addDays(day, 1), time: '00:00' } : { day, time: `${pad(hh)}:00` };
}
/** The next hourly check after `now` ('08:40' -> '09:00'; '09:00' -> '10:00'). */
function nextCheck(day, now) {
  const h = Number(now.slice(0, 2)) + 1;
  return h >= 24 ? { day: addDays(day, 1), time: '00:00' } : { day, time: `${pad(h)}:00` };
}

/**
 * When a planned video will really go out, if it is approved now (waiting) or as it is
 * (scheduled): { day, time, late, planned, text }. `late` means the planned time had
 * already passed, so it goes at the next hourly check. null when it is not planned.
 */
export function postSlot(v, { day: today, time: now }) {
  if (!['proposed', 'approved'].includes(v?.status) || !isDayKey(v.plan_date)) return null;
  const planned = isTime(v.plan_time) ? v.plan_time : '';
  // the same rule as Library.approve: a waiting video from an earlier day is approved for
  // TODAY at its planned time (late only if that time has passed today too)
  const base = v.status === 'proposed' && v.plan_date < today ? today : v.plan_date;
  const at = planned ? onTheHour(base, planned) : { day: base, time: '' };
  const passed = !planned || at.day < today || (at.day === today && at.time < now);
  const slot = passed ? { ...nextCheck(today, now), late: true } : { ...at, late: false };
  slot.planned = planned;
  slot.text = `${formatDay(slot.day, today)} ${slot.time}${slot.late && planned ? `, because ${base === today ? '' : `${formatDay(base, today)} `}${planned} had passed` : ''}`;
  return slot;
}

// ---- what an approval covered ---------------------------------------------------------
const h = (s) => createHash('sha256').update(String(s ?? '')).digest('base64url').slice(0, 12);
/** The parts of a video an approval is for, and how they are named when one changes. */
export const SIG_FIELDS = {
  file: 'the video file', title: 'the title', caption: 'the caption', hashtags: 'the hashtags', ai: 'the AI label', where: 'where it goes (platforms or accounts)',
  kids: 'the channel\'s "Made for kids" setting',
};
/** The channel's "Made for kids" setting as the approval fingerprint keeps it. */
const kidsOf = (ch) => ((ch?.isForKids ?? /^(yes|true|1|on)$/i.test(String(ch?.for_kids || '').trim())) ? 'yes' : 'no');
/**
 * A short fingerprint of each part: compared, never shown. The file counts by its Drive
 * id and, once known, its content (Drive's md5, or its modified time when there is no md5).
 */
export function sigOf(v, ch) {
  const content = v.md5 ? `m:${h(v.md5)}` : v.modified ? `t:${h(v.modified)}` : '';
  return {
    file: h(v.video_file_id), content, title: h(v.title), caption: h(v.caption), hashtags: h(v.hashtags), ai: h(v.ai),
    where: h((ch?.platformList || []).map((p) => `${p}:${ch[p] || ''}`).join(',')),
    kids: kidsOf(ch),
  };
}
/** Which parts changed since the approval `saved` (its sigOf as JSON). [] when nothing did (or nothing was saved). */
export function sigChanges(saved, v, ch) {
  let old;
  try { old = JSON.parse(String(saved || '')); } catch { return []; }
  if (!old || typeof old !== 'object') return [];
  const now = sigOf(v, ch);
  const out = [];
  // a content fingerprint only counts when both sides have one of the same kind
  const contentChanged = old.content && now.content && old.content[0] === now.content[0] && old.content !== now.content;
  if (old.file !== now.file || contentChanged) out.push('file');
  for (const k of ['title', 'caption', 'hashtags', 'ai', 'where']) if (old[k] !== undefined && old[k] !== now[k]) out.push(k);
  // an approval from before this setting existed was made with it off
  if ((old.kids || 'no') !== now.kids) out.push('kids');
  return out;
}
/**
 * The version a person is looking at, short enough for a LINE button (~31 characters):
 * 4 characters per part of sigOf, then the file's content ("m"/"t" and 5 characters, or
 * nothing while Drive has not told it yet). Carried by Approve on the card and the web.
 */
const VIEW_PARTS = ['file', 'title', 'caption', 'hashtags', 'ai', 'where'];
export function viewSig(v, ch) {
  const s = sigOf(v, ch);
  return `${VIEW_PARTS.map((k) => s[k].slice(0, 4)).join('')}.${s.content ? s.content[0] + s.content.slice(2, 7) : ''}`;
}
/**
 * What changed between the version a person saw (`seen`, a viewSig) and the video now.
 * [] when nothing did. A token that cannot be read counts as "everything changed".
 */
export function viewChanges(seen, v, ch) {
  const m = /^([A-Za-z0-9_-]{24})\.([mt][A-Za-z0-9_-]{5})?$/.exec(String(seen || ''));
  if (!m) return ['file'];
  const now = viewSig(v, ch);
  const out = VIEW_PARTS.filter((k, i) => m[1].slice(i * 4, i * 4 + 4) !== now.slice(i * 4, i * 4 + 4));
  const was = m[2] || '';
  const is = now.split('.')[1] || '';
  // the content counts when both sides know it the same way (learning the md5 later is not a change)
  if (was && is && was[0] === is[0] && was !== is && !out.includes('file')) out.unshift('file');
  return out;
}
/** "the caption and the title" */
export function sayChanges(keys) {
  const words = keys.map((k) => SIG_FIELDS[k] || k);
  return words.length <= 1 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}
