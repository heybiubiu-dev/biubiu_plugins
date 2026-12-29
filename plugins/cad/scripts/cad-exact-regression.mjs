#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { createOcctCompanions } from "../packages/cad-brep-occt/dist/companion.js";
import { resolveBiubiuHostRoot } from "../../../scripts/resolve-host-root.mjs";
const HOST_ROOT = resolveBiubiuHostRoot(path.dirname(fileURLToPath(import.meta.url)));
const { PluginHost } = await import(
  pathToFileURL(path.join(HOST_ROOT, "packages/plugin-host/dist/index.js"))
);
const options = { builtinPluginDirs: [path.resolve("packages/plugin-cad")] };
const companions = createOcctCompanions();
const host = new PluginHost({ ...options, companions });
const context = { document: { children: [] }, resolvedVariables: {} };
const run = (name, input) =>
  host
    .getMcpToolDescriptors()
    .find((t) => t.name.endsWith("__" + name))
    .execute(input, context);
const evaluate = (r) =>
  run("cad_eval", {
    sourceCode: `box stock width=60 depth=30 height=40 center=[0,0,0]
fillet round target=stock radius=${r} edges=vertical
sheet sh views=[front,top]`,
  });
const exportStep = (n) =>
  host.exportWithPlugin("heybiubiu.cad", "cad-step", { ...context, document: { children: [n] } });
try {
  await host.init();
  let stepText;
  const checkStatus = await run("cad_inspect_brep", { checkTier2: true });
  assert.equal(checkStatus.result.tier2Status.available, true);
  for (const r of [3, 5]) {
    const start = performance.now();
    const expected = 60 * 30 * 40 - (4 - Math.PI) * r * r * 40;
    function check(solid) {
      assert.equal(solid.tier, "tier2-occt");
      assert.ok(solid.isWatertight);
      assert.ok(Math.abs(solid.volumeMm3 - expected) < expected * 1e-6, String(solid.volumeMm3));
    }
    const out = await evaluate(r);
    assert.ok(out.result.ok, JSON.stringify(out.result).slice(0, 550));
    check(out.result.solidMetrics);
    const n = out.ops[0].node;
    const compiled = await host.compilePluginNode(n.pluginId, n);
    assert.ok(compiled.ok && !compiled.fallbackUsed, compiled.error);
    const built = await run("cad_build_solid", { features: n.props.features });
    assert.ok(built.result.ok, JSON.stringify(built.result).slice(0, 350));
    check(built.result.solid);
    const step = await exportStep(n);
    stepText = step.content;
    assert.match(step.content, /AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF/);
    assert.match(step.content, /MANIFOLD_SOLID_BREP/);
    const re = await run("cad_import_drawing", { format: "step", textContent: step.content });
    assert.ok(re.result.ok, JSON.stringify(re.result).slice(0, 350));
    check(re.result.solid);
    console.log({
      r,
      mm3: out.result.solidMetrics.volumeMm3,
      roundTrip: re.result.solid.volumeMm3,
      bytes: step.content.length,
      ms: Math.round(performance.now() - start),
    });
    const stale = structuredClone(n);
    stale.props.features[1].radius = r + 1;
    await assert.rejects(exportStep(stale), /BREP_STALE_PREVIEW/);
  }
  const stock = { id: "stock", kind: "box", width: 60, depth: 30, height: 40, center: [1, 2, 3], dependsOn: [] };
  for (const [finish, expected] of [
    [{ kind: "chamfer", distance: 2, edgeSelector: "vertical" }, 72000 - 4 * 2 * 40],
    [{ kind: "shell", thickness: 2, faceSelector: "top" }, 72000 - 56 * 26 * 38],
  ]) {
    const built = await run("cad_build_solid", {
      features: [stock, { ...finish, id: "finish", targetFeatureId: "stock", dependsOn: ["stock"] }],
    });
    assert.ok(built.result.ok, JSON.stringify(built.result).slice(0, 300));
    assert.ok(Math.abs(built.result.solid.volumeMm3 - expected) < 1e-6);
    const step = await exportStep(built.ops[0].node);
    const imported = await run("cad_import_drawing", { format: "step", textContent: step.content });
    assert.ok(imported.result.ok, JSON.stringify(imported.result).slice(0, 300));
    const solid = imported.result.solid;
    assert.ok(Math.abs(solid.volumeMm3 - expected) < 1e-5);
    console.log(finish.kind, solid.volumeMm3, solid.bbox);
    assert.deepEqual(solid.bbox, { min: [-29, -13, -17], max: [31, 17, 23] });
  }
  const handler = companions.get("heybiubiu.cad");
  companions.set("heybiubiu.cad", async (raw) => {
    const body = JSON.parse(await handler(raw));
    body.meta.wasmSha256 = "bad";
    return JSON.stringify(body);
  });
  const bad = await evaluate(3);
  assert.equal(bad.result.ok, false);
  assert.match(bad.result.error, /BREP_IDENTITY_MISMATCH/);
  assert.equal(bad.ops?.length ?? 0, 0);
  companions.clear();
  const missing = await evaluate(3);
  assert.equal(missing.result.ok, false);
  assert.equal(missing.result.stage, "tier2");
  assert.ok(missing.result.diagnostics.length);
  const ast = await run("cad_import_drawing", { format: "step", textContent: stepText });
  assert.equal(ast.result.tier, "tier1-mit-ast-only");
} finally {
  await host.dispose();
}
