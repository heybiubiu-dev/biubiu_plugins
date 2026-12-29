// SPDX-License-Identifier: MIT
import { resolveNumericParam } from "@heybiubiu/cad-dsl";

type Feature = Record<string, unknown>;
type Vec2 = [number, number];
type Vec3 = [number, number, number];

export type ExactSketchSegment =
  | { kind: "line"; to: Vec2 }
  | { kind: "arc"; to: Vec2; via: Vec2 }
  | { kind: "arcBulge"; to: Vec2; bulge: number };

export interface ExactSketchLoop {
  start: Vec2;
  segments: ExactSketchSegment[];
}

export type ExactEdgeSelector =
  | { kind: "all" }
  | { kind: "vertical" }
  | { kind: "horizontal" }
  | { kind: "parallelTo"; axis: "X" | "Y" | "Z" }
  | { kind: "atZ"; zMm: number; toleranceMm?: number }
  | { kind: "inPlane"; plane: "XY" | "XZ" | "YZ"; offsetMm?: number }
  | { kind: "indices"; indices: number[] };

export type ExactFaceSelector =
  | { kind: "inPlane"; plane: "XY" | "XZ" | "YZ"; offsetMm?: number }
  | { kind: "atZ"; zMm: number; toleranceMm?: number }
  | { kind: "atX"; xMm: number; toleranceMm?: number }
  | { kind: "atY"; yMm: number; toleranceMm?: number }
  | { kind: "normal"; direction: Vec3; tolerance?: number }
  | { kind: "indices"; indices: number[] };

export type ExactSolidOp =
  | { kind: "box"; widthMm: number; depthMm: number; heightMm: number; centered?: boolean }
  | { kind: "cylinder"; radiusMm: number; heightMm: number; locationMm?: Vec3; direction?: Vec3 }
  | { kind: "cone"; rBottomMm: number; rTopMm: number; heightMm: number; centerMm?: Vec3 }
  | { kind: "sphere"; radiusMm: number; centerMm?: Vec3 }
  | { kind: "extrude"; profile: ExactSketchLoop; holes?: ExactSketchLoop[]; heightMm: number; plane?: "XY" | "XZ" | "YZ"; planeOffsetMm?: number }
  | { kind: "revolve"; profile: ExactSketchLoop; angleDeg?: number; axisOriginMm?: Vec3; axisDirection?: Vec3 }
  | { kind: "union" | "subtract" | "intersect"; left: ExactSolidOp; right: ExactSolidOp }
  | { kind: "translate"; shape: ExactSolidOp; offsetMm: Vec3 }
  | { kind: "rotate"; shape: ExactSolidOp; angleDeg: number; axisOriginMm?: Vec3; axisDirection?: Vec3 }
  | { kind: "transform"; shape: ExactSolidOp; matrix: number[] }
  | { kind: "mirror"; shape: ExactSolidOp; plane: "XY" | "XZ" | "YZ"; offsetMm?: number }
  | { kind: "fillet"; shape: ExactSolidOp; radiusMm: number; edges?: ExactEdgeSelector }
  | { kind: "chamfer"; shape: ExactSolidOp; distanceMm: number; edges?: ExactEdgeSelector }
  | { kind: "shell"; shape: ExactSolidOp; thicknessMm: number; openFaces: ExactFaceSelector; outward?: boolean };

export interface LegacyExactRecipe {
  size: number[];
  center: number[];
  finishes: Array<{ kind: string; value: number; selector: unknown }>;
}

export interface ExactDagRecipe {
  v: 2;
  op: ExactSolidOp;
}

export type ExactRecipe = LegacyExactRecipe | ExactDagRecipe;

