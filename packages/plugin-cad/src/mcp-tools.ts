import type { PluginMcpToolHandler } from "@biubiu/plugin-sdk";
import {
  type CadDocumentAst,
  isValidDslIdent, isValidVariableName, isValidViewIdent,
  assertFeatureFlags, createCadDocument, isCadLengthUnit, normalizeAndEvaluateDocument,
  detectTier2Promotion,
  parseCadDsl,
  parseScaleRatio,
  sortFeatureTimeline,
  verifyCadDocument,
} from "@heybiubiu/cad-dsl";
import { lowerDrawing, lowerSketch, sketchSection } from "./lower-2d.js";
import { utf8ByteLength } from "./svg-render.js";
import { tCad } from "./i18n.js";
import { getTier2AdapterIfVerified, getTier2Status } from "./tier2-bridge.js";
import {
  DEFAULT_CAD_CMYK_COLOR_MAPPINGS,
  type CadImportDiagnostic,
  type CadMesh3D,
  sheetOptions, sheetDimensions,
  type CadStandard,
} from "./types.js";
import {
  assertValidSolid,
  buildSolidViaWasm,
  conflictingCenterlines,
  deriveFeatureBodiesFromFeatures,
  validDependencies,
  hasCadWasm,
  importDwgViaWasm,
  invokeCadWasmJson,
  normalizeRustDiagnostics,
  projectViewsViaWasm,
  resolveExtrudeHoles,
  verifyStoredSolidMesh,
  type RustCadDrawing,
} from "./wasm-bridge.js";

function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, "");
  if (typeof atob === "function") {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const lut = new Uint8Array(128).fill(255);
  for (let i = 0; i < alphabet.length; i += 1) lut[alphabet.charCodeAt(i)] = i;
  const trimmed = clean.replace(/=+$/, "");
  const out = new Uint8Array(Math.floor((trimmed.length * 3) / 4));
  let pos = 0;
  for (let i = 0; i < trimmed.length; i += 4) {
    const a = lut[trimmed.charCodeAt(i)] ?? 0;
    const b = lut[trimmed.charCodeAt(i + 1)] ?? 0;
    const c = i + 2 < trimmed.length ? (lut[trimmed.charCodeAt(i + 2)] ?? 0) : 0;
    const d = i + 3 < trimmed.length ? (lut[trimmed.charCodeAt(i + 3)] ?? 0) : 0;
    out[pos++] = (a << 2) | (b >> 4);
    if (i + 2 < trimmed.length) out[pos++] = ((b & 15) << 4) | (c >> 2);
    if (i + 3 < trimmed.length) out[pos++] = ((c & 3) << 6) | d;
  }
  return out;
}

function asStandard(raw: unknown): CadStandard {
  return raw === "ISO" || raw === "GB" || raw === "ASME" ? raw : "ISO";
}

function extractVariablesMap(rawVars: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!rawVars || typeof rawVars !== "object") return out;
  for (const [k, v] of Object.entries(rawVars as Record<string, unknown>)) {
    if (typeof v === "number" && Number.isFinite(v)) {
      out[k] = v;
    } else if (v && typeof v === "object" && typeof (v as { value?: unknown }).value === "number") {
      out[k] = (v as { value: number }).value;
    }
  }
  return out;
}

// Leave room for inspector defaults and subsequent edits under Desktop's 64 KiB cap.
const PROPS_BUDGET = 48 * 1024;
function compactProps(base: Record<string, unknown>, field: "solid" | "mesh", mesh: CadMesh3D | null) {
  const full = mesh ? { ...base, [field]: mesh } : base;
  if (utf8ByteLength(JSON.stringify(full)) <= PROPS_BUDGET) return full;
  if (!mesh || mesh.tier !== "tier1-mit") return null; // never approximate an exact B-Rep
  const metrics = {
    volumeMm3: mesh.volumeMm3, surfaceAreaMm2: mesh.surfaceAreaMm2, centroid: mesh.centroid,
    bbox: mesh.bbox, isWatertight: mesh.isWatertight, tier: mesh.tier,
    vertexCount: mesh.vertices.length / 3, triangleCount: mesh.indices.length / 3,
  };
  const compact = { ...base, metrics };
  return utf8ByteLength(JSON.stringify(compact)) <= PROPS_BUDGET ? compact : null;
}

