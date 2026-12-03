// Round 2: truthful status, approvals that belong to a version, no duplicate file across
// folders, the real post time, AI answers from the truth, the new LINE cards, logos,
// "Hold all uploads" and practice mode. The four cases Astra found are marked ASTRA.

import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { PNG } from 'pngjs';
import { makeWorld, flat, tapData, postbacks, TREE } from './helpers.js';
import { videoState, postSlot, isDraft, sigOf, sigChanges, sayChanges, platformState } from '../src/states.js';
import { dataBlock, systemPrompt } from '../src/ai/ask.js';
import { squareLogo, logoKey, logoPath, initialOf } from '../src/logos.js';
import { webRoutes } from '../src/routes.js';
import { boardRouter, makeShell } from '../src/board/routes.js';
import { LAST_KEY } from '../src/health.js';
import * as F from '../src/flex.js';

const at = (bkk, day = '2026-12-01') => new Date(`${day}T${bkk}:00+07:00`);
const copy = (o) => JSON.parse(JSON.stringify(o));
/** TikTok as it runs live until its audit: every upload lands in the TikTok inbox as a draft. */
function inboxMode(w) {
  const real = w.platforms.tiktok.upload;
  w.platforms.tiktok.upload = async (a) => ({ ...(await real(a)), url: '', privacy: 'draft', note: 'In the TikTok app inbox: open TikTok and post it' });
}
async function approvedDoor(w, by = 'Jai') {
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const door = await w.video('The door');
  await w.tap(by, tapData('approve', { v: door.id }));
  return door;
}
const rows = async (w, id) => w.library.uploads(id, { fresh: true });
const stateOf = async (w, title) => {
  const v = await w.video(title);
  const ch = await w.library.channel(v.channel_id);
  return videoState(v, await rows(w, v.id), { platforms: ch.platformList, accounts: ch, hold: ch.isHeld });
};

// ---- A. truthful status ---------------------------------------------------------------
test('ASTRA: a TikTok inbox draft is "Draft delivered", never published, on the card, the web, the summary and the counts', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  inboxMode(w);
  await approvedDoor(w);
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  const st = await stateOf(w, 'The door');
  assert.equal(st.key, 'draft');
  assert.equal(st.label, 'Draft delivered · finish in TikTok');
  assert.notEqual(st.tone, 'ok', 'a draft is never green');
  assert.deepEqual(st.lines.map((l) => [l.platform, l.key]), [['youtube', 'published'], ['tiktok', 'draft']]);
  // the report card: no ✓ for the draft, and it says what to do
  const report = flat(w.client.pushes.at(-1).messages);
  assert.match(report, /Draft delivered · Finish in TikTok/);
  assert.doesNotMatch(report, /TikTok[^"]*"[^}]*Published ✓/);
  assert.match(report, /It's public now/);
  assert.match(report, /Upload report: 1 draft to finish/);
  // "needs attention" until a person says it is public
  const att = await w.care.attention();
  const doorId = (await w.video('The door')).id;
  assert.ok(att.some((a) => a.key === `draft:${doorId}:tiktok` && a.kind === 'draft'), JSON.stringify(att.map((a) => a.key)));
  // the next morning's summary counts the draft apart from what is published
  w.setNow(at('08:00', '2026-12-02'));
  const s = await w.care.summary();
  const nt = s.channels.find((c) => c.name === 'Night Tales');
  assert.equal(nt.posted, 1, 'only the YouTube upload counts as published');
  assert.equal(nt.drafts, 1, 'the TikTok draft is counted on its own');
  assert.match(flat(F.summaryMessage(s)), /Yesterday: 1 published · 1 draft still to finish/);
  // the day after, the same draft is still counted (every draft still to finish, not only yesterday's)
  w.setNow(at('08:00', '2026-12-03'));
  assert.equal((await w.care.summary()).channels.find((c) => c.name === 'Night Tales').drafts, 1);
});

test('ASTRA: a draft row written before this update (privacy "draft", no published_at) shows as a draft with no Sheet edit', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['tiktok']);
  const door = await w.video('The door');
  // exactly what the live bot wrote for the posted Test video
  await w.db.update('Videos', 'id', door.id, { status: 'posted', plan_date: '2026-12-01', plan_time: '00:00' });
  await w.library.recordUpload({ video_id: door.id, platform: 'tiktok', status: 'posted', url: '', remote_id: 'p1', privacy: 'draft', error: 'In the TikTok app inbox: open TikTok and post it', started: at('00:16').toISOString(), finished: at('00:17').toISOString(), by: 'schedule' });
  const st = await stateOf(w, 'The door');
  assert.equal(st.key, 'draft');
  assert.ok(isDraft((await rows(w, door.id))[0]));
  // and it is never sent again: it counts as "already sent"
  const r = await w.actions.retry(door.id, 'Jai', 'LINE');
  assert.equal(r.ok, false);
  await w.scheduler.tick();
  assert.equal(w.platforms.tiktok.uploads.length, 0);
});

test('never twice: a draft counts as sent; "Post again" is not offered for it and a run never resends it', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  inboxMode(w);
  const door = await approvedDoor(w);
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  const card = w.client.pushes.at(-1).messages;
  assert.ok(!postbacks(card).some((d) => d.startsWith('a=again')), 'no "Post again" on a draft');
  await w.tap('Jai', tapData('retry', { v: door.id }));
  w.setNow(at('14:00'));
  await w.scheduler.tick();
  assert.equal(w.platforms.tiktok.uploads.length, 1, 'sent once');
  assert.equal(w.platforms.youtube.uploads.length, 1);
});

test('"It\'s public now": records who, when and the link; the video becomes Published; once only', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['tiktok']);
  inboxMode(w);
  const door = await approvedDoor(w);
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  w.setNow(at('19:40'));
  const r = await w.tap('Kiak', tapData('public', { v: door.id, p: 'tiktok' }));
  assert.match(flat(r), /is public on TikTok now/);
  const u = (await rows(w, door.id))[0];
  assert.equal(u.published_by, 'Kiak');
  assert.equal(u.published_at, at('19:40').toISOString());
  assert.equal((await stateOf(w, 'The door')).key, 'published');
  assert.ok(!(await w.care.attention()).some((a) => a.key.startsWith('draft:')), 'off the attention list');
  assert.ok((await w.log()).some((x) => x.action === 'published' && x.who === 'Kiak'));
  const again = await w.actions.markPublic(door.id, 'tiktok', 'Best', 'LINE');
  assert.ok(again.same, 'a second tap changes nothing');
  assert.equal((await rows(w, door.id))[0].published_by, 'Kiak');
  // a link that is not a web address is refused
  const bad = await w.actions.markPublic(door.id, 'tiktok', 'Best', 'web', { url: 'javascript:alert(1)' });
  assert.equal(bad.ok, false);
});

