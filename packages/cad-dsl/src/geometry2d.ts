import type { BBox2D, Point2D } from "./ast.js";

const EPS = 1e-9;

export function distance2D(a: Point2D, b: Point2D): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

export function polygonSignedArea(points: readonly Point2D[]): number {
  const n = points.length;
  if (n < 3) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const a = points[i]!;
    const b = points[(i + 1) % n]!;
    sum += a.x * b.y - b.x * a.y;
  }
  return sum * 0.5;
}

export function polygonArea(points: readonly Point2D[]): number {
  return Math.abs(polygonSignedArea(points));
}

export function tessellateBulgeSegment(
  start: Point2D,
  end: Point2D,
  bulge: number,
  arcSegmentsPerQuarter = 8,
): Point2D[] {
  if (Math.abs(bulge) < 1e-9) {
    return [end];
  }
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const chord = Math.hypot(dx, dy);
  if (chord < EPS) return [end];

  const theta = 4 * Math.atan(bulge);
  const sinHalf = Math.sin(theta / 2);
  if (Math.abs(sinHalf) < EPS) return [end];
  const radius = Math.abs(chord / (2 * sinHalf));
  const midX = (start.x + end.x) * 0.5;
  const midY = (start.y + end.y) * 0.5;
  const halfChord = chord * 0.5;
  const apothem = Math.sqrt(Math.max(0, radius * radius - halfChord * halfChord));
  // Left normal of start->end
  const nx = -dy / chord;
  const ny = dx / chord;
  const sign = bulge > 0 ? 1 : -1;
  const offset = Math.abs(theta) > Math.PI ? -sign * apothem : sign * apothem;
  const cx = midX + nx * offset;
  const cy = midY + ny * offset;

  const startAngle = Math.atan2(start.y - cy, start.x - cx);
  const steps = Math.max(4, Math.ceil((Math.abs(theta) / (Math.PI * 0.5)) * arcSegmentsPerQuarter));
  const pts: Point2D[] = [];
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const angle = startAngle + theta * t;
    pts.push({ x: cx + radius * Math.cos(angle), y: cy + radius * Math.sin(angle) });
  }
  pts.push(end);
  return pts;
}

export function tessellatePolyline(
  vertices: readonly { x: number; y: number; bulge?: number }[],
  closed: boolean,
): Point2D[] {
  if (vertices.length === 0) return [];
  const out: Point2D[] = [{ x: vertices[0]!.x, y: vertices[0]!.y }];
  const edgeCount = closed ? vertices.length : vertices.length - 1;
  for (let i = 0; i < edgeCount; i++) {
    const a = vertices[i]!;
    const b = vertices[(i + 1) % vertices.length]!;
    const segPts = tessellateBulgeSegment(a, b, a.bulge ?? 0);
    // Avoid duplicating first point if closed final edge ends at vertices[0]
    if (closed && i === edgeCount - 1) {
      out.push(...segPts.slice(0, -1));
    } else {
      out.push(...segPts);
    }
  }
  return out;
}

function orient2D(a: Point2D, b: Point2D, c: Point2D): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function onSegment(a: Point2D, b: Point2D, p: Point2D, tol = 1e-7): boolean {
  return (
    p.x >= Math.min(a.x, b.x) - tol &&
    p.x <= Math.max(a.x, b.x) + tol &&
    p.y >= Math.min(a.y, b.y) - tol &&
    p.y <= Math.max(a.y, b.y) + tol
  );
}

export function segmentsIntersect(
  a1: Point2D,
  a2: Point2D,
  b1: Point2D,
  b2: Point2D,
  tol = 1e-7,
): boolean {
  const o1 = orient2D(a1, a2, b1);
  const o2 = orient2D(a1, a2, b2);
  const o3 = orient2D(b1, b2, a1);
  const o4 = orient2D(b1, b2, a2);

  const scale =
    Math.max(1, distance2D(a1, a2) * distance2D(b1, b2)) * tol;

  if (
    ((o1 > scale && o2 < -scale) || (o1 < -scale && o2 > scale)) &&
    ((o3 > scale && o4 < -scale) || (o3 < -scale && o4 > scale))
  ) {
    return true;
  }

  if (Math.abs(o1) <= scale && onSegment(a1, a2, b1, tol)) return true;
  if (Math.abs(o2) <= scale && onSegment(a1, a2, b2, tol)) return true;
  if (Math.abs(o3) <= scale && onSegment(b1, b2, a1, tol)) return true;
  if (Math.abs(o4) <= scale && onSegment(b1, b2, a2, tol)) return true;
  return false;
}

