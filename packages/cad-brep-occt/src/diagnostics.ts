/**
 * Pure diagnostic types and i18n keys for the optional Tier-2 OCCT B-Rep companion.
 * This module has zero WASM or Node dependencies so callers can always inspect and
 * localize fallback diagnostics even when Tier-2 binaries are not installed.
 */

export type BrepDiagnosticSeverity = "info" | "warning" | "error";

export type BrepDiagnosticCode =
  | "BREP_WASM_NOT_INSTALLED"
  | "BREP_WASM_SHA256_MISMATCH"
  | "BREP_WASM_INVALID_BINARY"
  | "BREP_WASM_LOAD_FAILED"
  | "BREP_USER_OVERRIDE_ACTIVE"
  | "BREP_STEP_PARSE_FAILED"
  | "BREP_STEP_EMPTY"
  | "BREP_IGES_PARSE_FAILED"
  | "BREP_IGES_EXPORT_REQUIRES_CUSTOM_WASM"
  | "BREP_BREP_PARSE_FAILED"
  | "BREP_FILLET_FAILED"
  | "BREP_CHAMFER_FAILED"
  | "BREP_SHELL_FAILED"
  | "BREP_BOOLEAN_FAILED"
  | "BREP_INVALID_SOLID"
  | "BREP_MEMORY_GUARD"
  | "BREP_INVALID_PARAMS"
  | "BREP_HLR_FAILED";

export const BREP_I18N_KEYS: Readonly<Record<BrepDiagnosticCode, string>> = {
  BREP_WASM_NOT_INSTALLED: "cad.brep.error.wasmNotInstalled",
  BREP_WASM_SHA256_MISMATCH: "cad.brep.error.wasmSha256Mismatch",
  BREP_WASM_INVALID_BINARY: "cad.brep.error.wasmInvalidBinary",
  BREP_WASM_LOAD_FAILED: "cad.brep.error.wasmLoadFailed",
  BREP_USER_OVERRIDE_ACTIVE: "cad.brep.info.userOverrideActive",
  BREP_STEP_PARSE_FAILED: "cad.brep.error.stepParseFailed",
  BREP_STEP_EMPTY: "cad.brep.error.stepEmpty",
  BREP_IGES_PARSE_FAILED: "cad.brep.error.igesParseFailed",
  BREP_IGES_EXPORT_REQUIRES_CUSTOM_WASM: "cad.brep.error.igesExportRequiresCustomWasm",
  BREP_BREP_PARSE_FAILED: "cad.brep.error.brepParseFailed",
  BREP_FILLET_FAILED: "cad.brep.error.filletFailed",
  BREP_CHAMFER_FAILED: "cad.brep.error.chamferFailed",
  BREP_SHELL_FAILED: "cad.brep.error.shellFailed",
  BREP_BOOLEAN_FAILED: "cad.brep.error.booleanFailed",
  BREP_INVALID_SOLID: "cad.brep.warning.invalidSolid",
  BREP_MEMORY_GUARD: "cad.brep.error.memoryGuard",
  BREP_INVALID_PARAMS: "cad.brep.error.invalidParams",
  BREP_HLR_FAILED: "cad.brep.error.hlrFailed",
};

export interface BrepDiagnostic {
  code: BrepDiagnosticCode;
  severity: BrepDiagnosticSeverity;
  i18nKey: string;
  message: string;
  params?: Record<string, string | number | boolean>;
}

export function createBrepDiagnostic(
  code: BrepDiagnosticCode,
  severity: BrepDiagnosticSeverity,
  message: string,
  params?: Record<string, string | number | boolean>,
): BrepDiagnostic {
  const diag: BrepDiagnostic = {
    code,
    severity,
    i18nKey: BREP_I18N_KEYS[code],
    message,
  };
  if (params !== undefined) {
    diag.params = params;
  }
  return diag;
}

export class BrepOperationError extends Error {
  readonly diagnostic: BrepDiagnostic;

  constructor(diagnostic: BrepDiagnostic, options?: ErrorOptions) {
    super(diagnostic.message, options);
    this.name = "BrepOperationError";
    this.diagnostic = diagnostic;
  }
}

export class BrepUnavailableError extends BrepOperationError {
  constructor(diagnostic: BrepDiagnostic, options?: ErrorOptions) {
    super(diagnostic, options);
    this.name = "BrepUnavailableError";
  }
}
