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
  cad_export_dwg_packed_bin?: (reqPtr: number, reqLen: number, verCode: number) => number;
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

export function canExportDwgPackedViaWasm(entities: ReadonlyArray<CadEntity2D>): boolean {
  const inst = ensureCadWasmInstance();
  if (!inst || typeof (inst.exports as CadWasmExports).cad_export_dwg_packed_bin !== "function") {
    return false;
  }
  if (!entities.length) return false;
  for (let i = 0; i < entities.length; i += 1) {
    const e = entities[i]!;
    if (e.kind === "line") {
      if (
        typeof e.x1 !== "number" || typeof e.y1 !== "number" ||
        typeof e.x2 !== "number" || typeof e.y2 !== "number" ||
        !Number.isFinite(e.x1) || !Number.isFinite(e.y1) ||
        !Number.isFinite(e.x2) || !Number.isFinite(e.y2)
      ) return false;
    } else if (e.kind === "circle") {
      if (
        typeof e.cx !== "number" || typeof e.cy !== "number" || typeof e.r !== "number" ||
        !Number.isFinite(e.cx) || !Number.isFinite(e.cy) || !Number.isFinite(e.r) || e.r <= 0
      ) return false;
    } else if (e.kind === "arc") {
      if (
        typeof e.cx !== "number" || typeof e.cy !== "number" || typeof e.r !== "number" ||
        !Number.isFinite(e.cx) || !Number.isFinite(e.cy) || !Number.isFinite(e.r) || e.r <= 0
      ) return false;
      if (e.startAngleDeg !== undefined && !Number.isFinite(e.startAngleDeg)) return false;
      if (e.endAngleDeg !== undefined && !Number.isFinite(e.endAngleDeg)) return false;
    } else if (e.kind === "polyline") {
      if (!Array.isArray(e.points) || e.points.length < 2) return false;
      for (let j = 0; j < e.points.length; j += 1) {
        const p = e.points[j]!;
        if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return false;
        if (p.bulge !== undefined && !Number.isFinite(p.bulge)) return false;
      }
    } else {
      return false;
    }
  }
  return true;
}

