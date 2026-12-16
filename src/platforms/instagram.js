// Instagram Reels through the Instagram API with Facebook Login (Meta's "Unified
// login"; new Meta apps no longer offer Instagram Login). The person signs in
// with Facebook, using the same Meta app as Facebook Pages (META_APP_ID /
// META_APP_SECRET). The Instagram account must be Professional (Business or
// Creator) and linked to a Facebook Page they manage. We keep that Page's token:
// taken from a long-lived user token it does not expire, and it can publish for
// the linked Instagram account.
// Upload: container (resumable) -> push the bytes -> wait FINISHED -> media_publish.
// Works in Development mode for people with a role on the Meta app.

import { call, sendStream, poll, captionOf, checkLength, count, PlatformError } from './http.js';
import { grantedPages } from './metaPages.js';

export const INSTAGRAM_SCOPES = 'instagram_basic,instagram_content_publish,pages_show_list,pages_read_engagement';
/** The same, plus reading a Reel's views (insights) when VIEWS_PERMISSIONS includes instagram. */
export const INSTAGRAM_VIEWS_SCOPES = 'instagram_basic,instagram_content_publish,instagram_manage_insights,pages_show_list,pages_read_engagement';

export function makeInstagram({ cfg, fetch = globalThis.fetch, send = sendStream, wait }) {
  const c = cfg.platforms.instagram;
  const V = cfg.platforms.graphVersion;
  const G = `https://graph.facebook.com/${V}`;
  const app = cfg.botName;

  return {
    id: 'instagram',
    name: 'Instagram',
    configured: () => !!(c.appId && c.appSecret),
    authUrl: ({ redirectUri, state }) => `https://www.facebook.com/${V}/dialog/oauth?${new URLSearchParams({
      client_id: c.appId, redirect_uri: redirectUri, state, response_type: 'code',
      ...(c.configId ? { config_id: c.configId } : { scope: (cfg.views?.ask || []).includes('instagram') ? INSTAGRAM_VIEWS_SCOPES : INSTAGRAM_SCOPES }),
    })}`,

    /** Returns one Instagram account, or `choices` when several Pages have one linked. */
    async exchange({ code, redirectUri }) {
      const { data: short } = await call(fetch, `${G}/oauth/access_token?${new URLSearchParams({ client_id: c.appId, client_secret: c.appSecret, redirect_uri: redirectUri, code })}`);
      const { data: long } = await call(fetch, `${G}/oauth/access_token?${new URLSearchParams({
        grant_type: 'fb_exchange_token', client_id: c.appId, client_secret: c.appSecret, fb_exchange_token: short.access_token,
      })}`);
      const pages = await grantedPages({
        fetch, G, appId: c.appId, appSecret: c.appSecret, userToken: long.access_token, extraIds: cfg.platforms.metaPageIds,
        fields: 'id,name,access_token,instagram_business_account{id,username}',
      });
      const list = pages.filter((p) => p.access_token && p.instagram_business_account?.id).map((p) => {
        const ig = p.instagram_business_account;
        return {
          token: { ig_user_id: String(ig.id), page_id: p.id, access_token: p.access_token },
          account: ig.username ? `@${ig.username} (${p.name})` : `Instagram of ${p.name}`,
        };
      });
      if (!list.length) {
        throw new PlatformError('No Instagram account found. The Instagram account must be Professional (Business or Creator) and linked to a Facebook Page you manage, and you must allow ' + app + ' to use both the Page and the Instagram account when signing in.');
      }
      return list.length === 1 ? list[0] : { choices: list };
    },

    /** Does the saved sign-in still work? Reads the account's id (nothing is posted). */
    async check({ token }) {
      if (!token.ig_user_id) throw new PlatformError('Instagram must be connected again (it now signs in with Facebook)', { status: 401 });
      await call(fetch, `${G}/${token.ig_user_id}?${new URLSearchParams({ fields: 'id', access_token: token.access_token })}`).catch((err) => { throw metaAuth(err, 'Instagram'); });
    },

    /**
     * Views, likes and comments of a Reel (read-only). Likes and comments are fields of the
     * post (no new permission); views are `total_views_count` (a 2026 field), or, when the
     * post gives none, the `views` insight (needs instagram_manage_insights). A count the
     * owner hid is not returned: null, never 0. Never throws:
     * { got: { [key]: { views, likes, comments, shares, id, note } }, problem }.
     */
    async stats({ token, items, more = () => true, timeoutMs = 15_000 }) {
      const got = {};
      if (!token?.ig_user_id) return { got, problem: { kind: 'signin', text: 'Instagram must be connected again (it now signs in with Facebook)' } };
      const get = (path, params) => call(fetch, `${G}/${path}?${new URLSearchParams({ ...params, access_token: token.access_token })}`, { timeoutMs }).then((r) => r.data || {});
      let viewsField = true; let insights = true; let problem = null; let first = true;
      for (const it of items) {
        if (!/^\d+$/.test(String(it.id || ''))) { got[it.key] = { note: 'No Instagram post id to read numbers from' }; continue; }
        if (!first && !more()) break;
        first = false;
        let m = null;
        try {
          m = await get(it.id, { fields: viewsField ? 'like_count,comments_count,total_views_count' : 'like_count,comments_count' });
        } catch (err) {
          let p = metaProblem(err);
          // an unknown field is a bad request too: once more without the views field
          if (p.kind === 'gone' && viewsField) {
            try { m = await get(it.id, { fields: 'like_count,comments_count' }); viewsField = false; } catch (again) { p = metaProblem(again); }
          }
          if (!m && p.kind === 'gone') { got[it.key] = { id: it.id, note: 'Instagram could not find this post' }; continue; }
          if (!m) return { got, problem: p };
        }
        const r = { id: it.id, views: count(m.total_views_count), likes: count(m.like_count), comments: count(m.comments_count), shares: null };
        if (r.views === null && insights) {
          try {
            const ins = await get(`${it.id}/insights`, { metric: 'views' });
            r.views = count((ins.data || []).find((x) => x.name === 'views')?.values?.[0]?.value);
          } catch (err) {
            const p = metaProblem(err);
            if (p.kind === 'permission') { insights = false; problem ||= p; } else if (p.kind === 'signin' || p.kind === 'later') { got[it.key] = { ...r, note: '' }; return { got, problem: p }; }
            // 'gone' (no such number for this post) or 'error': no views this time
          }
        }
        const notes = [m.like_count === undefined ? 'Likes hidden by the account' : '', r.views === null && !problem ? 'Views not available yet' : ''];
        got[it.key] = { ...r, note: notes.filter(Boolean).join(' · ') };
      }
      return { got, problem };
    },

    async upload({ token, video, file }) {
      // Reels via the API: 3 seconds to 15 minutes (IG User Media reference, Reel specifications)
      checkLength(video, 900, 'Instagram Reels');
      if (!token.ig_user_id) throw new PlatformError('Instagram must be connected again (it now signs in with Facebook)', { status: 401 });
      const at = token.access_token;
      const ig = token.ig_user_id;
      const base = {
        media_type: 'REELS', share_to_feed: 'true',
        caption: captionOf(video, { max: 2200, note: cfg.aiCaptionNote }), access_token: at,
      };
      // Preferred: Instagram fetches the video from the bot's signed link (video_url).
      // Without a public link: resumable upload of the bytes to rupload.facebook.com.
      // Instagram turning the container down (a 4xx, e.g. a bad caption or an expired
      // sign-in) means nothing was created, so nothing can be published: a clear
      // failure, safe to retry. Any other trouble here stays "may have arrived".
      const { data: box } = await call(fetch, `${G}/${ig}/media`, {
        method: 'POST', form: file.url ? { ...base, video_url: file.url } : { ...base, upload_type: 'resumable' },
      }).catch((err) => {
        if (err instanceof PlatformError && err.status >= 400 && err.status < 500 && err.status !== 429) err.definite = true;
        throw err;
      });
      if (!box.id) throw new PlatformError('Instagram did not start the upload', { definite: true });
      if (!file.url) {
        const uploadUrl = box.uri || `https://rupload.facebook.com/ig-api-upload/${V}/${box.id}`;
        const body = await file.open();
        file.mark?.();
        await send({ url: uploadUrl, method: 'POST', body, size: file.size, headers: { Authorization: `OAuth ${at}`, offset: '0', file_size: String(file.size) } });
      }
      await poll(async () => {
        const { data: s } = await call(fetch, `${G}/${box.id}?${new URLSearchParams({ fields: 'status_code,status', access_token: at })}`);
        if (s.status_code === 'FINISHED') return true;
        if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new PlatformError(`Instagram could not process the video: ${s.status || s.status_code}`, { status: 422, definite: true });
        return undefined;
      }, { everyMs: 8000, timeoutMs: 10 * 60_000, wait });
      const { data: pub } = await call(fetch, `${G}/${ig}/media_publish`, { method: 'POST', form: { creation_id: box.id, access_token: at } });
      let url = '';
      try {
        const { data: m } = await call(fetch, `${G}/${pub.id}?${new URLSearchParams({ fields: 'permalink', access_token: at })}`);
        url = m.permalink || '';
      } catch { /* link is nice to have */ }
      return { url, remoteId: pub.id, privacy: 'public', note: '' };
    },
  };
}

