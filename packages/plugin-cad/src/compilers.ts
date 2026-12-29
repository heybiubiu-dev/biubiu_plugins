import type {
  IslandColorMappingSpec,
  ParametricNodeCompiler,
  ParametricNodeCompileResult,
} from "@biubiu/plugin-sdk";
import {
  DEFAULT_CAD_CMYK_COLOR_MAPPINGS,
  sheetDimensions, sheetOptions, isViewKind,
  type CadEntity2D,
  type CadMesh3D,
  type CadSheetProps,
  type CadSketchProps,
  type CadSketchSolveSummary,
  type CadSolidViewProps,
  type CadStandard,
  type CadUnit,
  type CadViewKind,
} from "./types.js";
import { foldCadNodeToJsx } from "./jsx-fold.js";
import {
  buildPortableFallbackNodes,
  escXml,
  entityPathData,
  fmtNum,
  fnv1aHex,
  renderEntitiesToMmSvg, renderEntityPrimitives,
  renderMeshOrbitToSvg, solidPreset, isSectionPlane,
} from "./svg-render.js";
import {
  deriveFeatureBodiesFromFeatures, resolveNodeMesh, validateStoredMeshes,
  hasCadWasm,
  invokeCadWasmJson,
  projectViewsViaWasm,
} from "./wasm-bridge.js";
import { tCad } from "./i18n.js";

function asStandard(raw: unknown): CadStandard {
  return raw === "ISO" || raw === "GB" || raw === "ASME" ? raw : "ISO";
}

function asUnit(raw: unknown): CadUnit {
  return raw === "mm" || raw === "cm" || raw === "m" || raw === "in" ? raw : "mm";
}

function mergeColorMappings(
  custom?: Record<string, IslandColorMappingSpec>,
): Record<string, IslandColorMappingSpec> {
  return {
    ...DEFAULT_CAD_CMYK_COLOR_MAPPINGS,
    ...(custom ?? {}),
  };
}

function validateGeometry(obj: Record<string, unknown>) {
  try {
    const stored = validateStoredMeshes(obj);
    if (obj.features === undefined) return { stored };
    if (!Array.isArray(obj.features)) return { error:"Invalid features" };
    const sources = deriveFeatureBodiesFromFeatures(obj.features);
    return { stored:obj.features.length ? stored : undefined, sources };
  } catch (err) { return { error:String(err) }; }
}

