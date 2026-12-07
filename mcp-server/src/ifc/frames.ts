/**
 * Render frame -> world coordinates for meshes out of @ifc-lite/geometry.
 *
 * Meshes are not in the file's own coordinates: the WASM pass subtracts an RTC
 * offset (`wasmRtcOffset`, IFC Z-up) and the coordinate handler may subtract a
 * further `originShift` (already in the Y-up mesh axes), both chosen per model
 * to keep float32 precision usable for georeferenced files. Two models meshed
 * separately can therefore sit in different frames even when they share world
 * coordinates, so federating them (the coordination viewer, cross-model clash)
 * means translating each by the difference of their offsets.
 *
 * Mirrors `totalYupOffset` / `renderFrameWorldOffset` in
 * @ifc-lite/geometry/world-frame. It is repeated here (pure, synchronous)
 * because that package is ESM-only and reached through a runtime import();
 * test/ifcClashReview.test.ts pins the formula.
 */

export type V3 = [number, number, number];

interface XYZ {
  x: number;
  y: number;
  z: number;
}

/** The two offsets a CoordinateInfo records; either may be absent (a model near the origin). */
export interface RenderFrameInfo {
  originShift?: XYZ | null;
  wasmRtcOffset?: XYZ | null;
}

/** Translation from the render frame to world coordinates, in the meshes' Y-up axes. */
export function renderToWorldYup(info?: RenderFrameInfo | null): V3 {
  const shift = info?.originShift ?? { x: 0, y: 0, z: 0 };
  const rtc = info?.wasmRtcOffset ?? { x: 0, y: 0, z: 0 };
  // IFC Z-up (x, y, z) is Y-up (x, z, -y).
  return [shift.x + rtc.x, shift.y + rtc.z, shift.z - rtc.y];
}

/** Y-up mesh axes -> IFC Z-up axes (what BCF viewpoints and the IFC file use). */
export function yupToZup([x, y, z]: V3): V3 {
  return [x + 0, 0 - z, y + 0];
}

export function addV3(a: V3, b: V3): V3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

export function subV3(a: V3, b: V3): V3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export function isZeroV3(v: V3, epsilon = 1e-9): boolean {
  return Math.abs(v[0]) <= epsilon && Math.abs(v[1]) <= epsilon && Math.abs(v[2]) <= epsilon;
}
