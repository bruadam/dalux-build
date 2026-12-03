/**
 * Cross-task search: a local RAG index over a project's tasks and their
 * change history, combined.
 *
 * `build_task_index` renders every task of a project (subject, type, status,
 * custom fields) plus its change history into one document per task and embeds
 * them into the project's task index in the persistent local store. The first
 * build covers the whole project; later builds only re-embed tasks that changed
 * in Dalux. `search_task_index` then answers "which tasks mention X" — including
 * in a comment left on a status change, not just the task's current fields —
 * and narrows by task type, filter or conditions at search time.
 * For a one-off question that does not warrant building an index, see
 * search_tasks in tools/tasks.ts instead.
 */

import { z } from 'zod';
import type { DaluxClient } from 'dalux-build-api';
import { withBackground } from '../rag/backgroundJobs';
import { buildTaskIndex as runBuildTaskIndex, taskIndexIdFor } from '../rag/taskBuild';
import { searchTaskIndex as runSearchTaskIndex } from '../rag/taskSearch';
import { dropIndex, listIndexes, readManifest } from '../rag/taskStore';
import { unwrapTask } from '../rag/taskText';
import { collectProjectTasks, resolveTaskQuery, taskFilterConditionSchema } from '../taskFilter';

// ---------- build_task_index ----------

export const buildTaskIndexInput = z.object({
  projectId: z.string(),
  refresh: z.boolean().optional().describe('Re-process every task, even unchanged ones.'),
  background: z.boolean().optional().describe('Build in a separate local process and return at once.'),
});
export type BuildTaskIndexInput = z.infer<typeof buildTaskIndexInput>;

export async function buildTaskIndex(client: DaluxClient, args: BuildTaskIndexInput) {
  const report = await runBuildTaskIndex(client, { projectId: args.projectId }, { refresh: args.refresh });
  return {
    ...report,
    nextStep:
      `Search it with search_task_index (projectId "${args.projectId}"). ` +
      'Call build_task_index again later to pick up new or changed tasks only.',
  };
}

export const buildTaskIndexTool = withBackground(
  (args: BuildTaskIndexInput) => ({ kind: 'tasks', projectId: args.projectId, refresh: args.refresh }),
  buildTaskIndex,
);

// ---------- search_task_index ----------

export const searchTaskIndexInput = z.object({
  query: z.string().describe('Natural-language query.'),
  indexId: z.string().optional().describe('Or give projectId.'),
  projectId: z.string().optional(),
  typeId: z.string().optional().describe('Only tasks of this type.'),
  filter: z.string().optional().describe('As in list_project_tasks.'),
  conditions: z.array(taskFilterConditionSchema).optional().describe('As in list_project_tasks.'),
  topK: z.number().int().min(1).max(50).optional().describe('Max passages to return (default 10).'),
  perTaskLimit: z
    .number()
    .int()
    .min(1)
    .max(20)
    .nullable()
    .optional()
    .describe('Max passages from any one task (default 3; null for no cap).'),
});
export type SearchTaskIndexInput = z.infer<typeof searchTaskIndexInput>;

export async function searchTaskIndex(client: DaluxClient, args: SearchTaskIndexInput) {
  const projectId = args.projectId ?? (args.indexId ? readManifest(args.indexId)?.scope.projectId : undefined);
  let indexId = args.indexId;
  if (!indexId) {
    if (!projectId) throw new Error('Pass either indexId, or projectId to address the index.');
    indexId = taskIndexIdFor({ projectId });
  }

  // Narrowing asks Dalux which tasks match (task metadata only, nothing is
  // embedded), then searches just those in the index.
  const warnings: string[] = [];
  let taskIds: Set<string> | undefined;
  if (args.typeId !== undefined || args.filter !== undefined || args.conditions?.length) {
    if (!projectId) throw new Error(`No task index "${indexId}" on this server. Build one with build_task_index first.`);
    const query = resolveTaskQuery({ typeId: args.typeId, filter: args.filter, conditions: args.conditions });
    if (query.note) warnings.push(query.note);
    const matching = await collectProjectTasks(client, projectId, query);
    taskIds = new Set(
      matching.map((raw) => unwrapTask(raw).taskId).filter((id): id is string => typeof id === 'string'),
    );
  }

  const result = await runSearchTaskIndex(indexId, args.query, {
    topK: args.topK,
    perTaskLimit: args.perTaskLimit,
    taskIds,
  });
  const manifest = readManifest(indexId);

  return {
    ...result,
    warnings: [...warnings, ...result.warnings],
    matches: result.matches.map((match) => ({ ...match, score: Number(match.score.toFixed(4)) })),
    indexedTasks: manifest ? Object.keys(manifest.tasks).length : 0,
    indexUpdatedAt: manifest?.updatedAt,
  };
}

// ---------- list_task_indexes ----------

export const listTaskIndexesInput = z.object({});
export type ListTaskIndexesInput = z.infer<typeof listTaskIndexesInput>;

export async function listTaskIndexes() {
  return { indexes: listIndexes() };
}

// ---------- drop_task_index ----------

export const dropTaskIndexInput = z.object({
  indexId: z.string(),
});
export type DropTaskIndexInput = z.infer<typeof dropTaskIndexInput>;

export async function dropTaskIndex(_client: DaluxClient, args: DropTaskIndexInput) {
  const dropped = dropIndex(args.indexId);
  return {
    dropped,
    message: dropped
      ? `Deleted the local task index "${args.indexId}". Nothing in Dalux was changed.`
      : `No task index "${args.indexId}" on this server.`,
  };
}
