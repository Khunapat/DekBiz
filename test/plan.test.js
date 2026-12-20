import test from 'node:test';
import assert from 'node:assert/strict';
import { planDays, nextByOrder, folderOf, foldersOf, folderKey, lastFolder, orderOf } from '../src/plan.js';

/** Videos of one channel in posting order: vids({ A: 3, B: 2 }) -> A1 A2 A3 B1 B2 ('' = right in the channel). */
function vids(spec) {
  const out = [];
  for (const [folder, n] of Object.entries(spec)) {
    for (let i = 1; i <= n; i++) out.push({ id: `${folder || 'root'}${i}`, series: folder, episode: `Episode ${i}`, title: `${folder || 'root'}${i}`, status: 'queued' });
  }
  return out;
}
const ids = (rows) => rows.map((r) => (r.skip ? 'skip' : r.picks.map((p) => p.video.id).join('+') || '-'));
const plan = (o) => planDays({ start: '2026-12-21', days: 7, seed: 'ch1', ...o });

test('a video\'s folder is the first folder inside its channel', () => {
  assert.equal(folderOf({ series: 'Story A / Season 2' }), 'Story A');
  assert.equal(folderOf({ series: 'Story A' }), 'Story A');
  assert.equal(folderOf({ series: '' }), '', 'an episode right in the channel has no folder');
  const f = foldersOf(vids({ 'Story 10': 1, 'Story 2': 2, '': 1 }));
  assert.deepEqual(f.map((x) => [x.name, x.waiting, x.next.id]), [['', 1, 'root1'], ['Story 2', 2, 'Story 21'], ['Story 10', 1, 'Story 101']]);
  assert.match(folderKey('นิทานก่อนนอน'), /^[\w-]{10}$/, 'a Thai name becomes a short key for a LINE button');
  assert.notEqual(folderKey('A'), folderKey('B'));
});

test('folder order comes from the channel\'s cell; anything else means "turns"', () => {
  assert.equal(orderOf({ folder_order: 'Shuffle ' }), 'shuffle');
  assert.equal(orderOf({ folder_order: 'order' }), 'order');
  assert.equal(orderOf({ folder_order: '' }), 'turns');
  assert.equal(orderOf({ folder_order: 'random?' }), 'turns');
});

test('turns: the folders take turns, episodes inside a folder stay in order', () => {
  const rows = plan({ order: 'turns', pickable: vids({ A: 3, B: 2, C: 1 }) });
  assert.deepEqual(ids(rows), ['A1', 'B1', 'C1', 'A2', 'B2', 'A3', '-']);
  assert.ok(rows.every((r) => r.picks.every((p) => p.source === 'auto')));
  assert.equal(rows[0].date, '2026-12-21');
  assert.equal(rows[6].date, '2026-12-27');
});

test('turns go on from the folder that was posted last, also when that folder is used up or gone', () => {
  assert.deepEqual(ids(plan({ order: 'turns', pickable: vids({ A: 2, B: 2, C: 2 }), last: 'B', days: 3 })), ['C1', 'A1', 'B1']);
  assert.deepEqual(ids(plan({ order: 'turns', pickable: vids({ A: 2, C: 2 }), last: 'B', days: 3 })), ['C1', 'A1', 'C2'], 'B has nothing left: C is next');
  assert.deepEqual(ids(plan({ order: 'turns', pickable: vids({ A: 2, C: 2 }), last: 'Z', days: 2 })), ['A1', 'C1'], 'after the last folder it starts again');
  assert.deepEqual(ids(plan({ order: 'turns', pickable: vids({ A: 3 }), last: 'A', days: 2 })), ['A1', 'A2'], 'one folder: it simply goes on');
});

test('two folders whose names differ only by case both get their turn', () => {
  const rows = plan({ order: 'turns', pickable: [...vids({ 'story a': 2 }), ...vids({ 'Story A': 2 })].map((v, i) => ({ ...v, id: `v${i}` })), days: 4 });
  const folders = rows.map((r) => folderOf(r.picks[0].video));
  assert.deepEqual(new Set(folders.slice(0, 2)).size, 2);
  assert.deepEqual(folders[0], folders[2]);
});

test('order: one folder after the other, as it was before', () => {
  assert.deepEqual(ids(plan({ order: 'order', pickable: vids({ A: 3, B: 2 }) })), ['A1', 'A2', 'A3', 'B1', 'B2', '-', '-']);
});

test('shuffle: the same every time it is asked, never the same folder twice in a row, every folder gets posts', () => {
  // 15 days out of 3 x 10 videos: two folders always have something left
  const o = { order: 'shuffle', pickable: vids({ A: 10, B: 10, C: 10 }), days: 15 };
  const a = plan(o);
  assert.deepEqual(ids(a), ids(plan(o)), 'asked again: the same plan (the calendar shows what will really post)');
  const folders = a.map((r) => folderOf(r.picks[0].video));
  for (let i = 1; i < folders.length; i++) assert.notEqual(folders[i], folders[i - 1], `day ${i}`);
  assert.deepEqual([...new Set(folders)].sort(), ['A', 'B', 'C']);
  // inside a folder the episodes are still in order
  for (const f of ['A', 'B', 'C']) {
    const got = a.filter((r) => folderOf(r.picks[0].video) === f).map((r) => Number(r.picks[0].video.id.slice(1)));
    assert.deepEqual(got, [...got].sort((x, y) => x - y));
  }
  assert.notDeepEqual(ids(plan({ ...o, seed: 'another channel' })), ids(a), 'another channel has its own shuffle');
  assert.equal(nextByOrder('shuffle', vids({ A: 2 }), 'A', 'k').id, 'A1', 'one folder: it is that one');
});

