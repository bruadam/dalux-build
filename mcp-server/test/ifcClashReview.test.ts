import type { Clash, ClashElement } from '@ifc-lite/clash';
import { elementLookupKey, translateElement } from '../src/ifc/clashEngine';
import { buildClashTopics } from '../src/ifc/clashReview';
import {
  filterTopics,
  formatLength,
  formatVolume,
  sortTopics,
  topicFacets,
  topicTitle,
  type ClashTopic,
} from '../src/ifc/clashTopics';
import { renderToWorldYup, yupToZup, type V3 } from '../src/ifc/frames';
import { insideMesh, penetrationVolume, type TriangleMesh } from '../src/ifc/penetration';
import { elementKey, elementStyle, keyExpressId, keyModel, type ViewState } from '../src/ifc/viewerVisibility';

/** A closed axis-aligned box mesh (12 triangles). */
function boxMesh(min: V3, max: V3): TriangleMesh {
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
  const positions = [
    x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0,
    x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1,
  ];
  const indices = [
    0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6, // z faces
    0, 4, 5, 0, 5, 1, 3, 2, 6, 3, 6, 7, // y faces
    0, 3, 7, 0, 7, 4, 1, 5, 6, 1, 6, 2, // x faces
  ];
  return { positions: Float32Array.from(positions), indices: Uint32Array.from(indices) };
}

/** A vertical square prism turned 45° about Y: a "diamond" column through a slab, cross-section area 2·r². */
function diamondPrism(cx: number, cz: number, r: number, y0: number, y1: number): TriangleMesh {
  const ring = [[cx + r, cz], [cx, cz + r], [cx - r, cz], [cx, cz - r]];
  const positions: number[] = [];
  for (const y of [y0, y1]) for (const [x, z] of ring) positions.push(x, y, z);
  const indices: number[] = [0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6];
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    indices.push(i, j, 4 + j, i, 4 + j, 4 + i);
  }
  return { positions: Float32Array.from(positions), indices: Uint32Array.from(indices) };
}

describe('frames', () => {
  it('turns WASM RTC (IFC Z-up) and origin shift (Y-up) into one Y-up render -> world offset', () => {
    expect(renderToWorldYup({ originShift: { x: 1, y: 2, z: 3 }, wasmRtcOffset: { x: 100, y: 200, z: 10 } })).toEqual([101, 12, -197]);
    expect(renderToWorldYup(undefined)).toEqual([0, 0, 0]);
    expect(yupToZup([101, 12, -197])).toEqual([101, 197, 12]);
  });
});

describe('penetrationVolume', () => {
  it('measures the overlap of two boxes exactly', () => {
    const a = boxMesh([0, 0, 0], [2, 2, 2]);
    const b = boxMesh([1, 0, 0], [3, 2, 2]);
    const result = penetrationVolume(a, b, { min: [1, 0, 0], max: [2, 2, 2] });
    expect(result.boxVolume).toBeCloseTo(4);
    expect(result.volume).toBeCloseTo(4);
  });

  it('measures the solid, not its bounding box: a diamond column through a slab', () => {
    const slab = boxMesh([0, 0, 0], [10, 1, 10]);
    const column = diamondPrism(5, 5, 1, -1, 2);
    const overlap = { min: [4, 0, 4] as V3, max: [6, 1, 6] as V3 };
    const result = penetrationVolume(slab, column, overlap, 20);
    expect(result.boxVolume).toBeCloseTo(4);
    // True intersection: cross-section 2 m² × 1 m of slab. The sample grid resolves it to within a few %.
    expect(result.volume).toBeGreaterThan(1.85);
    expect(result.volume).toBeLessThan(2.15);
  });

  it('is not fooled by duplicated (double-sided) triangles', () => {
    const box = boxMesh([0, 0, 0], [2, 2, 2]);
    const doubled = {
      positions: box.positions,
      indices: Uint32Array.from([...Array.from(box.indices), ...Array.from(box.indices)]),
    };
    expect(penetrationVolume(doubled, doubled, { min: [0, 0, 0], max: [2, 2, 2] }).volume).toBeCloseTo(8);
  });

  it('is zero for an empty overlap and for solids that do not actually meet', () => {
    const a = boxMesh([0, 0, 0], [1, 1, 1]);
    expect(penetrationVolume(a, a, { min: [1, 0, 0], max: [1, 1, 1] }).volume).toBe(0);
    const b = boxMesh([3, 0, 0], [4, 1, 1]);
    expect(penetrationVolume(a, b, { min: [0, 0, 0], max: [1, 1, 1] }).volume).toBe(0);
  });

  it('tests a point against a mesh by ray parity', () => {
    const box = boxMesh([0, 0, 0], [1, 1, 1]);
    const tris = new Float64Array(9 * (box.indices.length / 3));
    for (let t = 0; t < box.indices.length; t++) {
      for (let c = 0; c < 3; c++) tris[3 * t + c] = box.positions[3 * box.indices[t] + c];
    }
    expect(insideMesh(0.5, 0.5, 0.5, tris)).toBe(true);
    expect(insideMesh(1.5, 0.5, 0.5, tris)).toBe(false);
    expect(insideMesh(-0.5, 0.5, 0.5, tris)).toBe(false);
  });
});

