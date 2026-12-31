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

import { entitySnaps, hasEntityModel } from "./entity-snaps.js";

export const cadOsnapProvider: SnapProvider = {
  id: "cad-osnap-provider",
  computeSnaps({ pointerWorld, activeNodeId, nearbyNodes, modifiers }) {
    const tol = 14;
    const shapes = [], boxes = [];
    for (const node of nearbyNodes) {
      if (node.id === activeNodeId) continue;
      if (hasEntityModel(node)) shapes.push(node);
      else if (Math.min(node.x,node.x+node.width) <= pointerWorld.x + tol &&
          Math.max(node.x,node.x+node.width) >= pointerWorld.x - tol &&
          Math.min(node.y,node.y+node.height) <= pointerWorld.y + tol &&
          Math.max(node.y,node.y+node.height) >= pointerWorld.y - tol) boxes.push(node);
    }
    const tree = new CadSnapRTree();
    tree.load(extractSnapTargetsFromNodes(boxes));
    const hits = tree.search({
      minX: pointerWorld.x - tol,
      minY: pointerWorld.y - tol,
      maxX: pointerWorld.x + tol,
      maxY: pointerWorld.y + tol,
    });

    const guides: SnapGuide[] = entitySnaps(shapes, pointerWorld.x, pointerWorld.y, tol);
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

    guides.sort((a, b) => Math.hypot(a.x - pointerWorld.x, a.y - pointerWorld.y) - Math.hypot(b.x - pointerWorld.x, b.y - pointerWorld.y));
    if (modifiers.shift) {
      guides.unshift({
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

function createTwoPointTool(id: string, shortcut: string, kind: string, icon: string): CanvasToolContribution {
  let start: { x: number; y: number } | null = null;
  let ortho = false;
  return {
    id,
    get label() { return tCad(`tool.${id}`); },
    icon,
    shortcut,
    cursor: "crosshair",
    onPointerDown(ev): ToolStepResult {
      ortho = ev.shiftKey;
      start = { x: ev.snapped.x, y: ev.snapped.y };
      return { overlayPrimitives: [{ kind: "anchor", x: start.x, y: start.y }], done: false };
    },
    onPointerMove(ev): ToolStepResult {
      if (!start) return { done: false };
      ortho = ev.shiftKey;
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
      // PointerUp has no modifiers in the SDK; retain the latest preview constraint.
      const end = snapOrtho(origin.x, origin.y, ev.snapped.x, ev.snapped.y, ortho);
      const length = Math.hypot(end.x - origin.x, end.y - origin.y);
      if (length < 0.5) return { done: true };
      const round = kind === "circle" || kind === "arc";
      const radius = kind === "circle" ? length : length / 2;
      const center = kind === "circle" ? origin : { x: (origin.x + end.x) / 2, y: (origin.y + end.y) / 2 };
      const minX = round ? center.x - radius : Math.min(origin.x, end.x);
      const minY = round ? center.y - radius : Math.min(origin.y, end.y);
      const w = round ? 2 * radius : Math.max(1, Math.abs(end.x - origin.x));
      const h = round ? 2 * radius : Math.max(1, Math.abs(end.y - origin.y));
      // Pointer positions are world coordinates. Keep geometry and solver points local;
      // the node carries the translation once for rendering and drawing export.
      const a = { x: origin.x - minX, y: origin.y - minY };
      const b = { x: end.x - minX, y: end.y - minY };
      const startAngleDeg = Math.atan2(origin.y - center.y, origin.x - center.x) * 180 / Math.PI;
      const entity = round
        ? { id: "e1", kind, cx: radius, cy: radius, r: radius,
            ...(kind === "arc" && { startAngleDeg, endAngleDeg: startAngleDeg + 180 }) }
        : kind === "polyline"
          ? { id: "e1", kind, points: [a, b], closed: false }
          : { id: "e1", kind: kind === "dimension" ? kind : "line",
              x1: a.x, y1: a.y, x2: b.x, y2: b.y };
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
            props: {
              name: tCad("tool." + id), units: "mm", entities: [entity],
              ...(kind === "constraint" && {
                points: [{ id: "a", ...a }, { id: "b", ...b }],
                constraints: [{ id: "length", kind: "distance", a: "a", b: "b", value: length }],
              }),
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
    icon: "rotate-3d",
    shortcut: "Alt+Shift+O",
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
        overlayPrimitives: [
          {
            kind: "label",
            x: ev.x,
            y: ev.y,
            text: tCad("hud.orbit3d", { yaw: Math.round(yaw), pitch: Math.round(pitch) }),
            color: "#2563EB",
          },
        ],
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
  createTwoPointTool("cad-line", "Alt+Shift+L", "line", "slash"),
  createTwoPointTool("cad-polyline", "Alt+Shift+P", "polyline", "waypoints"),
  createTwoPointTool("cad-arc", "Alt+Shift+U", "arc", "spline"),
  createTwoPointTool("cad-circle", "Alt+Shift+C", "circle", "circle-dot"),
  createTwoPointTool("cad-dim", "Alt+Shift+D", "dimension", "ruler-dimension-line"),
  createTwoPointTool("cad-constrain", "Alt+Shift+K", "constraint", "lock"),
  createOrbit3dTool(),
];
