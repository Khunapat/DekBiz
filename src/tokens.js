// OAuth tokens of the connected platform accounts. They are NEVER in the Sheet
// or the repo: they live in ONE Secret Manager secret (TOKEN_SECRET, made by
// setup.sh) as a JSON object { "<platform>:<channelId>": { ...tokens } }.
// The bot's service account may only read that secret and add/destroy its
// versions. Old versions are destroyed after each write so only one is kept.

import { google } from 'googleapis';
import { withLock } from './lock.js';

export class SecretManagerTokens {
  constructor({ project, secret }) {
    if (!project || !secret) throw new Error('GOOGLE_CLOUD_PROJECT and TOKEN_SECRET are required for tokens');
    this.parent = `projects/${project}/secrets/${secret}`;
    const auth = new google.auth.GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
    this.api = google.secretmanager({ version: 'v1', auth });
    this.cache = null;
    this.locks = new Map();
  }

  async load() {
    if (this.cache) return this.cache;
    try {
      const r = await this.api.projects.secrets.versions.access({ name: `${this.parent}/versions/latest` });
      this.cache = JSON.parse(Buffer.from(r.data.payload.data, 'base64').toString('utf8') || '{}');
    } catch (err) {
      if (Number(err?.code ?? err?.status) !== 404) throw err; // 404: no version yet
      this.cache = {};
    }
    return this.cache;
  }

  async save(all) {
    const r = await this.api.projects.secrets.addVersion({
      parent: this.parent, requestBody: { payload: { data: Buffer.from(JSON.stringify(all)).toString('base64') } },
    });
    this.cache = all;
    const keep = r.data.name;
    try {
      const list = await this.api.projects.secrets.versions.list({ parent: this.parent, filter: 'state:ENABLED' });
      for (const v of list.data.versions || []) {
        if (v.name !== keep) await this.api.projects.secrets.versions.destroy({ name: v.name, requestBody: {} });
      }
    } catch (err) { console.warn('could not destroy old token versions', err?.message || err); }
  }

  async get(key) { return (await this.load())[key] || null; }
  set(key, value) {
    return withLock(this.locks, 'all', async () => {
      this.cache = null; // re-read: never overwrite a newer version
      const all = { ...(await this.load()) };
      if (JSON.stringify(all[key]) === JSON.stringify(value)) return;
      if (value === null) delete all[key]; else all[key] = value;
      await this.save(all);
    });
  }
  del(key) { return this.set(key, null); }
}

/** Same shape, in memory (tests, local runs). */
export class MemoryTokens {
  constructor(init = {}) { this.all = structuredClone(init); this.writes = 0; }
  async get(key) { return this.all[key] ? structuredClone(this.all[key]) : null; }
  async set(key, value) { this.writes++; if (value === null) delete this.all[key]; else this.all[key] = structuredClone(value); }
  async del(key) { return this.set(key, null); }
}

export const tokenKey = (platform, channelId) => `${platform}:${channelId}`;
