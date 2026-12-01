// Instagram Reels through the Instagram API with Instagram Login (a Professional
// account: Business or Creator; no Facebook Page needed). The file is pushed
// with a resumable upload (a Drive link can't be fetched by Instagram).
// Works in Development mode for accounts that have a role on the Meta app.

import { call, sendStream, poll, captionOf, PlatformError } from './http.js';

const DAY = 86400_000;

export function makeInstagram({ cfg, fetch = globalThis.fetch, send = sendStream, wait }) {
  const c = cfg.platforms.instagram;
  const G = `https://graph.instagram.com/${cfg.platforms.graphVersion}`;

  /** Long-lived tokens last 60 days; refresh when less than 20 days are left. */
  async function accessToken(tok, onToken) {
    if (tok.expires_at - Date.now() > 20 * DAY) return tok.access_token;
    if (tok.expires_at < Date.now()) throw new PlatformError('Instagram access expired: connect the account again', { status: 401 });
    const { data } = await call(fetch, `https://graph.instagram.com/refresh_access_token?${new URLSearchParams({ grant_type: 'ig_refresh_token', access_token: tok.access_token })}`);
    const next = { ...tok, access_token: data.access_token, expires_at: Date.now() + (data.expires_in || 60 * 86400) * 1000 };
    Object.assign(tok, next);
    await onToken?.(next);
    return next.access_token;
  }

  return {
    id: 'instagram',
    name: 'Instagram',
    configured: () => !!(c.appId && c.appSecret),
    authUrl: ({ redirectUri, state }) => `https://www.instagram.com/oauth/authorize?${new URLSearchParams({
      client_id: c.appId, redirect_uri: redirectUri, response_type: 'code', state,
      scope: 'instagram_business_basic,instagram_business_content_publish',
    })}`,

    async exchange({ code, redirectUri }) {
      const { data: short } = await call(fetch, 'https://api.instagram.com/oauth/access_token', {
        method: 'POST', form: { client_id: c.appId, client_secret: c.appSecret, grant_type: 'authorization_code', redirect_uri: redirectUri, code },
      });
      const { data: long } = await call(fetch, `https://graph.instagram.com/access_token?${new URLSearchParams({
        grant_type: 'ig_exchange_token', client_secret: c.appSecret, access_token: short.access_token,
      })}`);
      const { data: me } = await call(fetch, `${G}/me?${new URLSearchParams({ fields: 'user_id,username,account_type', access_token: long.access_token })}`);
      return {
        token: { access_token: long.access_token, user_id: String(me.user_id || short.user_id), expires_at: Date.now() + (long.expires_in || 60 * 86400) * 1000 },
        account: me.username ? `@${me.username}` : 'Instagram account',
      };
    },

    async upload({ token, video, file, onToken }) {
      const at = await accessToken(token, onToken);
      const params = {
        media_type: 'REELS', upload_type: 'resumable', share_to_feed: 'true',
        caption: captionOf(video, { max: 2200, note: cfg.aiCaptionNote }), access_token: at,
      };
      const { data: box } = await call(fetch, `${G}/${token.user_id}/media`, { method: 'POST', form: params });
      if (!box.id || !box.uri) throw new PlatformError('Instagram did not start the upload');
      await send({ url: box.uri, method: 'POST', body: await file.open(), size: file.size, headers: { Authorization: `OAuth ${at}`, offset: '0', file_size: String(file.size) } });
      await poll(async () => {
        const { data: s } = await call(fetch, `${G}/${box.id}?${new URLSearchParams({ fields: 'status_code,status', access_token: at })}`);
        if (s.status_code === 'FINISHED') return true;
        if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new PlatformError(`Instagram could not process the video: ${s.status || s.status_code}`);
        return undefined;
      }, { everyMs: 8000, timeoutMs: 10 * 60_000, wait });
      const { data: pub } = await call(fetch, `${G}/${token.user_id}/media_publish`, { method: 'POST', form: { creation_id: box.id, access_token: at } });
      let url = '';
      try {
        const { data: m } = await call(fetch, `${G}/${pub.id}?${new URLSearchParams({ fields: 'permalink', access_token: at })}`);
        url = m.permalink || '';
      } catch { /* link is nice to have */ }
      return { url, remoteId: pub.id, privacy: 'public', note: '' };
    },
  };
}
