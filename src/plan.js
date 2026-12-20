// The plan: which video a channel posts on which day.
//
// A channel's videos sit in folders inside its Drive folder (a series, a kind of content).
// Which folder is next is the channel's "folder order":
//   turns    the folders take turns: A, B, C, A, B, C ...            (the default)
//   shuffle  a folder picked as if by chance, never the same twice in a row
//   order    finish the first folder, then the second ...            (how it was before)
// Inside a folder the episodes always go in their natural order (Episode 2 before 10).
//
// A person can decide a day by hand (a "pin", one row of the Plan tab):
//   video    that very video
//   folder   the next video of that folder
//   skip     nothing that day
// A pin that cannot be kept (its video was posted, removed or held meanwhile; its folder
// has nothing left) is `stale`: the day falls back to the folder order.
//
// planDays() is the one place this is worked out, with nothing but its arguments (no
// clock, no chance): the hourly check, the LINE cards, the web calendar and the AI all
// show what it says, so what people see planned is what the bot will post.

import { createHash } from 'node:crypto';
import { addDays, isDayKey } from './dates.js';

export const ORDERS = ['turns', 'shuffle', 'order'];
export const ORDER_WORD = { turns: 'Folders take turns', shuffle: 'Shuffle the folders', order: 'One folder after the other' };
/** A channel's folder order as its Sheet cell says it; anything else is "turns". */
export const orderOf = (ch) => {
  const s = String(ch?.folder_order || '').trim().toLowerCase();
  return ORDERS.includes(s) ? s : 'turns';
};
export const PIN_KINDS = ['video', 'folder', 'skip'];
/** Who approved a video the bot posted by itself (Videos.decided_by). */
export const AUTO_BY = 'auto-post';

const natural = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
/** Natural order, with plain text order to part two names that differ only by case or accents. */
const byName = (a, b) => natural(a, b) || (a < b ? -1 : a > b ? 1 : 0);

/**
 * A video's folder: the first folder inside its channel. '' when its episode folder sits
 * right in the channel. (Videos.series is "Folder / Sub-folder", made by the Drive scan.)
 */
export const folderOf = (v) => String(v?.series || '').split(' / ')[0].trim();
/** How a folder is named to people. */
export const folderName = (f) => String(f || '') || 'No folder';
/** A short stand-in for a folder name on a LINE button (a Thai name would not fit in its data). */
export const folderKey = (name) => createHash('sha256').update(String(name || '')).digest('base64url').slice(0, 10);

/** The folders of `videos`, in the order they take turns: [{ name, key, waiting, next }]. */
export function foldersOf(videos = []) {
  const by = new Map();
  for (const v of videos) {
    const f = folderOf(v);
    if (!by.has(f)) by.set(f, { name: f, key: folderKey(f), waiting: 0, next: v });
    by.get(f).waiting++;
  }
  return [...by.values()].sort((a, b) => byName(a.name, b.name));
}

const PLANNED = new Set(['proposed', 'approved', 'uploading', 'posted', 'partial', 'failed']);
/**
 * The folder of the channel's latest planned or posted video (the turn that was taken
 * last), or null when nothing was planned yet. `videos`: the channel's videos.
 */
export function lastFolder(videos = []) {
  return lastAfter(videos.filter((v) => PLANNED.has(v.status) && isDayKey(v.plan_date)), null);
}
/** The folder whose turn came last once `videos` (each planned for a day and time) had theirs, after `last`. */
function lastAfter(videos, last = null) {
  // the moments something was planned for, oldest first, with the folders of each
  const moments = new Map();
  for (const v of videos) {
    const k = `${v.plan_date} ${v.plan_time || ''}`;
    if (!moments.has(k)) moments.set(k, []);
    moments.get(k).push(v);
  }
  for (const k of [...moments.keys()].sort()) {
    const list = moments.get(k);
    const folders = [...new Set(list.map(folderOf))].sort(byName);
    // when the approvals of one moment have their own stamps (the bot approves one after the other), the last one decides
    const stamps = new Set(list.map((v) => v.decided_at || ''));
    if (folders.length > 1 && stamps.size === list.length && !stamps.has('')) {
      last = folderOf([...list].sort((a, b) => String(a.decided_at).localeCompare(String(b.decided_at))).at(-1));
      continue;
    }
    // Several folders at one moment (more than one video a day, chosen by one hourly check):
    // they were taken in turn order after `last`, so the last of them is the one just
    // before the turn comes back to where it started.
    const upTo = last === null ? 0 : folders.filter((f) => byName(f, last) <= 0).length;
    last = folders[(upTo || folders.length) - 1];
  }
  return last;
}

