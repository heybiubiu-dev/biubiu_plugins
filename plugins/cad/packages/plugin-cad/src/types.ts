import { validDrawingSectionPlane, isValidViewIdent, type CadDimensionTolerance } from "@heybiubiu/cad-dsl";
import type { IslandColorMappingSpec } from "@biubiu/plugin-sdk";

export type CadLocale =
  | "en"
  | "zh-CN"
  | "zh-TW"
  | "ja"
  | "fr"
  | "es"
  | "pt-BR"
  | "cs"
  | "id";

export type CadUnit = "mm" | "cm" | "m" | "in";
export type CadStandard = "ISO" | "GB" | "ASME";
export type CadSheetSize = "A4" | "A3" | "A2" | "A1" | "A0";
export type CadOrientation = "landscape" | "portrait";
const VIEW_KINDS = ["front", "top", "right", "left", "back", "bottom", "iso", "section"] as const;
export type CadViewKind = typeof VIEW_KINDS[number];
export function isViewKind(value: unknown): value is CadViewKind {
  return VIEW_KINDS.some((v) => v === value);
}
export type CadDofStatus = "fully_constrained" | "under_constrained" | "over_constrained";
export type CadTierPreference = "auto" | "tier1-mit" | "tier2-occt";

export const SHEET_DIMENSIONS_MM: Readonly<Record<CadSheetSize, readonly [number, number]>> = {
  A4: [297, 210],
  A3: [420, 297],
  A2: [594, 420],
  A1: [841, 594],
  A0: [1189, 841],
};

export function sheetDimensions(size: CadSheetSize, orientation: CadOrientation = "landscape"): readonly [number, number] {
  if (!Object.hasOwn(SHEET_DIMENSIONS_MM, size) || (orientation !== "landscape" && orientation !== "portrait")) {
    throw new RangeError("Invalid paper size or orientation");
  }
  const [w, h] = SHEET_DIMENSIONS_MM[size];
  return orientation === "portrait" ? [h, w] : [w, h];
}

export interface CadViewSpec {
  sectionPlane?: SectionPlane;
  kind: CadViewKind;
  sourceFeatureId?: string;
  label?: string;
  scaleRatio?: number;
  originMm?: { x: number; y: number };
  showHiddenLines?: boolean;
  showCenterlines?: boolean;
  showCenterLines?: boolean;
}

function validScale(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && value > 0 && Number.isFinite(value) && Number.isFinite(1/value));
}

export function sheetOptions({ size = "A3", sheetSize = size, orientation = "landscape", views, viewSpecs, scaleRatio }: Record<string, unknown>) {
  if (!validScale(scaleRatio) || typeof size !== "string" || !Object.hasOwn(SHEET_DIMENSIONS_MM,size)) return null;
  if (viewSpecs !== undefined && (!Array.isArray(viewSpecs) || !viewSpecs.every(v =>
    v && typeof v === "object" && !Array.isArray(v) && isViewKind(v.kind) && validScale(v.scaleRatio) &&
    (v.sectionPlane === undefined || (v.kind === "section" && validDrawingSectionPlane(v.sectionPlane))) &&
    (v.sourceFeatureId === undefined || isValidViewIdent(v.sourceFeatureId)) &&
    (v.originMm === undefined || (Number.isFinite(v.originMm?.x) && Number.isFinite(v.originMm?.y))) &&
    [v.showHiddenLines, v.showCenterlines, v.showCenterLines].every(f => f === undefined || typeof f === "boolean")
  ))) return null;
  const specs = viewSpecs as CadViewSpec[] | undefined;
  if (specs?.length && views === undefined) views = specs.map(v => v.kind);
  if (typeof sheetSize !== "string" || !Object.hasOwn(SHEET_DIMENSIONS_MM, sheetSize) ||
      (orientation !== "portrait" && orientation !== "landscape") ||
      (views !== undefined && (!Array.isArray(views) || !views.every(isViewKind)))) return null;
  if (specs?.length && (!Array.isArray(views) || views.length !== specs.length ||
      specs.some((s,i) => s.kind !== (views as unknown[])[i]))) return null;
  return {
    ...(specs?.length && { viewSpecs: specs }),
    sheetSize: sheetSize as CadSheetSize, orientation: orientation as CadOrientation,
    views: (views?.length ? views : ["front", "top", "right", "iso"]) as CadViewKind[],
  };
}