/**
 * What a Meta (Graph API) error means for reading numbers, by its code and subcode only
 * (never the message text: a missing permission is an OAuthException too). Never used to
 * mark a sign-in broken.
 *   'signin'     190 (not 2069032), 102, subcodes 458 459 460 463 464 467 492
 *   'permission' 10, 200-299 (not 2069030/31/33), 283, 3
 *   'later'      1 2 4 17 32 341 613 80001 80002, or a 5xx / network problem
 *   'gone'       100, or 200 with 2069030/31/33 (no such post, or no such field)
 *   'error'      anything else
 */
export function metaProblem(err) {
  const e = err?.body?.error || {};
  const code = Number(e.code);
  const sub = Number(e.error_subcode);
  const status = Number(err?.status) || 0;
  const text = String(err?.message || err).slice(0, 200);
  const kind = (code === 190 && sub !== 2069032) || code === 102 || [458, 459, 460, 463, 464, 467, 492].includes(sub) ? 'signin'
    : code === 100 || (code === 200 && [2069030, 2069031, 2069033].includes(sub)) ? 'gone'
      : code === 10 || code === 3 || code === 283 || (code >= 200 && code <= 299) ? 'permission'
        : [1, 2, 4, 17, 32, 341, 613, 80001, 80002].includes(code) || status >= 500 || status === 429 || (!e.code && err?.retry) ? 'later'
          : 'error';
  return { kind, text };
}

/** Meta answers a dead token with HTTP 400 and an OAuthException (code 190): say so clearly. */
export function metaAuth(err, name) {
  const code = Number(err?.body?.error?.code);
  const type = String(err?.body?.error?.type || '');
  if (code === 190 || code === 102 || /OAuthException/i.test(type) && /token|session|expired|authoriz/i.test(String(err?.message))) {
    return new PlatformError(`${name} access was removed or expired: connect the account again`, { status: 401 });
  }
  return err;
}
