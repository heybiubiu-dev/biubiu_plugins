import { unpackSource } from "./source-code.js";
import { authoredRoots } from "./document-roots.js";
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
  sourceCode?: string;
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
  for (const roots of authoredRoots(doc)) walk(roots);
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
        const compactedTier2 =
          Array.isArray(props.features) && props.features.length > 0 &&
          props.metrics && typeof props.metrics === "object" &&
          (props.metrics as Record<string, unknown>).tier === "tier2-occt"
            ? props.metrics
            : undefined;
        const solid = (props.features === undefined ? props.solid ?? props.metrics : resolveNodeMesh(props) ?? compactedTier2) as CadMesh3D | undefined;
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
        const compactedTier2 =
          Array.isArray(props.features) && props.features.length > 0 &&
          props.metrics && typeof props.metrics === "object" &&
          (props.metrics as Record<string, unknown>).tier === "tier2-occt"
            ? props.metrics
            : undefined;
        const mesh = (props.features === undefined && props.assembly===undefined ? props.mesh ?? props.metrics : resolveNodeMesh(props) ?? compactedTier2) as CadMesh3D | undefined;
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
          if (promo.required && !tier2Status.available && !mesh?.exactRecipe) {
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
      const source = n.sourceCode ?? props.sourceCode;
      if (typeof source === "string") {
        try {
          const raw = unpackSource(source);
          if (!raw.trimStart().startsWith("{")) continue;
          const parsedAst = JSON.parse(raw) as Record<string, unknown>;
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
          findings.push({ rule:"CAD_SOURCE_INVALID", severity:"error", nodeId:n.id, message:tCad("lint.source_invalid") });
        }
      }
    }

    return { findings };
  },
};
