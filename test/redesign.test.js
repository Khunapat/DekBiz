// Tests for the all-in-one web app, channel colours, the activity log and the
// dependability rules (never post twice, retry passing failures, warn early).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { makeWorld, flat, tapData, postbacks } from './helpers.js';
import { Db, MemoryBackend, SCHEMA, LOG_COLUMNS } from '../src/sheets.js';
import { PALETTE, PALETTE_HEX, CREAM, contrast, normalizeColor, nextColor, assignColors, textOn } from '../src/colors.js';
import { Activity, scrub, rowText, kindOf, KINDS } from '../src/activity.js';
import { explain, accountHealth } from '../src/health.js';
import { makeBrand, logoSvg, DEFAULT_NAME } from '../src/brand.js';
import { webRoutes } from '../src/routes.js';
import { boardRouter, makeShell } from '../src/board/routes.js';
import { samples } from '../scripts/samples.mjs';
import { checkMessage } from '../scripts/flex-check.mjs';
import * as F from '../src/flex.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const at = (bkk, day = '2026-12-01') => new Date(`${day}T${bkk}:00+07:00`);
const walk = (dir) => readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? walk(p) : [p]; });

// ---- name and logo -------------------------------------------------------------------
test('the system name is a setting: no hardcoded name, and nothing of the design kit\'s brand', () => {
  // text files only (the platform marks' PNGs are pictures)
  const files = ['src', 'board', 'public', 'scripts'].flatMap((d) => walk(join(ROOT, d))).filter((f) => !/\.(png|jpe?g)$/i.test(f));
  for (const f of files) {
    const rel = relative(ROOT, f).replace(/\\/g, '/');
    const text = readFileSync(f, 'utf8');
    // "DekBiz" is one channel's name. Only brand.js may mention it, to say exactly that.
    if (rel !== 'src/brand.js') assert.doesNotMatch(text, /DekBiz/, `${rel} names the system "DekBiz"`);
    // the look came from a design kit; its own name and logo must not be here
    // (setup.sh names another of the owner's bots only to refuse to touch it)
    assert.doesNotMatch(text.replace(/delta-edu-bot/g, ''), /delta|δ/i, `${rel} mentions the design kit's brand`);
  }
  assert.equal(readFileSync(join(ROOT, 'src/brand.js'), 'utf8').match(/DekBiz/g).length, 1);
});

test('BOT_NAME names every card and page; without it a plain word is used', () => {
  assert.equal(makeBrand({}).name, DEFAULT_NAME);
  const b = makeBrand({ botName: 'Zebra' });
  assert.deepEqual([b.name, b.at, b.cmd('scan')], ['Zebra', '@Zebra', '@Zebra scan']);
  const cards = JSON.stringify(samples('https://example.com', 'Zebra'));
  assert.match(cards, /@Zebra today/);
  assert.doesNotMatch(cards, new RegExp(`Helper|${DEFAULT_NAME}`));
  const html = makeShell({ brand: b, liffId: '' })();
  assert.match(html, /<title>Zebra<\/title>/);
  assert.match(html, /"name":"Zebra"/);
  assert.doesNotMatch(html, new RegExp(DEFAULT_NAME), 'the page has no name of its own');
  assert.doesNotMatch(html, /%NAME%|<!--LOGO-->/);
  assert.ok(html.includes(logoSvg()), 'the logo file is drawn into the page');
});

test('the logo is one SVG file; a file with a script in it is not used', () => {
  assert.match(logoSvg(), /^<svg/);
  assert.match(logoSvg(join(ROOT, 'test', 'helpers.js')), /^<svg/, 'not an SVG: the plain fallback mark');
  assert.doesNotMatch(logoSvg(join(ROOT, 'test', 'helpers.js')), /import/);
});

// ---- colours ------------------------------------------------------------------------
test('colours: the palette reads well on cream; values are tidied; odd ones refused', () => {
  assert.equal(new Set(PALETTE_HEX).size, PALETTE.length);
  for (const p of PALETTE) assert.ok(contrast(p.hex, CREAM) >= 4.5, `${p.name} ${p.hex}`);
  assert.equal(normalizeColor(' 2f6a9e '), '#2F6A9E');
  assert.equal(normalizeColor('#abc'), '#AABBCC');
  for (const bad of ['red', '#12', 'javascript:1', '#12345g', '', null]) assert.equal(normalizeColor(bad), '');
  assert.equal(textOn('#0F766E'), CREAM);
  assert.notEqual(textOn('#FFE680'), CREAM, 'dark text on a light colour');
  assert.equal(nextColor([]), PALETTE_HEX[0]);
  assert.equal(nextColor([PALETTE_HEX[0], PALETTE_HEX[1]]), PALETTE_HEX[2]);
  assert.ok(PALETTE_HEX.includes(nextColor(PALETTE_HEX)), 'all used: the palette goes round again');
  const m = assignColors([{ id: 'a', color: '' }, { id: 'b', color: PALETTE_HEX[0] }, { id: 'c', color: 'nope' }]);
  assert.deepEqual([...m.values()], [PALETTE_HEX[1], PALETTE_HEX[0], PALETTE_HEX[2]]);
});

