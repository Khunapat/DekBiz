// Views: read-only numbers of what was published (src/views.js and each platform's stats()).
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { makeWorld } from './helpers.js';
import { loadConfig, viewsAsk } from '../src/config.js';
import { Db, MemoryBackend, SCHEMA } from '../src/sheets.js';
import { parseBig } from '../src/platforms/http.js';
import { makeYoutube } from '../src/platforms/youtube.js';
import { makeTiktok, tiktokScopes } from '../src/platforms/tiktok.js';
import { makeInstagram, metaProblem } from '../src/platforms/instagram.js';
import { makeFacebook, facebookScopes } from '../src/platforms/facebook.js';
import { gainedViews, channelTotals, videoTotals, withSnapshot, statsIdOf, publishIdOf, problemNote, askedFor, VIEWS_KEY, Views } from '../src/views.js';
import { dataBlock, systemPrompt } from '../src/ai/ask.js';
import { boardRouter, makeShell } from '../src/board/routes.js';
import { healthKey } from '../src/health.js';

const at = (bkk, day = '2026-12-01') => new Date(`${day}T${bkk}:00+07:00`);
const cfg = loadConfig({
  YOUTUBE_CLIENT_ID: 'yid', YOUTUBE_CLIENT_SECRET: 'ysec', TIKTOK_CLIENT_KEY: 'tk', TIKTOK_CLIENT_SECRET: 'ts', META_APP_ID: 'fb', META_APP_SECRET: 'fbs',
});
const BIG = '7234567890123456789'; // a TikTok post id: more than JSON numbers can hold exactly

/** fetch that answers by URL pattern (first match). An answer: { body } or { raw } (text as sent), with `http`. Records calls. */
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url: String(url), ...opts });
    for (const [re, answer] of routes) {
      if (re.test(String(url))) {
        const a = typeof answer === 'function' ? answer(String(url), opts) : answer;
        return new Response(a.raw ?? JSON.stringify(a.body ?? a), { status: a.http || 200 });
      }
    }
    return new Response('{"error":{"message":"no route"}}', { status: 404 });
  };
  fn.calls = calls;
  return fn;
}
const item = (key, id, extra = {}) => ({ key, id, url: '', publishId: '', ...extra });

// ---- the Sheet: one keyed write for many rows --------------------------------------------
test('Db.upsertMany: one read, ONE write for all changed rows (only the cells that change), ONE append for new rows', async () => {
  const backend = new MemoryBackend();
  const db = new Db(backend, { ttlMs: 0 });
  await db.init({ Views: SCHEMA.Views });
  await db.insert('Views', [
    { video_id: 'a', platform: 'youtube', views: '10', likes: '1', note: '' },
    { video_id: 'b', platform: 'youtube', views: '20', likes: '2', note: 'keep' },
    { video_id: 'c', platform: 'youtube', views: '30' },
  ]);
  const seen = [];
  const real = backend.setRunsMany.bind(backend);
  backend.setRunsMany = async (t, list) => { seen.push(structuredClone(list)); return real(t, list); };
  const appended = [];
  const realAppend = backend.appendRows.bind(backend);
  backend.appendRows = async (t, rows) => { appended.push(rows.length); return realAppend(t, rows); };
  const before = backend.calls;
  const key = (o) => `${o.video_id}:${o.platform}`;
  const out = await db.upsertMany('Views', key, [
    { video_id: 'a', platform: 'youtube', views: '11', likes: '1' }, // one cell changes
    { video_id: 'b', platform: 'youtube', views: '20', likes: '2' }, // nothing changes
    { video_id: 'c', platform: 'youtube', views: '31', note: 'x' }, // two cells change
    { video_id: 'd', platform: 'tiktok', views: '5' }, // new
    { video_id: 'e', platform: 'tiktok', views: '6' }, // new
  ]);
  assert.deepEqual(out, { updated: 2, added: 2, cells: 3 });
  assert.equal(backend.calls - before, 3, 'one read, one batch write, one append');
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].map((x) => x.row), [2, 4]);
  assert.deepEqual(seen[0][0].runs, [{ start: SCHEMA.Views.indexOf('views'), values: ['11'] }]);
  assert.deepEqual(appended, [2]);
  const rows = await db.all('Views');
  assert.deepEqual(rows.map((r) => [r.video_id, r.views, r.note]), [['a', '11', ''], ['b', '20', 'keep'], ['c', '31', 'x'], ['d', '5', ''], ['e', '6', '']]);
  // nothing changed: no write at all
  const calls = backend.calls;
  assert.deepEqual(await db.upsertMany('Views', key, [{ video_id: 'a', platform: 'youtube', views: '11' }]), { updated: 0, added: 0, cells: 0 });
  assert.equal(backend.calls - calls, 1, 'only the read');
});

test('Db.upsertMany: a missing tab or column writes nothing, quietly', async () => {
  const backend = new MemoryBackend();
  const db = new Db(backend, { ttlMs: 0 });
  await db.init({ Kv: SCHEMA.Kv });
  assert.equal((await db.upsertMany('Views', (o) => o.video_id, [{ video_id: 'a', views: '1' }])).skipped, true);
  await db.init({ Views: ['video_id', 'platform'] }); // an old, narrow tab
  const r = await db.upsertMany('Views', (o) => o.video_id, [{ video_id: 'a', views: '1' }]);
  assert.equal(r.skipped, true);
  assert.deepEqual(backend.tabs.Views, [['video_id', 'platform']]);
});

// ---- platforms ---------------------------------------------------------------------------
test('parseBig keeps long ids exact; JSON.parse would round them', () => {
  const text = `{"data":{"videos":[{"id":${BIG},"view_count":12}]}}`;
  assert.notEqual(String(JSON.parse(text).data.videos[0].id), BIG);
  assert.equal(parseBig(text).data.videos[0].id, BIG);
  assert.equal(parseBig(text).data.videos[0].view_count, 12);
});

