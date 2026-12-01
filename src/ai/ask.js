// "@DekBiz <question>": a short English answer. Facts about the team's channels
// and videos come only from the data below; general answers are labelled.
// Commands and buttons never come here (no AI for those).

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
    'What you do: every morning you post today\'s videos from Google Drive for review; after someone taps Approve, you upload them at the planned time and report back.',
    'Rules:',
    '- Facts about THIS team (channels, videos, schedule, what was posted, links, numbers): answer ONLY from DATA. Never invent them. If they are not there, say so.',
    '- General questions (ideas, captions, hooks, growth tips, how a platform works): answer briefly and end with "(general advice, not our data)".',
    '- You cannot approve, reject or upload from a chat message: point to the buttons on the card or the commands (today, queue, channels, connect, scan, status, help).',
    '- Follow platform rules: AI-made videos must be disclosed; never suggest fake engagement, reposting others\' content, or misleading claims.',
    '- Never show emails, phone numbers, tokens or keys.',
  ].join('\n');
}

export function dataBlock({ today, channels, videos, uploads }) {
  const lines = [`TODAY: ${today}`, 'CHANNELS (name | platforms | post time | active):'];
  lines.push(channels.map((c) => `${c.name} | ${c.platformList.join(', ') || 'none'} | ${c.time} | ${c.isActive ? 'yes' : 'paused'}`).join('\n') || '(none)');
  lines.push('VIDEOS planned or recent (channel | episode | title | status | date time):');
  const recent = videos.filter((v) => v.status !== 'queued').slice(-40);
  lines.push(recent.map((v) => `${v.channel} | ${[v.series, v.episode].filter(Boolean).join(' / ')} | ${v.title} | ${v.status} | ${v.plan_date} ${v.plan_time}`).join('\n') || '(none)');
  const waiting = {};
  for (const v of videos) if (v.status === 'queued') waiting[v.channel] = (waiting[v.channel] || 0) + 1;
  lines.push(`WAITING IN DRIVE: ${Object.entries(waiting).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}`);
  lines.push('UPLOADS (video id | platform | status | url):');
  lines.push(uploads.slice(-30).map((u) => `${u.video_id} | ${u.platform} | ${u.status} | ${u.url}`).join('\n') || '(none)');
  return lines.join('\n');
}

export async function ask(ai, { botName, text, data }) {
  const out = await ai.extract({ system: systemPrompt(botName), parts: [{ text: `${dataBlock(data)}\n\nMESSAGE:\n${text}` }], schema: SCHEMA });
  return String(out?.answer || '').trim();
}