function clashElement(model: string, key: string, ref: number, tag: string, mesh: TriangleMesh, min: V3, max: V3, storey?: string): ClashElement {
  return {
    key, ref, model, tag, name: `${tag} ${ref}`, storey,
    bounds: { min, max },
    positions: mesh.positions as Float32Array,
    indices: mesh.indices as Uint32Array,
  };
}

describe('buildClashTopics', () => {
  const duct = clashElement('mep', 'G-DUCT', 11, 'IfcDuctSegment', boxMesh([0, 0, 0], [2, 2, 2]), [0, 0, 0], [2, 2, 2], 'Level 2');
  const beam = clashElement('str', 'G-BEAM', 22, 'IfcBeam', boxMesh([1, 0, 0], [3, 2, 2]), [1, 0, 0], [3, 2, 2]);
  const elements = new Map([duct, beam].map((e) => [elementLookupKey(e.model, e.key), e]));
  const models = [
    { projectId: 'p', fileAreaId: 'fa', fileId: 'mep', fileName: 'MEP.ifc' },
    { projectId: 'p', fileAreaId: 'fa', fileId: 'str', fileName: 'STR.ifc' },
  ];
  const ref = (e: ClashElement) => ({ key: e.key, ref: e.ref, model: e.model, tag: e.tag, name: e.name });
  const hard: Clash = {
    id: 'c1', a: ref(duct), b: ref(beam), rule: 'MEPxSTR', status: 'hard', distance: -1, distanceKind: 'mesh',
    point: [1.5, 1, 1], bounds: { min: [1, 0, 0], max: [2, 2, 2] }, severity: 'critical',
  };
  const clearance: Clash = { ...hard, id: 'c2', status: 'clearance', distance: 0.03, severity: 'minor' };

  it('reports penetration depth, sampled volume and world coordinates for a hard clash', () => {
    const [topic] = buildClashTopics([hard], elements, models, [1000, 0, -500]);
    expect(topic).toMatchObject({
      id: 'c1',
      kind: 'hard',
      severity: 'critical',
      penetration: 1,
      penetrationKind: 'mesh',
      gap: null,
      point: [1001.5, 1, -499],
      bounds: { min: [1001, 0, -500], max: [1002, 2, -498] },
      a: { model: 'mep', modelName: 'MEP.ifc', expressId: 11, globalId: 'G-DUCT', type: 'IfcDuctSegment', storey: 'Level 2' },
      b: { model: 'str', modelName: 'STR.ifc', type: 'IfcBeam' },
    });
    expect(topic.volume).toBeCloseTo(4);
    expect(topic.overlapBoxVolume).toBeCloseTo(4);
    expect(topic.title).toBe('IfcDuctSegment "IfcDuctSegment 11" × IfcBeam "IfcBeam 22" · Level 2');
  });

  it('reports a gap and no volume for a clearance clash', () => {
    const [topic] = buildClashTopics([clearance], elements, models, [0, 0, 0]);
    expect(topic).toMatchObject({ kind: 'clearance', penetration: null, gap: 0.03, volume: null, overlapBoxVolume: null });
  });

  it('stops measuring volumes when the time budget runs out, but still bounds them', () => {
    let t = 0;
    const [topic] = buildClashTopics([hard], elements, models, [0, 0, 0], { volumeBudgetMs: 10, now: () => (t += 100) });
    expect(topic.volume).toBeNull();
    expect(topic.overlapBoxVolume).toBeCloseTo(4);
  });

  it('moves an element into another frame without touching the cached mesh it came from', () => {
    const moved = translateElement(duct, [10, 0, 0]);
    expect(moved.bounds).toEqual({ min: [10, 0, 0], max: [12, 2, 2] });
    expect(moved.positions[0]).toBe(10);
    expect(duct.positions[0]).toBe(0);
  });
});

