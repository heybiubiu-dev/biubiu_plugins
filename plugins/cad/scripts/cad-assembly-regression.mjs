#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveBiubiuHostRoot } from "../../../scripts/resolve-host-root.mjs";
const HOST_ROOT = resolveBiubiuHostRoot(path.dirname(fileURLToPath(import.meta.url)));
const load = (p) => import(pathToFileURL(path.join(HOST_ROOT, "packages", p, "dist/index.js")));
const { PluginHost } = await load("plugin-host");
const { applyPluginDocumentOps } = await load("canvas-mcp");
const { packBiuArchive, unpackBiuArchive } = await load("biu-archive");
const pluginId = "heybiubiu.cad";
const options = { builtinPluginDirs: [path.resolve("packages/plugin-cad")] };
const host = new PluginHost(options);
const context = {
  document: {
    version: "2.40",
    activePageId: "p",
    pages: [{ id: "p", name: "Page", width: 600, height: 420, children: [] }],
    children: [],
  },
  resolvedVariables: {},
};
const fixture = (count) => ({
  definitions: [
    { id: "block", features: [{ kind: "box", width: 6, depth: 4, height: 2 }] },
    { id: "pin", features: [{ kind: "cylinder", radius: 1, height: 3, segments: 16 }] },
    {
      id: "unit",
      instances: [
        { id: "body", ref: "block", at: [0, 0, 0] },
        { id: "rod", ref: "pin", at: [6, 0, 0] },
      ],
    },
  ],
  instances: Array.from({ length: count }, (_, i) => ({
    id: "u" + i,
    ref: "unit",
    at: [(i % 10) * 20, Math.floor(i / 10) * 20, 0],
    rz: (i % 4) * 90,
  })),
});
try {
  await host.init();
  const invoke = (assembly) =>
    host
      .getMcpToolDescriptors()
      .find((t) => t.name.endsWith("__cad_build_assembly"))
      .execute({ assembly, nodeId: "module" }, context);
  for (const [modify, pattern] of [
    [(a) => (a.definitions[2].instances[0].ref = "unit"), /CYCLIC/],
    [(a) => (a.instances[1].at = [0, 0, 0]), /OVERLAPPING/],
    [(a) => (a.instances[0].rz = 30), /PLACEMENT/],
    [(a) => (a.instances[0].ref = "none"), /UNKNOWN/],
  ]) {
    const a = fixture(2);
    modify(a);
    const out = await invoke(a);
    assert.equal(out.result.ok, false);
    assert.match(out.result.error, pattern);
    assert.equal(out.ops?.length ?? 0, 0);
  }
  const units = process.argv.includes("--large") ? 500 : 50;
  const model = fixture(units);
  let volume;
  for (const width of [6, 7]) {
    model.definitions[0].features[0].width = width;
    const t = performance.now();
    const out = await invoke(model);
    assert.ok(out.result.ok, out.result.error);
    const { instanceCount, bom, volumeMm3 } = out.result;
    assert.equal(instanceCount, 2 * units);
    assert.deepEqual(
      bom.map((x) => x.quantity),
      [units, units],
    );
    assert.equal(bom[0].unitVolumeMm3, 8 * width);
    if (volume !== undefined) assert.ok(Math.abs(volumeMm3 - volume - 8 * units) < 1e-7);
    volume = volumeMm3;
    const applied = applyPluginDocumentOps(context.document, out.ops, { pageId: "p", pluginId });
    assert.equal(applied.appliedCount, 1);
    context.document = applied.document;
    assert.equal(context.document.pages[0].children.length, 1);
    console.log({
      width,
      instanceCount,
      volumeMm3,
      ms: Math.round(performance.now() - t),
      props: JSON.stringify(out.ops[0].node.props).length,
    });
  }
  const bytes = packBiuArchive({ document: context.document });
  const dir = fs.mkdtempSync(path.resolve(".temp/cad", "assembly-" + units * 2 + "-"));
  console.log("artifacts", dir);
  const save = (name, data) => fs.writeFileSync(path.join(dir, name), data, { flag: "wx" });
  save("assembly.biu", bytes);
  save("assembly.json", JSON.stringify(model, null, 2));
  const { document } = unpackBiuArchive(fs.readFileSync(path.join(dir, "assembly.biu")));
  const next = new PluginHost(options);
  try {
    await next.init();
    const n = document.pages[0].children[0];
    const c = await next.compilePluginNode(pluginId, n);
    assert.ok(c.ok && !c.fallbackUsed, c.error);
    const exp = (id) => next.exportWithPlugin(pluginId, "cad-" + id, { ...context, document });
    const csv = (await exp("bom-csv")).content;
    assert.equal(csv.trim().split("\n").length, 3);
    assert.ok(csv.includes("module/block,cad_solid_view,0,," + units + ",7.0×4.0×2.0,56.00,"));
    assert.ok(csv.includes("module/pin,cad_solid_view,0,," + units + ","));
    // Measure the raw encoder even when the delivery guard rejects the result.
    const raw = await import("../packages/plugin-cad/dist/wasm-bridge.js");

    raw.setCadWasmModule(new WebAssembly.Module(fs.readFileSync("packages/plugin-cad/dist/cad_core_wasm.wasm")));
    const parts = raw.resolveAssembly(n.props).instances.map((i) => raw.cadMeshToRustMesh(i.mesh));
    const stl = raw.exportStlViaWasm({ parts, name: "drawing" }, false);
    const triangles = new DataView(stl.buffer, stl.byteOffset).getUint32(80, true);
    // Cylinder has two lateral and two cap fan triangles per sector.
    assert.equal(triangles, (12 + 4 * 16) * units);
    const data = new DataView(stl.buffer, stl.byteOffset, stl.byteLength);
    let signedVolume = 0;
    for (let i = 0; i < triangles; i++) {
      const xyz = Array.from({ length: 9 }, (_, k) => data.getFloat32(84 + 50 * i + 12 + 4 * k, true));
      const [x, y, z, a, b, c, u, v, w] = xyz;
      signedVolume += (x * (b * w - c * v) + y * (c * u - a * w) + z * (a * v - b * u)) / 6;
    }
    console.log({ binaryStlVolume: signedVolume, binaryError: signedVolume - volume });
    const bounds = (start, count, axis) => {
      const values = Array.from({ length: count * 3 }, (_, i) =>
        data.getFloat32(84 + 50 * (start + Math.floor(i / 3)) + 12 + 12 * (i % 3) + axis * 4, true),
      );
      return [Math.min(...values), Math.max(...values)];
    };
    // Second module rotates by +90 degrees about z before translation.
    assert.deepEqual(bounds(76, 12, 0), [18, 22]);
    assert.deepEqual(bounds(76 + 12, 64, 1), [5, 7]);
    assert.equal(stl.length, 84 + 50 * triangles);
    const ascii = new TextDecoder().decode((await exp("stl-ascii")).content);
    let precise = 0,
      facets = 0;
    const xyz = [];
    for (const v of ascii.matchAll(/vertex (\S+) (\S+) (\S+)/g)) {
      xyz.push(...v.slice(1).map(Number));
      if (xyz.length === 9) {
        const [x, y, z, a, b, c, u, v, w] = xyz;
        precise += (x * (b * w - c * v) + y * (c * u - a * w) + z * (a * v - b * u)) / 6;
        facets++;
        xyz.length = 0;
      }
    }
    assert.equal(facets, triangles);
    console.log({ asciiBytes: ascii.length, asciiError: precise - volume });
    assert.ok(Math.abs(precise - volume) < 0.001);
    const mf = (await exp("3mf")).content;
    assert.equal(mf[0], 80);
    assert.equal(mf[1], 75);
    save("assembly.stl", stl);
    save("assembly.3mf", mf);
    save("assembly-ascii.stl", ascii);
    save("bom.csv", csv);
    console.log({ triangles, binaryBytes: stl.length, threeMF: mf.length, bom: csv.trim().split("\n").slice(1) });
    const delivered = (await exp("stl")).content;
    assert.deepEqual(delivered, stl);
    assert.ok(
      Math.abs(signedVolume - volume) < 0.001,
      `Binary STL volume error ${signedVolume - volume} mm3 exceeds 0.001 mm3`,
    );
    console.log("Binary STL PASS: |binaryError| =", Math.abs(signedVolume - volume));
  } finally {
    await next.dispose();
  }
} finally {
  await host.dispose();
}
