// Auto-post: at a channel's post time the bot approves the day's video itself and it goes
// out like any approved video; the folders take turns (or shuffle, or one after the other);
// people can decide a day by hand (the Plan tab). Played out with the fakes, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, flat, postbacks, tapData } from './helpers.js';
import { checkMessage } from '../scripts/flex-check.mjs';
import { folderKey } from '../src/plan.js';
import { resetNote } from '../src/library.js';

const at = (hhmm, day = '2026-12-01') => new Date(`${day}T${hhmm}:00+07:00`);
const ep = (title) => ({ 'video.mp4': 1000 + title.length, 'post.txt': `Title: ${title}\nCaption: About ${title}.\nHashtags: #story\nAI: yes` });
/** One channel with three content folders, as in Jai's Drive. */
const THREE = {
  DekBiz: {
    'Story A': { 'Ep 1': ep('A1'), 'Ep 2': ep('A2'), 'Ep 3': ep('A3') },
    'Story B': { 'Ep 1': ep('B1'), 'Ep 2': ep('B2') },
    'Story C': { 'Ep 1': ep('C1'), 'Ep 2': ep('C2') },
  },
};
/** Auto-post on, post time 08:00, the channel connected to YouTube. Clock: Tue 1 Dec 2026 07:30. */
async function world({ tree = THREE, env = {}, connect = ['youtube'], ...rest } = {}) {
  const w = await makeWorld({ tree, ...rest, env: { AUTO_POST: 'on', POST_TIME: '08:00', ...env } });
  for (const ch of await w.library.liveChannels()) if (connect) await w.connect(ch.name, connect);
  return w;
}
const titles = async (w, status) => (await w.library.videos()).filter((v) => v.status === status).map((v) => v.title).sort();
const sentTitles = async (w) => {
  const byId = new Map((await w.library.videos()).map((v) => [v.id, v.title]));
  return w.platforms.youtube.uploads.map((u) => byId.get(u.video));
};
const actions = async (w, action) => (await w.log()).filter((r) => r.action === action);
/** Run the hourly check at each of these times of one day. */
async function day(w, d, times = ['08:00']) {
  for (const t of times) { w.setNow(at(t, d)); await w.scheduler.tick(); }
}

// ---- the heart of it --------------------------------------------------------------------
test('at the post time the next video goes out with no approval, and one push reports it', async () => {
  const w = await world();
  w.setNow(at('08:00'));
  const out = await w.scheduler.tick();
  const a1 = await w.video('A1');
  assert.equal(a1.status, 'posted');
  assert.equal(a1.decided_by, 'auto-post');
  assert.ok(a1.approved_sig, 'the bot approved one version, like a person does');
  assert.deepEqual(await sentTitles(w), ['A1']);
  assert.deepEqual(out.auto.approved, [a1.id]);
  assert.equal(w.client.pushes.length, 1, 'one push for the whole morning');
  const msgs = w.client.pushes[0].messages;
  assert.match(msgs[0].altText, /upload|posted|report/i);
  assert.match(flat(msgs), /Next up/);
  assert.match(flat(msgs), /B1/, 'tomorrow: the next folder');
  for (const m of msgs) assert.deepEqual(checkMessage(m), []);
  const rows = await actions(w, 'auto_post');
  assert.equal(rows.length, 1);
  assert.match(rows[0].detail, /Auto-post chose "A1" for DekBiz today/);
  assert.match(rows[0].detail, /folders take turns: folder "Story A"/i);
  // nobody was asked to approve anything
  assert.equal((await actions(w, 'review_sent')).length, 0);
  assert.equal(await titles(w, 'proposed').then((l) => l.length), 0);
});

test('nothing goes out before the post time, and only once a day', async () => {
  const w = await world();
  await day(w, '2026-12-01', ['07:00']);
  assert.deepEqual(await sentTitles(w), []);
  assert.equal(w.client.pushes.length, 0);
  await day(w, '2026-12-01', ['08:00', '09:00', '10:00', '11:00', '13:00', '23:00']);
  assert.deepEqual(await sentTitles(w), ['A1'], 'one video a day');
  assert.equal(w.client.pushes.length, 1);
});

test('the folders take turns day after day, then go round again', async () => {
  const w = await world();
  for (let i = 1; i <= 7; i++) await day(w, `2026-12-0${i}`);
  assert.deepEqual(await sentTitles(w), ['A1', 'B1', 'C1', 'A2', 'B2', 'C2', 'A3']);
  await day(w, '2026-12-08');
  assert.deepEqual((await sentTitles(w)).length, 7, 'nothing left: nothing sent');
});

test('"one folder after the other" finishes a folder before the next', async () => {
  const w = await world();
  const ch = await w.channel('DekBiz');
  const r = await w.actions.updateChannel(ch.id, { folderOrder: 'order' }, 'Jai', 'web');
  assert.equal(r.ok, true);
  for (let i = 1; i <= 4; i++) await day(w, `2026-12-0${i}`);
  assert.deepEqual(await sentTitles(w), ['A1', 'A2', 'A3', 'B1']);
});

test('"shuffle" never posts the same folder two days running while others have videos', async () => {
  const w = await world();
  const ch = await w.channel('DekBiz');
  await w.actions.updateChannel(ch.id, { folderOrder: 'shuffle' }, 'Jai', 'web');
  for (let i = 1; i <= 5; i++) await day(w, `2026-12-0${i}`);
  const sent = await sentTitles(w);
  assert.equal(sent.length, 5);
  for (let i = 1; i < sent.length; i++) assert.notEqual(sent[i][0], sent[i - 1][0], `${sent.join(' ')}: the same folder twice in a row`);
});

// ---- when it must NOT post --------------------------------------------------------------
test('a paused channel, a channel on hold and a removed channel post nothing', async () => {
  for (const patch of [{ active: false }, { hold: true }]) {
    const w = await world();
    const ch = await w.channel('DekBiz');
    await w.actions.updateChannel(ch.id, patch, 'Jai', 'web');
    await day(w, '2026-12-01', ['08:00', '09:00']);
    assert.deepEqual(await sentTitles(w), [], JSON.stringify(patch));
    assert.equal((await titles(w, 'queued')).length, 7, 'everything still waits in the queue');
    assert.equal((await actions(w, 'auto_post')).length, 0);
  }
  const w = await world();
  const ch = await w.channel('DekBiz');
  assert.equal((await w.actions.removeChannel(ch.id, { confirm: 'DekBiz' }, 'Jai', 'web')).ok, true);
  await day(w, '2026-12-01', ['08:00']);
  assert.deepEqual(await sentTitles(w), []);
});