test('YouTube stats: videos.list part=statistics, strings to numbers, hidden likes = null (not 0), a missing video gets a note', async () => {
  const fetch = fakeFetch([
    [/oauth2\.googleapis\.com\/token/, { access_token: 'at', expires_in: 3600 }],
    [/youtube\/v3\/videos\?/, { items: [{ id: 'yt1', statistics: { viewCount: '1523', likeCount: '87', commentCount: '4' } }, { id: 'yt2', statistics: { viewCount: '9', commentCount: '0' } }] }],
  ]);
  const yt = makeYoutube({ cfg, fetch });
  const out = await yt.stats({ token: { refresh_token: 'rt' }, items: [item('a', 'yt1'), item('b', 'yt2'), item('c', 'gone1'), item('d', '')] });
  assert.equal(out.problem, null);
  assert.deepEqual(out.got.a, { id: 'yt1', views: 1523, likes: 87, comments: 4, shares: null, note: '' });
  assert.equal(out.got.b.likes, null);
  assert.equal(out.got.b.comments, 0);
  assert.match(out.got.b.note, /Likes hidden/);
  assert.match(out.got.c.note, /did not find/);
  assert.match(out.got.d.note, /No YouTube link/);
  const q = new URL(fetch.calls.find((c) => /videos\?/.test(c.url)).url);
  assert.equal(q.searchParams.get('part'), 'statistics');
  assert.equal(q.searchParams.get('id'), 'yt1,yt2,gone1');
  assert.equal(fetch.calls.filter((c) => /videos\?/.test(c.url)).length, 1, 'one call for up to 50 ids');
});

test('YouTube stats: a missing scope is "permission", a dead token "signin", quota "later" (never thrown)', async () => {
  const kind = async (answer) => {
    const yt = makeYoutube({ cfg, fetch: fakeFetch([[/oauth2/, { access_token: 'at', expires_in: 3600 }], [/videos\?/, answer]]) });
    return (await yt.stats({ token: { refresh_token: 'rt' }, items: [item('a', 'yt1')] })).problem?.kind;
  };
  assert.equal(await kind({ http: 403, body: { error: { code: 403, message: 'Request had insufficient authentication scopes.', errors: [{ reason: 'insufficientPermissions' }] } } }), 'permission');
  assert.equal(await kind({ http: 401, body: { error: { code: 401, message: 'Invalid Credentials', errors: [{ reason: 'authError' }] } } }), 'signin');
  assert.equal(await kind({ http: 403, body: { error: { code: 403, message: 'quota', errors: [{ reason: 'quotaExceeded' }] } } }), 'later');
  const dead = makeYoutube({ cfg, fetch: fakeFetch([[/oauth2/, { http: 400, body: { error: 'invalid_grant' } }]]) });
  assert.equal((await dead.stats({ token: { refresh_token: 'rt' }, items: [item('a', 'yt1')] })).problem.kind, 'signin');
});

test('TikTok stats: video/query with exact 19-digit ids, onToken saves a refreshed token, max 20 ids a call', async () => {
  const ids = [BIG, ...Array.from({ length: 20 }, (_, i) => String(7000000000000000000n + BigInt(i)))];
  const fetch = fakeFetch([
    [/oauth\/token/, { access_token: 'new', refresh_token: 'rt2', expires_in: 86400 }],
    [/video\/query/, (_u, o) => {
      const want = JSON.parse(o.body).filters.video_ids;
      return { raw: `{"data":{"videos":[${want.map((id) => `{"id":${id},"view_count":1520,"like_count":88,"comment_count":3,"share_count":2}`).join(',')}]},"error":{"code":"ok","message":"","log_id":"x"}}` };
    }],
  ]);
  const saved = [];
  const tk = makeTiktok({ cfg, fetch });
  const out = await tk.stats({ token: { refresh_token: 'rt' }, items: ids.map((id, i) => item(`k${i}`, id)), onToken: (t) => saved.push(t) });
  assert.equal(out.problem, null);
  assert.equal(out.got.k0.id, BIG, 'the id is kept exactly, as a string');
  assert.deepEqual({ ...out.got.k0, id: undefined }, { id: undefined, views: 1520, likes: 88, comments: 3, shares: 2, note: '' });
  assert.equal(saved.length, 1, 'the new refresh token is saved');
  assert.equal(saved[0].refresh_token, 'rt2');
  const queries = fetch.calls.filter((c) => /video\/query/.test(c.url));
  assert.equal(queries.length, 2);
  assert.equal(JSON.parse(queries[0].body).filters.video_ids.length, 20);
  assert.match(queries[0].url, /fields=id,view_count,like_count,comment_count,share_count/);
});

test('TikTok stats: an inbox draft publish_id is never queried as a video; scope_not_authorized (HTTP 401) is "permission"', async () => {
  const fetch = fakeFetch([
    [/oauth\/token/, { access_token: 'new', expires_in: 86400 }],
    [/video\/query/, { http: 401, body: { data: {}, error: { code: 'scope_not_authorized', message: 'The user did not authorize the scope required for completing this request.', log_id: 'x' } } }],
  ]);
  const tk = makeTiktok({ cfg, fetch });
  const draft = await tk.stats({ token: { refresh_token: 'rt' }, items: [item('d', 'v_inbox_file~v2.123')] });
  assert.match(draft.got.d.note, /once it is public/);
  assert.equal(fetch.calls.length, 0, 'nothing is asked for a draft');
  const out = await tk.stats({ token: { refresh_token: 'rt' }, items: [item('a', BIG)] });
  assert.equal(out.problem.kind, 'permission');
  assert.deepEqual(out.got, {});
  const bad = makeTiktok({ cfg, fetch: fakeFetch([[/oauth\/token/, { access_token: 'n', expires_in: 9 }], [/video\/query/, { http: 401, body: { error: { code: 'access_token_invalid', message: 'x' } } }]]) });
  assert.equal((await bad.stats({ token: { refresh_token: 'rt' }, items: [item('a', BIG)] })).problem.kind, 'signin');
  const busy = makeTiktok({ cfg, fetch: fakeFetch([[/oauth\/token/, { access_token: 'n', expires_in: 9 }], [/video\/query/, { http: 429, body: { error: { code: 'rate_limit_exceeded', message: 'x' } } }]]) });
  assert.equal((await busy.stats({ token: { refresh_token: 'rt' }, items: [item('a', BIG)] })).problem.kind, 'later');
});

test('TikTok stats: a draft marked public is looked up once by its publish_id (exact post id), at most 5 a call', async () => {
  const fetch = fakeFetch([
    [/oauth\/token/, { access_token: 'new', expires_in: 86400 }],
    [/status\/fetch/, { raw: `{"data":{"status":"PUBLISH_COMPLETE","publicaly_available_post_id":[${BIG}]},"error":{"code":"ok"}}` }],
    [/video\/query/, { raw: `{"data":{"videos":[{"id":"${BIG}","view_count":5}]},"error":{"code":"ok"}}` }],
  ]);
  const tk = makeTiktok({ cfg, fetch });
  const items = Array.from({ length: 7 }, (_, i) => item(`p${i}`, '', { publishId: `v_inbox_file~${i}` }));
  const out = await tk.stats({ token: { refresh_token: 'rt' }, items });
  assert.equal(fetch.calls.filter((c) => /status\/fetch/.test(c.url)).length, 5);
  assert.equal(out.got.p0.id, BIG);
  assert.equal(out.got.p0.views, 5);
  assert.equal(out.got.p6, undefined, 'not tried this time: asked at a later run');
});

