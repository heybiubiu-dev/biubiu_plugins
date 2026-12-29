import {
  BrepOperationError,
  BrepUnavailableError,
  createBrepDiagnostic,
  type BrepDiagnostic,
} from "./diagnostics.js";
import { verifyWasmIntegrity } from "./integrity.js";
import { computeTriangleMeshMetrics, toManifoldMesh } from "./mesh-utils.js";
import {
  TIER2_OCCT_PROVENANCE,
  type BrepAssemblyClash,
  type BrepAssemblyInterferenceInput,
  type BrepAssemblyInterferenceResult,
  type BrepBuildOptions,
  type BrepCurveType,
  type BrepEdgeCurve,
  type BrepEdgeSelector,
  type BrepEngineMeta,
  type BrepFaceSelector,
  type BrepFailureResult,
  type BrepHlrBatchResult,
  type BrepHlrProjectionResult,
  type BrepMeshFaceGroup,
  type BrepMeshOptions,
  type BrepMeshResult,
  type BrepResult,
  type BrepSketchLoop,
  type BrepSolidMetrics,
  type BrepSolidOp,
  type BrepSolidResult,
  type BrepStepExportResult,
  type BrepWasmLoader,
  type BrepWasmStatus,
  type HlrViewName,
  type StepSchema,
  type Vec2,
  type Vec3,
} from "./types.js";

const DEFAULT_MAX_INPUT_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_TRIANGLES = 2_000_000;
const DEFAULT_MESH_TOLERANCE = 0.1;
const DEFAULT_ANGULAR_TOLERANCE = 0.2;
const MAX_OCCT_LOG_LINES = 128;

type ReplicadModule = typeof import("replicad");
type OcctInstance = ReturnType<ReplicadModule["getOC"]>;
type ReplicadShape3D = import("replicad").Shape3D;

interface OcctImportMesh {
  name?: string;
  color?: [number, number, number];
  attributes: {
    position: { array: ArrayLike<number> };
    normal?: { array: ArrayLike<number> };
  };
  index?: { array: ArrayLike<number> };
}

interface OcctImportResult {
  success: boolean;
  meshes: OcctImportMesh[];
}

interface OcctImportInstance {
  ReadStepFile(buffer: Uint8Array, params: unknown): OcctImportResult;
  ReadIgesFile(buffer: Uint8Array, params: unknown): OcctImportResult;
  ReadBrepFile(buffer: Uint8Array, params: unknown): OcctImportResult;
}

interface LoadedReplicadRuntime {
  oc: OcctInstance;
  replicad: ReplicadModule;
  meta: BrepEngineMeta;
  diagnostics: BrepDiagnostic[];
}

interface LoadedOcctImportRuntime {
  occtImport: OcctImportInstance;
  meta: BrepEngineMeta;
  diagnostics: BrepDiagnostic[];
}

export interface CadBrepEngineOptions {
  loader: BrepWasmLoader;
  /** Optional override to inject pre-imported replicad module (useful for custom bundlers). */
  replicadModule?: ReplicadModule;
  /** Optional custom initializer for replicad-opencascadejs JS glue. */
  replicadInit?: (options: Record<string, unknown>) => Promise<OcctInstance>;
  /** Optional custom initializer for occt-import-js JS glue. */
  occtImportInit?: (options: Record<string, unknown>) => Promise<OcctImportInstance>;
}

function toUint8Array(input: Uint8Array | ArrayBuffer | string): Uint8Array {
  if (typeof input === "string") {
    return new TextEncoder().encode(input);
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  return input;
}

function assertPositiveFinite(value: number, label: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new BrepOperationError(
      createBrepDiagnostic("BREP_INVALID_PARAMS", "error", `${label} must be a positive finite number, got ${value}.`, {
        label,
        value,
      }),
    );
  }
}

function escapeXmlAttr(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function mapCurveType(rawType: unknown): BrepCurveType {
  const s = String(rawType);
  if (s.includes("Line")) return "line";
  if (s.includes("Circle")) return "circle";
  if (s.includes("Ellipse")) return "ellipse";
  if (s.includes("Hyperbola")) return "hyperbola";
  if (s.includes("Parabola")) return "parabola";
  if (s.includes("Bezier")) return "bezier";
  if (s.includes("BSpline")) return "bspline";
  if (s.includes("Offset")) return "offset";
  return "other";
}

function bulgeToViaPoint(p0: Vec2, p1: Vec2, bulge: number): Vec2 {
  const dx = p1[0] - p0[0];
  const dy = p1[1] - p0[1];
  const chord = Math.hypot(dx, dy);
  if (chord <= 1e-12 || Math.abs(bulge) <= 1e-12) {
    return [(p0[0] + p1[0]) * 0.5, (p0[1] + p1[1]) * 0.5];
  }
  const mx = (p0[0] + p1[0]) * 0.5;
  const my = (p0[1] + p1[1]) * 0.5;
  // Sagitta s = (chord / 2) * bulge; left normal of (dx, dy) is (-dy/chord, dx/chord).
  // For positive bulge (CCW arc in XY), arc midpoint bulges to the RIGHT normal (dy/chord, -dx/chord).
  const sagitta = (chord * 0.5) * bulge;
  const nx = dy / chord;
  const ny = -dx / chord;
  return [mx + nx * sagitta, my + ny * sagitta];
}

function buildReplicadDrawing(replicad: ReplicadModule, loop: BrepSketchLoop) {
  let pen = replicad.draw(loop.start);
  let cursor: Vec2 = [loop.start[0], loop.start[1]];

  for (const seg of loop.segments) {
    if (seg.kind === "line") {
      pen = pen.lineTo(seg.to);
      cursor = seg.to;
    } else if (seg.kind === "arc") {
      pen = pen.threePointsArcTo(seg.to, seg.via);
      cursor = seg.to;
    } else {
      const via = bulgeToViaPoint(cursor, seg.to, seg.bulge);
      if (Math.abs(seg.bulge) <= 1e-9) {
        pen = pen.lineTo(seg.to);
      } else {
        pen = pen.threePointsArcTo(seg.to, via);
      }
      cursor = seg.to;
    }
  }
  return pen.close();
}

function buildSketchOnPlane(
  replicad: ReplicadModule,
  loop: BrepSketchLoop,
  plane: "XY" | "XZ" | "YZ",
  offsetMm: number,
) {
  const drawing = buildReplicadDrawing(replicad, loop);
  return drawing.sketchOnPlane(plane, offsetMm);
}

function resolveEdgeFilter(replicad: ReplicadModule, selector: BrepEdgeSelector | undefined) {
  if (!selector || selector.kind === "all") {
    return undefined;
  }
  return (finder: InstanceType<ReplicadModule["EdgeFinder"]>) => {
    switch (selector.kind) {
      case "vertical":
        return finder.inDirection("Z");
      case "horizontal":
        return finder.either([(f) => f.inDirection("X"), (f) => f.inDirection("Y")]);
      case "parallelTo":
        return finder.inDirection(selector.axis);
      case "atZ":
        return finder.inPlane("XY", selector.zMm);
      case "inPlane":
        return finder.inPlane(selector.plane, selector.offsetMm ?? 0);
      case "indices": {
        const allow = new Set(selector.indices);
        let idx = 0;
        return finder.when(() => {
          const keep = allow.has(idx);
          idx += 1;
          return keep;
        });
      }
    }
  };
}

function resolveFaceFilter(replicad: ReplicadModule, selector: BrepFaceSelector | undefined) {
  if (!selector) {
    return undefined;
  }
  return (finder: InstanceType<ReplicadModule["FaceFinder"]>) => {
    switch (selector.kind) {
      case "inPlane":
        return finder.inPlane(selector.plane, selector.offsetMm ?? 0);
      case "atZ":
        return finder.inPlane("XY", selector.zMm);
      case "atX":
        return finder.inPlane("YZ", selector.xMm);
      case "atY":
        return finder.inPlane("XZ", selector.yMm);
      case "normal": {
        const [nx, ny, nz] = selector.direction;
        const nLen = Math.hypot(nx, ny, nz) || 1;
        const ux = nx / nLen;
        const uy = ny / nLen;
        const uz = nz / nLen;
        const tol = selector.tolerance ?? 1e-3;
        return finder.when(({ element }) => {
          const n = element.normalAt();
          const dot = n.x * ux + n.y * uy + n.z * uz;
          return dot >= 1 - tol;
        });
      }
      case "indices": {
        const allow = new Set(selector.indices);
        let idx = 0;
        return finder.when(() => {
          const keep = allow.has(idx);
          idx += 1;
          return keep;
        });
      }
    }
  };
}

function safeSolidShape(shape: unknown, label: string): ReplicadShape3D {
  const s = shape as Partial<ReplicadShape3D> | null | undefined;
  if (!s || typeof s.mesh !== "function" || typeof s.wrapped === "undefined") {
    throw new BrepOperationError(
      createBrepDiagnostic("BREP_INVALID_SOLID", "error", `${label} did not produce a valid 3D B-Rep solid.`, { label }),
    );
  }
  return s as ReplicadShape3D;
}

function evaluateSolidOp(replicad: ReplicadModule, op: BrepSolidOp): ReplicadShape3D {
  const operands: ReplicadShape3D[] = [];
  const child = (input: BrepSolidOp) => {
    const shape = evaluateSolidOp(replicad, input);
    operands.push(shape);
    return shape;
  };
  try {
    return evaluateNode(replicad, op, child);
  } finally {
    // Replicad transformations consume their receiver; wrapper.delete() is idempotent.
    for (const shape of operands) shape.delete();
  }
}

function validateRigidMatrix(matrix: readonly number[]): readonly [
  number, number, number, number,
  number, number, number, number,
  number, number, number, number,
] {
  if (!Array.isArray(matrix) || (matrix.length !== 12 && matrix.length !== 16)) {
    throw new BrepOperationError(
      createBrepDiagnostic("BREP_INVALID_PARAMS", "error", "Transform matrix must have 12 (3x4) or 16 (4x4) elements."),
    );
  }
  if (!matrix.every((n) => typeof n === "number" && Number.isFinite(n))) {
    throw new BrepOperationError(
      createBrepDiagnostic("BREP_INVALID_PARAMS", "error", "Transform matrix entries must be finite numbers."),
    );
  }
  if (matrix.length === 16) {
    if (
      Math.abs(matrix[12]!) > 1e-6 ||
      Math.abs(matrix[13]!) > 1e-6 ||
      Math.abs(matrix[14]!) > 1e-6 ||
      Math.abs(matrix[15]! - 1) > 1e-6
    ) {
      throw new BrepOperationError(
        createBrepDiagnostic("BREP_INVALID_PARAMS", "error", "Transform 4x4 matrix bottom row must be [0, 0, 0, 1]."),
      );
    }
  }
  const r00 = matrix[0]!, r01 = matrix[1]!, r02 = matrix[2]!, tx = matrix[3]!;
  const r10 = matrix[4]!, r11 = matrix[5]!, r12 = matrix[6]!, ty = matrix[7]!;
  const r20 = matrix[8]!, r21 = matrix[9]!, r22 = matrix[10]!, tz = matrix[11]!;
  // Check R^T * R = I and det(R) = +1 (proper rigid SE(3) transform).
  const c00 = r00 * r00 + r10 * r10 + r20 * r20;
  const c11 = r01 * r01 + r11 * r11 + r21 * r21;
  const c22 = r02 * r02 + r12 * r12 + r22 * r22;
  const c01 = r00 * r01 + r10 * r11 + r20 * r21;
  const c02 = r00 * r02 + r10 * r12 + r20 * r22;
  const c12 = r01 * r02 + r11 * r12 + r21 * r22;
  const det =
    r00 * (r11 * r22 - r12 * r21) -
    r01 * (r10 * r22 - r12 * r20) +
    r02 * (r10 * r21 - r11 * r20);
  if (
    Math.abs(c00 - 1) > 1e-5 || Math.abs(c11 - 1) > 1e-5 || Math.abs(c22 - 1) > 1e-5 ||
    Math.abs(c01) > 1e-5 || Math.abs(c02) > 1e-5 || Math.abs(c12) > 1e-5 ||
    Math.abs(det - 1) > 1e-5
  ) {
    throw new BrepOperationError(
      createBrepDiagnostic("BREP_INVALID_PARAMS", "error", "Transform matrix rotation block must be orthonormal with det=+1."),
    );
  }
  return [r00, r01, r02, tx, r10, r11, r12, ty, r20, r21, r22, tz];
}

function applyRigidTransform(
  oc: OcctInstance,
  replicad: ReplicadModule,
  shape: ReplicadShape3D,
  matrix: readonly number[],
): ReplicadShape3D {
  const m = validateRigidMatrix(matrix);
  const trsf = new oc.gp_Trsf();
  let builder: InstanceType<OcctInstance["BRepBuilderAPI_Transform"]> | undefined;
  try {
    trsf.SetValues(m[0], m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8], m[9], m[10], m[11]);
    builder = new oc.BRepBuilderAPI_Transform(shape.wrapped as never, trsf, true);
    const out = replicad.castAndDelete(builder.Shape() as never);
    return safeSolidShape(out, "transform");
  } finally {
    builder?.delete();
    trsf.delete();
  }
}

