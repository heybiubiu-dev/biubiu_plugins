// SPDX-License-Identifier: MIT
// Kernel stress only; not a claim that a million-entity canvas was rendered.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setCadWasmInstance, invokeCadWasmJson } from "../packages/plugin-cad/dist/index.js";
import { resolveBiubiuHostRoot } from "../../../scripts/resolve-host-root.mjs";
const HOST_ROOT = resolveBiubiuHostRoot(path.dirname(fileURLToPath(import.meta.url)));
const { unpackBiupkgFromBytes } = await import(
  pathToFileURL(path.join(HOST_ROOT, "packages/plugin-sdk/dist/biupkg-core.js"))
);
const pkg = "heybiubiu-cad-0.1.1.biupkg";
const expectedSha256 = fs
  .readFileSync(pkg + ".sha256", "utf8")
  .trim()
  .split(/\s/)[0];
const { files } = await unpackBiupkgFromBytes(fs.readFileSync(pkg), { expectedSha256 });
const mod = new WebAssembly.Module(files.get("dist/cad_core_wasm.wasm"));
const count = 1_000_000;
const rows = [];
for (let round = 0; round < 3; round++) {
  const instance = new WebAssembly.Instance(mod, {});
  setCadWasmInstance(instance);
  const entities = Array.from({ length: count }, (_, i) => {
    const x = (i % 1000) * 10 + round,
      y = Math.floor(i / 1000) * 10;
    return { kind: "line", id: "e" + i, start: [x, y], end: [x + 4, y + 3] };
  });
  const t = performance.now();
  const { handle, entityCount } = invokeCadWasmJson("geom2d.osnap_index", { entities });
  const buildMs = performance.now() - t;
  assert.equal(entityCount, count);
  const samples = [];
  const query = (cursor) =>
    invokeCadWasmJson("geom2d.osnap_query", { handle, cursor, radius: 0.25, modes: ["endpoint"] }).hits;
  for (let n = 0; n < 10003; n++) {
    const i = (n * 104729 + round * 973) % count;
    const point = [(i % 1000) * 10 + round, Math.floor(i / 1000) * 10];
    const start = performance.now();
    const hits = query(point);
    const ms = performance.now() - start;
    if (n >= 3) samples.push(ms);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].entityId, "e" + i);
    assert.deepEqual(hits[0].point, point);
    if (round) assert.equal(query([point[0] - 1, point[1]]).length, 0);
  }
  samples.sort((a, b) => a - b);
  assert.ok(invokeCadWasmJson("geom2d.osnap_drop", { handle }).removed);
  assert.throws(() => query([1, 2]), /unknown osnap index/);
  const row = {
    round,
    entityCount,
    buildMs,
    samples: samples.length,
    median: samples[4999],
    p95: samples[9499],
    max: samples.at(-1),
    wasmBytes: instance.exports.memory.buffer.byteLength,
    rssMaxKiB: process.resourceUsage().maxRSS,
  };
  console.log(JSON.stringify(row));
  rows.push(row);
  assert.ok(row.p95 <= 50);
  setCadWasmInstance(null);
}
fs.writeFileSync(
  ".temp/cad/million-index-" + expectedSha256.slice(0, 8) + ".json",
  JSON.stringify({ expectedSha256, rows }, null, 2) + "\n",
);
