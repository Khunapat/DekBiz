// The morning card must always reach the team (16 Dec 2026): LINE refused it for a week
// because it was over 50 KB (long Thai post text read whole from caption files without
// labels), so nothing was approved and nothing was uploaded.
//   1. cards carry only a short piece of the post text and never grow past LINE's limits
//      (videos that do not fit are counted on the first card, the most urgent come first)
//   2. if LINE still refuses the card, a short text goes instead (and LINE's own words are logged)
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, flat } from './helpers.js';
import * as F from '../src/flex.js';
import { lineSaid } from '../src/line.js';
import { checkMessage } from '../scripts/flex-check.mjs';

const at = (hhmm, day = '2026-12-01') => new Date(`${day}T${hhmm}:00+07:00`);
const PARA = 'ร้านก๋วยเตี๋ยวขายชามละห้าสิบบาท แต่กำไรจริงเหลือเท่าไหร่ ลองแยกต้นทุนทีละส่วน ทั้งเส้น น้ำซุป ค่าแรง ค่าเช่า และค่าแก๊ส 🍜 ';
const LONG = [PARA.repeat(5), PARA.repeat(5), PARA.repeat(4), 'เสียงบรรยาย: AI'].join('\n\n');
const TOO_BIG = { message: 'A message (messages[0]) in the request body is invalid', details: [{ message: 'Too large flex message. The maximum size of JSON data that defines a carousel is 50 KB.' }] };
const lineError = (body = TOO_BIG) => Object.assign(new Error('400 - Bad Request'), { status: 400, body: JSON.stringify(body) });

function video(id, extra = {}) {
  return {
    id, channel: 'DekBiz', channel_id: 'c1', series: 'Dek-Biz 101', episode: `EP.${id}`, title: PARA.slice(0, 98), caption: LONG,
    hashtags: '#ธุรกิจ #ต้นทุน #กำไร '.repeat(20).trim(), ai: 'yes', status: 'proposed', plan_date: '2026-12-16', plan_time: '13:00', ...extra,
  };
}
const opts = (id) => ({
  today: '2026-12-16', color: '#B91C1C', platforms: ['youtube', 'tiktok', 'instagram', 'facebook'], connected: new Set(['youtube', 'tiktok', 'instagram', 'facebook']),
  accounts: { youtube: 'DekBiz', tiktok: 'dek.biz', instagram: 'dek.biz', facebook: 'DekBiz' }, logo: '/assets/logos/abc.png?v=1',
  links: { thumb: `https://bot.example.run.app/media/thumb/${id}?e=1797400000&s=${'x'.repeat(43)}`, watch: `https://bot.example.run.app/media/watch/${id}?e=1797400000&s=${'x'.repeat(43)}` },
});
const draft = [{ platform: 'youtube', status: 'posted', url: 'https://youtube.com/shorts/abc' }, { platform: 'tiktok', status: 'posted', privacy: 'draft', started: '2026-12-05T06:00:00Z' }];
function morning(drafts = 5) {
  F.configure({ web: (p) => `https://liff.line.me/2000000000-sample${p}` });
  F.setAssetBase('https://bot.example.run.app');
  const needs = Array.from({ length: drafts }, (_, i) => ({ video: video(`d${i}`, { status: 'posted', plan_date: '2026-12-05' }), ...opts(`d${i}`), results: draft }));
  return F.reviewMessage([{ video: video('v1'), ...opts('v1') }], { today: '2026-12-16', now: { day: '2026-12-16', time: '08:00' }, skipped: 1, needs });
}

test('clip: never more than asked, never half an emoji, "…" only when cut', () => {
  assert.equal(F.clip('short', 10), 'short');
  assert.equal(F.clip('abcdefghij', 10), 'abcdefghij');
  assert.equal(F.clip('abcdefghijk', 10), 'abcdefghi…');
  const cut = F.clip('🍜'.repeat(20), 11);
  assert.ok(cut.length <= 11);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(cut), 'no lone half of an emoji');
  assert.equal(F.clip(null, 5), '');
  assert.equal(F.clip('abc', 0), '');
  // labels and the text LINE shows after a tap use it too
  const pb = F.postback(`✓ ${'🍜'.repeat(15)}`, 'a=x', `Approve: ${'🍜'.repeat(200)}`);
  assert.ok(pb.label.length <= 20 && pb.displayText.length <= 300);
  assert.ok(!/[\uD800-\uDBFF]$/.test(pb.label.replace(/…$/, '')) && !/[\uD800-\uDBFF]$/.test(pb.displayText.replace(/…$/, '')));
});

test('lineSize counts every non-ASCII character as 6 bytes (never less than what is sent)', () => {
  assert.equal(F.lineSize({ a: 'x' }), JSON.stringify({ a: 'x' }).length);
  assert.equal(F.lineSize({ a: 'ก' }), JSON.stringify({ a: 'x' }).length + 5);
  const big = morning();
  assert.ok(F.lineSize(big.contents) >= Buffer.byteLength(JSON.stringify(big.contents)));
});

