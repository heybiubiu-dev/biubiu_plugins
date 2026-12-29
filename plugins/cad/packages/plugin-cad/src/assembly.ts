// SPDX-License-Identifier: MIT
import type { CadMesh3D } from "./types.js";

export type Vec = [number, number, number];
export type Mat3 = [Vec, Vec, Vec];

export interface AxisAngle {
  axis: Vec;
  deg: number;
}

export type MateKind = "planar" | "face" | "point" | "coaxial" | "tangent" | "spherical";

export interface MateSpec {
  to: string;
  kind?: MateKind;
  anchor?: Vec;
  target?: Vec;
  face?: string;
  gap?: number;
  offset?: number;
  axis?: Vec;
  targetAxis?: Vec;
  normal?: Vec;
  targetNormal?: Vec;
  direction?: Vec;
  side?: 1 | -1;
  holeId?: string;
}

export interface Placement {
  id: string;
  ref: string;
  at?: Vec;
  mate?: MateSpec;
  rz?: number;
  rot?: Vec;
  axisAngle?: AxisAngle;
}

interface Definition {
  id: string;
  features?: Record<string, unknown>[];
  instances?: Placement[];
}

interface Tree {
  definitions: Definition[];
  instances: Placement[];
}

export interface Pose {
  at: Vec;
  rz: number;
  rot?: Vec;
  linear?: Mat3;
}

export interface Occurrence {
  path: string;
  ref: string;
  mesh: CadMesh3D;
  pose: Pose;
}

type Built = { mesh: CadMesh3D; feature: Record<string, unknown>; features?: Record<string, unknown>[] };
type Build = (args: { features: Record<string, unknown>[] }) => Built;

export interface AssembleOptions {
  /** Narrow-phase Tier-1 CSG interference callback returning exact overlap volume in mm^3. */
  interferenceVolume?: (meshA: CadMesh3D, meshB: CadMesh3D, pathA: string, pathB: string) => number;
  /** Internal flag used by assembleExact to defer non-trivial broad-phase pairs to OCCT. */
  deferCompoundClash?: boolean;
  /** Collect broad-phase overlapping pairs for downstream exact verification. */
  broadPhasePairsOut?: Array<[number, number]>;
}

export interface AssembleExactOptions {
  interferenceVolume?: (meshA: CadMesh3D, meshB: CadMesh3D, pathA: string, pathB: string) => number;
  throwOnClash?: boolean;
  forceExact?: boolean;
  allowFallback?: boolean;
}

export interface AssemblyTreeDefinition {
  id: string;
  features?: Record<string, unknown>[];
  instances?: Placement[];
}

export interface AssemblyTreeInput {
  definitions: AssemblyTreeDefinition[];
  instances: Placement[];
}

const axes = [0, 1, 2] as const;
const EPS = 1e-9;
const CLASH_VOLUME_THRESHOLD = 1e-6;
const IDENTITY: Mat3 = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];

const validId = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z_][a-zA-Z_0-9-]{0,63}$/.test(v);
const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isVec = (a: unknown): a is Vec =>
  Array.isArray(a) && a.length === 3 && a.every((n) => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 1e6);

function only(obj: unknown, keys: string[]) {
  if (!isRecord(obj) || Object.keys(obj).some((k) => !keys.includes(k))) {
    throw Error("ASSEMBLY_INVALID_FIELD");
  }
}

const add = (a: Readonly<Vec>, b: Readonly<Vec>): Vec => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: Readonly<Vec>, b: Readonly<Vec>): Vec => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a: Readonly<Vec>, s: number): Vec => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: Readonly<Vec>, b: Readonly<Vec>): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Readonly<Vec>, b: Readonly<Vec>): Vec => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const len = (a: Readonly<Vec>): number => Math.hypot(a[0], a[1], a[2]);
function normalize(v: Readonly<Vec>, errCode = "ASSEMBLY_INVALID_DIRECTION"): Vec {
  const l = len(v);
  if (!Number.isFinite(l) || l <= 1e-12) throw Error(errCode);
  return [v[0] / l, v[1] / l, v[2] / l];
}

function cleanZero(n: number): number {
  return Math.abs(n) < 1e-12 ? 0 : n;
}

function mat3FromRz(rz: number): Mat3 {
  if (rz === 0) return [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  if (rz === 90) return [[0, -1, 0], [1, 0, 0], [0, 0, 1]];
  if (rz === 180) return [[-1, 0, 0], [0, -1, 0], [0, 0, 1]];
  if (rz === 270) return [[0, 1, 0], [-1, 0, 0], [0, 0, 1]];
  const rad = (rz * Math.PI) / 180;
  const c = Math.cos(rad), s = Math.sin(rad);
  return [[c, -s, 0], [s, c, 0], [0, 0, 1]];
}

function mat3FromEulerXyz(rxDeg: number, ryDeg: number, rzDeg: number): Mat3 {
  const rx = (rxDeg * Math.PI) / 180;
  const ry = (ryDeg * Math.PI) / 180;
  const rz = (rzDeg * Math.PI) / 180;
  const cx = Math.cos(rx), sx = Math.sin(rx);
  const cy = Math.cos(ry), sy = Math.sin(ry);
  const cz = Math.cos(rz), sz = Math.sin(rz);
  return [
    [cleanZero(cz * cy), cleanZero(cz * sy * sx - sz * cx), cleanZero(cz * sy * cx + sz * sx)],
    [cleanZero(sz * cy), cleanZero(sz * sy * sx + cz * cx), cleanZero(sz * sy * cx - cz * sx)],
    [cleanZero(-sy), cleanZero(cy * sx), cleanZero(cy * cx)],
  ];
}

function mat3FromAxisAngle(axis: Readonly<Vec>, deg: number): Mat3 {
  if (!Number.isFinite(deg)) throw Error("ASSEMBLY_PLACEMENT");
  const [x, y, z] = normalize(axis, "ASSEMBLY_PLACEMENT");
  const rad = (deg * Math.PI) / 180;
  const c = Math.cos(rad), s = Math.sin(rad), t = 1 - c;
  return [
    [cleanZero(t * x * x + c), cleanZero(t * x * y - s * z), cleanZero(t * x * z + s * y)],
    [cleanZero(t * x * y + s * z), cleanZero(t * y * y + c), cleanZero(t * y * z - s * x)],
    [cleanZero(t * x * z - s * y), cleanZero(t * y * z + s * x), cleanZero(t * z * z + c)],
  ];
}

function mat3Mul(a: Mat3, b: Mat3): Mat3 {
  const out: Mat3 = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (const i of axes) {
    for (const j of axes) {
      out[i][j] = a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j];
    }
  }
  return out;
}

function mat3Vec(m: Mat3, v: Readonly<Vec>): Vec {
  return [
    m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
    m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
    m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
  ];
}

function mat3Transpose(m: Mat3): Mat3 {
  return [
    [m[0][0], m[1][0], m[2][0]],
    [m[0][1], m[1][1], m[2][1]],
    [m[0][2], m[1][2], m[2][2]],
  ];
}

function mat3Col(m: Mat3, col: 0 | 1 | 2): Vec {
  return [m[0][col], m[1][col], m[2][col]];
}

