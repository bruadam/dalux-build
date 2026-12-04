/**
 * Incremental sync of a file-area index in the persistent store.
 *
 * There is one index per (project, file area). The first build downloads,
 * extracts and embeds every readable document once; every later build lists the
 * file area, re-processes only the files whose revision changed (new uploads,
 * new revisions), and drops files that were deleted in Dalux. A folder,
 * extension or drawing filter limits which files *this* call processes, but
 * they land in the same index, so a later whole-area build reuses them.
 *
 * Designed to be called repeatedly: each pass works within a time budget, so a
 * 400-document file area is indexed over several tool calls instead of one that
 * blows the host's timeout.
 */

import { rmSync, statSync } from 'node:fs';
import path from 'node:path';
import type { DaluxClient } from 'dalux-build-api';
import { ragIndexDir, ragSourceDir } from '../cachePaths';
import { pool } from '../concurrency';
import { extractDocument } from '../extract';
import { semanticRankingWarning } from '../mistral';
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL, embedTexts, embeddingsAvailable } from '../search/rank';
import {
  fileAreaIndexIdFor,
  folderSubtree,
  inScope,
  listIndexableFiles,
  wholeAreaScope,
  type IndexScope,
  type IndexableFile,
} from './scope';
import {
  MANIFEST_VERSION,
  MAX_FAILED_ATTEMPTS,
  deleteDocument,
  readManifest,
  summarizeSkips,
  writeDocument,
  writeManifest,
  type FailedFile,
  type IndexManifest,
  type SkipSummary,
} from './store';
import { withIndexLock } from './storeIo';

/** Guard against one enormous document dominating the index (and the embedding bill). */
const MAX_CHUNKS_PER_FILE = 1500;

/**
 * How often the manifest is written mid-pass.
 *
 * Without this, a build killed part-way through (the host restarting the
 * server, the user cancelling) leaves documents on disk that no manifest
 * mentions, and the next call re-indexes the whole scope from zero.
 */
const MANIFEST_FLUSH_EVERY = 10;

export interface BuildOptions {
  /** Upper bound on files indexed in this pass (not on the index as a whole). */
  maxFiles?: number;
  maxFileSizeMb?: number;
  timeBudgetSeconds?: number;
  /** Re-extract and re-embed every file, ignoring the cached revisions. */
  refresh?: boolean;
  concurrency?: number;
}

export interface BuildReport {
  indexId: string;
  scope: IndexScope;
  /** False when the time/file budget ran out — call the tool again to continue. */
  complete: boolean;
  mode: 'embeddings' | 'lexical';
  /** Readable files in the requested scope (the whole area unless narrowed). */
  filesInScope: number;
  /** Documents the file-area index holds in total, across every scope built so far. */
  filesInIndex: number;
  filesIndexedThisPass: number;
  filesReused: number;
  filesPending: number;
  filesRemoved: number;
  totalChunks: number;
  skipped: SkipSummary[];
  failed: FailedFile[];
  warnings: string[];
  elapsedSeconds: number;
}

/** Download one file of `scope` into `directory`, returning the local path. */
export async function downloadSource(
  client: DaluxClient,
  scope: IndexScope,
  directory: string,
  file: IndexableFile,
): Promise<string> {
  // The API-provided name is never used as a path component: a file named
  // "../../etc/passwd.pdf" would otherwise write outside the index directory.
  const localName = `${file.fileId.replace(/[^A-Za-z0-9._-]/g, '_')}${path.extname(file.fileName).toLowerCase()}`;

  if (file.downloadLink) {
    return client.files.downloadFileFromLink(file.downloadLink, localName, directory);
  }

  const result = await client.files.getFile(scope.projectId, scope.fileAreaId, file.fileId, {
    download: true,
    savePath: directory,
  });
  const downloaded = (result as { downloadedFilePath?: string } | string);
  if (typeof downloaded === 'string' || !downloaded.downloadedFilePath) {
    throw new Error(typeof downloaded === 'string' ? downloaded : 'Dalux returned no download link for this file.');
  }
  return downloaded.downloadedFilePath;
}

export async function buildIndex(
  client: DaluxClient,
  scope: IndexScope,
  options: BuildOptions = {},
): Promise<BuildReport> {
  const indexId = fileAreaIndexIdFor(scope.projectId, scope.fileAreaId);
  return withIndexLock(ragIndexDir(indexId), `the index of file area ${scope.fileAreaId}`, () =>
    syncIndex(client, scope, indexId, options),
  );
}