export const cadSheetCompiler: ParametricNodeCompiler<CadSheetProps> = {
  nodeType: "cad_sheet",
  currentPropsVersion: 1,
  validateProps(raw) {
    const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const geometry = validateGeometry(obj);
    if (geometry.error !== undefined) return { ok:false, error:geometry.error };
    const { stored } = geometry;
    const options = sheetOptions(obj);
    if (!options) return { ok: false, error: "Invalid sheetSize, orientation or views" };
    const bodies = obj.features === undefined ? obj.viewFeatureBodies : undefined;
    if (bodies !== undefined && (!bodies || typeof bodies !== "object" || Array.isArray(bodies) ||
        Object.values(bodies).some(body => !body || typeof body !== "object" || Array.isArray(body)))) {
      return { ok:false, error:"Invalid viewFeatureBodies" };
    }
    const viewFeatureBodies = bodies as CadSheetProps["viewFeatureBodies"];
    const sources = geometry.sources ?? viewFeatureBodies;
    for (const { sourceFeatureId: id } of options.viewSpecs ?? []) {
      if (id !== undefined && (!sources || !Object.hasOwn(sources, id))) {
        return { ok:false, error:"Missing solid for view sourceFeatureId: " + id };
      }
    }
    const scaleRatio = Number(obj.scaleRatio ?? 1);
    if (!Number.isFinite(scaleRatio) || scaleRatio <= 0) {
      return { ok: false, error: "scaleRatio must be a positive finite number" };
    }
    return {
      ok: true,
      value: {
        title: typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : tCad("sheet.title_default"),
        ...(typeof obj.partId === "string" && { partId:obj.partId }),
        sheetNumber: typeof obj.sheetNumber === "string" ? obj.sheetNumber.trim() : "CAD-001",
        ...options,
        standard: asStandard(obj.standard),
        scaleRatio,
        units: asUnit(obj.units),
        ctbProfile: typeof obj.ctbProfile === "string" ? obj.ctbProfile : "monochrome-cmyk",
        showHiddenLines: obj.showHiddenLines !== false,
        showCenterlines: (obj.showCenterlines ?? obj.showCenterLines) !== false,
        ...(typeof obj.material === "string" && obj.material.trim() ? { material: obj.material.trim() } : {}),
        ...(typeof obj.verificationSummary === "string" && obj.verificationSummary.trim()
          ? { verificationSummary: obj.verificationSummary.trim() }
          : {}),
        ...(typeof obj.sourceCode === "string" ? { sourceCode: obj.sourceCode } : {}),
        ...(obj.variables && typeof obj.variables === "object" ? { variables: obj.variables as Record<string, number> } : {}),
        ...(obj.colorMappings && typeof obj.colorMappings === "object"
          ? { colorMappings: obj.colorMappings as Record<string, IslandColorMappingSpec> }
          : {}),
        ...(Array.isArray(obj.entities) ? { entities: obj.entities as CadEntity2D[] } : {}),
        ...(stored && { solid: stored }),
        ...(viewFeatureBodies && { viewFeatureBodies }),
        ...(obj.features === undefined && !stored && obj.metrics && typeof obj.metrics === "object" ? { metrics: obj.metrics } : {}),
        ...(Array.isArray(obj.features) ? { features: obj.features as Array<Record<string, unknown>> } : {}),
        ...(Array.isArray(obj.diagnostics) ? { diagnostics: obj.diagnostics as CadSheetProps["diagnostics"] } : {}),
        ...(Array.isArray(obj.sketchSolves) ? { sketchSolves: obj.sketchSolves as CadSketchSolveSummary[] } : {}),
      },
    };
  },
  async compileGeometry({ props, sourceCode }): Promise<ParametricNodeCompileResult> {
    return compileSheetToResult(props, sourceCode);
  },
  foldToJsx: foldCadNodeToJsx,
};

function scopeCompiledFallbackIds(
  nodes: ReadonlyArray<Record<string, unknown>>,
  parentId: string,
): Array<Record<string, unknown>> {
  const safeParent = parentId.trim() || "plugin";
  const prefix = `${safeParent}-`;
  const used = new Set<string>([safeParent]);

  const walkList = (list: ReadonlyArray<unknown>): Array<Record<string, unknown>> =>
    list.map((rawItem, idx) => {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
        return rawItem as Record<string, unknown>;
      }
      const item = rawItem as Record<string, unknown>;
      const rawId =
        typeof item.id === "string" && item.id.trim().length > 0 ? item.id.trim() : `layer-${idx}`;
      const base = rawId.startsWith(prefix) ? rawId : `${prefix}${rawId}`;
      let id = base;
      let suffix = 2;
      while (used.has(id)) {
        id = `${base}-${suffix}`;
        suffix += 1;
      }
      used.add(id);
      const children = Array.isArray(item.children) ? walkList(item.children) : undefined;
      const fallback = Array.isArray(item.fallback) ? walkList(item.fallback) : undefined;
      return {
        ...item,
        id,
        ...(children !== undefined ? { children } : {}),
        ...(fallback !== undefined ? { fallback } : {}),
      };
    });

  return walkList(nodes);
}

export function wrapCompiledFallback(
  nodeId: string,
  name: string,
  pluginId: string,
  compiled: ParametricNodeCompileResult,
  fallbackSize?: { width: number; height: number },
): Array<Record<string, unknown>> {
  const scopedNodes = scopeCompiledFallbackIds(
    Array.isArray(compiled.nodes) ? (compiled.nodes as Array<Record<string, unknown>>) : [],
    nodeId,
  );
  if (!compiled.island) return scopedNodes;
  const width = compiled.computedBounds?.width ?? fallbackSize?.width ?? 100;
  const height = compiled.computedBounds?.height ?? fallbackSize?.height ?? 100;
  if (compiled.island.kind === "vector_island") {
    return [
      {
        id: `${nodeId}__island`,
        type: "vector_island",
        name,
        x: 0,
        y: 0,
        width,
        height,
        engine: compiled.island.engine,
        pluginId,
        sourceCode: compiled.island.sourceCode,
        vectorPayload: compiled.island.vectorPayload,
        ...(compiled.island.pageIndex !== undefined ? { pageIndex: compiled.island.pageIndex } : {}),
        ...(compiled.island.colorMappings ? { colorMappings: compiled.island.colorMappings } : {}),
        ...(scopedNodes.length > 0 ? { fallback: scopedNodes } : {}),
      },
    ];
  }
  return [
    {
      id: `${nodeId}__island`,
      type: "raster_island",
      name,
      x: 0,
      y: 0,
      width,
      height,
      engine: compiled.island.engine,
      pluginId,
      sourceIR: compiled.island.sourceIR,
      paramHash: compiled.island.paramHash,
      ...(compiled.island.bakedDataUrl ? { bakedDataUrl: compiled.island.bakedDataUrl } : {}),
      ...(compiled.island.bakeScale !== undefined ? { bakeScale: compiled.island.bakeScale } : {}),
      ...(scopedNodes.length > 0 ? { fallback: scopedNodes } : {}),
    },
  ];
}

