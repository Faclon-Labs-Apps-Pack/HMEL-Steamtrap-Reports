import type { Worksheet } from 'exceljs';
import { ALL_BORDERS, BLUE_HEADER_FILL, BOLD_FONT, HEADER_FONT, RED_FONT, fitColumnWidths, estimateHeaderHeight } from './xlsxStyles';
import { formatDaysHm, formatHms } from '../services/leakAgeing';

/** One listed trap — a trap that entered Leak more than the threshold number of times in the period. */
export interface LeakAgeingRow {
  srNo: number;
  unitName: string;
  devName: string;
  devID: string;
  steamType: string;
  location: string;
  /** Status as of NOW (live), so a reader can tell an ongoing leak from one already dealt with. */
  liveStatus: string;
  leakMs: number;
  leakDays: number;
  /** Leak time as a share of the time the S1 readings could account for. */
  leakSharePct: number;
  longestLeakRunMs: number;
  firstLeakAt: Date | null;
  lastLeakAt: Date | null;
  changesIntoLeak: number;
  /** How long the trap has been in its CURRENT live status ("5d 3h 20m" / ">30d …" / "N/A"). */
  statusAgeing: string;
  lastStatusChange: string;
  leakRate: string;
  costOfSteam: string;
  steamLossMT: number;
  /** Steam loss × the device's own cost-of-steam metadata; undefined when that is not numeric. */
  steamLossINR: number | undefined;
  correctiveActionCount: number;
  feedbackCount: number;
}

const HEADERS = [
  'Sr No',
  'Unit',
  'Tag No',
  'Device ID',
  'Type of Steam',
  'Location',
  'Live Status (now)',
  'Leak Time in Period (hh:mm:ss)',
  'Leak Time in Period',
  'Leak Days in Period',
  'Leak Share of Period (%)',
  'Longest Continuous Leak (hh:mm:ss)',
  'First Leak in Period',
  'Last Leak in Period',
  'Times Entered Leak',
  'Status Ageing (live)',
  'Last Status Change',
  'Leak Rate (Kg/hr)',
  'Cost of Steam (INR/MT)',
  'Steam Loss (MT)',
  'Steam Loss (INR)',
  'Number of Corrective Actions',
  'Number of Feedbacks',
];

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad2 = (n: number) => String(n).padStart(2, '0');

