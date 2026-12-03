// One test per item of the safety review of the redesign (items 1-12).
// Most are "never post the same video twice" cases, played out with the fakes.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { makeWorld, tapData, flat, TREE } from './helpers.js';
import { makeTiktok } from '../src/platforms/tiktok.js';
import { makeFacebook } from '../src/platforms/facebook.js';
import { Db, MemoryBackend, SCHEMA } from '../src/sheets.js';
import { greet } from '../src/startup.js';
import { webRoutes } from '../src/routes.js';
import { boardRouter, makeShell } from '../src/board/routes.js';

const at = (hhmm, day = '2026-12-01') => new Date(`${day}T${hhmm}:00+07:00`);
const res = (status, data) => ({ ok: status < 400, status, headers: new Map(), text: async () => JSON.stringify(data) });
const MB = 1024 * 1024;

/** The Door approved for 13:00 today, clock at 13:00. */
async function approved(w) {
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const door = await w.video('The door');
  await w.tap('Jai', tapData('approve', { v: door.id }));
  w.setNow(at('13:00'));
  return door;
}
const row = async (w, id, p) => (await w.library.uploads(id)).find((u) => u.platform === p);

/** A real TikTok client on a fake network. `status(n)` answers the n-th status poll. */
async function withTiktok(w, status) {
  await w.connect('Night Tales', ['tiktok']);
  const seen = { inits: 0, chunks: 0, polls: 0 };
  const fetch = async (url) => {
    if (/inbox\/video\/init/.test(url)) { seen.inits++; return res(200, { data: { publish_id: `p${seen.inits}`, upload_url: `https://up.tiktok/${seen.inits}` }, error: { code: 'ok' } }); }
    if (/status\/fetch/.test(url)) return status(++seen.polls);
    throw new Error(`unexpected ${url}`);
  };
  const send = async () => { seen.chunks++; return { status: 201, data: {}, headers: {} }; };
  const cfg = { ...w.cfg, platforms: { ...w.cfg.platforms, tiktok: { clientKey: 'k', clientSecret: 's', mode: 'inbox', privacy: 'SELF_ONLY' } } };
  w.platforms.tiktok = makeTiktok({ cfg, fetch, send, drive: w.drive, wait: async () => {} });
  w.publisher.platforms = w.platforms;
  await w.tokens.set(`tiktok:${(await w.channel('Night Tales')).id}`, { access_token: 'at', expires_at: Number.MAX_SAFE_INTEGER, refresh_token: 'rt' });
  return seen;
}

// ---- 1 ---------------------------------------------------------------------------------
test('1: a TikTok file over 64 MB that was sent in chunks is never sent again by itself', async () => {
  const w = await makeWorld();
  const seen = await withTiktok(w, (n) => (n === 1 ? res(503, { error: { code: 'internal', message: 'Service Unavailable' } }) : res(200, { data: { status: 'SEND_TO_USER_INBOX' }, error: { code: 'ok' } })));
  const door = await approved(w);
  w.library.sync = async () => ({ skipped: 'test' });
  await w.db.update('Videos', 'id', door.id, { size: String(105 * MB) });
  await w.scheduler.tick();
  assert.equal(seen.inits, 1, 'one upload, not two');
  assert.equal(seen.chunks, 10);
  assert.equal((await row(w, door.id, 'tiktok')).status, 'unconfirmed');
  assert.equal(w.waits.length, 0, 'no automatic new try');
});

test('1: a TikTok status check that runs out of time is "unconfirmed", not "failed"', async () => {
  const w = await makeWorld();
  const seen = await withTiktok(w, () => res(200, { data: { status: 'PROCESSING_UPLOAD' }, error: { code: 'ok' } }));
  const door = await approved(w);
  const real = Date.now;
  let t = real();
  Date.now = () => (t += 60_000); // each look at the clock: one minute later
  try { await w.scheduler.tick(); } finally { Date.now = real; }
  assert.equal(seen.inits, 1);
  assert.equal((await row(w, door.id, 'tiktok')).status, 'unconfirmed');
  await w.tap('Jai', tapData('retry', { v: door.id }));
  assert.equal(seen.inits, 1, 'a plain Retry does not send it again');
});

