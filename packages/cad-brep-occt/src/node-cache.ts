import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { CadBrepEngine, type CadBrepEngineOptions } from "./brep-bridge.js";
import { assertSafeCacheSegment } from "./cache-paths.js";
import { hasValidWasmMagic, isValidSha256Hex, normalizeSha256 } from "./integrity.js";
import { TIER2_OCCT_PROVENANCE, type BrepLoadedBinary, type BrepWasmLoader } from "./types.js";

const requireFromHere = createRequire(import.meta.url);

export interface NodeBrepLoaderOptions {
  /** Override path for `replicad_single.wasm` (LGPL-2.1 user-relinkable binary). */
  brepWasmPath?: string;
  /** Override path for `occt-import-js.wasm` (LGPL-2.1 user-relinkable binary). */
  occtImportWasmPath?: string;
  /** Override root cache directory (defaults to `~/.biubiu/plugin-wasm`). */
  cacheDir?: string;
  /** Allow a user-provided `.wasm` binary whose SHA-256 differs from the pinned digest. */
  allowUnverifiedOverride?: boolean;
  /** Allow falling back to the companion package's `node_modules` WASM files (default true). */
  allowBundledFallback?: boolean;
  /** Disable reading from env vars (`BIUBIU_CAD_BREP_WASM_PATH`, etc.) — useful in isolated tests. */
  ignoreEnv?: boolean;
}

export function getDefaultNodeWasmCacheRoot(): string {
  return path.join(os.homedir(), ".biubiu", "plugin-wasm");
}

export function getNodeCachedWasmPath(sha256: string, filename: string, cacheDir = getDefaultNodeWasmCacheRoot()): string {
  const normalized = normalizeSha256(sha256);
  if (!isValidSha256Hex(normalized)) {
    throw new Error(`Invalid SHA-256 digest for cache path: ${sha256}`);
  }
  const safeFile = assertSafeCacheSegment(filename, "filename");
  return path.join(cacheDir, normalized, safeFile);
}

/**
 * Atomically installs a `.wasm` binary into `~/.biubiu/plugin-wasm/<sha256>/<filename>`
 * after validating the WebAssembly magic header and exact SHA-256 digest.
 */
export async function installWasmToNodeCache(
  source: Uint8Array | string,
  expectedSha256: string,
  filename: string,
  cacheDir = getDefaultNodeWasmCacheRoot(),
): Promise<{ path: string; sha256: string; bytes: number }> {
  const normalizedExpected = normalizeSha256(expectedSha256);
  if (!isValidSha256Hex(normalizedExpected)) {
    throw new Error(`Invalid expected SHA-256 digest: ${expectedSha256}`);
  }
  const bytes = typeof source === "string" ? new Uint8Array(await fsp.readFile(source)) : source;
  if (!hasValidWasmMagic(bytes)) {
    throw new Error(`Cannot cache invalid WebAssembly binary for ${filename} (${bytes.byteLength} bytes).`);
  }
  const actual = crypto.createHash("sha256").update(bytes).digest("hex");
  if (actual !== normalizedExpected) {
    throw new Error(`SHA-256 mismatch while caching ${filename}: expected ${normalizedExpected}, got ${actual}.`);
  }

  const destPath = getNodeCachedWasmPath(normalizedExpected, filename, cacheDir);
  const destDir = path.dirname(destPath);
  await fsp.mkdir(destDir, { recursive: true });
  const tmpPath = path.join(destDir, `.${path.basename(destPath)}.${process.pid}.${Date.now()}.tmp`);
  try {
    await fsp.writeFile(tmpPath, bytes);
    await fsp.rename(tmpPath, destPath);
  } catch (err) {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }

  return { path: destPath, sha256: actual, bytes: bytes.byteLength };
}

function resolveBundledPath(specifier: string): string | null {
  try {
    return requireFromHere.resolve(specifier);
  } catch {
    return null;
  }
}

async function tryReadFile(filePath: string): Promise<Uint8Array | null> {
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) {
      return null;
    }
    return new Uint8Array(await fsp.readFile(filePath));
  } catch {
    return null;
  }
}