function isOrthonormal(m: Mat3): boolean {
  for (let i = 0; i < 3; i++) {
    for (let j = i; j < 3; j++) {
      const d = dot(mat3Col(m, i as 0 | 1 | 2), mat3Col(m, j as 0 | 1 | 2));
      if (Math.abs(d - (i === j ? 1 : 0)) > 1e-6) return false;
    }
  }
  const det =
    m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) -
    m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) +
    m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  return Math.abs(det - 1) <= 1e-6;
}

function mat3ToEulerXyz(m: Mat3): Vec {
  const sy = Math.max(-1, Math.min(1, -m[2][0]));
  const ry = Math.asin(sy);
  let rx: number, rz: number;
  if (Math.abs(Math.cos(ry)) > 1e-7) {
    rx = Math.atan2(m[2][1], m[2][2]);
    rz = Math.atan2(m[1][0], m[0][0]);
  } else {
    rx = Math.atan2(-m[1][2], m[1][1]);
    rz = 0;
  }
  const deg = 180 / Math.PI;
  return [cleanZero(rx * deg), cleanZero(ry * deg), cleanZero(rz * deg)];
}

function alignUnitVectors(fromRaw: Readonly<Vec>, toRaw: Readonly<Vec>): Mat3 {
  const from = normalize(fromRaw);
  const to = normalize(toRaw);
  const c = dot(from, to);
  if (c > 1 - 1e-12) return [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  if (c < -1 + 1e-12) {
    const ref: Vec = Math.abs(from[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    const axis = normalize(cross(from, ref));
    return mat3FromAxisAngle(axis, 180);
  }
  const v = cross(from, to);
  const deg = (Math.acos(Math.max(-1, Math.min(1, c))) * 180) / Math.PI;
  return mat3FromAxisAngle(v, deg);
}

function eqMat3(a: Mat3, b: Mat3, tol = 1e-10): boolean {
  for (const i of axes) {
    for (const j of axes) {
      if (Math.abs(a[i][j] - b[i][j]) > tol) return false;
    }
  }
  return true;
}

function makePose(at: Vec, R: Mat3): Pose {
  if (!isVec(at) || !isOrthonormal(R)) throw Error("ASSEMBLY_PLACEMENT");
  for (const rz of [0, 90, 180, 270] as const) {
    if (eqMat3(R, mat3FromRz(rz))) {
      return { at: [cleanZero(at[0]), cleanZero(at[1]), cleanZero(at[2])], rz };
    }
  }
  const rot = mat3ToEulerXyz(R);
  const normRz = ((rot[2] % 360) + 360) % 360;
  return {
    at: [cleanZero(at[0]), cleanZero(at[1]), cleanZero(at[2])],
    rz: cleanZero(normRz),
    rot,
    linear: [
      [cleanZero(R[0][0]), cleanZero(R[0][1]), cleanZero(R[0][2])],
      [cleanZero(R[1][0]), cleanZero(R[1][1]), cleanZero(R[1][2])],
      [cleanZero(R[2][0]), cleanZero(R[2][1]), cleanZero(R[2][2])],
    ],
  };
}

export function poseMatrix3x3(p: Pose): Mat3 {
  if (p.linear) return p.linear;
  if (p.rot) return mat3FromEulerXyz(p.rot[0], p.rot[1], p.rot[2]);
  return mat3FromRz(p.rz);
}

export function poseMatrix12(p: Pose): number[] {
  const R = poseMatrix3x3(p);
  return [
    R[0][0], R[0][1], R[0][2], p.at[0],
    R[1][0], R[1][1], R[1][2], p.at[1],
    R[2][0], R[2][1], R[2][2], p.at[2],
  ];
}

/** Formats a Pose for Rust `cad_export_3mf_bin` `PartPose` (`deny_unknown_fields`, either `rz` or `linear`). */
export function toPartPose(p: Pose): { at: Vec; rz: number } | { at: Vec; linear: Mat3 } {
  if (p.linear) {
    return { at: p.at, linear: p.linear };
  }
  if (p.rot) {
    return { at: p.at, linear: poseMatrix3x3(p) };
  }
  return { at: p.at, rz: p.rz };
}

function localRotationOf(item: Placement): Mat3 {
  const modes = (item.rz !== undefined ? 1 : 0) + (item.rot !== undefined ? 1 : 0) + (item.axisAngle !== undefined ? 1 : 0);
  if (modes > 1) throw Error("ASSEMBLY_PLACEMENT");
  if (item.rz !== undefined) {
    if (![0, 90, 180, 270].includes(item.rz)) throw Error("ASSEMBLY_PLACEMENT");
    return mat3FromRz(item.rz);
  }
  if (item.rot !== undefined) {
    if (!isVec(item.rot)) throw Error("ASSEMBLY_PLACEMENT");
    return mat3FromEulerXyz(item.rot[0], item.rot[1], item.rot[2]);
  }
  if (item.axisAngle !== undefined) {
    only(item.axisAngle, ["axis", "deg"]);
    if (!isVec(item.axisAngle.axis) || typeof item.axisAngle.deg !== "number" || !Number.isFinite(item.axisAngle.deg)) {
      throw Error("ASSEMBLY_PLACEMENT");
    }
    return mat3FromAxisAngle(item.axisAngle.axis, item.axisAngle.deg);
  }
  return IDENTITY;
}

function transformPoint(p: Pose, v: Readonly<Vec>): Vec {
  const R = poseMatrix3x3(p);
  const rv = mat3Vec(R, v);
  return [p.at[0] + rv[0], p.at[1] + rv[1], p.at[2] + rv[2]];
}

function place(m: CadMesh3D, p: Pose): CadMesh3D {
  const R = poseMatrix3x3(p);
  const vertices: number[] = [];
  const min: Vec = [Infinity, Infinity, Infinity];
  const max: Vec = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < m.vertices.length; i += 3) {
    const tv = transformPoint(p, [m.vertices[i]!, m.vertices[i + 1]!, m.vertices[i + 2]!]);
    vertices.push(tv[0], tv[1], tv[2]);
    for (const k of axes) {
      if (tv[k] < min[k]) min[k] = tv[k];
      if (tv[k] > max[k]) max[k] = tv[k];
    }
  }
  for (const k of axes) {
    if (!(min[k] >= -1e6 && max[k] <= 1e6 && min[k] < max[k])) throw Error("ASSEMBLY_RANGE");
  }
  let normals: number[] | undefined;
  if (m.normals && m.normals.length === m.vertices.length) {
    normals = [];
    for (let i = 0; i < m.normals.length; i += 3) {
      const rn = mat3Vec(R, [m.normals[i]!, m.normals[i + 1]!, m.normals[i + 2]!]);
      normals.push(rn[0], rn[1], rn[2]);
    }
  }
  const { analyticalEdges, ...rest } = m;
  return {
    ...rest,
    ...(normals ? { normals } : {}),
    vertices,
    centroid: transformPoint(p, m.centroid),
    bbox: { min, max },
  };
}

// Analytical primitives and hole-subtracted compounds in world coordinates.
interface CylinderInfo {
  id?: string;
  center: Vec;
  axis: Vec;
  radius: number;
  halfHeight: number;
}

interface BodyBase {
  min: Vec;
  max: Vec;
  center: Vec;
  holes: CylinderInfo[];
  hasRefinement: boolean;
}

type Body =
  | (BodyBase & { kind: "box"; boxAxes: Mat3; half: Vec })
  | (BodyBase & { kind: "cylinder"; axis: Vec; radius: number; halfHeight: number })
  | (BodyBase & { kind: "sphere"; radius: number })
  | (BodyBase & { kind: "compound"; baseSolid: Body | null; mesh: CadMesh3D });

function worldBoxAabb(center: Vec, boxAxes: Mat3, half: Vec): { min: Vec; max: Vec } {
  const min: Vec = [0, 0, 0];
  const max: Vec = [0, 0, 0];
  for (const i of axes) {
    const ext =
      Math.abs(boxAxes[i]![0]) * half[0] +
      Math.abs(boxAxes[i]![1]) * half[1] +
      Math.abs(boxAxes[i]![2]) * half[2];
    min[i] = center[i] - ext;
    max[i] = center[i] + ext;
  }
  return { min, max };
}

function worldCylinderAabb(center: Vec, axis: Vec, radius: number, halfHeight: number): { min: Vec; max: Vec } {
  const min: Vec = [0, 0, 0];
  const max: Vec = [0, 0, 0];
  for (const i of axes) {
    const u = axis[i]!;
    const ext = halfHeight * Math.abs(u) + radius * Math.sqrt(Math.max(0, 1 - u * u));
    min[i] = center[i] - ext;
    max[i] = center[i] + ext;
  }
  return { min, max };
}

function meshWorldAabb(mesh: CadMesh3D, p: Pose): { min: Vec; max: Vec } {
  const min: Vec = [Infinity, Infinity, Infinity];
  const max: Vec = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < mesh.vertices.length; i += 3) {
    const tv = transformPoint(p, [mesh.vertices[i]!, mesh.vertices[i + 1]!, mesh.vertices[i + 2]!]);
    for (const k of axes) {
      if (tv[k] < min[k]) min[k] = tv[k];
      if (tv[k] > max[k]) max[k] = tv[k];
    }
  }
  return { min, max };
}

function extractLocalFeature(f: Record<string, unknown>, mesh: CadMesh3D, p: Pose, R: Mat3, hasRefinement: boolean): Body {
  const kind = String(f.op ?? f.kind ?? "").toLowerCase();

  if (kind === "translate" && isRecord(f.target) && Array.isArray(f.offset)) {
    const off = f.offset as Vec;
    const shifted = makePose(add(p.at, mat3Vec(R, off)), R);
    return extractLocalFeature(f.target, mesh, shifted, R, hasRefinement);
  }

  if (kind === "rotate" && isRecord(f.target) && Array.isArray(f.axis)) {
    const angle = Number(f.angleDeg ?? f.angle_deg ?? f.angle ?? 0);
    const localR = mat3FromAxisAngle(f.axis as Vec, angle);
    const combined = mat3Mul(R, localR);
    return extractLocalFeature(f.target, mesh, makePose(p.at, combined), combined, hasRefinement);
  }

  if (kind === "fillet" || kind === "chamfer" || kind === "shell") {
    const inner = f.target ?? f.shape;
    if (isRecord(inner)) {
      return extractLocalFeature(inner, mesh, p, R, true);
    }
  }

  if (kind === "box") {
    const half: Vec = [Number(f.width ?? f.widthMm) / 2, Number(f.depth ?? f.depthMm) / 2, Number(f.height ?? f.heightMm) / 2];
    if (!half.every((v) => Number.isFinite(v) && v > 0)) throw Error("ASSEMBLY_INVALID_BODY");
    const cLocal = (Array.isArray(f.center) ? f.center : [0, 0, 0]) as Vec;
    const center = transformPoint(p, cLocal);
    const aabb = worldBoxAabb(center, R, half);
    return { kind: "box", center, boxAxes: R, half, min: aabb.min, max: aabb.max, holes: [], hasRefinement };
  }

  if (kind === "cylinder") {
    const radius = Number(f.radius ?? f.radiusMm);
    const halfHeight = Number(f.height ?? f.heightMm) / 2;
    if (!(Number.isFinite(radius) && radius > 0 && Number.isFinite(halfHeight) && halfHeight > 0)) {
      throw Error("ASSEMBLY_INVALID_BODY");
    }
    const cLocal = (Array.isArray(f.center) ? f.center : [0, 0, 0]) as Vec;
    const dirLocal = (Array.isArray(f.axis ?? f.direction) ? (f.axis ?? f.direction) : [0, 0, 1]) as Vec;
    const center = transformPoint(p, cLocal);
    const axis = normalize(mat3Vec(R, dirLocal));
    const aabb = worldCylinderAabb(center, axis, radius, halfHeight);
    return {
      kind: "cylinder",
      center,
      axis,
      radius,
      halfHeight,
      min: aabb.min,
      max: aabb.max,
      holes: [],
      hasRefinement,
    };
  }

  if (kind === "sphere") {
    const radius = Number(f.radius ?? f.radiusMm);
    if (!(Number.isFinite(radius) && radius > 0)) throw Error("ASSEMBLY_INVALID_BODY");
    const cLocal = (Array.isArray(f.center ?? f.centerMm) ? (f.center ?? f.centerMm) : [0, 0, 0]) as Vec;
    const center = transformPoint(p, cLocal);
    return {
      kind: "sphere",
      center,
      radius,
      min: [center[0] - radius, center[1] - radius, center[2] - radius],
      max: [center[0] + radius, center[1] + radius, center[2] + radius],
      holes: [],
      hasRefinement,
    };
  }

  if (kind === "revolve" && Array.isArray(f.profileRz)) {
    let maxR = 0, minZ = Infinity, maxZ = -Infinity;
    for (const pt of f.profileRz) {
      if (Array.isArray(pt) && pt.length === 2) {
        maxR = Math.max(maxR, Number(pt[0]));
        minZ = Math.min(minZ, Number(pt[1]));
        maxZ = Math.max(maxZ, Number(pt[1]));
      }
    }
    const dirLocal = (Array.isArray(f.axis) ? f.axis : [0, 0, 1]) as Vec;
    const axis = normalize(mat3Vec(R, dirLocal));
    const midZ = (minZ + maxZ) * 0.5;
    const halfHeight = Math.max(1e-6, (maxZ - minZ) * 0.5);
    const center = transformPoint(p, scale(normalize(dirLocal), midZ));
    const aabb = meshWorldAabb(mesh, p);
    const holes: CylinderInfo[] = [];
    let minR = Infinity;
    for (const pt of f.profileRz) {
      if (Array.isArray(pt) && pt.length === 2) minR = Math.min(minR, Number(pt[0]));
    }
    if (minR > 1e-4 && Number.isFinite(minR)) {
      holes.push({ center, axis, radius: minR, halfHeight });
    }
    return {
      kind: "compound",
      baseSolid: maxR > 0 && Number.isFinite(maxR)
        ? { kind: "cylinder", center, axis, radius: maxR, halfHeight, min: aabb.min, max: aabb.max, holes: [], hasRefinement: true }
        : null,
      mesh,
      center,
      min: aabb.min,
      max: aabb.max,
      holes,
      hasRefinement: true,
    };
  }

  if (kind === "subtract" && isRecord(f.a) && isRecord(f.b)) {
    const left = extractLocalFeature(f.a, mesh, p, R, hasRefinement);
    const right = extractLocalFeature(f.b, mesh, p, R, hasRefinement);
    const holes = [...left.holes];
    if (right.kind === "cylinder") {
      holes.push({
        id: typeof f.b.id === "string" ? f.b.id : undefined,
        center: right.center,
        axis: right.axis,
        radius: right.radius,
        halfHeight: right.halfHeight,
      });
    }
    const baseSolid = left.kind === "compound" ? left.baseSolid : left;
    const aabb = meshWorldAabb(mesh, p);
    return {
      kind: "compound",
      baseSolid,
      mesh,
      center: left.center,
      min: aabb.min,
      max: aabb.max,
      holes,
      hasRefinement: hasRefinement || left.hasRefinement || right.kind !== "cylinder",
    };
  }

  const aabb = meshWorldAabb(mesh, p);
  return {
    kind: "compound",
    baseSolid: null,
    mesh,
    center: transformPoint(p, mesh.centroid),
    min: aabb.min,
    max: aabb.max,
    holes: [],
    hasRefinement: true,
  };
}

function body(built: Built, p: Pose): Body {
  return extractLocalFeature(built.feature, built.mesh, p, poseMatrix3x3(p), false);
}

// ---------- Exact Narrow-Phase Analytical Overlap Tests (contact != overlap) ----------

function obbObbOverlaps(
  aCenter: Vec, aAxes: Mat3, aHalf: Vec,
  bCenter: Vec, bAxes: Mat3, bHalf: Vec,
): boolean {
  const t = sub(bCenter, aCenter);
  const testAxis = (rawAxis: Vec): boolean => {
    const l = len(rawAxis);
    if (l < 1e-12) return true;
    const axis = scale(rawAxis, 1 / l);
    const ra =
      Math.abs(dot(mat3Col(aAxes, 0), axis)) * aHalf[0] +
      Math.abs(dot(mat3Col(aAxes, 1), axis)) * aHalf[1] +
      Math.abs(dot(mat3Col(aAxes, 2), axis)) * aHalf[2];
    const rb =
      Math.abs(dot(mat3Col(bAxes, 0), axis)) * bHalf[0] +
      Math.abs(dot(mat3Col(bAxes, 1), axis)) * bHalf[1] +
      Math.abs(dot(mat3Col(bAxes, 2), axis)) * bHalf[2];
    return Math.abs(dot(t, axis)) < ra + rb - EPS;
  };
  for (const i of axes) if (!testAxis(mat3Col(aAxes, i))) return false;
  for (const j of axes) if (!testAxis(mat3Col(bAxes, j))) return false;
  for (const i of axes) {
    for (const j of axes) {
      if (!testAxis(cross(mat3Col(aAxes, i), mat3Col(bAxes, j)))) return false;
    }
  }
  return true;
}

function obbSphereOverlaps(bCenter: Vec, bAxes: Mat3, bHalf: Vec, sCenter: Vec, sRadius: number): boolean {
  const rel = mat3Vec(mat3Transpose(bAxes), sub(sCenter, bCenter));
  const dx = Math.max(Math.abs(rel[0]) - bHalf[0], 0);
  const dy = Math.max(Math.abs(rel[1]) - bHalf[1], 0);
  const dz = Math.max(Math.abs(rel[2]) - bHalf[2], 0);
  return Math.hypot(dx, dy, dz) < sRadius - EPS;
}

function cylinderSphereOverlaps(cCenter: Vec, cAxis: Vec, cR: number, cH: number, sCenter: Vec, sR: number): boolean {
  const d = sub(sCenter, cCenter);
  const axial = Math.abs(dot(d, cAxis));
  const radialVec = sub(d, scale(cAxis, dot(d, cAxis)));
  const radial = Math.max(len(radialVec) - cR, 0);
  const vert = Math.max(axial - cH, 0);
  return Math.hypot(radial, vert) < sR - EPS;
}

function parallelCylindersOverlap(
  aCenter: Vec, aAxis: Vec, aR: number, aH: number,
  bCenter: Vec, bR: number, bH: number,
): boolean {
  const d = sub(bCenter, aCenter);
  const axial = Math.abs(dot(d, aAxis));
  if (axial >= aH + bH - EPS) return false;
  const radial = len(sub(d, scale(aAxis, dot(d, aAxis))));
  return radial < aR + bR - EPS;
}

function cylinderInsideHole(cyl: CylinderInfo, hole: CylinderInfo): boolean {
  // Check if the cylinder axis is parallel and radially contained inside the hole bore.
  const align = Math.abs(dot(cyl.axis, hole.axis));
  if (align < 1 - 1e-6) return false;
  const d = sub(cyl.center, hole.center);
  const perp = len(sub(d, scale(hole.axis, dot(d, hole.axis))));
  if (perp + cyl.radius <= hole.radius + EPS) {
    // Also verify axial span of cylinder overlaps the hole depth (for through-holes or contained pins).
    const axial = Math.abs(dot(d, hole.axis));
    if (axial + cyl.halfHeight <= hole.halfHeight + EPS) return true;
  }
  return false;
}

function cylinderCoversHoleCrossSection(cyl: CylinderInfo, hole: CylinderInfo): boolean {
  const align = Math.abs(dot(cyl.axis, hole.axis));
  if (align < 1 - 1e-6) return false;
  const d = sub(cyl.center, hole.center);
  const perp = len(sub(d, scale(hole.axis, dot(d, hole.axis))));
  return perp + cyl.radius <= hole.radius + EPS;
}

/**
 * Returns:
 * - true: definitely overlapping with positive volume
 * - false: definitely disjoint or merely tangent (zero overlap volume)
 * - null: non-trivial compound/skew curved pair requiring Tier-1 CSG or Tier-2 OCCT narrow-phase
 */
function exactAnalyticOverlap(a: Body, b: Body): boolean | null {
  if (
    a.max[0] <= b.min[0] + EPS || b.max[0] <= a.min[0] + EPS ||
    a.max[1] <= b.min[1] + EPS || b.max[1] <= a.min[1] + EPS ||
    a.max[2] <= b.min[2] + EPS || b.max[2] <= a.min[2] + EPS
  ) {
    return false;
  }

  // Compound solid with cylindrical holes vs cylinder (e.g. coaxial pin in bored plate)
  if (a.kind === "compound" && b.kind === "cylinder") {
    if (a.holes.length > 0 && a.baseSolid && !a.hasRefinement) {
      if (!exactAnalyticOverlap(a.baseSolid, b)) return false;
      for (const h of a.holes) {
        if (cylinderInsideHole(b, h)) return false;
        // Through-hole case: hole extends across full baseSolid thickness along hole axis
        if (cylinderCoversHoleCrossSection(b, h)) {
          if (a.baseSolid.kind === "box") {
            for (const k of axes) {
              if (Math.abs(dot(mat3Col(a.baseSolid.boxAxes, k), h.axis)) > 1 - 1e-6) {
                const baseAxial = Math.abs(dot(sub(h.center, a.baseSolid.center), h.axis));
                if (h.halfHeight >= a.baseSolid.half[k]! + baseAxial - EPS) return false;
              }
            }
          } else if (a.baseSolid.kind === "cylinder" && Math.abs(dot(a.baseSolid.axis, h.axis)) > 1 - 1e-6) {
            const baseAxial = Math.abs(dot(sub(h.center, a.baseSolid.center), h.axis));
            if (h.halfHeight >= a.baseSolid.halfHeight + baseAxial - EPS) return false;
          }
        }
        // Check definite coaxial oversize pin clash (r_pin > r_hole)
        if (Math.abs(dot(b.axis, h.axis)) > 1 - 1e-6) {
          const d = sub(b.center, h.center);
          const perp = len(sub(d, scale(h.axis, dot(d, h.axis))));
          const axial = Math.abs(dot(d, h.axis));
          if (axial < b.halfHeight + h.halfHeight - EPS && perp + b.radius > h.radius + 1e-6) {
            return null; // Let Tier-2 OCCT / Tier-1 CSG compute exact penetration volume!
          }
        }
      }
    }
    return null;
  }
  if (b.kind === "compound" && a.kind === "cylinder") {
    return exactAnalyticOverlap(b, a);
  }
  if (a.kind === "compound" || b.kind === "compound") {
    return null;
  }

  if (a.kind === "box" && b.kind === "box") {
    return obbObbOverlaps(a.center, a.boxAxes, a.half, b.center, b.boxAxes, b.half);
  }
  if (a.kind === "sphere" && b.kind === "sphere") {
    return len(sub(a.center, b.center)) < a.radius + b.radius - EPS;
  }
  if (a.kind === "box" && b.kind === "sphere") {
    return obbSphereOverlaps(a.center, a.boxAxes, a.half, b.center, b.radius);
  }
  if (a.kind === "sphere" && b.kind === "box") {
    return obbSphereOverlaps(b.center, b.boxAxes, b.half, a.center, a.radius);
  }
  if (a.kind === "cylinder" && b.kind === "sphere") {
    return cylinderSphereOverlaps(a.center, a.axis, a.radius, a.halfHeight, b.center, b.radius);
  }
  if (a.kind === "sphere" && b.kind === "cylinder") {
    return cylinderSphereOverlaps(b.center, b.axis, b.radius, b.halfHeight, a.center, a.radius);
  }
  if (a.kind === "cylinder" && b.kind === "cylinder") {
    if (Math.abs(dot(a.axis, b.axis)) > 1 - 1e-9) {
      return parallelCylindersOverlap(a.center, a.axis, a.radius, a.halfHeight, b.center, b.radius, b.halfHeight);
    }
    return null; // Skew cylinders -> defer to narrow-phase CSG/OCCT
  }
  // Box vs Cylinder
  const box = a.kind === "box" ? a : b;
  const cyl = a.kind === "cylinder" ? a : b;
  if (box.kind === "box" && cyl.kind === "cylinder") {
    const localAxis = mat3Vec(mat3Transpose(box.boxAxes), cyl.axis);
    for (const k of axes) {
      if (Math.abs(localAxis[k]!) > 1 - 1e-9) {
        const rel = mat3Vec(mat3Transpose(box.boxAxes), sub(cyl.center, box.center));
        if (Math.abs(rel[k]!) >= box.half[k]! + cyl.halfHeight - EPS) return false;
        const i1 = ((k + 1) % 3) as 0 | 1 | 2;
        const i2 = ((k + 2) % 3) as 0 | 1 | 2;
        const dx = Math.max(Math.abs(rel[i1]!) - box.half[i1]!, 0);
        const dy = Math.max(Math.abs(rel[i2]!) - box.half[i2]!, 0);
        return Math.hypot(dx, dy) < cyl.radius - EPS;
      }
    }
    return null; // Tilted cylinder vs box -> narrow-phase CSG/OCCT
  }
  return null;
}

// Lightweight narrow-phase triangle intersection test used only when neither OCCT nor Tier-1 CSG is provided.
function triHitsTri(a: [Vec, Vec, Vec], b: [Vec, Vec, Vec]): boolean {
  const segHitsTri = (p: Vec, q: Vec, tri: [Vec, Vec, Vec]): boolean => {
    const e1 = sub(tri[1], tri[0]), e2 = sub(tri[2], tri[0]);
    const dir = sub(q, p);
    const h = cross(dir, e2);
    const det = dot(e1, h);
    if (Math.abs(det) < 1e-12) return false;
    const inv = 1 / det;
    const s = sub(p, tri[0]);
    const u = inv * dot(s, h);
    if (u <= 1e-6 || u >= 1 - 1e-6) return false;
    const r = cross(s, e1);
    const v = inv * dot(dir, r);
    if (v <= 1e-6 || u + v >= 1 - 1e-6) return false;
    const t = inv * dot(e2, r);
    return t > 1e-6 && t < 1 - 1e-6;
  };
  for (let i = 0; i < 3; i++) {
    if (segHitsTri(a[i]!, a[(i + 1) % 3]!, b)) return true;
    if (segHitsTri(b[i]!, b[(i + 1) % 3]!, a)) return true;
  }
  return false;
}

function pointInMesh(mesh: CadMesh3D, pt: Vec): boolean {
  const dir: Vec = [1, Math.SQRT2, Math.sqrt(3)];
  let inside = false;
  for (let i = 0; i < mesh.indices.length; i += 3) {
    const ia = mesh.indices[i]! * 3, ib = mesh.indices[i + 1]! * 3, ic = mesh.indices[i + 2]! * 3;
    const a: Vec = [mesh.vertices[ia]!, mesh.vertices[ia + 1]!, mesh.vertices[ia + 2]!];
    const b: Vec = [mesh.vertices[ib]!, mesh.vertices[ib + 1]!, mesh.vertices[ib + 2]!];
    const c: Vec = [mesh.vertices[ic]!, mesh.vertices[ic + 1]!, mesh.vertices[ic + 2]!];
    const e1 = sub(b, a), e2 = sub(c, a);
    const p = cross(dir, e2);
    const det = dot(e1, p);
    if (Math.abs(det) < 1e-12) continue;
    const inv = 1 / det;
    const tvec = sub(pt, a);
    const u = dot(tvec, p) * inv;
    if (u < 0 || u > 1) continue;
    const q = cross(tvec, e1);
    const v = dot(dir, q) * inv;
    if (v < 0 || u + v > 1) continue;
    const t = dot(e2, q) * inv;
    if (t > 1e-7) inside = !inside;
  }
  return inside;
}

function meshesStrictlyOverlap(a: CadMesh3D, b: CadMesh3D): boolean {
  const triCountA = a.indices.length / 3;
  const triCountB = b.indices.length / 3;
  // Cap brute-force sync fallback for huge meshes; prefer assembleExact / interferenceVolume.
  if (triCountA * triCountB <= 250000) {
    for (let i = 0; i < a.indices.length; i += 3) {
      const ia = a.indices[i]! * 3, ib = a.indices[i + 1]! * 3, ic = a.indices[i + 2]! * 3;
      const ta: [Vec, Vec, Vec] = [
        [a.vertices[ia]!, a.vertices[ia + 1]!, a.vertices[ia + 2]!],
        [a.vertices[ib]!, a.vertices[ib + 1]!, a.vertices[ib + 2]!],
        [a.vertices[ic]!, a.vertices[ic + 1]!, a.vertices[ic + 2]!],
      ];
      for (let j = 0; j < b.indices.length; j += 3) {
        const ja = b.indices[j]! * 3, jb = b.indices[j + 1]! * 3, jc = b.indices[j + 2]! * 3;
        const tb: [Vec, Vec, Vec] = [
          [b.vertices[ja]!, b.vertices[ja + 1]!, b.vertices[ja + 2]!],
          [b.vertices[jb]!, b.vertices[jb + 1]!, b.vertices[jb + 2]!],
          [b.vertices[jc]!, b.vertices[jc + 1]!, b.vertices[jc + 2]!],
        ];
        if (triHitsTri(ta, tb)) return true;
      }
    }
  }
  // Check complete containment (one mesh strictly inside the other without crossing surfaces).
  if (a.vertices.length >= 3 && pointInMesh(b, [a.vertices[0]!, a.vertices[1]!, a.vertices[2]!])) return true;
  if (b.vertices.length >= 3 && pointInMesh(a, [b.vertices[0]!, b.vertices[1]!, b.vertices[2]!])) return true;
  return false;
}

function collisions(
  entries: { body: Body; path: string; mesh: CadMesh3D; occIdx: number }[],
  options?: AssembleOptions,
) {
  const active: typeof entries = [];
  const sorted = [...entries].sort((a, b) => a.body.min[0] - b.body.min[0]);
  for (const next of sorted) {
    const b = next.body;
    for (let i = active.length - 1; i >= 0; i--) {
      const other = active[i]!;
      const a = other.body;
      if (a.max[0] <= b.min[0] + EPS) {
        active[i] = active[active.length - 1]!;
        active.pop();
        continue;
      }
      if (
        a.min[1] >= b.max[1] - EPS || a.max[1] <= b.min[1] + EPS ||
        a.min[2] >= b.max[2] - EPS || a.max[2] <= b.min[2] + EPS
      ) {
        continue;
      }
      if (options?.broadPhasePairsOut) {
        options.broadPhasePairsOut.push([other.occIdx, next.occIdx]);
      }
      const analytic = exactAnalyticOverlap(a, b);
      if (analytic === false) continue;
      if (analytic === true) {
        if (options?.deferCompoundClash) continue;
        throw Error("ASSEMBLY_OVERLAPPING_BOUNDS:" + other.path + ":" + next.path);
      }
      // Non-trivial compound / curved / skew pair: NEVER assume true blindly!
      if (options?.deferCompoundClash) continue;
      if (options?.interferenceVolume) {
        const vol = options.interferenceVolume(other.mesh, next.mesh, other.path, next.path);
        if (vol > CLASH_VOLUME_THRESHOLD) {
          throw Error("ASSEMBLY_OVERLAPPING_BOUNDS:" + other.path + ":" + next.path + ":" + vol.toFixed(6));
        }
        continue;
      }
      if (meshesStrictlyOverlap(other.mesh, next.mesh)) {
        throw Error("ASSEMBLY_OVERLAPPING_BOUNDS:" + other.path + ":" + next.path);
      }
    }
    active.push(next);
  }
}

// ---------- Mate Solving (Full SE(3) + Planar / Point / Coaxial / Tangent / Spherical) ----------

function faceNormalFromString(face: string): { axis: 0 | 1 | 2; sign: 1 | -1; vec: Vec } {
  if (!/^([xyz])[+-]$/.test(face)) throw Error("ASSEMBLY_MATE_FACE");
  const axis = "xyz".indexOf(face[0]!) as 0 | 1 | 2;
  const sign = face[1] === "+" ? 1 : -1;
  const vec: Vec = [0, 0, 0];
  vec[axis] = sign;
  return { axis, sign, vec };
}

function extractAxisFeature(
  b: Body,
  holeId?: string,
): { center: Vec; axis: Vec; radius: number; halfHeight: number } | null {
  if (b.kind === "cylinder") {
    return { center: b.center, axis: b.axis, radius: b.radius, halfHeight: b.halfHeight };
  }
  if (b.holes.length > 0) {
    const h = holeId ? b.holes.find((x) => x.id === holeId) : b.holes[0];
    if (h) return { center: h.center, axis: h.axis, radius: h.radius, halfHeight: h.halfHeight };
  }
  if (b.kind === "compound" && b.baseSolid?.kind === "cylinder") {
    return {
      center: b.baseSolid.center,
      axis: b.baseSolid.axis,
      radius: b.baseSolid.radius,
      halfHeight: b.baseSolid.halfHeight,
    };
  }
  return null;
}

function extractRadiusFeature(b: Body): { kind: "cylinder" | "sphere"; center: Vec; axis?: Vec; radius: number } | null {
  if (b.kind === "sphere") return { kind: "sphere", center: b.center, radius: b.radius };
  if (b.kind === "cylinder") return { kind: "cylinder", center: b.center, axis: b.axis, radius: b.radius };
  if (b.kind === "compound" && b.baseSolid) {
    if (b.baseSolid.kind === "sphere") return { kind: "sphere", center: b.baseSolid.center, radius: b.baseSolid.radius };
    if (b.baseSolid.kind === "cylinder") {
      return { kind: "cylinder", center: b.baseSolid.center, axis: b.baseSolid.axis, radius: b.baseSolid.radius };
    }
  }
  return null;
}

function boxFacePointAndNormal(b: Body, dir: Vec): { point: Vec; normal: Vec } | null {
  if (b.kind !== "box") return null;
  // Find box face whose outward normal best matches dir
  let bestDot = -Infinity;
  let bestNormal: Vec = [0, 0, 1];
  let bestHalf = 0;
  for (const k of axes) {
    const col = mat3Col(b.boxAxes, k);
    for (const sign of [1, -1] as const) {
      const n = scale(col, sign);
      const d = dot(n, dir);
      if (d > bestDot) {
        bestDot = d;
        bestNormal = n;
        bestHalf = b.half[k]!;
      }
    }
  }
  return { point: add(b.center, scale(bestNormal, bestHalf)), normal: bestNormal };
}

function isPlanarAlongWorldAxis(b: Body, axisIdx: 0 | 1 | 2): boolean {
  const worldDir: Vec = [0, 0, 0];
  worldDir[axisIdx] = 1;
  const check = (x: Body): boolean => {
    if (x.kind === "box") {
      return axes.some((k) => Math.abs(dot(mat3Col(x.boxAxes, k), worldDir)) > 1 - 1e-6);
    }
    if (x.kind === "cylinder") {
      return Math.abs(dot(x.axis, worldDir)) > 1 - 1e-6;
    }
    if (x.kind === "compound" && x.baseSolid) return check(x.baseSolid);
    return false;
  };
  return check(b);
}

function resolveFrame(list: Placement[], get: (ref: string) => Built): Pose[] {
  const items = new Map<string, Placement>();
  const poses = new Map<string, Pose>();
  const pending = new Set<string>();
  for (const item of list) {
    only(item, ["id", "ref", "at", "rz", "rot", "axisAngle", "mate"]);
    if (
      !validId(item.id) ||
      !validId(item.ref) ||
      items.has(item.id) ||
      (item.at === undefined) === (item.mate === undefined) ||
      (item.at !== undefined && !isVec(item.at))
    ) {
      throw Error("ASSEMBLY_PLACEMENT");
    }
    // Validate rotation fields up-front even if mated.
    localRotationOf(item);
    items.set(item.id, item);
  }

  function solve(item: Placement): Pose {
    const cached = poses.get(item.id);
    if (cached) return cached;
    if (pending.has(item.id) || pending.size >= 64) throw Error("ASSEMBLY_MATE_CYCLIC_OR_DEEP");
    pending.add(item.id);
    const localR = localRotationOf(item);
    let R = localR;
    let at = item.at;

    if (item.mate !== undefined) {
      const m = item.mate;
      only(m, ["to", "kind", "target", "anchor", "face", "gap", "offset", "axis", "targetAxis", "normal", "targetNormal", "direction", "side", "holeId"]);
      const base = items.get(m.to);
      if (!base) throw Error("ASSEMBLY_MATE_TARGET");
      const parent = solve(base);
      const parentR = poseMatrix3x3(parent);
      R = mat3Mul(parentR, localR);

      const gap = m.gap ?? 0;
      if (m.gap !== undefined && (!Number.isFinite(m.gap) || m.gap < 0)) throw Error("ASSEMBLY_MATE_FACE");
      const offset = m.offset ?? 0;
      if (m.offset !== undefined && !Number.isFinite(m.offset)) throw Error("ASSEMBLY_PLACEMENT");

      const effectiveKind: MateKind =
        m.kind ?? (m.face !== undefined ? "face" : "point");

      if (effectiveKind === "face" || effectiveKind === "planar") {
        if (m.normal !== undefined || m.targetNormal !== undefined) {
          if (!isVec(m.normal) || !isVec(m.targetNormal) || !isVec(m.anchor) || !isVec(m.target)) {
            throw Error("ASSEMBLY_MATE_FACE");
          }
          const tNorm = normalize(mat3Vec(parentR, m.targetNormal));
          const cNormRotated = normalize(mat3Vec(R, m.normal));
          const align = alignUnitVectors(cNormRotated, scale(tNorm, -1));
          R = mat3Mul(align, R);
          const tPt = transformPoint(parent, m.target);
          const cPt = mat3Vec(R, m.anchor);
          at = add(sub(tPt, cPt), scale(tNorm, gap));
        } else {
          if (m.anchor !== undefined || m.target !== undefined || typeof m.face !== "string") {
            throw Error("ASSEMBLY_MATE_FACE");
          }
          const { axis } = faceNormalFromString(m.face);
          const a = body(get(base.ref), parent);
          const b = body(get(item.ref), makePose([0, 0, 0], R));
          if (!isPlanarAlongWorldAxis(a, axis) || !isPlanarAlongWorldAxis(b, axis)) {
            throw Error("ASSEMBLY_MATE_NONPLANAR");
          }
          at = axes.map((i) => a.center[i] - b.center[i]) as Vec;
          at[axis] = m.face[1] === "+" ? a.max[axis] - b.min[axis] + gap : a.min[axis] - b.max[axis] - gap;
        }
      } else if (effectiveKind === "point") {
        if (m.gap !== undefined || !isVec(m.anchor) || !isVec(m.target)) throw Error("ASSEMBLY_MATE_POINT");
        const a = transformPoint(parent, m.target);
        const b = mat3Vec(R, m.anchor);
        at = sub(a, b);
      } else if (effectiveKind === "coaxial") {
        const aBody = body(get(base.ref), parent);
        const bZero = body(get(item.ref), makePose([0, 0, 0], R));
        const aCyl = m.targetAxis !== undefined
          ? { center: m.target ? transformPoint(parent, m.target) : aBody.center, axis: normalize(mat3Vec(parentR, m.targetAxis)) }
          : extractAxisFeature(aBody, m.holeId);
        const bCyl = m.axis !== undefined
          ? { center: m.anchor ? mat3Vec(R, m.anchor) : bZero.center, axis: normalize(mat3Vec(R, m.axis)) }
          : extractAxisFeature(bZero);
        if (!aCyl || !bCyl) throw Error("ASSEMBLY_MATE_COAXIAL_NO_AXIS");
        const tAxis = normalize(aCyl.axis);
        const cAxis = normalize(bCyl.axis);
        // Align child axis to parent axis (minimal rotation).
        const align = alignUnitVectors(cAxis, tAxis);
        R = mat3Mul(align, R);
        const cAnchor = m.anchor ? mat3Vec(R, m.anchor) : mat3Vec(align, bCyl.center);
        const tAnchor = m.target ? transformPoint(parent, m.target) : aCyl.center;
        const axialShift = m.offset !== undefined ? m.offset : gap;
        at = add(sub(tAnchor, cAnchor), scale(tAxis, axialShift));
      } else if (effectiveKind === "spherical") {
        const aBody = body(get(base.ref), parent);
        const bZero = body(get(item.ref), makePose([0, 0, 0], R));
        const tPt = m.target !== undefined
          ? transformPoint(parent, m.target)
          : aBody.kind === "sphere"
            ? aBody.center
            : null;
        const cPt = m.anchor !== undefined
          ? mat3Vec(R, m.anchor)
          : bZero.kind === "sphere"
            ? bZero.center
            : null;
        if (!tPt || !cPt) throw Error("ASSEMBLY_MATE_SPHERICAL_NO_CENTER");
        at = sub(tPt, cPt);
      } else if (effectiveKind === "tangent") {
        const side: 1 | -1 = m.side === -1 ? -1 : 1;
        const aBody = body(get(base.ref), parent);
        const bZero = body(get(item.ref), makePose([0, 0, 0], R));
        const dirHint: Vec = m.direction !== undefined
          ? normalize(m.direction)
          : typeof m.face === "string"
            ? faceNormalFromString(m.face).vec
            : m.targetNormal !== undefined
              ? normalize(mat3Vec(parentR, m.targetNormal))
              : [1, 0, 0];
        const aRad = extractRadiusFeature(aBody);
        const bRad = extractRadiusFeature(bZero);

        if (aRad && bRad) {
          if (aRad.kind === "sphere" && bRad.kind === "sphere") {
            const dist = side === -1 ? Math.abs(aRad.radius - bRad.radius) - gap : aRad.radius + bRad.radius + gap;
            at = sub(add(aRad.center, scale(dirHint, dist)), bRad.center);
          } else if (aRad.kind === "cylinder" && bRad.kind === "cylinder") {
            const align = alignUnitVectors(bRad.axis!, aRad.axis!);
            R = mat3Mul(align, R);
            const bCenterRot = mat3Vec(align, bRad.center);
            const u = normalize(aRad.axis!);
            const perpRaw = sub(dirHint, scale(u, dot(dirHint, u)));
            if (m.direction !== undefined && len(perpRaw) <= 1e-9) {
              throw Error("ASSEMBLY_MATE_INVALID_DIRECTION");
            }
            const perpDir = len(perpRaw) > 1e-9 ? normalize(perpRaw) : normalize(cross(u, Math.abs(u[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]));
            const dist = side === -1 ? Math.abs(aRad.radius - bRad.radius) - gap : aRad.radius + bRad.radius + gap;
            at = add(sub(add(aRad.center, scale(perpDir, dist)), bCenterRot), scale(u, offset));
          } else {
            // sphere-cylinder or cylinder-sphere
            const cyl = aRad.kind === "cylinder" ? aRad : bRad;
            const sph = aRad.kind === "sphere" ? aRad : bRad;
            const u = normalize(cyl.axis!);
            const perpRaw = sub(dirHint, scale(u, dot(dirHint, u)));
            if (m.direction !== undefined && len(perpRaw) <= 1e-9) {
              throw Error("ASSEMBLY_MATE_INVALID_DIRECTION");
            }
            const perpDir = len(perpRaw) > 1e-9 ? normalize(perpRaw) : normalize(cross(u, Math.abs(u[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]));
            const dist = side === -1 ? Math.abs(cyl.radius - sph.radius) - gap : cyl.radius + sph.radius + gap;
            if (aRad.kind === "cylinder") {
              at = add(sub(add(cyl.center, scale(perpDir, dist)), sph.center), scale(u, offset));
            } else {
              at = add(sub(add(sph.center, scale(perpDir, dist)), cyl.center), scale(u, offset));
            }
          }
        } else if (bRad && (aBody.kind === "box" || m.targetNormal !== undefined)) {
          // curved child tangent to planar parent
          const planeInfo = m.targetNormal !== undefined
            ? { point: m.target ? transformPoint(parent, m.target) : aBody.center, normal: normalize(mat3Vec(parentR, m.targetNormal)) }
            : boxFacePointAndNormal(aBody, dirHint);
          if (!planeInfo) throw Error("ASSEMBLY_MATE_NONPLANAR");
          const n = planeInfo.normal;
          if (bRad.kind === "sphere") {
            at = sub(add(planeInfo.point, scale(n, bRad.radius + gap)), bRad.center);
          } else {
            // Ensure cylinder axis is perpendicular to plane normal (radial tangency)
            let cAxis = bRad.axis!;
            let cCenter = bRad.center;
            if (Math.abs(dot(cAxis, n)) > 1e-6) {
              const desiredRaw = sub(cAxis, scale(n, dot(cAxis, n)));
              const desired = len(desiredRaw) > 1e-9
                ? normalize(desiredRaw)
                : normalize(cross(n, Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]));
              const align = alignUnitVectors(cAxis, desired);
              R = mat3Mul(align, R);
              cCenter = mat3Vec(align, bRad.center);
            }
            at = sub(add(planeInfo.point, scale(n, bRad.radius + gap)), cCenter);
          }
        } else if (aRad && (bZero.kind === "box" || m.normal !== undefined)) {
          // planar child tangent to curved parent
          const n = m.targetNormal !== undefined
            ? normalize(mat3Vec(parentR, m.targetNormal))
            : dirHint;
          if (m.normal !== undefined) {
            const cNormRot = normalize(mat3Vec(R, m.normal));
            R = mat3Mul(alignUnitVectors(cNormRot, scale(n, -1)), R);
          }
          const bOriented = body(get(item.ref), makePose([0, 0, 0], R));
          const childPlane = bOriented.kind === "box"
            ? boxFacePointAndNormal(bOriented, scale(n, -1))
            : m.anchor
              ? { point: mat3Vec(R, m.anchor), normal: scale(n, -1) }
              : null;
          if (!childPlane) throw Error("ASSEMBLY_MATE_NONPLANAR");
          const tangentPt = add(aRad.center, scale(n, aRad.radius + gap));
          at = sub(tangentPt, childPlane.point);
        } else {
          throw Error("ASSEMBLY_MATE_UNSUPPORTED");
        }
      } else {
        throw Error("ASSEMBLY_MATE_UNSUPPORTED");
      }
    }

    if (!isVec(at)) throw Error("ASSEMBLY_PLACEMENT");
    const pose = makePose(at, R);
    pending.delete(item.id);
    poses.set(item.id, pose);
    return pose;
  }

  return list.map(solve);
}

function composePose(parent: Pose, local: Pose): Pose {
  const Rp = poseMatrix3x3(parent);
  const Rl = poseMatrix3x3(local);
  const R = mat3Mul(Rp, Rl);
  const at = add(parent.at, mat3Vec(Rp, local.at));
  return makePose(at, R);
}

export function assemble(input: unknown, build: Build, options?: AssembleOptions) {
  only(input, ["definitions", "instances"]);
  const tree = input as Tree;
  if (!Array.isArray(tree.definitions) || !tree.definitions.length || tree.definitions.length > 128) {
    throw Error("ASSEMBLY_DEFINITIONS");
  }
  const defs = new Map<string, Definition>();
  for (const def of tree.definitions) {
    only(def, ["id", "features", "instances"]);
    if (!validId(def.id) || defs.has(def.id) || (def.features === undefined) === (def.instances === undefined)) {
      throw Error("ASSEMBLY_DEFINITION");
    }
    defs.set(def.id, def);
  }
  const sources = new Map<string, Built>();
  const bodies: { body: Body; path: string; mesh: CadMesh3D; occIdx: number }[] = [];
  function get(ref: string): Built {
    const cached = sources.get(ref);
    if (cached) return cached;
    const features = defs.get(ref)?.features;
    if (!Array.isArray(features) || !features.length) throw Error("ASSEMBLY_FEATURES");
    const built = build({ features });
    sources.set(ref, { ...built, features: built.features ?? features });
    return sources.get(ref)!;
  }
  const instances: Occurrence[] = [];
  const active = new Set<string>();
  const used = new Set<string>();
  const placements = new Map<string, Pose[]>();
  let triangles = 0;
  let visits = 0;
  function visit(list: Placement[], parent: Pose, prefix: string) {
    if (!Array.isArray(list) || !list.length || active.size > 16) throw Error("ASSEMBLY_DEPTH_OR_EMPTY");
    if (list.length > 4096 - visits) throw Error("ASSEMBLY_INSTANCE_LIMIT");
    const locals = resolveFrame(list, get);
    for (const [index, item] of list.entries()) {
      if (++visits > 4096 || instances.length >= 1024) throw Error("ASSEMBLY_INSTANCE_LIMIT");
      const local = locals[index]!;
      const def = defs.get(item.ref);
      if (!def || active.has(def.id)) throw Error("ASSEMBLY_UNKNOWN_OR_CYCLIC_REFERENCE");
      used.add(def.id);
      const pose = composePose(parent, local);
      const path = prefix + item.id;
      if (def.instances !== undefined) {
        active.add(def.id);
        visit(def.instances, pose, path + "/");
        active.delete(def.id);
        continue;
      }
      const built = get(def.id);
      const source = built.mesh;
      triangles += source.indices.length / 3;
      if (triangles > 50000) throw Error("ASSEMBLY_TRIANGLE_LIMIT");
      const mesh = place(source, pose);
      const occIdx = instances.length;
      bodies.push({ body: body(built, pose), path, mesh, occIdx });
      const poses = placements.get(def.id) ?? [];
      poses.push(pose);
      placements.set(def.id, poses);
      instances.push({ path, ref: def.id, mesh, pose });
    }
  }
  visit(tree.instances, { at: [0, 0, 0], rz: 0 }, "");
  collisions(bodies, options);
  if (used.size !== defs.size) throw Error("ASSEMBLY_UNUSED_DEFINITION");
  const vertices: number[] = [];
  const indices: number[] = [];
  const min: Vec = [Infinity, Infinity, Infinity];
  const max: Vec = [-Infinity, -Infinity, -Infinity];
  const centroid: Vec = [0, 0, 0];
  let volumeMm3 = 0;
  let surfaceAreaMm2 = 0;
  for (const { mesh } of instances) {
    const offset = vertices.length / 3;
    for (const v of mesh.vertices) vertices.push(v);
    for (const i of mesh.indices) indices.push(i + offset);
    volumeMm3 += mesh.volumeMm3;
    surfaceAreaMm2 += mesh.surfaceAreaMm2;
    for (const i of axes) {
      min[i] = Math.min(min[i], mesh.bbox.min[i]);
      max[i] = Math.max(max[i], mesh.bbox.max[i]);
      centroid[i] += mesh.centroid[i] * mesh.volumeMm3;
    }
  }
  for (const i of axes) centroid[i] /= volumeMm3;
  const preview: CadMesh3D = {
    tier: "tier1-mit",
    vertices,
    indices,
    volumeMm3,
    surfaceAreaMm2,
    centroid,
    bbox: { min, max },
    isWatertight: true,
  };
  const bom = Array.from(placements, ([ref, poses]) => ({
    ref,
    mesh: sources.get(ref)!.mesh,
    quantity: poses.length,
    placements: poses,
  }));
  return { instances, bom, preview };
}