export function exportDwgPackedViaWasm(
  entities: ReadonlyArray<CadEntity2D>,
  verCode = 2018,
  unit: "mm" | "cm" | "m" | "in" | "ft" | "unitless" = "mm",
): Uint8Array {
  const exports = getExports();
  if (
    typeof exports.cad_alloc !== "function" ||
    typeof exports.cad_dealloc !== "function" ||
    typeof exports.cad_export_dwg_packed_bin !== "function"
  ) {
    throw new Error("cad_core_wasm.wasm missing cad_export_dwg_packed_bin export");
  }
  const layerMap = new Map<string, number>();
  const layerBytes: Uint8Array[] = [];
  const getLayerIdx = (name: string): number => {
    const clean = name || "0";
    let idx = layerMap.get(clean);
    if (idx === undefined) {
      idx = layerBytes.length;
      if (idx >= 65535) throw new Error("Too many layers for CDWG export");
      const enc = utf8Encode(clean);
      if (enc.byteLength > 65535) throw new Error("Layer name too long for CDWG export");
      layerMap.set(clean, idx);
      layerBytes.push(enc);
    }
    return idx;
  };
  getLayerIdx("0");
  // Pass 1: exact byte size & layer registration
  let bodyBytes = 0;
  for (let i = 0; i < entities.length; i += 1) {
    const e = entities[i]!;
    getLayerIdx(entityLayer(e));
    if (e.kind === "line") bodyBytes += 3 + 32;
    else if (e.kind === "circle") bodyBytes += 3 + 24;
    else if (e.kind === "arc") bodyBytes += 3 + 40;
    else if (e.kind === "polyline") bodyBytes += 3 + 5 + (e.points?.length ?? 0) * 24;
  }
  let layerSectionBytes = 0;
  for (let i = 0; i < layerBytes.length; i += 1) {
    layerSectionBytes += 2 + layerBytes[i]!.byteLength;
  }
  const totalBytes = 4 + 4 + 1 + 4 + layerSectionBytes + 4 + bodyBytes;
  const buf = new ArrayBuffer(totalBytes);
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  let off = 0;
  u8[off++] = 0x43; u8[off++] = 0x44; u8[off++] = 0x57; u8[off++] = 0x47; // "CDWG"
  dv.setUint32(off, 1, true); off += 4;
  const unitCode = unit === "in" ? 1 : unit === "ft" ? 2 : unit === "mm" ? 4 : unit === "cm" ? 5 : unit === "m" ? 6 : 0;
  u8[off++] = unitCode;
  dv.setUint32(off, layerBytes.length, true); off += 4;
  for (let i = 0; i < layerBytes.length; i += 1) {
    const lb = layerBytes[i]!;
    dv.setUint16(off, lb.byteLength, true); off += 2;
    u8.set(lb, off); off += lb.byteLength;
  }
  dv.setUint32(off, entities.length, true); off += 4;
  const DEG_TO_RAD = Math.PI / 180;
  for (let i = 0; i < entities.length; i += 1) {
    const e = entities[i]!;
    const layerIdx = layerMap.get(entityLayer(e) || "0") ?? 0;
    if (e.kind === "line") {
      u8[off++] = 1;
      dv.setUint16(off, layerIdx, true); off += 2;
      dv.setFloat64(off, e.x1!, true); off += 8;
      dv.setFloat64(off, e.y1!, true); off += 8;
      dv.setFloat64(off, e.x2!, true); off += 8;
      dv.setFloat64(off, e.y2!, true); off += 8;
    } else if (e.kind === "circle") {
      u8[off++] = 2;
      dv.setUint16(off, layerIdx, true); off += 2;
      dv.setFloat64(off, e.cx!, true); off += 8;
      dv.setFloat64(off, e.cy!, true); off += 8;
      dv.setFloat64(off, e.r!, true); off += 8;
    } else if (e.kind === "arc") {
      u8[off++] = 3;
      dv.setUint16(off, layerIdx, true); off += 2;
      dv.setFloat64(off, e.cx!, true); off += 8;
      dv.setFloat64(off, e.cy!, true); off += 8;
      dv.setFloat64(off, e.r!, true); off += 8;
      dv.setFloat64(off, (e.startAngleDeg ?? 0) * DEG_TO_RAD, true); off += 8;
      dv.setFloat64(off, (e.endAngleDeg ?? 90) * DEG_TO_RAD, true); off += 8;
    } else if (e.kind === "polyline") {
      const pts = e.points!;
      u8[off++] = 4;
      dv.setUint16(off, layerIdx, true); off += 2;
      u8[off++] = e.closed ? 1 : 0;
      dv.setUint32(off, pts.length, true); off += 4;
      for (let j = 0; j < pts.length; j += 1) {
        const p = pts[j]!;
        dv.setFloat64(off, p.x, true); off += 8;
        dv.setFloat64(off, p.y, true); off += 8;
        dv.setFloat64(off, p.bulge ?? 0, true); off += 8;
      }
    }
  }
  const ptr = allocate(exports.cad_alloc, totalBytes);
  try {
    new Uint8Array(exports.memory.buffer).set(u8, ptr);
    const rc = exports.cad_export_dwg_packed_bin(ptr, totalBytes, verCode);
    if (rc < 0) throwFromResultError(exports, "cad_export_dwg_packed_bin", rc);
    return readResultBuffer(exports);
  } finally {
    exports.cad_dealloc(ptr, totalBytes);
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
// All hot paths use flattened scalar math to avoid per-call tuple allocations
// inside V8 worker sandboxes.
const CONTACT = 1e-7;
const MAX_VERIFIED_MESH_CACHE = 32;
const MAX_VERIFIED_MESH_CACHE_ELEMENTS = 200_000;
const HASH_F64 = new Float64Array(1);
const HASH_U32 = new Uint32Array(HASH_F64.buffer);

interface VerifiedMeshCacheEntry {
  vertices: Float64Array;
  indices: Uint32Array;
  volumeMm3: number;
  surfaceAreaMm2: number;
  centroid: readonly [number, number, number];
  bboxMin: readonly [number, number, number];
  bboxMax: readonly [number, number, number];
}

const verifiedMeshCache = new Map<string, VerifiedMeshCacheEntry>();

type ScalarFacet = {
  i0: number; i1: number; i2: number;
  ax: number; ay: number; az: number;
  bx: number; by: number; bz: number;
  cx: number; cy: number; cz: number;
  nx: number; ny: number; nz: number;
  lo0: number; lo1: number; lo2: number;
  hi0: number; hi1: number; hi2: number;
  eps: number;
};
type Bounds = {
  lo0: number; lo1: number; lo2: number;
  hi0: number; hi1: number; hi2: number;
  start: number; end: number;
  left?: Bounds; right?: Bounds;
};

function makeScalarFacet(vertices: readonly number[], i0: number, i1: number, i2: number): ScalarFacet {
  const o0 = i0 * 3, o1 = i1 * 3, o2 = i2 * 3;
  const ax = vertices[o0]!, ay = vertices[o0 + 1]!, az = vertices[o0 + 2]!;
  const bx = vertices[o1]!, by = vertices[o1 + 1]!, bz = vertices[o1 + 2]!;
  const cx = vertices[o2]!, cy = vertices[o2 + 1]!, cz = vertices[o2 + 2]!;
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const cbx = cx - bx, cby = cy - by, cbz = cz - bz;
  const nx = aby * acz - abz * acy;
  const ny = abz * acx - abx * acz;
  const nz = abx * acy - aby * acx;
  const area = Math.sqrt(nx * nx + ny * ny + nz * nz);
  const longest = Math.max(
    Math.sqrt(abx * abx + aby * aby + abz * abz),
    Math.sqrt(acx * acx + acy * acy + acz * acz),
    Math.sqrt(cbx * cbx + cby * cby + cbz * cbz),
  );
  const invArea = 1 / area;
  return {
    i0, i1, i2,
    ax, ay, az, bx, by, bz, cx, cy, cz,
    nx: nx * invArea, ny: ny * invArea, nz: nz * invArea,
    lo0: Math.min(ax, bx, cx), lo1: Math.min(ay, by, cy), lo2: Math.min(az, bz, cz),
    hi0: Math.max(ax, bx, cx), hi1: Math.max(ay, by, cy), hi2: Math.max(az, bz, cz),
    eps: CONTACT * Math.min(1, area / longest),
  };
}

// Clip the plane intersection against the triangle's three inward half-planes.
// For coplanar segments clip the entire interval, including boundary contact.
function clipEdgeAgainstTriangle(
  face: ScalarFacet,
  px: number, py: number, pz: number,
  qx: number, qy: number, qz: number,
  eps: number,
): boolean {
  const { ax, ay, az, bx, by, bz, cx, cy, cz, nx, ny, nz } = face;
  const h = nx * (px - ax) + ny * (py - ay) + nz * (pz - az);
  const k = nx * (qx - ax) + ny * (qy - ay) + nz * (qz - az);
  if ((h < k ? h : k) > eps || (h > k ? h : k) < -eps) return false;
  let lo = 0, hi = 1;
  const absH = h < 0 ? -h : h;
  const absK = k < 0 ? -k : k;
  if ((absH > absK ? absH : absK) > eps) {
    const t = h / (h - k);
    lo = hi = t < 0 ? 0 : t > 1 ? 1 : t;
  }
  for (let i = 0; i < 3; i++) {
    let sx: number, sy: number, sz: number, ex: number, ey: number, ez: number;
    if (i === 0) { sx = ax; sy = ay; sz = az; ex = bx - ax; ey = by - ay; ez = bz - az; }
    else if (i === 1) { sx = bx; sy = by; sz = bz; ex = cx - bx; ey = cy - by; ez = cz - bz; }
    else { sx = cx; sy = cy; sz = cz; ex = ax - cx; ey = ay - cy; ez = az - cz; }
    const ix = ny * ez - nz * ey;
    const iy = nz * ex - nx * ez;
    const iz = nx * ey - ny * ex;
    const slack = eps * Math.sqrt(ix * ix + iy * iy + iz * iz);
    const u = ix * (px - sx) + iy * (py - sy) + iz * (pz - sz) + slack;
    const v = ix * (qx - sx) + iy * (qy - sy) + iz * (qz - sz) + slack;
    if (u < 0 && v < 0) return false;
    if (u < 0) {
      const t = u / (u - v);
      if (t > lo) lo = t;
    } else if (v < 0) {
      const t = u / (u - v);
      if (t < hi) hi = t;
    }
    if (lo > hi) return false;
  }
  return true;
}

function testOppositeEdges(src: ScalarFacet, dst: ScalarFacet, shared: number, eps: number): boolean {
  if (shared !== 1 || src.i0 === dst.i0 || src.i0 === dst.i1 || src.i0 === dst.i2) {
    if (clipEdgeAgainstTriangle(dst, src.bx, src.by, src.bz, src.cx, src.cy, src.cz, eps)) return true;
  }
  if (shared !== 1 || src.i1 === dst.i0 || src.i1 === dst.i1 || src.i1 === dst.i2) {
    if (clipEdgeAgainstTriangle(dst, src.cx, src.cy, src.cz, src.ax, src.ay, src.az, eps)) return true;
  }
  if (shared !== 1 || src.i2 === dst.i0 || src.i2 === dst.i1 || src.i2 === dst.i2) {
    if (clipEdgeAgainstTriangle(dst, src.ax, src.ay, src.az, src.bx, src.by, src.bz, eps)) return true;
  }
  return false;
}

function trianglesIntersect3D(a: ScalarFacet, b: ScalarFacet): boolean {
  let shared = 0;
  if (a.i0 === b.i0 || a.i0 === b.i1 || a.i0 === b.i2) shared++;
  if (a.i1 === b.i0 || a.i1 === b.i1 || a.i1 === b.i2) shared++;
  if (a.i2 === b.i0 || a.i2 === b.i1 || a.i2 === b.i2) shared++;
  if (shared >= 2) {
    if (shared === 3) return true;
    const dx = a.nx + b.nx, dy = a.ny + b.ny, dz = a.nz + b.nz;
    return Math.sqrt(dx * dx + dy * dy + dz * dz) <= CONTACT;
  }
  const eps = a.eps < b.eps ? a.eps : b.eps;
  return testOppositeEdges(a, b, shared, eps) || testOppositeEdges(b, a, shared, eps);
}

function hasIntersectionsFlat(vertices: readonly number[], indices: readonly number[]): boolean {
  const faceCount = indices.length / 3;
  const faces = new Array<ScalarFacet>(faceCount);
  for (let f = 0; f < faceCount; f++) {
    const o = f * 3;
    faces[f] = makeScalarFacet(vertices, indices[o]!, indices[o + 1]!, indices[o + 2]!);
  }
  function build(start: number, end: number): Bounds {
    const first = faces[start]!;
    let lo0 = first.lo0, lo1 = first.lo1, lo2 = first.lo2;
    let hi0 = first.hi0, hi1 = first.hi1, hi2 = first.hi2;
    for (let i = start + 1; i < end; i++) {
      const f = faces[i]!;
      if (f.lo0 < lo0) lo0 = f.lo0;
      if (f.lo1 < lo1) lo1 = f.lo1;
      if (f.lo2 < lo2) lo2 = f.lo2;
      if (f.hi0 > hi0) hi0 = f.hi0;
      if (f.hi1 > hi1) hi1 = f.hi1;
      if (f.hi2 > hi2) hi2 = f.hi2;
    }
    if (end - start <= 8) return { lo0, lo1, lo2, hi0, hi1, hi2, start, end };
    const sx = hi0 - lo0, sy = hi1 - lo1, sz = hi2 - lo2;
    const d = sy > sx ? (sz > sy ? 2 : 1) : (sz > sx ? 2 : 0);
    const ordered = faces.slice(start, end);
    if (d === 0) ordered.sort((a, b) => (a.lo0 + a.hi0) - (b.lo0 + b.hi0));
    else if (d === 1) ordered.sort((a, b) => (a.lo1 + a.hi1) - (b.lo1 + b.hi1));
    else ordered.sort((a, b) => (a.lo2 + a.hi2) - (b.lo2 + b.hi2));
    for (let i = start; i < end; i++) faces[i] = ordered[i - start]!;
    const mid = (start + end) >> 1;
    return { lo0, lo1, lo2, hi0, hi1, hi2, start, end, left: build(start, mid), right: build(mid, end) };
  }
  function intersects(node: Bounds, a: ScalarFacet, i: number): boolean {
    if (
      node.end <= i + 1 ||
      a.hi0 + CONTACT < node.lo0 || node.hi0 + CONTACT < a.lo0 ||
      a.hi1 + CONTACT < node.lo1 || node.hi1 + CONTACT < a.lo1 ||
      a.hi2 + CONTACT < node.lo2 || node.hi2 + CONTACT < a.lo2
    ) return false;
    if (node.left) return intersects(node.left, a, i) || intersects(node.right!, a, i);
    for (let j = node.start > i + 1 ? node.start : i + 1; j < node.end; j++) {
      const b = faces[j]!;
      if (
        a.hi0 + CONTACT >= b.lo0 && b.hi0 + CONTACT >= a.lo0 &&
        a.hi1 + CONTACT >= b.lo1 && b.hi1 + CONTACT >= a.lo1 &&
        a.hi2 + CONTACT >= b.lo2 && b.hi2 + CONTACT >= a.lo2 &&
        trianglesIntersect3D(a, b)
      ) return true;
    }
    return false;
  }
  const root = build(0, faceCount);
  for (let i = 0; i < faceCount; i++) {
    if (intersects(root, faces[i]!, i)) return true;
  }
  return false;
}

const RAY_DIRS: readonly (readonly [number, number, number])[] = [
  [1, Math.SQRT2, Math.sqrt(3)],
  [-Math.sqrt(5), 1, Math.sqrt(7)],
  [Math.sqrt(11), -Math.sqrt(13), 1],
];

// Same deterministic ray retries as the Rust kernel, including edge hits.
function shellContainsFlat(
  vertices: readonly number[],
  indices: readonly number[],
  shell: Shell,
  px: number, py: number, pz: number,
): boolean {
  const eps = 1e-10;
  const faces = shell.faces;
  ray: for (let r = 0; r < RAY_DIRS.length; r++) {
    const dir = RAY_DIRS[r]!;
    const dx = dir[0], dy = dir[1], dz = dir[2];
    let inside = false;
    for (let fi = 0; fi < faces.length; fi++) {
      const base = faces[fi]! * 3;
      const o0 = indices[base]! * 3, o1 = indices[base + 1]! * 3, o2 = indices[base + 2]! * 3;
      const ax = vertices[o0]!, ay = vertices[o0 + 1]!, az = vertices[o0 + 2]!;
      const ex = vertices[o1]! - ax, ey = vertices[o1 + 1]! - ay, ez = vertices[o1 + 2]! - az;
      const fx = vertices[o2]! - ax, fy = vertices[o2 + 1]! - ay, fz = vertices[o2 + 2]! - az;
      const pvx = dy * fz - dz * fy, pvy = dz * fx - dx * fz, pvz = dx * fy - dy * fx;
      const det = ex * pvx + ey * pvy + ez * pvz;
      const cx = ey * fz - ez * fy, cy = ez * fx - ex * fz, cz = ex * fy - ey * fx;
      if (Math.abs(det) <= 1e-14 * Math.sqrt(cx * cx + cy * cy + cz * cz)) continue;
      const invDet = 1 / det;
      const dlx = px - ax, dly = py - ay, dlz = pz - az;
      const u = (dlx * pvx + dly * pvy + dlz * pvz) * invDet;
      if (u < -eps || u > 1 + eps) continue;
      const qx = dly * ez - dlz * ey, qy = dlz * ex - dlx * ez, qz = dlx * ey - dly * ex;
      const v = (dx * qx + dy * qy + dz * qz) * invDet;
      if (v < -eps || u + v > 1 + eps) continue;
      const t = (fx * qx + fy * qy + fz * qz) * invDet;
      if (t < -eps) continue;
      if (t <= eps || u <= eps || v <= eps || u + v >= 1 - eps) continue ray;
      inside = !inside;
    }
    return inside;
  }
  throw new Error("Ambiguous solid shell containment");
}

function verifyShellsFlat(
  vertices: readonly number[],
  indices: readonly number[],
  edges: Map<number, number>[],
  invalid: string,
): void {
  const faceCount = indices.length / 3;
  // A directed edge maps to its incident face. Walk opposite faces around
  // each vertex; a shorter cycle means the vertex pinches separate fans.
  for (let i = 0; i < edges.length; i++) {
    const ring = edges[i]!;
    const first = ring.values().next().value;
    if (first === undefined || ring.size < 3) throw new Error(invalid);
    let face = first;
    for (let step = 1; step <= ring.size; ++step) {
      const base = face * 3;
      const i0 = indices[base]!, i1 = indices[base + 1]!, i2 = indices[base + 2]!;
      const prev = i0 === i ? i2 : i1 === i ? i0 : i2 === i ? i1 : -1;
      if (prev < 0) throw new Error(invalid);
      const next = ring.get(prev);
      if (next === undefined || (next === first) !== (step === ring.size)) throw new Error(invalid);
      face = next;
    }
  }
  if (hasIntersectionsFlat(vertices, indices)) throw new Error(invalid);
  const shells: Shell[] = [];
  const visited = new Uint8Array(faceCount);
  for (let start = 0; start < faceCount; ++start) {
    if (visited[start]) continue;
    const o0 = indices[start * 3]! * 3;
    const ox = vertices[o0]!, oy = vertices[o0 + 1]!, oz = vertices[o0 + 2]!;
    const shell: Shell = { faces: [start], min: [ox, oy, oz], max: [ox, oy, oz], sixVolume: 0 };
    visited[start] = 1;
    for (let fi = 0; fi < shell.faces.length; fi++) {
      const base = shell.faces[fi]! * 3;
      const i0 = indices[base]!, i1 = indices[base + 1]!, i2 = indices[base + 2]!;
      const a0 = i0 * 3, b0 = i1 * 3, c0 = i2 * 3;
      const ax = vertices[a0]!, ay = vertices[a0 + 1]!, az = vertices[a0 + 2]!;
      const bx = vertices[b0]!, by = vertices[b0 + 1]!, bz = vertices[b0 + 2]!;
      const cx = vertices[c0]!, cy = vertices[c0 + 1]!, cz = vertices[c0 + 2]!;
      const abx = bx - ax, aby = by - ay, abz = bz - az;
      const acx = cx - ax, acy = cy - ay, acz = cz - az;
      shell.sixVolume +=
        (ax - ox) * (aby * acz - abz * acy) +
        (ay - oy) * (abz * acx - abx * acz) +
        (az - oz) * (abx * acy - aby * acx);
      for (let slot = 0; slot < 3; slot++) {
        const vi = slot === 0 ? i0 : slot === 1 ? i1 : i2;
        const vj = slot === 0 ? i1 : slot === 1 ? i2 : i0;
        const next = edges[vj]!.get(vi);
        if (next === undefined) throw new Error(invalid);
        if (!visited[next]) {
          visited[next] = 1;
          shell.faces.push(next);
        }
        const vo = vi * 3;
        const vx = vertices[vo]!, vy = vertices[vo + 1]!, vz = vertices[vo + 2]!;
        if (vx < shell.min[0]) shell.min[0] = vx;
        if (vy < shell.min[1]) shell.min[1] = vy;
        if (vz < shell.min[2]) shell.min[2] = vz;
        if (vx > shell.max[0]) shell.max[0] = vx;
        if (vy > shell.max[1]) shell.max[1] = vy;
        if (vz > shell.max[2]) shell.max[2] = vz;
      }
    }
    if (!Number.isFinite(shell.sixVolume) || Math.abs(shell.sixVolume) <= 6e-12) throw new Error(invalid);
    shells.push(shell);
  }
  for (let s = 0; s < shells.length; s++) {
    const shell = shells[s]!;
    const po = indices[shell.faces[0]! * 3]! * 3;
    const px = vertices[po]!, py = vertices[po + 1]!, pz = vertices[po + 2]!;
    let depth = 0;
    for (let o = 0; o < shells.length; o++) {
      if (o === s) continue;
      const other = shells[o]!;
      if (
        shell.min[0] < other.min[0] || shell.max[0] > other.max[0] ||
        shell.min[1] < other.min[1] || shell.max[1] > other.max[1] ||
        shell.min[2] < other.min[2] || shell.max[2] > other.max[2]
      ) continue;
      if (shellContainsFlat(vertices, indices, other, px, py, pz)) depth++;
    }
    if ((shell.sixVolume < 0) !== (depth % 2 === 1)) throw new Error(invalid);
  }
}

function validateFlatMeshStructure(mesh: CadMesh3D): { vertices: number[]; indices: number[]; vCount: number } {
  if ("positions" in mesh) throw new Error("Use vertices instead of positions");
  const vertices = mesh.vertices;
  if (!Array.isArray(vertices) || vertices.length % 3 !== 0) {
    throw new Error("vertices length must be divisible by 3");
  }
  for (let i = 0; i < vertices.length; i++) {
    if (!Number.isFinite(vertices[i])) throw new Error("vertices must be finite");
  }
  const indices = mesh.indices;
  if (!Array.isArray(indices) || indices.length % 3 !== 0) {
    throw new Error("indices length must be divisible by 3");
  }
  const vCount = vertices.length / 3;
  for (let i = 0; i < indices.length; i++) {
    const v = indices[i]!;
    if (!Number.isFinite(v)) throw new Error("indices must be finite");
    if (!Number.isInteger(v) || v < 0 || v >= vCount) {
      throw new Error("Mesh index out of range or not an integer");
    }
  }
  if (!vCount || !indices.length) throw new Error("mesh must contain at least one triangle");
  if (mesh.normals !== undefined) {
    const normals = mesh.normals;
    if (!Array.isArray(normals) || normals.length % 3 !== 0) {
      throw new Error("normals length must be divisible by 3");
    }
    for (let i = 0; i < normals.length; i++) {
      if (!Number.isFinite(normals[i])) throw new Error("normals must be finite");
    }
    if (normals.length !== vertices.length) throw new Error("Expected one normal per vertex");
  }
  return { vertices, indices, vCount };
}

function fingerprintMesh(vertices: readonly number[], indices: readonly number[]): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < vertices.length; i++) {
    const v = vertices[i]!;
    HASH_F64[0] = v === 0 ? 0 : v;
    const lo = HASH_U32[0]!;
    const hi = HASH_U32[1]!;
    h1 = Math.imul(h1 ^ lo, 0x01000193) >>> 0;
    h1 = Math.imul(h1 ^ hi, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (hi + i), 0x85ebca6b) >>> 0;
    h2 = Math.imul(h2 ^ lo, 0xc2b2ae35) >>> 0;
  }
  for (let i = 0; i < indices.length; i++) {
    const idx = indices[i]!;
    h1 = Math.imul(h1 ^ idx, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (idx + i), 0x85ebca6b) >>> 0;
  }
  return `${vertices.length}:${indices.length}:${h1 >>> 0}:${h2 >>> 0}`;
}