test('scopes: reading views is asked for only for the platforms in VIEWS_PERMISSIONS (none by default); TikTok keeps the granted scopes', async () => {
  const keys = { TIKTOK_CLIENT_KEY: 'tk', TIKTOK_CLIENT_SECRET: 'ts', META_APP_ID: 'fb', META_APP_SECRET: 's' };
  const on = loadConfig({ ...keys, VIEWS_PERMISSIONS: 'on' });
  const tk = loadConfig({ ...keys, VIEWS_PERMISSIONS: 'tiktok' });
  // the default asks nothing new: a deploy changes no sign-in screen
  assert.deepEqual(cfg.views.ask, []);
  assert.deepEqual(on.views.ask, ['tiktok', 'instagram', 'facebook']);
  assert.deepEqual(tk.views.ask, ['tiktok']);
  assert.deepEqual(viewsAsk(' TikTok, facebook '), ['tiktok', 'facebook']);
  assert.deepEqual(viewsAsk('off'), []);
  assert.deepEqual(viewsAsk('youtube'), [], 'YouTube needs no extra permission');
  assert.equal(new URL(makeTiktok({ cfg }).authUrl({ redirectUri: 'r', state: 's' })).searchParams.get('scope'), 'user.info.basic,video.upload');
  assert.equal(new URL(makeTiktok({ cfg: tk }).authUrl({ redirectUri: 'r', state: 's' })).searchParams.get('scope'), 'user.info.basic,video.upload,video.list');
  assert.equal(tiktokScopes('direct', true), 'user.info.basic,video.publish,video.list');
  assert.equal(new URL(makeFacebook({ cfg: on }).authUrl({ redirectUri: 'r', state: 's' })).searchParams.get('scope'), 'pages_show_list,pages_manage_posts,pages_read_engagement,read_insights');
  assert.equal(new URL(makeFacebook({ cfg: tk }).authUrl({ redirectUri: 'r', state: 's' })).searchParams.get('scope'), facebookScopes(false), 'only TikTok was switched on');
  assert.equal(new URL(makeFacebook({ cfg }).authUrl({ redirectUri: 'r', state: 's' })).searchParams.get('scope'), facebookScopes(false));
  assert.doesNotMatch(facebookScopes(true), /pages_manage_engagement/);
  assert.match(new URL(makeInstagram({ cfg: on }).authUrl({ redirectUri: 'r', state: 's' })).searchParams.get('scope'), /instagram_manage_insights/);
  assert.doesNotMatch(new URL(makeInstagram({ cfg }).authUrl({ redirectUri: 'r', state: 's' })).searchParams.get('scope'), /insights/);
  // the wording of a missing permission follows the setting: a reconnect helps only when it is asked for
  assert.equal(askedFor(cfg, 'youtube'), true);
  assert.equal(askedFor(cfg, 'tiktok'), false);
  assert.equal(askedFor(tk, 'tiktok'), true);
  assert.equal(problemNote('permission', 'tiktok', false), 'Views for TikTok are not switched on yet');
  assert.equal(problemNote('permission', 'tiktok', true), 'Views need a reconnect: TikTok did not allow reading views yet');
  const fetch = fakeFetch([
    [/oauth\/token/, { access_token: 'at', refresh_token: 'rt', open_id: 'o', expires_in: 86400, scope: 'user.info.basic,video.upload' }],
    [/user\/info/, { data: { user: { display_name: 'Tales' } } }],
  ]);
  const { token } = await makeTiktok({ cfg, fetch }).exchange({ code: 'c', redirectUri: 'r' });
  assert.equal(token.scope, 'user.info.basic,video.upload', 'what the person allowed is kept (here: no video.list)');
});

test('Meta errors are sorted by code and subcode only, never by the message', () => {
  const e = (code, sub, message = 'The user hasn\'t authorized the application to perform this action') => ({ message, status: 400, body: { error: { code, error_subcode: sub, type: 'OAuthException', message } } });
  assert.equal(metaProblem(e(10)).kind, 'permission');
  assert.equal(metaProblem(e(200)).kind, 'permission', 'an "authorized" message is still only a permission');
  assert.equal(metaProblem(e(283)).kind, 'permission');
  assert.equal(metaProblem(e(190)).kind, 'signin');
  assert.equal(metaProblem(e(190, 2069032)).kind, 'error', 'wrong kind of token, not a dead one');
  assert.equal(metaProblem(e(102)).kind, 'signin');
  assert.equal(metaProblem(e(1, 460)).kind, 'signin');
  assert.equal(metaProblem(e(80002)).kind, 'later');
  assert.equal(metaProblem(e(4)).kind, 'later');
  assert.equal(metaProblem(e(100, 33)).kind, 'gone');
  assert.equal(metaProblem({ message: 'network error', retry: true }).kind, 'later');
});

test('Instagram stats: likes, comments and total_views_count; an unknown field is asked again without it; insights as the fallback', async () => {
  const fetch = fakeFetch([
    [/\/111\?.*total_views_count/, { id: '111', like_count: 12, comments_count: 3, total_views_count: 1543 }],
    [/\/222\?.*total_views_count/, { http: 400, body: { error: { code: 100, message: '(#100) Tried accessing nonexisting field (total_views_count)' } } }],
    [/\/222\?/, { id: '222', comments_count: 1 }],
    [/\/222\/insights/, { data: [{ name: 'views', period: 'lifetime', values: [{ value: 77 }] }] }],
    [/\/333\?/, { id: '333', like_count: 0, comments_count: 0 }],
    [/\/333\/insights/, { data: [] }],
  ]);
  const ig = makeInstagram({ cfg, fetch });
  const out = await ig.stats({ token: { ig_user_id: '9', page_id: '8', access_token: 'pt' }, items: [item('a', '111'), item('b', '222'), item('c', '333')] });
  assert.equal(out.problem, null);
  assert.deepEqual(out.got.a, { id: '111', views: 1543, likes: 12, comments: 3, shares: null, note: '' });
  assert.equal(out.got.b.views, 77);
  assert.equal(out.got.b.likes, null, 'a hidden like count is unknown, not 0');
  assert.match(out.got.b.note, /Likes hidden/);
  assert.equal(out.got.c.likes, 0, 'a real 0 stays 0');
  assert.equal(out.got.c.views, null, 'no insight yet: not 0');
  assert.match(out.got.c.note, /not available yet/);
  assert.ok(fetch.calls.some((c) => /\/333\?.*fields=like_count%2Ccomments_count&/.test(c.url)), 'after a refused field, the next post is asked without it');
});

