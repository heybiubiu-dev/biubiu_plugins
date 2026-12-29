// SPDX-License-Identifier: MIT
import type { CadEntity2D, CadSketchProps } from "./types.js";
import { hasCadWasm, invokeCadWasmJson } from "./wasm-bridge.js";

export function resolveSketchEntitiesForSolver(
  entities: ReadonlyArray<CadEntity2D>,
  points: ReadonlyArray<{ id?: string; x: number; y: number }>,
): Array<Record<string, unknown>> {
  const normPoints = points.map((p, i) => ({ id: p.id ?? `p${i}`, x: p.x, y: p.y }));
  const findPointId = (x: number | undefined, y: number | undefined): string | undefined => {
    if (typeof x !== "number" || typeof y !== "number") return undefined;
    let bestId: string | undefined;
    let bestDist = 1e-3;
    for (const p of normPoints) {
      const d = Math.hypot(p.x - x, p.y - y);
      if (d <= bestDist) {
        bestDist = d;
        bestId = p.id;
      }
    }
    return bestId;
  };
  const out: Array<Record<string, unknown>> = [];
  entities.forEach((e, i) => {
    const id = e.id || `e${i}`;
    if (e.kind === "line") {
      const p1 = e.p1 ?? e.start ?? findPointId(e.x1, e.y1);
      const p2 = e.p2 ?? e.end ?? findPointId(e.x2, e.y2);
      if (!p1 || !p2) {
        throw new Error(`Sketch line "${id}" cannot be mapped to point IDs for solver (provide p1/p2 or matching endpoint coordinates)`);
      }
      out.push({ kind: "line", id, p1, p2 });
    } else if (e.kind === "circle") {
      const center = e.center ?? findPointId(e.cx, e.cy);
      const radius = e.radius ?? e.r;
      if (!center || typeof radius !== "number") {
        throw new Error(`Sketch circle "${id}" requires center point ID/coordinates and numeric radius`);
      }
      out.push({ kind: "circle", id, center, radius });
    } else if (e.kind === "arc") {
      const center = e.center ?? findPointId(e.cx, e.cy);
      const p1 = e.p1 ?? e.start ?? findPointId(e.x1, e.y1);
      const p2 = e.p2 ?? e.end ?? findPointId(e.x2, e.y2);
      if (!center || !p1 || !p2) {
        throw new Error(`Sketch arc "${id}" requires center, p1, and p2 point IDs`);
      }
      out.push({ kind: "arc", id, center, p1, p2, ...(typeof (e.radius ?? e.r) === "number" ? { radius: e.radius ?? e.r } : {}) });
    }
  });
  return out;
}

export function resolveSketchGeometry(props: CadSketchProps) {
  let solvedStatus = props.dofStatus;
  let remainingDof = props.remainingDof;
  let maxResidual: number | undefined;
  let converged: boolean | undefined;
  let conflictingConstraintIds: string[] | undefined;
  let redundantConstraintIds: string[] | undefined;
  let points = props.points ?? [];
  let entities = props.entities ?? [];
  let refs: Array<Record<string, unknown>> = [];
  let circles: Array<{ id: string; radius: number }> = [];
  if (points.length > 0) {
    refs = props.constraints?.length
      ? resolveSketchEntitiesForSolver(entities, points)
      : entities.map((e, i) => ({ ...e, id: e.id || "e" + i, p1: e.p1 ?? e.start, p2: e.p2 ?? e.end }));
  }
  if (hasCadWasm() && Array.isArray(props.constraints) && props.constraints.length > 0 && points.length > 0) {
    const solvedResp = invokeCadWasmJson<{
      ok: true;
      result: {
        status: "fully_constrained" | "under_constrained" | "over_constrained";
        dof: number;
        maxResidual?: number;
        converged?: boolean;
        conflictingConstraintIds?: string[];
        redundantConstraintIds?: string[];
        points: Record<string, [number, number]>;
        circles: Array<{ id: string; radius: number }>;
      };
    }>("solver.solve", {
      points: points.map((p, i) => ({ id: p.id ?? `p${i}`, x: p.x, y: p.y })),
      entities: refs,
      constraints: props.constraints,
      toleranceMm: 1e-6,
    });
    circles = solvedResp.result.circles;
    solvedStatus = solvedResp.result.status;
    remainingDof = solvedResp.result.dof;
    maxResidual = solvedResp.result.maxResidual;
    converged = solvedResp.result.converged;
    conflictingConstraintIds = solvedResp.result.conflictingConstraintIds;
    redundantConstraintIds = solvedResp.result.redundantConstraintIds;
    points = points.map((p, i) => {
      const pid = p.id ?? `p${i}`;
      const coords = solvedResp.result.points[pid];
      return coords ? { ...p, x: coords[0], y: coords[1] } : p;
    });
  }

  const byPoint = new Map(points.map((p, i) => [p.id ?? "p" + i, p]));
  const byId = new Map(refs.map((r) => [r.id, r]));
  const radii = new Map(circles.map((c) => [c.id, c.radius]));
  entities = entities.map((e, i) => {
    const id = e.id || "e" + i;
    const ref = byId.get(id);
    if (!ref) return e;
    const a = typeof ref.p1 === "string" ? byPoint.get(ref.p1) : undefined;
    const b = typeof ref.p2 === "string" ? byPoint.get(ref.p2) : undefined;
    const c = typeof ref.center === "string" ? byPoint.get(ref.center) : undefined;
    if (e.kind === "line" && a && b) return { ...e, x1: a.x, y1: a.y, x2: b.x, y2: b.y };
    if (e.kind === "circle" && c) return { ...e, cx: c.x, cy: c.y, r: radii.get(id) ?? e.radius ?? e.r };
    if (e.kind === "arc" && a && b && c) {
      const angle = (p: { x: number; y: number }) => Math.atan2(p.y - c.y, p.x - c.x) * 180 / Math.PI;
      return { ...e, cx: c.x, cy: c.y, r: radii.get(id) ?? Math.hypot(a.x - c.x, a.y - c.y),
        startAngleDeg: angle(a), endAngleDeg: angle(b) };
    }
    return e;
  });
  return {
    solvedStatus,
    remainingDof,
    maxResidual,
    converged,
    conflictingConstraintIds,
    redundantConstraintIds,
    points,
    entities,
  };
}
