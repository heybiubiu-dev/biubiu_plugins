import type { PluginMcpToolHandler } from "@biubiu/plugin-sdk";
import {
  detectTier2Promotion,
  normalizeDocumentToMm,
  parseCadDsl,
  verifyCadDocument,
} from "@heybiubiu/cad-dsl";
import { tCad } from "./i18n.js";
import { getTier2AdapterIfVerified, getTier2Status } from "./tier2-bridge.js";
import {
  DEFAULT_CAD_CMYK_COLOR_MAPPINGS,
  type CadImportDiagnostic,
  type CadMesh3D,
  type CadSheetSize,
  type CadStandard,
  type CadViewKind,
} from "./types.js";
import {
  buildSolidViaWasm,
  hasCadWasm,
  importDwgViaWasm,
  invokeCadWasmJson,
  normalizeRustDiagnostics,
  projectViewsViaWasm,
  type RustCadDrawing,
} from "./wasm-bridge.js";

function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, "");
  if (typeof atob === "function") {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const lut = new Uint8Array(128).fill(255);
  for (let i = 0; i < alphabet.length; i += 1) lut[alphabet.charCodeAt(i)] = i;
  const trimmed = clean.replace(/=+$/, "");
  const out = new Uint8Array(Math.floor((trimmed.length * 3) / 4));
  let pos = 0;
  for (let i = 0; i < trimmed.length; i += 4) {
    const a = lut[trimmed.charCodeAt(i)] ?? 0;
    const b = lut[trimmed.charCodeAt(i + 1)] ?? 0;
    const c = i + 2 < trimmed.length ? (lut[trimmed.charCodeAt(i + 2)] ?? 0) : 0;
    const d = i + 3 < trimmed.length ? (lut[trimmed.charCodeAt(i + 3)] ?? 0) : 0;
    out[pos++] = (a << 2) | (b >> 4);
    if (i + 2 < trimmed.length) out[pos++] = ((b & 15) << 4) | (c >> 2);
    if (i + 3 < trimmed.length) out[pos++] = ((c & 3) << 6) | d;
  }
  return out;
}

function asSheetSize(raw: unknown): CadSheetSize {
  return raw === "A4" || raw === "A3" || raw === "A2" || raw === "A1" ? raw : "A3";
}

function asStandard(raw: unknown): CadStandard {
  return raw === "ISO" || raw === "GB" || raw === "ASME" ? raw : "ISO";
}

function extractVariablesMap(rawVars: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!rawVars || typeof rawVars !== "object") return out;
  for (const [k, v] of Object.entries(rawVars as Record<string, unknown>)) {
    if (typeof v === "number" && Number.isFinite(v)) {
      out[k] = v;
    } else if (v && typeof v === "object" && typeof (v as { value?: unknown }).value === "number") {
      out[k] = (v as { value: number }).value;
    }
  }
  return out;
}