export function compileSheetToResult(
  props: CadSheetProps,
  sourceCode?: string,
  precomputedProjection?: {
    svg: string;
    colorMappings?: Record<string, Record<string, unknown>>;
  } | null,
): ParametricNodeCompileResult {
  const [sheetW, sheetH] = sheetDimensions(props.sheetSize, props.orientation);
  const views: CadViewKind[] = Array.isArray(props.views) && props.views.length > 0
    ? [...props.views]
    : ["front", "top", "right", "iso"];
  let svgPayload: string | undefined;
  let colorMappings = mergeColorMappings(props.colorMappings);

  if (precomputedProjection?.svg) {
    const overlay = renderEntityPrimitives({
      entities: props.entities ?? [],
      showHiddenLines: props.showHiddenLines,
      showCenterlines: props.showCenterlines,
    });
    svgPayload = precomputedProjection.svg.replace(/<\/svg>\s*$/, () => overlay + "</svg>");
    if (precomputedProjection.colorMappings) {
      colorMappings = mergeColorMappings({
        ...(precomputedProjection.colorMappings as Record<string, IslandColorMappingSpec>),
        ...props.colorMappings,
      });
    }
  } else {
    const solid = resolveNodeMesh(props);
    if (solid && hasCadWasm()) {
      const projected = projectViewsViaWasm({
        solid,
        views, viewSpecs: props.viewSpecs, features: props.features,
        viewFeatureBodies: props.viewFeatureBodies, variables: props.variables,
        standard: props.standard,
        sheetSize: props.sheetSize, orientation: props.orientation,
        scaleRatio: props.scaleRatio,
        title: props.title,
        sheetNumber: props.sheetNumber,
        ...(props.material ? { material: props.material } : {}),
        ...(props.verificationSummary ? { verificationSummary: props.verificationSummary } : {}),
        showHiddenLines: props.showHiddenLines,
        showCenterlines: props.showCenterlines,
      });
      const overlay = renderEntityPrimitives({ entities: props.entities ?? [],
        showHiddenLines: props.showHiddenLines, showCenterlines: props.showCenterlines });
      svgPayload = projected.svg.replace(/<\/svg>\s*$/, () => overlay + "</svg>");
      if (projected.colorMappings) {
        colorMappings = mergeColorMappings({ ...projected.colorMappings, ...props.colorMappings });
      }
    }
  }

  if (!svgPayload) {
    svgPayload = renderEntitiesToMmSvg({
      sheetSize: props.sheetSize, orientation: props.orientation,
      standard: props.standard,
      scaleRatio: props.scaleRatio,
      title: props.title,
      sheetNumber: props.sheetNumber,
      ...(props.material ? { material: props.material } : {}),
      ...(props.verificationSummary ? { verificationSummary: props.verificationSummary } : {}),
      entities: props.entities ?? [],
      showHiddenLines: props.showHiddenLines,
      showCenterlines: props.showCenterlines,
    });
  }

  const fallbackNodes = buildPortableFallbackNodes({
    idPrefix: "cad_sheet",
    title: props.title,
    subtitle: `${props.sheetNumber} · ${props.standard} · 1:${fmtNum(props.scaleRatio, 2)} · ${props.units}`,
    width: sheetW,
    height: sheetH,
    entities: props.entities,
  });

  return {
    nodes: fallbackNodes,
    computedBounds: { width: sheetW, height: sheetH },
    island: {
      kind: "vector_island",
      engine: "heybiubiu.cad:sheet",
      sourceCode: sourceCode ?? props.sourceCode ?? JSON.stringify({
        title: props.title,
        sheetSize: props.sheetSize,
        standard: props.standard,
        scaleRatio: props.scaleRatio,
        entities: props.entities?.length ?? 0,
      }),
      vectorPayload: svgPayload,
      colorMappings,
    },
  };
}

