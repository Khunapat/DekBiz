// "Made for kids" per channel (Channels.for_kids): YouTube's selfDeclaredMadeForKids,
// part of the approved version, set on the web or in the Sheet. Also the length checks
// for 1-3 minute episodes (Instagram 15 min, TikTok per account; Facebook decides itself).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { makeWorld } from './helpers.js';
import { loadConfig } from '../src/config.js';
import { makeYoutube } from '../src/platforms/youtube.js';
import { makeTiktok } from '../src/platforms/tiktok.js';
import { makeInstagram } from '../src/platforms/instagram.js';
import { makeFacebook } from '../src/platforms/facebook.js';
import { checkLength } from '../src/platforms/http.js';
import { isForKidsCh, forKidsNoteOf } from '../src/library.js';
import { SCHEMA } from '../src/sheets.js';
import { sigOf, sigChanges, sayChanges, viewSig } from '../src/states.js';
import { dataBlock } from '../src/ai/ask.js';
import { explain } from '../src/health.js';
import express from 'express';
import { boardRouter, makeShell } from '../src/board/routes.js';

const at = (bkk, day = '2026-12-01') => new Date(`${day}T${bkk}:00+07:00`);
const cfg = loadConfig({ YOUTUBE_CLIENT_ID: 'yid', YOUTUBE_CLIENT_SECRET: 'ysec', TIKTOK_CLIENT_KEY: 'tk', TIKTOK_CLIENT_SECRET: 'ts', META_APP_ID: 'fb', META_APP_SECRET: 'fbs' });
const video = { id: 'v1', title: 'The rabbit', episode: 'Ep 1', caption: 'Once upon a time.', hashtags: '#kids', ai: 'yes' };
const fileOf = (size) => {
  let opened = false;
  return { id: 'f1', size, mimeType: 'video/mp4', opened: () => opened, open: async () => { opened = true; return Readable.from([Buffer.alloc(Math.min(size, 1000))]); } };
};
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url: String(url), ...opts });
    for (const [re, answer] of routes) {
      if (re.test(String(url))) {
        const a = typeof answer === 'function' ? answer(String(url), opts) : answer;
        return new Response(JSON.stringify(a.body ?? a), { status: a.http || 200, headers: a.headers || {} });
      }
    }
    return new Response('{"error":{"message":"no route"}}', { status: 404 });
  };
  fn.calls = calls;
  return fn;
}
const fakeSend = (answer = {}) => { const sent = []; const fn = async (o) => { sent.push(o); return { status: 200, data: answer }; }; fn.sent = sent; return fn; };
const ytFetch = () => fakeFetch([
  [/oauth2\.googleapis\.com\/token/, { access_token: 'at', expires_in: 3600 }],
  [/upload\/youtube\/v3\/videos/, { body: {}, headers: { location: 'https://upload.example/s1' } }],
]);

test('YouTube: the upload says made for kids true only for a channel set to "Made for kids"; the AI label stays', async () => {
  for (const [channel, want] of [[{ isForKids: true }, true], [{ isForKids: false }, false], [undefined, false]]) {
    const fetch = ytFetch();
    const yt = makeYoutube({ cfg, fetch, send: fakeSend({ id: 'yt1', status: { privacyStatus: 'public' } }) });
    await yt.upload({ token: { refresh_token: 'rt' }, video, file: fileOf(100), channel });
    const meta = JSON.parse(fetch.calls[1].body);
    assert.equal(meta.status.selfDeclaredMadeForKids, want);
    assert.equal(meta.status.containsSyntheticMedia, true, 'the AI label is unchanged');
  }
});

test('YouTube: a 1-3 minute vertical video is a Short; a longer one gets the normal watch link', async () => {
  for (const [duration, url] of [['150', 'https://youtube.com/shorts/yt1'], ['180', 'https://youtube.com/shorts/yt1'], ['200', 'https://youtube.com/watch?v=yt1'], ['', 'https://youtube.com/shorts/yt1']]) {
    const yt = makeYoutube({ cfg, fetch: ytFetch(), send: fakeSend({ id: 'yt1', status: { privacyStatus: 'public' } }) });
    const out = await yt.upload({ token: { refresh_token: 'rt' }, video: { ...video, duration }, file: fileOf(100) });
    assert.equal(out.url, url, `duration ${duration || 'unknown'}`);
  }
});

