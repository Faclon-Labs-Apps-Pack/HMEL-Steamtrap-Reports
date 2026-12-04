import express, { type Router } from 'express';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import {
  LOG_DIR,
  ARCHIVE_DIR,
  GENERATED_DIR,
  envKey,
  getDailyRecipientsForUnit,
  getWeeklyRecipientsForCategory,
  getDailyCcForUnit,
  dailyUnitKeysFromEnv,
  REPORT_LEAD_TIME_MINUTES,
} from '../config';
import {
  loadOverrides,
  parseOverrides,
  readOverridesText,
  serializeOverrides,
  writeOverridesText,
  isPaused,
  overrideRecipients,
  overrideCc,
  normalizeHHMM,
  normalizeHHMMSS,
  type Overrides,
} from '../scheduler/overrides';
import { effectiveDailySendTime, effectiveCycleTime, DEFAULT_CYCLE_TIME } from '../scheduler/effectiveSchedule';
import { generateRangeAnalysisWorkbooks } from '../reportGeneration/generateRangeAnalysisReport';
import { generateLeakAgeingWorkbooks } from '../reportGeneration/generateLeakAgeingReport';
import { LEAK_AGEING_THRESHOLD_DAYS } from '../services/leakAgeing';
import { saveWorkbook } from '../reportGeneration/saveWorkbook';
import { derivePlantCategory } from '../lib/plantCategory';
import { logReport } from '../scheduler/reportLog';
import { createAuthMiddleware, requireAdmin, recordPairing, getSession, AUTH_ENABLED } from './authMiddleware';
import { resolveActingUser } from './iosenseSubUser';
import { describeAccess, type KnownSection } from './access';
import { mintDownloadPath, verifyDownload, type DownloadKind } from './signedDownloads';
import { API_BASE } from '../config';

/**
 * The admin UI's REST API (report send-log, schedule/recipient management via the overrides file,
 * on-demand custom-range generation). Mounted by BOTH entry points:
 *   - src/adminServer.ts — the standalone test/admin server (no scheduler, never emails);
 *   - src/scheduler.ts via fileServer.ts — production, same process as the scheduler.
 * Everything here is additive: nothing mutates .env, OUTPUT_DIR, or the scheduler's cron jobs.
 */

// ---------------------------------------------------------------------------
// Report log
// ---------------------------------------------------------------------------

interface LogEntry {
  time: string;
  reportType: 'weekly' | 'daily' | 'generated';
  section: string;
  status: string;
  fileName?: string;
  recipients?: string[];
  error?: string;
  /** Send attempt this row is about — present on retrying rows, shown on the status pill. */
  attempt?: number;
  rangeStart?: string;
  rangeEnd?: string;
}

async function readReportLog(): Promise<LogEntry[]> {
  let raw: string;
  try {
    raw = await readFile(path.join(LOG_DIR, 'report-log.jsonl'), 'utf8');
  } catch {
    return [];
  }
  const entries: LogEntry[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      // A corrupt line must not hide the rest of the history.
    }
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Sections / schedules (derived from env + the log, merged with overrides)
// ---------------------------------------------------------------------------

const WEEKLY_CATEGORIES = ['Refinery', 'Petchem'];

/** Best-effort display name per env-key, learned from the send-log's real section names. */
async function displayNamesByKey(): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  for (const e of await readReportLog()) {
    if (e.section && !e.section.startsWith('(')) map.set(envKey(e.section), e.section);
  }
  return map;
}

interface ScheduleView {
  key: string;
  name: string;
  type: 'daily' | 'weekly';
  sendTime: string;
  /** True when the invocation (send) time comes from report-overrides.txt rather than .env. */
  sendTimeOverridden: boolean;
  /** Daily only: the data-day boundary, HH:MM:SS (window = yesterday@cycle -> today@cycle). */
  cycleTime?: string;
  /** True when the cycle time comes from report-overrides.txt (default is 00:00:00). */
  cycleTimeOverridden?: boolean;
  paused: boolean;
  recipients: string[];
  /** True when the recipient list comes from report-overrides.txt rather than .env. */
  recipientsOverridden: boolean;
  /** CC list (daily only; weekly reports have no CC). */
  cc: string[];
  /** True when the CC list comes from report-overrides.txt rather than .env. */
  ccOverridden: boolean;
  lastRun?: { time: string; status: string; fileName?: string; error?: string };
}

