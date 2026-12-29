// SPDX-License-Identifier: LGPL-2.1-only WITH OCCT-exception-1.0
// Trusted browser host module. Only static sibling assets, never URLs from guests.
export function createWebOcctCompanions() {
  let busy = false;
  async function invoke(raw: string, signal?: AbortSignal): Promise<string> {
    if (busy || typeof raw !== "string" || new TextEncoder().encode(raw).length > 4194304)
      throw Error("BREP_BUSY_OR_OVERSIZE");
    signal?.throwIfAborted();
    const worker = new Worker(new URL("./web-occt-worker.js", import.meta.url), { type: "module" });
    busy = true;
    let timer: number | undefined;
    let abort = () => {};
    try {
      return await new Promise<string>((resolve, reject) => {
        abort = () => reject(Error("BREP_ABORTED"));
        signal?.addEventListener("abort", abort, { once: true });
        timer = window.setTimeout(() => reject(Error("BREP_TIMEOUT")), 30000);
        worker.onerror = (e) => reject(Error(e.message || "BREP_FAILED"));
        worker.onmessageerror = () => reject(Error("BREP_RESPONSE"));
        worker.onmessage = ({ data }) =>
          typeof data?.value === "string" ? resolve(data.value) : reject(Error(data?.error || "BREP_FAILED"));
        worker.postMessage(raw);
      });
    } finally {
      window.clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      worker.terminate();
      busy = false;
    }
  }
  return new Map([["heybiubiu.cad", invoke]]);
}
