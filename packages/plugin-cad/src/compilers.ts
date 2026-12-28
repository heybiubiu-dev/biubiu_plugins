import type {
  IslandColorMappingSpec,
  ParametricNodeCompiler,
  ParametricNodeCompileResult,
} from "@biubiu/plugin-sdk";
import {
  DEFAULT_CAD_CMYK_COLOR_MAPPINGS,
  SHEET_DIMENSIONS_MM,
  type CadEntity2D,
  type CadMesh3D,
  type CadSheetProps,
  type CadSheetSize,
  type CadSketchProps,
  type CadSolidViewProps,
  type CadStandard,
  type CadUnit,
  type CadViewKind,
} from "./types.js";
import { foldCadNodeToJsx } from "./jsx-fold.js";
import {
  buildPortableFallbackNodes,
  escXml,
  fmtNum,
  fnv1aHex,
  renderEntitiesToMmSvg,
  renderMeshOrbitToSvg,
} from "./svg-render.js";
import {
  buildSolidViaWasm,
  hasCadWasm,
  invokeCadWasmJson,
  projectViewsViaWasm,
} from "./wasm-bridge.js";
import { tCad } from "./i18n.js";

function asSheetSize(raw: unknown): CadSheetSize {
  return raw === "A4" || raw === "A3" || raw === "A2" || raw === "A1" ? raw : "A3";
}

function asStandard(raw: unknown): CadStandard {
  return raw === "ISO" || raw === "GB" || raw === "ASME" ? raw : "ISO";
}

function asUnit(raw: unknown): CadUnit {
  return raw === "mm" || raw === "cm" || raw === "m" || raw === "in" ? raw : "mm";
}

function asViewKind(raw: unknown): CadViewKind {
  return raw === "front" || raw === "top" || raw === "right" || raw === "iso" || raw === "section"
    ? raw
    : "iso";
}

function mergeColorMappings(
  custom?: Record<string, IslandColorMappingSpec>,
): Record<string, IslandColorMappingSpec> {
  return {
    ...DEFAULT_CAD_CMYK_COLOR_MAPPINGS,
    ...(custom ?? {}),
  };
}

