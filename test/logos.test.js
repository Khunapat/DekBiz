// Channel logos fill the round spots: the visible part reaches about 92% of the circle,
// is centred, and is never cut by the round crop (src/logos.js squareLogo).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import { squareLogo, REACH, LOGO_FIT, logoPath, plainBackground, visibleReach, decodeImage } from '../src/logos.js';

/** A w x h picture: `bg` [r,g,b,a] everywhere, `paint(x, y)` may return another [r,g,b,a]. */
function picture(w, h, bg, paint = () => null) {
  const p = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const c = paint(x, y) || bg;
    p.data.set(c, (y * w + x) * 4);
  }
  return PNG.sync.write(p);
}

/** How the served picture looks: what is visible (not clear, not the corner colour). */
function measure(buf) {
  const p = PNG.sync.read(buf);
  const n = p.width; const d = p.data;
  const corner = [...d.slice(0, 4)];
  let far = 0; let x0 = n; let x1 = -1; let y0 = n; let y1 = -1;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const i = (y * n + x) * 4;
    const seen = corner[3] < 8 ? d[i + 3] >= 8 : Math.max(Math.abs(d[i] - corner[0]), Math.abs(d[i + 1] - corner[1]), Math.abs(d[i + 2] - corner[2])) > 24;
    if (!seen) continue;
    const dx = Math.max(Math.abs(x - n / 2), Math.abs(x + 1 - n / 2));
    const dy = Math.max(Math.abs(y - n / 2), Math.abs(y + 1 - n / 2));
    far = Math.max(far, Math.hypot(dx, dy));
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  return { size: n, corner, far: far / n, box: { x0, x1, y0, y1 }, cx: (x0 + x1 + 1) / 2 / n, cy: (y0 + y1 + 1) / 2 / n };
}

const INK = [17, 20, 24, 255];
const BLUE = [37, 99, 235, 255];
const CLEAR = [0, 0, 0, 0];

test('a logo with wide clear margins (like the DekBiz mark) is trimmed and fills about 92% of the circle, never cut', () => {
  // 1000 px square, mostly clear; a "D" block and a wedge off-centre, about 60% of the side tall
  const buf = picture(1000, 1000, CLEAR, (x, y) => (x >= 200 && x < 560 && y >= 250 && y < 850 ? INK : x >= 560 && x < 700 && y >= 200 && y < 400 ? BLUE : null));
  const m = measure(squareLogo(buf));
  assert.equal(m.size, 256);
  assert.ok(m.far <= 0.47, `never cut by the circle (farthest ${m.far.toFixed(3)} of the side, the circle is 0.5)`);
  assert.ok(m.far >= 0.44, `fills the circle (farthest ${m.far.toFixed(3)}, wanted about ${REACH})`);
  assert.ok(Math.abs(m.cx - 0.5) < 0.01 && Math.abs(m.cy - 0.5) < 0.01, 'the visible part is centred, not the old margins');
  assert.equal(m.corner[3], 0, 'corners stay clear');
  // the old fitting (12% pad of the whole square) left this mark at about 0.30 of the side from the centre
  assert.ok((m.box.y1 - m.box.y0 + 1) / 256 > 0.7, 'the mark is now over 70% of the square tall');
});