function isRecord(v: unknown): v is Feature {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function makeResolver(variables: unknown) {
  const vars = (variables ?? {}) as Record<string, number>;
  const num = (v: unknown): number => {
    if (typeof v !== "number" && typeof v !== "string") throw Error("BREP_INVALID_PARAMETER");
    const out = resolveNumericParam(v, vars);
    if (!Number.isFinite(out)) throw Error("BREP_INVALID_PARAMETER");
    return out;
  };
  const pos = (v: unknown): number => {
    const out = num(v);
    if (!(out >= 1e-4 && out <= 1e6)) throw Error("BREP_INVALID_PARAMETER");
    return out;
  };
  const vec2 = (v: unknown): Vec2 => {
    if (!Array.isArray(v) || v.length !== 2) throw Error("BREP_INVALID_VECTOR");
    return [num(v[0]), num(v[1])];
  };
  const vec3 = (v: unknown): Vec3 => {
    if (!Array.isArray(v) || v.length !== 3) throw Error("BREP_INVALID_CENTER");
    return [num(v[0]), num(v[1]), num(v[2])];
  };
  return { num, pos, vec2, vec3 };
}

function normalizeUnitVec3(v: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (!Number.isFinite(len) || len <= 1e-12) throw Error("BREP_INVALID_DIRECTION");
  return [v[0] / len, v[1] / len, v[2] / len];
}

function tryLegacyBoxRecipe(features: Feature[], num: (v: unknown) => number): LegacyExactRecipe | null {
  const [base, ...rest] = features;
  if (
    !base ||
    (base.kind ?? base.op) !== "box" ||
    base.targetFeatureId !== undefined ||
    features.some(
      (f) =>
        (f.kind && f.op && f.kind !== f.op) ||
        f.toolFeatureIds !== undefined ||
        (f.booleanOp !== undefined && f.booleanOp !== "union"),
    )
  ) {
    return null;
  }
  const center = base.center ?? [0, 0, 0];
  if (!Array.isArray(center) || center.length !== 3) throw Error("BREP_INVALID_CENTER");
  const finishes: Array<{ kind: string; value: number; selector: unknown }> = [];
  for (let i = 0; i < rest.length; i++) {
    const f = rest[i]!;
    const prev = features[i]!;
    if (
      (f.targetFeatureId !== undefined && (!prev.id || prev.id !== f.targetFeatureId)) ||
      (f.dependsOn !== undefined && (!Array.isArray(f.dependsOn) || f.dependsOn.some((id) => id !== prev.id)))
    ) {
      return null;
    }
    const kind = f.kind ?? f.op;
    if (kind === "shell" && f.faceSelector === "top" && f.edgeSelector === undefined && f.outward === undefined) {
      finishes.push({ kind, value: num(f.thickness ?? f.thicknessMm), selector: "top" });
      continue;
    }
    if (
      (kind === "fillet" || kind === "chamfer") &&
      f.faceSelector === undefined &&
      f.openFaces === undefined &&
      (f.edgeSelector === undefined ||
        f.edgeSelector === "all" ||
        f.edgeSelector === "vertical" ||
        f.edgeSelector === "horizontal") &&
      f.edges === undefined
    ) {
      finishes.push({
        kind,
        value: num(kind === "fillet" ? (f.radius ?? f.radiusMm) : (f.distance ?? f.distanceMm)),
        selector: f.edgeSelector ?? "all",
      });
      continue;
    }
    return null;
  }
  return {
    size: [base.width ?? base.widthMm, base.depth ?? base.depthMm, base.height ?? base.heightMm].map(num),
    center: center.map(num),
    finishes,
  };
}

function compileSketchLoop(raw: unknown, vec2: (v: unknown) => Vec2, num: (v: unknown) => number): ExactSketchLoop {
  if (Array.isArray(raw)) {
    if (raw.length < 3) throw Error("BREP_INVALID_SKETCH_LOOP");
    const pts = raw.map((p) => {
      if (Array.isArray(p) && p.length === 2) return { pt: vec2(p), bulge: 0 };
      if (isRecord(p) && p.x !== undefined && p.y !== undefined) {
        return { pt: [num(p.x), num(p.y)] as Vec2, bulge: p.bulge !== undefined ? num(p.bulge) : 0 };
      }
      throw Error("BREP_INVALID_SKETCH_LOOP");
    });
    const start = pts[0]!.pt;
    const segments: ExactSketchSegment[] = [];
    for (let i = 1; i <= pts.length; i++) {
      const prev = pts[i - 1]!;
      const curr = pts[i % pts.length]!;
      if (i === pts.length && Math.hypot(curr.pt[0] - prev.pt[0], curr.pt[1] - prev.pt[1]) < 1e-9) continue;
      if (Math.abs(prev.bulge) > 1e-9) {
        segments.push({ kind: "arcBulge", to: curr.pt, bulge: prev.bulge });
      } else {
        segments.push({ kind: "line", to: curr.pt });
      }
    }
    if (!segments.length) throw Error("BREP_INVALID_SKETCH_LOOP");
    return { start, segments };
  }
  if (!isRecord(raw)) throw Error("BREP_INVALID_SKETCH_LOOP");
  if (raw.kind === "rect") {
    const w = num(raw.width);
    const h = num(raw.height);
    if (!(w > 0 && h > 0)) throw Error("BREP_INVALID_PARAMETER");
    const origin = isRecord(raw.origin) ? ([num(raw.origin.x), num(raw.origin.y)] as Vec2) : ([0, 0] as Vec2);
    const [x, y] = origin;
    return {
      start: [x, y],
      segments: [
        { kind: "line", to: [x + w, y] },
        { kind: "line", to: [x + w, y + h] },
        { kind: "line", to: [x, y + h] },
        { kind: "line", to: [x, y] },
      ],
    };
  }
  if (Array.isArray(raw.start) && Array.isArray(raw.segments)) {
    const start = vec2(raw.start);
    const segments: ExactSketchSegment[] = raw.segments.map((s) => {
      if (!isRecord(s) || typeof s.kind !== "string") throw Error("BREP_INVALID_SKETCH_SEGMENT");
      if (s.kind === "line") return { kind: "line", to: vec2(s.to) };
      if (s.kind === "arc") return { kind: "arc", to: vec2(s.to), via: vec2(s.via) };
      if (s.kind === "arcBulge") return { kind: "arcBulge", to: vec2(s.to), bulge: num(s.bulge) };
      throw Error("BREP_INVALID_SKETCH_SEGMENT");
    });
    if (!segments.length) throw Error("BREP_INVALID_SKETCH_SEGMENT");
    return { start, segments };
  }
  throw Error("BREP_INVALID_SKETCH_LOOP");
}

function compileEdgeSelector(raw: unknown, num: (v: unknown) => number): ExactEdgeSelector | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "string") {
    if (raw === "all" || raw === "vertical" || raw === "horizontal") return { kind: raw };
    throw Error("BREP_UNSUPPORTED_EDGE_SELECTOR");
  }
  if (!isRecord(raw) || typeof raw.kind !== "string") throw Error("BREP_UNSUPPORTED_EDGE_SELECTOR");
  switch (raw.kind) {
    case "all":
    case "vertical":
    case "horizontal":
      return { kind: raw.kind };
    case "parallelTo":
      if (raw.axis !== "X" && raw.axis !== "Y" && raw.axis !== "Z") throw Error("BREP_UNSUPPORTED_EDGE_SELECTOR");
      return { kind: "parallelTo", axis: raw.axis };
    case "atZ":
      return {
        kind: "atZ",
        zMm: num(raw.zMm),
        ...(raw.toleranceMm !== undefined ? { toleranceMm: num(raw.toleranceMm) } : {}),
      };
    case "inPlane":
      if (raw.plane !== "XY" && raw.plane !== "XZ" && raw.plane !== "YZ") throw Error("BREP_UNSUPPORTED_EDGE_SELECTOR");
      return {
        kind: "inPlane",
        plane: raw.plane,
        ...(raw.offsetMm !== undefined ? { offsetMm: num(raw.offsetMm) } : {}),
      };
    case "indices":
      if (!Array.isArray(raw.indices) || raw.indices.some((i) => !Number.isInteger(i) || i < 0)) {
        throw Error("BREP_UNSUPPORTED_EDGE_SELECTOR");
      }
      return { kind: "indices", indices: raw.indices as number[] };
    default:
      throw Error("BREP_UNSUPPORTED_EDGE_SELECTOR");
  }
}