test('Instagram / Facebook stats: a missing insights permission (code 10 / 200) keeps likes and says "permission"', async () => {
  const igFetch = fakeFetch([
    [/\/111\?/, { id: '111', like_count: 5, comments_count: 2 }],
    [/\/111\/insights/, { http: 400, body: { error: { code: 10, message: '(#10) Application does not have permission for this action', type: 'OAuthException' } } }],
    [/\/112\?/, { id: '112', like_count: 6, comments_count: 1 }],
  ]);
  const ig = await makeInstagram({ cfg, fetch: igFetch }).stats({ token: { ig_user_id: '9', access_token: 'pt' }, items: [item('a', '111'), item('b', '112')] });
  assert.equal(ig.problem.kind, 'permission');
  assert.deepEqual([ig.got.a.likes, ig.got.a.views, ig.got.b.likes], [5, null, 6]);
  assert.equal(igFetch.calls.filter((c) => /insights/.test(c.url)).length, 1, 'insights are not asked again once refused');

  const fbFetch = fakeFetch([
    [/\/555\?.*likes/, { likes: { data: [], summary: { total_count: 12 } }, comments: { data: [], summary: { total_count: 3 } }, id: '555' }],
    [/\/555\/video_insights/, { http: 403, body: { error: { code: 200, message: '(#200) Permissions error', type: 'OAuthException' } } }],
  ]);
  const fb = await makeFacebook({ cfg, fetch: fbFetch }).stats({ token: { page_id: '1', access_token: 'pt' }, items: [item('a', '555')] });
  assert.equal(fb.problem.kind, 'permission');
  assert.deepEqual(fb.got.a, { id: '555', views: null, likes: 12, comments: 3, shares: null, note: '' });
  const call = fbFetch.calls.find((c) => /video_insights/.test(c.url)).url;
  assert.match(call, /metric=blue_reels_play_count/);
  assert.match(call, /period=lifetime/);
  assert.doesNotMatch(fbFetch.calls.map((c) => c.url).join(' '), /[?&]ids=/, 'no multi-id requests (removed by Meta)');
});

test('Facebook stats: plays from video_insights; an empty answer is "not yet", never 0; a dead token stops the channel', async () => {
  const fetch = fakeFetch([
    [/\/555\?/, { likes: { summary: { total_count: 2 } }, comments: { summary: { total_count: 0 } } }],
    [/\/555\/video_insights/, { data: [{ name: 'blue_reels_play_count', period: 'lifetime', values: [{ value: 940 }] }] }],
    [/\/666\?/, { likes: { summary: { total_count: 1 } }, comments: { summary: { total_count: 0 } } }],
    [/\/666\/video_insights/, { data: [] }],
  ]);
  const out = await makeFacebook({ cfg, fetch }).stats({ token: { page_id: '1', access_token: 'pt' }, items: [item('a', '555'), item('b', '666'), item('c', '')] });
  assert.equal(out.got.a.views, 940);
  assert.equal(out.got.b.views, null);
  assert.match(out.got.b.note, /not available yet/);
  assert.match(out.got.c.note, /No Facebook reel id/);
  const dead = fakeFetch([[/./, { http: 400, body: { error: { code: 190, error_subcode: 463, message: 'expired', type: 'OAuthException' } } }]]);
  const r = await makeFacebook({ cfg, fetch: dead }).stats({ token: { page_id: '1', access_token: 'pt' }, items: [item('a', '555'), item('b', '666')] });
  assert.equal(r.problem.kind, 'signin');
  assert.equal(dead.calls.length, 1, 'stops at the first sign-in problem');
});

// ---- pure helpers ----------------------------------------------------------------------------
test('statsIdOf: the id the numbers are read with; never a TikTok publish_id', () => {
  assert.equal(statsIdOf('youtube', { remote_id: 'abc123def45' }), 'abc123def45');
  assert.equal(statsIdOf('youtube', { remote_id: '', url: 'https://youtube.com/shorts/abc123def45' }), 'abc123def45');
  assert.equal(statsIdOf('tiktok', { remote_id: 'v_inbox_file~v2.1', url: '' }), '');
  assert.equal(statsIdOf('tiktok', { remote_id: 'v_inbox_file~v2.1', url: `https://www.tiktok.com/@tales/video/${BIG}?lang=en` }), BIG);
  assert.equal(statsIdOf('tiktok', { remote_id: BIG }), BIG);
  assert.equal(statsIdOf('tiktok', { remote_id: '', url: `https://www.tiktok.com/embed/v2/${BIG}` }), BIG);
  assert.equal(statsIdOf('tiktok', { remote_id: 'v_inbox_file~1' }, { remote_id: BIG }), BIG, 'found earlier (Views row)');
  assert.equal(statsIdOf('facebook', { remote_id: '', url: 'https://www.facebook.com/reel/12345' }), '12345');
  assert.equal(statsIdOf('instagram', { remote_id: '1789' }), '1789');
});

test('day-by-day record: today\'s number replaces today\'s, older than 35 days is dropped', () => {
  const cell = JSON.stringify({ '2026-10-01': 1, '2026-10-30': 5, '2026-12-01': 9 });
  assert.equal(withSnapshot(cell, '2026-12-01', 12), '{"2026-10-30":5,"2026-12-01":12}');
  assert.equal(withSnapshot('', '2026-12-01', 3), '{"2026-12-01":3}');
  assert.equal(withSnapshot('not json', '2026-12-01', 3), '{"2026-12-01":3}');
});