export function resolveSketchEntitiesForSolver(
  entities: ReadonlyArray<CadEntity2D>,
  points: ReadonlyArray<{ id?: string; x: number; y: number }>,
): Array<Record<string, unknown>> {
  const normPoints = points.map((p, i) => ({ id: p.id ?? `p${i}`, x: p.x, y: p.y }));
  const findPointId = (x: number | undefined, y: number | undefined): string | undefined => {
    if (typeof x !== "number" || typeof y !== "number") return undefined;
    let bestId: string | undefined;
    let bestDist = 1e-3;
    for (const p of normPoints) {
      const d = Math.hypot(p.x - x, p.y - y);
      if (d <= bestDist) {
        bestDist = d;
        bestId = p.id;
      }
    }
    return bestId;
  };
  const out: Array<Record<string, unknown>> = [];
  entities.forEach((e, i) => {
    const id = e.id || `e${i}`;
    if (e.kind === "line") {
      const p1 = e.p1 ?? e.start ?? findPointId(e.x1, e.y1);
      const p2 = e.p2 ?? e.end ?? findPointId(e.x2, e.y2);
      if (!p1 || !p2) {
        throw new Error(`Sketch line "${id}" cannot be mapped to point IDs for solver (provide p1/p2 or matching endpoint coordinates)`);
      }
      out.push({ kind: "line", id, p1, p2 });
    } else if (e.kind === "circle") {
      const center = e.center ?? findPointId(e.cx, e.cy);
      const radius = e.radius ?? e.r;
      if (!center || typeof radius !== "number") {
        throw new Error(`Sketch circle "${id}" requires center point ID/coordinates and numeric radius`);
      }
      out.push({ kind: "circle", id, center, radius });
    } else if (e.kind === "arc") {
      const center = e.center ?? findPointId(e.cx, e.cy);
      const p1 = e.p1 ?? e.start ?? findPointId(e.x1, e.y1);
      const p2 = e.p2 ?? e.end ?? findPointId(e.x2, e.y2);
      if (!center || !p1 || !p2) {
        throw new Error(`Sketch arc "${id}" requires center, p1, and p2 point IDs`);
      }
      out.push({ kind: "arc", id, center, p1, p2, ...(typeof (e.radius ?? e.r) === "number" ? { radius: e.radius ?? e.r } : {}) });
    }
  });
  return out;
}

