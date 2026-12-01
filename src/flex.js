// LINE Flex cards for DekBiz (dark theme, mint accent, pill buttons).
// Every button is a postback, a date-time picker, a link or a typed command:
// tapping never costs an AI call, and replies to taps never cost a push.

import { formatDay } from './dates.js';
import { PLATFORMS, PLATFORM_NAME } from './library.js';

export const C = {
  bg: '#0C1112', panel: '#141B1D', panel2: '#1A2326', panel3: '#212C2F', ink: '#E7EFED', muted: '#8C9A98', faint: '#5B6A68', line: '#232E31',
  accent: '#8FD9C6', accentSoft: '#1C3631', onAccent: '#0C1715', heroA: '#9FE3D1', heroMid: '#7FD3BE', heroB: '#5FBFA9',
  bad: '#F07560', badSoft: '#3A201B', ok: '#78D18F', okSoft: '#1A3322', warn: '#E8B14A', warnSoft: '#382D15',
  channels: ['#8FD9C6', '#AC97EE', '#EFA064', '#78D18F', '#EA86B8', '#8EAEE6'],
};
export const PLATFORM_ICON = { youtube: '▶', tiktok: '♪', instagram: '◎', facebook: 'f' };

export function channelColor(name) {
  let h = 0;
  for (const ch of String(name || '')) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return C.channels[h % C.channels.length];
}

// The public https base of this service (preview images LINE downloads).
let ASSET_BASE = '';
export function setAssetBase(base) { ASSET_BASE = String(base || '').replace(/\/$/, ''); }
export const assetBase = () => ASSET_BASE;

// ---- primitives --------------------------------------------------------
export const textMsg = (text, quickReply) => ({ type: 'text', text: String(text).slice(0, 4900), ...(quickReply ? { quickReply } : {}) });
export const flex = (altText, contents, quickReply) => ({ type: 'flex', altText: String(altText).slice(0, 380), contents, ...(quickReply ? { quickReply } : {}) });
const t = (text, o = {}) => ({ type: 'text', text: String(text || ' ').slice(0, 2000), wrap: true, size: 'sm', color: C.ink, ...o });
const box = (layout, contents, o = {}) => ({ type: 'box', layout, contents: contents.filter(Boolean), ...o });
const filler = () => ({ type: 'filler' });

export const data = (a, fields = {}) => new URLSearchParams({ a, ...fields }).toString();
export const postback = (label, d, displayText) => ({ type: 'postback', label: label.slice(0, 20), data: d, ...(displayText ? { displayText: displayText.slice(0, 300) } : {}) });
export const timePicker = (label, d, { initial, min } = {}) => ({
  type: 'datetimepicker', label: label.slice(0, 20), data: d, mode: 'datetime',
  ...(initial ? { initial } : {}), ...(min ? { min } : {}),
});
export const say = (label, text) => ({ type: 'message', label: label.slice(0, 20), text });
export const link = (label, uri) => ({ type: 'uri', label: label.slice(0, 20), uri });
export function quickReply(actions) { return { items: actions.slice(0, 13).map((action) => ({ type: 'action', action })) }; }

