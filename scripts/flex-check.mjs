// An offline check of LINE messages against the Flex Message rules, so a broken card
// is caught by `npm test` on any computer (no token, no network). It knows the
// rules LINE publishes for the parts the bot uses; LINE's own answer is still the
// last word, and scripts/validate-cards.mjs asks for it when a token is there.
//
//   checkMessage(message) -> [ 'where: what is wrong', ... ]   (empty = fine)

const SIZES = ['xxs', 'xs', 'sm', 'md', 'lg', 'xl', 'xxl', '3xl', '4xl', '5xl'];
const SPACE = ['none', 'xs', 'sm', 'md', 'lg', 'xl', 'xxl'];
const PX = /^\d+(\.\d+)?px$/;
const PCT = /^\d+(\.\d+)?%$/;
const COLOR = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;
const OFFSETS = ['position', 'offsetTop', 'offsetBottom', 'offsetStart', 'offsetEnd'];
const KEYS = {
  bubble: ['type', 'size', 'direction', 'header', 'hero', 'body', 'footer', 'styles', 'action'],
  box: ['type', 'layout', 'contents', 'backgroundColor', 'borderColor', 'borderWidth', 'cornerRadius', 'width', 'maxWidth', 'height', 'maxHeight', 'flex', 'spacing', 'margin',
    'paddingAll', 'paddingTop', 'paddingBottom', 'paddingStart', 'paddingEnd', 'action', 'justifyContent', 'alignItems', 'background', ...OFFSETS],
  text: ['type', 'text', 'contents', 'adjustMode', 'flex', 'margin', 'size', 'scaling', 'align', 'gravity', 'wrap', 'lineSpacing', 'maxLines', 'weight', 'color', 'action', 'style', 'decoration', ...OFFSETS],
  span: ['type', 'text', 'color', 'size', 'weight', 'style', 'decoration'],
  button: ['type', 'action', 'flex', 'margin', 'height', 'style', 'color', 'gravity', 'adjustMode', 'scaling', ...OFFSETS],
  image: ['type', 'url', 'flex', 'margin', 'align', 'gravity', 'size', 'aspectRatio', 'aspectMode', 'backgroundColor', 'action', 'animated', ...OFFSETS],
  icon: ['type', 'url', 'margin', 'size', 'scaling', 'aspectRatio', ...OFFSETS],
  separator: ['type', 'margin', 'color'],
  filler: ['type', 'flex'],
};
const one = (list) => (v) => list.includes(v);
const or = (...fns) => (v) => fns.some((f) => f(v));
const re = (r) => (v) => typeof v === 'string' && r.test(v);
const isBool = (v) => typeof v === 'boolean';
const isNum = (v) => typeof v === 'number' && v >= 0;
const RULES = {
  color: re(COLOR), backgroundColor: re(COLOR), borderColor: re(COLOR),
  margin: or(one(SPACE), re(PX)), spacing: or(one(SPACE), re(PX)),
  paddingAll: or(one(SPACE), re(PX), re(PCT)), paddingTop: or(one(SPACE), re(PX), re(PCT)), paddingBottom: or(one(SPACE), re(PX), re(PCT)),
  paddingStart: or(one(SPACE), re(PX), re(PCT)), paddingEnd: or(one(SPACE), re(PX), re(PCT)),
  cornerRadius: or(one(SPACE), re(PX)), borderWidth: or(one(['none', 'light', 'normal', 'medium', 'semi-bold', 'bold']), re(PX)),
  width: or(re(PX), re(PCT)), height: or(re(PX), re(PCT), one(['sm', 'md'])), maxWidth: or(re(PX), re(PCT)), maxHeight: or(re(PX), re(PCT)),
  flex: isNum, wrap: isBool, maxLines: isNum, weight: one(['regular', 'bold']), align: one(['start', 'end', 'center']), gravity: one(['top', 'bottom', 'center']),
  style: one(['normal', 'italic', 'link', 'primary', 'secondary']), decoration: one(['none', 'underline', 'line-through']),
  position: one(['relative', 'absolute']), layout: one(['vertical', 'horizontal', 'baseline']),
  justifyContent: one(['flex-start', 'center', 'flex-end', 'space-between', 'space-around', 'space-evenly']), alignItems: one(['flex-start', 'center', 'flex-end']),
  aspectMode: one(['cover', 'fit']), aspectRatio: re(/^\d+(\.\d+)?:\d+(\.\d+)?$/), adjustMode: one(['shrink-to-fit']),
  lineSpacing: re(PX), scaling: isBool, animated: isBool,
  offsetTop: or(one(SPACE), re(PX), re(PCT)), offsetBottom: or(one(SPACE), re(PX), re(PCT)), offsetStart: or(one(SPACE), re(PX), re(PCT)), offsetEnd: or(one(SPACE), re(PX), re(PCT)),
};
const SIZE_OK = {
  text: or(one(SIZES), re(PX)), span: or(one(SIZES), re(PX)), icon: or(one(SIZES), re(PX)),
  image: or(one([...SIZES, 'full']), re(PX), re(PCT)), bubble: one(['nano', 'micro', 'deca', 'hecto', 'kilo', 'mega', 'giga']),
};
const INSIDE = {
  vertical: ['box', 'button', 'image', 'text', 'separator', 'filler'],
  horizontal: ['box', 'button', 'image', 'text', 'separator', 'filler'],
  baseline: ['icon', 'text', 'filler'],
};

