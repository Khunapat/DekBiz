// One example of every card, for validate-cards.mjs and the card test.
import * as F from '../src/flex.js';

export function samples(base = 'https://example.com') {
  const today = '2026-12-01';
  const v = {
    id: 'v1', channel: 'Night Tales', series: 'Season 1', episode: 'Episode 1', title: 'The door', caption: 'She waited every night.',
    hashtags: '#story #horror', ai: 'yes', status: 'proposed', plan_date: today, plan_time: '13:00', channel_id: 'c1',
  };
  const links = { thumb: `${base}/media/thumb/v1?e=1&s=x`, watch: `${base}/media/watch/v1?e=1&s=x` };
  const o = { today, platforms: ['youtube', 'tiktok', 'instagram', 'facebook'], connected: new Set(['youtube', 'tiktok']), links };
  const ch = { id: 'c1', name: 'Night Tales', platformList: ['youtube', 'tiktok'], time: '13:00', isActive: true };
  const results = [
    { platform: 'youtube', status: 'posted', url: 'https://youtube.com/shorts/x' },
    { platform: 'tiktok', status: 'posted', url: '', note: 'In the TikTok app inbox: open TikTok and post it' },
    { platform: 'instagram', status: 'failed', error: 'Instagram could not process the video' },
    { platform: 'facebook', status: 'skipped', error: 'Facebook account not connected' },
  ];
  return [
    { title: 'review card (08:00)', message: F.reviewMessage([{ video: v, ...o }, { video: { ...v, id: 'v2', channel: 'Cat Facts', title: 'Cats sleep 16 h' }, ...o, links: null }], { today, skipped: 1 }) },
    { title: 'approved video', message: F.videoMessage({ ...v, status: 'approved', decided_by: 'Kiak' }, o, 'Approved') },
    { title: 'rejected video', message: F.videoMessage({ ...v, status: 'rejected', decided_by: 'Best' }, o, 'Rejected') },
    { title: 'partly posted video', message: F.videoMessage({ ...v, status: 'partial' }, { ...o, results }, 'Partial') },
    { title: 'swap list', message: F.swapMessage(v, [{ ...v, id: 'v3', title: 'The key', episode: 'Episode 2' }]) },
    { title: 'upload report', message: F.reportMessage([{ video: { ...v, status: 'partial' }, results }, { video: { ...v, id: 'v4', status: 'posted' }, results: results.slice(0, 1) }]) },
    { title: 'channels', message: F.channelsMessage([{ channel: ch, connected: { youtube: 'Night Tales TV', tiktok: '' }, queued: 3 }], { connectLink: () => `${base}/connect/tiktok/c1?e=1&s=x` }) },
    { title: 'connect', message: F.connectMessage([{ channel: ch, platform: 'tiktok', url: `${base}/connect/tiktok/c1?e=1&s=x`, ready: true }]) },
    { title: 'queue', message: F.queueMessage([{ channel: ch, queued: [v], planned: [{ ...v, status: 'approved' }] }], today) },
    { title: 'status', message: F.statusMessage({ push: { used: 42, limit: 300 }, ai: { label: 'Gemini' }, members: 3, drive: 'folder set', channels: 'Night Tales' }) },
    { title: 'help', message: F.helpMessage('DekBiz', { boardUrl: 'https://liff.line.me/123-abc' }) },
    { title: 'info', message: F.infoMessage({ title: 'This is now the DekBiz team group ✓', sub: 'x', lines: ['y'], buttons: [F.say('Help', '@DekBiz help')] }) },
  ];
}