function isFileSync(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

async function loadFromCandidates(
  explicitOverride: string | undefined,
  envVarName: string,
  sha256: string,
  filename: string,
  bundledSpecifier: string,
  options: NodeBrepLoaderOptions,
): Promise<BrepLoadedBinary | null> {
  const envOverride = options.ignoreEnv ? undefined : process.env[envVarName]?.trim();
  const userPath = explicitOverride?.trim() || envOverride;

  if (userPath) {
    const bytes = await tryReadFile(userPath);
    if (bytes) {
      return { bytes, source: "user-override", location: userPath };
    }
    // Explicit override was configured but missing — return null so caller gets clean diagnostic.
    return null;
  }

  const cacheDir = options.cacheDir ?? getDefaultNodeWasmCacheRoot();
  const cachedPath = getNodeCachedWasmPath(sha256, filename, cacheDir);
  if (isFileSync(cachedPath)) {
    const bytes = await tryReadFile(cachedPath);
    if (bytes) {
      return { bytes, source: "cache", location: cachedPath };
    }
  }

  if (options.allowBundledFallback !== false) {
    const bundled = resolveBundledPath(bundledSpecifier);
    if (bundled) {
      const bytes = await tryReadFile(bundled);
      if (bytes) {
        return { bytes, source: "bundled", location: bundled };
      }
    }
  }

  return null;
}

/**
 * Creates a Node.js / Desktop / CLI / MCP WASM loader with strict resolution order:
 * 1. Explicit `brepWasmPath` / `occtImportWasmPath` option
 * 2. `BIUBIU_CAD_BREP_WASM_PATH` / `BIUBIU_CAD_OCCT_IMPORT_WASM_PATH` env var
 * 3. Content-addressed host cache `~/.biubiu/plugin-wasm/<sha256>/<filename>`
 * 4. Installed companion package `node_modules` asset (unless `allowBundledFallback: false`)
 */
export function createNodeBrepLoader(options: NodeBrepLoaderOptions = {}): BrepWasmLoader {
  const envAllowOverride = !options.ignoreEnv && process.env["BIUBIU_CAD_BREP_ALLOW_UNVERIFIED_OVERRIDE"] === "1";
  const allowUnverifiedOverride = Boolean(options.allowUnverifiedOverride ?? envAllowOverride);

  return {
    allowUnverifiedOverride,
    loadReplicadWasm() {
      return loadFromCandidates(
        options.brepWasmPath,
        "BIUBIU_CAD_BREP_WASM_PATH",
        TIER2_OCCT_PROVENANCE.replicadOcct.sha256,
        TIER2_OCCT_PROVENANCE.replicadOcct.filename,
        "replicad-opencascadejs/wasm",
        options,
      );
    },
    loadOcctImportWasm() {
      return loadFromCandidates(
        options.occtImportWasmPath,
        "BIUBIU_CAD_OCCT_IMPORT_WASM_PATH",
        TIER2_OCCT_PROVENANCE.occtImportJs.sha256,
        TIER2_OCCT_PROVENANCE.occtImportJs.filename,
        "occt-import-js/dist/occt-import-js.wasm",
        options,
      );
    },
  };
}

/**
 * Convenience factory creating a `CadBrepEngine` pre-wired for Node.js / Desktop / CLI / MCP
 * with `~/.biubiu/plugin-wasm/<sha256>/` caching, env/user overrides, and CJS-safe `occt-import-js` loading.
 */
export function createNodeBrepEngine(
  options: NodeBrepLoaderOptions & Omit<CadBrepEngineOptions, "loader"> = {},
): CadBrepEngine {
  const loader = createNodeBrepLoader(options);
  const occtImportInit =
    options.occtImportInit ??
    ((initOpts: Record<string, unknown>) => {
      const factory = requireFromHere("occt-import-js") as (opts: Record<string, unknown>) => Promise<unknown>;
      return factory(initOpts) as ReturnType<NonNullable<CadBrepEngineOptions["occtImportInit"]>>;
    });
  return new CadBrepEngine({
    ...options,
    loader,
    occtImportInit,
  });
}
