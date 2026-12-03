// LINE Flex cards. Same look as the web app: cream and white, dark ink text,
// pill buttons. The system itself has no colour; colour belongs to channels:
// every card about a channel starts with a band in that channel's colour with
// the channel's name on it, so one look says which channel a message is about.
//
// Every button is a postback, a date-time picker, a link or a typed command:
// tapping never costs an AI call, and replies to taps never cost a push.
// Each card ends with the system's name and an "Open on the web" link to the
// matching page.

import { formatDay } from './dates.js';
import { PLATFORMS, PLATFORM_NAME } from './library.js';
import { makeBrand } from './brand.js';
import { textOn, normalizeColor } from './colors.js';
import { explain } from './health.js';

export const C = {
  bg: '#FDFCF4', panel: '#FFFFFF', panel2: '#F4F5EE', ink: '#1F2430', muted: '#5F6B5B', faint: '#8E9A8B', line: '#DFE4D8',
  onInk: '#FDFCF4',
  bad: '#C8462F', badSoft: '#FBE7E2', ok: '#2F8F3A', okSoft: '#E2F3E0', warn: '#9A6614', warnSoft: '#FBF1DC',
  noColor: '#55606E', // a channel whose colour is not known yet
};
export const PLATFORM_ICON = { youtube: '▶', tiktok: '♪', instagram: '◎', facebook: 'f' };

// ---- set once at start-up ----------------------------------------------
// The public https base of this service (preview images LINE downloads).
let ASSET_BASE = '';
export function setAssetBase(base) { ASSET_BASE = String(base || '').replace(/\/$/, ''); }
export const assetBase = () => ASSET_BASE;

let BRAND = makeBrand({});
let WEB = () => '';
/** `brand`: from src/brand.js. `web(path)`: the web app's address for a page ('' = overview), or ''. */
export function configure({ brand, web } = {}) {
  if (brand) BRAND = brand;
  if (web) WEB = web;
}
export const brandOf = () => BRAND;
const webUrl = (path = '') => { try { return WEB(path) || ''; } catch { return ''; } };
const colorOf = (c) => normalizeColor(c) || C.noColor;

// ---- primitives --------------------------------------------------------
export const textMsg = (text, quickReply) => ({ type: 'text', text: String(text).slice(0, 4900), ...(quickReply ? { quickReply } : {}) });
export const flex = (altText, contents, quickReply) => ({ type: 'flex', altText: String(altText).slice(0, 380), contents, ...(quickReply ? { quickReply } : {}) });
const t = (text, o = {}) => ({ type: 'text', text: String(text || ' ').slice(0, 2000), wrap: true, size: 'sm', color: C.ink, ...o });
const box = (layout, contents, o = {}) => ({ type: 'box', layout, contents: contents.filter(Boolean), ...o });
const filler = () => ({ type: 'filler' });
const dot = (color, size = '10px') => box('vertical', [filler()], { width: size, height: size, cornerRadius: 'xxl', backgroundColor: color, flex: 0 });
const sep = (margin = 'md') => ({ type: 'separator', color: C.line, margin });

export const data = (a, fields = {}) => new URLSearchParams({ a, ...fields }).toString();
export const postback = (label, d, displayText) => ({ type: 'postback', label: label.slice(0, 20), data: d, ...(displayText ? { displayText: displayText.slice(0, 300) } : {}) });
export const timePicker = (label, d, { initial, min } = {}) => ({
  type: 'datetimepicker', label: label.slice(0, 20), data: d, mode: 'datetime',
  ...(initial ? { initial } : {}), ...(min ? { min } : {}),
});
const timePickerTime = (label, d, initial) => ({ type: 'datetimepicker', label: label.slice(0, 20), data: d, mode: 'time', ...(initial ? { initial } : {}) });
export const say = (label, text) => ({ type: 'message', label: label.slice(0, 20), text });
export const link = (label, uri) => ({ type: 'uri', label: label.slice(0, 20), uri });
export function quickReply(actions) { return { items: actions.slice(0, 13).map((action) => ({ type: 'action', action })) }; }

