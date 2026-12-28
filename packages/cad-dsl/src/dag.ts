import type { CadDocumentAst, SolidFeatureNode } from "./ast.js";

export interface FeatureDagDiagnostic {
  readonly code: "DAG_DUPLICATE_ID" | "DAG_MISSING_DEP" | "DAG_CYCLE" | "DAG_MISSING_SKETCH";
  readonly message: string;
  readonly featureId: string;
  readonly refId?: string;
}

export interface FeatureDagSortResult {
  readonly sorted: SolidFeatureNode[];
  readonly orderIds: string[];
  readonly diagnostics: FeatureDagDiagnostic[];
}

export type Tier2TriggerOperation =
  | "fillet"
  | "chamfer"
  | "shell"
  | "draft"
  | "importStep"
  | "exportStep"
  | "importIges"
  | "exportIges"
  | "brepExact";

export interface Tier2PromotionReason {
  readonly featureId: string;
  readonly operation: Tier2TriggerOperation;
  readonly featureKind: SolidFeatureNode["kind"];
  readonly suppressed: boolean;
  readonly message: string;
}

export interface Tier2PromotionResult {
  readonly required: boolean;
  readonly tier: "tier1" | "tier2";
  readonly operations: Tier2TriggerOperation[];
  readonly featureIds: string[];
  readonly reasons: Tier2PromotionReason[];
  readonly suppressedReasons: Tier2PromotionReason[];
}

export function collectImplicitFeatureDeps(feature: SolidFeatureNode): string[] {
  const deps = new Set<string>(feature.dependsOn);
  if (feature.targetFeatureId) deps.add(feature.targetFeatureId);
  if (feature.toolFeatureIds) {
    for (const id of feature.toolFeatureIds) deps.add(id);
  }
  return [...deps];
}

export function sortFeatureTimeline(
  features: readonly SolidFeatureNode[],
  validSketchIds?: ReadonlySet<string>,
): FeatureDagSortResult {
  const diagnostics: FeatureDagDiagnostic[] = [];
  const byId = new Map<string, SolidFeatureNode>();

  for (const f of features) {
    if (byId.has(f.id)) {
      diagnostics.push({
        code: "DAG_DUPLICATE_ID",
        message: `Duplicate solid feature id "${f.id}"`,
        featureId: f.id,
      });
    } else {
      byId.set(f.id, f);
    }
  }

  for (const f of byId.values()) {
    for (const dep of collectImplicitFeatureDeps(f)) {
      if (!byId.has(dep)) {
        diagnostics.push({
          code: "DAG_MISSING_DEP",
          message: `Feature "${f.id}" references missing dependency "${dep}"`,
          featureId: f.id,
          refId: dep,
        });
      }
    }
    if (validSketchIds !== undefined) {
      if (f.sketchId && !validSketchIds.has(f.sketchId)) {
        diagnostics.push({
          code: "DAG_MISSING_SKETCH",
          message: `Feature "${f.id}" references missing sketch "${f.sketchId}"`,
          featureId: f.id,
          refId: f.sketchId,
        });
      }
      if (f.pathSketchId && !validSketchIds.has(f.pathSketchId)) {
        diagnostics.push({
          code: "DAG_MISSING_SKETCH",
          message: `Feature "${f.id}" references missing path sketch "${f.pathSketchId}"`,
          featureId: f.id,
          refId: f.pathSketchId,
        });
      }
    }
  }

  const visitState = new Map<string, 0 | 1 | 2>();
  const sorted: SolidFeatureNode[] = [];
  const cyclicIds = new Set<string>();

  const dfs = (id: string, stack: string[]): void => {
    const state = visitState.get(id) ?? 0;
    if (state === 2) return;
    if (state === 1) {
      const start = stack.indexOf(id);
      const cycle = start >= 0 ? stack.slice(start).concat(id) : [id];
      for (const c of cycle) cyclicIds.add(c);
      diagnostics.push({
        code: "DAG_CYCLE",
        message: `Cycle in 3D feature timeline DAG: ${cycle.join(" -> ")}`,
        featureId: id,
      });
      return;
    }
    const node = byId.get(id);
    if (!node) return;
    visitState.set(id, 1);
    stack.push(id);
    for (const dep of collectImplicitFeatureDeps(node)) {
      if (byId.has(dep)) dfs(dep, stack);
    }
    stack.pop();
    visitState.set(id, 2);
    sorted.push(node);
  };

  for (const id of byId.keys()) {
    dfs(id, []);
  }

  return {
    sorted,
    orderIds: sorted.filter((f) => !cyclicIds.has(f.id)).map((f) => f.id),
    diagnostics,
  };
}

export function getDownstreamFeatureIds(
  features: readonly SolidFeatureNode[],
  changedFeatureId: string,
): string[] {
  const dependents = new Map<string, string[]>();
  for (const f of features) {
    for (const dep of collectImplicitFeatureDeps(f)) {
      const list = dependents.get(dep) ?? [];
      list.push(f.id);
      dependents.set(dep, list);
    }
  }

  const visited = new Set<string>();
  const queue: string[] = [changedFeatureId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const next of dependents.get(cur) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return [...visited];
}

function mapFeatureToTier2Op(feature: SolidFeatureNode): Tier2TriggerOperation | undefined {
  switch (feature.kind) {
    case "fillet":
      return "fillet";
    case "chamfer":
      return "chamfer";
    case "shell":
      return "shell";
    case "draft":
      return "draft";
    case "import_step":
      return "importStep";
    case "export_step":
      return "exportStep";
    case "import_iges":
      return "importIges";
    case "export_iges":
      return "exportIges";
    default:
      return feature.precision === "brep_exact" ? "brepExact" : undefined;
  }
}

export function detectTier2Promotion(
  input: Pick<CadDocumentAst, "features"> | readonly SolidFeatureNode[],
): Tier2PromotionResult {
  const features = Array.isArray(input) ? input : (input as Pick<CadDocumentAst, "features">).features;
  const reasons: Tier2PromotionReason[] = [];
  const suppressedReasons: Tier2PromotionReason[] = [];
  const ops = new Set<Tier2TriggerOperation>();
  const featureIds: string[] = [];

  for (const f of features) {
    const op = mapFeatureToTier2Op(f);
    if (op === undefined) continue;
    const reason: Tier2PromotionReason = {
      featureId: f.id,
      operation: op,
      featureKind: f.kind,
      suppressed: Boolean(f.suppressed),
      message: `Feature "${f.id}" (${f.kind}) requires Tier-2 exact B-Rep OCCT kernel (${op})`,
    };
    if (f.suppressed) {
      suppressedReasons.push(reason);
    } else {
      reasons.push(reason);
      ops.add(op);
      featureIds.push(f.id);
    }
  }

  return {
    required: reasons.length > 0,
    tier: reasons.length > 0 ? "tier2" : "tier1",
    operations: [...ops],
    featureIds,
    reasons,
    suppressedReasons,
  };
}
