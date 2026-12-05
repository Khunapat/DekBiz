// Google Drive: where the finished videos wait.
//
//   <top folder>/                 DRIVE_FOLDER_ID (shared with the bot as Viewer)
//     <Channel>/                  one folder per channel
//       <Series>/                 optional, any depth
//         <Episode>/              any folder that holds a video = one episode
//           video.mp4
//           post.txt              Title / Caption / Hashtags / AI (or a Google Doc)
//           thumbnail.jpg         optional
//       logo.png                  optional: the channel's logo (logo.jpg works too)
//
// Folders whose names start with "_" (like _Posted, _Old) are skipped.
// The bot only reads Drive; what was posted is kept in the Sheet.

import { google } from 'googleapis';

const FOLDER = 'application/vnd.google-apps.folder';
const GDOC = 'application/vnd.google-apps.document';
const MAX_DEPTH = 5;

export const isVideo = (f) => /^video\//.test(f.mimeType || '') || /\.(mp4|mov|m4v|webm)$/i.test(f.name || '');
export const isImage = (f) => /^image\/(jpeg|png)$/.test(f.mimeType || '') || /\.(jpe?g|png)$/i.test(f.name || '');
/** The channel's logo: logo.png or logo.jpg right inside the channel's folder. */
export const isLogo = (f) => /^logo\.(png|jpe?g)$/i.test(String(f.name || '').trim()) && (!f.mimeType || /^image\/(png|jpeg)$/.test(f.mimeType) || /^application\/octet-stream$/.test(f.mimeType));
const fileFacts = (f) => ({ md5: f.md5Checksum || '', modified: f.modifiedTime || '', duration: Number(f.videoMediaMetadata?.durationMillis) ? Math.round(Number(f.videoMediaMetadata.durationMillis) / 1000) : 0 });
export const isText = (f) => f.mimeType === GDOC || /^text\/plain$/.test(f.mimeType || '') || /\.txt$/i.test(f.name || '');

/** Read the episode's text file. Labels are case-insensitive; Caption may run over many lines. */
export function parsePost(text) {
  const out = { title: '', caption: '', hashtags: '', ai: '' };
  const LABELS = { title: 'title', caption: 'caption', description: 'caption', hashtags: 'hashtags', tags: 'hashtags', ai: 'ai', 'ai generated': 'ai', 'ai-generated': 'ai' };
  const lines = String(text || '').replace(/^﻿/, '').split(/\r?\n/);
  let cur = null;
  let labelled = false;
  for (const raw of lines) {
    const m = /^\s*([A-Za-z][A-Za-z -]{0,20}?)\s*[:：]\s?(.*)$/.exec(raw);
    const key = m && LABELS[m[1].trim().toLowerCase()];
    if (key) { labelled = true; cur = key; out[key] = out[key] ? `${out[key]}\n${m[2]}` : m[2]; continue; }
    if (cur) out[cur] += `\n${raw}`;
  }
  // No known label at all (e.g. caption_th.txt: plain caption lines, a credit line, a line of
  // #tags): the whole text is the caption. Lines made only of #tags become the hashtags; the
  // title is the first caption line (YouTube takes 100 characters). Every other line, a
  // credit like "เสียงบรรยาย: ..." included, stays in the caption word for word.
  if (!labelled) {
    const isTags = (l) => /^\s*#\S/.test(l) && l.trim().split(/\s+/).every((w) => /^#\S+$/.test(w));
    out.hashtags = lines.filter(isTags).join(' ');
    out.caption = lines.filter((l) => !isTags(l)).join('\n').replace(/\n{3,}/g, '\n\n');
    out.title = titleFrom(out.caption);
  }
  for (const k of Object.keys(out)) out[k] = out[k].trim();
  out.hashtags = out.hashtags.split(/[\s,]+/).filter(Boolean).map((h) => (h.startsWith('#') ? h : `#${h}`)).join(' ');
  out.ai = /^(no|false|0|n|ไม่)$/i.test(out.ai) ? 'no' : 'yes'; // made with AI unless it says no
  return out;
}

/**
 * A title from a caption's first non-empty line: at most `max` UTF-16 units (what YouTube's
 * 100 counts, and what youtube.cleanTitle cuts at), never splitting an emoji, cut at a space
 * when there is one near the end, with "…" when it was cut.
 */
