import type { Worksheet } from 'exceljs';
import { classifyStatus, type StatusColumn } from '../lib/statusClassification';
import type { DailyAnalysisRow } from '../lib/buildDailyReportRows';
import { ALL_BORDERS, BLUE_HEADER_FILL, HEADER_FONT, RED_FONT, fitColumnWidths, estimateHeaderHeight } from './xlsxStyles';

/**
 * Status columns for the Analysis sheet, with Mild/Heavy Flooding combined into "Flooding" and
 * Mild/Heavy Leak combined into "Leak" per explicit client request (2026-07-28). The remaining
 * statuses keep their own columns (unlike the weekly report's coarser grouping).
 */
const ANALYSIS_STATUS_GROUPS: { label: string; statuses: StatusColumn[] }[] = [
  { label: 'Normal', statuses: ['Normal'] },
  { label: 'Leak', statuses: ['Mild Leak', 'Heavy Leak'] },
  { label: 'Choking', statuses: ['Choking'] },
  { label: 'Valve Closed', statuses: ['Valve Closed'] },
  { label: 'No Status', statuses: ['No Status'] },
  { label: 'Offline', statuses: ['Offline'] },
];

/** The Current Status column shows the combined entity, not the Mild/Heavy variant. */
function displayStatus(status: StatusColumn): string {
  if (status === 'Mild Flooding' || status === 'Heavy Flooding') return 'Flooding';
  if (status === 'Mild Leak' || status === 'Heavy Leak') return 'Leak';
  return status;
}

/** Row sort order for the status sort (client request 2026-11-26): Leak first, then Valve Closed,
 *  Choking, No Status, Offline, Normal. Anything else (e.g. Flooding) sorts last. */
