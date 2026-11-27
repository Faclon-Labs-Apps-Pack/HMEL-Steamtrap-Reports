import ExcelJS from 'exceljs';
const { Workbook } = ExcelJS;
type Workbook = InstanceType<typeof Workbook>;
import { findDevicesByType, getLastDataPoints } from '../services/iosenseApi';
import { getCorrectiveActions, type CorrectiveActionRecord } from '../services/correctiveActionApi';
import { getFeedbackDatesByDevice } from '../services/feedbackApi';
import { getTimeSeriesStatsByDevice, type DeviceTimeSeriesStats } from '../services/deviceTimeSeriesStats';
import { aggregateStatsFromStore, ensureDaysIngested, ingestDay, dayHasGroupedCounts, dateKey } from '../services/dailyStatsStore';
import { getDevicePropertiesByDevice } from '../services/devicePropertiesApi';
import { getSteamLossByDevice, getSteamSavingByDevice, getSteamConsumptionTotal } from '../services/steamConsumptionApi';
import { buildDailyAnalysisRows, buildDailyLiveStatusRows } from '../lib/buildDailyReportRows';
import {
  getPreviousDayRange,
  getTrailing7DayRange,
  getMonthToDateRange,
  getTillDateRange,
  toEpochMs,
  MONITORING_START,
  type DateRange,
} from '../lib/dateRange';
import { extractDepartmentFromTags } from '../lib/departmentTag';
import { derivePlantCategory, UNASSIGNED } from '../lib/plantCategory';
import { classifyStatus, isLeakStatus } from '../lib/statusClassification';
import { computeStatusAgeingByDevice, ageingDays, AGEING_LOOKBACK_DAYS } from '../services/statusAgeing';
import { envKey, isStatsCacheEnabled, REPORT_TIMEZONE } from '../config';
import { dailyReportFileName, dailyReportName } from '../lib/reportNaming';
import { HMEL_LOGO_DAILY_BASE64 } from './hmelLogo';
import { buildDailySummarySheet, type SummaryWindowValues } from './buildDailySummarySheet';
import { buildDailyAnalysisSheet } from './buildDailyAnalysisSheet';
import { buildDailyLiveStatusSheet } from './buildDailyLiveStatusSheet';
import { applyPrintLayout, applySummaryPrintLayout, formatReportDate } from './printLayout';
import type { Device } from '../types/device';

/** Restrict a device list to specific units (by env-key) — includes `unitKeys`, or all except `excludeUnitKeys`. */
export function filterDevicesByUnit(devices: Device[], opts?: { unitKeys?: string[]; excludeUnitKeys?: string[] }): Device[] {
  if (opts?.unitKeys) {
    const keep = new Set(opts.unitKeys);
    return devices.filter((d) => keep.has(envKey(extractDepartmentFromTags(d.tags) ?? UNASSIGNED)));
  }
  if (opts?.excludeUnitKeys && opts.excludeUnitKeys.length > 0) {
    const drop = new Set(opts.excludeUnitKeys);
    return devices.filter((d) => !drop.has(envKey(extractDepartmentFromTags(d.tags) ?? UNASSIGNED)));
  }
  return devices;
}

const STEAM_TRAP_DEVICE_TYPE = 'steam trap';
const STATUS_SENSOR = 'S1';
const INLET_TEMP_SENSOR = 'PT1';
const OUTLET_TEMP_SENSOR = 'PT2';
const STEAM_LOSS_SENSOR = 'D11';
const STEAM_SAVING_SENSOR = 'D12';

/** Sum of a corrective-action record set, filtered to a window by `dateAndTime`, counted per device. */
function countCorrectiveActionsInWindow(records: CorrectiveActionRecord[], startMs: number, endMs: number): Map<string, number> {
  const counts = new Map<string, number>();
  for (const r of records) {
    const t = new Date(r.dateAndTime).getTime();
    if (t >= startMs && t <= endMs) counts.set(r.devId, (counts.get(r.devId) ?? 0) + 1);
  }
  return counts;
}