export interface SegmentIntersectionPair {
  readonly i: number;
  readonly j: number;
}

export function findSelfIntersections(
  points: readonly Point2D[],
  closed: boolean,
  tol = 1e-7,
): SegmentIntersectionPair[] {
  const n = points.length;
  const segCount = closed ? n : Math.max(0, n - 1);
  if (segCount < 3) return [];

  const hits: SegmentIntersectionPair[] = [];
  for (let i = 0; i < segCount; i++) {
    const a1 = points[i]!;
    const a2 = points[(i + 1) % n]!;
    for (let j = i + 1; j < segCount; j++) {
      // Skip adjacent edges sharing a vertex
      if (j === i + 1) continue;
      if (closed && i === 0 && j === segCount - 1) continue;
      const b1 = points[j]!;
      const b2 = points[(j + 1) % n]!;
      if (segmentsIntersect(a1, a2, b1, b2, tol)) {
        hits.push({ i, j });
      }
    }
  }
  return hits;
}

export function pointsToBBox(points: readonly Point2D[]): BBox2D {
  if (points.length === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, minY, maxX, maxY };
}

export function bboxesOverlap(a: BBox2D, b: BBox2D, margin = 0): boolean {
  return !(
    a.maxX + margin <= b.minX ||
    b.maxX + margin <= a.minX ||
    a.maxY + margin <= b.minY ||
    b.maxY + margin <= a.minY
  );
}

export function bboxContains(outer: BBox2D, inner: BBox2D, tol = 1e-6): boolean {
  return (
    inner.minX >= outer.minX - tol &&
    inner.minY >= outer.minY - tol &&
    inner.maxX <= outer.maxX + tol &&
    inner.maxY <= outer.maxY + tol
  );
}

export function padBBox(box: BBox2D, pad: number): BBox2D {
  return {
    minX: box.minX - pad,
    minY: box.minY - pad,
    maxX: box.maxX + pad,
    maxY: box.maxY + pad,
  };
}

export function mergeBBoxes(a: BBox2D, b: BBox2D): BBox2D {
  return {
    minX: Math.min(a.minX, b.minX),
    minY: Math.min(a.minY, b.minY),
    maxX: Math.max(a.maxX, b.maxX),
    maxY: Math.max(a.maxY, b.maxY),
  };
}

export function bboxArea(box: BBox2D): number {
  return Math.max(0, box.maxX - box.minX) * Math.max(0, box.maxY - box.minY);
}

export function clampBBox(box: BBox2D, bounds: BBox2D): BBox2D {
  const minX = Math.max(bounds.minX, Math.min(bounds.maxX, box.minX));
  const minY = Math.max(bounds.minY, Math.min(bounds.maxY, box.minY));
  const maxX = Math.max(minX, Math.min(bounds.maxX, box.maxX));
  const maxY = Math.max(minY, Math.min(bounds.maxY, box.maxY));
  return { minX, minY, maxX, maxY };
}

export function circleIntersectsBBox(center: Point2D, radius: number, box: BBox2D): boolean {
  const closestX = Math.max(box.minX, Math.min(center.x, box.maxX));
  const closestY = Math.max(box.minY, Math.min(center.y, box.maxY));
  const dx = center.x - closestX;
  const dy = center.y - closestY;
  return dx * dx + dy * dy < radius * radius - 1e-6;
}

// Order a single closed loop independently of segment order and winding.
export function stitchLineLoop(
  lines: readonly (readonly [Point2D, Point2D])[], tolerance = 1e-4,
): Point2D[] | undefined {
  if (lines.length < 3) return undefined;
  const segments = lines.slice();
  const [start, next] = segments.shift()!;
  const loop = [start];
  let current = next;
  while (segments.length) {
    if (distance2D(current,start) <= tolerance) return undefined;
    loop.push(current);
    const index = segments.findIndex(([a,b]) =>
      distance2D(current,a) <= tolerance || distance2D(current,b) <= tolerance);
    if (index < 0) return undefined;
    const [a,b] = segments.splice(index,1)[0]!;
    current = distance2D(current,a) <= tolerance ? b : a;
  }
  return distance2D(current,start) <= tolerance ? loop : undefined;
}

export function dimensionAxis(kind: string, a: Point2D, b: Point2D, label: Point2D): "x" | "y" {
  if (kind === "ordinate") return Math.abs(label.y-b.y) >= Math.abs(label.x-b.x) ? "x" : "y";
  const outside = (v:number, u:number, w:number) => Math.max(0, Math.min(u,w)-v, v-Math.max(u,w));
  return outside(label.x,a.x,b.x) > outside(label.y,a.y,b.y) ? "y" : "x";
}