function evaluateNode(replicad: ReplicadModule, op: BrepSolidOp, child: (op: BrepSolidOp) => ReplicadShape3D): ReplicadShape3D {
  switch (op.kind) {
    case "box": {
      assertPositiveFinite(op.widthMm, "box.widthMm");
      assertPositiveFinite(op.depthMm, "box.depthMm");
      assertPositiveFinite(op.heightMm, "box.heightMm");
      let box = replicad.makeBaseBox(op.widthMm, op.depthMm, op.heightMm);
      if (op.centered) {
        box = box.translate(0, 0, -op.heightMm * 0.5);
      }
      return box;
    }
    case "cylinder": {
      assertPositiveFinite(op.radiusMm, "cylinder.radiusMm");
      assertPositiveFinite(op.heightMm, "cylinder.heightMm");
      return replicad.makeCylinder(
        op.radiusMm,
        op.heightMm,
        op.locationMm ?? [0, 0, 0],
        op.direction ?? [0, 0, 1],
      );
    }
    case "cone": {
      assertPositiveFinite(op.heightMm, "cone.heightMm");
      const rb = op.rBottomMm;
      const rt = op.rTopMm;
      if (!Number.isFinite(rb) || !Number.isFinite(rt) || rb < 0 || rt < 0 || !(rb > 0 || rt > 0)) {
        throw new BrepOperationError(
          createBrepDiagnostic("BREP_INVALID_PARAMS", "error", "cone radii must be non-negative with at least one positive radius."),
        );
      }
      const hz = op.heightMm * 0.5;
      let pen = replicad.draw([0, -hz]);
      if (rb > 0) pen = pen.lineTo([rb, -hz]);
      if (rt > 0) pen = pen.lineTo([rt, hz]);
      pen = pen.lineTo([0, hz]);
      const drawing = pen.close();
      const revolved = drawing.sketchOnPlane("XZ", 0).revolve([0, 0, 1], { origin: [0, 0, 0], angle: 360 });
      const solid = safeSolidShape(revolved, "cone");
      if (op.centerMm && op.centerMm.some((v) => v !== 0)) {
        const moved = solid.translate(op.centerMm[0], op.centerMm[1], op.centerMm[2]);
        solid.delete();
        return moved;
      }
      return solid;
    }
    case "sphere": {
      assertPositiveFinite(op.radiusMm, "sphere.radiusMm");
      let sph: ReplicadShape3D = replicad.makeSphere(op.radiusMm);
      if (op.centerMm) {
        sph = sph.translate(op.centerMm[0], op.centerMm[1], op.centerMm[2]);
      }
      return sph;
    }
    case "extrude": {
      assertPositiveFinite(op.heightMm, "extrude.heightMm");
      const plane = op.plane ?? "XY";
      const offset = op.planeOffsetMm ?? 0;
      const outer = buildReplicadDrawing(replicad, op.profile);
      let drawing = outer;
      if (op.holes && op.holes.length > 0) {
        for (const hole of op.holes) {
          drawing = drawing.cut(buildReplicadDrawing(replicad, hole));
        }
      }
      const extruded = drawing.sketchOnPlane(plane, offset).extrude(op.heightMm);
      return safeSolidShape(extruded, "extrude");
    }
    case "revolve": {
      const sketched = buildSketchOnPlane(replicad, op.profile, "XZ", 0);
      const revConfig: { origin: Vec3; angle?: number } = { origin: op.axisOriginMm ?? [0, 0, 0] };
      if (op.angleDeg !== undefined) {
        assertPositiveFinite(op.angleDeg, "revolve.angleDeg");
        revConfig.angle = op.angleDeg;
      }
      const revolved = sketched.revolve(op.axisDirection ?? [0, 0, 1], revConfig);
      return safeSolidShape(revolved, "revolve");
    }
    case "union": {
      const left = child(op.left);
      const right = child(op.right);
      try {
        return safeSolidShape(left.fuse(right), "union");
      } catch (err) {
        throw new BrepOperationError(
          createBrepDiagnostic("BREP_BOOLEAN_FAILED", "error", `Boolean union failed: ${String(err)}`),
          { cause: err },
        );
      }
    }
    case "subtract": {
      const left = child(op.left);
      const right = child(op.right);
      try {
        return safeSolidShape(left.cut(right), "subtract");
      } catch (err) {
        throw new BrepOperationError(
          createBrepDiagnostic("BREP_BOOLEAN_FAILED", "error", `Boolean subtract failed: ${String(err)}`),
          { cause: err },
        );
      }
    }
    case "intersect": {
      const left = child(op.left);
      const right = child(op.right);
      try {
        return safeSolidShape(left.intersect(right), "intersect");
      } catch (err) {
        throw new BrepOperationError(
          createBrepDiagnostic("BREP_BOOLEAN_FAILED", "error", `Boolean intersect failed: ${String(err)}`),
          { cause: err },
        );
      }
    }
    case "translate": {
      const shape = child(op.shape);
      return shape.translate(op.offsetMm[0], op.offsetMm[1], op.offsetMm[2]);
    }
    case "rotate": {
      const shape = child(op.shape);
      return shape.rotate(op.angleDeg, op.axisOriginMm ?? [0, 0, 0], op.axisDirection ?? [0, 0, 1]);
    }
    case "transform": {
      const shape = child(op.shape);
      return applyRigidTransform(replicad.getOC(), replicad, shape, op.matrix);
    }
    case "mirror": {
      const shape = child(op.shape);
      const offset = op.offsetMm ?? 0;
      const origin: Vec3 = op.plane === "YZ" ? [offset, 0, 0] : op.plane === "XZ" ? [0, offset, 0] : [0, 0, offset];
      const mirrored = shape.mirror(op.plane, origin);
      return safeSolidShape(mirrored, "mirror");
    }
    case "fillet": {
      assertPositiveFinite(op.radiusMm, "fillet.radiusMm");
      const shape = child(op.shape);
      const filter = resolveEdgeFilter(replicad, op.edges);
      try {
        return safeSolidShape(filter ? shape.fillet(op.radiusMm, filter) : shape.fillet(op.radiusMm), "fillet");
      } catch (err) {
        throw new BrepOperationError(
          createBrepDiagnostic(
            "BREP_FILLET_FAILED",
            "error",
            `Rolling-ball fillet (r=${op.radiusMm} mm) failed: ${String(err)}`,
            { radiusMm: op.radiusMm },
          ),
          { cause: err },
        );
      }
    }
    case "chamfer": {
      assertPositiveFinite(op.distanceMm, "chamfer.distanceMm");
      const shape = child(op.shape);
      const filter = resolveEdgeFilter(replicad, op.edges);
      try {
        return safeSolidShape(filter ? shape.chamfer(op.distanceMm, filter) : shape.chamfer(op.distanceMm), "chamfer");
      } catch (err) {
        throw new BrepOperationError(
          createBrepDiagnostic(
            "BREP_CHAMFER_FAILED",
            "error",
            `Chamfer (d=${op.distanceMm} mm) failed: ${String(err)}`,
            { distanceMm: op.distanceMm },
          ),
          { cause: err },
        );
      }
    }
    case "shell": {
      assertPositiveFinite(op.thicknessMm, "shell.thicknessMm");
      const shape = child(op.shape);
      const filter = resolveFaceFilter(replicad, op.openFaces);
      if (!filter) {
        throw new BrepOperationError(
          createBrepDiagnostic("BREP_SHELL_FAILED", "error", "Shell operation requires an openFaces selector."),
        );
      }
      const matchedFaces = filter(new replicad.FaceFinder()).find(shape);
      const matchedCount = matchedFaces.length;
      for (const face of matchedFaces) face.delete?.();
      if (matchedCount === 0) {
        throw new BrepOperationError(
          createBrepDiagnostic(
            "BREP_SHELL_FAILED",
            "error",
            `Shell (t=${op.thicknessMm} mm) matched 0 open faces. Apply shell before top-edge chamfer/fillet or verify openFaces.`,
            { thicknessMm: op.thicknessMm, matchedFaces: 0 },
          ),
        );
      }
      const preVol = replicad.measureVolume(shape);
      try {
        // replicad shell() takes positive thickness inward or negative outward.
        const signedThickness = op.outward ? -op.thicknessMm : op.thicknessMm;
        const shelled = safeSolidShape(shape.shell(signedThickness, filter), "shell");
        const postVol = replicad.measureVolume(shelled);
        const noChange = op.outward
          ? postVol <= preVol * (1 + 1e-4)
          : postVol >= preVol * (1 - 1e-4);
        if (!Number.isFinite(postVol) || postVol <= 0 || noChange) {
          shelled.delete?.();
          throw new BrepOperationError(
            createBrepDiagnostic(
              "BREP_SHELL_FAILED",
              "error",
              `Shell (t=${op.thicknessMm} mm) removed no material (pre=${preVol.toFixed(1)} mm³, post=${postVol.toFixed(1)} mm³). Apply shell before top-edge chamfer/fillet or verify openFaces.`,
              { thicknessMm: op.thicknessMm, preVolumeMm3: preVol, postVolumeMm3: postVol },
            ),
          );
        }
        return shelled;
      } catch (err) {
        if (err instanceof BrepOperationError) throw err;
        throw new BrepOperationError(
          createBrepDiagnostic(
            "BREP_SHELL_FAILED",
            "error",
            `Shell (t=${op.thicknessMm} mm) failed: ${String(err)}`,
            { thicknessMm: op.thicknessMm },
          ),
          { cause: err },
        );
      }
    }
  }
}

