/**
 * Background index builds: a first full build of a large file area (thousands
 * of documents) takes hours, far past what one tool call may take, and while it
 * runs inside the server process the CPU-bound extraction starves every other
 * tool call. A background job runs the build in its own process instead:
 *
 * - `startBackgroundJob` spawns `dalux-mcp index <kind> ...` detached from the
 *   server, so it survives the call (and the host restarting the server).
 * - The worker loops budgeted passes until the index is complete, writing a
 *   status file next to the index after every pass.
 * - The build tools read that status file and report progress instead of
 *   starting a competing build; search keeps working on what is already indexed.
 *
 * The same worker is what a person runs from a terminal (`dalux-mcp index`).
 */

import { closeSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import type { DaluxClient } from 'dalux-build-api';
import { ragIndexDir, recordIndexDir, taskIndexDir } from '../cachePaths';
import { buildIndex } from './build';
import { RECORD_KIND_NAMES, buildRecordIndex, readRecordManifest, recordIndexIdFor } from './records';
import { fileAreaIndexIdFor, wholeAreaScope } from './scope';
import { MAX_FAILED_ATTEMPTS, readManifest as readFileManifest } from './store';
import { processIsAlive, writeJsonAtomic } from './storeIo';
import { buildTaskIndex, taskIndexIdFor } from './taskBuild';
import { readManifest as readTaskManifest } from './taskStore';

export const INDEX_JOB_KINDS = ['files', 'tasks', 'records'] as const;
export type IndexJobKind = (typeof INDEX_JOB_KINDS)[number];

export interface IndexJob {
  kind: IndexJobKind;
  projectId: string;
  /** Required for kind "files". */
  fileAreaId?: string;
  maxFileSizeMb?: number;
  refresh?: boolean;
}

export interface IndexJobStatus {
  state: 'running' | 'done' | 'failed' | 'interrupted';
  kind: IndexJobKind;
  projectId: string;
  fileAreaId?: string;
  pid: number;
  startedAt: string;
  updatedAt: string;
  passes: number;
  /** Items in the index right now (documents, tasks or records). */
  itemsInIndex: number;
  /** Files still to index after the last finished pass (kind "files"). */
  pending?: number;
  lastReport?: unknown;
  error?: string;
  logFile: string;
}

/** Long passes are fine off the request path; they only bound how stale the status file gets. */
const BACKGROUND_PASS_SECONDS = 300;
const BACKGROUND_PASS_FILES = 2000;
const STATUS_FILE = '.build.status.json';

export function jobIndexId(job: IndexJob): string {
  if (job.kind === 'files') return fileAreaIndexIdFor(job.projectId, requireFileArea(job));
  if (job.kind === 'tasks') return taskIndexIdFor({ projectId: job.projectId });
  return recordIndexIdFor(job.projectId);
}

export function jobIndexDir(job: IndexJob): string {
  const indexId = jobIndexId(job);
  const dir = job.kind === 'files' ? ragIndexDir(indexId) : job.kind === 'tasks' ? taskIndexDir(indexId) : recordIndexDir(indexId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function requireFileArea(job: IndexJob): string {
  if (!job.fileAreaId) throw new Error('A file-area build needs fileAreaId.');
  return job.fileAreaId;
}

function statusPath(job: IndexJob): string {
  return path.join(jobIndexDir(job), STATUS_FILE);
}

function logPath(job: IndexJob): string {
  return path.join(jobIndexDir(job), 'build.log');
}

/** How many items the index holds right now; read live, so it moves mid-pass. */
function itemsInIndex(job: IndexJob): number {
  const indexId = jobIndexId(job);
  if (job.kind === 'files') return Object.keys(readFileManifest(indexId)?.files ?? {}).length;
  if (job.kind === 'tasks') return Object.keys(readTaskManifest(indexId)?.tasks ?? {}).length;
  return Object.keys(readRecordManifest(indexId)?.records ?? {}).length;
}

/**
 * The job's last known status, with a live item count. A job whose process is
 * gone without writing a final state is reported as "interrupted".
 */
export function readJobStatus(job: IndexJob): IndexJobStatus | null {
  let status: IndexJobStatus;
  try {
    status = JSON.parse(readFileSync(statusPath(job), 'utf-8')) as IndexJobStatus;
  } catch {
    return null;
  }
  if (status.state === 'running' && !processIsAlive(status.pid)) status.state = 'interrupted';
  status.itemsInIndex = itemsInIndex(job);
  return status;
}

export function jobIsRunning(job: IndexJob): boolean {
  return readJobStatus(job)?.state === 'running';
}

function writeJobStatus(job: IndexJob, status: IndexJobStatus): void {
  writeJsonAtomic(statusPath(job), status);
}

export function clearJobStatus(job: IndexJob): void {
  rmSync(statusPath(job), { force: true });
}

// ---------- launching ----------

/** Starts the worker process for `job` and returns its pid. */
export type JobLauncher = (job: IndexJob, logFile: string) => number;

let launcher: JobLauncher | null = null;

/**
 * Background builds are only offered where the server runs on the user's own
 * machine with Dalux credentials in its environment (the stdio CLI). Over HTTP
 * the credentials arrive per request, and a detached worker would have none.
 */
export function setJobLauncher(next: JobLauncher | null): void {
  launcher = next;
}

/** CLI arguments that make `dalux-mcp` run `job` as a worker. */
export function jobCliArgs(job: IndexJob): string[] {
  const args = ['index', job.kind, '--project', job.projectId];
  if (job.fileAreaId) args.push('--file-area', job.fileAreaId);
  if (job.maxFileSizeMb !== undefined) args.push('--max-file-size-mb', String(job.maxFileSizeMb));
  if (job.refresh) args.push('--refresh');
  return args;
}

/** Re-runs this server's own entry script (dist/cli.js, or src/cli.ts under tsx) as a detached worker. */
export const spawnCliLauncher: JobLauncher = (job, logFile) => {
  const entry = process.argv[1];
  const log = openSync(logFile, 'a');
  try {
    const child = spawn(process.execPath, [...process.execArgv, entry, ...jobCliArgs(job)], {
      detached: true,
      stdio: ['ignore', log, log],
      windowsHide: true,
      env: process.env,
    });
    child.unref();
    if (child.pid === undefined) throw new Error('Could not start the background indexing process.');
    return child.pid;
  } finally {
    closeSync(log);
  }
};

/**
 * Start `job` in the background, or return the status of the one already
 * running for the same index.
 */
export function startBackgroundJob(job: IndexJob): IndexJobStatus {
  const current = readJobStatus(job);
  if (current?.state === 'running') return current;
  if (!launcher) {
    throw new Error(
      'Background indexing is only available when the server runs locally over stdio. ' +
        `Run it from a terminal instead: dalux-mcp ${jobCliArgs(job).join(' ')}`,
    );
  }
  const logFile = logPath(job);
  const now = new Date().toISOString();
  const pid = launcher(job, logFile);
  const status: IndexJobStatus = {
    state: 'running',
    kind: job.kind,
    projectId: job.projectId,
    fileAreaId: job.fileAreaId,
    pid,
    startedAt: now,
    updatedAt: now,
    passes: 0,
    itemsInIndex: itemsInIndex(job),
    logFile,
  };
  writeJobStatus(job, status);
  return status;
}

// ---------- the worker ----------

/**
 * Run `job` to completion in this process, writing the status file as it goes.
 * File areas are built in budgeted passes until nothing is pending (or a pass
 * makes no progress); tasks and records are one pass each.
 */
export async function runIndexJob(
  client: DaluxClient,
  job: IndexJob,
  log: (line: string) => void = () => {},
): Promise<IndexJobStatus> {
  const startedAt = new Date().toISOString();
  const status: IndexJobStatus = {
    state: 'running',
    kind: job.kind,
    projectId: job.projectId,
    fileAreaId: job.fileAreaId,
    pid: process.pid,
    startedAt,
    updatedAt: startedAt,
    passes: 0,
    itemsInIndex: itemsInIndex(job),
    logFile: logPath(job),
  };
  const save = () => {
    status.updatedAt = new Date().toISOString();
    status.itemsInIndex = itemsInIndex(job);
    writeJobStatus(job, status);
  };
  save();

  try {
    if (job.kind === 'files') {
      const scope = wholeAreaScope(job.projectId, requireFileArea(job));
      let stalledPasses = 0;
      for (;;) {
        const report = await buildIndex(client, scope, {
          maxFiles: BACKGROUND_PASS_FILES,
          maxFileSizeMb: job.maxFileSizeMb,
          timeBudgetSeconds: BACKGROUND_PASS_SECONDS,
          // Only the first pass starts a refresh; the manifest carries it through the rest.
          refresh: job.refresh && status.passes === 0,
        });
        status.passes += 1;
        status.pending = report.filesPending;
        status.lastReport = { ...report, failed: report.failed.slice(0, 20) };
        save();
        log(
          `pass ${status.passes}: +${report.filesIndexedThisPass} indexed, ${report.filesInIndex} in index, ` +
            `${report.filesPending} pending, ${report.failed.length} failed (${report.elapsedSeconds}s)`,
        );
        if (report.complete) break;
        // A pass of only failing retries indexes nothing but still moves each
        // file toward its attempt cap; give up only once that stops helping.
        stalledPasses = report.filesIndexedThisPass === 0 ? stalledPasses + 1 : 0;
        if (stalledPasses > MAX_FAILED_ATTEMPTS) {
          throw new Error(`${stalledPasses} passes indexed nothing with ${report.filesPending} file(s) still pending; stopping.`);
        }
      }
    } else if (job.kind === 'tasks') {
      const report = await buildTaskIndex(client, { projectId: job.projectId }, { refresh: job.refresh });
      status.passes = 1;
      status.lastReport = report;
      log(`tasks: ${report.taskCount} tasks, ${report.tasksIndexed} indexed (${report.elapsedSeconds}s)`);
    } else {
      const report = await buildRecordIndex(client, job.projectId, RECORD_KIND_NAMES, { refresh: job.refresh });
      status.passes = 1;
      status.lastReport = report;
      log(`records: ${report.recordsIndexed} indexed, ${report.recordsReused} reused (${report.elapsedSeconds}s)`);
    }
    status.state = 'done';
  } catch (err) {
    status.state = 'failed';
    status.error = err instanceof Error ? err.message : String(err);
    log(`failed: ${status.error}`);
  }
  save();
  return status;
}

/**
 * Wrap a build tool's foreground handler: while a background job owns the
 * index its progress is returned instead of queueing a competing pass behind
 * the lock, and `background: true` starts one.
 */
export function withBackground<A extends { background?: boolean }, R>(
  toJob: (args: A) => IndexJob,
  foreground: (client: DaluxClient, args: A) => Promise<R>,
) {
  return async (client: DaluxClient, args: A) => {
    const job = toJob(args);
    const current = readJobStatus(job);
    if (current?.state === 'running') return { indexId: jobIndexId(job), ...jobProgress(current) };
    if (args.background) return { indexId: jobIndexId(job), ...jobProgress(startBackgroundJob(job)) };
    return foreground(client, args);
  };
}

/** What the build tools return while a background job owns the index. */
export function jobProgress(status: IndexJobStatus) {
  const running = status.state === 'running';
  return {
    background: status,
    nextStep: running
      ? 'Indexing is running in the background on this computer. Search already works on what is indexed so far; ' +
        'call this build tool again later (same projectId/fileAreaId) to see progress.'
      : status.state === 'done'
        ? 'The background build finished. Call this build tool again later to sync new or changed items only.'
        : `The background build stopped (${status.state}${status.error ? `: ${status.error}` : ''}). ` +
          'Call this build tool again with background: true to resume; only what is missing is indexed.',
  };
}