export function resolveSketchGeometry(props: CadSketchProps) {
  let solvedStatus = props.dofStatus;
  let remainingDof = props.remainingDof;
  let maxResidual: number | undefined;
  let converged: boolean | undefined;
  let conflictingConstraintIds: string[] | undefined;
  let redundantConstraintIds: string[] | undefined;
  let points = props.points ?? [];
  let entities = props.entities ?? [];
  let refs: Array<Record<string, unknown>> = [];
  let circles: Array<{ id: string; radius: number }> = [];
  if (points.length > 0) {
    refs = props.constraints?.length
      ? resolveSketchEntitiesForSolver(entities, points)
      : entities.map((e, i) => ({ ...e, id: e.id || "e" + i, p1: e.p1 ?? e.start, p2: e.p2 ?? e.end }));
  }
  if (hasCadWasm() && Array.isArray(props.constraints) && props.constraints.length > 0 && points.length > 0) {
    const solvedResp = invokeCadWasmJson<{
      ok: true;
      result: {
        status: "fully_constrained" | "under_constrained" | "over_constrained";
        dof: number;
        maxResidual?: number;
        converged?: boolean;
        conflictingConstraintIds?: string[];
        redundantConstraintIds?: string[];
        points: Record<string, [number, number]>;
        circles: Array<{ id: string; radius: number }>;
      };
    }>("solver.solve", {
      points: points.map((p, i) => ({ id: p.id ?? `p${i}`, x: p.x, y: p.y })),
      entities: refs,
      constraints: props.constraints,
      toleranceMm: 1e-6,
    });
    circles = solvedResp.result.circles;
    solvedStatus = solvedResp.result.status;
    remainingDof = solvedResp.result.dof;
    maxResidual = solvedResp.result.maxResidual;
    converged = solvedResp.result.converged;
    conflictingConstraintIds = solvedResp.result.conflictingConstraintIds;
    redundantConstraintIds = solvedResp.result.redundantConstraintIds;
    points = points.map((p, i) => {
      const pid = p.id ?? `p${i}`;
      const coords = solvedResp.result.points[pid];
      return coords ? { ...p, x: coords[0], y: coords[1] } : p;
    });
  }

  const byPoint = new Map(points.map((p, i) => [p.id ?? "p" + i, p]));
  const byId = new Map(refs.map((r) => [r.id, r]));
  const radii = new Map(circles.map((c) => [c.id, c.radius]));
  entities = entities.map((e, i) => {
    const id = e.id || "e" + i;
    const ref = byId.get(id);
    if (!ref) return e;
    const a = typeof ref.p1 === "string" ? byPoint.get(ref.p1) : undefined;
    const b = typeof ref.p2 === "string" ? byPoint.get(ref.p2) : undefined;
    const c = typeof ref.center === "string" ? byPoint.get(ref.center) : undefined;
    if (e.kind === "line" && a && b) return { ...e, x1: a.x, y1: a.y, x2: b.x, y2: b.y };
    if (e.kind === "circle" && c) return { ...e, cx: c.x, cy: c.y, r: radii.get(id) ?? e.radius ?? e.r };
    if (e.kind === "arc" && a && b && c) {
      const angle = (p: { x: number; y: number }) => Math.atan2(p.y - c.y, p.x - c.x) * 180 / Math.PI;
      return { ...e, cx: c.x, cy: c.y, r: radii.get(id) ?? Math.hypot(a.x - c.x, a.y - c.y),
        startAngleDeg: angle(a), endAngleDeg: angle(b) };
    }
    return e;
  });
  return {
    solvedStatus,
    remainingDof,
    maxResidual,
    converged,
    conflictingConstraintIds,
    redundantConstraintIds,
    points,
    entities,
  };
}

