import ExcelJS from 'exceljs';
const { Workbook } = ExcelJS;
import { findDevicesByType, getLastDataPoints } from '../services/iosenseApi';
import { getCorrectiveActions } from '../services/correctiveActionApi';
import { getFeedbackDatesByDevice } from '../services/feedbackApi';
import { getDevicePropertiesByDevice } from '../services/devicePropertiesApi';
import { getSteamLossByDevice } from '../services/steamConsumptionApi';
import { classifyStatus, analysisStatusGroup } from '../lib/statusClassification';
import { extractDepartmentFromTags } from '../lib/departmentTag';
import { UNASSIGNED } from '../lib/plantCategory';
import {
  computeLeakWindowMetricsByDevice,
  formatDaysHm,
  LEAK_AGEING_THRESHOLD_COUNT,
  MAX_ATTRIBUTABLE_GAP_MS,
  type LeakWindowMetrics,
} from '../services/leakAgeing';
import { computeStatusAgeingByDevice, formatAgeing, formatLastStatusChange, AGEING_LOOKBACK_DAYS } from '../services/statusAgeing';
import { toEpochMs, type DateRange } from '../lib/dateRange';
import type { Device } from '../types/device';
import { REPORT_TIMEZONE } from '../config';
import { buildLeakAgeingSheet, type LeakAgeingRow } from './buildLeakAgeingSheet';
import { applyPrintLayout, formatReportDate } from './printLayout';
import { filterDevicesByUnit, type DailyUnitReport } from './generateDailyReport';

const STEAM_TRAP_DEVICE_TYPE = 'steam trap';
const STATUS_SENSOR = 'S1';
const DAY_MS = 24 * 60 * 60 * 1000;

const pad2 = (n: number) => String(n).padStart(2, '0');
const stamp = (d: Date) => `${pad2(d.getDate())}-${pad2(d.getMonth() + 1)}-${pad2(d.getFullYear() % 100)}`;

const fmtIST = (d: Date) =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: REPORT_TIMEZONE,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
    .format(d)
    .replace(',', '');

/**
 * On-demand "Traps in Leak" report for an ARBITRARY time range — the admin UI's Generate Report tab,
 * report type "Traps in Leak". It lists ONLY the traps that ENTERED Leak more than
 * {@link LEAK_AGEING_THRESHOLD_COUNT} times INSIDE the selected period, most leak events first, with
 * the leak count, the leak duration, its continuity, the live status, and the steam/cost per trap.
 *
 * Section selection and the time range work exactly as the Analysis report's: selecting several
 * sections MERGES every department's traps into the one sheet (the Unit column tells them apart)
 * rather than producing a file per section.
 *
 * Platform-only by design: the UI downloads it, the scheduler never touches it and no email is ever
 * sent. Purely a read path — nothing is written to OUTPUT_DIR.
 */
