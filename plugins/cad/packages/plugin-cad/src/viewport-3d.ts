import { drawingEntities } from "./sheet-source.js";
import type {
  DomainViewportContribution,
  PluginViewportFrameDto,
  PluginViewportHitResult,
  ViewportCameraDto,
} from "@biubiu/plugin-sdk";
import type { CadSheetProps, CadMesh3D, CadSketchProps } from "./types.js";
import { tCad } from "./i18n.js";
import { sheetLayout, fmtNum, orbitBodyContains, solidPreset, escXml, renderEntityPrimitives, renderMeshOrbitToSvg, utf8ByteLength, type OrbitCamera } from "./svg-render.js";
import { resolveSketchGeometry } from "./sketch-geometry.js";
import { resolveNodeMesh } from "./wasm-bridge.js";

interface AttachedCadView {
  readonly instanceId: string;
  readonly viewId: string;
  bounds: { width: number; height: number };
  preset: ReturnType<typeof solidPreset>;
  mesh: CadMesh3D | null;
  showEdges: boolean;
  primitives: string;
}

const views = new Map<string, AttachedCadView>();

function viewKey(instanceId: string, viewId: string): string {
  return `${instanceId}\u0000${viewId}`;
}

export function resolveOrbitCamera(camera: ViewportCameraDto, mesh: CadMesh3D | null,
    preset: OrbitCamera = solidPreset({},mesh).camera): OrbitCamera {
  if (camera.mode === "3d" && camera.orbit) {
    // Host pan is always relative in Y-up coordinates, even on re-attach.
    const [x,y,z] = mesh?.centroid ?? [0,0,0];
    const [hx,hy,hz] = camera.orbit.target ?? [0,0,0];
    return {
      yawDeg: Number.isFinite(camera.orbit.yawDeg) ? camera.orbit.yawDeg : 35,
      pitchDeg: Math.max(-90, Math.min(90, Number.isFinite(camera.orbit.pitchDeg) ? camera.orbit.pitchDeg : 30)),
      distance: Number.isFinite(camera.orbit.distance) && camera.orbit.distance > 0 ? camera.orbit.distance : 0,
      ...("orthoScale" in camera.orbit && typeof camera.orbit.orthoScale === "number" &&
          Number.isFinite(camera.orbit.orthoScale) && camera.orbit.orthoScale > 0
        ? { orthoScale: camera.orbit.orthoScale } : {}),
      target: [x+hx,y-hz,z+hy],
      fovDeg: Number.isFinite(camera.orbit.fovDeg) ? camera.orbit.fovDeg! : 45,
      projection: camera.orbit.projection === "orthographic" ? "orthographic" : "perspective",
    };
  }
  return { ...preset, cx:camera.cx, cy:camera.cy, zoom:camera.zoom };
}

