// Dates and times in the team's time zone. Days are 'YYYY-MM-DD', times 'HH:MM'.

const pad = (n) => String(n).padStart(2, '0');

export function makeKey(y, m, d) { return `${y}-${pad(m)}-${pad(d)}`; }
export function isDayKey(k) { return typeof k === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(k) && !Number.isNaN(Date.parse(k + 'T00:00:00Z')); }
export const isTime = (t) => typeof t === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
function utc(k) { const [y, m, d] = k.split('-').map(Number); return Date.UTC(y, m - 1, d); }
function fromUtc(ms) { const d = new Date(ms); return makeKey(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()); }
export function addDays(k, n) { return fromUtc(utc(k) + n * 86400000); }
/** b - a in whole days. */
export function diffDays(a, b) { return Math.round((utc(b) - utc(a)) / 86400000); }
export function dow(k) { return new Date(utc(k)).getUTCDay(); }

export function todayKey(timeZone = 'Asia/Bangkok', now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
/** { day, time 'HH:MM', hour, weekday } in the zone. */
export function zonedClock(timeZone = 'Asia/Bangkok', now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  }).formatToParts(now).map((p) => [p.type, p.value]));
  const hour = Number(parts.hour) % 24;
  return {
    day: todayKey(timeZone, now), hour, time: `${pad(hour)}:${parts.minute}`,
    weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday),
  };
}
/** "13:20" -> "14:00"; "13:00" stays. The bot posts on the hour. */
export function roundUpHour(t) {
  if (!isTime(t)) return '';
  const [h, m] = t.split(':').map(Number);
  if (!m) return t;
  return h >= 23 ? '23:00' : `${pad(h + 1)}:00`;
}

const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "Today", "Tomorrow", or "Fri 20 Nov". */
export function formatDay(k, today) {
  if (!isDayKey(k)) return '';
  if (today && k === today) return 'Today';
  if (today && k === addDays(today, 1)) return 'Tomorrow';
  if (today && k === addDays(today, -1)) return 'Yesterday';
  const [, m, d] = k.split('-').map(Number);
  return `${DOW[dow(k)]} ${d} ${MON[m - 1]}`;
}