test('an opaque square picture with a plain background: the cartoon is fitted, the colour fills the square', () => {
  const MINT = [189, 235, 216, 255];
  // a bunny-like disc in the middle, 50% of the side, on mint
  const buf = picture(800, 800, MINT, (x, y) => (Math.hypot(x + 0.5 - 400, y + 0.5 - 380) < 200 ? [250, 250, 250, 255] : null));
  assert.deepEqual(plainBackground(decodeImage(buf)), [189, 235, 216]);
  const out = squareLogo(buf);
  const m = measure(out);
  assert.deepEqual(m.corner, MINT, 'the mint fills the corners (the circle shows it to its edge)');
  assert.ok(m.far > 0.44 && m.far <= 0.47, `the cartoon fills the circle, never cut (farthest ${m.far.toFixed(3)})`);
  const p = PNG.sync.read(out);
  for (let i = 3; i < p.data.length; i += 4) assert.equal(p.data[i], 255, 'opaque everywhere: no seam or clear edge');
  // the cartoon off to one side: centring it moves the picture's edge inside the square,
  // and the plain colour fills what is past that edge
  const side = PNG.sync.read(squareLogo(picture(800, 800, MINT, (x, y) => (Math.hypot(x + 0.5 - 690, y + 0.5 - 400) < 100 ? [250, 250, 250, 255] : null))));
  for (const i of [0, (256 * 128 + 255) * 4, (256 * 256 - 1) * 4]) assert.deepEqual([...side.data.slice(i, i + 4)], MINT, 'past the edge: mint, not clear');
});

test('a busy full picture (photo, gradient) is fitted whole: all four corners inside the circle', () => {
  const buf = picture(600, 600, CLEAR, (x, y) => [Math.round(x / 600 * 255), Math.round(y / 600 * 255), 128, 255]);
  assert.equal(plainBackground(decodeImage(buf)), null, 'no plain background');
  const m = measure(squareLogo(buf));
  assert.ok(m.far > 0.44 && m.far <= 0.47, `farthest ${m.far.toFixed(3)}`);
  // the square's side is then about 0.65 of the PNG; the old one was 0.76 but its corners went past the circle
  const side = (m.box.x1 - m.box.x0 + 1) / 256;
  assert.ok(side > 0.62 && side < 0.68, `side ${side.toFixed(3)}`);
});

test('a one-colour picture, a tiny picture and a wide picture', () => {
  // one colour: not treated as a "plain background" with nothing on it; fitted whole with clear corners
  const flat = measure(squareLogo(picture(400, 200, [200, 200, 200, 255])));
  assert.equal(flat.corner[3], 0);
  assert.ok(flat.far <= 0.47);
  // never scaled up past its own size (a 40 px logo stays 40 px)
  const tiny = measure(squareLogo(picture(40, 40, CLEAR, (x, y) => (x > 4 && x < 36 && y > 4 && y < 36 ? INK : null))));
  assert.ok(tiny.box.x1 - tiny.box.x0 + 1 <= 32, 'not blown up');
  // a wide word mark: its ends are the farthest points and stay inside the circle
  const wide = measure(squareLogo(picture(1200, 300, CLEAR, (x, y) => (y > 100 && y < 200 ? INK : null))));
  assert.ok(wide.far > 0.44 && wide.far <= 0.47);
  assert.ok((wide.box.x1 - wide.box.x0 + 1) / 256 > 0.88, 'a wide mark uses nearly the full width');
  // the edge of a soft shadow (nearly clear) does not shrink the logo
  const soft = visibleReach(decodeImage(picture(100, 100, [0, 0, 0, 3], (x, y) => (x >= 40 && x < 60 && y >= 40 && y < 60 ? INK : null))));
  assert.ok(Math.abs(soft.r - Math.hypot(10, 10)) < 0.01);
});

test('the logo address carries the fitting version, so browsers and LINE fetch the new picture', () => {
  const ch = { id: 'c1', logo: 'f', logo_v: 'abc' };
  assert.match(logoPath(ch), new RegExp(`\\?v=abc\\.${LOGO_FIT}$`));
  assert.equal(logoPath({ id: 'c1' }), '');
});

test('web: the round logo spots have no inner padding (the picture does the fitting)', () => {
  const html = readFileSync(new URL('../board/index.html', import.meta.url), 'utf8');
  const rules = html.match(/\.clogo(\.(sm|lg))?\{[^}]*\}/g) || [];
  assert.ok(rules.length >= 3, 'the three sizes: 20, 28, 52 px');
  for (const r of rules) assert.doesNotMatch(r, /padding:\s*[1-9]/, r);
  assert.match(html, /\.clogo\{[^}]*padding:0/);
});
