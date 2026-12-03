// Removing a channel from the system (and restoring it): safe and reversible.
// A removed channel (Channels.removed_at) is never planned, posted or connected; its rows
// stay as history; nothing is deleted on any platform or in Drive.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import express from 'express';
import { makeWorld, flat, tapData, TREE } from './helpers.js';
import { webRoutes } from '../src/routes.js';
import { boardRouter, makeShell } from '../src/board/routes.js';
import { healthKey } from '../src/health.js';
import { kindOf } from '../src/activity.js';
import { isFailure } from '../src/scheduler.js';
import { dataBlock } from '../src/ai/ask.js';
import { SecretManagerTokens } from '../src/tokens.js';
import { REMOVED_SKIP } from '../src/publisher.js';

const at = (bkk, day = '2026-12-01') => new Date(`${day}T${bkk}:00+07:00`);
const ALL = ['youtube', 'tiktok', 'instagram', 'facebook'];
const remove = (w, ch, confirm = ch.name, by = 'Jai') => w.actions.removeChannel(ch.id, { confirm }, by, 'web');
async function approvedDoor(w) {
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const door = await w.video('The door');
  await w.tap('Jai', await w.approveTap(door.id));
  assert.equal((await w.video('The door')).status, 'approved');
  return door;
}

/** The web app (connect flow and the board API) on a free port, signed in as Jai. */
async function webApp(w) {
  const shell = makeShell({ brand: w.brand, liffId: w.cfg.board.liffId });
  const auth = { login: async () => ({}), cookieHeader: () => 'x=1', member: async () => ({ uid: 'Ujai', name: 'Jai' }) };
  const notices = [];
  const app = express();
  app.use(webRoutes({ cfg: w.cfg, init: async () => {}, library: w.library, drive: w.drive, tokens: w.tokens, platforms: w.platforms, links: w.links, bot: w.bot, base: () => 'https://bot.example', brand: w.brand, shell, actions: w.actions, activity: w.activity }));
  app.use(boardRouter({ auth, init: async () => {}, library: w.library, brand: w.brand, cfg: w.cfg, actions: w.actions, activity: w.activity, care: w.care, links: w.links, line: w.line, ai: w.ai, members: w.members, shell, onNotice: (t) => notices.push(t) }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, notices, close: () => server.close(),
    get: (p) => fetch(base + p, { redirect: 'manual' }),
    post: (p, b) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b || {}) }),
    local: (url) => url.replace('https://bot.example', base),
  };
}

// ---- refusals ---------------------------------------------------------------------------
test('remove: refused unless the name is typed exactly; refused while a video uploads or with no column', async () => {
  const w = await makeWorld();
  const ch = await w.channel('Night Tales');
  const before = (await w.log()).length;
  for (const typed of ['', 'night tales', 'Night  Tales', 'Night Tale', 'Cat Facts', null]) {
    const r = await remove(w, ch, typed);
    assert.equal(r.ok, false, String(typed));
    assert.equal(r.status, 400);
    assert.match(r.text, /type the channel name exactly/);
  }
  assert.equal((await w.actions.removeChannel('nope', { confirm: 'x' }, 'Jai', 'web')).status, 404);
  // a video of this channel is uploading right now
  const door = await w.video('The door');
  await w.db.update('Videos', 'id', door.id, { status: 'uploading', updated: new Date().toISOString() });
  const up = await remove(w, ch);
  assert.equal(up.ok, false);
  assert.equal(up.text, 'A video of this channel is uploading right now. Try again when it is done.');
  await w.db.update('Videos', 'id', door.id, { status: 'queued' });
  // the Sheet has no removed_at column yet: never "done" with nothing saved
  const header = w.backend.tabs.Channels[0];
  const i = header.indexOf('removed_at');
  header[i] = '';
  const nocol = await remove(w, ch);
  assert.deepEqual([nocol.ok, nocol.status], [false, 409]);
  assert.match(nocol.text, /no "removed_at" column/);
  header[i] = 'removed_at';
  assert.equal((await w.channel('Night Tales')).isRemoved, false, 'nothing was removed');
  assert.equal((await w.log()).length, before, 'a refusal writes no row');
  // spaces around the name are fine
  const ok = await remove(w, ch, ' Night Tales ');
  assert.ok(ok.ok, ok.text);
  const again = await remove(w, ch);
  assert.deepEqual([again.ok, again.status], [false, 409], 'already removed');
  // the same letters typed in another Unicode form (a phone keyboard) count as the same name
  const cafe = await makeWorld({ tree: { 'Café': { 'Ep 1': { 'video.mp4': 10 } } } });
  const c = await cafe.channel('Café');
  assert.ok((await remove(cafe, c, 'Café')).ok);
});

