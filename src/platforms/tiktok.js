// TikTok Content Posting API. Pushed from the server in chunks (PULL_FROM_URL
// needs a verified domain, which a Drive link is not).
//   TIKTOK_MODE=inbox  (default) the video lands in the TikTok app as a draft; someone
//                      taps it, adds sound if wanted, and posts. Works before TikTok's audit.
//   TIKTOK_MODE=direct posted straight away. Until the app passes TikTok's audit, only
//                      SELF_ONLY (private) and only to accounts set to private.
// AI-made videos are marked with post_info.is_aigc (direct mode).

import { call, sendStream, poll, captionOf, checkLength, PlatformError } from './http.js';
import { readRange } from '../drive.js';

const AUTH = 'https://www.tiktok.com/v2/auth/authorize/';
const API = 'https://open.tiktokapis.com/v2';
const MB = 1024 * 1024;

/** TikTok's chunk rules: 5–64 MB chunks, the last one takes the rest; files up to 64 MB go in one piece. */
export function chunkPlan(size) {
  if (size <= 64 * MB) return { chunkSize: size, count: 1 };
  const chunkSize = 10 * MB;
  return { chunkSize, count: Math.floor(size / chunkSize) };
}

export function makeTiktok({ cfg, fetch = globalThis.fetch, send = sendStream, drive = null, wait }) {
  const c = cfg.platforms.tiktok;

  async function accessToken(tok, onToken) {
    if (tok.access_token && tok.expires_at > Date.now() + 300_000) return tok.access_token;
    const { data } = await call(fetch, `${API}/oauth/token/`, {
      method: 'POST', form: { client_key: c.clientKey, client_secret: c.clientSecret, grant_type: 'refresh_token', refresh_token: tok.refresh_token },
    }).catch((err) => { throw /invalid_grant|refresh/i.test(err.message) ? new PlatformError('TikTok access expired: connect the account again', { status: 401 }) : err; });
    if (!data.access_token) throw new PlatformError(data.error_description || 'TikTok refused the refresh token: connect again', { status: 401 });
    const next = {
      ...tok, access_token: data.access_token, expires_at: Date.now() + (data.expires_in || 86400) * 1000, refresh_token: data.refresh_token || tok.refresh_token,
      // when the sign-in ends for good (TikTok: about a year after connecting)
      ...(data.refresh_expires_in ? { refresh_expires_at: Date.now() + data.refresh_expires_in * 1000 } : {}),
    };
    Object.assign(tok, next);
    await onToken?.(next); // refresh tokens can change: saved to Secret Manager
    return next.access_token;
  }

  const api = (path, at, json) => call(fetch, `${API}${path}`, { method: 'POST', json, headers: { Authorization: `Bearer ${at}` } })
    .then(({ data }) => {
      if (data.error && data.error.code && data.error.code !== 'ok') throw new PlatformError(`${data.error.code}: ${data.error.message}`, { body: data });
      return data.data || {};
    });

  return {
    id: 'tiktok',
    name: 'TikTok',
    configured: () => !!(c.clientKey && c.clientSecret),
    authUrl: ({ redirectUri, state }) => `${AUTH}?${new URLSearchParams({
      client_key: c.clientKey, response_type: 'code', redirect_uri: redirectUri, state,
      scope: ['user.info.basic', c.mode === 'direct' ? 'video.publish' : 'video.upload'].join(','),
    })}`,

    async exchange({ code, redirectUri }) {
      const { data } = await call(fetch, `${API}/oauth/token/`, {
        method: 'POST', form: { client_key: c.clientKey, client_secret: c.clientSecret, code, grant_type: 'authorization_code', redirect_uri: redirectUri },
      });
      if (!data.access_token) throw new PlatformError(data.error_description || 'TikTok did not connect');
      const { data: me } = await call(fetch, `${API}/user/info/?fields=open_id,display_name`, { headers: { Authorization: `Bearer ${data.access_token}` } });
      const name = me?.data?.user?.display_name || 'TikTok account';
      return {
        token: {
          access_token: data.access_token, refresh_token: data.refresh_token, open_id: data.open_id, expires_at: Date.now() + (data.expires_in || 86400) * 1000,
          ...(data.refresh_expires_in ? { refresh_expires_at: Date.now() + data.refresh_expires_in * 1000 } : {}),
        },
        account: name,
      };
    },

    /** Does the saved sign-in still work? Refreshes the access token when it is old (nothing is posted). */
    async check({ token, onToken }) { await accessToken(token, onToken); },

    async upload({ token, video, file, onToken }) {
      // the API takes 10 minutes at most; each creator may have a lower limit (creator_info)
      checkLength(video, 600, 'TikTok');
      const at = await accessToken(token, onToken);
      const { chunkSize, count } = chunkPlan(file.size);
      const source_info = { source: 'FILE_UPLOAD', video_size: file.size, chunk_size: chunkSize, total_chunk_count: count };
      let init;
      if (c.mode === 'direct') {
        const info = await api('/post/publish/creator_info/query/', at, {});
        checkLength(video, Number(info.max_video_post_duration_sec) || 0, 'This TikTok account');
        const options = info.privacy_level_options || [];
        const privacy = options.includes(c.privacy) ? c.privacy : options.includes('SELF_ONLY') ? 'SELF_ONLY' : options[0];
        init = await api('/post/publish/video/init/', at, {
          post_info: {
            title: captionOf(video, { max: 2200 }) || video.title, privacy_level: privacy,
            disable_comment: false, disable_duet: false, disable_stitch: false, is_aigc: video.ai === 'yes',
          },
          source_info,
        });
        init.privacy = privacy;
      } else {
        init = await api('/post/publish/inbox/video/init/', at, { source_info });
      }
      if (!init.upload_url || !init.publish_id) throw new PlatformError('TikTok did not start the upload');

      for (let i = 0; i < count; i++) {
        const start = i * chunkSize;
        const end = i === count - 1 ? file.size - 1 : start + chunkSize - 1;
        // file.open() and file.range() tell the publisher that bytes are about to leave
        const body = count === 1 ? await file.open() : file.range ? await file.range(start, end) : await readRange(drive, file.id, start, end);
        file.mark?.();
        await send({
          url: init.upload_url, method: 'PUT', body, size: end - start + 1,
          headers: { 'Content-Type': file.mimeType || 'video/mp4', 'Content-Range': `bytes ${start}-${end}/${file.size}` },
        });
      }

      const final = await poll(async () => {
        const s = await api('/post/publish/status/fetch/', at, { publish_id: init.publish_id });
        if (s.status === 'FAILED') throw new PlatformError(`TikTok failed: ${s.fail_reason || 'unknown reason'}`, { status: 422, definite: true });
        if (['PUBLISH_COMPLETE', 'SEND_TO_USER_INBOX'].includes(s.status)) return s;
        return undefined;
      }, { everyMs: 5000, timeoutMs: 8 * 60_000, wait });

      const postId = final.publicaly_available_post_id?.[0];
      if (c.mode !== 'direct') {
        return { url: '', remoteId: init.publish_id, privacy: 'draft', note: 'In the TikTok app inbox: open TikTok and post it' };
      }
      return {
        url: postId ? `https://www.tiktok.com/embed/v2/${postId}` : '', remoteId: postId || init.publish_id, privacy: init.privacy,
        note: init.privacy === 'SELF_ONLY' ? 'Posted as private (TikTok allows only private posts until the app passes its audit)' : '',
      };
    },
  };
}
