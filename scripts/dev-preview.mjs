// See the web app on your own computer with made-up data:
//
//   npm run preview        then open http://localhost:8099/board
//
// Nothing here is real: the Sheet, Drive, LINE and the four platforms are the same
// fakes the tests use, there are no secrets, and no request leaves this computer
// (except the browser fetching the Nunito font). You are signed in as "Jai".
// Add ?out=1 to any address once to see what a person who is not signed in gets.

import express from 'express';
import { PNG } from 'pngjs';
import { makeWorld } from '../test/helpers.js';
import { webRoutes } from '../src/routes.js';
import { boardRouter, makeShell } from '../src/board/routes.js';

/** A made-up channel logo (a pale moon on night blue), as logo.png in the channel's Drive folder. */
function moonLogo() {
  const n = 160; const png = new PNG({ width: n, height: n });
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const i = (y * n + x) * 4; const d = Math.hypot(x - 80, y - 80); const cut = Math.hypot(x - 104, y - 62);
    const moon = d < 52 && cut > 44;
    Object.assign(png.data, { [i]: moon ? 250 : 22, [i + 1]: moon ? 236 : 38, [i + 2]: moon ? 190 : 74, [i + 3]: d < 78 ? 255 : 0 });
  }
  return PNG.sync.write(png);
}
const ep = (title, caption, tags = 'shorts, story') => ({ 'video.mp4': 4000, 'post.txt': `Title: ${title}\nCaption: ${caption}\nHashtags: ${tags}\nAI: yes` });
const TREE = {
  'Night Tales': {
    'logo.png': moonLogo(),
    'Season 1': {
      'Episode 1': ep('The door', 'She waited.\nEvery night.', 'story, #horror'),
      'Episode 2': ep('The key', 'It was never lost.'),
      'Episode 3': ep('The stairs', 'Count them on the way down.'),
      'Episode 4': ep('The neighbour', 'He waves at 3 a.m.'),
      'Episode 5': ep('The photograph', 'Someone moved in the background.'),
      'Episode 6': ep('The lift', 'It stops at a floor that is not there.'),
      'Episode 7': ep('The radio', 'A voice between the stations.'),
      'Episode 8': ep('The well', 'Do not answer it.'),
      'Episode 9': ep('The guest', 'Nobody let him in.'),
    },
  },
  'Cat Facts': {
    'Episode 1': ep('Cats sleep 16 hours a day', 'And they earn every minute.', 'cats, facts'),
    'Episode 2': ep('Why cats knead', 'A habit from when they were kittens.', 'cats, facts'),
    'Episode 3': ep('A cat\'s nose print is unique', 'Like a fingerprint.', 'cats, facts'),
    'Episode 4': ep('Cats cannot taste sweet', 'They are missing the gene.', 'cats, facts'),
    'Episode 5': ep('The slow blink', 'It means they trust you.', 'cats, facts'),
    'Episode 6': ep('Whiskers measure gaps', 'They are as wide as the cat.', 'cats, facts'),
  },
  'Pocket History': {
    'Rome': {
      'Episode 1': ep('Concrete that lasts 2,000 years', 'The Romans mixed in volcanic ash.', 'history, rome'),
      'Episode 2': ep('The first shopping centre', 'Trajan\'s Market, 110 AD.', 'history, rome'),
      'Episode 3': ep('Roads that still carry cars', 'Built in layers, with drains.', 'history, rome'),
      'Episode 4': ep('A calendar we still use', 'July is named after Julius.', 'history, rome'),
    },
  },
  'Lo-fi Loops': { 'Loop 1': ep('Rain on a tin roof', 'One hour, no ads.', 'lofi') },
  // three kinds of content in one channel, each in its own folder: the folders take turns,
  // and the channel posts by itself (auto-post) at 08:00
  'Tiny Kitchen': {
    Breakfast: {
      'Episode 1': ep('Eggs in a cloud', 'Whisk the whites first.', 'cooking, breakfast'),
      'Episode 2': ep('Two-minute rice porridge', 'Yesterday\'s rice, today\'s breakfast.', 'cooking, breakfast'),
      'Episode 3': ep('Toast three ways', 'Sweet, salty, and both.', 'cooking, breakfast'),
      'Episode 4': ep('The fluffiest omelette', 'Low heat, no hurry.', 'cooking, breakfast'),
      'Episode 5': ep('Overnight oats', 'Made while you sleep.', 'cooking, breakfast'),
    },
    Noodles: {
      'Episode 1': ep('Three-minute sesame noodles', 'One bowl, one pan.', 'cooking, noodles'),
      'Episode 2': ep('Garlic butter noodles', 'Five things from the cupboard.', 'cooking, noodles'),
      'Episode 3': ep('Cold noodles for hot days', 'No stove after step one.', 'cooking, noodles'),
      'Episode 4': ep('Midnight instant noodles, upgraded', 'An egg changes everything.', 'cooking, noodles'),
    },
    Sweets: {
      'Episode 1': ep('Mango sticky rice, small', 'A dessert for one.', 'cooking, sweets'),
      'Episode 2': ep('Banana in coconut milk', 'Ten minutes, start to finish.', 'cooking, sweets'),
      'Episode 3': ep('Mug cake', 'Ninety seconds in the microwave.', 'cooking, sweets'),
      'Episode 4': { 'video.mp4': 4000 }, // no post.txt yet: auto-post leaves it out and says so
    },
  },
  // removed from the system on 1 Dec (Help lists it, with Restore)
  'Old Quiz': { 'Quiz 1': ep('Guess the capital', 'Ten seconds each.', 'quiz') },
};

