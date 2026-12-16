// Who is looking at the web app. Team only, same rule as the bot:
//   1. The page (inside LINE, via LIFF) gets a LINE ID token for the user.
//   2. We ask LINE to verify it for our LINE Login channel (same provider as the bot,
//      so the user id is the same one the bot sees in the group).
//   3. Only someone who is in the team group gets a session: a signed cookie, 7 days.
// Every API call checks the cookie AND (at most every 10 min) that they are still in the group.

import { createHmac, timingSafeEqual } from 'node:crypto';

// The cookie keeps its first name so nobody is signed out by an update. It is never shown to people.
export const COOKIE = 'dekbiz_board';
const DAY = 86400_000;

export class BoardAuth {
  constructor({ secret, channelId, members, ttlDays = 7, now = () => Date.now(), verify = null }) {
    this.secret = secret || '';
    this.channelId = channelId || '';
    this.members = members;
    this.checked = new Map(); // uid -> last time LINE said they are in the group
    this.ttl = ttlDays * DAY;
    this.now = now;
    this.verifyToken = verify || ((idToken) => verifyWithLine(idToken, this.channelId));
  }

  get ready() { return !!(this.secret && this.channelId); }

  sign(payload) {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const mac = createHmac('sha256', this.secret).update(body).digest('base64url');
    return `${body}.${mac}`;
  }

  read(cookie) {
    if (!cookie || !this.secret) return null;
    const [body, mac] = String(cookie).split('.');
    if (!body || !mac) return null;
    const want = createHmac('sha256', this.secret).update(body).digest();
    const got = Buffer.from(mac, 'base64url');
    if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
    try {
      const p = JSON.parse(Buffer.from(body, 'base64url').toString());
      return p && p.exp > this.now() ? p : null;
    } catch { return null; }
  }

  /** ID token from LIFF -> { cookie, member } or throws with a status and a message. */
  async login(idToken) {
    if (!this.ready) throw err(503, 'The web app\'s sign-in (LINE Login) is not set up yet');
    if (!idToken) throw err(400, 'No token from LINE');
    const claims = await this.verifyToken(idToken);
    if (!(await this.stillIn(claims?.sub))) throw err(403, 'This web app is only for people in the team\'s LINE group');
    const name = (await this.members.byUid(claims.sub))?.name || claims.name || 'team';
    const cookie = this.sign({ uid: claims.sub, name, exp: this.now() + this.ttl });
    return { cookie, member: { name } };
  }

  async stillIn(uid) {
    if (!uid) return false;
    const at = this.checked.get(uid);
    if (at && this.now() - at < 10 * 60_000) return true;
    const ok = (await this.members.inTeam(uid)) === true;
    if (ok) this.checked.set(uid, this.now()); else this.checked.delete(uid);
    return ok;
  }

  /** Session from the request cookie, still in the team group -> { uid, name }, else null. */
  async member(req) {
    const p = this.read(cookieValue(req.headers.cookie, COOKIE));
    if (!p || !(await this.stillIn(p.uid))) return null;
    return { uid: p.uid, name: p.name };
  }

  cookieHeader(value, { clear = false } = {}) {
    const attrs = ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax', `Max-Age=${clear ? 0 : Math.floor(this.ttl / 1000)}`];
    return `${COOKIE}=${clear ? '' : value}; ${attrs.join('; ')}`;
  }
}

export function cookieValue(header, name) {
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}

/** https://developers.line.biz/en/reference/line-login/#verify-id-token */
async function verifyWithLine(idToken, channelId) {
  const r = await fetch('https://api.line.me/oauth2/v2.1/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ id_token: idToken, client_id: channelId }),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok || !body.sub) throw err(401, 'LINE could not confirm who you are. Open the web app again from LINE.');
  return body;
}

const err = (status, message) => Object.assign(new Error(message), { status });
