// The bot's Google Sheet is the database. Each tab is a table whose first row is
// the header; the bot creates missing tabs and columns on start and never
// renames or removes anything people added. Values are written RAW (as typed),
// so dates stay 'YYYY-MM-DD' strings.
//
// Cloud Run runs one instance (max-instances 1), so an in-process lock per tab
// is enough to keep read-modify-write safe.

import { google } from 'googleapis';

// No Google call may hang a chat reply: give up after 20 s (googleapis has no default limit).
google.options({ timeout: 20_000 });
import { withLock } from './lock.js';

export const LOG_COLUMNS = ['time', 'who', 'chat', 'action', 'detail', 'level', 'channel', 'video', 'platform'];

export const SCHEMA = {
  // People in the team group (filled in automatically the first time they tap or type).
  Members: ['line_user_id', 'name', 'role', 'first_seen', 'last_seen'],
  // One row per top-level Drive folder. platforms: "youtube, tiktok, instagram, facebook".
  // The <platform> columns show which account is connected (a name, never a token).
  // color: the channel's own colour on LINE cards and the web ("#2F6A9E").
  // New columns are always added at the END of a live Sheet's header (see Db.init).
  Channels: ['id', 'name', 'platforms', 'time', 'active', 'youtube', 'tiktok', 'instagram', 'facebook', 'updated', 'color'],
  // One row per episode folder found in Drive.
  Videos: ['id', 'folder_id', 'video_file_id', 'thumb_file_id', 'text_file_id', 'channel_id', 'channel', 'series',
    'episode', 'sort', 'file_name', 'size', 'title', 'caption', 'hashtags', 'ai', 'status', 'plan_date', 'plan_time',
    'proposed_at', 'decided_by', 'decided_at', 'note', 'found_at', 'updated'],
  // One row per video x platform attempt result.
  Uploads: ['video_id', 'platform', 'status', 'url', 'remote_id', 'privacy', 'error', 'started', 'finished', 'by'],
  Kv: ['key', 'value', 'updated'],
  // The activity log: one readable row per event (src/activity.js writes it).
  // The first five columns are the original ones; the rest were appended later.
  Log: [...LOG_COLUMNS],
  // Log rows older than about a year are moved here once a day, so Log stays small.
  LogArchive: [...LOG_COLUMNS],
};

