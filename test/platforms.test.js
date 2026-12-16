import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { loadConfig } from '../src/config.js';
import { makeYoutube, cleanTitle } from '../src/platforms/youtube.js';
import { makeTiktok, chunkPlan } from '../src/platforms/tiktok.js';
import { makeInstagram } from '../src/platforms/instagram.js';
import { makeFacebook } from '../src/platforms/facebook.js';
import { captionOf } from '../src/platforms/http.js';
import { FakeDrive } from './helpers.js';

const cfg = loadConfig({
  YOUTUBE_CLIENT_ID: 'yid', YOUTUBE_CLIENT_SECRET: 'ysec', TIKTOK_CLIENT_KEY: 'tk', TIKTOK_CLIENT_SECRET: 'ts',
  META_APP_ID: 'fb', META_APP_SECRET: 'fbs',
});
const MB = 1024 * 1024;
const video = { id: 'v1', title: 'The door', episode: 'Ep 1', caption: 'She waited.', hashtags: '#story #horror', ai: 'yes' };
const fileOf = (size) => ({ id: 'f1', size, mimeType: 'video/mp4', open: async () => Readable.from([Buffer.alloc(Math.min(size, 1000))]) });

/** fetch that answers by URL pattern and records calls. */
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url: String(url), ...opts });
    for (const [re, answer] of routes) {
      if (re.test(String(url))) {
        const a = typeof answer === 'function' ? answer(String(url), opts) : answer;
        return new Response(a.raw !== undefined ? a.raw : JSON.stringify(a.body ?? a), { status: a.http || 200, headers: a.headers || {} });
      }
    }
    return new Response('{"error":{"message":"no route"}}', { status: 404 });
  };
  fn.calls = calls;
  return fn;
}
const fakeSend = (answer = {}) => {
  const sent = [];
  const fn = async (o) => { sent.push(o); return { status: 200, data: typeof answer === 'function' ? answer(o) : answer }; };
  fn.sent = sent;
  return fn;
};
const noWait = async () => {};

test('captions: caption + hashtags (+ AI note when asked), cut to the limit', () => {
  assert.equal(captionOf(video), 'She waited.\n\n#story #horror');
  assert.equal(captionOf(video, { note: 'Made with AI' }), 'She waited.\n\n#story #horror\n\nMade with AI');
  assert.equal(captionOf({ ...video, caption: 'x'.repeat(3000) }, { max: 2200 }).length, 2200);
  assert.equal(cleanTitle('<b>' + 'a'.repeat(200)), 'b' + 'a'.repeat(99));
});

test('YouTube: refresh token -> resumable upload with AI flag; reports if YouTube made it private', async () => {
  const fetch = fakeFetch([
    [/oauth2\.googleapis\.com\/token/, { access_token: 'at', expires_in: 3600 }],
    [/upload\/youtube\/v3\/videos/, { body: {}, headers: { location: 'https://upload.example/session1' } }],
  ]);
  const send = fakeSend({ id: 'yt123', status: { privacyStatus: 'private' } });
  const yt = makeYoutube({ cfg, fetch, send });
  const out = await yt.upload({ token: { refresh_token: 'rt' }, video, file: fileOf(5000) });
  assert.equal(out.url, 'https://youtube.com/shorts/yt123');
  assert.match(out.note, /private/);
  const meta = JSON.parse(fetch.calls[1].body);
  assert.equal(meta.status.containsSyntheticMedia, true);
  assert.equal(meta.status.selfDeclaredMadeForKids, false);
  assert.deepEqual(meta.snippet.tags, ['story', 'horror']);
  assert.equal(fetch.calls[1].headers['X-Upload-Content-Length'], '5000');
  assert.equal(send.sent[0].url, 'https://upload.example/session1');
  assert.equal(send.sent[0].size, 5000);
  assert.match(yt.authUrl({ redirectUri: 'https://b/oauth/youtube', state: 's' }), /access_type=offline.*prompt=consent/);
});

test('YouTube: a removed grant asks to reconnect', async () => {
  const fetch = fakeFetch([[/token/, { http: 400, body: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } }]]);
  const yt = makeYoutube({ cfg, fetch, send: fakeSend() });
  await assert.rejects(yt.upload({ token: { refresh_token: 'rt' }, video, file: fileOf(10) }), /connect the account again/);
});