/** Overall Trap Health of a device set over a window: average share of S1 readings classified Normal (a device with no readings counts as 0%). */
function unitHealthPct(unitDevices: Device[], stats: Map<string, DeviceTimeSeriesStats>): number {
  if (unitDevices.length === 0) return 0;
  const sum = unitDevices.reduce((s, d) => s + (stats.get(d.devID)?.statusPercentages.Normal ?? 0), 0);
  return sum / unitDevices.length;
}

/**
 * Unit-total status changes for a window — prefers the condition-only grouped count (same
 * methodology as the Analysis columns; multi-day windows sum per-day counts, so a change crossing
 * midnight is not counted — negligible next to the phantom Offline flips the raw count included).
 * Falls back to the raw count for windows containing pre-2026-11-13 cache buckets (run
 * `npm run backfill:stats -- --refresh-grouped` once to upgrade them all).
 */
function unitStatusChanges(unitDevices: Device[], stats: Map<string, DeviceTimeSeriesStats>): number {
  return unitDevices.reduce((s, d) => {
    const st = stats.get(d.devID);
    return s + (st?.groupedChangeCount ?? st?.statusChangeCount ?? 0);
  }, 0);
}

function sumForDevices(devIDs: string[], countByDevID: Map<string, number>): number {
  return devIDs.reduce((s, id) => s + (countByDevID.get(id) ?? 0), 0);
}

/** Feedback records (createdAt epochs per device) counted within a window, for the given devices. */
function countFeedbackInWindow(unitDevices: Device[], datesByDevID: Map<string, number[]>, startMs: number, endMs: number): number {
  return unitDevices.reduce(
    (s, d) => s + (datesByDevID.get(d.devID) ?? []).filter((t) => t >= startMs && t <= endMs).length,
    0,
  );
}

export interface DailyReportProgress {
  label: string;
}

export interface DailyUnitReport {
  unitName: string;
  /** e.g. 'Steam Trap Daily Report–Petchem Offsite-28/07/26' — also the email subject. */
  reportName: string;
  fileName: string;
  workbook: Workbook;
}

/**
 * Builds one 3-sheet Daily Report workbook (Summary, Analysis, Live Status) PER UNIT — a unit
 * being the device's "department:<value>" tag, the same grouping the Management Report calls
 * Unit Name. Per explicit client request (2026-07-28) each unit gets its own file, named after
 * the unit. Data is fetched once for all devices, then split. Windowed to TODAY (not current
 * week) since this is a daily report, matching its name and the source template's own 24hr
 * duration.
 */