function pill(action, kind = 'secondary') {
  const s = {
    primary: { color: C.onAccent, border: C.heroA },
    secondary: { bg: C.panel2, color: C.ink, border: C.line },
    danger: { bg: C.panel, color: C.bad, border: C.bad },
  }[kind];
  return box('vertical', [t(action.label, { align: 'center', weight: 'bold', color: s.color, wrap: false })], {
    action, borderColor: s.border, borderWidth: 'normal', cornerRadius: 'xxl', flex: 1,
    ...(s.bg ? { backgroundColor: s.bg } : { background: { type: 'linearGradient', angle: '90deg', startColor: C.heroA, endColor: C.heroB } }),
    paddingTop: '10px', paddingBottom: '10px', paddingStart: '10px', paddingEnd: '10px',
  });
}
/** Buttons two per row; `kinds` gives each one's style (default: first mint, rest grey). */
function buttonRows(actions, kinds = []) {
  const rows = [];
  for (let i = 0; i < actions.length; i += 2) {
    rows.push(box('horizontal', actions.slice(i, i + 2).map((a, j) => pill(a, kinds[i + j] || (i + j === 0 ? 'primary' : 'secondary'))), { spacing: 'sm' }));
  }
  return rows;
}
function chip(text, kind = 'plain') {
  const [bg, color] = { ok: [C.okSoft, C.ok], bad: [C.badSoft, C.bad], warn: [C.warnSoft, C.warn], accent: [C.accentSoft, C.accent], plain: [C.panel2, C.muted] }[kind] || [C.panel2, C.muted];
  return box('vertical', [t(text, { size: 'xxs', weight: 'bold', color, wrap: false })], {
    backgroundColor: bg, cornerRadius: 'xxl', paddingStart: '8px', paddingEnd: '8px', paddingTop: '3px', paddingBottom: '3px', flex: 0,
  });
}
const chips = (items, o = {}) => box('horizontal', items.filter(Boolean), { spacing: 'xs', ...o });
function hero({ kicker, title, sub }) {
  return box('vertical', [
    kicker ? t(kicker, { size: 'xxs', weight: 'bold', color: '#0C1715A6' }) : null,
    t(title, { size: 'lg', weight: 'bold', color: C.onAccent, margin: kicker ? 'xs' : undefined }),
    sub ? t(sub, { size: 'xs', color: '#0C1715CC', margin: 'xs' }) : null,
  ], { background: { type: 'linearGradient', angle: '135deg', startColor: C.heroA, centerColor: C.heroMid, endColor: C.heroB }, paddingAll: '18px' });
}
const stripe = (color) => box('vertical', [filler()], { height: '5px', backgroundColor: color, paddingAll: '0px' });
function bubble({ header, image, body = [], footer = [], size = 'kilo' }) {
  return {
    type: 'bubble', size,
    ...(header ? { header } : {}),
    ...(image ? { hero: image } : {}),
    body: box('vertical', body.length ? body : [t(' ')], { spacing: 'sm', backgroundColor: C.panel, paddingAll: '16px' }),
    ...(footer.length ? { footer: box('vertical', footer, { spacing: 'sm', backgroundColor: C.panel, paddingAll: '12px', paddingTop: '4px' }) } : {}),
    styles: { header: { backgroundColor: header?.backgroundColor || C.panel }, hero: { backgroundColor: C.panel }, body: { backgroundColor: C.panel }, footer: { backgroundColor: C.panel } },
  };
}
const carousel = (bubbles) => (bubbles.length === 1 ? bubbles[0] : { type: 'carousel', contents: bubbles.slice(0, 12) });

// ---- video cards ---------------------------------------------------------
export const STATUS = {
  queued: ['In the queue', 'plain'], proposed: ['Waiting for OK', 'warn'], approved: ['Approved', 'ok'], uploading: ['Uploading…', 'accent'],
  posted: ['Posted', 'ok'], partial: ['Partly posted', 'warn'], failed: ['Failed', 'bad'], rejected: ['Rejected', 'bad'], missing: ['Not in Drive', 'bad'],
};
const whenText = (v, today) => `${formatDay(v.plan_date, today) || '—'} ${v.plan_time || ''}`.trim();

/**
 * One video. `links` gives { thumb, watch } (signed URLs) when the public address is known.
 * `connected` = Set of platforms with an account; `platforms` = the channel's list.
 */
