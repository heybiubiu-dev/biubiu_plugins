import {
  assertAliases, assertConstraintValues, assertDocumentIdentifiers, assertDocumentValues,
  assertFeatureValues, assertVariableValues, isValidViewIdent, validFeatureIdentifiers,
} from "./dsl-validation.js";
import {
  createCadDocument,
  SOLID_FEATURE_KINDS, DRAWING_VIEW_KINDS, PAPER_SIZES_MM,
  getSheetDimensionsMm,
  type BBox2D,
  type CadCorridor,
  type CadDimension,
  type CadDocumentAst,
  type CadDrawingSheet,
  type CadGdtFrame,
  type CadObstacle,
  type CadScalarExpr,
  type CadSketch,
  type CadTurningCircle,
  type Point2D,
  type Point2DExpr,
  type SketchEntity2D,
} from "./ast.js";
import { detectTier2Promotion, sortFeatureTimeline, type FeatureDagDiagnostic, type Tier2PromotionResult } from "./dag.js";
import {
  evaluateVariables, hasInvalidBounds, type ExpressionDiagnostic, type VariableEvalResult,
  inferExpressionDimensions, parseExpression, type ExpressionSlot, type ExprAst,
  resolveNumericParam,
  scaleLengthExpression,
  type CadScalarValue,
} from "./expression.js";
import {
  bboxContains,
  bboxesOverlap,
  circleIntersectsBBox,
  clampBBox,
  distance2D,
  findSelfIntersections,
  mergeBBoxes,
  padBBox,
  pointsToBBox,
  polygonArea,
  stitchLineLoop, dimensionAxis,
  tessellatePolyline,
} from "./geometry2d.js";
import {
  formatScaleRatio,
  LENGTH_UNIT_TO_MM, isCadLengthUnit, isCadVariableUnit,
  parseScaleRatio,
  recommendStandardScale,
  type CadAngleUnit,
  type CadLengthUnit,
} from "./units.js";

export type GateSeverity = "error" | "warning" | "info";

export interface VerificationIssue {
  readonly code: string;
  readonly layer: 1 | 2 | 3;
  readonly severity: GateSeverity;
  readonly message: string;
  readonly i18nKey: string;
  readonly entityId?: string;
  readonly featureId?: string;
  readonly sheetId?: string;
  readonly bboxMm?: BBox2D;
  readonly measured?: number;
  readonly limit?: number;
  readonly autoHealable?: boolean;
}

export interface HealingAction {
  readonly code: string;
  readonly layer: 1 | 2;
  readonly targetId: string;
  readonly field: string;
  readonly before: unknown;
  readonly after: unknown;
  readonly message: string;
}

export interface HotspotCropRegion {
  readonly id: string;
  readonly reason: "dense_dimensions" | "title_block" | "issue_hotspot" | "clearance_junction";
  readonly sheetId?: string;
  readonly bboxMm: { readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number };
  readonly normalizedRect?: {
    readonly x1: number;
    readonly y1: number;
    readonly x2: number;
    readonly y2: number;
  };
  readonly priority: number;
  readonly itemCount: number;
  readonly issueCodes: readonly string[];
}

export interface CadVerificationOptions {
  readonly loopCloseToleranceMm?: number;
  readonly strictDof?: boolean;
  readonly minThicknessMm?: number;
  readonly minCorridorWidthMm?: number;
  readonly minAccessibleCorridorWidthMm?: number;
  readonly minTurningCircleDiameterMm?: number;
  readonly minFilletRadiusMm?: number;
  readonly minBendRadiusMm?: number;
  readonly minTextHeightMm?: number;
  readonly staggerStepMm?: number;
  readonly autoHeal?: boolean;
  readonly hotspotClusterRadiusMm?: number;
  readonly hotspotPaddingMm?: number;
  readonly maxHotspotCrops?: number;
}

export interface CadLayerResult {
  readonly passed: boolean;
  readonly errors: number;
  readonly warnings: number;
  readonly issues: VerificationIssue[];
}

export interface CadVerificationReport {
  readonly passed: boolean;
  readonly tier2Promotion: Tier2PromotionResult;
  readonly layer1: CadLayerResult;
  readonly layer2: CadLayerResult;
  readonly layer3: CadLayerResult;
  readonly issues: VerificationIssue[];
  readonly healingActions: HealingAction[];
  readonly hotspotCrops: HotspotCropRegion[];
  readonly healedDocument: CadDocumentAst;
  readonly evaluatedVariables: Record<string, CadScalarValue>;
  readonly dagDiagnostics?: readonly FeatureDagDiagnostic[];
  readonly featureOrder: string[];
}

const DEFAULT_OPTS = {
  loopCloseToleranceMm: 1e-4,
  strictDof: false,
  minThicknessMm: 0.8,
  minCorridorWidthMm: 600,
  minAccessibleCorridorWidthMm: 900,
  minTurningCircleDiameterMm: 1525,
  minFilletRadiusMm: 0.2,
  minBendRadiusMm: 0.5,
  minTextHeightMm: 2.5,
  staggerStepMm: 6,
  autoHeal: true,
  hotspotClusterRadiusMm: 28,
  hotspotPaddingMm: 6,
  maxHotspotCrops: 12,
} as const;

function tryResolveNumber(
  expr: CadScalarExpr,
  env: Readonly<Record<string, CadScalarValue>>,
  unit: CadLengthUnit | CadAngleUnit,
): number | undefined {
  try {
    return resolveNumericParam(expr, env, unit);
  } catch {
    return undefined;
  }
}

function tryResolvePoint(
  pt: Point2DExpr,
  env: Readonly<Record<string, CadScalarValue>>,
  unit: CadDocumentAst["unit"],
): Point2D | undefined {
  const x = tryResolveNumber(pt.x, env, unit);
  const y = tryResolveNumber(pt.y, env, unit);
  if (x === undefined || y === undefined) return undefined;
  return { x, y };
}

function resolvePolyline(
  vertices: readonly (Point2DExpr & { bulge?: CadScalarExpr })[],
  env: Readonly<Record<string, CadScalarValue>>,
) {
  const points: (Point2D & { bulge?: number })[] = [];
  for (const vertex of vertices) {
    const p = tryResolvePoint(vertex, env, "mm");
    const bulge = vertex.bulge === undefined ? undefined : tryResolveNumber(vertex.bulge, env, "mm");
    if (p) points.push(bulge === undefined ? p : { ...p, bulge });
  }
  return points;
}

function scaleExprValue(
  expr: CadScalarExpr,
  factor: number,
  lengthVars: ReadonlySet<string>,
): CadScalarExpr {
  if (typeof expr === "number") return expr * factor;
  return scaleLengthExpression(expr, factor, lengthVars);
}

function scalePointExpr(
  pt: Point2DExpr,
  factor: number,
  lengthVars: ReadonlySet<string>,
): Point2DExpr {
  return {
    x: scaleExprValue(pt.x, factor, lengthVars),
    y: scaleExprValue(pt.y, factor, lengthVars),
  };
}

// Check the entire converted tree before any geometry, healing, or JSON serialization.
function assertFiniteValues(value: unknown, path: string): void {
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new RangeError("Non-finite CAD value at " + path);
  }
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) assertFiniteValues(child, path + "." + key);
  }
}

function assertFlags(item: object, ...keys: string[]): void {
  for (const key of keys) {
    const value = (item as Record<string, unknown>)[key];
    if (value !== undefined && typeof value !== "boolean") throw new TypeError(key + " must be boolean");
  }
}

const featureAliases = [
  ["op", "kind"], ["booleanOp", "operation"], ["rBottom", "r_bottom"], ["rTop", "r_top"],
  ["totalAngleDeg", "total_angle_deg", "angleDeg", "angle_deg", "angle"],
  ["profileRz", "profile_rz"], ["planePoint", "plane_point"], ["planeNormal", "plane_normal", "normal"],
  ["dir", "direction"], ["divsU", "divs_u"], ["divsV", "divs_v"],
];

// Check raw descriptors before scaling, resolving references or dropping suppressed nodes.
// A timeline may be an array, but each individual operand must be an object.
export function assertFeatureFlags(input: unknown, requireKind = false): void {
  function visit(value: unknown): void {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Expected a solid feature");
    const feature = value as Record<string, unknown>;
    assertFeatureValues(feature);
    if (!validFeatureIdentifiers(feature)) throw new TypeError("Invalid feature identifier or reference");
    for (const keys of featureAliases) assertAliases(feature, keys);
    const kind = feature.op ?? feature.kind;
    if (requireKind && (typeof kind !== "string" || !kind.trim())) throw new TypeError("Expected a feature kind");
    // Box depth and height are independent dimensions.
    if (typeof kind === "string" && kind.toLowerCase() === "extrude") assertAliases(feature, ["depth", "height"]);
    for (const key of ["target", "a", "b"]) {
      if (feature[key] !== undefined) visit(feature[key]);
    }
  }
  if (Array.isArray(input)) input.forEach(visit);
  else visit(input);
}

export function normalizeDocumentToMm(doc: CadDocumentAst): CadDocumentAst {
  assertFeatureFlags(doc.features);
  for (const layer of doc.layers === undefined ? [] : doc.layers) assertFlags(layer, "visible", "locked", "printable");
  for (const sketch of doc.sketches) {
    assertFlags(sketch, "expectedClosed");
    for (const c of sketch.constraints ?? []) assertConstraintValues(c);
  }
  for (const group of [...doc.sketches, ...doc.blocks ?? []]) {
    for (const entity of group.entities ?? []) assertFlags(entity, "construction", "closed");
  }
  const viewFlags = ["showHiddenLines", "showCenterlines", "showCenterLines"];
  for (const sheet of doc.sheets) {
    assertFlags(sheet, ...viewFlags);
    assertAliases(sheet, ["showCenterlines", "showCenterLines"]);
    for (const view of sheet.views) {
      assertFlags(view, ...viewFlags);
      assertAliases(view, ["showCenterlines", "showCenterLines"]);
    }
  }
  for (const metric of doc.solidMetrics ?? []) assertFlags(metric, "isWatertight");
  for (const corridor of doc.corridors ?? []) assertFlags(corridor, "accessible");
  for (const frame of doc.gdtFrames ?? []) assertFlags(frame, "diameterZone");
  const normalized = convertDocumentToMm(doc);
  assertFiniteValues(normalized, "document");
  return normalized;
}