function extractMeshFromReplicad(shape: ReplicadShape3D, opts?: BrepMeshOptions): BrepMeshResult {
  const tolerance = opts?.tolerance ?? DEFAULT_MESH_TOLERANCE;
  const angularTolerance = opts?.angularTolerance ?? DEFAULT_ANGULAR_TOLERANCE;
  const maxTriangles = opts?.maxTriangles ?? DEFAULT_MAX_TRIANGLES;

  const raw = shape.mesh({ tolerance, angularTolerance });
  const triangleCount = Math.floor(raw.triangles.length / 3);
  if (triangleCount > maxTriangles) {
    throw new BrepOperationError(
      createBrepDiagnostic(
        "BREP_MEMORY_GUARD",
        "error",
        `Tessellated solid exceeded maxTriangles guard (${triangleCount} > ${maxTriangles}). Increase tolerance to reduce mesh density.`,
        { triangleCount, maxTriangles },
      ),
    );
  }

  const faceGroups: BrepMeshFaceGroup[] = raw.faceGroups.map((g) => ({
    faceId: g.faceId,
    startIndex: g.start,
    indexCount: g.count,
  }));

  return {
    positions: new Float32Array(raw.vertices),
    normals: new Float32Array(raw.normals),
    indices: new Uint32Array(raw.triangles),
    vertexCount: Math.floor(raw.vertices.length / 3),
    triangleCount,
    faceGroups,
  };
}

function countShapeSubEntities(oc: OcctInstance, shape: unknown, shapeEnum: unknown): number {
  const seenHashes = new Set<number>();
  const keptRefs: Array<{ IsSame?: (other: unknown) => boolean; delete?: () => void }> = [];
  const exp = new oc.TopExp_Explorer(shape as never, shapeEnum as never, oc.TopAbs_ShapeEnum.TopAbs_SHAPE as never);
  try {
    while (exp.More()) {
      const cur = exp.Current() as {
        HashCode?: (max: number) => number;
        IsSame?: (other: unknown) => boolean;
        delete?: () => void;
      };
      if (typeof cur.HashCode === "function") {
        seenHashes.add(cur.HashCode(2_147_483_647));
        if (typeof cur.delete === "function") cur.delete();
      } else if (typeof cur.IsSame === "function") {
        let dup = false;
        for (const prev of keptRefs) {
          if (cur.IsSame(prev)) {
            dup = true;
            break;
          }
        }
        if (dup) {
          if (typeof cur.delete === "function") cur.delete();
        } else {
          keptRefs.push(cur);
        }
      } else {
        keptRefs.push(cur);
      }
      exp.Next();
    }
  } finally {
    for (const ref of keptRefs) {
      if (typeof ref.delete === "function") ref.delete();
    }
    exp.delete();
  }
  return seenHashes.size > 0 ? seenHashes.size : keptRefs.length;
}

