import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePost, scanLibrary } from '../src/drive.js';
import { FakeDrive, TREE, makeWorld } from './helpers.js';

test('post.txt: labels, multi-line caption, hashtags get #, AI yes unless it says no', () => {
  const p = parsePost('Title: The door\nCaption: She waited.\nEvery night.\nHashtags: story, #horror\nAI: yes');
  assert.deepEqual(p, { title: 'The door', caption: 'She waited.\nEvery night.', hashtags: '#story #horror', ai: 'yes' });
  assert.equal(parsePost('title: x\nai: no').ai, 'no');
  assert.equal(parsePost('').ai, 'yes');
  assert.equal(parsePost('Description: long text').caption, 'long text');
});

test('Drive scan: channel / series / episode, "_" folders skipped, natural order (Ep 2 before Ep 10)', async () => {
  const { channels, episodes } = await scanLibrary(new FakeDrive(TREE), 'root');
  assert.deepEqual(channels.map((c) => c.name), ['Night Tales', 'Cat Facts']);
  assert.deepEqual(episodes.map((e) => `${e.channel}|${e.series}|${e.episode}`), [
    'Cat Facts||Ep 1', 'Night Tales|Season 1|Episode 1', 'Night Tales|Season 1|Episode 2', 'Night Tales|Season 1|Episode 10',
  ]);
  assert.ok(episodes[0].thumb, 'thumbnail found');
  assert.ok(!episodes.some((e) => e.episode === 'Old'), '_Posted skipped');
});

test('sync: adds channels (no platforms yet) and videos once; text is refreshed while not posted', async () => {
  const w = await makeWorld();
  const chs = await w.library.channels();
  assert.deepEqual(chs.map((c) => [c.name, c.platformList.length, c.time]), [['Cat Facts', 0, '13:00'], ['Night Tales', 0, '13:00']]);
  assert.equal((await w.library.videos()).length, 4);
  const again = await w.library.sync();
  assert.equal(again.added, 0);
  w.drive.set({ ...TREE, 'Night Tales': { ...TREE['Night Tales'], 'Season 1': { ...TREE['Night Tales']['Season 1'], 'Episode 2': { 'video.mp4': 3000, 'post.txt': 'Title: The new key' } } } });
  await w.library.sync();
  assert.ok(await w.video('The new key'));
});

test('a video removed from Drive is marked missing, and comes back when it returns', async () => {
  const w = await makeWorld();
  const { 'Cat Facts': _gone, ...rest } = TREE;
  w.drive.set(rest);
  assert.equal((await w.library.sync()).missing, 1);
  assert.equal((await w.video('Ep 1')).status, 'missing');
  w.drive.set(TREE);
  await w.library.sync();
  assert.equal((await w.video('Ep 1')).status, 'queued');
});

test('planToday: one per active channel, in order; paused channels skipped; unanswered ones go back next day', async () => {
  const w = await makeWorld();
  const cat = await w.channel('Cat Facts');
  await w.library.updateChannel(cat.id, { active: 'no' });
  let { today } = await w.library.planToday();
  assert.deepEqual(today.map((v) => v.title), ['The door']);
  assert.equal(today[0].plan_time, '13:00');
  // twice the same day: nothing new
  ({ today } = await w.library.planToday());
  assert.equal(today.length, 1);
  // next morning, nobody answered: it goes back and is proposed again (first in line)
  w.setNow('2026-12-02T01:00:00Z');
  const next = await w.library.planToday();
  assert.equal(next.skipped, 1);
  assert.deepEqual(next.today.map((v) => [v.title, v.status, v.plan_date]), [['The door', 'proposed', '2026-12-02']]);
});

test('approve / reject / undo / time / swap', async () => {
  const w = await makeWorld();
  const { today } = await w.library.planToday();
  const v = today.find((x) => x.title === 'The door');
  let r = await w.library.approve(v.id, 'Kiak');
  assert.equal(r.video.status, 'approved');
  assert.equal(r.video.decided_by, 'Kiak');
  assert.ok((await w.library.approve(v.id, 'Best')).same, 'second approve changes nothing');
  r = await w.library.setTime(v.id, '2026-12-01', '17:00');
  assert.equal(r.video.plan_time, '17:00');
  assert.equal((await w.library.setTime(v.id, '2026-11-30', '17:00')).why, 'past');
  r = await w.library.reject(v.id, 'Best');
  assert.equal(r.video.status, 'rejected');
  r = await w.library.undo(v.id, 'Best');
  assert.equal(r.video.status, 'proposed');
  const other = await w.video('The key');
  r = await w.library.swap(v.id, other.id, 'Jai');
  assert.equal(r.video.title, 'The key');
  assert.equal(r.video.status, 'proposed');
  assert.equal(r.video.plan_time, '17:00', 'keeps the time');
  assert.equal((await w.video('The door')).status, 'queued', 'the old one goes back to the queue');
  assert.equal((await w.library.swap(r.video.id, (await w.video('Ep 1')).id, 'Jai')).why, 'taken', 'only the same channel');
});

test('approving after the planned time: posts at the next hour', async () => {
  const w = await makeWorld();
  const { today: [v] } = await w.library.planToday();
  w.setNow('2026-12-01T07:20:00Z'); // 14:20 Bangkok
  const r = await w.library.approve(v.id, 'Jai');
  assert.equal(r.video.plan_time, '15:00');
});

test('due(): only approved videos whose time has come', async () => {
  const w = await makeWorld();
  const { today: [v] } = await w.library.planToday();
  assert.equal((await w.library.due()).length, 0);
  await w.library.approve(v.id, 'Jai');
  assert.equal((await w.library.due()).length, 0, '13:00 not yet');
  w.setNow('2026-12-01T06:00:00Z'); // 13:00 Bangkok
  assert.deepEqual((await w.library.due()).map((x) => x.id), [v.id]);
  assert.ok((await w.library.claim(v.id)).ok);
  assert.equal((await w.library.claim(v.id)).ok, false, 'only one worker can take it');
});