export interface CadImportDiagnostic {
  readonly code: string;
  readonly severity: "info" | "warn" | "error";
  readonly entityType?: string;
  readonly handle?: string;
  readonly layer?: string;
  readonly message: string;
  readonly messageKey?: string;
  readonly messageParams?: Record<string, string | number>;
}

export interface CadPoint2D {
  readonly id?: string;
  readonly x: number;
  readonly y: number;
  readonly fixed?: boolean;
}

export interface CadEntity2D {
  readonly id: string;
  readonly kind: "point" | "line" | "arc" | "circle" | "polyline" | "ellipse" | "spline" | "text" | "dimension" | "hatch";
  readonly layer?: string;
  readonly p1?: string;
  readonly p2?: string;
  readonly start?: string;
  readonly end?: string;
  readonly center?: string;
  readonly radius?: number;
  readonly x1?: number;
  readonly y1?: number;
  readonly x2?: number;
  readonly y2?: number;
  readonly cx?: number;
  readonly cy?: number;
  readonly r?: number;
  readonly rotationDeg?: number;
  readonly startAngleDeg?: number;
  readonly endAngleDeg?: number;
  readonly points?: ReadonlyArray<{ x: number; y: number; bulge?: number }>;
  readonly closed?: boolean;
  readonly text?: string;
  readonly textAt?: CadPoint2D;
  readonly heightMm?: number;
  readonly construction?: boolean;
  readonly flags?: number;
  readonly definition?: CadPoint2D;
  readonly p15?: CadPoint2D;
  readonly p16?: CadPoint2D;
  readonly dimKind?: string;
  readonly dimRotationDeg?: number;
  readonly ordinateX?: boolean;
  readonly measurement?: number;
  readonly tolerance?: CadDimensionTolerance;
  readonly pattern?: string;
  readonly scale?: number;
  readonly loops?: ReadonlyArray<ReadonlyArray<CadPoint2D>>;
}

export function entityLayer(e: Pick<CadEntity2D, "layer" | "construction">) {
  return e.construction && (!e.layer || e.layer === "0") ? "CONSTRUCTION" : e.layer ?? "0";
}

export function entityIsVisible(e: CadEntity2D, options: {showHiddenLines?: boolean; showCenterlines?: boolean}) {
  const layer = entityLayer(e).toUpperCase();
  return !(layer.includes("CENTER") && options.showCenterlines === false ||
    layer.includes("HIDDEN") && options.showHiddenLines === false);
}

export interface CadMesh3D {
  readonly normals?: number[];
  readonly vertices: number[]; // flat [x0,y0,z0,...]
  readonly indices: number[]; // flat [i0,i1,i2,...]
  readonly volumeMm3: number;
  readonly surfaceAreaMm2: number;
  readonly centroid: readonly [number, number, number];
  readonly bbox: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
  readonly isWatertight: boolean;
  readonly tier: "tier1-mit" | "tier2-occt";
  readonly exactRecipe?: string;
  readonly analyticalEdges?: ReadonlyArray<{
    readonly id: string;
    readonly points: ReadonlyArray<readonly [number, number, number]>;
  }>;
}

export interface CadSketchSolveSummary {
  readonly sketchId: string;
  readonly status: CadDofStatus;
  readonly dof: number;
  readonly maxResidual: number;
  readonly converged: boolean;
  readonly conflictingConstraintIds?: readonly string[];
  readonly redundantConstraintIds?: readonly string[];
}

export interface CadTileBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface CadTileGridInfo {
  readonly row: number;
  readonly col: number;
  readonly rows: number;
  readonly cols: number;
  readonly tileWidthMm: number;
  readonly tileHeightMm: number;
}

