// See every LINE card as a picture, without LINE:
//
//   node scripts/card-preview.mjs > cards.html      then open cards.html in a browser
//
// It draws the sample cards (scripts/samples.mjs) with plain HTML boxes that follow
// LINE's Flex layout rules closely enough to judge wording, order and colours. It is
// NOT LINE's own renderer: spacing and fonts differ a little. Pictures that would come
// from the bot (platform marks, channel logos) are taken from `--assets <base>` (for
// example http://localhost:8099 while `npm run preview` runs); others are grey boxes.

import { samples } from './samples.mjs';

const arg = (name, dflt = '') => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
const ASSETS = arg('--assets', '');
const ONLY = arg('--only', '');
const LOGO = arg('--logo', '');

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const SP = { none: 0, xs: 2, sm: 4, md: 8, lg: 12, xl: 16, xxl: 20 };
const FS = { xxs: 11, xs: 13, sm: 14, md: 16, lg: 19, xl: 22, xxl: 29 };
const RAD = { none: 0, xs: 2, sm: 4, md: 8, lg: 12, xl: 16, xxl: 20 };
const BW = { none: 0, light: 0.5, normal: 1, medium: 2, semibold: 3, bold: 4 };
const px = (v, table = SP) => (v === undefined ? undefined : typeof v === 'string' && /px$/.test(v) ? v : typeof v === 'string' && /%$/.test(v) ? v : table[v] !== undefined ? `${table[v]}px` : undefined);
const WIDTH = { nano: 120, micro: 160, deca: 220, hecto: 241, kilo: 260, mega: 300, giga: 386 };