// ---- B. approval belongs to a version --------------------------------------------------
test('ASTRA: approved, then the caption is edited in Drive: back to waiting for approval, one plain log row, nothing posted', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approvedDoor(w);
  const tree = copy(TREE);
  tree['Night Tales']['Season 1']['Episode 1']['post.txt'] = 'Title: The door\nCaption: She waited. EDITED\nHashtags: story, #horror\nAI: yes';
  w.drive.set(tree);
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  assert.equal(w.platforms.youtube.uploads.length, 0, 'nothing posts on the old approval');
  const v = await w.video('The door');
  assert.equal(v.status, 'proposed');
  assert.equal(v.approved_sig, '');
  const reset = (await w.log()).filter((x) => x.action === 'approval_reset');
  assert.equal(reset.length, 1);
  assert.match(reset[0].detail, /went back to waiting for approval: the caption changed in Drive after Jai approved it/);
  // a new OK, then it goes
  await w.tap('Best', tapData('approve', { v: door.id }));
  w.setNow(at('14:00'));
  await w.scheduler.tick();
  assert.equal(w.platforms.youtube.uploads.length, 1);
});

test('a change made in Drive after the last scan is caught right before the upload (fresh look)', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  await approvedDoor(w);
  w.library.sync = async () => ({ skipped: 'test' }); // no scan before the upload
  w.drive.md5[w.drive.idOf('Night Tales', 'Season 1', 'Episode 1', 'video.mp4')] = 'f'.repeat(32); // the video file was replaced
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  assert.equal(w.platforms.youtube.uploads.length, 0);
  assert.equal((await w.video('The door')).status, 'proposed');
  assert.ok((await w.log()).some((x) => x.action === 'approval_reset' && /the video file/.test(x.detail)));
});

test('changing where a channel posts after an approval asks for a new OK', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approvedDoor(w);
  const ch = await w.channel('Night Tales');
  await w.actions.updateChannel(ch.id, { platforms: ['youtube', 'tiktok'] }, 'Kiak', 'web');
  assert.equal((await w.video('The door')).status, 'proposed');
  assert.ok((await w.log()).some((x) => x.action === 'approval_reset' && /where it goes/.test(x.detail) && x.video.includes(door.id)));
});

test('the approval fingerprint: what counts as a change, and old approvals get one without a reset', () => {
  const ch = { platformList: ['youtube'], youtube: 'acct' };
  const v = { video_file_id: 'f1', title: 'T', caption: 'C', hashtags: '#h', ai: 'yes', md5: '' };
  const saved = JSON.stringify(sigOf(v, ch));
  assert.deepEqual(sigChanges(saved, { ...v, md5: 'abc' }, ch), [], 'learning the md5 later is not a change');
  assert.deepEqual(sigChanges(saved, { ...v, caption: 'C2', title: 'T2' }, ch), ['title', 'caption']);
  assert.deepEqual(sigChanges(saved, v, { ...ch, youtube: 'other' }), ['where']);
  const withMd5 = JSON.stringify(sigOf({ ...v, md5: 'abc' }, ch));
  assert.deepEqual(sigChanges(withMd5, { ...v, md5: 'def' }, ch), ['file']);
  assert.equal(sayChanges(['title', 'caption', 'file']), 'the title, the caption and the video file');
});

test('an approval made before this update (no fingerprint) is stamped at the next scan, not reset', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approvedDoor(w);
  await w.db.update('Videos', 'id', door.id, { approved_sig: '' });
  await w.library.sync();
  const v = await w.video('The door');
  assert.equal(v.status, 'approved');
  assert.ok(v.approved_sig, 'stamped');
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  assert.equal(w.platforms.youtube.uploads.length, 1);
});

// ---- C. the same video file in two folders ---------------------------------------------
test('ASTRA: the same file in two folders is held as "Needs checking" naming the earlier post; "Post anyway" sends it after a confirm', async () => {
  const tree = copy(TREE);
  const w = await makeWorld({ tree });
  await w.connect('Night Tales', ['youtube']);
  await w.connect('Cat Facts', ['youtube']);
  const doorFile = w.drive.idOf('Night Tales', 'Season 1', 'Episode 1', 'video.mp4');
  w.drive.md5[w.drive.idOf('Cat Facts', 'Ep 1', 'clip.mp4')] = (await w.drive.meta(doorFile)).md5Checksum;
  await w.library.sync();
  await approvedDoor(w);
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  assert.equal(w.platforms.youtube.uploads.length, 1, 'The door went out');
  // the same file, saved again in another channel's folder, is approved later that day
  const cat = await w.video('Ep 1');
  await w.tap('Kiak', tapData('approve', { v: cat.id }));
  w.setNow(at('14:00'));
  await w.scheduler.tick();
  assert.equal(w.platforms.youtube.uploads.length, 1, 'the copy was not sent');
  const held = (await rows(w, cat.id)).find((u) => u.platform === 'youtube');
  assert.equal(held.status, 'held');
  assert.match(held.error, /The same video file was already sent to YouTube as "The door" \(Night Tales\) on 1 Dec 2026/);
  assert.equal(platformState(held), 'checking');
  assert.equal((await stateOf(w, 'Ep 1')).key, 'checking');
  assert.ok((await w.log()).some((x) => x.action === 'duplicate_held'));
  // a plain Retry does not send it
  await w.tap('Jai', tapData('retry', { v: cat.id }));
  assert.equal(w.platforms.youtube.uploads.length, 1);
  // "Post anyway" first shows what was posted before; only "yes" sends it
  const ask = await w.tap('Jai', tapData('dupok', { v: cat.id, p: 'youtube' }));
  assert.match(flat(ask), /would then be on YouTube twice/);
  assert.equal(w.platforms.youtube.uploads.length, 1);
  await w.tap('Jai', tapData('dupok', { v: cat.id, p: 'youtube', ok: '1' }));
  assert.equal(w.platforms.youtube.uploads.length, 2);
  assert.ok((await w.log()).some((x) => x.action === 'post_anyway' && x.who === 'Jai'));
});