test('1: when TikTok itself says the video failed, it is "failed" and Retry sends it', async () => {
  const w = await makeWorld();
  let fail = true;
  const seen = await withTiktok(w, () => res(200, { data: fail ? { status: 'FAILED', fail_reason: 'file_format_check_failed' } : { status: 'SEND_TO_USER_INBOX' }, error: { code: 'ok' } }));
  const door = await approved(w);
  await w.scheduler.tick();
  assert.equal((await row(w, door.id, 'tiktok')).status, 'failed');
  fail = false;
  await w.tap('Jai', tapData('retry', { v: door.id }));
  assert.equal(seen.inits, 2);
  assert.equal((await row(w, door.id, 'tiktok')).status, 'posted');
});

// ---- 2 ---------------------------------------------------------------------------------
test('2: Facebook accepted the Reel, then a 400 on the status check: unconfirmed, and Retry does not publish again', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['facebook']);
  let finishes = 0;
  const fetch = async (url, o = {}) => {
    const body = String(o.body || '');
    if (/video_reels/.test(url) && /upload_phase=start/.test(body)) return res(200, { video_id: '99', upload_url: 'https://rupload.facebook.com/x' });
    if (/video_reels/.test(url) && /upload_phase=finish/.test(body)) { finishes++; return res(200, { success: true }); }
    return res(400, { error: { code: 4, message: 'Application request limit reached', type: 'OAuthException' } });
  };
  w.platforms.facebook = makeFacebook({ cfg: { ...w.cfg, platforms: { ...w.cfg.platforms, facebook: { appId: 'a', appSecret: 's' } } }, fetch, send: async () => ({ status: 200, data: {}, headers: {} }), wait: async () => {} });
  w.publisher.platforms = w.platforms;
  await w.tokens.set(`facebook:${(await w.channel('Night Tales')).id}`, { page_id: '1', access_token: 'pt' });
  const door = await approved(w);
  await w.scheduler.tick();
  assert.equal((await row(w, door.id, 'facebook')).status, 'unconfirmed');
  await w.tap('Jai', tapData('retry', { v: door.id }));
  assert.equal(finishes, 1);
});

test('2: TikTok answers 401 or 429 on the status check after the bytes left: unconfirmed', async () => {
  for (const code of [401, 429]) {
    const w = await makeWorld();
    const seen = await withTiktok(w, () => res(code, { error: { code: 'access_token_invalid', message: 'no' } }));
    const door = await approved(w);
    await w.scheduler.tick();
    assert.equal((await row(w, door.id, 'tiktok')).status, 'unconfirmed', String(code));
    assert.equal(seen.inits, 1);
  }
});

// ---- 3 ---------------------------------------------------------------------------------
test('3: a Sheet error after the platform accepted the video never turns it into a failure', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approved(w);
  w.care.markFine = async () => { throw Object.assign(new Error('Quota exceeded for quota metric Read requests'), { status: 429 }); };
  const real = w.library.recordKept.bind(w.library);
  let refused = 0;
  w.library.recordKept = async (r) => { if (r.status === 'posted' && refused++ < 2) throw Object.assign(new Error('Sheets 503'), { status: 503 }); return real(r); };
  await w.scheduler.tick();
  const up = await row(w, door.id, 'youtube');
  assert.equal(up.status, 'posted');
  assert.equal(up.url, `https://youtube.example/${door.id}`, 'the link is kept');
  assert.equal((await w.video('The door')).status, 'posted');
  assert.equal(w.waits.length, 2, 'the write was tried again after a pause');
  await w.tap('Jai', tapData('retry', { v: door.id }));
  assert.equal(w.platforms.youtube.uploads.length, 1);
});

// ---- 4 ---------------------------------------------------------------------------------
async function hangingRun(w) {
  await w.connect('Night Tales', ['youtube', 'tiktok', 'facebook']);
  const door = await approved(w);
  let release;
  const gate = new Promise((r) => { release = r; });
  const real = w.platforms.tiktok.upload;
  w.platforms.tiktok.upload = async (a) => { await gate; return real(a); };
  const first = w.scheduler.tick(); // run 1: YouTube posts, TikTok hangs in "sending"
  await new Promise((r) => setTimeout(r, 30));
  return { door, first, release };
}

