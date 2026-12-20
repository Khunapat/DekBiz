// LINE Flex cards. Same look as the web app: cream and white, dark ink text,
// pill buttons. The system itself has no colour; colour belongs to channels:
// every card about a channel starts with a band in that channel's colour with
// the channel's logo (or its first letter) and name on it, so one look says which
// channel a message is about.
//
// Every status is said in the shared words of src/states.js ("Draft delivered ·
// finish in TikTok", "Published", "Needs checking", ...). A draft never gets a ✓.
// Platforms are shown with their own mark next to the name (PNG files the bot
// serves itself, see src/logos.js); the state is a separate word, never a recoloured mark.
//
// Every button is a postback, a date-time picker, a link or a typed command:
// tapping never costs an AI call, and replies to taps never cost a push.
// Each card ends with the system's name and an "Open on the web" link to the
// matching page.

import { formatDay, addDays } from './dates.js';
import { folderOf, folderName } from './plan.js';
import { PLATFORMS, PLATFORM_NAME, WORDS, videoState, postSlot, isDraft, platformState, platformLabel, viewSig, audienceOf } from './states.js';
import { makeBrand } from './brand.js';
import { textOn, normalizeColor } from './colors.js';
import { explain } from './health.js';
import { logoPath, platformMark, initialOf } from './logos.js';

export const C = {
  bg: '#FDFCF4', panel: '#FFFFFF', panel2: '#F4F5EE', ink: '#1F2430', muted: '#5F6B5B', faint: '#8E9A8B', line: '#DFE4D8',
  onInk: '#FDFCF4',
  bad: '#C8462F', badSoft: '#FBE7E2', ok: '#2F8F3A', okSoft: '#E2F3E0', warn: '#9A6614', warnSoft: '#FBF1DC',
  noColor: '#55606E', // a channel whose colour is not known yet
};

// ---- set once at start-up ----------------------------------------------
// The public https base of this service (preview images and marks LINE downloads).
let ASSET_BASE = '';
export function setAssetBase(base) { ASSET_BASE = String(base || '').replace(/\/$/, ''); }
export const assetBase = () => ASSET_BASE;
const asset = (path) => (path && /^https:\/\//.test(ASSET_BASE) ? `${ASSET_BASE}${path}` : '');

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
/**
 * At most `max` UTF-16 units (what LINE's limits count), cut by whole characters (never
 * half an emoji: a lone half makes LINE refuse the whole message), with "…" when cut.
 */
export function clip(text, max) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  if (max < 1) return '';
  let out = '';
  for (const ch of s) { if (out.length + ch.length > max - 1) break; out += ch; }
  return `${out.trimEnd()}…`;
}
/**
 * The size LINE may count for a card: its JSON with every non-ASCII character written as
 * \uXXXX (6 bytes each). That is never less than what is sent (Thai is 3 bytes in UTF-8),
 * so a card that fits by this count fits however LINE counts it.
 */
export function lineSize(obj) {
  const js = JSON.stringify(obj) || '';
  let n = js.length;
  for (let i = 0; i < js.length; i++) if (js.charCodeAt(i) > 127) n += 5;
  return n;
}
/** LINE refuses a carousel over 50 KB and a bubble over 30 KB: the bot stays below these. */
export const CAROUSEL_MAX = 48_000;
export const BUBBLE_MAX = 28_000;
export const textMsg = (text, quickReply) => ({ type: 'text', text: clip(text, 4900), ...(quickReply ? { quickReply } : {}) });
export const flex = (altText, contents, quickReply) => ({ type: 'flex', altText: clip(altText, 380), contents, ...(quickReply ? { quickReply } : {}) });
const t = (text, o = {}) => ({ type: 'text', text: clip(text || ' ', 2000), wrap: true, size: 'sm', color: C.ink, ...o });
const box = (layout, contents, o = {}) => ({ type: 'box', layout, contents: contents.filter(Boolean), ...o });
const filler = () => ({ type: 'filler' });
const dot = (color, size = '10px') => box('vertical', [filler()], { width: size, height: size, cornerRadius: 'xxl', backgroundColor: color, flex: 0 });
const sep = (margin = 'md') => ({ type: 'separator', color: C.line, margin });

export const data = (a, fields = {}) => new URLSearchParams({ a, ...fields }).toString();
export const postback = (label, d, displayText) => ({ type: 'postback', label: clip(label, 20), data: d, ...(displayText ? { displayText: clip(displayText, 300) } : {}) });
export const timePicker = (label, d, { initial, min } = {}) => ({
  type: 'datetimepicker', label: clip(label, 20), data: d, mode: 'datetime',
  ...(initial ? { initial } : {}), ...(min ? { min } : {}),
});
export const say = (label, text) => ({ type: 'message', label: clip(label, 20), text: clip(text, 300) });
export const link = (label, uri) => ({ type: 'uri', label: clip(label, 20), uri });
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
/**
 * Buttons two per row; a button with a long label gets a row of its own so it is never
 * cut off. `kinds` gives each one's style (default: first dark, rest grey).
 */
function buttonRows(actions, kinds = []) {
  const rows = [];
  const styled = actions.map((a, i) => pill(a, kinds[i] || (i === 0 ? 'primary' : 'secondary')));
  const long = (i) => String(actions[i]?.label || '').length > 10;
  for (let i = 0; i < actions.length;) {
    const two = i + 1 < actions.length && !long(i) && !long(i + 1);
    rows.push(box('horizontal', styled.slice(i, i + (two ? 2 : 1)), { spacing: 'sm' }));
    i += two ? 2 : 1;
  }
  return rows;
}
/** The short word on a channel band (the full state is on the card itself). */
const BAND_WORD = { waiting: 'To approve', checking: 'Check', missing: 'Gone', queued: 'In queue' };
const bandWord = (key, st) => st?.short || BAND_WORD[key] || WORDS[key]?.label || '';
/** Small status tag (a word on a soft background). */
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
const TONE_COLOR = { ok: C.ok, bad: C.bad, warn: C.warn, ink: C.ink, plain: C.muted };
/** The state word, with ✓ only when it is really published. */
const stateWord = (key, label) => (key === 'published' ? `${label} ✓` : label);

/** A platform's own mark (brand colours, never recoloured), or nothing when the bot has no public address. */
function mark(p, size = '16px') {
  const url = asset(platformMark(p, { png: true }));
  return url ? { type: 'image', url, size, aspectMode: 'fit', aspectRatio: '1:1', flex: 0, gravity: 'center' } : null;
}
/** "▶ YouTube" with the mark: the platform's name always stays next to it. */
const platformName = (p, o = {}) => box('horizontal', [mark(p), t(PLATFORM_NAME[p] || p, { size: 'sm', weight: 'bold', flex: 0, gravity: 'center', wrap: false, ...o })], { spacing: 'sm', flex: 0, alignItems: 'center' });

/** The channel's logo in a small round frame, or its first letter on its colour. */
function channelBadge(name, color, logo, size = '30px') {
  const bg = colorOf(color);
  const url = asset(logo);
  if (url) {
    return box('vertical', [{ type: 'image', url, size: 'full', aspectMode: 'fit', aspectRatio: '1:1' }], {
      width: size, height: size, cornerRadius: 'xxl', backgroundColor: '#FFFFFF', flex: 0, justifyContent: 'center',
    });
  }
  return box('vertical', [t(initialOf(name), { size: 'sm', weight: 'bold', color: textOn(bg), align: 'center', gravity: 'center', wrap: false })], {
    width: size, height: size, cornerRadius: 'xxl', backgroundColor: bg, borderColor: textOn(bg), borderWidth: 'light', flex: 0, justifyContent: 'center',
  });
}