// Declared bounds must be checked before conversion can turn them into a generic
// non-finite value error. Compare actual values only in canonical units.
export function normalizeAndEvaluateDocument(raw: CadDocumentAst) {
  if (Object.values(raw.variables).some(hasInvalidBounds)) {
    return { doc: null, evaluated: evaluateVariables(raw.variables) };
  }
  assertVariableValues(raw.variables);
  const doc = normalizeDocumentToMm(raw);
  return { doc, evaluated: evaluateVariables(doc.variables) };
}

const featureLengths = new Set([
  "width", "height", "depth", "thickness", "radius", "rBottom", "r_bottom", "rTop", "r_top",
  "bendRadius", "distance", "spacing", "z0", "center", "offset", "step", "planePoint", "plane_point",
  "outer", "holes", "profileRz", "profile_rz", "profiles", "rail", "positions",
]);

const featureScalars = ["count", "segments", "divsU", "divsV", "divs_u", "divs_v"];
const directionFields = new Set([
  "dir", "direction", "axis", "normal", "planeNormal", "plane_normal", "sectionNormal", "section_normal", "xAxis",
]);
const featureAngles = ["angle", "angleDeg", "angle_deg", "totalAngleDeg", "total_angle_deg"];

function inferLengthVariables(doc: CadDocumentAst): Set<string> {
  type Slot = ExpressionSlot;
  const slots = new Map<string, Slot>();
  function register(slot: Slot, keys: string[]) {
    for (const key of keys) slots.set(key, slot);
  }
  register("length", [...featureLengths, "x", "y", "z", "rx", "ry", "cornerRadius", "profile",
    "offsetMm", "heightMm", "textHeightMm", "clearWidthMm", "diameterMm", "toleranceValueMm", "widthMm",
    "requiredDiameterMm", "minX", "maxX", "minY", "maxY", "plusMm", "minusMm"]);
  register("dimensionless", [...featureScalars, "scaleX", "scaleY", "scale", "degree", "bulge"]);
  register("angular", [...featureAngles, "valueDeg", "rotationDeg",
    "startAngleDeg", "endAngleDeg"]);
  register("direction", [...directionFields]);

  const expressions: [ExprAst, Slot][] = [];
  function mark(expr: string, slot: Slot) {
    expressions.push([parseExpression(expr.trim().replace(/^=/, "")), slot]);
  }
  function visit(value: unknown, slot?: Slot): void {
    if (typeof value === "string" && slot) mark(value, slot);
    if (Array.isArray(value)) {
      for (const child of value) visit(child, slot);
    } else if (value && typeof value === "object") {
      const kind = "kind" in value ? value.kind : undefined;
      for (const [key, child] of Object.entries(value)) {
        if (key === "attributes" || key === "customFields") continue;
        // Axis labels and drawing ratios (e.g. 1:2) are not scalar expressions.
        if (key === "axis" && (child === "x" || child === "y")) continue;
        if (key === "scale" && typeof child === "string" && child.includes(":") && !child.includes("?")) continue;
        const field = key === "value" ? (kind === "angular" || kind === "angle" ? "angular" : "length")
          : slot === "direction" ? slot : slots.get(key);
        visit(child, field);
      }
    }
  }
  for (const branch of [doc.sketches, doc.features, doc.dimensions, doc.corridors, doc.turningCircles,
    doc.gdtFrames, doc.blocks, doc.blockInserts, doc.hatches, doc.sheets]) visit(branch);
  return inferExpressionDimensions(expressions, doc.variables, true);
}

function convertDocumentToMm(doc: CadDocumentAst): CadDocumentAst {
  if (!isCadLengthUnit(doc.unit)) throw new RangeError("Unsupported document unit: " + doc.unit);
  for (const [name, variable] of Object.entries(doc.variables)) {
    if (variable.unit !== undefined && !isCadVariableUnit(variable.unit)) {
      throw new RangeError("Unsupported unit for $" + name + ": " + variable.unit);
    }
  }
  for (const dim of doc.dimensions ?? []) {
    const tol = dim.tolerance;
    if (tol === undefined) continue;
    if (!tol || typeof tol !== "object" || Array.isArray(tol) ||
        (tol.fitClass !== undefined && (typeof tol.fitClass !== "string" || !tol.fitClass.trim())) ||
        (tol.plusMm !== undefined && !Number.isFinite(tol.plusMm)) ||
        (tol.minusMm !== undefined && !Number.isFinite(tol.minusMm)) ||
        (tol.plusMm ?? 0) < -(tol.minusMm ?? 0)) {
      throw new RangeError("Invalid dimension tolerance: " + dim.id);
    }
  }
  const lengthVars = inferLengthVariables(doc);
  const factor = LENGTH_UNIT_TO_MM[doc.unit];
  if (!doc.features.length && doc.unit === "mm" && !Object.values(doc.variables).some(v =>
    v.unit && isCadLengthUnit(v.unit) && v.unit !== "mm")) return doc;
  const variables = Object.fromEntries(
    Object.entries(doc.variables).map(([k, v]) => {
      if (!lengthVars.has(k)) {
        // Scalar results can still contain dimensional operands (e.g. a pitch ratio).
        return [k, typeof v.value === "string"
          ? { ...v, value: scaleLengthExpression(v.value, factor, lengthVars, false) } : v];
      }
      const varFactor = v.unit !== undefined && isCadLengthUnit(v.unit) ? LENGTH_UNIT_TO_MM[v.unit] : factor;
      if (typeof v.value === "number") {
        return [
          k,
          {
            ...v,
            value: v.value * varFactor,
            unit: "mm" as const,
            ...(v.min !== undefined ? { min: v.min * varFactor } : {}),
            ...(v.max !== undefined ? { max: v.max * varFactor } : {}),
          },
        ];
      }
      if (typeof v.value === "string" && lengthVars.has(k)) {
        return [
          k,
          {
            ...v,
            value: scaleLengthExpression(v.value, varFactor, lengthVars),
            ...(v.unit !== undefined ? { unit: "mm" as const } : {}),
            ...(v.min !== undefined ? { min: v.min * varFactor } : {}),
            ...(v.max !== undefined ? { max: v.max * varFactor } : {}),
          },
        ];
      }
      return [k, v];
    }),
  );

  // Angles and ratios keep their result unit, but may contain document lengths.
  const scalar = (value: CadScalarExpr): CadScalarExpr =>
    typeof value === "string" ? scaleLengthExpression(value, factor, lengthVars, false) : value;

  const drawingScale = (value: CadScalarExpr) =>
    typeof value === "string" && value.includes(":") && !value.includes("?") ? value : scalar(value);

  const scaleEntity = (e: SketchEntity2D): SketchEntity2D => {
    switch (e.kind) {
      case "point":
        return { ...e, p: scalePointExpr(e.p, factor, lengthVars) };
      case "line":
        return {
          ...e,
          start: scalePointExpr(e.start, factor, lengthVars),
          end: scalePointExpr(e.end, factor, lengthVars),
        };
      case "arc":
        return {
          ...e,
          center: scalePointExpr(e.center, factor, lengthVars),
          radius: scaleExprValue(e.radius, factor, lengthVars),
          startAngleDeg: scalar(e.startAngleDeg),
          endAngleDeg: scalar(e.endAngleDeg),
        };
      case "circle":
        return {
          ...e,
          center: scalePointExpr(e.center, factor, lengthVars),
          radius: scaleExprValue(e.radius, factor, lengthVars),
        };
      case "ellipse":
        return {
          ...e,
          center: scalePointExpr(e.center, factor, lengthVars),
          rx: scaleExprValue(e.rx, factor, lengthVars),
          ry: scaleExprValue(e.ry, factor, lengthVars),
          ...(e.rotationDeg !== undefined && { rotationDeg: scalar(e.rotationDeg) }),
        };
      case "polyline":
        return {
          ...e,
          vertices: e.vertices.map((v) => ({
            ...v,
            x: scaleExprValue(v.x, factor, lengthVars),
            y: scaleExprValue(v.y, factor, lengthVars),
            ...(v.bulge !== undefined && { bulge: scalar(v.bulge) }),
          })),
        };
      case "rect":
        return {
          ...e,
          origin: scalePointExpr(e.origin, factor, lengthVars),
          width: scaleExprValue(e.width, factor, lengthVars),
          height: scaleExprValue(e.height, factor, lengthVars),
          ...(e.cornerRadius !== undefined
            ? { cornerRadius: scaleExprValue(e.cornerRadius, factor, lengthVars) }
            : {}),
        };
      case "spline":
        return {
          ...e,
          controlPoints: e.controlPoints.map((p) => scalePointExpr(p, factor, lengthVars)),
          ...(e.degree !== undefined && { degree: scalar(e.degree) }),
        };
      case "text":
        return {
          ...e,
          position: scalePointExpr(e.position, factor, lengthVars),
          heightMm: scaleExprValue(e.heightMm, factor, lengthVars),
          ...(e.rotationDeg !== undefined && { rotationDeg: scalar(e.rotationDeg) }),
        };
    }
  };

  const sketches: CadSketch[] = doc.sketches.map((sk) => ({
    ...sk,
    ...(sk.offsetMm !== undefined && { offsetMm: scaleExprValue(sk.offsetMm, factor, lengthVars) }),
    entities: (sk.entities ?? []).map(scaleEntity),
    constraints: (sk.constraints ?? []).map(c => ({
      ...c,
      ...(c.value !== undefined && { value: c.kind === "angle" ? scalar(c.value)
        : scaleExprValue(c.value, factor, lengthVars) }),
      ...(c.valueDeg !== undefined && { valueDeg: scalar(c.valueDeg) }),
    })),
  }));

  // Only length-bearing fields are dimensional. In particular never scale
  // normals, angles, tessellation counts, indices or pattern counts.
  const lengths = featureLengths;
  const kinds = new Set<string>(SOLID_FEATURE_KINDS);
  function scaleCoordinates(input: unknown): unknown {
    if (Array.isArray(input)) return input.map(scaleCoordinates);
    if (typeof input === "number" || typeof input === "string") return scaleExprValue(input, factor, lengthVars);
    if (input && typeof input === "object" && "x" in input && "y" in input) {
      return { ...input, x: scaleCoordinates(input.x), y: scaleCoordinates(input.y),
        ...("z" in input && { z: scaleCoordinates(input.z) }) };
    }
    if (
      input &&
      typeof input === "object" &&
      "start" in input &&
      "segments" in input &&
      Array.isArray((input as { segments: unknown }).segments)
    ) {
      const loop = input as { start: unknown; segments: unknown[] };
      return {
        ...loop,
        start: scaleCoordinates(loop.start),
        segments: loop.segments.map((rawSeg) => {
          if (!rawSeg || typeof rawSeg !== "object") throw new RangeError("Invalid length or coordinate in solid feature");
          const seg = rawSeg as Record<string, unknown>;
          return {
            ...seg,
            ...(seg.to !== undefined && { to: scaleCoordinates(seg.to) }),
            ...(seg.via !== undefined && { via: scaleCoordinates(seg.via) }),
            ...(typeof seg.bulge === "string" && { bulge: scalar(seg.bulge) }),
          };
        }),
      };
    }
    throw new RangeError("Invalid length or coordinate in solid feature");
  }
  function scaleDirection(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(scaleDirection);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scaleDirection(v)]));
    }
    return typeof value === "string" ? scalar(value) : value;
  }
  function scaleFeature<T extends object>(feature: T): T {
    if (Array.isArray(feature)) return feature.map(scaleFeature) as T;
    const out: Record<string, unknown> = { ...feature } as Record<string, unknown>;
    const name = out.op ?? out.kind;
    if (doc.unit !== "mm" && (typeof name !== "string" || !kinds.has(name))) {
      throw new RangeError("Unsupported non-mm solid feature: " + String(name));
    }
    for (const [key, value] of Object.entries(out)) {
      if (value === undefined) continue;
      if (lengths.has(key)) out[key] = scaleCoordinates(value);
      if (directionFields.has(key)) out[key] = scaleDirection(value);
      if (typeof value === "string" && (featureScalars.includes(key) || featureAngles.includes(key))) {
        out[key] = scalar(value);
      }
      if (key === "profile") {
        if (Array.isArray(value)) out[key] = scaleCoordinates(value);
        else if (value && typeof value === "object" && "start" in value && "segments" in value) {
          out[key] = scaleCoordinates(value);
        } else if (value && typeof value === "object" && "kind" in value && value.kind === "rect") {
          const rect: Record<string, unknown> = { ...value };
          for (const field of ["width", "height", "cornerRadius", "origin"]) {
            if (rect[field] !== undefined) rect[field] = scaleCoordinates(rect[field]);
          }
          out[key] = rect;
        } else if (doc.unit !== "mm") throw new RangeError("Unsupported non-mm inline profile");
      }
      if ((key === "target" || key === "a" || key === "b") && value && typeof value === "object") {
        out[key] = scaleFeature(value);
      }
    }
    return out as T;
  }
  const features = doc.features.map(scaleFeature);

  const corridors: CadCorridor[] | undefined = doc.corridors?.map((c) => ({
    ...c,
    clearWidthMm: scaleExprValue(c.clearWidthMm, factor, lengthVars),
  }));

  const turningCircles: CadTurningCircle[] | undefined = doc.turningCircles?.map((t) => ({
    ...t,
    center: scalePointExpr(t.center, factor, lengthVars),
    diameterMm: scaleExprValue(t.diameterMm, factor, lengthVars),
  }));

  const dimensions: CadDimension[] | undefined = doc.dimensions?.map((d) => ({
    ...d,
    anchorPoints: d.anchorPoints.map((p) => scalePointExpr(p, factor, lengthVars)),
    textPos: scalePointExpr(d.textPos, factor, lengthVars),
    ...(d.textHeightMm !== undefined && { textHeightMm: scaleExprValue(d.textHeightMm, factor, lengthVars) }),
    ...(d.rotationDeg !== undefined && { rotationDeg: scalar(d.rotationDeg) }),
    ...(d.value !== undefined && {
      value: d.kind === "angular" ? scalar(d.value) : scaleExprValue(d.value, factor, lengthVars),
    }),
    ...(d.leaderPoints !== undefined
      ? { leaderPoints: d.leaderPoints.map((p) => scalePointExpr(p, factor, lengthVars)) }
      : {}),
  }));

  const gdtFrames: CadGdtFrame[] | undefined = doc.gdtFrames?.map((g) => ({
    ...g,
    position: scalePointExpr(g.position, factor, lengthVars),
    ...(g.heightMm !== undefined && { heightMm: scaleExprValue(g.heightMm, factor, lengthVars) }),
    toleranceValueMm: scaleExprValue(g.toleranceValueMm, factor, lengthVars),
    ...(g.leaderPoints !== undefined
      ? { leaderPoints: g.leaderPoints.map((p) => scalePointExpr(p, factor, lengthVars)) }
      : {}),
  }));

  return {
    ...doc,
    unit: "mm",
    variables,
    sketches,
    features,
    sheets: doc.sheets.map(sheet => ({
      ...sheet,
      ...(sheet.scale !== undefined && { scale: drawingScale(sheet.scale) }),
      views: sheet.views.map(view => view.scale === undefined ? view : { ...view, scale: drawingScale(view.scale) }),
    })),
    ...(doc.blocks && { blocks: doc.blocks.map((block) => ({
      ...block,
      ...(block.basePoint && { basePoint: scalePointExpr(block.basePoint, factor, lengthVars) }),
      entities: block.entities.map(scaleEntity),
    })) }),
    ...(doc.blockInserts && { blockInserts: doc.blockInserts.map((insert) => ({
      ...insert, position: scalePointExpr(insert.position, factor, lengthVars),
      ...(insert.rotationDeg !== undefined && { rotationDeg: scalar(insert.rotationDeg) }),
      ...(insert.scaleX !== undefined && { scaleX: scalar(insert.scaleX) }),
      ...(insert.scaleY !== undefined && { scaleY: scalar(insert.scaleY) }),
    })) }),
    ...(doc.hatches && { hatches: doc.hatches.map((hatch) => ({
      ...hatch,
      ...(hatch.scale !== undefined && { scale: scalar(hatch.scale) }),
      ...(hatch.angleDeg !== undefined && { angleDeg: scalar(hatch.angleDeg) }),
      boundaryLoops: hatch.boundaryLoops.map((loop) => loop.map((p) => scalePointExpr(p, factor, lengthVars))),
    })) }),
    ...(corridors !== undefined ? { corridors } : {}),
    ...(turningCircles !== undefined ? { turningCircles } : {}),
    ...(dimensions !== undefined ? { dimensions } : {}),
    ...(gdtFrames !== undefined ? { gdtFrames } : {}),
  };
}