const at = (day, time) => `2026-${day}T${time}:00+07:00`;
// AUTO_POST is on as it is live, but the made-up channels keep asking for an approval (their
// story below needs it); only Tiny Kitchen posts by itself.
const w = await makeWorld({ now: at('11-30', '07:10'), tree: TREE, env: { BOT_NAME: process.env.BOT_NAME || '', LIFF_ID: '', K_REVISION: 'preview-00001', AUTO_POST: 'on' } });
for (const c of await w.library.liveChannels()) await w.library.updateChannel(c.id, { auto_post: 'no' });
const { library, scheduler, actions, care, tokens, platforms } = w;
w.client.lineQuota = { limit: 300, used: 41 };
// TikTok is in inbox mode (as it is live until TikTok's audit): every TikTok upload is a DRAFT someone finishes in the app
const tiktokInbox = platforms.tiktok.upload;
platforms.tiktok.upload = async (a) => ({ ...(await tiktokInbox(a)), url: '', privacy: 'draft', note: 'In the TikTok app inbox: open TikTok and post it' });
// "The stairs" is the same video file as "The door" (copied into another folder): held as a possible copy
w.drive.md5[w.drive.idOf('Night Tales', 'Season 1', 'Episode 3', 'video.mp4')] = (await w.drive.meta(w.drive.idOf('Night Tales', 'Season 1', 'Episode 1', 'video.mp4'))).md5Checksum;
w.drive.duration[w.drive.idOf('Night Tales', 'Season 1', 'Episode 4', 'video.mp4')] = 58;
// a poster for the video player (the fake Drive has no real pictures)
w.drive.thumbnail = async () => ({ type: 'image/svg+xml', body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 270 480"><defs><linearGradient id="g" x2="0" y2="1"><stop stop-color="#2b3340"/><stop offset="1" stop-color="#11151b"/></linearGradient></defs><rect width="270" height="480" fill="url(#g)"/><circle cx="135" cy="240" r="34" fill="none" stroke="#fdfcf4" stroke-width="3" opacity=".8"/><path d="M125 222v36l30-18z" fill="#fdfcf4" opacity=".8"/></svg>') });

// views: the fakes' made-up numbers, bigger and different per post (the same on every run).
// Pocket History's Instagram gives likes but not views: "Views need a reconnect".
const spread = (key) => [...key].reduce((n, ch) => (n * 31 + ch.charCodeAt(0)) % 997, 7);
for (const p of Object.values(platforms)) {
  const fake = p.stats;
  p.stats = async (a) => {
    const out = await fake(a);
    for (const [k, x] of Object.entries(out.got)) for (const f of ['views', 'likes', 'comments', 'shares']) if (x[f] !== null) x[f] = Math.round(x[f] * (1 + spread(k) / 40) * (f === 'views' ? 9 : 1));
    if (a.token?.access_token === 'x') {
      for (const x of Object.values(out.got)) x.views = null;
      out.problem = { kind: 'permission', text: '(#10) Application does not have permission for this action' };
    }
    return out;
  };
}

await w.connect('Night Tales', ['youtube', 'tiktok', 'instagram', 'facebook']);
await w.connect('Cat Facts', ['youtube', 'tiktok']);
await w.connect('Pocket History', ['youtube', 'instagram']);
const night = await w.channel('Night Tales'); const cats = await w.channel('Cat Facts');
const history = await w.channel('Pocket History'); const lofi = await w.channel('Lo-fi Loops');
await actions.updateChannel(cats.id, { time: '18:00' }, 'Jai', 'web');
await actions.updateChannel(history.id, { time: '20:00' }, 'Kiak', 'web');
await actions.updateChannel(lofi.id, { active: false }, 'Jai', 'web');
// Tiny Kitchen posts by itself at 08:00; the other channels still ask for an approval each morning
await w.connect('Tiny Kitchen', ['youtube', 'facebook']);
const kitchen = await w.channel('Tiny Kitchen');
await actions.updateChannel(kitchen.id, { time: '08:00', auto: true }, 'Jai', 'web');
const quiz = await w.channel('Old Quiz');
w.setNow(at('11-30', '07:20')); await actions.removeChannel(quiz.id, { confirm: 'Old Quiz' }, 'Kiak', 'web');
await library.ensureColors();
await w.activity.info('startup', `${w.brand.name} started (revision preview-00001). The Sheet opened fine; AI: off; Drive folder: set; web sign-in: set.`);

const proposed = async () => (await library.videos()).filter((v) => v.status === 'proposed');
async function day(d, { approve = () => 'Jai', before = async () => {} } = {}) {
  w.setNow(at(d, '08:00')); await scheduler.tick();
  w.setNow(at(d, '08:40'));
  for (const v of await proposed()) { const by = approve(v); if (by) await actions.approve(v.id, by, by === 'Best' ? 'web' : 'LINE'); }
  await before();
  for (const t of ['13:00', '18:00', '20:00']) { w.setNow(at(d, t)); await scheduler.tick(); }
}
await day('11-30');
await day('12-01', { approve: (v) => (v.channel === 'Pocket History' ? 'Best' : 'Kiak') });
// 2 Dec: TikTok's sign-in for Cat Facts stops working; Instagram is slow for Pocket History
// someone published the first TikTok draft in the app and said so
const door = (await library.videos()).find((v) => v.title === 'The door');
if (door) { w.setNow(at('12-01', '21:05')); await actions.markPublic(door.id, 'tiktok', 'Best', 'LINE', { url: 'https://www.tiktok.com/@nighttales/video/1' }); }
const tiktokUpload = platforms.tiktok.upload;
await day('12-02', { before: async () => {
  platforms.tiktok.upload = async (a) => { if (a.video.channel === 'Cat Facts') throw Object.assign(new Error('access_token_invalid'), { status: 401 }); return tiktokUpload(a); };
} });
platforms.tiktok.upload = tiktokUpload;
await care.markBroken('tiktok', cats, 'TikTok says the sign-in is no longer valid.');
// Cat Facts: someone pressed the emergency "Hold all uploads"
w.setNow(at('12-02', '21:30')); await actions.updateChannel(cats.id, { hold: true }, 'Jai', 'web');
await tokens.set(`instagram:${history.id}`, { access_token: 'x', expires_at: new Date(at('12-08', '09:00')).getTime() });
const slow = (await library.videos()).find((v) => v.channel === 'Pocket History' && v.status === 'posted' && v.plan_date === '2026-12-02');
if (slow) {
  await library.recordUpload({ video_id: slow.id, platform: 'instagram', status: 'unconfirmed', url: '', error: 'upload timed out after 120 s', finished: library.stamp() });
  await library.settle(slow.id);
  await w.activity.warn('upload_unconfirmed', `Instagram took too long to answer for "${slow.title}". The video may already be there, so it was not sent again. Someone should look at the account and tap "It is there" or "Post again".`, { channel: 'Pocket History', video: `${slow.title} (${slow.id})`, platform: 'Instagram', chat: 'schedule' });
}
// today, 3 Dec: the morning card went out; Night Tales is approved, the others wait
w.setNow(at('12-03', '08:00')); await scheduler.tick();
w.setNow(at('12-03', '09:15'));
for (const v of await proposed()) if (v.channel === 'Night Tales') await actions.approve(v.id, 'Kiak', 'LINE');
w.setNow(at('12-03', '10:20'));
// days decided by hand on the calendar: a certain video, a day off, a folder
const byTitle = async (t) => (await library.videos()).find((v) => v.title === t);
await actions.pin(kitchen.id, '2026-12-05', { kind: 'video', video: (await byTitle('Mug cake')).id }, 'Jai', 'LINE');
await actions.pin(kitchen.id, '2026-12-07', { kind: 'skip' }, 'Kiak', 'web');
await actions.pin(kitchen.id, '2026-12-09', { kind: 'folder', folder: 'Noodles' }, 'Best', 'web');

const signedOut = (req) => /(?:^|;\s*)out=1/.test(req.headers.cookie || '');
const auth = {
  login: async () => ({ cookie: 'in', member: { name: 'Jai' } }),
  cookieHeader: (_v, { clear = false } = {}) => `out=${clear ? 1 : 0}; Path=/; SameSite=Lax`,
  member: async (req) => (signedOut(req) ? null : { uid: 'Ujai', name: 'Jai' }),
};
const port = Number(process.env.PORT) || 8099;
const base = () => `http://localhost:${port}`;
w.links.base = base;
// read the page file again on every request, so an edit shows on reload
const shell = (extra) => makeShell({ brand: w.brand, liffId: '' })(extra);
const app = express();
app.use((req, res, next) => { if (req.query.out === '1') res.set('Set-Cookie', 'out=1; Path=/; SameSite=Lax'); if (req.query.out === '0') res.set('Set-Cookie', 'out=0; Path=/; SameSite=Lax'); next(); });
app.use(webRoutes({ cfg: w.cfg, init: async () => {}, library, drive: w.drive, tokens, platforms, links: w.links, bot: w.bot, base, brand: w.brand, shell, actions, activity: w.activity }));
app.use(boardRouter({ auth, init: async () => {}, library, brand: w.brand, cfg: w.cfg, actions, activity: w.activity, care, links: w.links, line: w.line, ai: w.ai, members: w.members, shell, onNotice: (t) => w.bot.queueNotice(t) }));
// a phone-sized frame, for screenshots: /dev/phone?h=1800&u=/board
app.get('/dev/phone', (req, res) => {
  const u = String(req.query.u || '/board'); const h = Number(req.query.h) || 844;
  if (!u.startsWith('/')) return res.status(400).end();
  res.send(`<!doctype html><body style="margin:0;background:#888"><iframe src="${u.replace(/"/g, '')}" style="width:390px;height:${h}px;border:0;display:block"></iframe>`);
});
app.get('/dev/watch-link', async (_req, res) => { const v = (await proposed())[0] || (await library.videos())[0]; res.redirect(w.links.url(`/media/watch/${v.id}`, 3600_000)); });
app.listen(port, () => console.log(`Preview with made-up data: ${base()}/board   (a signed LINE link: ${base()}/dev/watch-link)`));
