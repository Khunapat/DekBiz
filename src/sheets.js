// The bot's Google Sheet is the database. Each tab is a table whose first row is
// the header; the bot creates missing tabs and columns on start and never
// renames or removes anything people added. Values are written RAW (as typed),
// so dates stay 'YYYY-MM-DD' strings.
//
// Inside one running copy of the bot an in-process lock per tab keeps
// read-modify-write safe. Two copies can run for a short while (a new revision
// starting while the old one finishes), so the few jobs that must never run
// twice at once (the Drive scan, the log archive) also take a lease: a row in
// the Kv tab that both copies can see (Db.lease).

import { randomBytes } from 'node:crypto';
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
  // Added in round 2: logo / logo_v (the channel's logo file in Drive and a short
  // fingerprint of it), hold_at / hold_by (all uploads on hold since, by whom),
  // practice ("yes": nothing is really sent).
  // Added later: for_kids ("yes": the channel's videos are made for children; YouTube gets
  // selfDeclaredMadeForKids true); removed_at / removed_by (the channel was removed from the
  // system: when and who; empty = not removed). Its row stays, so its videos keep their
  // history and its Drive folder is never added again as a new channel.
  // Added with auto-post: auto_post ("yes" / "no": the channel posts by itself at its time,
  // or waits for an approval; empty = the AUTO_POST setting) and folder_order ("turns",
  // "shuffle" or "order": which of the channel's folders is next; empty = turns). See src/plan.js.
  Channels: ['id', 'name', 'platforms', 'time', 'active', 'youtube', 'tiktok', 'instagram', 'facebook', 'updated', 'color',
    'logo', 'logo_v', 'hold_at', 'hold_by', 'practice', 'for_kids', 'removed_at', 'removed_by', 'auto_post', 'folder_order'],
  // One row per episode folder found in Drive.
  // Added in round 2: md5 / modified / duration (the video file as Drive sees it),
  // approved_sig (what an approval was for: a fingerprint, see src/states.js), dup_ok
  // (platforms a person said may get the same file again).
  Videos: ['id', 'folder_id', 'video_file_id', 'thumb_file_id', 'text_file_id', 'channel_id', 'channel', 'series',
    'episode', 'sort', 'file_name', 'size', 'title', 'caption', 'hashtags', 'ai', 'status', 'plan_date', 'plan_time',
    'proposed_at', 'decided_by', 'decided_at', 'note', 'found_at', 'updated',
    'md5', 'modified', 'duration', 'approved_sig', 'dup_ok'],
  // One row per video x platform attempt result.
  // Added in round 2: md5 (the file that was sent), published_at / published_by (a
  // person said a draft is public now).
  Uploads: ['video_id', 'platform', 'status', 'url', 'remote_id', 'privacy', 'error', 'started', 'finished', 'by',
    'md5', 'published_at', 'published_by'],
  Kv: ['key', 'value', 'updated'],
  // The activity log: one readable row per event (src/activity.js writes it).
  // The first five columns are the original ones; the rest were appended later.
  Log: [...LOG_COLUMNS],
  // Log rows older than about a year are moved here once a day, so Log stays small.
  LogArchive: [...LOG_COLUMNS],
  // Views of what the bot published (src/views.js): one row per video x platform, updated
  // in place. Numbers are written as the platform said them; an empty cell = not known
  // (never 0). remote_id: the id the numbers were read with (for TikTok it can be a post
  // id found later; Uploads.remote_id is never changed). daily: {"YYYY-MM-DD": views}, the
  // last number seen on each day (35 days). note: why a number is missing, in plain words.
  Views: ['video_id', 'platform', 'channel_id', 'remote_id', 'views', 'likes', 'comments', 'shares', 'fetched_at', 'note', 'daily', 'published_at', 'tried_at'],
  // The plan: a day a person decided by hand, one row per channel and day (src/plan.js).
  // id: "<channel_id>|<date>". kind: "video" (video_id), "folder" (the next video of that
  // folder) or "skip" (nothing that day). Days without a row follow the channel's folder
  // order. Rows of days that have passed are removed by the hourly check.
  Plan: ['id', 'date', 'channel_id', 'kind', 'video_id', 'folder', 'by', 'at'],
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** How many cells of a row are in use (index of the last non-empty cell + 1). */
const usedCells = (row = []) => { let n = row.length; while (n > 0 && String(row[n - 1] ?? '').trim() === '') n--; return n; };
const sameCells = (a = [], b = []) => { const n = Math.max(usedCells(a), usedCells(b)); for (let i = 0; i < n; i++) if (String(a[i] ?? '') !== String(b[i] ?? '')) return false; return true; };