// ---- D. when it really goes out --------------------------------------------------------
test('the real post time: approving after the planned hour moves it to the next hourly check, and says so', async () => {
  const slot = postSlot({ status: 'proposed', plan_date: '2026-12-01', plan_time: '01:00' }, { day: '2026-12-01', time: '08:40' });
  assert.deepEqual([slot.day, slot.time, slot.late], ['2026-12-01', '09:00', true]);
  assert.equal(slot.text, 'Today 09:00, because 01:00 had passed');
  assert.equal(postSlot({ status: 'approved', plan_date: '2026-12-01', plan_time: '13:00' }, { day: '2026-12-01', time: '08:40' }).text, 'Today 13:00');
  assert.equal(postSlot({ status: 'posted', plan_date: '2026-12-01', plan_time: '13:00' }, { day: '2026-12-01', time: '08:40' }), null);
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const door = await w.video('The door');
  w.setNow(at('14:20'));
  const r = await w.tap('Jai', tapData('approve', { v: door.id }));
  assert.match(flat(r), /15:00, because 13:00 had passed/);
  assert.equal((await w.video('The door')).plan_time, '15:00');
});

// ---- E. the AI answers from the truth --------------------------------------------------
test('ASTRA: "is tiktok live" gets the draft, the real time and the rule to say it is not confirmed', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['tiktok']);
  inboxMode(w);
  await approvedDoor(w);
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  w.provider.next({ answer: 'Sent to the TikTok inbox at 13:00; someone still has to publish it there. I can\'t confirm it is public.' });
  const r = await w.say('Kiak', 'is tiktok live?');
  assert.match(flat(r), /can't confirm it is public/);
  const sent = w.provider.calls[0];
  assert.match(sent.text, /The door \| Draft delivered · finish in TikTok/);
  assert.match(sent.text, /TikTok: Draft delivered · finish in TikTok; sent to the TikTok inbox at 1 Dec, 13:00; a person still has to publish it in the app; NOT confirmed public/);
  assert.match(sent.system || systemPrompt('Helper'), /Never call a draft live, posted or public/);
  assert.ok(await w.db.kvGet(LAST_KEY, {}).then((m) => m.ai), 'the time of the last AI answer is kept for the status card');
});

test('the AI data: real times, needs checking, hold and practice, and the state words', () => {
  const ch = { id: 'c1', name: 'Night Tales', platformList: ['youtube', 'instagram'], youtube: 'yt', instagram: 'ig', time: '13:00', isActive: true, isHeld: true };
  const v = { id: 'v1', channel_id: 'c1', channel: 'Night Tales', episode: 'Ep 1', title: 'The door', status: 'partial', plan_date: '2026-12-01', plan_time: '13:00' };
  const ups = [
    { video_id: 'v1', platform: 'youtube', status: 'posted', url: 'https://y/1', started: '2026-12-01T06:00:00Z', finished: '2026-12-01T06:02:00Z' },
    { video_id: 'v1', platform: 'instagram', status: 'unconfirmed', started: '2026-12-01T06:02:00Z', error: 'timed out' },
  ];
  const d = dataBlock({ today: '2026-12-01', now: '15:00', timeZone: 'Asia/Bangkok', channels: [ch], videos: [v], uploads: ups });
  assert.match(d, /STATE WORDS: .*"Draft delivered" = .*not public yet/);
  assert.match(d, /ALL ON HOLD/);
  assert.match(d, /YouTube: Published; posted at 1 Dec, 13:02/);
  assert.match(d, /Instagram: Needs checking; try started 1 Dec, 13:02; not known whether it arrived/);
});

// ---- F. LINE cards and commands ----------------------------------------------------------
test('Today card: what needs the team first; a video that is done is not "to post today"; replies only', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  inboxMode(w);
  await approvedDoor(w);
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  const pushes = w.client.pushes.length;
  const r = flat(await w.say('Jai', 'today'));
  assert.match(r, /Finish 1 draft in the app/);
  assert.match(r, /Approve or reject 1 video/, 'Cat Facts still waits');
  assert.doesNotMatch(r, /to post today/);
  assert.match(r, /Draft delivered/);
  assert.equal(w.client.pushes.length, pushes, 'no push: a reply');
});

test('"problems" and "drafts" commands, listed in Help; Help says "Tap a command below"', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['tiktok']);
  inboxMode(w);
  const door = await approvedDoor(w);
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  const pushes = w.client.pushes.length;
  const p = flat(await w.say('Jai', 'problems'));
  assert.match(p, /The door/);
  const d = await w.say('Jai', 'drafts');
  assert.match(flat(d), /1 draft to finish/);
  assert.ok(postbacks(d).includes(tapData('public', { v: door.id, p: 'tiktok' })));
  const h = flat(await w.say('Jai', 'help'));
  assert.match(h, /Tap a command below/);
  assert.match(h, /@Helper problems/);
  assert.match(h, /@Helper drafts/);
  assert.equal(w.client.pushes.length, pushes, 'no new pushes');
});

test('status card: which messages stop at 90%, AI working, and the last Drive check, hourly run and AI answer', async () => {
  const w = await makeWorld();
  w.setNow(at('09:00'));
  await w.scheduler.tick();
  const s = flat(await w.say('Jai', 'status'));
  assert.match(s, /At 90% the bot stops sending its own messages/);
  assert.match(s, /Posting to the platforms carries on/);
  assert.match(s, /AI working/);
  assert.match(s, /Last Drive check: Today 09:00/);
  assert.match(s, /Last hourly run: Today 09:00/);
  assert.match(s, /Last AI answer: not yet/);
});

