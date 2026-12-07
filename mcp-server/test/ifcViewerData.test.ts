import { gunzipSync, gzipSync } from 'node:zlib';
import { MAX_PIECE_BYTES, meshesBounds, packEncodedChunks, spatialOrder, splitMesh, unpackChunk, weldMesh, type PackableMesh } from '../src/ifc/meshPack';
import { APP_RESULT_MAX_CHARS, describeSelection, fitElementDetails, getSelection, saveSelection, SELECTION_PAGE_SIZE } from '../src/ifc/viewerData';
import { chipLabel, elementStyle, type ViewState } from '../src/ifc/viewerVisibility';

function mesh(expressId: number, ifcType: string, triangles: number): PackableMesh {
  const positions = new Float32Array(9 * triangles).map((_, i) => expressId + i);
  const indices = new Uint32Array(3 * triangles).map((_, i) => i);
  return { expressId, ifcType, positions, indices, color: [1, 0.5, 0, 1] };
}

const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const fromBase64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));
const gzipBase64 = (bytes: Uint8Array) => gzipSync(bytes).toString('base64');

/** Pseudo-random positions: compresses about as badly as real coordinates. */
function noisyMesh(expressId: number, triangles: number): PackableMesh {
  let seed = expressId;
  const positions = new Float32Array(9 * triangles).map(() => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) * 100);
  const indices = new Uint32Array(3 * triangles).map((_, i) => i);
  return { expressId, ifcType: 'IfcWall', positions, indices, color: [1, 1, 1, 1] };
}

/** Every triangle of `c` as 9 coordinates, for comparing geometry independent of vertex order. */
function trianglesOf(c: { positions: Float32Array; indices: Uint32Array }): number[][] {
  const out: number[][] = [];
  for (let i = 0; i < c.indices.length; i += 3) {
    out.push([0, 1, 2].flatMap((k) => [...c.positions.slice(3 * c.indices[i + k], 3 * c.indices[i + k] + 3)]));
  }
  return out;
}