test('4: "It is there" and Retry are refused while an upload is running; nothing is posted twice', async () => {
  const w = await makeWorld();
  const { door, first, release } = await hangingRun(w);
  assert.equal((await w.video('The door')).status, 'uploading');
  const c = await w.actions.confirmPosted(door.id, 'Kiak', 'LINE');
  assert.equal(c.ok, false);
  assert.equal((await w.video('The door')).status, 'uploading');
  await w.tap('Jai', tapData('retry', { v: door.id }));
  release();
  await first;
  assert.deepEqual([w.platforms.youtube.uploads.length, w.platforms.tiktok.uploads.length, w.platforms.facebook.uploads.length], [1, 1, 1]);
  assert.equal((await w.video('The door')).status, 'posted');
});

test('4: a run that was marked as cut off stops before its next platform', async () => {
  const w = await makeWorld();
  const { door, first, release } = await hangingRun(w);
  w.setNow(at('14:15'));
  assert.equal(await w.scheduler.unstick(), 1);
  await w.tap('Jai', tapData('retry', { v: door.id })); // run 2: TikTok is "sending" so not sent; Facebook posts
  assert.equal(w.platforms.facebook.uploads.length, 1);
  assert.equal(w.platforms.tiktok.uploads.length, 0);
  release();
  await first; // run 1 finishes its TikTok upload, then sees it no longer holds the video
  assert.equal(w.platforms.facebook.uploads.length, 1, 'run 1 did not post Facebook again');
  assert.equal(w.platforms.tiktok.uploads.length, 1);
  assert.equal((await row(w, door.id, 'tiktok')).status, 'posted');
  assert.ok((await w.log()).some((r) => /Stopped posting "The door" part-way/.test(r.detail)));
});

// ---- 5 ---------------------------------------------------------------------------------
test('5: overlapping Drive scans add each new folder once', async () => {
  const w = await makeWorld();
  const tree = structuredClone(TREE);
  tree['Night Tales']['Season 1']['Episode 11'] = { 'video.mp4': 500, 'post.txt': 'Title: New one' };
  tree['Dog Facts'] = { 'Ep 1': { 'clip.mp4': 100 } };
  w.drive.set(tree);
  await Promise.all([w.scheduler.tick(), w.actions.scan('Jai', 'web'), w.library.sync()]);
  assert.equal((await w.db.all('Videos')).filter((v) => v.title === 'New one').length, 1);
  assert.equal((await w.db.all('Channels')).filter((c) => c.name === 'Dog Facts').length, 1);
});

test('5: a scan held by another copy of the bot is not run twice; a duplicate row is never used', async () => {
  const w = await makeWorld();
  w.library.wait = async () => {};
  await w.db.kvSet('lock:scan', { owner: 'another-copy', until: Date.parse('2026-12-01T01:00:00Z') });
  assert.deepEqual(await w.library.sync(), { busy: true });
  assert.match((await w.actions.scan('Jai', 'LINE')).text, /being re-read right now/);
  w.setNow('2026-12-01T01:30:00Z'); // the other copy's lease ran out (it died)
  assert.ok((await w.library.sync()).channels);
  // a second row for the same Drive folder (written by an older version): only the first counts
  const door = (await w.db.all('Videos')).find((v) => v.title === 'The door');
  await w.db.insert('Videos', { ...door, id: 'dupe1' });
  assert.equal((await w.library.videos()).filter((v) => v.folder_id === door.folder_id).length, 1);
  assert.equal((await w.library.videos()).find((v) => v.folder_id === door.folder_id).id, door.id);
  assert.equal((await w.db.all('Kv')).filter((r) => r.key === 'lock:scan').length, 1, 'the lock reuses one Kv row');
});