test('a channel with no connected account keeps its videos in the queue (no failed video a day)', async () => {
  const w = await world({ connect: null });
  await day(w, '2026-12-01', ['08:00']);
  assert.equal((await titles(w, 'queued')).length, 7);
  assert.equal((await titles(w, 'failed')).length, 0);
  assert.equal((await actions(w, 'auto_post')).length, 0);
  // the one push of that morning is the summary saying that an account must be connected, not a report
  assert.doesNotMatch(flat(w.client.pushes), /Next up/);
});

test('auto-post switched off for a channel: its video waits for an approval as before', async () => {
  const w = await world();
  const ch = await w.channel('DekBiz');
  const r = await w.actions.updateChannel(ch.id, { auto: false }, 'Jai', 'web');
  assert.equal(r.ok, true);
  assert.equal((await w.channel('DekBiz')).isAuto, false);
  await day(w, '2026-12-01', ['08:00']);
  assert.deepEqual(await sentTitles(w), [], 'nothing without an approval');
  assert.deepEqual(await titles(w, 'proposed'), ['A1']);
  assert.equal(w.client.pushes.length, 1, 'the morning review card');
  assert.match(flat(w.client.pushes[0].messages), /Approve/);
});

test('a folder waits at an episode with no post text (never skipped over); the other folders go on; a day with nothing posted is said out loud', async () => {
  const tree = { DekBiz: { 'Story A': { 'Ep 1': { 'video.mp4': 900 }, 'Ep 2': ep('A2') }, 'Story B': { 'Ep 1': ep('B1') } } };
  const w = await world({ tree });
  await day(w, '2026-12-01', ['08:00']);
  assert.deepEqual(await sentTitles(w), ['B1'], 'Story A waits at Ep 1; Story B goes on');
  await day(w, '2026-12-02', ['08:00', '09:00', '10:00']);
  assert.deepEqual(await sentTitles(w), ['B1'], 'A2 is not posted before A1');
  assert.equal((await actions(w, 'auto_post')).length, 1);
  const pushes = w.client.pushes.length;
  // after the window (08:00 + 2 hours): one log row, and an item in the list that may cause a push
  await day(w, '2026-12-02', ['11:00', '12:00']);
  const rows = await actions(w, 'auto_post');
  assert.equal(rows.length, 2, 'said once, not at every check');
  assert.match(rows[1].detail, /Nothing was posted for DekBiz today: "Ep 1" has no post text in Drive/);
  assert.equal(rows[1].level, 'warning');
  assert.equal(w.client.pushes.length, pushes, 'no push at that moment');
  const att = await w.care.attention();
  const missed = att.find((x) => x.kind === 'missed');
  assert.ok(missed && !missed.quiet, 'it may cause the summary push');
  assert.match(missed.text, /DekBiz posted nothing today/);
  assert.ok(att.some((x) => x.kind === 'notready' && x.quiet && /Story A/.test(x.text)));
  // the next morning the summary goes out because of it (one push), although nothing was uploaded
  await day(w, '2026-12-03', ['08:00']);
  assert.equal(w.client.pushes.length, pushes + 1);
  assert.match(flat(w.client.pushes.at(-1).messages), /DekBiz posted nothing yesterday/);
  // a person can still pick the later episode for a day by hand
  const ch = await w.channel('DekBiz');
  const r = await w.actions.pin(ch.id, '2026-12-04', { kind: 'video', video: (await w.video('A2')).id }, 'Jai', 'web');
  assert.equal(r.ok, true, r.text);
  await day(w, '2026-12-04');
  assert.deepEqual(await sentTitles(w), ['B1', 'A2']);
});

test('a text file with nothing in it does not count as a post text', async () => {
  const tree = { DekBiz: { 'Story A': { 'Ep 1': { 'video.mp4': 900, 'post.txt': '' }, 'Ep 2': { 'video.mp4': 901, 'post.txt': 'Title: Only a title' } } } };
  const w = await world({ tree });
  await day(w, '2026-12-01');
  assert.deepEqual(await sentTitles(w), [], 'the folder waits at Ep 1');
  const ch = await w.channel('DekBiz');
  const vids = (await w.library.videos()).filter((v) => v.channel_id === ch.id);
  assert.deepEqual(vids.map((v) => w.library.pickable(v, ch)), [false, true]);
});

test('an episode put into Drive a second time (same folder and name as one already sent) waits for a person', async () => {
  const w = await world({ tree: { DekBiz: { 'Story A': { 'Ep 1': ep('A1'), 'Ep 2': ep('A2') } } } });
  await day(w, '2026-12-01');
  assert.deepEqual(await sentTitles(w), ['A1']);
  // the folder was deleted and uploaded again: a new Drive folder, a new file
  const again = { ...ep('A1'), 'video.mp4': 7777 };
  w.drive.set({ DekBiz: { 'Story A': { 'Ep 2': ep('A2') }, 'Story  A': {} } });
  await w.library.sync();
  w.drive.set({ DekBiz: { 'Story A': { 'Ep 1 ': again, 'Ep 2': ep('A2') } } });
  await w.library.sync();
  const copies = (await w.library.videos()).filter((v) => v.title === 'A1');
  if (copies.length === 2 && copies[1].episode === copies[0].episode) {
    await day(w, '2026-12-02');
    assert.deepEqual(await sentTitles(w), ['A1'], 'neither the copy nor the episode behind it is posted by itself');
    assert.ok((await w.care.attention()).some((x) => x.kind === 'notready' && /second copy/.test(x.text)));
  }
  // the rule itself, whatever the scan makes of the folder names
  const ch = await w.channel('DekBiz');
  const sent = { id: 'x1', status: 'posted', series: 'Story A', episode: 'Ep 9', text_file_id: 't', caption: 'c' };
  const copy = { id: 'x2', status: 'queued', series: 'Story A', episode: 'Ep 9', text_file_id: 't', caption: 'c' };
  assert.equal(w.library.notReady(copy, [sent, copy]), 'copy');
  assert.equal(w.library.notReady(copy, [copy]), '');
  assert.deepEqual(w.library.autoOrder({ ...ch, isAuto: true }, [sent, copy]).inOrder, []);
});

test('a video found in Drive minutes ago waits one hourly check (still being copied)', async () => {
  const w = await world({ tree: { DekBiz: {} } });
  w.drive.set({ DekBiz: { 'Story A': { 'Ep 1': ep('A1') } } });
  await day(w, '2026-12-01', ['08:00']);
  assert.deepEqual(await sentTitles(w), [], 'found at 08:00: not sent in the same check');
  await day(w, '2026-12-01', ['09:00']);
  assert.deepEqual(await sentTitles(w), ['A1']);
});

test('more than two hours after the post time nothing is posted that day (default AUTO_LATE_HOURS)', async () => {
  const w = await world();
  await day(w, '2026-12-01', ['11:00', '12:00', '20:00']);
  assert.deepEqual(await sentTitles(w), []);
  await day(w, '2026-12-02', ['08:00']);
  assert.deepEqual(await sentTitles(w), ['A1'], 'the next morning it carries on');
});