export const cadViewport3d: DomainViewportContribution = {
  attach(view) {
    const props = view.source?.props ?? {};
    const mesh = resolveNodeMesh(props) ?? null;
    const entities = view.source?.nodeType === "cad_sketch"
      ? resolveSketchGeometry(props as CadSketchProps).entities
      : drawingEntities(props) ?? [];
    let primitives = renderEntityPrimitives({
      entities, showCenterlines: props.showCenterlines !== false, showHiddenLines: props.showHiddenLines !== false,
    });
    if (props.sourceSheet !== undefined && primitives) {
      const frame = sheetLayout({ ...(props as CadSheetProps),entities });
      primitives = '<g transform="translate(' + fmtNum(frame.tx) + ' ' + fmtNum(frame.ty) + ') scale(' + frame.paperScale + ')">' + primitives + '</g>';
    }
    const preset = solidPreset(props,mesh);
    views.set(viewKey(view.instanceId, view.viewId), {
      instanceId: view.instanceId,
      viewId: view.viewId,
      bounds: { ...view.bounds },
      preset,
      mesh, primitives,
      showEdges: props.showEdges !== false,
    });
    const { cx, cy, zoom, mode, orbit } = view.camera;
    if ((mesh || view.source?.nodeType === "cad_solid_view") && (mode !== "3d" || !orbit)) {
      const { yawDeg, pitchDeg, distance, projection } = preset.camera;
      return { ok: true, camera: { cx, cy, zoom, mode: "3d", orbit: {
        yawDeg, pitchDeg: Math.max(-90, Math.min(90, pitchDeg)), distance: distance > 0 ? distance : 5,
        target: [0, 0, 0], fovDeg: 45, projection,
      } } };
    }
    return { ok: true };
  },
  hitTest(req): PluginViewportHitResult {
    const entry = views.get(viewKey(req.instanceId, req.viewId));
    if (!entry) return { hit: false };
    const inBounds =
      req.localPoint.x >= 0 &&
      req.localPoint.y >= 0 &&
      req.localPoint.x <= entry.bounds.width &&
      req.localPoint.y <= entry.bounds.height;
    if (inBounds && entry.mesh) {
      const width=Math.max(16,Math.min(2048,Math.round(entry.bounds.width)));
      const height=Math.max(16,Math.min(2048,Math.round(entry.bounds.height)));
      const camera=resolveOrbitCamera(req.camera, entry.mesh, entry.preset.camera);
      if (!orbitBodyContains({mesh:entry.mesh,width,height,camera,sectionPlane:entry.preset.sectionPlane},
          req.localPoint.x*width/entry.bounds.width,req.localPoint.y*height/entry.bounds.height)) return {hit:false};
    }
    return inBounds
      ? {
          hit: true,
          subObjectId: entry.mesh ? "cad_solid_body" : entry.primitives ? "cad_geometry" : "cad_viewport_empty",
          distancePx: 0,
          cursor: "grab",
        }
      : { hit: false };
  },
  present(req): PluginViewportFrameDto | null {
    if (!req.visible) return null;
    const entry = views.get(viewKey(req.instanceId, req.viewId));
    if (!entry) return null;
    entry.bounds = { ...req.bounds };
    const w = Math.max(16, Math.min(2048, Math.round(req.bounds.width)));
    const h = Math.max(16, Math.min(2048, Math.round(req.bounds.height)));

    let svgPayload: string;
    if (entry.mesh && entry.mesh.vertices.length >= 9 && entry.mesh.indices.length >= 3) {
      const orbit = resolveOrbitCamera(req.camera, entry.mesh, entry.preset.camera);
      svgPayload = renderMeshOrbitToSvg({
        mesh: entry.mesh,
        width: w,
        height: h,
        camera: orbit, sectionPlane:entry.preset.sectionPlane,
        showEdges: entry.showEdges,
      });
    } else if (entry.primitives) {
      const { cx, cy, zoom } = req.camera;
      const x = w / 2 - (w / 2 + cx) * zoom;
      const y = h / 2 - (h / 2 + cy) * zoom;
      svgPayload = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"><g transform="translate(${x} ${y}) scale(${zoom})">${entry.primitives}</g></svg>`;
    } else {
      svgPayload = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"><rect x="0" y="0" width="${w}" height="${h}" fill="#F8FAFC" stroke="#94A3B8" stroke-width="1"/><text x="${Math.round(w * 0.5)}" y="${Math.round(h * 0.5)}" fill="#475569" font-family="sans-serif" font-size="12" text-anchor="middle">${escXml(tCad("element.cad_solid_view"))}</text></svg>`;
    }

    return {
      instanceId: req.instanceId,
      viewId: req.viewId,
      generation: req.generation,
      sourceRevision: req.sourceRevision,
      viewEpoch: req.viewEpoch,
      frameSeq: req.frameSeq,
      bounds: { width: w, height: h },
      colorSpace: "srgb",
      format: "display-list-svg",
      byteLength: utf8ByteLength(svgPayload),
      svgPayload,
    };
  },
  detach(view) {
    views.delete(viewKey(view.instanceId, view.viewId));
  },
};
