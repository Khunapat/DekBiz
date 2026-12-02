// One example of every card, for validate-cards.mjs and the card test.
import * as F from '../src/flex.js';
import { makeBrand } from '../src/brand.js';

export function samples(base = 'https://example.com', name = process.env.BOT_NAME || '') {
  const brand = makeBrand({ botName: name });
  F.configure({ brand, web: (path) => `https://liff.line.me/2000000000-sample${path}` });
  const today = '2026-12-01';
  const color = '#0F766E';
  const v = {
    id: 'v1', channel: 'Night Tales', series: 'Season 1', episode: 'Episode 1', title: 'The door', caption: 'She waited every night.',
    hashtags: '#story #horror', ai: 'yes', status: 'proposed', plan_date: today, plan_time: '13:00', channel_id: 'c1',
  };
  const links = { thumb: `${base}/media/thumb/v1?e=1&s=x`, watch: `${base}/media/watch/v1?e=1&s=x` };
  const o = { today, color, platforms: ['youtube', 'tiktok', 'instagram', 'facebook'], connected: new Set(['youtube', 'tiktok']), links };
  const ch = { id: 'c1', name: 'Night Tales', color, platformList: ['youtube', 'tiktok'], time: '13:00', isActive: true };
  const cats = { id: 'c2', name: 'Cat Facts', color: '#C2410C', platformList: ['youtube'], time: '18:00', isActive: true };
  const results = [
    { platform: 'youtube', status: 'posted', url: 'https://youtube.com/shorts/x' },
    { platform: 'tiktok', status: 'posted', url: '', note: 'In the TikTok app inbox: open TikTok and post it' },
    { platform: 'instagram', status: 'failed', error: 'Instagram could not process the video: ERROR', plain: 'Instagram refused the video.' },
    { platform: 'facebook', status: 'skipped', error: 'Facebook account not connected' },
  ];
  const unsure = [results[0], { platform: 'tiktok', status: 'unconfirmed', error: 'upload timed out', plain: 'TikTok took too long to answer. The video may already be there: check the account first.' }];
  const summary = {
    day: today, yesterday: '2026-11-30',
    channels: [
      { id: 'c1', name: 'Night Tales', color, active: true, posted: 4, failed: 0, today: 1, waiting: 12 },
      { id: 'c2', name: 'Cat Facts', color: '#C2410C', active: true, posted: 1, failed: 1, today: 1, waiting: 2 },
    ],
    attention: [
      { key: 'broken:tiktok:c2', level: 'error', channel: 'Cat Facts', text: 'Cat Facts: the TikTok sign-in stopped working. Connect it again.' },
      { key: 'low:c2', level: 'warning', channel: 'Cat Facts', text: 'Cat Facts has only 2 videos left in Drive (about 2 days).' },
    ],
  };
  return [
    { title: 'review card (08:00)', message: F.reviewMessage([{ video: v, ...o }, { video: { ...v, id: 'v2', channel: 'Cat Facts', title: 'Cats sleep 16 h' }, ...o, color: '#C2410C', links: null }], { today, skipped: 1 }) },
    { title: 'daily summary (needs attention)', message: F.summaryMessage(summary, { checks: 24 }) },
    { title: 'daily summary (all fine)', message: F.summaryMessage({ ...summary, attention: [] }, { checks: 24 }) },
    { title: 'failed video (retry)', message: F.videoMessage({ ...v, status: 'failed' }, { ...o, results: results.slice(2) }, 'Failed') },
    { title: 'unconfirmed upload (check first)', message: F.reportMessage([{ video: { ...v, status: 'partial' }, channel: ch, results: unsure }]) },
    { title: 'approved video', message: F.videoMessage({ ...v, status: 'approved', decided_by: 'Kiak' }, o, 'Approved') },
    { title: 'rejected video', message: F.videoMessage({ ...v, status: 'rejected', decided_by: 'Best' }, o, 'Rejected') },
    { title: 'partly posted video', message: F.videoMessage({ ...v, status: 'partial' }, { ...o, results }, 'Partial') },
    { title: 'swap list', message: F.swapMessage(v, [{ ...v, id: 'v3', title: 'The key', episode: 'Episode 2' }], { color }) },
    { title: 'upload report', message: F.reportMessage([{ video: { ...v, status: 'partial' }, channel: ch, results }, { video: { ...v, id: 'v4', status: 'posted' }, channel: ch, results: results.slice(0, 1) }]) },
    { title: 'channels', message: F.channelsMessage([{ channel: ch, connected: { youtube: 'Night Tales TV', tiktok: '' }, queued: 3 }, { channel: { ...cats, isActive: false }, connected: { youtube: '' }, queued: 0 }], { connectLink: () => `${base}/connect/tiktok/c1?e=1&s=x` }) },
    { title: 'connect', message: F.connectMessage([{ channel: ch, platform: 'tiktok', url: `${base}/connect/tiktok/c1?e=1&s=x`, ready: true }]) },
    { title: 'queue', message: F.queueMessage([{ channel: ch, queued: [v], planned: [{ ...v, status: 'approved' }] }, { channel: cats, queued: [], planned: [] }], today) },
    { title: 'status', message: F.statusMessage({ push: { used: 42, limit: 300 }, ai: { label: 'Gemini' }, members: 3, drive: 'folder set', channels: 'Night Tales' }) },
    { title: 'help', message: F.helpMessage() },
    { title: 'info', message: F.infoMessage({ title: `This is now the ${brand.name} team group ✓`, sub: 'x', lines: ['y'], buttons: [F.say('Help', brand.cmd('help'))] }) },
    { title: 'web app link', message: F.infoMessage({ title: `${brand.name} on the web`, sub: 'Every channel, the queue, settings and the activity log', buttons: [F.link('Open the web app', 'https://liff.line.me/2000000000-sample')], web: null }) },
  ];
}