export function videoBubble(v, { today, platforms = [], connected = new Set(), links = null, results = [], buttons = true } = {}) {
  const [label, kind] = STATUS[v.status] || [v.status, 'plain'];
  const color = channelColor(v.channel);
  const byP = new Map(results.map((r) => [r.platform, r]));
  const pChips = platforms.length
    ? platforms.map((p) => {
      const r = byP.get(p);
      if (r) return chip(`${PLATFORM_ICON[p]} ${PLATFORM_NAME[p]}`, r.status === 'posted' ? 'ok' : r.status === 'failed' ? 'bad' : 'warn');
      return chip(`${PLATFORM_ICON[p]} ${PLATFORM_NAME[p]}${connected.has(p) ? '' : ' ⚠'}`, connected.has(p) ? 'accent' : 'warn');
    })
    : [chip('No platforms set', 'bad')];
  const missing = platforms.filter((p) => !connected.has(p));
  const body = [
    chips([chip(v.channel, 'accent'), chip(label, kind)]),
    v.series ? t(`${v.series} · ${v.episode}`, { size: 'xxs', color: C.muted, margin: 'md' }) : t(v.episode, { size: 'xxs', color: C.muted, margin: 'md' }),
    t(v.title || v.episode, { weight: 'bold', size: 'md' }),
    v.caption ? t(v.caption, { size: 'xs', color: C.muted, maxLines: 3 }) : null,
    v.hashtags ? t(v.hashtags, { size: 'xxs', color: C.accent, maxLines: 2 }) : null,
    box('vertical', chunk(pChips, 2).map((r) => chips(r)), { spacing: 'xs', margin: 'md' }),
    missing.length && !results.length ? t(`⚠ not connected: ${missing.map((p) => PLATFORM_NAME[p]).join(', ')}`, { size: 'xxs', color: C.warn }) : null,
    t(`🕐 ${whenText(v, today)}${v.ai === 'yes' ? '  ·  AI label on' : ''}`, { size: 'xs', color: C.ink, margin: 'md' }),
    v.decided_by && ['approved', 'rejected'].includes(v.status) ? t(`${label} by ${v.decided_by}`, { size: 'xxs', color: C.muted }) : null,
    v.note ? t(v.note, { size: 'xxs', color: C.muted }) : null,
  ];
  const image = links?.thumb ? { type: 'image', url: links.thumb, size: 'full', aspectRatio: '4:3', aspectMode: 'cover', ...(links.watch ? { action: link('Watch', links.watch) } : {}) } : undefined;
  return bubble({ header: image ? undefined : { ...stripe(color), backgroundColor: color }, image, body, footer: buttons ? videoButtons(v, { today, links }) : [] });
}

function videoButtons(v, { links }) {
  const id = v.id;
  const watch = links?.watch ? link('▶ Watch', links.watch) : null;
  const initial = v.plan_date && v.plan_time ? `${v.plan_date}T${v.plan_time}` : undefined;
  const time = timePicker('🕐 Change time', data('time', { v: id }), { initial });
  if (v.status === 'proposed' || v.status === 'queued') {
    return buttonRows([
      postback('✓ Approve', data('approve', { v: id }), `Approve: ${v.title || v.episode}`),
      postback('✗ Reject', data('reject', { v: id }), `Reject: ${v.title || v.episode}`),
      time, postback('⇄ Swap', data('swap', { v: id })), watch,
    ].filter(Boolean), ['primary', 'danger']);
  }
  if (v.status === 'approved') {
    return buttonRows([time, postback('⚡ Post now', data('now', { v: id }), `Post now: ${v.title || v.episode}`), postback('↩ Undo', data('undo', { v: id })), watch].filter(Boolean), ['secondary']);
  }
  if (v.status === 'rejected') return buttonRows([postback('↩ Undo reject', data('undo', { v: id }))], ['secondary']);
  if (v.status === 'partial' || v.status === 'failed') return buttonRows([postback('↻ Retry', data('retry', { v: id }), `Retry: ${v.title || v.episode}`), watch].filter(Boolean));
  return watch ? buttonRows([watch], ['secondary']) : [];
}