function picture(url) {
  const u = String(url || '');
  const m = /\/assets\/(platforms\/\w+)\.png/.exec(u);
  if (m && ASSETS) return `${ASSETS}/assets/${m[1]}.svg`;
  if (/\/assets\/logos\//.test(u) && LOGO) return LOGO;
  return '';
}

function node(n, parent = 'vertical') {
  if (!n) return '';
  const st = [];
  const margin = px(n.margin);
  if (margin) st.push(parent === 'horizontal' || parent === 'baseline' ? `margin-left:${margin}` : `margin-top:${margin}`);
  if (n.flex !== undefined) st.push(`flex:${n.flex} ${n.flex ? 1 : 0} ${n.flex ? '0' : 'auto'}`);
  else if (parent === 'horizontal' || parent === 'baseline') st.push('flex:1 1 0');
  for (const [k, css] of [['paddingAll', 'padding'], ['paddingTop', 'padding-top'], ['paddingBottom', 'padding-bottom'], ['paddingStart', 'padding-left'], ['paddingEnd', 'padding-right']]) if (n[k]) st.push(`${css}:${px(n[k])}`);
  if (n.offsetStart) st.push(`position:relative;left:${px(n.offsetStart)}`);
  if (n.backgroundColor) st.push(`background:${n.backgroundColor}`);
  if (n.cornerRadius) st.push(`border-radius:${px(n.cornerRadius, RAD)}`);
  if (n.borderWidth) st.push(`border:${typeof n.borderWidth === 'string' && /px$/.test(n.borderWidth) ? n.borderWidth : `${BW[n.borderWidth]}px`} solid ${n.borderColor || '#000'}`);
  if (n.width) st.push(`width:${n.width};flex:none`);
  if (n.height) st.push(`height:${n.height}`);
  switch (n.type) {
    case 'box': {
      const dir = n.layout === 'vertical' ? 'column' : 'row';
      st.push(`display:flex;flex-direction:${dir};min-width:0`);
      if (n.spacing) st.push(`gap:${px(n.spacing)}`);
      if (n.layout === 'baseline') st.push('align-items:baseline');
      if (n.alignItems) st.push(`align-items:${n.alignItems}`);
      if (n.justifyContent) st.push(`justify-content:${n.justifyContent}`);
      return `<div style="${st.join(';')}">${(n.contents || []).map((c) => node(c, n.layout)).join('')}</div>`;
    }
    case 'text': {
      st.push(`font-size:${FS[n.size || 'md']}px;color:${n.color || '#111'};font-weight:${n.weight === 'bold' ? 700 : 400};text-align:${n.align === 'end' ? 'right' : n.align || 'left'};min-width:0`);
      st.push(n.wrap ? 'white-space:pre-wrap;overflow-wrap:anywhere' : 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis');
      if (n.maxLines) st.push(`display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:${n.maxLines};overflow:hidden`);
      if (n.gravity === 'center') st.push('align-self:center');
      return `<div style="${st.join(';')}">${esc(n.text)}</div>`;
    }
    case 'image': {
      const src = picture(n.url);
      const size = n.size === 'full' ? '100%' : px(n.size, { xxs: 40, xs: 60, sm: 80, md: 100, lg: 120, xl: 140, xxl: 160 }) || n.size || '100px';
      st.push(`width:${size};aspect-ratio:${(n.aspectRatio || '1:1').replace(':', '/')};flex:none;object-fit:${n.aspectMode === 'cover' ? 'cover' : 'contain'}`);
      return src ? `<img src="${esc(src)}" alt="" style="${st.join(';')}">` : `<div style="${st.join(';')};background:#d9ddd3;border-radius:4px"></div>`;
    }
    case 'separator': return `<div style="${margin ? `margin-top:${margin};` : ''}border-top:1px solid ${n.color || '#ddd'};align-self:stretch"></div>`;
    case 'filler': return '<div style="flex:1"></div>';
    case 'button': return `<div style="${st.join(';')};padding:8px;text-align:center;border-radius:6px;background:${n.style === 'primary' ? n.color || '#17c950' : '#eee'}">${esc(n.action?.label)}</div>`;
    default: return '';
  }
}

function bubble(b) {
  const part = (p, key) => (p ? `<div style="display:flex;flex-direction:column;${b.styles?.[key]?.backgroundColor ? `background:${b.styles[key].backgroundColor};` : ''}${p.paddingAll ? '' : 'padding:0'}">${node(p)}</div>` : '');
  const body = b.body ? { ...b.body, paddingAll: b.body.paddingAll || '16px' } : null;
  const footer = b.footer ? { ...b.footer, paddingAll: b.footer.paddingAll || '12px' } : null;
  return `<div class="bubble" style="width:${WIDTH[b.size || 'mega']}px">${part(b.header, 'header')}${b.hero ? node(b.hero) : ''}${part(body, 'body')}${part(footer, 'footer')}</div>`;
}

function message(m) {
  if (m.type === 'text') return `<div class="bubble" style="width:300px;padding:12px 14px;font-size:15px;white-space:pre-wrap">${esc(m.text)}</div>`;
  const c = m.contents;
  return c.type === 'carousel' ? `<div class="row">${c.contents.map(bubble).join('')}</div>` : bubble(c);
}

const all = samples('https://example.com', process.env.BOT_NAME || 'Relay').filter((s) => !ONLY || s.title.includes(ONLY));
process.stdout.write(`<!doctype html><meta charset="utf-8"><title>Cards</title>
<style>body{margin:0;padding:24px;background:#8CABD9;font:14px/1.35 -apple-system,"Segoe UI",system-ui,sans-serif}
h2{font-size:13px;color:#fff;margin:22px 0 8px;font-weight:700}.row{display:flex;gap:10px;align-items:flex-start;overflow-x:auto;padding-bottom:6px}
.bubble{background:#fff;border-radius:17px;overflow:hidden;flex:none;display:flex;flex-direction:column}.alt{color:#eef;font-size:12px;margin:0 0 6px}</style>
${all.map(({ title, message: m }) => `<section><h2>${esc(title)}</h2><p class="alt">Notification text: ${esc(m.altText || m.text || '')}</p>${message(m)}</section>`).join('\n')}`);