function checkAction(a, at, out, { needLabel = false } = {}) {
  if (!a || typeof a !== 'object') return out.push(`${at}: the action is missing`);
  const text = (k, max, need = true) => {
    if (a[k] === undefined) { if (need) out.push(`${at}: ${a.type} action needs "${k}"`); return; }
    if (typeof a[k] !== 'string' || !a[k].length) out.push(`${at}: "${k}" must be text`);
    else if (a[k].length > max) out.push(`${at}: "${k}" is ${a[k].length} characters (limit ${max})`);
  };
  if (needLabel || a.label !== undefined) text('label', 20, needLabel);
  if (a.type === 'postback') { text('data', 300); text('displayText', 300, false); }
  else if (a.type === 'message') text('text', 300);
  else if (a.type === 'uri') {
    text('uri', 1000);
    if (typeof a.uri === 'string' && !/^(https?:\/\/|line:\/\/|tel:)\S+$/.test(a.uri)) out.push(`${at}: the link "${a.uri.slice(0, 40)}" must start with https:// and have no spaces`);
  } else if (a.type === 'datetimepicker') {
    text('data', 300);
    if (!['date', 'time', 'datetime'].includes(a.mode)) out.push(`${at}: datetimepicker mode "${a.mode}"`);
    const shape = { date: /^\d{4}-\d{2}-\d{2}$/, time: /^\d{2}:\d{2}$/, datetime: /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}$/ }[a.mode];
    for (const k of ['initial', 'max', 'min']) if (a[k] !== undefined && shape && !shape.test(String(a[k]))) out.push(`${at}: datetimepicker ${k} "${a[k]}" does not fit mode ${a.mode}`);
  } else out.push(`${at}: unknown action type "${a.type}"`);
}

function checkPart(c, at, out, parentLayout = null) {
  if (!c || typeof c !== 'object') return out.push(`${at}: not a component`);
  const keys = KEYS[c.type];
  if (!keys) return out.push(`${at}: unknown component type "${c.type}"`);
  if (parentLayout && !INSIDE[parentLayout].includes(c.type)) out.push(`${at}: a ${c.type} cannot sit in a ${parentLayout} box`);
  for (const [k, v] of Object.entries(c)) {
    if (!keys.includes(k)) { out.push(`${at}: a ${c.type} has no property "${k}"`); continue; }
    if (v === undefined || v === null) { out.push(`${at}: "${k}" is empty`); continue; }
    if (k === 'size') { if (!(SIZE_OK[c.type] || (() => true))(v)) out.push(`${at}: size "${v}" is not allowed on a ${c.type}`); continue; }
    if (k === 'style' && c.type === 'button') { if (!['link', 'primary', 'secondary'].includes(v)) out.push(`${at}: button style "${v}"`); continue; }
    if (k === 'style' && c.type !== 'button') { if (!['normal', 'italic'].includes(v)) out.push(`${at}: text style "${v}"`); continue; }
    if (k === 'height' && c.type === 'button') { if (!['sm', 'md'].includes(v)) out.push(`${at}: button height "${v}"`); continue; }
    if (RULES[k] && !RULES[k](v)) out.push(`${at}: ${k} "${JSON.stringify(v)}" is not a value LINE accepts`);
  }
  if (c.type === 'box') {
    if (!c.layout) out.push(`${at}: a box needs a layout`);
    if (!Array.isArray(c.contents)) out.push(`${at}: a box needs contents`);
    else c.contents.forEach((x, i) => checkPart(x, `${at}/contents/${i}`, out, c.layout));
    if (c.background && (c.background.type !== 'linearGradient' || !COLOR.test(c.background.startColor || '') || !COLOR.test(c.background.endColor || '') || !/^\d+deg$/.test(c.background.angle || ''))) out.push(`${at}: the background gradient is not valid`);
    if (c.action) checkAction(c.action, `${at}/action`, out);
  } else if (c.type === 'text') {
    const spans = Array.isArray(c.contents) ? c.contents : null;
    if (spans) {
      if (!spans.length && !c.text) out.push(`${at}: a text needs text`);
      spans.forEach((s, i) => {
        if (s?.type !== 'span') return out.push(`${at}/contents/${i}: only spans can sit inside a text`);
        if (typeof s.text !== 'string' || !s.text.length) out.push(`${at}/contents/${i}: an empty span`);
        for (const [k, v] of Object.entries(s)) {
          if (!KEYS.span.includes(k)) out.push(`${at}/contents/${i}: a span has no property "${k}"`);
          else if (k === 'size') { if (!SIZE_OK.span(v)) out.push(`${at}/contents/${i}: size "${v}"`); } else if (k === 'style') { if (!['normal', 'italic'].includes(v)) out.push(`${at}/contents/${i}: style "${v}"`); } else if (RULES[k] && !RULES[k](v)) out.push(`${at}/contents/${i}: ${k} "${v}"`);
        }
      });
    } else if (typeof c.text !== 'string' || !c.text.length) out.push(`${at}: a text must not be empty`);
    if (c.action) checkAction(c.action, `${at}/action`, out);
  } else if (c.type === 'button') {
    checkAction(c.action, `${at}/action`, out, { needLabel: true });
  } else if (c.type === 'image' || c.type === 'icon') {
    if (typeof c.url !== 'string' || !/^https:\/\/\S+$/.test(c.url)) out.push(`${at}: the picture link must start with https://`);
    else if (c.url.length > 2000) out.push(`${at}: the picture link is longer than 2000 characters`);
    if (c.action) checkAction(c.action, `${at}/action`, out);
  }
}