/** The channel band: the channel's colour, its logo, its name, and a short word on the right. */
function band(channel, color, right = '', logo = '') {
  const bg = colorOf(color);
  const fg = textOn(bg);
  return box('horizontal', [
    channelBadge(channel, color, logo),
    t(channel || 'Channel', { weight: 'bold', size: 'md', color: fg, flex: 1, wrap: false, gravity: 'center' }),
    right ? t(right, { size: 'xs', color: fg, flex: 0, align: 'end', gravity: 'center', wrap: false }) : null,
  ], { backgroundColor: bg, paddingTop: '10px', paddingBottom: '10px', paddingStart: '14px', paddingEnd: '16px', spacing: 'md', alignItems: 'center' });
}
/** Header of a card that is about the whole system, not one channel: cream, dark ink. */
function plainHeader({ kicker, title, sub, tone = '' }) {
  return box('vertical', [
    t(kicker || BRAND.name, { size: 'xxs', weight: 'bold', color: C.muted }),
    t(title, { size: 'lg', weight: 'bold', color: C.ink, margin: 'xs' }),
    sub ? t(sub, { size: 'xs', color: C.muted, margin: 'xs' }) : null,
  ], { backgroundColor: tone === 'warn' ? C.warnSoft : tone === 'bad' ? C.badSoft : C.bg, paddingAll: '16px', paddingBottom: '12px' });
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
/**
 * How many of `bubbles` (from the first) fit in one carousel: at most 12 and at most
 * CAROUSEL_MAX by lineSize. Always at least one.
 */
export function fitting(bubbles, max = CAROUSEL_MAX) {
  let n = Math.min(bubbles.length, 12);
  while (n > 1 && lineSize({ type: 'carousel', contents: bubbles.slice(0, n) }) > max) n--;
  return n;
}
/** A carousel that LINE takes: bubbles that would make it too big are left off the end. */
const carousel = (bubbles) => {
  const list = bubbles.slice(0, fitting(bubbles));
  return list.length === 1 ? list[0] : { type: 'carousel', contents: list };
};
function chunk(list, n) { const out = []; for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n)); return out; }
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const plainOf = (r) => r.plain || (r.status === 'posted' ? '' : explain(r.error || '', r.platform).plain);
const nameOf = (v) => clip(v.title || v.episode || 'Untitled', 150);
/**
 * How much of a video's post text a card carries. The card shows 3 lines of caption and
 * 2 of hashtags; the whole text (a Thai caption can be 2,000 characters) would make the
 * morning card too big for LINE (16 Dec 2026). The full text is on the web.
 */
export const CARD_TEXT = { caption: 240, hashtags: 160, note: 300 };

// ---- video cards ---------------------------------------------------------
/** A video's state in the shared words (kept for older callers: STATUS[v.status] = [label, tone]). */
export const STATUS = {
  queued: [WORDS.queued.label, 'plain'], proposed: [WORDS.waiting.label, 'warn'], approved: [WORDS.scheduled.label, 'ink'], uploading: [WORDS.uploading.label, 'ink'],
  posted: [WORDS.published.label, 'ok'], partial: ['Some platforms failed', 'warn'], failed: [WORDS.failed.label, 'bad'], rejected: ['Skipped · rejected', 'plain'], missing: [WORDS.missing.label, 'plain'],
};
/** "Goes out Today 09:00, because 01:00 had passed" for a planned video. */
function slotLine(v, now) {
  if (!now || !['proposed', 'approved'].includes(v.status)) return null;
  const s = postSlot(v, now);
  if (!s) return null;
  return box('horizontal', [
    t(v.status === 'proposed' ? 'If approved now' : 'Goes out', { size: 'xs', color: C.muted, flex: 0 }),
    t(s.text, { size: 'xs', weight: 'bold', margin: 'md' }),
  ], { margin: 'md' });
}
/** One row per platform: mark + name, account, and the state as a separate word. */
function platformRows(st, { platforms, connected, accounts = {} }) {
  if (st.lines.length) {
    return st.lines.map((l) => box('horizontal', [
      platformName(l.platform),
      t(stateWord(l.key, l.label), { size: 'xxs', weight: 'bold', color: TONE_COLOR[l.tone], flex: 1, align: 'end', gravity: 'center', wrap: true }),
    ], { margin: 'sm', alignItems: 'center', spacing: 'md', ...(l.url ? { action: link(`Open ${PLATFORM_NAME[l.platform]}`, l.url) } : {}) }));
  }
  if (!platforms.length) return [tags([tag('No platforms set', 'bad')], { margin: 'sm' })];
  return platforms.map((p) => box('horizontal', [
    platformName(p),
    t(connected.has(p) ? (accounts[p] || 'connected') : 'not connected ⚠', { size: 'xxs', color: connected.has(p) ? C.muted : C.warn, flex: 1, align: 'end', gravity: 'center', wrap: false }),
  ], { margin: 'sm', alignItems: 'center', spacing: 'md' }));
}

/**
 * One video. `color`/`logo` are its channel's. `links` gives { thumb, watch } (signed
 * URLs) when the public address is known. `connected` = Set of platforms with an
 * account; `platforms` = the channel's list; `results` = its upload rows (or a run's
 * results); `now` = { day, time } for when it really goes out; `hold`: uploads on hold.
 */
export function videoBubble(v, { today, now = null, color = '', logo = '', platforms = [], connected = new Set(), accounts = {}, links = null, results = [], buttons = true, hold = false } = {}) {
  const st = videoState(v, results, { platforms, accounts, hold });
  const body = [
    tags([tag(st.label, st.tone), v.ai === 'yes' ? tag('AI label on', 'plain') : null]),
    t(nameOf(v), { weight: 'bold', size: 'md', margin: 'md' }),
    t(v.series ? `${v.series} · ${v.episode}` : v.episode, { size: 'xxs', color: C.muted }),
    v.caption ? t(clip(v.caption, CARD_TEXT.caption), { size: 'xs', color: C.muted, maxLines: 3, margin: 'sm' }) : null,
    v.hashtags ? t(clip(v.hashtags, CARD_TEXT.hashtags), { size: 'xxs', color: C.faint, maxLines: 2 }) : null,
    slotLine(v, now || (today ? { day: today, time: '00:00' } : null)),
    hold && ['proposed', 'approved'].includes(v.status) ? t('All uploads for this channel are ON HOLD: nothing goes out until the hold is released.', { size: 'xxs', color: C.bad, weight: 'bold' }) : null,
    box('vertical', platformRows(st, { platforms, connected, accounts }), { margin: 'md' }),
    ...st.todo.slice(0, 4).map((x) => t(`→ ${x}`, { size: 'xxs', color: C.ink })),
    ...results.filter((r) => ['failed'].includes(r.status)).slice(0, 2).map((r) => t(`${PLATFORM_NAME[r.platform]}: ${plainOf(r)}`, { size: 'xxs', color: C.bad })),
    v.decided_by && ['approved', 'rejected'].includes(v.status) ? t(`${v.status === 'approved' ? 'Approved' : 'Rejected'} by ${v.decided_by}`, { size: 'xxs', color: C.muted }) : null,
    v.note ? t(clip(v.note, CARD_TEXT.note), { size: 'xxs', color: C.muted }) : null,
  ];
  const image = links?.thumb ? { type: 'image', url: links.thumb, size: 'full', aspectRatio: '4:3', aspectMode: 'cover', ...(links.watch ? { action: link('Watch', links.watch) } : {}) } : undefined;
  return bubble({
    header: band(v.channel, color, bandWord(st.key, st), logo), image, body,
    // Approve carries the version shown here: a video changed since is not approved unseen
    footer: buttons ? videoButtons(v, { links, results, seen: viewSig(v, { platformList: platforms, ...accounts }) }) : [], web: `/video/${v.id}`,
  });
}