function meshEqualsCached(
  vertices: readonly number[],
  indices: readonly number[],
  entry: VerifiedMeshCacheEntry,
): boolean {
  if (entry.vertices.length !== vertices.length || entry.indices.length !== indices.length) return false;
  for (let i = 0; i < vertices.length; i++) {
    if (vertices[i] !== entry.vertices[i]) return false;
  }
  for (let i = 0; i < indices.length; i++) {
    if (indices[i] !== entry.indices[i]) return false;
  }
  return true;
}

// A closed oriented manifold has exactly one cycle of incident faces at each
// vertex. A repeated outgoing half-edge is bad winding or a non-manifold edge;
// multiple cycles would admit two shells touching only at a pinched vertex.
export function verifyStoredSolidMesh(mesh: CadMesh3D): CadMesh3D {
  const { vertices, indices, vCount } = validateFlatMeshStructure(mesh);
  const canCache = vertices.length + indices.length <= MAX_VERIFIED_MESH_CACHE_ELEMENTS;
  const cacheKey = canCache ? fingerprintMesh(vertices, indices) : "";
  if (canCache) {
    const cached = verifiedMeshCache.get(cacheKey);
    if (cached && meshEqualsCached(vertices, indices, cached)) {
      return {
        ...mesh,
        isWatertight: true,
        volumeMm3: cached.volumeMm3,
        surfaceAreaMm2: cached.surfaceAreaMm2,
        centroid: [cached.centroid[0], cached.centroid[1], cached.centroid[2]],
        bbox: {
          min: [cached.bboxMin[0], cached.bboxMin[1], cached.bboxMin[2]],
          max: [cached.bboxMax[0], cached.bboxMax[1], cached.bboxMax[2]],
        },
      };
    }
  }

  const posIds = new Int32Array(vCount);
  const posTable = new Map<string, number>();
  let nextPosId = 0;
  for (let i = 0; i < vCount; i++) {
    const o = i * 3;
    const x = vertices[o]!, y = vertices[o + 1]!, z = vertices[o + 2]!;
    const pk =
      `${Math.sign(x) * Math.round(Math.abs(x) * 1e7)},` +
      `${Math.sign(y) * Math.round(Math.abs(y) * 1e7)},` +
      `${Math.sign(z) * Math.round(Math.abs(z) * 1e7)}`;
    let pid = posTable.get(pk);
    if (pid === undefined) {
      pid = nextPosId++;
      posTable.set(pk, pid);
    }
    posIds[i] = pid;
  }

  const triangles = new Set<string>();
  const links = new Array<Map<number, number>>(vCount);
  for (let i = 0; i < vCount; i++) links[i] = new Map<number, number>();
  const invalid = "Expected a watertight 2-manifold mesh with consistent winding";

  const ox = vertices[0]!, oy = vertices[1]!, oz = vertices[2]!;
  let minX = ox, minY = oy, minZ = oz;
  let maxX = ox, maxY = oy, maxZ = oz;
  let mx = 0, my = 0, mz = 0;
  let sixVolume = 0, surfaceAreaMm2 = 0;
  const faceCount = indices.length / 3;

  for (let face = 0; face < faceCount; face++) {
    const base = face * 3;
    const i = indices[base]!, j = indices[base + 1]!, k = indices[base + 2]!;
    let k0 = posIds[i]!, k1 = posIds[j]!, k2 = posIds[k]!;
    if (k0 > k1) { const t = k0; k0 = k1; k1 = t; }
    if (k1 > k2) { const t = k1; k1 = k2; k2 = t; }
    if (k0 > k1) { const t = k0; k0 = k1; k1 = t; }
    const tk = `${k0}:${k1}:${k2}`;
    if (triangles.has(tk)) throw new Error(invalid);
    triangles.add(tk);

    const oi = i * 3, oj = j * 3, ok = k * 3;
    const ax = vertices[oi]!, ay = vertices[oi + 1]!, az = vertices[oi + 2]!;
    const ux = vertices[oj]! - ax, uy = vertices[oj + 1]! - ay, uz = vertices[oj + 2]! - az;
    const vx = vertices[ok]! - ax, vy = vertices[ok + 1]! - ay, vz = vertices[ok + 2]! - az;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const twiceArea = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (twiceArea < 1e-12) throw new Error("Degenerate solid mesh triangle");

    const ri = links[i]!; if (ri.has(j)) throw new Error(invalid); ri.set(j, face);
    const rj = links[j]!; if (rj.has(k)) throw new Error(invalid); rj.set(k, face);
    const rk = links[k]!; if (rk.has(i)) throw new Error(invalid); rk.set(i, face);

    surfaceAreaMm2 += twiceArea * 0.5;
    // Divergence theorem in a local frame avoids cancellation for translated parts.
    const dax = ax - ox, day = ay - oy, daz = az - oz;
    const dbx = vertices[oj]! - ox, dby = vertices[oj + 1]! - oy, dbz = vertices[oj + 2]! - oz;
    const dcx = vertices[ok]! - ox, dcy = vertices[ok + 1]! - oy, dcz = vertices[ok + 2]! - oz;
    const det = dax * nx + day * ny + daz * nz;
    sixVolume += det;
    const w = det * 0.25;
    mx += w * (dax + dbx + dcx);
    my += w * (day + dby + dcy);
    mz += w * (daz + dbz + dcz);
  }

  verifyShellsFlat(vertices, indices, links, invalid);

  for (let i = 0; i < vertices.length; i += 3) {
    const x = vertices[i]!, y = vertices[i + 1]!, z = vertices[i + 2]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  const cx = ox + mx / sixVolume;
  const cy = oy + my / sixVolume;
  const cz = oz + mz / sixVolume;
  if (!(sixVolume > 0) || !Number.isFinite(sixVolume) || !Number.isFinite(surfaceAreaMm2) ||
      !Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cz)) {
    throw new Error("Invalid mesh winding or non-positive solid metrics");
  }
  const volumeMm3 = sixVolume / 6;
  if (canCache) {
    if (verifiedMeshCache.size >= MAX_VERIFIED_MESH_CACHE && !verifiedMeshCache.has(cacheKey)) {
      const oldestKey = verifiedMeshCache.keys().next().value;
      if (oldestKey !== undefined) verifiedMeshCache.delete(oldestKey);
    }
    verifiedMeshCache.set(cacheKey, {
      vertices: Float64Array.from(vertices),
      indices: Uint32Array.from(indices),
      volumeMm3,
      surfaceAreaMm2,
      centroid: [cx, cy, cz],
      bboxMin: [minX, minY, minZ],
      bboxMax: [maxX, maxY, maxZ],
    });
  }
  return {
    ...mesh,
    isWatertight: true,
    volumeMm3,
    surfaceAreaMm2,
    centroid: [cx, cy, cz],
    bbox: { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] },
  };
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