test('TikTok chunk plan follows the 5–64 MB rules', () => {
  assert.deepEqual(chunkPlan(3 * MB), { chunkSize: 3 * MB, count: 1 });
  assert.deepEqual(chunkPlan(64 * MB), { chunkSize: 64 * MB, count: 1 });
  assert.deepEqual(chunkPlan(105 * MB), { chunkSize: 10 * MB, count: 10 }); // last chunk 15 MB
});

test('TikTok inbox mode (default): upload in chunks, lands as a draft; refreshed token is saved', async () => {
  const fetch = fakeFetch([
    [/oauth\/token/, { access_token: 'new', expires_in: 86400, refresh_token: 'rt2' }],
    [/inbox\/video\/init/, { data: { publish_id: 'p1', upload_url: 'https://up.tiktok/1' }, error: { code: 'ok' } }],
    [/status\/fetch/, { data: { status: 'SEND_TO_USER_INBOX' }, error: { code: 'ok' } }],
  ]);
  const send = fakeSend();
  const saved = [];
  const tt = makeTiktok({ cfg, fetch, send, drive: new FakeDrive({ a: { 'v.mp4': 105 * MB } }), wait: noWait });
  const big = { ...fileOf(105 * MB), id: 'id_a_v_mp4' };
  const out = await tt.upload({ token: { refresh_token: 'rt' }, video, file: big, onToken: (t) => saved.push(t) });
  assert.equal(out.privacy, 'draft');
  assert.match(out.note, /TikTok app/);
  assert.equal(send.sent.length, 10);
  assert.equal(send.sent[0].headers['Content-Range'], `bytes 0-${10 * MB - 1}/${105 * MB}`);
  assert.equal(send.sent[9].headers['Content-Range'], `bytes ${90 * MB}-${105 * MB - 1}/${105 * MB}`);
  assert.equal(send.sent[9].size, 15 * MB);
  assert.equal(saved[0].refresh_token, 'rt2');
  const init = JSON.parse(fetch.calls.find((c) => /init/.test(c.url)).body);
  assert.equal(init.source_info.total_chunk_count, 10);
});

test('TikTok direct mode: asks creator_info, posts SELF_ONLY with is_aigc until audited', async () => {
  const c = loadConfig({ TIKTOK_CLIENT_KEY: 'tk', TIKTOK_CLIENT_SECRET: 'ts', TIKTOK_MODE: 'direct' });
  const fetch = fakeFetch([
    [/creator_info/, { data: { privacy_level_options: ['SELF_ONLY'] }, error: { code: 'ok' } }],
    [/video\/init/, { data: { publish_id: 'p1', upload_url: 'https://up/1' }, error: { code: 'ok' } }],
    [/status\/fetch/, { data: { status: 'PUBLISH_COMPLETE', publicaly_available_post_id: [] }, error: { code: 'ok' } }],
  ]);
  const tt = makeTiktok({ cfg: c, fetch, send: fakeSend(), wait: noWait });
  const out = await tt.upload({ token: { access_token: 'at', expires_at: Date.now() + 86400_000, refresh_token: 'rt' }, video, file: fileOf(2 * MB) });
  assert.equal(out.privacy, 'SELF_ONLY');
  assert.match(out.note, /private/);
  const init = JSON.parse(fetch.calls.find((x) => /video\/init/.test(x.url)).body);
  assert.equal(init.post_info.is_aigc, true);
  assert.equal(init.post_info.privacy_level, 'SELF_ONLY');
});

test('TikTok direct mode: a 19-digit post id is kept exactly (never rounded by JSON)', async () => {
  const BIG = '7350123456789012345';
  const c = loadConfig({ TIKTOK_CLIENT_KEY: 'tk', TIKTOK_CLIENT_SECRET: 'ts', TIKTOK_MODE: 'direct' });
  const fetch = fakeFetch([
    [/creator_info/, { data: { privacy_level_options: ['SELF_ONLY'] }, error: { code: 'ok' } }],
    [/video\/init/, { data: { publish_id: 'p1', upload_url: 'https://up/1' }, error: { code: 'ok' } }],
    [/status\/fetch/, { raw: `{"data":{"status":"PUBLISH_COMPLETE","publicaly_available_post_id":[${BIG}]},"error":{"code":"ok"}}` }],
  ]);
  const tt = makeTiktok({ cfg: c, fetch, send: fakeSend(), wait: noWait });
  const out = await tt.upload({ token: { access_token: 'at', expires_at: Date.now() + 86400_000, refresh_token: 'rt' }, video, file: fileOf(2 * MB) });
  assert.equal(out.remoteId, BIG);
  assert.equal(out.url, `https://www.tiktok.com/embed/v2/${BIG}`);
  assert.notEqual(String(Number(BIG)), BIG, 'plain JSON would have rounded it');
});

