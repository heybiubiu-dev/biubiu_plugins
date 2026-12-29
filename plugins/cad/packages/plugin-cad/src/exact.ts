// SPDX-License-Identifier: MIT
import type { BiubiuHostApi } from "@biubiu/plugin-sdk";
export { exactRecipe, type ExactRecipe, type ExactDagRecipe, type ExactSolidOp, type LegacyExactRecipe } from "./exact-recipe.js";
import { exactRecipe } from "./exact-recipe.js";
import type { ExactRecipe } from "./exact-recipe.js";
import {
  assemble,
  poseMatrix12,
  type AssembleExactOptions,
  type AssemblyTreeInput,
} from "./assembly.js";
import type { CadMesh3D } from "./types.js";
import { verifyStoredSolidMesh } from "./wasm-bridge.js";

const SHA = "a9335919fa64bfeaee3e241d3139ad134022682429c6688e20d8ca12093d33d9";
const CLASH_VOLUME_THRESHOLD = 1e-6;

function assertVerifiedMeta(meta: Record<string, unknown> | undefined) {
  if (
    meta?.tier !== "tier2-occt" ||
    meta.kernel !== "replicad-opencascadejs" ||
    meta.wasmVerified !== true ||
    meta.wasmSha256 !== SHA ||
    meta.license !== "LGPL-2.1-only WITH OCCT-exception-1.0"
  ) {
    throw Error("BREP_IDENTITY_MISMATCH");
  }
}

export interface HostTier2Probe {
  readonly available: boolean;
  readonly sha256?: string;
}

const hostTier2ProbeCache = new WeakMap<object, Promise<HostTier2Probe>>();

/**
 * Probe the host's isolated Tier-2 OCCT companion once per host API object.
 * Readiness requires an actual verified kernel evaluation (`1x1x1` box = `1 mm³`),
 * never just a registered RPC method. Transient errors are not cached.
 */
export async function probeHostTier2(host: BiubiuHostApi | undefined): Promise<HostTier2Probe> {
  if (!host?.invokeCompanion) return { available: false };
  const cached = hostTier2ProbeCache.get(host);
  if (cached) return cached;
  const pending = (async (): Promise<HostTier2Probe> => {
    const probe = await exactJob(host, () => ({
      op: "build",
      recipe: { size: [1, 1, 1], center: [0, 0, 0], finishes: [] },
    }));
    if (probe && Math.abs(probe.solid.volumeMm3 - 1) < 1e-9) {
      return { available: true, sha256: probe.meta.wasmSha256 };
    }
    return { available: false };
  })();
  hostTier2ProbeCache.set(host, pending);
  try {
    return await pending;
  } catch {
    hostTier2ProbeCache.delete(host);
    return { available: false };
  }
}

export async function exactJob(host: BiubiuHostApi | undefined, job: () => Record<string, unknown>) {
  if (!host?.invokeCompanion) return null;
  const request = job();
  let response: string;
  try {
    response = await host.invokeCompanion({ request: JSON.stringify(request) });
  } catch (error) {
    if (String(error).includes("COMPANION_UNAVAILABLE")) return null;
    throw error;
  }
  const { meta, metrics, vertices, indices, step, schema } = JSON.parse(response);
  assertVerifiedMeta(meta);
  if (
    metrics?.isValid !== true ||
    metrics.isWatertight !== true ||
    metrics.solidCount !== 1 ||
    ![metrics.volumeMm3, metrics.surfaceAreaMm2].every((n) => Number.isFinite(n) && n > 0)
  )
    throw Error("BREP_INVALID");
  const mesh = verifyStoredSolidMesh({
    tier: "tier2-occt",
    vertices,
    indices,
    isWatertight: true,
    volumeMm3: metrics.volumeMm3,
    surfaceAreaMm2: metrics.surfaceAreaMm2,
    centroid: metrics.centroidMm,
    bbox: { min: metrics.bboxMinMm, max: metrics.bboxMaxMm },
  });
  const solid: CadMesh3D = {
    ...mesh,
    ...(request.recipe ? { exactRecipe: JSON.stringify(request.recipe) } : {}),
    volumeMm3: metrics.volumeMm3,
    surfaceAreaMm2: metrics.surfaceAreaMm2,
  };
  if (
    request.op === "export" &&
    (typeof step !== "string" ||
      schema !== "AP242" ||
      !step.includes("AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF") ||
      !step.startsWith("ISO-10303-21;") ||
      !step.trimEnd().endsWith("END-ISO-10303-21;"))
  )
    throw Error("BREP_INVALID_STEP");
  return { solid, step: step as string, meta, metrics };
}

export interface ExactAssemblyOccurrencePayload {
  path: string;
  ref: string;
  matrix?: number[];
  at: [number, number, number];
  rotation?:
    | number
    | [number, number, number]
    | number[]
    | [[number, number, number], [number, number, number], [number, number, number]]
    | { rz?: number; rot?: [number, number, number]; axisAngle?: { axis: [number, number, number]; deg: number } };
}

export interface ExactAssemblyClash {
  pathA: string;
  pathB: string;
  volumeMm3: number;
}

export interface ExactAssemblyInterferenceResponse {
  meta: Record<string, unknown>;
  clashes: ExactAssemblyClash[];
  pairCount: number;
  testedPairCount: number;
}

