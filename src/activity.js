// The activity log: everything the bot does, written as plain sentences.
//
// Each event becomes ONE row in the Sheet's Log tab and ONE structured line in
// Cloud Logging. Months later, someone reading the Log tab top to bottom should
// be able to tell what happened without knowing the code:
//
//   time      2026-12-03T06:00:04.120Z (UTC)
//   who       a team member's name, or "bot" for things the bot did on its own
//   chat      where it happened: LINE, web, schedule or system
//   action    a short word for filtering (upload, approve, connect, ...)
//   detail    a full sentence saying what happened
//   level     info, warning or error
//   channel   the channel's name, when the event is about one channel
//   video     the video's title and id, when the event is about one video
//   platform  YouTube, TikTok, Instagram or Facebook, when it is about one
//
// Secrets never reach the log: tokens, signed links, app secrets and the group
// code are removed by scrub() before anything is written or printed.

export const LEVELS = ['info', 'warning', 'error'];

/** Groups of actions for the "kind" filter on the web's Activity page. */
export const KINDS = {
  uploads: { label: 'Uploads', actions: ['upload', 'upload_retry', 'upload_stuck', 'status_fixed', 'retry', 'post_again', 'confirm_posted', 'post_now'] },
  decisions: { label: 'Approvals', actions: ['review_sent', 'approve', 'auto_post', 'plan', 'reject', 'undo', 'time', 'swap', 'dismiss'] },
  accounts: { label: 'Accounts', actions: ['connect', 'connect_failed', 'disconnect', 'sign_in_problem', 'sign_in_ok'] },
  settings: { label: 'Settings', actions: ['settings', 'register_group', 'channel_removed', 'channel_restored'] },
  system: { label: 'System', actions: ['startup', 'setup_problem', 'scan', 'daily_summary', 'alert', 'push_skipped', 'push_failed', 'cron_error', 'webhook_error', 'error', 'archive', 'question'] },
};
export const kindOf = (action) => Object.entries(KINDS).find(([, k]) => k.actions.includes(action))?.[0] || 'system';

const HIDDEN = '[hidden]';
const SENSITIVE_PARAM = /[?&](e|s|sig|signature|token|access_token|refresh_token|id_token|code|state|client_secret|key|fb_exchange_token|input_token|appsecret_proof)=/i;

/**
 * Remove anything that could be a secret from a piece of text.
 * `secrets` are exact values to hide (app secrets, the group code, ...).
 */