export const cadSheetCompiler: ParametricNodeCompiler<CadSheetProps> = {
  nodeType: "cad_sheet",
  currentPropsVersion: 1,
  validateProps(raw) {
    const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const scaleRatio = Number(obj.scaleRatio ?? 1);
    if (!Number.isFinite(scaleRatio) || scaleRatio <= 0) {
      return { ok: false, error: "scaleRatio must be a positive finite number" };
    }
    return {
      ok: true,
      value: {
        title: typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : tCad("sheet.title_default"),
        sheetNumber: typeof obj.sheetNumber === "string" ? obj.sheetNumber.trim() : "CAD-001",
        sheetSize: asSheetSize(obj.sheetSize),
        standard: asStandard(obj.standard),
        scaleRatio,
        units: asUnit(obj.units),
        ctbProfile: typeof obj.ctbProfile === "string" ? obj.ctbProfile : "monochrome-cmyk",
        showHiddenLines: obj.showHiddenLines !== false,
        showCenterlines: obj.showCenterlines !== false,
        ...(typeof obj.sourceCode === "string" ? { sourceCode: obj.sourceCode } : {}),
        ...(typeof obj.svgPayload === "string" ? { svgPayload: obj.svgPayload } : {}),
        ...(obj.colorMappings && typeof obj.colorMappings === "object"
          ? { colorMappings: obj.colorMappings as Record<string, IslandColorMappingSpec> }
          : {}),
        ...(Array.isArray(obj.entities) ? { entities: obj.entities as CadEntity2D[] } : {}),
        ...(Array.isArray(obj.views) ? { views: obj.views as CadViewKind[] } : {}),
        ...(obj.solid && typeof obj.solid === "object" ? { solid: obj.solid as CadMesh3D } : {}),
        ...(Array.isArray(obj.features) ? { features: obj.features as Array<Record<string, unknown>> } : {}),
        ...(Array.isArray(obj.diagnostics) ? { diagnostics: obj.diagnostics as CadSheetProps["diagnostics"] } : {}),
      },
    };
  },
  async compileGeometry({ props, sourceCode }): Promise<ParametricNodeCompileResult> {
    const [sheetW, sheetH] = SHEET_DIMENSIONS_MM[props.sheetSize] ?? SHEET_DIMENSIONS_MM.A3;
    const views: CadViewKind[] = Array.isArray(props.views) && props.views.length > 0
      ? [...props.views]
      : ["front", "top", "right", "iso"];
    let svgPayload = props.svgPayload;
    let colorMappings = mergeColorMappings(props.colorMappings);

    if (!svgPayload && hasCadWasm() && (props.solid || (Array.isArray(props.features) && props.features.length > 0))) {
      const solid = props.solid ?? buildSolidViaWasm({ features: props.features ?? [] });
      const projected = projectViewsViaWasm({
        solid,
        views,
        standard: props.standard,
        sheetSize: props.sheetSize,
        scaleRatio: props.scaleRatio,
        title: props.title,
        sheetNumber: props.sheetNumber,
        showHiddenLines: props.showHiddenLines,
        showCenterlines: props.showCenterlines,
      });
      svgPayload = projected.svg;
      if (projected.colorMappings) {
        colorMappings = mergeColorMappings(projected.colorMappings as Record<string, IslandColorMappingSpec>);
      }
    }

    if (!svgPayload) {
      svgPayload = renderEntitiesToMmSvg({
        sheetSize: props.sheetSize,
        standard: props.standard,
        scaleRatio: props.scaleRatio,
        title: props.title,
        sheetNumber: props.sheetNumber,
        entities: props.entities ?? [],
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
  },
  foldToJsx: foldCadNodeToJsx,
};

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
        name: typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : "Base Sketch",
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
    let solvedStatus = props.dofStatus;
    let remainingDof = props.remainingDof;
    let points = props.points ?? [];
    if (hasCadWasm() && Array.isArray(props.constraints) && props.constraints.length > 0 && points.length > 0) {
      const solvedResp = invokeCadWasmJson<{
        ok: true;
        result: {
          status: "fully_constrained" | "under_constrained" | "over_constrained";
          dof: number;
          points: Record<string, [number, number]>;
        };
      }>("solver.solve", {
        points: points.map((p, i) => ({ id: p.id ?? `p${i}`, x: p.x, y: p.y })),
        entities: resolveSketchEntitiesForSolver(props.entities ?? [], points),
        constraints: props.constraints,
        toleranceMm: 1e-6,
      });
      solvedStatus = solvedResp.result.status;
      remainingDof = solvedResp.result.dof;
      points = points.map((p, i) => {
        const pid = p.id ?? `p${i}`;
        const coords = solvedResp.result.points[pid];
        return coords ? { ...p, x: coords[0], y: coords[1] } : p;
      });
    }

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
    for (const e of props.entities ?? []) {
      if (e.kind === "line" && typeof e.x1 === "number" && typeof e.y1 === "number" && typeof e.x2 === "number" && typeof e.y2 === "number") {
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
        entities: props.entities,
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
    const tierPreference =
      obj.tierPreference === "tier1-mit" || obj.tierPreference === "tier2-occt"
        ? obj.tierPreference
        : "auto";
    return {
      ok: true,
      value: {
        name: typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : "Solid Part",
        units: asUnit(obj.units),
        viewMode: asViewKind(obj.viewMode),
        projection: obj.projection === "orthographic" ? "orthographic" : "perspective",
        showEdges: obj.showEdges !== false,
        tierPreference,
        ...(Array.isArray(obj.features) ? { features: obj.features as Array<Record<string, unknown>> } : {}),
        ...(obj.variables && typeof obj.variables === "object" ? { variables: obj.variables as Record<string, number> } : {}),
        ...(obj.mesh && typeof obj.mesh === "object" ? { mesh: obj.mesh as CadMesh3D } : {}),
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
    let mesh = props.mesh;
    if (!mesh && hasCadWasm() && Array.isArray(props.features) && props.features.length > 0) {
      mesh = buildSolidViaWasm({ features: props.features, variables: props.variables });
    }

    const presetAngles: Record<CadViewKind, readonly [number, number]> = {
      iso: [35, 30],
      front: [0, 0],
      top: [0, 90],
      right: [90, 0],
      section: [25, 20],
    };
    const [defYaw, defPitch] = presetAngles[props.viewMode] ?? presetAngles.iso;
    const yawDeg = props.yawDeg ?? defYaw;
    const pitchDeg = props.pitchDeg ?? defPitch;
    const target: readonly [number, number, number] = mesh?.centroid ?? [0, 0, 0];
    const distance = props.distance ?? 0;

    const subtitle = mesh
      ? `${mesh.tier} · ${mesh.isWatertight ? "watertight" : "open"} · V=${fmtNum(mesh.volumeMm3, 1)} mm³`
      : `${props.tierPreference} · ${props.viewMode}`;

    const sourceIR = {
      kind: "cad_solid_scene3d",
      name: props.name,
      viewMode: props.viewMode,
      projection: props.projection,
      camera: { yawDeg, pitchDeg, distance, target, fovDeg: 45, projection: props.projection },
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
        camera: { yawDeg, pitchDeg, distance, target, fovDeg: 45, projection: props.projection },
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
