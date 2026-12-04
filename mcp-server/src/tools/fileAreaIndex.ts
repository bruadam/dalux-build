/**
 * Cross-document search: a local RAG index over a Dalux file area.
 *
 * `build_file_area_index` keeps one index per file area in the persistent local
 * store: the first call downloads, extracts and embeds the readable documents,
 * later calls only sync files that are new or revised in Dalux. A folder or
 * extension filter narrows what a call processes and what `search_file_area`
 * reads, never which index is used. The reasoning stays with the calling
 * agent — these tools return cited passages, not an answer.
 */

import { z } from 'zod';
import type { DaluxClient } from 'dalux-build-api';
import { withBackground } from '../rag/backgroundJobs';
import { buildIndex } from '../rag/build';
import { fileAreaIndexIdFor, folderSubtree, inScope, resolveScope } from '../rag/scope';
import { searchIndex, type IndexSearchOptions } from '../rag/search';
import { dropIndex, listIndexes, readManifest } from '../rag/store';

const scopeShape = {
  projectId: z.string(),
  fileAreaId: z.string().describe('The file area ID to index.'),
  folderId: z.string().optional().describe('Only process this folder in this call (omit for the whole file area).'),
  folderPath: z
    .string()
    .optional().describe('Folder path, e.g. "Files/4_Design". Alternative to folderId.'),
  recursive: z.boolean().optional().describe('Include subfolders of the chosen folder (default true).'),
  extensions: z
    .array(z.string())
    .optional()
    .describe('Extensions to index (default all supported).'),
  includeDrawings: z
    .boolean()
    .optional().describe('Include drawings (default true).'),
};

// ---------- build_file_area_index ----------

export const buildFileAreaIndexInput = z.object({
  ...scopeShape,
  maxFiles: z
    .number()
    .int()
    .min(1)
    .max(2000)
    .optional().describe('Max files per call (default 250).'),
  maxFileSizeMb: z.number().min(1).max(500).optional().describe('Skip files larger than this (default 60 MB).'),
  timeBudgetSeconds: z
    .number()
    .int()
    .min(10)
    .max(900)
    .optional().describe('Time budget per call (default 120).'),
  refresh: z.boolean().optional().describe('Re-process every document, even unchanged ones.'),
  background: z
    .boolean()
    .optional()
    .describe('Build the whole file area in a separate local process and return at once (use for a large first build).'),
});
export type BuildFileAreaIndexInput = z.infer<typeof buildFileAreaIndexInput>;

export async function buildFileAreaIndex(client: DaluxClient, args: BuildFileAreaIndexInput) {
  const scope = await resolveScope(client, args);
  const report = await buildIndex(client, scope, {
    maxFiles: args.maxFiles,
    maxFileSizeMb: args.maxFileSizeMb,
    timeBudgetSeconds: args.timeBudgetSeconds,
    refresh: args.refresh,
  });

  return {
    ...report,
    // Skip lists can run to thousands of files; the agent needs the shape of
    // what was left out, not every name (buildIndex already groups them).
    failed: report.failed.slice(0, 20),
    nextStep: report.complete
      ? `Search it with search_file_area (indexId "${report.indexId}"). Call build_file_area_index again later to pick up new or revised files only.`
      : `Call build_file_area_index again with the same arguments to index the remaining files` +
        (report.filesPending > 200
          ? ', or once with background: true to index them all in a separate process without blocking the chat.'
          : '.'),
  };
}

/** The tool handler: a background build of the whole file area, or one foreground pass. */
export const buildFileAreaIndexTool = withBackground(
  (args: BuildFileAreaIndexInput) => ({
    kind: 'files',
    projectId: args.projectId,
    fileAreaId: args.fileAreaId,
    maxFileSizeMb: args.maxFileSizeMb,
    refresh: args.refresh,
  }),
  buildFileAreaIndex,
);

// ---------- search_file_area ----------

