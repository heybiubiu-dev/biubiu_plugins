#!/usr/bin/env node
// SPDX-License-Identifier: LGPL-2.1-only WITH OCCT-exception-1.0
// Stages a standalone, physically isolated LGPL-2.1 OCCT companion pack (Node + Web)
// matching the host-managed companion.json v1 schema. Never enters MIT .biupkg archives.
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { resolveBiubiuHostRoot } from "../../../scripts/resolve-host-root.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const occtPkgRoot = path.join(repoRoot, "packages/cad-brep-occt");
const packDirName = "heybiubiu-cad-occt";

const args = process.argv.slice(2);
function getFlagValue(flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}
const hasFlag = (flag) => args.includes(flag);

const hostRoot = resolveBiubiuHostRoot(repoRoot, getFlagValue("--host-root"));
const customOut = getFlagValue("--out");
const stageAll = hasFlag("--all");
const stageDesktop = stageAll || hasFlag("--desktop");
const stageWeb = stageAll || hasFlag("--web");
const stageUser = stageAll || hasFlag("--user");

if (!customOut && !stageDesktop && !stageWeb && !stageUser) {
  console.error(
    "Usage: node scripts/stage-occt-companion.mjs [--out <dir>] [--desktop] [--web] [--user] [--all] [--host-root <path>]",
  );
  process.exit(1);
}

const { TIER2_OCCT_PROVENANCE } = await import(
  new URL("../packages/cad-brep-occt/dist/types.js", import.meta.url)
);

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function resolveEsbuild() {
  const desktopRequire = createRequire(path.join(hostRoot, "apps/desktop/package.json"));
  const vitePath = desktopRequire.resolve("vite");
  const viteRequire = createRequire(vitePath);
  return viteRequire("esbuild");
}