export const cadSketchCompiler: ParametricNodeCompiler<CadSketchProps> = {
  nodeType: "cad_sketch",
  currentPropsVersion: 1,
  validateProps(raw) {
    const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const offsetMm = Number(obj.offsetMm ?? 0);
    if (!Number.isFinite(offsetMm)) {
      return { ok: false, error: "offsetMm must be finite" };
    }
    const dofStatus =
      obj.dofStatus === "fully_constrained" || obj.dofStatus === "over_constrained"
        ? obj.dofStatus
        : "under_constrained";
    return {
      ok: true,
      value: {
        name: typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : tCad("element.cad_sketch"),
        units: asUnit(obj.units),
        dofStatus,
        ...(typeof obj.remainingDof === "number" ? { remainingDof: obj.remainingDof } : {}),
        ...(typeof obj.residualMm === "number" ? { residualMm: obj.residualMm } : {}),
        ...(Array.isArray(obj.conflictIds) ? { conflictIds: obj.conflictIds.map(String) } : {}),
        offsetMm,
        ...(Array.isArray(obj.points) ? { points: obj.points as CadSketchProps["points"] } : {}),
        ...(Array.isArray(obj.entities) ? { entities: obj.entities as CadEntity2D[] } : {}),
        ...(Array.isArray(obj.constraints) ? { constraints: obj.constraints as Array<Record<string, unknown>> } : {}),
        ...(typeof obj.sourceCode === "string" ? { sourceCode: obj.sourceCode } : {}),
      },
    };
  },
  async compileGeometry({ props, bounds, sourceCode }): Promise<ParametricNodeCompileResult> {
    const { solvedStatus, remainingDof, points, entities } = resolveSketchGeometry(props);
    const w = Math.max(40, bounds.width || 200);
    const h = Math.max(40, bounds.height || 140);
    const strokeColor =
      solvedStatus === "fully_constrained"
        ? "#059669"
        : solvedStatus === "over_constrained"
          ? "#DC2626"
          : "#0284C7";
    const statusLabel =
      solvedStatus === "fully_constrained"
        ? tCad("dof.fully_constrained")
        : solvedStatus === "over_constrained"
          ? tCad("dof.over_constrained", { count: props.conflictIds?.length ?? 1 })
          : tCad("dof.under_constrained", { dof: remainingDof ?? 0 });

    const svgLines: string[] = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${fmtNum(w, 1)} ${fmtNum(h, 1)}" width="${fmtNum(w, 1)}mm" height="${fmtNum(h, 1)}mm">`,
      `<rect x="0" y="0" width="${fmtNum(w, 1)}" height="${fmtNum(h, 1)}" fill="#FFFFFF" stroke="${strokeColor}" stroke-width="0.6"/>`,
    ];
    for (const p of points) {
      svgLines.push(`<circle cx="${fmtNum(p.x, 2)}" cy="${fmtNum(p.y, 2)}" r="1.4" fill="${strokeColor}"/>`);
    }
    for (const e of entities) {
      if (e.kind === "arc" || e.kind === "polyline") {
        const path = entityPathData(e);
        if (path) svgLines.push(`<path d="${path}" fill="none" stroke="${strokeColor}" stroke-width="0.5"/>`);
      } else if ((e.kind === "line" || e.kind === "dimension") && typeof e.x1 === "number" && typeof e.y1 === "number" && typeof e.x2 === "number" && typeof e.y2 === "number") {
        if (e.kind === "dimension") {
          const value = Math.hypot(e.x2 - e.x1, e.y2 - e.y1);
          const x = fmtNum((e.x1 + e.x2) / 2);
          const y = fmtNum(Math.max(4, (e.y1 + e.y2) / 2 - 1));
          svgLines.push('<text x="' + x + '" y="' + y + '" text-anchor="middle" font-size="3.5">' + fmtNum(value) + '</text>');
        }
        svgLines.push(`<line x1="${fmtNum(e.x1)}" y1="${fmtNum(e.y1)}" x2="${fmtNum(e.x2)}" y2="${fmtNum(e.y2)}" stroke="${strokeColor}" stroke-width="0.5"/>`);
      } else if (e.kind === "circle" && typeof e.cx === "number" && typeof e.cy === "number" && typeof e.r === "number") {
        svgLines.push(`<circle cx="${fmtNum(e.cx)}" cy="${fmtNum(e.cy)}" r="${fmtNum(e.r)}" fill="none" stroke="${strokeColor}" stroke-width="0.5"/>`);
      }
    }
    svgLines.push(`<text x="6" y="${fmtNum(h - 6, 1)}" fill="${strokeColor}" font-family="sans-serif" font-size="3.5">${escXml(props.name)} · ${escXml(statusLabel)}</text>`);
    svgLines.push(`</svg>`);

    return {
      nodes: buildPortableFallbackNodes({
        idPrefix: "cad_sketch",
        title: props.name,
        subtitle: statusLabel,
        width: w,
        height: h,
        entities,
        accentColor: strokeColor,
      }),
      computedBounds: { width: w, height: h },
      island: {
        kind: "vector_island",
        engine: "heybiubiu.cad:sketch",
        sourceCode: sourceCode ?? props.sourceCode ?? JSON.stringify({ name: props.name, points: points.length, constraints: props.constraints?.length ?? 0 }),
        vectorPayload: svgLines.join(""),
        colorMappings: DEFAULT_CAD_CMYK_COLOR_MAPPINGS,
      },
    };
  },
  foldToJsx: foldCadNodeToJsx,
};