test('length: Facebook gets a video of any length (it took a 1:46 Reel), Instagram and TikTok are checked before sending', async () => {
  // a 1:38 episode (like 101-002-leverage) goes to Facebook: no "up to 1:30" refusal any more
  const fetch = fakeFetch([
    [/video_reels/, { video_id: 'fv1', success: true }],
    [/fv1\?/, { status: { video_status: 'ready' } }],
  ]);
  const fb = makeFacebook({ cfg, fetch, send: fakeSend({ success: true }), wait: async () => {} });
  const file = fileOf(3000);
  const out = await fb.upload({ token: { page_id: 'p1', access_token: 'pt1' }, video: { ...video, duration: '98' }, file });
  assert.equal(out.remoteId, 'fv1');
  assert.equal(file.opened(), true, 'the bytes were sent');
  // Facebook itself saying no while processing stays a clear "failed" (Retry-safe)
  const no = fakeFetch([
    [/video_reels/, { video_id: 'fv2', success: true }],
    [/fv2\?/, { status: { video_status: 'error', processing_phase: { status: 'error', error: { message: 'Video is too long' } } } }],
  ]);
  const err = await makeFacebook({ cfg, fetch: no, send: fakeSend({ success: true }), wait: async () => {} }).upload({ token: { page_id: 'p1', access_token: 'pt1' }, video: { ...video, duration: '400' }, file: fileOf(10) }).catch((e) => e);
  assert.match(err.message, /Facebook could not process the video: Video is too long/);
  assert.equal(err.definite, true);
  // the helper itself: at or under the limit, or no length known: sent as before
  assert.doesNotThrow(() => checkLength({ duration: '900' }, 900, 'Instagram Reels'));
  assert.doesNotThrow(() => checkLength({ duration: '' }, 900, 'Instagram Reels'));
  // Instagram Reels take up to 15 minutes: a 3-minute episode is fine, 16 minutes is refused before anything is sent
  assert.doesNotThrow(() => checkLength({ duration: '180' }, 900, 'Instagram Reels'));
  const igFetch = fakeFetch([]);
  const igFile = fileOf(10);
  const igErr = await makeInstagram({ cfg, fetch: igFetch, send: fakeSend(), wait: async () => {} }).upload({ token: { ig_user_id: 'i1', access_token: 'a' }, video: { ...video, duration: '960' }, file: igFile }).catch((e) => e);
  assert.match(igErr.message, /Instagram Reels takes videos up to 15:00 only; this one is 16:00\. Nothing was sent\./);
  assert.equal(igErr.definite, true, 'a clear "failed": Retry-safe, never "unconfirmed"');
  assert.equal(igFetch.calls.length, 0, 'Instagram was not even asked');
  assert.equal(igFile.opened(), false);
});

test('length: TikTok follows the account\'s own limit (creator_info) in direct mode, 10 minutes at most', async () => {
  const c = loadConfig({ TIKTOK_CLIENT_KEY: 'tk', TIKTOK_CLIENT_SECRET: 'ts', TIKTOK_MODE: 'direct' });
  const token = { access_token: 'at', expires_at: Date.now() + 86400_000, refresh_token: 'rt' };
  const routes = (max) => fakeFetch([
    [/creator_info/, { data: { privacy_level_options: ['SELF_ONLY'], max_video_post_duration_sec: max }, error: { code: 'ok' } }],
    [/video\/init/, { data: { publish_id: 'p1', upload_url: 'https://up/1' }, error: { code: 'ok' } }],
    [/status\/fetch/, { data: { status: 'PUBLISH_COMPLETE', publicaly_available_post_id: [] }, error: { code: 'ok' } }],
  ]);
  let fetch = routes(60);
  const file = fileOf(1000);
  await assert.rejects(makeTiktok({ cfg: c, fetch, send: fakeSend(), wait: async () => {} }).upload({ token, video: { ...video, duration: '150' }, file }), /This TikTok account takes videos up to 1:00 only; this one is 2:30/);
  assert.ok(!fetch.calls.some((x) => /video\/init/.test(x.url)), 'no upload was started');
  assert.equal(file.opened(), false);
  fetch = routes(300);
  const out = await makeTiktok({ cfg: c, fetch, send: fakeSend(), wait: async () => {} }).upload({ token, video: { ...video, duration: '150' }, file: fileOf(1000) });
  assert.equal(out.privacy, 'SELF_ONLY', 'a 2:30 episode goes to an account that takes 5 minutes');
  await assert.rejects(makeTiktok({ cfg, fetch: routes(600), send: fakeSend(), wait: async () => {} }).upload({ token, video: { ...video, duration: '700' }, file: fileOf(10) }), /TikTok takes videos up to 10:00 only/);
});