test('the morning card with long Thai post text stays inside LINE limits; the video to approve comes first', () => {
  const m = morning(5);
  assert.deepEqual(checkMessage(m), []);
  assert.ok(F.lineSize(m.contents) <= F.CAROUSEL_MAX, `${F.lineSize(m.contents)} bytes`);
  for (const b of m.contents.contents) assert.ok(F.lineSize(b) <= F.BUBBLE_MAX);
  const [intro, first] = m.contents.contents;
  assert.match(flat(first), /Approve/, 'the video waiting for approval is on the card, first after the summary');
  assert.match(flat(first), /EP\.v1/);
  // the card carries a short piece of the caption, not all 2,000 characters
  const caption = first.body.contents.find((c) => c.type === 'text' && c.maxLines === 3);
  assert.ok(caption.text.length <= F.CARD_TEXT.caption && caption.text.endsWith('…'));
  // videos that did not fit are counted on the first card, never left off silently
  const shown = m.contents.contents.length - 1;
  if (shown < 6) assert.match(flat(intro), new RegExp(`${6 - shown} more videos? (is|are) only on the web`));
  else assert.doesNotMatch(flat(intro), /only on the web/);
});

test('twelve videos: as many as fit, the rest counted; a carousel never has more than 12 bubbles', () => {
  const m = morning(14);
  assert.deepEqual(checkMessage(m), []);
  const shown = m.contents.contents.length - 1;
  assert.ok(shown >= 1 && shown <= 11);
  assert.match(flat(m.contents.contents[0]), new RegExp(`${15 - shown} more videos are only on the web`));
  // never more than 12 bubbles, however small
  const tiny = { type: 'bubble', body: { type: 'box', layout: 'vertical', contents: [] } };
  assert.equal(F.fitting(Array(20).fill(tiny)), 12);
  assert.equal(F.fitting([tiny]), 1);
  // short post text: everything fits and nothing is said about the web
  const small = F.reviewMessage([{ video: { ...video('v1'), caption: 'short', hashtags: '#a', title: 'One' }, ...opts('v1') }], { today: '2026-12-16', now: { day: '2026-12-16', time: '08:00' } });
  assert.doesNotMatch(flat(small), /only on the web/);
});

test('lineSaid gives LINE\'s own words, not just "400 - Bad Request"', () => {
  assert.match(lineSaid(lineError()), /Too large flex message\. The maximum size of JSON data that defines a carousel is 50 KB\./);
  assert.match(lineSaid(lineError({ message: 'The request body has 1 error(s)', details: [{ message: 'must be specified', property: 'messages[0].text' }] })), /messages\[0\]\.text: must be specified/);
  assert.equal(lineSaid(new Error('socket hang up')), 'socket hang up');
  assert.match(lineSaid(Object.assign(new Error('400'), { body: 'not json' })), /not json/);
});