function topic(overrides: Partial<ClashTopic> & { id: string }): ClashTopic {
  const side = { model: 'mep', modelName: 'MEP.ifc', expressId: 1, globalId: 'g1', type: 'IfcPipeSegment' };
  return {
    title: 't', rule: 'r', kind: 'hard', severity: 'major', penetration: 0.05, gap: null, volume: 0.001,
    overlapBoxVolume: 0.002, point: [0, 0, 0], bounds: { min: [0, 0, 0], max: [1, 1, 1] },
    a: side, b: { ...side, model: 'str', modelName: 'STR.ifc', globalId: 'g2', type: 'IfcBeam' },
    ...overrides,
  };
}

describe('clash topic filters', () => {
  const topics = [
    topic({ id: '1', severity: 'critical', penetration: 0.01, volume: 0.5 }),
    topic({ id: '2', severity: 'minor', penetration: 0.2, volume: 0.01 }),
    topic({ id: '3', severity: 'major', a: { model: 'arc', modelName: 'ARC.ifc', expressId: 3, globalId: 'g3', type: 'IfcWall' }, b: { model: 'arc', modelName: 'ARC.ifc', expressId: 4, globalId: 'g4', type: 'IfcDoor', name: 'Door D-12' } }),
  ];

  it('filters by model, severity, IFC type and text', () => {
    expect(filterTopics(topics, { models: ['str'] }).map((t) => t.id)).toEqual(['1', '2']);
    expect(filterTopics(topics, { severities: ['critical', 'major'] }).map((t) => t.id)).toEqual(['1', '3']);
    expect(filterTopics(topics, { types: ['IfcDoor'] }).map((t) => t.id)).toEqual(['3']);
    expect(filterTopics(topics, { search: 'd-12' }).map((t) => t.id)).toEqual(['3']);
    expect(filterTopics(topics, { models: ['str'], severities: ['minor'] }).map((t) => t.id)).toEqual(['2']);
    expect(filterTopics(topics, {})).toHaveLength(3);
  });

  it('counts facets once per topic and value', () => {
    const facets = topicFacets(topics);
    expect(facets.models).toEqual([
      { id: 'arc', label: 'ARC.ifc', count: 1 },
      { id: 'mep', label: 'MEP.ifc', count: 2 },
      { id: 'str', label: 'STR.ifc', count: 2 },
    ]);
    expect(facets.severities.map((f) => f.id)).toEqual(['critical', 'major', 'minor']);
    expect(facets.types.find((f) => f.id === 'IfcBeam')?.count).toBe(2);
  });

  it('sorts by severity, penetration depth or volume', () => {
    expect(sortTopics(topics, 'severity').map((t) => t.id)).toEqual(['1', '3', '2']);
    expect(sortTopics(topics, 'penetration').map((t) => t.id)).toEqual(['2', '3', '1']);
    expect(sortTopics(topics, 'volume').map((t) => t.id)).toEqual(['1', '2', '3']);
  });

  it('formats lengths and volumes at a reviewer\'s precision', () => {
    expect(formatLength(0.0423)).toBe('42 mm');
    expect(formatLength(1.234)).toBe('1.23 m');
    expect(formatVolume(0.0123)).toBe('0.012 m³');
    expect(formatVolume(0.00035)).toBe('350 cm³');
    expect(formatVolume(0)).toBe('0 m³');
  });

  it('titles a clash by its two elements and storey', () => {
    const a = { model: 'm', modelName: 'M', expressId: 1, globalId: 'g', type: 'IfcPipeSegment', name: 'P1', storey: 'L1' };
    expect(topicTitle('clearance', a, { ...a, type: 'IfcWall', name: undefined })).toBe('IfcPipeSegment "P1" too close to IfcWall · L1');
  });
});

describe('multi-model element keys', () => {
  it('round-trips model index and express id, and model 0 keys are the express ids', () => {
    const key = elementKey(3, 123456);
    expect(keyModel(key)).toBe(3);
    expect(keyExpressId(key)).toBe(123456);
    expect(elementKey(0, 42)).toBe(42);
  });

  it('hides switched-off models but always draws the clash under review in its colour', () => {
    const a = elementKey(1, 7);
    const other = elementKey(1, 8);
    const state: ViewState = {
      mode: 'xray',
      xray: false,
      hiddenTypes: new Set(['IfcBeam']),
      hiddenModels: new Set([1]),
      selection: new Set([a]),
      tints: new Map([[a, 'clashA']]),
    };
    expect(elementStyle(other, 'IfcWall', state).look).toBe('hidden');
    expect(elementStyle(a, 'IfcBeam', state)).toEqual({ look: 'solid', tint: 'clashA' });
    expect(elementStyle(elementKey(0, 8), 'IfcWall', state)).toEqual({ look: 'ghost', tint: 'none' });
  });
});
