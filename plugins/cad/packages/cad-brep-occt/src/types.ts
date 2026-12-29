import type { BrepDiagnostic } from "./diagnostics.js";

/** Pinned metadata for the unmodified upstream Tier-2 OCCT WASM binaries. */
export const TIER2_OCCT_PROVENANCE = {
  license: "LGPL-2.1-only WITH OCCT-exception-1.0",
  replicad: {
    package: "replicad",
    version: "1.2.2",
    license: "MIT",
  },
  replicadOcct: {
    package: "replicad-opencascadejs",
    version: "1.2.1",
    occtVersion: "8.0",
    gitHead: "5e4ad9bb5a35bb9ae0571e91c25fa1897ba0570c",
    filename: "replicad_single.wasm",
    bytes: 22_942_327,
    sha256: "a9335919fa64bfeaee3e241d3139ad134022682429c6688e20d8ca12093d33d9",
    multiFilename: "replicad_multi.wasm",
    multiBytes: 22_475_349,
    multiSha256: "0ef8a780af86de92c4b74a39f27ae6ed9c5c47a7e7003d48331dc3fc196cb70e",
  },
  occtImportJs: {
    package: "occt-import-js",
    version: "0.0.23",
    occtVersion: "7.6.1",
    filename: "occt-import-js.wasm",
    bytes: 7_604_031,
    sha256: "33391fc9d94ea5c869a6718488bf0a9a464222bac9bdc764dfe1690cef281952",
  },
} as const;

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];
export type StepSchema = "AP214" | "AP242";
export type HlrViewName = "front" | "back" | "top" | "bottom" | "left" | "right" | "iso";
export type BrepWasmSource = "user-override" | "cache" | "bundled" | "memory" | "none";

export interface BrepLoadedBinary {
  bytes: Uint8Array;
  source: Exclude<BrepWasmSource, "none">;
  location?: string;
}

export interface BrepWasmLoader {
  loadReplicadWasm(): Promise<BrepLoadedBinary | null>;
  loadOcctImportWasm(): Promise<BrepLoadedBinary | null>;
  /** Optional hook to supply custom JS glue path; normally resolved from installed companion package. */
  allowUnverifiedOverride?: boolean;
}

export interface BrepMeshOptions {
  tolerance?: number;
  angularTolerance?: number;
  /** Maximum byte size accepted for imported STEP/IGES/BREP files (default 64 MiB). */
  maxInputBytes?: number;
  /** Maximum allowed triangle count before memory guard emits BREP_MEMORY_GUARD (default 2_000_000). */
  maxTriangles?: number;
}

export interface BrepMeshFaceGroup {
  faceId: number;
  startIndex: number;
  indexCount: number;
  color?: [number, number, number];
}

export interface BrepMeshResult {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  vertexCount: number;
  triangleCount: number;
  faceGroups: BrepMeshFaceGroup[];
}

export interface BrepManifoldInteropMesh {
  numProp: 3;
  vertProperties: Float32Array;
  triVerts: Uint32Array;
}

export type BrepCurveType =
  | "line"
  | "circle"
  | "ellipse"
  | "hyperbola"
  | "parabola"
  | "bezier"
  | "bspline"
  | "offset"
  | "other";

export interface BrepEdgeCurve {
  id: number;
  curveType: BrepCurveType;
  closed: boolean;
  lengthMm: number;
  /** Interleaved XYZ coordinates in millimeters along the analytical edge curve. */
  points: Float32Array;
  radiusMm?: number;
  centerMm?: Vec3;
}

export interface BrepSolidMetrics {
  volumeMm3: number;
  surfaceAreaMm2: number;
  centroidMm: Vec3;
  bboxMinMm: Vec3;
  bboxMaxMm: Vec3;
  isValid: boolean;
  isWatertight: boolean;
  solidCount: number;
  faceCount: number;
  edgeCount: number;
}

export type BrepEdgeSelector =
  | { kind: "all" }
  | { kind: "vertical" }
  | { kind: "horizontal" }
  | { kind: "parallelTo"; axis: "X" | "Y" | "Z" }
  | { kind: "atZ"; zMm: number; toleranceMm?: number }
  | { kind: "inPlane"; plane: "XY" | "XZ" | "YZ"; offsetMm?: number }
  | { kind: "indices"; indices: number[] };

export type BrepFaceSelector =
  | { kind: "inPlane"; plane: "XY" | "XZ" | "YZ"; offsetMm?: number }
  | { kind: "atZ"; zMm: number; toleranceMm?: number }
  | { kind: "atX"; xMm: number; toleranceMm?: number }
  | { kind: "atY"; yMm: number; toleranceMm?: number }
  | { kind: "normal"; direction: Vec3; tolerance?: number }
  | { kind: "indices"; indices: number[] };

export type BrepSketchSegment =
  | { kind: "line"; to: Vec2 }
  | { kind: "arc"; to: Vec2; via: Vec2 }
  | { kind: "arcBulge"; to: Vec2; bulge: number };

export interface BrepSketchLoop {
  start: Vec2;
  segments: BrepSketchSegment[];
}