export const cadSolidViewCompiler: ParametricNodeCompiler<CadSolidViewProps> = {
  nodeType: "cad_solid_view",
  currentPropsVersion: 1,
  validateProps(raw) {
    const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const geometry = validateGeometry(obj);
    if (geometry.error !== undefined) return { ok:false, error:geometry.error };
    const { stored } = geometry;
    const viewMode = obj.viewMode === undefined ? "iso" : obj.viewMode;
    if (!isViewKind(viewMode)) return { ok: false, error: "Invalid viewMode" };
    if (obj.sectionPlane !== undefined && !isSectionPlane(obj.sectionPlane)) return { ok:false, error:"Invalid sectionPlane" };
    const tierPreference =
      obj.tierPreference === "tier1-mit" || obj.tierPreference === "tier2-occt"
        ? obj.tierPreference
        : "auto";
    return {
      ok: true,
      value: {
        name: typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : tCad("element.cad_solid_view"),
        units: asUnit(obj.units),
        ...(typeof obj.partId === "string" && { partId:obj.partId }),
        viewMode,
        ...(isSectionPlane(obj.sectionPlane) && { sectionPlane:obj.sectionPlane }),
        projection: obj.projection === "orthographic" ? "orthographic" : "perspective",
        showEdges: obj.showEdges !== false,
        tierPreference,
        ...(obj.features === undefined && !stored && obj.metrics && typeof obj.metrics === "object" ? { metrics: obj.metrics } : {}),
        ...(Array.isArray(obj.features) ? { features: obj.features as Array<Record<string, unknown>> } : {}),
        ...(obj.variables && typeof obj.variables === "object" ? { variables: obj.variables as Record<string, number> } : {}),
        ...(stored && { mesh: stored }),
        ...(typeof obj.sourceCode === "string" ? { sourceCode: obj.sourceCode } : {}),
        ...(typeof obj.yawDeg === "number" ? { yawDeg: obj.yawDeg } : {}),
        ...(typeof obj.pitchDeg === "number" ? { pitchDeg: obj.pitchDeg } : {}),
        ...(typeof obj.distance === "number" ? { distance: obj.distance } : {}),
      },
    };
  },
  async compileGeometry({ props, bounds, sourceCode }): Promise<ParametricNodeCompileResult> {
    const w = Math.max(80, Math.round(bounds.width || 320));
    const h = Math.max(60, Math.round(bounds.height || 240));
    const mesh = resolveNodeMesh(props);

    const { camera, sectionPlane } = solidPreset(props,mesh);

    const subtitle = mesh
      ? `${mesh.tier} · ${tCad(mesh.isWatertight ? "solid.closed" : "solid.open")} · V=${fmtNum(mesh.volumeMm3, 1)} mm³`
      : `${props.tierPreference} · ${props.viewMode}`;

    const sourceIR = {
      kind: "cad_solid_scene3d",
      name: props.name,
      viewMode: props.viewMode,
      projection: props.projection,
      camera, sectionPlane,
      featureCount: props.features?.length ?? 0,
      tier: mesh?.tier ?? props.tierPreference,
      isWatertight: mesh?.isWatertight ?? null,
      volumeMm3: mesh?.volumeMm3 ?? null,
      surfaceAreaMm2: mesh?.surfaceAreaMm2 ?? null,
      ...(mesh ? { vertexCount: Math.floor(mesh.vertices.length / 3), triangleCount: Math.floor(mesh.indices.length / 3) } : {}),
    };
    const paramHash = fnv1aHex(JSON.stringify(sourceIR) + (sourceCode ?? ""));

    // Keep fallback nodes rich & crash-free even when plugin is uninstalled
    const fallbackNodes = buildPortableFallbackNodes({
      idPrefix: "cad_solid",
      title: props.name,
      subtitle,
      width: w,
      height: h,
      accentColor: "#0369A1",
    });

    if (mesh) {
      const svg3d = renderMeshOrbitToSvg({
        mesh,
        width: w,
        height: h,
        camera, sectionPlane,
        showEdges: props.showEdges,
      });
      return {
        nodes: fallbackNodes,
        computedBounds: { width: w, height: h },
        island: {
          kind: "vector_island",
          engine: "heybiubiu.cad:solid3d",
          sourceCode: sourceCode ?? props.sourceCode ?? JSON.stringify(sourceIR),
          vectorPayload: svg3d,
          colorMappings: DEFAULT_CAD_CMYK_COLOR_MAPPINGS,
        },
      };
    }

    return {
      nodes: fallbackNodes,
      computedBounds: { width: w, height: h },
      island: {
        kind: "raster_island",
        engine: "heybiubiu.cad:scene3d",
        sourceIR,
        paramHash,
        bakeScale: 1,
      },
    };
  },
  foldToJsx: foldCadNodeToJsx,
};

export const CAD_COMPILERS: ReadonlyArray<ParametricNodeCompiler<any, any>> = [
  cadSheetCompiler,
  cadSketchCompiler,
  cadSolidViewCompiler,
];