/** Pill button. primary = dark ink, secondary = soft grey, danger = red outline. */
function pill(action, kind = 'secondary') {
  const s = {
    primary: { bg: C.ink, color: C.onInk, border: C.ink },
    secondary: { bg: C.panel2, color: C.ink, border: C.line },
    danger: { bg: C.panel, color: C.bad, border: C.bad },
  }[kind];
  return box('vertical', [t(action.label, { align: 'center', weight: 'bold', color: s.color, wrap: false })], {
    action, backgroundColor: s.bg, borderColor: s.border, borderWidth: 'normal', cornerRadius: 'xxl', flex: 1,
    paddingTop: '10px', paddingBottom: '10px', paddingStart: '10px', paddingEnd: '10px',
  });
}
/** Buttons two per row; `kinds` gives each one's style (default: first dark, rest grey). */
function buttonRows(actions, kinds = []) {
  const rows = [];
  for (let i = 0; i < actions.length; i += 2) {
    rows.push(box('horizontal', actions.slice(i, i + 2).map((a, j) => pill(a, kinds[i + j] || (i + j === 0 ? 'primary' : 'secondary'))), { spacing: 'sm' }));
  }
  return rows;
}
/** Small status tag. */
function tag(text, kind = 'plain') {
  const [bg, color, border] = {
    ok: [C.okSoft, C.ok], bad: [C.badSoft, C.bad], warn: [C.warnSoft, C.warn], plain: [C.panel2, C.muted, C.line], ink: [C.panel2, C.ink, C.line],
  }[kind] || [C.panel2, C.muted, C.line];
  return box('vertical', [t(text, { size: 'xxs', weight: 'bold', color, wrap: false })], {
    backgroundColor: bg, cornerRadius: 'xxl', paddingStart: '9px', paddingEnd: '9px', paddingTop: '3px', paddingBottom: '3px', flex: 0,
    ...(border ? { borderColor: border, borderWidth: 'light' } : {}),
  });
}
const tags = (items, o = {}) => box('horizontal', items.filter(Boolean), { spacing: 'xs', ...o });

/** The channel band: the channel's colour, its name, and a short word on the right. */
function band(channel, color, right = '') {
  const bg = colorOf(color);
  const fg = textOn(bg);
  return box('horizontal', [
    t(channel || 'Channel', { weight: 'bold', size: 'md', color: fg, flex: 1, wrap: false }),
    right ? t(right, { size: 'xs', color: fg, flex: 0, align: 'end', gravity: 'center', wrap: false }) : null,
  ], { backgroundColor: bg, paddingTop: '12px', paddingBottom: '12px', paddingStart: '16px', paddingEnd: '16px', spacing: 'md' });
}
/** Header of a card that is about the whole system, not one channel: cream, dark ink. */
function plainHeader({ kicker, title, sub, tone = '' }) {
  return box('vertical', [
    t(kicker || BRAND.name, { size: 'xxs', weight: 'bold', color: C.muted }),
    t(title, { size: 'lg', weight: 'bold', color: C.ink, margin: 'xs' }),
    sub ? t(sub, { size: 'xs', color: C.muted, margin: 'xs' }) : null,
  ], { backgroundColor: tone === 'warn' ? C.warnSoft : C.bg, paddingAll: '16px', paddingBottom: '12px' });
}
/** Last row of every card: the system's name, and a link to the matching web page. */
function webRow(path) {
  const url = path === null ? '' : webUrl(path || '');
  return box('horizontal', [
    t(BRAND.name, { size: 'xxs', color: C.faint, flex: 1, gravity: 'center', wrap: false }),
    url ? t('Open on the web ›', { size: 'xs', weight: 'bold', color: C.ink, flex: 0, align: 'end', action: link('Open on the web', url) }) : null,
  ], { margin: 'md', paddingTop: '4px' });
}
function bubble({ header, image, body = [], footer = [], web = '', size = 'kilo' }) {
  const foot = [...footer, webRow(web)];
  return {
    type: 'bubble', size,
    ...(header ? { header } : {}),
    ...(image ? { hero: image } : {}),
    body: box('vertical', body.length ? body : [t(' ')], { spacing: 'sm', backgroundColor: C.panel, paddingAll: '16px' }),
    footer: box('vertical', foot, { spacing: 'sm', backgroundColor: C.panel, paddingAll: '12px', paddingTop: '4px' }),
    styles: {
      header: { backgroundColor: header?.backgroundColor || C.bg }, hero: { backgroundColor: C.panel },
      body: { backgroundColor: C.panel }, footer: { backgroundColor: C.panel },
    },
  };
}
const carousel = (bubbles) => (bubbles.length === 1 ? bubbles[0] : { type: 'carousel', contents: bubbles.slice(0, 12) });
function chunk(list, n) { const out = []; for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n)); return out; }
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// ---- video cards ---------------------------------------------------------
/** Status in plain words, and the tag colour. */
export const STATUS = {
  queued: ['In the queue', 'plain'], proposed: ['Waiting for OK', 'warn'], approved: ['Approved', 'ok'], uploading: ['Posting now…', 'ink'],
  posted: ['Posted', 'ok'], partial: ['Partly posted', 'warn'], failed: ['Not posted', 'bad'], rejected: ['Rejected', 'bad'], missing: ['Gone from Drive', 'bad'],
};
const RESULT = { posted: ['posted ✓', 'ok'], failed: ['failed ✗', 'bad'], skipped: ['skipped', 'warn'], unconfirmed: ['not sure', 'warn'], sending: ['sending…', 'ink'] };
const whenText = (v, today) => `${formatDay(v.plan_date, today) || '—'} ${v.plan_time || ''}`.trim();
const plainOf = (r) => r.plain || (r.status === 'posted' ? '' : explain(r.error || '', r.platform).plain);

