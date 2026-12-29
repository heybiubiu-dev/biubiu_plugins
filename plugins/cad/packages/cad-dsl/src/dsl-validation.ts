import { validDrawingSectionPlane, type CadDocumentAst, DRAWING_VIEW_KINDS, PAPER_SIZES_MM, SOLID_FEATURE_KINDS } from "./ast.js";

export function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
      a.every((item, index) => sameJsonValue(item, b[index]));
  }
  // Coordinate arrays can contain independently allocated { x, y, z } records.
  const entries = Object.entries(a);
  return entries.length === Object.keys(b).length &&
    entries.every(([key, value]) => Object.hasOwn(b, key) && sameJsonValue(value, (b as Record<string, unknown>)[key]));
}

export function assertAliases(item: object, keys: readonly string[]): void {
  const record = item as Record<string, unknown>;
  const first = keys.find(key => record[key] !== undefined);
  if (first === undefined) return;
  for (const key of keys) {
    if (record[key] !== undefined && !sameJsonValue(record[first], record[key])) {
      throw new TypeError("Conflicting attributes: " + first + " and " + key);
    }
  }
}

export function assertConstraintValues(c: { kind?: unknown; value?: unknown; valueDeg?: unknown }): void {
  choice(c.kind, constraintKinds, "constraint kind");
  if (c.kind === "angle") {
    assertAliases(c, ["value", "valueDeg"]);
  } else if (c.valueDeg !== undefined) {
    throw new TypeError("valueDeg requires an angle constraint");
  } else if (c.value !== undefined && c.kind !== "distance" && c.kind !== "radius" && c.kind !== "diameter") {
    throw new TypeError("Unexpected value for non-dimensional constraint");
  }
}