test('pins: a video, a folder, a skip; the turns go on after them', () => {
  const pins = new Map([
    ['2026-12-22', { kind: 'video', video_id: 'C1', by: 'Kiak' }],
    ['2026-12-23', { kind: 'skip', by: 'Jai' }],
    ['2026-12-24', { kind: 'folder', folder: 'A', by: 'Best' }],
  ]);
  const rows = plan({ order: 'turns', pickable: vids({ A: 3, B: 3, C: 2 }), pins, days: 6 });
  assert.deepEqual(ids(rows), ['A1', 'C1', 'skip', 'A2', 'B1', 'C2']);
  assert.deepEqual(rows.map((r) => r.picks[0]?.source || (r.skip ? 'skip' : '')), ['auto', 'pin', 'skip', 'folder', 'auto', 'auto']);
  assert.equal(rows[1].pin.by, 'Kiak');
  assert.equal(rows[2].skip, true);
  assert.equal(rows[0].pin, null);
});

test('a pin that cannot be kept is stale and the day follows the order', () => {
  const pins = new Map([
    ['2026-12-21', { kind: 'video', video_id: 'gone' }],
    ['2026-12-22', { kind: 'folder', folder: 'Nothing here' }],
  ]);
  const rows = plan({ order: 'turns', pickable: vids({ A: 2, B: 2 }), pins, days: 3 });
  assert.deepEqual(ids(rows), ['A1', 'B1', 'A2']);
  assert.deepEqual(rows.map((r) => r.stale), [true, true, false]);
  assert.equal(rows[0].picks[0].source, 'auto');
});

test('a video picked for a later day is kept for that day: the order passes it by until then', () => {
  const pins = new Map([['2026-12-23', { kind: 'video', video_id: 'A1' }]]);
  const rows = plan({ order: 'order', pickable: vids({ A: 3 }), pins, days: 4 });
  assert.deepEqual(ids(rows), ['A2', 'A3', 'A1', '-']);
  assert.equal(rows[2].stale, false);
  assert.equal(rows[2].picks[0].source, 'pin');
  // also when its day is beyond the days asked for, and with a folder pin on the way
  const far = new Map([['2027-01-30', { kind: 'video', video_id: 'B1' }], ['2026-12-22', { kind: 'folder', folder: 'B' }]]);
  assert.deepEqual(ids(plan({ order: 'turns', pickable: vids({ A: 2, B: 2 }), pins: far, days: 4 })), ['A1', 'B2', 'A2', '-']);
});

test('videos outside `inOrder` are left to a person: the order never takes them, a video pin does', () => {
  const all = vids({ A: 3, B: 1 });
  const inOrder = all.filter((v) => v.id !== 'A2' && v.id !== 'A3'); // the folder A waits at A2
  assert.deepEqual(ids(plan({ order: 'turns', pickable: all, inOrder, days: 3 })), ['A1', 'B1', '-']);
  const pins = new Map([['2026-12-21', { kind: 'video', video_id: 'A3' }]]);
  assert.deepEqual(ids(plan({ order: 'turns', pickable: all, inOrder, pins, days: 3 })), ['A3', 'B1', 'A1']);
});

test('a pin for a video in a folder with no name (right in the channel)', () => {
  const pins = new Map([['2026-12-21', { kind: 'folder', folder: '' }]]);
  assert.deepEqual(ids(plan({ order: 'turns', pickable: vids({ A: 1, '': 2 }), pins, last: '', days: 2 })), ['root1', 'A1']);
});

test('several videos a day, and a day that takes none', () => {
  const two = plan({ order: 'turns', pickable: vids({ A: 3, B: 3 }), slots: () => 2, days: 2 });
  assert.deepEqual(ids(two), ['A1+B1', 'A2+B2']);
  const pins = new Map([['2026-12-21', { kind: 'video', video_id: 'B2' }], ['2026-12-22', { kind: 'folder', folder: 'B' }]]);
  assert.deepEqual(ids(plan({ order: 'turns', pickable: vids({ A: 3, B: 4 }), slots: () => 2, pins, days: 2 })), ['B2+A1', 'B1+B3'], 'a video pin is the first pick; a folder pin is for the whole day');
  const none = plan({ order: 'turns', pickable: vids({ A: 2 }), slots: (d) => (d === '2026-12-21' ? 0 : 1), days: 2 });
  assert.deepEqual(ids(none), ['-', 'A1'], 'today is already done: the first video is tomorrow\'s');
});

test('nothing left: empty days, never an error', () => {
  assert.deepEqual(ids(plan({ pickable: [], days: 2 })), ['-', '-']);
  assert.equal(nextByOrder('turns', [], null), null);
});

test('the last turn is the folder of the latest planned or posted video', () => {
  const v = (id, series, status, plan_date, plan_time = '08:00') => ({ id, series, status, plan_date, plan_time, updated: '' });
  assert.equal(lastFolder([]), null);
  assert.equal(lastFolder([v('a', 'A', 'queued', '')]), null, 'a queued video took no turn');
  assert.equal(lastFolder([v('a', 'A', 'posted', '2026-12-19'), v('b', 'B / S1', 'posted', '2026-12-20'), v('c', 'C', 'rejected', '2026-12-21')]), 'B');
  assert.equal(lastFolder([v('a', 'A', 'posted', '2026-12-20', '08:00'), v('b', 'B', 'approved', '2026-12-20', '18:00')]), 'B');
  assert.equal(lastFolder([v('a', '', 'failed', '2026-12-20')]), '', 'a video right in the channel: the folder with no name');
});
