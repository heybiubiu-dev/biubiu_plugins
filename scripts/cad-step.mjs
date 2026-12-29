#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Trusted Node entry point. Input is DSL/STEP text, never a module or a command.
import { open, readFile, stat } from "node:fs/promises";
import { withInstalledCad } from "./cad-local-host.mjs";
import path from "node:path";
import { createOcctCompanions } from "../packages/cad-brep-occt/dist/companion.js";

const [source, dest, ...extra] = process.argv.slice(2);
const extension = /\.(step|stp)$/i;
if (!source || extra.length || (dest ? !extension.test(dest) : !extension.test(source))) {
  throw Error("Usage: node scripts/cad-step.mjs input.dsl new.step | input.step");
}
const info = await stat(source);
if (!info.isFile() || info.size > 4 * 1024 * 1024) throw Error("INVALID_INPUT_SIZE");
const text = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(source));
await withInstalledCad(createOcctCompanions(), async (host) => {
  const ctx = { document: { children: [] }, resolvedVariables: {} };
  async function run(name, input) {
    const out = await host.invokePluginMcpTool("heybiubiu.cad", name, input, ctx);
    if (!out.result.ok) throw Error(out.result.error ?? out.result.stage ?? "CAD_FAILED");
    return out;
  }
  async function inspect(textContent) {
    const { result } = await run("cad_import_drawing", { format: "step", textContent });
    if (result.tier !== "tier2-occt" || !result.solid?.isWatertight) throw Error("EXACT_STEP_REQUIRED");
    const { bbox, volumeMm3, surfaceAreaMm2 } = result.solid;
    return { bbox, volumeMm3, surfaceAreaMm2, wasmSha256: result.metadata.wasmSha256 };
  }

  if (!dest) console.log(JSON.stringify(await inspect(text), null, 2));
  else {
    const out = await run("cad_eval", { sourceCode: text });
    if (out.result.solidMetrics?.tier !== "tier2-occt") throw Error("EXACT_TIMELINE_REQUIRED");
    const nodes = out.ops.map((op) => op.node);
    const { content } = await host.exportWithPlugin("heybiubiu.cad", "cad-step", {
      ...ctx,
      document: { children: nodes },
    });
    const reopened = await inspect(content);
    const expected = out.result.solidMetrics;
    for (const key of ["volumeMm3", "surfaceAreaMm2"]) {
      if (!(Math.abs(reopened[key] - expected[key]) <= expected[key] * 1e-6)) throw Error("STEP_REOPEN_MISMATCH");
    }
    const output = await open(dest, "wx");
    try {
      await output.writeFile(content);
      await output.sync();
    } finally {
      await output.close();
    }
    console.log(JSON.stringify({ file: path.resolve(dest), schema: "AP242", ...reopened }, null, 2));
  }
});
