import { buildWebCacheKey, WEB_WASM_CACHE_NAME } from "./cache-paths.js";
import { verifyWasmIntegrity } from "./integrity.js";
import { TIER2_OCCT_PROVENANCE, type BrepLoadedBinary, type BrepWasmLoader } from "./types.js";

export interface WebBrepLoaderOptions {
  /** Optional user-overridden URLs for custom LGPL-2.1 OCCT WASM builds. */
  brepWasmUrl?: string;
  occtImportWasmUrl?: string;
  /** Allow a user-provided override URL whose SHA-256 differs from the pinned digest. */
  allowUnverifiedOverride?: boolean;
  /** Custom Cache Storage bucket name (defaults to `biubiu-plugin-wasm-v1`). */
  cacheName?: string;
  /** Custom fetch implementation (defaults to `globalThis.fetch`). */
  fetchFn?: typeof fetch;
}

async function readFromCacheOrFetch(
  sha256: string,
  filename: string,
  url: string | undefined,
  cacheName: string,
  fetchFn: typeof fetch | undefined,
  isUserOverride: boolean,
  allowUnverifiedOverride: boolean,
): Promise<BrepLoadedBinary | null> {
  const cacheStorage = typeof globalThis.caches !== "undefined" ? globalThis.caches : undefined;
  const cacheKey = buildWebCacheKey(sha256, filename);

  if (!isUserOverride && cacheStorage) {
    try {
      const cache = await cacheStorage.open(cacheName);
      const cached = await cache.match(cacheKey);
      if (cached) {
        const bytes = new Uint8Array(await cached.arrayBuffer());
        return { bytes, source: "cache", location: cacheKey };
      }
    } catch {
      // Cache Storage may be unavailable in restricted workers or non-secure origins.
    }
  }

  if (!url || !fetchFn) {
    return null;
  }

  const response = await fetchFn(url);
  if (!response.ok) {
    return null;
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  const check = await verifyWasmIntegrity(bytes, sha256, filename, {
    isUserOverride,
    allowUnverifiedOverride,
  });

  if (check.ok && check.verified && cacheStorage && !isUserOverride) {
    try {
      const cache = await cacheStorage.open(cacheName);
      const copy = new Uint8Array(bytes);
      await cache.put(
        cacheKey,
        new Response(copy, {
          status: 200,
          headers: { "Content-Type": "application/wasm" },
        }),
      );
    } catch {
      // Non-fatal: still return validated in-memory bytes.
    }
  }

  return {
    bytes,
    source: isUserOverride ? "user-override" : "cache",
    location: url,
  };
}

/** Creates a browser / Web Worker WASM loader backed by Cache Storage + SHA-256 verification. */
export function createWebBrepLoader(options: WebBrepLoaderOptions = {}): BrepWasmLoader {
  const cacheName = options.cacheName ?? WEB_WASM_CACHE_NAME;
  const fetchFn = options.fetchFn ?? (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : undefined);
  const allowOverride = Boolean(options.allowUnverifiedOverride);

  return {
    allowUnverifiedOverride: allowOverride,
    loadReplicadWasm() {
      const override = options.brepWasmUrl?.trim();
      return readFromCacheOrFetch(
        TIER2_OCCT_PROVENANCE.replicadOcct.sha256,
        TIER2_OCCT_PROVENANCE.replicadOcct.filename,
        override,
        cacheName,
        fetchFn,
        Boolean(override),
        allowOverride,
      );
    },
    loadOcctImportWasm() {
      const override = options.occtImportWasmUrl?.trim();
      return readFromCacheOrFetch(
        TIER2_OCCT_PROVENANCE.occtImportJs.sha256,
        TIER2_OCCT_PROVENANCE.occtImportJs.filename,
        override,
        cacheName,
        fetchFn,
        Boolean(override),
        allowOverride,
      );
    },
  };
}

/** Stores verified WASM bytes into Web Cache Storage under the content-addressed key. */
export async function storeWasmInWebCache(
  bytes: Uint8Array,
  expectedSha256: string,
  filename: string,
  cacheName = WEB_WASM_CACHE_NAME,
): Promise<{ cacheKey: string; sha256: string }> {
  const check = await verifyWasmIntegrity(bytes, expectedSha256, filename);
  if (!check.ok) {
    throw new Error(check.diagnostics[0]?.message ?? `SHA-256 verification failed for ${filename}`);
  }
  if (typeof globalThis.caches === "undefined") {
    throw new Error("Web Cache Storage API is unavailable in this runtime.");
  }
  const cacheKey = buildWebCacheKey(expectedSha256, filename);
  const cache = await globalThis.caches.open(cacheName);
  await cache.put(
    cacheKey,
    new Response(new Uint8Array(bytes), {
      status: 200,
      headers: { "Content-Type": "application/wasm" },
    }),
  );
  return { cacheKey, sha256: check.actualSha256 };
}