// ---- what removing does ------------------------------------------------------------------
test('remove: one log row, sign-ins deleted in one write, account names and health cleared, planned videos back in the queue', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ALL);
  const door = await approvedDoor(w);
  const ch = await w.channel('Night Tales');
  const key = await w.video('The key');
  await w.db.update('Videos', 'id', key.id, { status: 'proposed', plan_date: '2026-12-02', plan_time: '13:00' });
  await w.db.kvSet(healthKey('youtube', ch.id), { state: 'broken', reason: 'x' });
  await w.db.kvSet(healthKey('tiktok', ch.id), { state: 'broken', reason: 'y' });
  const cat = await w.channel('Cat Facts');
  await w.tokens.set(`youtube:${cat.id}`, { refresh_token: 'cat' });
  const writes = w.tokens.writes;
  const rows = (await w.log()).length;
  w.setNow(at('09:00'));
  const r = await remove(w, ch);
  assert.ok(r.ok, r.text);
  assert.match(r.text, /Night Tales was removed/);
  const now = await w.channel('Night Tales');
  assert.equal(now.isRemoved, true);
  assert.equal(now.removed_by, 'Jai');
  assert.equal(now.removed_at, at('09:00').toISOString());
  assert.equal(now.isActive, false, 'planning paused');
  for (const p of ALL) {
    assert.equal(now[p], '', `${p} account name cleared`);
    assert.equal(await w.tokens.get(`${p}:${ch.id}`), null, `${p} sign-in deleted`);
  }
  assert.equal(w.tokens.writes - writes, 1, 'one write to the token store');
  assert.deepEqual(await w.tokens.get(`youtube:${cat.id}`), { refresh_token: 'cat' }, 'other channels keep theirs');
  assert.equal(await w.db.kvGet(healthKey('youtube', ch.id), null), null);
  assert.equal(await w.db.kvGet(healthKey('tiktok', ch.id), null), null);
  for (const id of [door.id, key.id]) {
    const v = await w.library.video(id);
    assert.deepEqual([v.status, v.plan_date, v.plan_time, v.approved_sig, v.note], ['queued', '', '', '', 'Channel removed']);
  }
  const log = (await w.log()).slice(rows);
  assert.equal(log.length, 1, 'exactly one row');
  assert.deepEqual([log[0].action, log[0].level, log[0].channel, log[0].who, log[0].chat], ['channel_removed', 'warning', 'Night Tales', 'Jai', 'web']);
  assert.match(log[0].detail, /^Jai removed the channel Night Tales from Helper \(on the web\)\. Its sign-ins were deleted .* and nothing more is planned or posted\./);
  assert.match(log[0].detail, /nothing was deleted on YouTube, TikTok, Instagram, Facebook or in Drive\. It can be restored from Help\./);
  assert.match(log[0].detail, /2 planned videos went back to the queue/);
  assert.equal(kindOf('channel_removed'), 'settings');
  assert.equal(kindOf('channel_restored'), 'settings');
  // the row stays: the Drive folder is not "new" again, and it still has its colour
  assert.equal(w.backend.tabs.Channels.length - 1, 2);
  assert.ok(now.color);
});