test('a check that was missed at the post time is made up at the next one', async () => {
  const w = await world();
  await day(w, '2026-12-01', ['09:00']);
  assert.deepEqual(await sentTitles(w), ['A1']);
});

// ---- deciding a day by hand ------------------------------------------------------------
test('a video picked for a day is posted that day, then the turns carry on', async () => {
  const w = await world();
  const ch = await w.channel('DekBiz');
  const c2 = await w.video('C2');
  const r = await w.actions.pin(ch.id, '2026-12-02', { kind: 'video', video: c2.id }, 'Jai', 'LINE');
  assert.equal(r.ok, true, r.text);
  for (let i = 1; i <= 4; i++) await day(w, `2026-12-0${i}`);
  assert.deepEqual(await sentTitles(w), ['A1', 'C2', 'A2', 'B1']);
  const rows = await actions(w, 'auto_post');
  assert.match(rows[1].detail, /picked for today by Jai/);
  assert.equal((await w.library.pins({ fresh: true })).length, 0, 'a decision for a day that passed is not read any more');
});

test('a folder picked for a day posts that folder\'s next video', async () => {
  const w = await world();
  const ch = await w.channel('DekBiz');
  const r = await w.actions.pin(ch.id, '2026-12-01', { kind: 'folder', folder: 'Story C' }, 'Kiak', 'web');
  assert.equal(r.ok, true, r.text);
  await day(w, '2026-12-01');
  assert.deepEqual(await sentTitles(w), ['C1']);
  assert.match((await actions(w, 'auto_post'))[0].detail, /the next one of the folder "Story C", which Kiak picked for today/);
});

test('a skipped day posts nothing and costs no push; the next day carries on', async () => {
  const w = await world();
  const ch = await w.channel('DekBiz');
  const r = await w.actions.pin(ch.id, '2026-12-01', { kind: 'skip' }, 'Best', 'LINE');
  assert.equal(r.ok, true, r.text);
  await day(w, '2026-12-01', ['08:00', '09:00', '10:00']);
  assert.deepEqual(await sentTitles(w), []);
  assert.equal(w.client.pushes.length, 0);
  await day(w, '2026-12-02');
  assert.deepEqual(await sentTitles(w), ['A1']);
});

test('"back to automatic" removes the decision', async () => {
  const w = await world();
  const ch = await w.channel('DekBiz');
  await w.actions.pin(ch.id, '2026-12-01', { kind: 'skip' }, 'Best', 'LINE');
  const r = await w.actions.unpin(ch.id, '2026-12-01', 'Best', 'LINE');
  assert.equal(r.ok, true, r.text);
  await day(w, '2026-12-01');
  assert.deepEqual(await sentTitles(w), ['A1']);
});

test('a pick that cannot be used any more falls back to the folder order, and the log says so', async () => {
  const w = await world();
  const ch = await w.channel('DekBiz');
  const b1 = await w.video('B1');
  await w.actions.pin(ch.id, '2026-12-01', { kind: 'video', video: b1.id }, 'Jai', 'LINE');
  await w.library.reject(b1.id, 'Kiak');
  await day(w, '2026-12-01');
  assert.deepEqual(await sentTitles(w), ['A1']);
  assert.match((await actions(w, 'auto_post'))[0].detail, /What Jai had picked for today could not be used/);
});

test('pins are refused for a past day, a day too far ahead, another channel\'s video and a posted video', async () => {
  const w = await world({ tree: { ...THREE, Other: { 'Ep 1': ep('O1') } } });
  const ch = await w.channel('DekBiz');
  const o1 = await w.video('O1');
  const a1 = await w.video('A1');
  const no = async (date, what) => { const r = await w.actions.pin(ch.id, date, what, 'Jai', 'LINE'); assert.equal(r.ok, false, `${date} ${JSON.stringify(what)}`); assert.ok(r.text); };
  await no('2026-11-30', { kind: 'skip' });
  await no('2027-12-01', { kind: 'skip' });
  await no('2026-12-02', { kind: 'video', video: o1.id });
  await no('2026-12-02', { kind: 'folder', folder: 'No such folder' });
  await no('2026-12-02', { kind: 'nonsense' });
  await day(w, '2026-12-01');
  await no('2026-12-02', { kind: 'video', video: a1.id }); // already posted
  await no('2026-12-01', { kind: 'skip' }); // today is done
  assert.equal((await w.library.pins({ fresh: true })).length, 0);
});

// ---- LINE: the plan, a day, picking -------------------------------------------------------
test('"plan" shows the next days and a tap on a day opens it with its buttons', async () => {
  const w = await world();
  const ch = await w.channel('DekBiz');
  const plan = await w.say('Jai', 'plan');
  for (const m of plan) assert.deepEqual(checkMessage(m), []);
  assert.match(flat(plan), /A1/);
  assert.match(flat(plan), /B1/);
  const dayTap = postbacks(plan).find((d) => d.includes('a=day') && d.includes('2026-12-02'));
  assert.ok(dayTap, 'each day can be opened');
  const card = await w.tap('Jai', dayTap);
  for (const m of card) assert.deepEqual(checkMessage(m), []);
  assert.match(flat(card), /B1/);
  const acts = postbacks(card).map((d) => new URLSearchParams(d).get('a'));
  assert.ok(acts.includes('choose') && acts.includes('skip'), acts.join(','));
  // choose: the folders and videos that can be picked
  const choose = await w.tap('Jai', tapData('choose', { c: ch.id, d: '2026-12-02' }));
  for (const m of choose) assert.deepEqual(checkMessage(m), []);
  const pinf = postbacks(choose).find((d) => d.includes('a=pinf') && d.includes(folderKey('Story C')));
  assert.ok(pinf, 'a button per folder');
  const done = await w.tap('Jai', pinf);
  assert.match(flat(done), /Story C/);
  assert.equal((await w.library.pins({ fresh: true }))[0].kind, 'folder');
  assert.equal(w.client.pushes.length, 0, 'replies only');
  await day(w, '2026-12-01');
  await day(w, '2026-12-02');
  assert.deepEqual(await sentTitles(w), ['A1', 'C1']);
});

test('"post <folder>" picks that folder for the next post; an unclear name asks, never guesses', async () => {
  const w = await world();
  const ok = await w.say('Jai', 'post story c');
  assert.match(flat(ok), /Story C/);
  const pins = await w.library.pins({ fresh: true });
  assert.equal(pins.length, 1);
  assert.equal(pins[0].date, '2026-12-01', 'today is still open at 07:30');
  assert.equal(pins[0].folder, 'Story C');
  const ask = await w.say('Jai', 'post story');
  assert.match(flat(ask), /More than one folder fits/);
  assert.equal(postbacks(ask).filter((d) => d.includes('a=pinf')).length, 3);
  const none = await w.say('Jai', 'post zebra');
  assert.match(flat(none), /No folder is called/);
  assert.equal((await w.library.pins({ fresh: true })).length, 1, 'nothing guessed');
  await day(w, '2026-12-01');
  assert.deepEqual(await sentTitles(w), ['C1']);
});