// ---- 6 ---------------------------------------------------------------------------------
test('6: first start on a narrow Sheet grows the grid; a tab that cannot be changed does not stop the bot', async () => {
  const oldChannels = SCHEMA.Channels.slice(0, 10);
  const b = new MemoryBackend({ Channels: [oldChannels, ['c1', 'Night Tales']] }, { grid: { Channels: 10 } });
  const db = new Db(b, { ttlMs: 0 });
  assert.deepEqual(await db.init(SCHEMA), []);
  assert.equal(b.tabs.Channels[0][10], 'color');
  // Log refuses every change: the other tabs are still prepared, and the problem is returned
  const b2 = new MemoryBackend({ Log: [['time', 'who', 'chat', 'action', 'detail']] }, { grid: { Log: 5 } });
  b2.ensureColumns = async (t) => { if (t === 'Log') throw new Error('You are trying to edit a protected cell or object.'); };
  const db2 = new Db(b2, { ttlMs: 0 });
  const problems = await db2.init(SCHEMA);
  assert.deepEqual(problems.map((p) => [p.tab, p.missing]), [['Log', ['level', 'channel', 'video', 'platform']]]);
  assert.ok(b2.tabs.Videos[0].includes('status'));
  // the bot still writes its log (with the columns that are there) and reports the problem once
  const w = await makeWorld();
  const n = (await w.log()).length;
  for (let i = 0; i < 2; i++) await greet({ db: w.db, library: w.library, activity: w.activity, cfg: { ...w.cfg, revision: 'r1' }, brand: w.brand, problems });
  const rows = (await w.log()).slice(n);
  assert.equal(rows.filter((r) => r.action === 'setup_problem').length, 1, 'said once, not on every start');
  assert.match(rows.find((r) => r.action === 'setup_problem').detail, /tab Log: could not add the columns level, channel, video, platform/);
  await greet({ db: w.db, library: w.library, activity: w.activity, cfg: { ...w.cfg, revision: 'r1' }, brand: w.brand, problems: [] });
  assert.match((await w.log()).at(-1).detail, /fully prepared again/);
});

// ---- 7 ---------------------------------------------------------------------------------
async function oldAndNew() {
  const b = new MemoryBackend();
  const db = new Db(b, { ttlMs: 0 });
  await db.init(SCHEMA);
  await db.addColumns('Log', ['notes']);
  const rows = [];
  for (let i = 0; i < 6; i++) rows.push({ time: `2025-01-0${i + 1}T00:00:00.000Z`, action: `old${i}`, notes: `n${i}` });
  for (let i = 0; i < 6; i++) rows.push({ time: `2026-11-0${i + 1}T00:00:00.000Z`, action: `new${i}` });
  await db.insert('Log', rows);
  return { b, db };
}
const CUT = '2026-01-01T00:00:00.000Z';

test('7: two copies archiving at the same moment: only one does it; added columns go along', async () => {
  const { b, db } = await oldAndNew();
  const other = new Db(b, { ttlMs: 0 });
  const moved = await Promise.all([db.archiveOld('Log', 'LogArchive', CUT, { pauseMs: 20 }), other.archiveOld('Log', 'LogArchive', CUT, { pauseMs: 20 })]);
  assert.deepEqual(moved.sort(), [0, 6], 'one copy moved the six old rows, the other did nothing');
  assert.deepEqual((await db.all('Log', { fresh: true })).map((r) => r.action), ['new0', 'new1', 'new2', 'new3', 'new4', 'new5']);
  const archive = await db.all('LogArchive', { fresh: true });
  assert.deepEqual(archive.map((r) => r.action), ['old0', 'old1', 'old2', 'old3', 'old4', 'old5']);
  assert.equal(archive[0].notes, 'n0', 'a column people added is carried across');
});