test('remove: the next 08:00 proposes nothing for it and sends no review push for it', async () => {
  const w = await makeWorld({ tree: { 'Night Tales': TREE['Night Tales'] } });
  await remove(w, await w.channel('Night Tales'));
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  assert.equal(w.client.pushes.length, 0, 'no card and no summary push');
  assert.ok((await w.library.videos()).every((v) => v.status === 'queued'));
  w.setNow(at('08:00', '2026-12-02'));
  await w.scheduler.tick();
  assert.equal(w.client.pushes.length, 0);
  // with another channel: the card is only about that one
  const x = await makeWorld();
  await remove(x, await x.channel('Night Tales'));
  x.setNow(at('08:00'));
  await x.scheduler.tick();
  assert.equal(x.client.pushes.length, 1);
  assert.doesNotMatch(flat(x.client.pushes), /Night Tales|The door/);
  assert.match(flat(x.client.pushes), /Cat Facts/);
  assert.ok((await x.library.videos()).filter((v) => v.channel === 'Night Tales').every((v) => v.status === 'queued'));
  assert.match((await x.log()).find((r) => r.action === 'review_sent').detail, /Cat Facts/);
  assert.doesNotMatch((await x.log()).find((r) => r.action === 'daily_summary').detail, /Night Tales/);
});

test('remove: nothing is posted for it (13:00, Post now, Retry, Post anyway, Approve), even an approval put back by hand', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approvedDoor(w);
  const ch = await w.channel('Night Tales');
  assert.ok((await remove(w, ch)).ok);
  // someone puts the approval back in the Sheet by hand: still nothing goes
  await w.db.update('Videos', 'id', door.id, { status: 'approved', plan_date: '2026-12-01', plan_time: '13:00' });
  w.setNow(at('13:00'));
  assert.deepEqual(await w.library.due(), []);
  const pushes = w.client.pushes.length;
  await w.scheduler.tick();
  assert.equal(w.platforms.youtube.uploads.length, 0);
  assert.equal(w.client.pushes.length, pushes, 'no report push');
  const said = 'This channel was removed: nothing is planned or posted for it. It can be restored on the web (Help).';
  const now = await w.actions.postNow(door.id, 'Jai', 'LINE');
  assert.deepEqual([now.ok, now.text], [false, said]);
  assert.deepEqual(await w.library.claim(door.id), { ok: false, why: 'removed', video: await w.library.video(door.id) });
  await w.db.update('Videos', 'id', door.id, { status: 'failed' });
  await w.library.recordUpload({ video_id: door.id, platform: 'youtube', status: 'failed', started: at('12:00').toISOString(), error: 'x' });
  assert.equal((await w.actions.retry(door.id, 'Jai', 'web')).text, said);
  assert.equal((await w.actions.retry(door.id, 'Jai', 'web', { again: true, checked: '', confirmed: true })).text, said);
  await w.library.recordUpload({ video_id: door.id, platform: 'youtube', status: 'held', error: 'same file' });
  assert.equal((await w.actions.allowDuplicate(door.id, 'youtube', 'Jai', 'web')).text, said);
  assert.equal((await w.video('The door')).dup_ok || '', '', '"Post anyway" saved nothing');
  const key = await w.video('The key');
  await w.db.update('Videos', 'id', key.id, { status: 'proposed', plan_date: '2026-12-01', plan_time: '13:00' });
  assert.equal((await w.actions.approve(key.id, 'Jai', 'web', { seen: 'x' })).text, said);
  assert.equal((await w.actions.undo(key.id, 'Jai', 'web')).ok, false);
  assert.equal((await w.actions.setTime(key.id, '2026-12-02', '10:00', 'Jai', 'web')).ok, false);
  // an old LINE card's buttons get the same plain reply
  assert.match(flat(await w.tap('Kiak', tapData('approve', { v: key.id, s: 'x' }))), /This channel was removed/);
  assert.match(flat(await w.tap('Kiak', tapData('now', { v: door.id }))), /This channel was removed/);
  assert.match(flat(await w.tap('Kiak', tapData('swap', { v: key.id }))), /This channel was removed/);
  assert.equal(w.platforms.youtube.uploads.length, 0);
});

