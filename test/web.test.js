import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';
import express from 'express';
import { webRoutes } from '../src/routes.js';
import { Links } from '../src/links.js';
import { BoardAuth } from '../src/board/auth.js';
import { boardRouter } from '../src/board/routes.js';
import { SecretManagerTokens } from '../src/tokens.js';
import { sendStream } from '../src/platforms/http.js';
import { makeWorld, flat } from './helpers.js';

async function serve(app) {
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

test('signed links: work until they expire; a changed path or signature fails', () => {
  let now = 1_000_000;
  const l = new Links({ secret: 'k', base: () => 'https://b', now: () => now });
  const u = new URL(l.url('/media/watch/v1', 60_000));
  const q = Object.fromEntries(u.searchParams);
  assert.equal(l.check('/media/watch/v1', q), true);
  assert.equal(l.check('/media/watch/v2', q), false);
  assert.equal(l.check('/media/watch/v1', { ...q, s: 'x'.repeat(32) }), false);
  now += 61_000;
  assert.equal(l.check('/media/watch/v1', q), false);
  const st = l.pack({ p: 'youtube', c: 'ch' }, 60_000);
  assert.deepEqual({ ...l.unpack(st), x: undefined }, { p: 'youtube', c: 'ch', x: undefined });
  assert.equal(l.unpack(st.replace(/.$/, (ch) => (ch === 'a' ? 'b' : 'a'))), null);
  assert.equal(new Links({ secret: 'k', base: () => '' }).url('/x', 1000), '', 'no public address yet: no link');
});

async function webWorld() {
  const w = await makeWorld();
  const app = express();
  app.use(webRoutes({ cfg: w.cfg, init: async () => {}, library: w.library, drive: w.drive, tokens: w.tokens, platforms: w.platforms, links: w.links, bot: w.bot, base: () => 'https://bot.example' }));
  const s = await serve(app);
  const local = (url) => url.replace('https://bot.example', s.base);
  return { w, s, local };
}

test('preview: watch page and video bytes need a signed link; Range requests work', async () => {
  const { w, s, local } = await webWorld();
  try {
    const v = await w.video('The door');
    assert.equal((await fetch(`${s.base}/media/watch/${v.id}`)).status, 403);
    // without the web app mounted, a signed watch link sends people on to the video's page in it
    const page = await fetch(local(w.links.url(`/media/watch/${v.id}`, 60_000)), { redirect: 'manual' });
    assert.equal(page.status, 302);
    assert.equal(page.headers.get('location'), `/board/video/${v.id}`);
    assert.equal((await fetch(`${s.base}/media/file/${v.id}`)).status, 403);
    const part = await fetch(local(w.links.url(`/media/file/${v.id}`, 60_000)), { headers: { range: 'bytes=0-99' } });
    assert.equal(part.status, 206);
    assert.equal((await part.arrayBuffer()).byteLength, 100);
    const thumb = await fetch(local(w.links.url(`/media/thumb/${(await w.video('Ep 1')).id}`, 60_000)));
    assert.equal(thumb.status, 200);
  } finally { s.close(); }
});

test('connect: signed link -> platform sign-in -> callback saves the token in the token store, not the Sheet', async () => {
  const { w, s, local } = await webWorld();
  try {
    const ch = await w.channel('Night Tales');
    assert.equal((await fetch(`${s.base}/connect/youtube/${ch.id}`, { redirect: 'manual' })).status, 403);
    const start = await fetch(local(w.links.url(`/connect/youtube/${ch.id}`, 60_000)), { redirect: 'manual' });
    assert.equal(start.status, 302);
    const auth = new URL(start.headers.get('location'));
    assert.equal(auth.searchParams.get('redirect_uri'), 'https://bot.example/oauth/youtube');
    const state = auth.searchParams.get('state');
    assert.equal((await fetch(`${s.base}/oauth/youtube?code=c1&state=bad`)).status, 403);
    const done = await fetch(`${s.base}/oauth/youtube?code=c1&state=${encodeURIComponent(state)}`);
    assert.match(await done.text(), /connected/);
    assert.deepEqual(await w.tokens.get(`youtube:${ch.id}`), { refresh_token: 'rt-c1' });
    assert.equal((await w.channel('Night Tales')).youtube, 'youtube-account');
    assert.doesNotMatch(JSON.stringify(w.backend.tabs), /rt-c1/, 'no token in the Sheet');
    // the group hears about it on the next free reply
    const r = await w.say('Jai', 'help');
    assert.match(flat(r), /YouTube connected for Night Tales/);
    assert.equal(w.client.pushes.length, 0);
  } finally { s.close(); }
});

test('connect: several Facebook Pages -> pick one', async () => {
  const { w, s, local } = await webWorld();
  try {
    w.platforms.facebook.exchange = async () => ({ choices: [{ token: { page_id: 'p1' }, account: 'Page One' }, { token: { page_id: 'p2' }, account: 'Page Two' }] });
    const ch = await w.channel('Cat Facts');
    const start = await fetch(local(w.links.url(`/connect/facebook/${ch.id}`, 60_000)), { redirect: 'manual' });
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const html = await (await fetch(`${s.base}/oauth/facebook?code=c&state=${encodeURIComponent(state)}`)).text();
    const pick = html.match(/href="(\/oauth-pick\/[^"]+\/1)"/)[1];
    assert.match(await (await fetch(s.base + pick)).text(), /Page Two/);
    assert.deepEqual(await w.tokens.get(`facebook:${ch.id}`), { page_id: 'p2' });
    assert.equal((await fetch(s.base + pick)).status, 403, 'one use only');
  } finally { s.close(); }
});

