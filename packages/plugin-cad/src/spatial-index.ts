/**
 * Fast zero-dependency STR bulk-loaded R-Tree for interactive OSNAP queries (snapMs <= 50 ms on 10k+ entities).
 * Pure ES2023 TypeScript (zero node:* imports; identical across Desktop, Web, CLI, and MCP).
 */

export interface RTreeBox {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface SnapTargetRecord extends RTreeBox {
  readonly id: string;
  readonly nodeId: string;
  readonly kind: "endpoint" | "midpoint" | "center" | "quadrant" | "segment";
  readonly x: number;
  readonly y: number;
  readonly x2?: number;
  readonly y2?: number;
}

interface RTreeNode {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  leaf: boolean;
  children: RTreeNode[];
  items: SnapTargetRecord[];
}

const MAX_NODE_ENTRIES = 16;

function calcBounds(boxes: readonly RTreeBox[]): RTreeBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < boxes.length; i += 1) {
    const b = boxes[i]!;
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
  }
  return { minX, minY, maxX, maxY };
}

function intersects(a: RTreeBox, b: RTreeBox): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

export class CadSnapRTree {
  private root: RTreeNode | null = null;

  load(items: readonly SnapTargetRecord[]): void {
    if (items.length === 0) {
      this.root = null;
      return;
    }
    const copy = items.slice();
    this.root = this.buildLevel(copy, 0, copy.length);
  }

  private buildLevel(items: SnapTargetRecord[], left: number, right: number): RTreeNode {
    const count = right - left;
    if (count <= MAX_NODE_ENTRIES) {
      const slice = items.slice(left, right);
      const b = calcBounds(slice);
      return { ...b, leaf: true, children: [], items: slice };
    }
    const numSlices = Math.ceil(Math.sqrt(Math.ceil(count / MAX_NODE_ENTRIES)));
    const sliceCapacity = Math.ceil(count / numSlices);
    const subSlice = items.slice(left, right).sort((a, b) => a.minX - b.minX);
    const children: RTreeNode[] = [];
    for (let i = 0; i < subSlice.length; i += sliceCapacity) {
      const ySlice = subSlice.slice(i, i + sliceCapacity).sort((a, b) => a.minY - b.minY);
      const chunkSize = Math.max(MAX_NODE_ENTRIES, Math.ceil(ySlice.length / numSlices));
      for (let j = 0; j < ySlice.length; j += chunkSize) {
        const end = Math.min(ySlice.length, j + chunkSize);
        children.push(this.buildLevel(ySlice, j, end));
      }
    }
    const b = calcBounds(children);
    return { ...b, leaf: false, children, items: [] };
  }

  search(bbox: RTreeBox): SnapTargetRecord[] {
    const result: SnapTargetRecord[] = [];
    if (!this.root || !intersects(this.root, bbox)) return result;
    const stack: RTreeNode[] = [this.root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.leaf) {
        for (let i = 0; i < node.items.length; i += 1) {
          const item = node.items[i]!;
          if (intersects(item, bbox)) result.push(item);
        }
      } else {
        for (let i = 0; i < node.children.length; i += 1) {
          const child = node.children[i]!;
          if (intersects(child, bbox)) stack.push(child);
        }
      }
    }
    return result;
  }
}

export function extractSnapTargetsFromNodes(
  nodes: ReadonlyArray<{ id: string; x: number; y: number; width: number; height: number; pluginMeta?: unknown }>,
  activeNodeId?: string,
): SnapTargetRecord[] {
  const out: SnapTargetRecord[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const n = nodes[i]!;
    if (n.id === activeNodeId) continue;
    const x1 = n.x;
    const y1 = n.y;
    const x2 = n.x + n.width;
    const y2 = n.y + n.height;
    const cx = x1 + n.width * 0.5;
    const cy = y1 + n.height * 0.5;
    const meta = n.pluginMeta && typeof n.pluginMeta === "object" ? (n.pluginMeta as Record<string, unknown>) : null;
    const isCircle = meta?.kind === "circle" || meta?.shape === "circle";

    // Endpoints / corners
    const corners: Array<[number, number]> = [
      [x1, y1],
      [x2, y1],
      [x2, y2],
      [x1, y2],
    ];
    for (let c = 0; c < corners.length; c += 1) {
      const [px, py] = corners[c]!;
      out.push({ id: `${n.id}:ep${c}`, nodeId: n.id, kind: "endpoint", x: px, y: py, minX: px, minY: py, maxX: px, maxY: py });
    }
    // Midpoints
    const mids: Array<[number, number]> = [
      [cx, y1],
      [x2, cy],
      [cx, y2],
      [x1, cy],
    ];
    for (let m = 0; m < mids.length; m += 1) {
      const [px, py] = mids[m]!;
      out.push({
        id: `${n.id}:${isCircle ? "qd" : "mp"}${m}`,
        nodeId: n.id,
        kind: isCircle ? "quadrant" : "midpoint",
        x: px,
        y: py,
        minX: px,
        minY: py,
        maxX: px,
        maxY: py,
      });
    }
    // Center
    out.push({ id: `${n.id}:ctr`, nodeId: n.id, kind: "center", x: cx, y: cy, minX: cx, minY: cy, maxX: cx, maxY: cy });
    // Segment edges for perpendicular / intersection checks
    out.push({
      id: `${n.id}:segT`,
      nodeId: n.id,
      kind: "segment",
      x: x1,
      y: y1,
      x2: x2,
      y2: y1,
      minX: Math.min(x1, x2),
      minY: y1,
      maxX: Math.max(x1, x2),
      maxY: y1,
    });
    out.push({
      id: `${n.id}:segL`,
      nodeId: n.id,
      kind: "segment",
      x: x1,
      y: y1,
      x2: x1,
      y2: y2,
      minX: x1,
      minY: Math.min(y1, y2),
      maxX: x1,
      maxY: Math.max(y1, y2),
    });
  }
  return out;
}

export function segmentIntersection(
  a: { x: number; y: number; x2: number; y2: number },
  b: { x: number; y: number; x2: number; y2: number },
): { x: number; y: number } | null {
  const dax = a.x2 - a.x;
  const day = a.y2 - a.y;
  const dbx = b.x2 - b.x;
  const dby = b.y2 - b.y;
  const denom = dax * dby - day * dbx;
  if (Math.abs(denom) < 1e-9) return null;
  const t = ((b.x - a.x) * dby - (b.y - a.y) * dbx) / denom;
  const u = ((b.x - a.x) * day - (b.y - a.y) * dax) / denom;
  if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
    return { x: a.x + t * dax, y: a.y + t * day };
  }
  return null;
}

export function projectPerpendicularPoint(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): { x: number; y: number; t: number } | null {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-9) return null;
  const t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
  if (t < 0 || t > 1) return null;
  return { x: x1 + t * dx, y: y1 + t * dy, t };
}
