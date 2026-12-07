/**
 * Clash review topics: one per clash, shaped for the clash review panel of the
 * 3D viewer (browser/ifcViewerApp.ts) and for BCF export.
 *
 * Pure and dependency-free: the server builds topics when a clash job ends
 * (../ifc/clashJobs.ts), the browser bundle filters, sorts and summarises them
 * for the panel, and both share this one definition.
 *
 * Coordinates are world coordinates in the meshes' Y-up axes (see ./frames.ts),
 * so the viewer can place them against any model it has loaded.
 */

import type { V3 } from './frames';

export type ClashSeverity = 'critical' | 'major' | 'minor' | 'info';
export type ClashKind = 'hard' | 'clearance' | 'touch';

export const SEVERITIES: readonly ClashSeverity[] = ['critical', 'major', 'minor', 'info'];

export interface ClashTopicElement {
  /** Dalux fileId of the model the element belongs to. */
  model: string;
  modelName: string;
  expressId: number;
  globalId: string;
  /** IFC class, e.g. IfcDuctSegment. */
  type: string;
  name?: string;
  storey?: string;
}

export interface ClashTopic {
  /** The engine's stable clash id. */
  id: string;
  /** BCF topic GUID, the same one an export of this clash carries. */
  guid?: string;
  title: string;
  rule: string;
  kind: ClashKind;
  severity: ClashSeverity;
  /** Penetration depth in metres (hard clashes), positive. */
  penetration: number | null;
  /** "mesh" = measured on the triangles; "estimate" = derived from bounding boxes. */
  penetrationKind?: 'mesh' | 'estimate';
  /** Gap in metres (clearance/touch clashes). */
  gap: number | null;
  /** Volume inside both solids in m³ (hard clashes), sampled; null when not measured. */
  volume: number | null;
  /** Volume of the overlap box: an upper bound for `volume`. */
  overlapBoxVolume: number | null;
  point: V3;
  bounds: { min: V3; max: V3 };
  a: ClashTopicElement;
  b: ClashTopicElement;
}

export function topicTitle(kind: ClashKind, a: ClashTopicElement, b: ClashTopicElement): string {
  const side = (e: ClashTopicElement) => (e.name ? `${e.type} "${e.name}"` : e.type);
  const verb = kind === 'hard' ? '×' : kind === 'clearance' ? 'too close to' : 'touches';
  const storey = a.storey ?? b.storey;
  return `${side(a)} ${verb} ${side(b)}${storey ? ` · ${storey}` : ''}`;
}

export interface TopicFilter {
  /** Keep topics with an element in one of these models (fileIds). */
  models?: readonly string[];
  severities?: readonly ClashSeverity[];
  /** Keep topics with an element of one of these IFC classes. */
  types?: readonly string[];
  /** Case-insensitive text in the title, rule, names or GlobalIds. */
  search?: string;
}

export function filterTopics(topics: readonly ClashTopic[], filter: TopicFilter): ClashTopic[] {
  const models = filter.models?.length ? new Set(filter.models) : undefined;
  const severities = filter.severities?.length ? new Set(filter.severities) : undefined;
  const types = filter.types?.length ? new Set(filter.types) : undefined;
  const search = filter.search?.trim().toLowerCase();
  return topics.filter((t) => {
    if (models && !models.has(t.a.model) && !models.has(t.b.model)) return false;
    if (severities && !severities.has(t.severity)) return false;
    if (types && !types.has(t.a.type) && !types.has(t.b.type)) return false;
    if (search) {
      const haystack = [t.title, t.rule, t.a.name, t.b.name, t.a.globalId, t.b.globalId, t.guid].join(' ').toLowerCase();
      if (!haystack.includes(search)) return false;
    }
    return true;
  });
}

export type TopicSort = 'severity' | 'penetration' | 'volume';

const SEVERITY_RANK: Record<ClashSeverity, number> = { critical: 0, major: 1, minor: 2, info: 3 };

/** Sorted copy: by severity (then depth), by penetration depth, or by volume — largest first. */
export function sortTopics(topics: readonly ClashTopic[], by: TopicSort = 'severity'): ClashTopic[] {
  const depth = (t: ClashTopic) => t.penetration ?? -(t.gap ?? 0);
  const volume = (t: ClashTopic) => t.volume ?? -1;
  return [...topics].sort((x, y) => {
    if (by === 'volume') return volume(y) - volume(x) || depth(y) - depth(x);
    if (by === 'penetration') return depth(y) - depth(x);
    return SEVERITY_RANK[x.severity] - SEVERITY_RANK[y.severity] || depth(y) - depth(x);
  });
}

export interface Facet {
  id: string;
  label: string;
  count: number;
}

export interface TopicFacets {
  models: Facet[];
  severities: Facet[];
  types: Facet[];
}

/** What the filters can offer, with how many topics each value appears in. */
export function topicFacets(topics: readonly ClashTopic[]): TopicFacets {
  const count = (map: Map<string, Facet>, id: string, label: string) => {
    const facet = map.get(id);
    if (facet) facet.count += 1;
    else map.set(id, { id, label, count: 1 });
  };
  const models = new Map<string, Facet>();
  const severities = new Map<string, Facet>();
  const types = new Map<string, Facet>();
  for (const t of topics) {
    count(models, t.a.model, t.a.modelName);
    if (t.b.model !== t.a.model) count(models, t.b.model, t.b.modelName);
    count(severities, t.severity, t.severity);
    count(types, t.a.type, t.a.type);
    if (t.b.type !== t.a.type) count(types, t.b.type, t.b.type);
  }
  return {
    models: [...models.values()].sort((x, y) => x.label.localeCompare(y.label)),
    severities: SEVERITIES.filter((s) => severities.has(s)).map((s) => severities.get(s)!),
    types: [...types.values()].sort((x, y) => y.count - x.count || x.label.localeCompare(y.label)),
  };
}

/** "42 mm" / "1.2 m" — lengths in metres, shown at a precision a coordinator reads. */
export function formatLength(metres: number): string {
  const abs = Math.abs(metres);
  if (abs < 1) return `${Math.round(metres * 1000)} mm`;
  return `${(Math.round(metres * 100) / 100).toFixed(2)} m`;
}

/** "0.012 m³" / "350 cm³" — volumes in m³. */
export function formatVolume(cubicMetres: number): string {
  if (cubicMetres === 0) return '0 m³';
  if (cubicMetres < 0.001) return `${Math.max(1, Math.round(cubicMetres * 1e6))} cm³`;
  return `${(Math.round(cubicMetres * 1000) / 1000).toFixed(3)} m³`;
}
