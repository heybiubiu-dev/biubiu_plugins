import { createBrepDiagnostic, type BrepDiagnostic } from "./diagnostics.js";

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00] as const;

export function hasValidWasmMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < WASM_MAGIC.length) {
    return false;
  }
  for (let i = 0; i < WASM_MAGIC.length; i += 1) {
    if (bytes[i] !== WASM_MAGIC[i]) {
      return false;
    }
  }
  return true;
}

export function normalizeSha256(hex: string): string {
  return hex.trim().toLowerCase();
}

export function isValidSha256Hex(hex: string): boolean {
  return /^[a-f0-9]{64}$/.test(normalizeSha256(hex));
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += (bytes[i] as number).toString(16).padStart(2, "0");
  }
  return out;
}

/** Portable SHA-256 digest using Web Crypto API (Node 20+, Electron, Browser, Web Worker). */
export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("Web Crypto SubtleCrypto API is unavailable in this runtime.");
  }
  const view = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? (bytes as Uint8Array<ArrayBuffer>)
    : new Uint8Array(bytes);
  const digest = await subtle.digest("SHA-256", view);
  return bytesToHex(new Uint8Array(digest));
}

export interface WasmIntegrityResult {
  ok: boolean;
  verified: boolean;
  actualSha256: string;
  expectedSha256: string;
  diagnostics: BrepDiagnostic[];
}

export async function verifyWasmIntegrity(
  bytes: Uint8Array,
  expectedSha256: string,
  label: string,
  options?: { allowUnverifiedOverride?: boolean; isUserOverride?: boolean },
): Promise<WasmIntegrityResult> {
  const normalizedExpected = normalizeSha256(expectedSha256);
  const diagnostics: BrepDiagnostic[] = [];

  if (!hasValidWasmMagic(bytes)) {
    diagnostics.push(
      createBrepDiagnostic(
        "BREP_WASM_INVALID_BINARY",
        "error",
        `Invalid WebAssembly binary header for ${label} (${bytes.byteLength} bytes).`,
        { label, bytes: bytes.byteLength },
      ),
    );
    return { ok: false, verified: false, actualSha256: "", expectedSha256: normalizedExpected, diagnostics };
  }

  const actualSha256 = await computeSha256Hex(bytes);
  if (actualSha256 === normalizedExpected) {
    return { ok: true, verified: true, actualSha256, expectedSha256: normalizedExpected, diagnostics };
  }

  if (options?.allowUnverifiedOverride && options.isUserOverride) {
    diagnostics.push(
      createBrepDiagnostic(
        "BREP_USER_OVERRIDE_ACTIVE",
        "info",
        `Loaded user-replaced LGPL-2.1 OCCT WASM for ${label} (sha256=${actualSha256}, pinned=${normalizedExpected}).`,
        { label, sha256: actualSha256, expectedSha256: normalizedExpected },
      ),
    );
    return { ok: true, verified: false, actualSha256, expectedSha256: normalizedExpected, diagnostics };
  }

  diagnostics.push(
    createBrepDiagnostic(
      "BREP_WASM_SHA256_MISMATCH",
      "error",
      `SHA-256 mismatch for ${label}: expected ${normalizedExpected}, got ${actualSha256}.`,
      { label, expectedSha256: normalizedExpected, actualSha256 },
    ),
  );
  return { ok: false, verified: false, actualSha256, expectedSha256: normalizedExpected, diagnostics };
}
