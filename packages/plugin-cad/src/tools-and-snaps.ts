import type {
  CanvasToolContribution,
  SnapGuide,
  SnapProvider,
  ToolStepResult,
} from "@biubiu/plugin-sdk";
import { tCad } from "./i18n.js";
import {
  CadSnapRTree,
  extractSnapTargetsFromNodes,
  projectPerpendicularPoint,
  segmentIntersection,
} from "./spatial-index.js";

let cachedRTree: CadSnapRTree | null = null;
let cachedNodesRef: ReadonlyArray<unknown> | null = null;
let cachedNodesLen = -1;
let cachedActiveNodeId: string | undefined;

function getOrBuildRTree(
  nearbyNodes: ReadonlyArray<{ id: string; x: number; y: number; width: number; height: number; pluginMeta?: unknown }>,
  activeNodeId?: string,
): CadSnapRTree {
  if (
    cachedRTree &&
    cachedNodesRef === nearbyNodes &&
    cachedNodesLen === nearbyNodes.length &&
    cachedActiveNodeId === activeNodeId
  ) {
    return cachedRTree;
  }
  const tree = new CadSnapRTree();
  tree.load(extractSnapTargetsFromNodes(nearbyNodes, activeNodeId));
  cachedRTree = tree;
  cachedNodesRef = nearbyNodes;
  cachedNodesLen = nearbyNodes.length;
  cachedActiveNodeId = activeNodeId;
  return tree;
}

export const cadOsnapProvider: SnapProvider = {
  id: "cad-osnap-provider",
  computeSnaps({ pointerWorld, activeNodeId, nearbyNodes, modifiers }) {
    const tol = 14;
    const tree = getOrBuildRTree(nearbyNodes, activeNodeId);
    const hits = tree.search({
      minX: pointerWorld.x - tol,
      minY: pointerWorld.y - tol,
      maxX: pointerWorld.x + tol,
      maxY: pointerWorld.y + tol,
    });

    const guides: SnapGuide[] = [];
    const segments: Array<{ x: number; y: number; x2: number; y2: number }> = [];

    for (let i = 0; i < hits.length && guides.length < 10; i += 1) {
      const h = hits[i]!;
      if (h.kind === "segment" && typeof h.x2 === "number" && typeof h.y2 === "number") {
        segments.push({ x: h.x, y: h.y, x2: h.x2, y2: h.y2 });
        const perp = projectPerpendicularPoint(pointerWorld.x, pointerWorld.y, h.x, h.y, h.x2, h.y2);
        if (perp && Math.hypot(pointerWorld.x - perp.x, pointerWorld.y - perp.y) <= tol) {
          guides.push({
            kind: "point",
            x: perp.x,
            y: perp.y,
            label: tCad("snap.perpendicular"),
          });
        }
        continue;
      }
      if (Math.hypot(pointerWorld.x - h.x, pointerWorld.y - h.y) <= tol) {
        guides.push({
          kind: "point",
          x: h.x,
          y: h.y,
          label: tCad(`snap.${h.kind}`),
        });
      }
    }

    // Check pairwise intersections only among R-Tree hits within tol window
    const segLimit = Math.min(segments.length, 8);
    for (let i = 0; i < segLimit && guides.length < 12; i += 1) {
      for (let j = i + 1; j < segLimit && guides.length < 12; j += 1) {
        const ix = segmentIntersection(segments[i]!, segments[j]!);
        if (ix && Math.hypot(pointerWorld.x - ix.x, pointerWorld.y - ix.y) <= tol) {
          guides.push({
            kind: "point",
            x: ix.x,
            y: ix.y,
            label: tCad("snap.intersection"),
          });
        }
      }
    }

    if (modifiers.shift) {
      guides.push({
        kind: "orthogonal",
        x: pointerWorld.x,
        y: pointerWorld.y,
        label: tCad("snap.orthogonal"),
      });
    }
    return guides.slice(0, 8);
  },
};

function snapOrtho(startX: number, startY: number, x: number, y: number, shift: boolean): { x: number; y: number } {
  if (!shift) return { x, y };
  return Math.abs(x - startX) >= Math.abs(y - startY) ? { x, y: startY } : { x: startX, y };
}

