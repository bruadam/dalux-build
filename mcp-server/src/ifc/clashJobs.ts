/**
 * Clash detection as a background job.
 *
 * Meshing tessellates the whole model before anything can be paired, and that
 * cost is both large and unpredictable — the same 2.1MB / 1612-product file
 * measured 299s on one run and 4921s on another. Nothing with that spread can
 * be a blocking tool call, so a clash is started, polled, and collected.
 *
 * Meshes are cached (in clashEngine.ts) against each LoadedModel instance, so
 * a second run on models that are still resident is comparatively cheap
 * (~8s measured per model). Runs may cover more than one model — see
 * clashEngine.runCrossModelClash — which is why this job takes a `models`
 * array rather than a single fileId.
 */
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { LoadedModel } from '@ifc-lite/mcp';
import type { Clash, ClashResult, ClashRule } from '@ifc-lite/clash';

import { derivedDirFor } from '../cachePaths';
import { runCrossModelClash } from './clashEngine';
import { assignBcfGuids, buildClashTopics, writeClashBcf, type ClashModelRef } from './clashReview';
import type { ClashTopic } from './clashTopics';
import type { V3 } from './frames';

export type ClashStatus = 'running' | 'done' | 'error';

export interface ClashJob {
  id: string;
  fileIds: string[];
  /** The models clashed, with their Dalux location and file name. */
  models: ClashModelRef[];
  ruleNames: string[];
  status: ClashStatus;
  startedAt: number;
  finishedAt?: number;
  progress?: string;
  summary?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  /**
   * Clash list spilled to disk. NOT necessarily complete: the engine caps the
   * array it returns for display and reports the true figure only in
   * `summary.total`, so this holds what was written, not every clash.
   */
  resultPath?: string;
  /** True total from summary.total — not the length of the spilled array. */
  clashCount?: number;
  /** How many clashes were actually written to resultPath. */
  clashesWritten?: number;
  error?: string;
  abort: AbortController;
}

const jobs = new Map<string, ClashJob>();

/**
 * Clashes kept per run (spilled to disk and reviewable in the clash viewer),
 * deepest-penetration first. ifc_clash_result still inlines only its topN.
 */
const CLASH_DISPLAY_CAP = 500;

/**
 * Types that swamp an unfiltered run without indicating a real problem: rebar
 * sits inside concrete by design (one test model returned 966 clashes, every
 * one IfcReinforcingBar vs IfcSlab), and openings are voids rather than solids.
 *
 * Advisory only — surfaced as a hint on an unfiltered run. A clash rule takes
 * positive type selectors (`a`/`b`), not an exclusion list, so this is not
 * applied automatically; silently dropping types would misreport the total.
 */
export const COMMONLY_DOMINANT_TYPES = ['IfcReinforcingBar', 'IfcOpeningElement', 'IfcSpace'];

export interface StartClashOptions {
  /** Dalux fileIds, in the same order as `models` — the first is where the result JSON is stored. */
  fileIds: string[];
  models: LoadedModel[];
  rules: ClashRule[];
  /** Where each model lives in Dalux, in the same order: lets the clash viewer load them. */
  refs?: ClashModelRef[];
}

/** What a finished run writes to `resultPath`. */
export interface StoredClashRun {
  summary: ClashResult['summary'];
  settings: ClashResult['settings'];
  truncated?: ClashResult['truncated'];
  /** The kept clashes (deepest first), as the engine reported them. */
  clashes: Clash[];
  models: ClashModelRef[];
  /** Shared clash frame -> world translation (Y-up). */
  worldOffset: V3;
  topics: ClashTopic[];
}

export async function readClashRun(job: ClashJob): Promise<StoredClashRun> {
  if (job.status !== 'done' || !job.resultPath) throw new Error(`Clash job ${job.id} is ${job.status}, not done.`);
  return JSON.parse(await readFile(job.resultPath, 'utf-8')) as StoredClashRun;
}

/**
 * Writes a .bcfzip with one topic per clash next to the run's result, limited
 * to `topicIds` (clash ids) when given. Returns its path and topic count.
 */
