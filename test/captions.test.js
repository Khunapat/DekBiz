// Caption files without labels (caption_th.txt: caption lines, a credit line, a line of #tags)
// and "Use new post text" for a video already sent to some platforms.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePost, titleFrom } from '../src/drive.js';
import { sigChanges } from '../src/states.js';
import { makeWorld } from './helpers.js';

const at = (bkk, day = '2026-12-01') => new Date(`${day}T${bkk}:00+07:00`);
const CREDIT = 'เสียงบรรยาย: MakHamTTS โดย PyThaiNLP (CC-BY-4.0)';
const TAGS = '#DekBiz #ผลตอบแทนเงินตัวเอง #ROE #เงินกู้ #Leverage #การเงินธุรกิจ';
const THAI = `กู้เงินมาลงทุน ทำให้ ROE สูงขึ้นได้อย่างไร\nแต่ความเสี่ยงก็สูงขึ้นด้วย\n\n${CREDIT}\n${TAGS}\n`;
const TEXT_ID = 'id_Night_Tales_Season_1_Episode_1_post_txt';

test('caption file with no labels: the whole text is the caption, the #tag line is the hashtags, the first line the title', () => {
  const p = parsePost(THAI);
  assert.equal(p.title, 'กู้เงินมาลงทุน ทำให้ ROE สูงขึ้นได้อย่างไร');
  assert.equal(p.caption, `กู้เงินมาลงทุน ทำให้ ROE สูงขึ้นได้อย่างไร\nแต่ความเสี่ยงก็สูงขึ้นด้วย\n\n${CREDIT}`, 'the CC-BY credit stays in the caption');
  assert.equal(p.hashtags, TAGS);
  assert.equal(p.ai, 'yes');
  // Windows line endings, a BOM, blank lines first, two tag lines, a #tag inside a sentence
  const q = parsePost(`﻿\r\n\r\nสวัสดี #DekBiz วันนี้\r\nบรรทัดสอง\r\n#a #b\r\n#c\r\n`);
  assert.equal(q.title, 'สวัสดี #DekBiz วันนี้');
  assert.equal(q.caption, 'สวัสดี #DekBiz วันนี้\nบรรทัดสอง', 'a #tag inside a sentence stays where it is');
  assert.equal(q.hashtags, '#a #b #c');
  // only tags: no caption, no title (the folder name is used, as before)
  assert.deepEqual(parsePost('#a #b'), { title: '', caption: '', hashtags: '#a #b', ai: 'yes' });
  // a colon in a line that is not one of the known labels does not make the file "labelled"
  assert.equal(parsePost('Note: read this\nline two').caption, 'Note: read this\nline two');
});

test('labelled post.txt files read exactly as before', () => {
  assert.deepEqual(parsePost('Title: The door\nCaption: She waited.\nEvery night.\nHashtags: story, #horror\nAI: yes'), { title: 'The door', caption: 'She waited.\nEvery night.', hashtags: '#story #horror', ai: 'yes' });
  // lines before the first label are left out, as before; no title label: the folder name is used (title '')
  assert.deepEqual(parsePost('hello\nCaption: x\n#a'), { title: '', caption: 'x\n#a', hashtags: '', ai: 'yes' });
  assert.deepEqual(parsePost('﻿Title: A\r\nAI: no'), { title: 'A', caption: '', hashtags: '', ai: 'no' });
  assert.deepEqual(parsePost(''), { title: '', caption: '', hashtags: '', ai: 'yes' });
});

test('titleFrom: at most 100 characters (Thai counted as characters), cut at a space near the end, "…" when cut', () => {
  assert.equal(titleFrom('short\nsecond'), 'short');
  assert.equal(titleFrom('\n\n  spaced   out  \nx'), 'spaced out');
  const long = 'word '.repeat(30).trim(); // 149 characters
  const t = titleFrom(long);
  assert.ok([...t].length <= 100, t);
  assert.ok(t.endsWith('word…'), t);
  const thai = 'ก'.repeat(150);
  assert.equal([...titleFrom(thai)].length, 100);
  assert.ok(titleFrom(thai).endsWith('…'));
  assert.equal(titleFrom(''), '');
});

test('scan: a queued video gets the text of an unlabelled caption file (title from its first line, not the folder name)', async () => {
  const w = await makeWorld();
  w.drive.files.get(TEXT_ID).content = THAI;
  await w.library.sync();
  const v = (await w.library.videos()).find((x) => x.text_file_id === TEXT_ID);
  assert.equal(v.status, 'queued');
  assert.equal(v.title, 'กู้เงินมาลงทุน ทำให้ ROE สูงขึ้นได้อย่างไร');
  assert.match(v.caption, /CC-BY-4\.0\)$/);
  assert.equal(v.hashtags, TAGS);
});

