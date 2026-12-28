import type { PluginJsxProjection } from "@biubiu/plugin-sdk";

/**
 * Compact semantic readback projection for `get_jsx` (`foldToJsx`).
 * Hides expanded fallback primitives, raw SVG display lists, and triangulated meshes
 * so Turn 2+ AI edits target parametric props or DSL source cleanly.
 */
export function foldCadNodeToJsx(ctx: {
  readonly id: string;
  readonly nodeType: string;
  readonly props: Record<string, unknown>;
  readonly sourceCode?: string;
  readonly bounds?: { readonly width: number; readonly height: number };
}): PluginJsxProjection {
  const { nodeType, props, sourceCode, bounds } = ctx;
  const sourceLines = typeof sourceCode === "string" && sourceCode.length > 0
    ? sourceCode.split(/\r?\n/).length
    : 0;

  if (nodeType === "cad_sheet") {
    return {
      tag: "CadSheet",
      summaryProps: {
        title: String(props.title ?? ""),
        sheetSize: String(props.sheetSize ?? "A3"),
        standard: String(props.standard ?? "ISO"),
        scaleRatio: Number(props.scaleRatio ?? 1),
        units: String(props.units ?? "mm"),
        entityCount: Array.isArray(props.entities) ? props.entities.length : 0,
        viewCount: Array.isArray(props.views) ? props.views.length : 0,
        diagnosticCount: Array.isArray(props.diagnostics) ? props.diagnostics.length : 0,
        ...(sourceLines > 0 ? { sourceLines } : {}),
        ...(bounds ? { w: Math.round(bounds.width), h: Math.round(bounds.height) } : {}),
      },
    };
  }

  if (nodeType === "cad_sketch") {
    return {
      tag: "CadSketch",
      summaryProps: {
        name: String(props.name ?? "Sketch"),
        units: String(props.units ?? "mm"),
        dofStatus: String(props.dofStatus ?? "under_constrained"),
        remainingDof: typeof props.remainingDof === "number" ? props.remainingDof : undefined,
        pointCount: Array.isArray(props.points) ? props.points.length : 0,
        entityCount: Array.isArray(props.entities) ? props.entities.length : 0,
        constraintCount: Array.isArray(props.constraints) ? props.constraints.length : 0,
        offsetMm: Number(props.offsetMm ?? 0),
        ...(sourceLines > 0 ? { sourceLines } : {}),
      },
    };
  }

  if (nodeType === "cad_solid_view") {
    const mesh = props.mesh && typeof props.mesh === "object" ? (props.mesh as Record<string, unknown>) : null;
    const verts = Array.isArray(mesh?.vertices) ? Math.floor(mesh.vertices.length / 3) : 0;
    const tris = Array.isArray(mesh?.indices) ? Math.floor(mesh.indices.length / 3) : 0;
    return {
      tag: "CadSolidView",
      summaryProps: {
        name: String(props.name ?? "Solid"),
        units: String(props.units ?? "mm"),
        viewMode: String(props.viewMode ?? "iso"),
        projection: String(props.projection ?? "perspective"),
        featureCount: Array.isArray(props.features) ? props.features.length : 0,
        vertices: verts,
        triangles: tris,
        watertight: mesh?.isWatertight === true,
        tier: typeof mesh?.tier === "string" ? mesh.tier : String(props.tierPreference ?? "auto"),
        ...(typeof mesh?.volumeMm3 === "number" ? { volumeMm3: Math.round(mesh.volumeMm3 * 100) / 100 } : {}),
        ...(sourceLines > 0 ? { sourceLines } : {}),
      },
    };
  }

  return {
    tag: `Cad_${nodeType}`,
    summaryProps: { ...(bounds ? { w: Math.round(bounds.width), h: Math.round(bounds.height) } : {}) },
  };
}