/** Google said the bot may not change the Sheet (shared as Viewer, or not at all). */
const noPermission = (err) => Number(err?.code ?? err?.status) === 403 || /permission|PERMISSION_DENIED|does not have|forbidden/i.test(String(err?.message || err));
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
  /** Only the first row (the column names): cheap, however long the tab is. */
  async getHeader(tab) {
    const r = await this.api.spreadsheets.values.get({ spreadsheetId: this.id, range: `'${tab}'!1:1`, valueRenderOption: 'FORMATTED_VALUE' });
    return (r.data.values || [[]])[0] || [];
  }
  async setRow(tab, rowNumber, values) {
    await this.api.spreadsheets.values.update({
      spreadsheetId: this.id, range: `'${tab}'!A${rowNumber}:${colName(values.length - 1)}${rowNumber}`,
      valueInputOption: 'RAW', requestBody: { values: [values] },
    });
  }
  /** Write `values` into one row starting at column `startIndex` (0 = A). Nothing else in the row is touched. */
  async setCells(tab, rowNumber, startIndex, values) {
    await this.api.spreadsheets.values.update({
      spreadsheetId: this.id, range: `'${tab}'!${colName(startIndex)}${rowNumber}:${colName(startIndex + values.length - 1)}${rowNumber}`,
      valueInputOption: 'RAW', requestBody: { values: [values] },
    });
  }
  /** Write several separate pieces of one row in ONE call: runs = [{ start, values }]. Cells between them are not touched. */
  async setRuns(tab, rowNumber, runs) {
    await this.api.spreadsheets.values.batchUpdate({
      spreadsheetId: this.id,
      requestBody: {
        valueInputOption: 'RAW',
        data: runs.map((r) => ({ range: `'${tab}'!${colName(r.start)}${rowNumber}:${colName(r.start + r.values.length - 1)}${rowNumber}`, values: [r.values] })),
      },
    });
  }
  /** Pieces of SEVERAL rows in ONE call: list = [{ row, runs: [{ start, values }] }]. */
  async setRunsMany(tab, list) {
    await this.api.spreadsheets.values.batchUpdate({
      spreadsheetId: this.id,
      requestBody: {
        valueInputOption: 'RAW',
        data: list.flatMap(({ row, runs }) => runs.map((r) => ({ range: `'${tab}'!${colName(r.start)}${row}:${colName(r.start + r.values.length - 1)}${row}`, values: [r.values] }))),
      },
    });
  }
  /** Make the tab's grid at least `count` columns wide (a write outside the grid fails). */
  async ensureColumns(tab, count) {
    const meta = await this.api.spreadsheets.get({ spreadsheetId: this.id, fields: 'sheets.properties(sheetId,title,gridProperties.columnCount)' });
    const sheet = (meta.data.sheets || []).find((x) => x.properties.title === tab);
    if (!sheet) throw new Error(`no tab named ${tab}`);
    const have = sheet.properties.gridProperties?.columnCount || 0;
    if (have >= count) return;
    await this.api.spreadsheets.batchUpdate({
      spreadsheetId: this.id,
      requestBody: { requests: [{ appendDimension: { sheetId: sheet.properties.sheetId, dimension: 'COLUMNS', length: count - have } }] },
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
  /** `grid`: { tab: number of columns } for tabs whose grid is narrower than usual (a write outside it fails, as in Google Sheets). */
  constructor(tabs = {}, { grid = {} } = {}) { this.tabs = structuredClone(tabs); this.calls = 0; this.reads = {}; this.grid = { ...grid }; }
  fits(t, cols) { if (this.grid[t] !== undefined && cols > this.grid[t]) throw Object.assign(new Error(`Range exceeds grid limits. Max columns: ${this.grid[t]}`), { status: 400 }); }
  async listTabs() { this.calls++; return Object.keys(this.tabs); }
  async addTab(t) { this.calls++; this.tabs[t] = []; }
  async getValues(t) { this.calls++; this.reads[t] = (this.reads[t] || 0) + 1; return structuredClone(this.tabs[t] || []); }
  async getHeader(t) { this.calls++; return [...((this.tabs[t] || [])[0] || [])]; }
  async setRow(t, n, values) { this.calls++; this.fits(t, values.length); const rows = this.tabs[t]; while (rows.length < n) rows.push([]); const old = rows[n - 1] || []; rows[n - 1] = [...values, ...old.slice(values.length)]; }
  async setCells(t, n, start, values) {
    this.calls++; this.fits(t, start + values.length);
    const rows = this.tabs[t]; while (rows.length < n) rows.push([]);
    const row = rows[n - 1]; while (row.length < start) row.push('');
    values.forEach((v, i) => { row[start + i] = v; });
  }
  async setRuns(t, n, runs) {
    for (const r of runs) this.fits(t, r.start + r.values.length);
    this.calls++;
    const rows = this.tabs[t]; while (rows.length < n) rows.push([]);
    const row = rows[n - 1];
    for (const r of runs) { while (row.length < r.start) row.push(''); r.values.forEach((v, i) => { row[r.start + i] = v; }); }
  }
  async setRunsMany(t, list) {
    for (const { runs } of list) for (const r of runs) this.fits(t, r.start + r.values.length);
    this.calls++;
    const rows = this.tabs[t];
    for (const { row: n, runs } of list) {
      while (rows.length < n) rows.push([]);
      const row = rows[n - 1];
      for (const r of runs) { while (row.length < r.start) row.push(''); r.values.forEach((v, i) => { row[r.start + i] = v; }); }
    }
  }
  async ensureColumns(t, count) { this.calls++; if (this.grid[t] !== undefined && this.grid[t] < count) this.grid[t] = count; }
  async appendRows(t, rows) { this.calls++; this.tabs[t].push(...rows.map((r) => [...r])); }
  async clearRow(t, n) { this.calls++; if (this.tabs[t][n - 1]) this.tabs[t][n - 1] = []; }
  async deleteRows(t, from, to) { this.calls++; this.tabs[t].splice(from - 1, to - from + 1); }
}

export class Db {
  constructor(backend, { ttlMs = 15000, headerTtlMs = 5 * 60_000, clock = () => Date.now(), wait = sleep } = {}) {
    this.b = backend;
    this.ttlMs = ttlMs;
    this.headerTtlMs = headerTtlMs;
    this.clock = clock;
    this.wait = wait;
    this.cache = new Map(); // tab -> { at, header, rows }
    this.headers = new Map(); // tab -> { at, header }   (for appending without reading the tab)
    this.locks = new Map();
    this.gen = new Map(); // tab -> how many writes this copy made (a read older than a write is not cached)
  }

  /**
   * Create missing tabs, header rows and columns. Safe for a live Sheet: an
   * existing header is never reordered, renamed or shortened, and no data row
   * is touched. A missing column is only ever added in the first column that is
   * free in EVERY row: after the last column name and after any data that sits
   * in columns without a name. The grid is made wider first when it is too narrow.
   *
   * One tab that cannot be changed does not stop the others, or the bot: the
   * problems are returned ([{ tab, missing, error }]; `missing` is empty when the
   * tab could not even be read) for the caller to report.
   * It throws, as before, when the Sheet cannot be used at all: it cannot be
   * opened, the bot may not change it (shared as Viewer), or no tab worked.
   */
  async init(schema = SCHEMA) {
    const have = new Set(await this.b.listTabs());
    const problems = [];
    for (const [tab, cols] of Object.entries(schema)) {
      let missing = null; // null: the tab could not be read, so nobody knows what is missing
      try {
        if (!have.has(tab)) { missing = cols; await this.b.addTab(tab); }
        const values = have.has(tab) ? await this.b.getValues(tab) : [];
        const header = (values[0] || []).map((h) => String(h).trim());
        missing = cols.filter((c) => !header.includes(c));
        if (missing.length) await this.addColumns(tab, missing, values);
      } catch (err) {
        const error = String(err?.message || err);
        if (noPermission(err)) {
          throw Object.assign(new Error(`The bot may not change the Sheet (tab ${tab}): ${error}. Share the Sheet with the bot's service account as Editor.`), { cause: err });
        }
        problems.push({ tab, missing: missing || [], error });
      }
      this.forget(tab);
      this.headers.delete(tab);
    }
    if (problems.length && problems.length === Object.keys(schema).length) {
      throw new Error(`No tab of the Sheet could be prepared: ${problems[0].error}`);
    }
    // A Sheet that needed no change could still be shared as Viewer: write one cell
    // with the value it already has (the Kv tab's first column name) to find out now,
    // not at the first upload.
    if (schema.Kv && !problems.some((p) => p.tab === 'Kv') && this.b.setCells) {
      try {
        const first = ((await this.b.getHeader?.('Kv')) || [])[0];
        if (String(first ?? '').trim() === 'key') await this.b.setCells('Kv', 1, 0, [String(first)]);
      } catch (err) {
        const error = String(err?.message || err);
        if (noPermission(err)) {
          throw Object.assign(new Error(`The bot may not change the Sheet: ${error}. Share the Sheet with the bot's service account as Editor.`), { cause: err });
        }
        problems.push({ tab: 'Kv', missing: [], error });
      }
    }
    return problems;
  }

  /** Put new column names in the first columns that hold nothing in any row. */
  async addColumns(tab, names, values = null) {
    const rows = values || await this.b.getValues(tab);
    const start = rows.reduce((n, row) => Math.max(n, usedCells(row)), 0);
    if (this.b.ensureColumns) await this.b.ensureColumns(tab, start + names.length);
    await this.b.setCells(tab, 1, start, names);
    this.forget(tab);
    this.headers.delete(tab);
  }

  /** After a write: drop the cached copy, and make any read already on its way not cache what it gets. */
  forget(tab) {
    this.gen.set(tab, (this.gen.get(tab) || 0) + 1);
    this.cache.delete(tab);
  }

  async table(tab, { fresh = false } = {}) {
    const hit = this.cache.get(tab);
    if (!fresh && hit && this.clock() - hit.at < this.ttlMs) return hit;
    const gen = this.gen.get(tab) || 0;
    const values = await this.b.getValues(tab);
    const header = (values[0] || []).map((h) => String(h).trim());
    const rows = [];
    for (let i = 1; i < values.length; i++) {
      const v = values[i] || [];
      if (!v.some((x) => String(x ?? '').trim() !== '')) continue;
      const obj = {};
      header.forEach((h, j) => { if (h && !Object.hasOwn(obj, h)) obj[h] = v[j] === undefined || v[j] === null ? '' : String(v[j]); });
      rows.push({ obj, row: i + 1, raw: v });
    }
    const t = { at: this.clock(), header, rows };
    // A write by this copy that landed while this read was on its way makes it old
    // news: it is used for this caller, but not kept for others.
    if ((this.gen.get(tab) || 0) === gen) this.cache.set(tab, t);
    this.headers.set(tab, { at: t.at, header });
    return t;
  }

  /**
   * The tab's column names, read now (only the first row, however long the tab is).
   * Never kept: someone may have inserted a column a moment ago, and a row written
   * under an old list of names would land in the wrong columns.
   */
  async headerOf(tab) {
    const raw = this.b.getHeader ? await this.b.getHeader(tab) : (await this.b.getValues(tab))[0] || [];
    const header = raw.map((h) => String(h).trim());
    this.headers.set(tab, { at: this.clock(), header });
    return header;
  }

  async all(tab, opts) { return (await this.table(tab, opts)).rows.map((r) => ({ ...r.obj })); }

  /** One new Sheet row for `obj`. Columns without a name, and a second column with the same name, stay empty. */
  toRow(header, obj) {
    const seen = new Set();
    return header.map((h) => {
      if (!h || seen.has(h)) return '';
      seen.add(h);
      return obj[h] === undefined || obj[h] === null ? '' : String(obj[h]);
    });
  }

  /**
   * Write only the cells of row `hit` whose value changes from `hit.obj` to `next`.
   * Every other cell (columns people added, formulas, numbers and dates as the
   * Sheet keeps them, a second column with the same name) is never written, and a
   * write that lands at the same moment as someone else's on another cell of the
   * row does not undo theirs. Returns how many cells were written.
   */
  async writeChanged(tab, header, hit, next) {
    const { runs, cells } = this.changedRuns(header, hit, next);
    if (!cells) return 0;
    if (this.b.setRuns) await this.b.setRuns(tab, hit.row, runs);
    else for (const r of runs) await this.b.setCells(tab, hit.row, r.start, r.values);
    return cells;
  }

  /** The cells of row `hit` that change to `next`, as runs of adjacent cells: { runs: [{ start, values }], cells }. */
  changedRuns(header, hit, next) {
    const seen = new Set();
    const cells = [];
    header.forEach((h, j) => {
      if (!h || seen.has(h)) return;
      seen.add(h);
      if (!Object.hasOwn(next, h)) return;
      const val = next[h] === undefined || next[h] === null ? '' : String(next[h]);
      if (val !== String(hit.obj[h] ?? '')) cells.push([j, val]);
    });
    const runs = [];
    for (const [j, val] of cells) {
      const last = runs[runs.length - 1];
      if (last && last.start + last.values.length === j) last.values.push(val); else runs.push({ start: j, values: [val] });
    }
    return { runs, cells: cells.length };
  }

  /**
   * Many rows at once, matched by a key (`keyOf(obj)`, e.g. "video:platform"): under the
   * tab's lock, ONE fresh read; the cells that change in rows that exist are written in ONE
   * call for all of them, and the new rows are added in ONE call. A row the Sheet has twice
   * is written in its first copy only. If the tab or one of the objects' columns is missing
   * (it could not be added yet), nothing is written: { skipped: true }.
   * Returns { updated, added, cells }.
   */
  async upsertMany(tab, keyOf, objs) {
    const list = (objs || []).filter(Boolean);
    if (!list.length) return { updated: 0, added: 0, cells: 0 };
    return withLock(this.locks, tab, async () => {
      let t;
      try { t = await this.table(tab, { fresh: true }); } catch { return { updated: 0, added: 0, cells: 0, skipped: true }; }
      const { header, rows } = t;
      const names = new Set(list.flatMap((o) => Object.keys(o)));
      if (!header.length || [...names].some((n) => !header.includes(n))) return { updated: 0, added: 0, cells: 0, skipped: true };
      const have = new Map();
      for (const r of rows) { const k = keyOf(r.obj); if (k && !have.has(k)) have.set(k, r); }
      const fresh = new Map(); // new rows by key (the last object for a key wins)
      const writes = new Map(); // sheet row -> { hit, next }
      for (const o of list) {
        const k = keyOf(o);
        const hit = have.get(k);
        if (!hit) { fresh.set(k, { ...(fresh.get(k) || {}), ...o }); continue; }
        const was = writes.get(hit.row)?.next || hit.obj;
        writes.set(hit.row, { hit, next: { ...was, ...o } });
      }
      const changed = [];
      let cells = 0;
      for (const { hit, next } of writes.values()) {
        const c = this.changedRuns(header, hit, next);
        if (c.cells) { changed.push({ row: hit.row, runs: c.runs }); cells += c.cells; }
      }
      if (changed.length) {
        if (this.b.setRunsMany) await this.b.setRunsMany(tab, changed);
        else for (const c of changed) await this.b.setRuns(tab, c.row, c.runs);
      }
      if (fresh.size) await this.b.appendRows(tab, [...fresh.values()].map((o) => this.toRow(header, o)));
      if (changed.length || fresh.size) this.forget(tab);
      return { updated: changed.length, added: fresh.size, cells };
    });
  }

  /** Add rows at the end. Does not read the tab's rows (only its column names). */
  async insert(tab, objs) {
    const list = Array.isArray(objs) ? objs : [objs];
    return withLock(this.locks, tab, async () => {
      const header = await this.headerOf(tab);
      await this.b.appendRows(tab, list.map((o) => this.toRow(header, o)));
      this.forget(tab);
      return list;
    });
  }

  /**
   * Merge `patch` into the row whose `key` column equals `value`, as the row is
   * NOW (read fresh). `patch` may be a function of that row (it may be async, but
   * must not use this tab itself); when it returns null nothing is written.
   * Only the cells that change are written. Returns the new row, or null when
   * there is no such row.
   */
  async update(tab, key, value, patch) {
    return this.updateWhere(tab, (o) => o[key] === String(value), patch);
  }

  /** Like update(), for the first row where `match(obj)` is true (read fresh, under the tab's lock). Never adds a row. */
  async updateWhere(tab, match, patch) {
    return withLock(this.locks, tab, async () => {
      const { header, rows } = await this.table(tab, { fresh: true });
      const hit = rows.find((r) => match(r.obj));
      if (!hit) return null;
      const p = typeof patch === 'function' ? await patch({ ...hit.obj }) : patch;
      if (p === null || p === undefined) return { ...hit.obj };
      const next = { ...hit.obj, ...p };
      if (await this.writeChanged(tab, header, hit, next)) this.forget(tab);
      return next;
    });
  }

  async remove(tab, key, value) {
    return withLock(this.locks, tab, async () => {
      const { rows } = await this.table(tab, { fresh: true });
      const hits = rows.filter((r) => r.obj[key] === String(value));
      for (const h of hits.reverse()) await this.b.clearRow(tab, h.row);
      this.forget(tab);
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
      for (let i = 0; i < Math.min(hits.length, objs.length); i++) await this.writeChanged(tab, header, hits[i], objs[i]);
      for (const h of hits.slice(objs.length).reverse()) await this.b.clearRow(tab, h.row);
      if (objs.length > hits.length) await this.b.appendRows(tab, objs.slice(hits.length).map((o) => this.toRow(header, o)));
      this.forget(tab);
      return objs.length;
    });
  }

  // ---- small JSON key/value store (drafts, waiting-for-input, counters) ----
  async kvGet(key, fallback = null, opts = undefined) {
    const row = (await this.all('Kv', opts)).find((r) => r.key === key);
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
      const cur = await this.kvGet(key, fallback, { fresh: true });
      const next = await fn(cur);
      if (next === undefined) return cur;
      if (next === null) { await this.kvDel(key); return null; }
      return this.kvSet(key, next);
    });
  }

  /**
   * A lock that also holds between two running copies of the bot: a Kv row
   * "lock:<name>" saying who holds it and until when. The Sheet has no "write only
   * if nobody else did", so: write our name, wait `pauseMs`, read again, and go on
   * only if our name is still there (checked twice, `pauseMs` apart, so a slow
   * write from the other copy is still seen). A holder that died is ignored after
   * `ttlMs`; a lock left behind by THIS copy (its give-back failed) is taken again
   * at once, since inside one copy the callers already wait for each other.
   * This is a strong guard, not a perfect one: the Sheet cannot promise it.
   * Returns a function that gives the lock back, or null when someone else holds it.
   */
  async lease(name, { ttlMs = 10 * 60_000, pauseMs = 0 } = {}) {
    const key = `lock:${name}`;
    this.instance ||= randomBytes(4).toString('hex');
    const me = `${this.instance}:${randomBytes(4).toString('hex')}`;
    const cur = await this.kvGet(key, null, { fresh: true });
    const mine = String(cur?.owner || '').startsWith(`${this.instance}:`);
    if (cur?.owner && !mine && Number(cur.until) > this.clock()) return null; // someone else holds it
    const giveBack = async () => {
      const last = await this.kvGet(key, null, { fresh: true });
      if (last?.owner === me) await this.kvSet(key, { owner: '', until: 0 });
    };
    try {
      await this.kvSet(key, { owner: me, until: this.clock() + ttlMs });
      for (let n = 0; n < (pauseMs > 0 ? 2 : 1); n++) {
        if (pauseMs > 0) await this.wait(pauseMs);
        const again = await this.kvGet(key, null, { fresh: true });
        if (again?.owner !== me) return null;
      }
    } catch (err) {
      await giveBack().catch(() => {});
      throw err;
    }
    // Given back by emptying the row, not deleting it: one Kv row per lock, reused every time.
    return giveBack;
  }

  /**
   * Move the oldest rows of `tab` (those whose `time` is before `beforeIso`) to
   * `archiveTab`, at most `max` per call. The log is written in time order, so
   * the old rows are one block at the top.
   *
   * Nothing may be lost here, so:
   *   - only one copy of the bot does this at a time (a lease in the Kv tab);
   *   - columns people added to the log are added to the archive too;
   *   - the rows are copied to the archive FIRST;
   *   - then the tab is read again, and rows are removed only if the very same
   *     rows are still in the very same places. If anything moved (someone edited
   *     the top of the tab, another copy got there first) nothing is removed and
   *     an error says so; the copied rows may then appear twice in the archive,
   *     which is harmless.
   * Returns how many rows moved.
   */
  async archiveOld(tab, archiveTab, beforeIso, { max = 500, pauseMs = 0 } = {}) {
    const release = await this.lease(`archive:${tab}`, { pauseMs });
    if (!release) return 0;
    try {
      return await withLock(this.locks, tab, async () => {
        const { header, rows } = await this.table(tab, { fresh: true });
        const old = [];
        for (const r of rows) {
          if (old.length >= max || !r.obj.time || r.obj.time >= beforeIso) break;
          old.push(r);
        }
        if (!old.length) return 0;
        // Every cell of the old rows goes across, also from columns without a name (or
        // with a name used twice): those get an archive column named after where they
        // sat, e.g. "Log column K".
        const width = old.reduce((n, r) => Math.max(n, usedCells(r.raw)), header.length);
        const named = new Map(); // archive column name -> column in `tab`
        for (let j = 0; j < width; j++) { const h = header[j] || ''; if (h && !named.has(h)) named.set(h, j); }
        for (let j = 0; j < width; j++) {
          const h = header[j] || '';
          if (named.get(h) === j || !old.some((r) => String(r.raw[j] ?? '').trim() !== '')) continue;
          // a made-up name that no real column uses (people may have named one like this)
          let name = `${tab} column ${colName(j)}`;
          for (let n = 2; named.has(name); n++) name = `${tab} column ${colName(j)} (${n})`;
          named.set(name, j);
        }
        let target = (await this.table(archiveTab, { fresh: true })).header;
        const extra = [...named.keys()].filter((h) => !target.includes(h));
        if (extra.length) {
          await this.addColumns(archiveTab, extra);
          target = (await this.table(archiveTab, { fresh: true })).header;
        }
        const cell = (r, h) => { const j = named.get(h); const v = j === undefined ? '' : r.raw[j]; return v === undefined || v === null ? '' : String(v); };
        const seen = new Set();
        const pick = target.map((h) => { if (!h || seen.has(h)) return null; seen.add(h); return h; });
        await this.b.appendRows(archiveTab, old.map((r) => pick.map((h) => (h ? cell(r, h) : ''))));
        this.forget(archiveTab);
        const now = await this.table(tab, { fresh: true });
        const still = new Map(now.rows.map((r) => [r.row, r.raw]));
        if (!old.every((r) => still.has(r.row) && sameCells(still.get(r.row), r.raw))) {
          throw new Error(`the ${tab} tab changed while its old rows were being copied, so no row was removed from it (the copied rows may now appear twice in ${archiveTab})`);
        }
        const first = old[0].row;
        const last = old[old.length - 1].row;
        if (this.b.deleteRows && last - first + 1 === old.length) await this.b.deleteRows(tab, first, last);
        else for (const r of [...old].reverse()) await this.b.clearRow(tab, r.row);
        this.forget(tab);
        return old.length;
      });
    } finally {
      await release().catch(() => {});
    }
  }

  /** Old helper, kept for callers that have no Activity object: one plain Log row. */
  async log(who, chat, action, detail = '') {
    try {
      await this.insert('Log', { time: new Date(this.clock()).toISOString(), who, chat, action, detail: String(detail).slice(0, 1000), level: 'info' });
    } catch (err) { console.warn('log failed', err?.message || err); }
  }
}