test('remove: a run that claimed the video just before the removal sends nothing and makes no failure push', async () => {
  for (const when of ['after the claim', 'between platforms']) {
    const w = await makeWorld();
    await w.connect('Night Tales', ['youtube', 'tiktok']);
    const door = await approvedDoor(w);
    const ch = await w.channel('Night Tales');
    // the run read the channel before the removal landed; only fresh reads see it
    const real = w.library.channel.bind(w.library);
    const stale = await real(ch.id);
    let n = 0;
    w.library.channel = async (id, opts) => {
      if (id !== ch.id || opts?.fresh) return real(id, opts);
      n++;
      return when === 'after the claim' && n > 1 ? real(id, opts) : stale;
    };
    await w.db.update('Channels', 'id', ch.id, { removed_at: at('12:59').toISOString(), removed_by: 'Kiak', active: 'no' });
    const pushes = w.client.pushes.length;
    w.setNow(at('13:00'));
    const out = await w.scheduler.publishAndReport([door.id], 'schedule');
    assert.equal(out.uploaded, 0, when);
    assert.equal(w.platforms.youtube.uploads.length + w.platforms.tiktok.uploads.length, 0, when);
    assert.equal(w.client.pushes.length, pushes, `${when}: no push`);
    const v = await w.video('The door');
    assert.deepEqual([v.status, v.plan_date, v.note], ['queued', '', 'Channel removed'], when);
    if (when === 'after the claim') {
      // the publisher's own check right after the claim stopped it (one calm warn row)
      const warn = (await w.log()).filter((x) => x.action === 'upload' && /the channel Night Tales was removed\. Nothing was sent\./.test(x.detail));
      assert.equal(warn.length, 1, 'the after-claim check said so once');
      assert.match(warn[0].detail, /^Did not post /);
      assert.equal(warn[0].level, 'warning');
    }
    if (when === 'between platforms') {
      const ups = await w.library.uploads(door.id, { fresh: true });
      assert.deepEqual(ups.map((u) => [u.platform, u.status, u.error]), [['youtube', 'skipped', REMOVED_SKIP], ['tiktok', 'skipped', REMOVED_SKIP]]);
    }
  }
  // a run that had already sent to one platform: the rest is skipped calmly, never a "failure"
  assert.equal(isFailure({ video: { status: 'partial' }, channel: { platformList: ['youtube', 'tiktok'] }, results: [{ platform: 'youtube', status: 'posted' }, { platform: 'tiktok', status: 'skipped', error: REMOVED_SKIP }] }), false);
  assert.equal(isFailure({ video: { status: 'partial' }, channel: { platformList: ['youtube', 'tiktok'] }, results: [{ platform: 'youtube', status: 'posted' }, { platform: 'tiktok', status: 'failed', error: 'x' }] }), true);
});

test('remove: a Drive scan ignores its folder (no new videos, nothing missing, no new logo) and never adds it again', async () => {
  const w = await makeWorld();
  const ch = await w.channel('Night Tales');
  await remove(w, ch);
  const before = await w.library.videos();
  // a new episode, a changed post text, a logo, and an episode folder gone: none of it counts
  const nt = structuredClone(TREE['Night Tales']);
  nt['Season 1']['Episode 3'] = { 'video.mp4': 99, 'post.txt': 'Title: New one' };
  nt['Season 1']['Episode 2']['post.txt'] = 'Title: The key, changed';
  delete nt['Season 1']['Episode 10'];
  nt['logo.png'] = 'img';
  w.drive.set({ ...TREE, 'Night Tales': nt });
  const r = await w.library.sync();
  assert.deepEqual([r.channels, r.newChannels, r.added, r.missing], [1, [], 0, 0]);
  const after = await w.library.videos();
  assert.equal(after.length, before.length, 'no new video');
  assert.equal((await w.video('Episode 2')).title, 'The key', 'its text is left alone');
  assert.equal((await w.video('Episode 10')).status, 'queued', 'not marked missing');
  assert.equal((await w.channel('Night Tales')).logo || '', '', 'no new logo');
  assert.equal(w.backend.tabs.Channels.length - 1, 2, 'the folder is not added again as a new channel');
  assert.match((await w.actions.scan('Jai', 'web')).text, /1 channel, 0 new videos/);
  // restored: the folder counts again
  assert.ok((await w.actions.restoreChannel(ch.id, 'Jai', 'web')).ok);
  const back = await w.library.sync();
  assert.equal(back.added, 1);
  assert.equal(back.missing, 1, 'Episode 10 really is gone now');
  assert.equal((await w.video('Episode 2')).title, 'The key, changed');
});

