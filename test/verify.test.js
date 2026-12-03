// One test per problem found by the second, independent check of the safety fixes
// (the "verification round"). Most are again "never post twice" and "never lose a
// result" cases, played out with the fakes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { makeWorld, tapData } from './helpers.js';
import { Db, MemoryBackend, SCHEMA } from '../src/sheets.js';
import { greet } from '../src/startup.js';
import { loadConfig } from '../src/config.js';
import { makeInstagram } from '../src/platforms/instagram.js';
import express from 'express';
import { webRoutes } from '../src/routes.js';
import { makeShell } from '../src/board/routes.js';

const at = (hhmm, day = '2026-12-01') => new Date(`${day}T${hhmm}:00+07:00`);
const row = async (w, id, p) => (await w.library.uploads(id, { fresh: true })).find((u) => u.platform === p);
const sheetVideo = async (w, id) => (await w.db.all('Videos', { fresh: true })).find((v) => v.id === id);

/** The Door approved for 13:00 today, clock at 13:00. */
async function approved(w) {
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const door = await w.video('The door');
  await w.tap('Jai', tapData('approve', { v: door.id }));
  w.setNow(at('13:00'));
  w.library.sync = async () => ({ skipped: 'test' });
  return door;
}
/** Make `p`'s upload wait until the returned function is called (only the next upload). */
function hold(w, p) {
  let open;
  const gate = new Promise((r) => { open = r; });
  const real = w.platforms[p].upload;
  let first = true;
  w.platforms[p].upload = async (a) => { if (first) { first = false; await gate; } return real(a); };
  return open;
}
const settle = () => new Promise((r) => setTimeout(r, 30));

// ---- posting runs ------------------------------------------------------------------------
test('an old cut-off run that hits a Sheet error never marks a running video failed; Post again cannot slip in', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'facebook']);
  const door = await approved(w);
  const openA = hold(w, 'youtube');
  const runA = w.scheduler.tick(); // run A: YouTube hangs in "sending"
  await settle();
  const stampA = (await sheetVideo(w, door.id)).updated;
  w.setNow(at('14:15'));
  assert.equal(await w.scheduler.unstick(), 1);
  const openB = hold(w, 'facebook');
  const runB = w.tap('Jai', tapData('retry', { v: door.id })); // run B: YouTube unconfirmed, Facebook hangs
  await settle();
  assert.equal((await sheetVideo(w, door.id)).status, 'uploading');
  // run A's Sheet reads now fail (quota): it must not touch run B's video
  const realHolds = w.library.holds.bind(w.library);
  w.library.holds = async (v) => { if (v.updated === stampA) throw Object.assign(new Error('Quota exceeded'), { status: 429 }); return realHolds(v); };
  openA();
  await runA;
  assert.equal((await sheetVideo(w, door.id)).status, 'uploading', 'still run B\'s');
  const again = await w.actions.retry(door.id, 'Kiak', 'LINE', { again: true, checked: (await w.library.uploads(door.id, { fresh: true })).map((u) => `${u.platform}@${u.started}`).join(','), confirmed: true });
  assert.equal(again.ok, false, 'Post again is refused while run B is uploading');
  openB();
  await runB;
  assert.equal(w.platforms.facebook.uploads.length, 1, 'Facebook got the video once');
  assert.equal(w.platforms.youtube.uploads.length, 1);
  assert.equal((await sheetVideo(w, door.id)).status, 'posted', 'run A finished YouTube meanwhile: counted');
});

test('a video write that was saved although its answer got lost counts as done: report sent, no false warning', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  w.platforms.tiktok.fail = 'TikTok said no';
  const door = await approved(w);
  const real = w.library.release.bind(w.library);
  let n = 0;
  w.library.release = async (v, patch) => { const r = await real(v, patch); if (n++ === 0) throw new Error('socket hang up'); return r; };
  const pushes = w.client.pushes.length;
  await w.scheduler.tick();
  assert.equal((await sheetVideo(w, door.id)).status, 'partial');
  assert.ok(!(await w.log()).some((r) => /Stopped posting/.test(r.detail)), 'no "taken over" warning');
  assert.equal(w.client.pushes.length, pushes + 1, 'the report card went out');
});

test('a "posted" result the Sheet would not take is kept, used by the next try, and written later', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  w.platforms.tiktok.fail = 'TikTok said no';
  const door = await approved(w);
  const real = w.library.recordKept.bind(w.library);
  let refuse = true;
  w.library.recordKept = async (r, o) => { if (refuse && r.status === 'posted') throw Object.assign(new Error('Sheets 503'), { status: 503 }); return real(r, o); };
  await w.scheduler.tick();
  assert.equal((await row(w, door.id, 'youtube')).status, 'sending', 'not written yet');
  assert.equal((await sheetVideo(w, door.id)).status, 'partial');
  refuse = false;
  await w.tap('Jai', tapData('retry', { v: door.id }));
  const yt = await row(w, door.id, 'youtube');
  assert.equal(yt.status, 'posted');
  assert.equal(yt.url, `https://youtube.example/${door.id}`);
  assert.equal(w.platforms.youtube.uploads.length, 1, 'not sent again');
  assert.ok(!(await w.log()).some((r) => /cut off before YouTube answered/.test(r.detail)), 'no false "cut off" message');
  // and an hourly check writes it even without a Retry
  const w2 = await makeWorld();
  await w2.connect('Night Tales', ['youtube']);
  const d2 = await approved(w2);
  const real2 = w2.library.recordKept.bind(w2.library);
  let refuse2 = true;
  w2.library.recordKept = async (r, o) => { if (refuse2 && r.status === 'posted') throw new Error('Sheets 503'); return real2(r, o); };
  await w2.scheduler.tick();
  assert.equal((await row(w2, d2.id, 'youtube')).status, 'sending');
  refuse2 = false;
  w2.setNow(at('14:00'));
  await w2.scheduler.tick();
  assert.equal((await row(w2, d2.id, 'youtube')).status, 'posted');
});

test('"It is there" works for a posted video whose row still says sending', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approved(w);
  await w.scheduler.tick();
  await w.db.update('Uploads', 'video_id', door.id, { status: 'sending', url: '' });
  const r = await w.actions.confirmPosted(door.id, 'Kiak', 'web');
  assert.equal(r.ok, true);
  assert.equal((await row(w, door.id, 'youtube')).status, 'posted');
});

test('when the video\'s final status cannot be written, the report still goes out and the status is written later', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  w.platforms.tiktok.fail = 'TikTok said no';
  const door = await approved(w);
  const real = w.library.release.bind(w.library);
  let refuse = true;
  w.library.release = async (v, patch) => { if (refuse) throw new Error('Quota exceeded'); return real(v, patch); };
  const pushes = w.client.pushes.length;
  const out = await w.scheduler.tick();
  assert.equal(out.uploads.uploaded, 1);
  assert.equal(w.client.pushes.length, pushes + 1, 'report sent');
  assert.equal((await sheetVideo(w, door.id)).status, 'uploading');
  assert.ok(!(await w.log()).some((r) => /marked as not posted/.test(r.detail)), 'never called failed');
  refuse = false;
  w.setNow(at('14:00'));
  await w.scheduler.tick();
  assert.equal((await sheetVideo(w, door.id)).status, 'partial');
});

test('a Sheet error on the "sending" write ends only that platform (nothing sent); the others still go', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok', 'facebook']);
  const door = await approved(w);
  const real = w.library.recordUpload.bind(w.library);
  w.library.recordUpload = async (r) => { if (r.platform === 'tiktok' && r.status === 'sending') throw Object.assign(new Error('Quota exceeded'), { status: 429 }); return real(r); };
  const pushes = w.client.pushes.length;
  await w.scheduler.tick();
  assert.deepEqual([w.platforms.youtube.uploads.length, w.platforms.tiktok.uploads.length, w.platforms.facebook.uploads.length], [1, 0, 1]);
  assert.equal((await sheetVideo(w, door.id)).status, 'partial');
  assert.equal((await row(w, door.id, 'tiktok')).status, 'failed');
  assert.equal(w.client.pushes.length, pushes + 1, 'report sent');
  w.library.recordUpload = real;
  await w.tap('Jai', tapData('retry', { v: door.id }));
  assert.equal(w.platforms.tiktok.uploads.length, 1, 'Retry sends it, once');
});

