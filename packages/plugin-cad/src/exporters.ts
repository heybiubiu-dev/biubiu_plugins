import type { ExporterContribution } from "@biubiu/plugin-sdk";
import { tCad } from "./i18n.js";
import { getTier2AdapterIfVerified } from "./tier2-bridge.js";
import { resolveSketchGeometry } from "./compilers.js";
import { entityIsVisible, sheetDimensions, sheetOptions, type CadEntity2D, type CadMesh3D, type CadSketchProps, type CadSheetProps, type CadStandard } from "./types.js";
import { compose, IDENTITY, transformEntity, type Matrix } from "./transform-2d.js";
import {
  resolveNodeMesh, projectViewsViaWasm, type RustSolidMesh,
  cadMeshToRustMesh,
  entitiesToRustDrawing,
  export3mfViaWasm,
  exportDwgViaWasm,
  exportStlViaWasm,
  invokeCadWasmJson,
} from "./wasm-bridge.js";

interface CollectedNode {
  id: string;
  type: string;
  nodeType?: string;
  pluginId?: string;
  engine?: string;
  name?: string;
  x?: number;
  y?: number;
  rotation?: number;
  flipX?: boolean;
  flipY?: boolean;
  documentFlip?: boolean;
  documentRotation?: boolean;
  world: Matrix;
  width?: number;
  height?: number;
  props?: Record<string, unknown>;
}

function isCadOwnedNode(n: CollectedNode): boolean {
  if (n.pluginId !== undefined && n.pluginId !== "heybiubiu.cad") return false;
  if (n.type === "plugin_node") {
    return n.pluginId === "heybiubiu.cad" || (typeof n.nodeType === "string" && n.nodeType.startsWith("cad_"));
  }
  return n.type === "vector_island" && (
    (typeof n.engine === "string" && n.engine.startsWith("heybiubiu.cad:")) ||
    (n.pluginId === "heybiubiu.cad" && n.engine === undefined)
  );
}

// Compose the canvas-skia pivot transform with translation from local
// geometry to the node's unrotated origin in its parent's coordinate space.
function localMatrix(n: CollectedNode): Matrix {
  const x = n.x ?? 0, y = n.y ?? 0;
  const owned = isCadOwnedNode(n);
  const options = owned && n.nodeType === "cad_sheet" ? sheetOptions(n.props ?? {}) : undefined;
  if (options === null) throw new Error("Invalid sheetSize, orientation or views");
  const [w,h] = options ? sheetDimensions(options.sheetSize, options.orientation)
    : owned && n.nodeType === "cad_sketch" ? [200,140] as const : [0,0] as const;
  const corner = n.documentFlip || ((n.documentRotation || n.type === "frame" || n.type === "rectangle") && !n.flipX && !n.flipY);
  const px = x + (corner ? 0 : (n.width ?? w) / 2);
  const py = y + (corner ? 0 : (n.height ?? h) / 2);
  const sx = n.flipX ? -1 : 1, sy = n.flipY ? -1 : 1;
  const angle = -(n.rotation || 0) * Math.PI / 180;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const a = sx*cos, b = (n.documentFlip ? sx : sy)*sin;
  const c = -(n.documentFlip ? sy : sx)*sin, d = sy*cos;
  const e = px-a*px-c*py, f = py-b*px-d*py;
  return compose([a,b,c,d,e,f], [1,0,0,1,x,y]);
}

function collectCadNodes(doc: unknown): CollectedNode[] {
  const out: CollectedNode[] = [];
  const seen = new Set<object>();
  const walk = (list: unknown[], parent: Matrix = IDENTITY) => {
    for (const item of list) {
      if (!item || typeof item !== "object" || seen.has(item)) continue;
      seen.add(item);
      const n = item as CollectedNode & { children?: unknown[] };
      const world = compose(parent, localMatrix(n));
      out.push({ ...n, world });
      if (Array.isArray(n.children)) walk(n.children, world);
    }
  };
  const root = doc && typeof doc === "object" ? (doc as { pages?: unknown[]; children?: unknown[] }) : {};
  if (Array.isArray(root.pages)) {
    for (const page of root.pages) {
      if (page && typeof page === "object" && Array.isArray((page as { children?: unknown[] }).children)) {
        walk((page as { children: unknown[] }).children);
      }
    }
  }
  if (Array.isArray(root.children)) walk(root.children);
  return out;
}