test('each channel gets a colour in order, written to the Sheet once; a chosen colour is kept', async () => {
  const w = await makeWorld();
  let chans = await w.library.channels();
  assert.deepEqual(chans.map((c) => c.color).sort(), [PALETTE_HEX[0], PALETTE_HEX[1]].sort());
  await w.library.ensureColors();
  assert.equal(await w.library.ensureColors(), 0, 'nothing left to fill in');
  const header = w.backend.tabs.Channels[0];
  assert.deepEqual(header.slice(header.indexOf('updated')), ['updated', 'color', 'logo', 'logo_v', 'hold_at', 'hold_by', 'practice', 'for_kids', 'removed_at', 'removed_by', 'auto_post', 'folder_order'], 'new columns only ever come after the old ones');
  const cat = await w.channel('Cat Facts');
  const r = await w.actions.updateChannel(cat.id, { color: '#3f7a22' }, 'Jai', 'web');
  assert.equal(r.ok, true);
  assert.equal((await w.channel('Cat Facts')).color, '#3F7A22');
  assert.equal((await w.actions.updateChannel(cat.id, { color: 'pink' }, 'Jai', 'web')).ok, false);
  assert.equal((await w.channel('Cat Facts')).color, '#3F7A22');
  // a new channel takes the next free colour and the others do not move
  w.drive.set({ ...(await import('./helpers.js')).TREE, 'Zoo Clips': { 'Ep 1': { 'video.mp4': 10 } } });
  await w.library.sync();
  chans = await w.library.channels();
  assert.equal((await w.channel('Cat Facts')).color, '#3F7A22');
  assert.equal(new Set(chans.map((c) => c.color)).size, 3);
  assert.match((await w.log()).map((x) => x.detail).join('\n'), /Jai changed Cat Facts: colour: #3F7A22/);
});

// ---- the Sheet ----------------------------------------------------------------------
test('new Sheet columns are added at the end: nothing is reordered, renamed or wiped', async () => {
  const oldChannels = ['name', 'id', 'my own notes', ...SCHEMA.Channels.filter((c) => !['name', 'id', 'color'].includes(c))];
  const backend = new MemoryBackend({
    Channels: [oldChannels, oldChannels.map((c) => (c === 'id' ? 'c1' : c === 'name' ? 'Night Tales' : c === 'my own notes' ? 'keep me' : ''))],
    Log: [['time', 'who', 'chat', 'action', 'detail'], ['2026-11-01T00:00:00.000Z', 'Jai', 'LINE', 'approve', 'old row']],
  });
  const db = new Db(backend, { ttlMs: 0 });
  await db.init();
  await db.init();
  assert.deepEqual(backend.tabs.Channels[0], [...oldChannels, 'color']);
  assert.equal(backend.tabs.Channels[1][2], 'keep me');
  assert.deepEqual(backend.tabs.Log[0], LOG_COLUMNS);
  assert.deepEqual(LOG_COLUMNS.slice(0, 5), ['time', 'who', 'chat', 'action', 'detail'], 'the first five Log columns never move');
  assert.deepEqual(backend.tabs.Log[1], ['2026-11-01T00:00:00.000Z', 'Jai', 'LINE', 'approve', 'old row']);
  assert.deepEqual(backend.tabs.LogArchive[0], LOG_COLUMNS);
  assert.equal((await db.all('Channels'))[0].name, 'Night Tales');
  const old = (await new Activity({ db, print: () => {} }).read())[0];
  assert.deepEqual([old.level, old.detail, old.kind], ['info', 'old row', 'decisions'], 'old rows read as info');
});

// ---- activity log -------------------------------------------------------------------
test('activity: one readable row per event; secrets, tokens and signed links never get in', async () => {
  const w = await makeWorld();
  const row = await w.activity.error('upload',
    // made-up values in the shapes real ones have (built in pieces so no scanner mistakes them for real keys)
    `Could not post: Bearer ${'ya' + '29.'}A0ARrdaM-abcdefgh12345 at https://bot.example/media/file/v1?e=1764555555&s=0123456789abcdef0123456789abcdef and the code abc123 with refresh_token=1//0gSecretSecret and key ${'AI' + 'zaSyA'}-0123456789abcdefghijklmnopqrstuvwxyzAB`,
    { channel: 'Night Tales', video: 'The door (v1)', platform: 'YouTube', who: 'Jai', chat: 'web' });
  for (const secret of ['ya29', 'abc123', '0123456789abcdef', '1//0gSecret', 'AIzaSyA', 's=']) assert.ok(!row.detail.includes(secret), secret);
  assert.match(row.detail, /https:\/\/bot\.example\/media\/file\/v1\?/, 'the address stays, the signature goes');
  const saved = (await w.log()).at(-1);
  assert.deepEqual([saved.level, saved.channel, saved.video, saved.platform, saved.who, saved.chat, saved.action], ['error', 'Night Tales', 'The door (v1)', 'YouTube', 'Jai', 'web', 'upload']);
  const line = JSON.parse(w.printed.at(-1));
  assert.deepEqual([line.severity, line.revision, line.activity.channel], ['ERROR', 'test-00001', 'Night Tales']);
  assert.doesNotMatch(w.printed.join('\n'), /ya29|abc123|1\/\/0gSecret/);
  assert.equal(scrub('see https://youtube.example/watch?v=abc for the video'), 'see https://youtube.example/watch?v=abc for the video', 'ordinary links are kept');
  assert.match(rowText(saved), /ERROR\s+Jai \(web\)\s+upload\s+\[Night Tales \/ The door \(v1\) \/ YouTube\]/);
});

test('activity: a log that cannot be written never stops the work', async () => {
  const printed = [];
  const a = new Activity({ db: { insert: async () => { throw new Error('Sheet is down'); } }, print: (l) => printed.push(l) });
  const row = await a.info('approve', 'Jai approved it.');
  assert.equal(row.action, 'approve');
  assert.equal(printed.length, 1, 'still printed for Cloud Logging');
});

test('activity: filter by channel, kind, level, date and words; rows older than a year move to the archive tab', async () => {
  const w = await makeWorld({ now: '2025-10-01T03:00:00Z' });
  await w.activity.info('approve', 'An old approval.', { channel: 'Night Tales', who: 'Jai' });
  w.setNow(at('09:00'));
  await w.activity.info('approve', 'Kiak approved "The door".', { channel: 'Night Tales', who: 'Kiak' });
  await w.activity.error('upload', 'Could not post to TikTok.', { channel: 'Cat Facts', platform: 'TikTok' });
  await w.activity.info('settings', 'Jai changed Cat Facts.', { channel: 'Cat Facts', who: 'Jai' });
  const read = (f) => w.activity.read(f, (iso) => w.library.dayOf(iso));
  assert.equal((await read({ channel: 'Cat Facts' })).length, 2);
  assert.deepEqual((await read({ kind: 'uploads' })).map((r) => r.action), ['upload']);
  assert.deepEqual((await read({ level: 'error' })).map((r) => r.platform), ['TikTok']);
  assert.equal((await read({ from: '2026-12-01', to: '2026-12-01', channel: 'Night Tales' })).length, 1);
  assert.equal((await read({ q: 'kiak' })).length, 1);
  assert.equal((await read({}))[0].action, 'settings', 'newest first');
  assert.equal(kindOf('approve'), 'decisions');
  assert.ok(Object.keys(KINDS).includes('accounts'));
  const before = (await w.log()).length;
  assert.equal(await w.activity.archive(365), before - 3, 'only the rows older than a year');
  const left = await w.log();
  assert.ok(left.every((r) => r.time > '2026'));
  assert.match(left.at(-1).detail, /Moved \d+ log rows? older than 365 days/);
  assert.equal((await w.db.all('LogArchive')).some((r) => r.detail === 'An old approval.'), true);
  assert.equal(await w.activity.archive(365), 0);
});

test('activity: approvals, time changes, settings and connects are logged with who did it and where', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const door = await w.video('The door');
  await w.tap('Kiak', await w.approveTap(door.id));
  await w.actions.setTime(door.id, '2026-12-01', '15:00', 'Best', 'web');
  const ch = await w.channel('Night Tales');
  await w.actions.connected(ch.id, 'tiktok', { token: { refresh_token: 'never-in-the-log-000000' }, account: 'night.tales' }, 'Jai', 'web');
  await w.actions.disconnect(ch.id, 'tiktok', 'Jai', 'web');
  const log = await w.log();
  const find = (action) => log.filter((r) => r.action === action);
  assert.deepEqual([find('startup').length, find('review_sent').length, find('daily_summary').length], [0, 1, 1]);
  assert.match(find('review_sent')[0].detail, /2 videos to approve: .*"The door" \(Night Tales, 13:00\)/);
  assert.deepEqual([find('approve')[0].who, find('approve')[0].chat, find('approve')[0].channel], ['Kiak', 'LINE', 'Night Tales']);
  assert.match(find('time')[0].detail, /Best moved "The door" to today at 15:00 \(it was 2026-12-01 at 13:00\)/);
  assert.equal(find('time')[0].chat, 'web');
  assert.match(find('connect')[0].detail, /TikTok/);
  assert.equal(find('disconnect').length, 1);
  assert.doesNotMatch(JSON.stringify(log), /never-in-the-log|abc123/);
});