export const searchFileAreaInput = z.object({
  query: z.string().describe('Natural-language query.'),
  indexId: z
    .string()
    .optional().describe('From build_file_area_index; or give the scope instead.'),
  projectId: z.string().optional().describe('Or address the index by project + file area.'),
  fileAreaId: z.string().optional(),
  folderId: z.string().optional().describe('Only this folder.'),
  folderPath: z.string().optional(),
  recursive: z.boolean().optional().describe('Include subfolders (default true).'),
  extensions: z.array(z.string()).optional().describe('Only these extensions.'),
  includeDrawings: z.boolean().optional().describe('Default true.'),
  topK: z.number().int().min(1).max(50).optional().describe('Max passages to return (default 8).'),
  perFileLimit: z
    .number()
    .int()
    .min(1)
    .max(20)
    .nullable()
    .optional()
    .describe('Max passages from any one document (default 3; null for no cap).'),
  fileNameContains: z.string().optional().describe('Only search documents whose name contains this text.'),
  fileIds: z.array(z.string()).optional().describe('Only search these documents.'),
});
export type SearchFileAreaInput = z.infer<typeof searchFileAreaInput>;

export async function searchFileArea(client: DaluxClient, args: SearchFileAreaInput) {
  const narrowed =
    args.folderId !== undefined ||
    args.folderPath !== undefined ||
    args.extensions !== undefined ||
    args.includeDrawings === false;

  let indexId = args.indexId;
  let projectId = args.projectId;
  let fileAreaId = args.fileAreaId;
  if (indexId && narrowed && (!projectId || !fileAreaId)) {
    // The index knows its own file area; a folder filter needs it to resolve the subtree.
    const scope = readManifest(indexId)?.scope;
    projectId ??= scope?.projectId;
    fileAreaId ??= scope?.fileAreaId;
  }
  if (!indexId) {
    if (!projectId || !fileAreaId) {
      throw new Error('Pass either indexId, or projectId + fileAreaId to address the index.');
    }
    indexId = fileAreaIndexIdFor(projectId, fileAreaId);
  }

  let include: IndexSearchOptions['include'];
  if (narrowed && projectId && fileAreaId) {
    const scope = await resolveScope(client, {
      projectId,
      fileAreaId,
      folderId: args.folderId,
      folderPath: args.folderPath,
      recursive: args.recursive,
      extensions: args.extensions,
      includeDrawings: args.includeDrawings,
    });
    const subtree = await folderSubtree(client, scope);
    include = (entry) => inScope(entry, scope, subtree);
  }

  const result = await searchIndex(indexId, args.query, {
    topK: args.topK,
    perFileLimit: args.perFileLimit,
    fileNameContains: args.fileNameContains,
    fileIds: args.fileIds,
    include,
  });

  const manifest = readManifest(indexId);
  return {
    ...result,
    matches: result.matches.map((match) => ({
      fileId: match.fileId,
      fileName: match.fileName,
      location: match.location,
      page: match.page,
      text: match.text,
      score: Number(match.score.toFixed(4)),
    })),
    indexedFiles: manifest ? Object.keys(manifest.files).length : 0,
    indexUpdatedAt: manifest?.updatedAt,
  };
}

// ---------- list_file_area_indexes ----------

export const listFileAreaIndexesInput = z.object({});
export type ListFileAreaIndexesInput = z.infer<typeof listFileAreaIndexesInput>;

export async function listFileAreaIndexes() {
  return { indexes: listIndexes() };
}

// ---------- drop_file_area_index ----------

export const dropFileAreaIndexInput = z.object({
  indexId: z.string(),
});
export type DropFileAreaIndexInput = z.infer<typeof dropFileAreaIndexInput>;

export async function dropFileAreaIndex(_client: DaluxClient, args: DropFileAreaIndexInput) {
  const dropped = dropIndex(args.indexId);
  return {
    dropped,
    message: dropped
      ? `Deleted the local index "${args.indexId}". Nothing in Dalux was changed.`
      : `No index "${args.indexId}" on this server.`,
  };
}
