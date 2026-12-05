import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, readdirSync, existsSync, rmSync, openSync, closeSync, renameSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { Command } from 'commander';
import { dataDir, twitterBookmarksCachePath } from './paths.js';
import { readJsonLines } from './fs.js';
import { configureHttpSafety, isAccountAccessFailure, isHttpSafetyStop, serverCooldownUntil } from './http-safety.js';
import { syncBookmarksGraphQL, syncBookmarkFolders, syncThreads, syncGaps } from './graphql-bookmarks.js';
import { fetchBookmarkMediaBatch, type MediaFetchEntry } from './bookmark-media.js';
import { exportReadableBookmarkArchive } from './bookmark-folder-export.js';
import { buildIndex } from './bookmarks-db.js';
import { exportTweetConversationMarkdown } from './tweet-conversation-export.js';
import type { BookmarkRecord, ThreadTweetSnapshot } from './types.js';
import { linkedSources } from './linked-resources.js';
import { linkedResourceHtml } from './linked-resource-render.js';
import { selectThreadBackfill, threadCoverageLabel, threadCoverageReport } from './thread-coverage.js';

type Stage = 'threads' | 'gaps' | 'media' | 'folders';
type Pending = Record<Stage, string[]>;
interface AuditEntry {
  ts: string;
  operation?: string;
  category?: string;
  status?: number;
  ok?: boolean;
  errorName?: string;
  url?: { origin?: string };
  responseHeaders?: Record<string, string>;
}
const backlogStages: Stage[] = ['gaps', 'media', 'folders', 'threads'];
interface SyncState {
  pending?: Pending;
  timelineCursor?: string;
  pendingConversations?: string[];
  nextBacklogStage?: Stage;
  folderResumeAfterId?: string;
  lastOvernightStartedAt?: string;
}

export function backlogCounts(pending: Partial<Pending>) {
  return { uniqueBookmarks: new Set(Object.values(pending).flat()).size,
    stages: Object.fromEntries(backlogStages.map((stage) => [stage, pending[stage]?.length ?? 0])) };
}

interface ArchiveSyncServices {
  timeline: typeof syncBookmarksGraphQL;
  threads: typeof syncThreads;
  gaps: typeof syncGaps;
  media: typeof fetchBookmarkMediaBatch;
  folders: typeof syncBookmarkFolders;
  conversation: typeof exportTweetConversationMarkdown;
}

export function recentFolderBookmarks(records: BookmarkRecord[], name: string, orderedIds: string[], limit = 10): BookmarkRecord[] {
  const byId = new Map(records.map((record) => [record.id, record]));
  // X reuses per-page sortIndex values; only the walked page order is global.
  return orderedIds.flatMap((id) => {
    const record = byId.get(id);
    return record?.folderNames?.some((value) => value.toLowerCase() === name.toLowerCase()) ? [record] : [];
  }).slice(0, limit);
}

export function selectEnrichmentBatch(ids: string[], priorityIds: Set<string>, limit = 10): string[] {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Batch size must be a positive integer.');
  const unique = [...new Set(ids)];
  if (!priorityIds.size) return unique.slice(0, limit);
  const priority = unique.filter((id) => priorityIds.has(id));
  const other = unique.filter((id) => !priorityIds.has(id));
  const priorityCount = Math.min(priority.length, limit - Math.min(other.length, Math.floor(limit * 0.4)));
  const selectedPriority = priority.slice(0, priorityCount);
  const selectedOther = other.slice(0, limit - priorityCount);
  const selected: string[] = [];
  // Interleave selected IDs while preserving each group's queue order.
  while (selectedPriority.length || selectedOther.length) {
    for (const preferPriority of [true, false, true, false, true]) {
      const next = preferPriority ? selectedPriority.shift() ?? selectedOther.shift() : selectedOther.shift() ?? selectedPriority.shift();
      if (next !== undefined) selected.push(next);
    }
  }
  return selected;
}

function readPriorityFolders(directory: string): string[] {
  const preferences = jsonFile<unknown>(path.join(directory, 'archive-sync-preferences.json'), {});
  if (!preferences || typeof preferences !== 'object' || Array.isArray(preferences)) {
    throw new Error('archive-sync-preferences.json must contain an object.');
  }
  const folders = (preferences as { priorityFolders?: unknown }).priorityFolders;
  if (folders === undefined) return [];
  if (!Array.isArray(folders) || folders.some((name) => typeof name !== 'string' || !name.trim())) {
    throw new Error('archive-sync-preferences.json priorityFolders must be an array of nonempty folder names.');
  }
  return [...new Map((folders as string[]).map((name) => [name.trim().toLowerCase(), name.trim()])).values()];
}

function priorityRecordIds(records: BookmarkRecord[], folders: string[]): Set<string> {
  const names = new Set(folders.map((name) => name.toLowerCase()));
  return new Set(records.filter((record) => record.folderNames?.some((name) => names.has(name.toLowerCase()))).map((record) => record.id));
}

function jsonFile<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback;
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

function saveJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}

function auditEntries(directory: string): AuditEntry[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter((name) => /^http-audit-.*\.jsonl$/.test(name)).flatMap((name) =>
    readFileSync(path.join(directory, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)),
  );
}