export async function exportClashBcf(job: ClashJob, topicIds?: readonly string[]): Promise<{ path: string; topics: number }> {
  const run = await readClashRun(job);
  const keep = topicIds?.length ? new Set(topicIds) : undefined;
  const clashes = keep ? run.clashes.filter((c) => keep.has(c.id)) : run.clashes;
  if (!clashes.length) throw new Error('No clashes to export.');
  const filePath = path.join(path.dirname(job.resultPath!), `clash-${job.id}${keep ? `-${clashes.length}` : ''}.bcfzip`);
  const topics = await writeClashBcf(
    { result: run, clashes, topics: run.topics, models: run.models, worldOffset: run.worldOffset },
    filePath,
  );
  return { path: filePath, topics };
}

export function startClashJob(opts: StartClashOptions): ClashJob {
  const job: ClashJob = {
    id: randomUUID(),
    fileIds: opts.fileIds,
    models: opts.refs ?? opts.fileIds.map((fileId) => ({ projectId: '', fileAreaId: '', fileId, fileName: fileId })),
    ruleNames: opts.rules.map((r) => r.name),
    status: 'running',
    startedAt: Date.now(),
    abort: new AbortController(),
  };
  jobs.set(job.id, job);

  void (async () => {
    try {
      const { result, elements, worldOffset } = await runCrossModelClash({
        models: opts.models,
        rules: opts.rules,
        signal: job.abort.signal,
        onProgress: (phase, rule, done, total) => {
          job.progress = `${phase} phase, rule "${rule}": ${done}/${total}`;
        },
      });

      const sorted = [...result.clashes].sort((x, y) => x.distance - y.distance);
      const written = sorted.slice(0, CLASH_DISPLAY_CAP);

      // Review topics for the clash viewer: depth, sampled volume, world
      // coordinates and the BCF GUID an export will give each clash.
      job.progress = `measuring penetration volumes of ${written.length} clash(es)`;
      const topics = buildClashTopics(written, elements, job.models, worldOffset);
      try {
        await assignBcfGuids({ result, clashes: written, topics, models: job.models, worldOffset });
      } catch {
        // A GUID is a convenience for cross-referencing; the review works without it.
      }

      const resultPath = path.join(derivedDirFor(opts.fileIds[0]), `clash-${job.id}.json`);
      const stored: StoredClashRun = {
        summary: result.summary,
        settings: result.settings,
        truncated: result.truncated,
        clashes: written,
        models: job.models,
        worldOffset,
        topics,
      };
      await writeFile(resultPath, JSON.stringify(stored), 'utf-8');

      job.summary = result.summary as unknown as Record<string, unknown>;
      job.settings = result.settings as unknown as Record<string, unknown>;
      job.clashCount = result.summary.total;
      job.clashesWritten = written.length;
      job.resultPath = resultPath;
      job.status = 'done';
    } catch (err) {
      job.error = err instanceof Error ? err.message : String(err);
      job.status = 'error';
    } finally {
      job.finishedAt = Date.now();
      job.progress = undefined;
    }
  })();

  return job;
}

export function getClashJob(id: string): ClashJob | undefined {
  return jobs.get(id);
}

export function listClashJobs(): ClashJob[] {
  return [...jobs.values()].sort((a, z) => z.startedAt - a.startedAt);
}

export function describeJob(job: ClashJob) {
  return {
    jobId: job.id,
    status: job.status,
    fileIds: job.fileIds,
    rules: job.ruleNames,
    elapsedSeconds: Math.round(((job.finishedAt ?? Date.now()) - job.startedAt) / 1000),
    ...(job.status === 'done'
      ? {
          clashCount: job.clashCount,
          clashesWritten: job.clashesWritten,
          summary: job.summary,
          settings: job.settings,
          resultPath: job.resultPath,
          ...(job.clashesWritten != null && job.clashCount != null && job.clashesWritten < job.clashCount
            ? {
                truncated:
                  `Only the deepest ${job.clashesWritten} of ${job.clashCount} clashes were kept, so resultPath ` +
                  `holds that subset. summary.byTypePair covers all ${job.clashCount}. Narrow the rule's a/b to see more detail.`,
              }
            : {}),
        }
      : {}),
    ...(job.status === 'error' ? { error: job.error } : {}),
    ...(job.status === 'running'
      ? {
          note: 'Clash meshes every model first; this can take minutes on cold models. Poll ifc_clash_result.',
          progress: job.progress,
        }
      : {}),
  };
}