test('the date picker on the plan card opens any day', async () => {
  const w = await world();
  const ch = await w.channel('DekBiz');
  const card = await w.tap('Jai', tapData('day', { c: ch.id }), { date: '2026-12-20' });
  for (const m of card) assert.deepEqual(checkMessage(m), []);
  assert.match(flat(card), /20 Dec/);
  const past = await w.tap('Jai', tapData('day', { c: ch.id }), { date: '2026-11-01' });
  assert.match(flat(past), /passed/);
});

// ---- the morning with both kinds of channel ---------------------------------------------
test('a channel that needs approval and an auto-post channel on the same morning: one card for the first, no card for the second', async () => {
  const w = await world({ tree: { ...THREE, Manual: { 'Ep 1': ep('M1') } }, connect: ['youtube'] });
  const manual = await w.channel('Manual');
  await w.actions.updateChannel(manual.id, { auto: false }, 'Jai', 'web');
  await day(w, '2026-12-01');
  assert.deepEqual(await sentTitles(w), ['A1']);
  assert.deepEqual(await titles(w, 'proposed'), ['M1']);
  assert.equal(w.client.pushes.length, 2, 'the review card, then the upload report');
  const review = flat(w.client.pushes[0].messages);
  assert.match(review, /M1/);
  assert.doesNotMatch(review, /A1/, 'the auto-post channel is not on the review card');
});

test('the daily summary rides in the report push of the morning (one push, not two)', async () => {
  const w = await world();
  await day(w, '2026-12-01');
  assert.equal(w.client.pushes.length, 1);
  const alts = w.client.pushes[0].messages.map((m) => m.altText);
  assert.ok(alts.some((a) => /summary/i.test(a)), alts.join(' | '));
  assert.equal((await w.line.budget()).ours, 3, 'three people in the group: one push = 3 of the month\'s 300');
});

test('when LINE refuses the report with its riders, the report goes again on its own', async () => {
  const w = await world();
  let n = 0;
  const real = w.client.pushMessage.bind(w.client);
  w.client.pushMessage = async (r) => {
    n++;
    if (r.messages.length > 1) throw Object.assign(new Error('Bad Request'), { status: 400, statusCode: 400, body: '{"message":"A message (messages[1]) in the request body is invalid"}' });
    return real(r);
  };
  await day(w, '2026-12-01');
  assert.equal(n, 2);
  assert.equal(w.client.pushes.length, 1);
  assert.equal(w.client.pushes[0].messages.length, 1, 'the report card alone');
  assert.equal((await w.video('A1')).status, 'posted');
  assert.match((await actions(w, 'push_failed'))[0].detail, /sent again on its own/);
});

// ---- safety: the unchanged pipeline still decides ------------------------------------------
test('practice mode: auto-post does nothing (it would use up the queue without sending anything)', async () => {
  const w = await world();
  const ch = await w.channel('DekBiz');
  await w.actions.updateChannel(ch.id, { practice: true }, 'Jai', 'web');
  await day(w, '2026-12-01', ['08:00', '09:00', '11:00']);
  assert.deepEqual(await sentTitles(w), []);
  assert.equal((await titles(w, 'queued')).length, 7, 'nothing was marked as posted');
  assert.equal((await actions(w, 'auto_post')).length, 0);
});

test('a failed upload is not sent again by itself and the next day posts the next video', async () => {
  const w = await world();
  w.platforms.youtube.fail = 'quota exceeded';
  await day(w, '2026-12-01', ['08:00', '09:00', '10:00']);
  const a1 = await w.video('A1');
  assert.equal(a1.status, 'failed');
  assert.equal((await actions(w, 'auto_post')).length, 1, 'chosen once');
  w.platforms.youtube.fail = null;
  await day(w, '2026-12-02');
  assert.deepEqual(await sentTitles(w), ['B1'], 'the failed one waits for a person (Retry)');
});

test('the same file in two folders is held, not posted twice', async () => {
  const w = await world();
  w.drive.md5[w.drive.idOf('DekBiz', 'Story B', 'Ep 1', 'video.mp4')] = 'same';
  w.drive.md5[w.drive.idOf('DekBiz', 'Story A', 'Ep 1', 'video.mp4')] = 'same';
  await day(w, '2026-12-01');
  await day(w, '2026-12-02');
  assert.deepEqual(await sentTitles(w), ['A1'], 'B1 is the same file: held for a person');
});

test('two a day (PER_CHANNEL_PER_DAY=2): two folders each morning', async () => {
  const w = await world({ env: { PER_CHANNEL_PER_DAY: '2' } });
  await day(w, '2026-12-01');
  assert.deepEqual(await sentTitles(w), ['A1', 'B1']);
  await day(w, '2026-12-02');
  assert.deepEqual((await sentTitles(w)).slice(2).sort(), ['A2', 'C1'], 'the turns carry on where the day before stopped');
  await day(w, '2026-12-03');
  assert.deepEqual((await sentTitles(w)).slice(4).sort(), ['B2', 'C2']);
});

test('the channel\'s own post time is used (Change time)', async () => {
  const w = await world();
  const ch = await w.channel('DekBiz');
  await w.actions.updateChannel(ch.id, { time: '18:00' }, 'Jai', 'web');
  await day(w, '2026-12-01', ['08:00', '13:00']);
  assert.deepEqual(await sentTitles(w), []);
  await day(w, '2026-12-01', ['18:00']);
  assert.deepEqual(await sentTitles(w), ['A1']);
});

// ---- what the design review found -----------------------------------------------------------
test('a video picked for a later day is kept for that day (the order passes it by until then)', async () => {
  const w = await world();
  const ch = await w.channel('DekBiz');
  const r = await w.actions.pin(ch.id, '2026-12-03', { kind: 'video', video: (await w.video('A1')).id }, 'Jai', 'LINE');
  assert.equal(r.ok, true, r.text);
  for (let i = 1; i <= 4; i++) await day(w, `2026-12-0${i}`);
  assert.deepEqual(await sentTitles(w), ['A2', 'B1', 'A1', 'B2'], 'A1 waits for the 3rd; Story A goes on with A2');
});