export async function generateLeakAgeingWorkbooks(
  range: DateRange,
  opts?: { unitKeys?: string[] },
  onProgress?: (progress: { label: string }) => void,
): Promise<DailyUnitReport[]> {
  const report = (label: string) => onProgress?.({ label });
  const startMs = toEpochMs(range.start);
  const endMs = toEpochMs(range.end);
  const windowMs = endMs - startMs;
  const generatedAt = new Date();

  report('Loading devices…');
  const allDevices = await findDevicesByType(STEAM_TRAP_DEVICE_TYPE);
  const devices = filterDevicesByUnit(allDevices, opts);
  if (devices.length === 0) {
    throw new Error('No steam trap devices matched the selected section(s).');
  }

  // The whole report is a FILTER, so the expensive per-device calls (metadata, steam loss,
  // feedback, ageing) run only for the traps that actually qualify — the S1 sweep below is the one
  // call that must cover the whole selection.
  report(`Analyzing S1 leak events over the period for ${devices.length} devices…`);
  const leakByDevID = await computeLeakWindowMetricsByDevice(devices, startMs, endMs);

  const qualifying = devices
    .map((d) => ({ device: d, leak: leakByDevID.get(d.devID) }))
    .filter(
      (e): e is { device: Device; leak: LeakWindowMetrics } =>
        !!e.leak && e.leak.changesIntoLeak > LEAK_AGEING_THRESHOLD_COUNT,
    );
  const qualifyingDevices = qualifying.map((e) => e.device);
  const qualifyingDevIDs = qualifyingDevices.map((d) => d.devID);

  const unitNames = [...new Set(devices.map((d) => extractDepartmentFromTags(d.tags) ?? UNASSIGNED))].sort((a, b) =>
    a.localeCompare(b),
  );

  let rows: LeakAgeingRow[] = [];
  if (qualifyingDevices.length > 0) {
    report(`Loading current status for the ${qualifyingDevices.length} trap(s) over the threshold…`);
    const lastDPs = await getLastDataPoints(qualifyingDevices.map((d) => ({ devID: d.devID, sensor: STATUS_SENSOR })));
    const liveValueByDevID = new Map(lastDPs.map((dp) => [dp.devID, dp.value]));

    report('Loading corrective actions for the period…');
    const caRecords = await getCorrectiveActions(qualifyingDevIDs, { startMs, endMs });
    const caCountByDevID = new Map<string, number>();
    for (const r of caRecords) {
      const t = new Date(r.dateAndTime).getTime();
      if (t >= startMs && t <= endMs) caCountByDevID.set(r.devId, (caCountByDevID.get(r.devId) ?? 0) + 1);
    }

    report('Loading feedback…');
    const feedbackDatesByDevID = await getFeedbackDatesByDevice(qualifyingDevices);

    report('Loading device properties…');
    const propertiesByDevID = await getDevicePropertiesByDevice(qualifyingDevices);

    report('Loading steam loss for the period…');
    const steamLossByDevID = await getSteamLossByDevice(qualifyingDevices, startMs, endMs);

    report(`Computing status ageing (last ${AGEING_LOOKBACK_DAYS}d)…`);
    const liveStatusByDevID = new Map(qualifyingDevices.map((d) => [d.devID, classifyStatus(liveValueByDevID.get(d.devID))]));
    const ageEndMs = generatedAt.getTime();
    const ageingByDevID = await computeStatusAgeingByDevice(
      qualifyingDevices,
      ageEndMs - AGEING_LOOKBACK_DAYS * DAY_MS,
      ageEndMs,
      liveStatusByDevID,
    );

    report('Assembling the workbook…');
    rows = qualifying
      // Worst first: most leak events first (the report's criterion), then the longest total leak.
      .sort(
        (a, b) =>
          b.leak.changesIntoLeak - a.leak.changesIntoLeak ||
          b.leak.leakMs - a.leak.leakMs ||
          a.device.devName.localeCompare(b.device.devName),
      )
      .map(({ device, leak }, i) => {
        const props = propertiesByDevID.get(device.devID);
        const steamLossMT = steamLossByDevID.get(device.devID) ?? 0;
        const cost = props?.costOfSteam !== undefined ? parseFloat(String(props.costOfSteam)) : NaN;
        const steamTypeRaw = props?.steamType?.trim();
        // The share denominator is the time the readings could account for, not the raw window —
        // a trap with a telemetry hole must not read as "40% leak" when 60% of the window is simply
        // unknown. Falls back to the window length when nothing was attributable.
        const base = leak.attributedMs > 0 ? leak.attributedMs : windowMs;
        return {
          srNo: i + 1,
          unitName: extractDepartmentFromTags(device.tags) ?? UNASSIGNED,
          devName: device.devName,
          devID: device.devID,
          steamType: steamTypeRaw && steamTypeRaw !== '.' ? steamTypeRaw : 'N/A',
          location: props?.trapLocation || device.devName,
          liveStatus: analysisStatusGroup(classifyStatus(liveValueByDevID.get(device.devID))),
          leakMs: leak.leakMs,
          leakDays: leak.leakDays,
          leakSharePct: (leak.leakMs / base) * 100,
          longestLeakRunMs: leak.longestLeakRunMs,
          firstLeakAt: leak.firstLeakAt,
          lastLeakAt: leak.lastLeakAt,
          changesIntoLeak: leak.changesIntoLeak,
          statusAgeing: formatAgeing(ageingByDevID.get(device.devID)),
          lastStatusChange: formatLastStatusChange(ageingByDevID.get(device.devID)),
          leakRate: props?.leakRate || 'N/A',
          costOfSteam: props?.costOfSteam !== undefined ? String(props.costOfSteam) : 'N/A',
          steamLossMT,
          steamLossINR: Number.isFinite(cost) ? steamLossMT * cost : undefined,
          correctiveActionCount: caCountByDevID.get(device.devID) ?? 0,
          feedbackCount: (feedbackDatesByDevID.get(device.devID) ?? []).length,
        } satisfies LeakAgeingRow;
      });
  } else {
    report('No trap passed the leak threshold — writing an empty report…');
  }

  const mergedLabel = unitNames.length <= 3 ? unitNames.map((n) => n.trim()).join(' + ') : `${unitNames.length} Sections`;
  const titleLabel =
    `Steam Trap Traps-in-Leak Report — traps that entered Leak more than ${LEAK_AGEING_THRESHOLD_COUNT} times` +
    ` · ${mergedLabel}`;
  const periodLabel =
    `Report data period: ${fmtIST(range.start)} to ${fmtIST(range.end)} (IST)` +
    ` · Period length: ${formatDaysHm(windowMs)}`;
  const ruleLabel =
    `Included: traps that ENTERED Leak more than ${LEAK_AGEING_THRESHOLD_COUNT} times inside this period ` +
    `(the "Times Entered Leak" column) — counted as transitions from a non-leak condition into Leak, so a trap ` +
    `that simply stayed in Leak the whole period scores 0. The leak duration columns are informative: "Leak Time ` +
    `in Period" is measured from S1 readings, each crediting the span up to the next reading, capped at ` +
    `${MAX_ATTRIBUTABLE_GAP_MS / (60 * 60 * 1000)}h so a telemetry gap cannot be counted as leak time, and "Leak ` +
    `Share" is measured against the time the readings could account for, not the raw period, so a gap lowers ` +
    `neither. Traps listed: ${rows.length} of ${devices.length} screened` +
    `${unitNames.length > 1 ? ` across ${unitNames.length} sections` : ''}. ` +
    `Status Ageing and Live Status are as of generation time (${fmtIST(generatedAt)} IST).`;

  const workbook = new Workbook();
  workbook.creator = 'HMEL Steamtrap Reports';
  workbook.created = generatedAt;
  const sheet = workbook.addWorksheet('Leak Ageing');
  buildLeakAgeingSheet(sheet, rows, { titleLabel, periodLabel, ruleLabel });
  const title = `Steam Trap Traps-in-Leak Report (over ${LEAK_AGEING_THRESHOLD_COUNT} times)–${mergedLabel}`;
  applyPrintLayout(sheet, { reportDate: formatReportDate(generatedAt), title, repeatHeaderRow: 4 });

  const reportName = `${title}-${stamp(range.start)}-to-${stamp(range.end)}`;
  return [
    {
      unitName: unitNames.length <= 3 ? mergedLabel : unitNames.join(', '),
      reportName,
      fileName: `${reportName.replace(/[\\/:*?"<>|]/g, '-')}.xlsx`,
      workbook,
    },
  ];
}