/** The 08:00 card: today's videos, one bubble each. */
export function reviewMessage(items, { today, skipped = 0 } = {}) {
  if (!items.length) return null;
  const n = items.length;
  const alt = `📺 ${n} video${n > 1 ? 's' : ''} to post ${formatDay(today, today).toLowerCase()}: tap Approve or Reject`;
  const intro = bubble({
    header: hero({ kicker: 'DekBiz · today', title: `${n} video${n > 1 ? 's' : ''} to post today`, sub: 'Approve, reject, change the time or swap' }),
    body: [
      ...items.map(({ video: v }) => box('horizontal', [
        t(v.plan_time || '—', { size: 'xs', color: C.accent, weight: 'bold', flex: 0 }),
        t(`${v.channel} · ${v.title || v.episode}`, { size: 'xs', margin: 'md', maxLines: 2 }),
      ], { margin: 'sm' })),
      t('Nothing is uploaded until someone taps Approve. Unanswered videos come back tomorrow.', { size: 'xxs', color: C.muted, margin: 'lg' }),
      skipped ? t(`${skipped} video${skipped > 1 ? 's' : ''} from yesterday went back to the queue (no answer).`, { size: 'xxs', color: C.warn }) : null,
    ],
  });
  return flex(alt, carousel([intro, ...items.slice(0, 11).map(({ video, ...o }) => videoBubble(video, { today, ...o }))]));
}

/** After a tap: the same video, updated, plus a short line on top. */
export function videoMessage(v, o, headline) {
  return flex(`${headline || ''} ${v.title || v.episode}`.trim(), videoBubble(v, o));
}

/** Pick another episode of the same channel. */
export function swapMessage(cur, options) {
  if (!options.length) return textMsg(`No other ${cur.channel} videos are waiting in Drive.`);
  return flex(`Swap ${cur.title || cur.episode} for…`, bubble({
    header: hero({ kicker: `DekBiz · ${cur.channel}`, title: 'Swap for which video?', sub: `Instead of: ${cur.title || cur.episode}` }),
    body: options.slice(0, 8).map((o, i) => box('horizontal', [
      box('vertical', [
        t(o.title || o.episode, { size: 'sm', weight: 'bold', maxLines: 2 }),
        t([o.series, o.episode].filter(Boolean).join(' · '), { size: 'xxs', color: C.muted }),
      ], { flex: 1 }),
      t('Pick ›', { size: 'xs', color: C.accent, weight: 'bold', flex: 0 }),
    ], { action: postback('Pick', data('pick', { v: cur.id, o: o.id }), `Swap to: ${o.title || o.episode}`), paddingAll: '8px', cornerRadius: 'md', backgroundColor: C.panel2, margin: i ? 'sm' : undefined, alignItems: 'center' })),
  }));
}

/** After uploading: what went where. reports = [{ video, results }] */
export function reportMessage(reports) {
  const bubbles = reports.map(({ video: v, results }) => {
    const [label, kind] = STATUS[v.status] || [v.status, 'plain'];
    const rows = results.map((r) => box('horizontal', [
      t(`${PLATFORM_ICON[r.platform]} ${PLATFORM_NAME[r.platform]}`, { size: 'sm', weight: 'bold', flex: 3 }),
      t(r.status === 'posted' ? '✓ posted' : r.status === 'skipped' ? '– skipped' : '✗ failed', { size: 'xs', flex: 2, color: r.status === 'posted' ? C.ok : r.status === 'skipped' ? C.warn : C.bad, align: 'end' }),
    ], { margin: 'md', ...(r.url ? { action: link('Open', r.url) } : {}) }));
    const notes = results.filter((r) => r.error || r.note).map((r) => t(`${PLATFORM_NAME[r.platform]}: ${r.note || r.error}`, { size: 'xxs', color: r.status === 'posted' ? C.muted : C.warn }));
    const links = results.filter((r) => r.url).slice(0, 4).map((r) => link(`Open ${PLATFORM_NAME[r.platform]}`, r.url));
    const retry = ['partial', 'failed'].includes(v.status) ? [postback('↻ Retry', data('retry', { v: v.id }), `Retry: ${v.title || v.episode}`)] : [];
    return bubble({
      header: { ...stripe(kind === 'ok' ? C.ok : kind === 'bad' ? C.bad : C.warn), backgroundColor: kind === 'ok' ? C.ok : kind === 'bad' ? C.bad : C.warn },
      body: [chips([chip(v.channel, 'accent'), chip(label, kind)]), t(v.title || v.episode, { weight: 'bold', size: 'md', margin: 'md' }), ...rows, ...notes],
      footer: buttonRows([...retry, ...links].slice(0, 4), retry.length ? ['primary'] : ['secondary', 'secondary', 'secondary', 'secondary']),
    });
  });
  const posted = reports.filter((r) => r.video.status === 'posted').length;
  const alt = `📤 Upload report: ${posted}/${reports.length} posted everywhere`;
  return flex(alt, carousel(bubbles));
}