export function availableRequestBudget(entries: AuditEntry[], now: number, runLimit: number, hourlyLimit: number): number {
  const recent = entries.filter((entry) => {
    const age = now - Date.parse(entry.ts);
    return age >= 0 && age < 3_600_000;
  });
  for (const entry of entries.filter((entry) => Date.parse(entry.ts) <= now)) {
    const resumeAt = serverCooldownUntil(entry.status, new Headers(entry.responseHeaders), Date.parse(entry.ts));
    if (resumeAt != null && resumeAt > now) throw new Error(`Server requested a cooldown until ${new Date(resumeAt).toISOString()}.`);
  }
  return Math.max(0, Math.min(runLimit, hourlyLimit - recent.length));
}

function requestResumeAt(entry: AuditEntry): number {
  return serverCooldownUntil(429, new Headers(entry.responseHeaders), Date.parse(entry.ts))!;
}

export function overnightPolicy(entries: AuditEntry[], now: number, previous: { mode?: string; startedAt?: string; paused?: string } = {}) {
  const timeZone = 'America/Jamaica';
  const calendar = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(now);
  const part = (name: string) => Number(parts.find((item) => item.type === name)?.value);
  const hour = part('hour');
  const past = entries.filter((entry) => Number.isFinite(Date.parse(entry.ts)) && Date.parse(entry.ts) <= now);
  const usedToday = past.filter((entry) => calendar.format(Date.parse(entry.ts)) === calendar.format(now)).length;
  let reason: string | undefined;
  if (hour < 1 || hour >= 6) reason = 'Outside the overnight window (01:00-06:00 America/Jamaica)';
  else if (usedToday >= 240) reason = 'Overnight daily request allowance reached';
  else if (previous.mode === 'overnight' && previous.startedAt && now - Date.parse(previous.startedAt) < 90 * 60_000) {
    reason = 'Waiting at least 90 minutes between overnight runs';
  } else if (/Authentication or access failure|HTTP 401|HTTP 403/i.test(previous.paused ?? '')) {
    reason = 'Authentication/access requires manual recovery before unattended fetching';
  }
  const latest = new Map<string, AuditEntry>();
  for (const entry of past.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))) latest.set(`${entry.category}/${entry.operation}`, entry);
  for (const entry of latest.values()) {
    const remaining = Number(entry.responseHeaders?.['x-rate-limit-remaining']);
    if (!reason && Number.isFinite(remaining) && remaining <= 200 && requestResumeAt(entry) > now) {
      reason = `Waiting for the saved rate-limit reset until ${new Date(requestResumeAt(entry)).toISOString()}`;
    }
  }
  return { timeZone, startHour: 1, endHour: 6, minDelayMs: 10_000, rateLimitFloor: 200,
    runBudget: 80, hourlyBudget: 120, dailyBudget: 240, usedToday,
    availableRequests: reason ? 0 : Math.min(80, 240 - usedToday), reason,
    stopAt: now + ((6 - hour) * 3600 - part('minute') * 60 - part('second')) * 1000 - now % 1000 };
}

export function backlogPolicy(entries: AuditEntry[], now: number) {
  const calendar = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Jamaica', year: 'numeric', month: '2-digit', day: '2-digit' });
  const usedToday = entries.filter((entry) => Date.parse(entry.ts) <= now && calendar.format(Date.parse(entry.ts)) === calendar.format(now)).length;
  return { minDelayMs: 10_000, rateLimitFloor: 200, runBudget: 80, hourlyBudget: 120, dailyBudget: 240, usedToday,
    availableRequests: Math.max(0, Math.min(80, 240 - usedToday)),
    reason: usedToday >= 240 ? 'Catch-up daily request allowance reached' : undefined };
}

export function acquireSyncLock(directory: string): () => void {
  const name = createHash('sha256').update(realpathSync(directory)).digest('hex').slice(0, 20);
  const file = path.join(os.tmpdir(), `x-bookmark-sync-${name}.lock`);
  const create = (): void => {
    const descriptor = openSync(file, 'wx', 0o600);
    writeFileSync(descriptor, String(process.pid));
    closeSync(descriptor);
  };
  try { create(); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const pid = Number(readFileSync(file, 'utf8'));
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error(`Inspect invalid sync lock: ${file}`);
    try { process.kill(pid, 0); } catch (probe) {
      if ((probe as NodeJS.ErrnoException).code !== 'ESRCH') throw probe;
      rmSync(file);
      create();
      return () => rmSync(file, { force: true });
    }
    throw new Error(`Another bookmark sync is running (PID ${pid}).`);
  }
  return () => rmSync(file, { force: true });
}

function git(directory: string, ...args: string[]): string {
  return execFileSync('git', ['-C', directory, ...args], {
    encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, maxBuffer: 8 * 1024 * 1024,
  }).trim();
}

const escapeHtml = (value: unknown): string => String(value ?? '').replace(/[&<>"']/g, (char) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
function httpUrl(value: string): string | undefined {
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) ? url.href : undefined; } catch { return undefined; }
}