test('remove: the problems list, summary, LINE cards and AI data leave it out', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  await w.library.updateChannel((await w.channel('Night Tales')).id, { practice: 'yes' });
  const door = await approvedDoor(w);
  // a draft left in the TikTok inbox and a failed try: both need a person while the channel is in use
  await w.db.update('Videos', 'id', door.id, { status: 'partial' });
  await w.library.recordUpload({ video_id: door.id, platform: 'tiktok', status: 'posted', privacy: 'draft', started: at('08:30').toISOString(), finished: at('08:31').toISOString() });
  await w.library.recordUpload({ video_id: door.id, platform: 'youtube', status: 'failed', error: 'x', started: at('08:30').toISOString(), finished: at('08:31').toISOString() });
  const ch = await w.channel('Night Tales');
  assert.ok((await w.care.attention()).some((a) => a.channelId === ch.id));
  assert.match(flat(await w.say('Jai', 'drafts')), /The door/);
  assert.ok((await remove(w, ch)).ok);
  assert.equal((await w.care.attention()).filter((a) => a.channelId === ch.id || /Night Tales/.test(a.text)).length, 0);
  const s = await w.care.summary();
  assert.deepEqual(s.channels.map((c) => c.name), ['Cat Facts']);
  for (const cmd of ['today', 'problems', 'drafts', 'queue', 'channels', 'connect', 'status']) {
    assert.doesNotMatch(flat(await w.say('Jai', cmd)), /Night Tales|The door/, cmd);
  }
  assert.match(flat(await w.say('Jai', 'channels')), /Cat Facts/);
  const data = await w.library.aiData();
  assert.deepEqual(data.channels.map((c) => c.name), ['Cat Facts']);
  assert.ok(data.videos.every((v) => v.channel === 'Cat Facts'));
  assert.ok(data.uploads.every((u) => u.video_id !== door.id));
  assert.doesNotMatch(dataBlock(data), /Night Tales|The door/);
  // the daily account check does not ask about it
  let asked = 0;
  for (const p of ALL) w.platforms[p].check = async () => { asked++; };
  await w.care.checkAccounts();
  assert.equal(asked, 0);
  // history bookkeeping still works on its old videos
  assert.ok((await w.actions.markPublic(door.id, 'tiktok', 'Best', 'web')).ok, 'It\'s public now');
  assert.ok((await w.actions.dismiss(door.id, 'Best', 'web')).ok, 'Stop reminding');
  await w.library.recordUpload({ video_id: door.id, platform: 'youtube', status: 'unconfirmed', started: at('09:00').toISOString() });
  assert.ok((await w.actions.confirmPosted(door.id, 'Best', 'web')).ok, 'It is there');
});