function extractAnalyticalEdges(oc: OcctInstance, shape: unknown, samplesPerCurve = 24): BrepEdgeCurve[] {
  const edges: BrepEdgeCurve[] = [];
  const seenKeys = new Set<string>();
  const exp = new oc.TopExp_Explorer(
    shape as never,
    oc.TopAbs_ShapeEnum.TopAbs_EDGE as never,
    oc.TopAbs_ShapeEnum.TopAbs_SHAPE as never,
  );
  let nextId = 0;

  try {
    while (exp.More()) {
      const cur = exp.Current();
      const edge = oc.TopoDS.Edge(cur);
      const adaptor = new oc.BRepAdaptor_Curve(edge);
      try {
        const first = adaptor.FirstParameter();
        const last = adaptor.LastParameter();
        if (!Number.isFinite(first) || !Number.isFinite(last) || Math.abs(last - first) < 1e-12) {
          continue;
        }
        const curveType = mapCurveType(adaptor.GetType());
        const sampleCount = curveType === "line" ? 2 : samplesPerCurve;
        const pts = new Float32Array(sampleCount * 3);
        let lengthMm = 0;
        let prevX = 0;
        let prevY = 0;
        let prevZ = 0;

        for (let i = 0; i < sampleCount; i += 1) {
          const t = first + ((last - first) * i) / (sampleCount - 1);
          const p = adaptor.Value(t);
          try {
            const x = p.X();
            const y = p.Y();
            const z = p.Z();
            pts[i * 3] = x;
            pts[i * 3 + 1] = y;
            pts[i * 3 + 2] = z;
            if (i > 0) {
              lengthMm += Math.hypot(x - prevX, y - prevY, z - prevZ);
            }
            prevX = x;
            prevY = y;
            prevZ = z;
          } finally {
            p.delete();
          }
        }

        // Deduplicate shared topological edges visited once per adjacent face.
        const midIdx = Math.floor(sampleCount / 2) * 3;
        const pStartKey = `${Math.round((pts[0] as number) * 1e3)},${Math.round((pts[1] as number) * 1e3)},${Math.round((pts[2] as number) * 1e3)}`;
        const pEndKey = `${Math.round((pts[(sampleCount - 1) * 3] as number) * 1e3)},${Math.round((pts[(sampleCount - 1) * 3 + 1] as number) * 1e3)},${Math.round((pts[(sampleCount - 1) * 3 + 2] as number) * 1e3)}`;
        const pMidKey = `${Math.round((pts[midIdx] as number) * 1e3)},${Math.round((pts[midIdx + 1] as number) * 1e3)},${Math.round((pts[midIdx + 2] as number) * 1e3)}`;
        const [aKey, bKey] = pStartKey < pEndKey ? [pStartKey, pEndKey] : [pEndKey, pStartKey];
        const edgeKey = `${curveType}|${aKey}|${pMidKey}|${bKey}|${Math.round(lengthMm * 1e3)}`;
        if (seenKeys.has(edgeKey)) {
          continue;
        }
        seenKeys.add(edgeKey);

        const closed =
          Math.hypot(
            (pts[0] as number) - (pts[(sampleCount - 1) * 3] as number),
            (pts[1] as number) - (pts[(sampleCount - 1) * 3 + 1] as number),
            (pts[2] as number) - (pts[(sampleCount - 1) * 3 + 2] as number),
          ) < 1e-4 && sampleCount > 2;

        const curve: BrepEdgeCurve = {
          id: nextId,
          curveType,
          closed,
          lengthMm,
          points: pts,
        };

        if (curveType === "circle") {
          const circ = adaptor.Circle();
          const loc = circ.Location();
          try {
            curve.radiusMm = circ.Radius();
            curve.centerMm = [loc.X(), loc.Y(), loc.Z()];
          } finally {
            loc.delete();
            circ.delete();
          }
        }

        edges.push(curve);
        nextId += 1;
      } finally {
        adaptor.delete();
        if (typeof (edge as { delete?: () => void }).delete === "function") {
          (edge as { delete: () => void }).delete();
        }
        if (typeof (cur as { delete?: () => void }).delete === "function") {
          (cur as { delete: () => void }).delete();
        }
        exp.Next();
      }
    }
  } finally {
    exp.delete();
  }

  return edges;
}

function measureBrepSolidMetrics(
  oc: OcctInstance,
  replicad: ReplicadModule,
  shape: ReplicadShape3D,
  mesh: BrepMeshResult,
  edgeCountOverride?: number,
): { metrics: BrepSolidMetrics; diagnostics: BrepDiagnostic[] } {
  const diagnostics: BrepDiagnostic[] = [];
  const volumeMm3 = replicad.measureVolume(shape);
  const surfaceAreaMm2 = replicad.measureArea(shape);

  const gprops = new oc.GProp_GProps();
  let centroidMm: Vec3 = [0, 0, 0];
  try {
    oc.BRepGProp.VolumeProperties(shape.wrapped as never, gprops, false, false, false);
    const cm = gprops.CentreOfMass();
    try {
      centroidMm = [cm.X(), cm.Y(), cm.Z()];
    } finally {
      cm.delete();
    }
  } finally {
    gprops.delete();
  }

  const bbox = shape.boundingBox;
  const [[minX, minY, minZ], [maxX, maxY, maxZ]] = (() => {
    try {
      return bbox.bounds;
    } finally {
      bbox.delete();
    }
  })();
  let isValid = true;
  if (typeof oc.BRepCheck_Analyzer === "function") {
    const analyzer = new oc.BRepCheck_Analyzer(shape.wrapped as never, true);
    try {
      isValid = Boolean(analyzer.IsValid());
    } finally {
      analyzer.delete();
    }
  }

  if (!isValid) {
    diagnostics.push(
      createBrepDiagnostic(
        "BREP_INVALID_SOLID",
        "warning",
        "OpenCASCADE BRepCheck_Analyzer reported topology warnings on the resulting solid.",
      ),
    );
  }

  const meshCheck = computeTriangleMeshMetrics(mesh);
  const solidCount = countShapeSubEntities(oc, shape.wrapped, oc.TopAbs_ShapeEnum.TopAbs_SOLID);
  const faceCount = countShapeSubEntities(oc, shape.wrapped, oc.TopAbs_ShapeEnum.TopAbs_FACE);
  const edgeCount = edgeCountOverride ?? countShapeSubEntities(oc, shape.wrapped, oc.TopAbs_ShapeEnum.TopAbs_EDGE);

  return {
    metrics: {
      volumeMm3,
      surfaceAreaMm2,
      centroidMm,
      bboxMinMm: [minX, minY, minZ],
      bboxMaxMm: [maxX, maxY, maxZ],
      isValid,
      isWatertight: meshCheck.isWatertight,
      solidCount: Math.max(solidCount, volumeMm3 > 0 ? 1 : 0),
      faceCount,
      edgeCount,
    },
    diagnostics,
  };
}

function writeStepWithSchema(oc: OcctInstance, shape: ReplicadShape3D, schema: StepSchema): string {
  // Construct STEPControl_Writer BEFORE setting Interface_Static parameters,
  // because the very first writer instantiation initializes OCCT defaults to AP214IS.
  const writer = new oc.STEPControl_Writer();
  const progress = new oc.Message_ProgressRange();
  const schemaVal = schema === "AP214" ? "AP214IS" : "AP242DIS";
  oc.Interface_Static.SetCVal("write.step.schema", schemaVal);
  oc.Interface_Static.SetIVal("write.step.schema", schema === "AP214" ? 4 : 5);
  oc.Interface_Static.SetCVal("write.step.unit", "MM");
  oc.Interface_Static.SetCVal("xstep.cascade.unit", "MM");
  oc.Interface_Static.SetIVal("write.surfacecurve.mode", 1);
  oc.Interface_Static.SetIVal("write.precision.mode", 0);

  const fsPath = `/export_${Date.now()}_${Math.random().toString(36).slice(2)}.step`;
  try {
    writer.Transfer(shape.wrapped as never, oc.STEPControl_StepModelType.STEPControl_AsIs as never, true, progress);
    const status = writer.Write(fsPath);
    if (String(status) !== "IFSelect_RetDone") {
      throw new BrepOperationError(
        createBrepDiagnostic("BREP_STEP_PARSE_FAILED", "error", `STEPControl_Writer failed with status ${String(status)}.`),
      );
    }
    const text = oc.FS.readFile(fsPath, { encoding: "utf8" }) as string;
    return text;
  } finally {
    try {
      oc.FS.unlink(fsPath);
    } catch {
      // Ignore if write failed before creating file.
    }
    progress.delete();
    writer.delete();
  }
}

