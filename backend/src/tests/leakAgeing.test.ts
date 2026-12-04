import { test } from 'node:test';
import assert from 'node:assert/strict';
import { leakMetricsFromPoints, MAX_ATTRIBUTABLE_GAP_MS } from '../services/leakAgeing';

/**
 * Leak-window metrics behind the on-demand "Traps in Leak" report. The report now filters on
 * `changesIntoLeak` (> 3 entries into Leak); these cases pin that counter and the duration helpers.
 * Run: npx tsx --test src/tests/leakAgeing.test.ts
 */

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 10, 1, 0, 0, 0); // 01-Nov-2026 00:00 UTC
const LEAK = 9; // Heavy Leak
const NORMAL = 1;
const OFFLINE = 8;
const NO_STATUS = 7;
const CHOKING = 6;

/** A reading every `stepMin` minutes, taking its value from `valueAt(index)`. */
function series(count: number, stepMs: number, valueAt: (i: number) => number) {
  return Array.from({ length: count }, (_, i) => ({ time: new Date(START + i * stepMs).toISOString(), value: valueAt(i) }));
}

test('a continuous 5-day leak is reported as ~5 days, all of it one run', () => {
  const end = START + 5 * DAY;
  // 10-minute readings, every one a Leak. The last reading owns the span to `end`.
  const points = series((5 * DAY) / (10 * 60 * 1000), 10 * 60 * 1000, () => LEAK);
  const m = leakMetricsFromPoints(points, START, end);

  assert.equal(Math.round(m.leakDays * 100) / 100, 5);
  assert.equal(m.longestLeakRunMs, m.leakMs);
  assert.equal(m.changesIntoLeak, 0, 'a window that opens already leaking is not an observed transition');
  assert.equal(m.firstLeakAt?.getTime(), START);
});

test('leak time accumulates across separate spells — total, not continuous, is what is measured', () => {
  const end = START + 10 * DAY;
  const step = 30 * 60 * 1000;
  // Days 0-2 Leak, days 2-5 Normal, days 5-7 Leak, days 7-10 Normal.
  const points = series((10 * DAY) / step, step, (i) => {
    const day = (i * step) / DAY;
    return (day >= 0 && day < 2) || (day >= 5 && day < 7) ? LEAK : NORMAL;
  });
  const m = leakMetricsFromPoints(points, START, end);

  assert.equal(Math.round(m.leakDays * 100) / 100, 4, 'two spells of 2 days each');
  assert.equal(Math.round((m.longestLeakRunMs / DAY) * 100) / 100, 2, 'longest single run is 2 days');
  assert.equal(m.changesIntoLeak, 1, 'only the Normal -> Leak transition inside the window counts');
});

test('a telemetry gap is never credited as leak time', () => {
  const end = START + 10 * DAY;
  // One Leak reading, then nothing for 10 days: only the capped span may be attributed.
  const m = leakMetricsFromPoints([{ time: new Date(START).toISOString(), value: LEAK }], START, end);

  assert.equal(m.leakMs, MAX_ATTRIBUTABLE_GAP_MS);
  assert.ok(m.leakDays < 1, `a 10-day hole must not read as days of leak (got ${m.leakDays})`);
});

test('Offline / No Status readings do not split a leak run, and do not count as leak', () => {
  const end = START + 6 * DAY;
  const step = HOUR;
  // 6 days of hourly Leak readings, with a 2-hour Offline/No Status outage on day 3.
  const points = series((6 * DAY) / step, step, (i) => {
    if (i === 72) return OFFLINE;
    if (i === 73) return NO_STATUS;
    return LEAK;
  });
  const m = leakMetricsFromPoints(points, START, end);

  assert.equal(Math.round((m.leakMs / DAY) * 100) / 100, 5.92, '2 outage hours are not leak time');
  assert.equal(m.longestLeakRunMs, m.leakMs, 'the outage did not break the run');
  assert.equal(m.changesIntoLeak, 0, 'a gap is not a status change');
});

test('a real non-leak condition does break the run', () => {
  const end = START + 6 * DAY;
  const step = HOUR;
  const points = series((6 * DAY) / step, step, (i) => (i === 72 ? CHOKING : LEAK));
  const m = leakMetricsFromPoints(points, START, end);

  assert.ok(m.longestLeakRunMs < m.leakMs, 'Choking in the middle splits the leak into two runs');
  assert.equal(Math.round((m.longestLeakRunMs / DAY) * 100) / 100, 3);
  assert.equal(m.changesIntoLeak, 1, 'Choking -> Leak is a change into Leak');
});

test('readings outside the window are ignored', () => {
  const end = START + 4 * DAY;
  const points = [
    { time: new Date(START - 5 * DAY).toISOString(), value: LEAK },
    { time: new Date(START + DAY).toISOString(), value: LEAK },
    { time: new Date(end + 5 * DAY).toISOString(), value: LEAK },
  ];
  const m = leakMetricsFromPoints(points, START, end);

  assert.equal(m.readings, 1);
  assert.equal(m.leakMs, MAX_ATTRIBUTABLE_GAP_MS, 'the single in-window reading is capped, not stretched to the window end');
});

test('no readings at all yields a zeroed, non-qualifying device', () => {
  const m = leakMetricsFromPoints([], START, START + 10 * DAY);
  assert.equal(m.leakMs, 0);
  assert.equal(m.leakDays, 0);
  assert.equal(m.readings, 0);
  assert.equal(m.firstLeakAt, null);
});

test('a never-leaking trap reports zero leak time but still has attributable time', () => {
  const end = START + 7 * DAY;
  const step = 30 * 60 * 1000;
  const m = leakMetricsFromPoints(series((7 * DAY) / step, step, () => NORMAL), START, end);
  assert.equal(m.leakMs, 0);
  assert.ok(m.attributedMs > 6 * DAY);
});