test('queue card: a channel with nothing left gets "Open in Drive" and one line on the folder layout', async () => {
  const w = await makeWorld({ tree: { 'Cat Facts': {} } });
  const q = await w.say('Jai', 'queue');
  assert.match(flat(q), /Open in Drive/);
  assert.match(flat(q), /drive\.google\.com\/drive\/folders\//);
  assert.match(flat(q), /<Channel> \/ <Series, optional> \/ <Episode> \/ video\.mp4 \+ post\.txt/);
});

// ---- G. logos ---------------------------------------------------------------------------
function pngOf(w, h) { const p = new PNG({ width: w, height: h }); p.data.fill(200); return PNG.sync.write(p); }

test('channel logo: logo.png at the top of the folder is picked up, served square and padded; a broken one never stops anything', async () => {
  const tree = copy(TREE);
  tree['Night Tales']['logo.png'] = 'placeholder';
  const w = await makeWorld({ tree: { ...tree, 'Night Tales': { ...tree['Night Tales'], 'logo.png': pngOf(400, 200) }, 'Cat Facts': { ...tree['Cat Facts'], 'logo.jpg': Buffer.from('not a picture') } } });
  const nt = await w.channel('Night Tales');
  const cf = await w.channel('Cat Facts');
  assert.ok(nt.logo && nt.logo_v, 'logo and its fingerprint written');
  assert.match(logoPath(nt), /^\/assets\/logos\/[A-Za-z0-9]{16}\.png\?v=/);
  assert.doesNotMatch(logoPath(nt), new RegExp(nt.id), 'the address does not show the Drive folder');
  const app = express();
  app.use(webRoutes({ cfg: w.cfg, init: async () => {}, library: w.library, drive: w.drive, tokens: w.tokens, platforms: w.platforms, links: w.links, bot: w.bot, base: () => 'https://bot.example', brand: w.brand, actions: w.actions, activity: w.activity }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const ok = await fetch(base + logoPath(nt));
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'image/png');
    const img = PNG.sync.read(Buffer.from(await ok.arrayBuffer()));
    assert.deepEqual([img.width, img.height], [256, 256]);
    assert.equal(img.data[3], 0, 'a clear corner: padded for round crops');
    assert.equal((await fetch(`${base}/assets/logos/${logoKey(cf.id)}.png`)).status, 404, 'a broken logo is a 404');
    assert.equal((await fetch(`${base}/assets/platforms/tiktok.png`)).status, 200, 'platform marks for LINE');
    assert.equal((await fetch(`${base}/assets/platforms/youtube.svg`)).status, 200);
  } finally { server.close(); }
  // scanning and posting go on
  await w.connect('Cat Facts', ['youtube']);
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const cat = await w.video('Ep 1');
  await w.tap('Jai', tapData('approve', { v: cat.id }));
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  assert.equal((await w.video('Ep 1')).status, 'posted');
  assert.equal(initialOf('night tales'), 'N');
  assert.throws(() => squareLogo(Buffer.from('nope')), /not a PNG or JPEG/);
});

test('cards: platform marks sit next to the platform name; the channel band shows the logo or the first letter', () => {
  F.setAssetBase('https://bot.example');
  const v = { id: 'v1', channel: 'Night Tales', title: 'The door', status: 'posted', plan_date: '2026-12-01', plan_time: '13:00' };
  const results = [{ platform: 'youtube', status: 'posted', url: 'https://y/1' }, { platform: 'tiktok', status: 'posted', privacy: 'draft' }];
  const withLogo = flat(F.reportMessage([{ video: v, channel: { id: 'c1', name: 'Night Tales', color: '#0F766E', platformList: ['youtube', 'tiktok'], logo: 'f', logo_v: '1' }, results }]));
  assert.match(withLogo, /https:\/\/bot\.example\/assets\/platforms\/youtube\.png/);
  assert.match(withLogo, /"text":"YouTube"/);
  assert.match(withLogo, /https:\/\/bot\.example\/assets\/logos\//);
  const noLogo = flat(F.reportMessage([{ video: v, channel: { id: 'c1', name: 'Night Tales', color: '#0F766E', platformList: ['youtube', 'tiktok'] }, results }]));
  assert.match(noLogo, /"text":"N"/);
});

// ---- H. hold, practice and the web ------------------------------------------------------
test('"Hold all uploads": nothing is sent, it is loud in attention and the summary; releasing it lets the video go', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  await approvedDoor(w);
  const ch = await w.channel('Night Tales');
  const r = await w.actions.updateChannel(ch.id, { hold: true }, 'Jai', 'web');
  assert.ok(r.ok);
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  assert.equal(w.platforms.youtube.uploads.length, 0);
  assert.equal((await w.video('The door')).status, 'approved', 'it waits');
  assert.ok((await w.care.attention()).some((a) => a.kind === 'hold' && a.level === 'error'));
  const s = await w.care.summary();
  assert.ok(s.channels.find((c) => c.name === 'Night Tales').hold);
  assert.match(flat(F.summaryMessage(s)), /Night Tales: uploads ON HOLD/);
  const now = await w.actions.postNow((await w.video('The door')).id, 'Jai', 'LINE');
  assert.equal(now.ok, false, '"Post now" also waits for the hold');
  await w.actions.updateChannel(ch.id, { hold: false }, 'Jai', 'web');
  w.setNow(at('14:00'));
  await w.scheduler.tick();
  assert.equal(w.platforms.youtube.uploads.length, 1);
});

test('practice mode (off everywhere by default): nothing is sent, the result says "Practice · nothing sent"', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const ch = await w.channel('Night Tales');
  assert.equal(ch.isPractice, false, 'off unless someone turns it on');
  await w.actions.updateChannel(ch.id, { practice: true }, 'Jai', 'web');
  await approvedDoor(w);
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  assert.equal(w.platforms.youtube.uploads.length, 0);
  const st = await stateOf(w, 'The door');
  assert.equal(st.key, 'practice');
  assert.equal(st.lines[0].label, 'Practice · nothing sent');
});