async function buildPackFiles() {
  const localRequire = createRequire(path.join(occtPkgRoot, "package.json"));
  const esbuild = resolveEsbuild();

  const replicadWasmPath = path.join(
    path.dirname(localRequire.resolve("replicad-opencascadejs")),
    TIER2_OCCT_PROVENANCE.replicadOcct.filename,
  );
  const occtImportWasmPath = localRequire.resolve("occt-import-js/dist/occt-import-js.wasm");
  const replicadWasm = await fsp.readFile(replicadWasmPath);
  const occtImportWasm = await fsp.readFile(occtImportWasmPath);

  if (
    sha256Hex(replicadWasm) !== TIER2_OCCT_PROVENANCE.replicadOcct.sha256 ||
    replicadWasm.byteLength !== TIER2_OCCT_PROVENANCE.replicadOcct.bytes
  ) {
    throw new Error("replicad_single.wasm integrity check failed");
  }
  if (
    sha256Hex(occtImportWasm) !== TIER2_OCCT_PROVENANCE.occtImportJs.sha256 ||
    occtImportWasm.byteLength !== TIER2_OCCT_PROVENANCE.occtImportJs.bytes
  ) {
    throw new Error("occt-import-js.wasm integrity check failed");
  }

  const nodeBundle = await esbuild.build({
    absWorkingDir: occtPkgRoot,
    entryPoints: ["dist/companion.js"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "node20",
    banner: {
      js: 'import { createRequire as __biubiuCreateRequire } from "node:module"; const require = __biubiuCreateRequire(import.meta.url);',
    },
    external: ["fs", "fs/promises", "path", "url", "crypto", "module", "worker_threads", "os", "node:*"],
  });

  const webBundle = await esbuild.build({
    absWorkingDir: occtPkgRoot,
    entryPoints: ["dist/web-occt-worker.js"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2022",
    external: ["fs", "path", "crypto", "module", "worker_threads", "node:*"],
  });

  const licenseMd = await fsp.readFile(path.join(occtPkgRoot, "LICENSE.OCCT.md"));
  const replicadPkgDir = path.join(occtPkgRoot, "node_modules/replicad-opencascadejs");
  const occtImportPkgDir = path.dirname(localRequire.resolve("occt-import-js/package.json"));
  const noticeParts = [
    await fsp.readFile(path.join(replicadPkgDir, "LICENSE"), "utf8"),
    await fsp.readFile(path.join(occtImportPkgDir, "dist/license.occt.txt"), "utf8"),
    await fsp.readFile(path.join(occtImportPkgDir, "dist/license.occt-import-js.txt"), "utf8"),
  ];
  const thirdPartyNotices = Buffer.from(
    [
      "# Third-Party Notices — @heybiubiu/cad-brep-occt Companion Pack",
      "",
      "## replicad-opencascadejs (LGPL-2.1-only)",
      noticeParts[0].trim(),
      "",
      "## Open CASCADE Technology (LGPL-2.1-only WITH OCCT-exception-1.0)",
      noticeParts[1].trim(),
      "",
      "## occt-import-js (LGPL-2.1)",
      noticeParts[2].trim(),
      "",
    ].join("\n"),
    "utf8",
  );

  const pkgJson = Buffer.from(
    JSON.stringify(
      {
        name: "heybiubiu-cad-occt-companion",
        version: "0.1.0",
        private: true,
        type: "module",
        license: TIER2_OCCT_PROVENANCE.license,
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );

  const nodeWorkerBytes = Buffer.from(nodeBundle.outputFiles[0].contents);
  const webWorkerBytes = Buffer.from(webBundle.outputFiles[0].contents);

  const files = new Map([
    ["package.json", pkgJson],
    ["companion-worker.js", nodeWorkerBytes],
    ["web-occt-worker.js", webWorkerBytes],
    [TIER2_OCCT_PROVENANCE.replicadOcct.filename, replicadWasm],
    [TIER2_OCCT_PROVENANCE.occtImportJs.filename, occtImportWasm],
    ["LICENSE.OCCT.md", licenseMd],
    ["THIRD-PARTY-NOTICES.txt", thirdPartyNotices],
  ]);

  const overrideByFile = new Map([
    [TIER2_OCCT_PROVENANCE.replicadOcct.filename, "BIUBIU_CAD_BREP_WASM_PATH"],
    [TIER2_OCCT_PROVENANCE.occtImportJs.filename, "BIUBIU_CAD_OCCT_IMPORT_WASM_PATH"],
  ]);

  const pinnedNames = [
    "companion-worker.js",
    "web-occt-worker.js",
    TIER2_OCCT_PROVENANCE.replicadOcct.filename,
    TIER2_OCCT_PROVENANCE.occtImportJs.filename,
    "LICENSE.OCCT.md",
    "THIRD-PARTY-NOTICES.txt",
  ];

  const assets = pinnedNames.map((name) => {
    const data = files.get(name);
    const overrideEnvVar = overrideByFile.get(name);
    return {
      path: name,
      sha256: sha256Hex(data),
      bytes: data.byteLength,
      ...(overrideEnvVar ? { overrideEnvVar } : {}),
    };
  });

  const manifest = {
    schemaVersion: 1,
    companionId: "heybiubiu.cad.occt",
    targetPluginId: "heybiubiu.cad",
    version: "0.1.0",
    license: TIER2_OCCT_PROVENANCE.license,
    nodeEntry: "companion-worker.js",
    webWorkerEntry: "web-occt-worker.js",
    allowOverrideEnvVar: "BIUBIU_CAD_BREP_ALLOW_UNVERIFIED_OVERRIDE",
    timeoutMs: 30000,
    maxOldGenerationSizeMb: 512,
    assets,
  };

  files.set("companion.json", Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8"));

  return { files, manifest };
}

async function writePackTo(rootDir, files, manifest, options = {}) {
  const targetDir = path.join(rootDir, packDirName);
  const tmpDir = path.join(rootDir, `.${packDirName}.${process.pid}.${Date.now()}.tmp`);
  await fsp.mkdir(rootDir, { recursive: true });
  await fsp.mkdir(tmpDir, { recursive: true });
  try {
    for (const [name, data] of files.entries()) {
      await fsp.writeFile(path.join(tmpDir, name), data);
    }
    if (fs.existsSync(targetDir)) {
      await fsp.rm(targetDir, { recursive: true, force: true });
    }
    await fsp.rename(tmpDir, targetDir);
  } catch (err) {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  if (options.writeWebManifest) {
    const webManifestPath = path.join(rootDir, "manifest.json");
    let existing = { schemaVersion: 1, packs: {} };
    if (fs.existsSync(webManifestPath)) {
      try {
        const parsed = JSON.parse(await fsp.readFile(webManifestPath, "utf8"));
        if (parsed && parsed.schemaVersion === 1 && parsed.packs && typeof parsed.packs === "object") {
          existing = parsed;
        }
      } catch {
        // Rewrite cleanly if corrupt.
      }
    }
    existing.packs[manifest.targetPluginId] = {
      companionId: manifest.companionId,
      targetPluginId: manifest.targetPluginId,
      version: manifest.version,
      license: manifest.license,
      webWorkerUrl: `/companions/${packDirName}/${manifest.webWorkerEntry}`,
      timeoutMs: manifest.timeoutMs,
      assets: manifest.assets
        .filter((a) => a.path !== manifest.nodeEntry)
        .map(({ path: p, sha256, bytes }) => ({ path: p, sha256, bytes })),
    };
    await fsp.writeFile(webManifestPath, JSON.stringify(existing, null, 2) + "\n", "utf8");
  }

  return targetDir;
}

const { files, manifest } = await buildPackFiles();
const staged = [];

if (customOut) {
  staged.push(await writePackTo(path.resolve(customOut), files, manifest, { writeWebManifest: hasFlag("--web-manifest") }));
}
if (stageDesktop) {
  const desktopRoot = path.join(hostRoot, "apps/desktop/resources/companions");
  staged.push(await writePackTo(desktopRoot, files, manifest));
}
if (stageWeb) {
  const webRoot = path.join(hostRoot, "apps/web/public/companions");
  staged.push(await writePackTo(webRoot, files, manifest, { writeWebManifest: true }));
}
if (stageUser) {
  const userRoot = path.join(os.homedir(), ".biubiu", "companions");
  staged.push(await writePackTo(userRoot, files, manifest));
}

console.log(
  JSON.stringify(
    {
      ok: true,
      companionId: manifest.companionId,
      targetPluginId: manifest.targetPluginId,
      license: manifest.license,
      staged,
      assets: manifest.assets.map((a) => ({ path: a.path, bytes: a.bytes, sha256: a.sha256 })),
    },
    null,
    2,
  ),
);