function readStoredMeshUnverified(props: Readonly<Record<string, unknown>>): CadMesh3D | undefined {
  for (const candidate of [props.mesh, props.solid]) {
    if (candidate === undefined) continue;
    if (!candidate || typeof candidate !== "object") throw new Error("Invalid stored mesh");
    return candidate as CadMesh3D;
  }
  return undefined;
}

function isCompactedTier2Metrics(props: Readonly<Record<string, unknown>>): Record<string, unknown> | undefined {
  const m = props.metrics;
  if (!m || typeof m !== "object" || Array.isArray(m)) return undefined;
  return (m as Record<string, unknown>).tier === "tier2-occt" ? (m as Record<string, unknown>) : undefined;
}

export function resolveNodeMesh(props: Readonly<Record<string, unknown>>): CadMesh3D | undefined {
  if(props.assembly!==undefined)return resolveAssembly(props).preview;
  const stored = validateStoredMeshes(props);
  if(stored?.exactRecipe!==undefined && JSON.stringify(exactRecipe(props.features,props.variables))!==stored.exactRecipe) throw Error("BREP_STALE_PREVIEW");
  if (props.features === undefined) return stored;
  if (!Array.isArray(props.features)) throw new Error("Invalid features");
  if (!props.features.length) return undefined;
  if (!stored) {
    const compacted = isCompactedTier2Metrics(props);
    if (compacted) {
      if (typeof compacted.exactRecipe === "string" && JSON.stringify(exactRecipe(props.features, props.variables)) !== compacted.exactRecipe) {
        throw Error("BREP_STALE_PREVIEW");
      }
      return undefined; // Never approximate a compacted Tier-2 exact B-Rep with Tier-1
    }
  }
  if (stored?.tier === "tier2-occt" || !hasCadWasm()) return stored;
  const feature = lowerOptionalSolidFeature(props.features, (props.variables ?? {}) as Record<string, number>);
  return feature ? buildKernelSolid(feature) : undefined;
}

