#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Requires the matching built SDK, plugin-host, canvas-mcp, doc-ops and biu-archive.
import fs from "node:fs";
import { rect } from "./cad-dense-input.mjs";
import * as c from "../packages/plugin-cad/dist/index.js";
c.setCadWasmModule(new WebAssembly.Module(fs.readFileSync("packages/plugin-cad/dist/cad_core_wasm.wasm")));
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { resolveBiubiuHostRoot } from "../../../scripts/resolve-host-root.mjs";
const HOST_ROOT = resolveBiubiuHostRoot(path.dirname(fileURLToPath(import.meta.url)));
const { PluginHost } = await import(
  pathToFileURL(path.join(HOST_ROOT, "packages/plugin-host/dist/index.js"))
);
const { createNodeWorkerTransportFactory } = await import(
  pathToFileURL(path.join(HOST_ROOT, "packages/plugin-host/dist/node-worker-transport.js"))
);
const { vectorReply } = await import(
  pathToFileURL(path.join(HOST_ROOT, "packages/plugin-host/dist/vector-reply.js"))
);
const transport = createNodeWorkerTransportFactory();
const replies = [];
const host = new PluginHost({
  builtinPluginDirs: [path.resolve("packages/plugin-cad")],
  transportFactory(startup) {
    const worker = transport(startup);
    const send = worker.postMessage.bind(worker);
    const bases = new Map();
    worker.postMessage = (msg) => {
      if (msg.acceptVectorSplice) bases.set(msg.id, vectorReply.capture(msg.params, startup.pluginId));
      send(msg);
    };
    const listen = worker.onMessage.bind(worker);
    worker.onMessage = (callback) =>
      listen((msg) => {
        if (msg?.kind === "rpc-response" && msg.vectorSplice) {
          const { vectorSplice, ...whole } = msg;
          whole.result = vectorReply.decode(bases.get(msg.id), msg.result, vectorSplice);
          const fullBytes = Buffer.byteLength(JSON.stringify(whole)),
            bytes = Buffer.byteLength(JSON.stringify(msg));
          replies.push({ splice: vectorSplice, bytes, fullBytes, ratio: fullBytes / bytes });
        }
        bases.delete(msg?.id);
        callback(msg);
      });
    return worker;
  },
});
await host.init();
const tool = host.getMcpToolDescriptors().find((t) => t.name.endsWith("__cad_eval"));
const times = [];
const run = async (input, context = { document: { children: [] }, resolvedVariables: {} }) => {
  let s = performance.now();
  let r = await tool.execute({ ...input, nodeId: "probe" }, context);
  let p = r.ops?.[0]?.node?.props;
  const ms = performance.now() - s;
  times.push(ms);
  console.log(
    JSON.stringify({
      ms: Math.round(ms),
      ok: r.result.ok,
      error: r.result.error,
      stage: r.result.stage,
      props: p && Buffer.byteLength(JSON.stringify(p)),
      metrics: p?.metrics,
      ops: Buffer.byteLength(JSON.stringify(r.ops ?? [])),
    }),
  );
  return r;
};
const plate = (n) => ({
  sourceCode: [
    "box stock width=160 depth=120 height=12 center=[0,0,6]",
    ...Array.from(
      { length: n },
      (_, i) =>
        "cylinder bore" +
        i +
        " radius=4 height=20 segments=32 center=[" +
        (-70 + 20 * (i % 8)) +
        "," +
        (-50 + 20 * Math.floor(i / 8)) +
        ",6]",
    ),
    "boolean bored op=subtract target=stock tools=[" +
      Array.from({ length: n }, (_, i) => "bore" + i).join(",") +
      "]",
    "sheet sh size=A3 orientation=landscape views=[front,top,right,iso]",
  ].join("\n"),
});
import { strict as assert } from "node:assert";
const archive = await import(
  pathToFileURL(path.join(HOST_ROOT, "packages/biu-archive/dist/index.js"))
);
const { applyPluginDocumentOps } = await import(
  pathToFileURL(path.join(HOST_ROOT, "packages/canvas-mcp/dist/index.js"))
);
const count = 9400;
const request = { ...rect(count), verificationDetail: "summary" };
const opts = {
  document: {
    version: "2.40",
    activePageId: "p1",
    pages: [{ id: "p1", name: "Page 1", width: 420, height: 297, children: [] }],
    children: [],
  },
  resolvedVariables: {},
};
const make = async () => {
  const out = await run(request, opts);
  assert.equal(out.result.ok, true, out.result.error);
  assert.ok(out.result.verification.passed && !Object.hasOwn(out.result.verification, "healedDocument"));
  const applied = applyPluginDocumentOps(opts.document, out.ops, { pageId: "p1", pluginId: "heybiubiu.cad" });
  assert.equal(applied.appliedCount, 1);
  opts.document = applied.document;
  assert.equal(opts.document.pages[0].children.length, 1);
  return opts.document.pages[0].children[0];
};
try {
  const perf = process.argv.includes("--perf");
  for (let trial = 0; trial < (perf ? 23 : 1); trial++) {
    const p = await run(plate(48));
    assert.ok(p.result.ok && p.result.solidMetrics.isWatertight);
    const expected = 12 * (160 * 120 - 48 * 16 * 16 * Math.sin(Math.PI / 16));
    assert.ok(Math.abs(expected - p.result.solidMetrics.volumeMm3) < 1e-6);
    assert.equal(p.result.viewLayouts.length, 4);
  }
  if (perf) {
    const hot = times.slice(3).sort((a, b) => a - b);
    console.log(
      "plate ms",
      JSON.stringify({ raw: times, median: (hot[9] + hot[10]) / 2, p95: hot[18], max: hot[19] }),
    );
    assert.ok(hot[18] < 3000);
  }
  await probeSnaps();
  const n = await make();
  const before = structuredClone(opts.document);
  const src = n.props.sourceCode;
  const k = 4890;
  request.ast.sketches[0].entities[k].width = 9;
  const edited = await make();
  console.log("Worker compact reply", JSON.stringify(replies));
  assert.equal(replies.length, 1);
  assert.ok(replies[0].ratio >= 100);
  assert.ok(replies[0].bytes < Buffer.byteLength(JSON.stringify(edited)) / 10);
  const chunks = edited.props.sourceCode.split(".");
  console.log("changed chunks", chunks.filter((s, i) => s !== src.split(".")[i]).length, chunks.length);
  assert.ok(chunks.length > 1 && chunks.every(Boolean));
  assert.equal(chunks.filter((s, i) => s !== src.split(".")[i]).length, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(edited.props)) <= 48 * 1024);
  // Exercise the same document diff, transaction and actor history as the host.
  // Measure the serialized document transaction, not just the compressed source.
  const { diffDocumentsToTransaction, applyTransaction, PerActorUndoManager } = await import(
    pathToFileURL(path.join(HOST_ROOT, "packages/doc-ops/dist/index.js"))
  );
  const actor = { actorId: "cad-user", clientId: "cad-local", kind: "human" };
  const history = new PerActorUndoManager({ actorId: actor.actorId });
  const tx = diffDocumentsToTransaction(before, opts.document, actor, "local-edit");
  assert.ok(tx);
  const wire = JSON.stringify(tx);
  assert.ok(Buffer.byteLength(wire) < Buffer.byteLength(JSON.stringify(edited)) / 10);
  const commit = applyTransaction(before, JSON.parse(wire));
  assert.ok(commit.ok);
  assert.ok(history.recordCommittedTransaction(tx, commit));
  function checkRevision(doc, expected) {
    const [page] = doc.pages;
    assert.equal(page.children.length, 1);
    const [live] = page.children;
    assert.equal(live.id, expected.id);
    assert.equal(live.props.sourceCode, expected.props.sourceCode);
    assert.ok(live.fallback[0].vectorPayload === expected.fallback[0].vectorPayload);
  }
  checkRevision(commit.document, edited);
  const undo = history.undo(commit.document, actor);
  assert.ok(undo?.result.ok);
  checkRevision(undo.result.document, n);
  const redo = history.redo(undo.result.document, actor);
  assert.ok(redo?.result.ok);
  checkRevision(redo.result.document, edited);
  opts.document = redo.result.document;
  console.log("undo redo OK, transaction bytes", Buffer.byteLength(JSON.stringify(tx)));
  const bytes = archive.packBiuArchive({ document: opts.document });
  const dir = path.resolve(".temp/cad", "host-" + Date.now());
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "edited.biu");
  fs.writeFileSync(file, bytes, { flag: "wx" });
  console.log("archive", bytes.length);
  await host.dispose();
  const { document } = archive.unpackBiuArchive(fs.readFileSync(file));
  const node = document.pages[0].children[0];
  const next = new PluginHost({ builtinPluginDirs: [path.resolve("packages/plugin-cad")] });
  await next.init();
  try {
    const compiled = await next.compilePluginNode(node.pluginId, node);
    console.log("recompiled", compiled.ok, compiled.error, compiled.island?.vectorPayload.length);
    assert.ok(compiled.ok && !compiled.fallbackUsed);
    const svg = compiled.island.vectorPayload;
    const dense = [];
    for (let i = 0; i < 200; i++) {
      const start = performance.now();
      const hits = await next.computePluginSnaps(node.pluginId, {
        nearbyNodes: [{ id: node.id, x: 0, y: 0, width: node.width, height: node.height, pluginMeta: node.props }],
        pointerWorld: { x: 208 + (i % 5), y: 60 + (i % 125) },
        modifiers: { shift: false, alt: false },
      });
      dense.push(performance.now() - start);
      assert.ok(hits.length > 0);
    }
    dense.sort((a, b) => a - b);
    console.log("dense snap ms", dense[99], dense[189], dense[199]);
    assert.ok(dense[189] <= 40);
    assert.equal(svg, edited.fallback[0].vectorPayload);
    assert.notEqual(svg, n.fallback[0].vectorPayload);
    assert.ok(!svg.includes("VIEW_EXCEEDS_CELL"));
    for (const ext of ["dxf", "dwg"]) {
      const start = performance.now();
      const { content } = await next.exportWithPlugin(node.pluginId, "cad-" + ext, { ...opts, document });
      const drawing =
        ext === "dxf"
          ? c.invokeCadWasmJson("io.import_dxf", { dxf: content }).drawing
          : c.importDwgViaWasm(content);
      assert.equal(drawing.entities.length, count * 4);
      for (const [i, e] of drawing.entities.entries()) {
        const index = Math.floor(i / 4),
          {
            origin: { x, y },
            width: w,
            height: h,
          } = request.ast.sketches[0].entities[index];
        const p = [
          [x, y],
          [x + w, y],
          [x + w, y + h],
          [x, y + h],
        ];
        assert.deepEqual(e.start, p[i % 4]);
        assert.deepEqual(e.end, p[(i + 1) % 4]);
      }
      console.log(
        ext,
        content.length,
        drawing.entities.length,
        "lines",
        Math.round(performance.now() - start),
        "ms",
      );
    }
  } finally {
    await next.dispose();
  }
} finally {
  await host.dispose();
}
async function probeSnaps() {
  const lines = Array.from({ length: 10000 }, (_, i) => ({
    id: "n" + i,
    x: (i % 100) * 160,
    y: Math.floor(i / 100) * 160,
    width: 100,
    height: 100,
    pluginMeta: { entities: [{ id: "seg", kind: "line", x1: 0, y1: 0, x2: 100, y2: 100 }] },
  }));
  const snap = (x, y) =>
    host.computePluginSnaps("heybiubiu.cad", {
      pointerWorld: { x, y },
      nearbyNodes: lines,
      modifiers: { shift: false, alt: false },
    });
  assert.deepEqual(await snap(100, 0), []);
  const ts = [];
  for (let i = 0; i < 200; i++) {
    const n = lines[(i * 739) % 10000];
    const t = performance.now();
    const hits = await snap(n.x, n.y);
    ts.push(performance.now() - t);
    if (!hits.some((h) => h.x === n.x && h.y === n.y)) throw Error("no endpoint");
  }
  ts.sort((a, b) => a - b);
  console.log("snap ms", ts[99], ts[189], ts.at(-1));
  assert.ok(ts[189] <= 40);
}