function checkBubble(b, at, out) {
  if (b?.type !== 'bubble') return out.push(`${at}: not a bubble`);
  for (const [k, v] of Object.entries(b)) {
    if (!KEYS.bubble.includes(k)) out.push(`${at}: a bubble has no property "${k}"`);
    if (k === 'size' && !SIZE_OK.bubble(v)) out.push(`${at}: bubble size "${v}"`);
    if (k === 'direction' && !['ltr', 'rtl'].includes(v)) out.push(`${at}: direction "${v}"`);
  }
  for (const part of ['header', 'body', 'footer']) {
    if (b[part] === undefined) continue;
    if (b[part]?.type !== 'box') out.push(`${at}/${part}: must be a box`); else checkPart(b[part], `${at}/${part}`, out);
  }
  if (b.hero !== undefined) {
    if (!['box', 'image'].includes(b.hero?.type)) out.push(`${at}/hero: must be a box or an image`); else checkPart(b.hero, `${at}/hero`, out);
  }
  if (!b.header && !b.hero && !b.body && !b.footer) out.push(`${at}: an empty bubble`);
  for (const [part, st] of Object.entries(b.styles || {})) {
    if (!['header', 'hero', 'body', 'footer'].includes(part)) { out.push(`${at}/styles: no block "${part}"`); continue; }
    for (const [k, v] of Object.entries(st || {})) {
      if (k === 'separator') { if (typeof v !== 'boolean') out.push(`${at}/styles/${part}: separator must be true or false`); } else if (['backgroundColor', 'separatorColor'].includes(k)) { if (!COLOR.test(v)) out.push(`${at}/styles/${part}: ${k} "${v}"`); } else out.push(`${at}/styles/${part}: no property "${k}"`);
    }
  }
  if (b.action) checkAction(b.action, `${at}/action`, out);
  const bytes = Buffer.byteLength(JSON.stringify(b));
  if (bytes > 30_000) out.push(`${at}: the bubble is ${bytes} bytes (limit 30 KB)`);
}

/** Problems with one LINE message object (text or flex), as plain sentences. */
export function checkMessage(message) {
  const out = [];
  if (!message || typeof message !== 'object') return ['not a message'];
  const m = JSON.parse(JSON.stringify(message));   // as it is sent: undefined values are left out
  if (m.type === 'text') {
    if (typeof m.text !== 'string' || !m.text.length) out.push('text: must not be empty');
    else if (m.text.length > 5000) out.push(`text: ${m.text.length} characters (limit 5000)`);
  } else if (m.type === 'flex') {
    if (typeof m.altText !== 'string' || !m.altText.length) out.push('altText: must not be empty');
    else if (m.altText.length > 400) out.push(`altText: ${m.altText.length} characters (limit 400)`);
    const c = m.contents;
    if (c?.type === 'carousel') {
      if (!Array.isArray(c.contents) || !c.contents.length) out.push('carousel: needs at least one bubble');
      else if (c.contents.length > 12) out.push(`carousel: ${c.contents.length} bubbles (limit 12)`);
      (c.contents || []).forEach((b, i) => checkBubble(b, `bubble ${i + 1}`, out));
      const bytes = Buffer.byteLength(JSON.stringify(c));
      if (bytes > 50_000) out.push(`carousel: ${bytes} bytes (limit 50 KB)`);
    } else checkBubble(c, 'bubble', out);
  } else out.push(`unknown message type "${m.type}"`);
  for (const [i, q] of (m.quickReply?.items || []).entries()) {
    if (q?.type !== 'action') out.push(`quickReply/${i}: not an action item`); else checkAction(q.action, `quickReply/${i}`, out, { needLabel: true });
  }
  if ((m.quickReply?.items || []).length > 13) out.push('quickReply: more than 13 buttons');
  return out;
}