test('LINE refuses the review card even alone: a short text with the videos goes instead (one push), with LINE\'s words in the log', async () => {
  const w = await makeWorld();
  const real = w.client.pushMessage.bind(w.client);
  w.client.pushMessage = async (r) => { if (r.messages.some((m) => m.type === 'flex')) throw lineError(); return real(r); };
  w.setNow(at('08:00'));
  const out = await w.scheduler.tick();
  assert.equal(out.review.sent, true);
  assert.equal(out.review.plain, true);
  assert.equal(w.client.pushes.length, 1, 'only the text was delivered');
  const [msg] = w.client.pushes[0].messages;
  assert.equal(msg.type, 'text');
  assert.match(msg.text, /The door/);
  assert.match(msg.text, /Approve on the web: https:\/\/liff\.line\.me\//);
  assert.doesNotMatch(msg.text, /type .*today/i, 'not "@bot today": that reply would be the same refused card');
  const rows = await w.log();
  assert.ok(rows.some((r) => r.action === 'push_failed' && /Too large flex message/.test(r.detail) && /short text message .* was sent instead/.test(r.detail)));
  assert.ok(rows.some((r) => r.action === 'review_sent' && /review text \(the card was refused by LINE\)/.test(r.detail)));
  assert.ok(!rows.some((r) => r.action === 'cron_error'), 'no "could not be made or sent" any more');
});

test('no answer from LINE (the card may have arrived) is still an error, and no text is sent after it', async () => {
  const w = await makeWorld();
  const real = w.client.pushMessage.bind(w.client);
  // only the card gets no answer: a text would go through, so any text sent would show here
  w.client.pushMessage = async (r) => { if (r.messages.some((m) => m.type === 'flex')) throw new Error('socket hang up'); return real(r); };
  w.setNow(at('08:00'));
  const out = await w.scheduler.tick();
  assert.ok(out.review.error);
  assert.equal(w.client.pushes.length, 0, 'no text after a card LINE may have delivered');
  assert.ok(!(await w.log()).some((r) => r.action === 'review_sent'));
  // the same for the report card
  const w2 = await makeWorld();
  await w2.connect('Night Tales', ['youtube']);
  w2.setNow(at('08:00'));
  await w2.scheduler.tick();
  await w2.tap('Jai', await w2.approveTap((await w2.video('The door')).id));
  w2.setNow(at('13:00'));
  w2.library.sync = async () => ({ skipped: 'test' });
  const before = w2.client.pushes.length;
  const real2 = w2.client.pushMessage.bind(w2.client);
  w2.client.pushMessage = async (r) => { if (r.messages.some((m) => m.type === 'flex')) throw Object.assign(new Error('LINE 500'), { status: 500 }); return real2(r); };
  const out2 = await w2.scheduler.tick();
  assert.equal(out2.uploads.sent, false);
  assert.equal(w2.client.pushes.length, before, 'no text report after a 5xx');
});

test('LINE refuses the card AND the text (bot left the group): one row says both, no "sent instead"', async () => {
  const w = await makeWorld();
  w.client.pushMessage = async () => { throw lineError({ message: "The property, 'to', in the request body is invalid (line: -, column: -)" }); };
  w.setNow(at('08:00'));
  const out = await w.scheduler.tick();
  assert.equal(out.review.sent, false);
  const rows = (await w.log()).filter((r) => r.action === 'push_failed');
  assert.equal(rows.length, 2, 'the pair, then the card alone and its text in one row');
  assert.match(rows.at(-1).detail, /nor the short text sent in its place/);
  assert.ok(!rows.some((r) => /was sent instead/.test(r.detail)));
  assert.ok(!(await w.log()).some((r) => r.action === 'cron_error' || r.action === 'review_sent'));
});

test('LINE refuses the upload report card: the same news goes as a short text', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const door = await w.video('The door');
  await w.tap('Jai', await w.approveTap(door.id));
  w.setNow(at('13:00'));
  w.library.sync = async () => ({ skipped: 'test' });
  const real = w.client.pushMessage.bind(w.client);
  const before = w.client.pushes.length;
  w.client.pushMessage = async (r) => { if (r.messages.some((m) => m.type === 'flex')) throw lineError(); return real(r); };
  const out = await w.scheduler.tick();
  assert.equal(out.uploads.uploaded, 1);
  const sent = w.client.pushes.slice(before);
  assert.equal(out.uploads.sent, true, 'REPORT_MODE is "all" by default: the report is sent');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].messages[0].type, 'text');
  assert.match(sent[0].messages[0].text, /Upload report[\s\S]*The door/);
  assert.ok((await w.log()).some((r) => r.action === 'push_failed' && /Too large flex message/.test(r.detail) && /short text report was sent instead/.test(r.detail)));
});

test('a big upload report: failed and unsure videos come first, the published ones left off are counted', () => {
  F.configure({ web: (p) => `https://liff.line.me/2000000000-sample${p}` });
  F.setAssetBase('https://bot.example.run.app');
  const ch = { id: 'c1', name: 'DekBiz', color: '#B91C1C', platformList: ['youtube', 'tiktok', 'instagram', 'facebook'] };
  const ok = ['youtube', 'tiktok', 'instagram', 'facebook'].map((p) => ({ platform: p, status: 'posted', url: `https://example.com/${p}/x` }));
  const bad = ['youtube', 'tiktok', 'instagram', 'facebook'].map((p) => ({ platform: p, status: 'failed', error: `${p} said no: ${PARA}` }));
  const reports = Array.from({ length: 12 }, (_, i) => ({ video: video(`r${i}`, { status: 'posted' }), channel: ch, results: ok }));
  reports.push({ video: video('broken', { status: 'failed', episode: 'EP.broken' }), channel: ch, results: bad });
  const m = F.reportMessage(reports);
  assert.deepEqual(checkMessage(m), []);
  assert.ok(F.lineSize(m.contents) <= F.CAROUSEL_MAX);
  const bubbles = m.contents.contents;
  assert.match(flat(bubbles[0]), /a=retry&v=broken/, 'the failed video is first');
  const left = reports.length - bubbles.length;
  assert.ok(left > 0, 'this report is too big for one card');
  assert.match(flat(bubbles[0]), new RegExp(`${left} more videos? from this run (is|are) only on the web`));
  assert.match(m.altText, /12 published, 1 failed/);
  // a small report: nothing is left off and nothing is said about the web
  const small = F.reportMessage(reports.slice(0, 2));
  assert.equal(small.contents.contents.length, 2);
  assert.doesNotMatch(flat(small), /only on the web/);
});