function readStepToReplicadShape(oc: OcctInstance, replicad: ReplicadModule, bytes: Uint8Array, maxInputBytes: number): ReplicadShape3D {
  if (bytes.byteLength === 0) {
    throw new BrepOperationError(
      createBrepDiagnostic("BREP_STEP_EMPTY", "error", "STEP input is empty."),
    );
  }
  if (bytes.byteLength > maxInputBytes) {
    throw new BrepOperationError(
      createBrepDiagnostic(
        "BREP_MEMORY_GUARD",
        "error",
        `STEP input exceeds maxInputBytes guard (${bytes.byteLength} > ${maxInputBytes}).`,
        { bytes: bytes.byteLength, maxInputBytes },
      ),
    );
  }

  const head = new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(bytes.byteLength, 256)));
  if (!head.includes("ISO-10303-21")) {
    throw new BrepOperationError(
      createBrepDiagnostic("BREP_STEP_PARSE_FAILED", "error", "STEP input is missing the ISO-10303-21 header."),
    );
  }

  oc.Interface_Static.SetCVal("xstep.cascade.unit", "MM");
  const fsPath = `/import_${Date.now()}_${Math.random().toString(36).slice(2)}.step`;
  const reader = new oc.STEPControl_Reader();
  try {
    oc.FS.writeFile(fsPath, bytes);
    const readStatus = reader.ReadFile(fsPath);
    if (String(readStatus) !== "IFSelect_RetDone") {
      throw new BrepOperationError(
        createBrepDiagnostic("BREP_STEP_PARSE_FAILED", "error", `STEPControl_Reader failed with status ${String(readStatus)}.`),
      );
    }
    const transferred = reader.TransferRoots();
    if (transferred <= 0) {
      throw new BrepOperationError(
        createBrepDiagnostic("BREP_STEP_EMPTY", "error", "STEP file parsed cleanly but contained zero transferable solid roots."),
      );
    }
    const rawShape = reader.OneShape();
    const shape = replicad.castAndDelete(rawShape as never);
    return safeSolidShape(shape, "importStep");
  } finally {
    try {
      oc.FS.unlink(fsPath);
    } catch {
      // Ignore cleanup failures.
    }
    reader.delete();
  }
}

function projectSingleView(replicad: ReplicadModule, shape: ReplicadShape3D, view: HlrViewName): BrepHlrProjectionResult {
  const camera = view === "iso"
    ? new replicad.ProjectionCamera([1, -1, 1], [-1, 1, -1], [1, 1, 0])
    : replicad.lookFromPlane(view);
  let proj;
  try {
    proj = replicad.drawProjection(shape, camera);
  } finally {
    camera.delete();
  }

  const visibleSvg = proj.visible.toSVG();
  const hiddenSvg = proj.hidden.toSVG();
  const visiblePaths = proj.visible.toSVGPaths().flat();
  const hiddenPaths = proj.hidden.toSVGPaths().flat();
  const visibleSvgPath = visiblePaths.join(" ");
  const hiddenSvgPath = hiddenPaths.join(" ");

  const visBox = proj.visible.boundingBox;
  const minX = visBox.bounds[0][0];
  const minY = visBox.bounds[0][1];
  const maxX = visBox.bounds[1][0];
  const maxY = visBox.bounds[1][1];
  const width = Math.max(maxX - minX, 1);
  const height = Math.max(maxY - minY, 1);
  const pad = Math.max(width, height) * 0.05;
  const vb = `${minX - pad} ${-(maxY + pad)} ${width + pad * 2} ${height + pad * 2}`;

  const combinedSvg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${escapeXmlAttr(vb)}" width="${(width + pad * 2).toFixed(3)}mm" height="${(height + pad * 2).toFixed(3)}mm" data-cad-hlr-view="${escapeXmlAttr(view)}">`,
    `  <g id="hlr-hidden" fill="none" stroke="#64748b" stroke-width="0.25" stroke-dasharray="1.5 1.0" vector-effect="non-scaling-stroke">`,
    hiddenSvgPath ? `    <path d="${escapeXmlAttr(hiddenSvgPath)}" />` : "",
    `  </g>`,
    `  <g id="hlr-visible" fill="none" stroke="#0f172a" stroke-width="0.5" vector-effect="non-scaling-stroke">`,
    visibleSvgPath ? `    <path d="${escapeXmlAttr(visibleSvgPath)}" />` : "",
    `  </g>`,
    `</svg>`,
  ]
    .filter(Boolean)
    .join("\n");

  return {
    view,
    visibleSvgPath,
    hiddenSvgPath,
    visibleSvg,
    hiddenSvg,
    combinedSvg,
    bboxMm: { minX, minY, maxX, maxY },
  };
}

function mergeOcctImportMeshes(meshes: OcctImportMesh[], maxTriangles: number): BrepMeshResult {
  let totalVerts = 0;
  let totalIndices = 0;
  for (const m of meshes) {
    const posLen = m.attributes.position.array.length;
    totalVerts += Math.floor(posLen / 3);
    totalIndices += m.index ? m.index.array.length : Math.floor(posLen / 3);
  }
  const triangleCount = Math.floor(totalIndices / 3);
  if (triangleCount > maxTriangles) {
    throw new BrepOperationError(
      createBrepDiagnostic(
        "BREP_MEMORY_GUARD",
        "error",
        `Imported mesh exceeded maxTriangles guard (${triangleCount} > ${maxTriangles}).`,
        { triangleCount, maxTriangles },
      ),
    );
  }

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const indices = new Uint32Array(totalIndices);
  const faceGroups: BrepMeshFaceGroup[] = [];

  let vOffset = 0;
  let iOffset = 0;
  let faceId = 0;
  for (const m of meshes) {
    const pos = m.attributes.position.array;
    const norm = m.attributes.normal?.array;
    const countVerts = Math.floor(pos.length / 3);
    for (let i = 0; i < countVerts * 3; i += 1) {
      positions[vOffset * 3 + i] = pos[i] as number;
      normals[vOffset * 3 + i] = norm ? (norm[i] as number) : 0;
    }
    const startIndex = iOffset;
    if (m.index) {
      const idx = m.index.array;
      for (let i = 0; i < idx.length; i += 1) {
        indices[iOffset + i] = (idx[i] as number) + vOffset;
      }
      iOffset += idx.length;
    } else {
      for (let i = 0; i < countVerts; i += 1) {
        indices[iOffset + i] = vOffset + i;
      }
      iOffset += countVerts;
    }
    const group: BrepMeshFaceGroup = {
      faceId,
      startIndex,
      indexCount: iOffset - startIndex,
    };
    if (m.color) {
      group.color = [m.color[0], m.color[1], m.color[2]];
    }
    faceGroups.push(group);
    vOffset += countVerts;
    faceId += 1;
  }

  return {
    positions,
    normals,
    indices,
    vertexCount: totalVerts,
    triangleCount,
    faceGroups,
  };
}

/**
 * Lazy headless OpenCASCADE B-Rep engine (Tier-2 companion).
 * Never silently fabricates geometry when the optional LGPL-2.1 WASM payload is absent;
 * instead returns structured `BrepFailureResult` with localized `@biubiu/i18n` diagnostic keys.
 */
export class CadBrepEngine {
  private readonly loader: BrepWasmLoader;
  private readonly customReplicadModule?: ReplicadModule;
  private readonly customReplicadInit?: (options: Record<string, unknown>) => Promise<OcctInstance>;
  private readonly customOcctImportInit?: (options: Record<string, unknown>) => Promise<OcctImportInstance>;
  private readonly occtLogs: string[] = [];

  private replicadPromise: Promise<LoadedReplicadRuntime> | null = null;
  private occtImportPromise: Promise<LoadedOcctImportRuntime> | null = null;
  private disposed = false;

  constructor(options: CadBrepEngineOptions) {
    this.loader = options.loader;
    if (options.replicadModule) this.customReplicadModule = options.replicadModule;
    if (options.replicadInit) this.customReplicadInit = options.replicadInit;
    if (options.occtImportInit) this.customOcctImportInit = options.occtImportInit;
  }

  private pushLog(line: string): void {
    if (this.occtLogs.length >= MAX_OCCT_LOG_LINES) {
      this.occtLogs.shift();
    }
    this.occtLogs.push(line);
  }

  getRecentOcctLogs(): readonly string[] {
    return this.occtLogs;
  }

  private async ensureReplicad(): Promise<LoadedReplicadRuntime> {
    if (this.disposed) {
      throw new BrepUnavailableError(
        createBrepDiagnostic("BREP_WASM_LOAD_FAILED", "error", "CadBrepEngine has been disposed."),
      );
    }
    if (!this.replicadPromise) {
      this.replicadPromise = this.initReplicad().catch((err) => {
        this.replicadPromise = null;
        throw err;
      });
    }
    return this.replicadPromise;
  }