export const cadEvalTool: PluginMcpToolHandler = {
  name: "cad_eval",
  async execute(input) {
    const locale = typeof input.locale === "string" ? input.locale : undefined;
    let ast: Record<string, unknown> | undefined;
    if (typeof input.sourceCode === "string" && input.sourceCode.trim()) {
      const parsed = parseCadDsl(input.sourceCode);
      if (!parsed.ok || !parsed.document) {
        return {
          result: {
            ok: false,
            stage: "parse",
            errors: parsed.errors,
          },
        };
      }
      ast = parsed.document;
    } else if (input.ast && typeof input.ast === "object") {
      ast = input.ast as Record<string, unknown>;
    }
    if (!ast) {
      return {
        result: { ok: false, error: "cad_eval requires either ast or sourceCode" },
      };
    }

    const mmDoc = normalizeDocumentToMm(ast);
    const verification = verifyCadDocument(mmDoc, { autoHeal: true });
    const diagnostics: CadImportDiagnostic[] = [];
    const tier2Info = detectTier2Promotion(verification.healedDocument);

    let solid: CadMesh3D | null = null;
    const features = Array.isArray(verification.healedDocument.features)
      ? (verification.healedDocument.features as Array<Record<string, unknown>>)
      : [];
    const numericVars = extractVariablesMap(verification.evaluatedVariables);

    if (tier2Info.required) {
      const check = getTier2AdapterIfVerified(tier2Info.operations.join(", "), locale);
      if (!check.ok) {
        diagnostics.push(check.diagnostic);
      }
    }

    if (features.length > 0 && hasCadWasm()) {
      const tier1Features = features.filter(
        (f) => f.kind !== "fillet" && f.kind !== "chamfer" && f.kind !== "shell" && f.kind !== "draft" && f.kind !== "import_step" && f.kind !== "export_step",
      );
      if (tier1Features.length > 0) {
        solid = buildSolidViaWasm({ features: tier1Features, variables: numericVars });
      }
    }

    const sheets = Array.isArray(verification.healedDocument.sheets)
      ? (verification.healedDocument.sheets as Array<Record<string, unknown>>)
      : [];
    const firstSheet = sheets[0] ?? {};
    const sheetSize = asSheetSize(firstSheet.size);
    const standard = asStandard(firstSheet.standard ?? verification.healedDocument.standard);
    const title = String(verification.healedDocument.title ?? firstSheet.name ?? tCad("sheet.title_default", undefined, locale));
    const scaleRatio = Number(firstSheet.scale ?? 1) || 1;

    let projectedSvg: string | undefined;
    if (solid && hasCadWasm()) {
      const views: CadViewKind[] = Array.isArray(firstSheet.views) && firstSheet.views.length > 0
        ? (firstSheet.views as Array<{ kind?: string }>).map((v) =>
            v.kind === "top" || v.kind === "right" || v.kind === "iso" || v.kind === "section" ? v.kind : "front",
          )
        : ["front", "top", "right", "iso"];
      const proj = projectViewsViaWasm({
        solid,
        views,
        standard,
        sheetSize,
        scaleRatio,
        title,
      });
      projectedSvg = proj.svg;
    }

    const nodeId = typeof input.nodeId === "string" && input.nodeId.trim() ? input.nodeId.trim() : `cad_sheet_${Date.now()}`;
    const ops: Array<Record<string, unknown>> = [
      {
        type: "insert_plugin_node",
        id: nodeId,
        pluginId: "heybiubiu.cad",
        nodeType: "cad_sheet",
        x: 0,
        y: 0,
        props: {
          title,
          sheetNumber: String((firstSheet.titleBlock as { partNumber?: string } | undefined)?.partNumber ?? "CAD-001"),
          sheetSize,
          standard,
          scaleRatio,
          units: "mm",
          ...(solid ? { solid } : {}),
          ...(projectedSvg ? { svgPayload: projectedSvg } : {}),
          features,
          colorMappings: DEFAULT_CAD_CMYK_COLOR_MAPPINGS,
          diagnostics,
          sourceCode: typeof input.sourceCode === "string" ? input.sourceCode : JSON.stringify(ast),
        },
      },
    ];

    return {
      result: {
        ok: true,
        nodeId,
        verification,
        tier2Promotion: tier2Info,
        diagnostics,
        ...(solid
          ? {
              solidMetrics: {
                volumeMm3: solid.volumeMm3,
                surfaceAreaMm2: solid.surfaceAreaMm2,
                isWatertight: solid.isWatertight,
                tier: solid.tier,
                vertexCount: Math.floor(solid.vertices.length / 3),
                triangleCount: Math.floor(solid.indices.length / 3),
              },
            }
          : {}),
      },
      ops,
      changes: [`Evaluated CAD sheet "${title}" (${standard} ${sheetSize})`],
    };
  },
};