test('practice mode: Post now, Retry, Post again and Post anyway also send nothing, on every platform; a hand edit in the Sheet counts at once', async () => {
  const w = await makeWorld();
  const all = ['youtube', 'tiktok', 'instagram', 'facebook'];
  await w.connect('Night Tales', all);
  await w.connect('Cat Facts', all);
  const sent = () => all.reduce((n, p) => n + w.platforms[p].uploads.length, 0);
  const nt = await w.channel('Night Tales');
  // turned on by hand in the Sheet (practice = yes), not through the app
  await w.db.update('Channels', 'id', nt.id, { practice: 'yes' });
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const door = await w.video('The door');
  await w.tap('Jai', tapData('approve', { v: door.id }));
  // Post now
  const now = await w.actions.postNow(door.id, 'Jai', 'web');
  assert.ok(now.ok);
  await now.start();
  assert.equal(sent(), 0, 'Post now sent nothing');
  assert.ok((await rows(w, door.id)).every((u) => u.privacy === 'practice'));
  // Retry on a failed try
  await w.db.update('Videos', 'id', door.id, { status: 'failed' });
  await w.library.recordUpload({ video_id: door.id, platform: 'youtube', status: 'failed', error: 'boom', started: at('09:00').toISOString(), finished: at('09:01').toISOString(), by: 'schedule' });
  const r1 = await w.actions.retry(door.id, 'Jai', 'web');
  assert.ok(r1.ok, r1.text);
  await r1.start();
  assert.equal(sent(), 0, 'Retry sent nothing');
  // Post again on an unconfirmed try (confirmed by a person)
  await w.db.update('Videos', 'id', door.id, { status: 'partial' });
  const started = at('10:00').toISOString();
  await w.library.recordUpload({ video_id: door.id, platform: 'tiktok', status: 'unconfirmed', error: 'timed out', started, by: 'schedule' });
  const r2 = await w.actions.retry(door.id, 'Jai', 'web', { again: true, checked: `tiktok@${started}`, confirmed: true });
  assert.ok(r2.ok, r2.text);
  await r2.start();
  assert.equal(sent(), 0, 'Post again sent nothing');
  // Post anyway on a held duplicate
  await w.db.update('Videos', 'id', door.id, { status: 'partial' });
  await w.library.recordUpload({ video_id: door.id, platform: 'instagram', status: 'held', error: 'The same video file was already sent', started: at('11:00').toISOString(), finished: at('11:00').toISOString(), by: 'schedule' });
  const r3 = await w.actions.allowDuplicate(door.id, 'instagram', 'Jai', 'web');
  assert.ok(r3.ok, r3.text);
  await r3.start?.();
  assert.equal(sent(), 0, 'Post anyway sent nothing');
  // a practice "post" is not a real one: it never makes another channel's same file a duplicate
  const ups = await rows(w, door.id);
  assert.ok(ups.every((u) => u.privacy === 'practice'), JSON.stringify(ups.map((u) => [u.platform, u.status, u.privacy])));
  // the other channel is not in practice mode and posts for real
  const cat = await w.video('Ep 1');
  await w.tap('Jai', tapData('approve', { v: cat.id }));
  w.setNow(at('18:00'));
  await w.scheduler.tick();
  assert.equal(sent(), 4, 'Cat Facts (not in practice) posted to the four platforms');
});

test('web: states, counts, days left, the message forecast, thumbnails, "It\'s public now" and the "Post again" confirm', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  inboxMode(w);
  const door = await approvedDoor(w);
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  const shell = makeShell({ brand: w.brand, liffId: '' });
  const auth = { login: async () => ({}), cookieHeader: () => 'x=1', member: async () => ({ uid: 'Ujai', name: 'Jai' }) };
  const app = express();
  app.use(boardRouter({ auth, init: async () => {}, library: w.library, brand: w.brand, cfg: w.cfg, actions: w.actions, activity: w.activity, care: w.care, links: w.links, line: w.line, ai: w.ai, members: w.members, shell }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  try {
    const s = await (await fetch(`${base}/api/board/state`)).json();
    const v = s.videos.find((x) => x.id === door.id);
    assert.equal(v.state.key, 'draft');
    assert.ok(v.thumb, 'past posts show a picture');
    const nt = s.channels.find((c) => c.name === 'Night Tales');
    assert.deepEqual(nt.counts, { published: 0, drafts: 1, checking: 0 });
    assert.equal(typeof nt.daysLeft, 'number');
    assert.ok(s.push && s.push.limit === 300 && 'expected' in s.push && 'left' in s.push);
    assert.equal(s.words.draft.label, 'Draft delivered');
    const tk = s.uploads.find((u) => u.video_id === door.id && u.platform === 'tiktok');
    assert.equal(tk.state, 'draft');
    // It's public now, with the link
    let r = await post(`/api/board/video/${door.id}/act`, { action: 'public', platform: 'tiktok', url: 'https://www.tiktok.com/@x/video/1' });
    assert.equal(r.status, 200);
    assert.equal((await rows(w, door.id)).find((u) => u.platform === 'tiktok').url, 'https://www.tiktok.com/@x/video/1');
    // the page has the new controls and words
    const html = await (await fetch(`${base}/board`)).text();
    for (const s2 of ['Hold all uploads', 'Pause new planning', 'Connected to real accounts: posts are public', 'Practice mode', "It's public now", 'Post anyway', 'Video ${esc(D.position.n)} of', 'rows match']) assert.ok(html.includes(s2), s2);
    // Post again on an unconfirmed try: the server names the account first
    const cat = await w.video('Ep 1');
    await w.connect('Cat Facts', ['youtube']);
    await w.db.update('Videos', 'id', cat.id, { status: 'failed' });
    await w.library.recordUpload({ video_id: cat.id, platform: 'youtube', status: 'unconfirmed', started: at('13:00').toISOString(), by: 'schedule' });
    const checked = `youtube@${at('13:00').toISOString()}`;
    r = await post(`/api/board/video/${cat.id}/act`, { action: 'again', checked });
    assert.equal(r.status, 409);
    const body = await r.json();
    assert.match(body.confirm, /again to the YouTube account "youtube-acct"\?/);
    assert.equal(w.platforms.youtube.uploads.length, 1, 'nothing sent before the yes');
    r = await post(`/api/board/video/${cat.id}/act`, { action: 'again', checked: body.checked, confirmed: true });
    assert.equal(r.status, 200);
    await new Promise((res) => setTimeout(res, 50));
    assert.equal(w.platforms.youtube.uploads.length, 2);
    assert.ok((await w.log()).some((x) => x.action === 'post_again' && /Jai confirmed that the YouTube account "youtube-acct" does not have/.test(x.detail)));
  } finally { server.close(); }
});

test('new Sheet columns are added at the END of each tab', async () => {
  const { SCHEMA } = await import('../src/sheets.js');
  assert.deepEqual(SCHEMA.Channels.slice(-5), ['logo', 'logo_v', 'hold_at', 'hold_by', 'practice']);
  assert.deepEqual(SCHEMA.Videos.slice(-5), ['md5', 'modified', 'duration', 'approved_sig', 'dup_ok']);
  assert.deepEqual(SCHEMA.Uploads.slice(-3), ['md5', 'published_at', 'published_by']);
});

// ---- fixes from the independent review (double posting, live data, truthful words) ----
test('review: a Retry made in practice mode does not block the real send once practice mode is off', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  w.platforms.tiktok.fail = 'TikTok said: bad request (code 400)';
  const door = await approvedDoor(w);
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  assert.equal((await w.video('The door')).status, 'partial', 'YouTube posted, TikTok failed');
  w.platforms.tiktok.fail = null;
  const ch = await w.channel('Night Tales');
  await w.actions.updateChannel(ch.id, { practice: true }, 'Jai', 'web');
  const r1 = await w.actions.retry(door.id, 'Jai', 'web');
  assert.ok(r1.ok, r1.text);
  await r1.start();
  assert.equal(w.platforms.tiktok.uploads.length + w.platforms.youtube.uploads.length, 1, 'practice: nothing more was sent');
  const r2 = await w.actions.retry(door.id, 'Jai', 'web');
  assert.equal(r2.ok, false);
  assert.match(r2.text, /Practice mode is on/);
  await w.actions.updateChannel(ch.id, { practice: false }, 'Jai', 'web');
  const r3 = await w.actions.retry(door.id, 'Jai', 'web');
  assert.ok(r3.ok, r3.text);
  assert.match(r3.text, /Sending it for real now/);
  await r3.start();
  assert.equal(w.platforms.tiktok.uploads.length, 1, 'sent for real once');
  assert.equal(w.platforms.youtube.uploads.length, 1, 'YouTube had it already: not sent again');
  assert.equal((await w.video('The door')).status, 'posted');
  const tk = (await rows(w, door.id)).find((u) => u.platform === 'tiktok');
  assert.notEqual(tk.privacy, 'practice');
  const again = await w.actions.retry(door.id, 'Jai', 'web');
  assert.equal(again.ok, false, 'and never a third time');
});