function videoButtons(v, { links, results = [], seen = '' }) {
  const id = v.id;
  const name = nameOf(v);
  const watch = links?.watch ? link('▶ Watch', links.watch) : null;
  const initial = v.plan_date && v.plan_time ? `${v.plan_date}T${v.plan_time}` : undefined;
  const time = timePicker('🕐 Change time', data('time', { v: id }), { initial });
  if (v.status === 'proposed' || v.status === 'queued') {
    return buttonRows([
      postback('✓ Approve', data('approve', seen ? { v: id, s: seen } : { v: id }), `Approve: ${name}`),
      postback('✗ Reject', data('reject', { v: id }), `Reject: ${name}`),
      time, postback('⇄ Swap', data('swap', { v: id })), watch,
    ].filter(Boolean), ['primary', 'danger']);
  }
  if (v.status === 'approved') {
    return buttonRows([time, postback('⚡ Post now', data('now', { v: id }), `Post now: ${name}`), postback('↩ Undo', data('undo', { v: id })), watch].filter(Boolean), ['secondary']);
  }
  if (v.status === 'rejected') return buttonRows([postback('↩ Undo reject', data('undo', { v: id }))], ['secondary']);
  if (['partial', 'failed', 'posted'].includes(v.status)) {
    const acts = afterButtons(v, results);
    return acts.length || watch ? buttonRows([...acts, watch].filter(Boolean).slice(0, 6), afterKinds(results)) : [];
  }
  return watch ? buttonRows([watch], ['secondary']) : [];
}

const unsure = (results) => results.some((r) => ['unconfirmed', 'sending'].includes(r.status));
/** Which tries the person is looking at: "tiktok@<started>,instagram@<started>". "Post again" re-sends only these. */
export const checkedTries = (results) => results.filter((r) => ['unconfirmed', 'sending'].includes(r.status)).map((r) => `${r.platform}@${r.started || ''}`).join(',');
const retryable = (results) => results.some((r) => ['failed', 'skipped'].includes(r.status));
/**
 * Buttons after an upload: Retry for what failed; for an unconfirmed platform the person
 * first says whether the video is there; a draft gets "It's public now"; a platform held
 * as a possible copy gets "Post anyway".
 */
function afterButtons(v, results) {
  const name = nameOf(v);
  const drafts = results.filter(isDraft);
  const held = results.filter((r) => r.status === 'held');
  return [
    ...drafts.slice(0, 2).map((r) => postback(drafts.length > 1 ? `✓ ${PLATFORM_NAME[r.platform]} is public` : '✓ It\'s public now', data('public', { v: v.id, p: r.platform }), `${PLATFORM_NAME[r.platform]} is public now: ${name}`)),
    ['partial', 'failed'].includes(v.status) && (retryable(results) || !results.length) ? postback('↻ Retry', data('retry', { v: v.id }), `Retry: ${name}`) : null,
    unsure(results) ? postback('✓ It is there', data('confirm', { v: v.id, t: checkedTries(results) }), `It is there: ${name}`) : null,
    unsure(results) && v.status !== 'posted' ? postback('↻ Post again', data('again', { v: v.id, t: checkedTries(results) }), `Post again: ${name}`) : null,
    ...held.slice(0, 1).map((r) => postback('Post anyway', data('dupok', { v: v.id, p: r.platform }), `Post anyway to ${PLATFORM_NAME[r.platform]}: ${name}`)),
  ].filter(Boolean);
}
const afterKinds = (results) => (results.some(isDraft) || retryable(results) ? ['primary'] : ['primary', 'danger']);

/** "Post again": the person says once more, for the exact account and episode, that it is not there. */
export function againConfirmMessage(v, { text, checked, color = '', logo = '' }) {
  return flex(`Post again? ${nameOf(v)}`, bubble({
    header: band(v.channel, color, 'Check first', logo),
    body: [
      t('Send it again?', { weight: 'bold', size: 'md' }),
      t(text, { size: 'sm', margin: 'sm' }),
      t('If you are not sure, look at the account first.', { size: 'xxs', color: C.muted, margin: 'md' }),
    ],
    footer: buttonRows([
      postback('Yes, post again', data('again', { v: v.id, t: checked, ok: '1' }), `Yes, post again: ${nameOf(v)}`),
      postback('✓ It is there', data('confirm', { v: v.id, t: checked }), `It is there: ${nameOf(v)}`),
    ], ['danger', 'secondary']),
    web: `/video/${v.id}`,
  }));
}
/** "Post anyway" for a platform held as a possible copy. */
export function dupConfirmMessage(v, { platform, said, color = '', logo = '' }) {
  return flex(`Post anyway? ${nameOf(v)}`, bubble({
    header: band(v.channel, color, 'Check first', logo),
    body: [
      t(`Post to ${PLATFORM_NAME[platform]} anyway?`, { weight: 'bold', size: 'md' }),
      t(said, { size: 'sm', margin: 'sm' }),
      t(`"${nameOf(v)}" would then be on ${PLATFORM_NAME[platform]} twice. Only if that is what you want.`, { size: 'xxs', color: C.muted, margin: 'md' }),
    ],
    footer: buttonRows([postback('Yes, post anyway', data('dupok', { v: v.id, p: platform, ok: '1' }), `Yes, post anyway: ${nameOf(v)}`)], ['danger']),
    web: `/video/${v.id}`,
  }));
}

/**
 * The Today card (the morning card and "@<name> today"), built from what is true now.
 * `items`: [{ video, color, logo, ... }] today's videos. `extra`: { needs: videos that need a
 * person from other days ([{ video, ... }]), low: [{ name, color, days, waiting }] }.
 * The first bubble is a short summary: what needs the team first, then today's videos with
 * one line per platform, then channels running low.
 */
export function reviewMessage(items, { today, now = null, skipped = 0, needs = [], low = [] } = {}) {
  const all = [...items, ...needs.filter((n) => !items.some((i) => i.video.id === n.video.id))];
  if (!all.length) return null;
  const stOf = (i) => videoState(i.video, i.results || [], { platforms: i.platforms || [], accounts: i.accounts || {}, hold: i.hold });
  const withSt = all.map((i) => ({ ...i, st: stOf(i) }));
  const waiting = withSt.filter((i) => i.st.key === 'waiting');
  const drafts = withSt.filter((i) => i.st.lines.some((l) => l.key === 'draft'));
  const checking = withSt.filter((i) => i.st.lines.some((l) => l.key === 'checking') || i.st.key === 'failed');
  const ask = [
    waiting.length ? [`Approve or reject ${plural(waiting.length, 'video')}`, C.warn] : null,
    drafts.length ? [`Finish ${plural(drafts.length, 'draft')} in the app, then tap "It's public now"`, C.warn] : null,
    checking.length ? [`Check ${plural(checking.length, 'upload')} that may not have gone out`, C.bad] : null,
  ].filter(Boolean);
  const title = ask.length ? `${plural(waiting.length + drafts.length + checking.length, 'thing')} for the team` : 'Nothing needs you';
  const short = (st) => st.lines.map((l) => `${PLATFORM_NAME[l.platform]} ${l.key === 'published' ? '✓' : l.key === 'draft' ? 'draft' : l.key === 'checking' ? 'check' : WORDS[l.key].label.toLowerCase()}`).join(' · ');
  const todayRows = withSt.filter((i) => items.some((x) => x.video.id === i.video.id)).map(({ video: v, color, st }) => box('vertical', [
    box('horizontal', [
      dot(colorOf(color)),
      t(postSlot(v, now || { day: today, time: '00:00' })?.time || v.plan_time || '—', { size: 'xs', weight: 'bold', flex: 0, margin: 'md' }),
      t(`${v.channel} · ${nameOf(v)}`, { size: 'xs', margin: 'md', maxLines: 2, flex: 1 }),
    ], { alignItems: 'center' }),
    t(`${st.label}${st.lines.length ? ` · ${short(st)}` : ''}`, { size: 'xxs', color: TONE_COLOR[st.tone], margin: 'xs', offsetStart: '22px' }),
  ], { margin: 'sm' }));
  // `more`: videos left off the card (LINE takes at most 12 bubbles and 50 KB); they are on the web
  const introOf = (more) => bubble({
    header: plainHeader({ kicker: BRAND.kicker('today'), title, sub: formatDay(today, today) === 'Today' ? 'What needs you first, then today\'s videos' : formatDay(today, today), tone: ask.length ? 'warn' : '' }),
    body: [
      ...ask.map(([text, c]) => box('horizontal', [dot(c, '8px'), t(text, { size: 'sm', weight: 'bold', margin: 'md', flex: 1 })], { margin: 'sm', alignItems: 'center' })),
      ask.length && todayRows.length ? sep('lg') : null,
      todayRows.length ? t('Today', { size: 'xxs', weight: 'bold', color: C.muted, margin: ask.length ? 'lg' : 'none' }) : null,
      ...todayRows,
      low.length ? sep('lg') : null,
      ...low.slice(0, 3).map((c) => box('horizontal', [dot(colorOf(c.color), '8px'), t(c.waiting ? `${c.name}: about ${plural(c.days, 'day')} of videos left in Drive` : `${c.name}: no videos left in Drive`, { size: 'xs', margin: 'md', color: c.days <= 1 ? C.bad : C.warn })], { margin: 'sm', alignItems: 'center' })),
      waiting.length ? t('Nothing is uploaded until someone taps Approve. Unanswered videos come back tomorrow.', { size: 'xxs', color: C.muted, margin: 'lg' }) : null,
      skipped ? t(`${plural(skipped, 'video')} from yesterday went back to the queue (no answer).`, { size: 'xxs', color: C.warn }) : null,
      more ? t(`${plural(more, 'more video')} ${more === 1 ? 'is' : 'are'} only on the web (too many for one LINE card).`, { size: 'xxs', color: C.warn, weight: 'bold' }) : null,
    ],
    web: '',
  });
  // the videos that need the team first, then the rest of today's
  const rank = (i) => (i.st.key === 'waiting' ? 0 : drafts.includes(i) || checking.includes(i) ? 1 : 2);
  const bubbles = [...withSt].sort((a, b) => rank(a) - rank(b)).map(({ video, st: _st, ...o }) => videoBubble(video, { today, now, ...o }));
  // as many videos as fit (the most urgent first); the note on the first card counts the rest
  let shown = bubbles.length;
  for (;;) {
    const n = fitting([introOf(bubbles.length - shown), ...bubbles.slice(0, shown)]) - 1;
    if (n >= shown) break;
    shown = n;
  }
  const intro = introOf(bubbles.length - shown);
  const alt = ask.length ? `📺 ${ask.map(([x]) => x.replace(/, then.*$/, '')).join(' · ')}` : `📺 Today: ${plural(items.length, 'video')}, nothing needs you`;
  return flex(alt, carousel([intro, ...bubbles.slice(0, shown)]));
}

