/**
 * Binary packing of tessellated IFC meshes for the 3D viewer MCP App.
 *
 * The server meshes a model once (ifc-lite geometry) and ships it to the
 * viewer iframe through host-proxied tool calls, so there is no URL the
 * browser has to reach and nothing for the host's CSP to allow. Every chunk is
 * one tool result, and the host bridge is slow per call, so the format is made
 * to compress well (about 9x smaller than raw floats on real models):
 *
 * - vertices are welded: ifc-lite repeats a vertex per face for flat normals,
 *   and the viewer shades flat without normals, so exact duplicates go;
 * - positions are quantized to 16 bits within each mesh piece's own box, so
 *   the error is at most 1/131070 of the piece's extent (under 0.8 mm for a
 *   100 m element) — the viewer only draws them; clash geometry is server-side;
 * - positions are stored per axis and delta-coded, indices delta-coded, both
 *   as Uint16, which gzip compresses far better than interleaved floats.
 *
 * Layout (little-endian, sections 4-byte aligned): Uint32 header [FORMAT,
 * meshCount, vertexCount, indexCount]; per mesh (as arrays): expressId,
 * vertexCount, indexCount, typeIndex (Uint32 each), RGBA (Uint8 ×4), offset
 * (Float32 ×3: origin + box min), step (Float32 ×3); then positions (Uint16,
 * per mesh: all x deltas, all y deltas, all z deltas) and indices (Uint16,
 * per mesh: deltas of mesh-local indices). Positions decode to the model's
 * shared frame (offset + q × step).
 *
 * `unpackChunk` (also bundled into the browser app) decodes back to Float32
 * positions and Uint32 indices rebased to address the whole chunk.
 */

export interface PackableMesh {
  expressId: number;
  ifcType?: string;
  /** Positions are relative to this offset (ifc-lite's per-mesh RTC origin); packing adds it back. */
  origin?: ArrayLike<number>;
  positions: Float32Array;
  indices: Uint32Array;
  color: [number, number, number, number];
}

export interface UnpackedChunk {
  expressIds: Uint32Array;
  vertexCounts: Uint32Array;
  indexCounts: Uint32Array;
  typeIndices: Uint32Array;
  colors: Uint8Array;
  positions: Float32Array;
  indices: Uint32Array;
}

/** First header word; bumped whenever the layout changes. */
export const MESH_PACK_FORMAT = 2;
const HEADER_WORDS = 4;
/** Per-mesh table bytes: 4 Uint32, RGBA, offset and step. */
const MESH_TABLE_BYTES = 16 + 4 + 24;
const QMAX = 65_535;

const align4 = (n: number) => (n + 3) & ~3;

/** Packed bytes of one (welded, split) mesh piece, padding included. */
function meshBytes(mesh: PackableMesh): number {
  return MESH_TABLE_BYTES + 2 * mesh.positions.length + 2 * mesh.indices.length + 4;
}

/**
 * Merges vertices with bit-identical positions. ifc-lite emits one vertex per
 * face corner (for flat normals); real models keep 25–40% of them.
 */
export function weldMesh(mesh: PackableMesh): PackableMesh {
  const p = mesh.positions;
  const n = p.length / 3;
  if (n < 4) return mesh;
  const bits = new Uint32Array(p.buffer, p.byteOffset, p.length);
  let size = 16;
  while (size < 2 * n) size <<= 1;
  const mask = size - 1;
  const table = new Int32Array(size).fill(-1);
  const remap = new Uint32Array(n);
  const out = new Uint32Array(p.length);
  let count = 0;
  for (let v = 0; v < n; v++) {
    const x = bits[3 * v];
    const y = bits[3 * v + 1];
    const z = bits[3 * v + 2];
    let h = (Math.imul(x, 73_856_093) ^ Math.imul(y, 19_349_663) ^ Math.imul(z, 83_492_791)) & mask;
    for (;;) {
      const j = table[h];
      if (j < 0) {
        table[h] = count;
        out[3 * count] = x;
        out[3 * count + 1] = y;
        out[3 * count + 2] = z;
        remap[v] = count++;
        break;
      }
      if (out[3 * j] === x && out[3 * j + 1] === y && out[3 * j + 2] === z) {
        remap[v] = j;
        break;
      }
      h = (h + 1) & mask;
    }
  }
  if (count === n) return mesh;
  const indices = new Uint32Array(mesh.indices.length);
  for (let i = 0; i < indices.length; i++) indices[i] = remap[mesh.indices[i]];
  return { ...mesh, positions: new Float32Array(out.buffer, 0, 3 * count).slice(), indices };
}