/**
 * One video. `color` is its channel's colour. `links` gives { thumb, watch }
 * (signed URLs) when the public address is known. `connected` = Set of platforms
 * with an account; `platforms` = the channel's list.
 */
export function videoBubble(v, { today, color = '', platforms = [], connected = new Set(), links = null, results = [], buttons = true } = {}) {
  const [label, kind] = STATUS[v.status] || [v.status, 'plain'];
  const byP = new Map(results.map((r) => [r.platform, r]));
  const pTags = platforms.length
    ? platforms.map((p) => {
      const r = byP.get(p);
      if (r) return tag(`${PLATFORM_NAME[p]} ${(RESULT[r.status] || [r.status])[0]}`, (RESULT[r.status] || [, 'warn'])[1]);
      return tag(`${PLATFORM_NAME[p]}${connected.has(p) ? '' : ' ⚠'}`, connected.has(p) ? 'ink' : 'warn');
    })
    : [tag('No platforms set', 'bad')];
  const missing = platforms.filter((p) => !connected.has(p));
  const problems = results.filter((r) => r.status !== 'posted');
  const body = [
    tags([tag(label, kind), v.ai === 'yes' ? tag('AI label on', 'plain') : null]),
    t(v.title || v.episode, { weight: 'bold', size: 'md', margin: 'md' }),
    t(v.series ? `${v.series} · ${v.episode}` : v.episode, { size: 'xxs', color: C.muted }),
    v.caption ? t(v.caption, { size: 'xs', color: C.muted, maxLines: 3, margin: 'sm' }) : null,
    v.hashtags ? t(v.hashtags, { size: 'xxs', color: C.faint, maxLines: 2 }) : null,
    box('horizontal', [t('Posts', { size: 'xs', color: C.muted, flex: 0 }), t(whenText(v, today), { size: 'xs', weight: 'bold', margin: 'md' })], { margin: 'md' }),
    box('vertical', chunk(pTags, 2).map((r) => tags(r)), { spacing: 'xs', margin: 'sm' }),
    missing.length && !results.length ? t(`Not connected yet: ${missing.map((p) => PLATFORM_NAME[p]).join(', ')}`, { size: 'xxs', color: C.warn }) : null,
    ...problems.slice(0, 4).map((r) => t(`${PLATFORM_NAME[r.platform]}: ${plainOf(r)}`, { size: 'xxs', color: r.status === 'failed' ? C.bad : C.warn })),
    v.decided_by && ['approved', 'rejected'].includes(v.status) ? t(`${label} by ${v.decided_by}`, { size: 'xxs', color: C.muted }) : null,
    v.note ? t(v.note, { size: 'xxs', color: C.muted }) : null,
  ];
  const image = links?.thumb ? { type: 'image', url: links.thumb, size: 'full', aspectRatio: '4:3', aspectMode: 'cover', ...(links.watch ? { action: link('Watch', links.watch) } : {}) } : undefined;
  return bubble({
    header: band(v.channel, color, label), image, body,
    footer: buttons ? videoButtons(v, { links, results }) : [], web: `/video/${v.id}`,
  });
}

