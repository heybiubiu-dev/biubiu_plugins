// SPDX-License-Identifier: LGPL-2.1-only WITH OCCT-exception-1.0
import type { CadBrepEngine } from "./brep-bridge.js";
import {
  TIER2_OCCT_PROVENANCE,
  type BrepEdgeSelector,
  type BrepFaceSelector,
  type BrepSketchLoop,
  type BrepSketchSegment,
  type BrepSolidOp,
  type Vec2,
  type Vec3,
} from "./types.js";

const MAX_DAG_DEPTH = 64;
const MAX_DAG_NODES = 256;
const MAX_SKETCH_SEGMENTS = 1024;
const MAX_HOLES = 128;
const MAX_PAYLOAD_BYTES = 4194304;
const CLASH_THRESHOLD_MM3 = 1e-6;

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function dimension(d: unknown): number {
  if (typeof d !== "number" || !Number.isFinite(d) || !(d >= 1e-4 && d <= 1e6)) {
    throw Error("INVALID_DIMENSION");
  }
  return d;
}

function nonNegDim(d: unknown): number {
  if (typeof d !== "number" || !Number.isFinite(d) || d < 0 || d > 1e6) {
    throw Error("INVALID_DIMENSION");
  }
  return d;
}

function finiteCoord(n: unknown): number {
  if (typeof n !== "number" || !Number.isFinite(n) || Math.abs(n) > 1e6) {
    throw Error("INVALID_COORD");
  }
  return n;
}

function vec2Of(v: unknown): Vec2 {
  if (!Array.isArray(v) || v.length !== 2) throw Error("INVALID_VEC2");
  return [finiteCoord(v[0]), finiteCoord(v[1])];
}

function vec3Of(v: unknown): Vec3 {
  if (!Array.isArray(v) || v.length !== 3) throw Error("INVALID_VEC3");
  return [finiteCoord(v[0]), finiteCoord(v[1]), finiteCoord(v[2])];
}

function nonZeroVec3Of(v: unknown): Vec3 {
  const out = vec3Of(v);
  if (Math.hypot(out[0], out[1], out[2]) <= 1e-12) throw Error("INVALID_DIRECTION");
  return out;
}

function sketchLoopOf(raw: unknown): BrepSketchLoop {
  if (!isRecord(raw) || !Array.isArray(raw.segments) || raw.segments.length === 0 || raw.segments.length > MAX_SKETCH_SEGMENTS) {
    throw Error("INVALID_SKETCH_LOOP");
  }
  const start = vec2Of(raw.start);
  const segments: BrepSketchSegment[] = raw.segments.map((seg) => {
    if (!isRecord(seg)) throw Error("INVALID_SKETCH_SEGMENT");
    if (seg.kind === "line") {
      return { kind: "line", to: vec2Of(seg.to) };
    }
    if (seg.kind === "arc") {
      return { kind: "arc", to: vec2Of(seg.to), via: vec2Of(seg.via) };
    }
    if (seg.kind === "arcBulge") {
      if (typeof seg.bulge !== "number" || !Number.isFinite(seg.bulge) || Math.abs(seg.bulge) > 1e4) {
        throw Error("INVALID_SKETCH_BULGE");
      }
      return { kind: "arcBulge", to: vec2Of(seg.to), bulge: seg.bulge };
    }
    throw Error("INVALID_SKETCH_SEGMENT");
  });
  return { start, segments };
}

function edgeSelectorOf(raw: unknown): BrepEdgeSelector | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw) || typeof raw.kind !== "string") throw Error("INVALID_EDGES");
  switch (raw.kind) {
    case "all":
    case "vertical":
    case "horizontal":
      return { kind: raw.kind };
    case "parallelTo":
      if (raw.axis !== "X" && raw.axis !== "Y" && raw.axis !== "Z") throw Error("INVALID_EDGES");
      return { kind: "parallelTo", axis: raw.axis };
    case "atZ":
      return {
        kind: "atZ",
        zMm: finiteCoord(raw.zMm),
        ...(raw.toleranceMm !== undefined ? { toleranceMm: dimension(raw.toleranceMm) } : {}),
      };
    case "inPlane":
      if (raw.plane !== "XY" && raw.plane !== "XZ" && raw.plane !== "YZ") throw Error("INVALID_EDGES");
      return {
        kind: "inPlane",
        plane: raw.plane,
        ...(raw.offsetMm !== undefined ? { offsetMm: finiteCoord(raw.offsetMm) } : {}),
      };
    case "indices":
      if (!Array.isArray(raw.indices) || raw.indices.some((i) => !Number.isInteger(i) || i < 0)) throw Error("INVALID_EDGES");
      return { kind: "indices", indices: raw.indices as number[] };
    default:
      throw Error("INVALID_EDGES");
  }
}

