import { resolveNodeMesh } from "./wasm-bridge.js";
import type { DomainLintContribution, DomainLintFinding } from "@biubiu/plugin-sdk";
import { detectTier2Promotion, verifyCadDocument } from "@heybiubiu/cad-dsl";
import { tCad } from "./i18n.js";
import { getTier2Status } from "./tier2-bridge.js";
import { sheetDimensions, type CadMesh3D, type CadSheetSize } from "./types.js";

interface WalkNode {
  id: string;
  type: string;
  nodeType?: string;
  pluginId?: string;
  width?: number;
  height?: number;
  props?: Record<string, unknown>;
}

function collectNodes(doc: unknown): WalkNode[] {
  const out: WalkNode[] = [];
  const seen = new Set<object>();
  const walk = (list: unknown[]) => {
    for (const item of list) {
      if (!item || typeof item !== "object" || seen.has(item)) continue;
      seen.add(item);
      const n = item as WalkNode & { children?: unknown[] };
      out.push(n);
      if (Array.isArray(n.children)) walk(n.children);
    }
  };
  const root = doc && typeof doc === "object" ? (doc as { pages?: unknown[]; children?: unknown[] }) : {};
  if (Array.isArray(root.pages)) {
    for (const p of root.pages) {
      if (p && typeof p === "object" && Array.isArray((p as { children?: unknown[] }).children)) {
        walk((p as { children: unknown[] }).children);
      }
    }
  }
  if (Array.isArray(root.children)) walk(root.children);
  return out;
}

export const cadLint: DomainLintContribution = {
  async runLint(doc, unitSystem) {
    const findings: DomainLintFinding[] = [];
    const nodes = collectNodes(doc);
    const tier2Status = getTier2Status();

    for (const n of nodes) {
      if (n.type !== "plugin_node" || (n.pluginId && n.pluginId !== "heybiubiu.cad")) continue;
      const props = n.props ?? {};

      if (n.nodeType === "cad_sheet") {
        const sizeKey = (props.sheetSize as CadSheetSize) || "A3";
        const [defW, defH] = sheetDimensions(sizeKey, props.orientation === "portrait" ? "portrait" : "landscape");
        const w = Number(n.width ?? defW);
        const h = Number(n.height ?? defH);
        if (w < 100 || h < 100) {
          findings.push({
            rule: "cad-sheet-min-dimensions",
            severity: "error",
            nodeId: n.id,
            message: tCad("lint.sheet_min_size", { w, h }),
            unit: unitSystem.unit,
            scaleRatio: unitSystem.scaleRatio,
          });
        }
        const solid = (props.features === undefined ? props.solid ?? props.metrics : resolveNodeMesh(props)) as CadMesh3D | undefined;
        if (solid) {
          if (!solid.isWatertight) {
            findings.push({
              rule: "cad-solid-watertight",
              severity: "error",
              nodeId: n.id,
              message: tCad("lint.solid_not_watertight", { id: n.id }),
            });
          }
          if (solid.volumeMm3 <= 0) {
            findings.push({
              rule: "cad-solid-volume",
              severity: "error",
              nodeId: n.id,
              message: tCad("lint.solid_nonpositive_volume", { id: n.id, volume: solid.volumeMm3 }),
            });
          }
        }
      }

      if (n.nodeType === "cad_sketch") {
        if (props.dofStatus === "over_constrained") {
          const conflicts = Array.isArray(props.conflictIds) ? props.conflictIds.join(", ") : "unknown";
          findings.push({
            rule: "cad-sketch-overconstrained",
            severity: "error",
            nodeId: n.id,
            message: tCad("lint.sketch_overconstrained", { id: n.id, conflicts }),
          });
        }
        if (typeof props.residualMm === "number" && props.residualMm > 1e-6) {
          findings.push({
            rule: "cad-sketch-residual",
            severity: "error",
            nodeId: n.id,
            message: tCad("lint.sketch_residual", { residual: props.residualMm.toExponential(2) }),
          });
        }
      }

      if (n.nodeType === "cad_solid_view") {
        const mesh = (props.features === undefined ? props.mesh ?? props.metrics : resolveNodeMesh(props)) as CadMesh3D | undefined;
        if (mesh) {
          if (!mesh.isWatertight) {
            findings.push({
              rule: "cad-solid-watertight",
              severity: "error",
              nodeId: n.id,
              message: tCad("lint.solid_not_watertight", { id: n.id }),
            });
          }
          if (mesh.volumeMm3 <= 0) {
            findings.push({
              rule: "cad-solid-volume",
              severity: "error",
              nodeId: n.id,
              message: tCad("lint.solid_nonpositive_volume", { id: n.id, volume: mesh.volumeMm3 }),
            });
          }
        }
        if (Array.isArray(props.features) && props.features.length > 0) {
          const promo = detectTier2Promotion({ features: props.features });
          if (promo.required && !tier2Status.available) {
            findings.push({
              rule: "cad-tier2-required",
              severity: "warn",
              nodeId: n.id,
              message: tCad("lint.tier2_required", { feature: promo.operations.join(", ") }),
            });
          }
        }
      }

      // Run full 3-layer @heybiubiu/cad-dsl verification gate when JSON source AST is attached
      if (typeof props.sourceCode === "string" && props.sourceCode.trim().startsWith("{")) {
        try {
          const parsedAst = JSON.parse(props.sourceCode) as Record<string, unknown>;
          if (parsedAst && parsedAst.schemaVersion === 1) {
            const report = verifyCadDocument(parsedAst, { autoHeal: false });
            for (const issue of report.issues) {
              findings.push({
                rule: issue.code,
                severity: issue.severity === "error" ? "error" : issue.severity === "warning" ? "warn" : "info",
                nodeId: issue.entityId ?? issue.featureId ?? n.id,
                message: issue.message,
              });
            }
          }
        } catch {
          // Non-JSON DSL text is parsed by cad_eval, not JSON.parse
        }
      }
    }

    return { findings };
  },
};