test('the for_kids cell: only a clear yes is on; anything unclear is OFF and says so', () => {
  for (const x of ['yes', 'YES', ' true ', '1', 'on']) assert.equal(isForKidsCh({ for_kids: x }), true, x);
  for (const x of ['', 'no', 'off', '0', 'false', 'y', 'ja', 'ใช่', 'kids']) assert.equal(isForKidsCh({ for_kids: x }), false, x);
  assert.equal(forKidsNoteOf({ for_kids: '' }), '');
  assert.equal(forKidsNoteOf({ for_kids: 'no' }), '');
  assert.equal(forKidsNoteOf({ for_kids: 'yes' }), '');
  assert.match(forKidsNoteOf({ for_kids: 'y' }), /The Sheet's for_kids cell says "y": treated as OFF, so YouTube is told it is NOT made for kids/);
  assert.deepEqual(SCHEMA.Channels.slice(SCHEMA.Channels.indexOf('practice')), ['practice', 'for_kids', 'removed_at', 'removed_by', 'auto_post', 'folder_order'], 'new columns only after the old ones');
});

test('the approval fingerprint holds "Made for kids": switching it asks again; approvals from before count as off', () => {
  const v = { video_file_id: 'f', md5: 'a'.repeat(32), title: 't', caption: 'c', hashtags: 'h', ai: 'yes' };
  const off = { platformList: ['youtube'], youtube: 'acc', isForKids: false };
  const on = { ...off, isForKids: true };
  const approvedOff = JSON.stringify(sigOf(v, off));
  assert.deepEqual(sigChanges(approvedOff, v, off), []);
  assert.deepEqual(sigChanges(approvedOff, v, on), ['kids']);
  assert.deepEqual(sigChanges(JSON.stringify(sigOf(v, on)), v, off), ['kids']);
  assert.match(sayChanges(['kids']), /"Made for kids" setting/);
  // an approval written before this setting existed has no kids part: it was made with it off
  const { kids, ...old } = sigOf(v, off);
  assert.deepEqual(sigChanges(JSON.stringify(old), v, off), [], 'no reset at deploy');
  assert.deepEqual(sigChanges(JSON.stringify(old), v, on), ['kids']);
  // a hand-typed "y" in the Sheet is off, so it changes nothing
  assert.deepEqual(sigChanges(approvedOff, v, { platformList: ['youtube'], youtube: 'acc', for_kids: 'y' }), []);
  // the LINE Approve token is unchanged (cards made before this update keep working the same)
  assert.equal(viewSig(v, off), viewSig(v, on));
});

test('web/Sheet: switching "Made for kids" on sends approved videos back for a new OK, logs one plain row, and YouTube then gets true', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const door = await w.video('The door');
  await w.tap('Jai', await w.approveTap(door.id));
  assert.equal((await w.video('The door')).status, 'approved');
  const ch = await w.channel('Night Tales');
  const pushes = w.client.pushes.length;
  const r = await w.actions.updateChannel(ch.id, { forKids: true }, 'Kiak', 'web');
  assert.ok(r.ok, r.text);
  assert.match(r.text, /made for kids ON/);
  assert.equal((await w.channel('Night Tales')).for_kids, 'yes');
  const v = await w.video('The door');
  assert.equal(v.status, 'proposed', 'approved while it was off: asked again');
  assert.match(v.note, /"Made for kids" setting changed/);
  const log = await w.log();
  assert.ok(log.some((x) => x.action === 'settings' && /Kiak changed Night Tales: made for kids ON/.test(x.detail)));
  assert.ok(log.some((x) => x.action === 'approval_reset' && /Made for kids/.test(x.detail)));
  assert.equal(w.client.pushes.length, pushes, 'no new pushes');
  // switching to the same value again changes nothing
  assert.equal((await w.actions.updateChannel(ch.id, { forKids: true }, 'Kiak', 'web')).text, 'Nothing changed.');
  // approved again, it goes out to YouTube as made for kids
  await w.tap('Best', await w.approveTap(door.id));
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  assert.equal(w.platforms.youtube.uploads.length, 1);
  assert.equal(w.platforms.youtube.uploads[0].forKids, true);
});