test('remove: its settings and accounts cannot be changed or connected (LINE, web, an old link, a sign-in in flight)', async () => {
  const w = await makeWorld();
  const t = await webApp(w);
  try {
    const ch = await w.channel('Night Tales');
    // a sign-in link made, and a sign-in started, BEFORE the removal
    const made = await (await t.post(`/api/board/channel/${ch.id}/connect`, { platform: 'youtube' })).json();
    const start = await fetch(t.local(made.url), { redirect: 'manual' });
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    // removed on the web (the name typed): the group hears about it with the next reply
    let r = await t.post(`/api/board/channel/${ch.id}/remove`, { confirm: 'night tales' });
    assert.equal(r.status, 400);
    r = await t.post(`/api/board/channel/${ch.id}/remove`, { confirm: 'Night Tales' });
    assert.equal(r.status, 200);
    assert.match((await r.json()).text, /Night Tales was removed/);
    assert.match(t.notices.at(-1), /Night Tales was removed.*\(Jai, on the web\)/);
    // the sign-in comes back after the removal: nothing is saved
    const page = await (await t.get(`/oauth/youtube?code=late&state=${encodeURIComponent(state)}`)).text();
    assert.match(page, /Not connected/);
    assert.equal(await w.tokens.get(`youtube:${ch.id}`), null);
    assert.equal((await w.channel('Night Tales')).youtube, '');
    assert.ok((await w.log()).some((x) => x.action === 'connect_failed' && /after the channel was removed/.test(x.detail)));
    // the old link and new links are refused
    assert.equal((await fetch(t.local(made.url), { redirect: 'manual' })).status, 409);
    assert.equal((await t.post(`/api/board/channel/${ch.id}/connect`, { platform: 'youtube' })).status, 409);
    const direct = await w.actions.connected(ch.id, 'tiktok', { token: { refresh_token: 'z' }, account: 'tt' }, 'Jai', 'web');
    assert.equal(direct.ok, false);
    assert.equal(await w.tokens.get(`tiktok:${ch.id}`), null);
    // settings
    const save = await t.post('/api/board/channel', { id: ch.id, time: '10:00' });
    assert.equal(save.status, 409);
    assert.match((await save.json()).error, /This channel was removed/);
    for (const res of [
      await w.actions.updateChannel(ch.id, { active: true }, 'Jai', 'web'),
      await w.actions.togglePlatform(ch.id, 'youtube', 'Jai', 'LINE'),
      await w.actions.setChannelTime(ch.id, '10:00', 'Jai', 'LINE'),
      await w.actions.toggleActive(ch.id, 'Jai', 'LINE'),
    ]) {
      assert.equal(res.ok, false);
      assert.match(res.text, /This channel was removed/);
    }
    assert.match(flat(await w.tap('Jai', tapData('plat', { c: ch.id, p: 'youtube' }))), /This channel was removed/);
    const now = await w.channel('Night Tales');
    assert.deepEqual([now.platformList, now.isActive, now.time], [[], false, '13:00']);
  } finally { t.close(); }
});

test('remove: the web leaves it out of the lists, lists it under "removed", and its old video page still works', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const door = await approvedDoor(w);
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  assert.equal((await w.video('The door')).status, 'posted');
  const ch = await w.channel('Night Tales');
  await w.library.updateChannel(ch.id, { practice: 'yes' });
  const t = await webApp(w);
  try {
    assert.ok((await remove(w, ch, 'Night Tales', 'Kiak')).ok);
    const s = await (await t.get('/api/board/state')).json();
    assert.deepEqual(s.channels.map((c) => c.name), ['Cat Facts']);
    assert.ok(s.videos.every((v) => v.channel_id !== ch.id));
    assert.ok(s.uploads.every((u) => u.video_id !== door.id));
    assert.ok(s.attention.every((a) => a.channelId !== ch.id));
    assert.equal(s.removed.length, 1);
    assert.deepEqual(Object.keys(s.removed[0]).sort(), ['color', 'id', 'logo', 'name', 'removed_at', 'removed_by']);
    assert.deepEqual([s.removed[0].id, s.removed[0].name, s.removed[0].removed_by], [ch.id, 'Night Tales', 'Kiak']);
    assert.equal(s.removed[0].removed_at, at('13:00').toISOString());
    // its old video: still there as history, marked removed
    const d = await (await t.get(`/api/board/video/${door.id}`)).json();
    assert.equal(d.video.status, 'posted');
    assert.equal(d.channel.removed, true);
    assert.equal(d.uploads[0].status, 'posted');
    const st = await (await t.get('/api/board/status')).json();
    assert.deepEqual(st.practice, [], 'the practice list leaves it out');
    // the activity log still finds it by name
    const act = await (await t.get('/api/board/activity?channel=Night%20Tales')).json();
    assert.ok(act.rows.some((x) => x.action === 'channel_removed'));
    // restore on the web
    const back = await t.post(`/api/board/channel/${ch.id}/restore`, {});
    assert.equal(back.status, 200);
    assert.equal((await t.post(`/api/board/channel/${ch.id}/restore`, {})).status, 409, 'not removed any more');
    const s2 = await (await t.get('/api/board/state')).json();
    assert.deepEqual(s2.removed, []);
    assert.ok(s2.channels.some((c) => c.id === ch.id));
  } finally { t.close(); }
});