test('a person\'s Undo is not undone by the bot: the video waits for a person and nothing else goes out that day', async () => {
  const w = await world({ env: { POST_TIME: '10:00' } });
  const real = w.library.due.bind(w.library);
  w.library.due = async () => []; // the upload is held back, so there is an approved video to undo
  await day(w, '2026-12-01', ['10:00']);
  w.library.due = real;
  const a1 = await w.video('A1');
  assert.equal(a1.status, 'approved');
  const u = await w.actions.undo(a1.id, 'Kiak', 'LINE');
  assert.equal(u.ok, true, u.text);
  assert.equal((await w.video('A1')).status, 'proposed');
  await day(w, '2026-12-01', ['11:00', '12:00']);
  assert.deepEqual(await sentTitles(w), [], 'the bot does not approve what a person took back');
  assert.equal((await actions(w, 'auto_post')).length, 1);
  // the next day it is back in the queue and the order carries on with it
  await day(w, '2026-12-02', ['10:00']);
  assert.deepEqual(await sentTitles(w), ['A1']);
});

test('a video the bot itself sent back (it changed right before sending) is approved again by the bot', async () => {
  const w = await world();
  const a1 = await w.video('A1');
  // as the publisher's last look leaves it: waiting again, nobody's decision, the bot's own note
  await w.db.update('Videos', 'id', a1.id, { status: 'proposed', plan_date: '2026-12-01', plan_time: '08:00', decided_by: '', note: resetNote('the video file', 'auto-post') });
  await day(w, '2026-12-01', ['09:00']);
  assert.deepEqual(await sentTitles(w), ['A1']);
  assert.match((await actions(w, 'auto_post'))[0].detail, /it had changed just before it was sent/);
});

test('an old Approve button on a channel that posts by itself does not send a second video', async () => {
  const w = await world();
  const b2 = await w.video('B2');
  const tap = await w.approveTap(b2.id);
  await day(w, '2026-12-01');
  const reply = await w.tap('Jai', tap);
  assert.match(flat(reply), /posts by itself now/);
  assert.equal((await w.video('B2')).status, 'queued');
  await day(w, '2026-12-01', ['09:00']);
  assert.deepEqual(await sentTitles(w), ['A1']);
});

test('"Never post this" on the day card rejects the video; the plan goes on without it', async () => {
  const w = await world();
  const ch = await w.channel('DekBiz');
  const card = await w.tap('Jai', tapData('day', { c: ch.id, d: '2026-12-01' }));
  const no = postbacks(card).find((d) => d.includes('a=reject'));
  assert.ok(no, 'the day card has the button');
  await w.tap('Jai', no);
  assert.equal((await w.video('A1')).status, 'rejected');
  await day(w, '2026-12-01');
  assert.deepEqual(await sentTitles(w), ['A2'], 'the folder goes on with its next episode');
});

test('removing a channel removes the days decided by hand for it', async () => {
  const w = await world();
  const ch = await w.channel('DekBiz');
  await w.actions.pin(ch.id, '2026-12-05', { kind: 'skip' }, 'Jai', 'web');
  assert.equal((await w.library.pins({ fresh: true })).length, 1);
  assert.equal((await w.actions.removeChannel(ch.id, { confirm: 'DekBiz' }, 'Jai', 'web')).ok, true);
  assert.equal((await w.library.pins({ fresh: true })).length, 0);
});

test('a video approved by hand for a later day takes that day\'s place, and the turns do not stick on its folder', async () => {
  const w = await world();
  const ch = await w.channel('DekBiz');
  const c1 = await w.video('C1');
  await w.db.update('Videos', 'id', c1.id, { status: 'approved', plan_date: '2026-12-03', plan_time: '08:00', decided_by: 'Kiak', approved_sig: '' });
  const rows = await w.library.plan(ch, { days: 4 });
  assert.deepEqual(rows.map((r) => r.picks.map((p) => p.video.title).join('+') || '-'), ['A1', 'B1', '-', 'A2'], 'the 3rd already has C1; after it the turn is A again');
  assert.equal(rows[2].open, false);
  const r = await w.actions.pin(ch.id, '2026-12-03', { kind: 'skip' }, 'Jai', 'web');
  assert.equal(r.ok, false);
  assert.match(r.text, /already planned/);
});

test('the update that brings auto-post: channels that post for real are switched on from TOMORROW, the group is told once', async () => {
  const w = await world({ tree: { ...THREE, Sleeping: { 'Ep 1': ep('S1') } } });
  // as the Sheet looks before the update: no auto_post cells, the old 13:00
  for (const c of await w.library.liveChannels()) await w.library.updateChannel(c.id, { auto_post: '', time: '13:00' });
  const sleeping = await w.channel('Sleeping');
  await w.library.updateChannel(sleeping.id, { active: 'no' });
  assert.equal((await w.channel('DekBiz')).isAuto, false, 'an empty cell means it still needs an approval');
  w.setNow(at('09:00'));
  const out = await w.scheduler.tick();
  assert.deepEqual(out.started.on.map((x) => x.channel.name), ['DekBiz']);
  assert.equal(out.started.from, '2026-12-02');
  const dek = await w.channel('DekBiz');
  assert.equal(dek.isAuto, true);
  assert.equal(dek.time, '08:00', 'the old default 13:00 moved to the post time');
  assert.equal((await w.channel('Sleeping')).isAuto, false, 'a paused channel is left alone');
  assert.equal(w.client.pushes.length, 1, 'one message to the group');
  const text = w.client.pushes[0].messages[0].text;
  assert.match(text, /now posts by itself/);
  assert.match(text, /DekBiz: every day at 08:00 \(was 13:00\) to YouTube, 3 folders take turns \(Story A, Story B, Story C\)/);
  assert.match(text, /Sleeping: still asks for an approval \(it is paused\)/);
  assert.deepEqual(await sentTitles(w), [], 'nothing is posted on the day of the update');
  await day(w, '2026-12-01', ['10:00', '13:00']);
  assert.deepEqual(await sentTitles(w), []);
  assert.equal(w.client.pushes.length, 1, 'told once');
  await day(w, '2026-12-02');
  assert.deepEqual(await sentTitles(w), ['A1'], 'from the next day it posts by itself');
  assert.equal((await actions(w, 'settings')).filter((r) => /Auto-post was switched on with this update/.test(r.detail)).length, 1);
});

test('AUTO_POST=off switches auto-post off for every channel, whatever the Sheet says', async () => {
  const w = await makeWorld({ tree: THREE });
  await w.connect('DekBiz', ['youtube']);
  const ch = await w.channel('DekBiz');
  await w.library.updateChannel(ch.id, { auto_post: 'yes' });
  assert.equal((await w.channel('DekBiz')).isAuto, false);
  const r = await w.actions.updateChannel(ch.id, { auto: true }, 'Jai', 'web');
  assert.equal(r.ok, false);
  assert.match(r.text, /AUTO_POST=off/);
  await day(w, '2026-12-01', ['08:00']);
  assert.deepEqual(await titles(w, 'proposed'), ['A1'], 'the morning proposal, as before');
  assert.equal(w.scheduler && (await actions(w, 'auto_post')).length, 0);
});

