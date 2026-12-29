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
import { lowerDrawing, lowerSketchWithSolve, sketchSection } from "./lower-2d.js";
import {
  cadSolidViewCompiler,
  compileSheetToResult,
  wrapCompiledFallback,
} from "./compilers.js";
import { utf8ByteLength } from "./svg-render.js";
import { tCad } from "./i18n.js";
import { getTier2AdapterIfVerified, getTier2Status } from "./tier2-bridge.js";
import {
  DEFAULT_CAD_CMYK_COLOR_MAPPINGS,
  type CadEntity2D,
  type CadImportDiagnostic,
  type CadMesh3D,
  type CadSketchSolveSummary,
  sheetOptions, sheetDimensions,
  type CadStandard,
  type CadViewKind,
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

const ISO_5455_SCALES = [5, 2, 1, 0.5, 0.2, 0.1, 0.05] as const;

export interface DraftingBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface DraftingViewLayout {
  view: CadViewKind;
  sourceFeatureId?: string;
  centerX: number;
  centerY: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  scale: number;
  labelBox?: DraftingBox;
}

export interface DraftingWarning {
  code:
    | "ANNOTATION_HITS_VIEW_LABEL"
    | "ANNOTATION_COLLISION"
    | "ANNOTATION_OVERLAPS_GEOMETRY"
    | "PROJECTION_LAYOUT_MISMATCH"
    | "NON_STANDARD_SCALE"
    | "VIEW_OVERLAP"
    | "UNCONSTRAINED_SKETCH"
    | "DIAMETER_ANCHOR_HALF_SPAN"
    | "ANNOTATION_OUT_OF_BOUNDS"
    | "AUTO_SCALED_TO_FIT";
  severity: "warn";
  message: string;
  ids?: string[];
}

function boxesOverlap(a: DraftingBox, b: DraftingBox, pad = 0): boolean {
  return (
    a.minX - pad < b.maxX &&
    b.minX - pad < a.maxX &&
    a.minY - pad < b.maxY &&
    b.minY - pad < a.maxY
  );
}

function segmentIntersectsBox(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  box: DraftingBox,
): boolean {
  const dx = x2 - x1;
  const dy = y2 - y1;
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-9) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  return (
    clip(-dx, x1 - box.minX) &&
    clip(dx, box.maxX - x1) &&
    clip(-dy, y1 - box.minY) &&
    clip(dy, box.maxY - y1) &&
    t0 <= t1
  );
}

function estimateDimTextBox(e: CadEntity2D): DraftingBox | null {
  if (
    e.kind !== "dimension" ||
    typeof e.x1 !== "number" ||
    typeof e.y1 !== "number" ||
    typeof e.x2 !== "number" ||
    typeof e.y2 !== "number"
  ) {
    return null;
  }
  const x = e.textAt?.x ?? (e.x1 + e.x2) * 0.5;
  const y = e.textAt?.y ?? (e.y1 + e.y2) * 0.5;
  const fontSize = e.heightMm ?? 3.5;
  const sampleVal = typeof e.measurement === "number" && Number.isFinite(e.measurement)
    ? Number(e.measurement.toFixed(2)).toString()
    : "00";
  const formatted = e.dimKind === "angular" ? `${sampleVal}°`
    : e.dimKind === "radius" ? `R${sampleVal}`
    : e.dimKind === "diameter" ? `Ø${sampleVal}`
    : sampleVal;
  const label = (e.text ?? "<>").replaceAll("<>", formatted);
  let estW = 0;
  for (const ch of label) {
    estW += ch.charCodeAt(0) > 0x7f ? fontSize * 0.92 : fontSize * 0.62;
  }
  const w = Math.max(fontSize * 1.4, estW + fontSize * 0.5);
  const h = fontSize * 1.32;
  return { minX: x - w * 0.5, minY: y - h * 0.5, maxX: x + w * 0.5, maxY: y + h * 0.5 };
}