function compileFaceSelector(raw: unknown, num: (v: unknown) => number, vec3: (v: unknown) => Vec3): ExactFaceSelector {
  if (typeof raw === "string") {
    const map: Record<string, Vec3> = {
      top: [0, 0, 1],
      "+z": [0, 0, 1],
      bottom: [0, 0, -1],
      "-z": [0, 0, -1],
      "+x": [1, 0, 0],
      right: [1, 0, 0],
      "-x": [-1, 0, 0],
      left: [-1, 0, 0],
      "+y": [0, 1, 0],
      back: [0, 1, 0],
      "-y": [0, -1, 0],
      front: [0, -1, 0],
    };
    const dir = map[raw.toLowerCase()];
    if (!dir) throw Error("BREP_UNSUPPORTED_FACE_SELECTOR");
    return { kind: "normal", direction: dir };
  }
  if (!isRecord(raw) || typeof raw.kind !== "string") throw Error("BREP_UNSUPPORTED_FACE_SELECTOR");
  switch (raw.kind) {
    case "inPlane":
      if (raw.plane !== "XY" && raw.plane !== "XZ" && raw.plane !== "YZ") throw Error("BREP_UNSUPPORTED_FACE_SELECTOR");
      return {
        kind: "inPlane",
        plane: raw.plane,
        ...(raw.offsetMm !== undefined ? { offsetMm: num(raw.offsetMm) } : {}),
      };
    case "atZ":
      return {
        kind: "atZ",
        zMm: num(raw.zMm),
        ...(raw.toleranceMm !== undefined ? { toleranceMm: num(raw.toleranceMm) } : {}),
      };
    case "atX":
      return {
        kind: "atX",
        xMm: num(raw.xMm),
        ...(raw.toleranceMm !== undefined ? { toleranceMm: num(raw.toleranceMm) } : {}),
      };
    case "atY":
      return {
        kind: "atY",
        yMm: num(raw.yMm),
        ...(raw.toleranceMm !== undefined ? { toleranceMm: num(raw.toleranceMm) } : {}),
      };
    case "normal":
      return {
        kind: "normal",
        direction: normalizeUnitVec3(vec3(raw.direction)),
        ...(raw.tolerance !== undefined ? { tolerance: num(raw.tolerance) } : {}),
      };
    case "indices":
      if (!Array.isArray(raw.indices) || raw.indices.some((i) => !Number.isInteger(i) || i < 0)) {
        throw Error("BREP_UNSUPPORTED_FACE_SELECTOR");
      }
      return { kind: "indices", indices: raw.indices as number[] };
    default:
      throw Error("BREP_UNSUPPORTED_FACE_SELECTOR");
  }
}

