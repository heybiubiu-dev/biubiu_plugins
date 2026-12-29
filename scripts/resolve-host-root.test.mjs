// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import * as esm from "./resolve-host-root.mjs";

const require = createRequire(import.meta.url);
const cjs = require("./resolve-host-root.cjs");

function createFakeHost(hostDir) {
  mkdirSync(path.join(hostDir, "packages", "plugin-sdk"), { recursive: true });
  mkdirSync(path.join(hostDir, "packages", "plugin-host"), { recursive: true });
  writeFileSync(path.join(hostDir, "packages", "plugin-sdk", "package.json"), "{}\n", "utf8");
  writeFileSync(path.join(hostDir, "packages", "plugin-host", "package.json"), "{}\n", "utf8");
}

for (const [label, mod] of [
  ["ESM", esm],
  ["CJS", cjs],
]) {
  test(`${label}: resolves explicit override, env var, submodule layout, sibling layout, and null/throw`, (t) => {
    const temp = mkdtempSync(path.join(tmpdir(), `biubiu-resolve-${label}-`));
    const prevEnv = process.env.BIUBIU_HOST_ROOT;
    t.after(() => {
      if (prevEnv === undefined) delete process.env.BIUBIU_HOST_ROOT;
      else process.env.BIUBIU_HOST_ROOT = prevEnv;
      rmSync(temp, { recursive: true, force: true });
    });

    delete process.env.BIUBIU_HOST_ROOT;

    // 1. Missing host returns null / throws clear guidance
    const isolated = path.join(temp, "isolated", "biubiu_plugins", "plugins", "cad");
    mkdirSync(isolated, { recursive: true });
    assert.equal(mod.isBiubiuHostRoot(isolated), false);
    assert.equal(mod.tryResolveBiubiuHostRoot(isolated), null);
    assert.throws(() => mod.resolveBiubiuHostRoot(isolated), /BIUBIU_HOST_ROOT/);

    // 2. Sibling layout: <ws>/biubiu_plugins/plugins/cad -> <ws>/biubiu
    const siblingHost = path.join(temp, "ws", "biubiu");
    const siblingPlugin = path.join(temp, "ws", "biubiu_plugins", "plugins", "cad", "scripts");
    createFakeHost(siblingHost);
    mkdirSync(siblingPlugin, { recursive: true });
    assert.equal(mod.isBiubiuHostRoot(siblingHost), true);
    assert.equal(mod.tryResolveBiubiuHostRoot(siblingPlugin), path.resolve(siblingHost));
    assert.equal(mod.resolveBiubiuHostRoot(siblingPlugin), path.resolve(siblingHost));

    // 3. Submodule layout: <host>/biubiu_plugins/plugins/cad -> <host>
    const subHost = path.join(temp, "subhost");
    const subPlugin = path.join(subHost, "biubiu_plugins", "plugins", "cad", "scripts");
    createFakeHost(subHost);
    mkdirSync(subPlugin, { recursive: true });
    assert.equal(mod.tryResolveBiubiuHostRoot(subPlugin), path.resolve(subHost));
    assert.equal(mod.resolveBiubiuHostRoot(subPlugin), path.resolve(subHost));

    // 4. Env var overrides discovery
    const envTarget = path.join(temp, "env-host");
    process.env.BIUBIU_HOST_ROOT = `  ${envTarget}  `;
    assert.equal(mod.tryResolveBiubiuHostRoot(subPlugin), path.resolve(envTarget));

    // 5. Explicit override takes precedence over env var
    const explicitTarget = path.join(temp, "explicit-host");
    assert.equal(mod.tryResolveBiubiuHostRoot(subPlugin, ` ${explicitTarget} `), path.resolve(explicitTarget));
  });
}
