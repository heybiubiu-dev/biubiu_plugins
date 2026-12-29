// SPDX-License-Identifier: MIT
// Trusted, process-local operator entries only. Never resolve companion modules from a drawing.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveBiubiuHostRoot } from "../../../scripts/resolve-host-root.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
export const sdk = resolveBiubiuHostRoot(root);
const pkg = path.join(root, "heybiubiu-cad-0.1.0.biupkg");
const tmp = path.join(root, ".temp", "cad");

export async function withInstalledCad(companions, run, { stdio = false } = {}) {
  const expectedSha256 = (await fs.readFile(pkg + ".sha256", "utf8")).trim().split(/\s/)[0];
  if (!/^[a-f0-9]{64}$/i.test(expectedSha256)) throw Error("INVALID_CAD_PACKAGE_DIGEST");
  await fs.mkdir(tmp, { recursive: true });
  const stateDir = await fs.mkdtemp(path.join(tmp, "local-"));
  try {
    if (stdio) process.env.BIUBIU_PLUGINS_STATE_DIR = stateDir;
    const { PluginHost } = await import(pathToFileURL(path.join(sdk, "packages/plugin-host/dist/index.js")));
    const host = new PluginHost({ stateDir, companions });
    try {
      await host.init();
      await host.installBiupkg(pkg, { expectedSha256 });
      if (!stdio) return await run(host);
    } finally {
      await host.dispose();
    }
    // The stdio server will reopen the same installed package via the headless runtime.
    return await run();
  } finally {
    const parent = await fs.realpath(tmp);
    const resolved = await fs.realpath(stateDir);
    if (
      resolved !== path.join(parent, path.basename(stateDir)) ||
      !/^local-[a-z0-9]{6}$/i.test(path.basename(stateDir))
    )
      throw Error("UNEXPECTED_CAD_STATE_PATH");
    await fs.rm(stateDir, { recursive: true, maxRetries: 3 });
  }
}
