// SPDX-License-Identifier: MIT
import type { PluginMcpToolHandler } from "@biubiu/plugin-sdk";
import { base64ToBytes, encodeBase64 } from "./source-code.js";
import {
  applyDwgUndoViaWasm,
  moveDwgLine,
  patchDwgEntitiesViaWasm,
  type DwgEditOp,
  type DwgUndoDelta,
} from "./wasm-bridge.js";

const MAX_LEGACY_B64_LEN = 1398104; // 1 MiB binary
const MAX_PATCH_B64_LEN = 44739244; // 32 MiB binary

function fields(obj: unknown, allowed: string[]): obj is Record<string, unknown> {
  return (
    !!obj && typeof obj === "object" && !Array.isArray(obj) && Object.keys(obj).every((k) => allowed.includes(k))
  );
}

function validBase64(dataBase64: unknown, maxLen: number): dataBase64 is string {
  return (
    typeof dataBase64 === "string" &&
    dataBase64.length >= 4 &&
    dataBase64.length <= maxLen &&
    dataBase64.length % 4 === 0 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(dataBase64)
  );
}

export const cadPatchDwgTool: PluginMcpToolHandler = {
  name: "cad_patch_dwg",
  async execute(input) {
    try {
      if (!input || typeof input !== "object" || Array.isArray(input)) throw Error("DWG_EDIT_INPUT");
      const rec = input as Record<string, unknown>;

      // Mode 1: undo restoration via exact byte-delta undo runs
      if (rec.undoDelta !== undefined) {
        if (!fields(rec, ["dataBase64", "undoDelta"]) || !validBase64(rec.dataBase64, MAX_PATCH_B64_LEN)) {
          throw Error("DWG_EDIT_INPUT");
        }
        const undone = applyDwgUndoViaWasm(rec.dataBase64, rec.undoDelta as DwgUndoDelta);
        const restored = base64ToBytes(undone.dwgBase64);
        return {
          result: {
            ok: true,
            mode: "undo",
            candidateOnly: true,
            requiresIndependentReview: true,
            sha256: undone.sha256,
            byteLength: restored.length,
            dataBase64: undone.dwgBase64,
            dwgBase64: undone.dwgBase64,
          },
        };
      }

      // Mode 2: variable-length multi-entity surgical batch ops (up to 32 MiB DWG)
      if (rec.ops !== undefined) {
        if (
          !fields(rec, ["dataBase64", "ops", "units"]) ||
          !validBase64(rec.dataBase64, MAX_PATCH_B64_LEN) ||
          !Array.isArray(rec.ops) ||
          rec.ops.length === 0
        ) {
          throw Error("DWG_EDIT_INPUT");
        }
        const units = rec.units === undefined ? "drawing" : rec.units;
        if (units !== "drawing" && units !== "mm") throw Error("DWG_EDIT_INPUT");
        const source = base64ToBytes(rec.dataBase64);
        if (encodeBase64(source) !== rec.dataBase64) throw Error("DWG_EDIT_ENCODING");
        const patched = patchDwgEntitiesViaWasm(rec.dataBase64, rec.ops as DwgEditOp[], units);
        return {
          result: {
            ok: true,
            mode: "patch_entities",
            candidateOnly: true,
            requiresIndependentReview: true,
            byteLength: patched.report.afterBytes,
            beforeSha256: patched.report.beforeSha256,
            afterSha256: patched.report.afterSha256,
            report: patched.report,
            undoDelta: patched.undoDelta,
            diagnostics: patched.report.warnings,
            dataBase64: patched.dwgBase64,
            dwgBase64: patched.dwgBase64,
          },
        };
      }

      // Mode 3: legacy fixed-length single-line move (preserves original SHA-256 contract)
      if (!fields(rec, ["dataBase64", "move"]) || !fields(rec.move, ["handle", "dxMm", "dyMm"])) {
        throw Error("DWG_EDIT_INPUT");
      }
      const {
        dataBase64,
        move: { handle, dxMm, dyMm },
      } = rec as { dataBase64: unknown; move: { handle: unknown; dxMm: unknown; dyMm: unknown } };
      if (
        typeof handle !== "string" ||
        typeof dxMm !== "number" ||
        typeof dyMm !== "number" ||
        !validBase64(dataBase64, MAX_LEGACY_B64_LEN)
      ) {
        throw Error("DWG_EDIT_INPUT");
      }
      const source = base64ToBytes(dataBase64);
      if (encodeBase64(source) !== dataBase64) throw Error("DWG_EDIT_ENCODING");
      const copy = moveDwgLine(source, handle, dxMm, dyMm);
      let changedBytes = 0;
      for (let i = 0; i < copy.length; i++) if (copy[i] !== source[i]) changedBytes++;
      if (!changedBytes) throw Error("DWG_EDIT_EMPTY");
      return {
        result: {
          ok: true,
          candidateOnly: true,
          requiresIndependentReview: true,
          handle: handle.toUpperCase(),
          dxMm,
          dyMm,
          changedBytes,
          byteLength: copy.length,
          dataBase64: encodeBase64(copy),
        },
      };
    } catch (error) {
      return { result: { ok: false, error: error instanceof Error ? error.message : "DWG_EDIT_REFUSED" } };
    }
  },
};