test('gainedViews / channelTotals: inside the window all views; else minus the record at the start; partial windows say since when', () => {
  const today = '2026-12-10';
  const daily = JSON.stringify({ '2026-11-25': 100, '2026-12-01': 400, '2026-12-03': 600, '2026-12-10': 1000 });
  const old = { video_id: 'o', views: '1000', published_at: '2026-10-01T06:00:00Z', daily };
  // 7 days: start = 12-03 (600) -> 400 gained
  assert.deepEqual(gainedViews(old, { today, days: 7 }), { gained: 400, since: null });
  // 30 days: start = 11-10, no record that old -> minus the earliest (11-25), partial
  assert.deepEqual(gainedViews(old, { today, days: 30 }), { gained: 900, since: '2026-11-25' });
  // 8 days: start = 12-02 -> the latest record before it (12-01: 400)
  assert.deepEqual(gainedViews(old, { today, days: 8 }), { gained: 600, since: null });
  const fresh = { video_id: 'n', views: '50', published_at: '2026-12-08T06:00:00Z', daily: '{"2026-12-10":50}' };
  assert.deepEqual(gainedViews(fresh, { today, days: 7 }), { gained: 50, since: null }, 'published inside the window: all of it');
  assert.deepEqual(gainedViews({ views: '', daily }, { today, days: 7 }), { gained: null, since: null }, 'no number: unknown');
  const t = channelTotals([old, fresh, { views: '' }], { today, dayOf: (iso) => iso.slice(0, 10) });
  assert.deepEqual(t, { d7: 450, d30: 950, since7: null, since30: '2026-11-25', known: 2 });
  // nothing known is "â€“" on the web, never 0
  assert.deepEqual(channelTotals([{ views: '' }], { today, dayOf: (iso) => iso.slice(0, 10) }), { d7: null, d30: null, since7: null, since30: null, known: 0 });
  const vt = videoTotals([{ video_id: 'a', platform: 'youtube', views: '' }, { video_id: 'b', platform: 'youtube', views: '0' }], { today });
  assert.equal(vt.a.total, null);
  assert.equal(vt.a.d30, null);
  assert.equal(vt.b.total, 0, 'a real 0 stays 0');
});

// ---- the hourly run --------------------------------------------------------------------------
async function postedWorld({ tiktok = null } = {}) {
  const w = await makeWorld();
  await w.connect('Night Tales');
  if (tiktok) {
    const real = w.platforms.tiktok.upload;
    w.platforms.tiktok.upload = async (a) => ({ ...(await real(a)), ...tiktok });
  }
  w.setNow(at('08:00'));
  await w.scheduler.tick();
  const door = await w.video('The door');
  await w.tap('Kiak', await w.approveTap(door.id));
  return { w, door };
}
const viewRows = async (w) => w.db.all('Views', { fresh: true });

test('hourly run: published posts get their numbers in the Views tab, quietly (no log row, no push, one write)', async () => {
  const { w, door } = await postedWorld();
  w.setNow(at('13:00'));
  let upserts = 0;
  const real = w.db.upsertMany.bind(w.db);
  w.db.upsertMany = async (...a) => { upserts++; return real(...a); };
  const out = await w.scheduler.tick();
  assert.equal(out.views.checked, 4);
  assert.equal(upserts, 1, 'one write for the whole run');
  const rows = await viewRows(w);
  assert.deepEqual(rows.map((r) => r.platform).sort(), ['facebook', 'instagram', 'tiktok', 'youtube']);
  const yt = rows.find((r) => r.platform === 'youtube');
  assert.equal(yt.video_id, door.id);
  assert.equal(yt.views, '100');
  assert.equal(yt.shares, '', 'a number the platform did not give is an empty cell, not 0');
  assert.equal(yt.daily, '{"2026-12-01":100}');
  assert.equal(yt.remote_id, `r-${door.id}`);
  const last = await w.db.kvGet(VIEWS_KEY);
  assert.equal(last.at, at('13:00').toISOString());
  assert.deepEqual(last.problems, {});
  // the next hours: numbers are read again (posted today: every hour), nothing is logged or pushed
  const logs = (await w.log()).length;
  const pushes = w.client.pushes.length;
  for (const h of ['14:00', '15:00']) { w.setNow(at(h)); await w.scheduler.tick(); }
  assert.equal((await w.log()).length, logs, 'a quiet hourly check writes nothing to the log');
  assert.equal(w.client.pushes.length, pushes, 'no push');
  assert.equal(upserts, 3);
  assert.equal((await viewRows(w)).find((r) => r.platform === 'youtube').views, '300');
  assert.equal((await viewRows(w)).length, 4, 'updated in place');
  assert.deepEqual(w.care ? await w.care.attention().then((a) => a.filter((x) => /view/i.test(x.text))) : [], [], 'nothing in "needs attention"');
});

test('freshness: a post of the last 3 days is read hourly, an older one every 6 hours; a run in between reads nothing', async () => {
  const { w } = await postedWorld();
  w.setNow(at('13:00')); await w.scheduler.tick();
  const calls = () => w.platforms.youtube.statsCalls.length;
  assert.equal(calls(), 1);
  w.setNow(at('13:30')); await w.views.refresh();
  assert.equal(calls(), 1, 'read 30 minutes ago: not yet');
  w.setNow(new Date(at('14:00').getTime() - 3000)); await w.views.refresh();
  assert.equal(calls(), 2, 'the hourly check a few seconds early still counts as an hour');
  // four days later: every 6 hours
  w.setNow(at('09:00', '2026-12-05')); await w.views.refresh();
  assert.equal(calls(), 3);
  w.setNow(at('12:00', '2026-12-05')); await w.views.refresh();
  assert.equal(calls(), 3, 'older than 3 days: not after 3 hours');
  w.setNow(at('15:00', '2026-12-05')); await w.views.refresh();
  assert.equal(calls(), 4);
  // older than VIEWS_DAYS (60): not read any more
  w.setNow(at('15:00', '2027-02-10')); await w.views.refresh();
  assert.equal(calls(), 4);
});

test('time budget: a run stops when its time is up; the rest is read at the next run', async () => {
  const { w } = await postedWorld();
  w.setNow(at('13:00'));
  const real = w.views.refresh.bind(w.views);
  w.views.refresh = async () => null; // the upload run without views
  await w.scheduler.tick();
  w.views.refresh = real;
  let clock = 0;
  w.views.timer = () => clock;
  for (const p of Object.values(w.platforms)) { const s = p.stats.bind(p); p.stats = async (a) => { clock += 50_000; return s(a); }; }
  const out = await w.views.refresh({ deadlineMs: 90_000 });
  assert.equal(out.checked, 2, 'two platforms fit in 90 s, then it stops');
  assert.equal((await viewRows(w)).length, 2);
  clock = 0;
  const next = await w.views.refresh({ deadlineMs: 90_000 });
  assert.equal(next.checked, 2, 'the two left are read next time (the longest-waiting first)');
  assert.equal((await viewRows(w)).length, 4);
});

