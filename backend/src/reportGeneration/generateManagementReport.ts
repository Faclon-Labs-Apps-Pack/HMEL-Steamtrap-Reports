import ExcelJS from 'exceljs';
const { Workbook } = ExcelJS;
type Workbook = InstanceType<typeof Workbook>;
import { findDevicesByType, getLastDataPoints } from '../services/iosenseApi';
import { getCorrectiveActions } from '../services/correctiveActionApi';
import { getTimeSeriesStatsByDevice, type DeviceTimeSeriesStats } from '../services/deviceTimeSeriesStats';
import { aggregateStatsFromStore, ensureDaysIngested } from '../services/dailyStatsStore';
import { isStatsCacheEnabled } from '../config';
import { getSteamConsumptionTotal, getSteamLossByDevice, getSteamSavingByDevice } from '../services/steamConsumptionApi';
import { getDevicePropertiesByDevice } from '../services/devicePropertiesApi';
import { getFeedbackDatesByDevice } from '../services/feedbackApi';
import { extractDepartmentFromTags } from '../lib/departmentTag';
import { derivePlantCategory, normalizeUnit, CATEGORY_UNIT_ROSTER, UNASSIGNED } from '../lib/plantCategory';
import { classifyStatus, isFloodingStatus, LEAK_STATUSES } from '../lib/statusClassification';
import { buildDailyAnalysisRows } from '../lib/buildDailyReportRows';
import { computeStatusAgeingByDevice, AGEING_LOOKBACK_DAYS } from '../services/statusAgeing';
import {
  getLastWeekRange,
  getMonthToDateRange,
  getTillDateRange,
  normalizeDateRange,
  toEpochMs,
  MONITORING_START,
  type DateRange,
} from '../lib/dateRange';
import { weeklyReportName, weeklyReportFileName } from '../lib/reportNaming';
import { HMEL_LOGO_WEEKLY_BASE64 } from './hmelLogo';
import {
  buildWeeklyStatusSheet,
  WEEKLY_STATUS_GROUPS,
  type WeeklyKpiWindow,
  type WeeklyPerfWindows,
  type WeeklyUnitStatusRow,
  type WeeklyUnitLeakRow,
} from './buildWeeklyStatusSheet';
import { buildDailyAnalysisSheet } from './buildDailyAnalysisSheet';
import { applyWeeklyPrintLayout, applyPrintLayout, formatReportDate } from './printLayout';
import type { Device, LastDataPoint } from '../types/device';

const STEAM_TRAP_DEVICE_TYPE = 'steam trap';
const STATUS_SENSOR = 'S1';
const STEAM_LOSS_SENSOR = 'D11';
const STEAM_SAVING_SENSOR = 'D12';

export interface ManagementReportProgress {
  label: string;
}

export interface WeeklyCategoryReport {
  categoryName: string;
  /** e.g. 'Steam Trap Weekly Report–Refinery-26/07/26' — also the email subject. */
  reportName: string;
  fileName: string;
  workbook: Workbook;
}

const unitOf = (d: Device) => extractDepartmentFromTags(d.tags) ?? UNASSIGNED;

/** Overall Trap Health of a device set over a window: average share of S1 readings classified Normal (a device with no readings counts as 0%). */
function healthPct(devices: Device[], stats: Map<string, DeviceTimeSeriesStats>): number {
  if (devices.length === 0) return 0;
  return devices.reduce((s, d) => s + (stats.get(d.devID)?.statusPercentages.Normal ?? 0), 0) / devices.length;
}

/** Grouped, instantaneous status counts (WEEKLY_STATUS_GROUPS labels) for one unit's devices. */
function groupedStatusCounts(devices: Device[], statusByDevID: Map<string, number | string>): WeeklyUnitStatusRow['counts'] {
  const counts = Object.fromEntries(WEEKLY_STATUS_GROUPS.map((g) => [g.label, 0])) as Record<string, number>;
  for (const d of devices) {
    const status = classifyStatus(statusByDevID.get(d.devID));
    const group = WEEKLY_STATUS_GROUPS.find((g) => g.statuses.includes(status));
    if (group) counts[group.label] += 1;
  }
  return counts;
}

function withinWindow(iso: string, startMs: number, endMs: number): boolean {
  const t = new Date(iso).getTime();
  return t >= startMs && t <= endMs;
}

/**
 * The units to list as rows for a category: the full canonical roster (in order, so units with
 * no devices still appear as blank rows), followed by any live units not in the roster. Live
 * devices are attached to a roster unit by normalized name (so "PE-SWING-LINE-1" fills the
 * "PE Swing Line-1" row).
 */