function propsTooLarge() {
  return { result: { ok: false, stage: "serialize", error: "CAD_PROPS_TOO_LARGE" } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validStrings(input: Record<string, unknown>, ...fields: string[]): boolean {
  return fields.every(key => input[key] === undefined || typeof input[key] === "string");
}

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function invalidInput() {
  return { result: { ok:false, error:"INVALID_INPUT" } };
}

type Feature = Record<string, unknown>;

// Even a mixed timeline can contain a duplicate named pair. Diagnose that pair
// without treating two absent ids as duplicates or traversing malformed edges.
function invalidTimeline(features: Feature[]) {
  const named = features.filter(f => nonblank(f.id)).map(f => ({ id: f.id, dependsOn: [] }));
  const { diagnostics } = sortFeatureTimeline(named as unknown as CadDocumentAst["features"]);
  const first = diagnostics[0];
  return first ? { result: { ok: false, stage: "verify", code: first.code, error: first.message, diagnostics } }
    : invalidInput();
}

let evalPartCounter = 0;

export const cadEvalTool: PluginMcpToolHandler = {
  name: "cad_eval",
  async execute(input, context) {
    if (!isRecord(input) || !validStrings(input,"locale","nodeId") ||
        (input.ast !== undefined && !isRecord(input.ast)) ||
        (input.sourceCode !== undefined && !nonblank(input.sourceCode))) return invalidInput();
    const locale = typeof input.locale === "string" ? input.locale : context?.locale;
    if (input.ast !== undefined && input.sourceCode !== undefined) return invalidInput();
    let ast: Record<string, unknown> | undefined;
    if (typeof input.sourceCode === "string") {
      const parsed = parseCadDsl(input.sourceCode);
      if (!parsed.ok || !parsed.document) {
        return {
          result: {
            ok: false,
            stage: "parse",
            errors: parsed.errors,
          },
        };
      }
      ast = parsed.document;
    } else {
      ast = input.ast;
    }
    if (!ast) {
      return {
        result: { ok: false, error: "cad_eval requires either ast or sourceCode" },
      };
    }

    let verificationInput = ast;
    if (Array.isArray(ast.features)) {
      if (!ast.features.every(isRecord)) return invalidInput();
      if (!validDependencies(ast.features)) return invalidTimeline(ast.features);
      // The verifier indexes by id. Anonymous timelines have no edges, so use
      // stable positional ids for verification without modifying the caller's AST.
      if (ast.features.length && ast.features[0]!.id === undefined) {
        verificationInput = { ...ast, features: ast.features.map((f, i) => ({ ...f, id: "f" + i, dependsOn: [] })) };
      }
    }
    const verification = verifyCadDocument(verificationInput, { autoHeal: true });
    if (!verification.passed) {
      const diagnostics = verification.dagDiagnostics;
      if (diagnostics?.length) {
        return { result: { ok: false, stage: "verify", verification, code: diagnostics[0]!.code,
          error: diagnostics[0]!.message, diagnostics } };
      }
      return { result: { ok: false, stage: "verify", verification } };
    }
    const diagnostics: CadImportDiagnostic[] = [];
    const tier2Info = detectTier2Promotion(verification.healedDocument);

    let solid: CadMesh3D | null = null;
    const timeline = verification.healedDocument.features as Array<Record<string, unknown>>;
    const doc = verification.healedDocument as unknown as CadDocumentAst;
    const solved = new Map<string, ReturnType<typeof lowerSketch>>();
    const byId = new Map(timeline.map((f) => [f.id, f]));
    const numericVars = extractVariablesMap(verification.evaluatedVariables);
    const consumedSketches = new Set<string>();
    const features: Feature[] = [];
    let featureBodies: Record<string, Feature> | undefined;
    function section(id: unknown) {
      const sketch = doc.sketches.find(sk => sk.id === id);
      if (!sketch) throw new Error("Missing sketch " + id);
      return sketchSection(sketch, solved.get(sketch.id)!, numericVars);
    }
    function resolveProfiles(feature: Record<string, unknown>): Record<string, unknown> {
      const body = { ...feature };
      if (feature.suppressed === true) return body;
      for (const [key,value] of Object.entries(feature)) {
        if (/sketchIds?$/i.test(key) || key === "profileIds") {
          for (const id of Array.isArray(value) ? value : [value]) {
            if (typeof id === "string") consumedSketches.add(id);
          }
        } else if (["target","a","b"].includes(key) && value && typeof value === "object") {
          body[key] = resolveProfiles(value as Record<string, unknown>);
        }
      }
      const kind = body.op ?? body.kind;
      if (kind === "loft" && Array.isArray(body.profileIds)) {
        const sections = body.profileIds.map(section);
        for (let i = 1; i < sections.length; i++) {
          const a = sections[i-1]!, b = sections[i]!;
          if (a.plane === b.plane && Math.abs(a.offset - b.offset) < 1e-6) {
            throw new Error("Loft requires non-coplanar profiles");
          }
        }
        body.profiles = sections.map(s => s.section());
      }
      if (typeof body.sketchId === "string") {
        const sketch = section(body.sketchId);
        if (kind === "extrude") {
          const loop = sketch.profile();
          body.z0 = body.z0 ?? sketch.offset;
          // Extrude in local +Z, then place the solid along the positive
          // missing coordinate. Compensate the in-plane axis flip before rotating.
          if (sketch.plane === "XZ" || sketch.plane === "YZ") {
            const xz = sketch.plane === "XZ";
            const project = (x: number, y: number) => xz ? [x, -y] : [-y, x];
            body.outer = loop.map(({ x, y }) => project(x, y));
            if (body.holes !== undefined) {
              body.holes = resolveExtrudeHoles(body.holes, numericVars)
                .map(hole => hole.map(([x, y]) => project(x, y)));
            }
            const { id, dependsOn, suppressed, booleanOp, operation, ...target } = body;
            return {
              id, dependsOn, ...(suppressed !== undefined && { suppressed }),
              op: "rotate", axis: xz ? [1, 0, 0] : [0, 1, 0], angleDeg: xz ? -90 : 90, target,
              ...(typeof booleanOp === "string" && { booleanOp }),
              ...(typeof operation === "string" && { operation }),
            };
          }
          body.outer = loop;
        } else if (kind === "revolve") {
          body.profileRz = sketch.profile().map(({x,y}) => [x,y+sketch.offset]);
        } else if (kind === "sweep") {
          body.profile = sketch.profile().map(({x,y}) => [x,y,0]);
          body.rail = section(body.pathSketchId).rail();
        }
      }
      return body;
    }
    try {
      for (const sk of doc.sketches) solved.set(sk.id, lowerSketch(sk,numericVars));
      // Persist each definition exactly once. Only sketch profiles are lowered
      // here; all solid references remain editable edges in the ordered timeline.
      for (const id of verification.featureOrder) features.push(resolveProfiles(byId.get(id)!));
      if (doc.sheets.some(s => s.views?.some(v => v.sourceFeatureId !== undefined))) {
        featureBodies = deriveFeatureBodiesFromFeatures(features);
      }
    } catch (err) {
      return { result: { ok:false, stage:"build", error:String(err) } };
    }

    if (tier2Info.required) {
      const check = getTier2AdapterIfVerified(tier2Info.operations.join(", "), locale);
      if (!check.ok) diagnostics.push(check.diagnostic);
      return { result: { ok: false, stage: "tier2", tier2Promotion: tier2Info, diagnostics } };
    }

    if (features.length > 0) {
      try {
        solid = buildSolidViaWasm({ features, variables: numericVars, locale });
      } catch (err) {
        return { result: { ok: false, stage: "build", error: String(err) } };
      }
    }

    const sheets: Partial<CadDocumentAst["sheets"][number]>[] = doc.sheets.length ? [...doc.sheets] : [{}];
    const baseId = typeof input.nodeId === "string" && input.nodeId.trim() ? input.nodeId.trim() : `cad_sheet_${Date.now()}`;
    const evalPartId = `${baseId}#${++evalPartCounter}`;
    const ops: Array<Record<string, unknown>> = [];
    const changes: string[] = [];
    let x = 0;
    for (const [index, sheet] of sheets.entries()) {
      let entities;
      try {
        entities = lowerDrawing(doc, numericVars, solid ? consumedSketches : undefined, sheet.id, solved);
      } catch (err) {
        return { result: { ok: false, stage: "sketch", error: String(err) } };
      }
      const viewSpecs = sheet.views?.map(v => ({
        kind:v.kind, originMm:v.originMm, showHiddenLines:v.showHiddenLines,
        ...(v.sourceFeatureId !== undefined && { sourceFeatureId:v.sourceFeatureId }),
        showCenterlines:v.showCenterlines ?? v.showCenterLines,
        ...(v.scale !== undefined && { scaleRatio:1 / parseScaleRatio(v.scale) }),
      }));
      const options = sheetOptions({ sheetSize:sheet.size, orientation:sheet.orientation, viewSpecs });
      if (!options) return { result: { ok:false, stage:"verify", error:"INVALID_SHEET" } };
      const standard = asStandard(sheet.standard ?? doc.standard);
      const title = doc.title ?? sheet.name ?? tCad("sheet.title_default", undefined, locale);
      const scaleRatio = 1 / parseScaleRatio(sheet.scale ?? 1);
      const sheetNumber = sheet.titleBlock?.partNumber ?? "CAD-" + String(index+1).padStart(3,"0");
      for (const { sourceFeatureId: id } of viewSpecs ?? []) {
        if (id === undefined) continue;
        if (!featureBodies?.[id] || verificationInput !== ast) {
          return { result: { ok:false, stage:"verify", code:"VIEW_MISSING_SOURCE" } };
        }
      }
      const params = { ...options, standard, title, scaleRatio, sheetNumber, variables:numericVars,
        showHiddenLines:sheet.showHiddenLines !== false,
        showCenterlines:(sheet.showCenterlines ?? sheet.showCenterLines) !== false };
      let localDiagnostics: CadImportDiagnostic[];
      try {
        localDiagnostics = solid && hasCadWasm() ? projectViewsViaWasm({solid,features,...params,locale}).diagnostics : [];
      } catch (err) {
        return { result: { ok:false, stage:"project", error:String(err) } };
      }
      diagnostics.push(...localDiagnostics);
      const props = compactProps({
        ...params, partId:evalPartId, units:"mm", ...(entities.length && { entities }), features,
        colorMappings:DEFAULT_CAD_CMYK_COLOR_MAPPINGS, diagnostics:localDiagnostics,
        sourceCode:typeof input.sourceCode === "string" ? input.sourceCode : JSON.stringify(ast),
      }, "solid", solid);
      if (!props) return propsTooLarge();
      ops.push({ type:"insert_plugin_node", id:index ? baseId+"_"+(index+1) : baseId,
        pluginId:"heybiubiu.cad", nodeType:"cad_sheet", x, y:0, props });
      changes.push(`Evaluated CAD sheet "${title}" (${standard} ${options.sheetSize})`);
      x += sheetDimensions(options.sheetSize, options.orientation)[0] + 40;
    }
    return {
      result: {
        ok: true,
        nodeId: ops[0]!.id,
        nodeIds: ops.map(o => o.id),
        verification,
        tier2Promotion: tier2Info,
        diagnostics,
        ...(solid
          ? {
              solidMetrics: {
                volumeMm3: solid.volumeMm3,
                surfaceAreaMm2: solid.surfaceAreaMm2,
                isWatertight: solid.isWatertight,
                tier: solid.tier,
                vertexCount: Math.floor(solid.vertices.length / 3),
                triangleCount: Math.floor(solid.indices.length / 3),
              },
            }
          : {}),
      },
      ops,
      changes,
    };
  },
};

function parseStep(step: string, locale?: string) {
  if (!hasCadWasm()) throw new Error(tCad("wasm.unavailable", undefined, locale));
  const parsed = invokeCadWasmJson<{
    ok: true; document: { diagnostics?: { severity: string; code: string }[] };
  }>("io.parse_step_ast", { step });
  const problem = parsed.document.diagnostics?.find(d => d.severity === "error");
  if (problem) throw new Error(problem.code);
  return parsed;
}

export const cadImportDrawingTool: PluginMcpToolHandler = {
  name: "cad_import_drawing",
  async execute(input, context) {
    if (!isRecord(input) || !validStrings(input,"locale","fileName","format") ||
        (input.dataBase64 !== undefined && !nonblank(input.dataBase64)) ||
        (input.textContent !== undefined && !nonblank(input.textContent))) return invalidInput();
    const format = input.format;
    const locale = typeof input.locale === "string" ? input.locale : context?.locale;

    if (format === "step") {
      const stepText = typeof input.textContent === "string" ? input.textContent : "";
      if (!stepText.trim()) {
        return { result: { ok: false, error: "textContent is required for STEP import" } };
      }
      const tier2 = getTier2AdapterIfVerified("import_step", locale);
      if (tier2.ok) {
        const res = await tier2.adapter.importStep(stepText);
        return {
          result: {
            ok: true,
            format: "step",
            tier: "tier2-occt",
            solid: res.solid,
            metadata: res.metadata,
            diagnostics: res.diagnostics,
          },
        };
      }
      // Graceful Tier-1 fallback: ruststep AST header/structure inspection without fabricating solid
      let astInfo;
      try {
        astInfo = parseStep(stepText, locale);
      } catch (err) {
        return { result: { ok: false, error: String(err) } };
      }
      return {
        result: {
          ok: true,
          format: "step",
          tier: "tier1-mit-ast-only",
          metadata: astInfo,
          diagnostics: [tier2.diagnostic],
        },
      };
    }

    if (format === "dxf") {
      const dxfText = typeof input.textContent === "string" ? input.textContent : "";
      if (!dxfText.trim()) {
        return { result: { ok: false, error: "textContent is required for DXF import" } };
      }
      const res = invokeCadWasmJson<{ ok: true; drawing: RustCadDrawing }>("io.import_dxf", { dxf: dxfText });
      const drawing = res.drawing;
      return {
        result: {
          ok: true,
          format: "dxf",
          entityCount: drawing.entities.length,
          drawing,
          layers: drawing.layers ?? [],
          diagnostics: normalizeRustDiagnostics(drawing.diagnostics),
          entities: drawing.entities,
        },
      };
    }

    if (format === "dwg") {
      const b64 = typeof input.dataBase64 === "string" ? input.dataBase64 : "";
      if (!b64.trim()) {
        return { result: { ok: false, error: "dataBase64 is required for DWG binary import" } };
      }
      const rawBytes = base64ToBytes(b64);
      const drawing = importDwgViaWasm(rawBytes);
      return {
        result: {
          ok: true,
          format: "dwg",
          byteLength: rawBytes.byteLength,
          entityCount: drawing.entities.length,
          drawing,
          layers: drawing.layers ?? [],
          diagnostics: normalizeRustDiagnostics(drawing.diagnostics),
          entities: drawing.entities,
        },
      };
    }

    return { result: { ok: false, error: `Unsupported format "${format}" (expected dwg, dxf, or step)` } };
  },
};

export const cadSolveSketchTool: PluginMcpToolHandler = {
  name: "cad_solve_sketch",
  async execute(input) {
    if (!isRecord(input) || !isRecord(input.sketch)) return invalidInput();
    const {sketch, toleranceMm = 1e-6} = input;
    if (typeof toleranceMm !== "number" || !Number.isFinite(toleranceMm) ||
        toleranceMm < 1e-7 || toleranceMm > 0.1) return invalidInput();
    if (!Array.isArray(sketch.points) || !sketch.points.every(p => isRecord(p) &&
        isValidDslIdent(p.id) && Number.isFinite(p.x) && Number.isFinite(p.y))) return invalidInput();
    for (const key of ["entities","lines","circles","arcs","constraints"]) {
      const items = sketch[key];
      if (items === undefined) continue;
      if (!Array.isArray(items) || !items.every(item => {
        if (!isRecord(item) || !isValidDslIdent(item.id)) return false;
        if (key === "entities" || key === "constraints") return nonblank(item.kind);
        if (key === "circles") return isValidDslIdent(item.center) && Number.isFinite(item.radius);
        if (key === "arcs" && !isValidDslIdent(item.center)) return false;
        return (isValidDslIdent(item.start) && isValidDslIdent(item.end)) ||
          (isValidDslIdent(item.p1) && isValidDslIdent(item.p2));
      })) return invalidInput();
    }
    try {
      const resp = invokeCadWasmJson<{ ok: true; result: Record<string, unknown> }>("solver.solve", {
        ...sketch, toleranceMm,
      });
      return { result: { ok:true, ...resp.result } };
    } catch (err) {
      return { result: { ok:false, error:String(err) } };
    }
  },
};

export const cadBuildSolidTool: PluginMcpToolHandler = {
  name: "cad_build_solid",
  async execute(input, context) {
    if (!isRecord(input) || !Array.isArray(input.features) || !input.features.length ||
        !input.features.every(f => isRecord(f) && (f.op !== undefined || f.kind !== undefined) &&
          (f.op === undefined || nonblank(f.op)) && (f.kind === undefined || nonblank(f.kind))) ||
        !validStrings(input,"name","locale") ||
        (input.variables !== undefined && (!isRecord(input.variables) || !Object.keys(input.variables).every(isValidVariableName))) ||
        (input.tierPreference !== undefined && input.tierPreference !== "auto" &&
         input.tierPreference !== "tier1-mit" && input.tierPreference !== "tier2-occt")) return invalidInput();
    const locale = typeof input.locale === "string" ? input.locale : context?.locale;
    const unit = input.units === undefined ? "mm" : input.units;
    if (typeof unit !== "string" || !isCadLengthUnit(unit)) {
      return { result: { ok: false, error: "INVALID_UNITS" } };
    }
    let features: Array<Record<string, unknown>>;
    let variables: Record<string, number>;
    try {
      // Build accepts raw kernel descriptors (no timeline ids) as well as DSL features.
      // Normalize the entire tree before either kernel sees it, including nested operands.
      let ordered = input.features;
      // Match cad_eval's DAG order for named timelines, including forward references.
      if (!validDependencies(ordered)) return invalidTimeline(ordered);
      assertFeatureFlags(ordered, true);
      if (ordered.every(f => nonblank(f.id))) {
        const dag = sortFeatureTimeline(ordered as unknown as CadDocumentAst["features"]);
        if (dag.diagnostics.length) {
          return { result: { ok: false, stage: "verify", code: dag.diagnostics[0]!.code,
            error: dag.diagnostics[0]!.message, diagnostics: dag.diagnostics } };
        }
        ordered = dag.sorted as unknown as Feature[];
      }
      if (ordered.every(f => f.suppressed === true)) return invalidInput();
      const definitions = Object.fromEntries(Object.entries(input.variables ?? {}).map(([name, value]) =>
        [name, typeof value === "number" ? { value } : value]));
      const { doc, evaluated } = normalizeAndEvaluateDocument(createCadDocument({
        id: "cad_build_solid", unit, features: ordered as unknown as CadDocumentAst["features"],
        variables: definitions as CadDocumentAst["variables"],
      }));
      const diag = evaluated.diagnostics[0];
      if (diag) {
        return { result: { ok: false, stage: "verify", code: diag.code, error: diag.message,
          diagnostics: evaluated.diagnostics } };
      }
      if (!doc) return invalidInput();
      features = doc.features as unknown as Feature[];
      variables = evaluated.numericMm;
    } catch (err) {
      return { result: { ok: false, stage: "verify", error: String(err) } };
    }
    const tierPreference =
      input.tierPreference === "tier1-mit" || input.tierPreference === "tier2-occt"
        ? input.tierPreference
        : "auto";
    const baseProps = {
      name: String(input.name ?? tCad("element.cad_solid_view", undefined, locale)),
      units: "mm", features, variables, tierPreference,
    };
    const promotion = detectTier2Promotion({ features });
    const diagnostics: CadImportDiagnostic[] = [];

    if ((promotion.required || tierPreference === "tier2-occt") && tierPreference !== "tier1-mit") {
      const tier2 = getTier2AdapterIfVerified(promotion.operations.join(", ") || "tier2-occt", locale);
      if (!tier2.ok) {
        diagnostics.push(tier2.diagnostic);
        return { result: { ok: false, diagnostics, tier2Promotion: promotion } };
      } else if (promotion.required) {
        // Only a trailing sequence of active refinements can operate on the
        // Tier-1 mesh. Preserve suppressed definitions in the DAG prefix.
        const refinement = (f: Feature) => ["fillet", "chamfer", "shell", "draft"].includes(String(f.kind ?? f.op));
        const start = features.findIndex(f => !f.suppressed && refinement(f));
        if (start <= 0 || features.slice(start).some(f => !f.suppressed && !refinement(f))) {
          return { result: { ok: false, stage: "tier2", diagnostics, tier2Promotion: promotion } };
        }
        const tier1Only = features.slice(0, start);
        try {
          let mesh = buildSolidViaWasm({ features: tier1Only, variables, locale });
          for (const f of features.slice(start)) {
            if (f.suppressed === true) continue;
            mesh = await tier2.adapter.applyOperation({
              kind: (f.kind ?? f.op) as "fillet" | "chamfer" | "shell" | "draft", meshOrHandle: mesh, params: f,
            });
            assertValidSolid(mesh);
          }
          return insertSolid(mesh);
        } catch (err) {
          return { result: { ok: false, stage: "build", error: String(err) } };
        }
      }
    }

    if (promotion.required || tierPreference === "tier2-occt") {
      return { result: { ok: false, stage: "tier2", diagnostics, tier2Promotion: promotion } };
    }
    try {
      return insertSolid(buildSolidViaWasm({ features, variables, locale }));
    } catch (err) {
      return { result: { ok: false, stage: "build", error: String(err) } };
    }

    function insertSolid(solid: CadMesh3D) {
      const props = compactProps(baseProps, "mesh", solid);
      if (!props) return propsTooLarge();
      return {
        result: { ok: true, solid, diagnostics, tier2Promotion: promotion },
        ops: [{
          type: "insert_plugin_node", pluginId: "heybiubiu.cad", nodeType: "cad_solid_view",
          x: 0, y: 0, width: 360, height: 280, props,
        }],
      };
    }
  },
};

// A closed tetrahedron needs at least four vertices and four triangular faces.
// cadMeshToRustMesh checks the individual coordinates, triples and index ranges.
function inputMesh(solid: Record<string, unknown>): CadMesh3D {
  const enough = (values: unknown) => Array.isArray(values) && values.length >= 12;
  if ("positions" in solid) throw new Error("Use vertices instead of positions");
  if (!enough(solid.vertices) || !enough(solid.indices) ||
      (solid.normals !== undefined && !enough(solid.normals))) throw new Error("Invalid solid mesh arrays");
  return solid as unknown as CadMesh3D;
}

export const cadProjectViewsTool: PluginMcpToolHandler = {
  name: "cad_project_views",
  async execute(input, context) {
    if (!isRecord(input) || !isRecord(input.solid) || (input.views !== undefined && input.viewSpecs !== undefined) ||
        (input.standard !== undefined && input.standard !== asStandard(input.standard))) return invalidInput();
    const options = sheetOptions(input);
    if (!options || conflictingCenterlines(input) || options.viewSpecs?.some(conflictingCenterlines) ||
        !validStrings(input,"title","sheetNumber","locale") ||
        ["showHiddenLines","showCenterlines","showCenterLines"].some(k => input[k] !== undefined && typeof input[k] !== "boolean")) {
      return { result: { ok: false, error: "INVALID_SHEET" } };
    }
    const origins = options.viewSpecs?.flatMap(v => v.originMm ? [v.originMm] : []) ?? [];
    if (origins.some((a, i) => origins.some((b, j) => j < i && Math.hypot(a.x-b.x, a.y-b.y) < 1e-3))) {
      return { result: { ok: false, error: "VIEW_OVERLAPS_VIEW" } };
    }
    const standard = asStandard(input.standard);
    const {scaleRatio = 1} = input;
    if (typeof scaleRatio !== "number") return invalidInput();
    let projected;
    try {
      const sourceSolids: Record<string, CadMesh3D> = Object.create(null);
      if (input.sourceSolids !== undefined) {
        if (!isRecord(input.sourceSolids)) return invalidInput();
        for (const [id, mesh] of Object.entries(input.sourceSolids)) {
          if (!isValidViewIdent(id) || !isRecord(mesh)) return invalidInput();
          sourceSolids[id] = inputMesh(mesh);
        }
      }
      projected = projectViewsViaWasm({ solid:inputMesh(input.solid), sourceSolids, ...options, standard, scaleRatio,
        ...(typeof input.title === "string" && { title:input.title }),
        ...(typeof input.sheetNumber === "string" && { sheetNumber:input.sheetNumber }),
        showHiddenLines: input.showHiddenLines !== false, showCenterlines: (input.showCenterlines ?? input.showCenterLines) !== false,
        locale: typeof input.locale === "string" ? input.locale : context?.locale });
    } catch (err) {
      return { result: { ok:false, error:String(err) } };
    }
    return {
      result: {
        ok: true,
        ...projected,
        colorMappings: projected.colorMappings ?? DEFAULT_CAD_CMYK_COLOR_MAPPINGS,
      },
    };
  },
};

export const cadInspectBrepTool: PluginMcpToolHandler = {
  name: "cad_inspect_brep",
  async execute(input, context) {
    if (!isRecord(input) || !validStrings(input,"locale") ||
        (input.stepText !== undefined && !nonblank(input.stepText)) ||
        (input.solid !== undefined && !isRecord(input.solid)) ||
        (input.checkTier2 !== undefined && typeof input.checkTier2 !== "boolean")) return invalidInput();
    const locale = typeof input.locale === "string" ? input.locale : context?.locale;
    const tier2Status = getTier2Status(locale);
    try {
      let metrics;
      if (input.solid !== undefined) {
        const mesh = verifyStoredSolidMesh(inputMesh(input.solid));
        const {volumeMm3,surfaceAreaMm2,centroid,bbox,tier} = mesh;
        metrics = {volumeMm3,surfaceAreaMm2,centroid,bbox,isWatertight:true,tier:tier ?? "tier1-mit"};
      }
      const stepAst = input.stepText === undefined ? undefined : parseStep(input.stepText, locale).document;
      return { result: { ok:true, tier2Status, ...(stepAst && {stepAst}), ...(metrics && {metrics}) } };
    } catch (err) {
      return { result: { ok:false, error:String(err) } };
    }
  },
};

export const cadCheckRulesTool: PluginMcpToolHandler = {
  name: "cad_check_rules",
  async execute(input) {
    const ast = input.ast;
    if (!ast || typeof ast !== "object") {
      return { result: { ok: false, error: "cad_check_rules requires ast object" } };
    }
    const report = verifyCadDocument(ast, { autoHeal: false });
    return { result: { ok: true, report } };
  },
};

export const CAD_MCP_TOOLS: ReadonlyArray<PluginMcpToolHandler> = [
  cadEvalTool,
  cadImportDrawingTool,
  cadSolveSketchTool,
  cadBuildSolidTool,
  cadProjectViewsTool,
  cadInspectBrepTool,
  cadCheckRulesTool,
];
