/**
 * Cross-model clash execution.
 *
 * ifc-lite's own clash_check/clash_matrix MCP tools (invoked elsewhere via
 * callIfcTool) mesh and clash exactly one model_id. That limit lives in the
 * tool wrapper, not the engine underneath: a `ClashElement` carries a `model`
 * field and `createClashEngine().run(elements, rules, …)` just takes a flat
 * element array, so it never assumes a single source model. Running N Dalux
 * files against each other (e.g. structure vs MEP exported as separate IFCs)
 * only requires meshing each one and concatenating the results before
 * handing them to the engine — the same two steps ifc-lite's clash.ts runs
 * for one model, repeated per model here.
 *
 * Assumes all input models share one world coordinate system (true for
 * disciplines split out of the same coordination model). Each model is meshed
 * in its own render frame, though (see ./frames.ts), so every model after the
 * first is translated into the first one's frame before clashing; otherwise two
 * georeferenced models with different RTC offsets would never meet.
 */
import type { LoadedModel } from '@ifc-lite/mcp';
import type { ClashElement, ClashResult, ClashRule, ExclusionSet } from '@ifc-lite/clash';
import type { ComparisonOp } from '@ifc-lite/sdk';
import { isZeroV3, subV3, type V3 } from './frames';
import { loadIfcClash, loadIfcClashStep } from './runtime';
import { meshModel } from './geometryCache';

export interface CrossModelClashOptions {
  models: LoadedModel[];
  rules: ClashRule[];
  signal: AbortSignal;
  onProgress?: (phase: 'broad' | 'narrow', rule: string, done: number, total: number) => void;
}

export interface CrossModelClashRun {
  result: ClashResult;
  /** Every clashed element, by `elementLookupKey(model, key)`, in the shared frame. */
  elements: Map<string, ClashElement>;
  /** Shared frame (the first model's) -> world translation, Y-up. */
  worldOffset: V3;
}

export function elementLookupKey(model: string, key: string): string {
  return `${model}\u0000${key}`;
}

/** A copy of `element` moved by `delta`; the cached meshes it came from are left untouched. */
export function translateElement(element: ClashElement, delta: V3): ClashElement {
  const positions = new Float32Array(element.positions.length);
  for (let i = 0; i < positions.length; i += 3) {
    positions[i] = element.positions[i] + delta[0];
    positions[i + 1] = element.positions[i + 1] + delta[1];
    positions[i + 2] = element.positions[i + 2] + delta[2];
  }
  const move = (p: [number, number, number]): [number, number, number] => [p[0] + delta[0], p[1] + delta[1], p[2] + delta[2]];
  return { ...element, positions, bounds: { min: move(element.bounds.min), max: move(element.bounds.max) } };
}

/** Mesh every model, bring them into one frame, merge their elements and void/host exclusions, and run one clash pass. */
export async function runCrossModelClash(opts: CrossModelClashOptions): Promise<CrossModelClashRun> {
  const [clash, step] = await Promise.all([loadIfcClash(), loadIfcClashStep()]);

  const elements: ClashElement[] = [];
  // Exclusion entries are model-qualified pair keys (`qualifiedKey` namespaces
  // by model), so unioning sets from independently-meshed models is safe —
  // there is no risk of two models' element "42" colliding.
  const exclusions: ExclusionSet = new Set();
  let anchor: V3 | undefined;
  for (const model of opts.models) {
    const { meshes, worldOffset } = await meshModel(model);
    anchor ??= worldOffset;
    const delta = subV3(worldOffset, anchor);
    const built = step.elementsFromStep({ store: model.store, meshes, modelId: model.id });
    elements.push(...(isZeroV3(delta) ? built.elements : built.elements.map((e) => translateElement(e, delta))));
    for (const key of built.exclusions) exclusions.add(key);
  }

  const engine = clash.createClashEngine({ backend: 'ts' });
  const result = await engine.run(elements, opts.rules, {
    exclusions,
    signal: opts.signal,
    onProgress: opts.onProgress
      ? (p) => opts.onProgress!(p.phase, p.rule, p.done, p.total)
      : undefined,
  });
  return {
    result,
    elements: new Map(elements.map((e) => [elementLookupKey(e.model, e.key), e])),
    worldOffset: anchor ?? [0, 0, 0],
  };
}

/** Resolve a property-filtered set of elements on one model to `clashMemberKey` strings for a rule's membersA/membersB. */
export async function resolveMembers(
  model: LoadedModel,
  type: string | undefined,
  filter: { pset: string; property: string; op: ComparisonOp; value?: string | number | boolean },
): Promise<string[]> {
  const clash = await loadIfcClash();
  let query = model.bim.query();
  if (type) query = query.byType(type);
  query = query.where(filter.pset, filter.property, filter.op, filter.value);
  return query.toArray().map((e) => clash.clashMemberKey(model.id, e.ref.expressId));
}
