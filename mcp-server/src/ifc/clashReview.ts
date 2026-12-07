/**
 * Turns a finished cross-model clash run into review topics (./clashTopics.ts)
 * and BCF: penetration depth from the engine, penetration volume sampled on the
 * two elements' meshes (./penetration.ts), world coordinates, and the BCF topic
 * GUID each clash gets from @ifc-lite/clash's BCF bridge, so the panel and an
 * exported .bcfzip name the same topic.
 */

import { writeFile } from 'node:fs/promises';
import type { Clash, ClashElement, ClashGroup, ClashResult } from '@ifc-lite/clash';
import { elementLookupKey } from './clashEngine';
import { topicTitle, type ClashTopic, type ClashTopicElement } from './clashTopics';
import { addV3, yupToZup, type V3 } from './frames';
import { penetrationVolume } from './penetration';
import { loadIfcBcf, loadIfcClashBcf } from './runtime';

export interface ClashModelRef {
  projectId: string;
  fileAreaId: string;
  fileId: string;
  fileName: string;
}

export interface BuildTopicsOptions {
  /** Stop measuring volumes after this many ms; later topics get volume null. */
  volumeBudgetMs?: number;
  /** Sample grid per axis for the volume (resolution³ samples). */
  volumeResolution?: number;
  now?: () => number;
}

function topicElement(
  ref: Clash['a'],
  element: ClashElement | undefined,
  modelNames: ReadonlyMap<string, string>,
): ClashTopicElement {
  return {
    model: ref.model,
    modelName: modelNames.get(ref.model) ?? ref.model,
    expressId: ref.ref,
    globalId: ref.key,
    type: ref.tag,
    ...(ref.name ? { name: ref.name } : {}),
    ...(element?.storey ? { storey: element.storey } : {}),
  };
}

/** Review topics for `clashes`, in the order given. Points and boxes move from the shared render frame to world (Y-up). */
export function buildClashTopics(
  clashes: readonly Clash[],
  elements: ReadonlyMap<string, ClashElement>,
  models: readonly ClashModelRef[],
  worldOffset: V3,
  options: BuildTopicsOptions = {},
): ClashTopic[] {
  const now = options.now ?? Date.now;
  const deadline = now() + (options.volumeBudgetMs ?? 90_000);
  const modelNames = new Map(models.map((m) => [m.fileId, m.fileName]));
  return clashes.map((clash) => {
    const elementA = elements.get(elementLookupKey(clash.a.model, clash.a.key));
    const elementB = elements.get(elementLookupKey(clash.b.model, clash.b.key));
    const a = topicElement(clash.a, elementA, modelNames);
    const b = topicElement(clash.b, elementB, modelNames);
    const hard = clash.status === 'hard';

    let volume: number | null = null;
    let overlapBoxVolume: number | null = null;
    if (hard) {
      const box = { min: clash.bounds.min, max: clash.bounds.max };
      if (elementA && elementB && now() < deadline) {
        const measured = penetrationVolume(elementA, elementB, box, options.volumeResolution ?? 10);
        volume = measured.volume;
        overlapBoxVolume = measured.boxVolume;
      } else {
        const size = [0, 1, 2].map((i) => Math.max(0, box.max[i] - box.min[i]));
        overlapBoxVolume = size[0] * size[1] * size[2];
      }
    }

    return {
      id: clash.id,
      title: topicTitle(clash.status, a, b),
      rule: clash.rule,
      kind: clash.status,
      severity: clash.severity,
      penetration: hard ? Math.abs(clash.distance) : null,
      ...(hard && clash.distanceKind ? { penetrationKind: clash.distanceKind } : {}),
      gap: hard ? null : Math.max(0, clash.distance),
      volume,
      overlapBoxVolume,
      point: addV3(clash.point, worldOffset),
      bounds: { min: addV3(clash.bounds.min, worldOffset), max: addV3(clash.bounds.max, worldOffset) },
      a,
      b,
    };
  });
}

/** One BCF group per clash, so each topic in the panel is one topic in the BCF file. */
function groupsFor(clashes: readonly Clash[], topics: ReadonlyMap<string, ClashTopic>): ClashGroup[] {
  return clashes.map((clash) => ({
    id: clash.id,
    title: topics.get(clash.id)?.title ?? `${clash.a.tag} × ${clash.b.tag}`,
    members: [clash],
    bounds: clash.bounds,
    representativePoint: clash.point,
    severity: clash.severity,
    ...(topics.get(clash.id)?.a.storey ? { storey: topics.get(clash.id)!.a.storey } : {}),
  }));
}

export interface ClashBcfInput {
  result: Pick<ClashResult, 'summary' | 'settings'> & Partial<ClashResult>;
  clashes: readonly Clash[];
  topics: readonly ClashTopic[];
  models: readonly ClashModelRef[];
  worldOffset: V3;
  projectName?: string;
}

/** A BCF 2.1 project with one topic per clash, viewpoints in IFC world coordinates. */
export async function clashBcfProject(input: ClashBcfInput) {
  const bridge = await loadIfcClashBcf();
  const byId = new Map(input.topics.map((t) => [t.id, t]));
  const modelNames = new Map(input.models.map((m) => [m.fileId, m.fileName]));
  const [x, y, z] = yupToZup(input.worldOffset);
  const result: ClashResult = {
    rulesRun: [],
    ...input.result,
    clashes: [...input.clashes],
  } as ClashResult;
  return bridge.createBCFFromClashResult(result, groupsFor(input.clashes, byId), {
    author: 'dalux-build-mcp',
    projectName: input.projectName ?? 'Dalux clash review',
    modelNameOf: (model) => modelNames.get(model) ?? model,
    maxTopics: Math.max(1, input.clashes.length),
    worldOffset: { x, y, z },
  });
}

/** Sets each topic's `guid` to the BCF topic GUID its clash gets on export. */
export async function assignBcfGuids(input: ClashBcfInput): Promise<void> {
  if (!input.clashes.length) return;
  const bridge = await loadIfcClashBcf();
  const project = await clashBcfProject(input);
  const guids = bridge.mapBcfToClashes(project);
  for (const topic of input.topics) {
    const guid = guids.get(topic.id)?.[0]?.topicGuid;
    if (guid) topic.guid = guid;
  }
}

/** Writes the clashes of `input` as a .bcfzip at `filePath`; returns the topic count. */
export async function writeClashBcf(input: ClashBcfInput, filePath: string): Promise<number> {
  const [{ writeBCF }, project] = await Promise.all([loadIfcBcf(), clashBcfProject(input)]);
  const blob = await writeBCF(project);
  await writeFile(filePath, Buffer.from(await blob.arrayBuffer()));
  return project.topics.size;
}