/**
 * The morning news as a short text, for when LINE refuses the card: the videos to approve
 * (approving is on the web) and the web app's address. A text message LINE always takes.
 */
export function reviewText(waiting = [], { skipped = 0 } = {}) {
  const url = webUrl('');
  const lines = waiting.slice(0, 10).map((v) => `• ${v.channel} · ${nameOf(v)}${v.plan_time ? ` (${v.plan_time})` : ''}`);
  return textMsg([
    `📺 ${waiting.length ? `${plural(waiting.length, 'video')} to approve today` : 'Today'}`,
    ...lines,
    waiting.length > lines.length ? `…and ${waiting.length - lines.length} more` : '',
    skipped ? `${plural(skipped, 'video')} from yesterday went back to the queue (no answer).` : '',
    // only the web: "today" in LINE would build the same card LINE just refused
    `The card could not be shown in LINE. Approve on the web${url ? `: ${url}` : ''}.`,
  ].filter(Boolean).join('\n'));
}

/** After an upload, as a short text, for when LINE refuses the report card. */
export function reportText(reports = []) {
  const url = webUrl('');
  const lines = reports.slice(0, 10).map(({ video: v, channel, results = [] }) => {
    const st = videoState(v, results, { platforms: channel?.platformList || results.map((r) => r.platform), accounts: channel || {} });
    return `• ${v.channel} · ${nameOf(v)}: ${st.label}`;
  });
  return textMsg([`📤 Upload report`, ...lines, reports.length > lines.length ? `…and ${reports.length - lines.length} more` : '', `Details on the web${url ? `: ${url}` : ''}.`].filter(Boolean).join('\n'));
}

/** After a tap: the same video, updated, plus a short line on top. */
export function videoMessage(v, o, headline) {
  return flex(`${headline || ''} ${nameOf(v)}`.trim(), videoBubble(v, o));
}

/** Pick another episode of the same channel. */
export function swapMessage(cur, options, { color = '', logo = '' } = {}) {
  if (!options.length) return textMsg(`No other ${cur.channel} videos are waiting in Drive.`);
  return flex(`Swap ${nameOf(cur)} for…`, bubble({
    header: band(cur.channel, color, 'Swap', logo),
    body: [
      t('Swap for which video?', { weight: 'bold', size: 'md' }),
      t(`Instead of: ${nameOf(cur)}`, { size: 'xs', color: C.muted }),
      ...options.slice(0, 8).map((o, i) => box('horizontal', [
        box('vertical', [
          t(nameOf(o), { size: 'sm', weight: 'bold', maxLines: 2 }),
          t([o.series, o.episode].filter(Boolean).join(' · '), { size: 'xxs', color: C.muted }),
        ], { flex: 1 }),
        t('Pick ›', { size: 'xs', weight: 'bold', flex: 0 }),
      ], {
        action: postback('Pick', data('pick', { v: cur.id, o: o.id }), `Swap to: ${nameOf(o)}`), paddingAll: '10px', cornerRadius: 'md',
        backgroundColor: C.panel2, margin: i ? 'sm' : 'md', alignItems: 'center',
      })),
    ],
    web: `/channel/${cur.channel_id || ''}`,
  }));
}

/**
 * After uploading: what went where. reports = [{ video, channel, results }].
 * A draft says "Draft delivered · Finish in TikTok" (no ✓); a platform that failed gets a
 * plain sentence saying why, then the platform's own words.
 */
