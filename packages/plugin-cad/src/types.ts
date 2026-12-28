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
export type CadSheetSize = "A4" | "A3" | "A2" | "A1";
export type CadViewKind = "front" | "top" | "right" | "iso" | "section";
export type CadDofStatus = "fully_constrained" | "under_constrained" | "over_constrained";
export type CadTierPreference = "auto" | "tier1-mit" | "tier2-occt";

export const SHEET_DIMENSIONS_MM: Readonly<Record<CadSheetSize, readonly [number, number]>> = {
  A4: [297, 210],
  A3: [420, 297],
  A2: [594, 420],
  A1: [841, 594],
};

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
  readonly kind: "line" | "arc" | "circle" | "polyline" | "ellipse" | "spline" | "text" | "dimension" | "hatch";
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
  readonly startAngleDeg?: number;
  readonly endAngleDeg?: number;
  readonly points?: ReadonlyArray<{ x: number; y: number; bulge?: number }>;
  readonly closed?: boolean;
  readonly text?: string;
}

export interface CadMesh3D {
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
  readonly analyticalEdges?: ReadonlyArray<{
    readonly id: string;
    readonly points: ReadonlyArray<readonly [number, number, number]>;
  }>;
}

export interface CadSheetProps extends Record<string, unknown> {
  title: string;
  sheetNumber: string;
  sheetSize: CadSheetSize;
  standard: CadStandard;
  scaleRatio: number;
  units: CadUnit;
  ctbProfile: string;
  showHiddenLines: boolean;
  showCenterlines: boolean;
  sourceCode?: string;
  svgPayload?: string;
  colorMappings?: Record<string, IslandColorMappingSpec>;
  entities?: ReadonlyArray<CadEntity2D>;
  views?: ReadonlyArray<CadViewKind>;
  solid?: CadMesh3D;
  features?: ReadonlyArray<Record<string, unknown>>;
  diagnostics?: ReadonlyArray<CadImportDiagnostic>;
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

export interface CadSolidViewProps extends Record<string, unknown> {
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