test('TikTok: a failed post says why', async () => {
  const fetch = fakeFetch([
    [/inbox\/video\/init/, { data: { publish_id: 'p1', upload_url: 'https://up/1' }, error: { code: 'ok' } }],
    [/status\/fetch/, { data: { status: 'FAILED', fail_reason: 'file_format_check_failed' }, error: { code: 'ok' } }],
  ]);
  const tt = makeTiktok({ cfg, fetch, send: fakeSend(), wait: noWait });
  await assert.rejects(tt.upload({ token: { access_token: 'a', expires_at: Date.now() + 1e9 }, video, file: fileOf(100) }), /file_format_check_failed/);
});

test('Instagram Reels on graph.facebook.com: container -> resumable upload -> wait FINISHED -> publish -> permalink', async () => {
  let checks = 0;
  const fetch = fakeFetch([
    [/\/media_publish/, { id: 'm1' }],
    [/\/123\/media/, { id: 'c1', uri: 'https://rupload.facebook.com/ig-api-upload/v24.0/c1' }],
    [/\/c1\?/, () => ({ status_code: ++checks < 2 ? 'IN_PROGRESS' : 'FINISHED' })],
    [/\/m1\?/, { permalink: 'https://www.instagram.com/reel/abc/' }],
  ]);
  const send = fakeSend({ success: true });
  const ig = makeInstagram({ cfg, fetch, send, wait: noWait });
  const out = await ig.upload({ token: { ig_user_id: '123', page_id: 'p1', access_token: 'pt' }, video, file: fileOf(4000) });
  assert.equal(out.url, 'https://www.instagram.com/reel/abc/');
  assert.equal(out.remoteId, 'm1');
  assert.ok(fetch.calls.every((c) => c.url.startsWith('https://graph.facebook.com/v24.0/')), 'only the Facebook Graph API');
  assert.equal(fetch.calls[0].url, 'https://graph.facebook.com/v24.0/123/media');
  assert.equal(send.sent[0].url, 'https://rupload.facebook.com/ig-api-upload/v24.0/c1');
  assert.equal(send.sent[0].headers.file_size, '4000');
  assert.equal(send.sent[0].headers.Authorization, 'OAuth pt');
  const form = new URLSearchParams(fetch.calls[0].body);
  assert.equal(form.get('media_type'), 'REELS');
  assert.equal(form.get('upload_type'), 'resumable');
  assert.equal(form.get('access_token'), 'pt');
  const pub = fetch.calls.find((c) => /media_publish/.test(c.url));
  assert.equal(new URLSearchParams(pub.body).get('creation_id'), 'c1');
});

test('Instagram: a failed container says why', async () => {
  const fetch = fakeFetch([
    [/\/123\/media/, { id: 'c1', uri: 'https://r/c1' }],
    [/\/c1\?/, { status_code: 'ERROR', status: 'Error: unsupported video' }],
  ]);
  const ig = makeInstagram({ cfg, fetch, send: fakeSend(), wait: noWait });
  await assert.rejects(ig.upload({ token: { ig_user_id: '123', access_token: 'pt' }, video, file: fileOf(10) }), /unsupported video/);
});

test('Instagram: an old Instagram Login token asks to connect again', async () => {
  const ig = makeInstagram({ cfg, fetch: fakeFetch([]), send: fakeSend(), wait: noWait });
  await assert.rejects(ig.upload({ token: { access_token: 'old', user_id: '123', expires_at: Date.now() + 1e9 }, video, file: fileOf(10) }), /connected again/);
});