  private async ensureOcctImport(): Promise<LoadedOcctImportRuntime> {
    if (this.disposed) {
      throw new BrepUnavailableError(
        createBrepDiagnostic("BREP_WASM_LOAD_FAILED", "error", "CadBrepEngine has been disposed."),
      );
    }
    if (!this.occtImportPromise) {
      this.occtImportPromise = this.initOcctImport().catch((err) => {
        this.occtImportPromise = null;
        throw err;
      });
    }
    return this.occtImportPromise;
  }

  private async initReplicad(): Promise<LoadedReplicadRuntime> {
    const loaded = await this.loader.loadReplicadWasm();
    if (!loaded) {
      throw new BrepUnavailableError(
        createBrepDiagnostic(
          "BREP_WASM_NOT_INSTALLED",
          "error",
          "Tier-2 OpenCASCADE WASM (replicad_single.wasm) is not installed or cached. Install the optional LGPL-2.1 companion payload or set BIUBIU_CAD_BREP_WASM_PATH.",
          { filename: TIER2_OCCT_PROVENANCE.replicadOcct.filename },
        ),
      );
    }

    // Verify and instantiate the same private snapshot, never a mutable loader view.
    const wasmBinary = new Uint8Array(loaded.bytes);
    const integrity = await verifyWasmIntegrity(
      wasmBinary,
      TIER2_OCCT_PROVENANCE.replicadOcct.sha256,
      TIER2_OCCT_PROVENANCE.replicadOcct.filename,
      {
        isUserOverride: loaded.source === "user-override",
        allowUnverifiedOverride: Boolean(this.loader.allowUnverifiedOverride),
      },
    );
    if (!integrity.ok) {
      throw new BrepUnavailableError(
        integrity.diagnostics[0] ??
          createBrepDiagnostic("BREP_WASM_SHA256_MISMATCH", "error", "replicad_single.wasm failed SHA-256 verification."),
      );
    }

    try {
      const replicad = this.customReplicadModule ?? (await import("replicad"));
      let initFn = this.customReplicadInit;
      if (!initFn) {
        const mod = await import("replicad-opencascadejs");
        initFn = mod.default as unknown as (options: Record<string, unknown>) => Promise<OcctInstance>;
      }
      const oc = await initFn({
        wasmBinary,
        print: (line: unknown) => this.pushLog(String(line)),
        printErr: (line: unknown) => this.pushLog(String(line)),
      });
      replicad.setOC(oc);

      return {
        oc,
        replicad,
        meta: {
          tier: "tier2-occt",
          kernel: "replicad-opencascadejs",
          occtVersion: TIER2_OCCT_PROVENANCE.replicadOcct.occtVersion,
          wasmSha256: integrity.actualSha256,
          wasmSource: loaded.source,
          wasmVerified: integrity.verified,
          license: TIER2_OCCT_PROVENANCE.license,
        },
        diagnostics: integrity.diagnostics,
      };
    } catch (err) {
      if (err instanceof BrepUnavailableError) {
        throw err;
      }
      throw new BrepUnavailableError(
        createBrepDiagnostic(
          "BREP_WASM_LOAD_FAILED",
          "error",
          `Failed to initialize replicad-opencascadejs: ${String(err)}`,
        ),
        { cause: err },
      );
    }
  }

  private async initOcctImport(): Promise<LoadedOcctImportRuntime> {
    const loaded = await this.loader.loadOcctImportWasm();
    if (!loaded) {
      throw new BrepUnavailableError(
        createBrepDiagnostic(
          "BREP_WASM_NOT_INSTALLED",
          "error",
          "Tier-2 occt-import-js.wasm is not installed or cached. Install the optional LGPL-2.1 companion payload or set BIUBIU_CAD_OCCT_IMPORT_WASM_PATH.",
          { filename: TIER2_OCCT_PROVENANCE.occtImportJs.filename },
        ),
      );
    }

    // Verify and instantiate the same private snapshot, never a mutable loader view.
    const wasmBinary = new Uint8Array(loaded.bytes);
    const integrity = await verifyWasmIntegrity(
      wasmBinary,
      TIER2_OCCT_PROVENANCE.occtImportJs.sha256,
      TIER2_OCCT_PROVENANCE.occtImportJs.filename,
      {
        isUserOverride: loaded.source === "user-override",
        allowUnverifiedOverride: Boolean(this.loader.allowUnverifiedOverride),
      },
    );
    if (!integrity.ok) {
      throw new BrepUnavailableError(
        integrity.diagnostics[0] ??
          createBrepDiagnostic("BREP_WASM_SHA256_MISMATCH", "error", "occt-import-js.wasm failed SHA-256 verification."),
      );
    }

    try {
      let initFn = this.customOcctImportInit;
      if (!initFn) {
        const mod = await import("occt-import-js");
        initFn =
          typeof mod.default === "function"
            ? (mod.default as unknown as (options: Record<string, unknown>) => Promise<OcctImportInstance>)
            : (mod as unknown as (options: Record<string, unknown>) => Promise<OcctImportInstance>);
      }
      const occtImport = await initFn({
        wasmBinary,
        print: (line: unknown) => this.pushLog(String(line)),
        printErr: (line: unknown) => this.pushLog(String(line)),
      });

      return {
        occtImport,
        meta: {
          tier: "tier2-occt",
          kernel: "occt-import-js",
          occtVersion: TIER2_OCCT_PROVENANCE.occtImportJs.occtVersion,
          wasmSha256: integrity.actualSha256,
          wasmSource: loaded.source,
          wasmVerified: integrity.verified,
          license: TIER2_OCCT_PROVENANCE.license,
        },
        diagnostics: integrity.diagnostics,
      };
    } catch (err) {
      if (err instanceof BrepUnavailableError) {
        throw err;
      }
      throw new BrepUnavailableError(
        createBrepDiagnostic(
          "BREP_WASM_LOAD_FAILED",
          "error",
          `Failed to initialize occt-import-js: ${String(err)}`,
        ),
        { cause: err },
      );
    }
  }

  private toFailure(err: unknown): BrepFailureResult {
    if (err instanceof BrepOperationError) {
      return { ok: false, diagnostics: [err.diagnostic] };
    }
    return {
      ok: false,
      diagnostics: [
        createBrepDiagnostic("BREP_WASM_LOAD_FAILED", "error", `Unexpected Tier-2 B-Rep error: ${String(err)}`),
      ],
    };
  }

  /** Probes availability and SHA-256 integrity of both optional Tier-2 WASM binaries without crashing. */
  async getStatus(): Promise<BrepWasmStatus> {
    const diagnostics: BrepDiagnostic[] = [];
    const inspect = async (
      loadFn: () => Promise<{ bytes: Uint8Array; source: Exclude<BrepWasmStatus["replicad"]["source"], "none">; location?: string } | null>,
      expectedSha256: string,
      filename: string,
    ) => {
      const loaded = await loadFn();
      if (!loaded) {
        diagnostics.push(
          createBrepDiagnostic(
            "BREP_WASM_NOT_INSTALLED",
            "info",
            `Optional Tier-2 binary ${filename} is not installed.`,
            { filename },
          ),
        );
        return {
          available: false,
          source: "none" as const,
          expectedSha256,
          verified: false,
        };
      }
      const check = await verifyWasmIntegrity(loaded.bytes, expectedSha256, filename, {
        isUserOverride: loaded.source === "user-override",
        allowUnverifiedOverride: Boolean(this.loader.allowUnverifiedOverride),
      });
      diagnostics.push(...check.diagnostics);
      return {
        available: check.ok,
        source: loaded.source,
        ...(loaded.location ? { location: loaded.location } : {}),
        bytes: loaded.bytes.byteLength,
        ...(check.actualSha256 ? { sha256: check.actualSha256 } : {}),
        expectedSha256,
        verified: check.verified,
      };
    };

    const replicad = await inspect(
      () => this.loader.loadReplicadWasm(),
      TIER2_OCCT_PROVENANCE.replicadOcct.sha256,
      TIER2_OCCT_PROVENANCE.replicadOcct.filename,
    );
    const occtImport = await inspect(
      () => this.loader.loadOcctImportWasm(),
      TIER2_OCCT_PROVENANCE.occtImportJs.sha256,
      TIER2_OCCT_PROVENANCE.occtImportJs.filename,
    );

    return {
      available: replicad.available || occtImport.available,
      replicad,
      occtImport,
      diagnostics,
    };
  }