export function scrub(text, secrets = []) {
  let s = String(text ?? '');
  for (const v of secrets) {
    if (typeof v === 'string' && v.length >= 6) s = s.split(v).join(HIDDEN);
  }
  // links whose query carries a signature, a token or a sign-in code: keep the address, drop the query
  s = s.replace(/(https?:\/\/[^\s"'<>?]+)(\?[^\s"'<>]*)/g, (m, base, q) => (SENSITIVE_PARAM.test(q) ? `${base}?${HIDDEN}` : m));
  s = s.replace(/\b(Bearer|OAuth)\s+[A-Za-z0-9._~+/=-]{8,}/g, `$1 ${HIDDEN}`);
  s = s.replace(/\b((?:access|refresh|id)_token|client_secret|app_secret|api[_-]?key|authorization|password)(["']?\s*[:=]\s*["']?)[^\s"',&}]+/gi, `$1$2${HIDDEN}`);
  // anything long and random-looking (tokens are; names, titles and ids of ours are not)
  s = s.replace(/[A-Za-z0-9_-]{40,}/g, HIDDEN);
  return s;
}

/** A sentence with no line breaks, at most `max` characters. */
const tidy = (s, max) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

export class Activity {
  /**
   * `secrets`: values that must never be written. `print`: where the structured
   * line goes (console.log on Cloud Run). `revision`: the running Cloud Run revision.
   */
  constructor({ db, secrets = [], now = () => new Date(), print = (line) => console.log(line), revision = '' }) {
    Object.assign(this, { db, now, print, revision });
    this.secrets = secrets.filter((v) => typeof v === 'string' && v.length >= 6);
  }

  clean(text, max = 1000) { return tidy(scrub(text, this.secrets), max); }

  /**
   * Write one event. Never throws: a log that cannot be written must not stop
   * an upload or a reply (it is still printed to Cloud Logging).
   */
  async log({ level = 'info', action, detail = '', channel = '', video = '', platform = '', who = 'bot', chat = 'system' }) {
    const row = {
      time: this.now().toISOString(),
      who: this.clean(who, 80) || 'bot',
      chat: this.clean(chat, 40),
      action: tidy(action, 40),
      detail: this.clean(detail),
      level: LEVELS.includes(level) ? level : 'info',
      channel: this.clean(channel, 80),
      video: this.clean(video, 140),
      platform: this.clean(platform, 40),
    };
    try {
      this.print(JSON.stringify({
        severity: row.level === 'error' ? 'ERROR' : row.level === 'warning' ? 'WARNING' : 'INFO',
        message: `${row.action}: ${row.detail}`,
        activity: row,
        ...(this.revision ? { revision: this.revision } : {}),
      }));
    } catch { /* printing is best effort */ }
    try {
      await this.db.insert('Log', row);
    } catch (err) {
      console.warn('activity log row not written:', scrub(err?.message || err, this.secrets));
    }
    return row;
  }

  info(action, detail, more = {}) { return this.log({ ...more, level: 'info', action, detail }); }
  warn(action, detail, more = {}) { return this.log({ ...more, level: 'warning', action, detail }); }
  error(action, detail, more = {}) { return this.log({ ...more, level: 'error', action, detail }); }

  /**
   * Rows for the web's Activity page, newest first.
   * filter: { channel, kind, level, from 'YYYY-MM-DD', to 'YYYY-MM-DD', q, limit }
   * `dayOf(iso)` turns a UTC time into the team's local day.
   */
  async read({ channel = '', kind = '', level = '', from = '', to = '', q = '', limit = 300 } = {}, dayOf = (iso) => String(iso).slice(0, 10)) {
    const all = await this.db.all('Log');
    const want = String(q).trim().toLowerCase();
    const out = [];
    for (let i = all.length - 1; i >= 0; i--) {
      const r = all[i];
      const row = {
        time: r.time || '', who: r.who || '', chat: r.chat || '', action: r.action || '', detail: r.detail || '',
        level: LEVELS.includes(r.level) ? r.level : 'info', channel: r.channel || '', video: r.video || '', platform: r.platform || '',
      };
      row.kind = kindOf(row.action);
      const day = dayOf(row.time);
      if (channel && row.channel !== channel) continue;
      if (kind && row.kind !== kind) continue;
      if (level && row.level !== level) continue;
      if (from && day < from) continue;
      if (to && day > to) continue;
      if (want && !`${row.who} ${row.action} ${row.detail} ${row.channel} ${row.video} ${row.platform}`.toLowerCase().includes(want)) continue;
      out.push({ ...row, day });
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Move rows older than `keepDays` to the LogArchive tab. Returns how many moved. */
  async archive(keepDays = 365, { pauseMs = 0 } = {}) {
    const before = new Date(this.now().getTime() - keepDays * 86400_000).toISOString();
    try {
      const n = await this.db.archiveOld('Log', 'LogArchive', before, { pauseMs });
      if (n) await this.info('archive', `Moved ${n} log row${n === 1 ? '' : 's'} older than ${keepDays} days from the Log tab to the LogArchive tab, to keep the Log tab small.`);
      return n;
    } catch (err) {
      await this.warn('archive', `Could not move old log rows to the LogArchive tab: ${err?.message || err}. Nothing was lost; it will be tried again tomorrow.`);
      return 0;
    }
  }
}

/** One log row as a line of plain text (the web's "Copy as text" button uses the same shape). */
export function rowText(r) {
  const about = [r.channel, r.video, r.platform].filter(Boolean).join(' / ');
  return `${r.time}  ${String(r.level || 'info').toUpperCase().padEnd(7)}  ${r.who || 'bot'}${r.chat ? ' (' + r.chat + ')' : ''}  ${r.action}${about ? '  [' + about + ']' : ''}  ${r.detail}`;
}

/** A stand-in that only prints, for places that run before the Sheet is open. */
export const quietActivity = { log: async () => ({}), info: async () => ({}), warn: async () => ({}), error: async () => ({}), read: async () => [], archive: async () => 0, clean: (s) => String(s ?? '') };