/** Channels: platforms (tap to switch on/off), time, connect links. */
export function channelsMessage(list, { connectLink = null } = {}) {
  if (!list.length) return textMsg('No channels yet. Make a folder per channel inside the DekBiz Drive folder, then type "@DekBiz scan".');
  return flex(`Channels: ${list.map((c) => c.channel.name).join(', ')}`, carousel(list.map(({ channel: ch, connected, queued }) => {
    const rows = PLATFORMS.map((p) => {
      const on = ch.platformList.includes(p);
      const acct = connected[p];
      return box('horizontal', [
        t(`${on ? '●' : '○'} ${PLATFORM_NAME[p]}`, { size: 'sm', weight: 'bold', color: on ? C.ink : C.faint, flex: 3 }),
        t(acct ? acct : on ? 'not connected' : 'off', { size: 'xxs', color: acct ? C.ok : on ? C.warn : C.faint, flex: 3, align: 'end', maxLines: 1 }),
      ], { margin: 'md', action: postback(PLATFORM_NAME[p], data('plat', { c: ch.id, p }), `${on ? 'Turn off' : 'Turn on'} ${PLATFORM_NAME[p]} for ${ch.name}`) });
    });
    const connects = connectLink ? ch.platformList.filter((p) => !connected[p]).map((p) => link(`Connect ${PLATFORM_NAME[p]}`, connectLink(ch, p))) : [];
    return bubble({
      header: hero({ kicker: 'DekBiz · channel', title: ch.name, sub: `${queued} waiting in Drive · posts at ${ch.time}${ch.isActive ? '' : ' · PAUSED'}` }),
      body: [t('Tap a platform to switch it on or off', { size: 'xxs', color: C.muted }), ...rows],
      footer: buttonRows([
        ...connects,
        timePickerTime('🕐 Post time', data('ctime', { c: ch.id }), ch.time),
        postback(ch.isActive ? '⏸ Pause' : '▶ Resume', data('active', { c: ch.id })),
      ].slice(0, 6), connects.map(() => 'primary').concat(['secondary', 'secondary'])),
    });
  })));
}
const timePickerTime = (label, d, initial) => ({ type: 'datetimepicker', label, data: d, mode: 'time', ...(initial ? { initial } : {}) });

/** Connect accounts: one link per channel x platform not yet connected. */
export function connectMessage(rows) {
  if (!rows.length) return textMsg('Every platform of every channel is connected ✓');
  return flex('Connect platform accounts', bubble({
    header: hero({ kicker: 'DekBiz · connect', title: 'Connect accounts', sub: 'Opens in your browser. Links work for 30 minutes.' }),
    body: rows.slice(0, 12).map(({ channel, platform, url, ready }) => box('horizontal', [
      t(`${channel.name} · ${PLATFORM_NAME[platform]}`, { size: 'sm', flex: 1, weight: 'bold' }),
      t(ready ? 'Connect ›' : 'app not set up', { size: 'xs', flex: 0, color: ready ? C.accent : C.warn, weight: 'bold' }),
    ], { margin: 'md', paddingAll: '8px', cornerRadius: 'md', backgroundColor: C.panel2, ...(ready ? { action: link('Connect', url) } : {}) })),
  }));
}

