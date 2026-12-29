import type { CadEntity2D } from "./types.js";

export type Matrix = readonly [number, number, number, number, number, number];
export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

export function compose([a,b,c,d,e,f]: Matrix, [g,h,i,j,k,l]: Matrix): Matrix {
  return [a*g+c*h, b*g+d*h, a*i+c*j, b*i+d*j, a*k+c*l+e, b*k+d*l+f];
}

// Ordinate dimensions measure along one axis of a rotated user coordinate system (UCS).
function measuredAxis(ordinateX: boolean, rotationDeg: number) {
  const radians = rotationDeg * Math.PI / 180;
  const x = Math.cos(radians), y = Math.sin(radians);
  return ordinateX ? [x, y] as const : [-y, x] as const;
}

export function projectedLength(dx: number, dy: number, rotationDeg: number, ordinateX = true) {
  const [ux, uy] = measuredAxis(ordinateX, rotationDeg);
  return Math.abs(dx*ux + dy*uy);
}

// DXF 14 is the leader endpoint, not the datum. Use the same fallback in SVG and CAD.
export function dimensionMeasurement(e: CadEntity2D): number {
  if (e.measurement !== undefined) return e.measurement;
  const { x1 = 0, y1 = 0, x2 = 0, y2 = 0, dimRotationDeg = 0 } = e;
  if (e.dimKind === "ordinate" && e.definition) {
    return projectedLength(x1-e.definition.x, y1-e.definition.y, dimRotationDeg, e.ordinateX ?? false);
  }
  if (e.dimKind === "linear") return projectedLength(x2-x1, y2-y1, dimRotationDeg);
  return Math.hypot(x2-x1, y2-y1);
}

// Similarity transforms preserve circles and the magnitude of polyline bulges.
// Nonuniform inserts tessellate their curves before calling this helper.
export function transformEntity([a,b,c,d,tx,ty]: Matrix, e: CadEntity2D): CadEntity2D {
  const point = (x: number, y: number) => ({ x: a*x+c*y+tx, y: b*x+d*y+ty });
  const angle = (deg: number) => {
    const rad = deg * Math.PI / 180;
    const x = Math.cos(rad), y = Math.sin(rad);
    return Math.atan2(b*x+d*y, a*x+c*y) * 180 / Math.PI;
  };
  let dimRotationDeg = e.dimRotationDeg === undefined ? undefined : angle(e.dimRotationDeg);
  let { ordinateX, measurement } = e;
  if (e.kind === "dimension" && e.dimKind === "ordinate") {
    const [ux, uy] = measuredAxis(ordinateX ?? false, e.dimRotationDeg ?? 0);
    const x = a*ux+c*uy, y = b*ux+d*uy;
    const scale = Math.hypot(x,y);
    if (measurement !== undefined) measurement *= scale;
    // Canonicalize world-aligned ordinates. Otherwise preserve the UCS X axis;
    // reflection reverses the sign of Y but not its absolute projection.
    if (Math.abs(y) <= 1e-6 * scale) {
      ordinateX = true;
      dimRotationDeg = 0;
    } else if (Math.abs(x) <= 1e-6 * scale) {
      ordinateX = false;
      dimRotationDeg = 0;
    } else {
      dimRotationDeg = angle(e.dimRotationDeg ?? 0);
    }
  } else if (e.kind === "dimension" && measurement !== undefined &&
      ["linear", "aligned", "radius", "diameter"].includes(e.dimKind ?? "aligned")) {
    measurement *= Math.hypot(a, b);
  }
  const mirror = a*d-b*c < 0;
  // Factor a reflection out of the transformed text basis. DXF applies
  // generation flags in glyph space, before rotation about the insertion point.
  const reflection = mirror && e.kind === "text" ? (a < 0 ? 2 : 4) : 0;
  const p = e.x1 !== undefined && e.y1 !== undefined && point(e.x1, e.y1);
  const q = e.x2 !== undefined && e.y2 !== undefined && point(e.x2, e.y2);
  const center = e.cx !== undefined && e.cy !== undefined && point(e.cx, e.cy);
  const start = e.startAngleDeg ?? 0, end = e.endAngleDeg ?? 90;
  return {
    ...e,
    ...(p && { x1: p.x, y1: p.y }),
    ...(q && { x2: q.x, y2: q.y }),
    ...(center && { cx: center.x, cy: center.y }),
    ...(e.r !== undefined && { r: e.r * Math.hypot(a, b) }),
    ...(e.heightMm !== undefined && { heightMm: e.heightMm * Math.hypot(c, d) }),
    ...(dimRotationDeg !== undefined && { dimRotationDeg }),
    ...(ordinateX !== undefined && { ordinateX }),
    ...(measurement !== undefined && { measurement }),
    ...(e.definition && { definition: point(e.definition.x, e.definition.y) }),
    ...(e.p15 && { p15: point(e.p15.x, e.p15.y) }),
    ...(e.p16 && { p16: point(e.p16.x, e.p16.y) }),
    ...(reflection && { flags: (e.flags ?? 0) ^ reflection }),
    ...(e.textAt && { textAt: point(e.textAt.x, e.textAt.y) }),
    ...(e.loops && { loops: e.loops.map((loop) => loop.map((v) => point(v.x, v.y))) }),
    ...(e.points && { points: e.points.map((v) => ({ ...v, ...point(v.x, v.y),
      ...(mirror && v.bulge !== undefined && { bulge: -v.bulge }) })) }),
    ...((e.kind === "text" || e.kind === "hatch") && { rotationDeg: angle((e.rotationDeg ?? 0) + (reflection === 2 ? 180 : 0)) }),
    ...(e.kind === "arc" && { startAngleDeg: angle(mirror ? end : start), endAngleDeg: angle(mirror ? start : end) }),
  };
}