function collectGdtFrameBoxes(entities: ReadonlyArray<CadEntity2D>): Array<{ id: string; box: DraftingBox }> {
  const byId = new Map<string, DraftingBox>();
  const expand = (id: string, px: number, py: number) => {
    const cur = byId.get(id);
    if (!cur) byId.set(id, { minX: px, minY: py, maxX: px, maxY: py });
    else {
      cur.minX = Math.min(cur.minX, px);
      cur.minY = Math.min(cur.minY, py);
      cur.maxX = Math.max(cur.maxX, px);
      cur.maxY = Math.max(cur.maxY, py);
    }
  };
  const gdtPartRe = /^(.+)\.(l\d+|t\d+|datumBox|datumText|datumStem|datumFrameTri)$/;
  const groupLines = new Map<string, Array<{ x1: number; y1: number; x2: number; y2: number }>>();
  for (const e of entities) {
    if (typeof e.id !== "string") continue;
    const m = gdtPartRe.exec(e.id);
    if (!m) continue;
    const gid = m[1]!;
    const suffix = m[2]!;
    if (suffix === "datumBox" || suffix === "datumFrameTri") {
      for (const p of e.points ?? []) expand(gid, p.x, p.y);
    } else if (suffix === "datumStem" && typeof e.x1 === "number" && typeof e.y1 === "number" && typeof e.x2 === "number" && typeof e.y2 === "number") {
      expand(gid, e.x1, e.y1);
      expand(gid, e.x2, e.y2);
    } else if (suffix.startsWith("l") && e.kind === "line" && typeof e.x1 === "number" && typeof e.y1 === "number" && typeof e.x2 === "number" && typeof e.y2 === "number") {
      const list = groupLines.get(gid) ?? [];
      list.push({ x1: e.x1, y1: e.y1, x2: e.x2, y2: e.y2 });
      groupLines.set(gid, list);
    }
  }
  for (const [gid, segs] of groupLines) {
    const first = segs[0];
    if (!first) continue;
    const frameTop = Math.min(first.y1, first.y2);
    const frameBot = Math.max(first.y1, first.y2);
    for (const s of segs) {
      const isFrameHoriz = Math.abs(s.y1 - s.y2) < 1e-6 && (Math.abs(s.y1 - frameTop) < 1e-6 || Math.abs(s.y1 - frameBot) < 1e-6);
      const isFrameVert = Math.abs(s.x1 - s.x2) < 1e-6 && Math.abs(Math.min(s.y1, s.y2) - frameTop) < 1e-6 && Math.abs(Math.max(s.y1, s.y2) - frameBot) < 1e-6;
      if (isFrameHoriz || isFrameVert) {
        expand(gid, s.x1, s.y1);
        expand(gid, s.x2, s.y2);
      }
    }
  }
  return [...byId.entries()].map(([id, box]) => ({ id, box }));
}

