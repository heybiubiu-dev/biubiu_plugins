import {exactRecipe} from "./exact-recipe.js";
import {assemble, toPartPose, type Pose} from "./assembly.js";
import {
  validDrawingSectionPlane, type CadDocumentAst, assertConstraintValues, assertFeatureFlags, isValidViewIdent, resolveNumericParam,
  sortFeatureTimeline, isValidDslIdent, validFeatureIdentifiers, sameJsonValue,
} from "@heybiubiu/cad-dsl";
import type {
  CadEntity2D,
  CadImportDiagnostic,
  CadMesh3D,
  CadStandard,
  CadViewKind,
} from "./types.js";
import { entityLayer, type CadViewSpec, sheetDimensions, type CadOrientation, type CadSheetSize } from "./types.js";
import { tCad } from "./i18n.js";
import { utf8Decode, utf8Encode } from "./utf8.js";
import { dimensionMeasurement } from "./transform-2d.js";

/**
 * Exact C-ABI v1 linear-memory contract exposed by `crates/cad-wasm` (`cad_core_wasm.wasm`).
 */
export interface CadWasmExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  cad_abi_version?: () => number;
  cad_alloc?: (len: number) => number;
  cad_dealloc?: (ptr: number, len: number) => void;
  cad_result_ptr?: () => number;
  cad_result_len?: () => number;
  cad_result_clear?: () => void;
  cad_invoke_json?: (opPtr: number, opLen: number, reqPtr: number, reqLen: number) => number;
  cad_move_line_bin?: (ptr: number,len: number,high: number,low: number,dx: number,dy: number) => number;
  cad_import_dwg_bin?: (dwgPtr: number, dwgLen: number) => number;
  cad_export_dwg_bin?: (reqPtr: number, reqLen: number, verCode: number) => number;
  cad_export_stl_bin?: (reqPtr: number, reqLen: number, ascii: number) => number;
  cad_export_3mf_bin?: (reqPtr: number, reqLen: number) => number;
  cad_export_obj_bin?: (reqPtr: number, reqLen: number) => number;
  cad_mesh_pack_bin?: (reqPtr: number, reqLen: number) => number;
}

export interface RustSolidMesh {
  positions: Array<[number, number, number]>;
  normals: Array<[number, number, number]>;
  indices: Array<[number, number, number]>;
}

export interface RustSolidMetrics {
  volumeMm3: number;
  areaMm2: number;
  centroid: [number, number, number];
  bboxMin: [number, number, number];
  bboxMax: [number, number, number];
  isWatertight: boolean;
  openEdgeCount?: number;
  nonManifoldEdgeCount?: number;
  vertexCount?: number;
  triangleCount?: number;
}

export interface RustSolidBuildResult {
  mesh: RustSolidMesh;
  metrics: RustSolidMetrics;
  sectionLoops2d?: Array<Array<[number, number]>>;
}

export interface RustProjectedView {
  view: CadViewKind;
  visible: Array<{ start: [number, number]; end: [number, number] }>;
  hidden: Array<{ start: [number, number]; end: [number, number] }>;
  centerlines: Array<{ start: [number, number]; end: [number, number] }>;
  sectionHatch: Array<{ start: [number, number]; end: [number, number] }>;
  bboxMin: [number, number];
  bboxMax: [number, number];
}

export interface RustCadDrawing {
  version?: string;
  units?: string;
  layers?: Array<Record<string, unknown>>;
  blocks?: Array<Record<string, unknown>>;
  entities: Array<Record<string, unknown>>;
  diagnostics?: Array<{
    severity: string;
    code: string;
    i18nKey?: string;
    handle?: string;
    entityType?: string;
    layer?: string;
    message: string;
  }>;
}

let cachedInstance: WebAssembly.Instance | null = null;
let cachedModule: WebAssembly.Module | null = null;
let loadError: string | null = null;

export function setCadWasmModule(mod: WebAssembly.Module | null): void {
  cachedModule = mod;
  cachedInstance = null;
  loadError = null;
}

export function setCadWasmInstance(instance: WebAssembly.Instance | null): void {
  cachedInstance = instance;
  loadError = null;
}

export function getCadWasmLoadError(): string | null {
  return loadError;
}

export function ensureCadWasmInstance(): WebAssembly.Instance | null {
  if (cachedInstance) return cachedInstance;
  if (!cachedModule) return null;
  try {
    cachedInstance = new WebAssembly.Instance(cachedModule, {});
    loadError = null;
    return cachedInstance;
  } catch (err) {
    loadError = err instanceof Error ? err.message : String(err);
    return null;
  }
}

export function registerBundledWasmExport(rawMod: unknown): boolean {
  if (!rawMod) return false;
  const candidate =
    typeof rawMod === "object" && rawMod !== null && "wasmModule" in rawMod
      ? (rawMod as { wasmModule?: unknown }).wasmModule
      : rawMod;
  if (candidate && typeof WebAssembly !== "undefined" && candidate instanceof WebAssembly.Module) {
    setCadWasmModule(candidate);
    return true;
  }
  if (candidate && typeof candidate === "object" && candidate.constructor?.name === "Module") {
    setCadWasmModule(candidate as WebAssembly.Module);
    return true;
  }
  return false;
}

export function hasCadWasm(): boolean {
  return ensureCadWasmInstance() !== null;
}

function getExports(): CadWasmExports {
  const inst = ensureCadWasmInstance();
  if (!inst) {
    throw new Error(loadError ? `${tCad("wasm.unavailable")} (${loadError})` : tCad("wasm.unavailable"));
  }
  return inst.exports as CadWasmExports;
}

function allocate(alloc: (len: number) => number, len: number): number {
  if (!len) return 0;
  const ptr = len <= 0x7fffffff ? alloc(len) >>> 0 : 0;
  if (!ptr) throw new Error(tCad("wasm.unavailable"));
  return ptr;
}

function readResultBuffer(exports: CadWasmExports): Uint8Array {
  const ptr = typeof exports.cad_result_ptr === "function" ? exports.cad_result_ptr() >>> 0 : 0;
  const len = typeof exports.cad_result_len === "function" ? exports.cad_result_len() >>> 0 : 0;
  if (len === 0) return new Uint8Array(0);
  const view = new Uint8Array(exports.memory.buffer);
  if (ptr <= 0 || ptr + len > view.byteLength) {
    throw new Error(`Invalid WASM result buffer slice (ptr=${ptr}, len=${len}, mem=${view.byteLength})`);
  }
  return view.slice(ptr, ptr + len);
}

function throwFromResultError(exports: CadWasmExports, label: string, rc: number): never {
  const raw = readResultBuffer(exports);
  if (raw.byteLength > 0) {
    const txt = utf8Decode(raw);
    try {
      const parsed = JSON.parse(txt) as { error?: string; code?: string };
      if (parsed.error) throw new Error(`[${parsed.code ?? "wasm_error"}] ${parsed.error}`);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("[")) throw err;
    }
    throw new Error(`${label} failed (rc=${rc}): ${txt.slice(0, 256)}`);
  }
  throw new Error(`${label} failed (rc=${rc})`);
}

/**
 * Invoke a JSON operation in `cad_core_wasm.wasm` using ABI v1 (`cad_invoke_json` + `cad_result_ptr/len`).
 */
export function invokeCadWasmJson<T = Record<string, unknown>>(
  op: string,
  payload: unknown,
): T {
  const exports = getExports();
  if (
    typeof exports.cad_alloc !== "function" ||
    typeof exports.cad_dealloc !== "function" ||
    typeof exports.cad_invoke_json !== "function"
  ) {
    throw new Error("cad_core_wasm.wasm missing ABI v1 exports (cad_alloc, cad_dealloc, cad_invoke_json)");
  }
  if (op === "solver.solve") {
    const constraints = (payload as { constraints?: unknown })?.constraints;
    if (Array.isArray(constraints)) constraints.forEach(assertConstraintValues);
  }
  const opBytes = utf8Encode(op);
  const reqBytes = utf8Encode(JSON.stringify(payload ?? {}));
  const opPtr = allocate(exports.cad_alloc, opBytes.byteLength);
  let reqPtr = 0;
  try {
    reqPtr = allocate(exports.cad_alloc, reqBytes.byteLength);
    const mem = new Uint8Array(exports.memory.buffer);
    mem.set(opBytes, opPtr);
    if (reqBytes.byteLength > 0) {
      new Uint8Array(exports.memory.buffer).set(reqBytes, reqPtr);
    }
    const rc = exports.cad_invoke_json(opPtr, opBytes.byteLength, reqPtr, reqBytes.byteLength);
    if (rc < 0) {
      throwFromResultError(exports, `WASM op "${op}"`, rc);
    }
    const raw = readResultBuffer(exports);
    const parsed = JSON.parse(utf8Decode(raw)) as { ok?: boolean; error?: string } & T;
    if (parsed && typeof parsed === "object" && parsed.ok === false) {
      throw new Error(parsed.error ?? `WASM op "${op}" returned ok:false`);
    }
    return parsed;
  } finally {
    exports.cad_dealloc(opPtr, opBytes.byteLength);
    if (reqPtr && reqBytes.byteLength > 0) exports.cad_dealloc(reqPtr, reqBytes.byteLength);
    if (typeof exports.cad_result_clear === "function") exports.cad_result_clear();
  }
}