function faceSelectorOf(raw: unknown): BrepFaceSelector | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw) || typeof raw.kind !== "string") throw Error("INVALID_FACES");
  switch (raw.kind) {
    case "inPlane":
      if (raw.plane !== "XY" && raw.plane !== "XZ" && raw.plane !== "YZ") throw Error("INVALID_FACES");
      return {
        kind: "inPlane",
        plane: raw.plane,
        ...(raw.offsetMm !== undefined ? { offsetMm: finiteCoord(raw.offsetMm) } : {}),
      };
    case "atZ":
      return {
        kind: "atZ",
        zMm: finiteCoord(raw.zMm),
        ...(raw.toleranceMm !== undefined ? { toleranceMm: dimension(raw.toleranceMm) } : {}),
      };
    case "atX":
      return {
        kind: "atX",
        xMm: finiteCoord(raw.xMm),
        ...(raw.toleranceMm !== undefined ? { toleranceMm: dimension(raw.toleranceMm) } : {}),
      };
    case "atY":
      return {
        kind: "atY",
        yMm: finiteCoord(raw.yMm),
        ...(raw.toleranceMm !== undefined ? { toleranceMm: dimension(raw.toleranceMm) } : {}),
      };
    case "normal":
      return {
        kind: "normal",
        direction: nonZeroVec3Of(raw.direction),
        ...(raw.tolerance !== undefined ? { tolerance: dimension(raw.tolerance) } : {}),
      };
    case "indices":
      if (!Array.isArray(raw.indices) || raw.indices.some((i) => !Number.isInteger(i) || i < 0)) throw Error("INVALID_FACES");
      return { kind: "indices", indices: raw.indices as number[] };
    default:
      throw Error("INVALID_FACES");
  }
}