/**
 * A number from a text, the same every time and well mixed (a simple hash would make two
 * folders alternate day by day instead of looking shuffled).
 */
const numberFrom = (s) => createHash('sha256').update(String(s)).digest().readUInt32BE(0);

/**
 * The next video by the folder order alone. `left`: the videos not picked yet, in posting
 * order. `last`: the folder that had the turn before (null: none). `key`: what a shuffle
 * is drawn from (channel, day, slot).
 */
export function nextByOrder(order, left, last, key = '') {
  if (!left.length) return null;
  if (order === 'order') return left[0];
  const folders = [...new Set(left.map(folderOf))].sort(byName);
  let f;
  if (order === 'shuffle') {
    const pool = folders.length > 1 && last !== null ? folders.filter((x) => x !== last) : folders;
    f = pool[numberFrom(key) % pool.length];
  } else {
    // turns: the folder after the last one, going round; the first when nothing was posted yet
    f = last === null ? folders[0] : folders.find((x) => byName(x, last) > 0) ?? folders[0];
  }
  return left.find((v) => folderOf(v) === f) || left[0];
}

/**
 * What a channel posts on each of `days` days from `start`.
 *   order     'turns' | 'shuffle' | 'order'
 *   pickable  the videos that may be picked, in posting order
 *   inOrder   the ones of them the folder order may take by itself (default: all). A video
 *             outside it goes out only when a person picks that very video for a day.
 *   pins      Map 'YYYY-MM-DD' -> { kind: 'video' | 'folder' | 'skip', video_id, folder, by }
 *   last      the folder that had the last turn (lastFolder), or null
 *   slots     (day) -> how many videos that day takes (default 1)
 *   taken     Map 'YYYY-MM-DD' -> the videos already planned or posted that day (they use
 *             up the day's places and their folders had their turn)
 *   seed      what makes one channel's shuffle differ from another's (its id)
 * Returns one row per day:
 *   { date, skip, picks: [{ video, source: 'pin' | 'folder' | 'auto' }], pin, stale, taken }
 * `pin` is the day's pin (or null); `stale`: it could not be kept (the day follows the order).
 */
export function planDays({ order = 'turns', pickable = [], inOrder = null, pins = new Map(), last = null, start, days = 7, slots = () => 1, taken = new Map(), seed = '' } = {}) {
  const left = [...pickable];
  // what the folder order (and a folder pin) may take: `inOrder` when given, else everything
  const allowed = inOrder ? new Set(inOrder) : null;
  const take = (v) => { const i = left.indexOf(v); if (i >= 0) left.splice(i, 1); };
  // A video someone picked for a day is kept for that day: until then the folder order
  // passes it by (its folder goes on with the next episode).
  const keptFor = new Map();
  for (const [d, p] of pins) if (p?.kind === 'video' && p.video_id && !(keptFor.get(p.video_id) < d)) keptFor.set(p.video_id, d);
  const out = [];
  for (let n = 0; n < days; n++) {
    const date = addDays(start, n);
    const pin = pins.get(date) || null;
    const free = left.filter((v) => (!allowed || allowed.has(v)) && !(keptFor.get(v.id) > date));
    const had = taken.get(date) || [];
    if (had.length) last = lastAfter(had.filter((v) => PLANNED.has(v.status)), last);
    if (pin?.kind === 'skip') { out.push({ date, skip: true, picks: [], pin, stale: false, taken: had }); continue; }
    const want = Math.max(0, (Number(slots(date)) || 0) - had.length);
    const picks = [];
    let stale = false;
    for (let i = 0; i < want; i++) {
      let video = null;
      let source = 'auto';
      if (pin?.kind === 'video' && i === 0) {
        video = left.find((v) => v.id === pin.video_id) || null;
        if (video) source = 'pin'; else stale = true;
      } else if (pin?.kind === 'folder') {
        video = free.find((v) => folderOf(v) === String(pin.folder || '')) || null;
        if (video) source = 'folder'; else stale = true;
      }
      video ||= nextByOrder(order, free, last, `${seed}|${date}|${had.length + i}`);
      if (!video) break;
      take(video);
      if (free.includes(video)) free.splice(free.indexOf(video), 1);
      last = folderOf(video);
      picks.push({ video, source });
    }
    out.push({ date, skip: false, picks, pin, stale, taken: had });
  }
  return out;
}