test('a log row that cannot be written after a post does not stop the other platforms', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'facebook']);
  const door = await approved(w);
  const real = w.activity.info.bind(w.activity);
  w.activity.info = async (action, detail, about) => { if (/^Posted/.test(detail)) throw new Error('log broke'); return real(action, detail, about); };
  await w.scheduler.tick();
  assert.equal((await sheetVideo(w, door.id)).status, 'posted');
  assert.equal(w.platforms.facebook.uploads.length, 1);
});

test('Post again never re-sends a platform this copy is still sending', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok', 'facebook']);
  const door = await approved(w);
  const open = hold(w, 'tiktok');
  const run1 = w.scheduler.tick(); // YouTube posts, TikTok hangs
  await settle();
  w.setNow(at('14:15'));
  await w.scheduler.unstick();
  assert.equal((await sheetVideo(w, door.id)).status, 'partial', 'worked out from the rows: YouTube is posted');
  await w.tap('Jai', tapData('retry', { v: door.id })); // run 2: TikTok unconfirmed, Facebook posts
  assert.ok(['sending', 'unconfirmed'].includes((await row(w, door.id, 'tiktok')).status));
  const tk = await row(w, door.id, 'tiktok');
  await w.tap('Kiak', tapData('again', { v: door.id, t: `tiktok@${tk.started}`, ok: '1' })); // run 3: forced, but TikTok is still on its way
  open();
  await run1;
  assert.equal(w.platforms.tiktok.uploads.length, 1, 'TikTok got the video once');
  assert.equal(w.platforms.facebook.uploads.length, 1);
  assert.equal((await sheetVideo(w, door.id)).status, 'posted', 'run 1 finished TikTok after losing the video: worked out again');
});

test('Post again forces only the try the person checked, not a newer one', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['tiktok']);
  const door = await approved(w);
  w.platforms.tiktok.upload = async ({ file }) => { await file.open(); throw new Error('connection reset'); };
  await w.scheduler.tick();
  const first = await row(w, door.id, 'tiktok');
  assert.equal(first.status, 'unconfirmed');
  const sent = [];
  w.platforms.tiktok.upload = async ({ video, file }) => { await file.open(); sent.push(video.id); throw new Error('connection reset again'); };
  // a newer try happened since the person looked: not forced
  await w.scheduler.publishAndReport([door.id], 'Kiak', { force: ['tiktok@2000-01-01T00:00:00.000Z'] });
  assert.equal(sent.length, 0);
  assert.ok((await w.log()).some((r) => /another try was made after the one that was checked/.test(r.detail)));
  // the try they looked at: sent once (and it is unclear again)
  w.setNow(at('13:10'));
  await w.scheduler.publishAndReport([door.id], 'Kiak', { force: [`tiktok@${first.started}`] });
  assert.equal(sent.length, 1);
  assert.equal((await sheetVideo(w, door.id)).status, 'failed', 'still waiting for a person');
  // a second tap on the same old button sends nothing more: that try is no longer the last one
  await w.scheduler.publishAndReport([door.id], 'Kiak', { force: [`tiktok@${first.started}`] });
  assert.equal(sent.length, 1);
});

test('a run cut off after every platform had the video is marked posted, not failed', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approved(w);
  w.library.release = async () => new Promise(() => {}); // the run never gets to write its status (server stopped)
  w.scheduler.tick();
  await settle();
  w.setNow(at('14:15'));
  assert.equal(await w.scheduler.unstick(), 1);
  assert.equal((await sheetVideo(w, door.id)).status, 'posted');
});

test('a Drive scan never moves the stamp of a video that started uploading meanwhile', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const door = await w.video('The door');
  await w.tap('Jai', tapData('approve', { v: door.id }));
  const stale = await w.db.all('Videos', { fresh: true }); // what the scan read before the claim
  const claim = await w.library.claim(door.id);
  assert.equal(claim.ok, true);
  const realAll = w.db.all.bind(w.db);
  let once = true;
  w.db.all = async (tab, o) => { if (tab === 'Videos' && once) { once = false; return structuredClone(stale); } return realAll(tab, o); };
  w.drive.readText = async () => 'Title: The door (new title)';
  w.setNow(at('08:05'));
  await w.library.sync();
  w.db.all = realAll;
  assert.equal(await w.library.holds(claim.video), true, 'the run still holds its video');
  assert.equal((await sheetVideo(w, door.id)).status, 'uploading');
});

test('two rows for one Drive folder: the posted one wins, so the folder is never planned again', async () => {
  const w = await makeWorld();
  const door = (await w.db.all('Videos')).find((v) => v.title === 'The door');
  await w.db.insert('Videos', { ...door, id: 'dupe2', status: 'posted' });
  const seen = (await w.library.videos()).filter((v) => v.folder_id === door.folder_id);
  assert.deepEqual(seen.map((v) => [v.id, v.status]), [['dupe2', 'posted']]);
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  assert.ok(!(await w.library.today()).some((v) => v.folder_id === door.folder_id));
});

// ---- the Sheet ---------------------------------------------------------------------------
test('a row update writes only the cells that change; other cells (formulas, odd names) are never rewritten', async () => {
  const b = new MemoryBackend({ Kv: [['key', 'value', 'updated', 'constructor', '', 'value'], ['a', '1', 't0', 'mine', '=SUM(1,2)', 'second']] });
  const db = new Db(b, { ttlMs: 0 });
  const calls = [];
  const realRuns = b.setRuns.bind(b);
  b.setRuns = async (t, n, runs) => { calls.push(runs); return realRuns(t, n, runs); };
  b.setRow = async () => { throw new Error('whole-row write'); };
  assert.equal((await db.all('Kv'))[0].constructor, 'mine', 'a column named "constructor" is read');
  await db.update('Kv', 'key', 'a', { value: '2' });
  assert.deepEqual(calls, [[{ start: 1, values: ['2'] }]]);
  assert.deepEqual(b.tabs.Kv[1], ['a', '2', 't0', 'mine', '=SUM(1,2)', 'second']);
  await db.update('Kv', 'key', 'a', { value: '2' });
  assert.equal(calls.length, 1, 'nothing changed: nothing written');
});

test('a column inserted in the middle of a tab is used at once by new rows', async () => {
  const b = new MemoryBackend();
  const db = new Db(b, { ttlMs: 0 });
  await db.init(SCHEMA);
  await db.insert('Log', { time: 't1', action: 'first', level: 'info' });
  // someone inserts a "note" column after "action"
  b.tabs.Log = b.tabs.Log.map((r, i) => [...r.slice(0, 4), i === 0 ? 'note' : '', ...r.slice(4)]);
  await db.insert('Log', { time: 't2', action: 'second', level: 'warning' });
  const last = (await db.all('Log')).at(-1);
  assert.deepEqual([last.action, last.note, last.level], ['second', '', 'warning']);
});

test('the archive keeps cells from columns without a name', async () => {
  const b = new MemoryBackend();
  const db = new Db(b, { ttlMs: 0 });
  await db.init(SCHEMA);
  await db.insert('Log', [{ time: '2025-01-01T00:00:00.000Z', action: 'old' }, { time: '2026-11-01T00:00:00.000Z', action: 'new' }]);
  b.tabs.Log[1][11] = 'a note typed beside the log';
  assert.equal(await db.archiveOld('Log', 'LogArchive', '2026-01-01T00:00:00.000Z'), 1);
  const arch = await db.all('LogArchive');
  assert.equal(arch[0]['Log column L'], 'a note typed beside the log');
});