export function reportMessage(reports) {
  // `more`: videos left off because the card would be too big for LINE (said on the first one)
  const bubbleOf = ({ video: v, channel, results }, more = 0) => {
    const st = videoState(v, results, { platforms: channel?.platformList || results.map((r) => r.platform), accounts: channel || {} });
    const rows = results.flatMap((r) => {
      const key = platformState(r) || 'checking';
      const aud = key === 'draft' ? audienceOf(r) : '';
      const priv = aud === 'private' || aud === 'limited';
      const word = stateWord(key, key === 'draft' && !priv ? `Draft delivered · Finish in ${PLATFORM_NAME[r.platform]}` : platformLabel(r, key));
      const why = key === 'published' || key === 'draft' || key === 'practice' ? '' : plainOf(r);
      // a posted row's note is the platform's own remark ("YouTube set it to private"): shown as is
      const raw = r.status === 'posted' ? (key === 'published' ? String(r.note || '') : '') : (r.error || '');
      return [
        box('horizontal', [
          platformName(r.platform),
          t(word, { size: 'xs', weight: 'bold', flex: 1, color: TONE_COLOR[WORDS[key].tone], align: 'end', gravity: 'center' }),
        ], { margin: 'md', alignItems: 'center', spacing: 'md', ...(r.url ? { action: link('Open', r.url) } : {}) }),
        key === 'draft' ? t(priv
          ? `${aud === 'limited' ? 'Only friends or followers can see it' : 'Only the account can see it'}, it is not public yet. Make it public in ${r.platform === 'youtube' ? 'YouTube Studio' : `the ${PLATFORM_NAME[r.platform]} app`}, then tap "It's public now".`
          : `It is in the ${PLATFORM_NAME[r.platform]} app as a draft, not public yet. Publish it there, then tap "It's public now".`, { size: 'xs', color: C.ink }) : null,
        why ? t(why, { size: 'xs', color: C.ink }) : null,
        raw && raw !== why ? t(clip(r.status === 'posted' ? raw : `${PLATFORM_NAME[r.platform]} said: ${raw}`, CARD_TEXT.note), { size: 'xxs', color: C.muted, maxLines: 4 }) : null,
      ];
    });
    const links = results.filter((r) => r.url && !isDraft(r)).slice(0, 4).map((r) => link(`Open ${PLATFORM_NAME[r.platform]}`, r.url));
    const acts = afterButtons(v, results);
    return bubble({
      header: band(v.channel, channel?.color, bandWord(st.key, st), channel?.logo ? logoPath(channel) : ''),
      body: [
        tags([tag(st.label, st.tone)]), t(nameOf(v), { weight: 'bold', size: 'md', margin: 'md' }), ...rows,
        more ? t(`${plural(more, 'more video')} from this run ${more === 1 ? 'is' : 'are'} only on the web (too many for one LINE card).`, { size: 'xxs', color: C.warn, weight: 'bold', margin: 'md' }) : null,
      ],
      footer: buttonRows([...acts, ...links].slice(0, 6), acts.length ? afterKinds(results) : links.map(() => 'secondary')),
      web: `/video/${v.id}`,
    });
  };
  // what needs a person (failed, to check, drafts) first, published last: if the card cannot
  // hold every video, the ones left off are the published ones, and the first card counts them
  const keyOf = ({ video: v, channel, results }) => videoState(v, results, { platforms: channel?.platformList || results.map((r) => r.platform), accounts: channel || {} }).key;
  const order = reports.map((r, i) => ({ r, i, rank: keyOf(r) === 'published' ? 1 : 0 })).sort((a, b) => a.rank - b.rank || a.i - b.i).map((x) => x.r);
  let shown = order.length;
  for (;;) {
    const n = fitting(order.slice(0, shown).map((r, i) => bubbleOf(r, i ? 0 : order.length - shown)));
    if (n >= shown) break;
    shown = n;
  }
  const bubbles = order.slice(0, shown).map((r, i) => bubbleOf(r, i ? 0 : order.length - shown));
  const keys = reports.map(({ video: v, channel, results }) => videoState(v, results, { platforms: channel?.platformList || [] }).key);
  const n = (k) => keys.filter((x) => x === k).length;
  const alt = `📤 Upload report: ${[n('published') ? `${n('published')} published` : '', n('draft') ? `${n('draft')} draft${n('draft') === 1 ? '' : 's'} to finish` : '', n('checking') ? `${n('checking')} to check` : '', n('failed') ? `${n('failed')} failed` : ''].filter(Boolean).join(', ') || `${reports.length} done`}`;
  return flex(alt, carousel(bubbles));
}

/**
 * Channels: a summary of each (platforms with accounts, post time, colour, logo, and
 * whether planning is paused, uploads are on hold or it is in practice mode), with one
 * "Manage on the web" button. Switches, pausing and times are changed on the web.
 */
export function channelsMessage(list) {
  if (!list.length) return textMsg(`No channels yet. Make a folder per channel inside the Drive folder, then type "${BRAND.cmd('scan')}".`);
  return flex(`Channels: ${list.map((c) => c.channel.name).join(', ')}`, carousel(list.map(({ channel: ch, connected, queued }) => {
    const on = ch.platformList;
    const off = PLATFORMS.filter((p) => !on.includes(p));
    const flags = [
      ch.isHeld ? tag('UPLOADS ON HOLD', 'bad') : null,
      !ch.isActive ? tag('Planning paused', 'warn') : null,
      ch.isPractice ? tag('Practice mode', 'plain') : null,
    ].filter(Boolean);
    const manage = webUrl(`/channel/${ch.id}?tab=settings`);
    return bubble({
      header: band(ch.name, ch.color, ch.isHeld ? 'On hold' : ch.isActive ? 'Channel' : 'Paused', logoPath(ch)),
      body: [
        flags.length ? tags(flags, { margin: 'none' }) : null,
        t(`Daily at ${ch.time} · ${queued} waiting in Drive`, { size: 'xs', color: C.muted, margin: flags.length ? 'md' : 'none' }),
        ...(on.length ? on.map((p) => box('horizontal', [
          platformName(p),
          t(connected[p] || 'not connected', { size: 'xxs', color: connected[p] ? C.muted : C.warn, flex: 1, align: 'end', gravity: 'center', maxLines: 1 }),
        ], { margin: 'md', alignItems: 'center', spacing: 'md' })) : [t('No platforms chosen yet.', { size: 'sm', color: C.bad, margin: 'md' })]),
        off.length ? t(`Not posting to: ${off.map((p) => PLATFORM_NAME[p]).join(', ')}`, { size: 'xxs', color: C.faint, margin: 'md' }) : null,
        manage ? null : t('Change platforms, time and the rest in the web app.', { size: 'xxs', color: C.muted, margin: 'md' }),
      ],
      footer: manage ? buttonRows([link('Manage on the web', manage)]) : [],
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
      mark(platform),
      t(`${channel.name} · ${PLATFORM_NAME[platform]}`, { size: 'sm', flex: 1, weight: 'bold', margin: 'md' }),
      t(ready ? 'Connect ›' : 'app not set up', { size: 'xs', flex: 0, color: ready ? C.ink : C.warn, weight: 'bold' }),
    ], { margin: i ? 'sm' : undefined, paddingAll: '10px', cornerRadius: 'md', backgroundColor: C.panel2, alignItems: 'center', spacing: 'sm', ...(ready ? { action: link('Connect', url) } : {}) })),
    web: '',
  }));
}

/** The Drive folder of a channel (only the team can open it: Drive is not shared publicly). */
export const driveFolderUrl = (id) => (id ? `https://drive.google.com/drive/folders/${encodeURIComponent(id)}` : '');

/** What's waiting in Drive per channel. An empty channel gets an "Open in Drive" button. */
export function queueMessage(list, today) {
  if (!list.length) return textMsg('Nothing found in Drive yet.');
  const empty = list.filter((x) => !x.queued.length);
  return flex('Queue', bubble({
    header: plainHeader({ kicker: BRAND.kicker('queue'), title: 'Waiting in Drive', sub: plural(list.reduce((n, x) => n + x.queued.length, 0), 'video') }),
    body: [
      ...list.flatMap(({ channel, queued, planned, folders = [], next = null }, i) => [
        box('horizontal', [
          dot(colorOf(channel.color)),
          t(channel.name, { weight: 'bold', flex: 1, margin: 'md' }),
          t(`${queued.length} waiting`, { size: 'xs', color: queued.length ? C.muted : C.bad, flex: 0 }),
        ], { margin: i ? 'xl' : undefined, alignItems: 'center' }),
        ...planned.map((v) => t(`• ${formatDay(v.plan_date, today)} ${v.plan_time} · ${nameOf(v)} (${(STATUS[v.status] || [v.status])[0]})`, { size: 'xs' })),
        // what the plan says goes out next (the folders take turns, so it is not simply the first in the list)
        next ? t(`• next: ${formatDay(next.date, today)} ${next.time} · ${clip(nameOf(next.video), 60)}`, { size: 'xs', color: C.muted }) : null,
        ...(folders.length > 1 ? folders.slice(0, 6).map((f) => t(`• ${clip(folderName(f.name), 40)}: ${f.waiting} waiting`, { size: 'xs', color: C.muted }))
          : next ? [] : queued.slice(0, 3).map((v) => t(`• next: ${nameOf(v)}`, { size: 'xs', color: C.muted }))),
        !queued.length ? t('Nothing left: add episode folders to this channel in Drive.', { size: 'xs', color: C.bad }) : null,
      ]),
      empty.length ? t('In Drive: <Channel> / <Series, optional> / <Episode> / video.mp4 + post.txt (Title, Caption, Hashtags, AI).', { size: 'xxs', color: C.muted, margin: 'lg' }) : null,
    ],
    footer: buttonRows(empty.slice(0, 4).map((x) => link(empty.length === 1 ? 'Open in Drive' : `${clip(x.channel.name, 11)} in Drive`, driveFolderUrl(x.channel.id))), empty.map(() => 'secondary')),
    web: '',
  }));
}