function opOf(raw: unknown, depth: number, counter: { count: number }): BrepSolidOp {
  if (depth > MAX_DAG_DEPTH || ++counter.count > MAX_DAG_NODES) throw Error("BREP_DAG_LIMIT");
  if (!isRecord(raw) || typeof raw.kind !== "string") throw Error("INVALID_RECIPE_OP");
  switch (raw.kind) {
    case "box":
      return {
        kind: "box",
        widthMm: dimension(raw.widthMm),
        depthMm: dimension(raw.depthMm),
        heightMm: dimension(raw.heightMm),
        ...(raw.centered !== undefined ? { centered: Boolean(raw.centered) } : {}),
      };
    case "cylinder":
      return {
        kind: "cylinder",
        radiusMm: dimension(raw.radiusMm),
        heightMm: dimension(raw.heightMm),
        ...(raw.locationMm !== undefined ? { locationMm: vec3Of(raw.locationMm) } : {}),
        ...(raw.direction !== undefined ? { direction: nonZeroVec3Of(raw.direction) } : {}),
      };
    case "cone": {
      const rBottomMm = nonNegDim(raw.rBottomMm);
      const rTopMm = nonNegDim(raw.rTopMm);
      if (!(rBottomMm > 0 || rTopMm > 0)) throw Error("INVALID_DIMENSION");
      return {
        kind: "cone",
        rBottomMm,
        rTopMm,
        heightMm: dimension(raw.heightMm),
        ...(raw.centerMm !== undefined ? { centerMm: vec3Of(raw.centerMm) } : {}),
      };
    }
    case "sphere":
      return {
        kind: "sphere",
        radiusMm: dimension(raw.radiusMm),
        ...(raw.centerMm !== undefined ? { centerMm: vec3Of(raw.centerMm) } : {}),
      };
    case "extrude": {
      const profile = sketchLoopOf(raw.profile);
      let holes: BrepSketchLoop[] | undefined;
      if (raw.holes !== undefined) {
        if (!Array.isArray(raw.holes) || raw.holes.length > MAX_HOLES) throw Error("INVALID_SKETCH_HOLES");
        holes = raw.holes.map(sketchLoopOf);
      }
      if (raw.plane !== undefined && raw.plane !== "XY" && raw.plane !== "XZ" && raw.plane !== "YZ") {
        throw Error("INVALID_PLANE");
      }
      return {
        kind: "extrude",
        profile,
        ...(holes && holes.length > 0 ? { holes } : {}),
        heightMm: dimension(raw.heightMm),
        ...(raw.plane !== undefined ? { plane: raw.plane } : {}),
        ...(raw.planeOffsetMm !== undefined ? { planeOffsetMm: finiteCoord(raw.planeOffsetMm) } : {}),
      };
    }
    case "revolve": {
      const profile = sketchLoopOf(raw.profile);
      const angleDeg = raw.angleDeg !== undefined ? dimension(raw.angleDeg) : undefined;
      if (angleDeg !== undefined && angleDeg > 360) throw Error("INVALID_REVOLVE_ANGLE");
      return {
        kind: "revolve",
        profile,
        ...(angleDeg !== undefined ? { angleDeg } : {}),
        ...(raw.axisOriginMm !== undefined ? { axisOriginMm: vec3Of(raw.axisOriginMm) } : {}),
        ...(raw.axisDirection !== undefined ? { axisDirection: nonZeroVec3Of(raw.axisDirection) } : {}),
      };
    }
    case "union":
    case "subtract":
    case "intersect":
      return {
        kind: raw.kind,
        left: opOf(raw.left, depth + 1, counter),
        right: opOf(raw.right, depth + 1, counter),
      };
    case "translate":
      return {
        kind: "translate",
        shape: opOf(raw.shape, depth + 1, counter),
        offsetMm: vec3Of(raw.offsetMm),
      };
    case "rotate":
      if (typeof raw.angleDeg !== "number" || !Number.isFinite(raw.angleDeg) || Math.abs(raw.angleDeg) > 36000) {
        throw Error("INVALID_ROTATION");
      }
      return {
        kind: "rotate",
        shape: opOf(raw.shape, depth + 1, counter),
        angleDeg: raw.angleDeg,
        ...(raw.axisOriginMm !== undefined ? { axisOriginMm: vec3Of(raw.axisOriginMm) } : {}),
        ...(raw.axisDirection !== undefined ? { axisDirection: nonZeroVec3Of(raw.axisDirection) } : {}),
      };
    case "transform": {
      if (!Array.isArray(raw.matrix) || (raw.matrix.length !== 12 && raw.matrix.length !== 16)) {
        throw Error("INVALID_TRANSFORM_MATRIX");
      }
      if (!raw.matrix.every((n) => typeof n === "number" && Number.isFinite(n))) {
        throw Error("INVALID_TRANSFORM_MATRIX");
      }
      return {
        kind: "transform",
        shape: opOf(raw.shape, depth + 1, counter),
        matrix: raw.matrix as number[],
      };
    }
    case "mirror":
      if (raw.plane !== "XY" && raw.plane !== "XZ" && raw.plane !== "YZ") throw Error("INVALID_PLANE");
      return {
        kind: "mirror",
        shape: opOf(raw.shape, depth + 1, counter),
        plane: raw.plane,
        ...(raw.offsetMm !== undefined ? { offsetMm: finiteCoord(raw.offsetMm) } : {}),
      };
    case "fillet": {
      const edges = edgeSelectorOf(raw.edges);
      return {
        kind: "fillet",
        shape: opOf(raw.shape, depth + 1, counter),
        radiusMm: dimension(raw.radiusMm),
        ...(edges ? { edges } : {}),
      };
    }
    case "chamfer": {
      const edges = edgeSelectorOf(raw.edges);
      return {
        kind: "chamfer",
        shape: opOf(raw.shape, depth + 1, counter),
        distanceMm: dimension(raw.distanceMm),
        ...(edges ? { edges } : {}),
      };
    }
    case "shell": {
      const openFaces = faceSelectorOf(raw.openFaces);
      if (!openFaces) throw Error("INVALID_FACES");
      return {
        kind: "shell",
        shape: opOf(raw.shape, depth + 1, counter),
        thicknessMm: dimension(raw.thicknessMm),
        openFaces,
        ...(raw.outward !== undefined ? { outward: Boolean(raw.outward) } : {}),
      };
    }
    default:
      throw Error("UNSUPPORTED_OPERATION");
  }
}

