import { getBulkDeviceTimeSeries } from './iosenseApi';
import { classifyStatus, type StatusColumn } from '../lib/statusClassification';
import type { Device } from '../types/device';

/** The S1 sensor carries the trap-status code (same sensor the stats/change logic reads). */
const STATUS_SENSOR = 'S1';

/** How far back to scan for the last status transition. A trap can sit in one status far longer;
 *  beyond this the ageing is reported as "capped" (">Nd" / "on or before" the window start). */
export const AGEING_LOOKBACK_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

// The getAutoDownSampledData endpoint caps a long range at ~2–3k points, so a 30-day fetch lands on
// ~30-minute buckets however fine `downscale` is — too coarse to time a recent transition. So we run
// TWO passes and merge: a coarse pass over the whole lookback (to find old transitions) and a fine,
// native-resolution pass over the last FINE_WINDOW (short enough that the endpoint returns ~1-min
// points), which pins any recent transition to the minute. Older transitions keep coarse precision,
// where a 30-minute error is negligible against a multi-day ageing.
const COARSE_DOWNSCALE = 2000;
const FINE_DOWNSCALE = 1; // native resolution over a short window
// Only traps that changed within this window get the fine (native) refine — a short window keeps
// those per-device fetches small, and a recent transition is exactly where to-the-minute precision
// matters. Older transitions keep coarse precision (negligible against a multi-day ageing).
const FINE_WINDOW_MS = 12 * 60 * 60 * 1000; // 12 h

export interface StatusAgeing {
  /** Current (live) classified status this ageing is measured against. */
  status: StatusColumn;
  /** When the current status began. `null` when there is no S1 history to locate a transition. */
  lastChange: Date | null;
  /** Milliseconds the trap has been in its current status (now − lastChange). `null` when unknown. */
  ageingMs: number | null;
  /** True when the current status fills the whole lookback window — the real change is older than
   *  AGEING_LOOKBACK_DAYS, so lastChange/ageingMs are lower bounds, not exact. */
  capped: boolean;
}

/**
 * For each device, work out how long it has been in its status AS OF `endMs`, and when that status
 * began, by scanning raw S1 readings in the window [`startMs`, `endMs`] backward until the status
 * differs. One bulk, batched series fetch for the whole device list. Ageing is measured to `endMs`.
 *
 * `currentStatusByDevID` (optional) sets the status the ageing is measured against — pass the live
 * status (from lastDPs) for a "live now" report (endMs = now). Omit it to use the status at `endMs`
 * itself (the last reading in-window) — used by the weekly report, where ageing is measured over the
 * reported Mon–Sun week and the status is the trap's status at the end of that week.
 *
 * A telemetry gap reading (No Status / Offline) is a different status, so it legitimately ends a run
 * — ageing measures the current *reported* status only, capped at `startMs`.
 */
/** Locate the current-status run in a (sorted-or-not) point list and return the ageing to `endMs`. */
function ageingFromPoints(
  pts: { time: string; value: number }[],
  override: StatusColumn | undefined,
  endMs: number,
): StatusAgeing {
  const points = pts.slice().sort((a, b) => new Date(a.time).getTime() - new Date(b.time).getTime());
  const current =
    override ?? (points.length > 0 ? classifyStatus(points[points.length - 1].value) : classifyStatus(undefined));
  if (points.length === 0) return { status: current, lastChange: null, ageingMs: null, capped: false };

  // Walk backward over the trailing run matching `current`; its first point is where it began.
  let startIdx = points.length;
  for (let i = points.length - 1; i >= 0; i--) {
    if (classifyStatus(points[i].value) === current) startIdx = i;
    else break;
  }
  if (startIdx === points.length) return { status: current, lastChange: null, ageingMs: null, capped: false };

  const capped = startIdx === 0; // current status fills the whole window
  const lastChange = new Date(points[startIdx].time);
  return { status: current, lastChange, ageingMs: Math.max(0, endMs - lastChange.getTime()), capped };
}