function videoButtons(v, { links, results = [] }) {
  const id = v.id;
  const name = v.title || v.episode;
  const watch = links?.watch ? link('▶ Watch', links.watch) : null;
  const initial = v.plan_date && v.plan_time ? `${v.plan_date}T${v.plan_time}` : undefined;
  const time = timePicker('🕐 Change time', data('time', { v: id }), { initial });
  if (v.status === 'proposed' || v.status === 'queued') {
    return buttonRows([
      postback('✓ Approve', data('approve', { v: id }), `Approve: ${name}`),
      postback('✗ Reject', data('reject', { v: id }), `Reject: ${name}`),
      time, postback('⇄ Swap', data('swap', { v: id })), watch,
    ].filter(Boolean), ['primary', 'danger']);
  }
  if (v.status === 'approved') {
    return buttonRows([time, postback('⚡ Post now', data('now', { v: id }), `Post now: ${name}`), postback('↩ Undo', data('undo', { v: id })), watch].filter(Boolean), ['secondary']);
  }
  if (v.status === 'rejected') return buttonRows([postback('↩ Undo reject', data('undo', { v: id }))], ['secondary']);
  if (v.status === 'partial' || v.status === 'failed') return buttonRows([...retryButtons(v, results), watch].filter(Boolean), retryKinds(results));
  return watch ? buttonRows([watch], ['secondary']) : [];
}

const unsure = (results) => results.some((r) => ['unconfirmed', 'sending'].includes(r.status));
/** Which tries the person is looking at: "tiktok@<started>,instagram@<started>". "Post again" re-sends only these. */
export const checkedTries = (results) => results.filter((r) => ['unconfirmed', 'sending'].includes(r.status)).map((r) => `${r.platform}@${r.started || ''}`).join(',');
const retryable = (results) => !results.length || results.some((r) => ['failed', 'skipped'].includes(r.status));
/** Retry for what failed; for an unconfirmed platform the person first says whether the video is there. */
function retryButtons(v, results) {
  const name = v.title || v.episode;
  return [
    retryable(results) ? postback('↻ Retry', data('retry', { v: v.id }), `Retry: ${name}`) : null,
    unsure(results) ? postback('✓ It is there', data('confirm', { v: v.id, t: checkedTries(results) }), `It is there: ${name}`) : null,
    unsure(results) ? postback('↻ Post again', data('again', { v: v.id, t: checkedTries(results) }), `Post again: ${name}`) : null,
  ].filter(Boolean);
}
const retryKinds = (results) => (retryable(results) ? ['primary'] : ['primary', 'danger']);

/** The morning card: today's videos, one bubble each. `items`: [{ video, color, ... }] */
export function reviewMessage(items, { today, skipped = 0 } = {}) {
  if (!items.length) return null;
  const n = items.length;
  const alt = `📺 ${plural(n, 'video')} to post ${formatDay(today, today).toLowerCase()}: tap Approve or Reject`;
  const intro = bubble({
    header: plainHeader({ kicker: BRAND.kicker('today'), title: `${plural(n, 'video')} to post today`, sub: 'Approve, reject, change the time or swap' }),
    body: [
      ...items.map(({ video: v, color }) => box('horizontal', [
        dot(colorOf(color)),
        t(v.plan_time || '—', { size: 'xs', weight: 'bold', flex: 0, margin: 'md' }),
        t(`${v.channel} · ${v.title || v.episode}`, { size: 'xs', margin: 'md', maxLines: 2 }),
      ], { margin: 'sm', alignItems: 'center' })),
      t('Nothing is uploaded until someone taps Approve. Unanswered videos come back tomorrow.', { size: 'xxs', color: C.muted, margin: 'lg' }),
      skipped ? t(`${plural(skipped, 'video')} from yesterday went back to the queue (no answer).`, { size: 'xxs', color: C.warn }) : null,
    ],
    web: '',
  });
  return flex(alt, carousel([intro, ...items.slice(0, 11).map(({ video, ...o }) => videoBubble(video, { today, ...o }))]));
}