/**
 * The status card, in plain words. `last`: { scan, tick, ai } ISO times of the last
 * successful Drive check, hourly run and AI answer; `when(iso)` writes one for people.
 */
export function statusMessage({ push, ai, members, drive, channels, last = {}, when = (x) => x || 'not yet', practice = [] }) {
  const pct = push.limit ? Math.round((push.used / push.limit) * 100) : 0;
  const aiWord = !ai || ai.off ? 'AI off' : ai.resting ? 'AI resting (its limit is reached for now; buttons and commands still work)' : 'AI working';
  return flex(`Status: ${push.used}/${push.limit} LINE messages used`, bubble({
    header: plainHeader({ kicker: BRAND.kicker('status'), title: 'How things are' }),
    body: [
      t(`LINE messages this month: ${push.used} of ${push.limit} used (${pct}%)`, { size: 'sm', weight: 'bold' }),
      t('At 90% the bot stops sending its own messages (the morning card, the daily summary and reports where everything worked); reports about failures still go out until 100%. Posting to the platforms carries on either way, and replies to your taps and commands are always free.', { size: 'xxs', color: C.muted }),
      sep(),
      t(aiWord, { size: 'sm', margin: 'md' }),
      t(`Last Drive check: ${when(last.scan)}`, { size: 'sm' }),
      t(`Last hourly run: ${when(last.tick)}`, { size: 'sm' }),
      t(`Last AI answer: ${when(last.ai)}`, { size: 'sm' }),
      sep(),
      t(`Drive: ${drive}`, { size: 'sm', margin: 'md' }),
      t(`Channels: ${channels}`, { size: 'sm' }),
      t(`Team members seen: ${members}`, { size: 'sm' }),
      // practice mode as the Sheet says it, and any cell that is neither clearly on nor off
      ...practice.map((x) => t(x.on ? `${x.name}: practice mode ON (nothing is sent)` : `${x.name}: ${x.note}`, { size: 'xxs', color: x.on ? C.warn : C.bad, wrap: true })),
    ],
    web: '/help',
  }));
}

/** "@<name> problems": only what needs a person, most urgent first. `items` come from Care.attention(). */
export function problemsMessage(items, { colors = {} } = {}) {
  const list = items.filter((a) => a.level !== 'info');
  if (!list.length) return textMsg('Nothing needs a person right now ✓');
  return flex(`${plural(list.length, 'thing')} need${list.length === 1 ? 's' : ''} a person`, bubble({
    header: plainHeader({ kicker: BRAND.kicker('problems'), title: `${plural(list.length, 'thing')} need${list.length === 1 ? 's' : ''} you`, sub: 'Most urgent first', tone: list.some((a) => a.level === 'error') ? 'bad' : 'warn' }),
    body: [
      ...list.slice(0, 10).map((a) => {
        const url = a.videoId ? webUrl(`/video/${a.videoId}`) : a.channelId ? webUrl(`/channel/${a.channelId}`) : '';
        return box('horizontal', [
          dot(a.level === 'error' ? C.bad : C.warn, '8px'),
          t(a.text, { size: 'xs', margin: 'md', flex: 1 }),
          url ? t('›', { size: 'sm', weight: 'bold', flex: 0, color: C.muted }) : null,
        ], { margin: 'sm', alignItems: 'flex-start', paddingTop: '2px', ...(url ? { action: link('Open', url) } : {}), ...(colors[a.channel] ? {} : {}) });
      }),
      list.length > 10 ? t(`…and ${list.length - 10} more on the web.`, { size: 'xxs', color: C.muted }) : null,
    ],
    web: '',
  }));
}

/**
 * "@<name> drafts": every draft or private post that still has to be made public by hand.
 * drafts = [{ video, platform, at, color, privacy }].
 */
export function draftsMessage(drafts, { when = (x) => x } = {}) {
  if (!drafts.length) return textMsg('No drafts waiting: nothing has to be published by hand ✓');
  const anyPrivate = drafts.some((d) => ['private', 'limited'].includes(audienceOf(d)));
  return flex(`${plural(drafts.length, 'draft')} to publish by hand`, bubble({
    header: plainHeader({ kicker: BRAND.kicker('drafts'), title: `${plural(drafts.length, 'draft')} to finish`, sub: anyPrivate ? 'Publish or make each one public in the app, then tap it here' : 'Publish each one in the app, then tap it here', tone: 'warn' }),
    body: drafts.slice(0, 10).map(({ video: v, platform, at, color, privacy }, i) => box('horizontal', [
      dot(colorOf(color)),
      box('vertical', [
        t(`${nameOf(v)}`, { size: 'sm', weight: 'bold', maxLines: 2 }),
        box('horizontal', [mark(platform, '14px'), t(audienceOf({ privacy }) === 'limited'
          ? `${v.channel} · on ${PLATFORM_NAME[platform]}, only friends or followers can see it, since ${when(at)}`
          : audienceOf({ privacy }) === 'private'
          ? `${v.channel} · on ${PLATFORM_NAME[platform]}, only the account can see it, since ${when(at)}`
          : `${v.channel} · in the ${PLATFORM_NAME[platform]} inbox since ${when(at)}`, { size: 'xxs', color: C.muted, flex: 1 })], { spacing: 'xs', alignItems: 'center' }),
      ], { flex: 1, margin: 'md' }),
    ], { margin: i ? 'md' : undefined, alignItems: 'center' })),
    footer: buttonRows(drafts.slice(0, 4).map(({ video: v, platform }) => postback(`✓ ${nameOf(v)}`, data('public', { v: v.id, p: platform }), `${PLATFORM_NAME[platform]} is public now: ${nameOf(v)}`)), drafts.map(() => 'secondary')),
    web: '',
  }));
}

// ---- the plan: what posts next, and deciding a day by hand --------------------------------
// `row` is one day of Library.plan(): { date, skip, picks: [{ video, source }], pin, stale, open, taken }.
const lower = (dayWord) => (/^(Today|Tomorrow)$/.test(dayWord) ? dayWord.toLowerCase() : `on ${dayWord}`);
const AUTO_WORD = { turns: 'automatic · folders take turns', shuffle: 'automatic · shuffled', order: 'automatic · in order' };
/** How a day's video was chosen, in a few words. */
export function sourceWord(row, order = 'turns') {
  const by = row?.pin?.by ? ` by ${row.pin.by}` : '';
  if (row?.skip) return `Skipped${by}`;
  const p = row?.picks?.[0];
  if (!p) return '';
  if (p.source === 'pin') return `Picked${by}`;
  if (p.source === 'folder') return `Folder picked${by}`;
  return AUTO_WORD[order] || 'automatic';
}
/** A date picker button (LINE's own calendar): the day comes back in the postback's params.date. */
export const datePicker = (label, d, { initial, min, max } = {}) => ({
  type: 'datetimepicker', label: clip(label, 20), data: d, mode: 'date',
  ...(initial ? { initial } : {}), ...(min ? { min } : {}), ...(max ? { max } : {}),
});
/** One tappable line: a main text, a small line under it, and a word on the right. */
function pickRow(main, sub, action, { right = 'Pick ›', first = false, color = C.ink, lead = null } = {}) {
  return box('horizontal', [
    lead,
    box('vertical', [
      t(main, { size: 'sm', weight: 'bold', maxLines: 2, color }),
      sub ? t(sub, { size: 'xxs', color: C.muted, maxLines: 2 }) : null,
    ], { flex: 1, ...(lead ? { margin: 'md' } : {}) }),
    right ? t(right, { size: 'xs', weight: 'bold', flex: 0, gravity: 'center' }) : null,
  ], { ...(action ? { action } : {}), paddingAll: '10px', cornerRadius: 'md', backgroundColor: C.panel2, margin: first ? 'md' : 'sm', alignItems: 'center' });
}

/**
 * "Next up": what each channel in auto-post mode posts next, one line per channel. It rides
 * in the upload report's push (no extra cost) and follows "@<name> today". Tapping a line
 * opens that day (a reply): pick another video, skip the day, or back to automatic.
 * items: [{ channel, date, row, blocked, left }] (`blocked`: why nothing can go out, in
 * words; `left`: how many of the channel's videos can still be picked).
 */
