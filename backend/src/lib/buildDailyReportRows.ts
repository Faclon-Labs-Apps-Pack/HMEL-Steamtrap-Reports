import { extractDepartmentFromTags } from './departmentTag';
import { UNASSIGNED } from './plantCategory';
import { classifyStatus, STATUS_COLUMNS, type StatusColumn } from './statusClassification';
import type { Device, LastDataPoint } from '../types/device';
import type { DeviceTimeSeriesStats } from '../services/deviceTimeSeriesStats';
import type { SteamTrapProperties } from '../services/devicePropertiesApi';
import { formatAgeing, formatLastStatusChange, type StatusAgeing } from '../services/statusAgeing';

function emptyPercentages(): Record<StatusColumn, number> {
  return Object.fromEntries(STATUS_COLUMNS.map((col) => [col, 0])) as Record<StatusColumn, number>;
}

export interface DailyAnalysisRow {
  id: string;
  srNo: number;
  devID: string;
  /** The device's friendly name (its "Tag No" in the report, e.g. "510-HPST-001"). */
  devName: string;
  location: string;
  department: string;
  steamType: string;
  currentStatus: LastDataPoint['value'] | undefined;
  durationHours: number;
  /** How long the trap has been in its current live status, e.g. "5d 3h" / ">30d 0h" / "N/A". */
  statusAgeing: string;
  statusPercentages: Record<StatusColumn, number>;
  statusChangeCount: number;
  /** Per-(grouped)-status count of how many times the device changed INTO that status over the window — only the on-demand Analysis report renders these; undefined on the cached/scheduled path. */
  changesIntoStatus?: Record<string, number>;
  correctiveActionCount: number;
  feedbackCount: number;
  leakRate: string;
  costOfSteam: string;
  steamSaving: number;
  steamLoss: number;
  [key: string]: unknown;
}

export interface DailyLiveStatusRow {
  id: string;
  srNo: number;
  devID: string;
  /** The device's friendly name (its "Tag No" in the report). */
  devName: string;
  location: string;
  department: string;
  steamType: string;
  inletPressure: string;
  outletPressure: string;
  baseLineInletTemperature: string;
  baseLineOutletTemperature: string;
  liveInletTemperature: string;
  liveOutletTemperature: string;
  status: StatusColumn;
  /** How long the trap has been in its current live status, e.g. "5d 3h" / ">30d 0h" / "N/A". */
  statusAgeing: string;
  /** Timestamp the current status began, e.g. "26-Nov-26 16:00" ("≤ …" when older than lookback). */
  lastStatusChange: string;
  [key: string]: unknown;
}

function locationFor(device: Device, properties: SteamTrapProperties | undefined): string {
  return properties?.trapLocation || device.devName;
}

/** "Type Of Steam" metadata (HP/MP/LP/VHP…). Some devices store "." as a placeholder for "unset" — show N/A for those. */
function steamTypeFor(properties: SteamTrapProperties | undefined): string {
  const v = properties?.steamType?.trim();
  return v && v !== '.' ? v : 'N/A';
}

export function buildDailyAnalysisRows(
  devices: Device[],
  lastDPs: LastDataPoint[],
  timeSeriesStatsByDevID: Map<string, DeviceTimeSeriesStats>,
  correctiveActionCountByDevID: Map<string, number>,
  feedbackCountByDevID: Map<string, number>,
  propertiesByDevID: Map<string, SteamTrapProperties>,
  steamLossByDevID: Map<string, number>,
  steamSavingByDevID: Map<string, number>,
  durationHours: number,
  ageingByDevID: Map<string, StatusAgeing>,
): DailyAnalysisRow[] {
  const statusByDevID = new Map(lastDPs.map((dp) => [dp.devID, dp.value]));

  return devices.map((device, index) => {
    const properties = propertiesByDevID.get(device.devID);
    const stats = timeSeriesStatsByDevID.get(device.devID);

    // When a device has NO S1 readings in the window, the time-series percentages are all zero, so
    // every duration column would render 00:00:00 and the row wouldn't total the 24h window. The
    // report-day status is genuinely unknown (no data), so attribute the whole window to "No Status"
    // — an honest "no reading", not a fabricated active status. (The live/current status is shown
    // separately in the "Live Status (now)" column and the Live Status sheet.)
    let statusPercentages = stats?.statusPercentages ?? emptyPercentages();
    if (STATUS_COLUMNS.every((col) => statusPercentages[col] === 0)) {
      statusPercentages = { ...emptyPercentages(), 'No Status': 100 };
    }

    return {
      id: device.devID,
      srNo: index + 1,
      devID: device.devID,
      devName: device.devName,
      location: locationFor(device, properties),
      department: extractDepartmentFromTags(device.tags) ?? UNASSIGNED,
      steamType: steamTypeFor(properties),
      currentStatus: statusByDevID.get(device.devID),
      durationHours,
      statusAgeing: formatAgeing(ageingByDevID.get(device.devID)),
      statusPercentages,
      statusChangeCount: stats?.statusChangeCount ?? 0,
      changesIntoStatus: stats?.changesIntoStatus,
      correctiveActionCount: correctiveActionCountByDevID.get(device.devID) ?? 0,
      feedbackCount: feedbackCountByDevID.get(device.devID) ?? 0,
      leakRate: properties?.leakRate || 'N/A',
      costOfSteam: properties?.costOfSteam !== undefined ? String(properties.costOfSteam) : 'N/A',
      steamSaving: steamSavingByDevID.get(device.devID) ?? 0,
      steamLoss: steamLossByDevID.get(device.devID) ?? 0,
    };
  });
}

export function buildDailyLiveStatusRows(
  devices: Device[],
  lastDPs: LastDataPoint[],
  liveTemperatures: { pt1ByDevID: Map<string, number | string>; pt2ByDevID: Map<string, number | string> },
  propertiesByDevID: Map<string, SteamTrapProperties>,
  ageingByDevID: Map<string, StatusAgeing>,
): DailyLiveStatusRow[] {
  const statusByDevID = new Map(lastDPs.map((dp) => [dp.devID, dp.value]));

  return devices.map((device, index) => {
    const properties = propertiesByDevID.get(device.devID);
    const pt1 = liveTemperatures.pt1ByDevID.get(device.devID);
    const pt2 = liveTemperatures.pt2ByDevID.get(device.devID);
    const formatTemp = (value: number | string | undefined) =>
      value !== undefined ? `${typeof value === 'number' ? Number(value.toFixed(2)) : value} °C` : 'N/A';

    return {
      id: device.devID,
      srNo: index + 1,
      devID: device.devID,
      devName: device.devName,
      location: locationFor(device, properties),
      department: extractDepartmentFromTags(device.tags) ?? UNASSIGNED,
      steamType: steamTypeFor(properties),
      inletPressure: properties?.inletPressure || 'N/A',
      outletPressure: properties?.outletPressure || 'N/A',
      baseLineInletTemperature: properties?.baseLineInletTemperature || 'N/A',
      baseLineOutletTemperature: properties?.baseLineOutletTemperature || 'N/A',
      liveInletTemperature: formatTemp(pt1),
      liveOutletTemperature: formatTemp(pt2),
      status: classifyStatus(statusByDevID.get(device.devID)),
      statusAgeing: formatAgeing(ageingByDevID.get(device.devID)),
      lastStatusChange: formatLastStatusChange(ageingByDevID.get(device.devID)),
    };
  });
}