test('a partly sent video keeps its approved text at the rescan; "Use new post text" makes the Drive text the approved one, then Try again sends it', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'facebook']);
  // how live looked: the caption file had no labels, so the old reader gave no caption
  w.drive.files.get(TEXT_ID).content = 'Title: Episode 1';
  await w.library.sync();
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const v0 = (await w.library.videos()).find((x) => x.text_file_id === TEXT_ID);
  await w.tap('Jai', await w.approveTap(v0.id));
  w.platforms.facebook.fail = 'Facebook said: bad request (code 400)';
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  assert.equal((await w.library.video(v0.id)).status, 'partial', 'YouTube posted, Facebook failed');
  w.platforms.facebook.fail = null;
  // the caption file in Drive now reads properly (or was fixed): the hourly scan does NOT rewrite a partly sent video
  w.drive.files.get(TEXT_ID).content = THAI;
  await w.library.sync();
  let v = await w.library.video(v0.id);
  assert.deepEqual([v.status, v.title, v.caption], ['partial', 'Episode 1', '']);
  // the button
  const r = await w.actions.approveText(v.id, 'Jai', 'web');
  assert.ok(r.ok, r.text);
  assert.match(r.text, /Tap "Try again"/);
  v = await w.library.video(v0.id);
  assert.equal(v.status, 'partial', 'nothing was sent, its status stays');
  assert.equal(v.title, 'กู้เงินมาลงทุน ทำให้ ROE สูงขึ้นได้อย่างไร');
  assert.equal(v.hashtags, TAGS);
  const ch = await w.channel('Night Tales');
  assert.deepEqual(sigChanges(v.approved_sig, v, ch), [], 'the approval now covers the new text');
  const log = (await w.log()).filter((x) => x.action === 'approve').at(-1);
  assert.match(log.detail, /Jai approved the new post text of "กู้เงินมาลงทุน.*" \(title was "Episode 1"\)/);
  assert.match((await w.actions.approveText(v.id, 'Jai', 'web')).text, /Nothing to change/);
  // Try again: Facebook gets the new text; YouTube (already posted) is not sent again
  const sent = [];
  const real = w.platforms.facebook.upload;
  w.platforms.facebook.upload = async (a) => { sent.push({ title: a.video.title, caption: a.video.caption, hashtags: a.video.hashtags }); return real(a); };
  const yt = w.platforms.youtube.uploads.length;
  const go = await w.actions.retry(v.id, 'Jai', 'web');
  assert.ok(go.ok, go.text);
  await go.start();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, 'กู้เงินมาลงทุน ทำให้ ROE สูงขึ้นได้อย่างไร');
  assert.match(sent[0].caption, /เสียงบรรยาย: MakHamTTS/);
  assert.equal(sent[0].hashtags, TAGS);
  assert.equal(w.platforms.youtube.uploads.length, yt, 'YouTube was not sent again');
  assert.equal((await w.library.video(v0.id)).status, 'posted');
});

test('"Use new post text" is refused for videos that are not partly sent, and for a removed channel', async () => {
  const w = await makeWorld();
  const v = (await w.library.videos()).find((x) => x.text_file_id === TEXT_ID);
  w.drive.files.get(TEXT_ID).content = THAI;
  const r = await w.actions.approveText(v.id, 'Jai', 'web');
  assert.equal(r.ok, false, 'a queued video takes its text from the scan');
  assert.equal((await w.library.video(v.id)).caption, 'She waited.\nEvery night.');
  await w.db.update('Videos', 'id', v.id, { status: 'partial' });
  const ch = await w.channel('Night Tales');
  await w.actions.removeChannel(ch.id, { confirm: ch.name }, 'Jai', 'web');
  const r2 = await w.actions.approveText(v.id, 'Jai', 'web');
  assert.equal(r2.ok, false);
  assert.match(r2.text, /removed/);
});

test('titles never split an emoji: titleFrom fits YouTube\'s 100 (UTF-16) and cleanTitle cuts by whole characters', async () => {
  const { cleanTitle } = await import('../src/platforms/youtube.js');
  const line = `🐱 ${'ก'.repeat(96)}🐶 ${'ข'.repeat(30)}`;
  const t = titleFrom(line);
  assert.ok(t.length <= 100, `${t.length} units`);
  assert.ok(t.isWellFormed(), 'no half emoji');
  assert.ok(t.endsWith('…'));
  assert.equal(cleanTitle(t), t, 'YouTube keeps it as it is');
  const raw = `${'😺'.repeat(60)}`;
  const c = cleanTitle(raw);
  assert.ok(c.length <= 100 && c.isWellFormed(), 'cleanTitle alone never ends in half an emoji');
  assert.equal(cleanTitle('a <b> c'), 'a b c');
});

test('"Use new post text" finds a caption file added or replaced after the OK (the folder is looked at again)', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'facebook']);
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const v0 = (await w.library.videos()).find((x) => x.text_file_id === TEXT_ID);
  await w.tap('Jai', await w.approveTap(v0.id));
  w.platforms.facebook.fail = 'Facebook said: bad request (code 400)';
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  assert.equal((await w.library.video(v0.id)).status, 'partial');
  // post.txt deleted for good, a new caption_th.txt put in the folder
  const folder = 'id_Night_Tales_Season_1_Episode_1';
  w.drive.files.delete(TEXT_ID);
  w.drive.kids.set(folder, w.drive.kids.get(folder).filter((f) => f.id !== TEXT_ID));
  const f = { id: 'id_new_caption_th', name: 'caption_th.txt', mimeType: 'text/plain', content: THAI };
  w.drive.files.set(f.id, f);
  w.drive.kids.set(folder, [...w.drive.kids.get(folder), f]);
  const r = await w.actions.approveText(v0.id, 'Jai', 'web');
  assert.ok(r.ok, r.text);
  const v = await w.library.video(v0.id);
  assert.equal(v.text_file_id, 'id_new_caption_th');
  assert.equal(v.hashtags, TAGS);
  // no text file at all, or no folder: said plainly
  w.drive.kids.set(folder, w.drive.kids.get(folder).filter((x) => x.id !== f.id));
  assert.match((await w.actions.approveText(v0.id, 'Jai', 'web')).text, /no post text file/);
  w.drive.children = async () => { throw Object.assign(new Error('File not found'), { status: 404 }); };
  assert.match((await w.actions.approveText(v0.id, 'Jai', 'web')).text, /no longer in Drive/);
});
