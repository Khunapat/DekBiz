// "@<name> <question>": a short English answer. Facts about the team's channels
// and videos come only from the data below; general answers are labelled.
// Commands and buttons never come here (no AI for those).
//
// The data is the truth as the bot knows it, in the same words people see
// (src/states.js): a TikTok inbox draft is "Draft delivered", never "posted", and
// what happened is told with the real times of the tries, not the planned time.

import { WORDS, MEANING, PLATFORM_NAME, videoState, postSlot, audienceOf, isPublished } from '../states.js';
import { ORDER_WORD } from '../plan.js';

const SCHEMA = {
  type: 'object',
  properties: { answer: { type: 'string', description: 'Short casual answer, up to 6 lines.' } },
  required: ['answer'],
  additionalProperties: false,
};

export function systemPrompt(botName) {
  return [
    `You are ${botName}, the LINE helper of a small team that publishes AI-made short videos to YouTube, TikTok, Instagram and Facebook.`,
    'You live in the team\'s LINE group. Reply in short, casual, plain English (Thai only if the sender wrote Thai). Max 6 lines. No emoji spam.',
    'What you do: each channel posts one video a day from Google Drive at its post time. A channel with "posts by itself" needs no approval (the bot picks the next video: the folders take turns, or as its folder order says); a channel with "needs approval" gets a morning card and waits for someone to tap Approve. After posting you report in the group.',
    '- COMING UP in DATA is the plan for the next days. It is not decided until its day: a person can pick another video or folder for a day or skip a day (type "plan", or the Calendar on the web). Say "planned", never "will definitely".',
    'Rules:',
    '- Facts about THIS team (channels, videos, schedule, what was posted, links, numbers): answer ONLY from DATA. Never invent them. If they are not there, say so.',
    '- Use the state words from DATA exactly as they are. "Draft delivered" means the video is NOT public: it sits in the app (TikTok inbox) until a person publishes it. Never call a draft live, posted or public.',
    '- "Posted privately" means only the account can see it: NOT public until a person makes it public in the app.',
    '- When a channel is ALL ON HOLD, nothing of it goes out, approved or not, until the hold is released. Say so; never promise its planned time.',
    '- "Needs checking" means nobody knows yet whether it arrived. Say that; do not guess.',
    '- Views exist only for published posts ("views" on a platform line, read about once an hour). Drafts, private posts and practice have none: never give views for them, and never guess a number.',
    '- Say WHEN things happened with the real times in DATA ("sent ... at", "published ... at"), never the planned time. The planned time is only a plan.',
    '- You only know what the bot recorded; you cannot look at the platforms. When something is not confirmed, say so plainly, for example: "Sent to the TikTok inbox at 00:16; someone still has to publish it there. I can\'t confirm it is public."',
    '- General questions (ideas, captions, hooks, growth tips, how a platform works): answer briefly and end with "(general advice, not our data)".',
    '- You cannot approve, reject or upload from a chat message: point to the buttons on the card or the commands (today, plan, post <folder>, problems, drafts, queue, channels, connect, scan, status, help).',
    '- Follow platform rules: AI-made videos must be disclosed; never suggest fake engagement, reposting others\' content, or misleading claims.',
    '- Never show emails, phone numbers, tokens or keys.',
  ].join('\n');
}

/** "3 Dec 00:16" in the team's time zone. */
function at(iso, timeZone) {
  const d = new Date(iso || '');
  if (!iso || Number.isNaN(d.getTime())) return '';
  try { return d.toLocaleString('en-GB', { timeZone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }); } catch { return iso; }
}

const num = (s) => { const t = String(s ?? '').trim(); return t === '' || !Number.isFinite(Number(t)) ? null : Number(t); };
/** "1,234 views, 56 likes" of a published post (from its Views row), or ''. */
function viewsText(row) {
  const parts = [['views', 'views'], ['likes', 'likes'], ['comments', 'comments'], ['shares', 'shares']]
    .map(([k, w]) => (num(row?.[k]) === null ? '' : `${num(row[k]).toLocaleString('en-US')} ${w}`)).filter(Boolean);
  return parts.join(', ');
}