export async function exactAssemblyInterference(
  host: BiubiuHostApi | undefined,
  payload: {
    definitions: Record<string, ExactRecipe>;
    occurrences: ExactAssemblyOccurrencePayload[];
    pairs: Array<[number, number]>;
  },
): Promise<ExactAssemblyInterferenceResponse | null> {
  if (!host?.invokeCompanion) return null;
  let response: string;
  try {
    response = await host.invokeCompanion({
      request: JSON.stringify({
        op: "assembly_interference",
        definitions: payload.definitions,
        occurrences: payload.occurrences,
        pairs: payload.pairs,
      }),
    });
  } catch (error) {
    if (String(error).includes("COMPANION_UNAVAILABLE")) return null;
    throw error;
  }
  const parsed = JSON.parse(response) as Partial<ExactAssemblyInterferenceResponse>;
  assertVerifiedMeta(parsed.meta);
  if (!Array.isArray(parsed.clashes)) throw Error("BREP_INVALID");
  const clashes: ExactAssemblyClash[] = parsed.clashes.map((c) => {
    if (
      !c ||
      typeof c.pathA !== "string" ||
      typeof c.pathB !== "string" ||
      typeof c.volumeMm3 !== "number" ||
      !Number.isFinite(c.volumeMm3) ||
      c.volumeMm3 <= 0
    ) {
      throw Error("BREP_INVALID");
    }
    return { pathA: c.pathA, pathB: c.pathB, volumeMm3: c.volumeMm3 };
  });
  return {
    meta: parsed.meta!,
    clashes,
    pairCount: typeof parsed.pairCount === "number" ? parsed.pairCount : payload.pairs.length,
    testedPairCount: typeof parsed.testedPairCount === "number" ? parsed.testedPairCount : payload.pairs.length,
  };
}

export interface AssembleExactResult extends ReturnType<typeof assemble> {
  clashes: ExactAssemblyClash[];
  interferenceTier: "tier2-occt" | "tier1-csg" | "analytic";
  exactMeta?: Record<string, unknown>;
}

/**
 * Full SE(3) assembly solver paired with exact Tier-2 OCCT B-Rep boolean-common
 * interference verification (`op: "assembly_interference"`).
 * Kept in `exact.ts` so `assembly.ts` has zero dependency on `exact.ts`/`wasm-bridge.ts`.
 */
export async function assembleExact(
  input: unknown,
  build: Parameters<typeof assemble>[1],
  host: BiubiuHostApi | undefined,
  options?: AssembleExactOptions,
): Promise<AssembleExactResult> {
  const broadPhasePairs: Array<[number, number]> = [];
  const assembled = assemble(input, build, {
    deferCompoundClash: true,
    broadPhasePairsOut: broadPhasePairs,
  });
  const tree = input as AssemblyTreeInput;

  if (broadPhasePairs.length === 0 && !options?.forceExact) {
    return {
      ...assembled,
      clashes: [],
      interferenceTier: "analytic",
    };
  }

  const definitions: Record<string, ExactRecipe> = {};
  for (const def of tree.definitions) {
    if (def.features !== undefined) {
      definitions[def.id] = exactRecipe(def.features, {});
    }
  }
  const occurrences = assembled.instances.map((occ) => ({
    path: occ.path,
    ref: occ.ref,
    at: occ.pose.at,
    matrix: poseMatrix12(occ.pose),
  }));

  const exactRes = broadPhasePairs.length > 0
    ? await exactAssemblyInterference(host, { definitions, occurrences, pairs: broadPhasePairs })
    : await exactAssemblyInterference(host, { definitions, occurrences, pairs: [] });

  if (exactRes) {
    if (exactRes.clashes.length > 0 && options?.throwOnClash !== false) {
      const summary = exactRes.clashes
        .map((c) => `${c.pathA}:${c.pathB}:${c.volumeMm3.toFixed(6)}`)
        .join(",");
      const err = new Error("ASSEMBLY_OVERLAPPING_BOUNDS:" + summary) as Error & {
        clashes?: ExactAssemblyClash[];
        exactMeta?: Record<string, unknown>;
      };
      err.clashes = exactRes.clashes;
      err.exactMeta = exactRes.meta;
      throw err;
    }
    return {
      ...assembled,
      clashes: exactRes.clashes,
      interferenceTier: "tier2-occt",
      exactMeta: exactRes.meta,
    };
  }

  if (options?.interferenceVolume) {
    const clashes: ExactAssemblyClash[] = [];
    for (const [ia, ib] of broadPhasePairs) {
      const a = assembled.instances[ia]!;
      const b = assembled.instances[ib]!;
      const vol = options.interferenceVolume(a.mesh, b.mesh, a.path, b.path);
      if (vol > CLASH_VOLUME_THRESHOLD) {
        clashes.push({ pathA: a.path, pathB: b.path, volumeMm3: vol });
      }
    }
    if (clashes.length > 0 && options?.throwOnClash !== false) {
      const summary = clashes.map((c) => `${c.pathA}:${c.pathB}:${c.volumeMm3.toFixed(6)}`).join(",");
      throw new Error("ASSEMBLY_OVERLAPPING_BOUNDS:" + summary);
    }
    return {
      ...assembled,
      clashes,
      interferenceTier: "tier1-csg",
    };
  }

  if (!options?.allowFallback) {
    throw new Error("COMPANION_UNAVAILABLE");
  }
  const fallback = assemble(input, build);
  return {
    ...fallback,
    clashes: [],
    interferenceTier: "analytic",
  };
}
