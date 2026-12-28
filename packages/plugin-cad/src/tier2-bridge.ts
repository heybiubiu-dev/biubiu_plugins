import type { CadImportDiagnostic, CadMesh3D, Tier2AvailabilityStatus } from "./types.js";
import { tCad } from "./i18n.js";

/**
 * Optional lazy Tier-2 B-Rep provider interface (`@heybiubiu/cad-brep-occt`,
 * physically isolated LGPL-2.1-only WITH OCCT-exception-1.0 companion package).
 *
 * The main MIT `.biupkg` (`heybiubiu-cad-0.1.0.biupkg`) NEVER bundles OCCT code or WASM.
 * A host or integration harness may register a SHA-256-verified Tier-2 adapter at runtime.
 */
export interface Tier2BrepAdapter {
  readonly license: "LGPL-2.1-only WITH OCCT-exception-1.0";
  readonly expectedSha256?: string;
  readonly actualSha256?: string;
  isReady(): boolean;
  applyOperation(op: {
    kind: "fillet" | "chamfer" | "shell" | "draft";
    meshOrHandle: unknown;
    params: Record<string, unknown>;
  }): Promise<CadMesh3D>;
  importStep(stepText: string): Promise<{
    solid: CadMesh3D;
    metadata: Record<string, unknown>;
    diagnostics: CadImportDiagnostic[];
  }>;
  exportStep(solid: unknown, options?: { schema?: "AP214" | "AP242"; name?: string }): Promise<string>;
}

let registeredTier2Adapter: Tier2BrepAdapter | null = null;

export function registerTier2BrepAdapter(adapter: Tier2BrepAdapter | null): void {
  registeredTier2Adapter = adapter;
}

function verifiedIdentity(adapter: Tier2BrepAdapter): boolean {
  const expected = adapter.expectedSha256;
  return adapter.license === "LGPL-2.1-only WITH OCCT-exception-1.0"
    && typeof expected === "string" && /^[a-f0-9]{64}$/i.test(expected)
    && typeof adapter.actualSha256 === "string"
    && expected.toLowerCase() === adapter.actualSha256.toLowerCase();
}

export function getTier2Status(locale?: string): Tier2AvailabilityStatus {
  if (!registeredTier2Adapter) {
    return {
      available: false,
      license: "LGPL-2.1-only WITH OCCT-exception-1.0",
      packageName: "@heybiubiu/cad-brep-occt",
      reason: tCad("tier2.absent", { feature: "OCCT B-Rep / STEP" }, locale),
    };
  }
  if (!verifiedIdentity(registeredTier2Adapter)) {
    return {
      available: false,
      license: "LGPL-2.1-only WITH OCCT-exception-1.0",
      packageName: "@heybiubiu/cad-brep-occt",
      sha256: registeredTier2Adapter.actualSha256,
      reason: tCad("tier2.checksum_mismatch", undefined, locale),
    };
  }
  if (!registeredTier2Adapter.isReady()) {
    return {
      available: false,
      license: "LGPL-2.1-only WITH OCCT-exception-1.0",
      packageName: "@heybiubiu/cad-brep-occt",
      reason: tCad("tier2.absent", { feature: "OCCT B-Rep / STEP" }, locale),
    };
  }
  return {
    available: true,
    license: "LGPL-2.1-only WITH OCCT-exception-1.0",
    packageName: "@heybiubiu/cad-brep-occt",
    ...(registeredTier2Adapter.actualSha256 ? { sha256: registeredTier2Adapter.actualSha256 } : {}),
  };
}

export function getTier2AdapterIfVerified(feature: string, locale?: string): {
  ok: true;
  adapter: Tier2BrepAdapter;
} | {
  ok: false;
  diagnostic: CadImportDiagnostic;
} {
  const status = getTier2Status(locale);
  if (!status.available || !registeredTier2Adapter) {
    const isChecksum = registeredTier2Adapter && !verifiedIdentity(registeredTier2Adapter);
    return {
      ok: false,
      diagnostic: {
        code: isChecksum ? "TIER2_CHECKSUM_MISMATCH" : "TIER2_OCCT_ABSENT",
        severity: "warn",
        messageKey: isChecksum ? "tier2.checksum_mismatch" : "tier2.absent",
        messageParams: isChecksum ? {} : { feature },
        message: isChecksum
          ? tCad("tier2.checksum_mismatch", undefined, locale)
          : tCad("tier2.absent", { feature }, locale),
      },
    };
  }
  return { ok: true, adapter: registeredTier2Adapter };
}