function sketchLoopClosureCheck(
  sketch: CadSketch,
  env: Readonly<Record<string, CadScalarValue>>,
  tol: number,
): { closed: boolean; hasProfile: boolean; openEndpoints: number; areaMm2: number; bbox?: BBox2D } {
  const nonConstruction = sketch.entities.filter(
    (e) => e.kind !== "point" && e.kind !== "text" && !e.construction,
  );
  if (nonConstruction.length === 0) {
    return { closed: false, hasProfile: false, openEndpoints: 0, areaMm2: 0 };
  }

  let hasClosedPrimitive = false;
  let totalArea = 0;
  let bbox: BBox2D | undefined;
  const openPts: Point2D[] = [];

  const includeBBox = (b: BBox2D): void => {
    bbox = bbox === undefined ? b : mergeBBoxes(bbox, b);
  };

  for (const e of nonConstruction) {
    if (e.kind === "rect") {
      const w = tryResolveNumber(e.width, env, "mm");
      const h = tryResolveNumber(e.height, env, "mm");
      const o = tryResolvePoint(e.origin, env, "mm");
      if (w !== undefined && h !== undefined && o !== undefined) {
        hasClosedPrimitive = true;
        totalArea += Math.abs(w * h);
        includeBBox({
          minX: Math.min(o.x, o.x + w),
          minY: Math.min(o.y, o.y + h),
          maxX: Math.max(o.x, o.x + w),
          maxY: Math.max(o.y, o.y + h),
        });
      }
    } else if (e.kind === "circle") {
      const r = tryResolveNumber(e.radius, env, "mm");
      const c = tryResolvePoint(e.center, env, "mm");
      if (r !== undefined && c !== undefined) {
        hasClosedPrimitive = true;
        totalArea += Math.PI * r * r;
        includeBBox({ minX: c.x - r, minY: c.y - r, maxX: c.x + r, maxY: c.y + r });
      }
    } else if (e.kind === "ellipse") {
      const rx = tryResolveNumber(e.rx, env, "mm");
      const ry = tryResolveNumber(e.ry, env, "mm");
      const c = tryResolvePoint(e.center, env, "mm");
      if (rx !== undefined && ry !== undefined && c !== undefined) {
        hasClosedPrimitive = true;
        totalArea += Math.PI * rx * ry;
        const maxR = Math.max(Math.abs(rx), Math.abs(ry));
        includeBBox({ minX: c.x - maxR, minY: c.y - maxR, maxX: c.x + maxR, maxY: c.y + maxR });
      }
    } else if (e.kind === "polyline") {
      const pts = resolvePolyline(e.vertices, env);
      if (pts.length >= 2) {
        const tess = tessellatePolyline(pts, e.closed);
        includeBBox(pointsToBBox(tess));
        const endsMeet = distance2D(pts[0]!, pts[pts.length - 1]!) <= tol;
        if (e.closed || endsMeet) {
          hasClosedPrimitive = true;
          totalArea += polygonArea(tess);
        } else {
          openPts.push(pts[0]!, pts[pts.length - 1]!);
        }
      }
    } else if (e.kind === "line") {
      const s = tryResolvePoint(e.start, env, "mm");
      const t = tryResolvePoint(e.end, env, "mm");
      if (s && t) {
        openPts.push(s, t);
        includeBBox(pointsToBBox([s, t]));
      }
    } else if (e.kind === "arc") {
      const c = tryResolvePoint(e.center, env, "mm");
      const r = tryResolveNumber(e.radius, env, "mm");
      const a0 = tryResolveNumber(e.startAngleDeg, env, "deg");
      const a1 = tryResolveNumber(e.endAngleDeg, env, "deg");
      if (c && r !== undefined && a0 !== undefined && a1 !== undefined) {
        const p0 = { x: c.x + r * Math.cos((a0 * Math.PI) / 180), y: c.y + r * Math.sin((a0 * Math.PI) / 180) };
        const p1 = { x: c.x + r * Math.cos((a1 * Math.PI) / 180), y: c.y + r * Math.sin((a1 * Math.PI) / 180) };
        openPts.push(p0, p1);
        includeBBox({ minX: c.x - Math.abs(r), minY: c.y - Math.abs(r), maxX: c.x + Math.abs(r), maxY: c.y + Math.abs(r) });
      }
    } else if (e.kind === "spline") {
      const pts: Point2D[] = [];
      for (const cp of e.controlPoints) {
        const p = tryResolvePoint(cp, env, "mm");
        if (p) pts.push(p);
      }
      if (pts.length >= 2) {
        includeBBox(pointsToBBox(pts));
        if (e.closed) {
          hasClosedPrimitive = true;
          totalArea += polygonArea(pts);
        } else {
          openPts.push(pts[0]!, pts[pts.length - 1]!);
        }
      }
    }
  }

  // Count unpaired open endpoints (degree must be even for stitched loops)
  let unpaired = 0;
  const used = new Array<boolean>(openPts.length).fill(false);
  for (let i = 0; i < openPts.length; i++) {
    if (used[i]) continue;
    let degree = 1;
    used[i] = true;
    for (let j = i + 1; j < openPts.length; j++) {
      if (!used[j] && distance2D(openPts[i]!, openPts[j]!) <= tol) {
        used[j] = true;
        degree++;
      }
    }
    if (degree % 2 !== 0) unpaired++;
  }

  const stitchedClosed = openPts.length > 0 && unpaired === 0;
  if (stitchedClosed && nonConstruction.every(e => e.kind === "line")) {
    const segments = nonConstruction.map((_,i) => [openPts[2*i]!,openPts[2*i+1]!] as const);
    if (openPts.length === 2*segments.length) {
      const loop = stitchLineLoop(segments,tol);
      if (loop) totalArea += polygonArea(loop);
    }
  }
  const closed = (hasClosedPrimitive || stitchedClosed) && unpaired === 0;

  return {
    closed,
    hasProfile: true,
    openEndpoints: unpaired,
    areaMm2: totalArea,
    ...(bbox !== undefined ? { bbox } : {}),
  };
}