test('Instagram: Facebook Login with the Meta app; config ID or the scopes (with reading views)', () => {
  assert.equal(makeInstagram({ cfg }).configured(), true);
  assert.equal(makeInstagram({ cfg: loadConfig({ META_APP_ID: 'fb' }) }).configured(), false);
  assert.equal(makeInstagram({ cfg: loadConfig({ INSTAGRAM_APP_ID: 'ig', INSTAGRAM_APP_SECRET: 's' }) }).configured(), false);

  const u = new URL(makeInstagram({ cfg }).authUrl({ redirectUri: 'https://b/oauth/instagram', state: 's' }));
  assert.equal(u.origin + u.pathname, 'https://www.facebook.com/v24.0/dialog/oauth');
  assert.equal(u.searchParams.get('client_id'), 'fb');
  assert.equal(u.searchParams.get('redirect_uri'), 'https://b/oauth/instagram');
  // the default (VIEWS_PERMISSIONS empty): only what posting needs (the four permissions of before)
  assert.equal(u.searchParams.get('scope'), 'instagram_basic,instagram_content_publish,pages_show_list,pages_read_engagement');
  // VIEWS_PERMISSIONS=instagram: also reading a Reel's views
  const on = new URL(makeInstagram({ cfg: loadConfig({ META_APP_ID: 'fb', META_APP_SECRET: 's', VIEWS_PERMISSIONS: 'instagram' }) }).authUrl({ redirectUri: 'r', state: 's' }));
  assert.equal(on.searchParams.get('scope'), 'instagram_basic,instagram_content_publish,instagram_manage_insights,pages_show_list,pages_read_engagement');
  assert.equal(u.searchParams.get('config_id'), null);

  const c = loadConfig({ META_APP_ID: 'fb', META_APP_SECRET: 's', META_LOGIN_CONFIG_ID: '987', INSTAGRAM_LOGIN_CONFIG_ID: '654' });
  const v = new URL(makeInstagram({ cfg: c }).authUrl({ redirectUri: 'r', state: 's' }));
  assert.equal(v.searchParams.get('config_id'), '654');
  assert.equal(v.searchParams.get('scope'), null);
  assert.equal(new URL(makeFacebook({ cfg: c }).authUrl({ redirectUri: 'r', state: 's' })).searchParams.get('config_id'), '987');
});

test('Instagram: finds the Instagram account linked to each Page; several -> a choice', async () => {
  const fetch = fakeFetch([
    [/fb_exchange_token/, { access_token: 'long' }],
    [/oauth\/access_token/, { access_token: 'short' }],
    [/me\/accounts/, { data: [
      { id: 'p1', name: 'Night Tales', access_token: 'pt1', instagram_business_account: { id: '1784', username: 'nighttales' } },
      { id: 'p2', name: 'No IG', access_token: 'pt2' },
      { id: 'p3', name: 'Cats', access_token: 'pt3', instagram_business_account: { id: '1785' } },
    ] }],
  ]);
  const ex = await makeInstagram({ cfg, fetch }).exchange({ code: 'c', redirectUri: 'https://b/oauth/instagram' });
  assert.deepEqual(ex.choices.map((c) => c.account), ['@nighttales (Night Tales)', 'Instagram of Cats']);
  assert.deepEqual(ex.choices[0].token, { ig_user_id: '1784', page_id: 'p1', access_token: 'pt1' });
  const first = new URL(fetch.calls[0].url);
  assert.equal(first.searchParams.get('client_id'), 'fb');
  assert.equal(first.searchParams.get('client_secret'), 'fbs');
  assert.match(new URL(fetch.calls[2].url).searchParams.get('fields'), /instagram_business_account/);

  const one = fakeFetch([
    [/fb_exchange_token/, { access_token: 'long' }],
    [/oauth\/access_token/, { access_token: 'short' }],
    [/me\/accounts/, { data: [{ id: 'p1', name: 'Night Tales', access_token: 'pt1', instagram_business_account: { id: '1784', username: 'nighttales' } }] }],
  ]);
  const single = await makeInstagram({ cfg, fetch: one }).exchange({ code: 'c', redirectUri: 'r' });
  assert.equal(single.account, '@nighttales (Night Tales)');
  assert.equal(single.token.ig_user_id, '1784');
});

test('Instagram: no Page with a linked Instagram account says how to fix it', async () => {
  const fetch = fakeFetch([
    [/fb_exchange_token/, { access_token: 'long' }],
    [/oauth\/access_token/, { access_token: 'short' }],
    [/me\/accounts/, { data: [{ id: 'p1', name: 'Night Tales', access_token: 'pt1' }] }],
  ]);
  await assert.rejects(makeInstagram({ cfg, fetch }).exchange({ code: 'c', redirectUri: 'r' }), /linked to a Facebook Page/);
});