export interface CadSheetProps extends Record<string, unknown> {
  partId?: string;
  title: string;
  sheetNumber: string;
  material?: string;
  revision?: string;
  verificationSummary?: string;
  sheetSize: CadSheetSize;
  orientation: CadOrientation;
  standard: CadStandard;
  scaleRatio: number;
  units: CadUnit;
  ctbProfile: string;
  showHiddenLines: boolean;
  showCenterlines: boolean;
  sourceCode?: string;
  sourceSheet?: unknown;
  tileId?: string;
  tileBounds?: CadTileBounds;
  tileGrid?: CadTileGridInfo;
  compactPaths?: boolean;
  entityCount?: number;
  variables?: Record<string, number>;
  colorMappings?: Record<string, IslandColorMappingSpec>;
  entities?: ReadonlyArray<CadEntity2D>;
  views?: ReadonlyArray<CadViewKind>;
  viewSpecs?: ReadonlyArray<CadViewSpec>;
  solid?: CadMesh3D;
  viewFeatureBodies?: Record<string, Record<string, unknown>>;
  features?: ReadonlyArray<Record<string, unknown>>;
  diagnostics?: ReadonlyArray<CadImportDiagnostic>;
  sketchSolves?: ReadonlyArray<CadSketchSolveSummary>;
}

export interface CadSketchProps extends Record<string, unknown> {
  name: string;
  units: CadUnit;
  dofStatus: CadDofStatus;
  remainingDof?: number;
  residualMm?: number;
  conflictIds?: readonly string[];
  offsetMm: number;
  points?: ReadonlyArray<CadPoint2D>;
  entities?: ReadonlyArray<CadEntity2D>;
  constraints?: ReadonlyArray<Record<string, unknown>>;
  sourceCode?: string;
}

export interface SectionPlane {
  point: readonly [number, number, number];
  normal: readonly [number, number, number];
}

export interface CadSolidViewProps extends Record<string, unknown> {
  partId?: string;
  name: string;
  units: CadUnit;
  viewMode: CadViewKind;
  projection: "perspective" | "orthographic";
  showEdges: boolean;
  tierPreference: CadTierPreference;
  features?: ReadonlyArray<Record<string, unknown>>;
  variables?: Record<string, number>;
  mesh?: CadMesh3D;
  sourceCode?: string;
  sectionPlane?: SectionPlane;
  yawDeg?: number;
  pitchDeg?: number;
  distance?: number;
}

export interface Tier2AvailabilityStatus {
  readonly available: boolean;
  readonly license: "LGPL-2.1-only WITH OCCT-exception-1.0";
  readonly packageName: "@heybiubiu/cad-brep-occt";
  readonly reason?: string;
  readonly sha256?: string;
}

export interface CadColorMappingTable {
  readonly [layerOrStroke: string]: IslandColorMappingSpec;
}

export const DEFAULT_CAD_CMYK_COLOR_MAPPINGS: Record<string, IslandColorMappingSpec> = {
  "#0F172A": { colorSpace: "cmyk", cmyk: [0.2, 0.1, 0, 0.95], overprint: false },
  "#1E293B": { colorSpace: "cmyk", cmyk: [0.3, 0.2, 0.05, 0.85], overprint: false },
  "#475569": { colorSpace: "cmyk", cmyk: [0.4, 0.25, 0.1, 0.6], overprint: false },
  "#94A3B8": { colorSpace: "cmyk", cmyk: [0.2, 0.12, 0.05, 0.3], overprint: false },
  "#0284C7": { colorSpace: "spot", spotName: "CAD_CENTERLINE", tint: 1, overprint: false },
  "#DC2626": { colorSpace: "spot", spotName: "DIE_CUT", tint: 1, overprint: true },
  "#059669": { colorSpace: "spot", spotName: "CAD_DIMENSION", tint: 1, overprint: false },
  "#D97706": { colorSpace: "spot", spotName: "CREASE", tint: 1, overprint: true },
  "LAYER_VISIBLE": { colorSpace: "cmyk", cmyk: [0, 0, 0, 1], overprint: false },
  "LAYER_HIDDEN": { colorSpace: "cmyk", cmyk: [0.35, 0.25, 0.1, 0.55], overprint: false },
  "LAYER_CENTER": { colorSpace: "spot", spotName: "CAD_CENTERLINE", tint: 1, overprint: false },
  "LAYER_DIM": { colorSpace: "cmyk", cmyk: [0.85, 0.3, 0, 0.15], overprint: false },
  "LAYER_CUT": { colorSpace: "spot", spotName: "DIE_CUT", tint: 1, overprint: true },
};