function shapeOf(recipe: unknown): BrepSolidOp {
  if (!isRecord(recipe)) throw Error("INVALID_RECIPE");
  // Versioned DAG recipe v2
  if (recipe.v === 2 && recipe.op !== undefined) {
    return opOf(recipe.op, 0, { count: 0 });
  }
  // Direct BrepSolidOp object
  if (typeof recipe.kind === "string") {
    return opOf(recipe, 0, { count: 0 });
  }
  // Legacy v1 box-plus-finishes recipe
  const { size, center, finishes } = recipe;
  if (
    !Array.isArray(size) ||
    size.length !== 3 ||
    !Array.isArray(center) ||
    center.length !== 3 ||
    !center.every((n) => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 1e6) ||
    !Array.isArray(finishes) ||
    finishes.length > 8
  ) {
    throw Error("INVALID_RECIPE");
  }
  let shape: BrepSolidOp = {
    kind: "box",
    widthMm: dimension(size[0]),
    depthMm: dimension(size[1]),
    heightMm: dimension(size[2]),
    centered: true,
  };
  for (const f of finishes) {
    if (!isRecord(f)) throw Error("INVALID_RECIPE");
    const value = dimension(f.value);
    if (f.kind === "shell" && f.selector === "top") {
      shape = { kind: "shell", shape, thicknessMm: value, openFaces: { kind: "atZ", zMm: (size[2] as number) / 2 } };
    } else {
      if (f.selector !== "all" && f.selector !== "vertical" && f.selector !== "horizontal") {
        throw Error("INVALID_EDGES");
      }
      const edges: BrepEdgeSelector = { kind: f.selector };
      if (f.kind === "fillet") shape = { kind: "fillet", shape, radiusMm: value, edges };
      else if (f.kind === "chamfer") shape = { kind: "chamfer", shape, distanceMm: value, edges };
      else throw Error("UNSUPPORTED_OPERATION");
    }
  }
  return center.some((n) => n !== 0)
    ? { kind: "translate", shape, offsetMm: [center[0] as number, center[1] as number, center[2] as number] }
    : shape;
}

function eulerXyzToMat3(rxDeg: number, ryDeg: number, rzDeg: number): number[] {
  const rx = (rxDeg * Math.PI) / 180;
  const ry = (ryDeg * Math.PI) / 180;
  const rz = (rzDeg * Math.PI) / 180;
  const cx = Math.cos(rx), sx = Math.sin(rx);
  const cy = Math.cos(ry), sy = Math.sin(ry);
  const cz = Math.cos(rz), sz = Math.sin(rz);
  // R = Rz(rz) * Ry(ry) * Rx(rx)
  return [
    cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx,
    sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx,
    -sy, cy * sx, cy * cx,
  ];
}

function axisAngleToMat3(axis: Vec3, deg: number): number[] {
  const len = Math.hypot(axis[0], axis[1], axis[2]);
  if (!Number.isFinite(len) || len <= 1e-12 || !Number.isFinite(deg)) throw Error("INVALID_ROTATION");
  const x = axis[0] / len, y = axis[1] / len, z = axis[2] / len;
  const rad = (deg * Math.PI) / 180;
  const c = Math.cos(rad), s = Math.sin(rad), t = 1 - c;
  return [
    t * x * x + c, t * x * y - s * z, t * x * z + s * y,
    t * x * y + s * z, t * y * y + c, t * y * z - s * x,
    t * x * z - s * y, t * y * z + s * x, t * z * z + c,
  ];
}

function occurrenceMatrix(occ: unknown): number[] {
  if (!isRecord(occ)) throw Error("INVALID_OCCURRENCE");
  if (occ.matrix !== undefined) {
    if (!Array.isArray(occ.matrix) || (occ.matrix.length !== 12 && occ.matrix.length !== 16)) {
      throw Error("INVALID_TRANSFORM_MATRIX");
    }
    if (!occ.matrix.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw Error("INVALID_TRANSFORM_MATRIX");
    }
    return occ.matrix as number[];
  }
  const at = occ.at !== undefined ? vec3Of(occ.at) : ([0, 0, 0] as Vec3);
  let r: number[] = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const rot = occ.rotation;
  if (typeof rot === "number") {
    if (!Number.isFinite(rot)) throw Error("INVALID_ROTATION");
    r = eulerXyzToMat3(0, 0, rot);
  } else if (Array.isArray(rot)) {
    if (rot.length === 9 && rot.every((n) => typeof n === "number" && Number.isFinite(n))) {
      r = rot as number[];
    } else if (rot.length === 3 && rot.every((row) => Array.isArray(row) && row.length === 3 && row.every((n) => typeof n === "number" && Number.isFinite(n)))) {
      const rows = rot as number[][];
      r = [...rows[0]!, ...rows[1]!, ...rows[2]!];
    } else if (rot.length === 3 && rot.every((n) => typeof n === "number" && Number.isFinite(n))) {
      r = eulerXyzToMat3(rot[0] as number, rot[1] as number, rot[2] as number);
    } else {
      throw Error("INVALID_ROTATION");
    }
  } else if (isRecord(rot)) {
    if (rot.axisAngle !== undefined && isRecord(rot.axisAngle)) {
      r = axisAngleToMat3(nonZeroVec3Of(rot.axisAngle.axis), Number(rot.axisAngle.deg));
    } else if (rot.rot !== undefined) {
      const e = vec3Of(rot.rot);
      r = eulerXyzToMat3(e[0], e[1], e[2]);
    } else if (typeof rot.rz === "number") {
      if (!Number.isFinite(rot.rz)) throw Error("INVALID_ROTATION");
      r = eulerXyzToMat3(0, 0, rot.rz);
    } else if (rot.axis !== undefined && typeof rot.deg === "number") {
      r = axisAngleToMat3(nonZeroVec3Of(rot.axis), rot.deg);
    } else {
      throw Error("INVALID_ROTATION");
    }
  } else if (rot !== undefined) {
    throw Error("INVALID_ROTATION");
  }
  return [
    r[0]!, r[1]!, r[2]!, at[0],
    r[3]!, r[4]!, r[5]!, at[1],
    r[6]!, r[7]!, r[8]!, at[2],
  ];
}

