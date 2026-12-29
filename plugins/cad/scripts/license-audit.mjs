#!/usr/bin/env node
/**
 * Shift-Left License, Blocked-Package, Physical-Isolation, and Sandbox Audit
 *
 * Enforces:
 * - 100% MIT-Permissive across Cargo.lock, packages/cad-dsl, packages/plugin-cad, and assets/fonts-shx/PROVENANCE.json
 * - Physical isolation of packages/cad-brep-occt from the main MIT .biupkg
 * - Tier-2 packages/cad-brep-occt restricted strictly to: MIT, Apache-2.0, LGPL-2.1-only WITH OCCT-exception-1.0
 * - Hard-block GPL, AGPL, CC-BY-NC, UNLICENSED, and banned packages
 *   (libredwg-web, brepkit, step-parser, freecad-web, pymeshlab, etc.)
 */
import { execFileSync } from "node:child_process";
import { forbiddenTier1Artifact, forbiddenTier1Import } from "./tier1-isolation.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const jsonMode = process.argv.includes("--json");

const TIER1_ALLOWED_LICENSES = new Set([
  "MIT",
  "Apache-2.0",
  "Apache-2.0 WITH LLVM-exception",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "BSL-1.0",
  "CC0-1.0",
  "ISC",
  "Unicode-3.0",
  "Zlib",
]);

const TIER2_ALLOWED_LICENSES = new Set([
  "MIT",
  "Apache-2.0",
  "ISC",
  "LGPL-2.1-only WITH OCCT-exception-1.0",
]);

/**
 * Approved Option (A) pinned exact-version exceptions strictly for the
 * physically isolated Tier-2 companion (`packages/cad-brep-occt/`).
 * Never applied to Tier-1, main `.biupkg`, or unpinned versions.
 */
const TIER2_PINNED_LGPL_EXCEPTIONS = new Map([
  [
    "occt-import-js@0.0.23",
    {
      license: "LGPL-2.1",
      wasmRelPath: "dist/occt-import-js.wasm",
      sha256: "33391fc9d94ea5c869a6718488bf0a9a464222bac9bdc764dfe1690cef281952",
    },
  ],
  [
    "replicad-opencascadejs@1.2.1",
    {
      license: "LGPL-2.1-only",
      wasmRelPath: "dist/replicad_single.wasm",
      sha256: "a9335919fa64bfeaee3e241d3139ad134022682429c6688e20d8ca12093d33d9",
    },
  ],
]);

const HARD_BLOCKED_PACKAGES = [
  "libredwg-web",
  "libredwg",
  "libdxfrw-web",
  "libdxfrw",
  "brepkit",
  "step-parser",
  "freecad-web",
  "pymeshlab",
  "maiyulao-cad",
  "cadquery-ocp",
  "chili3d",
  "solvespace",
  "openscad",
  "rmbg-2.0",
];

const FORBIDDEN_LICENSE_RE = /\b(AGPL|GPL|LGPL|CC-BY-NC|SSPL|UNLICENSED|MPL-2\.0)\b/i;

const errors = [];
const warnings = [];
const stats = {
  cargoCratesChecked: 0,
  npmPackagesChecked: 0,
  shxFontsChecked: 0,
  tier2PackagesChecked: 0,
  biupkgArchivesChecked: 0,
  jsBundlesChecked: 0,
};

function addError(scope, message) {
  errors.push({ scope, message });
}

function addWarning(scope, message) {
  warnings.push({ scope, message });
}

function normalizeSpdxToken(token) {
  return token.trim().replace(/^\(+|\)+$/g, "").replace(/\s+/g, " ");
}

/**
 * Evaluates a simplified SPDX license expression supporting OR / AND / parentheses.
 * Returns true if the expression satisfies the allowed set.
 */