describe('meshPack', () => {
  it('round-trips meshes, splitting chunks by encoded size and rebasing indices per chunk', () => {
    const meshes = [mesh(1, 'IfcWall', 2), mesh(2, 'IfcBeam', 1), mesh(3, 'IfcWall', 3)];
    const packed = packEncodedChunks(meshes, 300, toBase64);
    expect(packed.types).toEqual(['IfcBeam', 'IfcWall']);
    expect(packed.chunks.length).toBeGreaterThan(1);
    for (const chunk of packed.chunks) expect(chunk.length).toBeLessThanOrEqual(300);

    const all = packed.chunks.map((c) => unpackChunk(fromBase64(c)));
    expect(all.flatMap((c) => [...c.expressIds])).toEqual([1, 2, 3]);
    for (const c of all) {
      expect(Math.max(...c.indices)).toBe(c.positions.length / 3 - 1);
      expect([...c.colors.slice(0, 4)]).toEqual([255, 128, 0, 255]);
    }
    const one = unpackChunk(fromBase64(packEncodedChunks(meshes, 1e9, toBase64).chunks[0]));
    expect([...one.typeIndices]).toEqual([1, 0, 1]);
    expect([...one.vertexCounts]).toEqual([6, 3, 9]);
    expect(one.indices[6]).toBe(6); // second mesh's first index, rebased past the first mesh's 6 vertices
    expect(one.positions[18]).toBeCloseTo(2, 3);
  });

  it('adds each mesh origin to its positions', () => {
    const m = { ...mesh(1, 'IfcWall', 1), origin: [10, 20, 30] };
    const c = unpackChunk(fromBase64(packEncodedChunks([m], 1e9, toBase64).chunks[0]));
    expect([...c.positions.slice(0, 3)].map((x) => Math.round(x * 1000) / 1000)).toEqual([11, 22, 33]);
  });

  it('welds duplicate vertices and keeps every triangle', () => {
    // A unit quad as two triangles with a vertex per corner per triangle (6 vertices, 4 distinct).
    const quad: PackableMesh = {
      expressId: 5, ifcType: 'IfcSlab', color: [1, 1, 1, 1],
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0]),
      indices: new Uint32Array([0, 1, 2, 3, 4, 5]),
    };
    const welded = weldMesh(quad);
    expect(welded.positions.length / 3).toBe(4);
    expect(trianglesOf(welded)).toEqual(trianglesOf(quad));
    const c = unpackChunk(fromBase64(packEncodedChunks([quad], 1e9, toBase64).chunks[0]));
    expect(c.vertexCounts[0]).toBe(4);
    expect(trianglesOf(c)).toEqual(trianglesOf(quad));
  });

  it('quantizes positions to within 1/131070 of each piece\'s extent', () => {
    const m = noisyMesh(3, 2_000); // coordinates spread over 0..100
    m.origin = [700, 15, -610]; // a shifted render frame
    const c = unpackChunk(fromBase64(packEncodedChunks([m], 1e9, toBase64).chunks[0]));
    const expected = trianglesOf({ ...m, positions: m.positions.map((x, i) => x + m.origin![i % 3]) });
    const actual = trianglesOf(c);
    expect(actual).toHaveLength(expected.length);
    let worst = 0;
    actual.forEach((tri, t) => tri.forEach((x, k) => (worst = Math.max(worst, Math.abs(x - expected[t][k])))));
    expect(worst).toBeLessThanOrEqual(100 / 131_070 + 1e-4);
  });

  it('rejects a chunk in another format', () => {
    const bytes = fromBase64(packEncodedChunks([mesh(1, 'IfcWall', 1)], 1e9, toBase64).chunks[0]);
    new Uint32Array(bytes.buffer, bytes.byteOffset, 1)[0] = 1;
    expect(() => unpackChunk(bytes)).toThrow(/format 1/);
  });

  it('orders meshes along a space-filling curve and bounds them', () => {
    const at = (expressId: number, x: number, y: number, z: number): PackableMesh => ({
      expressId, color: [1, 1, 1, 1], indices: new Uint32Array([0, 1, 2]), positions: new Float32Array([x, y, z, x + 1, y, z, x, y + 1, z]),
    });
    const meshes = [at(1, 90, 90, 90), at(2, 0, 0, 0), at(3, 91, 90, 90), at(4, 1, 0, 0)];
    expect(spatialOrder(meshes).map((m) => m.expressId)).toEqual([2, 4, 1, 3]);
    expect(meshesBounds(meshes)).toEqual({ min: [0, 0, 0], max: [92, 91, 90] });
  });

  it('splits a big mesh into pieces that keep every triangle', () => {
    const big = noisyMesh(7, 20_000);
    const pieces = splitMesh(big);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.reduce((n, p) => n + p.indices.length, 0)).toBe(big.indices.length);
    for (const p of pieces) expect(20 + p.positions.byteLength + p.indices.byteLength).toBeLessThanOrEqual(MAX_PIECE_BYTES);
    const last = pieces[pieces.length - 1];
    const tri = big.indices.length / 3 - 1;
    expect([...last.positions.slice(3 * last.indices[last.indices.length - 1], 3 * last.indices[last.indices.length - 1] + 3)])
      .toEqual([...big.positions.slice(3 * (3 * tri + 2), 3 * (3 * tri + 2) + 3)]);
  });

  it('keeps every gzip+base64 geometry chunk of a large model under the app result cap', () => {
    // ~1.2M triangles' worth of raw data spread over many meshes, plus one huge mesh.
    const meshes = [noisyMesh(1, 200_000), ...Array.from({ length: 400 }, (_, i) => noisyMesh(i + 2, 500))];
    const packed = packEncodedChunks(meshes, 90_000, gzipBase64);
    const longest = Math.max(...packed.chunks.map((c) => c.length));
    expect(longest).toBeLessThanOrEqual(90_000);
    expect(longest).toBeGreaterThan(60_000); // chunks are filled, not split needlessly small
    const triangles = packed.chunks.reduce((n, c) => n + unpackChunk(new Uint8Array(gunzipSync(Buffer.from(c, 'base64')))).indices.length / 3, 0);
    expect(triangles).toBe(400_000);
  });
});