test('7: when the Log changes between copying and removing, nothing is removed', async () => {
  const { b, db } = await oldAndNew();
  const append = b.appendRows.bind(b);
  b.appendRows = async (t, rows) => { await append(t, rows); if (t === 'LogArchive') b.tabs.Log.splice(1, 0, ['2024-12-31T00:00:00.000Z', 'Jai', '', 'typed by hand']); };
  await assert.rejects(db.archiveOld('Log', 'LogArchive', CUT), /changed while its old rows were being copied/);
  const left = (await db.all('Log', { fresh: true })).map((r) => r.action);
  assert.equal(left.length, 13, 'every row is still in the Log');
  assert.ok(['new0', 'new5', 'old0'].every((x) => left.includes(x)));
  // the daily job reports it and carries on
  const w = await makeWorld();
  w.db.archiveOld = db.archiveOld.bind(db);
  assert.equal(await w.activity.archive(365), 0);
  assert.match((await w.log()).at(-1).detail, /Could not move old log rows/);
});

test('7: the archive lease keeps a second copy out', async () => {
  const b = new MemoryBackend();
  const db = new Db(b, { ttlMs: 0 });
  await db.init(SCHEMA);
  await db.insert('Log', { time: '2025-01-01T00:00:00.000Z', action: 'old' });
  await db.kvSet('lock:archive:Log', { owner: 'other', until: Date.now() + 60_000 });
  assert.equal(await db.archiveOld('Log', 'LogArchive', CUT), 0);
  assert.equal((await db.all('Log')).length, 1);
});

// ---- 8 ---------------------------------------------------------------------------------
test('8: data in a column without a name is never written over', async () => {
  const header = SCHEMA.Channels.slice(0, 10); // a live Sheet from before the colour column
  const b = new MemoryBackend({ Channels: [header, ['c1', 'Night Tales', '', '13:00', 'yes', '', '', '', '', '', 'Jai\'s note']] });
  const db = new Db(b, { ttlMs: 0 });
  await db.init(SCHEMA);
  assert.ok(!b.tabs.Channels[0][10], 'no name over the note');
  assert.equal(b.tabs.Channels[0][11], 'color');
  const w = await makeWorld();
  w.library.db = db;
  assert.equal(await w.library.ensureColors(), 1);
  await db.update('Channels', 'id', 'c1', { time: '18:00' });
  assert.equal(b.tabs.Channels[1][10], 'Jai\'s note', 'the note is still there');
  assert.match(b.tabs.Channels[1][11], /^#[0-9A-F]{6}$/);
  assert.equal(b.tabs.Channels[1][3], '18:00');
});

// ---- 9 ---------------------------------------------------------------------------------
test('9: "started" is logged once per version; adding a log row does not read the whole Log', async () => {
  const w = await makeWorld();
  const starts = async () => (await w.log()).filter((r) => r.action === 'startup').length;
  for (const rev of ['r1', 'r1', 'r1', 'r2']) await greet({ db: w.db, library: w.library, activity: w.activity, cfg: { ...w.cfg, revision: rev }, brand: w.brand });
  assert.equal(await starts(), 2);
  const before = w.backend.reads.Log || 0;
  for (let i = 0; i < 5; i++) await w.activity.info('approve', `row ${i}`);
  assert.equal(w.backend.reads.Log || 0, before, 'the Log tab was not read');
  assert.equal((await w.log()).filter((r) => /^row \d$/.test(r.detail)).length, 5);
});

// ---- 10 --------------------------------------------------------------------------------
test('10: an old failure stops counting after 14 days, and can be dismissed', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  w.platforms.youtube.fail = 'invalid video';
  const door = await approved(w);
  await w.scheduler.tick();
  const failedKeys = async () => (await w.care.attention()).filter((a) => a.key.startsWith('failed:')).map((a) => a.videoId);
  assert.deepEqual(await failedKeys(), [door.id]);
  w.setNow(at('13:00', '2026-12-16'));
  assert.deepEqual(await failedKeys(), [], 'more than 14 days ago');
  w.setNow(at('13:00', '2026-12-02'));
  assert.deepEqual(await failedKeys(), [door.id]);
  const r = await w.actions.dismiss(door.id, 'Jai', 'web');
  assert.equal(r.ok, true);
  assert.deepEqual(await failedKeys(), []);
  assert.ok((await w.log()).some((x) => x.action === 'dismiss'));
  // it fails again later: it is listed again
  w.setNow(at('15:00', '2026-12-02'));
  await w.tap('Jai', tapData('retry', { v: door.id }));
  assert.deepEqual(await failedKeys(), [door.id]);
});

