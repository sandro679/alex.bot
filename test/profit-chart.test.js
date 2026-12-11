// The Overview's profit line (v4.8.0 follow-up): pointing at it shows the closed profit and the time
// of the nearest closed trade; 1h / 24h / 7d / All and dragging across it pick the time shown; a
// double-click or Reset zoom shows everything again. The maths lives in src/ui/profit-chart.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../src/config.js';
import './helpers.js';
import { RANGES, chartModel, pointAt, zoomFromDrag, timeLabel } from '../src/ui/profit-chart.js';

const H1 = 3600e3;
const NOW = Date.UTC(2026, 11, 11, 12, 0);
// Closed profit after each sale: started 3 days ago at 0, then four sales.
const CURVE = [
  { t: NOW - 72 * H1, v: 0 },
  { t: NOW - 48 * H1, v: 0.05 },
  { t: NOW - 10 * H1, v: -0.02 },
  { t: NOW - 2 * H1, v: 0.03 },
  { t: NOW - 0.5 * H1, v: 0.08 },
];

test('profit line: the ranges are 1h, 24h, 7d and All', () => {
  assert.deepEqual(RANGES.map(([k]) => k), ['1h', '24h', '7d', 'All']);
});

test('profit line: All shows every closed trade and runs on to now at the last total', () => {
  const m = chartModel(CURVE, { range: 'All', now: NOW });
  assert.deepEqual(m.pts.map((p) => p.v), [0, 0.05, -0.02, 0.03, 0.08, 0.08]);
  assert.equal(m.t0, CURVE[0].t);
  assert.equal(m.t1, NOW);
  assert.ok(m.lo < -0.02 && m.hi > 0.08, 'room above and below the line');
});

test('profit line: 24h starts at the total standing 24 hours ago, not at 0', () => {
  const m = chartModel(CURVE, { range: '24h', now: NOW });
  assert.equal(m.t0, NOW - 24 * H1);
  assert.equal(m.t1, NOW);
  // 24 hours ago the closed total was +0.05 (the sale 48 h ago); then three sales; then now.
  assert.deepEqual(m.pts.map((p) => p.v), [0.05, -0.02, 0.03, 0.08, 0.08]);
});

test('profit line: 1h with one sale in it; 7d no earlier than the first record', () => {
  assert.deepEqual(chartModel(CURVE, { range: '1h', now: NOW }).pts.map((p) => p.v), [0.03, 0.08, 0.08]);
  const week = chartModel(CURVE, { range: '7d', now: NOW });
  assert.equal(week.t0, CURVE[0].t, 'the line does not reach back before the records start');
  assert.equal(week.pts.length, 6);
});

test('profit line: a dragged span shows only that span, with the total standing at its start', () => {
  const m = chartModel(CURVE, { range: { from: NOW - 12 * H1, to: NOW - 1 * H1 }, now: NOW });
  assert.equal(m.t0, NOW - 12 * H1);
  assert.equal(m.t1, NOW - 1 * H1);
  assert.deepEqual(m.pts.map((p) => p.v), [0.05, -0.02, 0.03, 0.03]);
});

test('profit line: no trades yet is a flat line at 0 for the last hour', () => {
  const m = chartModel([], { range: 'All', now: NOW });
  assert.deepEqual(m.pts.map((p) => p.v), [0, 0]);
  assert.equal(m.t1 - m.t0, H1);
  assert.equal(m.empty, true);
});

test('profit line: pointing at it picks the nearest closed trade, with its total and time', () => {
  const m = chartModel(CURVE, { range: '24h', now: NOW });
  const at = (t) => pointAt(m, (t - m.t0) / (m.t1 - m.t0));
  assert.deepEqual([at(NOW - 9 * H1).v, at(NOW - 9 * H1).t], [-0.02, NOW - 10 * H1]);
  assert.deepEqual([at(NOW - 2.2 * H1).v, at(NOW - 2.2 * H1).t], [0.03, NOW - 2 * H1]);
  assert.equal(at(NOW).t, NOW);
  const p = at(NOW - 2 * H1);
  assert.ok(p.fx > 0 && p.fx < 1 && p.fy > 0 && p.fy < 1, 'a position on the chart, as fractions');
  assert.equal(pointAt(m, -5).t, m.t0, 'outside the chart: the nearest end');
  assert.equal(pointAt(m, 7).t, m.t1);
});

test('profit line: a drag picks the span between its ends, either way; a tiny drag is a tap', () => {
  const m = chartModel(CURVE, { range: 'All', now: NOW });
  const span = m.t1 - m.t0;
  assert.deepEqual(zoomFromDrag(m, 0.5, 0.75), { from: m.t0 + span * 0.5, to: m.t0 + span * 0.75 });
  assert.deepEqual(zoomFromDrag(m, 0.75, 0.5), { from: m.t0 + span * 0.5, to: m.t0 + span * 0.75 });
  assert.deepEqual(zoomFromDrag(m, -1, 0.25), { from: m.t0, to: m.t0 + span * 0.25 });
  assert.equal(zoomFromDrag(m, 0.5, 0.51), null);
});

test('profit line: times show the day too when the line covers more than a day', () => {
  assert.match(timeLabel(NOW, 2 * H1), /^\d\d:\d\d$/);
  assert.match(timeLabel(NOW, 48 * H1), /^\d{1,2} \w{3,4} \d\d:\d\d$/);
});

test('profit line: the dashboard uses it, with range buttons, pointing, dragging and reset', () => {
  const UI = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'app.js'), 'utf8');
  assert.match(UI, /from '\.\/profit-chart\.js'/);
  assert.match(UI, /chartModel\(d\.curve, \{ range: chartRange/);
  assert.match(UI, /RANGES\.map\(/, 'one button per range');
  assert.match(UI, /'Reset zoom'/);
  for (const ev of ['pointerdown', 'pointermove', 'pointerup', 'pointerleave', 'dblclick']) {
    assert.ok(UI.includes(`'${ev}'`), `the chart listens for ${ev}`);
  }
  assert.match(UI, /zoomFromDrag\(model, start, /);
  assert.match(UI, /pointAt\(model, /);
  assert.match(UI, /chartRange = r;\s*renderEquity\(\)/, 'a range change redraws the chart at once');
  assert.match(UI, /once\('eq-chart', JSON\.stringify\(\[S\.mode, [^\n]*chartRange/, 'the range is part of what makes the chart redraw');
});
