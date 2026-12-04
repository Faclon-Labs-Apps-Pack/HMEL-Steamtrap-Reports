import { getBulkDeviceTimeSeries } from './iosenseApi';
import {
  analysisStatusGroup,
  classifyStatus,
  isFloodingStatus,
  isLeakStatus,
  type StatusColumn,
} from '../lib/statusClassification';
import type { Device } from '../types/device';

/** The S1 sensor carries the trap-status code (same sensor the stats / ageing logic reads). */
const STATUS_SENSOR = 'S1';

const DAY_MS = 24 * 60 * 60 * 1000;

/** How many times a trap must have ENTERED Leak, inside the selected period, to appear in the
 *  Traps-in-Leak report. Client spec: "trap goes into leak more than 3 times in the period".
 *  Counted as `changesIntoLeak` (transitions from a non-leak condition INTO Leak), so a trap that
 *  simply stays in Leak the whole window scores 0 — it never "went into" leak during the period. */
export const LEAK_AGEING_THRESHOLD_COUNT = 3;

/**
 * Longest span between two consecutive S1 readings that may be credited to the earlier reading's
 * status. The S1 series is downsampled (~1 point per few minutes up to ~20 min over a long range),
 * so normal spacing is far below this. Anything longer is a telemetry hole, and crediting it to the
 * pre-gap status would turn a gateway outage into days of fabricated "leak time" (the 2026-11-04
 * phantom-change lesson, applied to durations). Beyond the cap the time is simply unattributed.
 */
export const MAX_ATTRIBUTABLE_GAP_MS = 2 * 60 * 60 * 1000;

/** The real trap conditions — the only readings run-continuity and change counting look at, so a
 *  telemetry gap (Offline / No Status) neither splits a leak run nor counts as a status change. */
const CONDITION_LABELS = new Set(['Normal', 'Leak', 'Choking', 'Valve Closed']);

export interface LeakWindowMetrics {
  /** Time the trap spent in Leak INSIDE the selected period (capped-gap attribution, ms). */
  leakMs: number;
  /** `leakMs` in days — informative only now; the filter tests `changesIntoLeak`, not duration. */
  leakDays: number;
  /** Longest single uninterrupted Leak stretch inside the period (ms). */
  longestLeakRunMs: number;
  /** First / last S1 reading inside the period that was a Leak. Null when the trap never leaked. */
  firstLeakAt: Date | null;
  lastLeakAt: Date | null;
  /** How many times the trap changed INTO Leak inside the period (condition readings only). */
  changesIntoLeak: number;
  /** S1 readings seen in the period (after dropping flooding readings). */
  readings: number;
  /** Total time the readings could account for — the honest denominator for "% of period". */
  attributedMs: number;
}

function emptyMetrics(): LeakWindowMetrics {
  return {
    leakMs: 0,
    leakDays: 0,
    longestLeakRunMs: 0,
    firstLeakAt: null,
    lastLeakAt: null,
    changesIntoLeak: 0,
    readings: 0,
    attributedMs: 0,
  };
}

interface Reading {
  t: number;
  status: StatusColumn;
}

/**
 * Derives one device's leak metrics for the window from its S1 readings.
 *
 * Duration: each reading owns the span up to the NEXT reading (the last one up to `endMs`), capped
 * at {@link MAX_ATTRIBUTABLE_GAP_MS}; spans whose reading is a Leak add up to `leakMs`. Flooding
 * readings are dropped entirely, as everywhere else in these reports.
 *
 * Continuity: the longest run is accumulated over CONDITION readings only (Normal / Leak / Choking /
 * Valve Closed). An Offline / No Status reading is a telemetry gap, so it does not break a leak run
 * — but its span is never credited as leak time either, so an outage can neither split a run nor
 * inflate one.
 */
export function leakMetricsFromPoints(
  points: { time: string; value: number }[],
  startMs: number,
  endMs: number,
): LeakWindowMetrics {
  const readings: Reading[] = points
    .map((p) => ({ t: new Date(p.time).getTime(), status: classifyStatus(p.value) }))
    .filter((r) => Number.isFinite(r.t) && r.t >= startMs && r.t <= endMs && !isFloodingStatus(r.status))
    .sort((a, b) => a.t - b.t);

  if (readings.length === 0) return emptyMetrics();

  const m = emptyMetrics();
  m.readings = readings.length;
  let run = 0;
  // null until the first CONDITION reading — a window that opens on a Leak reading is not an
  // observed "changed into Leak" (same rule as countChangesIntoStatus, which starts at index 1).
  let prevConditionWasLeak: boolean | null = null;

  for (let i = 0; i < readings.length; i++) {
    const cur = readings[i];
    const nextT = i + 1 < readings.length ? readings[i + 1].t : endMs;
    const span = Math.min(Math.max(0, nextT - cur.t), MAX_ATTRIBUTABLE_GAP_MS);
    m.attributedMs += span;

    const isCondition = CONDITION_LABELS.has(analysisStatusGroup(cur.status));
    const leak = isLeakStatus(cur.status);

    if (leak) {
      m.leakMs += span;
      run += span;
      if (run > m.longestLeakRunMs) m.longestLeakRunMs = run;
      if (m.firstLeakAt === null) m.firstLeakAt = new Date(cur.t);
      m.lastLeakAt = new Date(cur.t);
      if (prevConditionWasLeak === false) m.changesIntoLeak += 1;
    } else if (isCondition) {
      // A real non-leak condition ends the run; a gap reading (Offline / No Status) does not.
      run = 0;
    }

    if (isCondition) prevConditionWasLeak = leak;
  }

  m.leakDays = m.leakMs / DAY_MS;
  return m;
}

/**
 * Leak metrics for every device over [`startMs`, `endMs`] — ONE bulk, batched, self-throttled S1
 * fetch for the whole device list (see `getBulkDeviceTimeSeries`). Devices the endpoint returns
 * nothing for come back with zeroed metrics (never leaked as far as we can tell), so they simply
 * fall below the threshold instead of failing the report.
 */
export async function computeLeakWindowMetricsByDevice(
  devices: Device[],
  startMs: number,
  endMs: number,
): Promise<Map<string, LeakWindowMetrics>> {
  const result = new Map<string, LeakWindowMetrics>();
  if (devices.length === 0) return result;

  const seriesByDevID = await getBulkDeviceTimeSeries(
    devices.map((d) => ({ devID: d.devID, sensor: STATUS_SENSOR })),
    startMs,
    endMs,
  );
  for (const device of devices) {
    result.set(device.devID, leakMetricsFromPoints(seriesByDevID.get(device.devID) ?? [], startMs, endMs));
  }
  return result;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** "76:30:00" — a duration in hh:mm:ss, hours NOT wrapped at 24 (these run into days). */
export function formatHms(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  return `${pad2(Math.floor(total / 3600))}:${pad2(Math.floor((total % 3600) / 60))}:${pad2(total % 60)}`;
}

/** "3d 4h 51m" — the same duration in human form; "0m" when zero. */
export function formatDaysHm(ms: number): string {
  const safe = Math.max(0, ms);
  const days = Math.floor(safe / DAY_MS);
  const hours = Math.floor((safe % DAY_MS) / (60 * 60 * 1000));
  const mins = Math.floor((safe % (60 * 60 * 1000)) / (60 * 1000));
  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  return hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;
}
