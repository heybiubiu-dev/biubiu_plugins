// SPDX-License-Identifier: MIT
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { engineeringCases } from "./cad-engineering-cases.mjs";
import { resolveBiubiuHostRoot } from "../../../scripts/resolve-host-root.mjs";
const HOST_ROOT = resolveBiubiuHostRoot(path.dirname(fileURLToPath(import.meta.url)));
const { PluginHost } = await import(
  pathToFileURL(path.join(HOST_ROOT, "packages/plugin-host/dist/index.js"))
);
const stateDir = fs.mkdtempSync(path.resolve(".temp/cad/installed-"));
const host = new PluginHost({ stateDir });
const pkg = path.resolve("heybiubiu-cad-0.1.1.biupkg");
console.log("state", stateDir);
try {
  await host.init();
  await host.installBiupkg(pkg, {
    expectedSha256: fs
      .readFileSync(pkg + ".sha256", "utf8")
      .trim()
      .split(/\s/)[0],
  });
  await engineeringCases(
    (tool, input, document = { children: [] }) =>
      host.invokePluginMcpTool("heybiubiu.cad", tool, input, {
        document,
        resolvedVariables: {},
        unitConfig: { unit: "mm", scaleRatio: 1 },
      }),
    path.join(stateDir, "results"),
  );
} finally {
  await host.dispose();
}