// ---- restore ------------------------------------------------------------------------------
test('restore: one log row; back in the lists, paused and not connected; reconnect and start planning works as before', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const ch = await w.channel('Night Tales');
  await remove(w, ch);
  assert.equal((await w.actions.restoreChannel('nope', 'Jai', 'web')).status, 404);
  assert.equal((await w.actions.restoreChannel((await w.channel('Cat Facts')).id, 'Jai', 'web')).status, 409);
  const rows = (await w.log()).length;
  const r = await w.actions.restoreChannel(ch.id, 'Best', 'web');
  assert.ok(r.ok, r.text);
  assert.match(r.text, /Night Tales is back\. It is paused and has no accounts connected/);
  const log = (await w.log()).slice(rows);
  assert.equal(log.length, 1);
  assert.deepEqual([log[0].action, log[0].level, log[0].who, log[0].channel], ['channel_restored', 'info', 'Best', 'Night Tales']);
  assert.match(log[0].detail, /Best restored the channel Night Tales \(on the web\)\. It is back in the lists, but paused/);
  const now = await w.channel('Night Tales');
  assert.deepEqual([now.isRemoved, now.isActive, now.removed_at, now.removed_by, now.youtube], [false, false, '', '', '']);
  assert.equal(await w.tokens.get(`youtube:${ch.id}`), null);
  assert.ok((await w.library.liveChannels()).some((c) => c.id === ch.id));
  assert.match(flat(await w.say('Jai', 'channels')), /Night Tales/);
  // paused: the morning plans nothing for it
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  assert.equal((await w.video('The door')).status, 'queued');
  // connect again and start planning: the next morning proposes, the OK posts
  await w.connect('Night Tales', ['youtube']);
  assert.ok((await w.actions.toggleActive(ch.id, 'Jai', 'LINE')).ok);
  w.setNow(at('08:00', '2026-12-02'));
  await w.scheduler.tick();
  const door = await w.video('The door');
  assert.equal(door.status, 'proposed');
  await w.tap('Jai', await w.approveTap(door.id));
  w.setNow(at('13:00', '2026-12-02'));
  await w.scheduler.tick();
  assert.equal(w.platforms.youtube.uploads.length, 1);
  assert.equal((await w.video('The door')).status, 'posted');
});

// ---- token store, page ----------------------------------------------------------------------
test('Secret Manager tokens: delMany deletes several sign-ins in ONE new version, none when nothing is there', async () => {
  const t = new SecretManagerTokens({ project: 'p', secret: 'dekbiz-bot-tokens' });
  const versions = [];
  t.api = { projects: { secrets: {
    addVersion: async ({ requestBody }) => { versions.push(requestBody.payload.data); return { data: { name: `v${versions.length}` } }; },
    versions: {
      access: async () => { if (!versions.length) throw Object.assign(new Error('nf'), { code: 404 }); return { data: { payload: { data: versions.at(-1) } } }; },
      list: async () => ({ data: { versions: [] } }),
      destroy: async () => {},
    },
  } } };
  await t.set('youtube:c1', { refresh_token: 'a' });
  await t.set('tiktok:c1', { refresh_token: 'b' });
  await t.set('youtube:c2', { refresh_token: 'c' });
  assert.equal(versions.length, 3);
  assert.equal(await t.delMany(['youtube:c1', 'tiktok:c1', 'instagram:c1', 'facebook:c1']), 2);
  assert.equal(versions.length, 4, 'one new version');
  assert.deepEqual(JSON.parse(Buffer.from(versions.at(-1), 'base64')), { 'youtube:c2': { refresh_token: 'c' } });
  assert.equal(await t.delMany(['youtube:c1', 'tiktok:c1']), 0);
  assert.equal(versions.length, 4, 'nothing to delete: nothing written');
});

test('web page: the danger zone, the type-the-name dialog, "Removed channels" with Restore, and the removed-channel page', () => {
  const html = readFileSync(new URL('../board/index.html', import.meta.url), 'utf8');
  for (const s of ['Remove this channel', 'Danger zone', 'Remove channel…', 'Type the channel name to confirm', 'data-act="remove"',
    'nothing is deleted on YouTube, TikTok, Instagram, Facebook or in Drive', 'It can be restored from Help', 'Its Drive folder is ignored',
    'Removed channels', 'data-act="restore"', 'Tap again: restore', 'This channel was removed', 'This channel was removed: nothing is posted.',
    'channel/${encodeURIComponent(c.id)}/remove', 'channel/${encodeURIComponent(el.dataset.id)}/restore', "concat(S?.removed || [])"]) {
    assert.ok(html.includes(s), s);
  }
  // OK stays off until the name matches exactly
  assert.match(html, /ok\.disabled = box\.value\.trim\(\)\.normalize\('NFC'\) !== want/);
});