test('only changed cells are written: a run with the same numbers writes only the time it read them', async () => {
  const { w } = await postedWorld();
  w.setNow(at('13:00')); await w.scheduler.tick();
  for (const p of Object.values(w.platforms)) p.seen = Object.fromEntries(Object.keys(p.seen).map((k) => [k, 0])); // same numbers again
  const batches = [];
  const real = w.backend.setRunsMany.bind(w.backend);
  w.backend.setRunsMany = async (t, list) => { batches.push(list); return real(t, list); };
  w.setNow(at('14:00')); await w.views.refresh();
  assert.equal(batches.length, 1);
  const col = SCHEMA.Views.indexOf('fetched_at');
  const tried = SCHEMA.Views.indexOf('tried_at');
  for (const r of batches[0]) assert.deepEqual(r.runs.map((x) => x.start), [col, tried], 'only fetched_at and tried_at changed');
});

test('a TikTok inbox draft is never read and never shown; once public with its link, the exact post id is used', async () => {
  const { w, door } = await postedWorld({ tiktok: { url: '', privacy: 'draft', remoteId: 'v_inbox_file~v2.555' } });
  w.setNow(at('13:00')); await w.scheduler.tick();
  assert.equal(w.platforms.tiktok.statsCalls.length, 0, 'a draft is not asked for numbers');
  assert.equal((await viewRows(w)).some((r) => r.platform === 'tiktok'), false);
  // someone published it in TikTok and pasted the link
  w.setNow(at('15:10'));
  const r = await w.actions.markPublic(door.id, 'tiktok', 'Best', 'web', { url: `https://www.tiktok.com/@tales/video/${BIG}` });
  assert.equal(r.ok, true);
  let asked = null;
  const fake = w.platforms.tiktok.stats.bind(w.platforms.tiktok);
  w.platforms.tiktok.stats = async (a) => { asked = a.items; return fake(a); };
  await w.views.refresh();
  assert.equal(asked.length, 1);
  assert.equal(asked[0].id, BIG);
  const row = (await viewRows(w)).find((x) => x.platform === 'tiktok');
  assert.equal(row.remote_id, BIG, 'kept as an exact string in the Sheet');
  assert.equal((await w.library.uploads(door.id)).find((u) => u.platform === 'tiktok').remote_id, 'v_inbox_file~v2.555', 'the upload row keeps its publish_id');
});

test('TikTok without the video.list permission (HTTP 401 scope_not_authorized): a note, NOT a broken sign-in', async () => {
  const { w, door } = await postedWorld({ tiktok: { remoteId: BIG, url: `https://www.tiktok.com/embed/v2/${BIG}` } });
  const fetch = fakeFetch([
    [/oauth\/token/, { access_token: 'new', refresh_token: 'rt2', expires_in: 86400 }],
    [/video\/query/, { http: 401, body: { data: {}, error: { code: 'scope_not_authorized', message: 'The user did not authorize the scope required for completing this request.' } } }],
  ]);
  w.platforms.tiktok.stats = makeTiktok({ cfg, fetch }).stats;
  w.setNow(at('13:00')); await w.scheduler.tick();
  const ch = await w.channel('Night Tales');
  const row = (await viewRows(w)).find((x) => x.platform === 'tiktok');
  assert.equal(row.video_id, door.id);
  // VIEWS_PERMISSIONS does not ask TikTok (the default): a reconnect would not help, so the note says so
  assert.equal(row.note, 'Views for TikTok are not switched on yet');
  assert.equal(row.views, '');
  assert.equal(row.fetched_at, '', 'no numbers were read');
  assert.equal(row.tried_at, at('13:00').toISOString(), 'but it was asked: not again every hour');
  assert.equal(await w.db.kvGet(healthKey('tiktok', ch.id)), null, 'the account is not marked broken');
  assert.equal((await w.log()).some((x) => x.action === 'sign_in_problem'), false);
  assert.deepEqual((await w.care.accountsOf(ch)).tiktok.state, 'ok');
  assert.equal((await w.db.kvGet(VIEWS_KEY)).problems[`${ch.id}:tiktok`], 'permission');
  assert.equal((await w.tokens.get(`tiktok:${ch.id}`)).refresh_token, 'rt2', 'the refreshed token was saved');
  // the other platforms still got their numbers
  assert.equal((await viewRows(w)).find((x) => x.platform === 'youtube').views, '100');
});

test('Facebook without read_insights (code 200): a "reconnect" note, likes and comments kept', async () => {
  const { w } = await postedWorld();
  const real = w.platforms.facebook.upload;
  w.platforms.facebook.upload = async (a) => ({ ...(await real(a)), remoteId: '555' });
  const fetch = fakeFetch([
    [/\/555\?/, { likes: { summary: { total_count: 12 } }, comments: { summary: { total_count: 3 } } }],
    [/video_insights/, { http: 400, body: { error: { code: 200, message: '(#200) Permissions error', type: 'OAuthException' } } }],
  ]);
  w.platforms.facebook.stats = makeFacebook({ cfg, fetch }).stats;
  w.cfg.views.ask = ['facebook']; // VIEWS_PERMISSIONS=facebook: connecting asks for read_insights, so a reconnect helps
  w.setNow(at('13:00')); await w.scheduler.tick();
  const row = (await viewRows(w)).find((x) => x.platform === 'facebook');
  assert.deepEqual([row.likes, row.comments, row.views], ['12', '3', '']);
  assert.equal(row.note, 'Views need a reconnect: Facebook did not allow reading views yet');
  assert.equal(await w.db.kvGet(healthKey('facebook', (await w.channel('Night Tales')).id)), null);
});

test('a hidden like count is an empty cell, never 0; no token is a note, not a request', async () => {
  const { w } = await postedWorld();
  w.platforms.instagram.stats = async ({ items }) => ({ got: Object.fromEntries(items.map((it) => [it.key, { id: it.id, views: 40, likes: null, comments: 2, shares: null, note: 'Likes hidden by the account' }])), problem: null });
  const ch = await w.channel('Night Tales');
  w.setNow(at('13:00'));
  const realRefresh = w.views.refresh.bind(w.views);
  w.views.refresh = async () => null;
  await w.scheduler.tick();
  w.views.refresh = realRefresh;
  await w.tokens.del(`youtube:${ch.id}`);
  await w.views.refresh();
  const rows = await viewRows(w);
  const ig = rows.find((x) => x.platform === 'instagram');
  assert.deepEqual([ig.views, ig.likes, ig.comments, ig.note], ['40', '', '2', 'Likes hidden by the account']);
  const yt = rows.find((x) => x.platform === 'youtube');
  assert.equal(w.platforms.youtube.statsCalls.length, 0);
  assert.deepEqual([yt.views, yt.fetched_at, yt.note], ['', '', problemNote('none', 'youtube')]);
});