const colName = (n) => { let s = ''; for (n += 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };

/** Google Sheets API backend (uses the Cloud Run service account, no key file). */
export class GoogleSheetsBackend {
  constructor(spreadsheetId) {
    if (!spreadsheetId) throw new Error('SHEET_ID is required');
    this.id = spreadsheetId;
    const auth = new google.auth.GoogleAuth({ scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
    this.api = google.sheets({ version: 'v4', auth });
  }
  async listTabs() {
    const r = await this.api.spreadsheets.get({ spreadsheetId: this.id, fields: 'sheets.properties.title' });
    return (r.data.sheets || []).map((s) => s.properties.title);
  }
  async addTab(title) {
    await this.api.spreadsheets.batchUpdate({ spreadsheetId: this.id, requestBody: { requests: [{ addSheet: { properties: { title } } }] } });
  }
  async getValues(tab) {
    const r = await this.api.spreadsheets.values.get({ spreadsheetId: this.id, range: `'${tab}'!A1:ZZ`, valueRenderOption: 'FORMATTED_VALUE' });
    return r.data.values || [];
  }
  async setRow(tab, rowNumber, values) {
    await this.api.spreadsheets.values.update({
      spreadsheetId: this.id, range: `'${tab}'!A${rowNumber}:${colName(values.length - 1)}${rowNumber}`,
      valueInputOption: 'RAW', requestBody: { values: [values] },
    });
  }
  async appendRows(tab, rows) {
    await this.api.spreadsheets.values.append({
      spreadsheetId: this.id, range: `'${tab}'!A1`, valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS',
      requestBody: { values: rows },
    });
  }
  async clearRow(tab, rowNumber) {
    await this.api.spreadsheets.values.clear({ spreadsheetId: this.id, range: `'${tab}'!A${rowNumber}:ZZ${rowNumber}` });
  }
  /** Remove whole rows `from`..`to` (1-based, both included) so the tab really gets shorter. */
  async deleteRows(tab, from, to) {
    const meta = await this.api.spreadsheets.get({ spreadsheetId: this.id, fields: 'sheets.properties(sheetId,title)' });
    const sheet = (meta.data.sheets || []).find((x) => x.properties.title === tab);
    if (!sheet) throw new Error(`no tab named ${tab}`);
    await this.api.spreadsheets.batchUpdate({
      spreadsheetId: this.id,
      requestBody: { requests: [{ deleteDimension: { range: { sheetId: sheet.properties.sheetId, dimension: 'ROWS', startIndex: from - 1, endIndex: to } } }] },
    });
  }
}

/** In-memory backend with the same shape, for tests and local dry runs. */
export class MemoryBackend {
  constructor(tabs = {}) { this.tabs = structuredClone(tabs); this.calls = 0; }
  async listTabs() { this.calls++; return Object.keys(this.tabs); }
  async addTab(t) { this.calls++; this.tabs[t] = []; }
  async getValues(t) { this.calls++; return structuredClone(this.tabs[t] || []); }
  async setRow(t, n, values) { this.calls++; const rows = this.tabs[t]; while (rows.length < n) rows.push([]); rows[n - 1] = [...values]; }
  async appendRows(t, rows) { this.calls++; this.tabs[t].push(...rows.map((r) => [...r])); }
  async clearRow(t, n) { this.calls++; if (this.tabs[t][n - 1]) this.tabs[t][n - 1] = []; }
  async deleteRows(t, from, to) { this.calls++; this.tabs[t].splice(from - 1, to - from + 1); }
}

export class Db {
  constructor(backend, { ttlMs = 15000, clock = () => Date.now() } = {}) {
    this.b = backend;
    this.ttlMs = ttlMs;
    this.clock = clock;
    this.cache = new Map(); // tab -> { at, header, rows }
    this.locks = new Map();
  }

  /**
   * Create missing tabs, header rows and columns. Safe for a live Sheet: an
   * existing header is never reordered, renamed or shortened, and no data row
   * is touched. A missing column is only ever added after the last one.
   */
  async init(schema = SCHEMA) {
    const have = new Set(await this.b.listTabs());
    for (const [tab, cols] of Object.entries(schema)) {
      if (!have.has(tab)) await this.b.addTab(tab);
      const values = have.has(tab) ? await this.b.getValues(tab) : [];
      const header = (values[0] || []).map((h) => String(h).trim());
      const missing = cols.filter((c) => !header.includes(c));
      if (missing.length) await this.b.setRow(tab, 1, [...header, ...missing]);
      this.cache.delete(tab);
    }
  }

  async table(tab, { fresh = false } = {}) {
    const hit = this.cache.get(tab);
    if (!fresh && hit && this.clock() - hit.at < this.ttlMs) return hit;
    const values = await this.b.getValues(tab);
    const header = (values[0] || []).map((h) => String(h).trim());
    const rows = [];
    for (let i = 1; i < values.length; i++) {
      const v = values[i] || [];
      if (!v.some((x) => String(x ?? '').trim() !== '')) continue;
      const obj = {};
      header.forEach((h, j) => { if (h) obj[h] = v[j] === undefined || v[j] === null ? '' : String(v[j]); });
      rows.push({ obj, row: i + 1 });
    }
    const t = { at: this.clock(), header, rows };
    this.cache.set(tab, t);
    return t;
  }

  async all(tab, opts) { return (await this.table(tab, opts)).rows.map((r) => ({ ...r.obj })); }

  toRow(header, obj) { return header.map((h) => (obj[h] === undefined || obj[h] === null ? '' : String(obj[h]))); }

  async insert(tab, objs) {
    const list = Array.isArray(objs) ? objs : [objs];
    return withLock(this.locks, tab, async () => {
      const { header } = await this.table(tab, { fresh: true });
      await this.b.appendRows(tab, list.map((o) => this.toRow(header, o)));
      this.cache.delete(tab);
      return list;
    });
  }

  /** Merge `patch` into the row whose `key` column equals `value`. Returns the new row or null. */
  async update(tab, key, value, patch) {
    return withLock(this.locks, tab, async () => {
      const { header, rows } = await this.table(tab, { fresh: true });
      const hit = rows.find((r) => r.obj[key] === String(value));
      if (!hit) return null;
      const next = { ...hit.obj, ...(typeof patch === 'function' ? patch(hit.obj) : patch) };
      await this.b.setRow(tab, hit.row, this.toRow(header, next));
      this.cache.delete(tab);
      return next;
    });
  }

  async remove(tab, key, value) {
    return withLock(this.locks, tab, async () => {
      const { rows } = await this.table(tab, { fresh: true });
      const hits = rows.filter((r) => r.obj[key] === String(value));
      for (const h of hits.reverse()) await this.b.clearRow(tab, h.row);
      this.cache.delete(tab);
      return hits.length;
    });
  }

  /**
   * Replace every row matching `match(obj)` with `objs` (in place where possible,
   * appending the rest, clearing leftovers). Returns the number of rows written.
   */
  async replaceRows(tab, match, objs) {
    return withLock(this.locks, tab, async () => {
      const { header, rows } = await this.table(tab, { fresh: true });
      const hits = rows.filter((r) => match(r.obj));
      for (let i = 0; i < Math.min(hits.length, objs.length); i++) await this.b.setRow(tab, hits[i].row, this.toRow(header, objs[i]));
      for (const h of hits.slice(objs.length).reverse()) await this.b.clearRow(tab, h.row);
      if (objs.length > hits.length) await this.b.appendRows(tab, objs.slice(hits.length).map((o) => this.toRow(header, o)));
      this.cache.delete(tab);
      return objs.length;
    });
  }

  // ---- small JSON key/value store (drafts, waiting-for-input, counters) ----
  async kvGet(key, fallback = null) {
    const row = (await this.all('Kv')).find((r) => r.key === key);
    if (!row) return fallback;
    try { return JSON.parse(row.value); } catch { return fallback; }
  }
  async kvSet(key, value) {
    const now = new Date(this.clock()).toISOString();
    const updated = await this.update('Kv', 'key', key, { value: JSON.stringify(value), updated: now });
    if (!updated) await this.insert('Kv', { key, value: JSON.stringify(value), updated: now });
    return value;
  }
  async kvDel(key) { return this.remove('Kv', 'key', key); }
  /** Read-modify-write one key under a lock. */
  async kvUpdate(key, fn, fallback = null) {
    return withLock(this.locks, 'kv:' + key, async () => {
      const cur = await this.kvGet(key, fallback);
      const next = await fn(cur);
      if (next === undefined) return cur;
      if (next === null) { await this.kvDel(key); return null; }
      return this.kvSet(key, next);
    });
  }

  /**
   * Move the oldest rows of `tab` (those whose `time` is before `beforeIso`) to
   * `archiveTab`, at most `max` per call. The log is written in time order, so
   * the old rows are one block at the top: they are copied to the archive first
   * and only then removed. Returns how many rows moved.
   */
  async archiveOld(tab, archiveTab, beforeIso, { max = 500 } = {}) {
    return withLock(this.locks, tab, async () => {
      const { header, rows } = await this.table(tab, { fresh: true });
      const old = [];
      for (const r of rows) {
        if (old.length >= max || !r.obj.time || r.obj.time >= beforeIso) break;
        old.push(r);
      }
      if (!old.length) return 0;
      const target = await this.table(archiveTab, { fresh: true });
      await this.b.appendRows(archiveTab, old.map((r) => this.toRow(target.header.length ? target.header : header, r.obj)));
      const first = old[0].row;
      const last = old[old.length - 1].row;
      if (this.b.deleteRows && last - first + 1 === old.length) await this.b.deleteRows(tab, first, last);
      else for (const r of [...old].reverse()) await this.b.clearRow(tab, r.row);
      this.cache.delete(tab);
      this.cache.delete(archiveTab);
      return old.length;
    });
  }

  /** Old helper, kept for callers that have no Activity object: one plain Log row. */
  async log(who, chat, action, detail = '') {
    try {
      await this.insert('Log', { time: new Date(this.clock()).toISOString(), who, chat, action, detail: String(detail).slice(0, 1000), level: 'info' });
    } catch (err) { console.warn('log failed', err?.message || err); }
  }
}
