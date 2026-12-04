/**
 * Local RAG index over a project's quality and form records: test plans
 * (control plans), their items and registrations, inspection plans, their items
 * and registrations, and forms. One index per project, in the persistent store
 * (cachePaths.storeRoot), the record-side sibling of rag/taskStore.ts.
 *
 *   <store>/records/<indexId>/manifest.json         project, per-record revisions
 *   <store>/records/<indexId>/records/<key>.json    one record's chunks
 *   <store>/records/<indexId>/records/<key>.vec     its embeddings, Float32 little-endian
 *
 * These records are structured JSON whose shape varies by endpoint and is only
 * loosely typed here, so a record is rendered generically: one line per leaf
 * field (`path: value`). Each sync lists every record of the requested kinds,
 * re-embeds only records whose JSON changed, and drops the ones Dalux no longer
 * returns. Nothing is downloaded and nothing in Dalux is modified.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DaluxClient } from 'dalux-build-api';
import { recordIndexDir, recordIndexRoot } from '../cachePaths';
import { collectAllDaluxItems } from '../daluxPagination';
import { CHUNK_OVERLAP, CHUNK_SIZE, packLines } from '../extract/chunk';
import { semanticRankingWarning } from '../mistral';
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  bm25Scores,
  cosineSimilarity,
  embedTexts,
  embeddingsAvailable,
  type RankMode,
} from '../search/rank';
import { withIndexLock, writeJsonAtomic } from './storeIo';

// ---------- kinds ----------

type ListPage = { items?: unknown[] | null; links?: { rel?: string | null; href?: string | null }[] | null; metadata?: { totalRemainingItems?: number | null } | null };
type Lister = (client: DaluxClient, projectId: string, params: Record<string, unknown>) => Promise<unknown>;

interface RecordKindSpec {
  label: string;
  /** Fields that identify a record; the present ones are joined. A record with none is keyed by its content. */
  idKeys: string[];
  list: Lister;
}

/** Keyed by the kind name the tools take. Id fields follow this repo's client models. */
export const RECORD_KINDS = {
  testPlans: {
    label: 'Test plan',
    idKeys: ['testPlanId'],
    list: (client, projectId, params) => client.testPlans.listTestPlans(projectId, params, true),
  },
  testPlanItems: {
    label: 'Test plan item',
    idKeys: ['testPlanItemId'],
    list: (client, projectId, params) => client.testPlans.listTestPlanItems(projectId, params, true),
  },
  testPlanRegistrations: {
    label: 'Test plan registration',
    idKeys: ['testPlanItemZoneId', 'testPlanItemId', 'formId', 'taskId'],
    list: (client, projectId, params) => client.testPlans.listTestPlanRegistrations(projectId, params, true),
  },
  inspectionPlans: {
    label: 'Inspection plan',
    idKeys: ['inspectionPlanId'],
    list: (client, projectId, params) => client.inspectionPlans.listInspectionPlans(projectId, params, true),
  },
  inspectionPlanItems: {
    label: 'Inspection plan item',
    idKeys: ['inspectionPlanItemId'],
    list: (client, projectId, params) => client.inspectionPlans.listInspectionPlanItems(projectId, params, true),
  },
  inspectionPlanRegistrations: {
    label: 'Inspection plan registration',
    idKeys: ['inspectionPlanItemZoneId', 'inspectionPlanItemId', 'formId', 'taskId'],
    list: (client, projectId, params) =>
      client.inspectionPlans.listInspectionPlanRegistrations(projectId, params, true),
  },
  forms: {
    label: 'Form',
    idKeys: ['formId'],
    list: (client, projectId, params) => client.forms.getProjectForms(projectId, params),
  },
} as const satisfies Record<string, RecordKindSpec>;

export type RecordKind = keyof typeof RECORD_KINDS;
export const RECORD_KIND_NAMES = Object.keys(RECORD_KINDS) as RecordKind[];

function unwrap(item: unknown): Record<string, unknown> {
  const record = (item ?? {}) as Record<string, unknown>;
  const data = record.data;
  return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : record;
}

async function listRecords(client: DaluxClient, kind: RecordKind, projectId: string): Promise<Record<string, unknown>[]> {
  const spec: RecordKindSpec = RECORD_KINDS[kind];
  const items = await collectAllDaluxItems(async (params) => {
    const response = await spec.list(client, projectId, params);
    return (Array.isArray(response) ? { items: response } : response) as ListPage;
  });
  return items.map(unwrap);
}

// ---------- rendering ----------