export function importDwgViaWasm(dwgBytes: Uint8Array): RustCadDrawing {
  const exports = getExports();
  if (typeof exports.cad_alloc !== "function" || typeof exports.cad_dealloc !== "function" || typeof exports.cad_import_dwg_bin !== "function") {
    throw new Error("cad_core_wasm.wasm missing cad_import_dwg_bin export");
  }
  const ptr = allocate(exports.cad_alloc, dwgBytes.byteLength);
  try {
    new Uint8Array(exports.memory.buffer).set(dwgBytes, ptr);
    const rc = exports.cad_import_dwg_bin(ptr, dwgBytes.byteLength);
    if (rc < 0) throwFromResultError(exports, "cad_import_dwg_bin", rc);
    const parsed = JSON.parse(utf8Decode(readResultBuffer(exports))) as { ok: boolean; drawing: RustCadDrawing };
    return parsed.drawing;
  } finally {
    exports.cad_dealloc(ptr, dwgBytes.byteLength);
    if (typeof exports.cad_result_clear === "function") exports.cad_result_clear();
  }
}

export function moveDwgLine(bytes: Uint8Array, handle: string, dx: number, dy: number): Uint8Array {
  if (!/^[0-9a-fA-F]{1,16}$/.test(handle) || bytes.length > 1048576 || !bytes.length ||
      !Number.isFinite(dx) || !Number.isFinite(dy) || (!dx && !dy)) throw Error("DWG_EDIT_INPUT");
  const ex = getExports();
  if (!ex.cad_alloc || !ex.cad_dealloc || !ex.cad_move_line_bin) throw Error("DWG_EDIT_UNAVAILABLE");
  const id = handle.padStart(16,"0");
  const ptr = allocate(ex.cad_alloc, bytes.length);
  try {
    new Uint8Array(ex.memory.buffer).set(bytes, ptr);
    const rc = ex.cad_move_line_bin(ptr, bytes.length, parseInt(id.slice(0,8),16), parseInt(id.slice(8),16), dx, dy);
    if (rc < 0) throwFromResultError(ex,"cad_move_line_bin",rc);
    const result = readResultBuffer(ex);
    if (rc !== bytes.length || result.length !== bytes.length) throw Error("DWG_EDIT_SIZE");
    return result;
  } finally {
    ex.cad_dealloc(ptr, bytes.length);
    ex.cad_result_clear?.();
  }
}

export function exportDwgViaWasm(drawing: RustCadDrawing, verCode = 2018): Uint8Array {
  const exports = getExports();
  if (typeof exports.cad_alloc !== "function" || typeof exports.cad_dealloc !== "function" || typeof exports.cad_export_dwg_bin !== "function") {
    throw new Error("cad_core_wasm.wasm missing cad_export_dwg_bin export");
  }
  const reqBytes = utf8Encode(JSON.stringify(drawing));
  const ptr = allocate(exports.cad_alloc, reqBytes.byteLength);
  try {
    new Uint8Array(exports.memory.buffer).set(reqBytes, ptr);
    const rc = exports.cad_export_dwg_bin(ptr, reqBytes.byteLength, verCode);
    if (rc < 0) throwFromResultError(exports, "cad_export_dwg_bin", rc);
    return readResultBuffer(exports);
  } finally {
    exports.cad_dealloc(ptr, reqBytes.byteLength);
    if (typeof exports.cad_result_clear === "function") exports.cad_result_clear();
  }
}

export function exportStlViaWasm(payload: { parts?: RustSolidMesh[]; mesh?: RustSolidMesh; feature?: Record<string, unknown>; name?: string }, ascii = false): Uint8Array {
  const exports = getExports();
  if (typeof exports.cad_alloc !== "function" || typeof exports.cad_dealloc !== "function" || typeof exports.cad_export_stl_bin !== "function") {
    throw new Error("cad_core_wasm.wasm missing cad_export_stl_bin export");
  }
  const reqBytes = utf8Encode(JSON.stringify(payload));
  const ptr = allocate(exports.cad_alloc, reqBytes.byteLength);
  try {
    new Uint8Array(exports.memory.buffer).set(reqBytes, ptr);
    const rc = exports.cad_export_stl_bin(ptr, reqBytes.byteLength, ascii ? 1 : 0);
    if (rc < 0) throwFromResultError(exports, "cad_export_stl_bin", rc);
    return readResultBuffer(exports);
  } finally {
    exports.cad_dealloc(ptr, reqBytes.byteLength);
    if (typeof exports.cad_result_clear === "function") exports.cad_result_clear();
  }
}

export type DwgEditOp =
  | { kind: "translate"; handle: string; dx: number; dy: number; dz?: number }
  | { kind: "rotate"; handle: string; cx: number; cy: number; angleDeg: number }
  | { kind: "scale"; handle: string; cx: number; cy: number; factor: number; factorY?: number }
  | { kind: "set_radius"; handle: string; radius: number }
  | { kind: "set_endpoints"; handle: string; start: [number, number, number]; end: [number, number, number] }
  | {
      kind: "set_vertices";
      handle: string;
      vertices: Array<{ x: number; y: number; bulge?: number; startWidth?: number; endWidth?: number }>;
      closed?: boolean;
    }
  | { kind: "set_text"; handle: string; text: string }
  | { kind: "set_insert_pose"; handle: string; point?: [number, number, number]; scale?: [number, number, number]; rotationDeg?: number };

export interface DwgUndoDelta {
  beforeSha256: string;
  afterSha256: string;
  originalBytes: number;
  runs: Array<{ offset: number; afterLen: number; beforeBase64: string }>;
}

export interface DwgPatchReport {
  version: string;
  beforeBytes: number;
  afterBytes: number;
  beforeSha256: string;
  afterSha256: string;
  untouchedObjects: number;
  shiftedHandleCount: number;
  objectsSectionDeltaBytes: number;
  handlesSectionDeltaBytes: number;
  editedEntities: Array<{
    handle: string;
    entityType: string;
    space: string;
    layer: string;
    oldObjectOffset: number;
    newObjectOffset: number;
    oldObjectBytes: number;
    newObjectBytes: number;
    opsApplied: number;
  }>;
  warnings: string[];
}

export interface DwgPatchResult {
  ok: true;
  dwgBase64: string;
  report: DwgPatchReport;
  undoDelta: DwgUndoDelta;
}

export function patchDwgEntitiesViaWasm(
  dwgBase64: string,
  ops: ReadonlyArray<DwgEditOp>,
  units: "drawing" | "mm" = "drawing",
): DwgPatchResult {
  return invokeCadWasmJson<DwgPatchResult>("dwg.patch_entities", { dwgBase64, ops, units });
}

export function applyDwgUndoViaWasm(
  dwgBase64: string,
  undoDelta: DwgUndoDelta,
): { ok: true; dwgBase64: string; sha256: string } {
  return invokeCadWasmJson<{ ok: true; dwgBase64: string; sha256: string }>("dwg.apply_undo", {
    dwgBase64,
    undoDelta,
  });
}

export function interferenceVolumeViaWasm(
  a: { mesh: RustSolidMesh } | { feature: Record<string, unknown> },
  b: { mesh: RustSolidMesh } | { feature: Record<string, unknown> },
): { ok: true; overlaps: boolean; volumeMm3: number; isWatertight: boolean; triangleCount: number } {
  return invokeCadWasmJson("solid.interference_volume", { a, b });
}

export type RustPartPose =
  | { at: [number, number, number]; rz: number }
  | { at: [number, number, number]; linear: [[number, number, number], [number, number, number], [number, number, number]] };

export function poseToRustPartPose(pose: Pose): RustPartPose {
  return toPartPose(pose) as RustPartPose;
}

export function export3mfViaWasm(payload: { placements?: RustPartPose[][]; parts?: RustSolidMesh[]; mesh?: RustSolidMesh; feature?: Record<string, unknown>; name?: string }): Uint8Array {
  const exports = getExports();
  if (typeof exports.cad_alloc !== "function" || typeof exports.cad_dealloc !== "function" || typeof exports.cad_export_3mf_bin !== "function") {
    throw new Error("cad_core_wasm.wasm missing cad_export_3mf_bin export");
  }
  const reqBytes = utf8Encode(JSON.stringify(payload));
  const ptr = allocate(exports.cad_alloc, reqBytes.byteLength);
  try {
    new Uint8Array(exports.memory.buffer).set(reqBytes, ptr);
    const rc = exports.cad_export_3mf_bin(ptr, reqBytes.byteLength);
    if (rc < 0) throwFromResultError(exports, "cad_export_3mf_bin", rc);
    return readResultBuffer(exports);
  } finally {
    exports.cad_dealloc(ptr, reqBytes.byteLength);
    if (typeof exports.cad_result_clear === "function") exports.cad_result_clear();
  }
}