/**
 * Lightweight mesh resolver for read-only `foldToJsx` (`get_jsx`) summaries.
 * Skips full BVH self-intersection and shell ray-cast verification so JSX
 * readbacks stay well within `PLUGIN_TIMEOUTS.compileGeometryMs` (150 ms).
 * Validation, compilation, and export paths still use strict `resolveNodeMesh`.
 */
export function resolveNodeMeshForFold(props: Readonly<Record<string, unknown>>): CadMesh3D | undefined {
  if (props.assembly !== undefined) return resolveAssembly(props).preview;
  const stored = readStoredMeshUnverified(props);
  if (stored?.exactRecipe !== undefined && JSON.stringify(exactRecipe(props.features, props.variables)) !== stored.exactRecipe) {
    throw Error("BREP_STALE_PREVIEW");
  }
  if (props.features === undefined) return stored;
  if (!Array.isArray(props.features)) throw new Error("Invalid features");
  if (!props.features.length) return undefined;
  if (!stored) {
    const compacted = isCompactedTier2Metrics(props);
    if (compacted) {
      if (typeof compacted.exactRecipe === "string" && JSON.stringify(exactRecipe(props.features, props.variables)) !== compacted.exactRecipe) {
        throw Error("BREP_STALE_PREVIEW");
      }
      return undefined; // Never approximate a compacted Tier-2 exact B-Rep with Tier-1
    }
  }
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
  revision?: string;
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
      ...(req.revision ? { revision: req.revision } : {}),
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