export function nextUpMessage(items = [], { today } = {}) {
  if (!items.length) return null;
  const said = [];
  const rows = items.slice(0, 8).map(({ channel: ch, date, row, blocked = '', left = 0, wait = '' }, i) => {
    const v = row?.picks?.[0]?.video || null;
    const when = `${formatDay(date, today)} ${ch.time}`;
    const [main, color] = blocked ? [blocked, C.bad]
      : row?.skip ? [`No post this day${row.pin?.by ? ` (${row.pin.by})` : ''}`, C.muted]
        : v ? [nameOf(v), C.ink] : [wait || 'No videos left in Drive', C.bad];
    const sub = v && !blocked ? [folderName(folderOf(v)), sourceWord(row, ch.folderOrder), left <= 3 ? `${plural(left, 'video')} left` : ''].filter(Boolean).join(' · ') : '';
    said.push(`${ch.name} ${when}: ${v && !blocked ? nameOf(v) : main}`);
    return pickRow(clip(main, 90), `${ch.name} · ${when}${sub ? ` · ${clip(sub, 90)}` : ''}`,
      postback('Change', data('day', { c: ch.id, d: date }), `${ch.name}: ${formatDay(date, today)}`),
      { right: 'Change ›', first: !i, color, lead: dot(colorOf(ch.color)) });
  });
  return flex(clip(`⏭ Next up · ${said.join(' · ')}`, 380), bubble({
    header: plainHeader({ kicker: BRAND.kicker('next up'), title: 'Next up', sub: 'Posted by itself at that time. Tap a line to pick another video or skip the day.' }),
    body: [...rows, items.length > 8 ? t(`…and ${items.length - 8} more channels on the web.`, { size: 'xxs', color: C.muted }) : null],
    web: '/calendar',
  }));
}

/**
 * One day of one channel: what posts, how it was chosen, and the buttons to change it
 * (pick another, skip the day, back to automatic). `links`: { thumb, watch } of its video.
 */
export function dayMessage({ channel: ch, date, row, today, links = null, logo = '', blocked = '', wait = '' }) {
  const v = row?.picks?.[0]?.video || null;
  const day = formatDay(date, today);
  const closed = row && !row.open; // the day takes no more picks (today when it is too late, a paused channel)
  const head = row?.skip ? 'Nothing is posted this day' : v ? nameOf(v)
    : !ch.isActive ? 'Paused: nothing is planned' : closed ? (date === today ? 'Nothing more is planned for today' : 'Nothing more can be planned for this day') : wait || 'No videos left in Drive';
  const word = sourceWord(row, ch.folderOrder);
  const body = [
    t(`${day} · ${ch.time}`, { size: 'xs', weight: 'bold', color: C.muted }),
    t(head, { weight: 'bold', size: 'md', margin: 'sm', color: v || row?.skip ? C.ink : C.bad }),
    v ? t(v.series ? `${v.series} · ${v.episode}` : v.episode, { size: 'xxs', color: C.muted }) : null,
    v?.caption ? t(clip(v.caption, CARD_TEXT.caption), { size: 'xs', color: C.muted, maxLines: 3, margin: 'sm' }) : null,
    word ? tags([tag(word.replace(/^./, (x) => x.toUpperCase()), row?.pin ? 'ink' : 'plain')], { margin: 'md' }) : null,
    row?.stale ? t(`What ${row.pin?.by || 'someone'} picked for this day cannot be used any more (it was posted, removed, or its folder has nothing left), so the folder order decides.`, { size: 'xxs', color: C.warn }) : null,
    v || row?.skip ? t(row?.skip ? 'The day after follows the plan as usual.' : ch.isAuto ? 'It is posted by itself at that time. Nobody has to approve it.' : 'This channel asks for an approval that morning.', { size: 'xxs', color: C.muted }) : null,
    // what keeps the channel from posting at all (on hold, practice mode, no account): said in red, never a promise
    v && blocked ? t(`${blocked}: nothing is posted until that is fixed.`, { size: 'xxs', color: C.bad }) : null,
  ];
  const where = { c: ch.id, d: date };
  const acts = closed ? [] : [
    postback('⇄ Pick another', data('choose', where), `Pick another: ${ch.name} ${lower(day)}`),
    row?.skip ? null : postback('⏭ No post this day', data('skip', where), `No post: ${ch.name} ${lower(day)}`),
    row?.pin ? postback('↩ Back to automatic', data('unpin', where), `Back to automatic: ${ch.name} ${lower(day)}`) : null,
    // the one way to stop a video for good on a channel that posts by itself (Undo brings it back)
    v ? postback('✕ Never post this', data('reject', { v: v.id }), `Never post: ${clip(nameOf(v), 60)}`) : null,
  ].filter(Boolean);
  if (v && links?.watch) acts.push(link('▶ Watch', links.watch));
  const image = v && links?.thumb ? { type: 'image', url: links.thumb, size: 'full', aspectRatio: '4:3', aspectMode: 'cover', ...(links.watch ? { action: link('Watch', links.watch) } : {}) } : undefined;
  return flex(clip(`${ch.name} · ${day} ${ch.time}: ${v ? nameOf(v) : head}`, 380), bubble({
    header: band(ch.name, ch.color, day, logo), image, body,
    footer: acts.length ? buttonRows(acts, acts.map(() => 'secondary')) : [], web: '/calendar',
  }));
}

/**
 * Pick what a channel posts on a day: one of its folders (the folder's next video) or one
 * video. folders: [{ name, key, waiting, next }] (plan.foldersOf); videos: the ones offered.
 */
export function chooseMessage({ channel: ch, date, today, folders = [], videos = [], logo = '' }) {
  if (!folders.length && !videos.length) return textMsg(`No ${ch.name} videos are waiting in Drive, so there is nothing to pick.`);
  const day = formatDay(date, today);
  const where = { c: ch.id, d: date };
  const folderRows = folders.length > 1 ? folders.slice(0, 6).map((f, i) => pickRow(clip(folderName(f.name), 70), `${plural(f.waiting, 'video')} waiting · next: ${clip(nameOf(f.next), 60)}`,
    postback('Pick', data('pinf', { ...where, f: f.key }), `${folderName(f.name)}: ${ch.name} ${lower(day)}`), { first: !i })) : [];
  const videoRows = videos.slice(0, 6).map((v, i) => pickRow(clip(nameOf(v), 90), [folderName(folderOf(v)), v.episode].filter(Boolean).join(' · '),
    postback('Pick', data('pinv', { ...where, v: v.id }), `${nameOf(v)}: ${ch.name} ${lower(day)}`), { first: !i }));
  return flex(clip(`Pick what ${ch.name} posts ${lower(day)}`, 380), bubble({
    header: band(ch.name, ch.color, 'Pick', logo),
    body: [
      t(`What should ${ch.name} post ${lower(day)}?`, { weight: 'bold', size: 'md' }),
      folderRows.length ? t('A folder (its next video)', { size: 'xxs', weight: 'bold', color: C.muted, margin: 'lg' }) : null,
      ...folderRows,
      videoRows.length ? t(folderRows.length ? 'Or one video' : 'One video', { size: 'xxs', weight: 'bold', color: C.muted, margin: 'lg' }) : null,
      ...videoRows,
      t('More videos and other days: the Calendar on the web.', { size: 'xxs', color: C.muted, margin: 'lg' }),
    ],
    web: '/calendar',
  }));
}

/**
 * "@<name> plan": the next days of every channel, one bubble per channel. Tapping a day opens
 * it (dayMessage); the date button opens any other day. list: [{ channel, rows, logo }].
 */