/** After a tap: the same video, updated, plus a short line on top. */
export function videoMessage(v, o, headline) {
  return flex(`${headline || ''} ${v.title || v.episode}`.trim(), videoBubble(v, o));
}

/** Pick another episode of the same channel. */
export function swapMessage(cur, options, { color = '' } = {}) {
  if (!options.length) return textMsg(`No other ${cur.channel} videos are waiting in Drive.`);
  return flex(`Swap ${cur.title || cur.episode} for…`, bubble({
    header: band(cur.channel, color, 'Swap'),
    body: [
      t('Swap for which video?', { weight: 'bold', size: 'md' }),
      t(`Instead of: ${cur.title || cur.episode}`, { size: 'xs', color: C.muted }),
      ...options.slice(0, 8).map((o, i) => box('horizontal', [
        box('vertical', [
          t(o.title || o.episode, { size: 'sm', weight: 'bold', maxLines: 2 }),
          t([o.series, o.episode].filter(Boolean).join(' · '), { size: 'xxs', color: C.muted }),
        ], { flex: 1 }),
        t('Pick ›', { size: 'xs', weight: 'bold', flex: 0 }),
      ], {
        action: postback('Pick', data('pick', { v: cur.id, o: o.id }), `Swap to: ${o.title || o.episode}`), paddingAll: '10px', cornerRadius: 'md',
        backgroundColor: C.panel2, margin: i ? 'sm' : 'md', alignItems: 'center',
      })),
    ],
    web: `/channel/${cur.channel_id || ''}`,
  }));
}

/**
 * After uploading: what went where. reports = [{ video, channel, results }].
 * A platform that failed gets a plain sentence saying why, then the platform's own words.
 */
export function reportMessage(reports) {
  const bubbles = reports.map(({ video: v, channel, results }) => {
    const [label, kind] = STATUS[v.status] || [v.status, 'plain'];
    const rows = results.flatMap((r) => {
      const [word, k] = RESULT[r.status] || [r.status, 'warn'];
      const why = plainOf(r);
      const raw = r.status === 'posted' ? (r.note || '') : (r.error || '');
      return [
        box('horizontal', [
          t(PLATFORM_NAME[r.platform], { size: 'sm', weight: 'bold', flex: 1 }),
          t(word, { size: 'xs', weight: 'bold', flex: 0, color: k === 'ok' ? C.ok : k === 'bad' ? C.bad : C.warn, align: 'end' }),
        ], { margin: 'md', ...(r.url ? { action: link('Open', r.url) } : {}) }),
        r.status !== 'posted' && why ? t(why, { size: 'xs', color: C.ink }) : null,
        raw && raw !== why ? t(r.status === 'posted' ? raw : `${PLATFORM_NAME[r.platform]} said: ${raw}`, { size: 'xxs', color: C.muted, maxLines: 4 }) : null,
      ];
    });
    const links = results.filter((r) => r.url).slice(0, 4).map((r) => link(`Open ${PLATFORM_NAME[r.platform]}`, r.url));
    const retry = ['partial', 'failed'].includes(v.status) ? retryButtons(v, results) : [];
    return bubble({
      header: band(v.channel, channel?.color, label),
      body: [tags([tag(label, kind)]), t(v.title || v.episode, { weight: 'bold', size: 'md', margin: 'md' }), ...rows],
      footer: buttonRows([...retry, ...links].slice(0, 6), retry.length ? retryKinds(results) : links.map(() => 'secondary')),
      web: `/video/${v.id}`,
    });
  });
  const posted = reports.filter((r) => r.video.status === 'posted').length;
  const alt = `📤 Upload report: ${posted}/${reports.length} posted everywhere`;
  return flex(alt, carousel(bubbles));
}