function extractEntities(nodes: readonly CollectedNode[]): CadEntity2D[] {
  const entities: CadEntity2D[] = [];
  for (const n of nodes) {
    if (n.type === "plugin_node" && isCadOwnedNode(n)) {
      const ent = n.nodeType === "cad_sketch" && n.props
        ? resolveSketchGeometry(n.props as CadSketchProps).entities
        : n.props?.entities;
      if (n.props && (n.nodeType === "cad_sheet" || n.props.features !== undefined || n.props.mesh !== undefined || n.props.solid !== undefined)) {
        const solid = resolveNodeMesh(n.props);
        if (solid && n.nodeType === "cad_sheet") {
          const projected: CadEntity2D[] = [];
          projectViewsViaWasm({
            solid, ...sheetOptions(n.props)!, collectEntities: projected,
            features: n.props.features as CadSheetProps["features"],
            viewFeatureBodies: n.props.viewFeatureBodies as CadSheetProps["viewFeatureBodies"],
            variables: n.props.variables as CadSheetProps["variables"],
            standard: (n.props.standard ?? "ISO") as CadStandard,
            scaleRatio: Number(n.props.scaleRatio ?? 1),
            showHiddenLines: n.props.showHiddenLines !== false,
            showCenterlines: (n.props.showCenterlines ?? n.props.showCenterLines) !== false,
          });
          for (const e of projected) entities.push(transformEntity(n.world, e));
        }
      }
      if (Array.isArray(ent)) {
        const options = { showHiddenLines: n.props?.showHiddenLines !== false,
          showCenterlines: (n.props?.showCenterlines ?? n.props?.showCenterLines) !== false };
        for (const e of ent) {
          if (n.nodeType !== "cad_sheet" || entityIsVisible(e,options)) entities.push(transformEntity(n.world, e as CadEntity2D));
        }
      }
    }
  }
  if (!entities.length) throw new Error(tCad("exporter.no_2d_geometry"));
  return entities;
}

// Repeated sheets describe one part only while their replayed solids agree.
// Use the exact geometry key so even a hash collision cannot drop an edited copy.
function* physicalParts(nodes: readonly CollectedNode[], includeIslands = false) {
  const seen = new Set<string>();
  const sheetGeomKeys = new Set<string>();
  for (const n of nodes) {
    if (!isCadOwnedNode(n) || n.nodeType !== "cad_sheet") continue;
    const mesh = n.props && resolveNodeMesh(n.props);
    if (mesh) sheetGeomKeys.add(JSON.stringify([mesh.vertices, mesh.indices]));
  }
  for (const n of nodes) {
    if (!isCadOwnedNode(n) || (!includeIslands && n.type === "vector_island")) continue;
    const mesh = n.props && resolveNodeMesh(n.props);
    if (!mesh && !includeIslands) continue;
    if (!mesh && n.type === "plugin_node" && n.props?.features !== undefined &&
        (!Array.isArray(n.props.entities) || !n.props.entities.length)) continue;
    const id = n.props?.partId;
    const partId = typeof id === "string" && id ? id : undefined;
    const geomKey = mesh ? JSON.stringify([mesh.vertices, mesh.indices]) : undefined;
    // An unlabelled standalone preview (e.g. cad_solid_view without partId) showing the exact
    // same geometry as an existing cad_sheet must not double-export into STL/3MF/BOM.
    if (geomKey && !partId && n.nodeType !== "cad_sheet" && sheetGeomKeys.has(geomKey)) continue;
    const key = mesh && (partId || n.nodeType === "cad_sheet")
      ? JSON.stringify([partId, mesh.vertices, mesh.indices])
      : partId && "part:" + partId;
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    yield { node:n, mesh };
  }
}

function extractAllSolids(nodes: readonly CollectedNode[]): CadMesh3D[] {
  const solids: CadMesh3D[] = [];
  for (const { mesh } of physicalParts(nodes)) if (mesh) solids.push(mesh);
  return solids;
}

function exportParts(nodes: readonly CollectedNode[], format: string): RustSolidMesh[] {
  const solids = extractAllSolids(nodes);
  if (!solids.length) throw new Error(tCad("exporter.no_solid", { format }));
  return solids.map(cadMeshToRustMesh);
}