export type BrepSolidOp =
  | { kind: "box"; widthMm: number; depthMm: number; heightMm: number; centered?: boolean }
  | { kind: "cylinder"; radiusMm: number; heightMm: number; locationMm?: Vec3; direction?: Vec3 }
  | { kind: "cone"; rBottomMm: number; rTopMm: number; heightMm: number; centerMm?: Vec3 }
  | { kind: "sphere"; radiusMm: number; centerMm?: Vec3 }
  | {
      kind: "extrude";
      profile: BrepSketchLoop;
      holes?: BrepSketchLoop[];
      heightMm: number;
      plane?: "XY" | "XZ" | "YZ";
      planeOffsetMm?: number;
    }
  | {
      kind: "revolve";
      profile: BrepSketchLoop;
      angleDeg?: number;
      axisOriginMm?: Vec3;
      axisDirection?: Vec3;
    }
  | { kind: "union"; left: BrepSolidOp; right: BrepSolidOp }
  | { kind: "subtract"; left: BrepSolidOp; right: BrepSolidOp }
  | { kind: "intersect"; left: BrepSolidOp; right: BrepSolidOp }
  | { kind: "translate"; shape: BrepSolidOp; offsetMm: Vec3 }
  | { kind: "rotate"; shape: BrepSolidOp; angleDeg: number; axisOriginMm?: Vec3; axisDirection?: Vec3 }
  | { kind: "transform"; shape: BrepSolidOp; matrix: readonly number[] }
  | { kind: "mirror"; shape: BrepSolidOp; plane: "XY" | "XZ" | "YZ"; offsetMm?: number }
  | { kind: "fillet"; shape: BrepSolidOp; radiusMm: number; edges?: BrepEdgeSelector }
  | { kind: "chamfer"; shape: BrepSolidOp; distanceMm: number; edges?: BrepEdgeSelector }
  | { kind: "shell"; shape: BrepSolidOp; thicknessMm: number; openFaces?: BrepFaceSelector; outward?: boolean };

export interface BrepAssemblyOccurrenceSpec {
  path: string;
  ref: string;
  /** Row-major 3x4 (12 elements) or 4x4 (16 elements) orthonormal SE(3) rigid transform matrix. */
  matrix: readonly number[];
}

export interface BrepAssemblyInterferenceInput {
  definitions: Record<string, BrepSolidOp>;
  occurrences: readonly BrepAssemblyOccurrenceSpec[];
  pairs: readonly (readonly [number, number])[];
  /** Penetration volume threshold in mm^3 (default 1e-6). */
  thresholdMm3?: number;
}

export interface BrepAssemblyClash {
  pathA: string;
  pathB: string;
  volumeMm3: number;
}

export interface BrepAssemblyInterferenceResult {
  ok: true;
  clashes: BrepAssemblyClash[];
  pairCount: number;
  testedPairCount: number;
  diagnostics: BrepDiagnostic[];
  engine: BrepEngineMeta;
}

export interface BrepHlrProjectionResult {
  view: HlrViewName;
  visibleSvgPath: string;
  hiddenSvgPath: string;
  visibleSvg: string;
  hiddenSvg: string;
  combinedSvg: string;
  bboxMm: { minX: number; minY: number; maxX: number; maxY: number };
}

export interface BrepEngineMeta {
  tier: "tier2-occt";
  kernel: "replicad-opencascadejs" | "occt-import-js";
  occtVersion: string;
  wasmSha256: string;
  wasmSource: Exclude<BrepWasmSource, "none">;
  wasmVerified: boolean;
  license: "LGPL-2.1-only WITH OCCT-exception-1.0";
}

export interface BrepSolidResult {
  ok: true;
  mesh: BrepMeshResult;
  manifoldInterop: BrepManifoldInteropMesh;
  edges: BrepEdgeCurve[];
  metrics: BrepSolidMetrics;
  stepData?: string;
  stepSchema?: StepSchema;
  hlr?: BrepHlrProjectionResult[];
  diagnostics: BrepDiagnostic[];
  engine: BrepEngineMeta;
}

export interface BrepFailureResult {
  ok: false;
  diagnostics: BrepDiagnostic[];
  engine?: BrepEngineMeta;
}

export type BrepResult = BrepSolidResult | BrepFailureResult;

export interface BrepStepExportResult {
  ok: true;
  stepData: string;
  schema: StepSchema;
  bytes: number;
  metrics: BrepSolidMetrics;
  diagnostics: BrepDiagnostic[];
  engine: BrepEngineMeta;
}

export interface BrepHlrBatchResult {
  ok: true;
  projections: BrepHlrProjectionResult[];
  diagnostics: BrepDiagnostic[];
  engine: BrepEngineMeta;
}

export interface BrepWasmModuleStatus {
  available: boolean;
  source: BrepWasmSource;
  location?: string;
  bytes?: number;
  sha256?: string;
  expectedSha256: string;
  verified: boolean;
}

export interface BrepWasmStatus {
  available: boolean;
  replicad: BrepWasmModuleStatus;
  occtImport: BrepWasmModuleStatus;
  diagnostics: BrepDiagnostic[];
}

export interface BrepBuildOptions extends BrepMeshOptions {
  exportStep?: StepSchema | boolean;
  projectViews?: HlrViewName[];
  includeEdges?: boolean;
}