export function renderBatchPreview(records: BookmarkRecord[], entries: MediaFetchEntry[], directory: string): string {
  const render = (tweet: BookmarkRecord | ThreadTweetSnapshot, bookmarkId: string): string => {
    const tweetId = 'tweetId' in tweet ? tweet.tweetId : tweet.id;
    const media = entries.filter((entry) => entry.bookmarkId === bookmarkId && entry.tweetId === tweetId && entry.status === 'downloaded');
    const uniqueMedia = [...new Map(media.map((entry) => [entry.localPath, entry])).values()];
    const assets = uniqueMedia.map((entry) => {
      if (!entry.localPath || !existsSync(entry.localPath)) throw new Error(`Downloaded media is missing: ${entry.localPath}`);
      const relative = path.relative(path.join(directory, 'previews'), entry.localPath).split(path.sep).map(encodeURIComponent).join('/');
      return entry.contentType?.startsWith('video/')
        ? `<video controls preload="metadata" src="${escapeHtml(relative)}"></video>`
        : `<img loading="lazy" src="${escapeHtml(relative)}" alt="Media from @${escapeHtml(tweet.authorHandle)}">`;
    }).join('\n');
    const links = (tweet.links ?? []).flatMap((link) => {
      const url = httpUrl(link);
      return url ? [`<li><a href="${escapeHtml(url)}">${escapeHtml(link)}</a></li>`] : [];
    }).join('');
    const article = tweet.articleText && !tweet.linkedResources?.some((entry) => entry.content?.text === tweet.articleText)
      ? `<section><h3>${escapeHtml(tweet.articleTitle ?? 'Article')}</h3><div class="body">${escapeHtml(tweet.articleText)}</div></section>` : '';
    return `<section class="tweet"><h2>@${escapeHtml(tweet.authorHandle)}</h2><a href="https://x.com/i/status/${escapeHtml(tweetId)}">${escapeHtml(tweetId)}</a><div class="body">${escapeHtml(tweet.text)}</div>${article}${linkedResourceHtml(tweet.linkedResources)}${links ? `<ul>${links}</ul>` : ''}<div class="media">${assets}</div></section>`;
  };
  const body = records.map((record) => `<article><p>${escapeHtml(record.folderNames?.join(' / ') ?? '')}</p><p>${escapeHtml(threadCoverageLabel(record))}</p>
    ${(record.threadContext ?? []).map((tweet) => render(tweet, record.id)).join('')}
    ${render(record, record.id)}
    ${record.quotedTweet ? `<blockquote>${render(record.quotedTweet, record.id)}</blockquote>` : ''}
    ${(record.threadBelow ?? []).map((tweet) => render(tweet, record.id)).join('')}</article>`).join('\n');
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file:; media-src 'self' file:; style-src 'unsafe-inline'; base-uri 'none'"><title>Latest X Bookmarks</title><style>
    *{box-sizing:border-box}body{font:16px/1.65 system-ui,sans-serif;margin:0;background:#fafafa;color:#202020}main{max-width:900px;margin:auto;padding:24px}h1{font-size:26px}h2{font-size:18px;margin-bottom:0}h3{font-size:20px}article{border-top:2px solid #444;padding:20px 0;overflow-wrap:anywhere}.tweet{padding:10px 0}.body{white-space:pre-wrap;margin:16px 0}.media{display:grid;gap:14px}img,video{width:100%;height:auto;max-height:850px;object-fit:contain}a{color:#076993}blockquote{margin:16px 0;padding-left:16px;border-left:3px solid #999}
    </style><main><h1>Latest X Bookmarks</h1><p>${records.length} bookmark(s)</p>${body || '<p>No new bookmarks in this run.</p>'}</main></html>`;
}

export async function archiveSyncMain(argv = process.argv, overrides: Partial<ArchiveSyncServices> = {}): Promise<void> {
  const services: ArchiveSyncServices = { timeline: syncBookmarksGraphQL, threads: syncThreads, gaps: syncGaps,
    media: fetchBookmarkMediaBatch, folders: syncBookmarkFolders, conversation: exportTweetConversationMarkdown, ...overrides };
  const positive = (value: string): number => {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error('Expected a positive integer.');
    return parsed;
  };
  const program = new Command().name('x-bookmark-sync').description('Sync, enrich, export and publish the local X bookmark archive.')
    .option('--data-dir <path>', 'Archive directory (default: FT_DATA_DIR or ~/.fieldtheory/bookmarks)')
    .option('--no-push', 'Keep changes local; do not commit or push')
    .option('--check', 'Check local prerequisites and request allowance without syncing')
    .option('--backlog-only', 'Process saved queues without fetching the bookmark head or adding historical checks')
    .option('--overnight', 'Conservative unattended backlog catch-up, 01:00-06:00 Jamaica time only')
    .option('--request-budget <n>', 'Total controlled requests across all stages', positive, 240)
    .option('--hourly-budget <n>', 'Maximum requests including recent saved audit logs', positive, 300)
    .option('--recent-folders <n>', 'Maximum folders to reconcile in X order', positive, 20)
    .option('--focus-folder <name>', 'Sync and prioritize this folder before the older enrichment backlog')
    .option('--folder-only', 'Refresh only --focus-folder, without the global feed or unrelated saved queues')
    .option('--enrich-only <tweet-id>', 'Enrich URLs/media for one saved bookmark, without fetching the feed, threads or folders')
    .option('--thread-backfill <n>', 'Maximum historical thread checks added per run (0 disables), prioritizing Ads, Paywalls and Consumer Apps', (value: string) => {
      if (value === '0') return 0;
      return positive(value);
    }, 10)
    .option('--comments <n>', 'Capture N conversations from the ten latest focused bookmarks, prioritizing reply activity', positive, 0)
    .option('--comment-pages <n>', 'Maximum root conversation pages per focused bookmark', positive, 6)
    .option('--comment-branches <n>', 'Maximum reply branches expanded per focused bookmark', positive, 6)
    .option('--time-zone <name>', 'Time zone for archive commit dates', process.env.FT_TIME_ZONE ?? 'America/Jamaica')
    .option('--browser <name>', 'Browser session to use')
    .option('--chrome-profile-directory <name>', 'Chrome-family browser profile')
    .option('--firefox-profile-dir <path>', 'Firefox profile');
  program.parse(argv);
  const options = program.opts();
  if (options.overnight) options.backlogOnly = true;
  if (options.enrichOnly && (options.backlogOnly || options.focusFolder || options.comments || options.folderOnly)) throw new Error('--enrich-only cannot be combined with backlog, folder or conversation modes.');
  if (options.backlogOnly && (options.focusFolder || options.comments)) throw new Error('--backlog-only cannot be combined with --focus-folder or --comments.');
  if (options.folderOnly && !options.focusFolder) throw new Error('--folder-only requires --focus-folder.');
  if (options.comments && !options.focusFolder) throw new Error('--comments requires --focus-folder.');
  const localDate = new Intl.DateTimeFormat('en-CA', { timeZone: options.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  if (options.dataDir) process.env.FT_DATA_DIR = path.resolve(options.dataDir);
  const directory = path.resolve(dataDir());
  if (!existsSync(twitterBookmarksCachePath())) throw new Error(`Archive not found: ${directory}. Run ft sync to set up authentication and the initial archive first.`);
  if (realpathSync(git(directory, 'rev-parse', '--show-toplevel')) !== realpathSync(directory)) throw new Error('The data directory must be the root of its own archive Git repository.');
  const branch = git(directory, 'branch', '--show-current');
  if (!branch) throw new Error('Check out an archive branch before syncing.');
  if (options.push) git(directory, 'remote', 'get-url', 'origin');
  let priorityFolders = readPriorityFolders(directory);
  const logs = path.join(directory, 'logs');
  const previousAudit = auditEntries(logs);
  const previousSummary = jsonFile<{ mode?: string; startedAt?: string; paused?: string }>(path.join(directory, 'previews/latest-fetch-summary.json'), {});
  const unattendedStart = options.overnight
    ? jsonFile<SyncState>(path.join(logs, 'archive-sync-state.json'), {}).lastOvernightStartedAt : undefined;
  const overnight = options.overnight ? overnightPolicy(previousAudit, Date.now(), {
    ...previousSummary, ...(unattendedStart ? { mode: 'overnight', startedAt: unattendedStart } : {}),
  }) : undefined;
  const catchUp = overnight ?? (options.backlogOnly ? backlogPolicy(previousAudit, Date.now()) : undefined);
  const runLimit = catchUp ? Math.min(options.requestBudget, catchUp.availableRequests) : options.requestBudget;
  const hourlyLimit = catchUp ? Math.min(options.hourlyBudget, catchUp.hourlyBudget) : options.hourlyBudget;
  const allowance = availableRequestBudget(previousAudit, Date.now(), runLimit, hourlyLimit);
  if (options.check) {
    console.log(JSON.stringify({ directory, branch, availableRequests: allowance, clean: !git(directory, 'status', '--porcelain'), node: process.version,
      priorityFolders, enrichmentBatch: { size: 10, prioritySlots: 6, otherSlots: 4 }, overnight, catchUp }, null, 2));
    return;
  }
  if (catchUp && (catchUp.reason || allowance === 0)) {
    console.log(JSON.stringify({ mode: options.overnight ? 'overnight' : 'backlog-only', skipped: catchUp.reason ?? 'Hourly request allowance reached', catchUp }, null, 2));
    process.exitCode = 2;
    return;
  }
  const release = acquireSyncLock(directory);
  try {
    if (git(directory, 'status', '--porcelain')) throw new Error('Archive has uncommitted changes. Inspect them before running a sync so unrelated work is not committed.');
    if (options.push) {
      git(directory, 'fetch', 'origin');
      git(directory, 'merge', '--ff-only', `origin/${branch}`);
    }
    priorityFolders = readPriorityFolders(directory);
    const initial = await readJsonLines<BookmarkRecord>(twitterBookmarksCachePath());
    const enrichmentTarget = options.enrichOnly ? initial.find((record) => record.id === options.enrichOnly || record.tweetId === options.enrichOnly) : undefined;
    if (options.enrichOnly && !enrichmentTarget) throw new Error(`Saved bookmark not found: ${options.enrichOnly}`);
    const initialMedia = new Set(jsonFile<{ entries: MediaFetchEntry[] }>(path.join(directory, 'media-manifest.json'), { entries: [] })
      .entries.filter((entry) => entry.status === 'downloaded').map((entry) => entry.localPath));
    const beforeIds = new Set(initial.map((record) => record.id));
    const statePath = path.join(logs, 'archive-sync-state.json');
    const saved = jsonFile<SyncState>(statePath, {});
    let timelineCursor = saved.timelineCursor;
    let nextBacklogStage = backlogStages.includes(saved.nextBacklogStage!) ? saved.nextBacklogStage! : backlogStages[0];
    let folderResumeAfterId = saved.folderResumeAfterId;
    let pendingConversations = [...new Set(saved.pendingConversations ?? [])];
    const pending: Pending = { threads: [], gaps: [], media: [], folders: [], ...saved.pending };
    const backlogBefore = backlogCounts(pending);
    const startedAt = new Date().toISOString();
    const lastOvernightStartedAt = overnight ? startedAt : saved.lastOvernightStartedAt;
    const runId = startedAt.replace(/[:.]/g, '-');
    const previewDir = path.join(directory, 'previews');
    mkdirSync(previewDir, { recursive: true });
    saveJson(path.join(previewDir, 'pre-fetch-latest.json'), { generatedAt: startedAt, count: beforeIds.size, ids: [...beforeIds] });
    configureHttpSafety({ auditHttp: true, auditHttpBody: false, minDelayMs: catchUp?.minDelayMs ?? 3000, jitterMs: 750,
      requestBudget: Math.max(1, allowance), maxRequestsPerHour: hourlyLimit, rateLimitFloor: catchUp?.rateLimitFloor ?? 120,
      stopAt: overnight?.stopAt, stopOnBlockedResponse: !!catchUp });
    const auth = { browser: options.browser, chromeProfileDirectory: options.chromeProfileDirectory, firefoxProfileDir: options.firefoxProfileDir };
    const stages: Record<string, unknown> = {};
    const persistState = (): void => saveJson(statePath, { startedAt, pending, timelineCursor, pendingConversations, nextBacklogStage, folderResumeAfterId, lastOvernightStartedAt });
    let paused: string | undefined = allowance === 0 ? 'hourly request budget reached' : undefined;
    const freshAudit = (): AuditEntry[] => auditEntries(logs).filter((entry) => entry.ts >= startedAt);
    const run = async <T>(name: string, task: () => Promise<T>): Promise<T | undefined> => {
      if (paused) { stages[name] = { skipped: paused }; return undefined; }
      console.log(`[${name}] starting`);
      try {
        const result = await task();
        // Media manifests are cumulative; keep their entries in the original manifest only.
        stages[name] = result && typeof result === 'object' && 'entries' in result
          ? Object.fromEntries(Object.entries(result).filter(([key]) => key !== 'entries')) : result;
        const requests = freshAudit();
        if (requests.some((entry) => entry.status === 429)) paused = 'X returned HTTP 429';
        else if (requests.some((entry) => isAccountAccessFailure(entry.status, entry.category, entry.url?.origin))) paused = 'Authentication or access failure; inspect the HTTP audit';
        else if (requests.length >= allowance) paused = 'request budget reached';
        console.log(`[${name}] saved`);
        return result;
      } catch (error) {
        paused = isHttpSafetyStop(error) ? error.stopReason : (error as Error).message;
        stages[name] = { error: paused };
        console.error(`[${name}] paused: ${paused}`);
        return undefined;
      }
    };
    const timeline = options.backlogOnly || options.folderOnly || options.enrichOnly ? undefined : await run('timeline', () => services.timeline({ ...auth, incremental: true, resumeCursor: timelineCursor, maxPages: 12,
      delayMs: 3000, maxMinutes: 15, onProgress: (p) => console.log(`[timeline] page ${p.page}: ${p.newAdded} new`) }));
    if (timeline) {
      if (['caught up to newest stored bookmark', 'end of bookmarks', 'no new bookmarks (stale)'].includes(timeline.stopReason)) timelineCursor = undefined;
      else {
        paused = timeline.stopReason;
        timelineCursor = jsonFile<{ lastCursor?: string }>(path.join(directory, 'bookmarks-backfill-state.json'), {}).lastCursor ?? timelineCursor;
      }
    }
    if (options.focusFolder) {
      const focusedWalk = await run('focus-folder', () => services.folders({ ...auth, onlyFolderName: options.focusFolder, delayMs: 3000,
        onProgress: (p) => { if (p.folder && p.phase === 'walking') console.log(`[focus-folder] ${p.folder.name}`); } }));
      if (focusedWalk?.skippedFolders.length) paused = 'Focused folder walk was incomplete';
    }
    const captured = await readJsonLines<BookmarkRecord>(twitterBookmarksCachePath());
    const newIds = captured.filter((record) => !beforeIds.has(record.id)).map((record) => record.id);
    for (const stage of Object.keys(pending) as Stage[]) pending[stage] = [...new Set([...pending[stage], ...newIds])];
    const folderState = jsonFile<{ folders: Array<{ name: string; orderedRecordIds?: string[] }> }>(path.join(directory, 'bookmark-folders-state.json'), { folders: [] });
    const focusedSnapshot = options.focusFolder ? folderState.folders.find((folder) => folder.name.toLowerCase() === options.focusFolder.toLowerCase()) : undefined;
    if (options.focusFolder && !focusedSnapshot?.orderedRecordIds && !paused) paused = 'Focused folder has no ordered snapshot';
    const focused = options.focusFolder ? recentFolderBookmarks(captured, options.focusFolder, focusedSnapshot?.orderedRecordIds ?? []) : [];
    const folderScope = enrichmentTarget ? new Set([enrichmentTarget.id]) : new Set(captured.filter((record) => record.folderNames?.some((name) => name.toLowerCase() === options.focusFolder?.toLowerCase())).map((record) => record.id));
    const scopedMode = options.folderOnly || options.enrichOnly;
    let preferredIds = priorityRecordIds(captured, priorityFolders);
    const useFolderPriority = priorityFolders.length > 0 && !options.focusFolder && !options.enrichOnly;
    const selectBatch = (ids: string[]): string[] => useFolderPriority ? selectEnrichmentBatch(ids, preferredIds) : ids.slice(0, 10);
    const resumableIds = options.enrichOnly ? [] : captured.filter((record) => record.threadCapture?.retryable && (!scopedMode || folderScope.has(record.id))).map((record) => record.id);
    const backfillIds = options.backlogOnly || scopedMode || backlogBefore.uniqueBookmarks ? []
      : selectThreadBackfill(captured, new Set([...pending.threads, ...focused.map((record) => record.id)]), options.threadBackfill);
    pending.threads = [...new Set([...pending.threads, ...resumableIds, ...backfillIds])];
    const priorityIds = [...new Set([...(enrichmentTarget ? [enrichmentTarget.id] : []), ...focused.map((record) => record.id), ...newIds, ...resumableIds])];
    if (enrichmentTarget) for (const stage of ['gaps', 'media'] as const) pending[stage] = [...new Set([enrichmentTarget.id, ...pending[stage]])];
    const conversationTargets = options.comments ? [...focused].sort((a, b) =>
      (b.engagement?.replyCount ?? 0) - (a.engagement?.replyCount ?? 0)).slice(0, options.comments) : [];
    pendingConversations = [...new Set([...pendingConversations, ...conversationTargets.map((record) => record.tweetId)])];
    if (options.focusFolder) {
      const focusedIds = focused.map((record) => record.id);
      for (const stage of ['threads', 'gaps', 'media'] as Stage[]) {
        pending[stage] = [...new Set([...focusedIds, ...pending[stage]])];
      }
    }
    const tagged = new Set(captured.filter((record) => record.folderIds?.length).map((record) => record.id));
    pending.folders = pending.folders.filter((id) => (scopedMode && !folderScope.has(id)) || !tagged.has(id));
    persistState();
    const conversations = [];
    for (const tweetId of [...pendingConversations]) {
      if (options.enrichOnly) continue;
      if (options.folderOnly && !captured.some((record) => record.tweetId === tweetId && folderScope.has(record.id))) continue;
      if (paused) break;
      const result = await run(`comments-${tweetId}`, () => services.conversation({ ...auth, tweetId,
        maxPages: options.commentPages, expandBranches: true, branchLimit: options.commentBranches,
        branchMaxPages: 1, delayMs: 5000 }));
      if (!result) break;
      conversations.push({ tweetId, ...result, maxPages: options.commentPages, branchLimit: options.commentBranches });
      console.log(`[comments] ${tweetId}: ${result.tweetCount} tweets, ${result.authorReplyCount} author replies, ${result.participantCount} participants`);
      if (result.status === 'ok') pendingConversations = pendingConversations.filter((id) => id !== tweetId);
      else paused = `Conversation ${tweetId} returned ${result.status}`;
      persistState();
    }
    const completeStage = (stage: Stage, ids: string[]): void => {
      const completed = new Set(ids);
      pending[stage] = pending[stage].filter((id) => !completed.has(id));
      persistState();
    };
    const gapFailures: unknown[] = [];
    const processStage = async (stage: Exclude<Stage, 'folders'>, ids: string[], name: string): Promise<void> => {
      // Persist fair ordering before a service can exhaust its allowance or fail midway.
      const selected = new Set(ids);
      pending[stage] = [...pending[stage].filter((id) => !selected.has(id)), ...pending[stage].filter((id) => selected.has(id))];
      persistState();
      if (stage === 'threads') {
        // A guardrail can interrupt after saving thread pages, before the service returns.
        for (const downstream of ['gaps', 'media'] as Stage[]) pending[downstream] = [...new Set([...pending[downstream], ...ids])];
        persistState();
        const result = await run(name, () => services.threads({ ...auth, onlyTweetIds: ids, delayMs: 5000,
          onProgress: (p) => console.log(`[threads] ${p.done}/${p.total}, ${p.belowFilled} continuation chains`) }));
        if (result) completeStage('threads', result.completedIds ?? ids);
        else {
          const checkpointed = await readJsonLines<BookmarkRecord>(twitterBookmarksCachePath());
          completeStage('threads', checkpointed.filter((record) => selected.has(record.id) &&
            record.threadCapture?.retryable === false).map((record) => record.id));
        }
      } else if (stage === 'gaps') {
        const result = await run(name, () => services.gaps({ ...auth, onlyTweetIds: ids, strictBookmarkIds: true, articleLimit: ids.length, articlesOnly: !!options.enrichOnly, delayMs: 5000,
          onProgress: (p) => console.log(`[gaps] ${p.done}/${p.total}, ${p.articlesEnriched} articles, ${p.failed} misses`) }));
        if (result) {
          gapFailures.push(...result.failures);
          saveJson(path.join(directory, 'gaps-failures.json'), { failures: gapFailures });
          const pendingIds = new Set(result.pendingIds ?? (result.failures.length ? ids.filter((id) =>
            result.failures.some((failure) => failure.tweetId === id || !ids.includes(failure.tweetId))) : []));
          completeStage('gaps', ids.filter((id) => !pendingIds.has(id)));
        }
      } else {
        const result = await run(name, () => services.media({ onlyTweetIds: ids, skipProfileImages: true, mediaQuality: 'large',
          onProgress: (p) => console.log(`[media] ${p.processed} processed, ${p.downloaded} downloaded, ${p.failed} failed`) }));
        if (result?.completedIds) completeStage('media', result.completedIds.filter((id) => selected.has(id)));
        else if (result && !result.stopReason && result.failed === 0) completeStage('media', ids);
        if (result?.stopReason) paused = result.stopReason;
      }
    };
    let foldersAttempted = false;
    const reconcileFolders = async (name: string): Promise<void> => {
      foldersAttempted = true;
      const result = await run(name, () => services.folders({ ...auth, folderLimit: pending.folders.length ? options.recentFolders : 0,
        resumeAfterFolderId: folderResumeAfterId, stopWhenRecordIdsTagged: pending.folders, reconcileUntaggedRecords: false, delayMs: 3000,
        onCheckpoint: (folder) => { folderResumeAfterId = folder.id; persistState(); },
        onProgress: (p) => { if (p.folder && p.phase === 'walking') console.log(`[folders] ${p.folder.name}`); } }));
      if (result) {
        pending.folders = result.coverage?.remainingRecordIds ?? [];
        folderResumeAfterId = pending.folders.length ? result.perFolder.at(-1)?.folder.id ?? folderResumeAfterId : undefined;
      }
      // Completed folders are durable even if a later folder exhausted the allowance.
      const current = await readJsonLines<BookmarkRecord>(twitterBookmarksCachePath());
      const taggedIds = new Set(current.filter((record) => record.folderIds?.length).map((record) => record.id));
      pending.folders = pending.folders.filter((id) => !taggedIds.has(id));
      if (!pending.folders.length) folderResumeAfterId = undefined;
      persistState();
    };
    const backlogAttempted = Object.fromEntries(backlogStages.map((stage) => [stage, new Set<string>()])) as Record<Stage, Set<string>>;
    let backlogTurn = 0;
    const maintainBacklog = async (): Promise<boolean> => {
      for (let offset = 0; offset < backlogStages.length; offset++) {
        const stage = backlogStages[(backlogStages.indexOf(nextBacklogStage) + offset) % backlogStages.length];
        if (stage === 'folders' && foldersAttempted) continue;
        const savedIds = new Set(saved.pending?.[stage] ?? []);
        const candidates = pending[stage].filter((id) => !backlogAttempted[stage].has(id) && (options.backlogOnly || savedIds.has(id)));
        const ids = stage === 'folders' ? candidates.slice(0, 10) : selectBatch(candidates);
        if (!ids.length) continue;
        ids.forEach((id) => backlogAttempted[stage].add(id));
        // Rotate before the request: a budget pause must not starve the next stage next run.
        nextBacklogStage = backlogStages[(backlogStages.indexOf(stage) + 1) % backlogStages.length];
        persistState();
        const name = `backlog-${stage}-${++backlogTurn}`;
        if (stage === 'folders') await reconcileFolders(name);
        else await processStage(stage, ids, name);
        return true;
      }
      return false;
    };
    if (options.backlogOnly) {
      while (!paused && await maintainBacklog()) { /* One bounded pass per queued stage/id. */ }
    } else if (!paused && !scopedMode) await maintainBacklog();

    const attempted = new Set<string>();
    let chunk = 0;
    const enrich = async (): Promise<void> => {
      while (!paused) {
        const queued = new Set([...pending.threads, ...pending.gaps, ...pending.media]);
        const ids = selectBatch([...new Set([...priorityIds.filter((id) => queued.has(id)), ...pending.media, ...pending.gaps, ...pending.threads])]
          .filter((id) => !attempted.has(id) && (!scopedMode || folderScope.has(id))));
        if (!ids.length) break;
        ids.forEach((id) => attempted.add(id));
        chunk++;
        const selected = (stage: Stage): string[] => useFolderPriority
          ? ids.filter((id) => pending[stage].includes(id)) : pending[stage].filter((id) => ids.includes(id));
        const threadIds = selected('threads');
        if (threadIds.length && !options.enrichOnly) {
          await processStage('threads', threadIds, `threads-${chunk}`);
        }
        const gapIds = selected('gaps');
        if (gapIds.length) {
          await processStage('gaps', gapIds, `gaps-${chunk}`);
        }
        const mediaIds = selected('media');
        if (mediaIds.length) {
          await processStage('media', mediaIds, `media-${chunk}`);
        }
      }
    };
    if (!options.backlogOnly) {
      await enrich();
      if (!foldersAttempted && !scopedMode) await reconcileFolders('folders');
    }
    // Folder walks can discover bookmarks absent from the all-bookmarks timeline.
    const records = await readJsonLines<BookmarkRecord>(twitterBookmarksCachePath());
    const folderOnlyIds = records.filter((record) => !beforeIds.has(record.id) && !newIds.includes(record.id)).map((record) => record.id);
    for (const stage of ['threads', 'gaps', 'media'] as Stage[]) pending[stage] = [...new Set([...pending[stage], ...folderOnlyIds])];
    if (folderOnlyIds.length) {
      persistState();
      preferredIds = priorityRecordIds(records, priorityFolders);
      if (!options.backlogOnly) await enrich();
    }
    const finalRecords = folderOnlyIds.length ? await readJsonLines<BookmarkRecord>(twitterBookmarksCachePath()) : records;
    const batchIds = scopedMode ? folderScope : new Set([...newIds, ...folderOnlyIds, ...focused.map((record) => record.id), ...backfillIds, ...resumableIds, ...Object.values(saved.pending ?? {}).flat()]);
    const batch = finalRecords.filter((record) => batchIds.has(record.id));
    await buildIndex({ force: true });
    const exported = await exportReadableBookmarkArchive({ clean: true, includeUnfiled: false });
    const manifest = jsonFile<{ entries: MediaFetchEntry[] }>(path.join(directory, 'media-manifest.json'), { entries: [] });
    const batchMedia = manifest.entries.filter((entry) => batchIds.has(entry.bookmarkId));
    const addedMedia = [...new Map(manifest.entries.filter((entry) => entry.status === 'downloaded' && entry.localPath && !initialMedia.has(entry.localPath))
      .map((entry) => [entry.localPath, entry])).values()];
    const previewPath = path.join(previewDir, 'latest-batch.html');
    writeFileSync(previewPath, renderBatchPreview(batch, batchMedia, directory));
    const requests = freshAudit();
    const remaining = requests.flatMap((entry) => {
      const value = entry.responseHeaders?.['x-rate-limit-remaining'];
      return value != null && Number.isFinite(Number(value)) ? [Number(value)] : [];
    });
    const finalPriorityIds = priorityRecordIds(finalRecords, priorityFolders);
    const summary = {
      startedAt, generatedAt: new Date().toISOString(), beforeCount: initial.length, afterCount: records.length,
      newCount: records.length - initial.length, batchCount: batch.length, paused: paused ?? null,
      pending, pendingConversations, conversations, focusFolder: options.focusFolder,
      mode: options.overnight ? 'overnight' : options.enrichOnly ? 'url-enrichment' : options.backlogOnly ? 'backlog-only' : options.folderOnly ? 'folder-only' : 'sync', overnight, catchUp,
      priorityFolders, enrichmentBatch: { size: 10, prioritySlots: 6, otherSlots: 4 },
      priorityPending: backlogCounts(Object.fromEntries(backlogStages.map((stage) => [stage,
        pending[stage].filter((id) => finalPriorityIds.has(id))])) as Pending),
      scopePending: scopedMode ? Object.fromEntries(Object.entries(pending).map(([stage, ids]) => [stage, ids.filter((id) => folderScope.has(id))])) : undefined,
      backlog: { before: backlogBefore, after: backlogCounts(pending) },
      conversationTargets: conversationTargets.map((record) => ({ tweetId: record.tweetId, url: record.url,
        authorHandle: record.authorHandle, text: record.text.slice(0, 240), reportedReplies: record.engagement?.replyCount })),
      timelineCursor, stages, exported, previewPath, threadCoverage: threadCoverageReport(finalRecords), batchThreadCoverage: threadCoverageReport(batch), threadBackfillIds: backfillIds,
      newBookmarkIds: finalRecords.filter((record) => !beforeIds.has(record.id)).map((record) => record.id),
      articlesAdded: finalRecords.filter((record) => record.articleText && !initial.find((old) => old.id === record.id)?.articleText).length,
      mediaAdded: { downloaded: addedMedia.length, videos: addedMedia.filter((entry) => entry.contentType?.startsWith('video/')).length },
      urlExtraction: (() => {
        const captures = finalRecords.flatMap((record) => linkedSources(record).flatMap((source) => source.linkedResources ?? []));
        return { uniqueUrls: new Set(captures.map((entry) => entry.resolvedUrl ?? entry.url)).size,
          captured: captures.filter((entry) => entry.status === 'captured').length,
          partial: captures.filter((entry) => entry.status === 'partial').length,
          failed: captures.filter((entry) => entry.status === 'failed').length,
          skipped: captures.filter((entry) => entry.status === 'skipped').length,
          pendingRetries: captures.filter((entry) => entry.nextRetryAt).length,
          exhaustedRetries: captures.filter((entry) => ['failed', 'partial'].includes(entry.status) && entry.attempts >= 3).length };
      })(),
      media: { downloaded: batchMedia.filter((entry) => entry.status === 'downloaded').length,
        videos: batchMedia.filter((entry) => entry.status === 'downloaded' && entry.contentType?.startsWith('video/')).length,
        skippedTooLarge: batchMedia.filter((entry) => entry.status === 'skipped_too_large').length,
        failed: batchMedia.filter((entry) => entry.status === 'failed').length },
      audit: { requests: requests.length, nonOk: requests.filter((entry) => entry.ok === false).length,
        networkErrors: requests.filter((entry) => entry.status == null).length,
        minRemaining: remaining.length ? Math.min(...remaining) : null },
    };
    saveJson(statePath, { startedAt, pending, timelineCursor, pendingConversations, nextBacklogStage, folderResumeAfterId, lastOvernightStartedAt, paused: summary.paused });
    saveJson(path.join(previewDir, 'latest-new-ids-full.json'), { generatedAt: summary.generatedAt, newCount: summary.newCount,
      beforeCount: initial.length, afterCount: records.length, ids: [...batchIds], bookmarks: batch });
    saveJson(path.join(previewDir, 'latest-fetch-summary.json'), summary);
    saveJson(path.join(logs, `archive-sync-${runId}.json`), summary);
    if (options.push) {
      git(directory, 'add', '-A');
      if (git(directory, 'diff', '--cached', '--name-only')) git(directory, 'commit', '-m', `Sync X bookmarks through ${localDate.format(new Date())}`);
      git(directory, 'push', 'origin', branch);
      console.log(`Pushed ${git(directory, 'rev-parse', '--short', 'HEAD')} to origin/${branch}`);
    }
    console.log(JSON.stringify({ newCount: summary.newCount, afterCount: summary.afterCount, media: summary.media,
      audit: summary.audit, paused: summary.paused, backlog: summary.backlog, pending: Object.fromEntries(Object.entries(pending).map(([stage, ids]) => [stage, ids.length])),
      pendingConversations, conversations, previewPath }, null, 2));
    if (paused || pendingConversations.length || Object.values(pending).some((ids) => ids.length)) process.exitCode = 2;
  } finally { release(); }
}