export async function computeBrep(raw: string, engine: CadBrepEngine) {
  try {
    const input = JSON.parse(raw);
    if (!isRecord(input) || typeof input.op !== "string") throw Error("BREP_REJECTED");

    if (input.op === "assembly_interference") {
      if (!isRecord(input.definitions) || !Array.isArray(input.occurrences) || !Array.isArray(input.pairs)) {
        throw Error("BREP_REJECTED");
      }
      const definitions: Record<string, BrepSolidOp> = {};
      for (const [ref, recipe] of Object.entries(input.definitions)) {
        definitions[ref] = shapeOf(recipe);
      }
      const occurrences = input.occurrences.map((occ) => {
        if (!isRecord(occ) || typeof occ.path !== "string" || typeof occ.ref !== "string") {
          throw Error("INVALID_OCCURRENCE");
        }
        return {
          path: occ.path,
          ref: occ.ref,
          matrix: occurrenceMatrix(occ),
        };
      });
      const res = await engine.evaluateAssemblyInterference({
        definitions,
        occurrences,
        pairs: input.pairs as Array<[number, number]>,
        thresholdMm3: CLASH_THRESHOLD_MM3,
      });
      if (!res.ok) throw Error(res.diagnostics[0]?.code ?? "BREP_REJECTED");
      if (!res.engine.wasmVerified || res.engine.wasmSha256 !== TIER2_OCCT_PROVENANCE.replicadOcct.sha256) {
        throw Error("BREP_INVALID");
      }
      const body = JSON.stringify({
        meta: res.engine,
        clashes: res.clashes,
        pairCount: res.pairCount,
        testedPairCount: res.testedPairCount,
      });
      if (new TextEncoder().encode(body).byteLength > MAX_PAYLOAD_BYTES) throw Error("BREP_RESULT_LIMIT");
      return body;
    }

    const options = { includeEdges: false, maxTriangles: 50000 };
    const result =
      input.op === "import" && typeof input.text === "string"
        ? await engine.importStep(input.text, options)
        : input.op === "build" || input.op === "export"
          ? await engine.buildSolid(shapeOf(input.recipe), {
              ...options,
              ...(input.op === "export" && { exportStep: "AP242" as const }),
            })
          : null;
    if (!result?.ok) throw Error(result?.diagnostics[0]?.code ?? "BREP_REJECTED");
    const { engine: meta, metrics, manifoldInterop } = result;
    if (
      !meta.wasmVerified ||
      meta.wasmSha256 !== TIER2_OCCT_PROVENANCE.replicadOcct.sha256 ||
      !metrics.isValid ||
      !metrics.isWatertight ||
      metrics.solidCount !== 1
    )
      throw Error("BREP_INVALID");
    const body = JSON.stringify({
      meta,
      metrics,
      vertices: Array.from(manifoldInterop.vertProperties),
      indices: Array.from(manifoldInterop.triVerts),
      step: result.stepData,
      schema: result.stepSchema,
    });
    if (new TextEncoder().encode(body).byteLength > MAX_PAYLOAD_BYTES) throw Error("BREP_RESULT_LIMIT");
    return body;
  } finally {
    engine.dispose();
  }
}