export const cadImportDrawingTool: PluginMcpToolHandler = {
  name: "cad_import_drawing",
  async execute(input) {
    const format = String(input.format ?? "").toLowerCase();
    const locale = typeof input.locale === "string" ? input.locale : undefined;

    if (format === "step") {
      const stepText = typeof input.textContent === "string" ? input.textContent : "";
      if (!stepText.trim()) {
        return { result: { ok: false, error: "textContent is required for STEP import" } };
      }
      const tier2 = getTier2AdapterIfVerified("import_step", locale);
      if (tier2.ok) {
        const res = await tier2.adapter.importStep(stepText);
        return {
          result: {
            ok: true,
            format: "step",
            tier: "tier2-occt",
            solid: res.solid,
            metadata: res.metadata,
            diagnostics: res.diagnostics,
          },
        };
      }
      // Graceful Tier-1 fallback: ruststep AST header/structure inspection without fabricating solid
      const astInfo = hasCadWasm()
        ? invokeCadWasmJson<{ ok: true; document: Record<string, unknown> }>("io.parse_step_ast", { step: stepText })
        : { ok: false, note: tCad("wasm.unavailable", undefined, locale) };
      return {
        result: {
          ok: true,
          format: "step",
          tier: "tier1-mit-ast-only",
          metadata: astInfo,
          diagnostics: [tier2.diagnostic],
        },
      };
    }

    if (format === "dxf") {
      const dxfText = typeof input.textContent === "string" ? input.textContent : "";
      if (!dxfText.trim()) {
        return { result: { ok: false, error: "textContent is required for DXF import" } };
      }
      const res = invokeCadWasmJson<{ ok: true; drawing: RustCadDrawing }>("io.import_dxf", { dxf: dxfText });
      const drawing = res.drawing;
      return {
        result: {
          ok: true,
          format: "dxf",
          entityCount: drawing.entities.length,
          layers: drawing.layers ?? [],
          diagnostics: normalizeRustDiagnostics(drawing.diagnostics),
          entities: drawing.entities,
        },
      };
    }

    if (format === "dwg") {
      const b64 = typeof input.dataBase64 === "string" ? input.dataBase64 : "";
      if (!b64) {
        return { result: { ok: false, error: "dataBase64 is required for DWG binary import" } };
      }
      const rawBytes = base64ToBytes(b64);
      const drawing = importDwgViaWasm(rawBytes);
      return {
        result: {
          ok: true,
          format: "dwg",
          byteLength: rawBytes.byteLength,
          entityCount: drawing.entities.length,
          layers: drawing.layers ?? [],
          diagnostics: normalizeRustDiagnostics(drawing.diagnostics),
          entities: drawing.entities,
        },
      };
    }

    return { result: { ok: false, error: `Unsupported format "${format}" (expected dwg, dxf, or step)` } };
  },
};

export const cadSolveSketchTool: PluginMcpToolHandler = {
  name: "cad_solve_sketch",
  async execute(input) {
    const sketch = (input.sketch ?? {}) as Record<string, unknown>;
    const toleranceMm = Number(input.toleranceMm ?? 1e-6);
    const resp = invokeCadWasmJson<{ ok: true; result: Record<string, unknown> }>("solver.solve", {
      ...sketch,
      toleranceMm,
    });
    return {
      result: {
        ok: true,
        ...resp.result,
      },
    };
  },
};

export const cadBuildSolidTool: PluginMcpToolHandler = {
  name: "cad_build_solid",
  async execute(input) {
    const locale = typeof input.locale === "string" ? input.locale : undefined;
    const features = Array.isArray(input.features) ? (input.features as Array<Record<string, unknown>>) : [];
    const variables = extractVariablesMap(input.variables);
    const tierPreference =
      input.tierPreference === "tier1-mit" || input.tierPreference === "tier2-occt"
        ? input.tierPreference
        : "auto";
    const promotion = detectTier2Promotion({ features });
    const diagnostics: CadImportDiagnostic[] = [];

    if ((promotion.required || tierPreference === "tier2-occt") && tierPreference !== "tier1-mit") {
      const tier2 = getTier2AdapterIfVerified(promotion.operations.join(", ") || "tier2-occt", locale);
      if (!tier2.ok) {
        diagnostics.push(tier2.diagnostic);
      } else if (promotion.required) {
        const tier1Only = features.filter(
          (f) => f.kind !== "fillet" && f.kind !== "chamfer" && f.kind !== "shell" && f.kind !== "draft",
        );
        let mesh = tier1Only.length > 0 ? buildSolidViaWasm({ features: tier1Only, variables }) : null;
        for (const f of features) {
          if (f.kind === "fillet" || f.kind === "chamfer" || f.kind === "shell" || f.kind === "draft") {
            mesh = await tier2.adapter.applyOperation({
              kind: f.kind,
              meshOrHandle: mesh,
              params: f,
            });
          }
        }
        if (mesh) {
          return {
            result: { ok: true, solid: mesh, diagnostics, tier2Promotion: promotion },
            ops: [
              {
                type: "insert_plugin_node",
                pluginId: "heybiubiu.cad",
                nodeType: "cad_solid_view",
                x: 0,
                y: 0,
                width: 360,
                height: 280,
                props: { name: String(input.name ?? "Solid Part"), units: "mm", features, variables, mesh, tierPreference },
              },
            ],
          };
        }
      }
    }

    const solid = buildSolidViaWasm({ features, variables });
    return {
      result: {
        ok: true,
        solid,
        diagnostics,
        tier2Promotion: promotion,
      },
      ops: [
        {
          type: "insert_plugin_node",
          pluginId: "heybiubiu.cad",
          nodeType: "cad_solid_view",
          x: 0,
          y: 0,
          width: 360,
          height: 280,
          props: { name: String(input.name ?? "Solid Part"), units: "mm", features, variables, mesh: solid, tierPreference },
        },
      ],
    };
  },
};