export function titleFrom(caption, max = 100) {
  const first = String(caption || '').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).find(Boolean) || '';
  if (first.length <= max) return first;
  let cut = '';
  for (const ch of first) { if (cut.length + ch.length > max - 1) break; cut += ch; } // whole characters only
  const space = cut.lastIndexOf(' ');
  return `${(space >= cut.length * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** The episode's text file among a folder's files: a name with post/caption/info/text first, else any text file. */
export const pickText = (kids) => kids.find((f) => isText(f) && /post|caption|info|text/i.test(f.name)) || kids.find(isText) || null;

/**
 * Walk the tree under the root. `source.children(id)` -> [{ id, name, mimeType, size,
 * md5Checksum?, modifiedTime?, videoMediaMetadata? }]. A channel gets `logo` when its
 * folder holds logo.png (or logo.jpg).
 */
export async function scanLibrary(source, rootId) {
  const channels = [];
  const episodes = [];
  const top = (await source.children(rootId)).filter((f) => f.mimeType === FOLDER && !f.name.startsWith('_'));
  for (const ch of top) {
    const channel = { id: ch.id, name: ch.name.trim(), logo: null };
    channels.push(channel);
    const walk = async (folder, path, depth) => {
      const kids = await source.children(folder.id);
      if (depth === 0) {
        const logo = kids.filter(isLogo).sort((a, b) => (/\.png$/i.test(b.name) ? 1 : 0) - (/\.png$/i.test(a.name) ? 1 : 0))[0];
        if (logo) channel.logo = { id: logo.id, name: logo.name, mimeType: logo.mimeType || '', md5: logo.md5Checksum || '', modified: logo.modifiedTime || '', size: Number(logo.size || 0) };
      }
      const video = kids.filter(isVideo).sort((a, b) => Number(b.size || 0) - Number(a.size || 0))[0];
      if (video && depth > 0) {
        const text = pickText(kids);
        const thumb = kids.find((f) => isImage(f) && /thumb|cover/i.test(f.name)) || kids.find(isImage);
        episodes.push({
          folderId: folder.id, channelId: ch.id, channel: ch.name.trim(),
          series: path.slice(0, -1).join(' / '), episode: path.at(-1) || folder.name,
          sort: path.join('/'),
          video: { id: video.id, name: video.name, size: Number(video.size || 0), mimeType: video.mimeType, ...fileFacts(video) },
          text: text ? { id: text.id, mimeType: text.mimeType } : null,
          thumb: thumb ? { id: thumb.id, mimeType: thumb.mimeType } : null,
        });
        return;
      }
      if (depth >= MAX_DEPTH) return;
      for (const sub of kids.filter((f) => f.mimeType === FOLDER && !f.name.startsWith('_'))) {
        await walk(sub, [...path, sub.name.trim()], depth + 1);
      }
    };
    await walk(ch, [], 0);
  }
  const natural = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  episodes.sort((a, b) => natural(a.channel, b.channel) || natural(a.sort, b.sort));
  return { channels, episodes };
}

/** The real Drive, through the Cloud Run service account (read-only). */
export class GoogleDrive {
  constructor() {
    const auth = new google.auth.GoogleAuth({ scopes: ['https://www.googleapis.com/auth/drive.readonly'] });
    this.auth = auth;
    this.api = google.drive({ version: 'v3', auth });
  }

  async children(folderId) {
    const out = [];
    let pageToken;
    do {
      const r = await this.api.files.list({
        q: `'${folderId}' in parents and trashed = false`,
        fields: 'nextPageToken, files(id, name, mimeType, size, md5Checksum, modifiedTime, videoMediaMetadata(durationMillis))', pageSize: 1000, pageToken,
        supportsAllDrives: true, includeItemsFromAllDrives: true,
      });
      out.push(...(r.data.files || []));
      pageToken = r.data.nextPageToken;
    } while (pageToken);
    return out;
  }

  /** What Drive says about one file now: { id, name, mimeType, md5Checksum, modifiedTime, trashed }. */
  async meta(fileId) {
    const r = await this.api.files.get({ fileId, fields: 'id, name, mimeType, md5Checksum, modifiedTime, trashed', supportsAllDrives: true });
    return r.data || {};
  }

  async readText(file) {
    if (file.mimeType === GDOC) {
      const r = await this.api.files.export({ fileId: file.id, mimeType: 'text/plain' }, { responseType: 'text' });
      return String(r.data || '');
    }
    const r = await this.api.files.get({ fileId: file.id, alt: 'media', supportsAllDrives: true }, { responseType: 'text' });
    return String(r.data || '');
  }

  /** File bytes as a Node stream; `range` like "bytes=0-1048575". Long transfers: no 20 s limit. */
  async stream(fileId, { range } = {}) {
    const r = await this.api.files.get({ fileId, alt: 'media', supportsAllDrives: true },
      { responseType: 'stream', timeout: 0, headers: range ? { Range: range } : {} });
    return { stream: r.data, headers: r.headers || {}, status: r.status };
  }

  /** A small Drive-made preview image (JPEG) of a video, or null. */
  async thumbnail(fileId) {
    const r = await this.api.files.get({ fileId, fields: 'thumbnailLink', supportsAllDrives: true });
    const link = r.data.thumbnailLink;
    if (!link) return null;
    const client = await this.auth.getClient();
    const res = await client.request({ url: link.replace(/=s\d+$/, '=s720'), responseType: 'arraybuffer' });
    return { body: Buffer.from(res.data), type: res.headers?.['content-type'] || 'image/jpeg' };
  }
}

/** A whole small file (a logo) as a Buffer; refuses anything over `max` bytes. */
export async function readSmall(drive, fileId, max = 5 * 1024 * 1024) {
  const { stream } = await drive.stream(fileId);
  const chunks = [];
  let n = 0;
  for await (const c of stream) {
    n += c.length;
    if (n > max) { stream.destroy?.(); throw new Error(`the file is larger than ${Math.round(max / 1048576)} MB`); }
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

/** Read the whole file into memory: only for chunks (TikTok) and small files. */
export async function readRange(drive, fileId, start, end) {
  const { stream } = await drive.stream(fileId, { range: `bytes=${start}-${end}` });
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  return Buffer.concat(chunks);
}
