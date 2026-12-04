import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

/**
 * Root of everything this server writes to disk — all of it disposable.
 *
 * `DALUX_MCP_CACHE_DIR` overrides the OS temp directory, which a container
 * deployment needs when /tmp is small or wiped between restarts, and which
 * lets the tests keep their indexes out of the real cache.
 */
export function mcpCacheRoot(): string {
  const configured = process.env.DALUX_MCP_CACHE_DIR;
  return configured ? path.resolve(configured) : path.join(tmpdir(), 'dalux-mcp');
}

/** Per-file download cache, shared by download_file, search_file_content and the IFC tools. */
export function cacheDirFor(fileId: string): string {
  const dir = path.join(mcpCacheRoot(), 'files', fileId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Per-file directory for artifacts this server *derives* from a download —
 * schedule CSVs, clash results.
 *
 * Deliberately not a sub-directory of `cacheDirFor`: that holds the downloaded
 * file itself, and readers take its only non-dot entry to be that file, so
 * dropping anything else in there could hand them a CSV instead of the IFC.
 */
export function derivedDirFor(fileId: string): string {
  const dir = path.join(mcpCacheRoot(), 'derived', fileId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Root of the persistent local vector store: one index per file area, one per
 * project's tasks, one per project's quality/form records.
 *
 * Persistent (under the user's home, not the OS temp directory) and never
 * pruned by age, because these indexes are expensive to build — a full file
 * area is downloaded, extracted and embedded once — and every later build only
 * syncs what changed in Dalux since. Losing them on reboot, or after a week of
 * not being queried, would mean paying for that first build again.
 *
 * `DALUX_MCP_STORE_DIR` overrides it directly; `DALUX_MCP_CACHE_DIR` is honoured
 * too (as `<cache>/store`) so tests that redirect the whole cache keep the
 * store isolated without extra setup.
 */
export function storeRoot(): string {
  const explicit = process.env.DALUX_MCP_STORE_DIR;
  const cache = process.env.DALUX_MCP_CACHE_DIR;
  const dir = explicit
    ? path.resolve(explicit)
    : path.join(cache ? path.resolve(cache) : path.join(homedir(), '.dalux-mcp'), 'store');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Root under which every file-area index lives (one sub-directory per project + file area). */
export function ragRoot(): string {
  const dir = path.join(storeRoot(), 'files');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Directory holding a single file-area index's manifest and per-document chunks/vectors. */
export function ragIndexDir(indexId: string): string {
  const dir = path.join(ragRoot(), indexId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Scratch directory for the originals a file-area build downloads. Kept in the
 * disposable cache rather than the persistent store: each original is deleted
 * as soon as its text is extracted, and a crash mid-build should not leave
 * copies of project documents in the user's home directory.
 */
export function ragSourceDir(indexId: string): string {
  const dir = path.join(mcpCacheRoot(), 'rag-src', indexId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Root under which every task index lives (see rag/taskStore.ts), one per project. */
export function taskIndexRoot(): string {
  const dir = path.join(storeRoot(), 'tasks');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Directory holding a single task index's manifest and per-task chunks/vectors. */
export function taskIndexDir(indexId: string): string {
  const dir = path.join(taskIndexRoot(), indexId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Root under which every record index lives (see rag/records.ts), one per project. */
export function recordIndexRoot(): string {
  const dir = path.join(storeRoot(), 'records');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Directory holding a single record index's manifest and per-record chunks/vectors. */
export function recordIndexDir(indexId: string): string {
  const dir = path.join(recordIndexRoot(), indexId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Root under which every document-consistency report lives (see consistency/report.ts). */
export function consistencyRoot(): string {
  const dir = path.join(mcpCacheRoot(), 'consistency');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Directory holding one consistency report: manifest, per-file facts, findings and exports. */
export function consistencyReportDir(reportId: string): string {
  const dir = path.join(consistencyRoot(), reportId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Root under which the docs-repo index lives (see rag/docsStore.ts) — persistent,
 * unlike the file-area and task indexes above.
 *
 * Those two are cheap to rebuild (they read live Dalux data) and scoped to
 * whatever project a session happens to be looking at, so the OS temp
 * directory — wiped on reboot, fine to lose — is the right home for them.
 * The docs index is the opposite: one shared corpus, expensive to rebuild
 * (a Mistral embedding call per chunk) and barely changes day to day, so
 * losing it on every restart would mean re-embedding hundreds of documents
 * just to answer the first `search_docs` call of a new session.
 *
 * `DALUX_MCP_DOCS_DIR` overrides this directly; `DALUX_MCP_CACHE_DIR` (the
 * ephemeral-cache override above) is honoured too, so tests that redirect
 * the whole cache to a throwaway directory keep isolating the docs index
 * without extra setup. Absent both, this defaults to a directory under the
 * user's home rather than tmpdir.
 */
export function docsIndexRoot(): string {
  const configured = process.env.DALUX_MCP_DOCS_DIR ?? process.env.DALUX_MCP_CACHE_DIR;
  const base = configured ? path.resolve(configured) : path.join(homedir(), '.dalux-mcp');
  const dir = path.join(base, 'docs-index');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Directory holding a single temporary docs-repo index's manifest and per-document chunks/vectors. */
export function docsIndexDir(indexId: string): string {
  const dir = path.join(docsIndexRoot(), indexId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Path to the persisted clash-rule catalog (see ifc/ruleCatalog.ts): a small
 * JSON file of named clash rules — ifc-lite's built-in discipline-matrix
 * presets plus whatever custom rules a caller has saved.
 *
 * Persistent under the user's home directory for the same reason as
 * docsIndexRoot above: a rule library is meant to accumulate across sessions
 * and projects rather than be re-entered every restart. `DALUX_MCP_CACHE_DIR`
 * is honoured so tests can redirect it alongside the rest of the cache.
 */
export function clashRulesPath(): string {
  const configured = process.env.DALUX_MCP_CACHE_DIR;
  const base = configured ? path.resolve(configured) : path.join(homedir(), '.dalux-mcp');
  mkdirSync(base, { recursive: true });
  return path.join(base, 'clash-rules.json');
}

/**
 * Delete directories under `root` untouched for longer than `maxAgeMs`.
 *
 * Used for the disposable caches (consistency reports, the docs index). The
 * persistent store above is deliberately never pruned by age: dropping an index
 * is an explicit `drop_*_index` call.
 */
export function pruneStaleIndexes(maxAgeMs: number, now: number, root: string): string[] {
  const pruned: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return pruned;
  }
  for (const entry of entries) {
    const dir = path.join(root, entry);
    try {
      const stat = statSync(dir);
      if (!stat.isDirectory()) continue;
      if (now - stat.mtimeMs <= maxAgeMs) continue;
      rmSync(dir, { recursive: true, force: true });
      pruned.push(entry);
    } catch {
      // A concurrent build may have removed it already — nothing to do.
    }
  }
  return pruned;
}