export function isValidDslIdent(id: unknown): id is string {
  return typeof id === "string" && /^[^\s="';#()[\]{},]+$/.test(id) && !id.includes("//");
}

export function isValidViewIdent(id: unknown): id is string {
  return isValidDslIdent(id) && id !== "auto";
}

export function isValidVariableName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

function validList(ids: unknown): boolean {
  return Array.isArray(ids) && ids.every(isValidDslIdent);
}

export function validFeatureIdentifiers(feature: object): boolean {
  const f = feature as Record<string, unknown>;
  return ["id", "targetFeatureId", "sketchId", "pathSketchId"].every(k =>
    f[k] === undefined || isValidDslIdent(f[k])) &&
    ["dependsOn", "toolFeatureIds", "profileIds"].every(k => f[k] === undefined || validList(f[k]));
}

// Document IDs and display strings (including layer names) are quoted literals.
// Only identifiers and references emitted as DSL tokens need this restriction.
export function assertDocumentIdentifiers(doc: CadDocumentAst): void {
  function id(value: unknown): void {
    if (!isValidDslIdent(value)) throw new SyntaxError("Invalid DSL identifier: " + String(value));
  }
  function optional(value: unknown): void {
    if (value !== undefined) id(value);
  }
  for (const name of Object.keys(doc.variables)) {
    if (!isValidVariableName(name)) throw new SyntaxError("Invalid variable name: " + name);
  }
  for (const layer of doc.layers === undefined ? [] : doc.layers) id(layer.id);
  for (const sk of doc.sketches) {
    id(sk.id);
    for (const entity of sk.entities ?? []) id(entity.id);
    for (const c of sk.constraints ?? []) {
      id(c.id);
      optional(c.axisRef);
      if (!validList(c.refs)) throw new SyntaxError("Invalid constraint references: " + c.id);
    }
  }
  for (const f of doc.features) {
    id(f.id);
    if (!validFeatureIdentifiers(f)) throw new SyntaxError("Invalid feature reference: " + f.id);
  }
  for (const d of doc.dimensions ?? []) {
    id(d.id);
    optional(d.sheetId);
    optional(d.viewId);
  }
  for (const frame of doc.gdtFrames ?? []) {
    id(frame.id);
    optional(frame.sheetId);
    optional(frame.targetRef);
    if (!validList(frame.datums)) throw new SyntaxError("Invalid datum references: " + frame.id);
  }
  for (const c of doc.corridors ?? []) id(c.id);
  for (const c of doc.turningCircles ?? []) id(c.id);
  for (const sheet of doc.sheets) {
    id(sheet.id);
    for (const v of sheet.views) {
      if ((v.id !== undefined && !isValidViewIdent(v.id)) ||
          (v.sourceFeatureId !== undefined && !isValidViewIdent(v.sourceFeatureId))) {
        throw new SyntaxError("Invalid view identifier or source on sheet " + sheet.id);
      }
    }
  }
}

const standards = ["ISO", "GB", "ASME"];
const projections = ["first_angle", "third_angle"];
const lengths = ["mm", "cm", "m", "in"];
const booleanOps = ["union", "subtract", "intersect"];
export const constraintKinds = ["coincident", "horizontal", "vertical", "parallel", "perpendicular",
  "tangent", "concentric", "equal", "distance", "angle", "symmetric", "fixed", "radius", "diameter"];
export const dimensionKinds = ["linear", "aligned", "radius", "diameter", "angular", "ordinate"];
export const characteristics = ["flatness", "straightness", "circularity", "cylindricity", "profile_line",
  "profile_surface", "parallelism", "perpendicularity", "angularity", "position", "concentricity",
  "symmetry", "circular_runout", "total_runout"];

function choice(value: unknown, options: readonly string[], key: string): void {
  if (value !== undefined && (typeof value !== "string" || !options.includes(value))) {
    throw new TypeError("Invalid " + key + ": " + String(value));
  }
}

function fields(item: object, type: "string" | "number" | "boolean" | "scalar", ...keys: string[]): void {
  if (!item || typeof item !== "object" || Array.isArray(item)) throw new TypeError("Expected a CAD record");
  for (const key of keys) {
    const value = Reflect.get(item, key);
    if (value === undefined) continue;
    const valid = type === "scalar" ? Number.isFinite(value) || (typeof value === "string" && value.trim())
      : type === "number" ? Number.isFinite(value) : typeof value === type;
    if (!valid) throw new TypeError("Invalid " + key + ": expected " + type);
  }
}

function plane(value: unknown): void {
  if (value === undefined || typeof value === "string") return choice(value, ["XY", "XZ", "YZ"], "plane");
  if (!value || typeof value !== "object") throw new TypeError("Invalid plane");
  for (const key of ["origin", "normal", "xAxis"]) {
    const point = Reflect.get(value, key);
    fields(point, "number", "x", "y", "z");
    if (![point.x, point.y, point.z].every(Number.isFinite)) throw new TypeError("Invalid plane " + key);
  }
}

export function assertFeatureValues(f: Record<string, unknown>): void {
  choice(f.kind, SOLID_FEATURE_KINDS, "feature kind");
  choice(f.op, SOLID_FEATURE_KINDS, "feature op");
  choice(f.precision, ["csg_fast", "brep_exact"], "precision");
  choice(f.booleanOp, booleanOps, "booleanOp");
  choice(f.operation, booleanOps, "operation");
  choice(f.schema, ["AP203", "AP214", "AP242"], "schema");
  plane(f.plane);
  fields(f, "boolean", "suppressed");
  fields(f, "string", "label", "edgeSelector", "faceSelector", "filePath");
  fields(f, "scalar", "width", "depth", "height", "rBottom", "rTop", "r_bottom", "r_top", "segments",
    "angleDeg", "angle", "angle_deg", "totalAngleDeg", "total_angle_deg", "thickness", "radius",
    "bendRadius", "distance", "count", "spacing", "z0", "divsU", "divsV", "divs_u", "divs_v");
}

function drawingOptions(item: object): void {
  fields(item, "boolean", "showHiddenLines", "showCenterlines", "showCenterLines");
  fields(item, "scalar", "scale");
  assertAliases(item, ["showCenterlines", "showCenterLines"]);
}

export function assertVariableValues(variables: CadDocumentAst["variables"]): void {
  for (const def of Object.values(variables)) {
    choice(def.unit, [...lengths, "deg", "rad", "count"], "variable unit");
    fields(def, "number", "min", "max");
    fields(def, "string", "description", "i18nKey");
    if (def.value === undefined) throw new TypeError("Missing variable value");
    if (typeof def.value !== "boolean") fields(def, "scalar", "value");
  }
}

function pointValues(point: unknown): void {
  if (point !== undefined) fields(point as object, "scalar", "x", "y", "bulge");
}

// Validate the wire values, not their coerced or unit-converted equivalents.
// Optional fields are still type checked even on currently unused records.
export function assertDocumentValues(doc: CadDocumentAst): void {
  choice(doc.unit, lengths, "unit");
  choice(doc.standard, standards, "standard");
  fields(doc, "string", "id", "title");
  assertVariableValues(doc.variables);
  for (const layer of doc.layers === undefined ? [] : doc.layers) {
    choice(layer.lineType, ["continuous", "dashed", "center", "phantom", "hidden"], "lineType");
    fields(layer, "string", "name", "colorToken", "colorHex", "spotColor");
    fields(layer, "number", "lineWeightMm");
    if (layer.lineWeightMm !== undefined && layer.lineWeightMm < 0) throw new TypeError("Invalid lineWeightMm");
    fields(layer, "boolean", "visible", "locked", "printable");
  }
  for (const sk of doc.sketches) {
    plane(sk.plane);
    fields(sk, "string", "layer");
    fields(sk, "boolean", "expectedClosed");
    fields(sk, "scalar", "offsetMm");
    fields(sk, "number", "dofCount", "residualMm");
    choice(sk.dofStatus, ["fully_constrained", "under_constrained", "over_constrained", "unknown"], "dofStatus");
    for (const c of sk.constraints ?? []) {
      fields(c, "scalar", "value", "valueDeg");
      assertConstraintValues(c);
    }
  }
  for (const group of [...doc.sketches, ...doc.blocks ?? []]) {
    for (const e of group.entities ?? []) {
      choice(e.kind, ["point", "line", "rect", "arc", "circle", "ellipse", "polyline", "spline", "text"], "entity kind");
      fields(e, "boolean", "construction", "closed");
      for (const key of ["p", "start", "end", "center", "origin", "position"]) pointValues(Reflect.get(e, key));
      if (e.kind === "polyline") for (const vertex of e.vertices) pointValues(vertex);
      if (e.kind === "spline") for (const point of e.controlPoints) pointValues(point);
      fields(e, "string", "content", "layer");
      fields(e, "scalar", "radius", "width", "height", "cornerRadius", "startAngleDeg", "endAngleDeg",
        "heightMm", "rotationDeg", "rx", "ry", "degree");
    }
  }
  for (const f of doc.features) assertFeatureValues(f as unknown as Record<string, unknown>);
  for (const d of doc.dimensions ?? []) {
    pointValues(d.textPos);
    for (const point of d.anchorPoints) pointValues(point);
    for (const point of d.leaderPoints ?? []) pointValues(point);
    choice(d.kind, dimensionKinds, "dimension kind");
    choice(d.axis, ["x", "y"], "axis");
    choice(d.standard, standards, "standard");
    fields(d, "scalar", "value", "textHeightMm", "rotationDeg");
    fields(d, "string", "textOverride", "layer");
    if (d.tolerance !== undefined) {
      fields(d.tolerance, "number", "plusMm", "minusMm");
      fields(d.tolerance, "string", "fitClass");
    }
  }
  for (const g of doc.gdtFrames ?? []) {
    pointValues(g.position);
    for (const point of g.leaderPoints ?? []) pointValues(point);
    choice(g.characteristic, characteristics, "GD&T characteristic");
    choice(g.materialCondition, ["MMC", "LMC", "RFS"], "materialCondition");
    fields(g, "boolean", "diameterZone");
    fields(g, "scalar", "toleranceValueMm", "heightMm");
    fields(g, "string", "layer");
  }
  for (const c of doc.corridors ?? []) {
    fields(c, "boolean", "accessible");
    fields(c, "scalar", "clearWidthMm");
    fields(c, "string", "label");
  }
  for (const c of doc.turningCircles ?? []) {
    pointValues(c.center);
    fields(c, "scalar", "diameterMm");
    fields(c, "number", "requiredDiameterMm");
    fields(c, "string", "label");
  }
  for (const metric of doc.solidMetrics ?? []) {
    fields(metric, "boolean", "isWatertight");
    fields(metric, "string", "featureId");
    fields(metric, "number", "volumeMm3", "areaMm2", "nonManifoldEdges", "boundaryEdges", "minThicknessMm");
    if (metric.bboxMinMm !== undefined) fields(metric.bboxMinMm, "number", "x", "y", "z");
    if (metric.bboxMaxMm !== undefined) fields(metric.bboxMaxMm, "number", "x", "y", "z");
  }
  for (const sheet of doc.sheets) {
    drawingOptions(sheet);
    fields(sheet, "string", "name");
    choice(sheet.size, Object.keys(PAPER_SIZES_MM), "sheet size");
    choice(sheet.orientation, ["landscape", "portrait"], "orientation");
    choice(sheet.projection, projections, "projection");
    choice(sheet.standard, standards, "standard");
    const block = sheet.titleBlock;
    if (block !== undefined) {
      fields(block, "string", "id", "title", "partNumber", "revision", "author", "scaleText", "material", "date");
      fields(block, "number", "sheetIndex", "sheetCount");
      choice(block.standard, standards, "title block standard");
      choice(block.unit, lengths, "title block unit");
      choice(block.projection, projections, "title block projection");
      if (block.bboxMm !== undefined) fields(block.bboxMm, "number", "minX", "minY", "maxX", "maxY");
      if (block.customFields !== undefined) fields(block.customFields, "string", ...Object.keys(block.customFields));
    }
    for (const v of sheet.views) {
      drawingOptions(v);
      choice(v.kind, DRAWING_VIEW_KINDS, "view kind");
      fields(v, "string", "sectionLabel", "label");
      if (v.sectionPlane !== undefined && (v.kind !== "section" || !validDrawingSectionPlane(v.sectionPlane))) {
        throw new TypeError("Invalid drawing sectionPlane");
      }
      if (v.originMm !== undefined) fields(v.originMm, "number", "x", "y");
      if (v.bboxMm !== undefined) fields(v.bboxMm, "number", "minX", "minY", "maxX", "maxY");
    }
  }
}
