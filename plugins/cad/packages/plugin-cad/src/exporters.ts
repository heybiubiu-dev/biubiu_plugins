import {binaryVolumeError} from "./stl-precision.js";
import { utf8Encode } from "./utf8.js";
import {exactJob,exactRecipe} from "./exact.js";
import { authoredRoots } from "./document-roots.js";
import { drawingEntities } from "./sheet-source.js";
import type { BiubiuHostApi, ExporterContribution } from "@biubiu/plugin-sdk";
import { tCad } from "./i18n.js";
import { getTier2AdapterIfVerified } from "./tier2-bridge.js";
import { resolveSketchGeometry } from "./sketch-geometry.js";
import { entityIsVisible, sheetDimensions, sheetOptions, type CadEntity2D, type CadMesh3D, type CadSketchProps, type CadSheetProps, type CadStandard } from "./types.js";
import { compose, IDENTITY, transformEntity, type Matrix } from "./transform-2d.js";
import {
  canExportDwgPackedViaWasm,
  poseToRustPartPose,
  resolveAssembly,resolveNodeMesh, projectViewsViaWasm, type RustPartPose, type RustSolidMesh,
  cadMeshToRustMesh,
  entitiesToRustDrawing,
  export3mfViaWasm,
  exportDwgPackedViaWasm,
  exportDwgViaWasm,
  exportStlViaWasm,
  invokeCadWasmJson,
} from "./wasm-bridge.js";

interface CollectedNode {
  id: string;
  type: string;
  nodeType?: string;
  sourceCode?: string;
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
  for (const roots of authoredRoots(doc)) walk(roots);
  return out;
}

function compactedTier2Metrics(props: Readonly<Record<string, unknown>> | undefined): (Record<string, unknown> & { tier: "tier2-occt"; exactRecipe?: string }) | undefined {
  if (!props || props.mesh !== undefined || props.solid !== undefined) return undefined;
  if (!Array.isArray(props.features) || props.features.length === 0) return undefined;
  const m = props.metrics as Record<string, unknown> | undefined;
  if (!m || typeof m !== "object" || m.tier !== "tier2-occt") return undefined;
  return m as Record<string, unknown> & { tier: "tier2-occt"; exactRecipe?: string };
}

async function replayCompactedTier2(
  props: Readonly<Record<string, unknown>>,
  host: BiubiuHostApi | undefined,
  op: "build" | "export",
) {
  const recipe = exactRecipe(props.features, props.variables);
  const metrics = compactedTier2Metrics(props);
  if (typeof metrics?.exactRecipe === "string" && JSON.stringify(recipe) !== metrics.exactRecipe) {
    throw Error("BREP_STALE_PREVIEW");
  }
  const exact = await exactJob(host, () => ({ op, recipe }));
  if (!exact) {
    throw new Error(tCad("tier2.absent", { feature: "tier2-occt" }));
  }
  return exact;
}

async function resolveExportMesh(props: Readonly<Record<string, unknown>> | undefined, host: BiubiuHostApi | undefined): Promise<CadMesh3D | undefined> {
  if (!props) return undefined;
  const resolved = resolveNodeMesh(props);
  if (resolved) return resolved;
  if (compactedTier2Metrics(props)) {
    return (await replayCompactedTier2(props, host, "build")).solid;
  }
  return undefined;
}