export function cadMeshToRustMesh(mesh: CadMesh3D): RustSolidMesh {
  if ("positions" in mesh) throw new Error("Use vertices instead of positions");
  function triples(values: number[], name: string): Array<[number, number, number]> {
    if (!Array.isArray(values) || values.length % 3 !== 0) {
      throw new Error(name + " length must be divisible by 3");
    }
    const out: Array<[number, number, number]> = [];
    for (let i = 0; i < values.length; i += 3) {
      const triple: [number, number, number] = [values[i]!, values[i + 1]!, values[i + 2]!];
      if (!triple.every(Number.isFinite)) throw new Error(name + " must be finite");
      if (name === "indices" && triple.some((v) => !Number.isInteger(v) || v < 0 || v >= mesh.vertices.length / 3)) {
        throw new Error("Mesh index out of range or not an integer");
      }
      out.push(triple);
    }
    return out;
  }
  const positions = triples(mesh.vertices, "vertices");
  const indices = triples(mesh.indices, "indices");
  if (!positions.length || !indices.length) throw new Error("mesh must contain at least one triangle");
  const normals = mesh.normals === undefined
    ? positions.map((): [number, number, number] => [0, 0, 1])
    : triples(mesh.normals, "normals");
  if (normals.length !== positions.length) throw new Error("Expected one normal per vertex");
  return { positions, normals, indices };
}

export function rustSolidToCadMesh(solid: RustSolidBuildResult): CadMesh3D {
  const vertices: number[] = [];
  for (const p of solid.mesh.positions) {
    vertices.push(p[0], p[1], p[2]);
  }
  const indices: number[] = [];
  for (const tri of solid.mesh.indices) {
    indices.push(tri[0], tri[1], tri[2]);
  }
  return {
    vertices,
    indices,
    volumeMm3: solid.metrics.volumeMm3,
    surfaceAreaMm2: solid.metrics.areaMm2,
    centroid: solid.metrics.centroid,
    bbox: {
      min: solid.metrics.bboxMin,
      max: solid.metrics.bboxMax,
    },
    isWatertight: solid.metrics.isWatertight,
    tier: "tier1-mit",
  };
}

const MIN_PRIMITIVE_DIM_MM = 1e-4;

function extrudePoint(p: unknown, variables: Readonly<Record<string, number>>): [number, number] {
  const coord = (v: unknown) => {
    if (typeof v !== "number" && typeof v !== "string") throw new Error("extrude requires numeric parameters");
    return resolveNumericParam(v, variables);
  };
  if (Array.isArray(p) && p.length === 2) return [coord(p[0]), coord(p[1])];
  if (p && typeof p === "object" && "x" in p && "y" in p) return [coord(p.x), coord(p.y)];
  throw new Error("Expected an extrude point [x, y] or {x, y}");
}

export function resolveExtrudeHoles(holes: unknown, variables: Readonly<Record<string, number>>) {
  if (!Array.isArray(holes)) throw new Error("Expected an array of extrude hole loops");
  return holes.map(loop => {
    if (!Array.isArray(loop) || loop.length < 3) throw new Error("extrude hole loop needs at least 3 vertices");
    return loop.map(p => extrudePoint(p, variables));
  });
}

/**
 * Normalize either native Rust `SolidFeature` (`{ op: "box" | "cylinder" | "extrude" | "union" | "subtract" | "intersect", ... }`)
 * or high-level plugin feature descriptors into a single Rust `SolidFeature` tree.
 */
export function normalizeSolidFeature(
  raw: Record<string, unknown> | ReadonlyArray<Record<string, unknown>>,
  variables: Readonly<Record<string, number>> = {},
  locale?: string,
): Record<string, unknown> {
  const feature = lowerOptionalSolidFeature(raw, variables, locale);
  if (!feature) throw new Error("At least one solid feature is required");
  return feature;
}

type Feature = Record<string, unknown>;

