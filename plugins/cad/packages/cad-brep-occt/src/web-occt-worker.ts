// SPDX-License-Identifier: LGPL-2.1-only WITH OCCT-exception-1.0
import { CadBrepEngine } from "./brep-bridge.js";
import { createWebBrepLoader } from "./web-cache.js";
import { computeBrep } from "./companion-job.js";

const endpoint = globalThis as unknown as {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(value: unknown): void;
};

endpoint.onmessage = ({ data }) => {
  endpoint.onmessage = null;
  const isHostEnvelope =
    Boolean(data) &&
    typeof data === "object" &&
    (data as { kind?: unknown }).kind === "biubiu-companion-compute" &&
    typeof (data as { raw?: unknown }).raw === "string";
  const raw = isHostEnvelope ? (data as { raw: string }).raw : data;
  if (typeof raw !== "string") {
    endpoint.postMessage(isHostEnvelope ? { ok: false, error: "BREP_INVALID_REQUEST" } : { error: "BREP_INVALID_REQUEST" });
    return;
  }
  const loader = createWebBrepLoader({
    brepWasmUrl: new URL("./replicad_single.wasm", import.meta.url).href,
    occtImportWasmUrl: new URL("./occt-import-js.wasm", import.meta.url).href,
    fetchFn: (url) => fetch(url, { credentials: "omit", redirect: "error", mode: "same-origin" }),
  });
  computeBrep(raw, new CadBrepEngine({ loader })).then(
    (value) => endpoint.postMessage(isHostEnvelope ? { ok: true, result: value } : { value }),
    (err) => {
      const msg = err instanceof Error ? err.message : "BREP_FAILED";
      endpoint.postMessage(isHostEnvelope ? { ok: false, error: msg } : { error: msg });
    },
  );
};