/** What's waiting in Drive per channel. */
export function queueMessage(list, today) {
  if (!list.length) return textMsg('Nothing found in Drive yet.');
  return flex('Queue', bubble({
    header: hero({ kicker: 'DekBiz · queue', title: 'Waiting in Drive', sub: `${list.reduce((n, x) => n + x.queued.length, 0)} videos` }),
    body: list.flatMap(({ channel, queued, planned }, i) => [
      box('horizontal', [t(channel.name, { weight: 'bold', flex: 1 }), t(`${queued.length} waiting`, { size: 'xs', color: C.muted, flex: 0 })], { margin: i ? 'xl' : undefined }),
      ...planned.map((v) => t(`• ${formatDay(v.plan_date, today)} ${v.plan_time} · ${v.title || v.episode} (${(STATUS[v.status] || [v.status])[0]})`, { size: 'xs', color: C.accent })),
      ...queued.slice(0, 3).map((v) => t(`• next: ${v.title || v.episode}`, { size: 'xs', color: C.muted })),
    ]),
  }));
}

export function statusMessage({ push, ai, members, drive, channels }) {
  const pct = push.limit ? Math.round((push.used / push.limit) * 100) : 0;
  return flex(`Status: ${push.used}/${push.limit} pushes`, bubble({
    header: hero({ kicker: 'DekBiz · status', title: 'Bot status' }),
    body: [
      t(`LINE pushes this month: ${push.used} / ${push.limit} (${pct}%)`, { size: 'sm' }),
      t('Daily posts stop at 90%; replies to taps are always free.', { size: 'xxs', color: C.muted }),
      t(`AI: ${ai.label}${ai.resting ? ' (resting)' : ''}`, { size: 'sm', margin: 'md' }),
      t(`Drive: ${drive}`, { size: 'sm' }),
      t(`Channels: ${channels}`, { size: 'sm' }),
      t(`Team members seen: ${members}`, { size: 'sm' }),
    ],
  }));
}

export function infoMessage({ title, sub, lines = [], steps = [], buttons = [], tone = 'hero' }) {
  const header = tone === 'warn'
    ? box('vertical', [t(title, { size: 'lg', weight: 'bold' }), sub ? t(sub, { size: 'xs', color: C.muted, margin: 'xs' }) : null], { backgroundColor: C.warnSoft, paddingAll: '18px' })
    : hero({ kicker: 'DekBiz', title, sub });
  return flex(`${title}${sub ? ' · ' + sub : ''}`, bubble({
    header,
    body: [
      ...lines.map((l) => t(l, { size: 'sm' })),
      ...steps.map((st, i) => box('horizontal', [
        t(String(i + 1), { size: 'xs', weight: 'bold', color: C.accent, flex: 0 }),
        t(st.text, { size: 'sm', margin: 'md', flex: 1, color: st.cmd ? C.accent : C.ink, weight: st.cmd ? 'bold' : 'regular' }),
      ], { margin: 'md', paddingAll: '6px', cornerRadius: 'md', ...(st.cmd ? { action: say(st.text.slice(0, 20), st.cmd), backgroundColor: C.panel2 } : {}) })),
    ],
    footer: buttons.length ? buttonRows(buttons.slice(0, 4)) : [],
  }));
}

export function helpMessage(botName, { boardUrl = '' } = {}) {
  const b = `@${botName}`;
  return infoMessage({
    title: `Talk to ${b} like this`, sub: 'Normal chat is ignored; tap buttons any time',
    steps: [
      { text: `${b} today`, cmd: `${b} today` },
      { text: `${b} queue`, cmd: `${b} queue` },
      { text: `${b} channels`, cmd: `${b} channels` },
      { text: `${b} connect`, cmd: `${b} connect` },
      { text: `${b} scan (re-read Drive)`, cmd: `${b} scan` },
      { text: `${b} status`, cmd: `${b} status` },
      { text: `${b} <any question>` },
    ],
    buttons: boardUrl ? [link('Open the board', boardUrl)] : [],
  });
}

function chunk(list, n) { const out = []; for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n)); return out; }