export function auditDraftingLayout(input: {
  entities: ReadonlyArray<CadEntity2D>;
  viewLayouts: ReadonlyArray<DraftingViewLayout>;
  titleBlockBox?: DraftingBox;
  standard: CadStandard;
  sheetScale: number;
  sketchCount: number;
  sketchSolveCount: number;
  hasSolid: boolean;
  sheetWidthMm?: number;
  sheetHeightMm?: number;
  docUnit?: string;
}): DraftingWarning[] {
  const warnings: DraftingWarning[] = [];
  if (input.sketchCount > 0 && input.sketchSolveCount === 0) {
    warnings.push({
      code: "UNCONSTRAINED_SKETCH",
      severity: "warn",
      message: `${input.sketchCount} sketch(es) have no solver constraints; add minimal constrain rules to verify DOF 0.`,
    });
  }
  if (Number.isFinite(input.sheetScale) && input.sheetScale > 0) {
    const isStd = ISO_5455_SCALES.some((s) => Math.abs(input.sheetScale - s) / s <= 0.01);
    if (!isStd) {
      const nearest = ISO_5455_SCALES.reduce((best, s) =>
        Math.abs(Math.log(input.sheetScale / s)) < Math.abs(Math.log(input.sheetScale / best)) ? s : best,
      );
      warnings.push({
        code: "NON_STANDARD_SCALE",
        severity: "warn",
        message: `Scale ${Number(input.sheetScale.toFixed(4))} is not an ISO 5455 standard ratio; use nearest standard scale ${nearest}.`,
      });
    }
  }

  if (!input.hasSolid || input.viewLayouts.length === 0) {
    const circles = input.entities.filter(
      (e): e is CadEntity2D & { cx: number; cy: number; r: number } =>
        e.kind === "circle" && typeof e.cx === "number" && typeof e.cy === "number" && typeof e.r === "number",
    );
    for (const e of input.entities) {
      if (
        e.kind !== "dimension" ||
        e.dimKind !== "diameter" ||
        typeof e.x1 !== "number" ||
        typeof e.y1 !== "number" ||
        typeof e.x2 !== "number" ||
        typeof e.y2 !== "number"
      ) {
        continue;
      }
      const span = Math.hypot(e.x2 - e.x1, e.y2 - e.y1);
      const hitHalf = circles.find((c) => {
        const d1 = Math.hypot(e.x1! - c.cx, e.y1! - c.cy);
        const d2 = Math.hypot(e.x2! - c.cx, e.y2! - c.cy);
        return (d1 <= 0.5 || d2 <= 0.5) && Math.abs(span - c.r) <= 0.5;
      });
      if (hitHalf) {
        warnings.push({
          code: "DIAMETER_ANCHOR_HALF_SPAN",
          severity: "warn",
          message: `Diameter "${e.id ?? "dim"}" anchors appear to connect circle center to rim (span=${span.toFixed(2)} ≈ radius ${hitHalf.r.toFixed(2)}). Pass TWO OPPOSITE rim points [(cx-r,cy),(cx+r,cy)] so Ø prints full diameter ${(hitHalf.r * 2).toFixed(2)}.`,
          ids: [e.id ?? "dim"],
        });
      }
    }
    return warnings;
  }

  for (const e of input.entities) {
    if (
      e.kind !== "dimension" ||
      e.dimKind !== "diameter" ||
      typeof e.x1 !== "number" ||
      typeof e.y1 !== "number" ||
      typeof e.x2 !== "number" ||
      typeof e.y2 !== "number"
    ) {
      continue;
    }
    const span = Math.hypot(e.x2 - e.x1, e.y2 - e.y1);
    if (span < 1.0) continue;
    const hitCenter = input.viewLayouts.find((vl) => {
      const d1 = Math.hypot(e.x1! - vl.centerX, e.y1! - vl.centerY);
      const d2 = Math.hypot(e.x2! - vl.centerX, e.y2! - vl.centerY);
      return (d1 <= 0.5 && d2 >= 1.0) || (d2 <= 0.5 && d1 >= 1.0);
    });
    if (hitCenter) {
      warnings.push({
        code: "DIAMETER_ANCHOR_HALF_SPAN",
        severity: "warn",
        message: `Diameter "${e.id ?? "dim"}" has an anchor at "${hitCenter.view.toUpperCase()}" view center (span=${span.toFixed(2)}). Pass TWO OPPOSITE rim points [(cx-r,cy),(cx+r,cy)] instead of (center, rim) so Ø prints full diameter.`,
        ids: [e.id ?? "dim", hitCenter.view],
      });
    }
  }

  for (let i = 0; i < input.viewLayouts.length; i += 1) {
    const a = input.viewLayouts[i]!;
    for (let j = i + 1; j < input.viewLayouts.length; j += 1) {
      const b = input.viewLayouts[j]!;
      if (boxesOverlap(a, b)) {
        warnings.push({
          code: "VIEW_OVERLAP",
          severity: "warn",
          message: `Views "${a.view}" and "${b.view}" overlap in paper space; use a smaller ISO 5455 scale or larger sheet.`,
          ids: [a.view, b.view],
        });
      }
    }
  }

  const isThirdAngle = input.standard === "ASME";
  const front = input.viewLayouts.find((v) => v.view === "front");
  const top = input.viewLayouts.find((v) => v.view === "top");
  const right = input.viewLayouts.find((v) => v.view === "right");
  if (front && top) {
    const topOk = isThirdAngle ? top.centerY < front.centerY : top.centerY > front.centerY;
    if (!topOk) {
      warnings.push({
        code: "PROJECTION_LAYOUT_MISMATCH",
        severity: "warn",
        message: isThirdAngle
          ? "ASME third-angle requires TOP above FRONT; omit origins= for automatic placement."
          : `${input.standard} first-angle requires TOP below FRONT; omit origins= for automatic placement.`,
        ids: ["front", "top"],
      });
    }
  }
  if (front && right) {
    const rightOk = isThirdAngle ? right.centerX > front.centerX : right.centerX < front.centerX;
    if (!rightOk) {
      warnings.push({
        code: "PROJECTION_LAYOUT_MISMATCH",
        severity: "warn",
        message: isThirdAngle
          ? "ASME third-angle requires RIGHT to the right of FRONT; omit origins= for automatic placement."
          : `${input.standard} first-angle requires RIGHT to the left of FRONT; omit origins= for automatic placement.`,
        ids: ["front", "right"],
      });
    }
  }

  const annBoxes: Array<{ id: string; box: DraftingBox; isDim: boolean; leader?: [number, number, number, number] }> = [];
  for (const e of input.entities) {
    const box = estimateDimTextBox(e);
    if (!box) continue;
    let leader: [number, number, number, number] | undefined;
    if ((e.dimKind === "diameter" || e.dimKind === "radius") && e.textAt && typeof e.x1 === "number" && typeof e.y1 === "number" && typeof e.x2 === "number" && typeof e.y2 === "number") {
      let ax = e.x2;
      let ay = e.y2;
      if (e.dimKind === "diameter") {
        const d1 = Math.hypot(e.textAt.x - e.x1, e.textAt.y - e.y1);
        const d2 = Math.hypot(e.textAt.x - e.x2, e.textAt.y - e.y2);
        if (d1 < d2) {
          ax = e.x1;
          ay = e.y1;
        }
      }
      leader = [ax, ay, e.textAt.x, e.textAt.y];
    }
    annBoxes.push({ id: e.id ?? "dim", box, isDim: true, ...(leader ? { leader } : {}) });
  }
  for (const g of collectGdtFrameBoxes(input.entities)) {
    annBoxes.push({ id: g.id, box: g.box, isDim: false });
  }

  for (const ann of annBoxes) {
    if (
      typeof input.sheetWidthMm === "number" &&
      typeof input.sheetHeightMm === "number" &&
      input.sheetWidthMm > 24 &&
      input.sheetHeightMm > 24
    ) {
      const innerMin = 12;
      const innerMaxX = input.sheetWidthMm - 12;
      const innerMaxY = input.sheetHeightMm - 12;
      if (
        ann.box.minX < innerMin ||
        ann.box.maxX > innerMaxX ||
        ann.box.minY < innerMin ||
        ann.box.maxY > innerMaxY
      ) {
        const unitHint =
          input.docUnit && input.docUnit !== "mm"
            ? ` Document declares unit ${input.docUnit}, so bare dimension/gdt coordinates are scaled from ${input.docUnit} to mm; declare unit mm at top with param ... unit=${input.docUnit} (or divide sheet-mm coords by the unit factor).`
            : " Move textAt/at inside the inner drawing border [12..W-12, 12..H-12].";
        warnings.push({
          code: "ANNOTATION_OUT_OF_BOUNDS",
          severity: "warn",
          message: `Annotation "${ann.id}" falls outside sheet inner border (${input.sheetWidthMm}x${input.sheetHeightMm} mm).${unitHint}`,
          ids: [ann.id],
        });
      }
    }
    for (const vl of input.viewLayouts) {
      if (vl.labelBox) {
        const hitBox = boxesOverlap(ann.box, vl.labelBox, 0.3);
        const hitLeader = ann.leader
          ? segmentIntersectsBox(ann.leader[0], ann.leader[1], ann.leader[2], ann.leader[3], vl.labelBox)
          : false;
        if (hitBox || hitLeader) {
          warnings.push({
            code: "ANNOTATION_HITS_VIEW_LABEL",
            severity: "warn",
            message: `Annotation "${ann.id}" overlaps view label "${vl.view.toUpperCase()}"; move textAt/at at least 12 mm away.`,
            ids: [ann.id, vl.view],
          });
        }
      }
      if (ann.isDim) {
        const shrunk: DraftingBox = {
          minX: vl.minX + 1.5,
          minY: vl.minY + 1.5,
          maxX: vl.maxX - 1.5,
          maxY: vl.maxY - 1.5,
        };
        if (shrunk.minX < shrunk.maxX && shrunk.minY < shrunk.maxY && boxesOverlap(ann.box, shrunk)) {
          warnings.push({
            code: "ANNOTATION_OVERLAPS_GEOMETRY",
            severity: "warn",
            message: `Dimension "${ann.id}" overlaps "${vl.view.toUpperCase()}" view contour; place textAt outside the part outline.`,
            ids: [ann.id, vl.view],
          });
        }
      }
    }
    if (input.titleBlockBox && boxesOverlap(ann.box, input.titleBlockBox, 0.5)) {
      warnings.push({
        code: "ANNOTATION_COLLISION",
        severity: "warn",
        message: `Annotation "${ann.id}" overlaps title block; shift clear of titleBlockBox.`,
        ids: [ann.id, "titleBlock"],
      });
    }
  }

  for (let i = 0; i < annBoxes.length; i += 1) {
    const a = annBoxes[i]!;
    for (let j = i + 1; j < annBoxes.length; j += 1) {
      const b = annBoxes[j]!;
      if (boxesOverlap(a.box, b.box, 0.2)) {
        warnings.push({
          code: "ANNOTATION_COLLISION",
          severity: "warn",
          message: `Annotations "${a.id}" and "${b.id}" overlap; stagger textAt/at coordinates.`,
          ids: [a.id, b.id],
        });
      }
    }
  }

  return warnings;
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
      const allIssues = [
        ...(verification.issues ?? []),
        ...(verification.layer1?.issues ?? []),
        ...(verification.layer2?.issues ?? []),
      ];
      const summary = allIssues
        .slice(0, 4)
        .map((i) => `${i.code}: ${i.message}`)
        .join("; ");
      return {
        result: {
          ok: false,
          stage: "verify",
          ...(summary ? { error: summary } : {}),
          verification,
        },
      };
    }
    const diagnostics: CadImportDiagnostic[] = [];
    const tier2Info = detectTier2Promotion(verification.healedDocument);

    let solid: CadMesh3D | null = null;
    const timeline = verification.healedDocument.features as Array<Record<string, unknown>>;
    const doc = verification.healedDocument as unknown as CadDocumentAst;
    const solved = new Map<string, ReturnType<typeof lowerSketchWithSolve>["entities"]>();
    const sketchSolves: CadSketchSolveSummary[] = [];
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
          // Preserve pure unit-safe variable references (0, $var, -$var) on unconstrained closed
          // polylines so editing props.variables updates the solid parametrically without re-parsing.
          const rawSk = doc.sketches.find(sk => sk.id === body.sketchId);
          const rawOnly = rawSk && rawSk.constraints.length === 0 && rawSk.entities.length === 1
            ? rawSk.entities[0]
            : undefined;
          const isPureRef = (v: unknown): v is number | string =>
            (typeof v === "number" && v === 0) ||
            (typeof v === "string" && /^\s*[+-]?\s*\$[A-Za-z_][A-Za-z0-9_]*\s*$/.test(v));
          const negateRef = (v: number | string): number | string => {
            if (typeof v === "number") return v === 0 ? 0 : -v;
            const trimmed = v.trim();
            if (trimmed.startsWith("-")) return trimmed.slice(1).trim();
            if (trimmed.startsWith("+")) return "-" + trimmed.slice(1).trim();
            return "-" + trimmed;
          };
          const canPreserveSymbolic =
            rawOnly?.kind === "polyline" &&
            rawOnly.closed === true &&
            rawOnly.vertices.length >= 3 &&
            rawOnly.vertices.length === loop.length &&
            rawOnly.vertices.every(v => v.bulge === undefined && isPureRef(v.x) && isPureRef(v.y)) &&
            rawOnly.vertices.some(v => typeof v.x === "string" || typeof v.y === "string");
          body.z0 = body.z0 ?? sketch.offset;
          // Extrude in local +Z, then place the solid along the positive
          // missing coordinate. Compensate the in-plane axis flip before rotating.
          if (sketch.plane === "XZ" || sketch.plane === "YZ") {
            const xz = sketch.plane === "XZ";
            const project = (x: number, y: number) => xz ? [x, -y] : [-y, x];
            body.outer = canPreserveSymbolic && rawOnly?.kind === "polyline"
              ? rawOnly.vertices.map(v => xz ? [v.x, negateRef(v.y)] : [negateRef(v.y), v.x])
              : loop.map(({ x, y }) => project(x, y));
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
          body.outer = canPreserveSymbolic && rawOnly?.kind === "polyline"
            ? rawOnly.vertices.map(v => [v.x, v.y])
            : loop;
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
      for (const sk of doc.sketches) {
        const res = lowerSketchWithSolve(sk, numericVars);
        solved.set(sk.id, res.entities);
        if (res.solve) sketchSolves.push(res.solve);
      }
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
    let primaryViewLayouts: DraftingViewLayout[] = [];
    let primaryTitleBlockBox: { minX: number; minY: number; maxX: number; maxY: number } | undefined;
    const draftingWarnings: DraftingWarning[] = [];
    let x = 0;
    for (const [index, sheet] of sheets.entries()) {
      let sheetScale = parseScaleRatio(sheet.scale ?? 1);
      let scaleRatio = 1 / sheetScale;
      let entities;
      try {
        entities = lowerDrawing(doc, numericVars, solid ? consumedSketches : undefined, sheet.id, solved, solid ? scaleRatio : 1);
      } catch (err) {
        return { result: { ok: false, stage: "sketch", error: String(err) } };
      }
      const viewSpecs = sheet.views?.map(v => ({
        kind:v.kind, originMm:v.originMm, showHiddenLines:v.showHiddenLines,
        ...(v.sourceFeatureId !== undefined && { sourceFeatureId:v.sourceFeatureId }),
        ...(v.label !== undefined && { label:v.label }),
        showCenterlines:v.showCenterlines ?? v.showCenterLines,
        ...(v.scale !== undefined && { scaleRatio:1 / parseScaleRatio(v.scale) }),
      }));
      const options = sheetOptions({ sheetSize:sheet.size, orientation:sheet.orientation, viewSpecs });
      if (!options) return { result: { ok:false, stage:"verify", error:"INVALID_SHEET" } };
      const standard = asStandard(sheet.standard ?? doc.standard);
      const title =
        sheet.titleBlock?.title?.trim() ||
        doc.title?.trim() ||
        sheet.name?.trim() ||
        tCad("sheet.title_default", undefined, locale);
      const sheetNumber = sheet.titleBlock?.partNumber ?? "CAD-" + String(index+1).padStart(3,"0");
      const material = sheet.titleBlock?.material?.trim() || undefined;
      for (const { sourceFeatureId: id } of viewSpecs ?? []) {
        if (id === undefined) continue;
        if (!featureBodies?.[id] || verificationInput !== ast) {
          return { result: { ok:false, stage:"verify", code:"VIEW_MISSING_SOURCE" } };
        }
      }
      const tier2Status = getTier2Status(locale);
      const t2Label = tier2Status.available ? "T2 OCCT: ready" : "T2 OCCT: absent";
      let paramsBase = { ...options, standard, title, scaleRatio, sheetNumber,
        ...(material ? { material } : {}),
        variables:numericVars,
        showHiddenLines:sheet.showHiddenLines !== false,
        showCenterlines:(sheet.showCenterlines ?? sheet.showCenterLines) !== false };
      let projected: ReturnType<typeof projectViewsViaWasm> | null = null;
      let localDiagnostics: CadImportDiagnostic[] = [];
      let verificationSummary: string;
      const summarizeSketches = () => {
        const totalDof = sketchSolves.reduce((s, sk) => s + sk.dof, 0);
        const maxRes = sketchSolves.reduce((m, sk) => Math.max(m, sk.maxResidual), 0);
        const conflicts = sketchSolves.reduce((s, sk) => s + (sk.conflictingConstraintIds?.length ?? 0), 0);
        const allFull = sketchSolves.every((sk) => sk.status === "fully_constrained");
        const status = conflicts > 0
          ? "over_constrained"
          : allFull
            ? "fully_constrained"
            : sketchSolves[0]!.status;
        return { status, totalDof, maxRes, conflicts };
      };
      const buildVerifySummary = (diagCount: number) => {
        if (solid) {
          const triCount = Math.floor(solid.indices.length / 3);
          const line1 = `SOLID: ${solid.isWatertight ? "WATERTIGHT" : "OPEN"} | V: ${solid.volumeMm3.toFixed(1)} mm3 | A: ${solid.surfaceAreaMm2.toFixed(1)} mm2 | TRIS: ${triCount}`;
          let skText: string;
          if (sketchSolves.length > 0) {
            const agg = summarizeSketches();
            const label = sketchSolves.length > 1 ? `SKETCHES(${sketchSolves.length})` : "SKETCH";
            skText = `${label}: ${agg.status} (DOF ${agg.totalDof}, RES ${agg.maxRes.toExponential(1)}, CONFLICTS ${agg.conflicts})`;
          } else if (doc.sketches.length === 0) {
            skText = `PARAMETRIC CSG: ${features.length} features (DOF 0, RES 0.0e+0, CONFLICTS 0)`;
          } else {
            skText = `CSG: ${features.length} features (0 conflicts)`;
          }
          const line2 = `${skText} | T1: MIT (${t2Label}) | DIAG: ${diagCount}`;
          return `${line1}\n${line2}`;
        }
        if (sketchSolves.length > 0) {
          const agg = summarizeSketches();
          const label = sketchSolves.length > 1 ? `SKETCHES(${sketchSolves.length})` : "SKETCH";
          const line1 = `${label}: ${agg.status} | DOF: ${agg.totalDof} | MAX RES: ${agg.maxRes.toExponential(1)} mm | CONFLICTS: ${agg.conflicts}`;
          const line2 = `2D DRAWING | ENTITIES: ${entities.length} | T1: MIT (${t2Label}) | DIAG: ${diagCount}`;
          return `${line1}\n${line2}`;
        }
        const line1 = `2D PARAMETRIC SKETCH | ENTITIES: ${entities.length} | CONSTRAINTS: 0 | CONFLICTS: 0`;
        const line2 = `EXPORT: DXF/DWG ready | T1: MIT (${t2Label}) | DIAG: ${diagCount}`;
        return `${line1}\n${line2}`;
      };
      verificationSummary = buildVerifySummary(0);
      let params = { ...paramsBase, verificationSummary };
      try {
        if (solid && hasCadWasm()) {
          projected = projectViewsViaWasm({ solid, features, ...params, locale });
          const hasExplicitOrigins = Boolean(sheet.views?.some(v => v.originMm !== undefined));
          const hasExplicitViewScales = Boolean(sheet.views?.some(v => v.scale !== undefined));
          if (
            !hasExplicitOrigins &&
            !hasExplicitViewScales &&
            projected.diagnostics.some(d => d.code === "VIEW_OVERLAPS_VIEW")
          ) {
            const origScale = sheetScale;
            const fitCandidates = [2, 1, 0.5, 0.2, 0.1, 0.05].filter((s) => s < sheetScale - 1e-6);
            let bestNoOverlap: { scale: number; ratio: number; proj: typeof projected } | null = null;
            let bestClean: { scale: number; ratio: number; proj: typeof projected } | null = null;
            for (const candScale of fitCandidates) {
              const candRatio = 1 / candScale;
              const candProj = projectViewsViaWasm({ solid, features, ...params, scaleRatio: candRatio, locale });
              const hasOv = candProj.diagnostics.some((d) => d.code === "VIEW_OVERLAPS_VIEW");
              const hasEx = candProj.diagnostics.some((d) => d.code === "VIEW_EXCEEDS_CELL");
              if (!hasOv && !bestNoOverlap) bestNoOverlap = { scale: candScale, ratio: candRatio, proj: candProj };
              if (!hasOv && !hasEx) {
                bestClean = { scale: candScale, ratio: candRatio, proj: candProj };
                break;
              }
            }
            const chosen = bestClean ?? bestNoOverlap;
            if (chosen) {
              sheetScale = chosen.scale;
              scaleRatio = chosen.ratio;
              paramsBase = { ...paramsBase, scaleRatio };
              verificationSummary = buildVerifySummary(chosen.proj.diagnostics.length);
              params = { ...paramsBase, verificationSummary };
              projected = projectViewsViaWasm({ solid, features, ...params, locale });
              entities = lowerDrawing(doc, numericVars, solid ? consumedSketches : undefined, sheet.id, solved, scaleRatio);
              draftingWarnings.push({
                code: "AUTO_SCALED_TO_FIT",
                severity: "warn",
                message: `Views overlapped at scale=${Number(origScale.toFixed(4))}; auto-scaled sheet to ISO 5455 scale=${chosen.scale} (${chosen.scale >= 1 ? `${chosen.scale}:1` : `1:${Math.round(1 / chosen.scale)}`}). Pass scale=${chosen.scale} in sourceCode on Pass 2.`,
              });
            }
          }
          localDiagnostics = hasExplicitOrigins
            ? projected.diagnostics.map(d =>
                d.code === "VIEW_EXCEEDS_CELL"
                  ? {
                      ...d,
                      message:
                        `${d.message} (Note: origins=[(cx,cy)] specifies view centers, not top-left corners; omit origins= for automatic 2x2 grid placement.)`,
                    }
                  : d,
              )
            : projected.diagnostics;
          if (localDiagnostics.length > 0) {
            verificationSummary = buildVerifySummary(localDiagnostics.length);
            params = { ...paramsBase, verificationSummary };
            projected = projectViewsViaWasm({ solid, features, ...params, locale });
          }
        }
      } catch (err) {
        return { result: { ok:false, stage:"project", error:String(err) } };
      }
      diagnostics.push(...localDiagnostics);
      const sourceText = typeof input.sourceCode === "string" ? input.sourceCode : JSON.stringify(ast);
      const props = compactProps({
        ...params, partId:evalPartId, units:"mm", ...(entities.length && { entities }), features,
        ...(sketchSolves.length && { sketchSolves }),
        colorMappings:DEFAULT_CAD_CMYK_COLOR_MAPPINGS, diagnostics:localDiagnostics,
        sourceCode: sourceText,
      }, "solid", solid);
      if (!props) return propsTooLarge();
      const [sheetW, sheetH] = sheetDimensions(options.sheetSize, options.orientation);
      const tbScale = Math.min(1.45, Math.max(1.0, Math.sqrt(sheetW / 297)));
      const tbW = Math.min(Math.round(156 * tbScale), sheetW - 28);
      const tbH = Math.round(34 * tbScale);
      const sheetTitleBlockBox: DraftingBox = {
        minX: Number((sheetW - 12 - tbW).toFixed(2)),
        minY: Number((sheetH - 12 - tbH).toFixed(2)),
        maxX: Number((sheetW - 12).toFixed(2)),
        maxY: Number((sheetH - 12).toFixed(2)),
      };
      const sheetViewLayouts = projected?.viewLayouts ?? [];
      if (index === 0) {
        primaryViewLayouts = sheetViewLayouts;
        primaryTitleBlockBox = sheetTitleBlockBox;
      }
      draftingWarnings.push(
        ...auditDraftingLayout({
          entities,
          viewLayouts: sheetViewLayouts,
          titleBlockBox: sheetTitleBlockBox,
          standard,
          sheetScale,
          sketchCount: doc.sketches.length,
          sketchSolveCount: sketchSolves.length,
          hasSolid: Boolean(solid),
          sheetWidthMm: sheetW,
          sheetHeightMm: sheetH,
          docUnit: String(ast.unit ?? "mm"),
        }),
      );
      const nodeId = index ? baseId + "_" + (index + 1) : baseId;
      const compiledSheet = compileSheetToResult(
        {
          ...(props as Parameters<typeof compileSheetToResult>[0]),
          ctbProfile: "monochrome-cmyk",
          ...(entities.length ? { entities } : {}),
          ...(solid ? { solid } : {}),
        },
        sourceText,
        projected,
      );
      const fallback = wrapCompiledFallback(
        nodeId,
        title,
        "heybiubiu.cad",
        compiledSheet,
        { width: sheetW, height: sheetH },
      );
      ops.push({
        type: "append_node",
        node: {
          id: nodeId,
          type: "plugin_node",
          name: title,
          pluginId: "heybiubiu.cad",
          nodeType: "cad_sheet",
          propsVersion: 1,
          x,
          y: 0,
          width: sheetW,
          height: sheetH,
          props,
          fallback,
        },
      });
      changes.push(`Evaluated CAD sheet "${title}" (${standard} ${options.sheetSize})`);
      x += sheetW + 40;
    }
    const nodeIds = ops.map(o => String((o.node as Record<string, unknown>).id));
    return {
      result: {
        ok: true,
        nodeId: nodeIds[0]!,
        nodeIds,
        verification,
        tier2Promotion: tier2Info,
        diagnostics,
        ...(draftingWarnings.length ? { draftingWarnings } : {}),
        ...(primaryViewLayouts.length ? { viewLayouts: primaryViewLayouts } : {}),
        ...(primaryTitleBlockBox ? { titleBlockBox: primaryTitleBlockBox } : {}),
        ...(sketchSolves.length ? { sketchSolves } : {}),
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
        !validStrings(input,"name","locale","nodeId") ||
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

    async function insertSolid(solid: CadMesh3D) {
      const props = compactProps(baseProps, "mesh", solid);
      if (!props) return propsTooLarge();
      const nodeId =
        typeof input.nodeId === "string" && input.nodeId.trim()
          ? input.nodeId.trim()
          : `cad_solid_${Date.now()}`;
      const compiledSolid = await cadSolidViewCompiler.compileGeometry({
        props: {
          name: baseProps.name,
          units: "mm",
          viewMode: "iso",
          projection: "perspective",
          showEdges: true,
          tierPreference,
          features,
          variables,
          mesh: solid,
        },
        bounds: { x: 0, y: 0, width: 360, height: 280, rotation: 0 },
        unitSystem: {
          unit: "mm",
          scaleRatio: 1,
          toWorldPx: (v) => v,
          fromWorldPx: (v) => v,
          formatLength: (v) => `${v} mm`,
          formatArea: (v) => `${v} mm²`,
        },
        resolveVariable: () => undefined,
      });
      const fallback = wrapCompiledFallback(
        nodeId,
        baseProps.name,
        "heybiubiu.cad",
        compiledSolid,
        { width: 360, height: 280 },
      );
      return {
        result: { ok: true, nodeId, solid, diagnostics, tier2Promotion: promotion },
        ops: [
          {
            type: "append_node",
            node: {
              id: nodeId,
              type: "plugin_node",
              name: baseProps.name,
              pluginId: "heybiubiu.cad",
              nodeType: "cad_solid_view",
              propsVersion: 1,
              x: 0,
              y: 0,
              width: 360,
              height: 280,
              props,
              fallback,
            },
          },
        ],
        changes: [`Built 3D CAD solid "${baseProps.name}" (${solid.volumeMm3.toFixed(1)} mm³)`],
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
