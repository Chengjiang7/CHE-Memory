/**
 * Source-anchored time interpretation (A2 / T03).
 * Relative expressions ("明天", "五天后", "tomorrow") are resolved in the SOURCE's IANA zone, never
 * in the machine's local zone: 2026-11-08T23:30+08:00 Asia/Shanghai + "明天" = Shanghai 11-09,
 * i.e. [2026-11-08T16:00Z, 2026-11-09T16:00Z), although Tokyo is already on 11-09 at that instant.
 * Missing zone/occurredAt (e.g. P2 ledgers) stays precision 'unknown' — never guessed.
 */
export function isValidTimeZone(timeZone) {
  if (typeof timeZone !== 'string' || !timeZone) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone }).format(0); return true; } catch { return false; }
}

const partsCache = new Map();
function formatter(timeZone) {
  if (!partsCache.has(timeZone)) partsCache.set(timeZone, new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  return partsCache.get(timeZone);
}
export function zonedParts(epochMs, timeZone) {
  const out = {};
  for (const p of formatter(timeZone).formatToParts(new Date(epochMs))) if (p.type !== 'literal') out[p.type] = Number(p.value);
  return out; // {year,month,day,hour,minute,second}
}
/** UTC offset (minutes) of timeZone at an instant. */
export function offsetMinutes(epochMs, timeZone) {
  const p = zonedParts(epochMs, timeZone);
  const asUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUTC - Math.floor(epochMs / 1000) * 1000) / 60000);
}
/** UTC instant of local wall-clock midnight for (y,m,d) in timeZone; DST-safe two-pass offset. */
export function zonedMidnight(year, month, day, timeZone) {
  const guess = Date.UTC(year, month - 1, day);
  let t = guess - offsetMinutes(guess, timeZone) * 60000;
  t = guess - offsetMinutes(t, timeZone) * 60000;
  return t;
}
const addDays = (y, m, d, n) => { const t = new Date(Date.UTC(y, m - 1, d + n)); return [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()]; };
const iso = ms => new Date(ms).toISOString();
const pad = n => String(n).padStart(2, '0');

const CN_DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function parseChineseNumber(text) {
  if (/^\d+$/.test(text)) return Number(text);
  if (text === '十') return 10;
  const m = text.match(/^([一二两三四五六七八九])?十([一二三四五六七八九])?$/);
  if (m) return (m[1] ? CN_DIGITS[m[1]] : 1) * 10 + (m[2] ? CN_DIGITS[m[2]] : 0);
  if (text.length === 1 && text in CN_DIGITS) return CN_DIGITS[text];
  return undefined;
}

const RULES = [
  { re: /大后天/u, days: 3, rule: 'zh:大后天' }, { re: /后天/u, days: 2, rule: 'zh:后天' }, { re: /明天|明日/u, days: 1, rule: 'zh:明天' },
  { re: /大前天/u, days: -3, rule: 'zh:大前天' }, { re: /前天/u, days: -2, rule: 'zh:前天' }, { re: /昨天|昨日/u, days: -1, rule: 'zh:昨天' },
  { re: /今天|今日/u, days: 0, rule: 'zh:今天' },
  { re: /\btomorrow\b/i, days: 1, rule: 'en:tomorrow' }, { re: /\byesterday\b/i, days: -1, rule: 'en:yesterday' }, { re: /\btoday\b/i, days: 0, rule: 'en:today' },
];

/** Find the first relative-day expression in text; returns {expression, days, rule} or undefined. */
export function findRelativeDay(text) {
  const n = text.match(/([0-9]+|[一二两三四五六七八九十]+)\s*(?:天|日)(?:以?后|之后)/u);
  if (n) { const days = parseChineseNumber(n[1]); if (days !== undefined) return { expression: n[0], days, rule: 'zh:N天后' }; }
  const en = text.match(/\bin\s+(\d+)\s+days?\b/i);
  if (en) return { expression: en[0], days: Number(en[1]), rule: 'en:in-N-days' };
  for (const r of RULES) { const m = text.match(r.re); if (m) return { expression: m[0], days: r.days, rule: r.rule }; }
  return undefined;
}

/**
 * Resolve a relative-day expression against the source anchor.
 * → {start,end,localDate,timeZone,utcOffsetMinutes,precision:'day',rule,anchor} | {precision:'unknown',reason}
 */
export function resolveRelative(expression, { occurredAt, timeZone } = {}) {
  const found = typeof expression === 'string' ? findRelativeDay(expression) : expression;
  if (!found) return { precision: 'unknown', reason: 'no_relative_expression' };
  if (!occurredAt || Number.isNaN(Date.parse(occurredAt))) return { precision: 'unknown', reason: 'occurredAt_missing', expression: found.expression };
  if (!isValidTimeZone(timeZone)) return { precision: 'unknown', reason: 'source_time_zone_missing', expression: found.expression };
  const at = Date.parse(occurredAt);
  const local = zonedParts(at, timeZone);
  const [y, m, d] = addDays(local.year, local.month, local.day, found.days);
  const [y2, m2, d2] = addDays(y, m, d, 1);
  const start = zonedMidnight(y, m, d, timeZone);
  const end = zonedMidnight(y2, m2, d2, timeZone);
  return { start: iso(start), end: iso(end), localDate: `${y}-${pad(m)}-${pad(d)}`, timeZone,
    utcOffsetMinutes: offsetMinutes(at, timeZone), precision: 'day', rule: found.rule, expression: found.expression,
    anchor: { occurredAt, anchorLocalDate: `${local.year}-${pad(local.month)}-${pad(local.day)}` } };
}

/** Precision of a source timestamp string (instant/minute/day/month/unknown). */
export function timePrecision(text) {
  if (!text) return 'unknown';
  if (/T\d{2}:\d{2}:\d{2}/.test(text)) return 'instant';
  if (/T\d{2}:\d{2}/.test(text)) return 'minute';
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return 'day';
  if (/^\d{4}-\d{2}$/.test(text)) return 'month';
  return 'unknown';
}