// ---- dependability ------------------------------------------------------------------
test('what an upload error means, in plain words', () => {
  assert.equal(explain(Object.assign(new Error('Invalid Credentials'), { status: 401 }), 'youtube').kind, 'auth');
  assert.match(explain(new Error('invalid_grant'), 'youtube').plain, /YouTube sign-in .* Connect the account again/);
  assert.equal(explain(Object.assign(new Error('Backend Error'), { status: 503 }), 'tiktok').kind, 'temporary');
  assert.equal(explain(new Error('spam_risk_too_many_posts'), 'tiktok').kind, 'temporary');
  assert.equal(explain(new Error('fetch failed'), 'facebook').kind, 'temporary');
  assert.equal(explain(new Error('Instagram account not connected'), 'instagram').kind, 'setup');
  assert.equal(explain(Object.assign(new Error('The video is too long'), { status: 422 }), 'instagram').kind, 'refused');
  assert.match(explain(new Error('The video is too long'), 'instagram').plain, /Instagram refused the video/);
});

test('account health: fine, ending soon, expired, broken, not connected', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  const day = 86400_000;
  assert.equal(accountHealth({ token: null, now }).state, 'none');
  assert.equal(accountHealth({ token: { refresh_token: 'x' }, now }).state, 'ok');
  assert.equal(accountHealth({ token: { refresh_token: 'x', expires_at: now - day }, now }).state, 'ok', 'a short access token is renewed by itself');
  const soon = accountHealth({ token: { access_token: 'x', expires_at: now + 3.5 * day }, now });
  assert.deepEqual([soon.state, soon.text], ['expiring', 'the sign-in ends in 3 days']);
  assert.equal(accountHealth({ token: { access_token: 'x', expires_at: now + 30 * day }, now }).state, 'ok');
  assert.equal(accountHealth({ token: { refresh_token: 'x', refresh_expires_at: now - 1 }, now }).state, 'expired');
  assert.equal(accountHealth({ token: { refresh_token: 'x' }, record: { state: 'broken', reason: 'gone' }, now }).state, 'broken');
});

async function approvedAt13(w, title = 'The door') {
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const v = await w.video(title);
  await w.tap('Jai', await w.approveTap(v.id));
  w.setNow(at('13:00'));
  return v;
}

test('a passing failure before anything was sent is retried after a pause, then it works', async () => {
  const w = await makeWorld({ env: { UPLOAD_RETRY_WAIT: '20' } });
  await w.connect('Night Tales', ['youtube']);
  let calls = 0;
  const real = w.platforms.youtube.upload;
  w.platforms.youtube.upload = async (a) => { calls++; if (calls < 3) throw Object.assign(new Error('Backend Error'), { status: 503 }); return real(a); };
  await approvedAt13(w);
  await w.scheduler.tick();
  assert.equal(calls, 3);
  assert.deepEqual(w.waits, [20_000, 60_000], 'a longer pause each time');
  assert.equal((await w.video('The door')).status, 'posted');
  const log = await w.log();
  assert.equal(log.filter((r) => r.action === 'upload_retry' && r.level === 'warning').length, 2);
  assert.match(log.filter((r) => r.action === 'upload').at(-1).detail, /Posted "The door" to YouTube .* on try 3/);
});

test('a failure that does not pass is reported in LINE with the platform, the reason and a retry button', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  let calls = 0;
  w.platforms.tiktok.upload = async () => { calls++; throw Object.assign(new Error('Service Unavailable'), { status: 503 }); };
  await approvedAt13(w);
  await w.scheduler.tick();
  assert.equal(calls, 3, 'tried 1 + UPLOAD_RETRIES times');
  assert.equal((await w.video('The door')).status, 'partial');
  const card = flat(w.client.pushes.at(-1).messages);
  assert.match(card, /TikTok/);
  assert.match(card, /TikTok had a problem on its side/);
  assert.match(card, /TikTok said: Service Unavailable/);
  assert.match(card, /a=retry/);
  assert.match((await w.log()).filter((r) => r.level === 'error').at(-1).detail, /Could not post "The door" to TikTok after 3 tries/);
});