/** Channels: platforms (tap to switch on/off), time, connect links. */
export function channelsMessage(list, { connectLink = null } = {}) {
  if (!list.length) return textMsg(`No channels yet. Make a folder per channel inside the Drive folder, then type "${BRAND.cmd('scan')}".`);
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
      header: band(ch.name, ch.color, ch.isActive ? 'Channel' : 'Paused'),
      body: [
        t(`${queued} waiting in Drive · posts at ${ch.time}${ch.isActive ? '' : ' · PAUSED'}`, { size: 'xs', color: C.muted }),
        t('Tap a platform to switch it on or off', { size: 'xxs', color: C.faint }),
        ...rows,
      ],
      footer: buttonRows([
        ...connects,
        timePickerTime('🕐 Post time', data('ctime', { c: ch.id }), ch.time),
        postback(ch.isActive ? '⏸ Pause' : '▶ Resume', data('active', { c: ch.id })),
      ].slice(0, 6), connects.map(() => 'primary').concat(['secondary', 'secondary'])),
      web: `/channel/${ch.id}`,
    });
  })));
}

/** Connect accounts: one link per channel x platform not yet connected. */
export function connectMessage(rows) {
  if (!rows.length) return textMsg('Every platform of every channel is connected ✓');
  return flex('Connect platform accounts', bubble({
    header: plainHeader({ kicker: BRAND.kicker('connect'), title: 'Connect accounts', sub: 'Opens in your browser. Links work for 30 minutes.' }),
    body: rows.slice(0, 12).map(({ channel, platform, url, ready }, i) => box('horizontal', [
      dot(colorOf(channel.color)),
      t(`${channel.name} · ${PLATFORM_NAME[platform]}`, { size: 'sm', flex: 1, weight: 'bold', margin: 'md' }),
      t(ready ? 'Connect ›' : 'app not set up', { size: 'xs', flex: 0, color: ready ? C.ink : C.warn, weight: 'bold' }),
    ], { margin: i ? 'sm' : undefined, paddingAll: '10px', cornerRadius: 'md', backgroundColor: C.panel2, alignItems: 'center', ...(ready ? { action: link('Connect', url) } : {}) })),
    web: '',
  }));
}

/** What's waiting in Drive per channel. */
export function queueMessage(list, today) {
  if (!list.length) return textMsg('Nothing found in Drive yet.');
  return flex('Queue', bubble({
    header: plainHeader({ kicker: BRAND.kicker('queue'), title: 'Waiting in Drive', sub: plural(list.reduce((n, x) => n + x.queued.length, 0), 'video') }),
    body: list.flatMap(({ channel, queued, planned }, i) => [
      box('horizontal', [
        dot(colorOf(channel.color)),
        t(channel.name, { weight: 'bold', flex: 1, margin: 'md' }),
        t(`${queued.length} waiting`, { size: 'xs', color: queued.length ? C.muted : C.bad, flex: 0 }),
      ], { margin: i ? 'xl' : undefined, alignItems: 'center' }),
      ...planned.map((v) => t(`• ${formatDay(v.plan_date, today)} ${v.plan_time} · ${v.title || v.episode} (${(STATUS[v.status] || [v.status])[0]})`, { size: 'xs' })),
      ...queued.slice(0, 3).map((v) => t(`• next: ${v.title || v.episode}`, { size: 'xs', color: C.muted })),
    ]),
    web: '',
  }));
}

export function statusMessage({ push, ai, members, drive, channels }) {
  const pct = push.limit ? Math.round((push.used / push.limit) * 100) : 0;
  return flex(`Status: ${push.used}/${push.limit} pushes`, bubble({
    header: plainHeader({ kicker: BRAND.kicker('status'), title: 'Bot status' }),
    body: [
      t(`LINE pushes this month: ${push.used} / ${push.limit} (${pct}%)`, { size: 'sm' }),
      t('Daily posts stop at 90%; replies to taps are always free.', { size: 'xxs', color: C.muted }),
      t(`AI: ${ai.label}${ai.resting ? ' (resting)' : ''}`, { size: 'sm', margin: 'md' }),
      t(`Drive: ${drive}`, { size: 'sm' }),
      t(`Channels: ${channels}`, { size: 'sm' }),
      t(`Team members seen: ${members}`, { size: 'sm' }),
    ],
    web: '/help',
  }));
}

