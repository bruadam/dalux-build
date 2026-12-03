/**
 * Shared write discipline for the persistent local store (cachePaths.storeRoot).
 *
 * The store outlives one server process, and several processes can share it:
 * Claude Code and Claude Desktop each spawn their own stdio server on the same
 * machine. Two things follow:
 *
 * - A manifest is written to a temp file and renamed into place, so a reader
 *   (or a crash) never sees half a JSON file and mistakes the index for absent.
 * - A build holds a lock file for its index directory, so two processes cannot
 *   interleave manifest writes and lose each other's documents. A lock whose
 *   owner process has died, or that is older than LOCK_STALE_MS, is taken over.
 */

import { readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const LOCK_STALE_MS = 30 * 60 * 1000;
const LOCK_HEARTBEAT_MS = 60 * 1000;
const LOCK_FILE = '.build.lock';

export function writeJsonAtomic(file: string, value: unknown): void {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2), 'utf-8');
  try {
    renameSync(temp, file);
  } catch (err) {
    // Windows refuses to replace a file another process has open for reading
    // at that instant. A plain write is still correct, just not atomic.
    if ((err as NodeJS.ErrnoException).code !== 'EPERM' && (err as NodeJS.ErrnoException).code !== 'EBUSY') {
      rmSync(temp, { force: true });
      throw err;
    }
    writeFileSync(file, JSON.stringify(value, null, 2), 'utf-8');
    rmSync(temp, { force: true });
  }
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function tryAcquire(lockPath: string): boolean {
  try {
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), {
      flag: 'wx',
    });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    return false;
  }
}

function lockIsStale(lockPath: string): boolean {
  try {
    const age = Date.now() - statSync(lockPath).mtimeMs;
    if (age > LOCK_STALE_MS) return true;
    const owner = JSON.parse(readFileSync(lockPath, 'utf-8')) as { pid?: number };
    return owner.pid !== process.pid && !processAlive(Number(owner.pid));
  } catch {
    // Unreadable or already gone: let the next acquire attempt decide.
    return true;
  }
}

/**
 * Run `fn` while holding the build lock of `indexDir`. Throws, without running
 * `fn`, when another live process holds it.
 */
export async function withIndexLock<T>(indexDir: string, label: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = path.join(indexDir, LOCK_FILE);
  if (!tryAcquire(lockPath)) {
    if (!lockIsStale(lockPath)) {
      throw new Error(
        `Another process is already updating ${label}. Wait for it to finish, then call again: ` +
          'only what is still missing will be indexed.',
      );
    }
    rmSync(lockPath, { force: true });
    if (!tryAcquire(lockPath)) {
      throw new Error(`Another process just started updating ${label}. Call again in a moment.`);
    }
  }
  // A background first build can hold the lock for hours; touching it keeps
  // the age rule from handing it to another process mid-build.
  const heartbeat = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(lockPath, now, now);
    } catch {
      // Lock removed underneath us; the build finishes and the finally is a no-op.
    }
  }, LOCK_HEARTBEAT_MS);
  heartbeat.unref();
  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    rmSync(lockPath, { force: true });
  }
}

/** True while a live process holds the build lock of `indexDir`. */
export function indexLockHeld(indexDir: string): boolean {
  const lockPath = path.join(indexDir, LOCK_FILE);
  try {
    statSync(lockPath);
  } catch {
    return false;
  }
  return !lockIsStale(lockPath);
}

export function processIsAlive(pid: number): boolean {
  return processAlive(pid);
}
