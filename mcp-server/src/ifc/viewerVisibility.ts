/**
 * Pure display logic for the 3D viewer app (browser/ifcViewerApp.ts): which
 * elements are drawn solid, ghosted, or hidden, and which get a highlight
 * colour. Kept free of DOM/three.js so it is unit-tested under Node.
 *
 * The viewer can hold several models (coordination, clash review), so an
 * element is addressed by a numeric key combining its model's index in the
 * view with its express id (`elementKey`). For model 0 the key is the express
 * id itself, so single-model selections need no translation.
 */

export type SelectionMode = 'isolate' | 'xray' | 'highlight';
export type ElementLook = 'solid' | 'ghost' | 'hidden';
/** clashA / clashB: the two sides of the clash being reviewed. */
export type ElementTint = 'none' | 'selected' | 'picked' | 'clashA' | 'clashB';

/** Express ids are below 2^32; model indices are small, so keys stay exact doubles. */
const MODEL_STRIDE = 2 ** 32;

export function elementKey(modelIndex: number, expressId: number): number {
  return modelIndex * MODEL_STRIDE + expressId;
}

export function keyModel(key: number): number {
  return Math.floor(key / MODEL_STRIDE);
}

export function keyExpressId(key: number): number {
  return key % MODEL_STRIDE;
}

export interface ViewState {
  /** Elements named by the chat or a filter (element keys); undefined = no filter. */
  selection?: ReadonlySet<number>;
  mode: SelectionMode;
  /** IFC classes the user switched off in the viewer. */
  hiddenTypes: ReadonlySet<string>;
  /** Models (indices) switched off in the coordination/clash legend. */
  hiddenModels?: ReadonlySet<number>;
  /** X-ray toggle: ghost everything that is not selected/picked. */
  xray: boolean;
  /** Element whose properties are open in the side panel. */
  picked?: number;
  /** Per-element highlight that wins over the selection tint (the clash under review). */
  tints?: ReadonlyMap<number, ElementTint>;
}

export interface ElementStyle {
  look: ElementLook;
  tint: ElementTint;
}

export function elementStyle(key: number, type: string, state: ViewState): ElementStyle {
  const picked = state.picked === key;
  if (picked) return { look: 'solid', tint: 'picked' };
  const emphasis = state.tints?.get(key);
  // The clash under review is always drawn, even if its class or model is switched off.
  if (emphasis && emphasis !== 'none') return { look: 'solid', tint: emphasis };
  if (state.hiddenModels?.has(keyModel(key))) return { look: 'hidden', tint: 'none' };
  if (state.hiddenTypes.has(type)) return { look: 'hidden', tint: 'none' };
  const inSelection = state.selection?.has(key) ?? false;
  const tint: ElementTint = inSelection && state.mode !== 'isolate' ? 'selected' : 'none';
  if (state.selection && !inSelection) {
    if (state.mode === 'isolate') return { look: 'hidden', tint };
    if (state.mode === 'xray') return { look: 'ghost', tint };
  }
  if (state.xray && !inSelection) return { look: 'ghost', tint };
  return { look: 'solid', tint };
}

/** Text for the filter chip, e.g. "IfcColumn · 120 of 315". */
export function chipLabel(label: string, matched: number, total: number): string {
  return `${label} · ${matched} of ${total}`;
}

/** Model colours, as 0-255 RGB: ifc-lite's viewer palette (@ifc-lite/viewer-core), so the apps look like ifc-lite. */
export const MODEL_PALETTE: readonly [number, number, number][] = [
  [59, 140, 245],
  [41, 186, 112],
  [230, 77, 61],
  [242, 196, 15],
  [153, 92, 181],
  [255, 128, 13],
  [26, 189, 189],
  [212, 84, 148],
  [97, 179, 61],
  [89, 120, 217],
];

export function modelColour(modelIndex: number): [number, number, number] {
  return MODEL_PALETTE[modelIndex % MODEL_PALETTE.length];
}
