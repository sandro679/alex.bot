// The Overview's profit line: which part of it is shown and what a point on it means.
// `curve` is the closed profit after each sale ({ t, v }, oldest first), as /api/state sends it.
// Closed profit only changes at a sale, so the total at any moment is the last point at or before it.

const HOUR = 3600e3;
export const RANGES = [['1h', HOUR], ['24h', 24 * HOUR], ['7d', 7 * 24 * HOUR], ['All', null]];

const valueAt = (curve, t) => {
  let v = curve[0].v;
  for (const p of curve) {
    if (p.t > t) break;
    v = p.v;
  }
  return v;
};

/** The points to draw for a range ('1h' | '24h' | '7d' | 'All', or a dragged { from, to }). */
export function chartModel(curve, { range = 'All', now = Date.now(), W = 600, H = 150 } = {}) {
  const empty = !curve?.length;
  const all = empty ? [{ t: now - HOUR, v: 0 }] : curve;
  let from = all[0].t;
  let to = now;
  if (range && typeof range === 'object') ({ from, to } = range);
  else {
    const ms = RANGES.find(([k]) => k === range)?.[1];
    if (ms) from = now - ms;
  }
  from = Math.max(from, all[0].t);
  if (to <= from) to = from + 60e3;
  const pts = [{ t: from, v: valueAt(all, from) }, ...all.filter((p) => p.t > from && p.t <= to)];
  if (pts[pts.length - 1].t < to) pts.push({ t: to, v: valueAt(all, to) });
  let lo = Math.min(0, ...pts.map((p) => p.v));
  let hi = Math.max(0, ...pts.map((p) => p.v));
  if (hi - lo < 1e-9) {
    hi += 0.01;
    lo -= 0.01;
  }
  const pad = (hi - lo) * 0.14;
  lo -= pad;
  hi += pad;
  return { pts, t0: from, t1: to, lo, hi, W, H, empty };
}

export const xOf = (m, t) => ((t - m.t0) / Math.max(1, m.t1 - m.t0)) * m.W;
export const yOf = (m, v) => m.H - ((v - m.lo) / (m.hi - m.lo)) * m.H;

/** The closed trade nearest to a spot on the chart (fx: 0 = left edge, 1 = right edge). */
export function pointAt(m, fx) {
  const t = m.t0 + (m.t1 - m.t0) * Math.min(1, Math.max(0, fx));
  let best = m.pts[0];
  for (const p of m.pts) if (Math.abs(p.t - t) < Math.abs(best.t - t)) best = p;
  return { t: best.t, v: best.v, fx: xOf(m, best.t) / m.W, fy: yOf(m, best.v) / m.H };
}

/** The span between the two ends of a drag, or null for a drag too small to mean one (a tap). */
export function zoomFromDrag(m, fa, fb) {
  const [a, b] = [fa, fb].map((f) => Math.min(1, Math.max(0, f))).sort((x, y) => x - y);
  if (b - a < 0.02) return null;
  return { from: m.t0 + (m.t1 - m.t0) * a, to: m.t0 + (m.t1 - m.t0) * b };
}

/** "14:05", or "11 Dec 14:05" when the line covers more than a day. */
export function timeLabel(t, spanMs) {
  const d = new Date(t);
  const hm = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
  return spanMs > 24 * HOUR ? `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${hm}` : hm;
}