function eulerXyzToMat12(rxDeg: number, ryDeg: number, rzDeg: number, t: Vec3 = [0, 0, 0]): number[] {
  const rx = (rxDeg * Math.PI) / 180;
  const ry = (ryDeg * Math.PI) / 180;
  const rz = (rzDeg * Math.PI) / 180;
  const cx = Math.cos(rx), sx = Math.sin(rx);
  const cy = Math.cos(ry), sy = Math.sin(ry);
  const cz = Math.cos(rz), sz = Math.sin(rz);
  return [
    cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx, t[0],
    sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx, t[1],
    -sy, cy * sx, cy * cx, t[2],
  ];
}

function maybeTranslate(op: ExactSolidOp, center: Vec3): ExactSolidOp {
  return center.some((v) => v !== 0) ? { kind: "translate", shape: op, offsetMm: center } : op;
}

function compileSingleNode(
  f: Feature,
  num: (v: unknown) => number,
  pos: (v: unknown) => number,
  vec2: (v: unknown) => Vec2,
  vec3: (v: unknown) => Vec3,
  childOf?: (v: unknown) => ExactSolidOp,
): ExactSolidOp {
  const rawKind = String(f.kind ?? f.op ?? "").toLowerCase();
  if (f.kind && f.op && String(f.kind).toLowerCase() !== String(f.op).toLowerCase()) {
    throw Error("BREP_UNSUPPORTED_TIMELINE");
  }
  const getChild = (v: unknown): ExactSolidOp => {
    if (!v || typeof v !== "object" || Array.isArray(v)) throw Error("BREP_INVALID_OPERAND");
    return childOf ? childOf(v) : compileSingleNode(v as Feature, num, pos, vec2, vec3);
  };
  switch (rawKind) {
    case "box": {
      const box: ExactSolidOp = {
        kind: "box",
        widthMm: pos(f.width ?? f.widthMm),
        depthMm: pos(f.depth ?? f.depthMm),
        heightMm: pos(f.height ?? f.heightMm),
        centered: f.centered !== undefined ? Boolean(f.centered) : true,
      };
      return f.center !== undefined ? maybeTranslate(box, vec3(f.center)) : box;
    }
    case "cylinder": {
      const radiusMm = pos(f.radius ?? f.radiusMm);
      const heightMm = pos(f.height ?? f.heightMm);
      const direction = f.direction !== undefined || f.axis !== undefined
        ? normalizeUnitVec3(vec3(f.direction ?? f.axis))
        : ([0, 0, 1] as Vec3);
      let locationMm: Vec3;
      if (f.locationMm !== undefined) {
        locationMm = vec3(f.locationMm);
      } else {
        const c = f.center !== undefined ? vec3(f.center) : ([0, 0, 0] as Vec3);
        const hz = heightMm * 0.5;
        locationMm = [c[0] - direction[0] * hz, c[1] - direction[1] * hz, c[2] - direction[2] * hz];
      }
      return { kind: "cylinder", radiusMm, heightMm, locationMm, direction };
    }
    case "cone": {
      const rBottomMm = num(f.rBottom ?? f.r_bottom ?? f.rBottomMm);
      const rTopMm = num(f.rTop ?? f.r_top ?? f.rTopMm);
      if (rBottomMm < 0 || rTopMm < 0 || !(rBottomMm > 0 || rTopMm > 0)) {
        throw Error("BREP_INVALID_PARAMETER");
      }
      return {
        kind: "cone",
        rBottomMm,
        rTopMm,
        heightMm: pos(f.height ?? f.heightMm),
        ...(f.center !== undefined || f.centerMm !== undefined ? { centerMm: vec3(f.center ?? f.centerMm) } : {}),
      };
    }
    case "sphere": {
      const centerMm = f.center !== undefined || f.centerMm !== undefined ? vec3(f.center ?? f.centerMm) : undefined;
      return {
        kind: "sphere",
        radiusMm: pos(f.radius ?? f.radiusMm),
        ...(centerMm ? { centerMm } : {}),
      };
    }
    case "extrude": {
      const heightMm = pos(f.height ?? f.depth ?? f.heightMm);
      const profileSource = f.profile ?? f.outer;
      const profile = compileSketchLoop(profileSource, vec2, num);
      const rawHoles = f.holes;
      const holes = Array.isArray(rawHoles) && rawHoles.length > 0
        ? rawHoles.map((h) => compileSketchLoop(h, vec2, num))
        : undefined;
      const plane = f.plane === "XZ" || f.plane === "YZ" ? f.plane : "XY";
      const planeOffsetMm = f.planeOffsetMm !== undefined || f.z0 !== undefined
        ? num(f.planeOffsetMm ?? f.z0)
        : undefined;
      return {
        kind: "extrude",
        profile,
        ...(holes ? { holes } : {}),
        heightMm,
        plane,
        ...(planeOffsetMm !== undefined ? { planeOffsetMm } : {}),
      };
    }
    case "revolve": {
      let profile: ExactSketchLoop;
      if (f.profileRz !== undefined || f.profile_rz !== undefined) {
        const rawRz = f.profileRz ?? f.profile_rz;
        if (!Array.isArray(rawRz) || rawRz.length < 3) throw Error("BREP_INVALID_SKETCH_LOOP");
        const pts = rawRz.map((p) => {
          const v = vec2(p);
          if (v[0] < -1e-9) throw Error("BREP_INVALID_PARAMETER");
          return [Math.max(0, v[0]), v[1]] as Vec2;
        });
        profile = compileSketchLoop(pts, vec2, num);
      } else {
        profile = compileSketchLoop(f.profile, vec2, num);
      }
      const angleDeg = f.angleDeg ?? f.angle_deg ?? f.angle;
      const axisOriginMm = f.axisOriginMm !== undefined ? vec3(f.axisOriginMm) : undefined;
      const axisDirection = f.axisDirection !== undefined || f.axis !== undefined
        ? normalizeUnitVec3(vec3(f.axisDirection ?? f.axis))
        : undefined;
      const rev: ExactSolidOp = {
        kind: "revolve",
        profile,
        ...(angleDeg !== undefined ? { angleDeg: pos(angleDeg) } : {}),
        ...(axisOriginMm ? { axisOriginMm } : {}),
        ...(axisDirection ? { axisDirection } : {}),
      };
      return f.center !== undefined ? maybeTranslate(rev, vec3(f.center)) : rev;
    }
    case "union":
    case "subtract":
    case "intersect":
      return {
        kind: rawKind,
        left: getChild(f.left ?? f.a),
        right: getChild(f.right ?? f.b),
      };
    case "translate":
      return {
        kind: "translate",
        shape: getChild(f.shape ?? f.target),
        offsetMm: vec3(f.offsetMm ?? f.offset),
      };
    case "rotate": {
      const shape = getChild(f.shape ?? f.target);
      if (f.rot !== undefined) {
        const e = vec3(f.rot);
        return { kind: "transform", shape, matrix: eulerXyzToMat12(e[0], e[1], e[2]) };
      }
      if (isRecord(f.axisAngle)) {
        return {
          kind: "rotate",
          shape,
          angleDeg: num(f.axisAngle.deg),
          axisDirection: normalizeUnitVec3(vec3(f.axisAngle.axis)),
        };
      }
      return {
        kind: "rotate",
        shape,
        angleDeg: num(f.angleDeg ?? f.angle_deg ?? f.angle),
        ...(f.axisOriginMm !== undefined || f.origin !== undefined ? { axisOriginMm: vec3(f.axisOriginMm ?? f.origin) } : {}),
        axisDirection: normalizeUnitVec3(vec3(f.axisDirection ?? f.axis ?? [0, 0, 1])),
      };
    }
    case "transform": {
      if (!Array.isArray(f.matrix) || (f.matrix.length !== 12 && f.matrix.length !== 16)) {
        throw Error("BREP_INVALID_PARAMETER");
      }
      return {
        kind: "transform",
        shape: getChild(f.shape ?? f.target),
        matrix: f.matrix.map(num),
      };
    }
    case "mirror": {
      const plane = f.plane === "YZ" || f.plane === "XZ" ? f.plane : f.plane === "XY" || f.plane === undefined ? "XY" : null;
      if (!plane) throw Error("BREP_INVALID_PARAMETER");
      return {
        kind: "mirror",
        shape: getChild(f.shape ?? f.target),
        plane,
        ...(f.offsetMm !== undefined ? { offsetMm: num(f.offsetMm) } : {}),
      };
    }
    case "fillet": {
      const edges = compileEdgeSelector(f.edges ?? f.edgeSelector, num);
      return {
        kind: "fillet",
        shape: getChild(f.shape ?? f.target),
        radiusMm: pos(f.radiusMm ?? f.radius),
        ...(edges ? { edges } : {}),
      };
    }
    case "chamfer": {
      const edges = compileEdgeSelector(f.edges ?? f.edgeSelector, num);
      return {
        kind: "chamfer",
        shape: getChild(f.shape ?? f.target),
        distanceMm: pos(f.distanceMm ?? f.distance),
        ...(edges ? { edges } : {}),
      };
    }
    case "shell": {
      const openFaces = compileFaceSelector(f.openFaces ?? f.faceSelector, num, vec3);
      return {
        kind: "shell",
        shape: getChild(f.shape ?? f.target),
        thicknessMm: pos(f.thicknessMm ?? f.thickness),
        openFaces,
        ...(f.outward !== undefined ? { outward: Boolean(f.outward) } : {}),
      };
    }
    default:
      throw Error("BREP_UNSUPPORTED_OPERATION");
  }
}