async function syncIndex(
  client: DaluxClient,
  scope: IndexScope,
  indexId: string,
  options: BuildOptions,
): Promise<BuildReport> {
  const startedAt = Date.now();
  const maxFiles = options.maxFiles ?? 250;
  const maxFileSizeBytes = (options.maxFileSizeMb ?? 60) * 1024 * 1024;
  const budgetMs = (options.timeBudgetSeconds ?? 120) * 1000;
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 4, 8));

  const area = wholeAreaScope(scope.projectId, scope.fileAreaId);
  const warnings: string[] = [];
  const useEmbeddings = embeddingsAvailable();

  const existing = readManifest(indexId);
  const manifest: IndexManifest = existing ?? {
    version: MANIFEST_VERSION,
    indexId,
    scope: area,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    embedding: useEmbeddings ? { model: EMBEDDING_MODEL, dimensions: EMBEDDING_DIMENSIONS } : null,
    files: {},
    skipped: [],
    failed: [],
  };

  // A refresh (asked for, or forced by an embedding change) can take several
  // budgeted passes. It is recorded in the manifest as the list of documents
  // still to re-process rather than applied per call, so passes 2..n continue
  // the refresh instead of either restarting it or forgetting the documents
  // pass 1 did not reach.
  const startRefresh = () => {
    manifest.refreshPending ??= Object.keys(manifest.files);
  };
  if (options.refresh) startRefresh();
  if (existing?.embedding && useEmbeddings && existing.embedding.model !== EMBEDDING_MODEL) {
    for (const id of Object.keys(manifest.files)) {
      deleteDocument(indexId, id);
    }
    manifest.files = {};
    warnings.push('Embedding model changed — re-embedding the index with Mistral.');
  }
  // An index built without a key holds no vectors; once a key appears, the
  // documents have to be re-embedded before semantic search can use them.
  if (existing && useEmbeddings && !existing.embedding) {
    startRefresh();
    warnings.push('Semantic ranking is now on — re-embedding the index so semantic search can use it.');
  }
  const stale = new Set(manifest.refreshPending ?? []);
  const rankingWarning = semanticRankingWarning(Boolean(existing?.embedding));
  if (rankingWarning) warnings.push(rankingWarning);
  if (useEmbeddings) {
    manifest.embedding = { model: EMBEDDING_MODEL, dimensions: EMBEDDING_DIMENSIONS };
  }

  // The whole area is listed on every pass (metadata only, no downloads): it is
  // what tells a deleted file from one merely outside the requested folder.
  const { files: areaFiles, skipped } = await listIndexableFiles(client, area);
  const subtree = await folderSubtree(client, scope);
  const files = areaFiles.filter((file) => inScope(file, scope, subtree));
  manifest.scope = area;
  manifest.skipped = summarizeSkips(skipped);

  const liveIds = new Set(areaFiles.map((file) => file.fileId));
  let filesRemoved = 0;
  for (const fileId of Object.keys(manifest.files)) {
    if (liveIds.has(fileId)) continue;
    deleteDocument(indexId, fileId);
    delete manifest.files[fileId];
    filesRemoved += 1;
  }
  // A file moved to another folder (or renamed) keeps its revision, so it is
  // not re-embedded — but search filters on folder and name, so those follow.
  for (const file of areaFiles) {
    const entry = manifest.files[file.fileId];
    if (!entry || entry.revisionKey !== file.revisionKey) continue;
    entry.folderId = file.folderId;
    entry.fileType = file.fileType;
    entry.fileName = file.fileName;
  }

  // A failed file is retried on later passes (download rate limits and dropped
  // connections are common and transient), but only MAX_FAILED_ATTEMPTS times
  // per revision: a file that is really unreadable (corrupt, password-protected,
  // an .xlsx that is a renamed .xls) then waits for a new revision, so the index
  // can still report itself complete.
  const needsWork = (file: IndexableFile, failures: Map<string, FailedFile>): boolean => {
    const entry = manifest.files[file.fileId];
    if (entry && entry.revisionKey === file.revisionKey) return stale.has(file.fileId);
    const failure = failures.get(file.fileId);
    return !failure || failure.revisionKey !== file.revisionKey || (failure.attempts ?? 1) < MAX_FAILED_ATTEMPTS;
  };
  const failedBefore = new Map(manifest.failed.map((entry) => [entry.fileId, entry]));
  const dirty = files.filter((file) => needsWork(file, failedBefore));
  const budgeted = dirty.slice(0, maxFiles);

  const failed: FailedFile[] = [];
  const sizeSkipped: { fileId: string; fileName: string; reason: string }[] = [];
  const writtenThisPass = new Set<string>();
  // The vector files are a flat array of floats, so reading them back depends on
  // knowing the width. It is recorded from what the API actually returned rather
  // than assumed, so pointing the embedding configuration at another model cannot silently
  // produce vectors that are re-read at the wrong stride.
  let observedDimensions: number | null = null;
  let indexedThisPass = 0;

  const outOfTime = () => Date.now() - startedAt > budgetMs;

  await pool(budgeted, concurrency, outOfTime, async (file) => {
    // Whatever happens to it below (re-indexed, skipped, failed), this file has
    // had its turn in the refresh; it must not keep the refresh open forever.
    stale.delete(file.fileId);
    if (file.fileSize !== null && file.fileSize > maxFileSizeBytes) {
      sizeSkipped.push({
        fileId: file.fileId,
        fileName: file.fileName,
        reason: `file is ${(file.fileSize / 1024 / 1024).toFixed(1)} MB, above the ${(maxFileSizeBytes / 1024 / 1024).toFixed(0)} MB limit`,
      });
      return;
    }

    let localPath: string | null = null;
    try {
      localPath = await downloadSource(client, scope, ragSourceDir(indexId), file);
      if (statSync(localPath).size > maxFileSizeBytes) {
        sizeSkipped.push({
          fileId: file.fileId,
          fileName: file.fileName,
          reason: `downloaded file exceeds the ${(maxFileSizeBytes / 1024 / 1024).toFixed(0)} MB limit`,
        });
        return;
      }

      const extraction = await extractDocument(localPath, file.fileName);
      let chunks = extraction.chunks;
      let note = extraction.note;
      if (chunks.length > MAX_CHUNKS_PER_FILE) {
        chunks = chunks.slice(0, MAX_CHUNKS_PER_FILE);
        note = [note, `Only the first ${MAX_CHUNKS_PER_FILE} chunks of this file were indexed.`]
          .filter(Boolean)
          .join(' ');
      }

      const vectors = useEmbeddings && chunks.length ? await embedTexts(chunks.map((c) => c.text)) : null;
      if (vectors?.length) observedDimensions = vectors[0].length;

      writeDocument(
        indexId,
        { fileId: file.fileId, fileName: file.fileName, format: extraction.format, note, chunks },
        vectors,
      );
      writtenThisPass.add(file.fileId);
      manifest.files[file.fileId] = {
        fileName: file.fileName,
        folderId: file.folderId,
        fileType: file.fileType,
        revisionKey: file.revisionKey,
        format: extraction.format,
        chunkCount: chunks.length,
        note,
        indexedAt: new Date().toISOString(),
      };
      indexedThisPass += 1;
      if (indexedThisPass % MANIFEST_FLUSH_EVERY === 0) {
        manifest.updatedAt = new Date().toISOString();
        writeManifest(manifest);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const previous = failedBefore.get(file.fileId);
      failed.push({
        fileId: file.fileId,
        fileName: file.fileName,
        revisionKey: file.revisionKey,
        error: message,
        attempts: previous?.revisionKey === file.revisionKey ? (previous.attempts ?? 1) + 1 : 1,
      });
    } finally {
      // The originals are re-downloadable and only needed for extraction;
      // keeping them would triple the size of a "temporary" index.
      if (localPath) rmSync(localPath, { force: true });
    }
  });

  if (observedDimensions !== null && manifest.embedding) {
    if (manifest.embedding.dimensions !== observedDimensions) {
      // A different embedding width than the stored vectors: everything indexed
      // before this pass is now unreadable, so it is dropped and re-indexed on
      // the next call rather than being scored against mismatched vectors.
      for (const fileId of Object.keys(manifest.files)) {
        if (writtenThisPass.has(fileId)) continue;
        deleteDocument(indexId, fileId);
        delete manifest.files[fileId];
      }
      warnings.push(
        `The embedding model now returns ${observedDimensions}-dimensional vectors instead of ${manifest.embedding.dimensions} — previously indexed documents were dropped and will be re-embedded.`,
      );
    }
    manifest.embedding = { model: EMBEDDING_MODEL, dimensions: observedDimensions };
  }

  // Failures from earlier passes are kept (for files still in scope) alongside
  // this pass's, so the manifest always describes the whole index.
  const retried = new Set(failed.map((entry) => entry.fileId));
  manifest.failed = [
    // A file indexed on a retry is no longer failed.
    ...manifest.failed.filter(
      (entry) => liveIds.has(entry.fileId) && !retried.has(entry.fileId) && !writtenThisPass.has(entry.fileId),
    ),
    ...failed,
  ];

  // Pending = still needs work by the same rule that picked this pass's files:
  // new, revised in Dalux since it was indexed, or stale under a refresh.
  const failedAfter = new Map(manifest.failed.map((entry) => [entry.fileId, entry]));
  const skippedIds = new Set(sizeSkipped.map((entry) => entry.fileId));
  const filesPending = files.filter((file) => !skippedIds.has(file.fileId) && needsWork(file, failedAfter)).length;

  // The refresh is over once every document it covered was re-processed (or
  // has left the file area).
  if (manifest.refreshPending) {
    const remaining = [...stale].filter((fileId) => Object.hasOwn(manifest.files, fileId));
    if (remaining.length) manifest.refreshPending = remaining;
    else delete manifest.refreshPending;
  }

  manifest.updatedAt = new Date().toISOString();
  writeManifest(manifest);

  const totalChunks = Object.values(manifest.files).reduce((total, entry) => total + entry.chunkCount, 0);
  const complete = filesPending === 0;
  if (!complete) {
    warnings.push(
      `${filesPending} file(s) still to index — call build_file_area_index again with the same arguments to continue.`,
    );
  }

  return {
    indexId,
    scope,
    complete,
    mode: useEmbeddings ? 'embeddings' : 'lexical',
    filesInScope: files.length,
    filesInIndex: Object.keys(manifest.files).length,
    filesIndexedThisPass: indexedThisPass,
    filesReused: files.length - dirty.length,
    filesPending,
    filesRemoved,
    totalChunks,
    skipped: summarizeSkips([...skipped, ...sizeSkipped]),
    failed: manifest.failed,
    warnings,
    elapsedSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
  };
}