test('Sheet: "yes" typed in the for_kids cell counts at the next hourly check; "y" counts as off and the web says so', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  await w.connect('Cat Facts', ['youtube']);
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const door = await w.video('The door');
  await w.tap('Jai', await w.approveTap(door.id));
  const ch = await w.channel('Night Tales');
  await w.db.update('Channels', 'id', ch.id, { for_kids: 'y' });
  w.setNow(at('09:00'));
  await w.scheduler.tick();
  assert.equal((await w.video('The door')).status, 'approved', '"y" is off: nothing changes');
  const kids = (await w.library.channels()).find((c) => c.id === ch.id);
  assert.equal(kids.isForKids, false);
  assert.match(kids.forKidsNote, /treated as OFF/);
  await w.db.update('Channels', 'id', ch.id, { for_kids: 'yes' });
  w.setNow(at('10:00'));
  await w.scheduler.tick();
  assert.equal((await w.video('The door')).status, 'proposed', 'a clear yes asks for a new OK');
  const log = await w.log();
  const reset = log.find((x) => x.action === 'approval_reset' && /Made for kids/.test(x.detail));
  assert.ok(reset, 'one plain log row says why');
  assert.match(reset.detail, /setting changed in the Sheet after Jai approved it/);
  assert.doesNotMatch(reset.detail, /in Drive/, 'not "changed in Drive": Drive did not change');
  assert.ok(log.some((x) => x.action === 'settings' && /The for_kids cell of Night Tales was changed in the Sheet: made for kids is now ON/.test(x.detail)), 'the hand edit itself is logged');
  // logged once, not every hour
  w.setNow(at('11:00'));
  await w.scheduler.tick();
  assert.equal((await w.log()).filter((x) => x.action === 'settings' && /for_kids cell of Night Tales/.test(x.detail)).length, 1);
  // the AI knows which channels are for kids
  const data = dataBlock({ today: '2026-12-01', channels: await w.library.channels(), videos: [], uploads: [] });
  assert.match(data, /Night Tales \|.*\| made for kids/);
  assert.match(data, /Cat Facts \|.*\| general audience/);
  // "Re-read Drive" says why the video needs a new OK, without blaming Drive
  await w.tap('Jai', await w.approveTap(door.id));
  await w.db.update('Channels', 'id', ch.id, { for_kids: '' });
  const r = await w.actions.scan('Jai', 'web');
  assert.match(r.text, /1 approved video needs a new OK because a channel setting was changed in the Sheet/);
  assert.doesNotMatch(r.text, /changed in Drive/);
});

test('a video already uploading is never touched when "Made for kids" is switched', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const door = await w.video('The door');
  await w.tap('Jai', await w.approveTap(door.id));
  await w.db.update('Videos', 'id', door.id, { status: 'uploading', updated: at('08:30').toISOString() });
  const ch = await w.channel('Night Tales');
  await w.actions.updateChannel(ch.id, { forKids: true }, 'Jai', 'web');
  const v = await w.video('The door');
  assert.equal(v.status, 'uploading');
  assert.ok(v.approved_sig);
});

test('the web Settings page shows "Made for kids (YouTube)" with what it means, and the unclear-cell note', async () => {
  const fs = await import('node:fs');
  const html = fs.readFileSync(new URL('../board/index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('Made for kids (YouTube)'));
  assert.ok(html.includes('turns off comments and personalised ads'));
  assert.ok(html.includes('data-act="forkids"'));
  assert.ok(html.includes("saveChannel({ forKids: el.checked }, el)"));
  assert.ok(html.includes('c.forKidsNote'));
  const routes = fs.readFileSync(new URL('../src/board/routes.js', import.meta.url), 'utf8');
  assert.match(routes, /forKids: !!c\.isForKids, forKidsNote:/);
  assert.match(routes, /if \(typeof forKids === 'boolean'\) patch\.forKids = forKids;/);
});

test('review: switching on the web is logged once (the next hourly check does not report it again as a Sheet edit)', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const ch = await w.channel('Night Tales');
  await w.actions.updateChannel(ch.id, { forKids: true }, 'Kiak', 'web');
  w.setNow(at('09:00'));
  await w.scheduler.tick();
  const rows = (await w.log()).filter((x) => x.action === 'settings' && /made for kids/i.test(x.detail));
  assert.equal(rows.length, 1, rows.map((x) => x.detail).join(' | '));
  assert.match(rows[0].detail, /Kiak changed Night Tales/);
});

test('review: the hourly re-check writes nothing (no whole-tab read) when no setting changed; one failing video never hides the others', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const door = await w.video('The door');
  await w.tap('Jai', await w.approveTap(door.id));
  const key = await w.video('The key');
  await w.tap('Jai', await w.approveTap(key.id));
  const ch = await w.channel('Night Tales');
  let calls = 0;
  const real = w.library.change.bind(w.library);
  w.library.change = async (...a) => { calls += 1; return real(...a); };
  assert.deepEqual(await w.library.recheckApprovals(ch.id), []);
  assert.equal(calls, 0, 'nothing changed: no write was even tried');
  // switched on; the Sheet fails for the first video: the second is still reset and reported
  await w.db.update('Channels', 'id', ch.id, { for_kids: 'yes' });
  let n = 0;
  w.library.change = async (...a) => { n += 1; if (n === 1) throw new Error('Sheets said 429'); return real(...a); };
  const errors = [];
  const out = await w.library.recheckApprovals(ch.id, { errors });
  assert.equal(out.length, 1);
  assert.equal(errors.length, 1);
  assert.match(errors[0].error, /429/);
});

