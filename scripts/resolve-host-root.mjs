// SPDX-License-Identifier: MIT
import { existsSync } from "node:fs";
import path from "node:path";

const MAX_WALK_LEVELS = 8;

export function isBiubiuHostRoot(dir) {
  if (typeof dir !== "string" || !dir.trim()) return false;
  const resolved = path.resolve(dir);
  return (
    existsSync(path.join(resolved, "packages", "plugin-sdk", "package.json")) &&
    existsSync(path.join(resolved, "packages", "plugin-host", "package.json"))
  );
}

export function tryResolveBiubiuHostRoot(startDir = process.cwd(), explicitOverride = undefined) {
  if (typeof explicitOverride === "string" && explicitOverride.trim()) {
    return path.resolve(explicitOverride.trim());
  }
  const envRoot = process.env.BIUBIU_HOST_ROOT;
  if (typeof envRoot === "string" && envRoot.trim()) {
    return path.resolve(envRoot.trim());
  }

  let cur = path.resolve(startDir);
  for (let level = 0; level <= MAX_WALK_LEVELS; level += 1) {
    if (isBiubiuHostRoot(cur)) return cur;
    const sibling = path.join(cur, "biubiu");
    if (isBiubiuHostRoot(sibling)) return sibling;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export function resolveBiubiuHostRoot(startDir = process.cwd(), explicitOverride = undefined) {
  const found = tryResolveBiubiuHostRoot(startDir, explicitOverride);
  if (!found) {
    throw new Error(
      `Unable to locate Biubiu host checkout from "${path.resolve(startDir)}". ` +
        "Set BIUBIU_HOST_ROOT=/path/to/biubiu or mount biubiu_plugins inside the host checkout.",
    );
  }
  return found;
}
