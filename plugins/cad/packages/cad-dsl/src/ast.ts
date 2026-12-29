import type { CadAngleUnit, CadLengthUnit } from "./units.js";

export type CadScalarExpr = number | string;

export interface Point2D {
  readonly x: number;
  readonly y: number;
}

export interface Point2DExpr {
  readonly x: CadScalarExpr;
  readonly y: CadScalarExpr;
}

export interface PolylineVertex2D {
  readonly x: CadScalarExpr;
  readonly y: CadScalarExpr;
  readonly bulge?: CadScalarExpr;
}

export interface Point3D {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface BBox2D {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface CadVariableDef {
  readonly value: number | boolean | string;
  readonly unit?: CadLengthUnit | CadAngleUnit | "scalar" | "count" | "none";
  readonly min?: number;
  readonly max?: number;
  readonly description?: string;
  readonly i18nKey?: string;
}

export type CadLineType =
  | "continuous"
  | "dashed"
  | "hidden"
  | "center"
  | "phantom";

export const STANDARD_LINE_WEIGHTS_MM: readonly number[] = [
  0.13, 0.18, 0.25, 0.35, 0.5, 0.7, 1.0, 1.4, 2.0,
];

export interface CadLayer {
  readonly id: string;
  readonly name: string;
  readonly colorToken?: string;
  readonly colorHex?: string;
  readonly lineType?: CadLineType;
  readonly lineWeightMm?: number;
  readonly visible?: boolean;
  readonly locked?: boolean;
  readonly printable?: boolean;
  readonly spotColor?: string;
}

export type SketchPlanePreset = "XY" | "XZ" | "YZ";

export interface CustomSketchPlane {
  readonly origin: Point3D;
  readonly normal: Point3D;
  readonly xAxis: Point3D;
}

export type SketchPlane = SketchPlanePreset | CustomSketchPlane;

export type SketchEntity2D =
  | {
      readonly kind: "point";
      readonly id: string;
      readonly p: Point2DExpr;
      readonly construction?: boolean;
      readonly layer?: string;
    }
  | {
      readonly kind: "line";
      readonly id: string;
      readonly start: Point2DExpr;
      readonly end: Point2DExpr;
      readonly construction?: boolean;
      readonly layer?: string;
    }
  | {
      readonly kind: "arc";
      readonly id: string;
      readonly center: Point2DExpr;
      readonly radius: CadScalarExpr;
      readonly startAngleDeg: CadScalarExpr;
      readonly endAngleDeg: CadScalarExpr;
      readonly construction?: boolean;
      readonly layer?: string;
    }
  | {
      readonly kind: "circle";
      readonly id: string;
      readonly center: Point2DExpr;
      readonly radius: CadScalarExpr;
      readonly construction?: boolean;
      readonly layer?: string;
    }
  | {
      readonly kind: "ellipse";
      readonly id: string;
      readonly center: Point2DExpr;
      readonly rx: CadScalarExpr;
      readonly ry: CadScalarExpr;
      readonly rotationDeg?: CadScalarExpr;
      readonly construction?: boolean;
      readonly layer?: string;
    }
  | {
      readonly kind: "polyline";
      readonly id: string;
      readonly vertices: readonly PolylineVertex2D[];
      readonly closed: boolean;
      readonly construction?: boolean;
      readonly layer?: string;
    }
  | {
      readonly kind: "rect";
      readonly id: string;
      readonly origin: Point2DExpr;
      readonly width: CadScalarExpr;
      readonly height: CadScalarExpr;
      readonly cornerRadius?: CadScalarExpr;
      readonly construction?: boolean;
      readonly layer?: string;
    }
  | {
      readonly kind: "spline";
      readonly id: string;
      readonly controlPoints: readonly Point2DExpr[];
      readonly degree?: CadScalarExpr;
      readonly closed?: boolean;
      readonly construction?: boolean;
      readonly layer?: string;
    }
  | {
      readonly kind: "text";
      readonly id: string;
      readonly position: Point2DExpr;
      readonly content: string;
      readonly construction?: boolean;
      readonly heightMm: CadScalarExpr;
      readonly rotationDeg?: CadScalarExpr;
      readonly layer?: string;
    };

export type SketchConstraintKind =
  | "coincident"
  | "horizontal"
  | "vertical"
  | "parallel"
  | "perpendicular"
  | "tangent"
  | "concentric"
  | "equal"
  | "distance"
  | "angle"
  | "symmetric"
  | "fixed"
  | "radius"
  | "diameter";

export interface SketchConstraint {
  readonly id: string;
  readonly kind: SketchConstraintKind;
  readonly refs: readonly string[];
  readonly value?: CadScalarExpr;
  readonly valueDeg?: CadScalarExpr;
  readonly axisRef?: string;
}

export type SketchDofStatus =
  | "fully_constrained"
  | "under_constrained"
  | "over_constrained"
  | "unknown";

export interface CadSketch {
  readonly offsetMm?: CadScalarExpr;
  readonly id: string;
  readonly plane: SketchPlane;
  readonly entities: readonly SketchEntity2D[];
  readonly constraints: readonly SketchConstraint[];
  readonly layer?: string;
  readonly dofStatus?: SketchDofStatus;
  readonly dofCount?: number;
  readonly residualMm?: number;
  readonly conflictingConstraintIds?: readonly string[];
  readonly closedProfileIds?: readonly string[];
  readonly expectedClosed?: boolean;
}

export interface CadBlockDef {
  readonly id: string;
  readonly name: string;
  readonly basePoint?: Point2DExpr;
  readonly entities: readonly SketchEntity2D[];
  readonly attributes?: readonly string[];
}

export interface CadBlockInsert {
  readonly id: string;
  readonly blockId: string;
  readonly position: Point2DExpr;
  readonly rotationDeg?: CadScalarExpr;
  readonly scaleX?: CadScalarExpr;
  readonly scaleY?: CadScalarExpr;
  readonly layer?: string;
  readonly attributes?: Readonly<Record<string, string>>;
}

export interface CadHatch {
  readonly id: string;
  readonly pattern: string;
  readonly boundaryLoops: readonly (readonly Point2DExpr[])[];
  readonly angleDeg?: CadScalarExpr;
  readonly scale?: CadScalarExpr;
  readonly layer?: string;
  readonly sketchId?: string;
}

export type CadDraftingStandard = "ISO" | "GB" | "ASME";

export type CadDimensionKind =
  | "linear"
  | "aligned"
  | "radius"
  | "diameter"
  | "angular"
  | "ordinate";

export interface CadDimensionTolerance {
  readonly plusMm?: number;
  readonly minusMm?: number;
  readonly fitClass?: string;
}

export interface CadDimension {
  readonly id: string;
  readonly kind: CadDimensionKind;
  readonly axis?: "x" | "y";
  readonly rotationDeg?: CadScalarExpr;
  readonly anchorPoints: readonly Point2DExpr[];
  readonly textPos: Point2DExpr;
  readonly value?: CadScalarExpr;
  readonly textHeightMm?: CadScalarExpr;
  readonly textOverride?: string;
  readonly leaderPoints?: readonly Point2DExpr[];
  readonly tolerance?: CadDimensionTolerance;
  readonly standard?: CadDraftingStandard;
  readonly layer?: string;
  readonly sheetId?: string;
  readonly viewId?: string;
}

export type GdtCharacteristic =
  | "flatness"
  | "straightness"
  | "circularity"
  | "cylindricity"
  | "profile_line"
  | "profile_surface"
  | "parallelism"
  | "perpendicularity"
  | "angularity"
  | "position"
  | "concentricity"
  | "symmetry"
  | "circular_runout"
  | "total_runout";

export interface CadGdtFrame {
  readonly id: string;
  readonly characteristic: GdtCharacteristic;
  readonly toleranceValueMm: CadScalarExpr;
  readonly diameterZone?: boolean;
  readonly materialCondition?: "MMC" | "LMC" | "RFS";
  readonly datums: readonly string[];
  readonly position: Point2DExpr;
  readonly targetRef?: string;
  readonly leaderPoints?: readonly Point2DExpr[];
  readonly heightMm?: CadScalarExpr;
  readonly layer?: string;
  readonly sheetId?: string;
}

export type ProjectionAngle = "first_angle" | "third_angle";

export interface CadTitleBlock {
  readonly id: string;
  readonly standard: CadDraftingStandard;
  readonly title: string;
  readonly partNumber?: string;
  readonly revision?: string;
  readonly author?: string;
  readonly scaleText?: string;
  readonly material?: string;
  readonly unit?: CadLengthUnit;
  readonly date?: string;
  readonly projection?: ProjectionAngle;
  readonly sheetIndex?: number;
  readonly sheetCount?: number;
  readonly bboxMm?: BBox2D;
  readonly customFields?: Readonly<Record<string, string>>;
}

export const SOLID_FEATURE_KINDS = [
  "extrude", "revolve", "sweep", "loft", "boolean", "pattern_linear", "pattern_circular",
  "mirror", "section_cut", "fillet", "chamfer", "shell", "draft",
  "import_step", "export_step", "import_iges", "export_iges",
  "box", "cone", "cylinder", "sphere", "translate", "rotate", "union", "subtract",
  "intersect", "linearPattern", "linear_pattern", "circularPattern", "circular_pattern", "mesh",
] as const;
export type SolidFeatureKind = typeof SOLID_FEATURE_KINDS[number];

export type BooleanOpKind = "union" | "subtract" | "intersect";

export interface SolidFeatureNode {
  readonly id: string;
  readonly kind: SolidFeatureKind;
  readonly dependsOn: readonly string[];
  readonly suppressed?: boolean;
  readonly label?: string;
  readonly sketchId?: string;
  readonly profileIds?: readonly string[];
  readonly pathSketchId?: string;
  readonly targetFeatureId?: string;
  readonly toolFeatureIds?: readonly string[];
  readonly booleanOp?: BooleanOpKind;
  /** Primitive placement in document length units (box, cylinder, cone, sphere). */
  readonly center?: readonly [CadScalarExpr, CadScalarExpr, CadScalarExpr];
  /** Dimensionless tessellation count (cylinder, cone, sphere, revolve). */
  readonly segments?: CadScalarExpr;
  readonly width?: CadScalarExpr;
  readonly height?: CadScalarExpr;
  readonly rBottom?: CadScalarExpr;
  readonly rTop?: CadScalarExpr;
  readonly depth?: CadScalarExpr;
  readonly angleDeg?: CadScalarExpr;
  readonly thickness?: CadScalarExpr;
  readonly radius?: CadScalarExpr;
  readonly bendRadius?: CadScalarExpr;
  readonly distance?: CadScalarExpr;
  readonly count?: CadScalarExpr;
  readonly spacing?: CadScalarExpr;
  readonly step?: readonly CadScalarExpr[];
  readonly dir?: readonly CadScalarExpr[];
  readonly axis?: readonly CadScalarExpr[];
  readonly edgeSelector?: string;
  readonly faceSelector?: string;
  readonly plane?: SketchPlane;
  readonly filePath?: string;
  readonly schema?: "AP203" | "AP214" | "AP242";
  readonly precision?: "csg_fast" | "brep_exact";
}

export interface SolidRuntimeMetrics {
  readonly featureId: string;
  readonly isWatertight: boolean;
  readonly volumeMm3: number;
  readonly areaMm2: number;
  readonly nonManifoldEdges?: number;
  readonly boundaryEdges?: number;
  readonly bboxMinMm?: Point3D;
  readonly bboxMaxMm?: Point3D;
  readonly minThicknessMm?: number;
}

export type IsoPaperSize = "A0" | "A1" | "A2" | "A3" | "A4";
export type SheetOrientation = "landscape" | "portrait";

export const PAPER_SIZES_MM: Readonly<Record<IsoPaperSize, { readonly width: number; readonly height: number }>> = {
  A0: { width: 1189, height: 841 },
  A1: { width: 841, height: 594 },
  A2: { width: 594, height: 420 },
  A3: { width: 420, height: 297 },
  A4: { width: 297, height: 210 },
};

export const DRAWING_VIEW_KINDS = ["front", "top", "bottom", "left", "right", "back", "iso", "section"] as const;
export type DrawingViewKind = typeof DRAWING_VIEW_KINDS[number];

export interface DrawingSectionPlane {
  /** Model coordinates, always millimetres. */
  readonly point: readonly [number,number,number];
  readonly normal: readonly [number,number,number];
}

export function validDrawingSectionPlane(value:unknown):value is DrawingSectionPlane {
  const p=value as DrawingSectionPlane | null;
  const vector=(a:unknown)=>Array.isArray(a) && a.length===3 && a.every(Number.isFinite);
  if (!p || !vector(p.point) || !vector(p.normal)) return false;
  const length=Math.hypot(...p.normal);
  return Number.isFinite(length) && length>1e-12;
}

export interface DrawingView {
  readonly sectionPlane?: DrawingSectionPlane;
  readonly id: string;
  readonly kind: DrawingViewKind;
  readonly sourceFeatureId?: string;
  readonly scale?: number | string;
  readonly originMm?: Point2D;
  readonly bboxMm?: BBox2D;
  readonly showHiddenLines?: boolean;
  readonly showCenterLines?: boolean;
  readonly showCenterlines?: boolean;
  readonly sectionLabel?: string;
  readonly label?: string;
}

export interface SheetMarginsMm {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

export interface CadDrawingSheet {
  readonly id: string;
  readonly name: string;
  readonly size: IsoPaperSize | { readonly widthMm: number; readonly heightMm: number };
  readonly orientation?: SheetOrientation;
  readonly standard?: CadDraftingStandard;
  readonly projection?: ProjectionAngle;
  readonly scale?: number | string;
  readonly marginsMm?: SheetMarginsMm;
  readonly showHiddenLines?: boolean;
  readonly showCenterlines?: boolean;
  readonly showCenterLines?: boolean;
  readonly views: readonly DrawingView[];
  readonly titleBlock?: CadTitleBlock;
}

export interface CadCorridor {
  readonly id: string;
  readonly clearWidthMm: CadScalarExpr;
  readonly accessible?: boolean;
  readonly bboxMm?: BBox2D;
  readonly label?: string;
}

export interface CadObstacle {
  readonly id: string;
  readonly bboxMm: BBox2D;
  readonly label?: string;
}

export interface CadTurningCircle {
  readonly id: string;
  readonly center: Point2DExpr;
  readonly diameterMm: CadScalarExpr;
  readonly requiredDiameterMm?: number;
  readonly label?: string;
}

export interface CadDocumentAst {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly title?: string;
  readonly unit: CadLengthUnit;
  readonly standard?: CadDraftingStandard;
  readonly variables: Readonly<Record<string, CadVariableDef>>;
  readonly layers: readonly CadLayer[];
  readonly sketches: readonly CadSketch[];
  readonly blocks?: readonly CadBlockDef[];
  readonly blockInserts?: readonly CadBlockInsert[];
  readonly hatches?: readonly CadHatch[];
  readonly dimensions?: readonly CadDimension[];
  readonly gdtFrames?: readonly CadGdtFrame[];
  readonly features: readonly SolidFeatureNode[];
  readonly sheets: readonly CadDrawingSheet[];
  readonly corridors?: readonly CadCorridor[];
  readonly obstacles?: readonly CadObstacle[];
  readonly turningCircles?: readonly CadTurningCircle[];
  readonly solidMetrics?: readonly SolidRuntimeMetrics[];
  readonly metadata?: Readonly<Record<string, string | number | boolean>>;
}

export function getSheetDimensionsMm(sheet: CadDrawingSheet): { widthMm: number; heightMm: number } {
  const base =
    typeof sheet.size === "string"
      ? { widthMm: PAPER_SIZES_MM[sheet.size].width, heightMm: PAPER_SIZES_MM[sheet.size].height }
      : { widthMm: sheet.size.widthMm, heightMm: sheet.size.heightMm };
  const orientation = sheet.orientation ?? "landscape";
  if (orientation === "portrait" && base.widthMm > base.heightMm) {
    return { widthMm: base.heightMm, heightMm: base.widthMm };
  }
  if (orientation === "landscape" && base.heightMm > base.widthMm) {
    return { widthMm: base.heightMm, heightMm: base.widthMm };
  }
  return base;
}

export function createCadDocument(partial: Partial<CadDocumentAst> & { id: string }): CadDocumentAst {
  return {
    schemaVersion: 1,
    unit: "mm",
    variables: {},
    layers: [],
    sketches: [],
    features: [],
    sheets: [],
    ...partial,
  };
}