function categoryUnitRows(categoryName: string, catDevices: Device[]): { displayName: string; devices: Device[] }[] {
  const byNorm = new Map<string, Device[]>();
  for (const d of catDevices) {
    const k = normalizeUnit(unitOf(d));
    const bucket = byNorm.get(k);
    if (bucket) bucket.push(d);
    else byNorm.set(k, [d]);
  }

  const rows: { displayName: string; devices: Device[] }[] = [];
  const used = new Set<string>();
  for (const canonical of CATEGORY_UNIT_ROSTER[categoryName] ?? []) {
    const k = normalizeUnit(canonical);
    rows.push({ displayName: canonical, devices: byNorm.get(k) ?? [] });
    used.add(k);
  }
  for (const [k, devs] of byNorm) {
    if (!used.has(k)) rows.push({ displayName: unitOf(devs[0]), devices: devs });
  }
  return rows;
}

/**
 * Builds the weekly Management Report — ONE WORKBOOK PER PLANT CATEGORY (Refinery / Petchem /
 * …), each a single "Steam Trap Status-<Category>" sheet listing that category's units as rows,
 * matching the client reference ("Steam Trap Weekly Report-Refinery 26-07-2026.xlsx").
 *
 * Windows all end at the reported week's end (range.end): WTD = the reported Mon-Sun week,
 * MTD = that month up to range.end, YTD = the financial year (from Apr 1) up to range.end.
 */
