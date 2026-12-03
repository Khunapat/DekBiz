import test from 'node:test';
import assert from 'node:assert/strict';
import { makeWorld, flat, tapData } from './helpers.js';

const at = (bkk) => new Date(`2026-12-01T${bkk}:00+07:00`);

test('08:00: one review card to the group (one push = 3 people), only once a day', async () => {
  const w = await makeWorld();
  w.setNow(at('07:00'));
  let out = await w.scheduler.tick();
  assert.equal(out.review, undefined, 'not 08:00 yet');
  w.setNow(at('08:00'));
  out = await w.scheduler.tick();
  assert.equal(out.review.sent, true);
  assert.equal(w.client.pushes.length, 1);
  assert.equal(w.client.pushes[0].to, 'Cteam');
  assert.match(flat(w.client.pushes[0].messages), /Approve or reject 2 videos/);
  assert.equal(await w.db.kvGet('push:2026-12'), 3, 'a group push costs one per member');
  await w.scheduler.tick();
  assert.equal(w.client.pushes.length, 1, 'no second card');
});

test('nothing waiting: no card, no push', async () => {
  const w = await makeWorld({ tree: {} });
  w.setNow(at('08:00'));
  const out = await w.scheduler.tick();
  assert.equal(out.review.why, 'nothing to review');
  assert.equal(w.client.pushes.length, 0);
});

test('approved video uploads at its time to every platform, then one report with links', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales');
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const door = await w.video('The door');
  await w.tap('Kiak', tapData('approve', { v: door.id }));
  w.setNow(at('12:00'));
  await w.scheduler.tick();
  assert.equal(w.platforms.youtube.uploads.length, 0, 'not before 13:00');
  w.setNow(at('13:00'));
  const out = await w.scheduler.tick();
  assert.equal(out.uploads.uploaded, 1);
  for (const p of ['youtube', 'tiktok', 'instagram', 'facebook']) {
    assert.equal(w.platforms[p].uploads.length, 1, p);
    assert.equal(w.platforms[p].uploads[0].bytes, 2000, `${p} got the whole file`);
  }
  assert.equal((await w.video('The door')).status, 'posted');
  const report = w.client.pushes.at(-1);
  assert.match(flat(report.messages), /Upload report: 1 published/);
  assert.doesNotMatch(flat(report.messages), /Draft delivered/, 'a direct post is not a draft');
  assert.match(flat(report.messages), /https:\/\/youtube\.example\//);
  // the unapproved Cat Facts video was not uploaded
  assert.equal((await w.video('Ep 1')).status, 'proposed');
  await w.scheduler.tick();
  assert.equal(w.platforms.youtube.uploads.length, 1, 'never uploaded twice');
});

test('a platform failing does not stop the others; Retry only re-sends the failed one', async () => {
  const w = await makeWorld();
  await w.connect('Night Tales', ['youtube', 'tiktok']);
  w.platforms.tiktok.fail = 'spam_risk_too_many_posts: try later';
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const door = await w.video('The door');
  await w.tap('Jai', tapData('approve', { v: door.id }));
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  assert.equal((await w.video('The door')).status, 'partial');
  assert.match(flat(w.client.pushes.at(-1).messages), /spam_risk_too_many_posts/);
  assert.match(flat(w.client.pushes.at(-1).messages), /a=retry/);
  w.platforms.tiktok.fail = null;
  await w.tap('Jai', tapData('retry', { v: door.id }));
  assert.equal((await w.video('The door')).status, 'posted');
  assert.equal(w.platforms.youtube.uploads.length, 1, 'YouTube not sent again');
  assert.equal(w.platforms.tiktok.uploads.length, 1);
});

test('not connected platforms are skipped and reported, never guessed', async () => {
  const w = await makeWorld();
  const ch = await w.channel('Night Tales');
  await w.library.updateChannel(ch.id, { platforms: 'youtube, instagram' });
  await w.tokens.set(`youtube:${ch.id}`, { refresh_token: 'x' });
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  await w.tap('Jai', tapData('approve', { v: (await w.video('The door')).id }));
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  assert.equal((await w.video('The door')).status, 'partial');
  assert.match(flat(w.client.pushes.at(-1).messages), /Instagram account not connected/);
});

test('Post now uploads right away (approved only)', async () => {
  const w = await makeWorld();
  await w.connect('Cat Facts', ['youtube']);
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const ep = await w.video('Ep 1');
  let r = await w.tap('Best', tapData('now', { v: ep.id }));
  assert.match(flat(r), /Waiting|status: proposed|Can't/);
  await w.tap('Best', tapData('approve', { v: ep.id }));
  w.setNow(at('09:15'));
  await w.tap('Best', tapData('now', { v: ep.id }));
  assert.deepEqual(w.ran, [ep.id]);
  assert.equal((await w.video('Ep 1')).status, 'posted');
});

test('REPORT_MODE=failures: no push when everything worked', async () => {
  const w = await makeWorld({ env: { REPORT_MODE: 'failures' } });
  await w.connect('Cat Facts', ['youtube']);
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  await w.tap('Jai', tapData('approve', { v: (await w.video('Ep 1')).id }));
  const before = w.client.pushes.length;
  w.setNow(at('13:00'));
  await w.scheduler.tick();
  assert.equal(w.client.pushes.length, before);
});

test('push budget: the daily card is skipped above 90% of the month', async () => {
  const w = await makeWorld();
  await w.db.kvSet('push:2026-12', 269);
  w.setNow(at('08:00'));
  const out = await w.scheduler.tick();
  assert.equal(out.review.sent, false);
  assert.equal(w.client.pushes.length, 0);
});

test('an upload cut off by a restart becomes failed after 70 minutes (so Retry works)', async () => {
  const w = await makeWorld();
  const v = await w.video('Ep 1');
  await w.db.update('Videos', 'id', v.id, { status: 'uploading', updated: at('10:00').toISOString() });
  w.setNow(at('11:30'));
  const out = await w.scheduler.tick();
  assert.equal(out.unstuck, 1);
  assert.equal((await w.video('Ep 1')).status, 'failed');
});