function isOperand(value: unknown): value is Feature {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const unaryFeatures = new Set(["translate", "rotate", "mirror", "linearpattern", "linear_pattern",
  "pattern_linear", "circularpattern", "circular_pattern", "pattern_circular"]);

export function isEffectivelySuppressedFeature(node: Feature): boolean {
  if (node.suppressed === true) return true;
  const kind = String(node.op ?? node.kind).toLowerCase();
  if (unaryFeatures.has(kind) && isOperand(node.target)) return isEffectivelySuppressedFeature(node.target);
  if (kind === "union" && isOperand(node.a) && isOperand(node.b)) {
    return isEffectivelySuppressedFeature(node.a) && isEffectivelySuppressedFeature(node.b);
  }
  if ((kind === "subtract" || kind === "intersect") && isOperand(node.a) && isEffectivelySuppressedFeature(node.a)) {
    throw new Error("Target solid operand is suppressed");
  }
  return false;
}

// A single definition can appear more than once in an externally supplied
// inline tree. Equal copies are harmless; different copies have no stable ID.
function indexDefinitions(features: readonly Feature[]): Map<string, Feature> {
  const definitions = new Map<string, Feature>();
  function visit(node: Feature): void {
    if (typeof node.id === "string") {
      const previous = definitions.get(node.id);
      if (previous && !sameJsonValue(previous, node)) {
        const reason = isEffectivelySuppressedFeature(previous) && isEffectivelySuppressedFeature(node)
          ? ": Target solid operand is suppressed" : "";
        throw new Error("Conflicting duplicate feature definition for " + node.id + reason);
      }
      definitions.set(node.id, node);
    }
    for (const child of [node.target, node.a, node.b]) if (isOperand(child)) visit(child);
  }
  features.forEach(visit);
  return definitions;
}

function hasTimelineEdges(f: Feature): boolean {
  return f.id !== undefined || f.dependsOn !== undefined ||
    f.targetFeatureId !== undefined || f.toolFeatureIds !== undefined;
}

export function validDependencies(features: readonly Feature[]): boolean {
  if (!features.every(validFeatureIdentifiers)) return false;
  return !features.some(hasTimelineEdges) || features.every(f => isValidDslIdent(f.id) &&
    (f.toolFeatureIds === undefined || (Array.isArray(f.toolFeatureIds) && f.toolFeatureIds.length > 0)));
}

// A live body owns one active root. In-place edits advance its solid without
// changing old view snapshots. Unary consumers instead fork the current solid:
// the source stays addressable, and dependencies follow its live descendants.
interface Body {
  solid: Feature;
  owner: string | number | null;
  branches: Set<Body>;
}

function unionOf(bodies: Iterable<Body>): Feature | null {
  let result: Feature | null = null;
  for (const { solid } of bodies) result = result ? { op:"union", a:result, b:solid } : solid;
  return result;
}

function foldSolidTimeline(features: readonly Feature[]) {
  assertFeatureFlags(features);
  const snapshotById = indexDefinitions(features);
  if (!validDependencies(features)) {
    throw new Error("Invalid named timeline: every feature needs an id even if its target is suppressed or missing");
  }
  if (features.some(hasTimelineEdges)) {
    const dag = sortFeatureTimeline(features as unknown as CadDocumentAst["features"]);
    if (dag.diagnostics.length) throw new Error(dag.diagnostics[0]!.message);
    features = dag.sorted as unknown as Feature[];
  }
  for (const [id, node] of snapshotById) {
    if (isEffectivelySuppressedFeature(node)) snapshotById.delete(id);
  }
  const suppressedIds = new Set<string>();
  const modifiedBodyById = new Map<string, Body>();
  const activeBodies = new Map<string | number, Body>();

  function retire(body: Body): void {
    if (body.owner !== null) activeBodies.delete(body.owner);
    body.owner = null;
  }
  function liveBranches(id: string): Set<Body> {
    const roots = new Set<Body>(), source = modifiedBodyById.get(id);
    if (source) {
      const pending = new Set([source]);
      for (const body of pending) {
        if (body.owner !== null) roots.add(body);
        else for (const branch of body.branches) pending.add(branch);
      }
    }
    return roots;
  }
  function consume(id: string): Body {
    const roots = liveBranches(id);
    const [body] = roots;
    if (!body || roots.size !== 1) throw new Error("Missing active boolean operand " + id);
    retire(body);
    return body;
  }
  for (const [index, next] of features.entries()) {
    const key = typeof next.id === "string" ? next.id : index;
    const kind = String(next.op ?? next.kind).toLowerCase();
    const target = typeof next.targetFeatureId === "string" ? next.targetFeatureId : undefined;
    const unary = target !== undefined && unaryFeatures.has(kind);
    if (isEffectivelySuppressedFeature(next) || (unary && suppressedIds.has(target))) {
      if (typeof key === "string") {
        suppressedIds.add(key);
        snapshotById.delete(key);
      }
      continue;
    }
    const op = next.booleanOp ?? next.operation ?? (kind === "boolean" ? undefined : "union");
    if (op !== "union" && op !== "subtract" && op !== "intersect") throw new Error("Invalid boolean operation");
    let body: Body = { solid:next, owner:null, branches:new Set() };
    if (kind === "boolean") {
      if (!target || !Array.isArray(next.toolFeatureIds) || !next.toolFeatureIds.length) {
        throw new Error("Invalid boolean operation");
      }
      if (suppressedIds.has(target)) throw new Error("Target solid operand is suppressed");
      body = consume(target);
      for (const tool of next.toolFeatureIds) {
        if (!suppressedIds.has(tool)) body.solid = { op, a:body.solid, b:consume(tool).solid };
      }
    } else {
      if (unary) {
        const source = modifiedBodyById.get(target);
        if (!source) throw new Error("Missing active target " + target);
        const { targetFeatureId, ...descriptor } = next;
        body.solid = { ...descriptor, target:source.solid };
        retire(source);
        source.branches.add(body);
      }
      if (op !== "union") {
        const deps = Array.isArray(next.dependsOn) ? next.dependsOn : [];
        if (deps.some(id => suppressedIds.has(id))) throw new Error("Target solid operand is suppressed for " + op);
        if (!activeBodies.size) throw new Error("Target solid operand is suppressed or missing for " + op);
        const selected = new Set<Body>();
        for (const id of deps) {
          const roots = liveBranches(id);
          if (!roots.size) throw new Error("Missing active dependency for " + op);
          for (const root of roots) selected.add(root);
        }
        const targets = deps.length ? [...selected] : [...activeBodies.values()];
        const result = { op, a:unionOf(targets), b:body.solid };
        for (const previous of targets) retire(previous);
        if (targets.length === 1 && !unary) {
          body = targets[0]!;
        } else {
          // Merged roots are now aliases of one in-place result. Redirect both
          // direct references and dependencies traversing older branch edges.
          const merged = new Set(targets);
          for (const previous of targets) previous.branches.add(body);
          for (const [id, previous] of modifiedBodyById) {
            if (merged.has(previous)) modifiedBodyById.set(id, body);
          }
        }
        body.solid = result;
      }
    }
    body.owner = key;
    activeBodies.set(key, body);
    if (typeof key === "string") {
      modifiedBodyById.set(key, body);
      snapshotById.set(key, body.solid);
    }
  }
  return { root:unionOf(activeBodies.values()), snapshotById };
}

export function deriveFeatureBodiesFromFeatures(features: readonly Feature[]): Record<string, Feature> {
  return Object.fromEntries(foldSolidTimeline(features).snapshotById);
}

// null denotes a deliberately suppressed subtree, never a missing or invalid operand.
function lowerOptionalSolidFeature(
  raw: Record<string, unknown> | ReadonlyArray<Record<string, unknown>>,
  variables: Readonly<Record<string, number>>,
  locale?: string,
): Record<string, unknown> | null {
  if (Array.isArray(raw)) {
    const { root } = foldSolidTimeline(raw);
    return root && lowerTree(root, variables, locale);
  }

  assertFeatureFlags(raw);
  indexDefinitions([raw as Feature]);
  return lowerTree(raw as Feature, variables, locale);
}

function lowerTree(rec: Feature, variables: Readonly<Record<string, number>>, locale?: string): Feature | null {
  if (rec.suppressed === true) return null;
  const kind = String(rec.op ?? rec.kind ?? "").toLowerCase();
  const numeric = (v: unknown) => {
    if (typeof v !== "number" && typeof v !== "string") throw new Error(kind + " requires numeric parameters");
    return resolveNumericParam(v, variables);
  };
  const dimension = (v: unknown, name: string) => {
    if (typeof v !== "number" && typeof v !== "string") throw new Error(kind + " requires " + name);
    const n = numeric(v);
    if (!(n > 0)) throw new Error(kind + " requires positive " + name);
    if (kind !== "extrude" && n < MIN_PRIMITIVE_DIM_MM) {
      throw new Error(kind + " " + name + " below precision (1e-4 mm)");
    }
    return n;
  };
  const childOpt = (value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a solid operand");
    return lowerTree(value as Feature, variables, locale);
  };
  const vector = (value: unknown) => Array.isArray(value) ? value.map(numeric) : value;
  const transformVector = (value: unknown, nonZero = false) => {
    if (!Array.isArray(value) || value.length !== 3) throw new Error(kind + " requires a 3D vector");
    const xyz = value.map(numeric);
    const squared = xyz.reduce((sum,v) => sum+v*v, 0);
    if (nonZero && (!Number.isFinite(squared) || squared <= 1e-18)) {
      throw new Error(kind === "translate" ? "translate offset must be finite and non-zero"
        : kind + " requires a non-zero finite direction");
    }
    return xyz;
  };
  const coordinates = (value: unknown): unknown => Array.isArray(value) ? value.map(coordinates) : numeric(value);
  const MAX_PRIMITIVE_SEGMENTS = 128;
  const clampSegments = (v: number): number =>
    Number.isFinite(v) && v > MAX_PRIMITIVE_SEGMENTS ? MAX_PRIMITIVE_SEGMENTS : v;
  if (kind === "cone") {
    const rBottom = numeric(rec.rBottom ?? rec.r_bottom);
    const rTop = numeric(rec.rTop ?? rec.r_top);
    if (![rBottom, rTop].every(Number.isFinite) || rBottom < 0 || rTop < 0 || !(rBottom > 0 || rTop > 0)) {
      throw new Error("cone requires non-negative finite radii and at least one positive radius");
    }
    for (const radius of [rBottom, rTop]) if (radius !== 0) dimension(radius, "radius");
    return { op: "cone", rBottom, rTop, height: dimension(rec.height, "height"),
      segments: clampSegments(numeric(rec.segments ?? 64)), center: vector(rec.center ?? [0, 0, 0]) };
  }
  if (["linearpattern", "linear_pattern", "pattern_linear"].includes(kind)) {
    const target = childOpt(rec.target);
    if (!target) return null;
    let step: number[];
    if (rec.step !== undefined) {
      step = transformVector(rec.step);
    } else {
      const dir = transformVector(rec.dir ?? rec.direction ?? [1,0,0], true);
      const spacing = numeric(rec.spacing);
      if (!Number.isFinite(spacing) || spacing === 0) throw new Error("Invalid pattern spacing");
      const norm = Math.hypot(...dir);
      step = dir.map(v => v / norm * spacing);
    }
    return { op: "linearPattern", target, count: numeric(rec.count), step };
  }
  if (["circularpattern", "circular_pattern", "pattern_circular"].includes(kind)) {
    const target = childOpt(rec.target);
    if (!target) return null;
    const totalAngleDeg = numeric(rec.totalAngleDeg ?? rec.total_angle_deg ?? rec.angleDeg ?? rec.angle_deg ?? rec.angle ?? 360);
    if (!Number.isFinite(totalAngleDeg) || totalAngleDeg === 0 || Math.abs(totalAngleDeg) > 360) {
      throw new Error("Circular pattern angle must be non-zero and at most 360 degrees");
    }
    return { op: "circularPattern", target, count: numeric(rec.count),
      axis: transformVector(rec.axis ?? [0,0,1], true), totalAngleDeg };
  }
  if (kind === "translate" || kind === "rotate" || kind === "mirror") {
    const target = childOpt(rec.target);
    if (!target) return null;
    if (kind === "translate") return { op: kind, target, offset: transformVector(rec.offset, true) };
    if (kind === "rotate") return { op: kind, target, axis: transformVector(rec.axis, true),
      angleDeg: numeric(rec.angleDeg ?? rec.angle_deg ?? rec.angle) };
    const plane = rec.plane ?? "XY";
    const normal = plane === "XY" ? [0,0,1] : plane === "XZ" ? [0,1,0] : plane === "YZ" ? [1,0,0] : undefined;
    return { op: kind, target,
      planePoint: transformVector(rec.planePoint ?? rec.plane_point ?? [0,0,0]),
      planeNormal: transformVector(rec.planeNormal ?? rec.plane_normal ?? rec.normal ?? normal, true) };
  }
  if (kind === "union" || kind === "subtract" || kind === "intersect") {
    const a = childOpt(rec.a);
    if (!a && kind !== "union") throw new Error("Target solid operand is suppressed");
    const b = childOpt(rec.b);
    if (!a) return b;
    return b ? { op: kind, a, b } : a;
  }
  if (kind === "revolve" || kind === "loft" || kind === "sweep" || kind === "mesh") {
    if (kind === "mesh") return { op: kind, positions: coordinates(rec.positions), indices: rec.indices };
    if (kind === "revolve") {
      const profile = rec.profileRz ?? rec.profile_rz;
      if (!Array.isArray(profile)) throw new Error("Expected a revolve profile");
      const profileRz = profile.map(p => {
        if (!Array.isArray(p) || p.length !== 2) throw new Error("Expected [radius,z]");
        const r = numeric(p[0]);
        if (r < -1e-9) throw new Error("Revolve requires non-negative radii");
        return [Math.max(0,r), numeric(p[1])];
      });
      const target = { op:kind, profileRz, angleDeg:numeric(rec.angleDeg ?? rec.angle_deg ?? rec.angle ?? 360),
        ...(rec.segments !== undefined && { segments: clampSegments(numeric(rec.segments)) }) };
      // The kernel revolves in RZ about +Z. Rotate that axis onto the requested direction.
      const [x,y,z] = transformVector(rec.axis ?? [0,0,1], true) as [number,number,number];
      const radial = Math.hypot(x,y);
      if (!radial && z > 0) return target;
      return { op:"rotate", target, axis:radial ? [-y/radial,x/radial,0] : [1,0,0],
        angleDeg:Math.atan2(radial,z) * 180 / Math.PI };
    }
    const u = rec.divsU ?? rec.divs_u, v = rec.divsV ?? rec.divs_v;
    return { op: kind, ...(kind === "loft" ? { profiles: coordinates(rec.profiles) }
      : { profile: coordinates(rec.profile), rail: coordinates(rec.rail) }),
      ...(u !== undefined && { divsU: numeric(u) }), ...(v !== undefined && { divsV: numeric(v) }) };
  }
  if (kind === "box") {
    return {
      op: "box",
      width: dimension(rec.width, "width"),
      depth: dimension(rec.depth, "depth"),
      height: dimension(rec.height, "height"),
      center: vector(rec.center ?? [0, 0, 0]),
    };
  }
  if (kind === "cylinder") {
    return {
      op: "cylinder",
      radius: dimension(rec.radius, "radius"),
      height: dimension(rec.height, "height"),
      segments: clampSegments(numeric(rec.segments ?? 24)),
      center: vector(rec.center ?? [0, 0, 0]),
    };
  }
  if (kind === "sphere") {
    return { op: "sphere", radius: dimension(rec.radius, "radius"), segments: clampSegments(numeric(rec.segments ?? 24)),
      center: vector(rec.center ?? [0, 0, 0]) };
  }
  if (kind === "extrude") {
    const height = dimension(rec.height ?? rec.depth, "depth or height");
    const profile = rec.profile && typeof rec.profile === "object" ? (rec.profile as Record<string, unknown>) : null;
    const outer = rec.outer ?? (Array.isArray(profile) ? profile : undefined);
    const { holes = [] } = rec;
    const extrusion = {
      op: "extrude", height, z0: numeric(rec.z0 ?? 0),
      holes: resolveExtrudeHoles(holes, variables),
    };
    if (Array.isArray(outer)) return { ...extrusion, outer: outer.map(p => extrudePoint(p, variables)) };
    if (profile?.kind === "rect") {
      const w = dimension(profile.width, "width");
      const h = dimension(profile.height, "height");
      const origin = profile.origin as { x: unknown; y: unknown } | undefined;
      const x = numeric(origin?.x ?? 0);
      const y = numeric(origin?.y ?? 0);
      if (numeric(profile.cornerRadius ?? 0) !== 0) throw new Error(tCad("diag.unsupported_entity", { entityType: "rect", handle: String(profile.id ?? "-"), layer: "3D", reason: "cornerRadius" }, locale));
      return {
        ...extrusion,
        outer: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]],
      };
    }
  }
  throw new Error(tCad("diag.unsupported_entity", {
    entityType: kind, handle: String(rec.id ?? "-"), layer: "3D", reason: "SolidFeature",
  }, locale));
}