function packOne(meshes: PackableMesh[], typeIndex: Map<string, number>): Uint8Array {
  const m = meshes.length;
  let vertexCount = 0;
  let indexCount = 0;
  for (const mesh of meshes) {
    vertexCount += mesh.positions.length / 3;
    indexCount += mesh.indices.length;
  }
  const tableAt = 4 * HEADER_WORDS;
  const positionsAt = tableAt + MESH_TABLE_BYTES * m;
  const indicesAt = positionsAt + align4(6 * vertexCount);
  const buffer = new ArrayBuffer(indicesAt + align4(2 * indexCount));
  new Uint32Array(buffer, 0, HEADER_WORDS).set([MESH_PACK_FORMAT, m, vertexCount, indexCount]);
  let offset = tableAt;
  const ids = new Uint32Array(buffer, offset, m);
  const vCounts = new Uint32Array(buffer, (offset += 4 * m), m);
  const iCounts = new Uint32Array(buffer, (offset += 4 * m), m);
  const types = new Uint32Array(buffer, (offset += 4 * m), m);
  const colors = new Uint8Array(buffer, (offset += 4 * m), 4 * m);
  const offsets = new Float32Array(buffer, (offset += 4 * m), 3 * m);
  const steps = new Float32Array(buffer, (offset += 12 * m), 3 * m);
  const positions = new Uint16Array(buffer, positionsAt, 3 * vertexCount);
  const indices = new Uint16Array(buffer, indicesAt, indexCount);

  let pBase = 0;
  let iBase = 0;
  meshes.forEach((mesh, k) => {
    const p = mesh.positions;
    const verts = p.length / 3;
    if (verts > QMAX + 1) throw new Error(`mesh piece has ${verts} vertices, over ${QMAX + 1}`);
    ids[k] = mesh.expressId;
    vCounts[k] = verts;
    iCounts[k] = mesh.indices.length;
    types[k] = typeIndex.get(mesh.ifcType ?? '') ?? 0;
    for (let c = 0; c < 4; c++) colors[4 * k + c] = Math.round(Math.min(1, Math.max(0, mesh.color[c])) * 255);
    for (let a = 0; a < 3; a++) {
      let lo = Infinity;
      let hi = -Infinity;
      for (let v = a; v < p.length; v += 3) {
        if (p[v] < lo) lo = p[v];
        if (p[v] > hi) hi = p[v];
      }
      if (verts === 0) lo = hi = 0;
      const step = (hi - lo) / QMAX;
      offsets[3 * k + a] = lo + (mesh.origin ? mesh.origin[a] : 0);
      steps[3 * k + a] = step;
      let prev = 0;
      for (let v = 0; v < verts; v++) {
        const q = step > 0 ? Math.round((p[3 * v + a] - lo) / step) : 0;
        positions[pBase + a * verts + v] = (q - prev) & 0xffff;
        prev = q;
      }
    }
    let prev = 0;
    for (let i = 0; i < mesh.indices.length; i++) {
      const index = mesh.indices[i];
      indices[iBase + i] = (index - prev) & 0xffff;
      prev = index;
    }
    pBase += 3 * verts;
    iBase += mesh.indices.length;
  });
  return new Uint8Array(buffer);
}