function estimateDimensionBBox(dim: CadDimension, env: Readonly<Record<string, CadScalarValue>>): BBox2D {
  const pos = tryResolvePoint(dim.textPos, env, "mm") ?? { x: 0, y: 0 };
  const h = tryResolveNumber(dim.textHeightMm ?? 3.5, env, "mm") ?? 3.5;
  const label =
    dim.textOverride ??
    (dim.value !== undefined ? String(tryResolveNumber(dim.value, env, "mm")?.toFixed(2) ?? dim.value) : "00.00");
  const tolExtra =
    dim.tolerance?.fitClass !== undefined
      ? dim.tolerance.fitClass.length
      : dim.tolerance?.plusMm !== undefined || dim.tolerance?.minusMm !== undefined
        ? 6
        : 0;
  const charCount = Math.max(3, label.length + tolExtra);
  const width = charCount * h * 0.65 + 2;
  const height = h * 1.45;
  return {
    minX: pos.x - width * 0.5,
    minY: pos.y - height * 0.5,
    maxX: pos.x + width * 0.5,
    maxY: pos.y + height * 0.5,
  };
}

function estimateGdtBBox(frame: CadGdtFrame, env: Readonly<Record<string, CadScalarValue>>): BBox2D {
  const pos = tryResolvePoint(frame.position, env, "mm") ?? { x: 0, y: 0 };
  const h = tryResolveNumber(frame.heightMm ?? 7, env, "mm") ?? 7;
  const cells = 2 + frame.datums.length;
  const width = cells * (h * 1.6);
  return {
    minX: pos.x,
    minY: pos.y - h * 0.5,
    maxX: pos.x + width,
    maxY: pos.y + h * 0.5,
  };
}

export interface StaggerResult {
  readonly dimensions: CadDimension[];
  readonly gdtFrames: CadGdtFrame[];
  readonly healingActions: HealingAction[];
  readonly remainingOverlaps: number;
  readonly overlapPairs: readonly [string, string][];
}

export function staggerOverlappingDimensions(
  dimensions: readonly CadDimension[],
  gdtFrames: readonly CadGdtFrame[],
  env: Readonly<Record<string, CadScalarValue>>,
  stepMm = 6,
  maxIterations = 24,
): StaggerResult {
  const mutableDims: CadDimension[] = dimensions.map((d) => ({ ...d }));
  const mutableGdt: CadGdtFrame[] = gdtFrames.map((g) => ({ ...g }));
  const healingActions: HealingAction[] = [];

  type Item =
    | { kind: "dim"; idx: number; id: string; sheetId: string; box: BBox2D }
    | { kind: "gdt"; idx: number; id: string; sheetId: string; box: BBox2D };

  const buildItems = (): Item[] => [
    ...mutableDims.map((d, idx) => ({
      kind: "dim" as const,
      idx,
      id: d.id,
      sheetId: d.sheetId ?? "__default__",
      box: estimateDimensionBBox(d, env),
    })),
    ...mutableGdt.map((g, idx) => ({
      kind: "gdt" as const,
      idx,
      id: g.id,
      sheetId: g.sheetId ?? "__default__",
      box: estimateGdtBBox(g, env),
    })),
  ];

  for (let iter = 0; iter < maxIterations; iter++) {
    const items = buildItems();
    let movedAny = false;
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i]!;
        const b = items[j]!;
        if (a.sheetId !== b.sheetId) continue;
        if (!bboxesOverlap(a.box, b.box, 0.5)) continue;

        const targetHeight = Math.max(a.box.maxY - a.box.minY, b.box.maxY - b.box.minY);
        const shiftY = Math.max(stepMm, targetHeight + 1.5);
        if (b.kind === "dim") {
          const dim = mutableDims[b.idx]!;
          const oldPt = tryResolvePoint(dim.textPos, env, "mm") ?? { x: 0, y: 0 };
          const newPt: Point2D = { x: oldPt.x, y: Number((oldPt.y + shiftY).toFixed(3)) };
          // Moving the label must not change which dimension is being measured.
          const first = dim.anchorPoints[0], last = dim.anchorPoints[1] ?? first;
          const start = first && tryResolvePoint(first,env,"mm"), end = last && tryResolvePoint(last,env,"mm");
          const leader = dim.kind === "ordinate" && dim.leaderPoints?.[0];
          const label = leader ? tryResolvePoint(leader,env,"mm") : oldPt;
          mutableDims[b.idx] = {
            ...dim,
            ...(!dim.axis && (dim.kind === "linear" || dim.kind === "ordinate") && start && end && label
              && { axis: dimensionAxis(dim.kind,start,end,label) }),
            textPos: newPt,
            ...(dim.leaderPoints && dim.leaderPoints.length > (dim.kind === "ordinate" ? 1 : 0)
              ? {
                  leaderPoints: [
                    ...dim.leaderPoints.slice(0, -1),
                    newPt,
                  ],
                }
              : {}),
          };
          healingActions.push({
            code: "DIM_STAGGERED",
            layer: 2,
            targetId: dim.id,
            field: "textPos",
            before: oldPt,
            after: newPt,
            message: `Staggered overlapping dimension "${dim.id}" by +${shiftY.toFixed(2)} mm on Y to avoid "${a.id}"`,
          });
          movedAny = true;
          break;
        } else {
          const frame = mutableGdt[b.idx]!;
          const oldPt = tryResolvePoint(frame.position, env, "mm") ?? { x: 0, y: 0 };
          const newPt: Point2D = { x: oldPt.x, y: Number((oldPt.y + shiftY).toFixed(3)) };
          mutableGdt[b.idx] = {
            ...frame,
            position: newPt,
            ...(frame.leaderPoints && frame.leaderPoints.length > 0
              ? { leaderPoints: [...frame.leaderPoints.slice(0, -1), newPt] }
              : {}),
          };
          healingActions.push({
            code: "GDT_STAGGERED",
            layer: 2,
            targetId: frame.id,
            field: "position",
            before: oldPt,
            after: newPt,
            message: `Staggered overlapping GD&T frame "${frame.id}" by +${shiftY.toFixed(2)} mm on Y to avoid "${a.id}"`,
          });
          movedAny = true;
          break;
        }
      }
      if (movedAny) break;
    }
    if (!movedAny) break;
  }

  const finalItems = buildItems();
  const overlapPairs: [string, string][] = [];
  for (let i = 0; i < finalItems.length; i++) {
    for (let j = i + 1; j < finalItems.length; j++) {
      const a = finalItems[i]!;
      const b = finalItems[j]!;
      if (a.sheetId !== b.sheetId) continue;
      if (bboxesOverlap(a.box, b.box, 0.25)) {
        overlapPairs.push([a.id, b.id]);
      }
    }
  }

  return {
    dimensions: mutableDims,
    gdtFrames: mutableGdt,
    healingActions,
    remainingOverlaps: overlapPairs.length,
    overlapPairs,
  };
}