export function buildSolidViaWasm(req: {
  features: ReadonlyArray<Record<string, unknown>> | Record<string, unknown>;
  variables?: Record<string, number>;
  locale?: string;
}): CadMesh3D {
  const feature = normalizeSolidFeature(req.features, req.variables, req.locale);
  return buildKernelSolid(feature);
}

function buildKernelSolid(feature: Feature): CadMesh3D {
  const res = invokeCadWasmJson<{ ok: true; solid: RustSolidBuildResult }>("solid3d.build", { feature });
  const solid = rustSolidToCadMesh(res.solid);
  assertValidSolid(solid);
  return solid;
}

export function assertValidSolid(solid: CadMesh3D): void {
  if (!solid.vertices.length || !solid.indices.length || !solid.isWatertight ||
      !Number.isFinite(solid.volumeMm3) || !(solid.volumeMm3 > 0)) {
    throw new Error("Expected a non-empty watertight solid with positive volume");
  }
}

type Vec3 = [number, number, number];
type Shell = { faces: number[]; min: Vec3; max: Vec3; sixVolume: number };
const axes = [0,1,2] as const;
const sub = (a: Vec3,b: Vec3): Vec3 => [a[0]-b[0],a[1]-b[1],a[2]-b[2]];
const dot = (a: Vec3,b: Vec3) => a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const cross = (a: Vec3,b: Vec3): Vec3 => [
  a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0],
];

// Mirror mesh.rs: split on the longest box axis and test only later leaves.
// Narrow-phase distances are capped relative to the smallest local altitude.
const CONTACT = 1e-7;
type Facet = { ids: Vec3; points: [Vec3,Vec3,Vec3]; normal: Vec3; lo: Vec3; hi: Vec3; eps: number };
type Bounds = { lo: Vec3; hi: Vec3; start: number; end: number; children?: [Bounds,Bounds] };
const length3 = (v: Vec3) => Math.sqrt(dot(v,v));

function facet(positions: Vec3[], ids: Vec3): Facet {
  const a = positions[ids[0]]!, b = positions[ids[1]]!, c = positions[ids[2]]!;
  const ab = sub(b,a), ac = sub(c,a), n = cross(ab,ac), area = length3(n);
  const longest = Math.max(length3(ab), length3(ac), length3(sub(c,b)));
  const lo: Vec3 = [...a], hi: Vec3 = [...a];
  for (const d of axes) {
    lo[d] = Math.min(a[d],b[d],c[d]);
    hi[d] = Math.max(a[d],b[d],c[d]);
    n[d] /= area;
  }
  return { ids, points:[a,b,c], normal:n, lo, hi, eps:CONTACT*Math.min(1,area/longest) };
}

// Clip the plane intersection against the triangle's three inward half-planes.
// For coplanar segments clip the entire interval, including boundary contact.
function hitsTriangle(face: Facet, p: Vec3, q: Vec3, eps: number): boolean {
  const {points,normal} = face;
  const h = dot(normal,sub(p,points[0])), k = dot(normal,sub(q,points[0]));
  if (Math.min(h,k)>eps || Math.max(h,k)<-eps) return false;
  let lo = 0, hi = 1;
  if (Math.max(Math.abs(h),Math.abs(k))>eps) lo = hi = Math.max(0,Math.min(1,h/(h-k)));
  for (const i of axes) {
    const a = points[i], inward = cross(normal,sub(points[(i+1)%3]!,a));
    const slack = eps*length3(inward);
    const u = dot(inward,sub(p,a))+slack, v = dot(inward,sub(q,a))+slack;
    if (u<0 && v<0) return false;
    if (u<0) lo = Math.max(lo,u/(u-v));
    else if (v<0) hi = Math.min(hi,u/(u-v));
    if (lo>hi) return false;
  }
  return true;
}

function trianglesIntersect3D(a: Facet, b: Facet): boolean {
  let shared = 0;
  for (const id of a.ids) if (b.ids.includes(id)) shared++;
  if (shared>=2) {
    // Oppositely directed half-edges overlap only on a 180-degree fold.
    const n = a.normal, m = b.normal;
    return shared===3 || length3([n[0]+m[0],n[1]+m[1],n[2]+m[2]])<=CONTACT;
  }
  // An intersection beyond a common vertex reaches at least one opposite edge.
  const eps = Math.min(a.eps,b.eps);
  for (const source of [a,b]) {
    const target = source===a ? b : a;
    for (const i of axes) {
      if (shared===1 && !target.ids.includes(source.ids[i])) continue;
      if (hitsTriangle(target,source.points[(i+1)%3]!,source.points[(i+2)%3]!,eps)) return true;
    }
  }
  return false;
}