test('review: two videos with the same file started at the same moment: only one reaches the platform', async () => {
  const w = await makeWorld({ tree: copy(TREE) });
  await w.connect('Night Tales', ['youtube']);
  await w.connect('Cat Facts', ['youtube']);
  const doorFile = w.drive.idOf('Night Tales', 'Season 1', 'Episode 1', 'video.mp4');
  w.drive.md5[w.drive.idOf('Cat Facts', 'Ep 1', 'clip.mp4')] = (await w.drive.meta(doorFile)).md5Checksum;
  await w.library.sync();
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const door = await w.video('The door');
  const cat = await w.video('Ep 1');
  await w.tap('Jai', tapData('approve', { v: door.id }));
  await w.tap('Kiak', tapData('approve', { v: cat.id }));
  await Promise.all([w.publisher.publish(door.id, { by: 'Jai' }), w.publisher.publish(cat.id, { by: 'Kiak' })]);
  assert.equal(w.platforms.youtube.uploads.length, 1, 'the same file went to YouTube once');
  const st = [...(await rows(w, door.id)), ...(await rows(w, cat.id))].map((u) => u.status).sort();
  assert.deepEqual(st, ['held', 'posted']);
});

test('review: post.txt that cannot be read for a moment does not cancel an approval; a changed file still does', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approvedDoor(w);
  const textId = w.drive.idOf('Night Tales', 'Season 1', 'Episode 1', 'post.txt');
  const read = w.drive.readText.bind(w.drive);
  w.drive.readText = async (f) => { if (f.id === textId) throw new Error('Drive said 503'); return read(f); };
  w.setNow(at('09:00'));
  await w.library.sync();
  let v = await w.video('The door');
  assert.equal(v.status, 'approved', 'still approved');
  assert.match(v.caption, /She waited/, 'the text it had is kept');
  assert.ok(!(await w.log()).some((x) => x.action === 'approval_reset'));
  // the file itself changed while the text could not be read: that still counts
  w.drive.md5[w.drive.idOf('Night Tales', 'Season 1', 'Episode 1', 'video.mp4')] = 'e'.repeat(32);
  await w.library.sync();
  v = await w.video('The door');
  assert.equal(v.status, 'proposed');
  assert.match(v.note, /the video file changed/);
  w.drive.readText = read;
});

test('review: "It is there" on a TikTok inbox try keeps it a draft (never Published ✓)', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['tiktok']);
  const door = await w.video('The door');
  await w.db.update('Videos', 'id', door.id, { status: 'partial', plan_date: '2026-12-01', plan_time: '00:00' });
  const started = at('07:00').toISOString();
  await w.library.recordUpload({ video_id: door.id, platform: 'tiktok', status: 'unconfirmed', started, error: 'timed out', by: 'schedule' });
  const r = await w.actions.confirmPosted(door.id, 'Best', 'web', { checked: `tiktok@${started}` });
  assert.ok(r.ok, r.text);
  const u = (await rows(w, door.id))[0];
  assert.equal(u.privacy, 'draft');
  assert.equal(platformState(u), 'draft');
  assert.equal((await stateOf(w, 'The door')).key, 'draft');
});

test('review: a draft reminder can be stopped, ends after the alert days, and never makes a push of its own', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['tiktok']);
  inboxMode(w);
  const door = await approvedDoor(w);
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  assert.ok((await w.care.attention()).some((a) => a.kind === 'draft'));
  assert.equal(await w.scheduler.worthAlerting([{ key: `draft:${door.id}:tiktok`, kind: 'draft', level: 'warning' }]), false, 'no push for a draft alone');
  assert.equal(await w.scheduler.worthAlerting([{ key: 'hold:x', kind: 'hold', level: 'error' }]), false, 'no push for a hold alone');
  const d = await w.actions.dismiss(door.id, 'Jai', 'web');
  assert.ok(d.ok, d.text);
  assert.ok(!(await w.care.attention()).some((a) => a.kind === 'draft'), 'stopped');
  assert.equal((await stateOf(w, 'The door')).key, 'draft', 'still a draft, not public');
  // without the dismissal it would end on its own after FAILED_ALERT_DAYS
  await w.db.kvSet('dismissed', {});
  await w.db.kvDel?.('dismissed');
  w.setNow(at('13:00', '2026-12-20'));
  assert.ok(!(await w.care.attention()).some((a) => a.kind === 'draft'));
});