/** "26-Nov-26 16:00" — the stamp style the Live Status sheet already uses. */
function formatStamp(d: Date | null): string {
  if (!d) return 'N/A';
  return `${pad2(d.getDate())}-${MONTH_ABBR[d.getMonth()]}-${pad2(d.getFullYear() % 100)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** Parses a property string ("0.5", "2473", "N/A") to a number; non-numeric -> '' so the cell is blank, not text. */
function toNumber(value: string): number | string {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : '';
}

export interface LeakAgeingSheetMeta {
  /** "Report data period: … to … (IST)". */
  periodLabel: string;
  /** The inclusion rule, spelled out so no reader has to guess what "3 days" measured. */
  ruleLabel: string;
  /** Title line (report name + threshold). */
  titleLabel: string;
}

/**
 * Populates the on-demand "Leak Ageing" sheet: ONE row per trap that was in Leak for longer than
 * the threshold inside the selected period, worst first. Rows from several selected sections are
 * merged into this single sheet (the Unit column tells them apart), exactly like the on-demand
 * Analysis report.
 *
 * The sheet states its own window and inclusion rule in rows 1-3 — these reports get forwarded on
 * their own, so the file must explain what it contains without the UI next to it.
 */
export function buildLeakAgeingSheet(sheet: Worksheet, rows: LeakAgeingRow[], meta: LeakAgeingSheetMeta): void {
  const HEADER_ROW = 4;

  const rowValues = rows.map((r) => [
    r.srNo,
    r.unitName,
    r.devName,
    r.devID,
    r.steamType,
    r.location,
    r.liveStatus,
    formatHms(r.leakMs),
    formatDaysHm(r.leakMs),
    Number(r.leakDays.toFixed(2)),
    Number(r.leakSharePct.toFixed(1)),
    formatHms(r.longestLeakRunMs),
    formatStamp(r.firstLeakAt),
    formatStamp(r.lastLeakAt),
    r.changesIntoLeak,
    r.statusAgeing,
    r.lastStatusChange,
    toNumber(r.leakRate),
    toNumber(r.costOfSteam),
    Number(r.steamLossMT.toFixed(2)),
    r.steamLossINR !== undefined ? Number(r.steamLossINR.toFixed(0)) : '',
    r.correctiveActionCount,
    r.feedbackCount,
  ]);

  sheet.columns = fitColumnWidths(HEADERS, rowValues, {
    min: 6,
    max: 28,
    maxByCol: { [HEADERS.indexOf('Location')]: 40 },
    dataDriven: true,
  });
  const widen = (name: string, min: number) => {
    const i = HEADERS.indexOf(name);
    if (i >= 0) {
      const col = sheet.getColumn(i + 1);
      col.width = Math.max(col.width ?? 0, min);
    }
  };
  widen('Tag No', 20);
  widen('Device ID', 20);
  widen('Leak Time in Period', 14);
  widen('First Leak in Period', 17);
  widen('Last Leak in Period', 17);
  widen('Status Ageing (live)', 16);
  widen('Last Status Change', 18);

  // Rows 1-3: what this file is, which window it covers, and the exact inclusion rule.
  const banner = (rowIdx: number, text: string, bold: boolean, size: number) => {
    const row = sheet.getRow(rowIdx);
    row.getCell(1).value = text;
    sheet.mergeCells(rowIdx, 1, rowIdx, HEADERS.length);
    row.height = size >= 13 ? 24 : 20;
    const cell = row.getCell(1);
    cell.font = { bold, size };
    cell.alignment = { vertical: 'middle', horizontal: 'left' };
    cell.border = ALL_BORDERS;
  };
  banner(1, meta.titleLabel, true, 13);
  banner(2, meta.periodLabel, true, 11);
  banner(3, meta.ruleLabel, false, 10);

  const headerRow = sheet.getRow(HEADER_ROW);
  headerRow.values = HEADERS;
  headerRow.height = estimateHeaderHeight(HEADERS, sheet.columns as { width: number }[]);
  headerRow.eachCell((cell) => {
    cell.font = HEADER_FONT;
    cell.fill = BLUE_HEADER_FILL;
    cell.border = ALL_BORDERS;
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  });
  sheet.views = [{ state: 'frozen', ySplit: HEADER_ROW }];

  if (rows.length === 0) {
    // An empty result is a real, useful answer ("nothing leaked that long") — say so in the sheet
    // instead of shipping a bare header the reader has to interpret.
    const row = sheet.getRow(HEADER_ROW + 1);
    row.getCell(1).value = 'No trap entered Leak more than the required number of times during the selected period.';
    sheet.mergeCells(HEADER_ROW + 1, 1, HEADER_ROW + 1, HEADERS.length);
    const cell = row.getCell(1);
    cell.font = BOLD_FONT;
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
    cell.border = ALL_BORDERS;
    row.height = 22;
    return;
  }

  const liveStatusCol = HEADERS.indexOf('Live Status (now)') + 1;
  rows.forEach((r, i) => {
    const excelRow = sheet.getRow(HEADER_ROW + 1 + i);
    excelRow.values = rowValues[i];
    // includeEmpty: a blank cell (non-numeric Leak Rate / Cost of Steam) must still get its border,
    // or the grid breaks up mid-table.
    excelRow.eachCell({ includeEmpty: true }, (cell) => {
      cell.border = ALL_BORDERS;
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    });
    // Red marks a leak that is STILL live now; a trap that has since recovered stays black, so the
    // "act on this today" rows stand out from the historical ones.
    if (r.liveStatus === 'Leak') excelRow.getCell(liveStatusCol).font = RED_FONT;
  });

  // Totals row — the fleet-level cost of these leaks, which is what the list is read for.
  const totalRowIdx = HEADER_ROW + 1 + rows.length;
  const totalRow = sheet.getRow(totalRowIdx);
  const totals: (string | number)[] = new Array(HEADERS.length).fill('');
  totals[0] = 'Total';
  totals[1] = `${rows.length} trap${rows.length === 1 ? '' : 's'}`;
  const sum = (f: (r: LeakAgeingRow) => number) => rows.reduce((s, r) => s + f(r), 0);
  totals[HEADERS.indexOf('Leak Time in Period (hh:mm:ss)')] = formatHms(sum((r) => r.leakMs));
  totals[HEADERS.indexOf('Leak Time in Period')] = formatDaysHm(sum((r) => r.leakMs));
  totals[HEADERS.indexOf('Leak Days in Period')] = Number(sum((r) => r.leakDays).toFixed(2));
  totals[HEADERS.indexOf('Times Entered Leak')] = sum((r) => r.changesIntoLeak);
  totals[HEADERS.indexOf('Steam Loss (MT)')] = Number(sum((r) => r.steamLossMT).toFixed(2));
  const inrRows = rows.filter((r) => r.steamLossINR !== undefined);
  totals[HEADERS.indexOf('Steam Loss (INR)')] =
    inrRows.length > 0 ? Number(inrRows.reduce((s, r) => s + (r.steamLossINR ?? 0), 0).toFixed(0)) : '';
  totals[HEADERS.indexOf('Number of Corrective Actions')] = sum((r) => r.correctiveActionCount);
  totals[HEADERS.indexOf('Number of Feedbacks')] = sum((r) => r.feedbackCount);
  totalRow.values = totals;
  totalRow.eachCell({ includeEmpty: true }, (cell) => {
    cell.font = BOLD_FONT;
    cell.fill = BLUE_HEADER_FILL;
    cell.border = ALL_BORDERS;
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  });
}