function hasIntersections({indices,positions}: RustSolidMesh): boolean {
  const faces = indices.map(ids=>facet(positions,ids));
  function build(start: number, end: number): Bounds {
    const lo: Vec3 = [...faces[start]!.lo], hi: Vec3 = [...faces[start]!.hi];
    for (let i=start+1; i<end; i++) {
      const f = faces[i]!;
      for (const d of axes) {
        lo[d] = Math.min(lo[d],f.lo[d]);
        hi[d] = Math.max(hi[d],f.hi[d]);
      }
    }
    if (end-start<=8) return {lo,hi,start,end};
    let d = 0;
    const span = sub(hi,lo);
    for (const k of axes) if (span[k]>span[d]!) d=k;
    const ordered = faces.slice(start,end).sort((a,b)=>(a.lo[d]!+a.hi[d]!)-(b.lo[d]!+b.hi[d]!));
    for (let i=start; i<end; i++) faces[i] = ordered[i-start]!;
    const mid = Math.floor((start+end)/2);
    return {lo,hi,start,end,children:[build(start,mid),build(mid,end)]};
  }
  function overlaps(a: Facet, b: Pick<Bounds,"lo"|"hi">) {
    for (const d of axes) if (a.hi[d]+CONTACT<b.lo[d] || b.hi[d]+CONTACT<a.lo[d]) return false;
    return true;
  }
  function intersects(node: Bounds, a: Facet, i: number): boolean {
    if (node.end<=i+1 || !overlaps(a,node)) return false;
    if (node.children) return intersects(node.children[0],a,i) || intersects(node.children[1],a,i);
    for (let j=Math.max(node.start,i+1); j<node.end; j++) {
      const b = faces[j]!;
      if (overlaps(a,b) && trianglesIntersect3D(a,b)) return true;
    }
    return false;
  }
  const root = build(0,faces.length);
  return faces.some((a,i)=>intersects(root,a,i));
}

// Same deterministic ray retries as the Rust kernel, including edge hits.
function shellContains({positions,indices}: RustSolidMesh, shell: Shell, point: Vec3): boolean {
  const eps = 1e-10;
  const directions: Vec3[] = [[1,Math.sqrt(2),Math.sqrt(3)],[-Math.sqrt(5),1,Math.sqrt(7)],[Math.sqrt(11),-Math.sqrt(13),1]];
  ray: for (const dir of directions) {
    let inside = false;
    for (const face of shell.faces) {
      const [i,j,k] = indices[face]!;
      const a = positions[i]!, e = sub(positions[j]!,a), f = sub(positions[k]!,a);
      const p = cross(dir,f), det = dot(e,p);
      if (Math.abs(det) <= 1e-14 * Math.hypot(...cross(e,f))) continue;
      const delta = sub(point,a), u = dot(delta,p)/det;
      if (u < -eps || u > 1+eps) continue;
      const q = cross(delta,e), v = dot(dir,q)/det;
      if (v < -eps || u+v > 1+eps) continue;
      const t = dot(f,q)/det;
      if (t < -eps) continue;
      if (t <= eps || u <= eps || v <= eps || u+v >= 1-eps) continue ray;
      inside = !inside;
    }
    return inside;
  }
  throw new Error("Ambiguous solid shell containment");
}

function verifyShells(raw: RustSolidMesh, edges: Map<number,number>[], invalid: string) {
  const {positions,indices} = raw;
  // A directed edge maps to its incident face. Walk opposite faces around
  // each vertex; a shorter cycle means the vertex pinches separate fans.
  for (const [i,ring] of edges.entries()) {
    const first = ring.values().next().value;
    if (first === undefined || ring.size < 3) throw new Error(invalid);
    let face = first;
    for (let step = 1; step <= ring.size; ++step) {
      const tri = indices[face]!;
      const prev = tri[(tri.indexOf(i)+2)%3]!;
      const next = ring.get(prev);
      if (next === undefined || (next === first) !== (step === ring.size)) throw new Error(invalid);
      face = next;
    }
  }
  if (hasIntersections(raw)) throw new Error(invalid);
  const shells: Shell[] = [];
  const visited = new Uint8Array(indices.length);
  for (let start = 0; start < indices.length; ++start) {
    if (visited[start]) continue;
    const origin = positions[indices[start]![0]]!;
    const shell: Shell = {faces:[start],min:[...origin],max:[...origin],sixVolume:0};
    visited[start] = 1;
    for (const face of shell.faces) {
      const tri = indices[face]!;
      const a = positions[tri[0]]!, b = positions[tri[1]]!, c = positions[tri[2]]!;
      shell.sixVolume += dot(sub(a,origin),cross(sub(b,a),sub(c,a)));
      for (const slot of axes) {
        const i = tri[slot], j = tri[(slot+1)%3]!;
        const next = edges[j]!.get(i);
        if (next === undefined) throw new Error(invalid);
        if (!visited[next]) {
          visited[next] = 1;
          shell.faces.push(next);
        }
        for (const d of axes) {
          shell.min[d] = Math.min(shell.min[d],positions[i]![d]);
          shell.max[d] = Math.max(shell.max[d],positions[i]![d]);
        }
      }
    }
    if (!Number.isFinite(shell.sixVolume) || Math.abs(shell.sixVolume) <= 6e-12) throw new Error(invalid);
    shells.push(shell);
  }
  for (const shell of shells) {
    const point = positions[indices[shell.faces[0]!]![0]]!;
    let depth = 0;
    for (const other of shells) {
      if (other === shell || axes.some(d => shell.min[d] < other.min[d] || shell.max[d] > other.max[d])) continue;
      if (shellContains(raw,other,point)) depth++;
    }
    if ((shell.sixVolume < 0) !== (depth % 2 === 1)) throw new Error(invalid);
  }
}

// A closed oriented manifold has exactly one cycle of incident faces at each
// vertex. A repeated outgoing half-edge is bad winding or a non-manifold edge;
// multiple cycles would admit two shells touching only at a pinched vertex.
export function verifyStoredSolidMesh(mesh: CadMesh3D): CadMesh3D {
  const raw = cadMeshToRustMesh(mesh);
  const { positions, indices } = raw;
  const keys = positions.map(p => p.map(x => Math.sign(x)*Math.round(Math.abs(x)*1e7)).join(","));
  const triangles = new Set<string>();
  const links = positions.map(() => new Map<number, number>());
  const invalid = "Expected a watertight 2-manifold mesh with consistent winding";
  function link(i: number, j: number, face: number) {
    const ring = links[i]!;
    if (ring.has(j)) throw new Error(invalid);
    ring.set(j, face);
  }
  const origin = positions[0]!;
  const min = [...origin] as [number,number,number], max = [...min] as [number,number,number];
  const moment: [number,number,number] = [0,0,0];
  let sixVolume = 0, surfaceAreaMm2 = 0;
  for (const [face,[i,j,k]] of indices.entries()) {
    const key = [keys[i],keys[j],keys[k]].sort().join(";");
    if (triangles.has(key)) throw new Error(invalid);
    triangles.add(key);
    const a = positions[i]!, b = positions[j]!, c = positions[k]!;
    const ux = b[0]-a[0], uy = b[1]-a[1], uz = b[2]-a[2];
    const vx = c[0]-a[0], vy = c[1]-a[1], vz = c[2]-a[2];
    const nx = uy*vz-uz*vy, ny = uz*vx-ux*vz, nz = ux*vy-uy*vx;
    const twiceArea = Math.hypot(nx,ny,nz);
    if (twiceArea < 1e-12) throw new Error("Degenerate solid mesh triangle");
    link(i,j,face); link(j,k,face); link(k,i,face);
    surfaceAreaMm2 += twiceArea / 2;
    // Divergence theorem in a local frame avoids cancellation for translated parts.
    const determinant = (a[0]-origin[0])*nx + (a[1]-origin[1])*ny + (a[2]-origin[2])*nz;
    sixVolume += determinant;
    for (const d of [0,1,2] as const) {
      moment[d] += determinant * ((a[d]-origin[d]) + (b[d]-origin[d]) + (c[d]-origin[d])) / 4;
    }
  }
  verifyShells(raw,links,invalid);
  for (let i = 0; i < positions.length; ++i) {
    for (const d of axes) {
      min[d] = Math.min(min[d], positions[i]![d]);
      max[d] = Math.max(max[d], positions[i]![d]);
    }
  }
  for (const d of [0,1,2] as const) moment[d] = origin[d] + moment[d] / sixVolume;
  if (!(sixVolume > 0) || ![sixVolume,surfaceAreaMm2,...moment].every(Number.isFinite)) {
    throw new Error("Invalid mesh winding or non-positive solid metrics");
  }
  return { ...mesh, isWatertight:true, volumeMm3:sixVolume/6, surfaceAreaMm2, centroid:moment, bbox:{min,max} };
}