async function extractEntities(nodes: readonly CollectedNode[], host?: BiubiuHostApi): Promise<CadEntity2D[]> {
  const entities: CadEntity2D[] = [];
  for (const n of nodes) {
    if (n.type === "plugin_node" && isCadOwnedNode(n)) {
      const ent = n.nodeType === "cad_sketch" && n.props
        ? resolveSketchGeometry(n.props as CadSketchProps).entities
        : n.nodeType === "cad_sheet" && n.props ? drawingEntities(n.props,n.sourceCode) : n.props?.entities;
      const isTile = n.props?.tileId !== undefined || n.props?.compactPaths === true;
      if (!isTile && n.props && (n.nodeType === "cad_sheet" || n.props.features !== undefined || n.props.mesh !== undefined || n.props.solid !== undefined)) {
        const solid = await resolveExportMesh(n.props, host);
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
async function physicalPartsAsync(
  nodes: readonly CollectedNode[],
  mode: "placed" | "definitions" | "bom" = "placed",
  host?: BiubiuHostApi,
  opts?: { readonly skipCompactedReplay?: boolean },
): Promise<Array<{ node: CollectedNode; mesh: CadMesh3D | undefined; quantity: number; placements?: RustPartPose[] | any[]; compacted?: boolean }>> {
  const includeIslands = mode === "bom";
  const skipReplay = opts?.skipCompactedReplay === true;
  const seen = new Set<string>();
  const sheetGeomKeys = new Set<string>();
  const sheetRecipeKeys = new Set<string>();
  const out: Array<{ node: CollectedNode; mesh: CadMesh3D | undefined; quantity: number; placements?: any[]; compacted?: boolean }> = [];
  for (const n of nodes) {
    if (!isCadOwnedNode(n) || n.nodeType !== "cad_sheet") continue;
    const compacted = compactedTier2Metrics(n.props);
    if (compacted) {
      if (skipReplay) {
        if (typeof compacted.exactRecipe === "string") sheetRecipeKeys.add(compacted.exactRecipe);
        continue;
      }
      const mesh = await resolveExportMesh(n.props, host);
      if (mesh) {
        sheetGeomKeys.add(JSON.stringify([mesh.vertices, mesh.indices]));
        if (mesh.exactRecipe) sheetRecipeKeys.add(mesh.exactRecipe);
      }
      continue;
    }
    const mesh = n.props && resolveNodeMesh(n.props);
    if (mesh) {
      sheetGeomKeys.add(JSON.stringify([mesh.vertices, mesh.indices]));
      if (mesh.exactRecipe) sheetRecipeKeys.add(mesh.exactRecipe);
    }
  }
  for (const n of nodes) {
    if (!isCadOwnedNode(n) || (!includeIslands && n.type === "vector_island")) continue;
    if (n.props?.assembly !== undefined && n.nodeType === "cad_solid_view") {
      const { instances, bom } = resolveAssembly(n.props);
      if (mode !== "placed") {
        for (const { ref, mesh, quantity, placements } of bom) out.push({ node: { ...n, id: n.id + "/" + ref }, mesh, quantity, placements });
      } else {
        for (const { path, mesh } of instances) out.push({ node: { ...n, id: n.id + "/" + path }, mesh, quantity: 1 });
      }
      continue;
    }
    const compacted = compactedTier2Metrics(n.props);
    const mesh = skipReplay
      ? (n.props && resolveNodeMesh(n.props))
      : await resolveExportMesh(n.props, host);
    if (!mesh && !(skipReplay && compacted) && !includeIslands) continue;
    if (!mesh && !(skipReplay && compacted) && n.type === "plugin_node" && n.props?.features !== undefined &&
        n.props.sourceSheet === undefined && (!Array.isArray(n.props.entities) || !n.props.entities.length)) continue;
    const id = n.props?.partId;
    const partId = typeof id === "string" && id ? id : undefined;
    const geomKey = mesh ? JSON.stringify([mesh.vertices, mesh.indices]) : undefined;
    const recipeKey = mesh?.exactRecipe ?? (compacted && typeof compacted.exactRecipe === "string" ? compacted.exactRecipe : undefined);
    // An unlabelled standalone preview (e.g. cad_solid_view without partId) showing the exact
    // same geometry as an existing cad_sheet must not double-export into STL/3MF/BOM.
    if (!partId && n.nodeType !== "cad_sheet" && ((geomKey && sheetGeomKeys.has(geomKey)) || (recipeKey && sheetRecipeKeys.has(recipeKey)))) continue;
    const key = mesh && (partId || n.nodeType === "cad_sheet")
      ? JSON.stringify([partId, mesh.vertices, mesh.indices])
      : recipeKey && (partId || n.nodeType === "cad_sheet")
        ? JSON.stringify([partId, "recipe", recipeKey])
        : partId && "part:" + partId;
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push({ node: n, mesh, quantity: 1, compacted: Boolean(compacted && !mesh) });
  }
  return out;
}

async function exportPartsAsync(nodes: readonly CollectedNode[], format: string, host?: BiubiuHostApi): Promise<RustSolidMesh[]> {
  const solids: CadMesh3D[] = [];
  for (const { mesh } of await physicalPartsAsync(nodes, "placed", host)) if (mesh) solids.push(mesh);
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
  async exportDocument({ document, host }) {
    const nodes = collectCadNodes(document);
    const entities = await extractEntities(nodes, host);
    const dwgBytes =
      entities.length >= 1_000 && canExportDwgPackedViaWasm(entities)
        ? exportDwgPackedViaWasm(entities, 2018, "mm")
        : exportDwgViaWasm(entitiesToRustDrawing(entities), 2018);
    return {
      mimeType: "application/acad",
      content: dwgBytes,
      suggestedFileName: `${docTitleSlug(document)}.dwg`,
    };
  },
};

function encodeDxfChunkBytes(text: string): Uint8Array {
  const TE = (globalThis as { TextEncoder?: new () => { encode(s: string): Uint8Array } }).TextEncoder;
  if (typeof TE === "function") return new TE().encode(text);
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x80) return utf8Encode(text);
    out[i] = code;
  }
  return out;
}

function serializeDxfStreamingBytes(entities: readonly CadEntity2D[]): Uint8Array {
  const layers = new Set<string>(["0"]);
  for (let i = 0; i < entities.length; i += 1) {
    const l = entities[i]!.layer;
    if (l) layers.add(l);
  }
  const byteChunks: Uint8Array[] = [];
  let totalBytes = 0;
  const pushText = (s: string) => {
    const b = encodeDxfChunkBytes(s);
    byteChunks.push(b);
    totalBytes += b.byteLength;
  };
  const header: string[] = [
    "0\nSECTION\n2\nHEADER\n9\n$ACADVER\n1\nAC1032\n9\n$INSUNITS\n70\n4\n9\n$HANDSEED\n5\n",
    (entities.length + layers.size + 64).toString(16).toUpperCase(),
    "\n0\nENDSEC\n0\nSECTION\n2\nTABLES\n0\nTABLE\n2\nLAYER\n70\n",
    String(layers.size),
    "\n",
  ];
  let handleSeq = 1;
  for (const name of layers) {
    header.push(
      `0\nLAYER\n5\n${(handleSeq++).toString(16).toUpperCase()}\n100\nAcDbSymbolTableRecord\n100\nAcDbLayerTableRecord\n2\n${name}\n70\n0\n62\n7\n6\nCONTINUOUS\n`,
    );
  }
  header.push("0\nENDTAB\n0\nENDSEC\n0\nSECTION\n2\nENTITIES\n");
  pushText(header.join(""));
  const entStartHandle = 0x100;
  const buf: string[] = [];
  for (let i = 0; i < entities.length; i += 1) {
    const e = entities[i]!;
    const h = (entStartHandle + i).toString(16).toUpperCase();
    const layer = e.layer || "0";
    if (e.kind === "line") {
      buf.push(`0\nLINE\n5\n${h}\n100\nAcDbEntity\n8\n${layer}\n100\nAcDbLine\n10\n${e.x1}\n20\n${e.y1}\n30\n0\n11\n${e.x2}\n21\n${e.y2}\n31\n0\n`);
    } else if (e.kind === "circle") {
      buf.push(`0\nCIRCLE\n5\n${h}\n100\nAcDbEntity\n8\n${layer}\n100\nAcDbCircle\n10\n${e.cx}\n20\n${e.cy}\n30\n0\n40\n${e.r}\n`);
    } else if (e.kind === "arc") {
      buf.push(`0\nARC\n5\n${h}\n100\nAcDbEntity\n8\n${layer}\n100\nAcDbCircle\n10\n${e.cx}\n20\n${e.cy}\n30\n0\n40\n${e.r}\n100\nAcDbArc\n50\n${e.startAngleDeg ?? 0}\n51\n${e.endAngleDeg ?? 90}\n`);
    } else if (e.kind === "polyline" && e.points?.length) {
      let p = `0\nLWPOLYLINE\n5\n${h}\n100\nAcDbEntity\n8\n${layer}\n100\nAcDbPolyline\n90\n${e.points.length}\n70\n${e.closed ? 1 : 0}\n`;
      for (const pt of e.points) {
        p += `10\n${pt.x}\n20\n${pt.y}\n` + (pt.bulge ? `42\n${pt.bulge}\n` : "");
      }
      buf.push(p);
    } else {
      throw new Error(tCad("diag.unsupported_entity", { entityType: e.kind, handle: e.id ?? h, layer, reason: "DXF" }));
    }
    if (buf.length >= 4096) {
      pushText(buf.join(""));
      buf.length = 0;
    }
  }
  if (buf.length) pushText(buf.join(""));
  pushText("0\nENDSEC\n0\nEOF\n");
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of byteChunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export const cadDxfExporter: ExporterContribution = {
  id: "cad-dxf",
  get label() { return tCad("exporter.cad-dxf"); },
  ext: "dxf",
  async exportDocument({ document, host }) {
    const nodes = collectCadNodes(document);
    const entities = await extractEntities(nodes, host);
    const isDenseTiled =
      entities.length >= 50_000 &&
      nodes.some((n) => n.props?.tileId !== undefined) &&
      entities.every((e) => e.kind === "line" || e.kind === "circle" || e.kind === "arc" || e.kind === "polyline");
    const dxf: string | Uint8Array = isDenseTiled
      ? serializeDxfStreamingBytes(entities)
      : invokeCadWasmJson<{ ok: true; dxf: string }>("io.export_dxf", entitiesToRustDrawing(entities)).dxf;
    return {
      mimeType: "application/dxf",
      content: dxf,
      suggestedFileName: `${docTitleSlug(document)}.dxf`,
    };
  },
};

export const cadStlExporter: ExporterContribution = {
  id: "cad-stl",
  get label() { return tCad("exporter.cad-stl"); },
  ext: "stl",
  async exportDocument({ document, host }) {
    const nodes=collectCadNodes(document);
    const parts = await exportPartsAsync(nodes, "STL", host);
    const stlBytes = exportStlViaWasm({ parts, name: docTitleSlug(document) }, false);
    if(nodes.some(n=>isCadOwnedNode(n)&&n.props?.assembly!==undefined) && !(binaryVolumeError(parts,stlBytes)<0.001)){
      throw Error("STL_PRECISION: "+tCad("exporter.stl_precision"));
    }
    return {
      mimeType: "model/stl",
      content: stlBytes,
      suggestedFileName: `${docTitleSlug(document)}.stl`,
    };
  },
};

export const cadAsciiStlExporter: ExporterContribution = {
  id: "cad-stl-ascii",
  get label() { return tCad("exporter.cad-stl-ascii"); },
  ext: "stl",
  async exportDocument({ document, host }) {
    const parts = await exportPartsAsync(collectCadNodes(document),"STL", host);
    const name=docTitleSlug(document);
    return {mimeType:"model/stl",content:exportStlViaWasm({parts,name},true),suggestedFileName:name+"-ascii.stl"};
  },
};

export const cad3mfExporter: ExporterContribution = {
  id: "cad-3mf",
  get label() { return tCad("exporter.cad-3mf"); },
  ext: "3mf",
  async exportDocument({ document, host }) {
    const parts:RustSolidMesh[]=[];
    const placements:RustPartPose[][]=[];
    for(const part of await physicalPartsAsync(collectCadNodes(document),"definitions", host)){
      if(!part.mesh)continue;
      parts.push(cadMeshToRustMesh(part.mesh));
      placements.push((part.placements??[{at:[0,0,0],rz:0}]).map(poseToRustPartPose));
    }
    if(!parts.length)throw Error(tCad("exporter.no_solid",{format:"3MF"}));
    const mfBytes = export3mfViaWasm({ parts, placements, name: docTitleSlug(document) });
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
  async exportDocument({ document,host }) {
    const parts = await physicalPartsAsync(collectCadNodes(document), "placed", host, { skipCompactedReplay: true });
    if (parts.length > 1) throw new Error(tCad("exporter.multiple_solids_unsupported"));
    const [part] = parts;
    if (!part) {
      throw new Error(tCad("exporter.no_solid", { format: "STEP" }));
    }
    if (part.compacted && part.node.props) {
      const exact = await replayCompactedTier2(part.node.props, host, "export");
      return { mimeType: "application/step", content: exact.step, suggestedFileName: docTitleSlug(document) + ".step" };
    }
    const solid = part.mesh;
    if (!solid) {
      throw new Error(tCad("exporter.no_solid", { format: "STEP" }));
    }
    if(solid.tier==="tier2-occt"){
      const props=part.node.props;
      const exact=await exactJob(host,()=>({op:"export",recipe:exactRecipe(props?.features,props?.variables)}));
      if(exact){
        if(JSON.stringify(solid.vertices)!==JSON.stringify(exact.solid.vertices) ||
           JSON.stringify(solid.indices)!==JSON.stringify(exact.solid.indices)) throw Error("BREP_STALE_PREVIEW");
        return {mimeType:"application/step",content:exact.step,suggestedFileName:docTitleSlug(document)+".step"};
      }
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
    for (const {node:n, mesh:resolved,quantity} of await physicalPartsAsync(nodes,"bom", undefined, { skipCompactedReplay: true })) {
      const compacted = compactedTier2Metrics(n.props);
      const mesh = resolved ?? (n.props?.features === undefined || compacted ? n.props?.metrics as CadMesh3D | undefined : undefined);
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
          quantity,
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
  cadAsciiStlExporter,
  cad3mfExporter,
  cadStepExporter,
  cadBomCsvExporter,
];