async function buildSchedules(ov: Overrides): Promise<ScheduleView[]> {
  const names = await displayNamesByKey();
  const log = await readReportLog();
  const lastRunFor = (key: string, type: 'daily' | 'weekly') => {
    for (let i = log.length - 1; i >= 0; i--) {
      const e = log[i];
      if (e.reportType === type && e.section && envKey(e.section) === key) {
        return { time: e.time, status: e.status, fileName: e.fileName, error: e.error };
      }
    }
    return undefined;
  };

  const schedules: ScheduleView[] = [];
  for (const key of dailyUnitKeysFromEnv()) {
    const name = names.get(key) ?? key;
    const ovRecipients = overrideRecipients(ov, key, 'daily');
    const ovCc = overrideCc(ov, key, 'daily');
    schedules.push({
      key,
      name,
      type: 'daily',
      sendTime: effectiveDailySendTime(key, ov) ?? '(not scheduled)',
      sendTimeOverridden: ov.sendTimes.has(`${key}_DAILY_TIME`),
      cycleTime: effectiveCycleTime(key, ov),
      cycleTimeOverridden: ov.cycleTimes.has(`${key}_DAILY_CYCLE`),
      paused: isPaused(ov, key),
      recipients: ovRecipients ?? getDailyRecipientsForUnit(name),
      recipientsOverridden: ovRecipients !== null,
      cc: ovCc ?? getDailyCcForUnit(name),
      ccOverridden: ovCc !== null,
      lastRun: lastRunFor(key, 'daily'),
    });
  }
  for (const category of WEEKLY_CATEGORIES) {
    const key = envKey(category);
    const day = process.env[`${key}_WEEKLY_DAY`]?.trim() || process.env.WEEKLY_REPORT_DAY?.trim();
    const time =
      ov.sendTimes.get(`${key}_WEEKLY_TIME`) ??
      (process.env[`${key}_WEEKLY_TIME`]?.trim() || process.env.WEEKLY_REPORT_TIME?.trim());
    const ovRecipients = overrideRecipients(ov, key, 'weekly');
    schedules.push({
      key,
      name: category,
      type: 'weekly',
      sendTime: day && time ? `day ${day} @ ${time}` : '(not scheduled)',
      sendTimeOverridden: ov.sendTimes.has(`${key}_WEEKLY_TIME`),
      paused: isPaused(ov, key),
      recipients: ovRecipients ?? getWeeklyRecipientsForCategory(category),
      recipientsOverridden: ovRecipients !== null,
      cc: [], // weekly reports intentionally have no CC
      ccOverridden: false,
      lastRun: lastRunFor(key, 'weekly'),
    });
  }
  return schedules;
}

// ---------------------------------------------------------------------------
// On-demand generation jobs (custom-range Analysis-only reports)
// ---------------------------------------------------------------------------

/**
 * Which on-demand report the Generate tab asked for. Both are platform-only: generated into
 * GENERATED_DIR, downloaded from the UI, never emailed and never seen by the scheduler.
 *   - `analysis`    — the full Analysis sheet over the range (every trap in the selection).
 *   - `leak-ageing` — only the traps in Leak for more than LEAK_AGEING_THRESHOLD_DAYS days in range.
 */
export type GenerateReportType = 'analysis' | 'leak-ageing';

const GENERATE_REPORT_TYPES: GenerateReportType[] = ['analysis', 'leak-ageing'];

/** The generator behind each report type (same signature, so the job body stays type-agnostic). */
const GENERATORS: Record<GenerateReportType, typeof generateRangeAnalysisWorkbooks> = {
  analysis: generateRangeAnalysisWorkbooks,
  'leak-ageing': generateLeakAgeingWorkbooks,
};

interface GenerateJob {
  id: string;
  status: 'running' | 'done' | 'failed';
  progressLabel: string;
  params: { unitKeys: string[]; start: string; end: string; reportType: GenerateReportType };
  files: { fileName: string; unitName: string }[];
  error?: string;
  createdAt: string;
  finishedAt?: string;
}

const jobs = new Map<string, GenerateJob>();
let runningJobId: string | null = null;

const MAX_RANGE_DAYS = 31;

