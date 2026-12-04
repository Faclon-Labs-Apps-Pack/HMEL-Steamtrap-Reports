# IOsense APIs used by the Steam-Trap Reports

This documents every IOsense API the report generator calls, what each is for, and which part of
the report it feeds. All calls are made from the backend (`backend/src/services/*`).

## Hosts & auth
| Host | Base | Used for |
|---|---|---|
| **Connector** | `https://connector.iosense.io/api` | devices, live data, time-series, device metadata |
| **App server** | `https://appserver.iosense.io/api` | trap-replacement app: steam consumption, corrective actions, feedback |

**Auth headers (every request):**
- `Authorization: Bearer <IOSENSE_PAT>` — Personal Access Token (from `.env`; must be a single clean `Bearer …`, no quotes)
- `organisation: <IOSENSE_ORG_ID>`
- `Content-Type: application/json`, `ngsw-bypass: true`

**Sensors referenced:** `S1` = trap status · `PT1` = inlet temperature · `PT2` = outlet temperature · `D11` = steam-loss value · `D12` = steam-saving value.

---

## 1. Find Devices
- **Endpoint:** `PUT /account/devices/{skip}/{limit}` (Connector)
- **Code:** `findDevicesByType()` — `iosenseApi.ts`
- **Body:** `{ search: { devTypeName: ["steam trap"] }, filter: [], order, sort }` (paginated)
- **Returns:** every steam-trap device (`devID`, `devName`, `tags`, …)
- **Used for:** the device roster for **all** reports; the `department:` tag on each device is the unit/plant grouping.

## 2. Get Last Data Points
- **Endpoint:** `PUT /account/deviceData/getLastDPsofDevicesAndSensorProcessed` (Connector)
- **Code:** `getLastDataPoints()` — `iosenseApi.ts`
- **Body:** list of `{ devID, sensor }`
- **Returns:** the **latest / current** value per (device, sensor)
- **Used for:** **current trap status** (S1) → Summary status counts + Live Status sheet; **live inlet/outlet temperatures** (PT1/PT2) → Live Status sheet. This is the "live" data (as of generation time), not windowed.

## 3. Get Auto-DownSampled Data (time-series)
- **Endpoint:** `PUT /account/widget/getAutoDownSampledData` (Connector)
- **Code:** `getBulkDeviceTimeSeries()` → `getTimeSeriesStatsByDevice()` — `iosenseApi.ts` / `deviceTimeSeriesStats.ts`
- **Body:** `{ devConfig: [{ devID, sensor, sTime, eTime, downscale }] }`
- **Returns:** downsampled S1 time-series over the window
- **Used for:** **status history analysis** → Analysis sheet (time-spent-in-each-status hh:mm:ss), status-change count, and trap-health % (WTD/MTD/YTD).
- ⚠️ **Rate-limited:** IOsense caps this at **100 devices / 30-second** rolling window. We self-throttle to **80** (batches of 20, concurrency 2) so we never trip it. 30s request timeout + retry per batch.

## 4. Device Metadata
- **Endpoint:** `GET /account/ai-sdk/metaData/device/{devID}` (Connector)
- **Code:** `getDeviceMetadata()` → `getDevicePropertiesByDevice()` — `iosenseApi.ts` / `devicePropertiesApi.ts`
- **Returns:** per-device property list (`propertyName` / `propertyValue`)
- **Used for (report columns):** **Type of Steam** (`Type Of Steam` → HP/MP/LP/VHP), **Location** (`Trap Location`), **Inlet/Outlet Pressure**, **Inlet/Outlet Baseline Temperature**, **Leak Rate** (`Steam Leak`), **Cost of Steam** (`costOfSteam`).
- One call per device (concurrency-limited, 10 in flight — no bulk metadata endpoint).