  /** Evaluates a parametric B-Rep solid DAG (including real Fillet/Chamfer/Shell) and returns mesh, edges, metrics, and optional STEP/HLR. */
  async buildSolid(spec: BrepSolidOp, options?: BrepBuildOptions): Promise<BrepResult> {
    let owned: ReplicadShape3D | undefined;
    try {
      const rt = await this.ensureReplicad();
      // setOC is module-global. Bind this engine immediately before synchronous work.
      rt.replicad.setOC(rt.oc);
      const shape = owned = evaluateSolidOp(rt.replicad, spec);
      const mesh = extractMeshFromReplicad(shape, options);
      const edges = options?.includeEdges === false ? [] : extractAnalyticalEdges(rt.oc, shape.wrapped);
      const { metrics, diagnostics: metricDiags } = measureBrepSolidMetrics(
        rt.oc,
        rt.replicad,
        shape,
        mesh,
        options?.includeEdges === false ? undefined : edges.length,
      );
      const diagnostics = [...rt.diagnostics, ...metricDiags];

      const result: BrepSolidResult = {
        ok: true,
        mesh,
        manifoldInterop: toManifoldMesh(mesh),
        edges,
        metrics,
        diagnostics,
        engine: rt.meta,
      };

      if (options?.exportStep) {
        const schema: StepSchema = options.exportStep === "AP214" ? "AP214" : "AP242";
        result.stepData = writeStepWithSchema(rt.oc, shape, schema);
        result.stepSchema = schema;
      }

      if (options?.projectViews && options.projectViews.length > 0) {
        result.hlr = options.projectViews.map((v) => projectSingleView(rt.replicad, shape, v));
      }

      return result;
    } catch (err) {
      return this.toFailure(err);
    } finally {
      owned?.delete();
    }
  }

  /** Imports an ISO 10303-21 STEP solid (AP203/AP214/AP242) via OpenCASCADE STEPControl_Reader. */
  async importStep(input: Uint8Array | ArrayBuffer | string, options?: BrepBuildOptions): Promise<BrepResult> {
    let owned: ReplicadShape3D | undefined;
    try {
      const rt = await this.ensureReplicad();
      // setOC is module-global. Bind this engine immediately before synchronous work.
      rt.replicad.setOC(rt.oc);
      const bytes = toUint8Array(input);
      const shape = owned = readStepToReplicadShape(rt.oc, rt.replicad, bytes, options?.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES);
      const mesh = extractMeshFromReplicad(shape, options);
      const edges = options?.includeEdges === false ? [] : extractAnalyticalEdges(rt.oc, shape.wrapped);
      const { metrics, diagnostics: metricDiags } = measureBrepSolidMetrics(
        rt.oc,
        rt.replicad,
        shape,
        mesh,
        options?.includeEdges === false ? undefined : edges.length,
      );

      const result: BrepSolidResult = {
        ok: true,
        mesh,
        manifoldInterop: toManifoldMesh(mesh),
        edges,
        metrics,
        diagnostics: [...rt.diagnostics, ...metricDiags],
        engine: rt.meta,
      };

      if (options?.exportStep) {
        const schema: StepSchema = options.exportStep === "AP214" ? "AP214" : "AP242";
        result.stepData = writeStepWithSchema(rt.oc, shape, schema);
        result.stepSchema = schema;
      }

      if (options?.projectViews && options.projectViews.length > 0) {
        result.hlr = options.projectViews.map((v) => projectSingleView(rt.replicad, shape, v));
      }

      return result;
    } catch (err) {
      return this.toFailure(err);
    } finally {
      owned?.delete();
    }
  }

  /** Exports a parametric B-Rep solid spec as ISO 10303-21 STEP (AP214 or AP242, millimeter units). */
  async exportStep(
    spec: BrepSolidOp,
    options?: { schema?: StepSchema },
  ): Promise<BrepStepExportResult | BrepFailureResult> {
    let owned: ReplicadShape3D | undefined;
    try {
      const rt = await this.ensureReplicad();
      // setOC is module-global. Bind this engine immediately before synchronous work.
      rt.replicad.setOC(rt.oc);
      const schema: StepSchema = options?.schema ?? "AP242";
      const shape = owned = evaluateSolidOp(rt.replicad, spec);
      const stepData = writeStepWithSchema(rt.oc, shape, schema);
      const mesh = extractMeshFromReplicad(shape);
      const { metrics, diagnostics: metricDiags } = measureBrepSolidMetrics(rt.oc, rt.replicad, shape, mesh);
      return {
        ok: true,
        stepData,
        schema,
        bytes: new TextEncoder().encode(stepData).byteLength,
        metrics,
        diagnostics: [...rt.diagnostics, ...metricDiags],
        engine: rt.meta,
      };
    } catch (err) {
      return this.toFailure(err);
    } finally {
      owned?.delete();
    }
  }

  /** Imports an IGES solid/surface file via `occt-import-js` (OpenCASCADE 7.6.1 `ReadIgesFile`). */
  async importIges(input: Uint8Array | ArrayBuffer | string, options?: BrepMeshOptions): Promise<BrepResult> {
    try {
      const rt = await this.ensureOcctImport();
      const bytes = toUint8Array(input);
      const maxInputBytes = options?.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES;
      if (bytes.byteLength === 0) {
        return { ok: false, diagnostics: [createBrepDiagnostic("BREP_IGES_PARSE_FAILED", "error", "IGES input is empty.")], engine: rt.meta };
      }
      if (bytes.byteLength > maxInputBytes) {
        return {
          ok: false,
          diagnostics: [
            createBrepDiagnostic("BREP_MEMORY_GUARD", "error", `IGES input exceeds maxInputBytes guard (${bytes.byteLength} > ${maxInputBytes}).`, {
              bytes: bytes.byteLength,
              maxInputBytes,
            }),
          ],
          engine: rt.meta,
        };
      }
      const res = rt.occtImport.ReadIgesFile(bytes, null);
      if (!res.success || res.meshes.length === 0) {
        return {
          ok: false,
          diagnostics: [createBrepDiagnostic("BREP_IGES_PARSE_FAILED", "error", "occt-import-js failed to parse any mesh from the IGES input.")],
          engine: rt.meta,
        };
      }
      const mesh = mergeOcctImportMeshes(res.meshes, options?.maxTriangles ?? DEFAULT_MAX_TRIANGLES);
      const m = computeTriangleMeshMetrics(mesh);
      const metrics: BrepSolidMetrics = {
        volumeMm3: m.volumeMm3,
        surfaceAreaMm2: m.surfaceAreaMm2,
        centroidMm: m.centroidMm,
        bboxMinMm: m.bboxMinMm,
        bboxMaxMm: m.bboxMaxMm,
        isValid: m.isWatertight,
        isWatertight: m.isWatertight,
        solidCount: res.meshes.length,
        faceCount: mesh.faceGroups.length,
        edgeCount: 0,
      };
      return {
        ok: true,
        mesh,
        manifoldInterop: toManifoldMesh(mesh),
        edges: [],
        metrics,
        diagnostics: [...rt.diagnostics],
        engine: rt.meta,
      };
    } catch (err) {
      return this.toFailure(err);
    }
  }

  /** Imports an OpenCASCADE `.brep` file via `occt-import-js` (`ReadBrepFile`). */
  async importBrep(input: Uint8Array | ArrayBuffer | string, options?: BrepMeshOptions): Promise<BrepResult> {
    try {
      const rt = await this.ensureOcctImport();
      const bytes = toUint8Array(input);
      const maxInputBytes = options?.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES;
      if (bytes.byteLength === 0 || bytes.byteLength > maxInputBytes) {
        return {
          ok: false,
          diagnostics: [
            createBrepDiagnostic(
              bytes.byteLength === 0 ? "BREP_BREP_PARSE_FAILED" : "BREP_MEMORY_GUARD",
              "error",
              bytes.byteLength === 0 ? "BREP input is empty." : `BREP input exceeds maxInputBytes guard (${bytes.byteLength}).`,
            ),
          ],
          engine: rt.meta,
        };
      }
      const res = rt.occtImport.ReadBrepFile(bytes, null);
      if (!res.success || res.meshes.length === 0) {
        return {
          ok: false,
          diagnostics: [createBrepDiagnostic("BREP_BREP_PARSE_FAILED", "error", "occt-import-js failed to parse any mesh from the BREP input.")],
          engine: rt.meta,
        };
      }
      const mesh = mergeOcctImportMeshes(res.meshes, options?.maxTriangles ?? DEFAULT_MAX_TRIANGLES);
      const m = computeTriangleMeshMetrics(mesh);
      return {
        ok: true,
        mesh,
        manifoldInterop: toManifoldMesh(mesh),
        edges: [],
        metrics: {
          volumeMm3: m.volumeMm3,
          surfaceAreaMm2: m.surfaceAreaMm2,
          centroidMm: m.centroidMm,
          bboxMinMm: m.bboxMinMm,
          bboxMaxMm: m.bboxMaxMm,
          isValid: m.isWatertight,
          isWatertight: m.isWatertight,
          solidCount: res.meshes.length,
          faceCount: mesh.faceGroups.length,
          edgeCount: 0,
        },
        diagnostics: [...rt.diagnostics],
        engine: rt.meta,
      };
    } catch (err) {
      return this.toFailure(err);
    }
  }