test('a channel switched to auto-post after its morning card: today keeps its proposal, tomorrow it posts by itself', async () => {
  const w = await world({ env: { POST_TIME: '15:00' } });
  const ch = await w.channel('DekBiz');
  await w.actions.updateChannel(ch.id, { auto: false }, 'Jai', 'web');
  await day(w, '2026-12-01', ['08:00']);
  assert.deepEqual(await titles(w, 'proposed'), ['A1']);
  await w.actions.updateChannel(ch.id, { auto: true }, 'Jai', 'web');
  await day(w, '2026-12-01', ['15:00']);
  assert.deepEqual(await sentTitles(w), [], 'this morning\'s proposal has today\'s place: nothing is added, and the bot does not approve it');
  await day(w, '2026-12-02', ['08:00', '15:00']);
  assert.deepEqual(await sentTitles(w), ['A1'], 'the next day it posts by itself');
});

test('the Sheet could not be read for the picked days: nothing is posted at that check (a "no post" day is never dropped), the next check does it', async () => {
  const w = await world();
  const real = w.db.all.bind(w.db);
  let broken = true;
  w.db.all = async (tab, opts) => { if (tab === 'Plan' && broken) throw new Error('Quota exceeded for quota metric Read requests'); return real(tab, opts); };
  await day(w, '2026-12-01', ['08:00']);
  assert.deepEqual(await sentTitles(w), []);
  assert.match((await actions(w, 'cron_error')).at(-1).detail, /Auto-post could not pick today's video for DekBiz/);
  broken = false;
  await day(w, '2026-12-01', ['09:00']);
  assert.deepEqual(await sentTitles(w), ['A1']);
});

test('the last check of the window still posts although it reaches the pick minutes past the hour', async () => {
  const w = await world();
  w.setNow(new Date('2026-12-01T10:04:00+07:00'));
  await w.scheduler.tick();
  assert.deepEqual(await sentTitles(w), ['A1']);
});

test('when LINE gives no answer for the report push, the summary is not pushed a second time', async () => {
  const w = await world();
  w.client.pushMessage = async () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); };
  let n = 0;
  const real = w.line.push.bind(w.line);
  w.line.push = async (...a) => { n++; return real(...a); };
  await day(w, '2026-12-01');
  assert.equal((await w.video('A1')).status, 'posted');
  assert.equal(n, 1, 'the report (with its riders) was tried; nothing was pushed after it');
});

test('the web: the calendar\'s plan, deciding a day, and the channel switches', async () => {
  const { default: express } = await import('express');
  const { boardRouter } = await import('../src/board/routes.js');
  const w = await world();
  const ch = await w.channel('DekBiz');
  const app = express();
  const auth = { member: async () => ({ uid: 'Ujai', name: 'Jai' }), login: async () => ({}), cookieHeader: () => '' };
  const notices = [];
  app.use(boardRouter({ auth, init: async () => {}, library: w.library, brand: w.brand, cfg: w.cfg, actions: w.actions, activity: w.activity, care: w.care, links: w.links, line: w.line, onNotice: (t) => notices.push(t) }));
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}/api/board`;
  const get = async (path) => { const r = await fetch(base + path); return { status: r.status, body: await r.json() }; };
  const post = async (path, body) => { const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  try {
    const plan = (await get('/plan?from=2026-11-01&days=7')).body;
    assert.equal(plan.from, '2026-12-01', 'the plan starts today, whatever is asked');
    const mine = plan.channels.find((c) => c.id === ch.id);
    assert.deepEqual(mine.days.slice(0, 4).map((d) => d.picks[0]?.title), ['A1', 'B1', 'C1', 'A2']);
    assert.deepEqual(mine.folders.map((f) => [f.label, f.waiting]), [['Story A', 3], ['Story B', 2], ['Story C', 2]]);
    assert.doesNotMatch(JSON.stringify(plan), /_file_id|folder_id|approved_sig|caption/, 'no Drive ids, fingerprints or post texts');
    // decide days
    assert.equal((await post('/plan', { channel: ch.id, date: '2026-12-02', kind: 'folder', folder: 'Story C' })).status, 200);
    assert.equal((await post('/plan', { channel: ch.id, date: '2026-12-03', kind: 'skip' })).status, 200);
    assert.equal((await post('/plan', { channel: ch.id, date: '2026-12-04', kind: 'video', video: (await w.video('B2')).id })).status, 200);
    const bad = await post('/plan', { channel: ch.id, date: '2026-11-30', kind: 'skip' });
    assert.equal(bad.status, 409);
    assert.ok(bad.body.error);
    assert.equal((await post('/plan', { channel: 'nope', date: '2026-12-05', kind: 'skip' })).status, 404);
    assert.equal((await post('/plan', { channel: ch.id, date: '2026-12-05', kind: 'dance' })).status, 400);
    const after = (await get('/plan')).body.channels.find((c) => c.id === ch.id);
    assert.deepEqual(after.days.slice(0, 5).map((d) => (d.skip ? 'skip' : d.picks[0]?.title)), ['A1', 'C1', 'skip', 'B2', 'C2']);
    assert.equal(after.days[1].pin.by, 'Jai');
    assert.equal((await post('/plan', { channel: ch.id, date: '2026-12-03', kind: 'auto' })).status, 200);
    assert.equal(notices.length, 0, 'days decided on the web make no notice in the group');
    assert.equal((await actions(w, 'plan')).length, 4, 'each one is in the activity log');
    // /state carries what comes next, and the switches
    const st = (await get('/state')).body;
    const c = st.channels.find((x) => x.id === ch.id);
    assert.equal(c.auto, true);
    assert.equal(c.folderOrder, 'turns');
    assert.deepEqual([c.next.title, c.next.date, c.next.plan, c.next.auto], ['A1', '2026-12-01', true, true]);
    assert.equal(c.upcoming.length, 7);
    assert.equal((await post('/channel', { id: ch.id, auto: false, folderOrder: 'shuffle' })).status, 200);
    const off = await w.channel('DekBiz');
    assert.equal(off.auto_post, 'no', 'off is written down, never left empty');
    assert.equal(off.folderOrder, 'shuffle');
    assert.equal((await post('/channel', { id: ch.id, folderOrder: 'backwards' })).status, 400);
    // the video page of a queued video: its day by the plan
    await post('/channel', { id: ch.id, auto: true });
    const vd = (await get(`/video/${(await w.video('B2')).id}`)).body;
    assert.deepEqual([vd.plan.date, vd.plan.source, vd.plan.by, vd.pickable], ['2026-12-04', 'pin', 'Jai', true]);
  } finally { srv.close(); }
});

// ---- cards and settings ---------------------------------------------------------------------
test('the plan cards fit LINE with long Thai names and many channels; every setting reaches Cloud Run', async () => {
  const F = await import('../src/flex.js');
  const { readFileSync } = await import('node:fs');
  const thai = 'ร้านก๋วยเตี๋ยวขายชามละห้าสิบบาท แต่กำไรจริงเหลือเท่าไหร่ ลองแยกต้นทุนทีละส่วน '.repeat(3);
  const tree = {};
  for (let c = 1; c <= 7; c++) {
    tree[`ช่อง ${c} ${thai.slice(0, 30)}`] = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((f) => [`${thai.slice(0, 40)} ${f}`, { 'Ep 1': { 'video.mp4': 100 * c + f, 'post.txt': `${thai}\n\n#ธุรกิจ` }, 'Ep 2': { 'video.mp4': 900 * c + f, 'post.txt': thai } }]));
  }
  const w = await world({ tree });
  const size = (m) => F.lineSize(m.contents);
  const plan = await w.say('Jai', 'plan');
  assert.deepEqual(checkMessage(plan[0]), []);
  // seven channels with such names do not fit one card: the rest are named, never dropped without a word
  const shown = plan[0].contents.contents.length;
  if (shown < 7) assert.match(plan[1].text, new RegExp(`${7 - shown} more channels? on the Calendar on the web`));
  else assert.equal(plan.length, 1);
  assert.ok(size(plan[0]) <= 50_000, `plan card ${size(plan[0])} bytes`);
  const ch = (await w.library.liveChannels())[0];
  for (const card of [await w.bot.chooseMessage(ch.id, '2026-12-02'), await w.bot.dayMessage(ch.id, '2026-12-02'), await w.bot.nextUpMessage(), await w.bot.queueMessage()]) {
    assert.deepEqual(checkMessage(card), []);
    assert.ok(size(card) <= 30_000, `${card.altText.slice(0, 30)}: ${size(card)} bytes`);
    for (const d of postbacks([card])) assert.ok(d.length <= 300, `postback data of ${d.length} characters`);
  }
  // the date picker's days are in order
  const picker = JSON.stringify(plan).match(/"type":"datetimepicker"[^}]*/)?.[0] || '';
  assert.match(picker, /"min":"2026-12-01"/);
  assert.match(picker, /"max":"2027-05-30"/);
  // every setting the code reads is kept by the setup script and named in .env.example
  const cfgSrc = readFileSync(new URL('../src/config.js', import.meta.url), 'utf8');
  const setup = readFileSync(new URL('../scripts/setup.sh', import.meta.url), 'utf8');
  const example = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  for (const name of ['POST_TIME', 'AUTO_POST', 'AUTO_LATE_HOURS', 'AUTO_SETTLE_MINUTES']) {
    assert.match(cfgSrc, new RegExp(`env\\.${name}\\b`), `${name} is read`);
    assert.match(setup, new RegExp(`"${name}"`), `${name} is in the setup script's keep list`);
    assert.match(example, new RegExp(`^${name}=`, 'm'), `${name} is in .env.example`);
  }
});