export async function generateManagementReportWorkbooks(
  onProgress?: (progress: ManagementReportProgress) => void,
  opts?: { categories?: string[] },
): Promise<WeeklyCategoryReport[]> {
  const report = (label: string) => onProgress?.({ label });

  report('Loading devices…');
  const devices = await findDevicesByType(STEAM_TRAP_DEVICE_TYPE);

  const range = normalizeDateRange(getLastWeekRange());
  const generatedAt = new Date();
  const endMs = toEpochMs(range.end);
  const wtdRange = range;
  const mtdRange = getMonthToDateRange(range.end);
  const ytdRange = getTillDateRange(range.end);

  report(`Loading current status for ${devices.length} devices…`);
  const lastDPs: LastDataPoint[] = await getLastDataPoints(devices.map((d) => ({ devID: d.devID, sensor: STATUS_SENSOR })));
  const statusByDevID = new Map(lastDPs.map((dp) => [dp.devID, dp.value]));

  report('Loading corrective actions (YTD)…');
  const ytdRecords = await getCorrectiveActions(devices.map((d) => d.devID), { startMs: toEpochMs(ytdRange.start), endMs });

  // S1 status stats per window. CACHE path (default): sum the daily-stats store (one light fetch per
  // new day) instead of live-sweeping these long ranges against the flaky bulk endpoint. LIVE path
  // (STATS_CACHE_ENABLED=false): the original per-window sweeps — the revert fallback. The weekly's
  // windows are already whole-calendar-day ranges, so the day-bucket sums line up directly.
  let wtdStats: Map<string, DeviceTimeSeriesStats>;
  let mtdStats: Map<string, DeviceTimeSeriesStats>;
  let ytdStats: Map<string, DeviceTimeSeriesStats>;
  if (isStatsCacheEnabled()) {
    report('Updating daily-stats cache…');
    await ensureDaysIngested(devices, MONITORING_START, range.end, report);
    const devIDs = devices.map((d) => d.devID);
    wtdStats = aggregateStatsFromStore(wtdRange.start, wtdRange.end, devIDs);
    mtdStats = aggregateStatsFromStore(mtdRange.start, mtdRange.end, devIDs);
    ytdStats = aggregateStatsFromStore(ytdRange.start, ytdRange.end, devIDs);
  } else {
    report('Analyzing S1 history (WTD)…');
    wtdStats = await getTimeSeriesStatsByDevice(devices, toEpochMs(wtdRange.start), endMs);
    report('Analyzing S1 history (MTD)…');
    mtdStats = await getTimeSeriesStatsByDevice(devices, toEpochMs(mtdRange.start), endMs);
    report('Analyzing S1 history (YTD)…');
    ytdStats = await getTimeSeriesStatsByDevice(devices, toEpochMs(ytdRange.start), endMs);
  }

  // One report per client-defined plant category (Refinery, Petchem) — always both, even if a
  // category has no devices this week. Devices that don't classify into either (untagged in
  // IOsense, or an unknown unit) are surfaced as a warning, not shipped as an "Unassigned" report.
  const categoryNames = Object.keys(CATEGORY_UNIT_ROSTER).filter((c) => !opts?.categories || opts.categories.includes(c));
  const unclassified = devices.filter((d) => !Object.keys(CATEGORY_UNIT_ROSTER).includes(derivePlantCategory(unitOf(d))));
  if (unclassified.length > 0) {
    console.warn(
      `[weekly] ${unclassified.length} device(s) are not in ${categoryNames.join('/')} (missing/unknown department tag) — excluded from all reports. ` +
        `Example devIDs: ${unclassified.slice(0, 5).map((d) => d.devID).join(', ')}`,
    );
  }

  const windowSteam = (devs: Device[], win: DateRange) =>
    Promise.all([
      getSteamConsumptionTotal(devs, STEAM_LOSS_SENSOR, toEpochMs(win.start), toEpochMs(win.end)),
      getSteamConsumptionTotal(devs, STEAM_SAVING_SENSOR, toEpochMs(win.start), toEpochMs(win.end)),
    ]);

  // Status ageing = the trap's ACTUAL time in the status it held at the END of the reported week
  // (Sunday) — the real duration, NOT capped at the week (client request 2026-11-26: show the
  // actual ageing, e.g. "12d 4h", not ">6d"). Looks back up to AGEING_LOOKBACK_DAYS before the week
  // end to find the true last transition. Drives the Leaking Traps table + Analysis "Status Ageing".
  // Status ageing for the Analysis "Status Ageing" column = ACTUAL live duration (as of now, 30-day
  // lookback), same as the daily report — the client wants the real duration, not a week-capped
  // ">7d" (2026-11-27). The leak summary counts use the week's leak SHARE, not this ageing.
  report(`Computing status ageing (live, actual duration) for ${devices.length} devices…`);
  const nowStatusByDevID = new Map(lastDPs.map((dp) => [dp.devID, classifyStatus(dp.value)]));
  const ageEndMs = generatedAt.getTime();
  const ageingByDevID = await computeStatusAgeingByDevice(
    devices,
    ageEndMs - AGEING_LOOKBACK_DAYS * 24 * 60 * 60 * 1000,
    ageEndMs,
    nowStatusByDevID,
  );

  // Per-device inputs for the weekly Analysis sheet — same columns as the Daily Analysis sheet but
  // windowed to the week (durationHoursWeek). Fetched only for devices in the categories being
  // generated. Status durations come from wtdStats (the week's S1 share per status).
  const analysisDevices = devices.filter((d) => categoryNames.includes(derivePlantCategory(unitOf(d))));
  const wtdStartMs = toEpochMs(wtdRange.start);
  const durationHoursWeek = (endMs - wtdStartMs) / 3_600_000;
  report(`Loading device properties for ${analysisDevices.length} devices…`);
  const propertiesByDevID = await getDevicePropertiesByDevice(analysisDevices);
  report('Loading steam loss/saving (week) per device…');
  const steamLossByDevID = await getSteamLossByDevice(analysisDevices, wtdStartMs, endMs);
  const steamSavingByDevID = await getSteamSavingByDevice(analysisDevices, wtdStartMs, endMs);
  report('Loading feedback…');
  const feedbackDatesByDevID = await getFeedbackDatesByDevice(analysisDevices);
  const feedbackCountByDevID = new Map([...feedbackDatesByDevID].map(([id, ds]) => [id, ds.length]));
  const caCountByDevID = new Map<string, number>();
  for (const r of ytdRecords) {
    if (withinWindow(r.dateAndTime, wtdStartMs, endMs)) caCountByDevID.set(r.devId, (caCountByDevID.get(r.devId) ?? 0) + 1);
  }

  // IST period line for the Analysis sheet (process TZ is IST via setTimezone).
  const fmtPeriod = (d: Date) =>
    d.toLocaleString('en-GB', { day: '2-digit', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  const analysisPeriodLabel = `Report data period: ${fmtPeriod(range.start)} to ${fmtPeriod(range.end)} (IST)`;

  const reports: WeeklyCategoryReport[] = [];
  for (const categoryName of categoryNames) {
    const catDevices = devices.filter((d) => derivePlantCategory(unitOf(d)) === categoryName);
    const unitRows = categoryUnitRows(categoryName, catDevices);

    report(`Loading WTD/MTD/YTD steam loss/saving for ${categoryName}…`);
    const [[wLoss, wSave], [mLoss, mSave], [yLoss, ySave]] = await Promise.all([
      windowSteam(catDevices, wtdRange),
      windowSteam(catDevices, mtdRange),
      windowSteam(catDevices, ytdRange),
    ]);
    const kpi = (health: number, lossMT: number, saveMT: number): WeeklyKpiWindow => ({
      trapHealthPct: health,
      steamLossMT: lossMT,
      steamSavingMT: saveMT,
    });
    const perf: WeeklyPerfWindows = {
      wtd: kpi(healthPct(catDevices, wtdStats), wLoss, wSave),
      mtd: kpi(healthPct(catDevices, mtdStats), mLoss, mSave),
      ytd: kpi(healthPct(catDevices, ytdStats), yLoss, ySave),
    };

    const statusRows: WeeklyUnitStatusRow[] = unitRows.map(({ displayName, devices: unitDevices }) => ({
      unitName: displayName,
      counts: groupedStatusCounts(unitDevices, statusByDevID),
      // Flooding traps are DROPPED ENTIRELY — excluded from the Total so it reconciles with the
      // per-status counts (which already skip flooding).
      total: unitDevices.filter((d) => !isFloodingStatus(classifyStatus(statusByDevID.get(d.devID)))).length,
    }));

    // Leaking trap summary (per unit, client spec 2026-11-27) — both measured over the reported
    // Mon–Sun week from each trap's LEAK time in the week (leak share × week length), so a trap that
    // leaked most of the week still counts even if it flipped out of Leak right at the Sunday cutoff:
    //  - ageingOver3 ("Status Ageing more than 3 days"): traps whose total leak time in the week > 3d.
    //  - inLeak ("Traps in leak for Current week"): traps in leak at ANY time during the week.
    const leakDaysInWeek = (devID: string): number => {
      const st = wtdStats.get(devID);
      if (!st) return 0;
      const leakPct = LEAK_STATUSES.reduce((s, col) => s + (st.statusPercentages[col] ?? 0), 0);
      return (leakPct / 100) * (durationHoursWeek / 24);
    };
    const leakRows: WeeklyUnitLeakRow[] = unitRows.map(({ displayName, devices: unitDevices }) => {
      let ageingOver3 = 0;
      let inLeak = 0;
      for (const d of unitDevices) {
        const leakDays = leakDaysInWeek(d.devID);
        if (leakDays > 3) ageingOver3 += 1;
        if (leakDays > 0) inLeak += 1;
      }
      return { unitName: displayName, ageingOver3, inLeak };
    });

    const workbook = new Workbook();
    workbook.creator = 'HMEL Steamtrap Reports';
    workbook.created = generatedAt;
    const logoImageId = workbook.addImage({ base64: HMEL_LOGO_WEEKLY_BASE64, extension: 'png' });

    const statusSheet = workbook.addWorksheet(`Steam Trap Status-${categoryName}`.slice(0, 31));
    buildWeeklyStatusSheet(
      statusSheet,
      categoryName,
      range,
      generatedAt,
      perf,
      statusRows,
      leakRows,
      logoImageId,
    );
    // Print setup (printing only): A2 portrait, the ENTIRE report scaled onto one single page (all
    // columns on one page across, all rows on one page down), with no print header/footer/page number.
    applyWeeklyPrintLayout(statusSheet);

    // Analysis sheet — the Daily Analysis layout, windowed to the week (durations are the week's S1
    // share × the week length; Status Ageing is the live as-of-now value). All of the category's
    // devices, sorted A→Z by live status (same as the daily sheet).
    const analysisRows = buildDailyAnalysisRows(
      catDevices,
      lastDPs,
      wtdStats,
      caCountByDevID,
      feedbackCountByDevID,
      propertiesByDevID,
      steamLossByDevID,
      steamSavingByDevID,
      durationHoursWeek,
      ageingByDevID,
    );
    const analysisSheet = workbook.addWorksheet('Analysis');
    buildDailyAnalysisSheet(analysisSheet, analysisRows, {
      includePerStatusChanges: true,
      periodLabel: analysisPeriodLabel,
      sortByStatus: true,
    });
    applyPrintLayout(analysisSheet, {
      reportDate: formatReportDate(generatedAt),
      title: weeklyReportName(categoryName, generatedAt),
      repeatHeaderRow: 2,
    });

    reports.push({
      categoryName,
      reportName: weeklyReportName(categoryName, generatedAt),
      fileName: weeklyReportFileName(categoryName, generatedAt),
      workbook,
    });
  }

  return reports;
}
