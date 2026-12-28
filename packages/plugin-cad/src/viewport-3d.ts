import type {
  DomainViewportContribution,
  PluginViewportFrameDto,
  PluginViewportHitResult,
  ViewportCameraDto,
} from "@biubiu/plugin-sdk";
import type { CadMesh3D } from "./types.js";
import { renderMeshOrbitToSvg, utf8ByteLength, type OrbitCamera } from "./svg-render.js";
import { buildSolidViaWasm, hasCadWasm } from "./wasm-bridge.js";

interface AttachedCadView {
  readonly instanceId: string;
  readonly viewId: string;
  bounds: { width: number; height: number };
  camera: ViewportCameraDto;
  mesh: CadMesh3D | null;
  showEdges: boolean;
}

const views = new Map<string, AttachedCadView>();

function viewKey(instanceId: string, viewId: string): string {
  return `${instanceId}\u0000${viewId}`;
}

export function resolveOrbitCamera(camera: ViewportCameraDto, mesh: CadMesh3D | null): OrbitCamera {
  const defaultTarget: readonly [number, number, number] = mesh?.centroid ?? [0, 0, 0];
  if (camera.mode === "3d" && camera.orbit) {
    return {
      yawDeg: Number.isFinite(camera.orbit.yawDeg) ? camera.orbit.yawDeg : 35,
      pitchDeg: Math.max(-89, Math.min(89, Number.isFinite(camera.orbit.pitchDeg) ? camera.orbit.pitchDeg : 30)),
      distance: Number.isFinite(camera.orbit.distance) && camera.orbit.distance > 0 ? camera.orbit.distance : 0,
      target: camera.orbit.target ?? defaultTarget,
      fovDeg: Number.isFinite(camera.orbit.fovDeg) ? camera.orbit.fovDeg! : 45,
      projection: camera.orbit.projection === "orthographic" ? "orthographic" : "perspective",
    };
  }
  return {
    yawDeg: Number.isFinite(camera.rotationDeg) ? camera.rotationDeg! : 35,
    pitchDeg: 30,
    distance: 0,
    target: defaultTarget,
    fovDeg: 45,
    projection: "perspective",
  };
}

export const cadViewport3d: DomainViewportContribution = {
  attach(view) {
    const props = view.source?.props ?? {};
    let mesh: CadMesh3D | null =
      props.mesh && typeof props.mesh === "object" && Array.isArray((props.mesh as CadMesh3D).vertices)
        ? (props.mesh as CadMesh3D)
        : null;
    if (!mesh && hasCadWasm() && Array.isArray(props.features) && props.features.length > 0) {
      try {
        mesh = buildSolidViaWasm({
          features: props.features as Array<Record<string, unknown>>,
          variables: props.variables as Record<string, number> | undefined,
        });
      } catch {
        mesh = null;
      }
    }
    views.set(viewKey(view.instanceId, view.viewId), {
      instanceId: view.instanceId,
      viewId: view.viewId,
      bounds: { ...view.bounds },
      camera: view.camera,
      mesh,
      showEdges: props.showEdges !== false,
    });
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
    return inBounds
      ? {
          hit: true,
          subObjectId: entry.mesh ? "cad_solid_body" : "cad_viewport_empty",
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
    entry.camera = req.camera;
    const w = Math.max(16, Math.min(2048, Math.round(req.bounds.width)));
    const h = Math.max(16, Math.min(2048, Math.round(req.bounds.height)));

    let svgPayload: string;
    if (entry.mesh && entry.mesh.vertices.length >= 9 && entry.mesh.indices.length >= 3) {
      const orbit = resolveOrbitCamera(req.camera, entry.mesh);
      svgPayload = renderMeshOrbitToSvg({
        mesh: entry.mesh,
        width: w,
        height: h,
        camera: orbit,
        showEdges: entry.showEdges,
      });
    } else {
      svgPayload = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"><rect x="0" y="0" width="${w}" height="${h}" fill="#F8FAFC" stroke="#94A3B8" stroke-width="1"/><text x="${Math.round(w * 0.5)}" y="${Math.round(h * 0.5)}" fill="#475569" font-family="sans-serif" font-size="12" text-anchor="middle">CAD 3D Viewport</text></svg>`;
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