test('review: a private YouTube post is "Posted privately", not Published ✓, and the report says what YouTube did', async () => {
  const u = { platform: 'youtube', status: 'posted', privacy: 'private', url: 'https://youtube.com/shorts/x', note: 'YouTube set it to private' };
  assert.equal(platformState(u), 'draft');
  const v = { id: 'v1', channel: 'Night Tales', title: 'The door', status: 'posted' };
  const st = videoState(v, [{ ...u, video_id: 'v1' }], { platforms: ['youtube'] });
  assert.equal(st.lines[0].label, 'Posted privately · make it public in YouTube');
  assert.match(st.lines[0].todo, /YouTube Studio/);
  const card = flat(F.reportMessage([{ video: v, channel: { id: 'c1', name: 'Night Tales', platformList: ['youtube'] }, results: [u] }]));
  assert.doesNotMatch(card, /Published ✓/);
  assert.match(card, /Posted privately/);
  assert.match(card, /It's public now/);
  const pub = flat(F.reportMessage([{ video: v, channel: { id: 'c1', name: 'Night Tales', platformList: ['youtube'] }, results: [{ ...u, privacy: 'public', note: 'YouTube made it a Short' }] }]));
  assert.match(pub, /YouTube made it a Short/, 'a posted row\'s note is shown again');
});

test('review: an old posted video is not "partly published" because the channel switched on another platform later', () => {
  const v = { id: 'v1', status: 'posted' };
  const st = videoState(v, [{ video_id: 'v1', platform: 'youtube', status: 'posted', privacy: 'public' }], { platforms: ['youtube', 'tiktok'] });
  assert.equal(st.key, 'published');
  assert.deepEqual(st.lines.map((l) => l.platform), ['youtube']);
  assert.deepEqual(st.todo, []);
  const partial = videoState({ ...v, status: 'partial' }, [{ video_id: 'v1', platform: 'youtube', status: 'posted' }], { platforms: ['youtube', 'tiktok'] });
  assert.deepEqual(partial.lines.map((l) => l.platform), ['youtube', 'tiktok'], 'a video still being finished lists what is left');
});

test('review: a channel with new planning paused still lists a try that needs checking', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const ch = await w.channel('Night Tales');
  await w.actions.updateChannel(ch.id, { active: false }, 'Jai', 'web');
  const door = await w.video('The door');
  await w.db.update('Videos', 'id', door.id, { status: 'failed', updated: at('07:00').toISOString() });
  await w.library.recordUpload({ video_id: door.id, platform: 'youtube', status: 'unconfirmed', started: at('07:00').toISOString(), by: 'schedule' });
  const att = await w.care.attention();
  assert.ok(att.some((a) => a.key === `failed:${door.id}` && a.kind === 'checking'), JSON.stringify(att.map((a) => a.key)));
});

test('review: the time shown before approving is the time it really goes out (also after midnight and after 23:00)', async () => {
  // proposed for yesterday 21:00, approved at 01:10: approve keeps 21:00, today
  const s = postSlot({ status: 'proposed', plan_date: '2026-11-30', plan_time: '21:00' }, { day: '2026-12-01', time: '01:10' });
  assert.equal(s.text, 'Today 21:00');
  assert.equal(s.late, false);
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await w.video('The door');
  await w.db.update('Videos', 'id', door.id, { status: 'proposed', plan_date: '2026-11-30', plan_time: '21:00' });
  w.setNow(at('01:10'));
  await w.tap('Jai', tapData('approve', { v: door.id }));
  let v = await w.video('The door');
  assert.deepEqual([v.plan_date, v.plan_time], ['2026-12-01', '21:00']);
  // planned 22:00 today, approved at 23:10: tomorrow 00:00, and it says so
  await w.db.update('Videos', 'id', door.id, { status: 'proposed', plan_date: '2026-12-01', plan_time: '22:00' });
  assert.equal(postSlot({ status: 'proposed', plan_date: '2026-12-01', plan_time: '22:00' }, { day: '2026-12-01', time: '23:10' }).text, 'Tomorrow 00:00, because 22:00 had passed');
  w.setNow(at('23:10'));
  const r = flat(await w.tap('Jai', tapData('approve', { v: door.id })));
  v = await w.video('The door');
  // it stays on its own day (23:59) and goes out at the midnight check, so the next
  // morning's plan still sees the day free and proposes the next episode
  assert.deepEqual([v.plan_date, v.plan_time], ['2026-12-01', '23:59']);
  assert.match(r, /Tomorrow at 00:00, because 22:00 had passed/i);
  assert.match(v.note, /^Goes out at the midnight check because 22:00 had passed/);
  w.setNow(at('00:00', '2026-12-02'));
  await w.scheduler.tick();
  assert.equal(w.platforms.youtube.uploads.length, 1, 'sent at the midnight check');
  w.setNow(at('08:00', '2026-12-02'));
  await w.scheduler.tick();
  const next = (await w.library.videos()).filter((x) => x.channel === 'Night Tales' && x.status === 'proposed' && x.plan_date === '2026-12-02');
  assert.equal(next.length, 1, 'the next morning still gets its video');
  assert.notEqual(next[0].id, door.id);
  // moving the time by hand clears the "Goes out ..." note
  await w.db.update('Videos', 'id', door.id, { status: 'approved', note: 'Goes out at 23:00 because 22:00 had passed when it was approved.' });
  const t = await w.actions.setTime(door.id, '2026-12-03', '09:00', 'Jai', 'web');
  assert.ok(t.ok, t.text);
  assert.equal((await w.video('The door')).note, '');
});

test('review: old buttons on a draft-only video never say "already posted ✓"; the log says "Delivered ... as a draft"', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['tiktok']);
  inboxMode(w);
  const door = await approvedDoor(w);
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  const r = flat(await w.tap('Kiak', tapData('approve', { v: door.id })));
  assert.doesNotMatch(r, /already posted ✓/);
  assert.match(r, /only as a draft or private post/);
  const log = (await w.log()).filter((x) => x.action === 'upload').map((x) => x.detail);
  assert.ok(log.some((d) => /^Delivered "The door" to the TikTok inbox as a draft/.test(d)), log.join('\n'));
  assert.ok(!log.some((d) => /^Posted "The door" to TikTok/.test(d)));
});