// ---- 11 --------------------------------------------------------------------------------
async function webApp() {
  const w = await makeWorld();
  const shell = makeShell({ brand: w.brand, liffId: w.cfg.board.liffId });
  const auth = { login: async () => ({}), cookieHeader: () => 'x=1', member: async () => null };
  const app = express();
  app.use(webRoutes({ cfg: w.cfg, init: async () => {}, library: w.library, drive: w.drive, tokens: w.tokens, platforms: w.platforms, links: w.links, bot: w.bot, base: () => 'https://bot.example', brand: w.brand, shell, actions: w.actions, activity: w.activity }));
  app.use(boardRouter({ auth, init: async () => {}, library: w.library, brand: w.brand, cfg: w.cfg, actions: w.actions, activity: w.activity, care: w.care, links: w.links, shell }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { w, get: (path) => fetch(base + path), close: () => server.close() };
}

test('11: error text is cleaned before Cloud Logging and the Sheet; a view-only link shows no accounts or errors', async () => {
  const t = await webApp();
  const { w } = t;
  try {
    await w.connect('Night Tales', ['youtube', 'tiktok']);
    w.platforms.tiktok.fail = 'upload refused for https://x.example/u?access_token=SECRETVALUE1234567';
    const door = await approved(w);
    const realErr = console.error;
    const printed = [];
    console.error = (...a) => printed.push(a.join(' '));
    const realPublish = w.publisher.publish.bind(w.publisher);
    // publish only throws before it has taken the video: nothing was sent, the status is left alone
    w.publisher.publish = async (id, o) => { if (id === door.id && !o.second) throw new Error('boom at https://x.example/f?access_token=SECRETVALUE1234567'); return realPublish(id, o); };
    try { await w.scheduler.tick(); } finally { console.error = realErr; }
    assert.doesNotMatch(printed.join('\n'), /SECRETVALUE/);
    assert.doesNotMatch(JSON.stringify(await w.log()), /SECRETVALUE/);
    assert.equal((await w.video('The door')).status, 'approved');
    w.publisher.publish = (id, o) => realPublish(id, { ...o, second: true });
    await w.scheduler.tick();
    assert.equal((await w.video('The door')).status, 'partial');
    // the signed view-only link
    const link = w.links.url(`/media/watch/${door.id}`, 60_000);
    const q = link.split('?')[1];
    const d = await (await t.get(`/api/board/preview/${door.id}?${q}`)).json();
    const text = JSON.stringify(d);
    assert.doesNotMatch(text, /youtube-acct|tiktok-acct/, 'no account names');
    assert.doesNotMatch(text, /refused|access_token|SECRETVALUE/, 'no error text');
    assert.deepEqual(d.uploads.map((u) => Object.keys(u).sort()), [['platform', 'state', 'status', 'url', 'video_id'], ['platform', 'state', 'status', 'url', 'video_id']], 'only the state word is added: no account, error or person');
    assert.equal(d.video.decided_by, '');
  } finally { t.close(); }
});

// ---- 12 --------------------------------------------------------------------------------
test('12: if LINE turns down the summary card, the review card still goes out', async () => {
  const w = await makeWorld();
  const real = w.client.pushMessage.bind(w.client);
  w.client.pushMessage = async (r) => { if (r.messages.length > 1) throw Object.assign(new Error('A message (messages[1]) in the request body is invalid'), { status: 400 }); return real(r); };
  w.setNow(at('08:00'));
  const out = await w.scheduler.tick();
  assert.equal(out.review.sent, true);
  assert.equal(out.review.summary, false);
  assert.equal(w.client.pushes.length, 1);
  assert.match(flat(w.client.pushes[0].messages), /The door/);
  const rows = await w.log();
  assert.ok(rows.some((r) => r.action === 'push_failed' && /sent again without the summary/.test(r.detail)));
  assert.ok(rows.some((r) => r.action === 'review_sent' && !/summary card went with it/.test(r.detail)));
});