export async function computeStatusAgeingByDevice(
  devices: Device[],
  startMs: number,
  endMs: number,
  currentStatusByDevID?: Map<string, StatusColumn>,
): Promise<Map<string, StatusAgeing>> {
  const result = new Map<string, StatusAgeing>();
  if (devices.length === 0) return result;

  const pairs = devices.map((d) => ({ devID: d.devID, sensor: STATUS_SENSOR }));
  // Pass 1: one coarse fetch over the whole lookback for ALL devices (~30-min buckets — cheap).
  const coarseByDevID = await getBulkDeviceTimeSeries(pairs, startMs, endMs, COARSE_DOWNSCALE);
  for (const device of devices) {
    result.set(device.devID, ageingFromPoints(coarseByDevID.get(device.devID) ?? [], currentStatusByDevID?.get(device.devID), endMs));
  }

  // Pass 2: fine-refine ONLY the few traps whose change is recent (within FINE_WINDOW) — a stable
  // trap's old transition doesn't need minute precision, so we don't hammer the endpoint fetching
  // native-resolution history for the whole fleet (that overloads it). Most traps are stable, so
  // this fine fetch covers only a handful of devices.
  const fineStart = Math.max(startMs, endMs - FINE_WINDOW_MS);
  const candidates = devices.filter((d) => {
    const a = result.get(d.devID)!;
    return a.lastChange !== null && a.lastChange.getTime() >= fineStart;
  });
  if (candidates.length > 0 && fineStart < endMs) {
    const finePairs = candidates.map((d) => ({ devID: d.devID, sensor: STATUS_SENSOR }));
    const fineByDevID = await getBulkDeviceTimeSeries(finePairs, fineStart, endMs, FINE_DOWNSCALE);
    for (const device of candidates) {
      // Merge: coarse points before the fine window + fine points within it (fine overrides coarse).
      const coarseBefore = (coarseByDevID.get(device.devID) ?? []).filter((p) => new Date(p.time).getTime() < fineStart);
      const merged = [...coarseBefore, ...(fineByDevID.get(device.devID) ?? [])];
      result.set(device.devID, ageingFromPoints(merged, currentStatusByDevID?.get(device.devID), endMs));
    }
  }

  return result;
}

/** "4h 51m" / "5d 3h 20m" (">" prefix when capped at the lookback); "N/A" when unknown. Minutes are
 *  shown so a sub-hour ageing isn't floored away (e.g. 4h 51m must not read as "4h"). */
export function formatAgeing(a: StatusAgeing | undefined): string {
  if (!a || a.ageingMs === null) return 'N/A';
  const days = Math.floor(a.ageingMs / DAY_MS);
  const hours = Math.floor((a.ageingMs % DAY_MS) / (60 * 60 * 1000));
  const mins = Math.floor((a.ageingMs % (60 * 60 * 1000)) / (60 * 1000));
  const prefix = a.capped ? '>' : '';
  return days > 0 ? `${prefix}${days}d ${hours}h ${mins}m` : `${prefix}${hours}h ${mins}m`;
}

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad2 = (n: number) => String(n).padStart(2, '0');

/** "26-Nov-26 16:00" for the last status change; capped scans show "≤ <date>" (changed on/before). */
export function formatLastStatusChange(a: StatusAgeing | undefined): string {
  if (!a || a.lastChange === null) return 'N/A';
  const d = a.lastChange;
  const stamp = `${pad2(d.getDate())}-${MONTH_ABBR[d.getMonth()]}-${pad2(d.getFullYear() % 100)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return a.capped ? `≤ ${stamp}` : stamp;
}

/** Days the trap has been continuously in its current status (for the leak-age thresholds). */
export function ageingDays(a: StatusAgeing | undefined): number | null {
  if (!a || a.ageingMs === null) return null;
  return a.ageingMs / DAY_MS;
}
