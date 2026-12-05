// Facebook Page Reels (a Page, not a personal profile). Facebook Login gives a
// user token; the Page token taken from a long-lived user token does not expire.
// Upload: start -> push the bytes to rupload.facebook.com -> finish (PUBLISHED).
// Limit: 30 Reels per Page per 24 h. Works in Development mode for people with a role on the app.
// Length: Meta documents Page Reels as 3 to 90 seconds (error 1363128), but Facebook took a
// 1:46 Reel from this bot, so no length check is made before sending: Facebook's answer decides.

import { call, sendStream, poll, captionOf, count, PlatformError } from './http.js';
import { grantedPages } from './metaPages.js';
import { metaAuth, metaProblem } from './instagram.js';

/** What a person is asked to allow: posting to the Page, plus reading a reel's views (read_insights) when views are on. */
export function facebookScopes(views = true) {
  return ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement', ...(views ? ['read_insights'] : [])].join(',');
}

export function makeFacebook({ cfg, fetch = globalThis.fetch, send = sendStream, wait }) {
  const c = cfg.platforms.facebook;
  const V = cfg.platforms.graphVersion;
  const G = `https://graph.facebook.com/${V}`;
  const app = cfg.botName;

  return {
    id: 'facebook',
    name: 'Facebook',
    configured: () => !!(c.appId && c.appSecret),
    authUrl: ({ redirectUri, state }) => `https://www.facebook.com/${V}/dialog/oauth?${new URLSearchParams({
      client_id: c.appId, redirect_uri: redirectUri, state, response_type: 'code',
      ...(c.configId ? { config_id: c.configId } : { scope: facebookScopes((cfg.views?.ask || []).includes('facebook')) }),
    })}`,

    /** Returns one Page, or `choices` when the person manages several Pages. */
    async exchange({ code, redirectUri }) {
      const { data: short } = await call(fetch, `${G}/oauth/access_token?${new URLSearchParams({ client_id: c.appId, client_secret: c.appSecret, redirect_uri: redirectUri, code })}`);
      const { data: long } = await call(fetch, `${G}/oauth/access_token?${new URLSearchParams({
        grant_type: 'fb_exchange_token', client_id: c.appId, client_secret: c.appSecret, fb_exchange_token: short.access_token,
      })}`);
      const pages = await grantedPages({ fetch, G, appId: c.appId, appSecret: c.appSecret, userToken: long.access_token, extraIds: cfg.platforms.metaPageIds, fields: 'id,name,access_token' });
      const list = pages.filter((p) => p.access_token).map((p) => ({
        token: { page_id: p.id, access_token: p.access_token }, account: p.name,
      }));
      if (!list.length) throw new PlatformError(`No Facebook Page found. You need a Page (not a profile) and must allow ${app} to use it.`);
      return list.length === 1 ? list[0] : { choices: list };
    },

    /** Does the saved sign-in still work? Reads the Page's id (nothing is posted). */
    async check({ token }) {
      await call(fetch, `${G}/${token.page_id}?${new URLSearchParams({ fields: 'id', access_token: token.access_token })}`).catch((err) => { throw metaAuth(err, 'Facebook'); });
    },

    /**
     * Views, likes and comments of a Page Reel (read-only), by the reel's video id. Likes
     * and comments: summary counts (pages_read_engagement, asked for already). Views: the
     * `blue_reels_play_count` insight (plays, without replays; needs read_insights). An
     * empty answer means "not yet", never 0. One request per number and reel (Meta no
     * longer takes several ids in one request). Never throws:
     * { got: { [key]: { views, likes, comments, shares, id, note } }, problem }.
     */
    async stats({ token, items, more = () => true, timeoutMs = 15_000 }) {
      const got = {};
      const get = (path, params) => call(fetch, `${G}/${path}?${new URLSearchParams({ ...params, access_token: token.access_token })}`, { timeoutMs }).then((r) => r.data || {});
      let insights = true; let problem = null; let first = true;
      for (const it of items) {
        if (!/^\d+$/.test(String(it.id || ''))) { got[it.key] = { note: 'No Facebook reel id to read numbers from' }; continue; }
        if (!first && !more()) break;
        first = false;
        const r = { id: it.id, views: null, likes: null, comments: null, shares: null };
        try {
          const m = await get(it.id, { fields: 'likes.limit(0).summary(true),comments.limit(0).summary(true)' });
          r.likes = count(m.likes?.summary?.total_count);
          r.comments = count(m.comments?.summary?.total_count);
        } catch (err) {
          const p = metaProblem(err);
          if (p.kind === 'gone') { got[it.key] = { id: it.id, note: 'Facebook could not find this reel' }; continue; }
          if (p.kind !== 'permission') return { got, problem: p };
          problem ||= p;
        }
        if (insights) {
          try {
            const ins = await get(`${it.id}/video_insights`, { metric: 'blue_reels_play_count', period: 'lifetime' });
            r.views = count((ins.data || []).find((x) => x.name === 'blue_reels_play_count')?.values?.[0]?.value);
          } catch (err) {
            const p = metaProblem(err);
            if (p.kind === 'permission') { insights = false; problem ||= p; } else if (p.kind === 'signin' || p.kind === 'later') { got[it.key] = { ...r, note: '' }; return { got, problem: p }; }
            // 'gone' or 'error': no views for this reel this time
          }
        }
        got[it.key] = { ...r, note: r.views === null && !problem ? 'Views not available yet' : '' };
      }
      return { got, problem };
    },

    // No length check before sending: Meta's docs say Page Reels are 3-90 s, but Facebook
    // took a 1:46 Reel from this bot (3 Dec 2026). Facebook's own answer decides: a video it
    // cannot take fails while processing (a clear "failed", below), and Retry stays safe.
    async upload({ token, video, file }) {
      const at = token.access_token;
      const { data: start } = await call(fetch, `${G}/${token.page_id}/video_reels`, { method: 'POST', form: { upload_phase: 'start', access_token: at } });
      if (!start.video_id) throw new PlatformError('Facebook did not start the upload');
      const uploadUrl = start.upload_url || `https://rupload.facebook.com/video-upload/${V}/${start.video_id}`;
      const body = await file.open();
      file.mark?.();
      await send({ url: uploadUrl, method: 'POST', body, size: file.size, headers: { Authorization: `OAuth ${at}`, offset: '0', file_size: String(file.size) } });
      const { data: fin } = await call(fetch, `${G}/${token.page_id}/video_reels`, {
        method: 'POST',
        form: {
          upload_phase: 'finish', video_id: start.video_id, video_state: 'PUBLISHED', access_token: at,
          description: captionOf(video, { max: 5000, note: cfg.aiCaptionNote }), title: video.title || '',
        },
      });
      if (fin.success === false) throw new PlatformError('Facebook refused to publish the Reel', { status: 422, definite: true });
      await poll(async () => {
        const { data: s } = await call(fetch, `${G}/${start.video_id}?${new URLSearchParams({ fields: 'status', access_token: at })}`);
        const st = s.status || {};
        if (st.video_status === 'error' || st.processing_phase?.status === 'error') {
          throw new PlatformError(`Facebook could not process the video: ${st.processing_phase?.error?.message || 'error'}`, { status: 422, definite: true });
        }
        if (st.video_status === 'ready' || st.publishing_phase?.status === 'complete') return true;
        return undefined;
      }, { everyMs: 8000, timeoutMs: 10 * 60_000, wait });
      return { url: `https://www.facebook.com/reel/${start.video_id}`, remoteId: start.video_id, privacy: 'public', note: '' };
    },
  };
}