function csvCell(val: unknown): string {
  const s = String(val ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

function docTitleSlug(doc: unknown): string {
  const raw = (doc as { meta?: { title?: string } } | null)?.meta?.title ?? "drawing";
  return raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "drawing";
}

export const cadDwgExporter: ExporterContribution = {
  id: "cad-dwg",
  get label() { return tCad("exporter.cad-dwg"); },
  ext: "dwg",
  async exportDocument({ document }) {
    const nodes = collectCadNodes(document);
    const entities = extractEntities(nodes);
    const dwgBytes = exportDwgViaWasm(entitiesToRustDrawing(entities), 2018);
    return {
      mimeType: "application/acad",
      content: dwgBytes,
      suggestedFileName: `${docTitleSlug(document)}.dwg`,
    };
  },
};

export const cadDxfExporter: ExporterContribution = {
  id: "cad-dxf",
  get label() { return tCad("exporter.cad-dxf"); },
  ext: "dxf",
  async exportDocument({ document }) {
    const nodes = collectCadNodes(document);
    const entities = extractEntities(nodes);
    const out = invokeCadWasmJson<{ ok: true; dxf: string }>("io.export_dxf", entitiesToRustDrawing(entities));
    return {
      mimeType: "application/dxf",
      content: out.dxf,
      suggestedFileName: `${docTitleSlug(document)}.dxf`,
    };
  },
};

export const cadStlExporter: ExporterContribution = {
  id: "cad-stl",
  get label() { return tCad("exporter.cad-stl"); },
  ext: "stl",
  async exportDocument({ document }) {
    const parts = exportParts(collectCadNodes(document), "STL");
    const stlBytes = exportStlViaWasm({ parts, name: docTitleSlug(document) }, false);
    return {
      mimeType: "model/stl",
      content: stlBytes,
      suggestedFileName: `${docTitleSlug(document)}.stl`,
    };
  },
};

export const cad3mfExporter: ExporterContribution = {
  id: "cad-3mf",
  get label() { return tCad("exporter.cad-3mf"); },
  ext: "3mf",
  async exportDocument({ document }) {
    const parts = exportParts(collectCadNodes(document), "3MF");
    const mfBytes = export3mfViaWasm({ parts, name: docTitleSlug(document) });
    return {
      mimeType: "model/3mf",
      content: mfBytes,
      suggestedFileName: `${docTitleSlug(document)}.3mf`,
    };
  },
};

export const cadStepExporter: ExporterContribution = {
  id: "cad-step",
  get label() { return tCad("exporter.cad-step"); },
  ext: "step",
  async exportDocument({ document }) {
    const solids = extractAllSolids(collectCadNodes(document));
    if (solids.length > 1) throw new Error(tCad("exporter.multiple_solids_unsupported"));
    const [solid] = solids;
    if (!solid) {
      throw new Error(tCad("exporter.no_solid", { format: "STEP" }));
    }
    const tier2 = getTier2AdapterIfVerified("export_step");
    if (!tier2.ok) {
      throw new Error(tCad("tier2.step_export_unavailable"));
    }
    const stepText = await tier2.adapter.exportStep(solid, { schema: "AP214", name: docTitleSlug(document) });
    return {
      mimeType: "application/step",
      content: stepText,
      suggestedFileName: `${docTitleSlug(document)}.step`,
    };
  },
};

export const cadBomCsvExporter: ExporterContribution = {
  id: "cad-bom-csv",
  get label() { return tCad("exporter.cad-bom-csv"); },
  ext: "csv",
  async exportDocument({ document }) {
    const nodes = collectCadNodes(document);
    const header = [
      tCad("bom.col_item"),
      tCad("bom.col_id"),
      tCad("bom.col_type"),
      tCad("bom.col_layer"),
      tCad("bom.col_material"),
      tCad("bom.col_qty"),
      tCad("bom.col_dimensions"),
      tCad("bom.col_volume"),
      tCad("bom.col_notes"),
    ].map(csvCell).join(",");

    const rows: string[] = [header];
    let itemIdx = 1;
    for (const {node:n, mesh:resolved} of physicalParts(nodes,true)) {
      const mesh = resolved ?? (n.props?.features === undefined ? n.props?.metrics as CadMesh3D | undefined : undefined);
      const dims = mesh
        ? `${(mesh.bbox.max[0] - mesh.bbox.min[0]).toFixed(1)}×${(mesh.bbox.max[1] - mesh.bbox.min[1]).toFixed(1)}×${(mesh.bbox.max[2] - mesh.bbox.min[2]).toFixed(1)}`
        : `${Number(n.width ?? 0).toFixed(1)}×${Number(n.height ?? 0).toFixed(1)}`;
      const vol = mesh ? mesh.volumeMm3.toFixed(2) : "";
      const notes = Array.isArray(n.props?.diagnostics) && n.props.diagnostics.length > 0
        ? `${n.props.diagnostics.length} diag`
        : "";
      rows.push(
        [
          itemIdx++,
          n.id,
          n.nodeType ?? n.type,
          String(n.props?.layer ?? "0"),
          String(n.props?.material ?? ""),
          1,
          dims,
          vol,
          notes,
        ].map(csvCell).join(","),
      );
    }

    return {
      mimeType: "text/csv;charset=utf-8",
      content: `${rows.join("\n")}\n`,
      suggestedFileName: `${docTitleSlug(document)}-bom.csv`,
    };
  },
};

export const CAD_EXPORTERS: ReadonlyArray<ExporterContribution> = [
  cadDwgExporter,
  cadDxfExporter,
  cadStlExporter,
  cad3mfExporter,
  cadStepExporter,
  cadBomCsvExporter,
];