function isSpdxAllowed(expr, allowedSet) {
  if (!expr || typeof expr !== "string") return false;
  const cleaned = expr.trim().replaceAll("/", " OR ");
  if (!cleaned) return false;

  // Tokenize parentheses, OR, AND, and license atoms (keeping "X WITH Y" together)
  const rawTokens = [];
  const re = /\(|\)|\bOR\b|\bAND\b|[^()\s]+/g;
  let m;
  while ((m = re.exec(cleaned)) !== null) {
    rawTokens.push(m[0]);
  }
  const tokens = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const tok = rawTokens[i];
    if (tok === "WITH" && tokens.length > 0 && i + 1 < rawTokens.length) {
      tokens[tokens.length - 1] = `${tokens[tokens.length - 1]} WITH ${rawTokens[i + 1]}`;
      i++;
    } else {
      tokens.push(tok);
    }
  }

  let pos = 0;
  function parseOr() {
    let val = parseAnd();
    while (tokens[pos] === "OR") {
      pos++;
      const rhs = parseAnd();
      val = val || rhs;
    }
    return val;
  }
  function parseAnd() {
    let val = parseAtom();
    while (tokens[pos] === "AND") {
      pos++;
      const rhs = parseAtom();
      val = val && rhs;
    }
    return val;
  }
  function parseAtom() {
    const tok = tokens[pos];
    if (tok === "(") {
      pos++;
      const val = parseOr();
      if (tokens[pos] === ")") pos++;
      return val;
    }
    if (!tok) return false;
    pos++;
    return allowedSet.has(normalizeSpdxToken(tok));
  }

  try {
    const ok = parseOr();
    return ok && pos === tokens.length;
  } catch {
    return false;
  }
}

function isBlockedPackageName(name) {
  const lower = String(name ?? "").toLowerCase();
  return HARD_BLOCKED_PACKAGES.find((b) => lower === b || lower.endsWith(`/${b}`) || lower.includes(b));
}

