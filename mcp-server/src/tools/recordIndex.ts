/**
 * Search over a project's quality and form records: test plans (control
 * plans), inspection plans, their items and registrations, and forms.
 *
 * `build_record_index` keeps one index per project in the persistent local
 * store. The first call embeds every record; later calls only re-embed records
 * that changed in Dalux and drop the ones that were deleted.
 * `search_record_index` returns cited passages; the reasoning stays with the
 * calling agent.
 */

import { z } from 'zod';
import type { DaluxClient } from 'dalux-build-api';
import { withBackground } from '../rag/backgroundJobs';
import {
  RECORD_KIND_NAMES,
  buildRecordIndex as runBuildRecordIndex,
  readRecordManifest,
  recordIndexIdFor,
  searchRecordIndex as runSearchRecordIndex,
  type RecordKind,
} from '../rag/records';

const kindsShape = z
  .array(z.enum(RECORD_KIND_NAMES as [RecordKind, ...RecordKind[]]))
  .optional();

// ---------- build_record_index ----------

export const buildRecordIndexInput = z.object({
  projectId: z.string(),
  kinds: kindsShape.describe('Kinds to sync (default all).'),
  refresh: z.boolean().optional().describe('Re-process unchanged records too.'),
  background: z.boolean().optional().describe('Build all kinds in a separate local process and return at once.'),
});
export type BuildRecordIndexInput = z.infer<typeof buildRecordIndexInput>;

export async function buildRecordIndex(client: DaluxClient, args: BuildRecordIndexInput) {
  const report = await runBuildRecordIndex(client, args.projectId, args.kinds ?? RECORD_KIND_NAMES, {
    refresh: args.refresh,
  });
  return {
    ...report,
    nextStep:
      `Search it with search_record_index (projectId "${args.projectId}"). ` +
      'Call build_record_index again later to pick up new or changed records only.',
  };
}

export const buildRecordIndexTool = withBackground(
  (args: BuildRecordIndexInput) => ({ kind: 'records', projectId: args.projectId, refresh: args.refresh }),
  buildRecordIndex,
);

// ---------- search_record_index ----------

export const searchRecordIndexInput = z.object({
  query: z.string().describe('Natural-language query.'),
  projectId: z.string().optional(),
  indexId: z.string().optional().describe('Or give projectId.'),
  kinds: kindsShape.describe('Only these kinds.'),
  topK: z.number().int().min(1).max(50).optional().describe('Max passages to return (default 10).'),
  perRecordLimit: z
    .number()
    .int()
    .min(1)
    .max(20)
    .nullable()
    .optional()
    .describe('Max passages per record (default 2; null for no cap).'),
});
export type SearchRecordIndexInput = z.infer<typeof searchRecordIndexInput>;

export async function searchRecordIndex(_client: DaluxClient, args: SearchRecordIndexInput) {
  const indexId = args.indexId ?? (args.projectId ? recordIndexIdFor(args.projectId) : undefined);
  if (!indexId) throw new Error('Pass either indexId, or projectId to address the index.');

  const result = await runSearchRecordIndex(indexId, args.query, {
    kinds: args.kinds,
    topK: args.topK,
    perRecordLimit: args.perRecordLimit,
  });
  const manifest = readRecordManifest(indexId);
  return {
    ...result,
    matches: result.matches.map((match) => ({ ...match, score: Number(match.score.toFixed(4)) })),
    indexedKinds: manifest?.kinds ?? {},
    indexUpdatedAt: manifest?.updatedAt,
  };
}