test('review: the web video page warns about a hold before approving, and offers "Stop reminding" for a draft', async () => {
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(new URL('../board/index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('even if approved, it goes out only after the hold is released'));
  assert.ok(html.includes("a.kind === 'draft'"));
  assert.ok(html.includes('Send for real'));
});

// ---- fixes from the second, independent re-check ----------------------------------------
test('re-check: "It is there" on YouTube set to private stays private; a later link keeps the platform\'s privacy', async () => {
  const w = await makeWorld({ env: { YOUTUBE_PRIVACY: 'private' } });
  await w.connect('Night Tales', ['youtube']);
  const door = await w.video('The door');
  await w.db.update('Videos', 'id', door.id, { status: 'partial', plan_date: '2026-12-01', plan_time: '00:00' });
  const started = at('07:00').toISOString();
  await w.library.recordUpload({ video_id: door.id, platform: 'youtube', status: 'unconfirmed', started, error: 'timed out', by: 'schedule' });
  const r = await w.actions.confirmPosted(door.id, 'Best', 'web', { checked: `youtube@${started}` });
  assert.ok(r.ok, r.text);
  let u = (await rows(w, door.id))[0];
  assert.equal(u.privacy, 'private');
  const st = await stateOf(w, 'The door');
  assert.equal(st.key, 'draft');
  assert.equal(st.short, 'Private');
  assert.equal(st.label, 'Posted privately · make it public in YouTube');
  // the run's late answer adds the link and YouTube's own privacy word, never "practice"
  await w.library.recordKept({ video_id: door.id, platform: 'youtube', started, status: 'posted', url: 'https://youtube.com/shorts/x', privacy: 'unlisted' });
  u = (await rows(w, door.id))[0];
  assert.equal(u.url, 'https://youtube.com/shorts/x');
  assert.equal(u.privacy, 'unlisted');
  assert.match(u.error, /confirmed by Best/, 'the person\'s answer stays');
});

test('re-check: "Send for real" after the file changed in Drive sends nothing and asks for a new OK', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const ch = await w.channel('Night Tales');
  await w.actions.updateChannel(ch.id, { practice: true }, 'Jai', 'web');
  const door = await approvedDoor(w);
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  assert.equal(w.platforms.youtube.uploads.length, 0);
  assert.equal((await rows(w, door.id))[0].privacy, 'practice');
  await w.actions.updateChannel(ch.id, { practice: false }, 'Jai', 'web');
  w.library.sync = async () => ({ skipped: 'test' }); // only the last look can see it
  w.drive.md5[w.drive.idOf('Night Tales', 'Season 1', 'Episode 1', 'video.mp4')] = 'a'.repeat(32);
  const r = await w.actions.retry(door.id, 'Jai', 'web');
  assert.equal(r.ok, false);
  assert.match(r.text, /Nothing was sent: the video file changed/);
  assert.equal(w.platforms.youtube.uploads.length, 0);
  const v = await w.video('The door');
  assert.equal(v.status, 'proposed');
  assert.equal(v.approved_sig, '');
  assert.ok((await w.log()).some((x) => x.action === 'approval_reset' && /for real/.test(x.detail)));
});

test('re-check: an older post with no md5 recorded (rows from before this update) still holds a copy', async () => {
  const w = await makeWorld({ tree: copy(TREE) });
  await w.connect('Night Tales', ['youtube']);
  await w.connect('Cat Facts', ['youtube']);
  const doorFile = w.drive.idOf('Night Tales', 'Season 1', 'Episode 1', 'video.mp4');
  w.drive.md5[w.drive.idOf('Cat Facts', 'Ep 1', 'clip.mp4')] = (await w.drive.meta(doorFile)).md5Checksum;
  await w.library.sync();
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const door = await w.video('The door');
  const cat = await w.video('Ep 1');
  await w.tap('Jai', tapData('approve', { v: door.id }));
  await w.publisher.publish(door.id, { by: 'Jai' });
  assert.equal(w.platforms.youtube.uploads.length, 1);
  // as if both were written by the old code, which kept no md5 (and the scan did not reach them yet)
  await w.db.update('Videos', 'id', door.id, { md5: '' });
  await w.db.updateWhere('Uploads', (u) => u.video_id === door.id, { md5: '' });
  await w.db.update('Videos', 'id', cat.id, { md5: '' });
  await w.tap('Kiak', tapData('approve', { v: cat.id }));
  w.library.sync = async () => ({ skipped: 'test' });
  await w.publisher.publish(cat.id, { by: 'Kiak' });
  assert.equal(w.platforms.youtube.uploads.length, 1, 'the copy was not sent');
  assert.equal((await rows(w, cat.id))[0].status, 'held');
});

test('re-check: stopping a failure reminder does not stop the draft reminder of the same video', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  inboxMode(w);
  w.platforms.youtube.fail = 'YouTube said: bad request (code 400)';
  const door = await approvedDoor(w);
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  assert.equal((await w.video('The door')).status, 'partial');
  let att = await w.care.attention();
  assert.ok(att.some((a) => a.key === `failed:${door.id}`));
  const draft = att.find((a) => a.kind === 'draft');
  assert.ok(draft);
  assert.match(draft.text, /^Night Tales: "The door": Draft/);
  assert.match(draft.text, /It's public now/);
  const d = await w.actions.dismiss(door.id, 'Jai', 'web');
  assert.ok(d.ok, d.text);
  att = await w.care.attention();
  assert.ok(!att.some((a) => a.key === `failed:${door.id}`), 'the failure reminder stopped');
  assert.ok(att.some((a) => a.kind === 'draft'), 'the draft reminder is still there');
});

test('re-check: the drafts card and the AI say "only the account can see it" for a private post, and the AI knows a hold', () => {
  const v = { id: 'v1', channel_id: 'c1', channel: 'Night Tales', series: 'S1', episode: 'Ep 1', title: 'The door', status: 'posted', plan_date: '2026-12-01', plan_time: '13:00' };
  const card = flat(F.draftsMessage([{ video: v, platform: 'youtube', at: '2026-12-01T06:00:00Z', color: '', privacy: 'private' }]));
  assert.match(card, /only the account can see it/);
  assert.match(card, /Publish or make each one public in the app/);
  assert.doesNotMatch(card, /YouTube inbox/);
  const inbox = flat(F.draftsMessage([{ video: v, platform: 'tiktok', at: '2026-12-01T06:00:00Z', color: '', privacy: 'draft' }]));
  assert.match(inbox, /in the TikTok inbox/);
  const ch = { id: 'c1', name: 'Night Tales', platformList: ['youtube'], youtube: 'acct', time: '13:00', isActive: true, isHeld: false, isPractice: false };
  const data = (chan, videos, uploads) => dataBlock({ today: '2026-12-01', now: '14:00', channels: [chan], videos, uploads });
  const ai = data(ch, [v], [{ video_id: 'v1', platform: 'youtube', status: 'posted', privacy: 'private', finished: '2026-12-01T06:00:00Z' }]);
  assert.match(ai, /posted privately \(only the account can see it\)/);
  assert.match(ai, /YouTube Studio; NOT public/);
  assert.match(systemPrompt('Helper'), /"Posted privately" means only the account can see it/);
  const held = data({ ...ch, isHeld: true }, [{ ...v, id: 'v2', status: 'approved', title: 'Next' }], []);
  assert.match(held, /not while ALL uploads are on hold \(planned/);
  assert.match(systemPrompt('Helper'), /ALL ON HOLD/);
});

test('re-check: the web page says "only the account can see it" for a private post', async () => {
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(new URL('../board/index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('Sent (only the account can see it)'));
  assert.ok(html.includes('made it public in'));
});