test('start-up: an unreadable tab says so; a Viewer share or a dead Sheet still stops; the note does not repeat', async () => {
  const b = new MemoryBackend();
  await new Db(b, { ttlMs: 0 }).init(SCHEMA);
  const realGet = b.getValues.bind(b);
  b.getValues = async (t) => { if (t === 'Videos') throw new Error('Internal error (request 123)'); return realGet(t); };
  const problems = await new Db(b, { ttlMs: 0 }).init(SCHEMA);
  assert.deepEqual(problems.map((p) => [p.tab, p.missing]), [['Videos', []]]);
  const viewer = new MemoryBackend();
  viewer.addTab = async () => { throw Object.assign(new Error('The caller does not have permission'), { code: 403 }); };
  await assert.rejects(new Db(viewer, { ttlMs: 0 }).init(SCHEMA), /Editor/);
  const dead = new MemoryBackend();
  dead.addTab = async () => { throw new Error('backend error'); };
  await assert.rejects(new Db(dead, { ttlMs: 0 }).init(SCHEMA), /No tab of the Sheet/);
  const w = await makeWorld();
  const n = (await w.log()).length;
  for (const id of ['123', '456']) {
    await greet({ db: w.db, library: w.library, activity: w.activity, cfg: { ...w.cfg, revision: 'r1' }, brand: w.brand, problems: [{ tab: 'Videos', missing: [], error: `Internal error (request ${id})` }] });
  }
  const rows = (await w.log()).slice(n).filter((r) => r.action === 'setup_problem');
  assert.equal(rows.length, 1, 'a changing request number is not a new problem');
  assert.match(rows[0].detail, /tab Videos: could not be read/);
});

test('a lease left behind by this copy is taken again; another copy still waits', async () => {
  const b = new MemoryBackend();
  const db = new Db(b, { ttlMs: 0 });
  await db.init(SCHEMA);
  assert.ok(await db.lease('scan')); // never given back (the give-back write failed)
  assert.ok(await db.lease('scan'), 'the same copy takes it again');
  assert.equal(await new Db(b, { ttlMs: 0 }).lease('scan'), null, 'another copy waits');
  // a read-back that fails gives the lease back before the error goes up
  const db2 = new Db(new MemoryBackend(), { ttlMs: 0 });
  await db2.init(SCHEMA);
  const realGet = db2.kvGet.bind(db2);
  let n = 0;
  db2.kvGet = async (...a) => { if (++n === 2) throw new Error('read failed'); return realGet(...a); };
  await assert.rejects(db2.lease('x'), /read failed/);
  db2.kvGet = realGet;
  assert.equal((await db2.kvGet('lock:x')).owner, '');
});

test('a colour cannot be "saved" when the Channels tab has no colour column', async () => {
  const w = await makeWorld();
  const ch = await w.channel('Night Tales');
  const i = w.backend.tabs.Channels[0].indexOf('color');
  w.backend.tabs.Channels = w.backend.tabs.Channels.map((r) => r.filter((_, j) => j !== i));
  const r = await w.actions.updateChannel(ch.id, { color: '#123456' }, 'Jai', 'web');
  assert.equal(r.ok, false);
  assert.match(r.text, /no "color" column/);
  assert.ok(!(await w.log()).some((x) => /colour: #123456/.test(x.detail)));
});

// ---- LINE --------------------------------------------------------------------------------
test('a report card LINE does not take is logged; the hourly check still succeeds', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  w.platforms.tiktok.fail = 'TikTok said no';
  await approved(w);
  w.client.pushMessage = async () => { throw Object.assign(new Error('LINE 500'), { status: 500 }); };
  const out = await w.scheduler.tick();
  assert.equal(out.uploads.uploaded, 1);
  assert.equal(out.uploads.sent, false);
  assert.ok((await w.log()).some((r) => r.action === 'push_failed' && /uploads themselves are done/.test(r.detail)));
});

test('the review card: no answer from LINE is retried with the same key; only a 4xx sends it alone', async () => {
  const w = await makeWorld();
  const keys = [];
  const real = w.client.pushMessage.bind(w.client);
  let n = 0;
  w.client.pushMessage = async (r, key) => { keys.push([r.messages.length, key]); if (n++ === 0) throw new Error('socket hang up'); return real(r); };
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  assert.equal(keys.length, 2);
  assert.equal(keys[0][1], keys[1][1], 'same retry key, so LINE delivers it once');
  assert.equal(keys[1][0], keys[0][0], 'the same messages, not the card alone');
  // LINE answers 409 (the first try had arrived): counted as sent
  const w2 = await makeWorld();
  w2.client.pushMessage = async () => { throw Object.assign(new Error('conflict'), { status: 409 }); };
  assert.equal(await w2.line.push(w2.group, { type: 'text', text: 'x' }), true);
  // the month counter cannot be written: the push still counts as sent
  const w3 = await makeWorld();
  w3.db.kvUpdate = async () => { throw new Error('Sheets 503'); };
  assert.equal(await w3.line.push(w3.group, { type: 'text', text: 'x' }), true);
});

// ---- reminders ---------------------------------------------------------------------------
test('a dismissed reminder stays away after "It is there" on another platform; the Kv cell is pruned', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok', 'facebook']);
  const door = await approved(w);
  w.platforms.facebook.fail = 'Facebook said no';
  w.platforms.tiktok.upload = async ({ file }) => { await file.open(); throw new Error('connection reset'); };
  await w.scheduler.tick();
  assert.equal((await sheetVideo(w, door.id)).status, 'partial');
  await w.db.kvSet('attention:dismissed', { gone1: '2026-01-01T00:00:00.000Z' });
  await w.actions.dismiss(door.id, 'Jai', 'web');
  assert.deepEqual(Object.keys(await w.db.kvGet('attention:dismissed')), [door.id], 'old entries dropped');
  w.setNow(at('13:30'));
  await w.actions.confirmPosted(door.id, 'Kiak', 'web'); // TikTok is there; Facebook still failed
  assert.equal((await sheetVideo(w, door.id)).status, 'partial');
  assert.ok(!(await w.care.attention()).some((a) => a.key === `failed:${door.id}`));
});

// ---- platforms ---------------------------------------------------------------------------
test('Instagram turning the container down (4xx) is a clear failure, even with a public link', async () => {
  const cfg = loadConfig({ META_APP_ID: 'fb', META_APP_SECRET: 'fbs' });
  const fetch = async () => new Response(JSON.stringify({ error: { message: 'Invalid parameter', code: 100 } }), { status: 400 });
  const ig = makeInstagram({ cfg, fetch, send: async () => ({ status: 200, data: {} }), wait: async () => {} });
  let touched = false;
  const file = { size: 10, open: async () => Readable.from([Buffer.alloc(10)]), get url() { touched = true; return 'https://bot.example/media/file/v1?sig=x'; } };
  const err = await ig.upload({ token: { ig_user_id: '123', access_token: 'pt' }, video: { id: 'v1', title: 't' }, file }).catch((e) => e);
  assert.equal(touched, true);
  assert.equal(err.definite, true);
});

// ---- second check round ------------------------------------------------------------------
test('a kept result is never written over a newer try, nor over a person\'s "It is there"', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['tiktok']);
  const door = await approved(w);
  // an old try's result is kept in memory (its write failed); the row now belongs to a newer try
  await w.library.recordUpload({ video_id: door.id, platform: 'tiktok', status: 'sending', started: 'T2', by: 'Jai' });
  w.publisher.unsaved.set(`${door.id}:tiktok`, { video_id: door.id, platform: 'tiktok', status: 'failed', started: 'T1', error: 'old' });
  await w.publisher.flush();
  assert.deepEqual([(await row(w, door.id, 'tiktok')).status, (await row(w, door.id, 'tiktok')).started], ['sending', 'T2']);
  assert.equal(w.publisher.unsaved.size, 0, 'the old result is dropped');
  // a person said "It is there" for the very try the kept result belongs to: the person wins
  await w.library.recordUpload({ video_id: door.id, platform: 'tiktok', status: 'posted', started: 'T3', error: 'confirmed by Kiak' });
  w.publisher.unsaved.set(`${door.id}:tiktok`, { video_id: door.id, platform: 'tiktok', status: 'unconfirmed', started: 'T3' });
  await w.publisher.flush();
  assert.equal((await row(w, door.id, 'tiktok')).status, 'posted');
});