export function planMessage(list = [], { today } = {}) {
  if (!list.length) return textMsg(`No channels yet. Make a folder per channel inside the Drive folder, then type "${BRAND.cmd('scan')}".`);
  const bubbles = list.map(({ channel: ch, rows, logo = '', blocked = '', wait = '', states = {} }) => {
    const lines = rows.map((r, i) => {
      const done = r.picks.length ? null : r.taken?.[0] || null; // a video already planned or posted for that day
      const v = r.picks[0]?.video || done || null;
      const word = r.skip ? 'No post' : v ? nameOf(v) : !ch.isActive ? 'Paused' : r.open ? (wait || 'No videos left') : r.date === today ? 'Nothing more today' : 'Nothing';
      // ✓ only for a video that is really published; anything else is named by its state word
      const st = done ? states[done.id] || null : null;
      const mark = r.skip ? '⏭' : done ? (st?.key === 'published' ? '✓' : clip(st?.label || (STATUS[done.status] || [done.status])[0], 22)) : r.pin && !r.stale ? '📌' : '';
      return box('horizontal', [
        t(formatDay(r.date, today), { size: 'xs', weight: 'bold', flex: 4, wrap: false }),
        t(clip(word, 40), { size: 'xs', flex: 7, maxLines: 1, wrap: false, color: v ? C.ink : r.skip ? C.muted : C.bad }),
        mark ? t(mark, { size: 'xs', flex: 0, wrap: false }) : null,
      ], { margin: i ? 'sm' : 'md', paddingTop: '6px', paddingBottom: '6px', spacing: 'md', alignItems: 'center',
        action: postback('Open', data('day', { c: ch.id, d: r.date }), `${ch.name}: ${formatDay(r.date, today)}`) });
    });
    return bubble({
      header: band(ch.name, ch.color, ch.isAuto ? 'Auto-post' : 'Needs approval', logo),
      body: [
        blocked ? t(`${blocked}: nothing is posted until that is fixed.`, { size: 'xxs', color: C.bad })
          : t(!ch.isActive ? 'Paused: nothing is planned.' : ch.isAuto ? `Posts by itself every day at ${ch.time}. Tap a day to change it.` : `Asks for an approval each morning, then posts at ${ch.time}. Tap a day to change it.`, { size: 'xxs', color: C.muted }),
        ...lines,
        t('📌 picked by hand · ⏭ no post · ✓ done', { size: 'xxs', color: C.faint, margin: 'md' }),
      ],
      footer: buttonRows([datePicker('📅 Another day', data('day', { c: ch.id }), { min: today, max: addDays(today, 180) })], ['secondary']),
      web: '/calendar',
    });
  });
  // channels that do not fit one card are named, never dropped without a word
  const n = fitting(bubbles);
  const shown = bubbles.slice(0, n);
  const msg = flex(clip(`🗓 Plan · ${list.slice(0, n).map((x) => x.channel.name).join(', ')}`, 380), carousel(shown));
  return n < bubbles.length ? [msg, textMsg(`${plural(bubbles.length - n, 'more channel')} on the Calendar on the web: ${clip(list.slice(n).map((x) => x.channel.name).join(', '), 300)}.`)] : msg;
}

/**
 * The short daily summary. `s` comes from Care.summary():
 *   { day, yesterday, channels: [{ name, color, posted, drafts, failed, today, waiting, active, hold }], attention: [{ level, text }] }
 * `checks` is how many hourly checks ran since the last summary. "posted" counts only
 * what is really published; drafts are counted on their own.
 */
export function summaryMessage(s, { checks = null } = {}) {
  const posted = s.channels.reduce((n, c) => n + c.posted, 0);
  const drafts = s.channels.reduce((n, c) => n + (c.drafts || 0), 0);
  const failed = s.channels.reduce((n, c) => n + c.failed, 0);
  const needs = s.attention.filter((a) => a.level !== 'info');
  const held = s.channels.filter((c) => c.hold);
  const title = held.length ? `${held.map((c) => c.name).join(', ')}: uploads ON HOLD` : needs.length ? `${plural(needs.length, 'thing')} need${needs.length === 1 ? 's' : ''} attention` : 'All running fine';
  const rows = s.channels.filter((c) => c.active || c.posted || c.failed || c.drafts || c.hold).slice(0, 8).map((c) => box('horizontal', [
    dot(colorOf(c.color)),
    t(c.name, { size: 'xs', weight: 'bold', flex: 1, margin: 'md', wrap: false }),
    t(c.hold ? 'ON HOLD' : `${c.posted} published${c.drafts ? ` · ${c.drafts} draft${c.drafts === 1 ? '' : 's'}` : ''}${c.failed ? ` · ${c.failed} failed` : ''} · ${c.waiting} waiting`, { size: 'xxs', color: c.hold || c.failed ? C.bad : C.muted, flex: 0, align: 'end', weight: c.hold ? 'bold' : 'regular' }),
  ], { margin: 'sm', alignItems: 'center' }));
  // published / failed: yesterday. Drafts: every one still to finish, whatever its day.
  const yest = `Yesterday: ${posted} published${failed ? `, ${failed} failed` : ''}${drafts ? ` · ${drafts} draft${drafts === 1 ? '' : 's'} still to finish` : ''}`;
  return flex(`🗒 Daily summary: ${posted} published, ${failed} failed yesterday${drafts ? `; ${drafts} draft${drafts === 1 ? '' : 's'} still to finish` : ''}. ${title}.`, bubble({
    header: plainHeader({ kicker: BRAND.kicker('daily summary'), title, sub: `${yest}${checks === null ? '' : ` · ${plural(checks, 'hourly check')} ran`}`, tone: held.length ? 'bad' : needs.length ? 'warn' : '' }),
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

export function infoMessage({ title, sub, lines = [], steps = [], buttons = [], tone = '', web = '', kicker = '' }) {
  return flex(`${title}${sub ? ' · ' + sub : ''}`, bubble({
    header: plainHeader({ title, sub, tone, kicker }),
    body: [
      ...lines.map((l) => t(l, { size: 'sm' })),
      ...steps.map((st, i) => box('horizontal', [
        t(String(i + 1), { size: 'xs', weight: 'bold', color: C.muted, flex: 0 }),
        box('vertical', [
          t(st.text, { size: 'sm', weight: st.cmd ? 'bold' : 'regular' }),
          st.hint ? t(st.hint, { size: 'xxs', color: C.muted }) : null,
        ], { flex: 1, margin: 'md' }),
      ], { margin: 'sm', paddingAll: '8px', cornerRadius: 'md', ...(st.cmd ? { action: say(st.text, st.cmd), backgroundColor: C.panel2 } : {}) })),
    ],
    footer: buttons.length ? buttonRows(buttons.slice(0, 4)) : [],
    web,
  }));
}

export function helpMessage() {
  const b = BRAND.at;
  return infoMessage({
    title: `Talk to ${b} like this`, sub: 'Tap a command below. Normal chat is ignored.',
    steps: [
      { text: `${b} today`, cmd: `${b} today`, hint: 'what needs you, then today\'s videos' },
      { text: `${b} plan`, cmd: `${b} plan`, hint: 'the next days: pick a video or folder, or no post' },
      { text: `${b} post <folder>`, hint: 'the next post comes from that folder' },
      { text: `${b} problems`, cmd: `${b} problems`, hint: 'only what needs a person' },
      { text: `${b} drafts`, cmd: `${b} drafts`, hint: 'drafts still to publish by hand' },
      { text: `${b} queue`, cmd: `${b} queue`, hint: 'what is waiting in Drive' },
      { text: `${b} channels`, cmd: `${b} channels`, hint: 'platforms, accounts, time' },
      { text: `${b} connect`, cmd: `${b} connect`, hint: 'sign-in links for accounts' },
      { text: `${b} scan`, cmd: `${b} scan`, hint: 're-read Drive now' },
      { text: `${b} status`, cmd: `${b} status`, hint: 'LINE messages left, AI, last checks' },
      { text: `${b} board`, cmd: `${b} board`, hint: 'the web app' },
      { text: `${b} <any question>`, hint: 'asks the AI about your videos' },
    ],
    web: '/help',
  });
}