test('never twice: a cut-off upload is not sent again until a person has looked', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  let calls = 0;
  const real = w.platforms.tiktok.upload;
  // TikTok takes the whole file, then the answer never comes
  w.platforms.tiktok.upload = async (a) => { calls++; for await (const c of await a.file.open()) void c; throw new Error('upload timed out'); };
  const door = await approvedAt13(w);
  await w.scheduler.tick();
  assert.equal(calls, 1, 'no automatic retry once the video had left');
  assert.equal((await w.library.uploads(door.id)).find((u) => u.platform === 'tiktok').status, 'unconfirmed');
  const card = w.client.pushes.at(-1).messages;
  assert.match(flat(card), /may already be there/);
  assert.ok(postbacks(card).some((d) => d.startsWith('a=confirm')) && postbacks(card).some((d) => d.startsWith('a=again')), 'the card asks: is it there, or post again?');
  // plain Retry does not touch the unconfirmed platform
  w.platforms.tiktok.upload = async (a) => { calls++; return real(a); };
  await w.tap('Jai', tapData('retry', { v: door.id }));
  assert.equal(calls, 1);
  assert.equal(w.platforms.youtube.uploads.length, 1, 'YouTube was posted once and stays that way');
  assert.equal((await w.video('The door')).status, 'partial');
  // "It is there": marked posted without sending anything
  const tt = (await w.library.uploads(door.id, { fresh: true })).find((u) => u.platform === 'tiktok');
  assert.ok(postbacks(card).some((d) => d.startsWith('a=confirm') && d.includes(encodeURIComponent(`tiktok@${tt.started}`)) || d.includes(`tiktok@${tt.started}`)), 'the button says which try was checked');
  await w.tap('Kiak', tapData('confirm', { v: door.id }));
  assert.equal((await w.video('The door')).status, 'partial', 'an old button without the checked try is refused');
  await w.tap('Kiak', tapData('confirm', { v: door.id, t: `tiktok@${tt.started}` }));
  assert.equal(calls, 1);
  assert.equal((await w.video('The door')).status, 'posted');
  assert.match((await w.log()).at(-1).detail, /Kiak checked TikTok and confirmed/);
});

test('never twice: "Post again" is the only way to re-send, and a crash in the middle counts as unconfirmed', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approvedAt13(w);
  // the server stopped while YouTube was receiving the file: only the "sending" row is left
  await w.library.recordUpload({ video_id: door.id, platform: 'youtube', status: 'sending', started: at('13:00').toISOString(), by: 'schedule' });
  await w.db.update('Videos', 'id', door.id, { status: 'uploading', updated: at('13:00').toISOString() });
  w.setNow(at('15:00'));
  await w.scheduler.tick();
  assert.equal((await w.video('The door')).status, 'failed', 'the stuck upload is released');
  await w.tap('Jai', tapData('retry', { v: door.id }));
  assert.equal(w.platforms.youtube.uploads.length, 0, 'not sent again by itself');
  const shown = (await w.library.uploads(door.id))[0];
  assert.equal(shown.status, 'unconfirmed');
  // a button from a card made before "Post again" carried the checked try: refused
  await w.tap('Jai', tapData('again', { v: door.id }));
  assert.equal(w.platforms.youtube.uploads.length, 0);
  // the first tap only asks, naming the episode and the exact account
  const ask = await w.tap('Jai', tapData('again', { v: door.id, t: `youtube@${shown.started}` }));
  assert.equal(w.platforms.youtube.uploads.length, 0, 'nothing is sent before the person confirms');
  assert.match(flat(ask), /Post \\"The door\\" \(.*Night Tales\) again to the YouTube account/);
  assert.ok(postbacks(ask).some((d) => d.startsWith('a=again') && d.includes('ok=1')), 'a "Yes, post again" button');
  await w.tap('Jai', tapData('again', { v: door.id, t: `youtube@${shown.started}`, ok: '1' }));
  assert.equal(w.platforms.youtube.uploads.length, 1);
  assert.equal((await w.video('The door')).status, 'posted');
  await w.tap('Jai', tapData('again', { v: door.id, t: `youtube@${shown.started}`, ok: '1' }));
  await w.tap('Jai', tapData('retry', { v: door.id }));
  assert.equal(w.platforms.youtube.uploads.length, 1, 'a posted video cannot be sent again');
  assert.ok((await w.log()).some((r) => r.action === 'post_again' && r.who === 'Jai' && /Jai confirmed that the YouTube account/.test(r.detail)), 'who confirmed is recorded');
});

test('two workers at the same moment: only one uploads', async () => {
  const w = await makeWorld({ env: { CLAIM_PAUSE_MS: '5' } });
  await w.connect('Night Tales', ['youtube']);
  const door = await approvedAt13(w);
  const [a, b] = await Promise.all([w.publisher.publish(door.id), w.publisher.publish(door.id)]);
  assert.equal([a, b].filter((r) => r.busy).length, 1);
  assert.equal(w.platforms.youtube.uploads.length, 1);
});

test('a sign-in that stopped working is remembered, shown as needing attention, and cleared when it works again', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const real = w.platforms.youtube.upload;
  w.platforms.youtube.upload = async () => { throw Object.assign(new Error('Invalid Credentials'), { status: 401 }); };
  const door = await approvedAt13(w);
  await w.scheduler.tick();
  const ch = await w.channel('Night Tales');
  assert.equal((await w.care.accountsOf(ch)).youtube.state, 'broken');
  const att = await w.care.attention();
  assert.ok(att.some((x) => x.key === `broken:youtube:${ch.id}` && x.level === 'error'));
  assert.ok(att.some((x) => x.key === `failed:${door.id}`));
  assert.equal((await w.log()).filter((r) => r.action === 'sign_in_problem').length, 1);
  w.platforms.youtube.upload = real;
  await w.tap('Jai', tapData('retry', { v: door.id }));
  assert.equal((await w.care.accountsOf(ch)).youtube.state, 'ok');
  assert.ok((await w.log()).some((r) => r.action === 'sign_in_ok'));
});