function compileTimelineToOp(
  features: Feature[],
  num: (v: unknown) => number,
  pos: (v: unknown) => number,
  vec2: (v: unknown) => Vec2,
  vec3: (v: unknown) => Vec3,
): ExactSolidOp {
  const byId = new Map<string, ExactSolidOp>();
  const active = new Map<string, ExactSolidOp>();
  const unionMany = (ops: ExactSolidOp[]): ExactSolidOp => {
    let acc = ops[0]!;
    for (let i = 1; i < ops.length; i++) acc = { kind: "union", left: acc, right: ops[i]! };
    return acc;
  };
  const takeBody = (id: string): ExactSolidOp => {
    const body = active.get(id) ?? byId.get(id);
    if (!body) throw Error("BREP_UNKNOWN_FEATURE_REF");
    active.delete(id);
    return body;
  };

  for (let i = 0; i < features.length; i++) {
    const f = features[i]!;
    const key = typeof f.id === "string" && f.id.length > 0 ? f.id : `__step_${i}`;
    const rawKind = String(f.kind ?? f.op ?? "").toLowerCase();

    if (rawKind === "boolean") {
      const boolOp = String(f.booleanOp ?? "union").toLowerCase();
      if (boolOp !== "union" && boolOp !== "subtract" && boolOp !== "intersect") {
        throw Error("BREP_UNSUPPORTED_OPERATION");
      }
      if (typeof f.targetFeatureId !== "string" || !Array.isArray(f.toolFeatureIds) || !f.toolFeatureIds.length) {
        throw Error("BREP_UNSUPPORTED_TIMELINE");
      }
      let result = takeBody(f.targetFeatureId);
      for (const toolId of f.toolFeatureIds) {
        if (typeof toolId !== "string") throw Error("BREP_UNSUPPORTED_TIMELINE");
        result = { kind: boolOp, left: result, right: takeBody(toolId) };
      }
      active.set(key, result);
      byId.set(key, result);
      continue;
    }

    if (
      (rawKind === "fillet" || rawKind === "chamfer" || rawKind === "shell" ||
        rawKind === "translate" || rawKind === "rotate" || rawKind === "transform" || rawKind === "mirror") &&
      f.shape === undefined &&
      (f.target === undefined || typeof f.target === "string")
    ) {
      const targetId = typeof f.targetFeatureId === "string"
        ? f.targetFeatureId
        : typeof f.target === "string"
          ? f.target
          : undefined;
      let target: ExactSolidOp;
      if (targetId) {
        target = takeBody(targetId);
      } else if (active.size > 0) {
        const list = [...active.values()];
        active.clear();
        target = unionMany(list);
      } else {
        throw Error("BREP_UNSUPPORTED_TIMELINE");
      }
      const res = compileSingleNode(
        { ...f, target: undefined, shape: target },
        num, pos, vec2, vec3,
        (v) => v as ExactSolidOp,
      );
      active.set(key, res);
      byId.set(key, res);
      continue;
    }

    const body = compileSingleNode(f, num, pos, vec2, vec3);
    const boolOp = f.booleanOp !== undefined ? String(f.booleanOp).toLowerCase() : undefined;
    if (boolOp === "subtract" || boolOp === "intersect" || (boolOp === "union" && f.targetFeatureId !== undefined)) {
      let target: ExactSolidOp;
      if (typeof f.targetFeatureId === "string") {
        target = takeBody(f.targetFeatureId);
      } else if (Array.isArray(f.dependsOn) && f.dependsOn.length > 0) {
        target = unionMany(f.dependsOn.map((id) => takeBody(String(id))));
      } else if (active.size > 0) {
        const list = [...active.values()];
        active.clear();
        target = unionMany(list);
      } else {
        throw Error("BREP_UNSUPPORTED_TIMELINE");
      }
      const combined: ExactSolidOp = { kind: boolOp, left: target, right: body };
      active.set(key, combined);
      byId.set(key, combined);
    } else {
      active.set(key, body);
      byId.set(key, body);
    }
  }

  if (active.size === 0) throw Error("BREP_UNSUPPORTED_TIMELINE");
  return unionMany([...active.values()]);
}

// Rebuild from exact parametric dimensions, never fit a B-Rep to preview triangles.
// Preserves legacy v1 `{ size, center, finishes }` format for simple linear box-finish chains,
// and emits canonical v2 `{ v: 2, op }` DAGs for curved surfaces, booleans, and SE(3) transforms.
export function exactRecipe(input: unknown, variables: unknown): ExactRecipe {
  const { num, pos, vec2, vec3 } = makeResolver(variables);
  if (isRecord(input)) {
    return { v: 2, op: compileSingleNode(input, num, pos, vec2, vec3) };
  }
  if (!Array.isArray(input)) throw Error("BREP_TIMELINE_REQUIRED");
  const features: Feature[] = input.filter((f) => isRecord(f) && f.suppressed !== true);
  if (!features.length) throw Error("BREP_UNSUPPORTED_TIMELINE");
  const legacy = tryLegacyBoxRecipe(features, num);
  if (legacy) return legacy;
  return { v: 2, op: compileTimelineToOp(features, num, pos, vec2, vec3) };
}