test('practice mode, dry runs, private posts and removed channels are never read', async () => {
  const { w } = await postedWorld({ tiktok: { privacy: 'SELF_ONLY' } });
  const ch = await w.channel('Night Tales');
  await w.library.updateChannel(ch.id, { practice: 'yes' });
  w.setNow(at('13:00')); await w.scheduler.tick();
  // the 13:00 run was in practice mode: nothing was really sent, so nothing is read
  assert.equal((await viewRows(w)).length, 0);
  assert.equal(Object.values(w.platforms).reduce((n, p) => n + p.statsCalls.length, 0), 0);
  await w.library.updateChannel(ch.id, { practice: '' });
  const later = (time) => new Views({ db: w.db, library: w.library, tokens: w.tokens, platforms: w.platforms, cfg: w.cfg, now: () => at(time) });
  // the same rows as a real run would leave them: YouTube public, TikTok private (SELF_ONLY), Instagram a dry run
  const set = (p, patch) => w.db.updateWhere('Uploads', (u) => u.platform === p, patch);
  await set('youtube', { privacy: 'public', error: '' });
  await set('tiktok', { privacy: 'SELF_ONLY', error: '' });
  await set('instagram', { privacy: '', error: 'dry run' });
  await set('facebook', { privacy: 'practice', error: 'practice' });
  assert.equal((await later('14:00').refresh()).checked, 1, 'only the public YouTube post');
  assert.equal(w.platforms.tiktok.statsCalls.length + w.platforms.instagram.statsCalls.length + w.platforms.facebook.statsCalls.length, 0);
  // a channel someone removed (Channels.removed_at, Settings > Remove this channel): nothing more is read
  await w.db.update('Channels', 'id', ch.id, { removed_at: '2026-12-01T15:00:00Z' });
  assert.equal((await later('16:00').refresh()).checked, 0);
  assert.equal(w.platforms.youtube.statsCalls.length, 1);
});

test('without the Views tab (an older Sheet) a run does nothing, quietly', async () => {
  const { w } = await postedWorld();
  delete w.backend.tabs.Views;
  w.setNow(at('13:00'));
  const out = await w.scheduler.tick();
  assert.equal(out.uploads.uploaded, 1);
  assert.match(out.views.skipped, /no Views tab/);
});

test('daily summary row: views gained this week per channel (no new card, no push)', async () => {
  const { w } = await postedWorld();
  w.setNow(at('13:00')); await w.scheduler.tick();
  w.setNow(at('14:00')); await w.scheduler.tick();
  w.setNow(at('08:00', '2026-12-02')); await w.scheduler.tick();
  const row = (await w.log()).filter((r) => r.action === 'daily_summary').at(-1);
  // YouTube, Instagram, Facebook 200 each (read at 13:00 and 14:00; the 08:00 run reads after
  // the summary); TikTok 100: the fake's id is a publish_id, looked up at most every 6 hours
  assert.match(row.detail, /Views gained in the last 7 days: Night Tales 700\./);
});