test('the hourly check writes kept results before it looks for stuck videos', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approved(w);
  let down = true;
  const realRec = w.library.recordKept.bind(w.library);
  const realRel = w.library.release.bind(w.library);
  w.library.recordKept = async (r, o) => { if (down && r.status === 'posted') throw new Error('Sheets 503'); return realRec(r, o); };
  w.library.release = async (v, p) => { if (down) throw new Error('Sheets 503'); return realRel(v, p); };
  w.publisher.flush = (orig => async function () { return down ? 2 : orig.call(this); })(w.publisher.flush);
  await w.scheduler.tick(); // 13:00: posted, nothing written
  w.setNow(at('14:00'));
  await w.scheduler.tick(); // still down
  down = false;
  w.setNow(at('15:00'));
  await w.scheduler.tick(); // more than 70 minutes after the claim
  assert.equal((await sheetVideo(w, door.id)).status, 'posted');
  assert.equal((await row(w, door.id, 'youtube')).status, 'posted');
  assert.ok(!(await w.log()).some((r) => r.action === 'upload_stuck'));
});

test('Post again from a card older than the last try asks to check again; it sends nothing', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['tiktok']);
  const door = await approved(w);
  let sends = 0;
  w.platforms.tiktok.upload = async ({ file }) => { await file.open(); sends++; throw new Error('connection reset'); };
  await w.scheduler.tick();
  const t1 = await row(w, door.id, 'tiktok');
  w.setNow(at('13:20'));
  await w.tap('Kiak', tapData('again', { v: door.id, t: `tiktok@${t1.started}`, ok: '1' })); // try 2, also unclear
  assert.equal(sends, 2);
  w.setNow(at('13:40'));
  const r = await w.actions.retry(door.id, 'Jai', 'LINE', { again: true, checked: `tiktok@${t1.started}`, confirmed: true }); // the same old card
  assert.equal(r.ok, false);
  assert.match(r.text, /another try was made after the one you checked/);
  assert.equal(sends, 2);
});

test('a kept "unconfirmed" result does not swallow the first Post again', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['tiktok']);
  const door = await approved(w);
  let sends = 0;
  let clear = false;
  w.platforms.tiktok.upload = async ({ file }) => { await file.open(); sends++; if (!clear) throw new Error('connection reset'); return { url: 'https://t/x' }; };
  const real = w.library.recordKept.bind(w.library);
  let refuse = true;
  w.library.recordKept = async (r, o) => { if (refuse && r.status === 'unconfirmed') throw new Error('Sheets 503'); return real(r, o); };
  await w.scheduler.tick();
  const t1 = await row(w, door.id, 'tiktok');
  assert.equal(t1.status, 'sending', 'the unclear result is only in memory');
  refuse = false;
  clear = true;
  await w.tap('Jai', tapData('again', { v: door.id, t: `tiktok@${t1.started}`, ok: '1' }));
  assert.equal(sends, 2, 'sent on the first tap');
  assert.equal((await row(w, door.id, 'tiktok')).status, 'posted');
});

test('the review card goes alone when LINE first does not answer and then refuses the pair', async () => {
  const w = await makeWorld();
  const real = w.client.pushMessage.bind(w.client);
  let n = 0;
  w.client.pushMessage = async (r, key) => {
    n++;
    if (r.messages.length > 1) throw n === 1 ? new Error('socket hang up') : Object.assign(new Error('invalid'), { status: 400 });
    return real(r, key);
  };
  w.setNow(at('08:00'));
  const out = await w.scheduler.tick();
  assert.equal(out.review.sent, true);
  assert.equal(w.client.pushes.length, 1);
  assert.equal(w.client.pushes[0].messages.length, 1);
});

test('a push LINE had already received (409 on the retry) is counted once', async () => {
  const w = await makeWorld();
  const month = w.line.monthKey();
  const before = Number(await w.db.kvGet(month, 0));
  w.client.pushMessage = async () => { throw Object.assign(new Error('conflict'), { status: 409 }); };
  assert.equal(await w.line.push(w.group, { type: 'text', text: 'x' }), true);
  assert.equal(Number(await w.db.kvGet(month, 0)), before + 3, 'three people in the group');
});

test('preparing the Sheet again in the same running copy writes no "started" row', async () => {
  const w = await makeWorld();
  const n = (await w.log()).length;
  const args = { db: w.db, library: w.library, activity: w.activity, cfg: { ...w.cfg, revision: '' }, brand: w.brand, problems: [] };
  await greet(args);
  await greet({ ...args, again: true });
  await greet({ ...args, again: true });
  assert.equal((await w.log()).slice(n).filter((r) => r.action === 'startup').length, 1);
});

test('the archive never mixes a real column with a made-up name for an unnamed one', async () => {
  const b = new MemoryBackend();
  const db = new Db(b, { ttlMs: 0 });
  await db.init(SCHEMA);
  await db.addColumns('Log', ['Log column K']); // column J, named by a person exactly like a made-up name
  await db.insert('Log', [{ time: '2025-01-01T00:00:00.000Z', action: 'old', 'Log column K': 'NOTE-IN-J' }, { time: '2026-11-01T00:00:00.000Z', action: 'new' }]);
  b.tabs.Log[1][10] = 'NOTE-IN-K';
  assert.equal(await db.archiveOld('Log', 'LogArchive', '2026-01-01T00:00:00.000Z'), 1);
  const arch = (await db.all('LogArchive'))[0];
  assert.equal(arch['Log column K'], 'NOTE-IN-J');
  assert.equal(arch['Log column K (2)'], 'NOTE-IN-K');
});

test('a Sheet shared as Viewer stops the start even when nothing needs changing', async () => {
  const b = new MemoryBackend();
  await new Db(b, { ttlMs: 0 }).init(SCHEMA);
  b.setCells = async () => { throw Object.assign(new Error('The caller does not have permission'), { code: 403 }); };
  await assert.rejects(new Db(b, { ttlMs: 0 }).init(SCHEMA), /Editor/);
});

test('a claim whose answer got lost is recognised on the next try: the run goes on', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approved(w);
  const real = w.library.claim.bind(w.library);
  let n = 0;
  w.library.claim = async (id, o) => { const r = await real(id, o); if (n++ === 0) throw new Error('socket hang up'); return r; };
  await w.scheduler.tick();
  assert.equal((await sheetVideo(w, door.id)).status, 'posted');
  assert.equal(w.platforms.youtube.uploads.length, 1);
});

// ---- third check round -------------------------------------------------------------------
test('a result kept while an older one is being written is not thrown away', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['tiktok']);
  const door = await approved(w);
  const k = `${door.id}:tiktok`;
  const older = { video_id: door.id, platform: 'tiktok', status: 'failed', started: 'T1' };
  const newer = { video_id: door.id, platform: 'tiktok', status: 'posted', started: 'T2', url: 'https://t/2' };
  w.publisher.unsaved.set(k, older);
  const real = w.library.recordKept.bind(w.library);
  w.library.recordKept = async (row) => { if (row === older) w.publisher.unsaved.set(k, newer); return real(row); };
  await w.publisher.flush();
  assert.equal(w.publisher.unsaved.get(k), newer);
});

test('"It is there" landing just before a Post again run starts its try: nothing is sent', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['tiktok']);
  const door = await approved(w);
  w.platforms.tiktok.upload = async ({ file }) => { await file.open(); throw new Error('connection reset'); };
  await w.scheduler.tick();
  const t1 = await row(w, door.id, 'tiktok');
  let sends = 0;
  w.platforms.tiktok.upload = async ({ file }) => { await file.open(); sends++; return { url: 'https://t/x' }; };
  const real = w.library.startTry.bind(w.library);
  w.library.startTry = async (r, prev) => { if (r.platform === 'tiktok' && !sends) await w.library.confirmTry(t1, 'Kiak'); return real(r, prev); };
  w.setNow(at('13:20'));
  await w.tap('Jai', tapData('again', { v: door.id, t: `tiktok@${t1.started}`, ok: '1' }));
  assert.equal(sends, 0, 'the person had just said it is there');
  assert.equal((await row(w, door.id, 'tiktok')).status, 'posted');
  assert.match((await row(w, door.id, 'tiktok')).error, /confirmed by Kiak/);
  // and the other way round: a new try started, so "It is there" for the old one marks nothing
  const w2 = await makeWorld();
  await w2.connect('Night Tales', ['tiktok']);
  const d2 = await approved(w2);
  await w2.library.recordUpload({ video_id: d2.id, platform: 'tiktok', status: 'sending', started: 'T2' });
  assert.equal(await w2.library.confirmTry({ video_id: d2.id, platform: 'tiktok', started: 'T1' }, 'Kiak'), false);
  assert.equal((await row(w2, d2.id, 'tiktok')).status, 'sending');
});