function createTwoPointTool(id: string, shortcut: string, kind: string): CanvasToolContribution {
  let start: { x: number; y: number } | null = null;
  return {
    id,
    get label() { return tCad(`tool.${id}`); },
    shortcut,
    cursor: "crosshair",
    onPointerDown(ev): ToolStepResult {
      start = { x: ev.snapped.x, y: ev.snapped.y };
      return { overlayPrimitives: [{ kind: "anchor", x: start.x, y: start.y }], done: false };
    },
    onPointerMove(ev): ToolStepResult {
      if (!start) return { done: false };
      const pt = snapOrtho(start.x, start.y, ev.snapped.x, ev.snapped.y, ev.shiftKey);
      return {
        overlayPrimitives: [{ kind: "rubber-line", x1: start.x, y1: start.y, x2: pt.x, y2: pt.y, entityKind: kind }],
        done: false,
      };
    },
    onPointerUp(ev): ToolStepResult {
      if (!start) return { done: true };
      const origin = start;
      start = null;
      const end = ev.snapped;
      if (Math.hypot(end.x - origin.x, end.y - origin.y) < 0.5) return { done: true };
      const minX = Math.min(origin.x, end.x);
      const minY = Math.min(origin.y, end.y);
      const w = Math.max(1, Math.abs(end.x - origin.x));
      const h = Math.max(1, Math.abs(end.y - origin.y));
      return {
        commitOps: [
          {
            type: "insert_plugin_node",
            pluginId: "heybiubiu.cad",
            nodeType: kind === "solid_orbit" ? "cad_solid_view" : "cad_sketch",
            x: minX,
            y: minY,
            width: w,
            height: h,
            props:
              kind === "circle"
                ? {
                    name: "Circle",
                    units: "mm",
                    entities: [{ id: "c1", kind: "circle", cx: w * 0.5, cy: h * 0.5, r: Math.hypot(end.x - origin.x, end.y - origin.y) }],
                  }
                : kind === "arc"
                  ? {
                      name: "Arc",
                      units: "mm",
                      entities: [{ id: "a1", kind: "arc", cx: w * 0.5, cy: h * 0.5, r: Math.hypot(end.x - origin.x, end.y - origin.y) * 0.5, startAngleDeg: 0, endAngleDeg: 180 }],
                    }
                  : {
                      name: kind,
                      units: "mm",
                      entities: [{ id: "e1", kind: "line", x1: origin.x - minX, y1: origin.y - minY, x2: end.x - minX, y2: end.y - minY }],
                    },
          },
        ],
        done: true,
      };
    },
    onCancel() {
      start = null;
    },
  };
}

function createOrbit3dTool(): CanvasToolContribution {
  let prev: { x: number; y: number } | null = null;
  let yaw = 35;
  let pitch = 30;
  return {
    id: "cad-orbit-3d",
    get label() { return tCad("tool.cad-orbit-3d"); },
    shortcut: "O",
    cursor: "move",
    onPointerDown(ev): ToolStepResult {
      prev = { x: ev.x, y: ev.y };
      return { done: false };
    },
    onPointerMove(ev): ToolStepResult {
      if (!prev) return { done: false };
      yaw = (yaw + (ev.x - prev.x) * 0.45) % 360;
      pitch = Math.max(-89, Math.min(89, pitch + (ev.y - prev.y) * 0.35));
      prev = { x: ev.x, y: ev.y };
      return {
        overlayPrimitives: [{ kind: "orbit-camera", yawDeg: yaw, pitchDeg: pitch }],
        done: false,
      };
    },
    onPointerUp(): ToolStepResult {
      prev = null;
      return { done: true };
    },
    onCancel() {
      prev = null;
    },
  };
}

export const CAD_TOOLS: ReadonlyArray<CanvasToolContribution> = [
  createTwoPointTool("cad-line", "L", "line"),
  createTwoPointTool("cad-polyline", "P", "polyline"),
  createTwoPointTool("cad-arc", "A", "arc"),
  createTwoPointTool("cad-circle", "C", "circle"),
  createTwoPointTool("cad-dim", "D", "dimension"),
  createTwoPointTool("cad-constrain", "K", "constraint"),
  createOrbit3dTool(),
];