## 5. Steam Consumption (loss / saving)
- **Endpoint:** `PUT /account/trapReplacement/steamConsumptionCustom` (App server)
- **Code:** `getSteamConsumptionTotal()` / `getSteamLossByDevice()` / `getSteamSavingByDevice()` — `steamConsumptionApi.ts`
- **Body:** `{ devices: [{ devID, sensorId }], startTime, endTime, timezone: "Asia/Kolkata" }` — sensorId `D11` for loss, `D12` for saving
- **Returns:** `{ steamConsumption: { <devID>: <kg> }, steamConsumptionTotal: <kg>, … }` — **KG** (we ÷1000 → **MT**)
  - ⚠️ Read **`steamConsumptionTotal`** (the aggregate). The `steamConsumption` field is an object keyed by devID; reading it as a plain number made every value 0 (fixed 2026-09-03).
- **Used for:** **Steam Loss (MT)** and **Steam Savings (MT)** per device (Analysis) and totals (Summary), plus **Loss/Savings (INR)** = MT × cost-of-steam, and the Weekly Performance Indicators.

## 6. Corrective Actions
- **Endpoint:** `PUT /account/trapReplacement/filter/{skip}/{limit}` (App server)
- **Code:** `getCorrectiveActions()` — `correctiveActionApi.ts`
- **Body:** device/eventType/time filter (paginated)
- **Returns:** corrective-action records (with timestamps per device)
- **Used for:** **Number of Corrective Actions** per device/window → Daily Analysis + Weekly Corrective Action table (WTD/MTD/YTD).

## 7. Feedback
- **Endpoint:** `PUT /account/trapReplacement/filter/1/200` (App server)
- **Code:** `getFeedbackDatesByDevice()` / `getFeedbackCountsByDevice()` — `feedbackApi.ts`
- **Returns:** feedback records per device
- **Used for:** **Number of Feedbacks** per device/window → Daily Analysis sheet.

---

## Report section → API map (quick reference)
| Report piece | API(s) |
|---|---|
| Device list / units | 1 Find Devices |
| Current status, live temps | 2 Last Data Points |
| Status-time analysis, trap health, status changes | 3 Auto-DownSampled |
| Type of Steam, Location, pressures, baseline temps, leak rate, cost | 4 Device Metadata |
| Steam Loss / Savings (MT & INR) | 5 Steam Consumption |
| Corrective Actions | 6 Trap Replacement Filter |
| Feedbacks | 7 Trap Replacement Filter |
| **Leak Ageing report** (on-demand "Leak over 3 days") | 3 Auto-DownSampled (leak time per trap over the window — the only call made for the WHOLE selection), then 1/2/4/5/6/7 for the qualifying traps only |

## Windows (what period each report covers)
- **Daily** report = the **previous full calendar day** (00:00→23:59:59 IST). Live status/temps are current (generation time).
- **On-demand** reports (Generate Report tab) = whatever range the user picks, max 31 days; the **Leak over 3 days** report additionally requires a range longer than 3 days. Live status / status ageing are current (generation time). No new IOsense endpoints — it reuses APIs 1–7 above.
- **Weekly** report = the **last completed week** (Mon→Sun), plus WTD/MTD/YTD columns in Performance Indicators.
- **WTD** = trailing 7 days · **MTD** = since the 1st of the month · **YTD / Till Date** = cumulative since a **fixed 1-Sep-2026** (`MONITORING_START` in `dateRange.ts`) — data only exists from that date, so this replaced the Apr-Mar financial year.
- All times render in **IST** (`REPORT_TIMEZONE`, default `Asia/Kolkata`).

## Sub-user roles & session auth (added 2026-10-19)

