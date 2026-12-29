// SPDX-License-Identifier: LGPL-2.1-only WITH OCCT-exception-1.0
// Trusted opt-in host side only. Never load guest-selected modules or file paths.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, parentPort, workerData, isMainThread } from "node:worker_threads";
import { CadBrepEngine } from "./brep-bridge.js";
import { computeBrep } from "./companion-job.js";
import { createNodeBrepEngine, createNodeBrepLoader } from "./node-cache.js";
import { TIER2_OCCT_PROVENANCE, type BrepLoadedBinary, type BrepWasmLoader } from "./types.js";

function createStagedCompanionEngine(): CadBrepEngine {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const siblingReplicad = path.join(here, TIER2_OCCT_PROVENANCE.replicadOcct.filename);
  const siblingOcctImport = path.join(here, TIER2_OCCT_PROVENANCE.occtImportJs.filename);
  const hasSiblingReplicad = fs.existsSync(siblingReplicad);
  const hasSiblingOcctImport = fs.existsSync(siblingOcctImport);

  if (!hasSiblingReplicad && !hasSiblingOcctImport) {
    return createNodeBrepEngine({
      ignoreEnv: false,
      allowUnverifiedOverride: process.env["BIUBIU_CAD_BREP_ALLOW_UNVERIFIED_OVERRIDE"] === "1",
    });
  }

  const allowUnverifiedOverride = process.env["BIUBIU_CAD_BREP_ALLOW_UNVERIFIED_OVERRIDE"] === "1";
  const fallback = createNodeBrepLoader({ ignoreEnv: true, allowUnverifiedOverride });

  const loadWithSibling = async (
    envVar: string,
    siblingPath: string,
    hasSibling: boolean,
    fallbackLoad: () => Promise<BrepLoadedBinary | null>,
  ): Promise<BrepLoadedBinary | null> => {
    const envPath = process.env[envVar]?.trim();
    if (envPath) {
      try {
        const stat = await fsp.stat(envPath);
        if (!stat.isFile()) return null;
        return { bytes: new Uint8Array(await fsp.readFile(envPath)), source: "user-override", location: envPath };
      } catch {
        return null;
      }
    }
    if (hasSibling) {
      try {
        const stat = await fsp.stat(siblingPath);
        if (stat.isFile()) {
          return { bytes: new Uint8Array(await fsp.readFile(siblingPath)), source: "bundled", location: siblingPath };
        }
      } catch {
        // Fall through to fallback loader.
      }
    }
    return fallbackLoad();
  };

  const loader: BrepWasmLoader = {
    allowUnverifiedOverride,
    loadReplicadWasm() {
      return loadWithSibling(
        "BIUBIU_CAD_BREP_WASM_PATH",
        siblingReplicad,
        hasSiblingReplicad,
        () => fallback.loadReplicadWasm(),
      );
    },
    loadOcctImportWasm() {
      return loadWithSibling(
        "BIUBIU_CAD_OCCT_IMPORT_WASM_PATH",
        siblingOcctImport,
        hasSiblingOcctImport,
        () => fallback.loadOcctImportWasm(),
      );
    },
  };

  return new CadBrepEngine({ loader });
}

if (!isMainThread && workerData && typeof workerData === "object") {
  const kind = (workerData as { kind?: unknown }).kind;
  const raw = (workerData as { raw?: unknown }).raw;
  if (kind === "biubiu-companion-compute" && typeof raw === "string") {
    computeBrep(raw, createStagedCompanionEngine()).then(
      (result) => parentPort!.postMessage({ ok: true, result }),
      (error) => parentPort!.postMessage({ ok: false, error: error instanceof Error ? error.message : "BREP_FAILED" }),
    );
  } else if (kind === "cad-occt-compute" && typeof raw === "string") {
    computeBrep(raw, createNodeBrepEngine({ ignoreEnv: true })).then(
      (value) => parentPort!.postMessage({ value }),
      (error) => parentPort!.postMessage({ error: error instanceof Error ? error.message : "BREP_FAILED" }),
    );
  }
}

/** Supply explicitly as PluginHost({ companions: createOcctCompanions() }).
 * One isolated job at a time, no engine globals shared between documents. */
export function createOcctCompanions() {
  let busy = false;
  async function invoke(raw: string, signal?: AbortSignal): Promise<string> {
    if (busy || Buffer.byteLength(raw) > 4194304) throw Error("BREP_BUSY_OR_OVERSIZE");
    signal?.throwIfAborted();
    const worker = new Worker(new URL("./companion.js", import.meta.url), {
      execArgv: [],
      workerData: { kind: "cad-occt-compute", raw },
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
    busy = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: () => void = () => {};
    try {
      return await new Promise<string>((resolve, reject) => {
        abort = () => reject(Error("BREP_ABORTED"));
        signal?.addEventListener("abort", abort, { once: true });
        timer = setTimeout(() => reject(Error("BREP_TIMEOUT")), 30000);
        worker.once("error", reject);
        worker.once("exit", () => reject(Error("BREP_STOPPED")));
        worker.once("message", (m) => (typeof m.value === "string" ? resolve(m.value) : reject(Error(m.error))));
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      try {
        await worker.terminate();
      } finally {
        busy = false;
      }
    }
  }
  return new Map([["heybiubiu.cad", invoke]]);
}
