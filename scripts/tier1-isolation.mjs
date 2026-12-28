// SPDX-License-Identifier: MIT
// Check every emitted module and archive entry, not just the worker entrypoint.
export function forbiddenTier1Artifact(name) {
  const lower = name.toLowerCase().replaceAll("\\", "/");
  return /cad[-_]brep[-_]occt|opencascade|occt-import-js|license\.occt|replicad[_-](?:single|multi)/.test(lower)
    || (lower.endsWith(".wasm") && lower.split("/").at(-1) !== "cad_core_wasm.wasm");
}

export function forbiddenTier1Import(source) {
  return /\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)["'](?:node:|[^"']*(?:cad[-_]brep[-_]occt|replicad|opencascade|occt-import-js))/.test(source);
}
