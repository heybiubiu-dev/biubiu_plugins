// SPDX-License-Identifier: MIT
import type { PluginMcpToolHandler } from "@biubiu/plugin-sdk";
import { sameJsonValue } from "@heybiubiu/cad-dsl";
import { unpackSource } from "./source-code.js";

type Obj = Record<string, unknown>;
const record = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const literal = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
function fail(code: string): never {
  throw Error("CAD_LINK_" + code);
}
function roots(doc: unknown) {
  if (!record(doc)) fail("DOCUMENT");
  const pages = Array.isArray(doc.pages) && doc.pages.length ? doc.pages : [doc];
  const byId = new Map<string, { node: Obj; pageId?: string }>();
  for (const page of pages) {
    if (!record(page) || !Array.isArray(page.children)) fail("PAGE");
    const pageId = page === doc ? undefined : page.id;
    if (page !== doc && (typeof pageId !== "string" || !pageId.trim())) fail("PAGE_ID");
    for (const n of page.children) {
      if (!record(n) || typeof n.id !== "string") continue;
      if (byId.has(n.id)) fail("DUPLICATE_ID");
      byId.set(n.id, { node: n, ...(typeof pageId === "string" && { pageId }) });
    }
  }
  return byId;
}
function props(n: unknown) {
  if (
    !record(n) ||
    n.type !== "plugin_node" ||
    n.pluginId !== "heybiubiu.cad" ||
    n.nodeType !== "cad_sheet" ||
    !record(n.props)
  )
    fail("SHEET");
  return n.props;
}
function canonical(p: Obj) {
  const { partId, ...rest } = p;
  return JSON.parse(JSON.stringify(rest));
}

// Only structured cad_eval documents. Rebuild and compare the *old* revision
// first: a stale or independently edited sheet must never be overwritten.
export function linkedEditTool(evaluate: PluginMcpToolHandler): PluginMcpToolHandler {
  return {
    name: "cad_edit_part",
    async execute(input, context) {
      try {
        if (
          !record(input) ||
          Object.keys(input).some((k) => !["nodeId", "featureId", "field", "expectedMm", "valueMm"].includes(k))
        )
          fail("INPUT");
        const { nodeId, featureId, field, expectedMm, valueMm } = input;
        if (
          typeof nodeId !== "string" ||
          !nodeId.trim() ||
          typeof featureId !== "string" ||
          !featureId.trim() ||
          typeof field !== "string" ||
          !["width", "height", "depth", "radius"].includes(field) ||
          !literal(expectedMm) ||
          !literal(valueMm) ||
          valueMm === expectedMm ||
          valueMm <= 0
        )
          fail("INPUT");
        const nodes = roots(context.document);
        const { partId, sourceCode } = props(nodes.get(nodeId)?.node);
        if (typeof partId !== "string" || !partId || typeof sourceCode !== "string") fail("SOURCE");
        const raw = unpackSource(sourceCode);
        if (!raw.trimStart().startsWith("{")) fail("REQUIRES_AST");
        const ast = JSON.parse(raw);
        if (
          !record(ast) ||
          ast.unit !== "mm" ||
          !Array.isArray(ast.features) ||
          !Array.isArray(ast.sheets) ||
          ast.sheets.length < 2
        )
          fail("AST");
        const members = [...nodes.values()].filter(
          ({ node }) => record(node.props) && node.props.partId === partId,
        );
        if (members.length !== ast.sheets.length) fail("GROUP");
        const hits = ast.features.filter((f) => record(f) && f.id === featureId);
        const feature = hits[0];
        if (
          hits.length !== 1 ||
          !record(feature) ||
          !Object.hasOwn(feature, field) ||
          feature[field] !== expectedMm ||
          !(
            (feature.kind === "box" && field !== "radius") ||
            (feature.kind === "cylinder" && (field === "height" || field === "radius")) ||
            (feature.kind === "sphere" && field === "radius")
          )
        )
          fail("STALE_DIMENSION");
        const baseline = await evaluate.execute({ ast, nodeId }, context);
        if (!record(baseline.result) || !baseline.result.ok || baseline.ops?.length !== members.length)
          fail("BASELINE");
        const targets = baseline.ops.map((op) => {
          const generated = op.node;
          if (!record(generated) || typeof generated.id !== "string") fail("REPLAY");
          const target = nodes.get(generated.id);
          if (!target || target.node.locked === true) fail("MISSING_OR_LOCKED");
          const live = props(target.node);
          if (
            live.partId !== partId ||
            live.sourceCode !== sourceCode ||
            !sameJsonValue(canonical(live), canonical(props(generated)))
          )
            fail("DIVERGED");
          return target;
        });
        feature[field] = valueMm;
        const revised = await evaluate.execute({ ast, nodeId }, context);
        if (!record(revised.result) || !revised.result.ok || revised.ops?.length !== targets.length)
          fail("REBUILD");
        // update_node merges props: refuse shape changes that would retain a stale cache.
        const ops = revised.ops.map((op, i) => {
          const next = op.node,
            { node, pageId } = targets[i]!;
          if (!record(next) || next.id !== node.id || !Array.isArray(next.fallback) || !next.fallback.length)
            fail("REPLAY");
          const fresh = props(next);
          if (Object.keys(props(node)).some((key) => !Object.hasOwn(fresh, key))) fail("PROP_REMOVAL");
          return {
            type: "update_node",
            nodeId: node.id,
            ...(pageId && { pageId }),
            patch: { props: { ...fresh, partId }, fallback: next.fallback },
          };
        });
        return {
          result: {
            ok: true,
            partId,
            nodeIds: ops.map((op) => op.nodeId),
            featureId,
            field,
            expectedMm,
            valueMm,
            solidMetrics: revised.result.solidMetrics,
            diagnostics: revised.result.diagnostics,
          },
          ops,
          changes: revised.changes,
        };
      } catch (e) {
        return { result: { ok: false, error: e instanceof Error ? e.message : "CAD_LINK_FAILED" } };
      }
    },
  };
}
