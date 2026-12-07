/**
 * How much two clashing solids overlap, in volume.
 *
 * The clash engine reports a penetration *depth* (`Clash.distance`, negative
 * for a hard clash) and the overlap region of the two elements' bounding boxes
 * (`Clash.bounds`), but not the intersected volume. The box alone overstates
 * it badly — a round duct through a slab has an overlap box far larger than the
 * piece of duct actually inside the concrete — so the volume is measured by
 * sampling: a regular grid of points inside the overlap box, each tested for
 * being inside both meshes, and the box volume scaled by the share that is.
 *
 * Inside/outside is a ray-parity test along +X. Triangles are double-sided and
 * may be duplicated across submeshes, so crossings are de-duplicated by
 * position before counting; a ray grazing an edge is avoided by nudging the
 * sample grid off the box's symmetry planes. The result is an estimate whose
 * resolution is one grid cell (boxVolume / samples).
 */

import type { V3 } from './frames';

export interface Box {
  min: V3;
  max: V3;
}

export interface TriangleMesh {
  positions: ArrayLike<number>;
  indices: ArrayLike<number>;
}

export interface PenetrationVolume {
  /** Estimated volume inside both solids, m³ (mesh units cubed). */
  volume: number;
  /** Volume of the overlap box the samples were drawn from: an upper bound. */
  boxVolume: number;
  samples: number;
  /** Samples found inside both solids. */
  hits: number;
}

/** Triangles that a +X ray starting inside `box` can cross, flattened to 9 coordinates each. */
function candidateTriangles(mesh: TriangleMesh, box: Box): Float64Array {
  const { positions: p, indices: idx } = mesh;
  const out: number[] = [];
  for (let t = 0; t + 2 < idx.length; t += 3) {
    const a = 3 * idx[t];
    const b = 3 * idx[t + 1];
    const c = 3 * idx[t + 2];
    const maxX = Math.max(p[a], p[b], p[c]);
    if (maxX < box.min[0]) continue;
    if (Math.max(p[a + 1], p[b + 1], p[c + 1]) < box.min[1] || Math.min(p[a + 1], p[b + 1], p[c + 1]) > box.max[1]) continue;
    if (Math.max(p[a + 2], p[b + 2], p[c + 2]) < box.min[2] || Math.min(p[a + 2], p[b + 2], p[c + 2]) > box.max[2]) continue;
    out.push(p[a], p[a + 1], p[a + 2], p[b], p[b + 1], p[b + 2], p[c], p[c + 1], p[c + 2]);
  }
  return Float64Array.from(out);
}

const CROSSING_EPSILON = 1e-9;

/** Parity of distinct crossings of the +X ray from (x, y, z) with `tris`. */
export function insideMesh(x: number, y: number, z: number, tris: Float64Array): boolean {
  const crossings: number[] = [];
  for (let i = 0; i < tris.length; i += 9) {
    const ay = tris[i + 1], az = tris[i + 2];
    const by = tris[i + 4], bz = tris[i + 5];
    const cy = tris[i + 7], cz = tris[i + 8];
    // Barycentric coordinates of (y, z) in the triangle's YZ projection.
    const det = (by - ay) * (cz - az) - (cy - ay) * (bz - az);
    if (Math.abs(det) < 1e-15) continue; // parallel to the ray
    const u = ((y - ay) * (cz - az) - (cy - ay) * (z - az)) / det;
    const v = ((by - ay) * (z - az) - (y - ay) * (bz - az)) / det;
    if (u < 0 || v < 0 || u + v > 1) continue;
    const hitX = tris[i] + u * (tris[i + 3] - tris[i]) + v * (tris[i + 6] - tris[i]);
    if (hitX > x) crossings.push(hitX);
  }
  if (crossings.length === 0) return false;
  crossings.sort((m, n) => m - n);
  let distinct = 1;
  for (let k = 1; k < crossings.length; k++) {
    if (crossings[k] - crossings[k - 1] > CROSSING_EPSILON) distinct += 1;
  }
  return distinct % 2 === 1;
}

/**
 * Estimated volume inside both `a` and `b`, sampled on a `resolution`³ grid
 * inside `box` (their overlap region). Both meshes must be in the same frame
 * as `box`.
 */
export function penetrationVolume(a: TriangleMesh, b: TriangleMesh, box: Box, resolution = 10): PenetrationVolume {
  const size: V3 = [box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]];
  const boxVolume = Math.max(0, size[0]) * Math.max(0, size[1]) * Math.max(0, size[2]);
  const n = Math.max(1, Math.floor(resolution));
  const samples = n * n * n;
  if (boxVolume === 0) return { volume: 0, boxVolume: 0, samples, hits: 0 };

  const trisA = candidateTriangles(a, box);
  const trisB = candidateTriangles(b, box);
  // Cell centres, nudged by small irrational fractions so no sample lies on a
  // symmetry plane of an axis-aligned element (where its rays would graze edges).
  const at = (axis: number, i: number) => box.min[axis] + size[axis] * ((i + 0.5 + 0.0137 * Math.SQRT2 * (axis + 1)) / n);
  let hits = 0;
  for (let i = 0; i < n; i++) {
    const x = at(0, i);
    for (let j = 0; j < n; j++) {
      const y = at(1, j);
      for (let k = 0; k < n; k++) {
        const z = at(2, k);
        if (insideMesh(x, y, z, trisA) && insideMesh(x, y, z, trisB)) hits += 1;
      }
    }
  }
  return { volume: (boxVolume * hits) / samples, boxVolume, samples, hits };
}
