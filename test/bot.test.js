import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, flat, postbacks, tapData } from './helpers.js';
import { command } from '../src/bot.js';

test('commands are read without AI', () => {
  assert.deepEqual(command('use this group abc'), { cmd: 'register', code: 'abc' });
  assert.equal(command('Today').cmd, 'today');
  assert.equal(command('channels').cmd, 'channels');
  assert.deepEqual(command('connect youtube night tales'), { cmd: 'connect', rest: 'youtube night tales' });
  assert.equal(command('what should we post?'), null);
});

test('group set-up needs the one-time code; another group cannot take over', async () => {
  const w = await makeWorld({ register: false });
  let r = await w.say('Jai', 'use this group wrong');
  assert.match(flat(r), /not right/);
  assert.equal(await w.db.kvGet('team_group', ''), '');
  r = await w.say('Jai', 'use this group abc123');
  assert.match(flat(r), /team group/);
  assert.equal(await w.db.kvGet('team_group', ''), 'Cteam');
  r = await w.say('Kiak', 'use this group abc123', { group: 'Cother' });
  assert.match(flat(r), /already have a team group/);
  assert.equal(await w.db.kvGet('team_group', ''), 'Cteam');
});

test('normal chat is ignored; other groups and 1:1 chats get no service', async () => {
  const w = await makeWorld();
  await w.say('Kiak', 'lunch?', { mention: false });
  assert.equal(w.client.replies.length, 0);
  await w.say('Kiak', 'today', { group: 'Cother' });
  assert.equal(w.client.replies.length, 0, 'other group: quiet');
  await w.tap('Kiak', tapData('approve', { v: 'x' }), undefined, { group: 'Cother' });
  assert.equal(w.client.replies.length, 0, 'buttons from other groups do nothing');
  await w.bot.handle({ type: 'message', replyToken: 'r', source: { type: 'user', userId: 'Ukiak' }, message: { type: 'text', text: 'hi' } });
  assert.match(flat(w.client.lastReply()), /only work in the Helper team group/);
  assert.equal(w.provider.calls.length, 0, 'no AI');
});

test('everyone who speaks in the team group is remembered by name (no emails/phones)', async () => {
  const w = await makeWorld();
  await w.say('Kiak', 'help');
  const m = await w.members.all();
  assert.deepEqual(m.map((x) => x.name).sort(), ['Jai', 'Kiak']);
  assert.deepEqual(Object.keys(m[0]).sort(), ['first_seen', 'last_seen', 'line_user_id', 'name', 'role']);
});

test('today card: approve, change time, swap and pick, reject and undo, all by tapping', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  await w.library.planToday();
  let r = await w.say('Best', 'today');
  const door = await w.video('The door');
  // Approve carries the version shown on the card (Round 2)
  const approveData = postbacks(r).find((d) => d.startsWith(`${tapData('approve', { v: door.id })}&s=`));
  assert.ok(approveData, postbacks(r).join('\n'));
  assert.match(flat(r), /The door/);
  assert.match(flat(r), /media\/thumb\//, 'preview image link');

  r = await w.tap('Kiak', approveData);
  assert.match(flat(r), /Kiak approved it\. Posting today at 13:00 to YouTube, TikTok/);
  r = await w.tap('Kiak', tapData('time', { v: door.id }), { datetime: '2026-12-01T17:30' });
  assert.match(flat(r), /moved it to today at 18:00/);
  assert.equal((await w.video('The door')).plan_time, '18:00');

  r = await w.tap('Best', tapData('reject', { v: door.id }));
  assert.match(flat(r), /Best rejected it/);
  r = await w.tap('Best', tapData('undo', { v: door.id }));
  assert.equal((await w.video('The door')).status, 'proposed');

  r = await w.tap('Jai', tapData('swap', { v: door.id }));
  const key = await w.video('The key');
  assert.ok(postbacks(r).includes(tapData('pick', { v: door.id, o: key.id })));
  r = await w.tap('Jai', tapData('pick', { v: door.id, o: key.id }));
  assert.match(flat(r), /swapped it/);
  assert.equal((await w.video('The key')).status, 'proposed');
  assert.equal(w.provider.calls.length, 0, 'no AI for buttons');
  assert.equal(w.client.pushes.length, 0, 'replies only, no pushes');
});

test('channels card: a summary with "Manage on the web"; buttons on older cards still work', async () => {
  const w = await makeWorld();
  const ch = await w.channel('Cat Facts');
  let r = await w.say('Jai', 'channels');
  assert.ok(!postbacks(r).some((d) => /^a=(plat|ctime|active)/.test(d)), 'no switches, pause or time controls on the card');
  assert.match(flat(r), /Manage on the web/);
  await w.tap('Jai', tapData('plat', { c: ch.id, p: 'tiktok' }));
  await w.tap('Jai', tapData('plat', { c: ch.id, p: 'youtube' }));
  assert.equal((await w.channel('Cat Facts')).platforms, 'youtube, tiktok');
  r = await w.tap('Jai', tapData('plat', { c: ch.id, p: 'tiktok' }));
  assert.equal((await w.channel('Cat Facts')).platforms, 'youtube');
  assert.match(flat(r), /Manage on the web/, 'the reply is the new summary card');
  await w.tap('Jai', tapData('ctime', { c: ch.id }), { time: '19:10' });
  assert.equal((await w.channel('Cat Facts')).time, '20:00');
  await w.tap('Jai', tapData('active', { c: ch.id }));
  assert.equal((await w.channel('Cat Facts')).isActive, false);
});

test('connect: signed links per channel and platform, opened in the external browser', async () => {
  const w = await makeWorld();
  const ch = await w.channel('Night Tales');
  await w.library.updateChannel(ch.id, { platforms: 'youtube, instagram' });
  const r = await w.say('Jai', 'connect');
  const s = flat(r);
  assert.match(s, new RegExp(`/connect/youtube/${ch.id}\\?openExternalBrowser=1&e=\\d+&s=`));
  assert.match(s, /connect\/instagram\//);
});

test('@<name> <question> goes to the AI with the team data; AI resting says when it is back', async () => {
  const w = await makeWorld();
  w.provider.next({ answer: 'Night Tales has 3 videos waiting.' });
  let r = await w.say('Kiak', 'how many night tales videos are left?');
  assert.match(flat(r), /3 videos waiting/);
  assert.match(w.provider.calls[0].text, /WAITING IN DRIVE: .*Night Tales 3/);
  w.provider.next(Object.assign(new Error('quota per day exceeded'), { status: 429 }));
  r = await w.say('Kiak', 'another question');
  assert.match(flat(r), /resting|busy/);
});

test('scan command reports new channels and videos', async () => {
  const w = await makeWorld({ register: true });
  w.drive.set({ ...(await import('./helpers.js')).TREE, 'Space': { 'Ep 1': { 'v.mp4': 10 } } });
  const r = await w.say('Jai', 'scan');
  assert.match(flat(r), /1 new video/);
  assert.match(flat(r), /New channel: Space/);
});
