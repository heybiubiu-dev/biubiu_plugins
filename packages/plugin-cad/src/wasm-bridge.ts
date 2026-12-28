import type {
  CadEntity2D,
  CadImportDiagnostic,
  CadMesh3D,
  CadStandard,
  CadViewKind,
} from "./types.js";
import { SHEET_DIMENSIONS_MM, type CadSheetSize } from "./types.js";
import { tCad } from "./i18n.js";
import { utf8Decode, utf8Encode } from "./utf8.js";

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

function readResultBuffer(exports: CadWasmExports): Uint8Array {
  const ptr = typeof exports.cad_result_ptr === "function" ? exports.cad_result_ptr() : 0;
  const len = typeof exports.cad_result_len === "function" ? exports.cad_result_len() : 0;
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
  const opBytes = utf8Encode(op);
  const reqBytes = utf8Encode(JSON.stringify(payload ?? {}));
  const opPtr = exports.cad_alloc(opBytes.byteLength);
  const reqPtr = reqBytes.byteLength > 0 ? exports.cad_alloc(reqBytes.byteLength) : 0;
  try {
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
  const ptr = exports.cad_alloc(dwgBytes.byteLength);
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

export function exportDwgViaWasm(drawing: RustCadDrawing, verCode = 2018): Uint8Array {
  const exports = getExports();
  if (typeof exports.cad_alloc !== "function" || typeof exports.cad_dealloc !== "function" || typeof exports.cad_export_dwg_bin !== "function") {
    throw new Error("cad_core_wasm.wasm missing cad_export_dwg_bin export");
  }
  const reqBytes = utf8Encode(JSON.stringify(drawing));
  const ptr = exports.cad_alloc(reqBytes.byteLength);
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

export function exportStlViaWasm(payload: { mesh?: RustSolidMesh; feature?: Record<string, unknown>; name?: string }, ascii = false): Uint8Array {
  const exports = getExports();
  if (typeof exports.cad_alloc !== "function" || typeof exports.cad_dealloc !== "function" || typeof exports.cad_export_stl_bin !== "function") {
    throw new Error("cad_core_wasm.wasm missing cad_export_stl_bin export");
  }
  const reqBytes = utf8Encode(JSON.stringify(payload));
  const ptr = exports.cad_alloc(reqBytes.byteLength);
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

export function export3mfViaWasm(payload: { mesh?: RustSolidMesh; feature?: Record<string, unknown>; name?: string }): Uint8Array {
  const exports = getExports();
  if (typeof exports.cad_alloc !== "function" || typeof exports.cad_dealloc !== "function" || typeof exports.cad_export_3mf_bin !== "function") {
    throw new Error("cad_core_wasm.wasm missing cad_export_3mf_bin export");
  }
  const reqBytes = utf8Encode(JSON.stringify(payload));
  const ptr = exports.cad_alloc(reqBytes.byteLength);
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
  const positions: Array<[number, number, number]> = [];
  for (let i = 0; i + 2 < mesh.vertices.length; i += 3) {
    positions.push([mesh.vertices[i]!, mesh.vertices[i + 1]!, mesh.vertices[i + 2]!]);
  }
  const indices: Array<[number, number, number]> = [];
  for (let i = 0; i + 2 < mesh.indices.length; i += 3) {
    indices.push([mesh.indices[i]!, mesh.indices[i + 1]!, mesh.indices[i + 2]!]);
  }
  const normals: Array<[number, number, number]> = positions.map(() => [0, 0, 1]);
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

/**
 * Normalize either native Rust `SolidFeature` (`{ op: "box" | "cylinder" | "extrude" | "union" | "subtract" | "intersect", ... }`)
 * or high-level plugin feature descriptors into a single Rust `SolidFeature` tree.
 */
export function normalizeSolidFeature(
  raw: Record<string, unknown> | ReadonlyArray<Record<string, unknown>>,
): Record<string, unknown> {
  if (Array.isArray(raw)) {
    if (raw.length === 0) {
      throw new Error("At least one solid feature is required");
    }
    let acc = normalizeSolidFeature(raw[0]!);
    for (let i = 1; i < raw.length; i += 1) {
      const next = raw[i]!;
      const boolOp = next.booleanOp === "subtract" || next.operation === "subtract"
        ? "subtract"
        : next.booleanOp === "intersect" || next.operation === "intersect"
          ? "intersect"
          : "union";
      acc = { op: boolOp, a: acc, b: normalizeSolidFeature(next) };
    }
    return acc;
  }

  const rec = raw as Record<string, unknown>;
  if (typeof rec.op === "string") return rec;
  const kind = String(rec.kind ?? "").toLowerCase();
  if (kind === "box") {
    return {
      op: "box",
      width: Number(rec.width ?? 10),
      depth: Number(rec.depth ?? 10),
      height: Number(rec.height ?? 10),
      center: Array.isArray(rec.center) ? rec.center : [0, 0, 0],
    };
  }
  if (kind === "cylinder") {
    return {
      op: "cylinder",
      radius: Number(rec.radius ?? 5),
      height: Number(rec.height ?? 10),
      segments: Number(rec.segments ?? 24),
      center: Array.isArray(rec.center) ? rec.center : [0, 0, 0],
    };
  }
  if (kind === "extrude") {
    const profile = rec.profile && typeof rec.profile === "object" ? (rec.profile as Record<string, unknown>) : null;
    if (Array.isArray(rec.outer)) {
      return {
        op: "extrude",
        outer: rec.outer,
        holes: Array.isArray(rec.holes) ? rec.holes : [],
        height: Number(rec.height ?? rec.depth ?? 10),
        z0: Number(rec.z0 ?? 0),
      };
    }
    if (profile?.kind === "rect") {
      const w = Number(profile.width ?? 20);
      const h = Number(profile.height ?? 20);
      return {
        op: "extrude",
        outer: [[0, 0], [w, 0], [w, h], [0, h]],
        holes: [],
        height: Number(rec.depth ?? rec.height ?? 10),
        z0: Number(rec.z0 ?? 0),
      };
    }
    return {
      op: "box",
      width: Number(rec.width ?? 40),
      depth: Number(rec.depth ?? 20),
      height: Number(rec.height ?? 10),
      center: [0, 0, 0],
    };
  }
  return {
    op: "box",
    width: Number(rec.width ?? 20),
    depth: Number(rec.depth ?? 20),
    height: Number(rec.height ?? 20),
    center: [0, 0, 0],
  };
}

export function buildSolidViaWasm(req: {
  features: ReadonlyArray<Record<string, unknown>> | Record<string, unknown>;
  variables?: Record<string, number>;
}): CadMesh3D {
  const feature = normalizeSolidFeature(req.features);
  const res = invokeCadWasmJson<{ ok: true; solid: RustSolidBuildResult }>("solid3d.build", { feature });
  return rustSolidToCadMesh(res.solid);
}

export function projectViewsViaWasm(req: {
  solid: CadMesh3D;
  views: ReadonlyArray<CadViewKind>;
  standard: CadStandard;
  sheetSize: string;
  scaleRatio: number;
  title?: string;
  sheetNumber?: string;
  showHiddenLines?: boolean;
  showCenterlines?: boolean;
}): {
  svg: string;
  views: CadViewKind[];
  standard: CadStandard;
  colorMappings: Record<string, Record<string, unknown>>;
  labelsStaggered: number;
} {
  const rustMesh = cadMeshToRustMesh(req.solid);
  const projectedViews: RustProjectedView[] = req.views.map((view) => {
    const pRes = invokeCadWasmJson<{ ok: true; projection: RustProjectedView }>("hlr.project", {
      mesh: rustMesh,
      view,
    });
    return pRes.projection;
  });
  const sizeKey = (req.sheetSize === "A4" || req.sheetSize === "A3" || req.sheetSize === "A2" || req.sheetSize === "A1"
    ? req.sheetSize
    : "A3") as CadSheetSize;
  const [widthMm, heightMm] = SHEET_DIMENSIONS_MM[sizeKey];
  const sheetRes = invokeCadWasmJson<{
    ok: true;
    sheet: {
      svg: string;
      widthMm: number;
      heightMm: number;
      colorMappings: Record<string, { strokeHex: string; strokeWidthMm: number; spotName?: string; cmyk?: [number, number, number, number] }>;
      labelsStaggered: number;
    };
  }>("hlr.emit_svg", {
    title: req.title ?? "Engineering Drawing",
    standard: req.standard,
    widthMm,
    heightMm,
    views: projectedViews,
    titleBlockFields: {
      sheetNumber: req.sheetNumber ?? "CAD-001",
      scale: `1:${req.scaleRatio}`,
      units: "mm",
    },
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

  return {
    svg: sheetRes.sheet.svg,
    views: [...req.views],
    standard: req.standard,
    colorMappings,
    labelsStaggered: sheetRes.sheet.labelsStaggered,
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
    const layer = e.layer ?? "0";
    layerNames.add(layer);
    if (e.kind === "line" && typeof e.x1 === "number" && typeof e.y1 === "number" && typeof e.x2 === "number" && typeof e.y2 === "number") {
      rustEntities.push({ type: "line", handle, layer, start: [e.x1, e.y1], end: [e.x2, e.y2] });
      bump("line");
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
        height: 3.5,
        rotation: 0,
        text: e.text,
        widthFactor: 1,
      });
      bump("text");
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