/**
 * The short daily summary. `s` comes from Care.summary():
 *   { day, yesterday, channels: [{ name, color, posted, failed, today, waiting, active }], attention: [{ level, text }] }
 * `checks` is how many hourly checks ran since the last summary.
 */
export function summaryMessage(s, { checks = null } = {}) {
  const posted = s.channels.reduce((n, c) => n + c.posted, 0);
  const failed = s.channels.reduce((n, c) => n + c.failed, 0);
  const needs = s.attention.filter((a) => a.level !== 'info');
  const title = needs.length ? `${plural(needs.length, 'thing')} need${needs.length === 1 ? 's' : ''} attention` : 'All running fine';
  const rows = s.channels.filter((c) => c.active || c.posted || c.failed).slice(0, 8).map((c) => box('horizontal', [
    dot(colorOf(c.color)),
    t(c.name, { size: 'xs', weight: 'bold', flex: 1, margin: 'md', wrap: false }),
    t(`${c.posted} posted${c.failed ? ` · ${c.failed} failed` : ''} · ${c.waiting} waiting`, { size: 'xxs', color: c.failed ? C.bad : C.muted, flex: 0, align: 'end' }),
  ], { margin: 'sm', alignItems: 'center' }));
  return flex(`🗒 Daily summary: ${posted} posted, ${failed} failed yesterday. ${title}.`, bubble({
    header: plainHeader({ kicker: BRAND.kicker('daily summary'), title, sub: `Yesterday: ${posted} posted${failed ? `, ${failed} failed` : ''}${checks === null ? '' : ` · ${plural(checks, 'hourly check')} ran`}`, tone: needs.length ? 'warn' : '' }),
    body: [
      ...rows,
      needs.length ? sep('lg') : null,
      ...needs.slice(0, 6).map((a) => box('horizontal', [
        dot(a.level === 'error' ? C.bad : C.warn, '8px'),
        t(a.text, { size: 'xs', margin: 'md', flex: 1 }),
      ], { margin: 'sm', alignItems: 'flex-start', paddingTop: '2px' })),
      needs.length > 6 ? t(`…and ${needs.length - 6} more on the web.`, { size: 'xxs', color: C.muted }) : null,
    ],
    web: '',
  }));
}

export function infoMessage({ title, sub, lines = [], steps = [], buttons = [], tone = '', web = '' }) {
  return flex(`${title}${sub ? ' · ' + sub : ''}`, bubble({
    header: plainHeader({ title, sub, tone }),
    body: [
      ...lines.map((l) => t(l, { size: 'sm' })),
      ...steps.map((st, i) => box('horizontal', [
        t(String(i + 1), { size: 'xs', weight: 'bold', color: C.muted, flex: 0 }),
        t(st.text, { size: 'sm', margin: 'md', flex: 1, weight: st.cmd ? 'bold' : 'regular' }),
      ], { margin: 'sm', paddingAll: '8px', cornerRadius: 'md', ...(st.cmd ? { action: say(st.text.slice(0, 20), st.cmd), backgroundColor: C.panel2 } : {}) })),
    ],
    footer: buttons.length ? buttonRows(buttons.slice(0, 4)) : [],
    web,
  }));
}

export function helpMessage() {
  const b = BRAND.at;
  return infoMessage({
    title: `Talk to ${b} like this`, sub: 'Normal chat is ignored; tap buttons any time',
    steps: [
      { text: `${b} today`, cmd: `${b} today` },
      { text: `${b} queue`, cmd: `${b} queue` },
      { text: `${b} channels`, cmd: `${b} channels` },
      { text: `${b} connect`, cmd: `${b} connect` },
      { text: `${b} scan (re-read Drive)`, cmd: `${b} scan` },
      { text: `${b} status`, cmd: `${b} status` },
      { text: `${b} board (the web app)`, cmd: `${b} board` },
      { text: `${b} <any question>` },
    ],
    web: '/help',
  });
}