/** Bounding box of `meshes` in the shared frame (origins added); zero box when empty. */
export function meshesBounds(meshes: PackableMesh[]): { min: [number, number, number]; max: [number, number, number] } {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const mesh of meshes) {
    const p = mesh.positions;
    for (let a = 0; a < 3; a++) {
      const o = mesh.origin ? mesh.origin[a] : 0;
      for (let v = a; v < p.length; v += 3) {
        const x = p[v] + o;
        if (x < min[a]) min[a] = x;
        if (x > max[a]) max[a] = x;
      }
    }
  }
  if (min[0] > max[0]) return { min: [0, 0, 0], max: [0, 0, 0] };
  return { min, max };
}

function spread10(x: number): number {
  x &= 0x3ff;
  x = (x | (x << 16)) & 0x030000ff;
  x = (x | (x << 8)) & 0x0300f00f;
  x = (x | (x << 4)) & 0x030c30c3;
  return (x | (x << 2)) & 0x09249249;
}

/**
 * `meshes` reordered along a Morton (Z-order) curve of their box centres, so
 * consecutive meshes — and so each packed chunk — cover a compact region. The
 * viewer can then frustum-cull whole chunks when zoomed in, and a model
 * streams in region by region. The sort is stable for equal codes.
 */
export function spatialOrder<T extends PackableMesh>(meshes: T[]): T[] {
  const { min, max } = meshesBounds(meshes);
  const size = [max[0] - min[0] || 1, max[1] - min[1] || 1, max[2] - min[2] || 1];
  const codes = meshes.map((mesh) => {
    const { min: lo, max: hi } = meshesBounds([mesh]);
    let code = 0;
    for (let a = 0; a < 3; a++) code |= spread10(Math.floor((((lo[a] + hi[a]) / 2 - min[a]) / size[a]) * 1023)) << a;
    return code;
  });
  return meshes.map((mesh, i) => ({ mesh, code: codes[i], i })).sort((x, y) => x.code - y.code || x.i - y.i).map((x) => x.mesh);
}

/** Raw (Float32 + Uint32) bytes of one mesh piece. Small enough that one piece always fits a chunk, even if it does not compress at all. */
export const MAX_PIECE_BYTES = 64 * 1024;

/** Splits a mesh whose raw size exceeds `maxBytes` into triangle ranges, each with only the vertices it uses. */
export function splitMesh(mesh: PackableMesh, maxBytes = MAX_PIECE_BYTES): PackableMesh[] {
  if (20 + mesh.positions.byteLength + mesh.indices.byteLength <= maxBytes) return [mesh];
  // Worst case a triangle brings 3 new vertices: 3 × 4 index bytes + 3 × 12 position bytes.
  const trianglesPerPiece = Math.max(1, Math.floor((maxBytes - 20) / 48));
  const pieces: PackableMesh[] = [];
  for (let start = 0; start < mesh.indices.length; start += 3 * trianglesPerPiece) {
    const slice = mesh.indices.subarray(start, start + 3 * trianglesPerPiece);
    const remap = new Map<number, number>();
    const indices = new Uint32Array(slice.length);
    for (let i = 0; i < slice.length; i++) {
      let local = remap.get(slice[i]);
      if (local === undefined) remap.set(slice[i], (local = remap.size));
      indices[i] = local;
    }
    const positions = new Float32Array(3 * remap.size);
    for (const [src, dst] of remap) positions.set(mesh.positions.subarray(3 * src, 3 * src + 3), 3 * dst);
    pieces.push({ ...mesh, positions, indices });
  }
  return pieces;
}

/**
 * Packs `meshes` into chunks whose `encode`d form is at most `maxEncodedChars`
 * long. Meshes are welded, then big ones split (see `splitMesh`), so an
 * element can span several entries and chunks. Chunk sizes follow the
 * compression ratio seen so far; a chunk that still encodes too long is
 * retried with fewer meshes.
 */