test('writing one field of an upload row never puts back old values of the others', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approved(w);
  await w.library.recordUpload({ video_id: door.id, platform: 'youtube', status: 'sending', started: 'T1', url: '' });
  const stale = await w.library.uploads(door.id, { fresh: true });
  w.library.uploads = async () => structuredClone(stale); // what a slow writer read earlier
  await w.db.updateWhere('Uploads', (u) => u.video_id === door.id, { status: 'posted', url: 'https://yt/1', remote_id: 'r1' });
  await w.library.recordUpload({ video_id: door.id, platform: 'youtube', status: 'posted', error: 'confirmed by Kiak' });
  const r = (await w.db.all('Uploads', { fresh: true })).find((u) => u.video_id === door.id);
  assert.deepEqual([r.url, r.remote_id], ['https://yt/1', 'r1']);
});

test('a claim that got no answer at all is given back, so the video is not stuck as uploading', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approved(w);
  const real = w.library.claim.bind(w.library);
  w.library.claim = async (id, o) => { await real(id, o); throw new Error('socket hang up'); };
  await w.scheduler.tick();
  assert.equal((await sheetVideo(w, door.id)).status, 'approved');
  assert.equal(w.platforms.youtube.uploads.length, 0);
  assert.ok((await w.log()).some((r) => /could not start/.test(r.detail) && /tried again at the next hourly check/.test(r.detail)));
});

test('a dismissed "not posted" video that someone confirms on one platform stays dismissed', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  const door = await approved(w);
  w.platforms.youtube.fail = 'YouTube said no';
  w.platforms.tiktok.upload = async ({ file }) => { await file.open(); throw new Error('connection reset'); };
  await w.scheduler.tick();
  assert.equal((await sheetVideo(w, door.id)).status, 'failed');
  w.setNow(at('13:10'));
  await w.actions.dismiss(door.id, 'Jai', 'web');
  w.setNow(at('13:20'));
  await w.actions.confirmPosted(door.id, 'Kiak', 'web');
  assert.equal((await sheetVideo(w, door.id)).status, 'partial');
  assert.ok(!(await w.care.attention()).some((a) => a.key === `failed:${door.id}`), 'nothing failed again');
  w.setNow(at('14:00'));
  await w.tap('Jai', tapData('retry', { v: door.id })); // YouTube fails again
  assert.ok((await w.care.attention()).some((a) => a.key === `failed:${door.id}`), 'a new failure brings it back');
});

test('Post again after someone already said "It is there" explains that, and points to Retry', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  const door = await approved(w);
  w.platforms.youtube.fail = 'YouTube said no';
  w.platforms.tiktok.upload = async ({ file }) => { await file.open(); throw new Error('connection reset'); };
  await w.scheduler.tick();
  const t1 = await row(w, door.id, 'tiktok');
  await w.actions.confirmPosted(door.id, 'Kiak', 'LINE');
  const r = await w.actions.retry(door.id, 'Jai', 'LINE', { again: true, checked: `tiktok@${t1.started}`, confirmed: true });
  assert.equal(r.ok, false);
  assert.match(r.text, /TikTok is already marked as done/);
  assert.match(r.text, /"Retry" sends it to YouTube/);
  assert.doesNotMatch(r.text, /another try/);
});

// ---- fourth check round ------------------------------------------------------------------
test('a platform is still "being sent" while its result is written: a Post again then sends nothing', { timeout: 10_000 }, async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approved(w);
  let open;
  const gate = new Promise((r) => { open = r; });
  let entered;
  const inSave = new Promise((r) => { entered = r; });
  const real = w.library.recordKept.bind(w.library);
  let first = true;
  w.library.recordKept = async (r, o) => { if (first && r.status === 'posted') { first = false; entered(); await gate; } return real(r, o); };
  const run = w.scheduler.tick();
  await inSave; // YouTube took it; its result is on its way to the Sheet
  const t1 = await row(w, door.id, 'youtube');
  // the hourly check of another moment gave the video back, and someone tapped Post again
  await w.db.update('Videos', 'id', door.id, { status: 'partial', updated: 'later' });
  await w.publisher.publish(door.id, { by: 'Kiak', force: [`youtube@${t1.started}`] });
  assert.equal(w.platforms.youtube.uploads.length, 1, 'not sent a second time');
  open();
  await run;
  assert.equal((await row(w, door.id, 'youtube')).status, 'posted');
});

test('"It is there" said during a run is never overwritten by that run\'s failure', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approved(w);
  const real = w.platforms.youtube.upload;
  w.platforms.youtube.upload = async (a) => {
    await w.library.confirmTry(await row(w, door.id, 'youtube'), 'Kiak'); // a person saw it on the account
    w.platforms.youtube.fail = 'YouTube said no';
    return real(a);
  };
  await w.scheduler.tick();
  const yt = await row(w, door.id, 'youtube');
  assert.equal(yt.status, 'posted');
  assert.match(yt.error, /confirmed by Kiak/);
  assert.equal((await sheetVideo(w, door.id)).status, 'posted');
});

test('"It is there" said while the "sending" write got no answer is not overwritten by "failed"', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approved(w);
  const real = w.library.startTry.bind(w.library);
  w.library.startTry = async (r, prev) => {
    await real(r, prev);
    const now = await row(w, door.id, 'youtube');
    if (now.status === 'sending') await w.library.confirmTry(now, 'Kiak');
    throw new Error('socket hang up');
  };
  await w.scheduler.tick();
  assert.equal(w.platforms.youtube.uploads.length, 0);
  const yt = await row(w, door.id, 'youtube');
  assert.equal(yt.status, 'posted');
  assert.match(yt.error, /confirmed by Kiak/);
});

test('when the very first "sending" write fails, the platform still gets a "not sent" row', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approved(w);
  w.library.startTry = async () => { throw new Error('Quota exceeded'); };
  await w.scheduler.tick();
  const yt = await row(w, door.id, 'youtube');
  assert.equal(yt.status, 'failed');
  assert.match(yt.error, /nothing was sent/);
});

test('the hourly check moves a video up to what its upload rows say, never down', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  const door = await approved(w);
  w.platforms.tiktok.fail = 'TikTok said no';
  await w.scheduler.tick();
  assert.equal((await sheetVideo(w, door.id)).status, 'partial');
  // a result written later (or a tap that raced the run) says TikTok is posted after all
  await w.db.updateWhere('Uploads', (u) => u.video_id === door.id && u.platform === 'tiktok', { status: 'posted', error: 'confirmed by Kiak' });
  assert.equal((await w.library.reconcile()).length, 1);
  assert.equal((await sheetVideo(w, door.id)).status, 'posted');
  // and through the hourly check itself
  const w2 = await makeWorld();
  await w2.connect('Night Tales', ['youtube', 'tiktok']);
  const d2 = await approved(w2);
  w2.platforms.youtube.fail = 'YouTube said no';
  w2.platforms.tiktok.fail = 'TikTok said no';
  await w2.scheduler.tick();
  assert.equal((await sheetVideo(w2, d2.id)).status, 'failed');
  await w2.db.updateWhere('Uploads', (u) => u.video_id === d2.id && u.platform === 'youtube', { status: 'posted', error: 'confirmed by Kiak' });
  w2.setNow(at('13:30'));
  await w2.scheduler.tick();
  assert.equal((await sheetVideo(w2, d2.id)).status, 'partial');
  // never down: a "posted" video stays posted whatever the rows say
  await w2.db.update('Videos', 'id', d2.id, { status: 'posted' });
  assert.equal((await w2.library.reconcile()).length, 0);
  assert.equal((await sheetVideo(w2, d2.id)).status, 'posted');
});

test('a claim that got no answer gives back the status the video had at the claim, not an older copy', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approved(w);
  await w.db.update('Videos', 'id', door.id, { status: 'partial' });
  const stale = { ...(await sheetVideo(w, door.id)), status: 'failed' };
  const realVideo = w.library.video.bind(w.library);
  let once = true;
  w.library.video = async (id) => { if (once) { once = false; return stale; } return realVideo(id); };
  const real = w.library.claim.bind(w.library);
  w.library.claim = async (id, o) => { await real(id, o); throw new Error('socket hang up'); };
  await assert.rejects(w.publisher.publish(door.id, { by: 'Jai' }), /socket hang up/);
  assert.equal((await sheetVideo(w, door.id)).status, 'partial');
  assert.equal(w.library.claimedFrom.size, 0, 'nothing left behind in memory');
});