// ---- races with a removal ---------------------------------------------------------------------
test('remove: a sign-in that finishes at the same moment as the removal leaves no token and no account name', async () => {
  const w = await makeWorld();
  const ch = await w.channel('Night Tales');
  // the removal lands right after the account name is written
  const real = w.library.updateChannel.bind(w.library);
  w.library.updateChannel = async (id, patch, ...rest) => {
    const r = await real(id, patch, ...rest);
    if (patch.youtube === 'yt-acct') await w.db.update('Channels', 'id', id, { removed_at: at('12:00').toISOString(), removed_by: 'Kiak' });
    return r;
  };
  const r = await w.actions.connected(ch.id, 'youtube', { token: { refresh_token: 'z' }, account: 'yt-acct' }, 'Jai', 'web');
  assert.equal(r.ok, false);
  assert.equal(r.why, 'removed');
  assert.equal(await w.tokens.get(`youtube:${ch.id}`), null, 'the token is deleted again');
  const now = (await w.library.channels({ fresh: true })).find((c) => c.id === ch.id);
  assert.equal(now.youtube, '', 'the account name is cleared again');
  const log = await w.log();
  assert.ok(log.some((x) => x.action === 'connect_failed'));
  assert.equal(log.some((x) => x.action === 'connect'), false, 'never logged as connected');
});

test('remove: a token a platform refreshes after the removal is not saved back (Sheet down: saved, so a sign-in is never lost)', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const ch = await w.channel('Night Tales');
  const key = `youtube:${ch.id}`;
  assert.equal(await w.library.keepToken(w.tokens, ch.id, key, { refresh_token: 'new' }), true);
  assert.equal((await w.tokens.get(key)).refresh_token, 'new');
  await remove(w, ch);
  assert.equal(await w.library.keepToken(w.tokens, ch.id, key, { refresh_token: 'late' }), false);
  assert.equal(await w.tokens.get(key), null);
  const live = (await w.channel('Cat Facts')).id;
  const down = Object.create(w.library);
  down.channels = async () => { throw new Error('the Sheet did not answer'); };
  assert.equal(await down.keepToken(w.tokens, live, `youtube:${live}`, { refresh_token: 'kept' }), true);
  assert.equal((await w.tokens.get(`youtube:${live}`)).refresh_token, 'kept');
});

test('restore: account names, sign-ins and sign-in health that came back while removed are cleared; a failed delete is said', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube']);
  const ch = await w.channel('Night Tales');
  await remove(w, ch);
  // something wrote back while it was removed (an old copy of the Sheet, a hand edit, a late save)
  await w.db.update('Channels', 'id', ch.id, { youtube: 'old-acct' });
  await w.tokens.set(`youtube:${ch.id}`, { refresh_token: 'late' });
  await w.db.kvSet(healthKey('youtube', ch.id), { state: 'broken', at: at('10:00').toISOString() });
  const r = await w.actions.restoreChannel(ch.id, 'Jai', 'web');
  assert.ok(r.ok, r.text);
  assert.doesNotMatch(r.text, /could not be deleted/);
  const now = (await w.library.channels({ fresh: true })).find((c) => c.id === ch.id);
  assert.equal(now.youtube, '');
  assert.equal(await w.tokens.get(`youtube:${ch.id}`), null);
  assert.equal(await w.db.kvGet(healthKey('youtube', ch.id)), null);
  // the token store says no: the channel still comes back, and the answer and the log say so
  await remove(w, await w.channel('Night Tales'));
  w.tokens.delMany = async () => { throw new Error('permission denied'); };
  const r2 = await w.actions.restoreChannel(ch.id, 'Jai', 'web');
  assert.ok(r2.ok);
  assert.match(r2.text, /Old saved sign-ins could not be deleted just now/);
  assert.match((await w.log()).filter((x) => x.action === 'channel_restored').at(-1).detail, /could not be deleted just now/);
});