describe('fitElementDetails', () => {
  it('returns small details unchanged', () => {
    const d = { expressId: 1, type: 'IfcWall', name: 'W', globalId: 'g', sets: [{ name: 'P', kind: 'pset' as const, values: { a: 1 } }] };
    expect(fitElementDetails(d)).toBe(d);
  });

  it('cuts long values and drops trailing sets until the details fit', () => {
    const values = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`p${i}`, 'x'.repeat(5_000)]));
    const sets = Array.from({ length: 10 }, (_, i) => ({ name: `Set${i}`, kind: 'pset' as const, values }));
    const fitted = fitElementDetails({ expressId: 1, type: 'IfcWall', name: 'W', globalId: 'g', sets });
    expect(JSON.stringify(fitted).length).toBeLessThanOrEqual(APP_RESULT_MAX_CHARS);
    expect(fitted.truncated).toBe(true);
    expect(fitted.sets[0].name).toBe('Set0');
  });
});

describe('selections', () => {
  it('stores a selection under an opaque id readable only for the same file', () => {
    const id = saveSelection({ fileId: 'f1', label: 'IfcColumn', expressIds: [5, 6] });
    expect(id).toMatch(/^sel_/);
    expect(getSelection(id, 'f1')).toEqual({ fileId: 'f1', label: 'IfcColumn', expressIds: [5, 6] });
    expect(getSelection(id, 'other')).toBeUndefined();
    expect(getSelection('sel_unknown', 'f1')).toBeUndefined();
  });

  it('keeps the spec a selection came from, so the viewer can resolve it again after a restart', () => {
    const spec = { filter: { type: 'IfcDoor', property: { path: 'Pset_DoorCommon.FireRating', op: 'exists' } } };
    const id = saveSelection({ fileId: 'f1', label: describeSelection(spec), expressIds: [7], spec });
    expect(getSelection(id, 'f1')?.spec).toEqual(spec);
  });

  it('fits a full page of the largest express ids in one app result', () => {
    const page = { label: 'x'.repeat(500), total: 1e6, offset: 1e6, expressIds: Array(SELECTION_PAGE_SIZE).fill(2 ** 31 - 1) };
    expect(JSON.stringify({ content: [{ type: 'text', text: page.label }], structuredContent: page }).length).toBeLessThanOrEqual(APP_RESULT_MAX_CHARS);
  });

  it('describes a selection for the filter chip', () => {
    expect(describeSelection({ filter: { type: 'IfcColumn', property: { path: 'Tekla Quantity.Weight', op: '>', value: 500 } } }))
      .toBe('IfcColumn · Tekla Quantity.Weight > 500');
    expect(describeSelection({ globalIds: ['a'] })).toBe('1 GlobalId');
    expect(describeSelection({})).toBe('All elements');
  });
});

describe('elementStyle', () => {
  const base: ViewState = { mode: 'xray', hiddenTypes: new Set(), xray: false };
  const sel = new Set([1]);

  it('shows everything solid without a selection', () => {
    expect(elementStyle(2, 'IfcWall', base)).toEqual({ look: 'solid', tint: 'none' });
  });

  it.each([
    ['isolate', { look: 'solid', tint: 'none' }, { look: 'hidden', tint: 'none' }],
    ['xray', { look: 'solid', tint: 'selected' }, { look: 'ghost', tint: 'none' }],
    ['highlight', { look: 'solid', tint: 'selected' }, { look: 'solid', tint: 'none' }],
  ] as const)('%s mode styles members and the rest', (mode, member, rest) => {
    const state = { ...base, mode, selection: sel };
    expect(elementStyle(1, 'IfcWall', state)).toEqual(member);
    expect(elementStyle(2, 'IfcWall', state)).toEqual(rest);
  });

  it('hides switched-off classes, ghosts non-members under x-ray, and always shows the picked element', () => {
    const state: ViewState = { ...base, hiddenTypes: new Set(['IfcSlab']), xray: true, picked: 3 };
    expect(elementStyle(2, 'IfcSlab', state).look).toBe('hidden');
    expect(elementStyle(2, 'IfcWall', state).look).toBe('ghost');
    expect(elementStyle(3, 'IfcSlab', state)).toEqual({ look: 'solid', tint: 'picked' });
  });

  it('labels the chip', () => {
    expect(chipLabel('IfcColumn', 120, 315)).toBe('IfcColumn · 120 of 315');
  });
});