export function packEncodedChunks(
  meshes: PackableMesh[],
  maxEncodedChars: number,
  encode: (chunk: Uint8Array) => string,
): { types: string[]; chunks: string[] } {
  const types = [...new Set(meshes.map((mesh) => mesh.ifcType ?? ''))].sort();
  const typeIndex = new Map(types.map((type, i) => [type, i]));
  const pieces = meshes.flatMap((mesh) => splitMesh(weldMesh(mesh)));
  const chunks: string[] = [];
  let charsPerByte = 1;
  for (let start = 0; start < pieces.length; ) {
    let budget = (0.9 * maxEncodedChars) / charsPerByte;
    for (;;) {
      let end = start;
      let bytes = 0;
      while (end < pieces.length && (end === start || bytes + meshBytes(pieces[end]) <= budget)) bytes += meshBytes(pieces[end++]);
      const raw = packOne(pieces.slice(start, end), typeIndex);
      const encoded = encode(raw);
      if (encoded.length <= maxEncodedChars || end - start === 1) {
        if (encoded.length > maxEncodedChars) throw new Error(`mesh piece encodes to ${encoded.length} chars, over ${maxEncodedChars}`);
        chunks.push(encoded);
        charsPerByte = encoded.length / raw.byteLength;
        start = end;
        break;
      }
      budget = (bytes * 0.9 * maxEncodedChars) / encoded.length;
    }
  }
  return { types, chunks };
}

/** Decodes a chunk produced by `packEncodedChunks` (after gunzip). `bytes` must start 4-byte aligned. */
export function unpackChunk(bytes: Uint8Array): UnpackedChunk {
  const { buffer, byteOffset } = bytes;
  const [format, m, vertexCount, indexCount] = new Uint32Array(buffer, byteOffset, HEADER_WORDS);
  if (format !== MESH_PACK_FORMAT) throw new Error(`Unsupported geometry chunk format ${format}; reload the viewer.`);
  let offset = byteOffset + 4 * HEADER_WORDS;
  const expressIds = new Uint32Array(buffer, offset, m);
  const vertexCounts = new Uint32Array(buffer, (offset += 4 * m), m);
  const indexCounts = new Uint32Array(buffer, (offset += 4 * m), m);
  const typeIndices = new Uint32Array(buffer, (offset += 4 * m), m);
  const colors = new Uint8Array(buffer, (offset += 4 * m), 4 * m);
  const offsets = new Float32Array(buffer, (offset += 4 * m), 3 * m);
  const steps = new Float32Array(buffer, (offset += 12 * m), 3 * m);
  const positionsAt = offset + 12 * m;
  const packedPositions = new Uint16Array(buffer, positionsAt, 3 * vertexCount);
  const packedIndices = new Uint16Array(buffer, positionsAt + align4(6 * vertexCount), indexCount);

  const positions = new Float32Array(3 * vertexCount);
  const indices = new Uint32Array(indexCount);
  let vBase = 0;
  let iBase = 0;
  for (let k = 0; k < m; k++) {
    const verts = vertexCounts[k];
    for (let a = 0; a < 3; a++) {
      const o = offsets[3 * k + a];
      const s = steps[3 * k + a];
      const src = 3 * vBase + a * verts;
      let q = 0;
      for (let v = 0; v < verts; v++) {
        q = (q + packedPositions[src + v]) & 0xffff;
        positions[3 * (vBase + v) + a] = o + q * s;
      }
    }
    let index = 0;
    for (let i = 0; i < indexCounts[k]; i++) {
      index = (index + packedIndices[iBase + i]) & 0xffff;
      indices[iBase + i] = index + vBase;
    }
    vBase += verts;
    iBase += indexCounts[k];
  }
  return { expressIds, vertexCounts, indexCounts, typeIndices, colors, positions, indices };
}