  /**
   * Honest capability gate for IGES export: stock `replicad-opencascadejs@1.2.1`
   * omits `IGESControl_Writer`. Never fabricates fake IGES output.
   */
  async exportIges(_spec: BrepSolidOp): Promise<BrepFailureResult> {
    return {
      ok: false,
      diagnostics: [
        createBrepDiagnostic(
          "BREP_IGES_EXPORT_REQUIRES_CUSTOM_WASM",
          "error",
          "IGES export is not available in the stock replicad-opencascadejs@1.2.1 WASM build (IGESControl_Writer omitted). Rebuild with build-occt-wasm.sh --enable-iges-writer or export ISO 10303-21 STEP instead.",
          { buildScript: "packages/cad-brep-occt/build-occt-wasm.sh" },
        ),
      ],
    };
  }

  /** Computes analytical OpenCASCADE Hidden-Line Removal (HLRBRep_Algo) projections for a solid spec or STEP payload. */
  async projectHlr(
    source: BrepSolidOp | Uint8Array | ArrayBuffer | string,
    views: HlrViewName[] = ["front", "top", "right", "iso"],
  ): Promise<BrepHlrBatchResult | BrepFailureResult> {
    let owned: ReplicadShape3D | undefined;
    try {
      const rt = await this.ensureReplicad();
      // setOC is module-global. Bind this engine immediately before synchronous work.
      rt.replicad.setOC(rt.oc);
      const isRawStep = typeof source === "string" || source instanceof Uint8Array || source instanceof ArrayBuffer;
      const shape = owned = isRawStep
        ? readStepToReplicadShape(rt.oc, rt.replicad, toUint8Array(source), DEFAULT_MAX_INPUT_BYTES)
        : evaluateSolidOp(rt.replicad, source);
      const projections = views.map((v) => projectSingleView(rt.replicad, shape, v));
      return {
        ok: true,
        projections,
        diagnostics: [...rt.diagnostics],
        engine: rt.meta,
      };
    } catch (err) {
      return this.toFailure(err);
    } finally {
      owned?.delete();
    }
  }

  /**
   * Computes exact OpenCASCADE B-Rep boolean common interference volumes across assembly occurrences.
   * Each unique definition is built once, placed with an exact orthonormal SE(3) `gp_Trsf`,
   * broad-phase filtered by exact OCCT bounding boxes, and intersected via `shapeA.intersect(shapeB)`.
   */
  async evaluateAssemblyInterference(
    input: BrepAssemblyInterferenceInput,
  ): Promise<BrepAssemblyInterferenceResult | BrepFailureResult> {
    const defShapes = new Map<string, ReplicadShape3D>();
    const placedShapes = new Map<number, { shape: ReplicadShape3D; min: Vec3; max: Vec3 }>();
    try {
      const rt = await this.ensureReplicad();
      rt.replicad.setOC(rt.oc);
      const threshold = input.thresholdMm3 ?? 1e-6;
      if (!Number.isFinite(threshold) || threshold < 0) {
        throw new BrepOperationError(
          createBrepDiagnostic("BREP_INVALID_PARAMS", "error", "Interference volume threshold must be finite and >= 0."),
        );
      }
      if (!input.definitions || typeof input.definitions !== "object" || Array.isArray(input.definitions)) {
        throw new BrepOperationError(
          createBrepDiagnostic("BREP_INVALID_PARAMS", "error", "Assembly definitions map is required."),
        );
      }
      if (!Array.isArray(input.occurrences) || !Array.isArray(input.pairs)) {
        throw new BrepOperationError(
          createBrepDiagnostic("BREP_INVALID_PARAMS", "error", "Assembly occurrences and pairs arrays are required."),
        );
      }
      if (input.occurrences.length > 1024 || input.pairs.length > 10000) {
        throw new BrepOperationError(
          createBrepDiagnostic("BREP_MEMORY_GUARD", "error", "Assembly interference input exceeds size limits."),
        );
      }
      for (const occ of input.occurrences) {
        if (!Object.hasOwn(input.definitions, occ.ref)) {
          throw new BrepOperationError(
            createBrepDiagnostic("BREP_INVALID_PARAMS", "error", `Unknown assembly definition ref: ${occ.ref}`),
          );
        }
      }
      for (const pair of input.pairs) {
        if (
          !Array.isArray(pair) ||
          pair.length !== 2 ||
          !Number.isInteger(pair[0]) ||
          !Number.isInteger(pair[1]) ||
          pair[0] < 0 ||
          pair[1] < 0 ||
          pair[0] >= input.occurrences.length ||
          pair[1] >= input.occurrences.length ||
          pair[0] === pair[1]
        ) {
          throw new BrepOperationError(
            createBrepDiagnostic("BREP_INVALID_PARAMS", "error", "Invalid assembly interference pair indices."),
          );
        }
      }

      const getPlaced = (idx: number) => {
        const cached = placedShapes.get(idx);
        if (cached) return cached;
        const occ = input.occurrences[idx]!;
        let defShape = defShapes.get(occ.ref);
        if (!defShape) {
          defShape = evaluateSolidOp(rt.replicad, input.definitions[occ.ref]!);
          defShapes.set(occ.ref, defShape);
        }
        const shape = applyRigidTransform(rt.oc, rt.replicad, defShape, occ.matrix);
        const bb = shape.boundingBox;
        const [min, max] = (() => {
          try {
            return bb.bounds;
          } finally {
            bb.delete();
          }
        })();
        const entry = {
          shape,
          min: [min[0], min[1], min[2]] as Vec3,
          max: [max[0], max[1], max[2]] as Vec3,
        };
        placedShapes.set(idx, entry);
        return entry;
      };

      const clashes: BrepAssemblyClash[] = [];
      let testedPairCount = 0;
      for (const [idxA, idxB] of input.pairs) {
        const a = getPlaced(idxA);
        const b = getPlaced(idxB);
        // Broad-phase exact OCCT AABB pruning; retain epsilon margin so sub-nm rounding never skips overlaps.
        if (
          a.max[0] <= b.min[0] - 1e-9 || b.max[0] <= a.min[0] - 1e-9 ||
          a.max[1] <= b.min[1] - 1e-9 || b.max[1] <= a.min[1] - 1e-9 ||
          a.max[2] <= b.min[2] - 1e-9 || b.max[2] <= a.min[2] - 1e-9
        ) {
          continue;
        }
        testedPairCount += 1;
        let common: ReplicadShape3D | undefined;
        try {
          common = a.shape.intersect(b.shape);
          const solidCount = countShapeSubEntities(rt.oc, common.wrapped, rt.oc.TopAbs_ShapeEnum.TopAbs_SOLID);
          if (solidCount > 0) {
            const volumeMm3 = rt.replicad.measureVolume(common);
            if (Number.isFinite(volumeMm3) && volumeMm3 > threshold) {
              clashes.push({
                pathA: input.occurrences[idxA]!.path,
                pathB: input.occurrences[idxB]!.path,
                volumeMm3,
              });
            }
          }
        } catch (err) {
          throw new BrepOperationError(
            createBrepDiagnostic("BREP_BOOLEAN_FAILED", "error", `Assembly interference boolean failed: ${String(err)}`),
            { cause: err },
          );
        } finally {
          common?.delete();
        }
      }

      return {
        ok: true,
        clashes,
        pairCount: input.pairs.length,
        testedPairCount,
        diagnostics: [...rt.diagnostics],
        engine: rt.meta,
      };
    } catch (err) {
      return this.toFailure(err);
    } finally {
      for (const entry of placedShapes.values()) entry.shape.delete();
      for (const shape of defShapes.values()) shape.delete();
    }
  }

  /** Releases cached WASM runtime promises so GC can reclaim memory. */
  dispose(): void {
    this.disposed = true;
    this.replicadPromise = null;
    this.occtImportPromise = null;
    this.occtLogs.length = 0;
  }
}