function segmentIntersectsInteriorBBox(a: Point2D, b: Point2D, box: BBox2D, inset = 0.25): boolean {
  const minX = box.minX + inset;
  const maxX = box.maxX - inset;
  const minY = box.minY + inset;
  const maxY = box.maxY - inset;
  if (minX >= maxX || minY >= maxY) return false;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let t0 = 0;
  let t1 = 1;
  const checks: readonly [number, number][] = [
    [-dx, a.x - minX],
    [dx, maxX - a.x],
    [-dy, a.y - minY],
    [dy, maxY - a.y],
  ];
  for (const [p, q] of checks) {
    if (Math.abs(p) < 1e-12) {
      if (q < 0) return false;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1;
}

function summarizeLayer(issues: VerificationIssue[]): CadLayerResult {
  const errors = issues.filter((i) => i.severity === "error").length;
  const warnings = issues.filter((i) => i.severity === "warning").length;
  return {
    passed: errors === 0,
    errors,
    warnings,
    issues,
  };
}

function resolveTitleBlockBBoxMm(sheet: CadDrawingSheet): BBox2D | undefined {
  const tb = sheet.titleBlock;
  if (!tb) return undefined;
  const raw = tb.bboxMm;
  if (
    raw &&
    Number.isFinite(raw.minX) &&
    Number.isFinite(raw.minY) &&
    Number.isFinite(raw.maxX) &&
    Number.isFinite(raw.maxY)
  ) {
    return raw;
  }
  const dim = getSheetDimensionsMm(sheet);
  const tbW = Math.min(180, dim.widthMm * 0.45);
  const tbH = 34;
  const tbX = dim.widthMm - 12 - tbW;
  const tbY = dim.heightMm - 12 - tbH;
  return { minX: tbX, minY: tbY, maxX: tbX + tbW, maxY: tbY + tbH };
}

function buildHotspotCrops(
  doc: CadDocumentAst,
  env: Readonly<Record<string, CadScalarValue>>,
  priorIssues: readonly VerificationIssue[],
  opts: Required<CadVerificationOptions>,
): HotspotCropRegion[] {
  const rawCrops: HotspotCropRegion[] = [];
  const sheetBounds = new Map<string, BBox2D>();

  for (const sheet of doc.sheets) {
    const dim = getSheetDimensionsMm(sheet);
    const bounds: BBox2D = { minX: 0, minY: 0, maxX: dim.widthMm, maxY: dim.heightMm };
    sheetBounds.set(sheet.id, bounds);

    const tbBox = resolveTitleBlockBBoxMm(sheet);
    if (tbBox) {
      const padded = clampBBox(padBBox(tbBox, opts.hotspotPaddingMm), bounds);
      rawCrops.push({
        id: `crop_title_${sheet.id}`,
        reason: "title_block",
        sheetId: sheet.id,
        bboxMm: { x1: padded.minX, y1: padded.minY, x2: padded.maxX, y2: padded.maxY },
        normalizedRect: {
          x1: padded.minX / dim.widthMm,
          y1: padded.minY / dim.heightMm,
          x2: padded.maxX / dim.widthMm,
          y2: padded.maxY / dim.heightMm,
        },
        priority: 90,
        itemCount: 1,
        issueCodes: [],
      });
    }
  }

  // Cluster dense dimensions & GD&T frames per sheet
  const annosBySheet = new Map<string, { id: string; box: BBox2D }[]>();
  for (const d of doc.dimensions ?? []) {
    const key = d.sheetId ?? doc.sheets[0]?.id ?? "__default__";
    const list = annosBySheet.get(key) ?? [];
    list.push({ id: d.id, box: estimateDimensionBBox(d, env) });
    annosBySheet.set(key, list);
  }
  for (const g of doc.gdtFrames ?? []) {
    const key = g.sheetId ?? doc.sheets[0]?.id ?? "__default__";
    const list = annosBySheet.get(key) ?? [];
    list.push({ id: g.id, box: estimateGdtBBox(g, env) });
    annosBySheet.set(key, list);
  }

  for (const [sheetId, items] of annosBySheet.entries()) {
    const visited = new Array<boolean>(items.length).fill(false);
    let clusterIdx = 0;
    for (let i = 0; i < items.length; i++) {
      if (visited[i]) continue;
      visited[i] = true;
      const cluster = [items[i]!];
      let clusterBox = items[i]!.box;
      let expanded = true;
      while (expanded) {
        expanded = false;
        for (let j = 0; j < items.length; j++) {
          if (visited[j]) continue;
          if (bboxesOverlap(clusterBox, items[j]!.box, opts.hotspotClusterRadiusMm)) {
            visited[j] = true;
            cluster.push(items[j]!);
            clusterBox = mergeBBoxes(clusterBox, items[j]!.box);
            expanded = true;
          }
        }
      }
      if (cluster.length >= 2) {
        clusterIdx++;
        const bounds = sheetBounds.get(sheetId);
        const padded = bounds
          ? clampBBox(padBBox(clusterBox, opts.hotspotPaddingMm), bounds)
          : padBBox(clusterBox, opts.hotspotPaddingMm);
        const w = bounds ? bounds.maxX : 0;
        const h = bounds ? bounds.maxY : 0;
        rawCrops.push({
          id: `crop_dense_${sheetId}_${clusterIdx}`,
          reason: "dense_dimensions",
          ...(sheetId !== "__default__" ? { sheetId } : {}),
          bboxMm: { x1: padded.minX, y1: padded.minY, x2: padded.maxX, y2: padded.maxY },
          ...(w > 0 && h > 0
            ? {
                normalizedRect: {
                  x1: padded.minX / w,
                  y1: padded.minY / h,
                  x2: padded.maxX / w,
                  y2: padded.maxY / h,
                },
              }
            : {}),
          priority: 60 + Math.min(35, cluster.length * 5),
          itemCount: cluster.length,
          issueCodes: [],
        });
      }
    }
  }

  // Add crops for any remaining issues carrying a bboxMm
  let issueIdx = 0;
  for (const iss of priorIssues) {
    if (!iss.bboxMm) continue;
    issueIdx++;
    const bounds = iss.sheetId ? sheetBounds.get(iss.sheetId) : undefined;
    const padded = bounds
      ? clampBBox(padBBox(iss.bboxMm, opts.hotspotPaddingMm), bounds)
      : padBBox(iss.bboxMm, opts.hotspotPaddingMm);
    const w = bounds ? bounds.maxX : 0;
    const h = bounds ? bounds.maxY : 0;
    rawCrops.push({
      id: `crop_issue_${issueIdx}`,
      reason: iss.code.startsWith("CORRIDOR_") || iss.code.startsWith("TURNING_CIRCLE_")
        ? "clearance_junction"
        : "issue_hotspot",
      ...(iss.sheetId !== undefined ? { sheetId: iss.sheetId } : {}),
      bboxMm: { x1: padded.minX, y1: padded.minY, x2: padded.maxX, y2: padded.maxY },
      ...(w > 0 && h > 0
        ? {
            normalizedRect: {
              x1: padded.minX / w,
              y1: padded.minY / h,
              x2: padded.maxX / w,
              y2: padded.maxY / h,
            },
          }
        : {}),
      priority: iss.severity === "error" ? 100 : 75,
      itemCount: 1,
      issueCodes: [iss.code],
    });
  }

  // Merge strongly overlapping crops on same sheet
  const merged: HotspotCropRegion[] = [];
  for (const crop of rawCrops.sort((a, b) => b.priority - a.priority)) {
    const box: BBox2D = {
      minX: crop.bboxMm.x1,
      minY: crop.bboxMm.y1,
      maxX: crop.bboxMm.x2,
      maxY: crop.bboxMm.y2,
    };
    const matchIdx = merged.findIndex(
      (m) =>
        m.sheetId === crop.sheetId &&
        m.reason === crop.reason &&
        bboxesOverlap(
          { minX: m.bboxMm.x1, minY: m.bboxMm.y1, maxX: m.bboxMm.x2, maxY: m.bboxMm.y2 },
          box,
          0,
        ),
    );
    if (matchIdx >= 0) {
      const m = merged[matchIdx]!;
      const mb = mergeBBoxes(
        { minX: m.bboxMm.x1, minY: m.bboxMm.y1, maxX: m.bboxMm.x2, maxY: m.bboxMm.y2 },
        box,
      );
      const bounds = m.sheetId ? sheetBounds.get(m.sheetId) : undefined;
      merged[matchIdx] = {
        ...m,
        bboxMm: { x1: mb.minX, y1: mb.minY, x2: mb.maxX, y2: mb.maxY },
        ...(bounds
          ? {
              normalizedRect: {
                x1: mb.minX / bounds.maxX,
                y1: mb.minY / bounds.maxY,
                x2: mb.maxX / bounds.maxX,
                y2: mb.maxY / bounds.maxY,
              },
            }
          : {}),
        priority: Math.max(m.priority, crop.priority),
        itemCount: m.itemCount + crop.itemCount,
        issueCodes: [...new Set([...m.issueCodes, ...crop.issueCodes])],
      };
    } else {
      merged.push(crop);
    }
  }

  return merged.slice(0, opts.maxHotspotCrops);
}

function sheetPrintableArea(sheet: CadDrawingSheet): BBox2D {
  const dim = getSheetDimensionsMm(sheet);
  const margins = sheet.marginsMm ?? { left: 20, right: 10, top: 10, bottom: 10 };
  return {
    minX: margins.left,
    minY: margins.bottom,
    maxX: Math.max(margins.left, dim.widthMm - margins.right),
    maxY: Math.max(margins.bottom, dim.heightMm - margins.top),
  };
}

export function verifyCadDocument(
  rawDoc: CadDocumentAst,
  options: CadVerificationOptions = {},
): CadVerificationReport {
  const opts: Required<CadVerificationOptions> = {
    loopCloseToleranceMm: options.loopCloseToleranceMm ?? DEFAULT_OPTS.loopCloseToleranceMm,
    strictDof: options.strictDof ?? DEFAULT_OPTS.strictDof,
    minThicknessMm: options.minThicknessMm ?? DEFAULT_OPTS.minThicknessMm,
    minCorridorWidthMm: options.minCorridorWidthMm ?? DEFAULT_OPTS.minCorridorWidthMm,
    minAccessibleCorridorWidthMm:
      options.minAccessibleCorridorWidthMm ?? DEFAULT_OPTS.minAccessibleCorridorWidthMm,
    minTurningCircleDiameterMm:
      options.minTurningCircleDiameterMm ?? DEFAULT_OPTS.minTurningCircleDiameterMm,
    minFilletRadiusMm: options.minFilletRadiusMm ?? DEFAULT_OPTS.minFilletRadiusMm,
    minBendRadiusMm: options.minBendRadiusMm ?? DEFAULT_OPTS.minBendRadiusMm,
    minTextHeightMm: options.minTextHeightMm ?? DEFAULT_OPTS.minTextHeightMm,
    staggerStepMm: options.staggerStepMm ?? DEFAULT_OPTS.staggerStepMm,
    autoHeal: options.autoHeal ?? DEFAULT_OPTS.autoHeal,
    hotspotClusterRadiusMm: options.hotspotClusterRadiusMm ?? DEFAULT_OPTS.hotspotClusterRadiusMm,
    hotspotPaddingMm: options.hotspotPaddingMm ?? DEFAULT_OPTS.hotspotPaddingMm,
    maxHotspotCrops: options.maxHotspotCrops ?? DEFAULT_OPTS.maxHotspotCrops,
  };

  function variableIssue(diag: ExpressionDiagnostic): VerificationIssue {
    return {
      code: diag.code, layer: 1, severity: "error", message: diag.message,
      i18nKey: `cad.lint.${diag.code.toLowerCase()}`,
      ...(diag.variable !== undefined ? { entityId: diag.variable } : {}),
    };
  }
  function failedInput(issues: VerificationIssue[]): CadVerificationReport {
    // Do not leak invalid numbers into the wire report (JSON would change them to null).
    const empty = createCadDocument({ id: rawDoc.id });
    return {
      passed: false, tier2Promotion: detectTier2Promotion(empty), issues,
      layer1: summarizeLayer(issues), layer2: summarizeLayer([]), layer3: summarizeLayer([]),
      healingActions: [], hotspotCrops: [], healedDocument: empty, evaluatedVariables: {}, featureOrder: [],
    };
  }

  let doc: CadDocumentAst;
  let varResult: VariableEvalResult;
  let invalidSheet = false;
  try {
    const normalized = normalizeAndEvaluateDocument(rawDoc);
    varResult = normalized.evaluated;
    if (!normalized.doc) return failedInput(varResult.diagnostics.map(variableIssue));
    doc = normalized.doc;
    const activeIds = new Set(doc.features.filter(f => f.suppressed !== true).map(f => f.id));
    for (const s of doc.sheets) {
      if ((typeof s.size === "string" ? !Object.hasOwn(PAPER_SIZES_MM, s.size)
            : !(s.size.widthMm > 0 && s.size.heightMm > 0)) ||
          (s.orientation !== undefined && s.orientation !== "landscape" && s.orientation !== "portrait") ||
          !Array.isArray(s.views) || s.views.some((v) => !DRAWING_VIEW_KINDS.includes(v.kind))) {
        invalidSheet = true;
        throw new RangeError("Invalid paper size, orientation or view on sheet " + s.id);
      }
      for (const v of s.views) {
        const source = v.sourceFeatureId;
        if (source !== undefined && (!isValidViewIdent(source) || !activeIds.has(source))) {
          return failedInput([{
            code: "VIEW_MISSING_SOURCE", layer: 1, severity: "error", sheetId: s.id, entityId: v.id,
            message: "Missing active feature for view " + v.id, i18nKey: "cad.lint.view_missing_source",
          }]);
        }
      }
    }
    assertDocumentValues(rawDoc);
    assertDocumentIdentifiers(doc);
  } catch (error) {
    return failedInput([{
      code: invalidSheet ? "INVALID_SHEET" : "INVALID_UNIT_CONVERSION", layer: 1, severity: "error",
      message: String(error), i18nKey: invalidSheet ? "cad.lint.invalid_sheet" : "cad.lint.invalid_unit_conversion",
    }]);
  }
  const tier2Promotion = detectTier2Promotion(doc);
  const layer1Issues: VerificationIssue[] = [];
  const layer2Issues: VerificationIssue[] = [];
  const layer3Issues: VerificationIssue[] = [];
  const healingActions: HealingAction[] = [];

  // ── Layer 1: Syntax, expressions, DAG, topology, DOF, watertightness, positive area/volume
  if (!doc.id || doc.schemaVersion !== 1) {
    layer1Issues.push({
      code: "AST_INVALID_HEADER",
      layer: 1,
      severity: "error",
      message: "Invalid CAD document header (missing id or unsupported schemaVersion)",
      i18nKey: "cad.lint.ast_invalid_header",
    });
  }

  const env = varResult.values;
  function resolveScale(value: string | number) {
    if (typeof value !== "string" || (value.includes(":") && !value.includes("?"))) return value;
    return tryResolveNumber(value, env, "mm") ?? value;
  }
  doc = { ...doc, sheets: doc.sheets.map(s => ({
    ...s, ...(s.scale !== undefined && { scale: resolveScale(s.scale) }),
    views: s.views.map(v => v.scale === undefined ? v : { ...v, scale: resolveScale(v.scale) }),
  })) };
  for (const diag of varResult.diagnostics) layer1Issues.push(variableIssue(diag));

  // Expressions can overflow even when every literal passed the conversion check.
  const scalarKeys = new Set([
    "x", "y", "z", "scaleX", "scaleY", "rotationDeg", "startAngleDeg", "endAngleDeg",
    "rx", "ry", "radius", "width", "height", "cornerRadius", "heightMm", "textHeightMm", "depth",
    "value", "thickness", "bendRadius", "distance", "spacing", "diameterMm",
    "clearWidthMm", "toleranceValueMm", "valueDeg", "bulge", "degree", ...featureAngles, ...featureScalars,
  ]);
  function checkExpressions(obj: unknown, path: string): void {
    if (!obj || typeof obj !== "object") return;
    for (const [key, child] of Object.entries(obj)) {
      if (key === "attributes") continue; // block attributes are arbitrary user text
      const field = path + "." + key;
      if (typeof child === "string" && scalarKeys.has(key) &&
          tryResolveNumber(child, env, "mm") === undefined) {
        layer1Issues.push({
          code: "INVALID_SCALAR", layer: 1, severity: "error",
          message: "Expected a finite scalar at " + field, i18nKey: "cad.lint.invalid_scalar",
        });
      } else if (child && typeof child === "object") checkExpressions(child, field);
    }
  }
  for (const key of ["sketches", "blocks", "blockInserts", "hatches", "features", "dimensions",
    "gdtFrames", "corridors", "turningCircles"] as const) checkExpressions(doc[key], key);

  const sketchIds = new Set(doc.sketches.map((s) => s.id));
  const dagResult = sortFeatureTimeline(doc.features, sketchIds);
  for (const diag of dagResult.diagnostics) {
    layer1Issues.push({
      code: diag.code,
      layer: 1,
      severity: "error",
      message: diag.message,
      i18nKey: `cad.lint.${diag.code.toLowerCase()}`,
      featureId: diag.featureId,
    });
  }

  // Track which sketches are consumed by profile-based 3D features
  const closedRequiredSketches = new Set<string>();
  for (const f of doc.features) {
    if (f.suppressed) continue;
    if (f.kind === "extrude" || f.kind === "revolve" || f.kind === "sweep") {
      if (f.sketchId) closedRequiredSketches.add(f.sketchId);
    }
    if (f.kind === "loft" && f.profileIds) {
      for (const pid of f.profileIds) closedRequiredSketches.add(pid);
    }
  }

  for (const sk of doc.sketches) {
    // Entity degeneracy & self-intersection
    for (const ent of sk.entities) {
      if (ent.kind === "line") {
        const s = tryResolvePoint(ent.start, env, "mm");
        const t = tryResolvePoint(ent.end, env, "mm");
        if (s && t && distance2D(s, t) <= opts.loopCloseToleranceMm) {
          layer1Issues.push({
            code: "DEGENERATE_LINE",
            layer: 1,
            severity: "error",
            message: `Sketch "${sk.id}" line "${ent.id}" has zero length`,
            i18nKey: "cad.lint.degenerate_line",
            entityId: ent.id,
          });
        }
      } else if (ent.kind === "circle" || ent.kind === "arc") {
        const r = tryResolveNumber(ent.radius, env, "mm");
        if (r === undefined || r <= 0) {
          layer1Issues.push({
            code: "INVALID_RADIUS",
            layer: 1,
            severity: "error",
            message: `Sketch "${sk.id}" ${ent.kind} "${ent.id}" must have a positive radius`,
            i18nKey: "cad.lint.invalid_radius",
            entityId: ent.id,
          });
        }
      } else if (ent.kind === "rect") {
        const w = tryResolveNumber(ent.width, env, "mm");
        const h = tryResolveNumber(ent.height, env, "mm");
        if (w === undefined || h === undefined || w <= 0 || h <= 0) {
          layer1Issues.push({
            code: "NON_POSITIVE_AREA",
            layer: 1,
            severity: "error",
            message: `Sketch "${sk.id}" rect "${ent.id}" must have positive width and height`,
            i18nKey: "cad.lint.non_positive_area",
            entityId: ent.id,
          });
        }
      } else if (ent.kind === "polyline") {
        const pts = resolvePolyline(ent.vertices, env);
        if (pts.length >= 2) {
          const tess = tessellatePolyline(pts, ent.closed);
          const hits = findSelfIntersections(tess, ent.closed);
          if (hits.length > 0) {
            layer1Issues.push({
              code: "SELF_INTERSECTION",
              layer: 1,
              severity: "error",
              message: `Sketch "${sk.id}" polyline "${ent.id}" has ${hits.length} self-intersection(s)`,
              i18nKey: "cad.lint.self_intersection",
              entityId: ent.id,
              bboxMm: pointsToBBox(tess),
              measured: hits.length,
              limit: 0,
            });
          }
          if (ent.closed) {
            const area = polygonArea(tess);
            if (area <= 1e-6) {
              layer1Issues.push({
                code: "NON_POSITIVE_AREA",
                layer: 1,
                severity: "error",
                message: `Sketch "${sk.id}" closed polyline "${ent.id}" has zero/degenerate area (${area.toFixed(6)} mm^2)`,
                i18nKey: "cad.lint.non_positive_area",
                entityId: ent.id,
                measured: area,
                limit: 1e-6,
              });
            }
          }
        }
      }
    }

    // Check pairwise self-intersections among non-construction line segments in a sketch
    const lineSegs: { id: string; a: Point2D; b: Point2D }[] = [];
    for (const ent of sk.entities) {
      if (ent.kind !== "line" || ent.construction) continue;
      const a = tryResolvePoint(ent.start, env, "mm");
      const b = tryResolvePoint(ent.end, env, "mm");
      if (a && b && distance2D(a, b) > opts.loopCloseToleranceMm) {
        lineSegs.push({ id: ent.id, a, b });
      }
    }
    for (let i = 0; i < lineSegs.length; i++) {
      for (let j = i + 1; j < lineSegs.length; j++) {
        const s1 = lineSegs[i]!;
        const s2 = lineSegs[j]!;
        const sharesEndpoint =
          distance2D(s1.a, s2.a) <= opts.loopCloseToleranceMm ||
          distance2D(s1.a, s2.b) <= opts.loopCloseToleranceMm ||
          distance2D(s1.b, s2.a) <= opts.loopCloseToleranceMm ||
          distance2D(s1.b, s2.b) <= opts.loopCloseToleranceMm;
        if (sharesEndpoint) continue;
        // Strict crossing check (endpoints excluded above)
        const d1 = (s1.b.x - s1.a.x) * (s2.a.y - s1.a.y) - (s1.b.y - s1.a.y) * (s2.a.x - s1.a.x);
        const d2 = (s1.b.x - s1.a.x) * (s2.b.y - s1.a.y) - (s1.b.y - s1.a.y) * (s2.b.x - s1.a.x);
        const d3 = (s2.b.x - s2.a.x) * (s1.a.y - s2.a.y) - (s2.b.y - s2.a.y) * (s1.a.x - s2.a.x);
        const d4 = (s2.b.x - s2.a.x) * (s1.b.y - s2.a.y) - (s2.b.y - s2.a.y) * (s1.b.x - s2.a.x);
        if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
          layer1Issues.push({
            code: "SELF_INTERSECTION",
            layer: 1,
            severity: "error",
            message: `Sketch "${sk.id}" lines "${s1.id}" and "${s2.id}" cross each other`,
            i18nKey: "cad.lint.self_intersection",
            entityId: s1.id,
            bboxMm: pointsToBBox([s1.a, s1.b, s2.a, s2.b]),
          });
        }
      }
    }

    const closure = sketchLoopClosureCheck(sk, env, opts.loopCloseToleranceMm);
    const mustBeClosed = sk.expectedClosed === true || closedRequiredSketches.has(sk.id);
    if (mustBeClosed && (!closure.hasProfile || !closure.closed)) {
      layer1Issues.push({
        code: "OPEN_LOOP",
        layer: 1,
        severity: "error",
        message: `Sketch "${sk.id}" requires a closed profile loop (unpaired open endpoints: ${closure.openEndpoints})`,
        i18nKey: "cad.lint.open_loop",
        entityId: sk.id,
        ...(closure.bbox !== undefined ? { bboxMm: closure.bbox } : {}),
        measured: closure.openEndpoints,
        limit: 0,
      });
    } else if (mustBeClosed && closure.areaMm2 <= 1e-6) {
      layer1Issues.push({
        code: "NON_POSITIVE_AREA",
        layer: 1,
        severity: "error",
        message: `Sketch "${sk.id}" closed profile has non-positive area (${closure.areaMm2.toFixed(6)} mm^2)`,
        i18nKey: "cad.lint.non_positive_area",
        entityId: sk.id,
        measured: closure.areaMm2,
        limit: 1e-6,
      });
    }

    // DOF status checks
    if (sk.dofStatus === "over_constrained") {
      layer1Issues.push({
        code: "DOF_OVER_CONSTRAINED",
        layer: 1,
        severity: "error",
        message: `Sketch "${sk.id}" is over-constrained${sk.conflictingConstraintIds?.length ? ` (conflicts: ${sk.conflictingConstraintIds.join(", ")})` : ""}`,
        i18nKey: "cad.lint.dof_over_constrained",
        entityId: sk.id,
      });
    } else if (sk.dofStatus === "under_constrained") {
      layer1Issues.push({
        code: "DOF_UNDER_CONSTRAINED",
        layer: 1,
        severity: opts.strictDof ? "error" : "warning",
        message: `Sketch "${sk.id}" is under-constrained${sk.dofCount !== undefined ? ` (DOF=${sk.dofCount})` : ""}`,
        i18nKey: "cad.lint.dof_under_constrained",
        entityId: sk.id,
        ...(sk.dofCount !== undefined ? { measured: sk.dofCount, limit: 0 } : {}),
      });
    }
  }

  // Hatch loops must be closed, non-self-intersecting, and positive-area
  for (const h of doc.hatches ?? []) {
    for (let li = 0; li < h.boundaryLoops.length; li++) {
      const loopPts: Point2D[] = [];
      for (const exprPt of h.boundaryLoops[li] ?? []) {
        const p = tryResolvePoint(exprPt, env, "mm");
        if (p) loopPts.push(p);
      }
      if (loopPts.length < 3) {
        layer1Issues.push({
          code: "OPEN_LOOP",
          layer: 1,
          severity: "error",
          message: `Hatch "${h.id}" loop[${li}] has fewer than 3 valid vertices`,
          i18nKey: "cad.lint.open_loop",
          entityId: h.id,
        });
        continue;
      }
      const hits = findSelfIntersections(loopPts, true);
      if (hits.length > 0) {
        layer1Issues.push({
          code: "SELF_INTERSECTION",
          layer: 1,
          severity: "error",
          message: `Hatch "${h.id}" loop[${li}] has ${hits.length} self-intersection(s)`,
          i18nKey: "cad.lint.self_intersection",
          entityId: h.id,
          bboxMm: pointsToBBox(loopPts),
        });
      }
      const area = polygonArea(loopPts);
      if (area <= 1e-6) {
        layer1Issues.push({
          code: "NON_POSITIVE_AREA",
          layer: 1,
          severity: "error",
          message: `Hatch "${h.id}" loop[${li}] has non-positive area (${area.toFixed(6)} mm^2)`,
          i18nKey: "cad.lint.non_positive_area",
          entityId: h.id,
          measured: area,
          limit: 1e-6,
        });
      }
    }
  }

  // 3D solid runtime metrics: watertight + positive volume & area
  for (const m of doc.solidMetrics ?? []) {
    if (!m.isWatertight) {
      layer1Issues.push({
        code: "NON_WATERTIGHT_SOLID",
        layer: 1,
        severity: "error",
        message: `Solid "${m.featureId}" is not watertight`,
        i18nKey: "cad.lint.non_watertight_solid",
        featureId: m.featureId,
      });
    }
    if ((m.nonManifoldEdges ?? 0) > 0 || (m.boundaryEdges ?? 0) > 0) {
      layer1Issues.push({
        code: "NON_MANIFOLD_EDGES",
        layer: 1,
        severity: "error",
        message: `Solid "${m.featureId}" has non-manifold (${m.nonManifoldEdges ?? 0}) or open boundary (${m.boundaryEdges ?? 0}) edges`,
        i18nKey: "cad.lint.non_manifold_edges",
        featureId: m.featureId,
        measured: (m.nonManifoldEdges ?? 0) + (m.boundaryEdges ?? 0),
        limit: 0,
      });
    }
    if (!(m.volumeMm3 > 0)) {
      layer1Issues.push({
        code: "NON_POSITIVE_VOLUME",
        layer: 1,
        severity: "error",
        message: `Solid "${m.featureId}" has non-positive volume (${m.volumeMm3} mm^3)`,
        i18nKey: "cad.lint.non_positive_volume",
        featureId: m.featureId,
        measured: m.volumeMm3,
        limit: 0,
      });
    }
    if (!(m.areaMm2 > 0)) {
      layer1Issues.push({
        code: "NON_POSITIVE_AREA",
        layer: 1,
        severity: "error",
        message: `Solid "${m.featureId}" has non-positive surface area (${m.areaMm2} mm^2)`,
        i18nKey: "cad.lint.non_positive_area",
        featureId: m.featureId,
        measured: m.areaMm2,
        limit: 0,
      });
    }
  }

  // ── Layer 2: Scale/sheet fit, min thickness, corridor clearance, turning circle, bend/fillet radius, dimension overlap
  for (const sheet of doc.sheets) {
    const printable = sheetPrintableArea(sheet);
    const printableW = printable.maxX - printable.minX;
    const printableH = printable.maxY - printable.minY;

    if (sheet.scale !== undefined) {
      try {
        parseScaleRatio(sheet.scale);
      } catch {
        layer2Issues.push({
          code: "INVALID_SHEET_SCALE",
          layer: 2,
          severity: "error",
          message: `Sheet "${sheet.id}" has invalid scale "${String(sheet.scale)}"`,
          i18nKey: "cad.lint.invalid_sheet_scale",
          sheetId: sheet.id,
        });
      }
    }

    const origins = new Set<string>();
    for (const v of sheet.views) {
      if (v.originMm) {
        const key = v.originMm.x + "," + v.originMm.y;
        if (origins.has(key)) layer2Issues.push({
          code: "VIEW_OVERLAPS_VIEW", layer: 2, severity: "error",
          message: "Duplicate view origin on sheet " + sheet.id,
          i18nKey: "diag.view_overlap", sheetId: sheet.id, entityId: v.id,
        });
        origins.add(key);
      }
      let currentScale = 1;
      try {
        currentScale = parseScaleRatio(v.scale ?? sheet.scale ?? 1);
      } catch {
        layer2Issues.push({
          code: "INVALID_VIEW_SCALE",
          layer: 2,
          severity: "error",
          message: `View "${v.id}" on sheet "${sheet.id}" has invalid scale "${String(v.scale)}"`,
          i18nKey: "cad.lint.invalid_view_scale",
          sheetId: sheet.id,
          entityId: v.id,
        });
      }

      if (!v.bboxMm) continue; // Implicit grid cells are resolved during HLR.
      if (!bboxContains(printable, v.bboxMm, 0.1)) {
        const vw = Math.max(1e-3, v.bboxMm.maxX - v.bboxMm.minX);
        const vh = Math.max(1e-3, v.bboxMm.maxY - v.bboxMm.minY);
        const maxFitScale = currentScale * Math.min(printableW / vw, printableH / vh) * 0.9;
        const suggested = formatScaleRatio(recommendStandardScale(maxFitScale));
        layer2Issues.push({
          code: "VIEW_OUT_OF_SHEET_BOUNDS",
          layer: 2,
          severity: "error",
          message: `View "${v.id}" exceeds printable area on sheet "${sheet.id}" (recommended scale: ${suggested})`,
          i18nKey: "cad.lint.view_out_of_sheet_bounds",
          sheetId: sheet.id,
          entityId: v.id,
          bboxMm: v.bboxMm,
          autoHealable: false,
        });
      }

      const tbBox = resolveTitleBlockBBoxMm(sheet);
      if (tbBox && bboxesOverlap(v.bboxMm, tbBox, 0.5)) {
        layer2Issues.push({
          code: "VIEW_OVERLAPS_TITLE_BLOCK",
          layer: 2,
          severity: "error",
          message: `View "${v.id}" overlaps title block on sheet "${sheet.id}"`,
          i18nKey: "cad.lint.view_overlaps_title_block",
          sheetId: sheet.id,
          entityId: v.id,
          bboxMm: mergeBBoxes(v.bboxMm, tbBox),
        });
      }
    }
  }

  // Min thickness & min bend / fillet radius checks
  for (const f of doc.features) {
    if (f.suppressed) continue;
    if (f.thickness !== undefined) {
      const t = tryResolveNumber(f.thickness, env, "mm");
      if (t !== undefined && t < opts.minThicknessMm - 1e-9) {
        layer2Issues.push({
          code: "MIN_THICKNESS_VIOLATION",
          layer: 2,
          severity: "error",
          message: `Feature "${f.id}" thickness ${t.toFixed(2)} mm is below minimum ${opts.minThicknessMm} mm`,
          i18nKey: "cad.lint.min_thickness_violation",
          featureId: f.id,
          measured: t,
          limit: opts.minThicknessMm,
        });
      }
    } else if (f.kind === "extrude" && (f.height ?? f.depth) !== undefined) {
      const d = tryResolveNumber((f.height ?? f.depth)!, env, "mm");
      if (d !== undefined && d > 0 && d < opts.minThicknessMm - 1e-9) {
        layer2Issues.push({
          code: "MIN_THICKNESS_VIOLATION",
          layer: 2,
          severity: "error",
          message: `Extrude "${f.id}" depth ${d.toFixed(2)} mm is below minimum thickness ${opts.minThicknessMm} mm`,
          i18nKey: "cad.lint.min_thickness_violation",
          featureId: f.id,
          measured: d,
          limit: opts.minThicknessMm,
        });
      }
    }
    if (f.kind === "fillet" && f.radius !== undefined) {
      const r = tryResolveNumber(f.radius, env, "mm");
      if (r !== undefined && r < opts.minFilletRadiusMm - 1e-9) {
        layer2Issues.push({
          code: "MIN_FILLET_RADIUS_VIOLATION",
          layer: 2,
          severity: "error",
          message: `Fillet "${f.id}" radius ${r.toFixed(2)} mm is below minimum ${opts.minFilletRadiusMm} mm`,
          i18nKey: "cad.lint.min_fillet_radius_violation",
          featureId: f.id,
          measured: r,
          limit: opts.minFilletRadiusMm,
        });
      }
    }
    if (f.bendRadius !== undefined) {
      const r = tryResolveNumber(f.bendRadius, env, "mm");
      if (r !== undefined && r < opts.minBendRadiusMm - 1e-9) {
        layer2Issues.push({
          code: "MIN_BEND_RADIUS_VIOLATION",
          layer: 2,
          severity: "error",
          message: `Feature "${f.id}" bend radius ${r.toFixed(2)} mm is below minimum ${opts.minBendRadiusMm} mm`,
          i18nKey: "cad.lint.min_bend_radius_violation",
          featureId: f.id,
          measured: r,
          limit: opts.minBendRadiusMm,
        });
      }
    }
  }

  for (const m of doc.solidMetrics ?? []) {
    if (m.minThicknessMm !== undefined && m.minThicknessMm < opts.minThicknessMm - 1e-9) {
      layer2Issues.push({
        code: "MIN_THICKNESS_VIOLATION",
        layer: 2,
        severity: "error",
        message: `Solid "${m.featureId}" measured min wall thickness ${m.minThicknessMm.toFixed(2)} mm < ${opts.minThicknessMm} mm`,
        i18nKey: "cad.lint.min_thickness_violation",
        featureId: m.featureId,
        measured: m.minThicknessMm,
        limit: opts.minThicknessMm,
      });
    }
  }

  // Architectural corridor clearance (>=600mm standard / >=900mm accessible) & 1525mm turning circle
  for (const corridor of doc.corridors ?? []) {
    const clearW = tryResolveNumber(corridor.clearWidthMm, env, "mm");
    const minW = corridor.accessible ? opts.minAccessibleCorridorWidthMm : opts.minCorridorWidthMm;
    if (clearW !== undefined && clearW < minW - 1e-9) {
      layer2Issues.push({
        code: corridor.accessible ? "CORRIDOR_ACCESSIBLE_CLEARANCE" : "CORRIDOR_CLEARANCE",
        layer: 2,
        severity: "error",
        message: `Corridor "${corridor.id}" clear width ${clearW.toFixed(0)} mm is below ${corridor.accessible ? "accessible " : ""}minimum ${minW} mm`,
        i18nKey: corridor.accessible ? "cad.lint.corridor_accessible_clearance" : "cad.lint.corridor_clearance",
        entityId: corridor.id,
        ...(corridor.bboxMm !== undefined ? { bboxMm: corridor.bboxMm } : {}),
        measured: clearW,
        limit: minW,
      });
    }
  }

  const obstacles: readonly CadObstacle[] = doc.obstacles ?? [];
  for (const tc of doc.turningCircles ?? []) {
    const diameter = tryResolveNumber(tc.diameterMm, env, "mm");
    const required = tc.requiredDiameterMm ?? opts.minTurningCircleDiameterMm;
    const center = tryResolvePoint(tc.center, env, "mm");
    if (diameter !== undefined && diameter < required - 1e-9) {
      layer2Issues.push({
        code: "TURNING_CIRCLE_TOO_SMALL",
        layer: 2,
        severity: "error",
        message: `Turning circle "${tc.id}" diameter ${diameter.toFixed(0)} mm is below required ${required} mm`,
        i18nKey: "cad.lint.turning_circle_too_small",
        entityId: tc.id,
        ...(center !== undefined
          ? {
              bboxMm: {
                minX: center.x - required * 0.5,
                minY: center.y - required * 0.5,
                maxX: center.x + required * 0.5,
                maxY: center.y + required * 0.5,
              },
            }
          : {}),
        measured: diameter,
        limit: required,
      });
    }
    if (center !== undefined && diameter !== undefined) {
      const checkRadius = Math.max(diameter, required) * 0.5;
      for (const obs of obstacles) {
        if (circleIntersectsBBox(center, checkRadius, obs.bboxMm)) {
          layer2Issues.push({
            code: "TURNING_CIRCLE_OBSTRUCTED",
            layer: 2,
            severity: "error",
            message: `Turning circle "${tc.id}" (${(checkRadius * 2).toFixed(0)} mm) is obstructed by "${obs.id}"`,
            i18nKey: "cad.lint.turning_circle_obstructed",
            entityId: tc.id,
            bboxMm: mergeBBoxes(
              {
                minX: center.x - checkRadius,
                minY: center.y - checkRadius,
                maxX: center.x + checkRadius,
                maxY: center.y + checkRadius,
              },
              obs.bboxMm,
            ),
          });
        }
      }
    }
  }

  // Min plotted text height warning
  for (const d of doc.dimensions ?? []) {
    const h = tryResolveNumber(d.textHeightMm ?? 3.5, env, "mm") ?? 3.5;
    if (h < opts.minTextHeightMm - 1e-9) {
      layer2Issues.push({
        code: "TEXT_HEIGHT_TOO_SMALL",
        layer: 2,
        severity: "warning",
        message: `Dimension "${d.id}" text height ${h.toFixed(2)} mm is below ISO minimum ${opts.minTextHeightMm} mm`,
        i18nKey: "cad.lint.text_height_too_small",
        entityId: d.id,
        ...(d.sheetId !== undefined ? { sheetId: d.sheetId } : {}),
        measured: h,
        limit: opts.minTextHeightMm,
      });
    }
  }

  // Dimension text / GD&T overlap detection & deterministic staggering self-heal
  const dims = doc.dimensions ?? [];
  const gdts = doc.gdtFrames ?? [];
  if (dims.length + gdts.length >= 2) {
    if (opts.autoHeal) {
      const healed = staggerOverlappingDimensions(dims, gdts, env, opts.staggerStepMm);
      if (healed.healingActions.length > 0) {
        healingActions.push(...healed.healingActions);
        doc = {
          ...doc,
          dimensions: healed.dimensions,
          gdtFrames: healed.gdtFrames,
        };
      }
      if (healed.remainingOverlaps > 0) {
        for (const [idA, idB] of healed.overlapPairs) {
          layer2Issues.push({
            code: "DIMENSION_TEXT_OVERLAP",
            layer: 2,
            severity: "error",
            message: `Annotation "${idA}" still overlaps "${idB}" after auto-staggering`,
            i18nKey: "cad.lint.dimension_text_overlap",
            entityId: idA,
            autoHealable: false,
          });
        }
      }
    } else {
      const dryCheck = staggerOverlappingDimensions(dims, gdts, env, opts.staggerStepMm, 0);
      for (const [idA, idB] of dryCheck.overlapPairs) {
        layer2Issues.push({
          code: "DIMENSION_TEXT_OVERLAP",
          layer: 2,
          severity: "error",
          message: `Annotation "${idA}" overlaps "${idB}"`,
          i18nKey: "cad.lint.dimension_text_overlap",
          entityId: idA,
          autoHealable: true,
        });
      }
    }

    // Leader segment vs other annotation text/GD&T box overlap detection
    const finalDims = doc.dimensions ?? [];
    const finalGdts = doc.gdtFrames ?? [];
    const boxes: { id: string; sheetId: string; box: BBox2D }[] = [
      ...finalDims.map((d) => ({
        id: d.id,
        sheetId: d.sheetId ?? "__default__",
        box: estimateDimensionBBox(d, env),
      })),
      ...finalGdts.map((g) => ({
        id: g.id,
        sheetId: g.sheetId ?? "__default__",
        box: estimateGdtBBox(g, env),
      })),
    ];
    const checkLeaders = (
      ownerId: string,
      sheetId: string,
      rawPts: readonly Point2DExpr[] | undefined,
    ): void => {
      if (!rawPts || rawPts.length < 2) return;
      const pts: Point2D[] = [];
      for (const rp of rawPts) {
        const p = tryResolvePoint(rp, env, "mm");
        if (p) pts.push(p);
      }
      for (let s = 0; s < pts.length - 1; s++) {
        const a = pts[s]!;
        const b = pts[s + 1]!;
        for (const target of boxes) {
          if (target.id === ownerId || target.sheetId !== sheetId) continue;
          if (segmentIntersectsInteriorBBox(a, b, target.box)) {
            layer2Issues.push({
              code: "LEADER_CROSSES_ANNOTATION",
              layer: 2,
              severity: "warning",
              message: `Leader line of "${ownerId}" crosses annotation "${target.id}"`,
              i18nKey: "cad.lint.leader_crosses_annotation",
              entityId: ownerId,
              ...(sheetId !== "__default__" ? { sheetId } : {}),
              bboxMm: target.box,
              autoHealable: false,
            });
          }
        }
      }
    };
    for (const d of finalDims) checkLeaders(d.id, d.sheetId ?? "__default__", d.leaderPoints);
    for (const g of finalGdts) checkLeaders(g.id, g.sheetId ?? "__default__", g.leaderPoints);
  }

  // ── Layer 3: Hotspot crop(x1, y1, x2, y2) generation for dense dimensions, title blocks & issues
  const hotspotCrops = buildHotspotCrops(doc, env, [...layer1Issues, ...layer2Issues], opts);
  for (const crop of hotspotCrops) {
    if (crop.issueCodes.length > 0) {
      layer3Issues.push({
        code: "HOTSPOT_REVIEW_REQUIRED",
        layer: 3,
        severity: "info",
        message: `Inspect hotspot "${crop.id}" (${crop.reason}): ${crop.issueCodes.join(", ")}`,
        i18nKey: "cad.lint.hotspot_review_required",
        ...(crop.sheetId !== undefined ? { sheetId: crop.sheetId } : {}),
        bboxMm: {
          minX: crop.bboxMm.x1,
          minY: crop.bboxMm.y1,
          maxX: crop.bboxMm.x2,
          maxY: crop.bboxMm.y2,
        },
      });
    }
  }

  const layer1 = summarizeLayer(layer1Issues);
  const layer2 = summarizeLayer(layer2Issues);
  const layer3 = summarizeLayer(layer3Issues);
  const issues = [...layer1Issues, ...layer2Issues, ...layer3Issues];

  return {
    passed: layer1.passed && layer2.passed,
    tier2Promotion,
    layer1,
    layer2,
    layer3,
    issues,
    healingActions,
    hotspotCrops,
    healedDocument: doc,
    evaluatedVariables: env,
    ...(dagResult.diagnostics.length && { dagDiagnostics: dagResult.diagnostics }),
    featureOrder: dagResult.orderIds,
  };
}
