// Trader Intelligence: days and weeks in the owner's time zone (default Tbilisi). The week starts
// Monday 00:00 local time (Tbilisi: Sunday 20:00 UTC); weeks are named by ISO week ("2026-W52").

const DAY = 86_400_000;
const formats = new Map();

function parts(ms, tz) {
  let f = formats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
    formats.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day), h: Number(p.hour), mi: Number(p.minute), s: Number(p.second) };
}

/** Local time minus UTC at that moment, in ms. */
function offset(ms, tz) {
  const p = parts(ms, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}

/** The UTC ms of a local wall-clock time (00:00 of a local date given as a UTC date value). */
function fromLocal(localAsUtc, tz) {
  let t = localAsUtc - offset(localAsUtc, tz);
  t = localAsUtc - offset(t, tz);
  return t;
}

const SLOT = 15 * 60_000; // every time zone's midnight falls on a 15-minute UTC boundary
const dayKeys = new Map(); // tz -> Map(slot -> date), so a long ledger doesn't format every row

/** "2026-12-21": the local date. */
export function dayKey(ms, tz = 'Asia/Tbilisi') {
  let m = dayKeys.get(tz);
  if (!m) dayKeys.set(tz, (m = new Map()));
  const slot = Math.floor(ms / SLOT);
  let k = m.get(slot);
  if (k === undefined) {
    if (m.size > 100_000) m.clear();
    k = localDate(slot * SLOT, tz);
    m.set(slot, k);
  }
  return k;
}

function localDate(ms, tz) {
  const p = parts(ms, tz);
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}

/** The start (local 00:00) of the local day, as UTC ms. */
export function dayStart(ms, tz = 'Asia/Tbilisi') {
  const p = parts(ms, tz);
  return fromLocal(Date.UTC(p.y, p.m - 1, p.d), tz);
}

/** The start of the week (Monday 00:00 local) holding `ms`, as UTC ms. */
export function weekStart(ms, tz = 'Asia/Tbilisi') {
  const p = parts(ms, tz);
  const date = Date.UTC(p.y, p.m - 1, p.d);
  const weekday = (new Date(date).getUTCDay() + 6) % 7; // Monday = 0
  return fromLocal(date - weekday * DAY, tz);
}

/** "2026-W52": the ISO week of the local date. */
export function weekKey(ms, tz = 'Asia/Tbilisi') {
  const p = parts(ms, tz);
  const date = Date.UTC(p.y, p.m - 1, p.d);
  const weekday = (new Date(date).getUTCDay() + 6) % 7;
  const thursday = new Date(date + (3 - weekday) * DAY);
  const year = thursday.getUTCFullYear();
  const ordinal = Math.round((thursday.getTime() - Date.UTC(year, 0, 1)) / DAY) + 1;
  return `${year}-W${String(Math.floor((ordinal - 1) / 7) + 1).padStart(2, '0')}`;
}
