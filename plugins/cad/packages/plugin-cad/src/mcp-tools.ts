import {linkedEditTool} from "./linked-sheets.js";
import { cadPatchDwgTool } from "./dwg-source.js";
import {assembleExact,exactJob,exactRecipe,probeHostTier2} from "./exact.js";
import {
  base64ToBytes,
  decodeTileSource,
  encodeTileSource,
  extractVariablesMap,
  isTileSourceText,
  packSource,
  serializeChunkedAst,
  unpackSource,
  unpackSourceBlocks,
} from "./source-code.js";
import {
  CHUNK_SIZE,
  computeChunkBounds,
  getChunkCacheEntry,
  mergeChunkBounds,
  setChunkCacheEntry,
  type ChunkCacheContext,
  type ChunkBounds,
} from "./drawing-chunks.js";
import { invalidateTileSnapIndex, warmTileSnapIndex } from "./entity-snaps.js";
import { authoredRoots } from "./document-roots.js";
import { cadPatchDxfTool } from "./dxf-source.js";
import type { PluginMcpToolHandler } from "@biubiu/plugin-sdk";
import {
  type CadDocumentAst,
  type SketchEntity2D,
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
import { renderEntityPrimitives, utf8ByteLength } from "./svg-render.js";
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
  cadMeshToRustMesh,
  conflictingCenterlines,
  deriveFeatureBodiesFromFeatures,
  interferenceVolumeViaWasm,
  normalizeSolidFeature,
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

function asStandard(raw: unknown): CadStandard {
  return raw === "ISO" || raw === "GB" || raw === "ASME" ? raw : "ISO";
}

// Leave room for inspector defaults and subsequent edits under Desktop's 64 KiB cap.
const PROPS_BUDGET = 48 * 1024;
function compactProps(base: Record<string, unknown>, field: "solid" | "mesh", mesh: CadMesh3D | null) {
  const full = mesh ? { ...base, [field]: mesh } : base;
  if (utf8ByteLength(JSON.stringify(full)) <= PROPS_BUDGET) return full;
  if (!mesh) return null;
  const canCompactTier2 =
    mesh.tier === "tier2-occt" &&
    typeof mesh.exactRecipe === "string" &&
    mesh.exactRecipe.length > 0 &&
    Array.isArray(base.features) &&
    base.features.length > 0;
  if (mesh.tier !== "tier1-mit" && !canCompactTier2) return null; // never approximate an exact B-Rep
  const metrics = {
    volumeMm3: mesh.volumeMm3, surfaceAreaMm2: mesh.surfaceAreaMm2, centroid: mesh.centroid,
    bbox: mesh.bbox, isWatertight: mesh.isWatertight, tier: mesh.tier,
    ...(canCompactTier2 ? { exactRecipe: mesh.exactRecipe } : {}),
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

const ISO_5455_SCALES = [5, 2, 1, 0.5, 0.2, 0.1, 0.05, 0.02, 0.01, 0.005] as const;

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
    | "RADIUS_SINGLE_ANCHOR"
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
  singleAnchorRadiusIds?: ReadonlyArray<string>;
}): DraftingWarning[] {
  const warnings: DraftingWarning[] = [];
  for (const id of input.singleAnchorRadiusIds ?? []) {
    warnings.push({
      code: "RADIUS_SINGLE_ANCHOR",
      severity: "warn",
      message: `Radius dimension "${id}" has fewer than 2 anchors and no value=/textOverride=, so the printed R value measures anchor-to-textAt instead of the arc radius. Pass anchors=[(arcCenterX,arcCenterY),(arcRimX,arcRimY)] or value=/textOverride=.`,
      ids: [id],
    });
  }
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

export interface IncrementalEvalTelemetry {
  totalChunks: number;
  recomputedChunks: number;
  cachedChunks: number;
  totalEntities: number;
  recomputedEntities: number;
}

function findDocumentNode(doc: unknown, targetId: string): { node: Record<string, unknown>; pageId?: string } | null {
  if (!isRecord(doc)) return null;
  const pages = Array.isArray(doc.pages) && doc.pages.length > 0 ? doc.pages : null;
  if (pages) {
    for (const page of pages) {
      if (!isRecord(page) || !Array.isArray(page.children)) continue;
      for (const item of page.children) {
        if (isRecord(item) && item.id === targetId) {
          return { node: item, ...(typeof page.id === "string" ? { pageId: page.id } : {}) };
        }
      }
    }
    return null;
  }
  for (const list of authoredRoots(doc)) {
    for (const item of list) {
      if (isRecord(item) && item.id === targetId) return { node: item };
    }
  }
  return null;
}

function findTileNode(doc: unknown, nodeId?: string, tileId?: string): { node: Record<string, unknown>; pageId?: string } | null {
  if (nodeId) return findDocumentNode(doc, nodeId);
  if (!tileId || !isRecord(doc)) return null;
  const pages = Array.isArray(doc.pages) && doc.pages.length > 0 ? doc.pages : null;
  if (pages) {
    for (const page of pages) {
      if (!isRecord(page) || !Array.isArray(page.children)) continue;
      for (const item of page.children) {
        if (isRecord(item) && isRecord(item.props) && item.props.tileId === tileId) {
          return { node: item, ...(typeof page.id === "string" ? { pageId: page.id } : {}) };
        }
      }
    }
    return null;
  }
  for (const list of authoredRoots(doc)) {
    for (const item of list) {
      if (isRecord(item) && isRecord(item.props) && item.props.tileId === tileId) return { node: item };
    }
  }
  return null;
}

function applySketchPatch(
  ast: Record<string, unknown>,
  patchSpec: Record<string, unknown>,
): { ok: true; ast: Record<string, unknown>; dirtyChunkIndices?: Set<number> } | { ok: false; error: string } {
  const sketchId = patchSpec.sketchId;
  if (!nonblank(sketchId)) return { ok: false, error: "INVALID_PATCH_SKETCH_ID" };
  const sketches = Array.isArray(ast.sketches) ? (ast.sketches as Record<string, unknown>[]) : [];
  const skIdx = sketches.findIndex((s) => isRecord(s) && s.id === sketchId);
  if (skIdx < 0) return { ok: false, error: `SKETCH_NOT_FOUND:${sketchId}` };
  const sk = sketches[skIdx]!;
  if (!Array.isArray(sk.entities)) return { ok: false, error: "INVALID_PATCH_ENTITIES" };

  const entities = [...(sk.entities as Record<string, unknown>[])];
  const deletes = patchSpec.deletes;
  const updates = patchSpec.updates;
  const inserts = patchSpec.inserts;
  if (deletes !== undefined && (!Array.isArray(deletes) || !deletes.every(nonblank))) {
    return { ok: false, error: "INVALID_PATCH_DELETES" };
  }
  if (updates !== undefined && (!Array.isArray(updates) || !updates.every((u) => isRecord(u) && nonblank(u.id) && isRecord(u.patch)))) {
    return { ok: false, error: "INVALID_PATCH_UPDATES" };
  }
  if (inserts !== undefined && (!Array.isArray(inserts) || !inserts.every((ins) => isRecord(ins) && isRecord(ins.entity) && nonblank(ins.entity.id)))) {
    return { ok: false, error: "INVALID_PATCH_INSERTS" };
  }

  let structural = false;
  const dirtyChunkIndices = new Set<number>();

  if (Array.isArray(deletes) && deletes.length > 0) {
    structural = true;
    const delSet = new Set(deletes as string[]);
    const beforeLen = entities.length;
    const kept = entities.filter((e) => !delSet.has(String(e.id)));
    if (kept.length !== beforeLen - delSet.size) return { ok: false, error: "PATCH_DELETE_NOT_FOUND" };
    entities.length = 0;
    entities.push(...kept);
  }
  if (Array.isArray(updates) && updates.length > 0) {
    const idMap = new Map<string, number>();
    for (let i = 0; i < entities.length; i += 1) idMap.set(String(entities[i]!.id), i);
    for (const u of updates as Array<{ id: string; patch: Record<string, unknown> }>) {
      const idx = idMap.get(u.id);
      if (idx === undefined) return { ok: false, error: `PATCH_UPDATE_NOT_FOUND:${u.id}` };
      if (u.patch.id !== undefined && u.patch.id !== u.id) return { ok: false, error: "PATCH_RENAME_UNSUPPORTED" };
      entities[idx] = { ...entities[idx]!, ...u.patch, id: u.id };
      dirtyChunkIndices.add(Math.floor(idx / CHUNK_SIZE));
    }
  }
  if (Array.isArray(inserts) && inserts.length > 0) {
    const existingIds = new Set(entities.map((e) => String(e.id)));
    for (const ins of inserts as Array<{ index?: number; entity: Record<string, unknown> }>) {
      const id = String(ins.entity.id);
      if (existingIds.has(id)) return { ok: false, error: `PATCH_DUPLICATE_ID:${id}` };
      existingIds.add(id);
      if (ins.index !== undefined && Number.isInteger(ins.index) && ins.index >= 0 && ins.index < entities.length) {
        structural = true;
        entities.splice(ins.index, 0, ins.entity);
      } else {
        dirtyChunkIndices.add(Math.floor(entities.length / CHUNK_SIZE));
        entities.push(ins.entity);
      }
    }
  }

  const nextSketches = [...sketches];
  nextSketches[skIdx] = { ...sk, entities };
  return {
    ok: true,
    ast: { ...ast, sketches: nextSketches },
    ...(structural ? {} : { dirtyChunkIndices }),
  };
}

const SIMPLE_ENTITY_KINDS = new Set(["rect", "point", "line", "arc", "circle"]);

function canUseChunkIncremental(ast: Record<string, unknown>): boolean {
  const sketches = ast.sketches;
  if (!Array.isArray(sketches) || sketches.length !== 1) return false;
  const sk = sketches[0] as Record<string, unknown> | undefined;
  if (!sk || !Array.isArray(sk.entities) || sk.entities.length < 512 || sk.entities.length > 32768) return false;
  if (Array.isArray(sk.constraints) && sk.constraints.length > 0) return false;
  if (Array.isArray(ast.features) && ast.features.length > 0) return false;
  if (Array.isArray(ast.blocks) && ast.blocks.length > 0) return false;
  if (Array.isArray(ast.blockInserts) && ast.blockInserts.length > 0) return false;
  if (Array.isArray(ast.hatches) && ast.hatches.length > 0) return false;
  if (Array.isArray(ast.sheets) && ast.sheets.length > 1) return false;
  return true;
}

export const cadEvalTool: PluginMcpToolHandler = {
  name: "cad_eval",
  async execute(input, context) {
    if (!isRecord(input) || !validStrings(input,"locale","nodeId") ||
        (input.verificationDetail!==undefined && input.verificationDetail!=="summary" && input.verificationDetail!=="full") ||
        (input.ast !== undefined && !isRecord(input.ast)) ||
        (input.patch !== undefined && !isRecord(input.patch)) ||
        (input.sourceCode !== undefined && !nonblank(input.sourceCode))) return invalidInput();
    const locale = typeof input.locale === "string" ? input.locale : context?.locale;
    const modeCount = Number(input.ast !== undefined) + Number(input.sourceCode !== undefined) + Number(input.patch !== undefined);
    if (modeCount > 1) return invalidInput();
    let patchTargetPageId: string | undefined;
    let isPatchMode = false;
    let ast: Record<string, unknown> | undefined;
    let inputBlockStats: { cachedBlocks: number; unpackedBlocks: number } | undefined;

    if (input.patch !== undefined) {
      if (!nonblank(input.nodeId)) {
        return { result: { ok: false, stage: "patch", error: "PATCH_REQUIRES_NODE_ID" } };
      }
      const found = findDocumentNode(context?.document, input.nodeId);
      if (!found || found.node.locked === true || found.node.nodeType !== "cad_sheet" || !isRecord(found.node.props)) {
        return { result: { ok: false, stage: "patch", error: "NODE_MISSING_OR_LOCKED" } };
      }
      const existingSource = found.node.props.sourceCode;
      if (typeof existingSource !== "string" || !existingSource.trim()) {
        return { result: { ok: false, stage: "patch", error: "PATCH_MISSING_SOURCE" } };
      }
      let unpacked: string;
      try {
        const res = unpackSourceBlocks(existingSource);
        unpacked = res.text;
        inputBlockStats = { cachedBlocks: res.cachedBlocks, unpackedBlocks: res.unpackedBlocks };
      } catch {
        return { result: { ok: false, stage: "patch", error: "PATCH_SOURCE_CORRUPT" } };
      }
      let baseAst: unknown;
      if (unpacked.trimStart().startsWith("{")) {
        baseAst = JSON.parse(unpacked);
      } else {
        const parsed = parseCadDsl(unpacked);
        if (!parsed.ok || !parsed.document) return { result: { ok: false, stage: "parse", errors: parsed.errors } };
        baseAst = parsed.document;
      }
      if (!isRecord(baseAst)) return invalidInput();
      const patched = applySketchPatch(baseAst, input.patch);
      if (!patched.ok) {
        return { result: { ok: false, stage: "patch", error: patched.error } };
      }
      ast = patched.ast;
      patchTargetPageId = found.pageId;
      isPatchMode = true;
    } else if (typeof input.sourceCode === "string") {
      let source: string;
      try {
        const res = unpackSourceBlocks(input.sourceCode);
        source = res.text;
        inputBlockStats = { cachedBlocks: res.cachedBlocks, unpackedBlocks: res.unpackedBlocks };
        if (source.trimStart().startsWith("{")) {
          const parsedAst: unknown = JSON.parse(source);
          if (!isRecord(parsedAst)) return invalidInput();
          ast = parsedAst;
        }
      } catch { return invalidInput(); }
      if (!ast) {
        const parsed = parseCadDsl(source);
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
      }
    } else {
      ast = input.ast;
    }
    if (!ast) {
      return {
        result: { ok: false, error: "cad_eval requires either ast, sourceCode, or patch" },
      };
    }

    // Fast path: end-to-end chunk-memoized pipeline for pure 2D multi-entity sketches
    // (>= 512 entities, unconstrained, no 3D features). Skips verifyCadDocument per-entity,
    // lowerSketchEntity, auditDraftingLayout per-chunk scanning, and SVG formatting on
    // clean chunks while keeping SVG & props bit-exact identical to a cold full compile.
    if (canUseChunkIncremental(ast)) {
      const skRaw = (ast.sketches as Record<string, unknown>[])[0]!;
      const rawEntities = skRaw.entities as Record<string, unknown>[];
      const allSimple = rawEntities.every((e) => isRecord(e) && typeof e.kind === "string" && SIMPLE_ENTITY_KINDS.has(e.kind));
      const sheetsRaw = Array.isArray(ast.sheets) ? (ast.sheets as Record<string, unknown>[]) : [];
      if (allSimple && sheetsRaw.length <= 1) {
        const sheetRaw = (sheetsRaw[0] ?? {}) as Record<string, unknown>;
        const standard = asStandard(sheetRaw.standard ?? ast.standard);
        let sheetScale = 1;
        try {
          sheetScale = parseScaleRatio((sheetRaw.scale ?? 1) as string | number);
        } catch {
          sheetScale = NaN;
        }
        if (Number.isFinite(sheetScale) && sheetScale > 0) {
          const scaleRatio = 1 / sheetScale;
          const showHiddenLines = sheetRaw.showHiddenLines !== false;
          const showCenterlines = (sheetRaw.showCenterlines ?? sheetRaw.showCenterLines) !== false;
          const unit = typeof ast.unit === "string" ? ast.unit : "mm";
          const varsRaw = isRecord(ast.variables) ? ast.variables : {};
          const ctx: ChunkCacheContext = {
            sketchId: String(skRaw.id ?? "s"),
            unit,
            layer: String(skRaw.layer ?? "0"),
            variablesJson: JSON.stringify(varsRaw),
            scaleRatio,
            standard,
            showHiddenLines,
            showCenterlines,
          };
          const totalEntities = rawEntities.length;
          const totalChunks = Math.ceil(totalEntities / CHUNK_SIZE);
          const chunkKeys: string[] = new Array(totalChunks);
          const chunkHits: Array<ReturnType<typeof getChunkCacheEntry>> = new Array(totalChunks);
          const dirtyIndices: number[] = [];
          const dirtyRawEntities: Record<string, unknown>[] = [];
          const dirtyOffsets: Array<{ ci: number; start: number; count: number }> = [];
          const seenChunkKeys = new Set<string>();
          let recomputedEntities = 0;

          for (let ci = 0; ci < totalChunks; ci += 1) {
            const start = ci * CHUNK_SIZE;
            const end = Math.min(totalEntities, start + CHUNK_SIZE);
            const slice = rawEntities.slice(start, end);
            const key = JSON.stringify(slice);
            if (seenChunkKeys.has(key)) {
              return { result: { ok: false, stage: "verify", error: `DUPLICATE_ENTITY_ID: duplicate chunk ${ci}` } };
            }
            seenChunkKeys.add(key);
            chunkKeys[ci] = key;
            const hit = getChunkCacheEntry(key, ctx);
            if (hit && hit.svgFragment !== undefined) {
              chunkHits[ci] = hit;
            } else {
              dirtyIndices.push(ci);
              dirtyOffsets.push({ ci, start: dirtyRawEntities.length, count: end - start });
              for (const ent of slice) dirtyRawEntities.push(ent);
              recomputedEntities += end - start;
            }
          }

          // Only pass dirty chunks' entities into verifyCadDocument (skipping clean chunks!).
          const partialAst = {
            ...ast,
            sketches: [{ ...skRaw, entities: dirtyRawEntities }],
          };
          const verification = verifyCadDocument(partialAst, { autoHeal: true });
          if (!verification.passed) {
            const allIssues = [
              ...(verification.issues ?? []),
              ...(verification.layer1?.issues ?? []),
              ...(verification.layer2?.issues ?? []),
            ];
            const summary = allIssues.slice(0, 4).map((i) => `${i.code}: ${i.message}`).join("; ");
            return { result: { ok: false, stage: "verify", ...(summary ? { error: summary } : {}), verification } };
          }

          const verifiedDoc = verification.healedDocument as unknown as CadDocumentAst;
          const verifiedSk = verifiedDoc.sketches[0]!;
          const numericVars = extractVariablesMap(verification.evaluatedVariables);

          // Check duplicate IDs across dirty chunks and clean chunks (only if dirty chunks exist).
          if (dirtyOffsets.length > 0) {
            const dirtyIds = new Set<string>();
            for (const e of verifiedSk.entities) {
              if (dirtyIds.has(e.id)) {
                return { result: { ok: false, stage: "verify", error: `DUPLICATE_ENTITY_ID: ${e.id}` } };
              }
              dirtyIds.add(e.id);
            }
            for (let ci = 0; ci < totalChunks; ci += 1) {
              const hit = chunkHits[ci];
              if (!hit) continue;
              for (const id of dirtyIds) {
                if (hit.entityIds.has(id)) {
                  return { result: { ok: false, stage: "verify", error: `DUPLICATE_ENTITY_ID: ${id}` } };
                }
              }
            }
          }

          // Lower, measure, format SVG, and cache ONLY dirty chunks.
          try {
            for (const d of dirtyOffsets) {
              const subEntities = verifiedSk.entities.slice(d.start, d.start + d.count) as SketchEntity2D[];
              const subSk = { ...verifiedSk, entities: subEntities };
              const lowered = lowerSketchWithSolve(subSk, numericVars).entities;
              for (const e of lowered) Object.freeze(e);
              const bounds = computeChunkBounds(lowered);
              const svgFragment = renderEntityPrimitives({
                entities: lowered,
                showHiddenLines,
                showCenterlines,
                strokeScale: scaleRatio,
              });
              const entityIds = new Set<string>(subEntities.map((e) => e.id));
              const cachedEntry = setChunkCacheEntry(chunkKeys[d.ci]!, ctx, {
                astEntities: subEntities,
                entityIds,
                entities2d: lowered,
                bounds,
                dimBoxes: [],
                gdtBoxes: [],
                svgFragment,
                snapChunkKey: chunkKeys[d.ci]!,
                hasHatch: false,
              });
              chunkHits[d.ci] = cachedEntry ?? {
                key: chunkKeys[d.ci]!,
                blockString: chunkKeys[d.ci]!,
                contextKey: "",
                astEntities: subEntities,
                entityIds,
                entities2d: lowered,
                bounds,
                dimBoxes: [],
                gdtBoxes: [],
                svgFragment,
                snapChunkKey: chunkKeys[d.ci]!,
                hasHatch: false,
              };
            }
          } catch (err) {
            return { result: { ok: false, stage: "sketch", error: String(err) } };
          }

          const hasDims = Array.isArray(verifiedDoc.dimensions) && verifiedDoc.dimensions.length > 0;
          const hasGdt = Array.isArray(verifiedDoc.gdtFrames) && verifiedDoc.gdtFrames.length > 0;
          const allBounds: ChunkBounds[] = [];
          const svgFragments: string[] = [];
          let totalLoweredCount = 0;
          for (let ci = 0; ci < totalChunks; ci += 1) {
            const entry = chunkHits[ci]!;
            allBounds.push(entry.bounds);
            svgFragments.push(entry.svgFragment!);
            totalLoweredCount += entry.entities2d.length;
          }

          let extraEntities: CadEntity2D[] = [];
          let extraSvg = "";
          if (hasDims || hasGdt) {
            const extraDoc: CadDocumentAst = { ...verifiedDoc, sketches: [] };
            extraEntities = lowerDrawing(extraDoc, numericVars, undefined, verifiedDoc.sheets[0]?.id);
            if (extraEntities.length > 0) {
              allBounds.push(computeChunkBounds(extraEntities));
              extraSvg = renderEntityPrimitives({ entities: extraEntities, showHiddenLines, showCenterlines, strokeScale: scaleRatio });
              totalLoweredCount += extraEntities.length;
            }
          }

          const mergedBounds = mergeChunkBounds(allBounds);
          const primitivesSvg = svgFragments.join("") + extraSvg;
          const sheet: Partial<CadDocumentAst["sheets"][number]> = verifiedDoc.sheets[0] ?? {};
          const options = sheetOptions({ sheetSize: sheet.size, orientation: sheet.orientation, viewSpecs: undefined });
          if (!options) return { result: { ok: false, stage: "verify", error: "INVALID_SHEET" } };
          const title =
            sheet.titleBlock?.title?.trim() ||
            verifiedDoc.title?.trim() ||
            sheet.name?.trim() ||
            tCad("sheet.title_default", undefined, locale);
          const sheetNumber = sheet.titleBlock?.partNumber ?? "CAD-001";
          const material = sheet.titleBlock?.material?.trim() || undefined;
          const revision = sheet.titleBlock?.revision?.trim() || undefined;
          const tier2Status = getTier2Status(locale);
          const hostTier2 = tier2Status.available ? { available: true } : await probeHostTier2(context?.host);
          const t2Label = hostTier2.available ? "T2 OCCT: ready" : "T2 OCCT: absent";
          const verificationSummary = `2D PARAMETRIC SKETCH | ENTITIES: ${totalLoweredCount} | CONSTRAINTS: 0 | CONFLICTS: 0\nEXPORT: DXF/DWG ready | T1: MIT (${t2Label}) | DIAG: 0`;
          const baseId = typeof input.nodeId === "string" && input.nodeId.trim() ? input.nodeId.trim() : `cad_sheet_${Date.now()}`;
          const evalPartId = `${baseId}#${++evalPartCounter}`;
          const sourceText =
            typeof input.sourceCode === "string" && !input.sourceCode.startsWith("cad:z1:")
              ? input.sourceCode
              : serializeChunkedAst(ast);
          const sheetBase = {
            ...options,
            standard,
            title,
            scaleRatio,
            sheetNumber,
            ...(material ? { material } : {}),
            ...(revision ? { revision } : {}),
            variables: numericVars,
            showHiddenLines,
            showCenterlines,
            verificationSummary,
            partId: evalPartId,
            units: "mm",
            features: [],
            colorMappings: DEFAULT_CAD_CMYK_COLOR_MAPPINGS,
            diagnostics: [],
            sourceSheet: sheet.id ?? "",
            sourceCode: sourceText,
          };
          let props: Record<string, unknown> | null = null;
          if (hasCadWasm()) {
            const packed = packSource(sourceText);
            if (packed) props = compactProps({ ...sheetBase, sourceCode: packed }, "solid", null);
          }
          if (!props) props = compactProps(sheetBase, "solid", null);
          if (!props) return propsTooLarge();

          const [sheetW, sheetH] = sheetDimensions(options.sheetSize, options.orientation);
          const compiledSheet = compileSheetToResult(
            { ...(props as Parameters<typeof compileSheetToResult>[0]), ctbProfile: "monochrome-cmyk" },
            props.sourceCode as string,
            undefined,
            { bounds: mergedBounds, primitivesSvg },
          );
          const fallback = wrapCompiledFallback(baseId, title, "heybiubiu.cad", compiledSheet, { width: sheetW, height: sheetH });

          // Drafting layout audit skips per-chunk entity scanning by reusing cached circles/dimBoxes!
          const draftingWarnings: DraftingWarning[] = [];
          if (Number.isFinite(sheetScale) && sheetScale > 0) {
            const isStd = ISO_5455_SCALES.some((s) => Math.abs(sheetScale - s) / s <= 0.01);
            if (!isStd) {
              const nearest = ISO_5455_SCALES.reduce((best, s) =>
                Math.abs(Math.log(sheetScale / s)) < Math.abs(Math.log(sheetScale / best)) ? s : best,
              );
              draftingWarnings.push({
                code: "NON_STANDARD_SCALE",
                severity: "warn",
                message: `Scale ${Number(sheetScale.toFixed(4))} is not an ISO 5455 standard ratio; use nearest standard scale ${nearest}.`,
              });
            }
          }
          if (hasDims && mergedBounds.circles.length > 0) {
            for (const e of extraEntities) {
              if (e.kind !== "dimension" || e.dimKind !== "diameter" || typeof e.x1 !== "number" || typeof e.y1 !== "number" || typeof e.x2 !== "number" || typeof e.y2 !== "number") continue;
              const span = Math.hypot(e.x2 - e.x1, e.y2 - e.y1);
              const hitHalf = mergedBounds.circles.find((c) => {
                const d1 = Math.hypot(e.x1! - c.cx, e.y1! - c.cy);
                const d2 = Math.hypot(e.x2! - c.cx, e.y2! - c.cy);
                return (d1 <= 0.5 || d2 <= 0.5) && Math.abs(span - c.r) <= 0.5;
              });
              if (hitHalf) {
                draftingWarnings.push({
                  code: "DIAMETER_ANCHOR_HALF_SPAN",
                  severity: "warn",
                  message: `Diameter "${e.id ?? "dim"}" anchors appear to connect circle center to rim (span=${span.toFixed(2)} ≈ radius ${hitHalf.r.toFixed(2)}). Pass TWO OPPOSITE rim points [(cx-r,cy),(cx+r,cy)] so Ø prints full diameter ${(hitHalf.r * 2).toFixed(2)}.`,
                  ids: [e.id ?? "dim"],
                });
              }
            }
          }

          const incremental: IncrementalEvalTelemetry = {
            totalChunks,
            recomputedChunks: dirtyIndices.length,
            cachedChunks: totalChunks - dirtyIndices.length,
            totalEntities,
            recomputedEntities,
          };
          const node = {
            id: baseId,
            type: "plugin_node",
            name: title,
            pluginId: "heybiubiu.cad",
            nodeType: "cad_sheet",
            propsVersion: 1,
            x: 0,
            y: 0,
            width: sheetW,
            height: sheetH,
            props,
            fallback,
          };
          const op = isPatchMode
            ? { type: "update_node", nodeId: baseId, ...(patchTargetPageId ? { pageId: patchTargetPageId } : {}), patch: { props, fallback } }
            : { type: "append_node", node };
          const { healedDocument: _echo, ...summary } = verification;
          const verOut = input.verificationDetail === "summary" ? summary : { ...summary, healedDocument: ast };
          return {
            result: {
              ok: true,
              nodeId: baseId,
              nodeIds: [baseId],
              verification: verOut,
              tier2Promotion: detectTier2Promotion(verifiedDoc),
              diagnostics: [],
              incremental,
              ...(inputBlockStats ? { sourceBlocks: inputBlockStats } : {}),
              ...(draftingWarnings.length ? { draftingWarnings } : {}),
            },
            ops: [op],
            changes: [`Evaluated CAD sheet "${title}" (${standard} ${options.sheetSize}, ${incremental.cachedChunks}/${incremental.totalChunks} chunks cached)`],
          };
        }
      }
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
      try {
        solid=(await exactJob(context?.host,()=>({op:"build",recipe:exactRecipe(features,numericVars)})))?.solid??null;
      } catch (error) {
        return {result:{ok:false,stage:"tier2",error:String(error),tier2Promotion:tier2Info,diagnostics}};
      }
      if(!solid){
        const check = getTier2AdapterIfVerified(tier2Info.operations.join(", "), locale);
        if (!check.ok) diagnostics.push(check.diagnostic);
        return { result: { ok: false, stage: "tier2", tier2Promotion: tier2Info, diagnostics } };
      }
    }

    if (!solid && features.length > 0) {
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
        ...(v.sectionPlane && {sectionPlane:v.sectionPlane}),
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
      const revision = sheet.titleBlock?.revision?.trim() || undefined;
      for (const { sourceFeatureId: id } of viewSpecs ?? []) {
        if (id === undefined) continue;
        if (!featureBodies?.[id] || verificationInput !== ast) {
          return { result: { ok:false, stage:"verify", code:"VIEW_MISSING_SOURCE" } };
        }
      }
      const tier2Status = getTier2Status(locale);
      const hostTier2 =
        solid?.tier === "tier2-occt" || tier2Status.available
          ? { available: true }
          : await probeHostTier2(context?.host);
      const t2Label = hostTier2.available ? "T2 OCCT: ready" : "T2 OCCT: absent";
      let paramsBase = { ...options, standard, title, scaleRatio, sheetNumber,
        ...(material ? { material } : {}),
        ...(revision ? { revision } : {}),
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
        const hasOver = conflicts > 0 || sketchSolves.some((sk) => sk.status === "over_constrained" || sk.dof < 0);
        const allFull = sketchSolves.every((sk) => sk.status === "fully_constrained" && sk.dof === 0);
        const status = hasOver
          ? "over_constrained"
          : allFull && totalDof === 0
            ? "fully_constrained"
            : "under_constrained";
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
          const line2 = `${skText} | ${solid?.tier==="tier2-occt" ? "T2: OCCT" : "T1: MIT"} (${t2Label}) | DIAG: ${diagCount}`;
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
      const sourceText = typeof input.sourceCode === "string" ? input.sourceCode : serializeChunkedAst(ast);
      const sheetBase = {
        ...params, partId:evalPartId, units:"mm", ...(entities.length && { entities }), features,
        ...(sketchSolves.length && { sketchSolves }),
        colorMappings:DEFAULT_CAD_CMYK_COLOR_MAPPINGS, diagnostics:localDiagnostics,
        ...(!solid && !features.length && { sourceSheet:sheet.id ?? "" }),
        sourceCode: sourceText,
      };
      let props: Record<string,unknown> | null = compactProps(sheetBase, "solid", solid);
      if (!props && !solid && !features.length) {
        // The expanded geometry is only a disposable cache. Never truncate it.
        const { entities: cache, ...sourceOnly } = sheetBase;
        props = compactProps(sourceOnly,"solid",null);
        if (!props && hasCadWasm()) {
          const packed = packSource(unpackSource(sourceText));
          if (packed) props = compactProps({ ...sourceOnly, sourceCode:packed },"solid",null);
        }
      }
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
      const singleAnchorRadiusIds = (doc.dimensions ?? [])
        .filter((d) => (!sheet.id || !d.sheetId || d.sheetId === sheet.id) && d.kind === "radius" && d.anchorPoints.length < 2 && d.value === undefined && !d.textOverride)
        .map((d) => d.id);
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
          singleAnchorRadiusIds,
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
        props.sourceCode as string,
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
    // The verified AST duplicates large drawings. Summary omits only its echo, never checks or diagnostics.
    const {healedDocument: _echo, ...summary} = verification;
    return {
      result: {
        ok: true,
        nodeId: nodeIds[0]!,
        nodeIds,
        verification:input.verificationDetail==="summary" ? summary : verification,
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

// Inspection never grants write authority or claims that a complete source
// model was imported. The page budget covers UTF-8, not JS string length.
function drawingResult(format:"dxf"|"dwg", drawing:RustCadDrawing, page:unknown, byteLength?:number) {
  const base = { ok:true, format, ...(byteLength !== undefined && {byteLength}), entityCount:drawing.entities.length };
  if (page === undefined && drawing.entities.length <= 512 && utf8ByteLength(JSON.stringify(drawing)) <= 96*1024) {
    return { result:{...base, drawing, layers:drawing.layers ?? [], entities:drawing.entities,
      diagnostics:normalizeRustDiagnostics(drawing.diagnostics)} };
  }
  const query = page ?? {};
  if (!isRecord(query) || page === null) return invalidInput();
  const { offset=0, limit=64, collection="entities", blockIndex }=query;
  if (typeof offset!=="number" || !Number.isSafeInteger(offset) || offset<0 ||
      typeof limit!=="number" || !Number.isInteger(limit) || limit<1 || limit>256) return invalidInput();
  let records:readonly unknown[];
  if (blockIndex!==undefined) {
    if (collection!=="entities" || typeof blockIndex!=="number" || !Number.isSafeInteger(blockIndex)) return invalidInput();
    const members=drawing.blocks?.[blockIndex]?.entities;
    if (!Array.isArray(members)) return invalidInput();
    records=members;
  } else if (collection==="blocks" || collection==="layers" || collection==="diagnostics" || collection==="entities") {
    records=drawing[collection] ?? [];
  } else return invalidInput();
  const items:unknown[]=[];
  let used=0;
  for (let i=offset;i<records.length && items.length<limit;i++) {
    let item=records[i];
    if (collection==="blocks" && isRecord(item)) {
      const { entities, ...summary }=item;
      item={...summary,blockIndex:i,entityCount:Array.isArray(entities)?entities.length:0};
    }
    const bytes=utf8ByteLength(JSON.stringify(item));
    // Keep pagination advancing even for an oversized polyline / proxy record.
    if (bytes>PROPS_BUDGET) item={ index:i,omitted:true,bytes };
    const size=bytes>PROPS_BUDGET ? 128 : bytes+1;
    if (used+size>PROPS_BUDGET && items.length) break;
    used+=size;
    items.push(item);
  }
  const next=offset+items.length;
  return { result:{ ...base, inspectionOnly:true, units:drawing.units, version:drawing.version,
    layerCount:drawing.layers?.length ?? 0, blockCount:drawing.blocks?.length ?? 0,
    diagnosticCount:drawing.diagnostics?.length ?? 0, collection, blockIndex, total:records.length,
    offset, nextOffset:next<records.length ? next : null,items } };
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
      if (input.page !== undefined) return invalidInput();
      const stepText = typeof input.textContent === "string" ? input.textContent : "";
      if (!stepText.trim()) {
        return { result: { ok: false, error: "textContent is required for STEP import" } };
      }
      try {
        const exact=await exactJob(context?.host,()=>({op:"import",text:stepText}));
        if(exact)return {result:{ok:true,format:"step",tier:"tier2-occt",solid:exact.solid,metadata:exact.meta,diagnostics:[]}};
      }catch(error){return {result:{ok:false,stage:"tier2",error:String(error)}};}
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
      return drawingResult("dxf",res.drawing,input.page);
    }

    if (format === "dwg") {
      const b64 = typeof input.dataBase64 === "string" ? input.dataBase64 : "";
      if (!b64.trim()) {
        return { result: { ok: false, error: "dataBase64 is required for DWG binary import" } };
      }
      const rawBytes = base64ToBytes(b64);
      const drawing = importDwgViaWasm(rawBytes);
      return drawingResult("dwg",drawing,input.page,rawBytes.byteLength);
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
      try {
        const exact=await exactJob(context?.host,()=>({op:"build",recipe:exactRecipe(features,variables)}));
        if(exact)return await insertSolid(exact.solid);
      }catch(error){return {result:{ok:false,stage:"tier2",error:String(error),diagnostics,tier2Promotion:promotion}};}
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
    let tier2Status = getTier2Status(locale);
    try {
      if (input.checkTier2 !== false && !tier2Status.available) {
        // Readiness means an actual verified kernel evaluation, not a registered RPC method.
        const probe = await probeHostTier2(context?.host);
        if (probe.available) {
          tier2Status = {
            available: true,
            license: tier2Status.license,
            packageName: tier2Status.packageName,
            ...(probe.sha256 ? { sha256: probe.sha256 } : {}),
          };
        }
      }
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

export const cadBuildAssemblyTool:PluginMcpToolHandler={
  name:"cad_build_assembly",
  async execute(input,context){
    if(!isRecord(input)||!isRecord(input.assembly)||!validStrings(input,"nodeId","name"))return invalidInput();
    try{
      const id=typeof input.nodeId==="string"&&input.nodeId.trim()?input.nodeId.trim():"cad_assembly_"+Date.now();
      const name=String(input.name??tCad("element.cad_solid_view",undefined,context?.locale));
      const props={assembly:input.assembly,name,units:"mm",viewMode:"iso",projection:"orthographic",showEdges:true,tierPreference:"tier1-mit"} as const;
      if(utf8ByteLength(JSON.stringify(props))>PROPS_BUDGET)return propsTooLarge();
      const {preview,instances,bom,clashes,interferenceTier,exactMeta}=await assembleExact(
        props.assembly,
        ({ features }) => {
          const feature = normalizeSolidFeature(features);
          const mesh = buildSolidViaWasm({ features: feature });
          return { feature, mesh, features: features as Record<string, unknown>[] };
        },
        context?.host,
        {
          allowFallback: true,
          throwOnClash: true,
          interferenceVolume: (meshA, meshB) =>
            hasCadWasm()
              ? interferenceVolumeViaWasm({ mesh: cadMeshToRustMesh(meshA) }, { mesh: cadMeshToRustMesh(meshB) }).volumeMm3
              : 0,
        },
      );
      const bounds={x:0,y:0,width:560,height:380,rotation:0};
      const compiled=await cadSolidViewCompiler.compileGeometry({props,bounds,unitSystem:context.unitSystem,resolveVariable:()=>undefined});
      const fallback=wrapCompiledFallback(id,name,"heybiubiu.cad",compiled,bounds);
      const node={id,type:"plugin_node",name,pluginId:"heybiubiu.cad",nodeType:"cad_solid_view",propsVersion:1,...bounds,props,fallback};
      return {result:{ok:true,nodeId:id,instanceCount:instances.length,volumeMm3:preview.volumeMm3,bbox:preview.bbox,
        interferenceTier,clashes,
        ...(exactMeta?{exactMeta}:{}),
        bom:bom.map(({ref,quantity,mesh})=>({ref,quantity,unitVolumeMm3:mesh.volumeMm3}))},
        ops:[{type:"append_node",node}],changes:[name]};
    }catch(error){return {result:{ok:false,stage:"assembly",error:String(error)}};}
  }
};

export const cadBuildTiledCanvasTool: PluginMcpToolHandler = {
  name: "cad_build_tiled_canvas",
  async execute(input, context) {
    if (!isRecord(input)) return invalidInput();
    const locale = typeof input.locale === "string" ? input.locale : context?.locale;
    const cols = Number(input.cols ?? 10);
    const rows = Number(input.rows ?? 10);
    const tileWidthMm = Number(input.tileWidthMm ?? 1000);
    const tileHeightMm = Number(input.tileHeightMm ?? 1000);
    const seed = Number(input.seed ?? 1);
    const nodeIdPrefix = typeof input.nodeIdPrefix === "string" && input.nodeIdPrefix.trim() ? input.nodeIdPrefix.trim() : "cad_tile";
    const layer = typeof input.layer === "string" && input.layer.trim() ? input.layer.trim() : "VISIBLE";
    const titlePrefix = typeof input.title === "string" && input.title.trim() ? input.title.trim() : tCad("sheet.title_default", undefined, locale);

    if (
      !Number.isInteger(cols) || cols < 1 || cols > 64 ||
      !Number.isInteger(rows) || rows < 1 || rows > 64 ||
      !Number.isFinite(tileWidthMm) || tileWidthMm <= 0 ||
      !Number.isFinite(tileHeightMm) || tileHeightMm <= 0 ||
      !Number.isFinite(seed)
    ) return invalidInput();

    const totalTiles = cols * rows;
    if (totalTiles > 1024) return invalidInput();

    const rowStart = input.rowStart === undefined ? 0 : Number(input.rowStart);
    const rowCount = input.rowCount === undefined ? rows - rowStart : Number(input.rowCount);
    const colStart = input.colStart === undefined ? 0 : Number(input.colStart);
    const colCount = input.colCount === undefined ? cols - colStart : Number(input.colCount);
    if (
      !Number.isInteger(rowStart) || rowStart < 0 || rowStart >= rows ||
      !Number.isInteger(rowCount) || rowCount < 1 || rowStart + rowCount > rows ||
      !Number.isInteger(colStart) || colStart < 0 || colStart >= cols ||
      !Number.isInteger(colCount) || colCount < 1 || colStart + colCount > cols
    ) return invalidInput();

    const buckets: CadEntity2D[][] = Array.from({ length: totalTiles }, () => []);
    if (Array.isArray(input.entities)) {
      if (input.entities.length > 2_000_000) return invalidInput();
      for (const raw of input.entities) {
        if (!isRecord(raw) || typeof raw.kind !== "string" || typeof raw.id !== "string") return invalidInput();
        const e = raw as unknown as CadEntity2D;
        let wx = 0;
        let wy = 0;
        if (typeof e.x1 === "number" && typeof e.y1 === "number") {
          wx = typeof e.x2 === "number" && typeof e.y2 === "number" ? (e.x1 + e.x2) * 0.5 : e.x1;
          wy = typeof e.y2 === "number" ? (e.y1 + e.y2) * 0.5 : e.y1;
        } else if (typeof e.cx === "number" && typeof e.cy === "number") {
          wx = e.cx;
          wy = e.cy;
        } else if (Array.isArray(e.points) && e.points.length > 0) {
          wx = e.points[0]!.x;
          wy = e.points[0]!.y;
        }
        const col = Math.max(0, Math.min(cols - 1, Math.floor(wx / tileWidthMm)));
        const row = Math.max(0, Math.min(rows - 1, Math.floor(wy / tileHeightMm)));
        const ox = col * tileWidthMm;
        const oy = row * tileHeightMm;
        const local: CadEntity2D = {
          ...e,
          ...(typeof e.x1 === "number" ? { x1: e.x1 - ox } : {}),
          ...(typeof e.y1 === "number" ? { y1: e.y1 - oy } : {}),
          ...(typeof e.x2 === "number" ? { x2: e.x2 - ox } : {}),
          ...(typeof e.y2 === "number" ? { y2: e.y2 - oy } : {}),
          ...(typeof e.cx === "number" ? { cx: e.cx - ox } : {}),
          ...(typeof e.cy === "number" ? { cy: e.cy - oy } : {}),
          ...(Array.isArray(e.points) ? { points: e.points.map((p) => ({ ...p, x: p.x - ox, y: p.y - oy })) } : {}),
        };
        buckets[row * cols + col]!.push(local);
      }
    } else {
      const entitiesPerTile = Number(input.entitiesPerTile ?? 10000);
      if (!Number.isInteger(entitiesPerTile) || entitiesPerTile < 1 || entitiesPerTile > 20000) return invalidInput();
      if (entitiesPerTile * totalTiles > 2_000_000) return invalidInput();
      const gridCols = Math.ceil(Math.sqrt(entitiesPerTile));
      const gridRows = Math.ceil(entitiesPerTile / gridCols);
      const cellW = tileWidthMm / gridCols;
      const cellH = tileHeightMm / gridRows;
      const mix = Array.isArray(input.mix) && input.mix.length > 0
        ? input.mix.filter((m): m is "line" | "circle" | "arc" | "polyline" =>
            m === "line" || m === "circle" || m === "arc" || m === "polyline")
        : (["line", "circle", "arc", "polyline"] as const);
      if (!mix.length) return invalidInput();

      for (let r = rowStart; r < rowStart + rowCount; r += 1) {
        for (let c = colStart; c < colStart + colCount; c += 1) {
          const tileId = `${nodeIdPrefix}_${r}_${c}`;
          const list = buckets[r * cols + c]!;
          const tileBias = ((r * 31 + c * 17 + seed) % 7) * 0.1;
          for (let i = 0; i < entitiesPerTile; i += 1) {
            const gx = i % gridCols;
            const gy = Math.floor(i / gridCols);
            const x = Number((gx * cellW + cellW * 0.15 + tileBias).toFixed(3));
            const y = Number((gy * cellH + cellH * 0.15 + tileBias).toFixed(3));
            const spanX = Number((cellW * (0.4 + ((i + r + c) % 4) * 0.08)).toFixed(3));
            const spanY = Number((cellH * (0.35 + ((i + r * 3 + c) % 4) * 0.08)).toFixed(3));
            const kind = mix[i % mix.length]!;
            const id = `${tileId}:e${i}`;
            if (kind === "line") {
              list.push({ id, kind: "line", layer, x1: x, y1: y, x2: Number((x + spanX).toFixed(3)), y2: Number((y + spanY).toFixed(3)) });
            } else if (kind === "circle") {
              const rad = Number((Math.min(cellW, cellH) * (0.18 + ((i + r + c) % 3) * 0.04)).toFixed(3));
              list.push({ id, kind: "circle", layer, cx: Number((x + spanX * 0.5).toFixed(3)), cy: Number((y + spanY * 0.5).toFixed(3)), r: rad });
            } else if (kind === "arc") {
              const rad = Number((Math.min(cellW, cellH) * (0.2 + ((i + c) % 3) * 0.05)).toFixed(3));
              const a0 = ((i * 15 + r * 10 + c * 5) % 360);
              list.push({ id, kind: "arc", layer, cx: Number((x + spanX * 0.5).toFixed(3)), cy: Number((y + spanY * 0.5).toFixed(3)), r: rad, startAngleDeg: a0, endAngleDeg: a0 + 135 });
            } else {
              list.push({
                id,
                kind: "polyline",
                layer,
                closed: false,
                points: [
                  { x, y },
                  { x: Number((x + spanX).toFixed(3)), y },
                  { x: Number((x + spanX).toFixed(3)), y: Number((y + spanY).toFixed(3)) },
                ],
              });
            }
          }
        }
      }
    }

    const compileTiles = input.compileTiles !== false;
    const ops: Array<Record<string, unknown>> = [];
    let totalEntities = 0;
    let maxPropsBytes = 0;
    let totalSvgBytes = 0;
    let maxSvgPaths = 0;

    for (let r = rowStart; r < rowStart + rowCount; r += 1) {
      for (let c = colStart; c < colStart + colCount; c += 1) {
        const tileId = `${nodeIdPrefix}_${r}_${c}`;
        const entities = buckets[r * cols + c]!;
        totalEntities += entities.length;
        const encoded = encodeTileSource({ tileId, width: tileWidthMm, height: tileHeightMm, idPrefix: `${tileId}:e`, entities });
        let sourceCode = encoded;
        if (hasCadWasm()) {
          const packed = packSource(encoded);
          if (packed) sourceCode = packed;
        }
        const x = c * tileWidthMm;
        const y = r * tileHeightMm;
        const props: Record<string, unknown> = {
          title: `${titlePrefix} [${r},${c}]`,
          sheetNumber: tileId,
          sheetSize: "A3",
          orientation: "landscape",
          standard: "ISO",
          scaleRatio: 1,
          units: "mm",
          ctbProfile: "monochrome-cmyk",
          showHiddenLines: true,
          showCenterlines: true,
          tileId,
          tileGrid: { row: r, col: c, rows, cols, tileWidthMm, tileHeightMm },
          tileBounds: { x, y, width: tileWidthMm, height: tileHeightMm },
          compactPaths: true,
          entityCount: entities.length,
          colorMappings: DEFAULT_CAD_CMYK_COLOR_MAPPINGS,
          sourceSheet: tileId,
          sourceCode,
        };
        const propsBytes = utf8ByteLength(JSON.stringify(props));
        if (propsBytes > PROPS_BUDGET) {
          return { result: { ok: false, stage: "serialize", error: "CAD_PROPS_TOO_LARGE", tileId, propsBytes } };
        }
        if (propsBytes > maxPropsBytes) maxPropsBytes = propsBytes;
        let fallback: Array<Record<string, unknown>> = [];
        if (compileTiles) {
          const compiled = compileSheetToResult(
            { ...(props as Parameters<typeof compileSheetToResult>[0]), entities },
            sourceCode,
            undefined,
            {
              bounds: { minX: 0, minY: 0, maxX: tileWidthMm, maxY: tileHeightMm, gMinX: 0, gMinY: 0, gMaxX: tileWidthMm, gMaxY: tileHeightMm, circles: [], centerLines: [] },
              primitivesSvg: "",
            },
          );
          const svg = compiled.island?.kind === "vector_island" ? compiled.island.vectorPayload : "";
          totalSvgBytes += utf8ByteLength(svg);
          const pathCount = (svg.match(/<path /g) ?? []).length;
          if (pathCount > maxSvgPaths) maxSvgPaths = pathCount;
          fallback = wrapCompiledFallback(tileId, String(props.title), "heybiubiu.cad", compiled, { width: tileWidthMm, height: tileHeightMm });
        }
        ops.push({
          type: "append_node",
          node: {
            id: tileId,
            type: "plugin_node",
            name: String(props.title),
            pluginId: "heybiubiu.cad",
            nodeType: "cad_sheet",
            propsVersion: 1,
            x,
            y,
            width: tileWidthMm,
            height: tileHeightMm,
            props,
            fallback,
          },
        });
      }
    }

    return {
      result: {
        ok: true,
        tileCount: totalTiles,
        cols,
        rows,
        totalEntities,
        tileWidthMm,
        tileHeightMm,
        maxPropsBytes,
        totalSvgBytes,
        maxSvgPaths,
        nodeIds: ops.map((o) => String((o.node as Record<string, unknown>).id)),
      },
      ops,
      changes: [`Built ${totalTiles} spatial CAD tiles (${totalEntities} distinct entities)`],
    };
  },
};

export const cadPatchTileEntityTool: PluginMcpToolHandler = {
  name: "cad_patch_tile_entity",
  async execute(input, context) {
    if (!isRecord(input)) return invalidInput();
    const nodeId = typeof input.nodeId === "string" && input.nodeId.trim() ? input.nodeId.trim() : undefined;
    const tileIdArg = typeof input.tileId === "string" && input.tileId.trim() ? input.tileId.trim() : undefined;
    if (!nodeId && !tileIdArg) return invalidInput();
    const found = findTileNode(context?.document, nodeId, tileIdArg);
    if (!found || found.node.locked === true || found.node.nodeType !== "cad_sheet" || !isRecord(found.node.props)) {
      return { result: { ok: false, stage: "tile", error: "TILE_MISSING_OR_LOCKED" } };
    }
    const existingProps = found.node.props;
    const sourceCode = existingProps.sourceCode;
    if (typeof sourceCode !== "string" || !sourceCode) {
      return { result: { ok: false, stage: "tile", error: "TILE_SOURCE_MISSING" } };
    }
    let decoded;
    try {
      const { text } = unpackSourceBlocks(sourceCode);
      if (!isTileSourceText(text)) return { result: { ok: false, stage: "tile", error: "NOT_A_TILE_SOURCE" } };
      decoded = decodeTileSource(text);
    } catch (err) {
      return { result: { ok: false, stage: "tile", error: String(err) } };
    }

    const entities = decoded.entities;
    let modifiedIndex = -1;
    if (input.insert !== undefined) {
      if (!isRecord(input.insert) || typeof input.insert.kind !== "string" || typeof input.insert.id !== "string") {
        return invalidInput();
      }
      const ins = input.insert as Record<string, unknown>;
      if (entities.some((e) => e.id === ins.id)) {
        return { result: { ok: false, stage: "tile", error: "TILE_DUPLICATE_ENTITY_ID" } };
      }
      modifiedIndex = entities.length;
      entities.push(ins as unknown as CadEntity2D);
    } else {
      if (typeof input.entityIndex === "number" && Number.isInteger(input.entityIndex)) {
        if (input.entityIndex < 0 || input.entityIndex >= entities.length) {
          return { result: { ok: false, stage: "tile", error: "TILE_ENTITY_INDEX_OOB" } };
        }
        modifiedIndex = input.entityIndex;
      } else if (typeof input.entityId === "string" && input.entityId.trim()) {
        modifiedIndex = entities.findIndex((e) => e.id === input.entityId);
        if (modifiedIndex < 0) return { result: { ok: false, stage: "tile", error: "TILE_ENTITY_NOT_FOUND" } };
      } else {
        return invalidInput();
      }

      if (input.remove === true) {
        entities.splice(modifiedIndex, 1);
      } else if (isRecord(input.update)) {
        const cur = entities[modifiedIndex]!;
        const u = input.update;
        const dx = typeof u.dx === "number" && Number.isFinite(u.dx) ? u.dx : 0;
        const dy = typeof u.dy === "number" && Number.isFinite(u.dy) ? u.dy : 0;
        entities[modifiedIndex] = {
          ...cur,
          ...(typeof u.layer === "string" ? { layer: u.layer } : {}),
          ...(cur.kind === "line"
            ? {
                x1: typeof u.x1 === "number" ? u.x1 : (cur.x1 ?? 0) + dx,
                y1: typeof u.y1 === "number" ? u.y1 : (cur.y1 ?? 0) + dy,
                x2: typeof u.x2 === "number" ? u.x2 : (cur.x2 ?? 0) + dx,
                y2: typeof u.y2 === "number" ? u.y2 : (cur.y2 ?? 0) + dy,
              }
            : {}),
          ...(cur.kind === "circle" || cur.kind === "arc"
            ? {
                cx: typeof u.cx === "number" ? u.cx : (cur.cx ?? 0) + dx,
                cy: typeof u.cy === "number" ? u.cy : (cur.cy ?? 0) + dy,
                r: typeof u.r === "number" ? u.r : cur.r,
                ...(cur.kind === "arc"
                  ? {
                      startAngleDeg: typeof u.startAngleDeg === "number" ? u.startAngleDeg : cur.startAngleDeg,
                      endAngleDeg: typeof u.endAngleDeg === "number" ? u.endAngleDeg : cur.endAngleDeg,
                    }
                  : {}),
              }
            : {}),
          ...(cur.kind === "polyline" && Array.isArray(cur.points)
            ? {
                points: Array.isArray(u.points)
                  ? (u.points as CadEntity2D["points"])
                  : cur.points.map((p) => ({ ...p, x: p.x + dx, y: p.y + dy })),
              }
            : {}),
          ...(cur.kind === "point"
            ? {
                x1: typeof u.x1 === "number" ? u.x1 : (cur.x1 ?? 0) + dx,
                y1: typeof u.y1 === "number" ? u.y1 : (cur.y1 ?? 0) + dy,
              }
            : {}),
        };
      } else {
        return invalidInput();
      }
    }

    const encoded = encodeTileSource({
      tileId: decoded.tileId,
      width: decoded.width,
      height: decoded.height,
      idPrefix: decoded.idPrefix,
      entities,
    });
    let nextSource = encoded;
    if (hasCadWasm()) {
      const packed = packSource(encoded);
      if (packed) nextSource = packed;
    }
    const nextProps: Record<string, unknown> = {
      ...existingProps,
      entityCount: entities.length,
      sourceCode: nextSource,
    };
    const propsBytes = utf8ByteLength(JSON.stringify(nextProps));
    if (propsBytes > PROPS_BUDGET) {
      return { result: { ok: false, stage: "serialize", error: "CAD_PROPS_TOO_LARGE", propsBytes } };
    }
    invalidateTileSnapIndex(decoded.tileId);
    if (hasCadWasm()) warmTileSnapIndex(nextProps, entities);
    const compiled = compileSheetToResult(
      { ...(nextProps as Parameters<typeof compileSheetToResult>[0]), entities },
      nextSource,
      undefined,
      {
        bounds: { minX: 0, minY: 0, maxX: decoded.width, maxY: decoded.height, gMinX: 0, gMinY: 0, gMaxX: decoded.width, gMaxY: decoded.height, circles: [], centerLines: [] },
        primitivesSvg: "",
      },
    );
    const targetNodeId = String(found.node.id);
    const fallback = wrapCompiledFallback(
      targetNodeId,
      String(nextProps.title ?? decoded.tileId),
      "heybiubiu.cad",
      compiled,
      { width: decoded.width, height: decoded.height },
    );
    const svg = compiled.island?.kind === "vector_island" ? compiled.island.vectorPayload : "";
    const svgPathCount = (svg.match(/<path /g) ?? []).length;
    return {
      result: {
        ok: true,
        nodeId: targetNodeId,
        tileId: decoded.tileId,
        entityCount: entities.length,
        modifiedIndex,
        propsBytes,
        svgBytes: utf8ByteLength(svg),
        svgPathCount,
        changedNodes: 1,
      },
      ops: [
        {
          type: "update_node",
          nodeId: targetNodeId,
          ...(found.pageId ? { pageId: found.pageId } : {}),
          patch: { props: nextProps, fallback },
        },
      ],
      changes: [`Patched entity #${modifiedIndex} in spatial tile ${decoded.tileId}`],
    };
  },
};

export const cadWarmTileSnapsTool: PluginMcpToolHandler = {
  name: "cad_warm_tile_snaps",
  async execute(input, context) {
    if (!isRecord(input)) return invalidInput();
    const candidates: Array<Record<string, unknown>> = [];
    if (Array.isArray(input.tiles)) {
      for (const item of input.tiles) {
        if (isRecord(item) && item.sourceSheet !== undefined && typeof item.sourceCode === "string") {
          candidates.push(item);
        }
      }
    } else if (context?.document) {
      const wantIds = Array.isArray(input.nodeIds)
        ? new Set(input.nodeIds.filter((v): v is string => typeof v === "string"))
        : undefined;
      for (const roots of authoredRoots(context.document)) {
        for (const rawNode of roots) {
          if (!isRecord(rawNode)) continue;
          if (wantIds && !wantIds.has(String(rawNode.id ?? ""))) continue;
          const p = isRecord(rawNode.props) ? rawNode.props : undefined;
          if (p && p.tileId !== undefined && p.sourceSheet !== undefined && typeof p.sourceCode === "string") {
            candidates.push(p);
          }
        }
      }
    }
    if (!candidates.length) return invalidInput();
    if (candidates.length > 128) {
      return { result: { ok: false, error: "MAX_TILES_EXCEEDED:128" } };
    }
    if (!hasCadWasm()) {
      return { result: { ok: false, error: "CAD_WASM_UNAVAILABLE" } };
    }
    let warmed = 0;
    for (const p of candidates) {
      if (warmTileSnapIndex(p)) warmed += 1;
    }
    return { result: { ok: true, warmed } };
  },
};

export const cadEditPartTool=linkedEditTool(cadEvalTool);

export const CAD_MCP_TOOLS: ReadonlyArray<PluginMcpToolHandler> = [
  cadEvalTool,
  cadEditPartTool,
  cadImportDrawingTool,
  cadPatchDxfTool,
  cadPatchDwgTool,
  cadSolveSketchTool,
  cadBuildSolidTool,
  cadBuildAssemblyTool,
  cadBuildTiledCanvasTool,
  cadPatchTileEntityTool,
  cadWarmTileSnapsTool,
  cadProjectViewsTool,
  cadInspectBrepTool,
  cadCheckRulesTool,
];
