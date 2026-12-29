import { isValidSha256Hex, normalizeSha256 } from "./integrity.js";

export const WEB_WASM_CACHE_NAME = "biubiu-plugin-wasm-v1";
export const WEB_WASM_CACHE_ORIGIN = "https://biubiu.local/plugin-wasm";

export function assertSafeCacheSegment(segment: string, label: string): string {
  const clean = segment.trim();
  if (!clean || clean.includes("/") || clean.includes("\\") || clean.includes("..") || !/^[A-Za-z0-9._-]+$/.test(clean)) {
    throw new Error(`Unsafe ${label} for WASM cache path: ${segment}`);
  }
  return clean;
}

export function buildWebCacheKey(sha256: string, filename: string): string {
  const normalized = normalizeSha256(sha256);
  if (!isValidSha256Hex(normalized)) {
    throw new Error(`Invalid SHA-256 digest for WASM cache key: ${sha256}`);
  }
  const safeFile = assertSafeCacheSegment(filename, "filename");
  return `${WEB_WASM_CACHE_ORIGIN}/${normalized}/${safeFile}`;
}

export function buildRelativePluginWasmPath(sha256: string, filename: string): string {
  const normalized = normalizeSha256(sha256);
  if (!isValidSha256Hex(normalized)) {
    throw new Error(`Invalid SHA-256 digest for plugin-wasm path: ${sha256}`);
  }
  const safeFile = assertSafeCacheSegment(filename, "filename");
  return `.biubiu/plugin-wasm/${normalized}/${safeFile}`;
}