// ---- the web and the AI -------------------------------------------------------------------
async function web(w) {
  const shell = makeShell({ brand: w.brand, liffId: '' });
  const auth = { login: async () => ({ cookie: 'c', member: { name: 'Jai' } }), cookieHeader: () => 'x=1', member: async () => ({ uid: 'Ujai', name: 'Jai' }) };
  const app = express();
  app.use(boardRouter({ auth, init: async () => {}, library: w.library, brand: w.brand, cfg: w.cfg, actions: w.actions, activity: w.activity, care: w.care, links: w.links, line: w.line, ai: w.ai, members: w.members, shell }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { get: (p) => fetch(base + p).then((r) => r.json()), close: () => server.close() };
}

test('web: /api/board/state has the views of published posts only (a TikTok draft has none), per channel 7/30 days', async () => {
  const { w, door } = await postedWorld({ tiktok: { url: '', privacy: 'draft', remoteId: 'v_inbox_file~1' } });
  w.setNow(at('13:00')); await w.scheduler.tick();
  w.setNow(at('14:00')); await w.scheduler.tick();
  // a row a person turned back into a draft (or the Sheet says draft) never shows its old numbers
  await w.db.insert('Views', { video_id: door.id, platform: 'tiktok', channel_id: door.channel_id, views: '999', fetched_at: at('14:00').toISOString() });
  const t = await web(w);
  try {
    const s = await t.get('/api/board/state');
    const v = s.views.videos[door.id];
    assert.deepEqual(Object.keys(v.platforms).sort(), ['facebook', 'instagram', 'youtube']);
    assert.equal(v.total, 600);
    assert.deepEqual(v.platforms.youtube, { views: 200, likes: 20, comments: 2, shares: null, at: at('14:00').toISOString(), note: '' });
    const ch = s.views.channels[door.channel_id];
    assert.deepEqual({ d7: ch.d7, d30: ch.d30, since7: ch.since7, top: ch.top }, { d7: 600, d30: 600, since7: null, top: [door.id] });
    assert.equal(s.views.checkedAt, at('14:00').toISOString());
    assert.deepEqual(s.views.notes, []);
    assert.doesNotMatch(JSON.stringify(s.views), /999/);
    const d = await t.get(`/api/board/video/${door.id}`);
    assert.equal(d.views.total, 600);
    assert.equal(d.views.platforms.tiktok, undefined, 'the draft has no views');
    const st = await t.get('/api/board/status');
    assert.equal(st.views.at, 'Today 14:00');
    assert.deepEqual(st.views.problems, []);
  } finally { t.close(); }
});

test('web: a permission problem shows as a note for the channel and on the Help status', async () => {
  const { w } = await postedWorld();
  w.platforms.instagram.statsProblem = { kind: 'permission', text: '(#10)' };
  w.setNow(at('13:00')); await w.scheduler.tick();
  const ch = await w.channel('Night Tales');
  const t = await web(w);
  try {
    const s = await t.get('/api/board/state');
    assert.deepEqual(s.views.notes, [{ channelId: ch.id, platform: 'instagram', kind: 'permission', text: 'Views for Instagram are not switched on yet' }]);
    const st = await t.get('/api/board/status');
    assert.deepEqual(st.views.problems.map((p) => [p.channel, p.platform, p.kind, p.text]), [['Night Tales', 'Instagram', 'permission', 'Views for Instagram are not switched on yet']]);
    // switched on (VIEWS_PERMISSIONS=instagram): now a reconnect is what helps
    w.cfg.views.ask = ['instagram'];
    assert.match((await t.get('/api/board/state')).views.notes[0].text, /^Views need a reconnect: Instagram/);
  } finally { t.close(); }
});

test('web page: views on published rows only, a plain line for TikTok drafts, a Views tab, and every value escaped', async () => {
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(new URL('../board/index.html', import.meta.url), 'utf8');
  assert.match(html, /l\.key === 'published' \? viewsHtml\(/);
  assert.match(html, /Views show once it is public and its link is known\./);
  assert.match(html, /\['views', 'Views'\]/);
  assert.match(html, /Top videos \(30 days\)/);
  assert.match(html, /Views this week/);
  assert.match(html, /views, last 7 days/);
  assert.match(html, /toLocaleString\('en-US'\)/);
});

test('AI: views only on a published platform line; drafts have none; the prompt says so', async () => {
  const { w, door } = await postedWorld({ tiktok: { url: '', privacy: 'draft', remoteId: 'v_inbox_file~1' } });
  w.setNow(at('13:00')); await w.scheduler.tick();
  const data = await w.library.aiData();
  data.views.push({ video_id: door.id, platform: 'tiktok', views: '777' }); // must never show for the draft
  const block = dataBlock(data);
  const line = block.split('\n').find((l) => l.includes('The door'));
  assert.match(line, /YouTube: Published; posted at [^/]*; 100 views, 10 likes, 1 comments/);
  assert.doesNotMatch(line, /777/);
  assert.match(line, /TikTok: Draft delivered[^/]*NOT confirmed public$|TikTok: Draft delivered[^/]*NOT confirmed public \//);
  assert.match(systemPrompt('Helper'), /Views exist only for published posts/);
});

// ---- review fixes: retries, stale problems, ids ------------------------------------------------
test('TikTok ids: a pasted public link wins over a stored id; any published publish_id may be looked up', () => {
  assert.equal(statsIdOf('tiktok', { remote_id: '7350123456789012000', url: `https://www.tiktok.com/@tales/video/${BIG}` }), BIG, 'a person\'s link is the post itself');
  assert.equal(statsIdOf('tiktok', { remote_id: BIG, url: 'https://www.tiktok.com/embed/v2/1' }), BIG, 'a stored id before an embed link');
  assert.equal(statsIdOf('tiktok', { remote_id: 'v_inbox_file~1', url: `https://www.tiktok.com/embed/v2/${BIG}` }), BIG);
  assert.equal(statsIdOf('tiktok', { remote_id: 'v_inbox_file~1', url: '' }, { remote_id: BIG }), BIG, 'one found earlier');
  assert.equal(statsIdOf('tiktok', { remote_id: 'v_inbox_file~1', url: '' }), '');
  assert.equal(publishIdOf('tiktok', { remote_id: 'v_inbox_file~2' }), 'v_inbox_file~2', 'no published_at needed');
  assert.equal(publishIdOf('tiktok', { remote_id: BIG }), '');
  assert.equal(publishIdOf('youtube', { remote_id: 'abc' }), '');
});

test('a busy platform keeps the views from before, and is asked again at the next hourly check', async () => {
  const { w } = await postedWorld();
  w.setNow(at('13:00')); await w.scheduler.tick();
  // an older post: read every 6 hours, so due again at 19:00
  await w.db.updateWhere('Views', (r) => r.platform === 'instagram', { published_at: '2026-11-20T06:00:00.000Z' });
  await w.db.updateWhere('Uploads', (u) => u.platform === 'instagram', { published_at: '2026-11-20T06:00:00.000Z' });
  const before = (await viewRows(w)).find((x) => x.platform === 'instagram');
  assert.equal(before.views, '100');
  // at 19:00 likes come back, the views part is busy (Meta code 4 / 17 / 613: "later")
  const real = w.platforms.instagram.stats;
  w.platforms.instagram.stats = async ({ items }) => ({ got: Object.fromEntries(items.map((it) => [it.key, { id: it.id, views: null, likes: 50, comments: 5, shares: null, note: '' }])), problem: { kind: 'later', text: 'busy' } });
  w.setNow(at('19:00')); await w.views.refresh();
  const row = (await viewRows(w)).find((x) => x.platform === 'instagram');
  assert.deepEqual([row.views, row.likes, row.comments], ['100', '50', '5'], 'the views from before are kept, the new likes written');
  assert.equal(row.fetched_at, before.fetched_at, 'not counted as read');
  assert.equal(row.tried_at, before.tried_at, 'not counted as asked');
  assert.equal(row.note, '');
  // so it is asked again at 20:00, not 6 hours later
  w.platforms.instagram.stats = real;
  const calls = w.platforms.instagram.statsCalls.length;
  w.setNow(at('20:00')); await w.views.refresh();
  assert.equal(w.platforms.instagram.statsCalls.length, calls + 1, 'asked again');
  assert.equal((await viewRows(w)).find((x) => x.platform === 'instagram').fetched_at, at('20:00').toISOString());
});

test('a permission problem with no numbers moves only tried_at: asked again after the usual wait, never every hour', async () => {
  const { w } = await postedWorld();
  w.platforms.instagram.statsProblem = { kind: 'permission', text: '(#10)' };
  w.setNow(at('13:00')); await w.scheduler.tick();
  const row = (await viewRows(w)).find((x) => x.platform === 'instagram');
  assert.equal(row.fetched_at, '');
  assert.equal(row.tried_at, at('13:00').toISOString());
  assert.equal(row.note, 'Views for Instagram are not switched on yet');
});

test('a problem kept for a platform that has nothing to read any more is dropped (no stale line on Help)', async () => {
  const { w } = await postedWorld();
  w.platforms.instagram.statsProblem = { kind: 'permission', text: '(#10)' };
  w.setNow(at('13:00')); await w.scheduler.tick();
  const ch = await w.channel('Night Tales');
  assert.equal((await w.db.kvGet(VIEWS_KEY)).problems[`${ch.id}:instagram`], 'permission');
  // Instagram is switched off for the whole system (no Meta app keys any more): nothing is read there
  w.platforms.instagram.configured = () => false;
  w.setNow(at('14:00')); await w.views.refresh();
  assert.equal((await w.db.kvGet(VIEWS_KEY)).problems[`${ch.id}:instagram`], undefined);
});

test('daily summary row: a removed channel is left out', async () => {
  const { w } = await postedWorld();
  w.setNow(at('13:00')); await w.scheduler.tick();
  assert.match(await w.views.weekLine(), /^Night Tales \d/);
  const ch = await w.channel('Night Tales');
  await w.db.update('Channels', 'id', ch.id, { removed_at: at('13:30').toISOString(), removed_by: 'Jai' });
  assert.equal(await w.views.weekLine(), '');
});