test('Facebook: several Pages -> a choice; Reel start/upload/finish/ready', async () => {
  const fetchEx = fakeFetch([
    [/fb_exchange_token/, { access_token: 'long' }],
    [/oauth\/access_token/, { access_token: 'short' }],
    [/me\/accounts/, { data: [{ id: 'p1', name: 'Night Tales', access_token: 'pt1' }, { id: 'p2', name: 'Cats', access_token: 'pt2' }] }],
  ]);
  const ex = await makeFacebook({ cfg, fetch: fetchEx }).exchange({ code: 'c', redirectUri: 'https://b/oauth/facebook' });
  assert.deepEqual(ex.choices.map((c) => c.account), ['Night Tales', 'Cats']);

  const fetch = fakeFetch([
    [/video_reels/, (_u, o) => (new URLSearchParams(o.body).get('upload_phase') === 'start' ? { video_id: 'fv1', upload_url: 'https://rupload.facebook.com/video-upload/v24.0/fv1' } : { success: true })],
    [/\/fv1\?/, { status: { video_status: 'ready' } }],
  ]);
  const send = fakeSend({ success: true });
  const out = await makeFacebook({ cfg, fetch, send, wait: noWait }).upload({ token: { page_id: 'p1', access_token: 'pt1' }, video, file: fileOf(3000) });
  assert.equal(out.url, 'https://www.facebook.com/reel/fv1');
  const finish = new URLSearchParams(fetch.calls[1].body);
  assert.equal(finish.get('video_state'), 'PUBLISHED');
  assert.match(finish.get('description'), /She waited/);
});

test('Facebook: a Login for Business configuration replaces scopes when set', () => {
  const c = loadConfig({ META_APP_ID: 'fb', META_APP_SECRET: 's', META_LOGIN_CONFIG_ID: '987' });
  const u = new URL(makeFacebook({ cfg: c }).authUrl({ redirectUri: 'https://b/oauth/facebook', state: 's' }));
  assert.equal(u.searchParams.get('config_id'), '987');
  assert.equal(u.searchParams.get('scope'), null);
  assert.match(makeFacebook({ cfg }).authUrl({ redirectUri: 'r', state: 's' }), /scope=pages_show_list/);
});

test('Meta: me/accounts empty (Login for Business) -> granted Page IDs from debug_token, each Page read by ID', async () => {
  const routes = (page) => [
    [/fb_exchange_token/, { access_token: 'long' }],
    [/oauth\/access_token/, { access_token: 'short' }],
    [/me\/accounts/, { data: [] }],
    [/debug_token/, { data: { granular_scopes: [
      { scope: 'pages_show_list', target_ids: ['1521'] },
      { scope: 'pages_manage_posts', target_ids: ['1521', '999'] },
      { scope: 'instagram_basic', target_ids: ['1784'] },
    ] } }],
    [/\/1521\?/, page],
    [/\/999\?/, { http: 400, body: { error: { message: 'Unsupported get request' } } }],
  ];
  const fb = fakeFetch(routes({ id: '1521', name: 'DekBiz', access_token: 'pt' }));
  const one = await makeFacebook({ cfg, fetch: fb }).exchange({ code: 'c', redirectUri: 'r' });
  assert.deepEqual(one, { token: { page_id: '1521', access_token: 'pt' }, account: 'DekBiz' });
  const dbg = new URL(fb.calls.find((c) => /debug_token/.test(c.url)).url);
  assert.equal(dbg.searchParams.get('input_token'), 'long');
  assert.equal(dbg.searchParams.get('access_token'), 'fb|fbs');
  assert.ok(!fb.calls.some((c) => /\/1784\?/.test(c.url)), 'Instagram IDs are not read as Pages');

  const ig = fakeFetch(routes({ id: '1521', name: 'DekBiz', access_token: 'pt', instagram_business_account: { id: '1784', username: 'dek.biz' } }));
  const acc = await makeInstagram({ cfg, fetch: ig }).exchange({ code: 'c', redirectUri: 'r' });
  assert.deepEqual(acc, { token: { ig_user_id: '1784', page_id: '1521', access_token: 'pt' }, account: '@dek.biz (DekBiz)' });
  assert.match(new URL(ig.calls.find((c) => /\/1521\?/.test(c.url)).url).searchParams.get('fields'), /instagram_business_account/);
});

