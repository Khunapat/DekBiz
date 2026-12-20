// One example of every card, for validate-cards.mjs and the card test.
import * as F from '../src/flex.js';
import { makeBrand } from '../src/brand.js';

export function samples(base = 'https://example.com', name = process.env.BOT_NAME || '') {
  const brand = makeBrand({ botName: name });
  F.configure({ brand, web: (path) => `https://liff.line.me/2000000000-sample${path}` });
  F.setAssetBase(base); // so the platform marks and channel logos are checked as real https images
  const today = '2026-12-01';
  const color = '#0F766E';
  const v = {
    id: 'v1', channel: 'Night Tales', series: 'Season 1', episode: 'Episode 1', title: 'The door', caption: 'She waited every night.',
    hashtags: '#story #horror', ai: 'yes', status: 'proposed', plan_date: today, plan_time: '13:00', channel_id: 'c1',
  };
  const links = { thumb: `${base}/media/thumb/v1?e=1&s=x`, watch: `${base}/media/watch/v1?e=1&s=x` };
  const o = { today, color, platforms: ['youtube', 'tiktok', 'instagram', 'facebook'], connected: new Set(['youtube', 'tiktok']), links };
  const ch = { id: 'c1', name: 'Night Tales', color, platformList: ['youtube', 'tiktok'], time: '13:00', isActive: true, logo: 'f-logo', logo_v: 'abc123' };
  const cats = { id: 'c2', name: 'Cat Facts', color: '#C2410C', platformList: ['youtube'], time: '18:00', isActive: true };
  const results = [
    { platform: 'youtube', status: 'posted', url: 'https://youtube.com/shorts/x' },
    { platform: 'tiktok', status: 'posted', privacy: 'draft', url: '', started: '2026-12-01T06:00:00Z', finished: '2026-12-01T06:01:00Z' },
    { platform: 'instagram', status: 'failed', error: 'Instagram could not process the video: ERROR', plain: 'Instagram refused the video.' },
    { platform: 'facebook', status: 'skipped', error: 'Facebook account not connected' },
  ];
  const unsure = [results[0], { platform: 'tiktok', status: 'unconfirmed', error: 'upload timed out', plain: 'TikTok took too long to answer. The video may already be there: check the account first.' }];
  const summary = {
    day: today, yesterday: '2026-11-30',
    channels: [
      { id: 'c1', name: 'Night Tales', color, active: true, posted: 4, drafts: 1, failed: 0, today: 1, waiting: 12 },
      { id: 'c2', name: 'Cat Facts', color: '#C2410C', active: true, posted: 1, failed: 1, today: 1, waiting: 2 },
    ],
    attention: [
      { key: 'broken:tiktok:c2', level: 'error', channel: 'Cat Facts', text: 'Cat Facts: the TikTok sign-in stopped working. Connect it again.' },
      { key: 'low:c2', level: 'warning', channel: 'Cat Facts', text: 'Cat Facts has only 2 videos left in Drive (about 2 days).' },
    ],
  };
  const now = { day: today, time: '09:30' };
  // A morning card the size of a real one: Thai post text of 1,500+ characters per video (a
  // caption file without labels is read whole), one video to approve and five drafts. LINE
  // refused such a card for a week (over 50 KB) before the card text was cut (16 Dec 2026).
  const para = 'ร้านก๋วยเตี๋ยวขายชามละห้าสิบบาท แต่กำไรจริงเหลือเท่าไหร่ ลองแยกต้นทุนทีละส่วน ทั้งเส้น น้ำซุป ค่าแรง ค่าเช่า และค่าแก๊ส 🍜 ';
  const longThai = { title: `${para.repeat(2)}`.slice(0, 98), caption: [para.repeat(4), para.repeat(4), para.repeat(3), 'เสียงบรรยาย: AI'].join('\n\n'), hashtags: '#ธุรกิจ #ต้นทุน #กำไร #MBA #story' };
  const tiktokDraft = [results[0], results[1]];
  const bigToday = F.reviewMessage([{ video: { ...v, ...longThai, plan_time: '13:00' }, ...o, logo: '/assets/logos/abc.png?v=1' }], {
    today, now, skipped: 1,
    needs: [1, 2, 3, 4, 5].map((i) => ({ video: { ...v, ...longThai, id: `d${i}`, status: 'posted', plan_date: '2026-11-30' }, ...o, results: tiktokDraft, platforms: ['youtube', 'tiktok'] })),
    low: [{ name: 'Cat Facts', color: '#C2410C', waiting: 0, days: 0 }],
  });
  const draftOnly = [results[0], results[1]];
  const held = { platform: 'youtube', status: 'held', error: 'The same video file was posted to YouTube before: "The door" (Night Tales) on 28 Nov. Check it; tap "Post anyway" only if it should go out again.' };
  const attention = [
    { key: 'hold:c2', level: 'error', kind: 'hold', channel: 'Cat Facts', channelId: 'c2', text: 'Cat Facts: ALL uploads are on hold. Nothing is posted until someone switches the hold off.' },
    { key: 'draft:v4:tiktok', level: 'warning', kind: 'draft', channel: 'Night Tales', channelId: 'c1', videoId: 'v4', text: `Night Tales: "The key" is a TikTok draft. Publish it in TikTok, then tap "It's public now".` },
    { key: 'check:v5', level: 'error', kind: 'checking', channel: 'Night Tales', channelId: 'c1', videoId: 'v5', text: 'Night Tales: "The stairs" may already be on TikTok. Check the account first.' },
  ];
  // auto-post: the plan cards. Three folders in one channel; Thai names to see the real size.
  const auto = { ...ch, time: '08:00', isAuto: true, folderOrder: 'turns' };
  const q = (id, series, title) => ({ ...v, id, series, episode: `Episode ${id.slice(-1)}`, title, status: 'queued', plan_date: '', plan_time: '' });
  const b1 = q('b1', 'เรื่องเล่าธุรกิจ', `${para}`.slice(0, 90));
  const c1 = q('c1v', 'Story C', 'The lift');
  const a2 = q('a2', 'Story A', 'The key');
  const dayRow = (date, video, more = {}) => ({ date, skip: false, stale: false, pin: null, open: true, taken: [], picks: video ? [{ video, source: 'auto' }] : [], ...more });
  const week = [
    dayRow('2026-12-01', null, { open: false, taken: [{ ...v, status: 'posted' }] }),
    dayRow('2026-12-02', b1),
    dayRow('2026-12-03', c1, { pin: { kind: 'video', by: 'Jai' }, picks: [{ video: c1, source: 'pin' }] }),
    dayRow('2026-12-04', null, { skip: true, pin: { kind: 'skip', by: 'Kiak' } }),
    dayRow('2026-12-05', a2, { pin: { kind: 'folder', folder: 'Story A', by: 'Best' }, picks: [{ video: a2, source: 'folder' }] }),
    dayRow('2026-12-06', b1, { stale: true, pin: { kind: 'video', by: 'Jai' } }),
    dayRow('2026-12-07', null),
  ];
  const folders = [{ name: 'Story A', key: 'kA', waiting: 3, next: a2 }, { name: 'เรื่องเล่าธุรกิจ', key: 'kB', waiting: 12, next: b1 }, { name: 'Story C', key: 'kC', waiting: 1, next: c1 }];
  return [
    { title: 'next up (rides with the upload report)', message: F.nextUpMessage([{ channel: auto, date: '2026-12-02', row: week[1], blocked: '', left: 2 }, { channel: { ...cats, isAuto: true }, date: '2026-12-02', row: week[3], blocked: '', left: 5 }, { channel: { ...cats, id: 'c3', name: 'Lo-fi Loops', isAuto: true }, date: '2026-12-02', row: week[6], blocked: 'All uploads are on hold', left: 0 }], { today }) },
    { title: 'one day (automatic pick)', message: F.dayMessage({ channel: auto, date: '2026-12-02', row: week[1], today, links, logo: '/assets/logos/abc.png?v=1' }) },
    { title: 'one day (picked by hand)', message: F.dayMessage({ channel: auto, date: '2026-12-03', row: week[2], today, links }) },
    { title: 'one day (no post)', message: F.dayMessage({ channel: auto, date: '2026-12-04', row: week[3], today }) },
    { title: 'one day (nothing left)', message: F.dayMessage({ channel: auto, date: '2026-12-07', row: week[6], today }) },
    { title: 'pick for a day', message: F.chooseMessage({ channel: auto, date: '2026-12-02', today, folders, videos: [a2, b1, c1, q('a3', 'Story A', 'The stairs')] }) },
    { title: 'plan (7 days)', message: F.planMessage([{ channel: auto, rows: week, logo: '/assets/logos/abc.png?v=1' }, { channel: { ...cats, isAuto: false, folderOrder: 'order' }, rows: week.map((r) => ({ ...r, pin: null, skip: false, stale: false })) }], { today }) },
    { title: 'queue (folders take turns)', message: F.queueMessage([{ channel: auto, queued: [a2, b1, c1], planned: [], folders, next: { date: '2026-12-02', time: '08:00', video: b1 } }], today) },
    {
      title: 'today card (08:00)',
      message: F.reviewMessage([
        { video: { ...v, plan_time: '01:00' }, ...o, logo: '/assets/logos/abc.png?v=1' },
        { video: { ...v, id: 'v2', channel: 'Cat Facts', title: 'Cats sleep 16 h', status: 'posted' }, ...o, color: '#C2410C', links: null, results: [results[0]], platforms: ['youtube'] },
      ], {
        today, now, skipped: 1,
        needs: [{ video: { ...v, id: 'v4', title: 'The key', status: 'posted', plan_date: '2026-11-30' }, ...o, results: draftOnly, platforms: ['youtube', 'tiktok'] }],
        low: [{ name: 'Cat Facts', color: '#C2410C', waiting: 1, days: 1 }],
      }),
    },
    { title: 'today card (long Thai post text, 6 videos)', message: bigToday },
    { title: 'today card (nothing needs you)', message: F.reviewMessage([{ video: { ...v, status: 'posted' }, ...o, results: [results[0]], platforms: ['youtube'] }], { today, now }) },
    { title: 'draft delivered (video)', message: F.videoMessage({ ...v, status: 'posted' }, { ...o, now, results: draftOnly, platforms: ['youtube', 'tiktok'], accounts: { tiktok: 'nighttales' } }, 'Draft') },
    { title: 'held duplicate (video)', message: F.videoMessage({ ...v, status: 'failed' }, { ...o, now, results: [held], platforms: ['youtube'] }, 'Needs checking') },
    { title: 'on hold (video)', message: F.videoMessage({ ...v, status: 'approved', decided_by: 'Kiak' }, { ...o, now, hold: true }, 'On hold') },
    { title: 'post again: confirm', message: F.againConfirmMessage({ ...v, status: 'partial' }, { text: 'Post "The door" (Episode 1, Night Tales) again to the TikTok account "nighttales"? Only if you looked there and it is NOT there: if it is, this makes a second copy.', checked: 'tiktok@2026-12-01T06:00:00Z', color }) },
    { title: 'post anyway: confirm', message: F.dupConfirmMessage({ ...v, status: 'failed' }, { platform: 'youtube', said: held.error, color }) },
    { title: 'problems', message: F.problemsMessage(attention) },
    { title: 'drafts', message: F.draftsMessage([{ video: { ...v, id: 'v4', title: 'The key' }, platform: 'tiktok', at: '2026-12-01T06:01:00Z', color }], { when: () => 'Today 13:01' }) },
    { title: 'daily summary (needs attention)', message: F.summaryMessage(summary, { checks: 24 }) },
    { title: 'daily summary (all fine)', message: F.summaryMessage({ ...summary, attention: [] }, { checks: 24 }) },
    { title: 'failed video (retry)', message: F.videoMessage({ ...v, status: 'failed' }, { ...o, results: results.slice(2) }, 'Failed') },
    { title: 'unconfirmed upload (check first)', message: F.reportMessage([{ video: { ...v, status: 'partial' }, channel: ch, results: unsure }]) },
    { title: 'approved video', message: F.videoMessage({ ...v, status: 'approved', decided_by: 'Kiak' }, o, 'Approved') },
    { title: 'rejected video', message: F.videoMessage({ ...v, status: 'rejected', decided_by: 'Best' }, o, 'Rejected') },
    { title: 'partly posted video', message: F.videoMessage({ ...v, status: 'partial' }, { ...o, results }, 'Partial') },
    { title: 'swap list', message: F.swapMessage(v, [{ ...v, id: 'v3', title: 'The key', episode: 'Episode 2' }], { color }) },
    { title: 'upload report', message: F.reportMessage([{ video: { ...v, status: 'partial' }, channel: ch, results }, { video: { ...v, id: 'v4', status: 'posted' }, channel: ch, results: results.slice(0, 1) }]) },
    { title: 'channels', message: F.channelsMessage([{ channel: ch, connected: { youtube: 'Night Tales TV', tiktok: '' }, queued: 3 }, { channel: { ...cats, isActive: false, isHeld: true }, connected: { youtube: '' }, queued: 0 }]) },
    { title: 'connect', message: F.connectMessage([{ channel: ch, platform: 'tiktok', url: `${base}/connect/tiktok/c1?e=1&s=x`, ready: true }]) },
    { title: 'queue', message: F.queueMessage([{ channel: ch, queued: [v], planned: [{ ...v, status: 'approved' }] }, { channel: cats, queued: [], planned: [] }], today) },
    { title: 'status', message: F.statusMessage({ push: { used: 42, limit: 300 }, ai: { off: false, resting: false }, members: 3, drive: 'folder set', channels: 'Night Tales', last: { scan: 'x', tick: 'x', ai: '' }, when: (x) => (x ? 'Today 09:00' : 'not yet') }) },
    { title: 'help', message: F.helpMessage() },
    { title: 'info', message: F.infoMessage({ title: `This is now the ${brand.name} team group ✓`, sub: 'x', lines: ['y'], buttons: [F.say('Help', brand.cmd('help'))] }) },
    { title: 'web app link', message: F.infoMessage({ title: `${brand.name} on the web`, sub: 'Every channel, the queue, settings and the activity log', buttons: [F.link('Open the web app', 'https://liff.line.me/2000000000-sample')], web: null }) },
  ];
}
