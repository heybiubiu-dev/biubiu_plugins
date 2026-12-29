// SPDX-License-Identifier: LGPL-2.1-only WITH OCCT-exception-1.0
// Build a separate, replaceable web companion, never part of the MIT plugin.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TIER2_OCCT_PROVENANCE } from "../packages/cad-brep-occt/dist/types.js";
export async function webOcctAssets(hostRoot) {
  const root = fileURLToPath(new URL("../packages/cad-brep-occt/", import.meta.url));
  const local = createRequire(path.join(root, "package.json"));
  const desktop = createRequire(path.join(hostRoot, "apps/desktop/package.json"));
  const esbuild = createRequire(desktop.resolve("vite"))("esbuild");
  const wasm = readFileSync(
    path.join(path.dirname(local.resolve("replicad-opencascadejs")), "replicad_single.wasm"),
  );
  if (createHash("sha256").update(wasm).digest("hex") !== TIER2_OCCT_PROVENANCE.replicadOcct.sha256)
    throw Error("OCCT_INTEGRITY");
  const { outputFiles } = await esbuild.build({
    absWorkingDir: root,
    entryPoints: ["dist/web-occt-worker.js"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2022",
    external: ["fs", "path", "crypto", "module", "worker_threads", "node:*"],
  });
  return new Map([
    ["/occt/web-companion.js", readFileSync(path.join(root, "dist/web-companion.js"))],
    ["/occt/web-occt-worker.js", outputFiles[0].contents],
    ["/occt/replicad_single.wasm", wasm],
  ]);
}