export const cadProjectViewsTool: PluginMcpToolHandler = {
  name: "cad_project_views",
  async execute(input) {
    const views: CadViewKind[] = Array.isArray(input.views) && input.views.length > 0
      ? (input.views as CadViewKind[])
      : ["front", "top", "right", "iso"];
    const standard = asStandard(input.standard);
    const sheetSize = asSheetSize(input.sheetSize);
    const scaleRatio = Number(input.scaleRatio ?? 1) || 1;
    const solid = input.solid as CadMesh3D | undefined;
    if (!solid) {
      return { result: { ok: false, error: "cad_project_views requires solid mesh payload" } };
    }
    const projected = projectViewsViaWasm({ solid, views, standard, sheetSize, scaleRatio });
    return {
      result: {
        ok: true,
        ...projected,
        colorMappings: projected.colorMappings ?? DEFAULT_CAD_CMYK_COLOR_MAPPINGS,
      },
    };
  },
};

export const cadInspectBrepTool: PluginMcpToolHandler = {
  name: "cad_inspect_brep",
  async execute(input) {
    const locale = typeof input.locale === "string" ? input.locale : undefined;
    const tier2Status = getTier2Status(locale);
    let stepAst: Record<string, unknown> | null = null;
    if (typeof input.stepText === "string" && input.stepText.trim() && hasCadWasm()) {
      const astRes = invokeCadWasmJson<{ ok: true; document: Record<string, unknown> }>("io.parse_step_ast", { step: input.stepText });
      stepAst = astRes.document;
    }
    const solid = input.solid && typeof input.solid === "object" ? (input.solid as CadMesh3D) : null;
    return {
      result: {
        ok: true,
        tier2Status,
        ...(stepAst ? { stepAst } : {}),
        ...(solid
          ? {
              metrics: {
                volumeMm3: solid.volumeMm3,
                surfaceAreaMm2: solid.surfaceAreaMm2,
                centroid: solid.centroid,
                bbox: solid.bbox,
                isWatertight: solid.isWatertight,
                tier: solid.tier,
              },
            }
          : {}),
      },
    };
  },
};

export const cadCheckRulesTool: PluginMcpToolHandler = {
  name: "cad_check_rules",
  async execute(input) {
    const ast = input.ast;
    if (!ast || typeof ast !== "object") {
      return { result: { ok: false, error: "cad_check_rules requires ast object" } };
    }
    const report = verifyCadDocument(normalizeDocumentToMm(ast), { autoHeal: false });
    return { result: { ok: true, report } };
  },
};

export const CAD_MCP_TOOLS: ReadonlyArray<PluginMcpToolHandler> = [
  cadEvalTool,
  cadImportDrawingTool,
  cadSolveSketchTool,
  cadBuildSolidTool,
  cadProjectViewsTool,
  cadInspectBrepTool,
  cadCheckRulesTool,
];
