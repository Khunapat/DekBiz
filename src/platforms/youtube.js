// YouTube Data API v3: resumable upload pushed from the server (YouTube can't pull
// from a URL). A vertical video up to 3 minutes becomes a Short by itself; a longer one is a
// normal video (its link is then youtube.com/watch).
// AI-made videos are marked with status.containsSyntheticMedia.
// A channel set to "Made for kids" (Channels.for_kids) sends status.selfDeclaredMadeForKids
// true (YouTube then turns off comments and personalised ads, as its policy and COPPA require).
// Quota (2026): a separate bucket of 100 videos.insert calls a day per project.

import { call, sendStream, PlatformError } from './http.js';

const AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/youtube/v3';
const UPLOAD = 'https://www.googleapis.com/upload/youtube/v3/videos';
const SCOPES = ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly'];

export function makeYoutube({ cfg, fetch = globalThis.fetch, send = sendStream }) {
  const c = cfg.platforms.youtube;
  const app = cfg.botName;

  async function accessToken(tok) {
    if (tok.access_token && tok.expires_at > Date.now() + 120_000) return tok.access_token;
    const { data } = await call(fetch, TOKEN, {
      method: 'POST', form: { client_id: c.clientId, client_secret: c.clientSecret, refresh_token: tok.refresh_token, grant_type: 'refresh_token' },
    }).catch((err) => { throw reconnect(err); });
    tok.access_token = data.access_token; // kept in memory only
    tok.expires_at = Date.now() + (data.expires_in || 3600) * 1000;
    return tok.access_token;
  }

  return {
    id: 'youtube',
    name: 'YouTube',
    configured: () => !!(c.clientId && c.clientSecret),
    authUrl: ({ redirectUri, state }) => `${AUTH}?${new URLSearchParams({
      client_id: c.clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPES.join(' '),
      access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
    })}`,

    async exchange({ code, redirectUri }) {
      const { data } = await call(fetch, TOKEN, {
        method: 'POST', form: { code, client_id: c.clientId, client_secret: c.clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code' },
      });
      if (!data.refresh_token) throw new PlatformError(`Google gave no refresh token. Remove ${app} at myaccount.google.com/permissions and connect again.`);
      const { data: ch } = await call(fetch, `${API}/channels?part=snippet&mine=true`, { headers: { Authorization: `Bearer ${data.access_token}` } });
      const first = ch.items?.[0];
      if (!first) throw new PlatformError('This Google account has no YouTube channel. Pick the account that owns the channel.');
      return { token: { refresh_token: data.refresh_token, channel_id: first.id }, account: first.snippet?.title || first.id };
    },

    /** Does the saved sign-in still work? Asks Google for a fresh access token (nothing is posted). */
    async check({ token }) { await accessToken({ ...token, access_token: '', expires_at: 0 }); },

    async upload({ token, video, file, channel }) {
      const at = await accessToken(token);
      const tags = String(video.hashtags || '').split(/\s+/).map((h) => h.replace(/^#/, '')).filter(Boolean).slice(0, 30);
      const meta = {
        snippet: {
          title: cleanTitle(video.title || video.episode),
          description: [video.caption, video.hashtags].filter(Boolean).join('\n\n').slice(0, 4900),
          tags, categoryId: c.categoryId,
        },
        status: { privacyStatus: c.privacy, selfDeclaredMadeForKids: !!channel?.isForKids, containsSyntheticMedia: video.ai === 'yes' },
      };
      const start = await call(fetch, `${UPLOAD}?uploadType=resumable&part=snippet,status`, {
        method: 'POST', json: meta,
        headers: { Authorization: `Bearer ${at}`, 'X-Upload-Content-Length': String(file.size), 'X-Upload-Content-Type': file.mimeType || 'video/mp4' },
      });
      const location = start.headers.get('location');
      if (!location) throw new PlatformError('YouTube did not start the upload');
      const body = await file.open();
      file.mark?.();
      const res = await send({ url: location, method: 'PUT', headers: { 'Content-Type': file.mimeType || 'video/mp4' }, body, size: file.size });
      const id = res.data.id;
      if (!id) throw new PlatformError('YouTube did not return a video id');
      const privacy = res.data.status?.privacyStatus || c.privacy;
      return {
        url: Number(video.duration) > 180 ? `https://youtube.com/watch?v=${id}` : `https://youtube.com/shorts/${id}`, remoteId: id, privacy,
        note: privacy !== c.privacy ? `YouTube set it to ${privacy}` : '',
      };
    },
  };
}

/** YouTube titles: max 100 characters, no < or >. */
export function cleanTitle(s) { return String(s || 'Untitled').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100) || 'Untitled'; }

function reconnect(err) {
  if (/invalid_grant/i.test(err.message)) return new PlatformError('YouTube access was removed or expired: connect the account again', { status: 401 });
  return err;
}