/** Fields that carry no searchable meaning (API navigation). */
const SKIP_KEYS = new Set(['links']);
const MAX_LINES_PER_RECORD = 400;
const MAX_CHUNKS_PER_RECORD = 30;

const TITLE_KEYS = ['number', 'name', 'subject', 'heading', 'title', 'status'];

function scalar(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
}

function flatten(value: unknown, prefix: string, lines: string[]): void {
  if (lines.length >= MAX_LINES_PER_RECORD) return;
  const leaf = scalar(value);
  if (leaf !== null) {
    lines.push(`${prefix}: ${leaf}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => flatten(item, `${prefix}[${i}]`, lines));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (SKIP_KEYS.has(key)) continue;
      flatten(child, prefix ? `${prefix}.${key}` : key, lines);
    }
  }
}

export function recordTitle(kind: RecordKind, data: Record<string, unknown>): string {
  const parts = TITLE_KEYS.map((key) => scalar(data[key])).filter((part): part is string => part !== null);
  return parts.length ? parts.slice(0, 3).join(' · ') : RECORD_KINDS[kind].label;
}

export function renderRecordLines(kind: RecordKind, data: Record<string, unknown>): string[] {
  const lines = [`${RECORD_KINDS[kind].label}: ${recordTitle(kind, data)}`];
  flatten(data, '', lines);
  return lines;
}

export function recordIdFor(kind: RecordKind, data: Record<string, unknown>): string {
  const spec: RecordKindSpec = RECORD_KINDS[kind];
  const parts = spec.idKeys.map((key) => scalar(data[key])).filter((part): part is string => part !== null);
  if (parts.length) return parts.join('/');
  return `content-${hash(JSON.stringify(data))}`;
}

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

// ---------- store ----------

export const RECORD_MANIFEST_VERSION = 1;

export interface RecordChunk {
  location: string;
  text: string;
}

export interface RecordManifestEntry {
  kind: RecordKind;
  recordId: string;
  title: string;
  revisionKey: string;
  chunkCount: number;
  indexedAt: string;
}

export interface RecordIndexManifest {
  version: number;
  indexId: string;
  projectId: string;
  createdAt: string;
  updatedAt: string;
  embedding: { model: string; dimensions: number } | null;
  /** When each kind was last synced, and how many records it had. */
  kinds: Partial<Record<RecordKind, { syncedAt: string; count: number }>>;
  /** Keyed by `${kind}:${recordId}`. */
  records: Record<string, RecordManifestEntry>;
}

export function recordIndexIdFor(projectId: string): string {
  return hash(`records:${projectId}`);
}

function recordsDir(indexId: string): string {
  const dir = path.join(recordIndexDir(indexId), 'records');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Record keys contain API ids and slashes; the file name is a hash of the key. */
function fileBase(indexId: string, key: string): string {
  return path.join(recordsDir(indexId), hash(key));
}

function manifestPath(indexId: string): string {
  return path.join(recordIndexDir(indexId), 'manifest.json');
}

export function readRecordManifest(indexId: string): RecordIndexManifest | null {
  const file = manifestPath(indexId);
  if (!existsSync(file)) return null;
  try {
    const manifest = JSON.parse(readFileSync(file, 'utf-8')) as RecordIndexManifest;
    return manifest.version === RECORD_MANIFEST_VERSION ? manifest : null;
  } catch {
    return null;
  }
}

function writeRecord(indexId: string, key: string, chunks: RecordChunk[], vectors: number[][] | null): void {
  const base = fileBase(indexId, key);
  writeFileSync(`${base}.json`, JSON.stringify({ key, chunks }), 'utf-8');
  if (vectors?.length) {
    const flat = new Float32Array(vectors.length * vectors[0].length);
    vectors.forEach((vector, i) => flat.set(vector, i * vectors[0].length));
    writeFileSync(`${base}.vec`, Buffer.from(flat.buffer));
  } else {
    rmSync(`${base}.vec`, { force: true });
  }
}

function readRecordChunks(indexId: string, key: string): RecordChunk[] | null {
  const file = `${fileBase(indexId, key)}.json`;
  if (!existsSync(file)) return null;
  try {
    return (JSON.parse(readFileSync(file, 'utf-8')) as { chunks: RecordChunk[] }).chunks;
  } catch {
    return null;
  }
}

function readRecordVectors(indexId: string, key: string, dimensions: number): Float32Array[] | null {
  const file = `${fileBase(indexId, key)}.vec`;
  if (!existsSync(file)) return null;
  // Copy: a pooled Buffer's byteOffset may not be 4-byte aligned.
  const floats = new Float32Array(Uint8Array.from(readFileSync(file)).buffer);
  const out: Float32Array[] = [];
  for (let start = 0; start + dimensions <= floats.length; start += dimensions) {
    out.push(floats.subarray(start, start + dimensions));
  }
  return out;
}

function deleteRecord(indexId: string, key: string): void {
  const base = fileBase(indexId, key);
  rmSync(`${base}.json`, { force: true });
  rmSync(`${base}.vec`, { force: true });
}

export function dropRecordIndex(indexId: string): boolean {
  const dir = path.join(recordIndexRoot(), indexId.replace(/[^A-Za-z0-9._-]/g, '_'));
  if (!existsSync(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}

function directorySize(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    try {
      total += entry.isDirectory() ? directorySize(full) : statSync(full).size;
    } catch {
      // Raced with a concurrent build.
    }
  }
  return total;
}

export function listRecordIndexes() {
  let entries: string[];
  try {
    entries = readdirSync(recordIndexRoot());
  } catch {
    return [];
  }
  return entries
    .map((indexId) => readRecordManifest(indexId))
    .filter((manifest): manifest is RecordIndexManifest => manifest !== null)
    .map((manifest) => ({
      indexId: manifest.indexId,
      projectId: manifest.projectId,
      kinds: manifest.kinds,
      recordCount: Object.keys(manifest.records).length,
      chunkCount: Object.values(manifest.records).reduce((total, entry) => total + entry.chunkCount, 0),
      updatedAt: manifest.updatedAt,
      mode: manifest.embedding ? ('embeddings' as const) : ('lexical' as const),
      sizeBytes: directorySize(recordIndexDir(manifest.indexId)),
    }))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

// ---------- build ----------

export interface RecordBuildReport {
  indexId: string;
  projectId: string;
  mode: RankMode;
  kinds: Partial<Record<RecordKind, { records: number; indexed: number; reused: number; removed: number }>>;
  recordsIndexed: number;
  recordsReused: number;
  recordsRemoved: number;
  totalRecords: number;
  totalChunks: number;
  warnings: string[];
  elapsedSeconds: number;
}

interface DirtyRecord {
  key: string;
  entry: RecordManifestEntry;
  chunks: RecordChunk[];
}

function chunkRecord(lines: string[]): RecordChunk[] {
  let packed = packLines(lines, CHUNK_SIZE, CHUNK_OVERLAP);
  if (packed.length > MAX_CHUNKS_PER_RECORD) packed = packed.slice(0, MAX_CHUNKS_PER_RECORD);
  return packed.map((chunk) => ({
    location: chunk.firstLine === chunk.lastLine ? `field ${chunk.firstLine + 1}` : `fields ${chunk.firstLine + 1}-${chunk.lastLine + 1}`,
    text: chunk.text,
  }));
}

export async function buildRecordIndex(
  client: DaluxClient,
  projectId: string,
  kinds: readonly RecordKind[] = RECORD_KIND_NAMES,
  options: { refresh?: boolean } = {},
): Promise<RecordBuildReport> {
  const indexId = recordIndexIdFor(projectId);
  return withIndexLock(recordIndexDir(indexId), `the record index of project ${projectId}`, () =>
    syncRecordIndex(client, projectId, indexId, kinds, options.refresh ?? false),
  );
}

async function syncRecordIndex(
  client: DaluxClient,
  projectId: string,
  indexId: string,
  kinds: readonly RecordKind[],
  refreshRequested: boolean,
): Promise<RecordBuildReport> {
  const startedAt = Date.now();
  const warnings: string[] = [];
  const useEmbeddings = embeddingsAvailable();
  const now = () => new Date().toISOString();

  const existing = readRecordManifest(indexId);
  const manifest: RecordIndexManifest = existing ?? {
    version: RECORD_MANIFEST_VERSION,
    indexId,
    projectId,
    createdAt: now(),
    updatedAt: now(),
    embedding: useEmbeddings ? { model: EMBEDDING_MODEL, dimensions: EMBEDDING_DIMENSIONS } : null,
    kinds: {},
    records: {},
  };

  let refresh = refreshRequested;
  if (existing?.embedding && useEmbeddings && existing.embedding.model !== EMBEDDING_MODEL) {
    for (const key of Object.keys(manifest.records)) deleteRecord(indexId, key);
    manifest.records = {};
    manifest.kinds = {};
    refresh = true;
    warnings.push('Embedding model changed — re-embedding the index with Mistral.');
  }
  if (existing && useEmbeddings && !existing.embedding) {
    // Marked per record rather than as a flag for this call: kinds not synced
    // now must still be re-embedded whenever they are synced next.
    for (const entry of Object.values(manifest.records)) entry.revisionKey = '';
    warnings.push('Semantic ranking is now on — re-embedding the index so semantic search can use it.');
  }
  const rankingWarning = semanticRankingWarning(Boolean(existing?.embedding));
  if (rankingWarning) warnings.push(rankingWarning);
  if (useEmbeddings) manifest.embedding = { model: EMBEDDING_MODEL, dimensions: EMBEDDING_DIMENSIONS };

  const perKind: RecordBuildReport['kinds'] = {};
  const dirty: DirtyRecord[] = [];
  let recordsRemoved = 0;

  for (const kind of kinds) {
    let records: Record<string, unknown>[];
    try {
      records = await listRecords(client, kind, projectId);
    } catch (err) {
      // A module the project does not use (or the key may not read) fails on
      // its own; the kind's existing records are kept, not treated as deleted.
      warnings.push(`${kind}: not synced — ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    const live = new Set<string>();
    let indexed = 0;
    let reused = 0;
    for (const data of records) {
      const recordId = recordIdFor(kind, data);
      const key = `${kind}:${recordId}`;
      // Two records with the same id fields (an incomplete id) would overwrite
      // each other; the content hash keeps them apart.
      const uniqueKey = live.has(key) ? `${key}#${hash(JSON.stringify(data))}` : key;
      live.add(uniqueKey);
      const revisionKey = hash(JSON.stringify(data));
      const cached = manifest.records[uniqueKey];
      if (!refresh && cached && cached.revisionKey === revisionKey) {
        reused += 1;
        continue;
      }
      indexed += 1;
      dirty.push({
        key: uniqueKey,
        entry: { kind, recordId, title: recordTitle(kind, data), revisionKey, chunkCount: 0, indexedAt: '' },
        chunks: chunkRecord(renderRecordLines(kind, data)),
      });
    }

    let removed = 0;
    for (const [key, entry] of Object.entries(manifest.records)) {
      if (entry.kind !== kind || live.has(key)) continue;
      deleteRecord(indexId, key);
      delete manifest.records[key];
      removed += 1;
    }
    recordsRemoved += removed;
    manifest.kinds[kind] = { syncedAt: now(), count: records.length };
    perKind[kind] = { records: records.length, indexed, reused, removed };
  }

  // One flattened embeddings call across every dirty record (embedTexts batches internally).
  let observedDimensions: number | null = null;
  const vectorsByKey = new Map<string, number[][]>();
  if (useEmbeddings) {
    const flatTexts = dirty.flatMap((record) => record.chunks.map((chunk) => chunk.text));
    if (flatTexts.length) {
      const flatVectors = await embedTexts(flatTexts);
      observedDimensions = flatVectors[0]?.length ?? null;
      let cursor = 0;
      for (const record of dirty) {
        vectorsByKey.set(record.key, flatVectors.slice(cursor, cursor + record.chunks.length));
        cursor += record.chunks.length;
      }
    }
  }

  for (const record of dirty) {
    const vectors = vectorsByKey.get(record.key) ?? null;
    writeRecord(indexId, record.key, record.chunks, vectors?.length ? vectors : null);
    manifest.records[record.key] = { ...record.entry, chunkCount: record.chunks.length, indexedAt: now() };
  }

  if (observedDimensions !== null && manifest.embedding && manifest.embedding.dimensions !== observedDimensions) {
    // Stored vectors of another width are unreadable at the new stride: drop
    // them so the next build re-embeds them.
    const written = new Set(dirty.map((record) => record.key));
    for (const key of Object.keys(manifest.records)) {
      if (written.has(key)) continue;
      deleteRecord(indexId, key);
      delete manifest.records[key];
    }
    warnings.push(
      `The embedding model now returns ${observedDimensions}-dimensional vectors instead of ${manifest.embedding.dimensions} — previously indexed records were dropped and will be re-embedded.`,
    );
    manifest.embedding = { model: EMBEDDING_MODEL, dimensions: observedDimensions };
  }

  manifest.updatedAt = now();
  writeJsonAtomic(manifestPath(indexId), manifest);

  const entries = Object.values(manifest.records);
  return {
    indexId,
    projectId,
    mode: useEmbeddings ? 'embeddings' : 'lexical',
    kinds: perKind,
    recordsIndexed: dirty.length,
    recordsReused: Object.values(perKind).reduce((total, kind) => total + (kind?.reused ?? 0), 0),
    recordsRemoved,
    totalRecords: entries.length,
    totalChunks: entries.reduce((total, entry) => total + entry.chunkCount, 0),
    warnings,
    elapsedSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
  };
}

// ---------- search ----------

export interface RecordSearchMatch {
  kind: RecordKind;
  recordId: string;
  title: string;
  location: string;
  text: string;
  score: number;
}

export interface RecordSearchResult {
  indexId: string;
  mode: RankMode;
  query: string;
  recordsSearched: number;
  chunksSearched: number;
  matches: RecordSearchMatch[];
  warnings: string[];
}

export async function searchRecordIndex(
  indexId: string,
  query: string,
  options: { kinds?: readonly RecordKind[]; topK?: number; perRecordLimit?: number | null } = {},
): Promise<RecordSearchResult> {
  const manifest = readRecordManifest(indexId);
  if (!manifest) {
    throw new Error(
      `No record index "${indexId}" on this server. Build one with build_record_index first ` +
        '(once per project: it is kept in the local store and later builds only sync what changed).',
    );
  }

  const topK = options.topK ?? 10;
  const perRecordLimit = options.perRecordLimit === undefined ? 2 : options.perRecordLimit;
  const wanted = options.kinds?.length ? new Set(options.kinds) : null;
  const dimensions = manifest.embedding?.dimensions ?? 0;
  const warnings: string[] = [];

  if (wanted) {
    const unsynced = [...wanted].filter((kind) => !manifest.kinds[kind]);
    if (unsynced.length) {
      warnings.push(`Not in the index yet: ${unsynced.join(', ')}. Run build_record_index with these kinds.`);
    }
  }

  const candidates: { key: string; entry: RecordManifestEntry; chunk: RecordChunk; vector: Float32Array | null }[] = [];
  let recordsSearched = 0;
  let missingVectors = false;
  for (const [key, entry] of Object.entries(manifest.records)) {
    if (wanted && !wanted.has(entry.kind)) continue;
    const chunks = readRecordChunks(indexId, key);
    if (!chunks) continue;
    const vectors = dimensions ? readRecordVectors(indexId, key, dimensions) : null;
    if (dimensions && chunks.length && (!vectors || vectors.length !== chunks.length)) missingVectors = true;
    recordsSearched += 1;
    chunks.forEach((chunk, i) => candidates.push({ key, entry, chunk, vector: vectors?.[i] ?? null }));
  }
  if (!candidates.length) {
    return { indexId, mode: 'lexical', query, recordsSearched, chunksSearched: 0, matches: [], warnings };
  }

  const semantic = manifest.embedding?.model === EMBEDDING_MODEL && embeddingsAvailable() && !missingVectors;
  if (manifest.embedding && manifest.embedding.model !== EMBEDDING_MODEL) {
    warnings.push('Embedding model changed — ranking lexically until the index is rebuilt.');
  }
  const rankingWarning = semanticRankingWarning(Boolean(manifest.embedding));
  if (rankingWarning) warnings.push(rankingWarning);
  if (missingVectors) {
    warnings.push('Some records have no embeddings — ranking lexically. Run build_record_index to embed them.');
  }

  const toMatch = (candidate: (typeof candidates)[number], score: number): RecordSearchMatch & { key: string } => ({
    key: candidate.key,
    kind: candidate.entry.kind,
    recordId: candidate.entry.recordId,
    title: candidate.entry.title,
    location: candidate.chunk.location,
    text: candidate.chunk.text,
    score,
  });

  let scored: (RecordSearchMatch & { key: string })[];
  if (semantic) {
    const [queryVector] = await embedTexts([query]);
    scored = candidates.map((candidate) =>
      toMatch(candidate, candidate.vector ? cosineSimilarity(queryVector, Array.from(candidate.vector)) : 0),
    );
  } else {
    const scores = bm25Scores(candidates.map((candidate) => candidate.chunk.text), query);
    scored = candidates.map((candidate, i) => toMatch(candidate, scores[i])).filter((match) => match.score > 0);
  }
  scored.sort((a, b) => b.score - a.score);

  const perRecord = new Map<string, number>();
  const matches: RecordSearchMatch[] = [];
  for (const { key, ...match } of scored) {
    if (perRecordLimit !== null) {
      const used = perRecord.get(key) ?? 0;
      if (used >= perRecordLimit) continue;
      perRecord.set(key, used + 1);
    }
    matches.push(match);
    if (matches.length >= topK) break;
  }

  return {
    indexId,
    mode: semantic ? 'embeddings' : 'lexical',
    query,
    recordsSearched,
    chunksSearched: candidates.length,
    matches,
    warnings,
  };
}