test('a read that was on its way while this copy wrote is not kept as the cached copy', async () => {
  const b = new MemoryBackend();
  const db = new Db(b, { ttlMs: 60_000 });
  await db.init(SCHEMA);
  await db.kvSet('x', 1);
  const real = b.getValues.bind(b);
  let open;
  const gate = new Promise((r) => { open = r; });
  let slow = true;
  b.getValues = async (t) => { const v = await real(t); if (slow && t === 'Kv') { slow = false; await gate; } return v; };
  db.forget('Kv');
  const reading = db.all('Kv'); // reads x = 1, then waits
  await settle();
  await db.kvSet('x', 2);
  open();
  await reading;
  assert.equal(await db.kvGet('x'), 2, 'the old read was not cached over the write');
});

test('a key changed by another copy of the bot is read fresh before it is updated', async () => {
  const b = new MemoryBackend();
  const one = new Db(b, { ttlMs: 60_000 });
  await one.init(SCHEMA);
  const two = new Db(b, { ttlMs: 60_000 });
  await one.kvSet('dismissed', { a: 1 });
  await one.kvGet('dismissed'); // copy one has it cached
  await two.kvUpdate('dismissed', (m) => ({ ...m, b: 1 }));
  await one.kvUpdate('dismissed', (m) => ({ ...m, c: 1 }));
  assert.deepEqual(await two.kvGet('dismissed', null, { fresh: true }), { a: 1, b: 1, c: 1 });
});

test('"It is there" for rows that became posted a moment ago says so, and is not called a failure', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['tiktok']);
  const door = await approved(w);
  w.platforms.tiktok.upload = async ({ file }) => { await file.open(); throw new Error('connection reset'); };
  await w.scheduler.tick();
  const real = w.library.confirmTry.bind(w.library);
  w.library.confirmTry = async (u, by) => {
    await w.db.updateWhere('Uploads', (x) => x.video_id === u.video_id && x.platform === u.platform, { status: 'posted', error: 'confirmed by Best' });
    return real(u, by);
  };
  const r = await w.actions.confirmPosted(door.id, 'Kiak', 'web');
  assert.equal(r.ok, true);
  assert.match(r.text, /already marked as posted on TikTok/);
});

test('a kept result replaced while Post again writes it is not thrown away', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approved(w);
  await w.library.recordUpload({ video_id: door.id, platform: 'youtube', status: 'sending', started: 'T1', by: 'schedule' });
  await w.db.update('Videos', 'id', door.id, { status: 'partial' });
  const k = `${door.id}:youtube`;
  const kept = { video_id: door.id, platform: 'youtube', status: 'unconfirmed', started: 'T1', error: 'cut off' };
  const newer = { ...kept, error: 'cut off (newer copy)' };
  w.publisher.unsaved.set(k, kept);
  const real = w.library.recordKept.bind(w.library);
  w.library.recordKept = async (r, o) => { if (r === kept) w.publisher.unsaved.set(k, newer); return real(r, o); };
  await w.publisher.publish(door.id, { by: 'Jai', force: ['youtube@T1'] });
  assert.equal(w.publisher.unsaved.get(k), newer);
});

// ---- fifth check round -------------------------------------------------------------------
/** TikTok cut off once: its row is "unconfirmed". Returns that row. */
async function cutOff(w, door) {
  w.platforms.tiktok.upload = async ({ file }) => { await file.open(); throw new Error('connection reset'); };
  await w.scheduler.tick();
  return row(w, door.id, 'tiktok');
}

test('a "skipped" result never overwrites an "It is there" said at the same moment', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['tiktok']);
  const door = await approved(w);
  const t1 = await cutOff(w, door);
  assert.equal(t1.status, 'unconfirmed');
  const real = w.publisher.tokens.get.bind(w.publisher.tokens);
  w.publisher.tokens.get = async (key) => { if (key.startsWith('tiktok:')) { await w.library.confirmTry(t1, 'Kiak'); return null; } return real(key); };
  w.setNow(at('13:20'));
  await w.tap('Jai', tapData('again', { v: door.id, t: `tiktok@${t1.started}`, ok: '1' })); // account looks disconnected
  const now = await row(w, door.id, 'tiktok');
  assert.equal(now.status, 'posted', "Kiak's answer stays");
  assert.match(now.error, /confirmed by Kiak/);
  // and a skipped result for a platform with no row yet still gets its row
  const w2 = await makeWorld();
  await w2.connect('Night Tales', ['youtube']);
  const d2 = await approved(w2);
  await w2.tokens.set(`youtube:${(await w2.channel('Night Tales')).id}`, null);
  w2.publisher.tokens.get = async () => null;
  await w2.scheduler.tick();
  assert.equal((await row(w2, d2.id, 'youtube')).status, 'skipped');
});

test('"It is there" is refused when a run started between reading the video and reading its rows', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['tiktok']);
  const door = await approved(w);
  const t1 = await cutOff(w, door);
  // a Retry run claims the video and starts a new TikTok try right after Kiak's video check
  const real = w.library.uploads.bind(w.library);
  let once = true;
  w.library.uploads = async (id, o) => {
    if (once && id === door.id) {
      once = false;
      await w.db.update('Videos', 'id', door.id, { status: 'uploading', updated: 'run-2' });
      await w.db.updateWhere('Uploads', (u) => u.video_id === door.id && u.platform === 'tiktok', { status: 'sending', started: 'T2' });
      return [{ ...t1, status: 'sending', started: 'T2' }];
    }
    return real(id, o);
  };
  const r = await w.actions.confirmPosted(door.id, 'Kiak', 'web');
  assert.equal(r.ok, false);
  assert.equal((await row(w, door.id, 'tiktok')).status, 'sending', "the run's own try is left to the run");
});

test('the hourly status re-check writes one log row per video it moves', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  const door = await approved(w);
  w.platforms.tiktok.fail = 'TikTok said no';
  await w.scheduler.tick();
  await w.db.updateWhere('Uploads', (u) => u.video_id === door.id && u.platform === 'tiktok', { status: 'posted', error: 'confirmed by Kiak' });
  w.setNow(at('14:00'));
  await w.scheduler.tick();
  assert.equal((await sheetVideo(w, door.id)).status, 'posted');
  const rows = (await w.log()).filter((r) => r.action === 'status_fixed');
  assert.equal(rows.length, 1);
  assert.match(rows[0].detail, /was marked as done on some platforms only.*now marked as done on every platform/);
});

test('the hourly status re-check never moves a video down, and never writes over a run that started meanwhile', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  const door = await approved(w);
  w.platforms.tiktok.fail = 'TikTok said no';
  await w.scheduler.tick();
  assert.equal((await sheetVideo(w, door.id)).status, 'partial');
  // the rows alone now say "not posted" (YouTube's row was changed by hand): never down
  await w.db.updateWhere('Uploads', (u) => u.video_id === door.id && u.platform === 'youtube', { status: 'failed' });
  assert.equal((await w.library.reconcile()).length, 0);
  assert.equal((await sheetVideo(w, door.id)).status, 'partial', 'never down');
  await w.db.updateWhere('Uploads', (u) => u.video_id === door.id && u.platform === 'youtube', { status: 'posted' });
  // a run claims the video after the re-check read its list
  await w.db.updateWhere('Uploads', (u) => u.video_id === door.id && u.platform === 'tiktok', { status: 'posted' });
  const stale = await w.library.videos();
  await w.db.update('Videos', 'id', door.id, { status: 'uploading', updated: 'run-2' });
  w.library.videos = async () => stale;
  assert.equal((await w.library.reconcile()).length, 0);
  assert.equal((await sheetVideo(w, door.id)).status, 'uploading', "the run's claim stays");
});