test('the public pages no longer promise an approval for every upload', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/routes.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /Every upload needs a team member's approval|after a team member approves each one|only uploads videos that a team member approved/);
});

// ---- what the code review found ---------------------------------------------------------------
test('a PERSON\'s approval that is reset by a change waits for a person: the bot does not approve it again', async () => {
  const w = await world({ env: { POST_TIME: '10:00' } });
  const a1 = await w.video('A1');
  // Kiak approved it by hand for 20:00; then its post text changes
  await w.library.approve(a1.id, 'Kiak');
  await w.db.update('Videos', 'id', a1.id, { plan_date: '2026-12-01', plan_time: '20:00' });
  w.drive.files.get(w.drive.idOf('DekBiz', 'Story A', 'Ep 1', 'post.txt')).content = 'Title: A1\nCaption: A new caption.';
  await day(w, '2026-12-01', ['10:00', '11:00', '12:00']);
  const now = await w.video('A1');
  assert.equal(now.status, 'proposed', 'it waits for a person');
  assert.doesNotMatch(now.note, /Auto-post looks at it again/);
  assert.deepEqual(await sentTitles(w), [], 'and it keeps today\'s place: nothing else goes out');
});

test('a video the bot sent back is approved again only with its post text, and only once it has settled', async () => {
  const w = await world();
  const a1 = await w.video('A1');
  await w.db.update('Videos', 'id', a1.id, { status: 'proposed', plan_date: '2026-12-01', plan_time: '08:00', decided_by: '', note: resetNote('the caption', 'auto-post'), caption: '', hashtags: '', title: a1.episode });
  w.library.sync = async () => ({ skipped: 'test' });
  await day(w, '2026-12-01', ['09:00']);
  assert.deepEqual(await sentTitles(w), [], 'no post text any more: not sent');
});

test('the one-time switch-on survives a Sheet write that fails half way: still from tomorrow, still announced', async () => {
  const w = await world();
  for (const c of await w.library.liveChannels()) await w.library.updateChannel(c.id, { auto_post: '', time: '13:00' });
  const real = w.db.kvSet.bind(w.db);
  let fail = true;
  w.db.kvSet = async (k, v) => { if (k === 'autopost:starting' && v?.on && Object.keys(v.on).length && fail) { fail = false; throw new Error('Quota exceeded'); } return real(k, v); };
  await day(w, '2026-12-01', ['07:00']);
  assert.equal(w.client.pushes.length, 0, 'not announced yet');
  assert.equal(await w.db.kvGet('autopost:from', ''), '2026-12-02', 'the first day is written before anything is switched');
  await day(w, '2026-12-01', ['08:00', '09:00']);
  assert.deepEqual(await sentTitles(w), [], 'nothing is posted on the update day');
  assert.equal(w.client.pushes.length, 1, 'the next check finishes the step and tells the group');
  assert.match(w.client.pushes[0].messages[0].text, /DekBiz: every day at 08:00 \(was 13:00\)/);
  await day(w, '2026-12-02');
  assert.deepEqual(await sentTitles(w), ['A1']);
  // and if "not before this day" cannot be read, nothing is posted at that check
  const w2 = await world();
  await w2.db.kvSet('autopost:from', '2026-12-02');
  const get = w2.db.kvGet.bind(w2.db);
  w2.db.kvGet = async (k, ...a) => { if (k === 'autopost:from') throw new Error('Quota exceeded'); return get(k, ...a); };
  await day(w2, '2026-12-01');
  assert.deepEqual(await sentTitles(w2), []);
});

test('on the update day today is closed in the plan: nothing is promised or picked for it', async () => {
  const w = await world();
  await w.db.kvSet('autopost:from', '2026-12-02');
  const ch = await w.channel('DekBiz');
  const rows = await w.library.plan(ch, { days: 2 });
  assert.deepEqual(rows.map((r) => [r.open, r.picks[0]?.video.title || '-']), [[false, '-'], [true, 'A1']]);
  assert.equal((await w.actions.pin(ch.id, '2026-12-01', { kind: 'skip' }, 'Jai', 'LINE')).ok, false);
  assert.match(flat(await w.say('Jai', 'post story c')), /tomorrow/i);
});