test('warnings ahead of time: a sign-in about to end and a channel about to run out of videos', async () => {
  const w = await makeWorld();
  await w.connect('Cat Facts', ['instagram']);
  const cat = await w.channel('Cat Facts');
  await w.tokens.set(`instagram:${cat.id}`, { access_token: 'x', expires_at: at('08:00', '2026-12-05').getTime() });
  w.setNow(at('07:00'));
  const att = await w.care.attention();
  assert.match(att.find((x) => x.key === `expiring:instagram:${cat.id}`).text, /Cat Facts: the Instagram sign-in ends in 4 days\. Connect it again before then\./);
  assert.match(att.find((x) => x.key === `low:${cat.id}`).text, /Cat Facts has only 1 video left in Drive/);
  const lots = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`Ep ${i + 1}`, { 'video.mp4': 10 }]));
  w.drive.set({ 'Cat Facts': lots });
  await w.library.sync();
  assert.equal((await w.care.attention()).some((x) => x.key === `low:${cat.id}`), false, 'plenty of videos: no warning');
});

test('daily summary: rides on the morning card (no extra push); one summary row a day, none per quiet hour', async () => {
  const w = await makeWorld();
  const before = (await w.log()).length;
  for (const h of ['05:00', '06:00', '07:00']) { w.setNow(at(h)); await w.scheduler.tick(); }
  assert.equal((await w.log()).length, before, 'a quiet hourly check writes nothing');
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  assert.equal(w.client.pushes.length, 1, 'one push for both cards');
  assert.equal(w.client.pushes[0].messages.length, 2);
  assert.match(w.client.pushes[0].messages[1].altText, /summary/i);
  assert.equal(await w.db.kvGet('push:2026-12'), 3, 'still one push per member');
  const sum = (await w.log()).filter((r) => r.action === 'daily_summary');
  assert.equal(sum.length, 1);
  assert.match(sum[0].detail, /Daily summary for 2026-11-30: 4 hourly checks ran/);
  for (const m of w.client.pushes[0].messages) assert.deepEqual(checkMessage(m), []);
});

test('daily summary alone: pushed only when something new needs attention, again after 3 days, never when off', async () => {
  // a channel with no videos: there is never a morning card, and "no videos left" needs attention
  const w = await makeWorld({ tree: { Solo: {} } });
  const morning = async (day) => { w.setNow(at('08:00', day)); return w.scheduler.tick(); };
  let out = await morning('2026-12-01');
  assert.equal(out.review.summary, true, 'new problem: said once');
  assert.equal(w.client.pushes.length, 1);
  assert.match(w.client.pushes[0].messages[0].altText, /summary/i);
  assert.match(flat(w.client.pushes[0].messages), /Solo has no videos left in Drive/);
  await morning('2026-12-02');
  await morning('2026-12-03');
  assert.equal(w.client.pushes.length, 1, 'the same problem is not pushed every day');
  out = await morning('2026-12-04');
  assert.equal(out.review.summary, true, 'three days later: one reminder');
  assert.equal(w.client.pushes.length, 2);
  await morning('2026-12-05');
  assert.equal(w.client.pushes.length, 2);
  assert.equal((await w.log()).filter((r) => r.action === 'alert').length, 2);
  assert.equal((await w.log()).filter((r) => r.action === 'daily_summary').length, 5, 'the summary row is written every day');

  const off = await makeWorld({ tree: {}, env: { DAILY_SUMMARY: 'off' } });
  off.setNow(at('08:00'));
  await off.scheduler.tick();
  assert.equal(off.client.pushes.length, 0);
});

// ---- LINE cards ---------------------------------------------------------------------
test('every card passes the offline Flex check, carries its channel colour and a link to the web', () => {
  const all = samples('https://example.com', 'Relay');
  assert.ok(all.length >= 15);
  for (const { title, message } of all) {
    assert.deepEqual(checkMessage(message), [], title);
    if (message.type === 'flex' && !/web app link/.test(title)) assert.match(JSON.stringify(message), /Open on the web/, `${title}: no web link`);
  }
  const review = JSON.stringify(all.find((s) => s.title.startsWith('today card (08:00)')).message);
  assert.match(review, /"backgroundColor":"#0F766E"/, 'Night Tales band');
  assert.match(review, /"backgroundColor":"#C2410C"/, 'Cat Facts band');
  assert.match(review, /https:\/\/liff\.line\.me\/2000000000-sample\/video\/v1/);
  const failed = JSON.stringify(all.find((s) => s.title.startsWith('upload report')).message);
  assert.match(failed, /Instagram refused the video\./);
  assert.match(failed, /a=retry/);
});

test('the offline Flex check catches what LINE would refuse', () => {
  const ok = F.infoMessage({ title: 'Hello', sub: 'x', lines: ['y'] });
  assert.deepEqual(checkMessage(ok), []);
  const broken = (edit) => { const m = JSON.parse(JSON.stringify(ok)); edit(m); return checkMessage(m).join('\n'); };
  assert.match(broken((m) => { m.altText = ''; }), /altText/);
  assert.match(broken((m) => { m.contents.body.contents.push({ type: 'text', text: '' }); }), /must not be empty/);
  assert.match(broken((m) => { m.contents.body.contents.push({ type: 'text', text: 'x', color: 'red' }); }), /color/);
  assert.match(broken((m) => { m.contents.body.contents.push({ type: 'button', action: { type: 'postback', label: 'A label that is far too long', data: 'a=b' } }); }), /limit 20/);
  assert.match(broken((m) => { m.contents.body.contents.push({ type: 'button', action: { type: 'uri', label: 'Open', uri: 'bot.example/x' } }); }), /https/);
  assert.match(broken((m) => { m.contents.body.contents.push({ type: 'image', url: 'http://x.example/a.jpg' }); }), /https/);
  assert.match(broken((m) => { m.contents.body.contents.push({ type: 'text', text: 'x', colour: '#000000' }); }), /no property "colour"/);
  assert.match(broken((m) => { m.contents.body.contents.push({ type: 'box', layout: 'baseline', contents: [{ type: 'button', action: { type: 'message', label: 'x', text: 'x' } }] }); }), /cannot sit in a baseline box/);
});

