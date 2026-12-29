#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Trusted local stdio host, not a network service. Only the operator wires the kernel.
import { sdk, withInstalledCad } from "./cad-local-host.mjs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createOcctCompanions } from "../packages/cad-brep-occt/dist/companion.js";

await withInstalledCad(
  undefined,
  async () => {
    const { startHeadlessMcpStdioServer } = await import(
      pathToFileURL(path.join(sdk, "packages/headless-core/dist/mcp-stdio.js"))
    );
    const server = startHeadlessMcpStdioServer({
      sessionAllowedPluginIds: ["heybiubiu.cad"],
      companions: createOcctCompanions(),
    });
    await server.closed;
  },
  { stdio: true },
);