function checkPackageName(scope, name) {
  const hit = isBlockedPackageName(name);
  if (hit) {
    addError(scope, `Hard-blocked package detected: "${name}" (matches "${hit}")`);
  }
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function readZipEntryNames(zipPath) {
  const buf = fs.readFileSync(zipPath);
  // Locate End of Central Directory (EOCD) signature 0x06054b50
  const maxComment = Math.min(buf.length, 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= buf.length - maxComment && i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error(`Invalid ZIP archive (EOCD not found): ${zipPath}`);
  }
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries = [];
  let cursor = cdOffset;
  const end = cdOffset + cdSize;
  while (cursor < end && cursor + 46 <= buf.length) {
    if (buf.readUInt32LE(cursor) !== 0x02014b50) break;
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const name = buf.toString("utf8", cursor + 46, cursor + 46 + nameLen);
    entries.push(name);
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  if (cursor !== end || end !== eocdOffset || entries.length !== buf.readUInt16LE(eocdOffset + 10)) {
    throw new Error("Incomplete ZIP central directory");
  }
  return entries;
}

// 1. Check root LICENSE
const rootLicensePath = path.join(repoRoot, "LICENSE");
if (!fs.existsSync(rootLicensePath)) {
  addError("root", "Missing root LICENSE file");
} else {
  const licenseText = fs.readFileSync(rootLicensePath, "utf8");
  if (!licenseText.includes("MIT License")) {
    addError("root", "Root LICENSE must be MIT License");
  }
}

// 2. Check deny.toml for forbidden allowances
const denyTomlPath = path.join(repoRoot, "deny.toml");
if (fs.existsSync(denyTomlPath)) {
  const denyText = fs.readFileSync(denyTomlPath, "utf8");
  const allowMatch = /allow\s*=\s*\[([\s\S]*?)\]/m.exec(denyText);
  if (allowMatch) {
    const items = [...allowMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    for (const lic of items) {
      if (!isSpdxAllowed(lic, TIER1_ALLOWED_LICENSES)) {
        addError("deny.toml", `Non-MIT-permissive license allowed in deny.toml: "${lic}"`);
      }
    }
  }
} else {
  addWarning("deny.toml", "deny.toml not yet present");
}

// 3. Audit Cargo.lock via cargo metadata (Tier-1 100% MIT-Permissive)
const cargoLockPath = path.join(repoRoot, "Cargo.lock");
if (fs.existsSync(cargoLockPath)) {
  let metadata = null;
  try {
    const raw = execFileSync(
      "cargo",
      ["metadata", "--format-version", "1", "--manifest-path", path.join(repoRoot, "Cargo.toml")],
      { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
    );
    metadata = JSON.parse(raw);
  } catch (err) {
    addError("cargo", `Failed to run cargo metadata: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (metadata && Array.isArray(metadata.packages)) {
    const resolveIds = new Set(
      metadata.resolve?.nodes?.map((n) => n.id) ?? metadata.packages.map((p) => p.id),
    );
    for (const pkg of metadata.packages) {
      if (!resolveIds.has(pkg.id)) continue;
      stats.cargoCratesChecked++;
      checkPackageName("cargo", pkg.name);
      const lic = pkg.license;
      if (!lic) {
        if (pkg.license_file) {
          addWarning("cargo", `Crate "${pkg.name}@${pkg.version}" uses license_file (${pkg.license_file}) without SPDX field`);
        } else {
          addError("cargo", `Crate "${pkg.name}@${pkg.version}" has no license declared`);
        }
        continue;
      }
      if (!isSpdxAllowed(lic, TIER1_ALLOWED_LICENSES)) {
        addError("cargo", `Crate "${pkg.name}@${pkg.version}" license "${lic}" is NOT in Tier-1 MIT-Permissive allowlist`);
      }
    }
  }
} else {
  addWarning("cargo", "Cargo.lock not yet present; skipping Rust crate audit");
}

// 4. Audit npm manifests (root, packages/cad-dsl, packages/plugin-cad)
const visitedTier1Npm = new Set();

function auditTier1NpmPkg(relDir) {
  const pkgJsonPath = path.join(repoRoot, relDir, "package.json");
  const pkg = readJsonIfExists(pkgJsonPath);
  if (!pkg) return;
  stats.npmPackagesChecked++;
  checkPackageName(relDir, pkg.name);
  if (!pkg.license || !isSpdxAllowed(pkg.license, TIER1_ALLOWED_LICENSES)) {
    addError(relDir, `package.json license "${String(pkg.license)}" is not MIT-Permissive`);
  }
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.optionalDependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  for (const [depName, spec] of Object.entries(deps)) {
    checkPackageName(relDir, depName);
    if (String(spec).startsWith("workspace:")) continue;
    if (depName === "cad-brep-occt" || depName === "@heybiubiu/cad-brep-occt") {
      if (relDir === "packages/plugin-cad" && pkg.dependencies?.[depName]) {
        addError(relDir, `Tier-2 package "${depName}" must NOT be a hard dependency in ${relDir}/package.json (must remain optional/lazy-isolated)`);
      }
    }
  }

  // Also recursively check installed dependencies & devDependencies licenses via pnpm virtual-store siblings
  const depDir = path.join(repoRoot, relDir, "node_modules");
  if (fs.existsSync(depDir)) {
    const checkTier1Dep = (pkgDir, label) => {
      const childPkg = readJsonIfExists(path.join(pkgDir, "package.json"));
      if (!childPkg) return;
      if (String(childPkg.name ?? "").startsWith("@heybiubiu/")) return;
      const key = `${childPkg.name}@${childPkg.version}`;
      if (visitedTier1Npm.has(key)) return;
      visitedTier1Npm.add(key);
      stats.npmPackagesChecked++;
      checkPackageName(label, childPkg.name);
      if (!childPkg.license || !isSpdxAllowed(childPkg.license, TIER1_ALLOWED_LICENSES)) {
        addError(label, `Dependency "${key}" has disallowed license "${String(childPkg.license)}"`);
      }
      let realPkgDir = pkgDir;
      try {
        realPkgDir = fs.realpathSync(pkgDir);
      } catch {
        realPkgDir = pkgDir;
      }
      const siblingNodeModules = childPkg.name?.startsWith("@")
        ? path.resolve(realPkgDir, "../..")
        : path.resolve(realPkgDir, "..");
      for (const subDep of Object.keys(childPkg.dependencies ?? {})) {
        const candidate = subDep.startsWith("@")
          ? path.join(siblingNodeModules, ...subDep.split("/"))
          : path.join(siblingNodeModules, subDep);
        if (fs.existsSync(path.join(candidate, "package.json"))) {
          checkTier1Dep(candidate, `${relDir}/node_modules/${key}/${subDep}`);
        }
      }
    };

    const installedDepNames = new Set([
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {}),
    ]);
    for (const depName of installedDepNames) {
      if (depName.startsWith("@heybiubiu/")) continue;
      const candidate = depName.startsWith("@")
        ? path.join(depDir, ...depName.split("/"))
        : path.join(depDir, depName);
      checkTier1Dep(candidate, `${relDir}/node_modules/${depName}`);
    }
  }
}

auditTier1NpmPkg(".");
auditTier1NpmPkg("packages/cad-dsl");
auditTier1NpmPkg("packages/plugin-cad");

// 5. Audit pnpm-lock.yaml for hard-blocked packages anywhere in lockfile
const pnpmLockPath = path.join(repoRoot, "pnpm-lock.yaml");
if (fs.existsSync(pnpmLockPath)) {
  const lockText = fs.readFileSync(pnpmLockPath, "utf8");
  for (const blocked of HARD_BLOCKED_PACKAGES) {
    const re = new RegExp(`(?:^|[\\s'"/@])${blocked.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:@|['"\\s:/]|$)`, "mi");
    if (re.test(lockText)) {
      addError("pnpm-lock.yaml", `Hard-blocked package "${blocked}" referenced in pnpm-lock.yaml`);
    }
  }
}

// 6. Audit biubiu.plugin.yaml
const pluginYamlPath = path.join(repoRoot, "packages/plugin-cad/biubiu.plugin.yaml");
if (fs.existsSync(pluginYamlPath)) {
  const yaml = fs.readFileSync(pluginYamlPath, "utf8");
  const licMatch = /^license:\s*["']?([^"'\r\n]+)["']?/m.exec(yaml);
  if (!licMatch || !isSpdxAllowed(licMatch[1], TIER1_ALLOWED_LICENSES)) {
    addError("plugin-cad", `biubiu.plugin.yaml license "${licMatch?.[1] ?? "missing"}" is not MIT-Permissive`);
  }
}

// 7. Worker and DSL entrypoints load other modules; audit the entire emitted tree.
for (const dir of ["packages/cad-dsl/dist", "packages/plugin-cad/dist"]) {
  const root = path.join(repoRoot, dir);
  if (!fs.existsSync(root)) continue;
  for (const entry of fs.readdirSync(root, { recursive: true })) {
    if (forbiddenTier1Artifact(entry)) addError(dir, "Unexpected Tier-1 artifact: " + entry);
    if (!/\.[cm]?js$/i.test(entry)) continue;
    stats.jsBundlesChecked++;
    if (forbiddenTier1Import(fs.readFileSync(path.join(root, entry), "utf8"))) {
      addError(path.join(dir, entry), "Tier-1 module imports a Node builtin or Tier-2 dependency");
    }
  }
}

// 8. Audit assets/fonts-shx/PROVENANCE.json
const shxDir = path.join(repoRoot, "assets/fonts-shx");
const shxProvPath = path.join(shxDir, "PROVENANCE.json");
if (fs.existsSync(shxDir)) {
  const fontFiles = fs
    .readdirSync(shxDir)
    .filter((f) => f !== "PROVENANCE.json" && f !== "README.md" && !f.startsWith("."));
  if (!fs.existsSync(shxProvPath)) {
    if (fontFiles.length > 0) {
      addError("fonts-shx", `Found ${fontFiles.length} file(s) in assets/fonts-shx/ without PROVENANCE.json`);
    }
  } else {
    const prov = readJsonIfExists(shxProvPath);
    const entries = Array.isArray(prov) ? prov : prov?.fonts ?? prov?.assets ?? [];
    if (!Array.isArray(entries) || entries.length === 0) {
      addError("fonts-shx", "assets/fonts-shx/PROVENANCE.json has no font provenance entries");
    } else {
      const documentedFiles = new Set();
      for (const entry of entries) {
        stats.shxFontsChecked++;
        const fileName = entry.file ?? entry.path ?? entry.name ?? "unknown";
        documentedFiles.add(path.basename(fileName));
        const lic = entry.license ?? entry.spdx;
        if (!lic || !isSpdxAllowed(lic, TIER1_ALLOWED_LICENSES)) {
          addError("fonts-shx", `Font "${fileName}" has non-MIT-permissive license "${String(lic)}"`);
        }
        if (FORBIDDEN_LICENSE_RE.test(String(lic ?? ""))) {
          addError("fonts-shx", `Font "${fileName}" matches forbidden license pattern: "${String(lic)}"`);
        }
        if (!entry.source && !entry.origin && !entry.provenance) {
          addError("fonts-shx", `Font "${fileName}" is missing source/provenance record`);
        }
      }
      for (const f of fontFiles) {
        if (!documentedFiles.has(f)) {
          addError("fonts-shx", `Font file "${f}" is missing an entry in PROVENANCE.json`);
        }
      }
    }
  }
}

// 9. Audit Tier-2 physical isolation & strict license set on packages/cad-brep-occt
const biupkgIgnorePath = path.join(repoRoot, ".biupkgignore");
if (!fs.existsSync(biupkgIgnorePath)) {
  addError("isolation", "Missing .biupkgignore");
} else {
  const ignoreText = fs.readFileSync(biupkgIgnorePath, "utf8");
  if (!/^packages\/cad-brep-occt\/?$/m.test(ignoreText)) {
    addError("isolation", ".biupkgignore must exclude packages/cad-brep-occt/");
  }
}

const tier2Dir = path.join(repoRoot, "packages/cad-brep-occt");
if (fs.existsSync(tier2Dir)) {
  const tier2Pkg = readJsonIfExists(path.join(tier2Dir, "package.json"));
  if (tier2Pkg) {
    stats.tier2PackagesChecked++;
    checkPackageName("packages/cad-brep-occt", tier2Pkg.name);
    if (!tier2Pkg.license || !isSpdxAllowed(tier2Pkg.license, TIER2_ALLOWED_LICENSES)) {
      addError(
        "packages/cad-brep-occt",
        `Tier-2 license "${String(tier2Pkg.license)}" must be strictly within MIT / Apache-2.0 / LGPL-2.1-only WITH OCCT-exception-1.0`,
      );
    }
    const deps = { ...(tier2Pkg.dependencies ?? {}), ...(tier2Pkg.optionalDependencies ?? {}) };
    for (const depName of Object.keys(deps)) {
      checkPackageName("packages/cad-brep-occt", depName);
    }
    const tier2NodeModules = path.join(tier2Dir, "node_modules");
    if (fs.existsSync(tier2NodeModules)) {
      const visited = new Set();
      const checkTier2Dep = (pkgDir) => {
        const child = readJsonIfExists(path.join(pkgDir, "package.json"));
        if (!child) return;
        const key = `${child.name}@${child.version}`;
        if (visited.has(key)) return;
        visited.add(key);
        stats.tier2PackagesChecked++;
        checkPackageName(`packages/cad-brep-occt/${key}`, child.name);

        const pinned = TIER2_PINNED_LGPL_EXCEPTIONS.get(key);
        if (pinned && child.license === pinned.license) {
          const wasmPath = path.join(pkgDir, pinned.wasmRelPath);
          if (!fs.existsSync(wasmPath)) {
            addError(`packages/cad-brep-occt/${key}`, `Pinned Tier-2 WASM missing: ${pinned.wasmRelPath}`);
          } else {
            const digest = crypto.createHash("sha256").update(fs.readFileSync(wasmPath)).digest("hex");
            if (digest !== pinned.sha256) {
              addError(
                `packages/cad-brep-occt/${key}`,
                `Pinned Tier-2 WASM SHA-256 mismatch for ${pinned.wasmRelPath}: expected ${pinned.sha256}, got ${digest}`,
              );
            }
          }
        } else if (!child.license || !isSpdxAllowed(child.license, TIER2_ALLOWED_LICENSES)) {
          addError(
            `packages/cad-brep-occt/${key}`,
            `Tier-2 dependency "${key}" has disallowed license "${String(child.license)}"`,
          );
        }

        // Follow transitive dependencies inside pnpm virtual store sibling node_modules
        let realPkgDir = pkgDir;
        try {
          realPkgDir = fs.realpathSync(pkgDir);
        } catch {
          realPkgDir = pkgDir;
        }
        const siblingNodeModules = child.name?.startsWith("@")
          ? path.resolve(realPkgDir, "../..")
          : path.resolve(realPkgDir, "..");
        for (const subDep of Object.keys(child.dependencies ?? {})) {
          const candidate = subDep.startsWith("@")
            ? path.join(siblingNodeModules, ...subDep.split("/"))
            : path.join(siblingNodeModules, subDep);
          if (fs.existsSync(path.join(candidate, "package.json"))) {
            checkTier2Dep(candidate);
          }
        }
      };

      for (const depName of Object.keys(deps)) {
        const depPath = depName.startsWith("@")
          ? path.join(tier2NodeModules, ...depName.split("/"))
          : path.join(tier2NodeModules, depName);
        checkTier2Dep(depPath);
      }
    }
  }
  const occtNotice = path.join(tier2Dir, "LICENSE.OCCT.md");
  if (!fs.existsSync(occtNotice)) {
    addError("packages/cad-brep-occt", "Missing LICENSE.OCCT.md documenting LGPL-2.1-only WITH OCCT-exception-1.0 isolation");
  }
}

// 10. Inspect any packed main .biupkg archives to guarantee Tier-2 physical isolation
const candidateDirs = [repoRoot, path.join(repoRoot, "packages/plugin-cad"), path.join(repoRoot, "dist")];
for (const dir of candidateDirs) {
  if (!fs.existsSync(dir)) continue;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".biupkg")) continue;
    // Skip explicit companion Tier-2 pack archives if named *-brep-*
    if (/brep[-_]?pack/i.test(f)) continue;
    const full = path.join(dir, f);
    stats.biupkgArchivesChecked++;
    try {
      const entries = readZipEntryNames(full);
      for (const entry of entries) {
        const lower = entry.toLowerCase();
        if (forbiddenTier1Artifact(entry)) {
          addError(f, `Tier-2 OCCT/LGPL artifact leaked into main MIT .biupkg: "${entry}"`);
        }
        const blockedHit = isBlockedPackageName(lower);
        if (blockedHit) {
          addError(f, `Hard-blocked package artifact "${blockedHit}" found inside .biupkg entry "${entry}"`);
        }
      }
    } catch (err) {
      addError(f, `Failed to inspect .biupkg ZIP archive: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

const report = {
  passed: errors.length === 0,
  stats,
  errors,
  warnings,
};

if (jsonMode) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  console.log(
    `[license-audit] cargo=${stats.cargoCratesChecked} npm=${stats.npmPackagesChecked} shx=${stats.shxFontsChecked} tier2=${stats.tier2PackagesChecked} biupkg=${stats.biupkgArchivesChecked} bundles=${stats.jsBundlesChecked}`,
  );
  for (const w of warnings) {
    console.warn(`[WARN] [${w.scope}] ${w.message}`);
  }
  for (const e of errors) {
    console.error(`[ERROR] [${e.scope}] ${e.message}`);
  }
  console.log(
    report.passed
      ? `[license-audit] PASS (0 errors, ${warnings.length} warnings)`
      : `[license-audit] FAIL (${errors.length} errors, ${warnings.length} warnings)`,
  );
}

process.exit(errors.length === 0 ? 0 : 1);
