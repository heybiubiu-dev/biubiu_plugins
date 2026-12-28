import type { ExporterContribution } from "@biubiu/plugin-sdk";
import { tCad } from "./i18n.js";
import { getTier2AdapterIfVerified } from "./tier2-bridge.js";
import type { CadEntity2D, CadMesh3D } from "./types.js";
import {
  buildSolidViaWasm,
  cadMeshToRustMesh,
  entitiesToRustDrawing,
  export3mfViaWasm,
  exportDwgViaWasm,
  exportStlViaWasm,
  hasCadWasm,
  invokeCadWasmJson,
} from "./wasm-bridge.js";

interface CollectedNode {
  id: string;
  type: string;
  nodeType?: string;
  pluginId?: string;
  name?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  props?: Record<string, unknown>;
}

function collectCadNodes(doc: unknown): CollectedNode[] {
  const out: CollectedNode[] = [];
  const seen = new Set<object>();
  const walk = (list: unknown[]) => {
    for (const item of list) {
      if (!item || typeof item !== "object" || seen.has(item)) continue;
      seen.add(item);
      const n = item as CollectedNode & { children?: unknown[] };
      out.push(n);
      if (Array.isArray(n.children)) walk(n.children);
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
    if (n.type === "plugin_node" && (!n.pluginId || n.pluginId === "heybiubiu.cad")) {
      const ent = n.props?.entities;
      if (Array.isArray(ent)) {
        for (const e of ent) entities.push(e as CadEntity2D);
      }
    }
  }
  return entities;
}

function extractFirstSolid(nodes: readonly CollectedNode[]): CadMesh3D | null {
  for (const n of nodes) {
    if (n.type !== "plugin_node") continue;
    const mesh = (n.props?.mesh ?? n.props?.solid) as CadMesh3D | undefined;
    if (mesh && Array.isArray(mesh.vertices) && Array.isArray(mesh.indices) && mesh.indices.length >= 3) {
      return mesh;
    }
    if (hasCadWasm() && Array.isArray(n.props?.features) && n.props.features.length > 0) {
      return buildSolidViaWasm({
        features: n.props.features as Array<Record<string, unknown>>,
        variables: n.props.variables as Record<string, number> | undefined,
      });
    }
  }
  return null;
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
  label: "AutoCAD DWG (.dwg)",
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
  label: "AutoCAD DXF (.dxf)",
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
  label: "Binary STL (.stl)",
  ext: "stl",
  async exportDocument({ document }) {
    const solid = extractFirstSolid(collectCadNodes(document));
    if (!solid) {
      throw new Error("No 3D CAD solid found to export as STL");
    }
    const stlBytes = exportStlViaWasm({ mesh: cadMeshToRustMesh(solid), name: docTitleSlug(document) }, false);
    return {
      mimeType: "model/stl",
      content: stlBytes,
      suggestedFileName: `${docTitleSlug(document)}.stl`,
    };
  },
};

export const cad3mfExporter: ExporterContribution = {
  id: "cad-3mf",
  label: "3MF Mesh (.3mf)",
  ext: "3mf",
  async exportDocument({ document }) {
    const solid = extractFirstSolid(collectCadNodes(document));
    if (!solid) {
      throw new Error("No 3D CAD solid found to export as 3MF");
    }
    const mfBytes = export3mfViaWasm({ mesh: cadMeshToRustMesh(solid), name: docTitleSlug(document) });
    return {
      mimeType: "model/3mf",
      content: mfBytes,
      suggestedFileName: `${docTitleSlug(document)}.3mf`,
    };
  },
};

export const cadStepExporter: ExporterContribution = {
  id: "cad-step",
  label: "STEP AP214/AP242 (.step)",
  ext: "step",
  async exportDocument({ document }) {
    const tier2 = getTier2AdapterIfVerified("export_step");
    if (!tier2.ok) {
      throw new Error(tCad("tier2.step_export_unavailable"));
    }
    const solid = extractFirstSolid(collectCadNodes(document));
    if (!solid) {
      throw new Error("No 3D CAD solid found to export as STEP");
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
  label: "BOM & Layer Schedule (.csv)",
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
    for (const n of nodes) {
      if (n.type !== "plugin_node" && n.type !== "vector_island") continue;
      if (n.pluginId && n.pluginId !== "heybiubiu.cad") continue;
      const mesh = (n.props?.mesh ?? n.props?.solid) as CadMesh3D | undefined;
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