| API | Method | Host | Used by | Notes |
|---|---|---|---|---|
| `retrieve-sso-token/<ssoToken>` | GET | connector.iosense.io/api | `backend/src/api/adminApi.ts` (`POST /api/session/sso-exchange`) | SSO exchange moved server-side so the backend witnesses the verified token↔userId pairing (persisted in `logs/session-pairings.json` keyed by sha256(token)). Frontend `auth.ts` now calls our backend, not connector. |
| `account/subuser/fetchRole/<page>/<pageSize>` | PUT | **appserver.iosense.io/api** | `backend/src/api/iosenseSubUser.ts` | Body `{"search":{}}`; NO userID anywhere — the service resolves the actor from the END USER's token (never the PAT). Paginate on `totalCount`. Validates the session + yields all roles with `subUsers[]` in one call. Cached 5 min per token hash. (Host/shape from a portal cURL capture 2026-10-19 — datads.iosense.io was wrong.) |
| `account/subuser/child/<roleId>/<page>/<pageSize>` | PUT | appserver.iosense.io/api | `backend/src/api/iosenseSubUser.ts` | Sub-user name/email/active-status per role; paginate on `totalCount`. Non-fatal if it fails (identity display only). |

Role → access mapping lives in `backend/src/api/access.ts` (unit tests: `src/tests/accessResolver.test.ts`): unit-level scoping from roleName ("HGU Read", "Petchem PPU - HDPE", "FCC PPU Edit" → Edit = Read), plant-level for "Refinery/Petchem Read", "All Read rights" → everything; a user in NO role's subUsers = main account = full admin access.

## Send report email (error contract documented 2026-11-18)

| API | Method | Host | Used by |
|---|---|---|---|
| `account/sendEmail` | PUT | connector.iosense.io/api | `backend/src/email/sendReportEmail.ts` (reports) · `backend/src/services/alerting.ts` (ops alerts) |

Body: `{ to[], cc[], subject, template: "reports reportMail", attachments: [{ url, method: "GET", fileName }], additionalInfo: { reportTitle, reportGenerationTime, message } }`.

**Attachments are PULL-based** — IOsense's servers issue their own `GET` against each attachment `url`, so that URL must be publicly reachable at send time. Our file server deletes each report once it has been served (one-shot), which is also how we confirm delivery.

Responses — the endpoint used to return `success: true` unconditionally; since 2026-11-17 it reports failures, and we classify them (`SendEmailError.kind`) because they need opposite handling:

| Response | kind | What we do |
|---|---|---|
| `{"success": true}` | — | logged `sent` |
| `{"success": false, "errors": ["Not sending email due to no quota"]}` | `quota` | **No retry** — fleet-wide and not fixable from our side. Report stays queued, admins (`ALERT_RECIPIENTS`) alerted immediately; resend after the reset with `resendDailyOnce` / `resendWeeklyOnce`. |
| `{"success": false, "errors": ["Error: Error in getting attachment data"]}` | `attachment` | IOsense couldn't fetch our URL — **sent again after `ATTACHMENT_RETRY_INTERVAL_MINUTES`, up to `ATTACHMENT_MAX_ATTEMPTS` sends in total** (default: 2 = the original plus one retry 5 min later; the file is restored from the archive before each retry). `ATTACHMENT_RETRY_WINDOW_MINUTES` (60) is a time backstop for when the cap is raised. Logged `retrying`; admins alerted only once the attempts are spent, with the reports, the reason and the attempt count. |
| anything else / non-2xx | `unknown` | logged `failed`, admins alerted. |

Classification and retry policy: `backend/src/scheduler/sendFailures.ts` (tests: `src/tests/sendFailures.test.ts`).

## Ad-hoc raw sensor export (added 2026-11-25)

| API | Method | Host | Used by |
|---|---|---|---|
| `account/deviceData/getData/{devID}/{sensor}/{sTime}/{eTime}` | GET | connector.iosense.io/api | one-off RSSI export script (not in backend) |

Returns **raw** (not downsampled) points for one device+sensor; `sTime`/`eTime` in epoch **ms**. Response `data` is nested `[[{time, value}, …]]`, newest first, `value` as a string. Used for the `RSSI` (Network Strength) export 21-Nov → 25-Nov-2026: 825 devices at 8 concurrent requests, no rate-limit errors. `STEAM_GLOBAL_AGG_HEML` is a virtual aggregate device (RSSI always `-1`), so it is excluded from device exports.