export async function generateDailyReportWorkbooks(
  onProgress?: (progress: DailyReportProgress) => void,
  opts?: {
    unitKeys?: string[];
    excludeUnitKeys?: string[];
    fast?: boolean;
    range?: DateRange;
    /**
     * A unit's edited data-day window (yesterday@cycle -> today@cycle, from the Schedule tab's
     * cycle time). Unlike `range` (backfill) it does NOT disable the stats cache: WTD/MTD/YTD
     * still come from the store's calendar-day buckets (ending on the last complete day), and only
     * the report window itself is fetched live — one light ~24h bulk call, same weight as a
     * nightly ingest.
     */
    cycleRange?: DateRange;
  },
): Promise<DailyUnitReport[]> {
  const report = (label: string) => onProgress?.({ label });

  report('Loading devices…');
  const allDevices = await findDevicesByType(STEAM_TRAP_DEVICE_TYPE);
  // The scheduler can restrict generation to specific units (or all-but-some) so each unit can be
  // scheduled at its own time — filter here so every downstream fetch is scoped to those units.
  const devices = filterDevicesByUnit(allDevices, opts);

  // The Daily Report covers the previous FULLY-COMPLETED calendar day (00:00 -> 23:59:59), not the
  // still-in-progress current day — so it always has a full 24h of data and never shows a future
  // end time. (Filename still uses the generation date, like the weekly report.) `opts.range`
  // overrides this to target a specific historical day (used by the backfill script).
  const range = opts?.range ?? opts?.cycleRange ?? getPreviousDayRange();
  const startMs = toEpochMs(range.start);
  const endMs = toEpochMs(range.end);
  const durationHours = (endMs - startMs) / (1000 * 60 * 60);
  const generatedAt = new Date();

  // An edited (non-midnight) cycle window is stated inside the Analysis sheet, so every reader sees
  // the exact boundary the numbers cover — a default midnight window needs no label (the report's
  // date says it all, as always). Same wording/format as the on-demand range report.
  const fmtIST = (d: Date) =>
    new Intl.DateTimeFormat('en-GB', {
      timeZone: REPORT_TIMEZONE,
      day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(d).replace(',', '');
  const periodLabel = opts?.cycleRange ? `Report data period: ${fmtIST(range.start)} to ${fmtIST(range.end)} (IST)` : undefined;

  report(`Loading current status + live temperatures for ${devices.length} devices…`);
  const lastDPs = await getLastDataPoints(devices.map((d) => ({ devID: d.devID, sensor: STATUS_SENSOR })));
  const tempPairs = devices.flatMap((d) => [
    { devID: d.devID, sensor: INLET_TEMP_SENSOR },
    { devID: d.devID, sensor: OUTLET_TEMP_SENSOR },
  ]);
  const tempReadings = await getLastDataPoints(tempPairs);
  const pt1ByDevID = new Map(tempReadings.filter((r) => r.sensor === INLET_TEMP_SENSOR).map((r) => [r.devID, r.value]));
  const pt2ByDevID = new Map(tempReadings.filter((r) => r.sensor === OUTLET_TEMP_SENSOR).map((r) => [r.devID, r.value]));

  // WTD / MTD / YTD windows for the Summary sheet's Performance Indicators + Maintenance Log
  // period columns (DTD = the report window itself). For a backfill (custom range) these are
  // computed AS-OF that day's end, so a historical report's trailing/MTD/YTD are correct for the
  // day it reports on; otherwise they're as-of now (live).
  const asOf = opts?.range ? range.end : new Date();
  const wtdRange = getTrailing7DayRange(asOf);
  const mtdRange = getMonthToDateRange(asOf);
  const ytdRange = getTillDateRange(asOf);
  const allDevIDs = devices.map((d) => d.devID);

  // Corrective actions: fetch the widest window (YTD) ONCE, then count per window client-side
  // via each record's `dateAndTime` — no separate per-window API calls.
  report('Loading corrective actions (YTD)…');
  const ytdRecords = await getCorrectiveActions(allDevIDs, { startMs: toEpochMs(ytdRange.start), endMs });
  const correctiveActionCountByDevID = countCorrectiveActionsInWindow(ytdRecords, startMs, endMs); // DTD (today)
  const caWtd = countCorrectiveActionsInWindow(ytdRecords, toEpochMs(wtdRange.start), endMs);
  const caMtd = countCorrectiveActionsInWindow(ytdRecords, toEpochMs(mtdRange.start), endMs);
  const caYtd = countCorrectiveActionsInWindow(ytdRecords, toEpochMs(ytdRange.start), endMs);

  // Feedback: fetch each device's createdAt history ONCE, count per window client-side.
  report(`Loading feedback for ${devices.length} devices…`);
  const feedbackDatesByDevID = await getFeedbackDatesByDevice(devices);
  const feedbackCountByDevID = new Map([...feedbackDatesByDevID].map(([id, dates]) => [id, dates.length])); // all-time, for the Analysis sheet

  // S1 status stats per window (DTD/WTD/MTD/YTD). Two paths:
  //  - CACHE (default): read from the daily-stats store — one light 24h fetch per NEW day, then sum
  //    stored day-buckets for WTD/MTD/YTD. Avoids the heavy long-range sweeps against the flaky
  //    getAutoDownSampledData endpoint. The store is global (all devices), so ingestion always uses
  //    the full fleet and per-unit runs cooperate idempotently; the report day's bucket doubles as
  //    the DTD (report-day) data.
  //  - LIVE (STATS_CACHE_ENABLED=false, or a custom `range`/`fast` run): the original behaviour —
  //    live-sweep each window from IOsense. The revert path if the cache ever misbehaves.
  const useCache = isStatsCacheEnabled() && !opts?.range && !opts?.fast;
  const emptyStats = new Map<string, DeviceTimeSeriesStats>();
  let timeSeriesStatsByDevID: Map<string, DeviceTimeSeriesStats>;
  let wtdStats: Map<string, DeviceTimeSeriesStats>;
  let mtdStats = emptyStats;
  let ytdStats = emptyStats;

  if (useCache) {
    // Catch up the store for ALL devices through the report day (fills the report day + any gaps from
    // prior outages; each missing day is one light 24h fetch). Idempotent across per-unit runs.
    // A cycleRange window ends mid-day (today@cycle), so its store anchor is the last COMPLETE
    // calendar day — the one containing the window's start (24h earlier).
    report('Updating daily-stats cache…');
    const reportDay = opts?.cycleRange ? new Date(range.end.getTime() - 24 * 60 * 60 * 1000) : range.end;
    await ensureDaysIngested(allDevices, MONITORING_START, reportDay, (m) => report(m));
    const wtdFrom = new Date(reportDay);
    wtdFrom.setDate(wtdFrom.getDate() - 6); // 7 calendar days ending on the report day
    const mtdFrom = new Date(reportDay.getFullYear(), reportDay.getMonth(), 1);
    if (opts?.cycleRange) {
      // The edited window doesn't align with the store's calendar-day buckets — fetch it live.
      report(`Analyzing S1 history (cycle window) for ${devices.length} devices…`);
      timeSeriesStatsByDevID = await getTimeSeriesStatsByDevice(devices, startMs, endMs);
    } else {
      // Self-heal: a report-day bucket written by pre-2026-11-13 code lacks the condition-only
      // per-status change counts the Analysis sheet now shows — re-ingest that one day (one light
      // 24h fetch) so the first post-deploy report doesn't fall back to the raw count.
      if (!dayHasGroupedCounts(dateKey(reportDay))) {
        report(`Refreshing daily-stats bucket for ${dateKey(reportDay)} (adding per-status change counts)…`);
        await ingestDay(allDevices, reportDay);
      }
      timeSeriesStatsByDevID = aggregateStatsFromStore(reportDay, reportDay, allDevIDs);
    }
    wtdStats = aggregateStatsFromStore(wtdFrom, reportDay, allDevIDs);
    mtdStats = aggregateStatsFromStore(mtdFrom, reportDay, allDevIDs);
    ytdStats = aggregateStatsFromStore(MONITORING_START, reportDay, allDevIDs);
  } else {
    report(`Analyzing S1 history (today) for ${devices.length} devices…`);
    timeSeriesStatsByDevID = await getTimeSeriesStatsByDevice(devices, startMs, endMs);
    report('Analyzing S1 history (WTD)…');
    wtdStats = await getTimeSeriesStatsByDevice(devices, toEpochMs(wtdRange.start), endMs);
    // Fast mode (design/testing): compute only DTD + WTD. The MTD and YTD windows require two more
    // full-fleet S1 sweeps (YTD ≈ the whole financial year) — the slowest part — so they're skipped
    // and their Summary cells shown as 0.
    if (!opts?.fast) {
      report('Analyzing S1 history (MTD)…');
      mtdStats = await getTimeSeriesStatsByDevice(devices, toEpochMs(mtdRange.start), endMs);
      report('Analyzing S1 history (YTD)…');
      ytdStats = await getTimeSeriesStatsByDevice(devices, toEpochMs(ytdRange.start), endMs);
    }
  }

  // The daily report's change counts use the CONDITION-ONLY grouped logic (client request
  // 2026-11-13 — the same rules the on-demand range report has used since c180796): counted on
  // grouped labels over real conditions only, so a telemetry gap (Offline/No Status) is never a
  // "change". Falls back to the raw count only if grouped data is somehow unavailable (an
  // old-format cache bucket that could not be refreshed). This also flows into the Summary
  // sheet's status-change total, keeping it equal to the Analysis columns' sum.
  timeSeriesStatsByDevID = new Map(
    [...timeSeriesStatsByDevID].map(([id, s]) => [id, { ...s, statusChangeCount: s.groupedChangeCount ?? s.statusChangeCount }]),
  );

  report(`Loading device properties (pressure, baseline temps, leak rate) for ${devices.length} devices…`);
  const propertiesByDevID = await getDevicePropertiesByDevice(devices);

  report(`Loading steam loss for ${devices.length} devices…`);
  const steamLossByDevID = await getSteamLossByDevice(devices, startMs, endMs);

  report(`Loading steam saving for ${devices.length} devices…`);
  const steamSavingByDevID = await getSteamSavingByDevice(devices, startMs, endMs);

  // Status ageing: how long each trap has been in its CURRENT live status, from a single bounded
  // (AGEING_LOOKBACK_DAYS) raw-S1 sweep. Feeds the Analysis "Status Ageing" column, the Live Status
  // sheet's two new columns, and the Summary "Leak > 3 / > 7 days" counts. Always "as of now".
  report(`Computing status ageing (last ${AGEING_LOOKBACK_DAYS}d) for ${devices.length} devices…`);
  const currentStatusByDevID = new Map(lastDPs.map((dp) => [dp.devID, classifyStatus(dp.value)]));
  const ageEndMs = generatedAt.getTime();
  const ageingByDevID = await computeStatusAgeingByDevice(
    devices,
    ageEndMs - AGEING_LOOKBACK_DAYS * 24 * 60 * 60 * 1000,
    ageEndMs,
    currentStatusByDevID,
  );

  report('Assembling per-unit reports…');
  const allAnalysisRows = buildDailyAnalysisRows(
    devices,
    lastDPs,
    timeSeriesStatsByDevID,
    correctiveActionCountByDevID,
    feedbackCountByDevID,
    propertiesByDevID,
    steamLossByDevID,
    steamSavingByDevID,
    durationHours,
    ageingByDevID,
  );
  const allLiveStatusRows = buildDailyLiveStatusRows(devices, lastDPs, { pt1ByDevID, pt2ByDevID }, propertiesByDevID, ageingByDevID);

  const unitNames = [...new Set(allAnalysisRows.map((r) => r.department))].sort((a, b) => a.localeCompare(b));

  /** Windowed steam loss + saving (MT) for a unit's devices — one batched call each. */
  const windowSteam = (unitDevices: Device[], win: DateRange) =>
    Promise.all([
      getSteamConsumptionTotal(unitDevices, STEAM_LOSS_SENSOR, toEpochMs(win.start), toEpochMs(win.end)),
      getSteamConsumptionTotal(unitDevices, STEAM_SAVING_SENSOR, toEpochMs(win.start), toEpochMs(win.end)),
    ]);

  const reports: DailyUnitReport[] = [];
  for (const unitName of unitNames) {
    const unitDevices = devices.filter((d) => (extractDepartmentFromTags(d.tags) ?? UNASSIGNED) === unitName);
    const unitDevIDs = unitDevices.map((d) => d.devID);
    const analysisRows = allAnalysisRows
      .filter((r) => r.department === unitName)
      .map((r, i) => ({ ...r, srNo: i + 1 }));
    const liveStatusRows = allLiveStatusRows
      .filter((r) => r.department === unitName)
      .map((r, i) => ({ ...r, srNo: i + 1 }));

    report(`Loading steam loss/saving for ${unitName}…`);
    const [wtdLoss, wtdSave] = await windowSteam(unitDevices, wtdRange);
    let mtdLoss = 0;
    let mtdSave = 0;
    let ytdLoss = 0;
    let ytdSave = 0;
    if (!opts?.fast) {
      [[mtdLoss, mtdSave], [ytdLoss, ytdSave]] = await Promise.all([
        windowSteam(unitDevices, mtdRange),
        windowSteam(unitDevices, ytdRange),
      ]);
    }

    const windowValues = (
      stats: Map<string, DeviceTimeSeriesStats>,
      caCount: Map<string, number>,
      lossMT: number,
      saveMT: number,
      winStartMs: number,
    ): SummaryWindowValues => ({
      trapHealthPct: unitHealthPct(unitDevices, stats),
      steamLossMT: lossMT,
      steamSavingMT: saveMT,
      statusChanges: unitStatusChanges(unitDevices, stats),
      correctiveActions: sumForDevices(unitDevIDs, caCount),
      feedback: countFeedbackInWindow(unitDevices, feedbackDatesByDevID, winStartMs, endMs),
    });
    const zeroWindow: SummaryWindowValues = {
      trapHealthPct: 0,
      steamLossMT: 0,
      steamSavingMT: 0,
      statusChanges: 0,
      correctiveActions: 0,
      feedback: 0,
    };
    const periods = {
      wtd: windowValues(wtdStats, caWtd, wtdLoss, wtdSave, toEpochMs(wtdRange.start)),
      mtd: opts?.fast ? zeroWindow : windowValues(mtdStats, caMtd, mtdLoss, mtdSave, toEpochMs(mtdRange.start)),
      ytd: opts?.fast ? zeroWindow : windowValues(ytdStats, caYtd, ytdLoss, ytdSave, toEpochMs(ytdRange.start)),
    };

    const workbook = new Workbook();
    workbook.creator = 'HMEL Steamtrap Reports';
    workbook.created = generatedAt;
    const logoImageId = workbook.addImage({ base64: HMEL_LOGO_DAILY_BASE64, extension: 'png' });

    // Leak-age breakdown: traps whose current live status is Leak and that have been leaking
    // longer than 3 / 7 days (the two collapsible Summary rows). The thresholds overlap by design.
    let leakOver3Days = 0;
    let leakOver7Days = 0;
    for (const d of unitDevices) {
      if (!isLeakStatus(currentStatusByDevID.get(d.devID) ?? classifyStatus(undefined))) continue;
      const days = ageingDays(ageingByDevID.get(d.devID));
      if (days === null) continue;
      if (days > 3) leakOver3Days += 1;
      if (days > 7) leakOver7Days += 1;
    }

    const summarySheet = workbook.addWorksheet('Summary');
    buildDailySummarySheet(
      summarySheet,
      unitName,
      derivePlantCategory(unitName),
      unitDevices,
      lastDPs,
      range,
      generatedAt,
      analysisRows.reduce((sum, r) => sum + r.steamLoss, 0),
      analysisRows.reduce((sum, r) => sum + r.steamSaving, 0),
      periods,
      logoImageId,
      leakOver3Days,
      leakOver7Days,
    );
    const analysisSheet = workbook.addWorksheet('Analysis');
    // Per-status "Change in X status" columns now also appear in the scheduled daily report
    // (client request 2026-11-13), matching the on-demand range report.
    buildDailyAnalysisSheet(analysisSheet, analysisRows, { includePerStatusChanges: true, periodLabel, sortByStatus: true });
    const liveStatusSheet = workbook.addWorksheet('Live Status');
    buildDailyLiveStatusSheet(liveStatusSheet, liveStatusRows);

    // Print setup (printing only), dynamic per sheet so the layouts can never cross over:
    //  - Summary: A4 portrait, whole sheet on exactly one page, no print header/footer at all.
    //  - Analysis & Live Status: A3 landscape, all columns on one page wide, repeating header row,
    //    report-name title, GENERATION date, and "Page X of Y" footer.
    // The footer shows the generation date (when the report was made), not the data-window date —
    // the reported day is already stated in the Summary's Period / "Status at" lines.
    const reportDate = formatReportDate(generatedAt);
    const title = `Steam Trap Daily Report–${unitName.trim()}`;
    applySummaryPrintLayout(summarySheet);
    applyPrintLayout(analysisSheet, { reportDate, title, repeatHeaderRow: periodLabel ? 2 : 1 });
    applyPrintLayout(liveStatusSheet, { reportDate, title, repeatHeaderRow: 1 });

    reports.push({
      unitName,
      reportName: dailyReportName(unitName, generatedAt),
      fileName: dailyReportFileName(unitName, generatedAt),
      workbook,
    });
  }
  return reports;
}