// ---- the web app --------------------------------------------------------------------
async function webApp({ signedIn = true } = {}) {
  const w = await makeWorld();
  const shell = makeShell({ brand: w.brand, liffId: w.cfg.board.liffId });
  let who = signedIn ? { uid: 'Ujai', name: 'Jai' } : null;
  const auth = { login: async () => ({ cookie: 'c', member: { name: 'Jai' } }), cookieHeader: () => 'x=1', member: async () => who };
  const notices = [];
  const app = express();
  app.use(webRoutes({ cfg: w.cfg, init: async () => {}, library: w.library, drive: w.drive, tokens: w.tokens, platforms: w.platforms, links: w.links, bot: w.bot, base: () => 'https://bot.example', brand: w.brand, shell, actions: w.actions, activity: w.activity }));
  app.use(boardRouter({ auth, init: async () => {}, library: w.library, brand: w.brand, cfg: w.cfg, actions: w.actions, activity: w.activity, care: w.care, links: w.links, line: w.line, ai: w.ai, members: w.members, shell, onNotice: (t) => notices.push(t) }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (path) => fetch(base + path, { redirect: 'manual' });
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
  return { w, base, get, post, notices, close: () => server.close(), signOut: () => { who = null; }, local: (url) => url.replace('https://bot.example', base) };
}

test('web: no data without signing in, on any route', async () => {
  const t = await webApp({ signedIn: false });
  try {
    const v = await t.w.video('The door');
    const ch = await t.w.channel('Night Tales');
    for (const path of ['/api/board/state', `/api/board/video/${v.id}`, '/api/board/activity', '/api/board/status']) assert.equal((await t.get(path)).status, 401, path);
    for (const [path, body] of [[`/api/board/video/${v.id}/act`, { action: 'approve' }], ['/api/board/channel', { id: ch.id, color: '#000000' }], [`/api/board/channel/${ch.id}/connect`, { platform: 'youtube' }], [`/api/board/channel/${ch.id}/disconnect`, { platform: 'youtube' }], [`/api/board/channel/${ch.id}/remove`, { confirm: 'Night Tales' }], [`/api/board/channel/${ch.id}/restore`, {}], ['/api/board/scan', {}], ['/api/board/ask', { text: 'hi' }]]) {
      assert.equal((await t.post(path, body)).status, 401, path);
    }
    assert.equal((await t.get(`/api/board/preview/${v.id}`)).status, 403, 'a preview needs the signature');
    assert.equal((await t.get(`/api/board/preview/${v.id}?e=9999999999&s=${'0'.repeat(32)}`)).status, 403);
    // the page itself is only the empty shell: no names, titles or ids in it
    const html = await (await t.get('/board/video/' + v.id)).text();
    assert.doesNotMatch(html, /The door|Night Tales|Ujai/);
    assert.equal((await t.w.video('The door')).status, 'queued', 'nothing changed');
    assert.equal((await t.w.channel('Night Tales')).isRemoved, false, 'not removed without signing in');
  } finally { t.close(); }
});

test('web: old links keep working (/board, and the signed watch link from a LINE card)', async () => {
  const t = await webApp({ signedIn: false });
  try {
    for (const path of ['/board', '/board/', '/board/activity', '/board/channel/x', '/board/help']) {
      const r = await t.get(path);
      assert.equal(r.status, 200, path);
      assert.match(await r.text(), /id="view"/);
    }
    const v = await t.w.video('The door');
    assert.equal((await t.get(`/media/watch/${v.id}`)).status, 403);
    const link = t.w.links.url(`/media/watch/${v.id}`, 60_000);
    const page = await (await fetch(t.local(link))).text();
    assert.match(page, /id="view"/, 'the watch link opens the web app');
    const preview = JSON.parse(page.match(/window\.APP=(\{.*?\});<\/script>/)[1]).preview;
    assert.equal(preview.id, v.id);
    // the page then asks for that one video with the link's own signature
    const r = await t.get(`/api/board/preview/${v.id}?${preview.q}`);
    assert.equal(r.status, 200);
    const d = await r.json();
    assert.deepEqual([d.video.title, d.video.caption, d.signedIn, d.prev, d.next, d.swap], ['The door', 'She waited.\nEvery night.', false, null, null, []]);
    assert.equal(d.channel.color, (await t.w.channel('Night Tales')).color);
    // ...and that signature opens no other video
    const other = await t.w.video('The key');
    assert.equal((await t.get(`/api/board/preview/${other.id}?${preview.q}`)).status, 403);
    // the video bytes: signed, with Range
    const part = await fetch(t.local(d.media.file), { headers: { range: 'bytes=0-99' } });
    assert.equal(part.status, 206);
    assert.equal((await part.arrayBuffer()).byteLength, 100);
    assert.equal((await fetch(t.local(d.media.thumb))).status, 200);
    t.w.setNow('2026-12-03T00:00:00Z');
    assert.equal((await t.get(`/api/board/preview/${v.id}?${preview.q}`)).status, 403, 'the link expires');
  } finally { t.close(); }
});

test('web: Overview data has every channel with its colour, accounts, next post, queue, last result and attention', async () => {
  const t = await webApp();
  try {
    await t.w.connect('Night Tales', ['youtube', 'tiktok']);
    t.w.platforms.tiktok.fail = 'The video is too long';
    const door = await approvedAt13(t.w);
    await t.w.scheduler.tick();
    t.w.setNow(at('14:00'));
    const s = await (await t.get('/api/board/state')).json();
    assert.deepEqual([s.me.name, s.today, s.time, s.timeZone], ['Jai', '2026-12-01', '14:00', 'Asia/Bangkok']);
    const night = s.channels.find((c) => c.name === 'Night Tales');
    assert.match(night.color, /^#[0-9A-F]{6}$/);
    assert.deepEqual([night.platforms, night.queued, night.active, night.time], [['youtube', 'tiktok'], 2, true, '13:00']);
    assert.deepEqual([night.accounts.youtube.state, night.accounts.tiktok.state, night.accounts.instagram.state], ['ok', 'ok', 'none']);
    assert.deepEqual([night.last.id, night.last.status], [door.id, 'partial']);
    assert.ok(night.attention >= 1);
    const cat = s.channels.find((c) => c.name === 'Cat Facts');
    assert.deepEqual([cat.next.title, cat.next.status, cat.next.time, cat.waitingOk], ['Ep 1', 'proposed', '13:00', 1]);
    assert.ok(s.attention.some((a) => a.videoId === door.id && a.level === 'error'));
    const up = s.uploads.find((u) => u.video_id === door.id && u.platform === 'tiktok');
    assert.deepEqual([up.status, up.plain], ['failed', 'TikTok refused the video.']);
    assert.doesNotMatch(JSON.stringify(s), /refresh_token|"rt"|abc123/, 'no tokens or codes in what the page gets');
  } finally { t.close(); }
});

test('web: everything a LINE button does can be done on a video page, and is logged as done on the web', async () => {
  const t = await webApp();
  try {
    const { w } = t;
    await w.connect('Night Tales', ['youtube']);
    w.setNow(at('08:00'));
    await w.scheduler.tick();
    const door = await w.video('The door');
    const act = async (id, body) => { const r = await t.post(`/api/board/video/${id}/act`, body); return { status: r.status, ...(await r.json()) }; };
    let d = await (await t.get(`/api/board/video/${door.id}`)).json();
    assert.deepEqual([d.video.status, d.signedIn, d.next.title, d.swap.map((x) => x.title)], ['proposed', true, 'The key', ['The key', 'Episode 10']]);
    assert.equal((await act(door.id, { action: 'now' })).status, 409, 'not approved yet');
    assert.equal((await act(door.id, { action: 'nonsense' })).status, 400);
    assert.equal((await act('nope', { action: 'approve' })).status, 404);
    assert.equal((await act(door.id, { action: 'approve' })).status, 409, 'Round 2: an approve must say which version the page showed');
    assert.match((await act(door.id, { action: 'approve', seen: d.video.seen })).text, /Jai approved it/);
    assert.equal((await act(door.id, { action: 'undo' })).ok, true);
    assert.equal((await w.video('The door')).status, 'proposed');
    assert.equal((await act(door.id, { action: 'reject' })).ok, true);
    assert.equal((await act(door.id, { action: 'undo' })).ok, true);
    assert.equal((await act(door.id, { action: 'time', date: '2026-12-01', time: '07:00' })).status, 409, 'a time in the past');
    assert.equal((await act(door.id, { action: 'time', date: '2026-12-02', time: '16:00' })).ok, true);
    assert.deepEqual([(await w.video('The door')).plan_date, (await w.video('The door')).plan_time], ['2026-12-02', '16:00']);
    const key = await w.video('The key');
    const swapped = await act(door.id, { action: 'swap', other: key.id });
    assert.equal(swapped.id, key.id, 'the page moves to the video that took the slot');
    assert.equal((await w.video('The door')).status, 'queued');
    const kd = await (await t.get(`/api/board/video/${key.id}`)).json();
    await act(key.id, { action: 'approve', seen: kd.video.seen });
    const now = await act(key.id, { action: 'now' });
    assert.equal(now.started, true);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal((await w.video('The key')).status, 'posted');
    assert.equal(w.platforms.youtube.uploads.length, 1);
    d = await (await t.get(`/api/board/video/${key.id}`)).json();
    assert.deepEqual([d.uploads[0].platform, d.uploads[0].status, d.uploads[0].url], ['youtube', 'posted', `https://youtube.example/${key.id}`]);
    const log = (await w.log()).filter((r) => r.chat === 'web');
    assert.deepEqual(log.map((r) => r.action), ['approve', 'undo', 'reject', 'undo', 'time', 'swap', 'approve', 'post_now']);
    assert.ok(log.every((r) => r.who === 'Jai'));
    assert.ok(t.notices.some((n) => /Jai approved it.*\(on the web\)/.test(n)), 'the LINE group hears about it on the next free reply');
    assert.equal(w.client.pushes.filter((p) => !/Upload report/.test(flat(p.messages))).length, 1, 'only the morning card was pushed');
  } finally { t.close(); }
});

test('web: retry, "It is there" and "Post again" on a video page', async () => {
  const t = await webApp();
  try {
    const { w } = t;
    await w.connect('Night Tales', ['youtube', 'tiktok']);
    w.platforms.tiktok.upload = async (a) => { for await (const c of await a.file.open()) void c; throw new Error('upload timed out'); };
    w.platforms.youtube.fail = 'The video is too long';
    const door = await approvedAt13(w);
    await w.scheduler.tick();
    const act = async (action, more = {}) => { const r = await t.post(`/api/board/video/${door.id}/act`, { action, ...more }); const j = await r.json(); await new Promise((x) => setTimeout(x, 30)); return j; };
    w.platforms.youtube.fail = null;
    await act('retry');
    assert.equal(w.platforms.youtube.uploads.length, 1);
    assert.equal((await w.video('The door')).status, 'partial', 'TikTok still needs a person');
    const tt = (await w.library.uploads(door.id, { fresh: true })).find((u) => u.platform === 'tiktok');
    assert.match((await act('confirm')).error, /Reload the page/, 'a page that does not say what it showed is refused');
    assert.match((await act('confirm', { checked: `tiktok@${tt.started}` })).text, /Jai confirmed it is on TikTok/);
    assert.equal((await w.video('The door')).status, 'posted');
    assert.equal((await t.post(`/api/board/video/${door.id}/act`, { action: 'retry' })).status, 409, 'nothing left to retry');
  } finally { t.close(); }
});

test('web: channel settings (platforms, time, colour, on/off, connect, disconnect) and re-reading Drive', async () => {
  const t = await webApp();
  try {
    const { w } = t;
    const ch = await w.channel('Cat Facts');
    const save = async (body) => { const r = await t.post('/api/board/channel', { id: ch.id, ...body }); return { status: r.status, ...(await r.json()) }; };
    assert.equal((await save({ platforms: ['youtube', 'tiktok', 'nope'], time: '18:00', color: '#6B52B8' })).ok, true);
    assert.equal((await save({ color: 'url(x)' })).status, 400);
    assert.equal((await save({ time: '25:00' })).status, 400);
    assert.equal((await save({ active: false })).ok, true);
    let c = await w.channel('Cat Facts');
    assert.deepEqual([c.platformList, c.time, c.color, c.isActive], [['youtube', 'tiktok'], '18:00', '#6B52B8', false]);
    assert.equal((await save({ active: true })).ok, true);
    assert.equal((await save({ active: true })).text, 'Nothing changed.');
    assert.equal((await t.post('/api/board/channel', { id: 'nope', time: '10:00' })).status, 404);
    // connect: a signed link that starts the platform's sign-in and remembers who asked
    const made = await (await t.post(`/api/board/channel/${ch.id}/connect`, { platform: 'youtube' })).json();
    assert.match(made.url, /^https:\/\/bot\.example\/connect\/youtube\//);
    const start = await fetch(t.local(made.url), { redirect: 'manual' });
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    assert.match(await (await t.get(`/oauth/youtube?code=c9&state=${encodeURIComponent(state)}`)).text(), /connected/);
    assert.equal((await w.channel('Cat Facts')).youtube, 'youtube-account');
    assert.equal((await t.post(`/api/board/channel/${ch.id}/connect`, { platform: 'myspace' })).status, 404);
    assert.equal((await (await t.post(`/api/board/channel/${ch.id}/disconnect`, { platform: 'youtube' })).json()).ok, true);
    c = await w.channel('Cat Facts');
    assert.equal(c.youtube, '');
    assert.equal(await w.tokens.get(`youtube:${ch.id}`), null);
    w.drive.set({ 'Cat Facts': { 'Ep 1': { 'clip.mp4': 1500 }, 'Ep 2': { 'clip.mp4': 1500 } } });
    assert.match((await (await t.post('/api/board/scan')).json()).text, /1 new/);
    const log = await w.log();
    const settings = log.filter((r) => r.action === 'settings').map((r) => r.detail);
    assert.match(settings[0], /Jai changed Cat Facts: platforms: youtube, tiktok \(was none\); post time: 18:00 \(was 13:00\); colour: #6B52B8/);
    assert.equal(settings.length, 3, 'saving the same thing again writes no row');
    const connect = log.find((r) => r.action === 'connect');
    assert.deepEqual([connect.who, connect.platform, connect.channel], ['Jai', 'YouTube', 'Cat Facts']);
    assert.ok(log.some((r) => r.action === 'disconnect' && r.who === 'Jai'));
    assert.ok(log.some((r) => r.action === 'scan' && r.who === 'Jai' && r.chat === 'web'));
    assert.doesNotMatch(JSON.stringify(log), /rt-c9/, 'the token is not in the log');
  } finally { t.close(); }
});

test('web: the Activity page data can be filtered and copied as plain text', async () => {
  const t = await webApp();
  try {
    const { w } = t;
    await w.connect('Night Tales', ['youtube']);
    w.platforms.youtube.fail = 'The video is too long';
    await approvedAt13(w);
    await w.scheduler.tick();
    const all = await (await t.get('/api/board/activity')).json();
    assert.ok(all.rows.length >= 4);
    assert.equal(all.text.split('\n').length, all.rows.length);
    assert.deepEqual(Object.keys(all.rows[0]).sort(), ['action', 'channel', 'chat', 'day', 'detail', 'kind', 'level', 'platform', 'time', 'video', 'who']);
    const errors = await (await t.get('/api/board/activity?level=error&channel=Night%20Tales&kind=uploads&from=2026-12-01&to=2026-12-01')).json();
    assert.equal(errors.rows.length, 1);
    assert.match(errors.text, /ERROR\s+bot \(schedule\)\s+upload\s+\[Night Tales \/ The door \(\w+\) \/ YouTube\]\s+Could not post "The door" to YouTube: YouTube refused the video\. \(YouTube said: The video is too long\)/);
    assert.equal((await (await t.get('/api/board/activity?q=approved&limit=1')).json()).rows.length, 1);
    assert.equal((await (await t.get('/api/board/activity?channel=Nobody')).json()).rows.length, 0);
    const status = await (await t.get('/api/board/status')).json();
    assert.deepEqual([status.members, status.revision, status.timeZone], [['Jai'], '', 'Asia/Bangkok']);
  } finally { t.close(); }
});

test('web: a person removed from the group loses access at once', async () => {
  const t = await webApp();
  try {
    assert.equal((await t.get('/api/board/state')).status, 200);
    t.signOut();
    assert.equal((await t.get('/api/board/state')).status, 401);
  } finally { t.close(); }
});

test('the web page: one file, no outside scripts but the LINE sign-in, and it escapes what it shows', () => {
  const html = readFileSync(join(ROOT, 'board', 'index.html'), 'utf8');
  const withLiff = makeShell({ brand: makeBrand({ botName: 'Relay' }), liffId: '123-abc' })({ preview: { id: 'v<1>', q: 'e=1&s=</script>' } });
  const scripts = [...withLiff.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(scripts, ['https://static.line-scdn.net/liff/edge/2/sdk.js']);
  assert.doesNotMatch(withLiff.match(/window\.APP=.*?;<\/script>/)[0].slice(0, -9), /<\/script|<1>/, 'settings cannot break out of their script tag');
  for (const view of ['vOverview', 'vChannel', 'vVideo', 'vActivity', 'vHelp']) assert.match(html, new RegExp(`function ${view}\\(`));
  assert.match(html, /data-ui="dark"/);
  assert.match(html, /@media \(max-width:560px\)/);
  // every ${...} that prints server data into HTML goes through esc(), cv() or a formatter: no raw innerHTML of fields
  assert.doesNotMatch(html, /\$\{(v|c|u|r|x|a)\.(title|name|detail|text|error|caption|note|account|who)\}/);
});