export function validateStoredMeshes(props: Readonly<Record<string, unknown>>): CadMesh3D | undefined {
  let stored: CadMesh3D | undefined;
  for (const candidate of [props.mesh, props.solid]) {
    if (candidate === undefined) continue;
    if (!candidate || typeof candidate !== "object") throw new Error("Invalid stored mesh");
    const verified = verifyStoredSolidMesh(candidate as CadMesh3D);
    stored ??= verified;
  }
  if (props.metrics !== undefined) {
    const m = props.metrics as CadMesh3D;
    const min = m?.bbox?.min, max = m?.bbox?.max;
    if (m?.isWatertight !== true || !(m.volumeMm3 > 0) || !Number.isFinite(m.volumeMm3) ||
        !(m.surfaceAreaMm2 > 0) || !Number.isFinite(m.surfaceAreaMm2) ||
        !Array.isArray(min) || !Array.isArray(max) || min.length !== 3 || max.length !== 3 ||
        ![0,1,2].every(i => Number.isFinite(min[i]) && Number.isFinite(max[i]) && min[i]! < max[i]!)) {
      throw new Error("Invalid standalone solid metrics: expected watertight positive geometry");
    }
  }
  return stored;
}

// Features are authoritative for parametric Tier-1 nodes. Never replay a Tier-2
// refinement with the approximate kernel, or silently repair a corrupt cache.
function tier1InterferenceVolume(meshA: CadMesh3D, meshB: CadMesh3D): number {
  if (!hasCadWasm()) return 0;
  return interferenceVolumeViaWasm({ mesh: cadMeshToRustMesh(meshA) }, { mesh: cadMeshToRustMesh(meshB) }).volumeMm3;
}

export function resolveAssembly(props:Readonly<Record<string,unknown>>) {
  if (["features","mesh","solid","metrics","variables"].some(k=>props[k]!==undefined))
    throw Error("ASSEMBLY_AMBIGUOUS_SOURCE");
  return assemble(
    props.assembly,
    ({features}) => {
      const feature = normalizeSolidFeature(features);
      return {feature, mesh:buildKernelSolid(feature), features: features as Record<string, unknown>[]};
    },
    { interferenceVolume: tier1InterferenceVolume },
  );
}

export function resolveNodeMesh(props: Readonly<Record<string, unknown>>): CadMesh3D | undefined {
  if(props.assembly!==undefined)return resolveAssembly(props).preview;
  const stored = validateStoredMeshes(props);
  if(stored?.exactRecipe!==undefined && JSON.stringify(exactRecipe(props.features,props.variables))!==stored.exactRecipe) throw Error("BREP_STALE_PREVIEW");
  if (props.features === undefined) return stored;
  if (!Array.isArray(props.features)) throw new Error("Invalid features");
  if (!props.features.length) return undefined;
  if (stored?.tier === "tier2-occt" || !hasCadWasm()) return stored;
  const feature = lowerOptionalSolidFeature(props.features, (props.variables ?? {}) as Record<string, number>);
  return feature ? buildKernelSolid(feature) : undefined;
}

export function conflictingCenterlines(v: { showCenterlines?: unknown; showCenterLines?: unknown }): boolean {
  return v.showCenterlines !== undefined && v.showCenterLines !== undefined && v.showCenterlines !== v.showCenterLines;
}

export function projectViewsViaWasm(req: {
  solid: CadMesh3D;
  sourceSolids?: Readonly<Record<string, CadMesh3D>>;
  features?: readonly Feature[];
  viewFeatureBodies?: Readonly<Record<string, Record<string, unknown>>>;
  variables?: Readonly<Record<string, number>>;
  views: ReadonlyArray<CadViewKind>;
  viewSpecs?: ReadonlyArray<CadViewSpec>;
  standard: CadStandard;
  sheetSize: CadSheetSize;
  orientation?: CadOrientation;
  collectEntities?: CadEntity2D[];
  scaleRatio: number;
  locale?: string;
  title?: string;
  sheetNumber?: string;
  material?: string;
  verificationSummary?: string;
  showHiddenLines?: boolean;
  showCenterlines?: boolean;
  showCenterLines?: boolean;
}): {
  svg: string;
  views: CadViewKind[];
  widthMm: number;
  heightMm: number;
  standard: CadStandard;
  colorMappings: Record<string, Record<string, unknown>>;
  labelsStaggered: number;
  diagnostics: CadImportDiagnostic[];
  viewLayouts: Array<{
    view: CadViewKind;
    sourceFeatureId?: string;
    centerX: number;
    centerY: number;
    modelCenterX: number;
    modelCenterY: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    scale: number;
    labelBox?: { minX: number; minY: number; maxX: number; maxY: number };
  }>;
} {
  if (conflictingCenterlines(req) || req.viewSpecs?.some(conflictingCenterlines)) {
    throw new Error("Conflicting attributes: showCenterlines and showCenterLines");
  }
  const rustMesh = cadMeshToRustMesh(req.solid);
  const sources = new Map<string, RustSolidMesh>();
  let liveBodies: Record<string, Feature> | undefined;
  function viewMesh(id?: string): RustSolidMesh {
    if (id === undefined) return rustMesh;
    if (!isValidViewIdent(id)) throw new Error("Invalid view sourceFeatureId");
    const cached = sources.get(id);
    if (cached) return cached;
    let solid = req.sourceSolids && Object.hasOwn(req.sourceSolids, id) ? req.sourceSolids[id] : undefined;
    if (!solid) {
      const bodies = req.features === undefined ? req.viewFeatureBodies
        : (liveBodies ??= deriveFeatureBodiesFromFeatures(req.features));
      const feature = bodies && Object.hasOwn(bodies, id) ? bodies[id] : undefined;
      // A selected subtree is already resolved, not a new one-element dependency graph.
      if (feature) solid = buildSolidViaWasm({ features: feature, variables: req.variables ?? {}, locale: req.locale });
    }
    if (!solid) throw new Error("Missing solid for view sourceFeatureId: " + id);
    const mesh = cadMeshToRustMesh(solid);
    sources.set(id, mesh);
    return mesh;
  }
  const projectedViews: RustProjectedView[] = req.views.map((view, index) => {
    const spec = req.viewSpecs?.[index];
    const plane = spec?.sectionPlane;
    if (plane !== undefined && (view !== "section" || !validDrawingSectionPlane(plane))) throw Error("INVALID_SECTION_PLANE");
    const pRes = invokeCadWasmJson<{ ok: true; projection: RustProjectedView }>("hlr.project", {
      mesh: viewMesh(spec?.sourceFeatureId),
      ...(plane && { sectionPoint:plane.point, sectionNormal:plane.normal.map(x=>x/Math.hypot(...plane.normal)) }),
      view,
    });
    return {
      ...pRes.projection,
      ...((spec?.showHiddenLines ?? req.showHiddenLines) === false && { hidden: [] }),
      ...((spec?.showCenterlines ?? spec?.showCenterLines ?? req.showCenterlines ?? req.showCenterLines) === false && { centerlines: [] }),
    };
  });
  const [widthMm, heightMm] = sheetDimensions(req.sheetSize, req.orientation);
  const sheetRes = invokeCadWasmJson<{
    ok: true;
    sheet: {
      svg: string;
      viewCells: [number, number, number, number, number][];
      viewLabelBoxes?: [number, number, number, number][];
      view_label_boxes?: [number, number, number, number][];
      widthMm: number;
      heightMm: number;
      colorMappings: Record<string, { strokeHex: string; strokeWidthMm: number; spotName?: string; cmyk?: [number, number, number, number] }>;
      labelsStaggered: number;
      diagnostics: Array<{ code: string; viewIndex: number; widthMm: number; heightMm: number }>;
    };
  }>("hlr.emit_svg", {
    title: req.title ?? tCad("sheet.title_default", undefined, req.locale),
    standard: req.standard,
    widthMm,
    heightMm,
    views: projectedViews,
    viewSpecs: req.viewSpecs?.map(({ showCenterLines, ...spec }) => ({
      ...spec, showCenterlines: spec.showCenterlines ?? showCenterLines,
    })),
    scaleRatio: req.scaleRatio,
    titleBlockFields: {
      sheetNumber: req.sheetNumber ?? "CAD-001",
      sheetSize: req.sheetSize,
      ...(req.material ? { material: req.material } : {}),
      ...(req.verificationSummary ? { verification: req.verificationSummary } : {}),
      units: "mm",
    },
  });

  // Use the Rust emitter's actual cells, including its vertical axis inversion.
  const entities = req.collectEntities;
  if (entities) projectedViews.forEach((view, index) => {
    const [cx, cy, mx, my, scale] = sheetRes.sheet.viewCells[index]!;
    for (const [layer, segments] of [
      ["VISIBLE", view.visible], ["HIDDEN", view.hidden], ["CENTER", view.centerlines], ["HATCH", view.sectionHatch],
    ] as const) {
      for (const { start, end } of segments) {
        entities.push({ id: "hlr-" + index + "-" + entities.length, kind: "line", layer,
          x1: cx + (start[0] - mx) * scale, y1: cy - (start[1] - my) * scale,
          x2: cx + (end[0] - mx) * scale, y2: cy - (end[1] - my) * scale });
      }
    }
  });

  // Translate Rust LayerColorMapping into Biubiu IslandColorMappingSpec
  const colorMappings: Record<string, Record<string, unknown>> = {};
  for (const [k, v] of Object.entries(sheetRes.sheet.colorMappings ?? {})) {
    const spec = v.spotName
      ? { colorSpace: "spot", spotName: v.spotName, tint: 1, overprint: false, ...(v.cmyk ? { cmyk: v.cmyk } : {}) }
      : { colorSpace: "cmyk", cmyk: v.cmyk ?? [0, 0, 0, 1], overprint: false };
    colorMappings[k] = spec;
    if (v.strokeHex) colorMappings[v.strokeHex] = spec;
  }

  const rawLabelBoxes = sheetRes.sheet.viewLabelBoxes ?? sheetRes.sheet.view_label_boxes;
  const viewLayouts = projectedViews.map((pv, index) => {
    const [cx, cy, mx, my, scale] = sheetRes.sheet.viewCells[index]!;
    const spec = req.viewSpecs?.[index];
    const xs = [pv.bboxMin[0], pv.bboxMax[0]].map((vx) => cx + (vx - mx) * scale);
    const ys = [pv.bboxMin[1], pv.bboxMax[1]].map((vy) => cy - (vy - my) * scale);
    const lb = rawLabelBoxes?.[index];
    const labelBox = Array.isArray(lb) && lb.length === 4 && lb.every(Number.isFinite)
      ? {
          minX: Number(lb[0]!.toFixed(3)),
          minY: Number(lb[1]!.toFixed(3)),
          maxX: Number(lb[2]!.toFixed(3)),
          maxY: Number(lb[3]!.toFixed(3)),
        }
      : undefined;
    return {
      view: req.views[index]!,
      ...(spec?.sourceFeatureId ? { sourceFeatureId: spec.sourceFeatureId } : {}),
      centerX: Number(cx.toFixed(3)),
      centerY: Number(cy.toFixed(3)),
      modelCenterX: Number(mx.toFixed(3)),
      modelCenterY: Number(my.toFixed(3)),
      minX: Number(Math.min(...xs).toFixed(3)),
      maxX: Number(Math.max(...xs).toFixed(3)),
      minY: Number(Math.min(...ys).toFixed(3)),
      maxY: Number(Math.max(...ys).toFixed(3)),
      scale: Number(scale.toFixed(6)),
      ...(labelBox ? { labelBox } : {}),
    };
  });

  return {
    svg: sheetRes.sheet.svg,
    views: [...req.views], widthMm, heightMm,
    standard: req.standard,
    colorMappings,
    labelsStaggered: sheetRes.sheet.labelsStaggered,
    viewLayouts,
    diagnostics: sheetRes.sheet.diagnostics.map(({ code, viewIndex, widthMm, heightMm }) => {
      const messageParams = { view: req.views[viewIndex]!, widthMm, heightMm };
      const messageKey = code === "VIEW_OVERLAPS_VIEW" ? "diag.view_overlap" : "diag.view_overflow";
      return { code, severity: "warn", messageKey, messageParams,
        message: tCad(messageKey, messageParams, req.locale) };
    }),
  };
}