test('a link from the platform is kept on a row a person already marked posted', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approved(w);
  const real = w.platforms.youtube.upload;
  w.platforms.youtube.upload = async (a) => {
    await w.library.confirmTry(await row(w, door.id, 'youtube'), 'Kiak');
    return real(a);
  };
  await w.scheduler.tick();
  const yt = await row(w, door.id, 'youtube');
  assert.equal(yt.status, 'posted');
  assert.match(yt.error, /confirmed by Kiak/);
  assert.equal(yt.url, `https://youtube.example/${door.id}`);
});

test('a log row that cannot be written never turns "check the account first" into "Retry is safe"', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['tiktok']);
  const door = await approved(w);
  await cutOff(w, door);
  w.activity.warn = async () => { throw new Error('Log tab is full'); };
  await w.db.update('Videos', 'id', door.id, { status: 'partial' });
  const out = await w.publisher.publish(door.id, { by: 'Jai' });
  const tt = out.results.find((r) => r.platform === 'tiktok');
  assert.equal(tt.status, 'unconfirmed');
  assert.equal(w.platforms.tiktok.uploads.length, 0);
});

test('"It is there" said while a passing error is waited out stays; the try is not repeated', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approved(w);
  let calls = 0;
  w.platforms.youtube.upload = async () => {
    calls++;
    await w.library.confirmTry(await row(w, door.id, 'youtube'), 'Kiak');
    throw Object.assign(new Error('Backend Error'), { status: 503 }); // nothing sent yet
  };
  await w.scheduler.tick();
  assert.equal(calls, 1, 'not tried again after the person answered');
  const yt = await row(w, door.id, 'youtube');
  assert.equal(yt.status, 'posted');
  assert.match(yt.error, /confirmed by Kiak/);
});

test('a group notice added while the notices are being taken is not lost', async () => {
  const w = await makeWorld();
  await w.bot.queueNotice('YouTube connected');
  const real = w.db.kvGet.bind(w.db);
  let first = true;
  let adding;
  w.db.kvGet = async (key, ...rest) => {
    const v = await real(key, ...rest);
    if (first && key === 'group_notices') { first = false; adding = w.bot.queueNotice('TikTok connected'); await settle(); }
    return v;
  };
  const taken = await w.bot.takeNotices();
  await adding;
  w.db.kvGet = real;
  const left = await w.bot.takeNotices();
  assert.match(taken + '\n' + left, /YouTube connected/);
  assert.match(taken + '\n' + left, /TikTok connected/);
});

// ---- sixth check round -------------------------------------------------------------------
test('switching a platform off never marks an old "posted on some platforms only" video as posted', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  const door = await approved(w);
  w.platforms.tiktok.fail = 'TikTok said no';
  await w.scheduler.tick();
  assert.equal((await sheetVideo(w, door.id)).status, 'partial');
  await w.connect('Night Tales', ['youtube']); // TikTok switched off for a while
  w.setNow(at('14:00'));
  await w.scheduler.tick();
  assert.equal((await sheetVideo(w, door.id)).status, 'partial');
  assert.ok(!(await w.log()).some((r) => r.action === 'status_fixed'));
  await w.connect('Night Tales', ['youtube', 'tiktok']); // and on again: Retry still works
  w.platforms.tiktok.fail = null;
  const r = await w.actions.retry(door.id, 'Jai', 'LINE');
  assert.equal(r.ok, true);
});

test('a Sheet error part-way through the status re-check still logs the videos already moved', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  const door = await approved(w);
  w.platforms.tiktok.fail = 'TikTok said no';
  await w.scheduler.tick();
  await w.db.updateWhere('Uploads', (u) => u.video_id === door.id && u.platform === 'tiktok', { status: 'posted', error: 'confirmed by Kiak' });
  // a second video, listed after the first, whose write the Sheet refuses
  const other = { ...(await sheetVideo(w, door.id)), id: 'v-other', title: 'Other', status: 'partial' };
  const realVideos = w.library.videos.bind(w.library);
  w.library.videos = async (...a) => [...(await realVideos(...a)), other];
  const realUploads = w.library.uploads.bind(w.library);
  w.library.uploads = async (id, o) => (id === null ? [...(await realUploads(null, o)), { video_id: 'v-other', platform: 'youtube', status: 'posted' }, { video_id: 'v-other', platform: 'tiktok', status: 'posted' }] : realUploads(id, o));
  const realChange = w.library.change.bind(w.library);
  w.library.change = async (id, fn) => { if (id === 'v-other') throw new Error('Quota exceeded'); return realChange(id, fn); };
  w.setNow(at('14:00'));
  const out = await w.scheduler.tick();
  assert.equal(out.reconciled, 1);
  assert.equal((await sheetVideo(w, door.id)).status, 'posted');
  assert.equal((await w.log()).filter((r) => r.action === 'status_fixed').length, 1);
});

test('a "skipped" result is written over an older finished row of the same platform', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approved(w);
  w.platforms.youtube.fail = 'video too long';
  await w.scheduler.tick();
  assert.equal((await row(w, door.id, 'youtube')).status, 'failed');
  w.publisher.tokens.get = async () => null; // the account was disconnected since
  w.setNow(at('13:30'));
  await w.tap('Jai', tapData('retry', { v: door.id }));
  const yt = await row(w, door.id, 'youtube');
  assert.equal(yt.status, 'skipped');
  assert.match(yt.error, /not connected/);
});

// ---- seventh check round -----------------------------------------------------------------
/** YouTube cut off (unconfirmed), TikTok refused (failed): the video is "not posted". */
async function youtubeUnsure(w) {
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  const door = await approved(w);
  const realYt = w.platforms.youtube.upload;
  w.platforms.youtube.upload = async ({ file }) => { await file.open(); throw new Error('connection reset'); };
  w.platforms.tiktok.fail = 'TikTok said no';
  await w.scheduler.tick();
  w.platforms.youtube.upload = realYt;
  return { door, yt: await row(w, door.id, 'youtube') };
}

test('"It is there" from an older card marks only the try that card showed, never a newer one', async () => {
  const w = await makeWorld();
  const { door, yt } = await youtubeUnsure(w);
  assert.equal((await sheetVideo(w, door.id)).status, 'failed');
  // a Retry: TikTok's bytes leave and the line drops, so TikTok is unsure now too (a try nobody looked at)
  w.platforms.tiktok.fail = null;
  w.platforms.tiktok.upload = async ({ file }) => { await file.open(); throw new Error('connection reset'); };
  w.setNow(at('14:00'));
  await w.tap('Best', tapData('retry', { v: door.id }));
  assert.equal((await row(w, door.id, 'tiktok')).status, 'unconfirmed');
  // Kiak checked YouTube, as the first card asked, and taps that card's "It is there"
  await w.tap('Kiak', tapData('confirm', { v: door.id, t: `youtube@${yt.started}` }));
  assert.equal((await row(w, door.id, 'youtube')).status, 'posted');
  assert.equal((await row(w, door.id, 'tiktok')).status, 'unconfirmed', 'the newer TikTok try still waits for someone to check it');
  assert.equal((await sheetVideo(w, door.id)).status, 'partial');
  // a card that only showed the newer TikTok try is told to look again
  const r = await w.actions.confirmPosted(door.id, 'Kiak', 'LINE', { checked: `tiktok@older` });
  assert.equal(r.ok, false);
  assert.match(r.text, /another try was made after the one you checked/);
});

test('with a platform switched off, "It is there" never marks the video posted for good', async () => {
  const w = await makeWorld();
  const { door, yt } = await youtubeUnsure(w);
  await w.connect('Night Tales', ['youtube']); // TikTok off while its account is sorted out
  await w.actions.confirmPosted(door.id, 'Jai', 'web', { checked: `youtube@${yt.started}` });
  assert.equal((await sheetVideo(w, door.id)).status, 'partial', 'TikTok never got it');
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  w.platforms.tiktok.fail = null;
  assert.equal((await w.actions.retry(door.id, 'Jai', 'LINE')).ok, true, 'Retry still works once TikTok is back on');
});