const STATUS_SORT_RANK: Record<string, number> = {
  Leak: 0,
  'Valve Closed': 1,
  Choking: 2,
  'No Status': 3,
  Offline: 4,
  Normal: 5,
};
function statusRank(status: StatusColumn): number {
  return STATUS_SORT_RANK[displayStatus(status)] ?? 99;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** Converts a share of the analysis window (a percentage) into hh:mm:ss of actual duration, per explicit client request — e.g. 50% of a 24h window -> "12:00:00". */
function formatStatusDuration(pct: number, durationHours: number): string {
  const totalSeconds = Math.round((pct / 100) * durationHours * 3600);
  const hh = Math.floor(totalSeconds / 3600);
  const mm = Math.floor((totalSeconds % 3600) / 60);
  const ss = totalSeconds % 60;
  return `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`;
}

/**
 * The per-status "Change in <status> status" columns shown ONLY in the on-demand Analysis report
 * (the admin UI's Generate Report tab) — each counts how many times a trap changed INTO that REAL
 * CONDITION over the selected range. Offline / No Status have no change columns because the
 * counter ignores telemetry gaps entirely (client decision 2026-11-04, after a unit-wide gateway
 * outage credited every CDU trap with 2 phantom changes); their DURATION columns remain. The
 * columns sum exactly to "Change in All Status". The scheduled Daily/Weekly reports never show
 * these columns.
 */
const CHANGE_STATUS_GROUPS = ANALYSIS_STATUS_GROUPS.filter((g) => g.label !== 'Offline' && g.label !== 'No Status');

function buildHeaders(includePerStatusChanges: boolean): string[] {
  return [
    'Sr No',
    'Unit',
    'Tag No',
    'Type of Steam',
    'Device ID',
    'Location',
    'Live Status (now)',
    'Duration (hrs)',
    ...ANALYSIS_STATUS_GROUPS.map((g) => g.label),
    ...(includePerStatusChanges ? CHANGE_STATUS_GROUPS.map((g) => `Change in ${g.label} status`) : []),
    // With the per-status breakdown present, the running total reads as "Change in All Status".
    includePerStatusChanges ? 'Change in All Status' : 'Change in Status',
    'Status Ageing',
    'Number of Feedbacks',
    'Leak Rate (Kg/hr)',
    'Cost of Steam (INR/MT)',
    'Saving (MT)',
    'Loss (MT)',
  ];
}

/** Parses a property string ("0.5", "2473", "N/A") to a number; non-numeric -> '' so the cell is blank, not text. */
function toNumber(value: string): number | string {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : '';
}

/**
 * Populates the Daily Report's "Analysis" sheet — one row per device. "Tag No" is the device's
 * friendly name (`devName`, e.g. "510-HPST-001"); "Device ID" is the raw STM_… id. Leak Rate and
 * Cost of Steam are real (device `properties`, confirmed live). Per-status values show TIME SPENT
 * in each status as hh:mm:ss (share of S1 readings × the analysis window), not percentages, per
 * explicit client request.
 */
export function buildDailyAnalysisSheet(
  sheet: Worksheet,
  rows: DailyAnalysisRow[],
  opts: { includePerStatusChanges?: boolean; periodLabel?: string; sortByStatus?: boolean } = {},
): void {
  const includePerStatusChanges = opts.includePerStatusChanges ?? false;
  const headers = buildHeaders(includePerStatusChanges);
  const LOCATION_COL = headers.indexOf('Location');
  // With a period label (on-demand range reports), row 1 states the data window and the header
  // moves to row 2 — so every reader sees exactly which dates the numbers cover.
  const headerRowIdx = opts.periodLabel ? 2 : 1;
  // Re-order the whole sheet by Live (current) Status in the client's ranking (Leak, Valve Closed,
  // Choking, No Status, Offline, Normal — see STATUS_SORT_RANK), then Tag No within a status (client
  // request 2026-11-26 — daily + weekly Analysis; the on-demand range report keeps its unit
  // grouping), and renumber Sr No to match the displayed order.
  const sorted = opts.sortByStatus
    ? [...rows]
        .sort((a, b) => {
          const ra = statusRank(classifyStatus(a.currentStatus));
          const rb = statusRank(classifyStatus(b.currentStatus));
          return ra - rb || a.devName.localeCompare(b.devName);
        })
        .map((row, i) => ({ ...row, srNo: i + 1 }))
    : rows;
  const rowValues = sorted.map((row) => {
    const status = classifyStatus(row.currentStatus);
    return [
      row.srNo,
      row.department,
      row.devName,
      row.steamType,
      row.devID,
      row.location,
      displayStatus(status),
      Number(row.durationHours.toFixed(1)),
      ...ANALYSIS_STATUS_GROUPS.map((g) =>
        formatStatusDuration(
          g.statuses.reduce((sum, s) => sum + row.statusPercentages[s], 0),
          row.durationHours,
        ),
      ),
      // Per-status "changed into X" counts (on-demand report only), keyed by the grouped label.
      ...(includePerStatusChanges
        ? CHANGE_STATUS_GROUPS.map((g) => row.changesIntoStatus?.[g.label] ?? 0)
        : []),
      row.statusChangeCount,
      row.statusAgeing,
      row.feedbackCount,
      toNumber(row.leakRate),
      toNumber(row.costOfSteam),
      Number((row.steamSaving || 0).toFixed(2)),
      Number((row.steamLoss || 0).toFixed(2)),
    ];
  });

  // Column widths come from the DATA, not the (often long) headings — headings wrap instead of
  // widening a column. Location is capped tighter and wraps. This keeps every column inside one
  // A3-landscape page width when printed and stays readable on screen.
  sheet.columns = fitColumnWidths(headers, rowValues, {
    min: 5,
    max: 30,
    maxByCol: { [LOCATION_COL]: 40 },
    dataDriven: true,
  });
  // Tag No and Device ID are unbroken IDs in a bold font — give them enough width to read in full
  // (the data-driven fit is too tight for 12-char IDs in bold, so they truncate).
  const widen = (name: string, min: number) => {
    const i = headers.indexOf(name);
    if (i >= 0) {
      const col = sheet.getColumn(i + 1);
      col.width = Math.max(col.width ?? 0, min);
    }
  };
  widen('Tag No', 20);
  widen('Device ID', 20);
  // Keep the header (and the period line, when present) visible while scrolling, per client request.
  sheet.views = [{ state: 'frozen', ySplit: headerRowIdx }];

  if (opts.periodLabel) {
    const periodRow = sheet.getRow(1);
    periodRow.getCell(1).value = opts.periodLabel;
    sheet.mergeCells(1, 1, 1, headers.length);
    periodRow.height = 20;
    const cell = periodRow.getCell(1);
    cell.font = { bold: true, size: 11 };
    cell.alignment = { vertical: 'middle', horizontal: 'left' };
    cell.border = ALL_BORDERS;
  }

  const headerRow = sheet.getRow(headerRowIdx);
  headerRow.values = headers;
  headerRow.height = estimateHeaderHeight(headers, sheet.columns as { width: number }[]);
  headerRow.eachCell((cell) => {
    cell.font = HEADER_FONT;
    cell.fill = BLUE_HEADER_FILL;
    cell.border = ALL_BORDERS;
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  });

  sorted.forEach((row, i) => {
    const status = classifyStatus(row.currentStatus);
    const excelRow = sheet.getRow(i + headerRowIdx + 1);
    excelRow.values = rowValues[i];
    // Wrap every cell so long text (Unit / Tag / Device ID / Location) wraps instead of widening the
    // column; row height auto-fits to the wrapped content when the file is opened.
    excelRow.eachCell((cell) => {
      cell.border = ALL_BORDERS;
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      if (status !== 'Normal') cell.font = RED_FONT;
    });
  });
}