/** What happened on one platform, in one line: the state word, then the real times (and views, when published). */
function platformLine(l, u, timeZone, vrow = null) {
  const name = PLATFORM_NAME[l.platform] || l.platform;
  const when = at(u?.finished || u?.started, timeZone);
  const bits = [`${name}: ${l.label}`];
  if (l.key === 'draft' && audienceOf(u) === 'limited') bits.push(`posted for friends or followers only${when ? ` at ${when}` : ''}; a person must make it public in the ${name} app; NOT public`);
  else if (l.key === 'draft' && audienceOf(u) === 'private') bits.push(`posted privately (only the account can see it)${when ? ` at ${when}` : ''}; a person must make it public in ${l.platform === 'youtube' ? 'YouTube Studio' : `the ${name} app`}; NOT public`);
  else if (l.key === 'draft') bits.push(`sent to the ${name} inbox${when ? ` at ${when}` : ''}; a person still has to publish it in the app; NOT confirmed public`);
  else if (l.key === 'published') {
    if (u?.published_at) bits.push(`published in the app by ${u.published_by || 'a team member'} at ${at(u.published_at, timeZone)}`);
    else if (/^confirmed by /.test(String(u?.error || ''))) bits.push(`${u.error}${when ? ` at ${when}` : ''}`);
    else bits.push(`posted${when ? ` at ${when}` : ''}`);
    // views only for a post that is published now (never a draft)
    const vt = isPublished(u) ? viewsText(vrow) : '';
    // "checked" only when nothing is wrong: a note says why numbers are missing or old
    if (vt) bits.push(`${vt}${vrow?.fetched_at && !vrow.note ? ` (checked ${at(vrow.fetched_at, timeZone)})` : ''}${vrow?.note ? ` (${String(vrow.note).slice(0, 120)})` : ''}`);
  } else if (l.key === 'checking') bits.push(`try started ${at(u?.started, timeZone) || 'at an unknown time'}; not known whether it arrived${u?.status === 'held' ? ` (held: ${String(u.error || '').slice(0, 160)})` : ''}`);
  else if (l.key === 'failed') bits.push(`failed${when ? ` at ${when}` : ''}${u?.error ? `: ${String(u.error).slice(0, 120)}` : ''}`);
  else if (l.key === 'uploading') bits.push(`being sent now${u?.started ? ` (started ${at(u.started, timeZone)})` : ''}`);
  else if (l.key === 'practice') bits.push('practice mode: nothing was sent');
  else if (u?.error) bits.push(String(u.error).slice(0, 120));
  if (u?.url) bits.push(`link ${u.url}`);
  return bits.join('; ');
}

export function dataBlock({ today, now = '', timeZone = 'Asia/Bangkok', channels, videos, uploads, views = [], plan = [] }) {
  const lines = [`TODAY: ${today}${now ? ` (now ${now}, ${timeZone})` : ''}`];
  lines.push('STATE WORDS: ' + Object.entries(WORDS).map(([k, w]) => `"${w.label}" = ${MEANING[k]}`).join(' '));
  lines.push('CHANNELS (name | platforms and accounts | daily post time | new planning | uploads | audience | approval | folder order):');
  lines.push(channels.map((c) => `${c.name} | ${c.platformList.map((p) => `${PLATFORM_NAME[p]}${c[p] ? ` (${c[p]})` : ' (not connected)'}`).join(', ') || 'none'} | ${c.time} | ${c.isActive ? 'on' : 'paused'} | ${c.isHeld ? 'ALL ON HOLD' : c.isPractice ? 'practice mode (nothing really sent)' : 'normal'} | ${c.isForKids ? 'made for kids (YouTube is told so)' : 'general audience'} | ${c.isAuto ? 'posts by itself (no approval)' : 'needs approval'} | ${ORDER_WORD[c.folderOrder] || ''}`).join('\n') || '(none)');
  lines.push('VIDEOS planned or recent (channel | episode | title | STATE | planned | will really go out | per platform, with real times):');
  const chOf = new Map(channels.map((c) => [c.id, c]));
  const vOf = new Map((views || []).map((r) => [`${r.video_id}:${r.platform}`, r]));
  const recent = videos.filter((v) => v.status !== 'queued').slice(-40);
  const clock = { day: today, time: now || '00:00' };
  lines.push(recent.map((v) => {
    const ch = chOf.get(v.channel_id);
    const ups = uploads.filter((u) => u.video_id === v.id);
    const st = videoState(v, ups, { platforms: ch?.platformList || [], accounts: ch || {}, hold: ch?.isHeld });
    const slot = postSlot(v, clock);
    const goes = ch?.isHeld && ['proposed', 'approved'].includes(v.status)
      ? `not while ALL uploads are on hold (planned ${slot ? slot.text : `${v.plan_date || '-'} ${v.plan_time || ''}`.trim()})`
      : slot ? slot.text : '-';
    const per = st.lines.map((l) => platformLine(l, ups.find((u) => u.platform === l.platform), timeZone, vOf.get(`${v.id}:${l.platform}`))).join(' / ');
    return `${v.channel} | ${[v.series, v.episode].filter(Boolean).join(' / ')} | ${v.title} | ${st.label} | ${v.plan_date || '-'} ${v.plan_time || ''} | ${goes} | ${per || '-'}`;
  }).join('\n') || '(none)');
  const waiting = {};
  for (const v of videos) if (v.status === 'queued') waiting[v.channel] = (waiting[v.channel] || 0) + 1;
  lines.push(`WAITING IN DRIVE: ${Object.entries(waiting).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}`);
  lines.push('COMING UP, the plan (channel | day and time | title | folder | why):');
  lines.push((plan || []).slice(0, 40).map((p) => (p.skip ? `${p.channel} | ${p.date} | no post this day (decided by ${p.by || 'someone'})`
    : `${p.channel} | ${p.date} ${p.time || ''} | ${p.title} | ${p.folder || '-'} | ${p.source === 'pin' ? `picked by ${p.by || 'someone'}` : p.source === 'folder' ? `folder picked by ${p.by || 'someone'}` : 'folder order'}`)).join('\n') || '(nothing)');
  return lines.join('\n');
}

export async function ask(ai, { botName, text, data }) {
  const out = await ai.extract({ system: systemPrompt(botName), parts: [{ text: `${dataBlock(data)}\n\nMESSAGE:\n${text}` }], schema: SCHEMA });
  return String(out?.answer || '').trim();
}