export function entitiesToRustDrawing(entities: ReadonlyArray<CadEntity2D>): RustCadDrawing & { entityCounts: Record<string, number> } {
  const rustEntities: Array<Record<string, unknown>> = [];
  const entityCounts: Record<string, number> = {};
  const bump = (k: string) => {
    entityCounts[k] = (entityCounts[k] ?? 0) + 1;
  };
  const layerNames = new Set<string>(["0"]);
  entities.forEach((e, idx) => {
    const handle = (idx + 1).toString(16).toUpperCase();
    const layer = entityLayer(e);
    layerNames.add(layer);
    if (e.kind === "point" && e.x1 !== undefined && e.y1 !== undefined) {
      // The drafting backend has no POINT variant. Use the same mm marker as SVG.
      rustEntities.push({ type: "circle", handle, layer, center: [e.x1, e.y1], radius: 0.25 });
      bump("circle");
    } else if (e.kind === "hatch" && e.loops?.length) {
      rustEntities.push({ type: "hatch", handle, layer, pattern: e.pattern ?? "SOLID",
        solid: (e.pattern ?? "SOLID").toUpperCase() === "SOLID", scale: e.scale ?? 1,
        angle: (e.rotationDeg ?? 0) * Math.PI / 180, loops: e.loops });
      bump("hatch");
    } else if (e.kind === "line" && typeof e.x1 === "number" && typeof e.y1 === "number" && typeof e.x2 === "number" && typeof e.y2 === "number") {
      rustEntities.push({ type: "line", handle, layer, start: [e.x1, e.y1], end: [e.x2, e.y2] });
      bump("line");
    } else if (e.kind === "dimension" && typeof e.x1 === "number" && typeof e.y1 === "number"
        && typeof e.x2 === "number" && typeof e.y2 === "number") {
      rustEntities.push({
        type: "dimension", handle, layer, dimKind: e.dimKind === "angular" && e.p15 && !e.p16 ? "angular3point" : e.dimKind ?? "aligned", definition: e.definition ? [e.definition.x, e.definition.y] : [e.x2, e.y2],
        ordinateX: e.ordinateX ?? false, rotation: (e.dimRotationDeg ?? 0) * Math.PI / 180,
        ...(e.p15 && { p15: [e.p15.x, e.p15.y] }),
        ...(e.p16 && { p16: [e.p16.x, e.p16.y] }),
        textAt: e.textAt ? [e.textAt.x, e.textAt.y] : [(e.x1 + e.x2) / 2, (e.y1 + e.y2) / 2],
        p13: [e.x1, e.y1], p14: [e.x2, e.y2], text: e.text ?? "<>",
        measurement: dimensionMeasurement(e),
      });
      bump("dimension");
    } else if (e.kind === "circle" && typeof e.cx === "number" && typeof e.cy === "number" && typeof e.r === "number") {
      rustEntities.push({ type: "circle", handle, layer, center: [e.cx, e.cy], radius: e.r });
      bump("circle");
    } else if (e.kind === "arc" && typeof e.cx === "number" && typeof e.cy === "number" && typeof e.r === "number") {
      rustEntities.push({
        type: "arc",
        handle,
        layer,
        center: [e.cx, e.cy],
        radius: e.r,
        startAngle: ((e.startAngleDeg ?? 0) * Math.PI) / 180,
        endAngle: ((e.endAngleDeg ?? 90) * Math.PI) / 180,
      });
      bump("arc");
    } else if (e.kind === "polyline" && Array.isArray(e.points)) {
      rustEntities.push({
        type: "lwPolyline",
        handle,
        layer,
        vertices: e.points.map((p) => ({ x: p.x, y: p.y, bulge: p.bulge ?? 0 })),
        closed: Boolean(e.closed),
      });
      bump("lwPolyline");
    } else if (e.kind === "text" && typeof e.x1 === "number" && typeof e.y1 === "number" && e.text) {
      rustEntities.push({
        type: "text",
        handle,
        layer,
        position: [e.x1, e.y1],
        height: e.heightMm ?? 3.5,
        rotation: ((e.rotationDeg ?? 0) * Math.PI) / 180,
        text: e.text,
        widthFactor: 1, flags: e.flags ?? 0,
      });
      bump("text");
    } else {
      throw new Error(tCad("diag.unsupported_entity", {
        entityType: e.kind, handle: e.id ?? handle, layer, reason: "DWG/DXF",
      }));
    }
  });
  return {
    version: "AC1032",
    units: "mm",
    layers: [...layerNames].map((name) => ({ name, colorHex: "#0F172A", frozen: false, locked: false })),
    blocks: [],
    entities: rustEntities,
    diagnostics: [],
    entityCounts,
  };
}

export function normalizeRustDiagnostics(raw: RustCadDrawing["diagnostics"]): CadImportDiagnostic[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((d) => ({
    code: d.code,
    severity: d.severity === "error" ? "error" : d.severity === "warning" ? "warn" : "info",
    ...(d.entityType ? { entityType: d.entityType } : {}),
    ...(d.handle ? { handle: d.handle } : {}),
    ...(d.layer ? { layer: d.layer } : {}),
    ...(d.i18nKey ? { messageKey: d.i18nKey } : {}),
    message: d.message,
  }));
}
