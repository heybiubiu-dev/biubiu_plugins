// SPDX-License-Identifier: MIT
// Trusted, opt-in application entry. Not part of the guest .biupkg.
// Pass this file to the local development Electron executable.
const path = require("node:path");
const { resolveBiubiuHostRoot } = require("../../../scripts/resolve-host-root.cjs");
const root = resolveBiubiuHostRoot(__dirname);
const desktop = path.join(root, "apps/desktop/dist-electron");
if (!process.versions.electron || process.type !== "browser") throw Error("ELECTRON_MAIN_REQUIRED");
const { configureDesktopCompanions } = require(path.join(desktop, "lib/desktop-companions.js"));
const id = "heybiubiu.cad";
let provider;
configureDesktopCompanions(
  new Map([
    [
      id,
      async (request, signal) => {
        provider ??= import("../packages/cad-brep-occt/dist/companion.js").then((m) =>
          m.createOcctCompanions().get(id),
        );
        const handle = await provider;
        if (!handle) throw Error("COMPANION_UNAVAILABLE");
        return handle(request, signal);
      },
    ],
  ]),
);
require(path.join(desktop, "main.js"));