test('Meta: no Pages anywhere (and debug_token failing) still gives the how-to-fix message', async () => {
  const none = () => fakeFetch([
    [/fb_exchange_token/, { access_token: 'long' }],
    [/oauth\/access_token/, { access_token: 'short' }],
    [/me\/accounts/, { data: [] }],
    [/debug_token/, { http: 400, body: { error: { message: 'bad app token' } } }],
  ]);
  await assert.rejects(makeFacebook({ cfg, fetch: none() }).exchange({ code: 'c', redirectUri: 'r' }), /No Facebook Page found/);
  await assert.rejects(makeInstagram({ cfg, fetch: none() }).exchange({ code: 'c', redirectUri: 'r' }), /No Instagram account found/);
});

test('Meta: "all current and future Pages" lists no Page IDs -> META_PAGE_IDS names the Page to read', async () => {
  const c = loadConfig({ META_APP_ID: 'fb', META_APP_SECRET: 'fbs', META_PAGE_IDS: '1521, 777' });
  assert.deepEqual(c.platforms.metaPageIds, ['1521', '777']);
  const routes = () => fakeFetch([
    [/fb_exchange_token/, { access_token: 'long' }],
    [/oauth\/access_token/, { access_token: 'short' }],
    [/me\/accounts/, { data: [] }],
    [/debug_token/, { data: { granular_scopes: [{ scope: 'pages_show_list' }, { scope: 'instagram_basic' }] } }],
    [/\/1521\?/, { id: '1521', name: 'DekBiz', access_token: 'pt', instagram_business_account: { id: '1784', username: 'dek.biz' } }],
    [/\/777\?/, { http: 400, body: { error: { message: 'Unsupported get request' } } }],
  ]);
  assert.deepEqual(await makeFacebook({ cfg: c, fetch: routes() }).exchange({ code: 'c', redirectUri: 'r' }),
    { token: { page_id: '1521', access_token: 'pt' }, account: 'DekBiz' });
  assert.equal((await makeInstagram({ cfg: c, fetch: routes() }).exchange({ code: 'c', redirectUri: 'r' })).account, '@dek.biz (DekBiz)');
  await assert.rejects(makeFacebook({ cfg, fetch: routes() }).exchange({ code: 'c', redirectUri: 'r' }), /No Facebook Page found/);
});

test('Instagram: with a signed video link, Instagram fetches it (video_url), no byte upload', async () => {
  const fetch = fakeFetch([
    [/\/media_publish/, { id: 'm1' }],
    [/\/123\/media/, { id: 'c1' }],
    [/\/c1\?/, { status_code: 'FINISHED' }],
    [/\/m1\?/, { permalink: 'https://www.instagram.com/reel/abc/' }],
  ]);
  const send = fakeSend();
  const file = { ...fileOf(4000), url: 'https://bot.example/media/file/v1?e=1&s=x' };
  const out = await makeInstagram({ cfg, fetch, send, wait: noWait }).upload({ token: { ig_user_id: '123', page_id: 'p1', access_token: 'pt' }, video, file });
  assert.equal(out.url, 'https://www.instagram.com/reel/abc/');
  const form = new URLSearchParams(fetch.calls[0].body);
  assert.equal(form.get('video_url'), file.url);
  assert.equal(form.get('upload_type'), null);
  assert.equal(form.get('media_type'), 'REELS');
  assert.equal(send.sent.length, 0);
});

test('errors: rupload debug_info and plain-text bodies keep their message', async () => {
  const { errorText } = await import('../src/platforms/http.js');
  assert.equal(errorText({ debug_info: { retriable: false, type: 'ProcessingFailedError', message: 'Request processing failed' } }), 'ProcessingFailedError: Request processing failed');
  assert.equal(errorText({ raw: 'Bad request: missing file_size' }), 'Bad request: missing file_size');
});

test('publisher: each upload gets a 2-hour signed link to the video bytes', async () => {
  const { Publisher } = await import('../src/publisher.js');
  const { Links } = await import('../src/links.js');
  const links = new Links({ secret: 's', base: () => 'https://bot.example', now: () => 1_000_000 });
  const f = new Publisher({ cfg, links }).fileOf({ id: 'v1', video_file_id: 'd1', size: '10', file_name: 'video.mp4' });
  const u = new URL(f.url);
  assert.equal(u.origin + u.pathname, 'https://bot.example/media/file/v1');
  assert.ok(links.check(u.pathname, Object.fromEntries(u.searchParams)));
  assert.equal(Number(u.searchParams.get('e')), Math.floor((1_000_000 + 2 * 3600_000) / 1000));
  assert.equal(new Publisher({ cfg }).fileOf({ id: 'v1' }).url, '');
});