function startGenerateJob(unitKeys: string[], start: Date, end: Date, reportType: GenerateReportType): GenerateJob {
  const job: GenerateJob = {
    id: randomUUID(),
    status: 'running',
    progressLabel: 'Starting…',
    params: { unitKeys, start: start.toISOString(), end: end.toISOString(), reportType },
    files: [],
    createdAt: new Date().toISOString(),
  };
  jobs.set(job.id, job);
  runningJobId = job.id;

  (async () => {
    try {
      const reports = await GENERATORS[reportType](
        { start, end },
        unitKeys.length > 0 ? { unitKeys } : undefined,
        (p) => {
          job.progressLabel = p.label;
        },
      );
      for (const r of reports) {
        job.progressLabel = `Saving ${r.fileName}…`;
        await saveWorkbook(r.workbook, GENERATED_DIR, r.fileName);
        job.files.push({ fileName: r.fileName, unitName: r.unitName });
        // Record every on-demand report in the shared send-log so it shows up in View Reports
        // (with a Download that points at GENERATED_DIR). Never emailed, so no recipients.
        await logReport({
          reportType: 'generated',
          section: r.unitName,
          status: 'generated',
          fileName: r.fileName,
          rangeStart: start.toISOString(),
          rangeEnd: end.toISOString(),
        });
      }
      job.status = 'done';
      job.progressLabel = `Done — ${job.files.length} file(s).`;
    } catch (err) {
      job.status = 'failed';
      job.error = err instanceof Error ? err.message : String(err);
      job.progressLabel = 'Failed.';
      await logReport({
        reportType: 'generated',
        section: unitKeys.length > 0 ? unitKeys.join(', ') : '(all units)',
        status: 'generation-failed',
        rangeStart: start.toISOString(),
        rangeEnd: end.toISOString(),
        error: job.error,
      });
    } finally {
      job.finishedAt = new Date().toISOString();
      if (runningJobId === job.id) runningJobId = null;
    }
  })();

  return job;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

/** All known sections with display name + plant category — feeds /sections, role scoping, and the auth middleware. */
async function listKnownSections(): Promise<KnownSection[]> {
  const names = await displayNamesByKey();
  return dailyUnitKeysFromEnv().map((key) => {
    const name = names.get(key) ?? key;
    return { key, name, category: derivePlantCategory(name) };
  });
}

/**
 * Serves one permanent report copy. Downloads are plain <a> links (no Authorization header
 * possible), so they are authorized by a short-lived HMAC signature minted into the JSON
 * responses (see signedDownloads.ts) — and those responses are themselves role-scoped, so a
 * scoped user can only ever hold signatures for their own sections' files.
 */
async function downloadFrom(kind: DownloadKind, dir: string, rawName: string, req: express.Request, res: express.Response): Promise<void> {
  const fileName = path.basename(rawName); // path-traversal guard
  if (AUTH_ENABLED && !verifyDownload(kind, fileName, req.query.exp, req.query.sig)) {
    res.status(403).json({ error: 'Download link expired — refresh the table and try again.' });
    return;
  }
  const filePath = path.join(dir, fileName);
  try {
    await stat(filePath);
  } catch {
    res.status(404).json({ error: 'File not found.' });
    return;
  }
  // Unlike /report/:fileName this does NOT delete after download — these are the permanent copies.
  res.download(filePath, fileName);
}

export function createAdminApiRouter(): Router {
  const router = express.Router();
  router.use(express.json({ limit: '1mb' }));

  router.get('/health', (_req, res) => {
    res.json({ ok: true, time: new Date().toISOString() });
  });

  // --- Pre-auth routes -------------------------------------------------------
  // SSO exchange runs THROUGH the backend so IOsense itself hands us the verified
  // token↔userId pairing (the browser token is opaque — we must never trust a client-claimed
  // userId; see authMiddleware.ts).
  router.post('/session/sso-exchange', async (req, res) => {
    const ssoToken = typeof req.body?.ssoToken === 'string' ? req.body.ssoToken.trim() : '';
    if (!ssoToken) {
      res.status(400).json({ error: 'ssoToken is required.' });
      return;
    }
    try {
      const upstream = await fetch(`${API_BASE}/retrieve-sso-token/${encodeURIComponent(ssoToken)}`, {
        headers: { organisation: 'https://iosense.io', 'ngsw-bypass': 'true', 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });
      const data = (await upstream.json().catch(() => null)) as
        | { success?: boolean; token?: string; organisation?: string; userId?: string; errors?: string[] }
        | null;
      if (!upstream.ok || !data?.success || !data.token || !data.userId) {
        res.status(401).json({ error: data?.errors?.join(', ') || 'SSO token exchange failed — get a fresh link from the IOsense portal.' });
        return;
      }
      // The exchange reports the PARENT account's userId even for sub-user sessions (IOsense
      // behavior, confirmed 2026-10-21) — resolve the ACTUAL person via getSubUsers, which the
      // session token can call and which returns `currentUser` (their login email).
      const acting = await resolveActingUser(data.token);
      let effectiveUserId = data.userId;
      if (acting) {
        if (acting.subUserId && !acting.isParent) {
          effectiveUserId = acting.subUserId;
        } else if (!acting.isParent && !acting.subUserId) {
          console.warn(`[sso-exchange] currentUser ${acting.email} not found in the sub-user directory — treating as main account.`);
        }
        console.log(`[sso-exchange] signed in: ${acting.email} (${acting.isParent ? 'parent/master' : acting.subUserId ? 'sub-user ' + acting.subUserId : 'unmatched'})`);
      } else {
        console.warn('[sso-exchange] getSubUsers unavailable — falling back to the exchange userId (parent).');
      }
      await recordPairing(data.token, effectiveUserId, data.organisation, acting?.email);
      res.json({ token: data.token, organisation: data.organisation, userId: data.userId });
    } catch (err) {
      res.status(503).json({ error: `IOsense unreachable during sign-in: ${err instanceof Error ? err.message : String(err)}` });
    }
  });

  // Downloads authenticate by signed URL (minted into role-scoped responses), not by header.
  router.get('/archive/:fileName', (req, res) => void downloadFrom('archive', ARCHIVE_DIR, req.params.fileName, req, res));
  router.get('/generated/:fileName', (req, res) => void downloadFrom('generated', GENERATED_DIR, req.params.fileName, req, res));

  // --- Everything below requires a valid IOsense session --------------------
  router.use(createAuthMiddleware(listKnownSections));

  router.get('/me', async (_req, res) => {
    const session = getSession(res);
    res.json({
      userId: session.userId,
      name: session.name,
      email: session.email,
      roleNames: session.roleNames,
      access: session.access,
      accessLabel: describeAccess(session.access, await listKnownSections()),
    });
  });

  // --- View Reports tab ---------------------------------------------------
  router.get('/report-log', async (req, res) => {
    try {
      let entries = await readReportLog();
      // Role scoping FIRST, before any user-supplied filter: scoped users only ever see (and
      // get counts for) their own sections' rows — user filters can narrow, never widen.
      const access = getSession(res).access;
      if (access.kind === 'scoped') {
        const allowed = new Set(access.sectionKeys);
        // WEEKLY reports are logged under the PLANT name ('Refinery'/'Petchem'), not a unit key —
        // show them only to users whose role covers that ENTIRE plant (e.g. "Refinery Read",
        // "All Read rights"); a single-unit user doesn't see the plant-wide weekly workbook.
        const sections = await listKnownSections();
        const fullPlants = new Set(
          [...new Set(sections.map((s) => s.category))].filter(
            (cat) => cat !== 'Unassigned' && sections.filter((s) => s.category === cat).every((s) => allowed.has(s.key)),
          ),
        );
        entries = entries.filter(
          (e) => e.section && (allowed.has(envKey(e.section)) || fullPlants.has(e.section)),
        );
      }
      const { type, excludeType, status, section, q, from, to } = req.query as Record<string, string | undefined>;
      if (type) entries = entries.filter((e) => e.reportType === type);
      // Lets the View Reports tab show only SCHEDULED sends (excludeType=generated) while the
      // Generate tab shows only on-demand ones (type=generated) — same log, two views.
      if (excludeType) entries = entries.filter((e) => e.reportType !== excludeType);
      if (status) entries = entries.filter((e) => e.status === status);
      if (section) entries = entries.filter((e) => e.section && envKey(e.section) === envKey(section));
      if (from) entries = entries.filter((e) => e.time >= new Date(from).toISOString());
      if (to) entries = entries.filter((e) => e.time <= new Date(to).toISOString());
      if (q) {
        const needle = q.toLowerCase();
        entries = entries.filter((e) =>
          [e.section, e.fileName, e.error, ...(e.recipients ?? [])].join(' ').toLowerCase().includes(needle),
        );
      }
      entries.sort((a, b) => b.time.localeCompare(a.time));
      const limit = Math.min(Number(req.query.limit ?? 300), 2000);
      const total = entries.length;
      // Real aggregate counts over the FULL filtered set (not just the returned page) — powers
      // the summary metrics row in the UI. Never fabricated: same rows the table paginates.
      const counts: Record<string, number> = {};
      for (const e of entries) counts[e.status] = (counts[e.status] ?? 0) + 1;
      entries = entries.slice(0, limit);

      // Flag which files still exist on disk (downloadable) — one readdir per dir, not N stats.
      // Emailed reports live in ARCHIVE_DIR; on-demand `generated` reports live in GENERATED_DIR.
      let archived = new Set<string>();
      let generated = new Set<string>();
      try {
        archived = new Set(await readdir(ARCHIVE_DIR));
      } catch {
        // no archive dir yet
      }
      try {
        generated = new Set(await readdir(GENERATED_DIR));
      } catch {
        // no generated dir yet
      }
      const isGenerated = (e: LogEntry) => e.reportType === 'generated' || e.status === 'generated';
      res.json({
        total,
        counts,
        entries: entries.map((e) => {
          const downloadable = !!e.fileName && (isGenerated(e) ? generated.has(e.fileName) : archived.has(e.fileName));
          return {
            ...e,
            downloadable,
            // Short-lived signed link — the only way a browser <a> can authorize a download.
            downloadUrl: downloadable && e.fileName ? mintDownloadPath(isGenerated(e) ? 'generated' : 'archive', e.fileName) : undefined,
          };
        }),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // --- Generate Report tab --------------------------------------------------
  router.get('/sections', async (_req, res) => {
    try {
      // `category` is the parent plant (Refinery / Petchem) — drives the cascading parent→child
      // section picker in the Generate modal. Scoped users only see their own sections.
      let sections = await listKnownSections();
      const access = getSession(res).access;
      if (access.kind === 'scoped') {
        const allowed = new Set(access.sectionKeys);
        sections = sections.filter((s) => allowed.has(s.key));
      }
      res.json({ sections });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/generate', requireAdmin, (req, res) => {
    const { unitKeys, start, end } = req.body ?? {};
    // Omitted reportType = the original Analysis report, so older clients keep working unchanged.
    const reportType: GenerateReportType = req.body?.reportType ?? 'analysis';
    if (!Array.isArray(unitKeys) || unitKeys.some((k) => typeof k !== 'string')) {
      res.status(400).json({ error: 'unitKeys must be an array of section keys (empty = all sections).' });
      return;
    }
    if (!GENERATE_REPORT_TYPES.includes(reportType)) {
      res.status(400).json({ error: `reportType must be one of: ${GENERATE_REPORT_TYPES.join(', ')}.` });
      return;
    }
    const startDate = new Date(start);
    const endDate = new Date(end);
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
      res.status(400).json({ error: 'start and end must be valid datetimes.' });
      return;
    }
    if (startDate >= endDate) {
      res.status(400).json({ error: 'start must be before end.' });
      return;
    }
    if (endDate.getTime() - startDate.getTime() > MAX_RANGE_DAYS * 24 * 60 * 60 * 1000) {
      res.status(400).json({ error: `Range too large — maximum ${MAX_RANGE_DAYS} days per report.` });
      return;
    }
    // A leak-ageing report asks "which traps leaked for more than N days inside this window" — a
    // window no longer than N days can never answer yes, so say that instead of producing an empty
    // report the user has to work out for themselves.
    if (
      reportType === 'leak-ageing' &&
      endDate.getTime() - startDate.getTime() <= LEAK_AGEING_THRESHOLD_DAYS * 24 * 60 * 60 * 1000
    ) {
      res.status(400).json({
        error:
          `A leak over ${LEAK_AGEING_THRESHOLD_DAYS} days cannot fit in the selected window — ` +
          `pick a range longer than ${LEAK_AGEING_THRESHOLD_DAYS} days.`,
      });
      return;
    }
    if (runningJobId && jobs.get(runningJobId)?.status === 'running') {
      res.status(409).json({ error: 'Another generation is already running — wait for it to finish.', jobId: runningJobId });
      return;
    }
    const job = startGenerateJob(unitKeys.map((k: string) => envKey(k)), startDate, endDate, reportType);
    res.status(202).json({ jobId: job.id });
  });

  router.get('/generate/:id', requireAdmin, (req, res) => {
    const job = jobs.get(String(req.params.id));
    if (!job) {
      res.status(404).json({ error: 'Unknown job (jobs do not survive a server restart — start a new one).' });
      return;
    }
    res.json(job);
  });

  // --- Schedule Report tab (admin-only, including overrides import/export) ---
  router.use(['/schedules', '/overrides'], requireAdmin);

  router.get('/schedules', async (_req, res) => {
    try {
      const ov = await loadOverrides();
      res.json({
        pauseAll: ov.pauseAll,
        overrideErrors: ov.errors,
        // How long before each send time generation starts — the UI states it in the schedule editor.
        leadTimeMinutes: REPORT_LEAD_TIME_MINUTES,
        schedules: await buildSchedules(ov),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  /** Applies a structured mutation to the overrides model and atomically rewrites the file. */
  async function mutateOverrides(mutate: (ov: Overrides) => void): Promise<Overrides> {
    const ov = await loadOverrides();
    mutate(ov);
    await writeOverridesText(serializeOverrides(ov));
    return ov;
  }

  router.post('/schedules/pause-all', async (_req, res) => {
    try {
      await mutateOverrides((ov) => {
        ov.pauseAll = true;
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/schedules/resume-all', async (_req, res) => {
    try {
      await mutateOverrides((ov) => {
        ov.pauseAll = false;
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/schedules/:key/pause', async (req, res) => {
    try {
      await mutateOverrides((ov) => ov.pausedKeys.add(envKey(req.params.key)));
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/schedules/:key/resume', async (req, res) => {
    try {
      await mutateOverrides((ov) => void ov.pausedKeys.delete(envKey(req.params.key)));
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.put('/schedules/:key/recipients', async (req, res) => {
    const { type, recipients } = req.body ?? {};
    if (type !== 'daily' && type !== 'weekly') {
      res.status(400).json({ error: 'type must be "daily" or "weekly".' });
      return;
    }
    if (recipients !== null && (!Array.isArray(recipients) || recipients.some((r) => typeof r !== 'string'))) {
      res.status(400).json({ error: 'recipients must be an array of email addresses, or null to revert to .env.' });
      return;
    }
    const overrideKey = `${envKey(req.params.key)}_${(type as string).toUpperCase()}_RECIPIENTS`;
    try {
      if (recipients === null) {
        await mutateOverrides((ov) => void ov.recipients.delete(overrideKey));
        res.json({ ok: true, reverted: true });
        return;
      }
      const emails = (recipients as string[]).map((s) => s.trim()).filter(Boolean);
      // Reuse the file parser as the single source of validation truth.
      const check = parseOverrides(`${overrideKey}: ${emails.join(', ')}`);
      if (check.errors.length > 0) {
        res.status(400).json({ error: check.errors[0].message });
        return;
      }
      await mutateOverrides((ov) => void ov.recipients.set(overrideKey, emails));
      res.json({ ok: true, recipients: emails });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Set/clear a section's CC list (daily). null reverts to .env (DAILY_REPORT_CC + <UNIT>_DAILY_CC);
  // an array (including []) sets an explicit override — [] means "no CC for this unit".
  router.put('/schedules/:key/cc', async (req, res) => {
    const { type, cc } = req.body ?? {};
    if (type !== 'daily' && type !== 'weekly') {
      res.status(400).json({ error: 'type must be "daily" or "weekly".' });
      return;
    }
    if (cc !== null && (!Array.isArray(cc) || cc.some((r) => typeof r !== 'string'))) {
      res.status(400).json({ error: 'cc must be an array of email addresses, or null to revert to .env.' });
      return;
    }
    const overrideKey = `${envKey(req.params.key)}_${(type as string).toUpperCase()}_CC`;
    try {
      if (cc === null) {
        await mutateOverrides((ov) => void ov.cc.delete(overrideKey));
        res.json({ ok: true, reverted: true });
        return;
      }
      const emails = (cc as string[]).map((s) => s.trim()).filter(Boolean);
      const check = parseOverrides(`${overrideKey}: ${emails.join(', ')}`);
      if (check.errors.length > 0) {
        res.status(400).json({ error: check.errors[0].message });
        return;
      }
      await mutateOverrides((ov) => void ov.cc.set(overrideKey, emails));
      res.json({ ok: true, cc: emails });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  /**
   * Set/clear a section's invocation (send) time and — daily only — its data-day cycle time.
   * Fields left out of the body are untouched; null reverts that field to its default (.env send
   * time / 00:00:00 cycle). Saved to the overrides file; the scheduler reconciles within a minute,
   * so an edited send time applies without a restart.
   */
  router.put('/schedules/:key/times', async (req, res) => {
    const { type, sendTime, cycleTime } = req.body ?? {};
    if (type !== 'daily' && type !== 'weekly') {
      res.status(400).json({ error: 'type must be "daily" or "weekly".' });
      return;
    }
    if (type === 'weekly' && cycleTime !== undefined) {
      res.status(400).json({ error: 'Weekly reports cover the full previous week — they have no cycle time.' });
      return;
    }
    const key = envKey(req.params.key);
    const sendKey = `${key}_${(type as string).toUpperCase()}_TIME`;
    const cycleKey = `${key}_DAILY_CYCLE`;

    const normalizedSend = typeof sendTime === 'string' ? normalizeHHMM(sendTime) : null;
    if (typeof sendTime === 'string' && !normalizedSend) {
      res.status(400).json({ error: `Invalid send time "${sendTime}" — expected 24-hour HH:MM, e.g. 09:00.` });
      return;
    }
    const normalizedCycle = typeof cycleTime === 'string' ? normalizeHHMMSS(cycleTime) : null;
    if (typeof cycleTime === 'string' && !normalizedCycle) {
      res.status(400).json({ error: `Invalid cycle time "${cycleTime}" — expected HH:MM:SS, e.g. 06:00:00.` });
      return;
    }
    if (sendTime !== undefined && sendTime !== null && typeof sendTime !== 'string') {
      res.status(400).json({ error: 'sendTime must be an "HH:MM" string, or null to revert to .env.' });
      return;
    }
    if (cycleTime !== undefined && cycleTime !== null && typeof cycleTime !== 'string') {
      res.status(400).json({ error: 'cycleTime must be an "HH:MM:SS" string, or null to revert to 00:00:00.' });
      return;
    }

    try {
      await mutateOverrides((ov) => {
        if (sendTime === null) ov.sendTimes.delete(sendKey);
        else if (normalizedSend) ov.sendTimes.set(sendKey, normalizedSend);
        if (cycleTime === null) ov.cycleTimes.delete(cycleKey);
        // A cycle explicitly set back to midnight IS the default — store nothing, like a revert.
        else if (normalizedCycle) {
          if (normalizedCycle === DEFAULT_CYCLE_TIME) ov.cycleTimes.delete(cycleKey);
          else ov.cycleTimes.set(cycleKey, normalizedCycle);
        }
      });
      res.json({ ok: true, sendTime: normalizedSend ?? undefined, cycleTime: normalizedCycle ?? undefined });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // --- Overrides file: Notepad round-trip (export / validate / import) ------
  router.get('/overrides', async (_req, res) => {
    try {
      const text = (await readOverridesText()) ?? serializeOverrides((await loadOverrides()));
      const parsed = parseOverrides(text);
      res.json({
        text,
        pauseAll: parsed.pauseAll,
        pausedKeys: [...parsed.pausedKeys],
        recipients: Object.fromEntries(parsed.recipients),
      cc: Object.fromEntries(parsed.cc),
        errors: parsed.errors,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/overrides/export', async (_req, res) => {
    const text = (await readOverridesText()) ?? serializeOverrides(await loadOverrides());
    res.set('Content-Type', 'text/plain; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="report-overrides.txt"');
    res.send(text);
  });

  /** Dry-run: parse the candidate text and report what it would do — nothing is written. */
  router.post('/overrides/validate', (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text : '';
    const parsed = parseOverrides(text);
    res.json({
      pauseAll: parsed.pauseAll,
      pausedKeys: [...parsed.pausedKeys],
      recipients: Object.fromEntries(parsed.recipients),
      cc: Object.fromEntries(parsed.cc),
      errors: parsed.errors,
    });
  });

  router.put('/overrides', async (req, res) => {
    const text = req.body?.text;
    if (typeof text !== 'string') {
      res.status(400).json({ error: 'Body must be { "text": "<file contents>" }.' });
      return;
    }
    const parsed = parseOverrides(text);
    try {
      await writeOverridesText(text);
      res.json({
        ok: true,
        pauseAll: parsed.pauseAll,
        pausedKeys: [...parsed.pausedKeys],
        recipients: Object.fromEntries(parsed.recipients),
      cc: Object.fromEntries(parsed.cc),
        // Errors don't block the save (the scheduler ignores bad lines anyway) but are returned
        // so the UI can warn — the user may prefer to fix and re-upload.
        errors: parsed.errors,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  return router;
}