test('board: only people in the team group can sign in; channel edits are checked', async () => {
  const w = await makeWorld();
  w.client.groupMembers = new Map([['Cteam', new Set(['Ujai'])]]);
  const auth = new BoardAuth({ secret: 'x', channelId: '123', members: w.members, verify: async (t) => ({ sub: t }) });
  const app = express();
  app.use(boardRouter({ auth, init: async () => {}, library: w.library }));
  const s = await serve(app);
  try {
    const no = await fetch(`${s.base}/api/board/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idToken: 'Ustranger' }) });
    assert.equal(no.status, 403);
    const ok = await fetch(`${s.base}/api/board/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idToken: 'Ujai' }) });
    assert.equal(ok.status, 200);
    const cookie = ok.headers.get('set-cookie').split(';')[0];
    const st = await (await fetch(`${s.base}/api/board/state`, { headers: { cookie } })).json();
    assert.deepEqual(st.channels.map((c) => c.name), ['Cat Facts', 'Night Tales']);
    const id = st.channels[0].id;
    const bad = await fetch(`${s.base}/api/board/channel`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ id, time: '25:00' }) });
    assert.equal(bad.status, 400);
    await fetch(`${s.base}/api/board/channel`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ id, platforms: ['tiktok', 'nope'], time: '18:00' }) });
    const ch = await w.channel('Cat Facts');
    assert.equal(ch.platforms, 'tiktok');
    assert.equal(ch.time, '18:00');
    assert.equal((await fetch(`${s.base}/api/board/state`)).status, 401);
    assert.equal((await fetch(`${s.base}/board`)).status, 200);
  } finally { s.close(); }
});

test('Secret Manager tokens: one secret, a new version per change, old versions destroyed', async () => {
  const t = new SecretManagerTokens({ project: 'p', secret: 'dekbiz-bot-tokens' });
  const versions = [];
  const destroyed = [];
  t.api = { projects: { secrets: {
    addVersion: async ({ requestBody }) => { versions.push(requestBody.payload.data); return { data: { name: `v${versions.length}` } }; },
    versions: {
      access: async () => { if (!versions.length) throw Object.assign(new Error('nf'), { code: 404 }); return { data: { payload: { data: versions.at(-1) } } }; },
      list: async () => ({ data: { versions: versions.map((_, i) => ({ name: `v${i + 1}` })).filter((v) => !destroyed.includes(v.name)) } }),
      destroy: async ({ name }) => { destroyed.push(name); },
    },
  } } };
  await t.set('youtube:c1', { refresh_token: 'a' });
  await t.set('tiktok:c1', { refresh_token: 'b' });
  await t.set('tiktok:c1', { refresh_token: 'b' }); // same: no new version
  assert.equal(versions.length, 2);
  assert.deepEqual(destroyed, ['v1']);
  assert.deepEqual(JSON.parse(Buffer.from(versions.at(-1), 'base64')), { 'youtube:c1': { refresh_token: 'a' }, 'tiktok:c1': { refresh_token: 'b' } });
  t.cache = null;
  assert.deepEqual(await t.get('youtube:c1'), { refresh_token: 'a' });
});

test('sendStream streams the body with an exact Content-Length', async () => {
  let got = null;
  const server = http.createServer((req, res) => {
    let n = 0;
    req.on('data', (c) => { n += c.length; });
    req.on('end', () => { got = { n, len: req.headers['content-length'], range: req.headers['content-range'] }; res.end('{"id":"ok"}'); });
  });
  await new Promise((r) => server.listen(0, r));
  try {
    const out = await sendStream({ url: `http://127.0.0.1:${server.address().port}/up`, method: 'PUT', body: Readable.from([Buffer.alloc(3000), Buffer.alloc(2000)]), size: 5000, headers: { 'Content-Range': 'bytes 0-4999/5000' } });
    assert.equal(out.data.id, 'ok');
    assert.deepEqual(got, { n: 5000, len: '5000', range: 'bytes 0-4999/5000' });
  } finally { server.close(); }
});

test('privacy and terms pages are public (the platform apps link to them)', async () => {
  const { s } = await webWorld();
  try {
    const p = await fetch(`${s.base}/privacy`);
    assert.equal(p.status, 200);
    assert.match(await p.text(), /privacy policy/);
    assert.equal((await fetch(`${s.base}/terms`)).status, 200);
  } finally { s.close(); }
});