test('a channel with no account, on hold or in practice mode is not reported as "posted nothing" every day; an evening channel is judged the next morning', async () => {
  const w = await world({ connect: null });
  await day(w, '2026-12-01', ['08:00', '11:00', '12:00']);
  assert.equal((await actions(w, 'auto_post')).length, 0);
  assert.ok(!(await w.care.attention()).some((x) => x.kind === 'missed'));
  // 22:00: the window runs to the end of the day
  const e = await world({ env: { POST_TIME: '22:00' }, tree: { DekBiz: { 'Story A': { 'Ep 1': { 'video.mp4': 900 } } } } });
  await day(e, '2026-12-01', ['22:00', '23:00']);
  assert.equal((await actions(e, 'auto_post')).length, 0, 'not yet: the window is still open');
  await day(e, '2026-12-02', ['00:00', '01:00']);
  const rows = await actions(e, 'auto_post');
  assert.equal(rows.length, 1, 'said once');
  assert.match(rows[0].detail, /Nothing was posted for DekBiz yesterday: "Ep 1" has no post text/);
});

test('a planned video whose folder vanished from Drive does not hold the day', async () => {
  const w = await world();
  const ch = await w.channel('DekBiz');
  const c1 = await w.video('C1');
  await w.db.update('Videos', 'id', c1.id, { status: 'missing', plan_date: '2026-12-01', plan_time: '08:00' });
  const [row] = await w.library.plan(ch, { days: 1 });
  assert.equal(row.picks[0]?.video.title, 'A1');
});

test('the plan card says what really happened to today\'s video (never "done" for a failure or a draft), and why a channel has nothing to post', async () => {
  const w = await world();
  w.platforms.youtube.fail = 'quota exceeded';
  await day(w, '2026-12-01');
  const failed = flat(await w.say('Jai', 'plan'));
  assert.doesNotMatch(failed, /"text":"✓"/, 'a failed video is not marked done');
  assert.match(failed, /Failed|Needs checking/);
  // a channel whose only folder waits at an episode without post text
  const t = await world({ tree: { DekBiz: { 'Story A': { 'Ep 1': { 'video.mp4': 900 }, 'Ep 2': ep('A2') } } } });
  const plan = flat(await t.say('Jai', 'plan'));
  assert.match(plan, /Waiting: \\"Ep 1\\" has no post text/);
  assert.doesNotMatch(plan, /No videos left/);
  assert.match(flat(await t.say('Jai', 'post story a')), /Nothing can be picked right now/);
  // the help card names the new commands
  const help = flat(await w.say('Jai', 'help'));
  assert.match(help, /@Helper plan/);
  assert.match(help, /post <folder>/);
  // a loose part of a name is not a match: the choices are shown
  const ask = await w.say('Jai', 'post b');
  assert.match(flat(ask), /No folder is called/);
  assert.equal((await w.library.pins({ fresh: true })).length, 0);
});

// ---- what the check of the fixes found -------------------------------------------------------
for (const [name, failOn] of [
  ['the write of the first day', (k) => k === 'autopost:from'],
  ['the first note of the step (it lands, then answers with an error)', (k, v, real) => (k === 'autopost:starting' && !Object.keys(v.on || {}).length ? real(k, v).then(() => { throw new Error('timeout'); }) : null)],
]) {
  test(`the one-time switch-on: when ${name} fails once, nothing is posted on the update day`, async () => {
    const w = await world();
    for (const c of await w.library.liveChannels()) await w.library.updateChannel(c.id, { auto_post: '', time: '13:00' });
    const real = w.db.kvSet.bind(w.db);
    let once = true;
    w.db.kvSet = async (k, v) => {
      if (once) {
        const r = failOn(k, v, real);
        if (r === true) { once = false; throw new Error('Quota exceeded'); }
        if (r) { once = false; return r; }
      }
      return real(k, v);
    };
    await day(w, '2026-12-01', ['07:00', '08:00', '09:00']);
    assert.deepEqual(await sentTitles(w), []);
    assert.equal(await w.db.kvGet('autopost:from', ''), '2026-12-02');
    assert.equal(w.client.pushes.length, 1, 'told once');
    await day(w, '2026-12-02');
    assert.deepEqual(await sentTitles(w), ['A1']);
  });
}

test('the one-time switch-on resumed after midnight starts the day after, and the group is never told twice', async () => {
  const w = await world();
  for (const c of await w.library.liveChannels()) await w.library.updateChannel(c.id, { auto_post: '', time: '13:00' });
  const real = w.db.update.bind(w.db);
  let once = true;
  w.db.update = async (tab, ...a) => { if (tab === 'Channels' && once) { once = false; throw new Error('Quota exceeded'); } return real(tab, ...a); };
  await day(w, '2026-12-01', ['23:00']);
  await day(w, '2026-12-02', ['00:00', '08:00', '09:00']);
  assert.deepEqual(await sentTitles(w), [], 'switched on the 2nd: nothing that day');
  assert.equal(await w.db.kvGet('autopost:from', ''), '2026-12-03');
  await day(w, '2026-12-03');
  assert.deepEqual(await sentTitles(w), ['A1']);
  // marking the step finished fails once, after the message went out: not told again
  const w2 = await world();
  for (const c of await w2.library.liveChannels()) await w2.library.updateChannel(c.id, { auto_post: '', time: '13:00' });
  const set = w2.db.kvSet.bind(w2.db);
  let first = true;
  w2.db.kvSet = async (k, v) => { if (k === 'autopost:started' && first) { first = false; throw new Error('Quota exceeded'); } return set(k, v); };
  await day(w2, '2026-12-01', ['07:00', '08:00']);
  assert.equal(w2.client.pushes.length, 1);
  assert.equal((await actions(w2, 'settings')).filter((r) => /switched on with this update/.test(r.detail)).length, 1);
});

test('a person who sets the time of a video the bot sent back takes it over: the bot leaves it alone', async () => {
  const w = await world();
  const a1 = await w.video('A1');
  await w.db.update('Videos', 'id', a1.id, { status: 'proposed', plan_date: '2026-12-01', plan_time: '08:00', decided_by: '', note: resetNote('the caption', 'auto-post') });
  w.setNow(at('08:30'));
  const r = await w.actions.setTime(a1.id, '2026-12-01', '20:00', 'Jai', 'web');
  assert.equal(r.ok, true, r.text);
  await day(w, '2026-12-01', ['09:00', '10:00']);
  assert.deepEqual(await sentTitles(w), []);
});