test('with a platform switched off, a Retry run and the 70-minute cut-off check never mark the video posted for good', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  const door = await approved(w);
  w.platforms.youtube.fail = 'YouTube said no';
  w.platforms.tiktok.fail = 'TikTok said no';
  await w.scheduler.tick();
  assert.equal((await sheetVideo(w, door.id)).status, 'failed');
  await w.connect('Night Tales', ['youtube']);
  w.platforms.youtube.fail = null;
  w.setNow(at('13:30'));
  await w.tap('Jai', tapData('retry', { v: door.id })); // YouTube posts now; TikTok is off
  assert.equal(w.platforms.youtube.uploads.length, 1);
  assert.equal((await sheetVideo(w, door.id)).status, 'partial', 'the run counts TikTok too');
  // a run cut off by a restart while TikTok is off
  await w.db.update('Videos', 'id', door.id, { status: 'uploading', updated: at('13:40').toISOString() });
  w.setNow(at('15:00'));
  await w.scheduler.tick();
  assert.equal((await sheetVideo(w, door.id)).status, 'partial', 'the cut-off check counts TikTok too');
});

test('a status re-check write that landed but got no answer is still logged', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  const door = await approved(w);
  w.platforms.tiktok.fail = 'TikTok said no';
  await w.scheduler.tick();
  await w.db.updateWhere('Uploads', (u) => u.video_id === door.id && u.platform === 'tiktok', { status: 'posted', error: 'confirmed by Kiak' });
  const real = w.library.change.bind(w.library);
  w.library.change = async (id, fn) => { await real(id, fn); throw new Error('socket hang up'); };
  w.setNow(at('14:00'));
  await w.scheduler.tick();
  assert.equal((await sheetVideo(w, door.id)).status, 'posted');
  assert.equal((await w.log()).filter((r) => r.action === 'status_fixed').length, 1);
});

test('a Sheet error on an old watch link answers "try again" and never stops the bot', { timeout: 10_000 }, async () => {
  const w = await makeWorld();
  const app = express();
  app.use(webRoutes({ cfg: w.cfg, init: async () => {}, library: w.library, drive: w.drive, tokens: w.tokens, platforms: w.platforms, links: w.links, bot: w.bot, base: () => 'https://bot.example', brand: w.brand, shell: makeShell({ brand: w.brand, liffId: w.cfg.board.liffId }), actions: w.actions, activity: w.activity }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const unhandled = [];
  const onBad = (e) => unhandled.push(e);
  process.on('unhandledRejection', onBad);
  try {
    const v = (await w.library.videos())[0];
    w.library.video = async () => { throw Object.assign(new Error('Quota exceeded'), { status: 429 }); };
    w.library.channel = w.library.video;
    const local = (link) => link.replace(/^https?:\/\/[^/]+/, `http://127.0.0.1:${server.address().port}`);
    const watch = await fetch(local(w.links.url(`/media/watch/${v.id}`, 60_000)));
    assert.equal(watch.status, 503);
    const connect = await fetch(local(w.links.url(`/connect/youtube/${v.channel_id}`, 60_000)), { redirect: 'manual' });
    assert.equal(connect.status, 503);
    await settle();
    assert.deepEqual(unhandled, []);
  } finally { process.off('unhandledRejection', onBad); server.close(); }
});

test('one Sheet error at the review hour costs neither the uploads due then nor the day\'s review card', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approved(w); // approved for 13:00 today
  // tomorrow 08:00: an earlier approved video is due, and the "review done?" read fails once
  await w.db.update('Videos', 'id', door.id, { status: 'approved', plan_date: '2026-12-02', plan_time: '08:00' });
  const real = w.db.kvGet.bind(w.db);
  let failOnce = true;
  w.db.kvGet = async (key, ...rest) => { if (failOnce && key.startsWith('ran:review:')) { failOnce = false; throw Object.assign(new Error('Quota exceeded'), { status: 429 }); } return real(key, ...rest); };
  w.setNow(at('08:00', '2026-12-02'));
  const pushes = w.client.pushes.length;
  const out = await w.scheduler.tick();
  assert.equal(out.uploads?.uploaded, 1, 'the due upload still went');
  assert.equal(w.platforms.youtube.uploads.length, 1);
  w.setNow(at('09:00', '2026-12-02'));
  await w.scheduler.tick();
  assert.ok(w.client.pushes.slice(pushes).some((p) => /review|planned|Approve/i.test(JSON.stringify(p.messages))), 'the review card went at 09:00');
  // and only once that day
  const after = w.client.pushes.length;
  w.setNow(at('10:00', '2026-12-02'));
  await w.scheduler.tick();
  assert.equal(w.client.pushes.length, after);
});

test('"It is there" is logged even when the video\'s own status cannot be written at that moment', async () => {
  const w = await makeWorld();
  const { door, yt } = await youtubeUnsure(w);
  w.library.settle = async () => { throw Object.assign(new Error('Quota exceeded'), { status: 429 }); };
  const r = await w.actions.confirmPosted(door.id, 'Kiak', 'web', { checked: `youtube@${yt.started}` });
  assert.equal(r.ok, true);
  assert.ok((await w.log()).some((x) => x.action === 'confirm_posted' && /Kiak checked YouTube/.test(x.detail)));
  assert.equal((await row(w, door.id, 'youtube')).status, 'posted');
});

// ---- final check round -------------------------------------------------------------------
test('Retry with nothing left to send says why, and costs no push', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  const door = await approved(w);
  w.platforms.tiktok.fail = 'TikTok said no';
  await w.scheduler.tick();
  await w.connect('Night Tales', ['youtube']); // TikTok taken off this channel for good
  const pushes = w.client.pushes.length;
  const r = await w.actions.retry(door.id, 'Jai', 'LINE');
  assert.equal(r.ok, false);
  assert.match(r.text, /Nothing to send.*TikTok is switched off for this channel/);
  w.setNow(at('13:30'));
  await w.tap('Jai', tapData('retry', { v: door.id }));
  assert.equal(w.client.pushes.length, pushes, 'no report push');
  assert.equal(w.platforms.youtube.uploads.length, 1);
});

test('the morning card is made when its "done" mark landed although the Sheet answered with an error', async () => {
  for (const landed of [true, false]) {
    const w = await makeWorld();
    await w.connect('Night Tales', ['youtube']);
    const door = await approved(w);
    await w.db.update('Videos', 'id', door.id, { status: 'approved', plan_date: '2026-12-02', plan_time: '08:00' });
    const real = w.db.kvSet.bind(w.db);
    let once = true;
    w.db.kvSet = async (key, value) => {
      if (once && key.startsWith('ran:review:')) { once = false; if (landed) await real(key, value); throw new Error('socket hang up'); }
      return real(key, value);
    };
    const reviews = () => w.client.pushes.filter((p) => /Approve/.test(JSON.stringify(p.messages))).length;
    const before = reviews();
    w.setNow(at('08:00', '2026-12-02'));
    const out = await w.scheduler.tick();
    assert.equal(out.uploads?.uploaded, 1, 'the upload due at 08:00 still went');
    assert.equal(reviews() - before, landed ? 1 : 0, landed ? 'made at 08:00' : 'not at 08:00');
    w.setNow(at('09:00', '2026-12-02'));
    await w.scheduler.tick();
    w.setNow(at('10:00', '2026-12-02'));
    await w.scheduler.tick();
    assert.equal(reviews() - before, 1, 'exactly one morning card that day');
  }
});

test('re-preparing the Sheet runs in the background: a hiccup then never fails a request', async () => {
  const { keepReady } = await import('../src/startup.js');
  const timers = [];
  let calls = 0;
  const setup = async () => { calls++; if (calls === 2) throw new Error('429 on listTabs'); return [{ tab: 'Log', missing: ['x'], error: 'protected' }]; };
  const init = keepReady(setup, { retryMs: 1, timer: (fn) => { timers.push(fn); return null; } });
  await init();
  assert.equal(calls, 1);
  assert.equal(timers.length, 1, 'a retry is planned');
  timers.shift()(); // the retry hits a hiccup...
  await settle();
  await init(); // ...and a request at that moment is still served
  assert.equal(calls, 2, 'the request did not wait for, or re-run, the set-up');
  assert.equal(timers.length, 1, 'tried again later');
  // a set-up that fails before ever working is tried again by the next request
  let n = 0;
  const init2 = keepReady(async () => { if (n++ === 0) throw new Error('not shared yet'); return []; }, { timer: () => null });
  await assert.rejects(init2(), /not shared yet/);
  await init2();
  assert.equal(n, 2);
});