test('review: a video too long for a platform is the bot\'s own refusal: no "Facebook said", and the reason is shown as is', async () => {
  const msg = (() => { try { checkLength({ duration: '965' }, 900, 'Instagram Reels'); } catch (e) { return e; } })();
  assert.equal(msg.tooLong, true);
  const why = explain(msg, 'instagram');
  assert.equal(why.plain, 'Instagram Reels takes videos up to 15:00 only; this one is 16:05. Nothing was sent. Make it shorter, or switch this platform off for the channel.');
  const w = await makeWorld();
  await w.connect('Night Tales', ['instagram']);
  w.platforms.instagram.upload = async ({ video }) => { checkLength({ ...video, duration: '965' }, 900, 'Instagram Reels'); };
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const door = await w.video('The door');
  await w.tap('Jai', await w.approveTap(door.id));
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  const row = (await w.library.uploads(door.id, { fresh: true })).find((u) => u.platform === 'instagram');
  assert.equal(row.status, 'failed', 'a clear failure (nothing was sent), never "unconfirmed"');
  const line = (await w.log()).find((x) => x.action === 'upload' && /Could not post "The door" to Instagram/.test(x.detail));
  assert.ok(line);
  assert.match(line.detail, /takes videos up to 15:00 only/);
  assert.doesNotMatch(line.detail, /Instagram said/);
});

test('review: "Made for kids" switched while a run is under way: YouTube gets the setting as it is when sending, and the log says so', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['tiktok', 'youtube']);
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const door = await w.video('The door');
  await w.tap('Jai', await w.approveTap(door.id));
  const ch = await w.channel('Night Tales');
  const tiktok = w.platforms.tiktok.upload;
  // someone switches it on in the Sheet while TikTok is being sent (before YouTube)
  w.platforms.tiktok.upload = async (a) => { const out = await tiktok(a); await w.db.update('Channels', 'id', ch.id, { for_kids: 'yes' }); return out; };
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  assert.equal(w.platforms.tiktok.uploads[0].forKids, false);
  assert.equal(w.platforms.youtube.uploads.length, 1);
  assert.equal(w.platforms.youtube.uploads[0].forKids, true, 'the channel as read right before sending');
  assert.ok((await w.log()).some((x) => /goes to YouTube marked MADE for kids: the channel's "Made for kids" setting was switched after Jai approved it/.test(x.detail)));
});

test('review: the web for real: POST /channel saves it, the state and the video page show it, an unclear cell is OFF with a note', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const shell = makeShell({ brand: w.brand, liffId: '' });
  const auth = { login: async () => ({}), cookieHeader: () => 'x=1', member: async () => ({ uid: 'Ujai', name: 'Jai' }) };
  const app = express();
  app.use(boardRouter({ auth, init: async () => {}, library: w.library, brand: w.brand, cfg: w.cfg, actions: w.actions, activity: w.activity, care: w.care, links: w.links, line: w.line, ai: w.ai, members: w.members, shell }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  const state = async () => (await (await fetch(`${base}/api/board/state`)).json()).channels.find((c) => c.name === 'Night Tales');
  try {
    const ch = await w.channel('Night Tales');
    assert.equal((await state()).forKids, false);
    let r = await post('/api/board/channel', { id: ch.id, forKids: true });
    assert.equal(r.status, 200);
    assert.match((await r.json()).text, /made for kids ON/);
    assert.equal((await w.channel('Night Tales')).for_kids, 'yes');
    assert.equal((await state()).forKids, true);
    const door = await w.video('The door');
    const page = await (await fetch(`${base}/api/board/video/${door.id}`)).json();
    assert.equal(page.channel.forKids, true, 'the video page knows it (shown next to Approve)');
    // only a real true/false is taken from the web
    r = await post('/api/board/channel', { id: ch.id, forKids: 'no' });
    assert.equal((await w.channel('Night Tales')).for_kids, 'yes');
    await w.db.update('Channels', 'id', ch.id, { for_kids: 'y' });
    const s = await state();
    assert.equal(s.forKids, false);
    assert.match(s.forKidsNote, /treated as OFF/);
  } finally { server.close(); }
  const html = (await import('node:fs')).readFileSync(new URL('../board/index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('YouTube: made for kids'));
});
