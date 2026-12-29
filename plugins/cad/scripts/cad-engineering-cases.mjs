// SPDX-License-Identifier: MIT
// Shared by real Electron, browser and package-install regression lanes.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveBiubiuHostRoot } from "../../../scripts/resolve-host-root.mjs";
const root = fileURLToPath(new URL("../", import.meta.url));
const HOST_ROOT = resolveBiubiuHostRoot(root);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const read = (file) => fs.readFileSync(path.join(root, file));
export async function engineeringCases(invoke, dir) {
  fs.mkdirSync(dir, { recursive: false });
  const report = { dwg: [] };
  const cases = [
    {
      input: "10-example_2007.dwg",
      handle: "8B",
      independent: {
        sourceSha256: "fe2d27229f67ae801b64cc01b50d4f7cdf53770de3e23640be9c24a14de5bc12",
        candidateSha256: "8583890677029d13a9f02f2dba119516fe2e89371e86809faf0e00070a0b39ea",
      },
    },
    {
      input: "11-example_2010.dwg",
      handle: "8B",
      independent: {
        sourceSha256: "457fb3d06cacd16dd945b7342651bebdefde03d7eca0d1bd5743c6730e436634",
        candidateSha256: "af5396ba4e8e1bb56217180a358e9d7c5085a5b5f81e898c8b76bbd8fba3ecab",
      },
    },
    {
      input: "12-example_2018.dwg",
      handle: "8B",
      independent: {
        sourceSha256: "7bc7721224003062b237845842b7a976e46771c37eba6833b9ed3712e7a5a65a",
        candidateSha256: "25000815c65b0d40e508be5137e7bb7d34e79ccf8cb1b262f52787c32838f424",
      },
    },
    {
      input: "13-sample_2000.dwg",
      handle: "90",
      independent: {
        sourceSha256: "4b8d9b1396a6d0decaa328dfc7cf17a09f2afa716ff8f40e9ca62ad1f1504ffa",
        candidateSha256: "0fa5520bc9c2a90eefea988c5f2bf3b932c6763f507f54777fd84e27b6c15cc1",
      },
    },
    {
      input: "8-example_2000.dwg",
      handle: "8B",
      independent: {
        sourceSha256: "34574244d7556d1ef7b437443d9b3d1ad8662e1c669c42d80cff6a8a19799be9",
        candidateSha256: "f13e5f9008fcb716ad994aa0c678a342df6abeb0118e85cb76f46e01990542a2",
      },
    },
    {
      input: "9-example_2004.dwg",
      handle: "8B",
      independent: {
        sourceSha256: "e72d5e86d5d36d64b08822fb25a46079f592fd895a6157b1b8d9b07775e06108",
        candidateSha256: "d6465c579f809e7f63250c936fcd023f909f7051ffa4a3415a4da9bfb8be3a76",
      },
    },
  ];
  assert.equal(cases.length, 6);
  for (const { input, handle, independent } of cases) {
    const bytes = read(".temp/cad/" + input);
    assert.equal(sha(bytes), independent.sourceSha256);
    const move = { handle, dxMm: 10, dyMm: 0 };
    const t = performance.now();
    const out = await invoke("cad_patch_dwg", { dataBase64: bytes.toString("base64"), move });
    const r = out.result;
    assert.equal(r.ok, true, r.error);
    assert.ok(r.candidateOnly && r.requiresIndependentReview && !out.ops?.length);
    const candidate = Buffer.from(r.dataBase64, "base64");
    assert.equal(sha(candidate), independent.candidateSha256);
    assert.equal(candidate.length, bytes.length);
    const changed = bytes.reduce((n, v, i) => n + Number(candidate[i] !== v), 0);
    assert.equal(changed, r.changedBytes);
    fs.writeFileSync(path.join(dir, input), candidate, { flag: "wx" });
    report.dwg.push({ input, changed, sha256: sha(candidate), ms: Math.round(performance.now() - t) });
  }
  const source = read(".temp/cad/" + cases[0].input);
  source[24] = 1;
  const bad = await invoke("cad_patch_dwg", {
    dataBase64: source.toString("base64"),
    move: { handle: cases[0].handle, dxMm: 10, dyMm: 0 },
  });
  assert.equal(bad.result.ok, false);
  assert.match(bad.result.error, /security flags/);
  assert.ok(!bad.result.dataBase64 && !bad.ops?.length);

  const assembly = {
    definitions: [
      { id: "stock", features: [{ kind: "box", width: 10, depth: 4, height: 2 }] },
      { id: "pin", features: [{ kind: "cylinder", radius: 1, height: 3, segments: 17 }] },
    ],
    instances: [
      { id: "bolt", ref: "pin", mate: { to: "base", face: "z+", gap: 1 } },
      { id: "base", ref: "stock", at: [0, 0, 0] },
      { id: "near", ref: "pin", at: [5.8, 2.8, 0] },
    ],
  };
  const a = await invoke("cad_build_assembly", { assembly, nodeId: "assembly" });
  assert.ok(a.result.ok, a.result.error);
  assert.equal(a.result.instanceCount, 3);
  assert.equal(a.result.bbox.max[2], 5);
  assembly.instances[2].at = [5.6, 2.6, 0];
  const clash = await invoke("cad_build_assembly", { assembly, nodeId: "assembly" });
  assert.ok(!clash.result.ok && !clash.ops?.length);
  assert.match(clash.result.error, /OVERLAPPING/);
  report.assembly = { bbox: a.result.bbox, clash: clash.result.error };
  const load = async (name) =>
    import(pathToFileURL(path.join(HOST_ROOT, "packages", name, "dist/index.js")));
  const { applyPluginDocumentOps } = await load("canvas-mcp");
  const { packBiuArchive, unpackBiuArchive } = await load("biu-archive");
  const { diffDocumentsToTransaction, applyTransaction, PerActorUndoManager } = await load("doc-ops");
  const req = {
    nodeId: "drawing",
    ast: {
      schemaVersion: 1,
      id: "motor",
      title: "Rotor",
      unit: "mm",
      variables: {},
      layers: [],
      sketches: [],
      features: [{ id: "plate", kind: "box", width: 60, depth: 30, height: 12, dependsOn: [] }],
      sheets: Array.from({ length: 10 }, (_, i) => ({
        id: "s" + i,
        name: "page" + i,
        size: "A3",
        views: [{ id: "v", kind: i % 2 ? "iso" : "front" }],
      })),
    },
  };
  const edit = { nodeId: "drawing", featureId: "plate", field: "width", expectedMm: 60, valueMm: 72 };

  const created = await invoke("cad_eval", req);
  assert.equal(created.result.ok, true, created.result.error);
  assert.equal(created.ops.length, 10);
  const doc = {
    version: "2.40",
    activePageId: "p1",
    children: [],
    pages: created.ops.map(({ node }, i) => ({
      id: "p" + (i + 1),
      name: "Sheet " + (i + 1),
      width: 460,
      height: 337,
      children: [{ ...node, orderKey: "V", x: 20, y: 20 }],
    })),
  };
  const oldBytes = packBiuArchive({ document: doc });
  const before = unpackBiuArchive(oldBytes).document;
  const t = performance.now();
  const edited = await invoke("cad_edit_part", edit, before);
  assert.equal(edited.result.ok, true, edited.result.error);
  assert.equal(edited.ops.length, 10);
  const merged = applyPluginDocumentOps(structuredClone(before), edited.ops, {
    pluginId: "heybiubiu.cad",
    pageId: "p1",
  });
  assert.equal(merged.appliedCount, 10);
  const actor = { actorId: "cad-user", clientId: "cad-local", kind: "human" };
  const tx = diffDocumentsToTransaction(before, merged.document, actor, "local-edit");
  assert.ok(tx);
  const result = applyTransaction(before, JSON.parse(JSON.stringify(tx)));
  assert.ok(result.ok);
  const history = new PerActorUndoManager({ actorId: actor.actorId });
  assert.ok(history.recordCommittedTransaction(tx, result));
  const undo = history.undo(result.document, actor);
  assert.ok(undo?.result.ok);
  const redo = history.redo(undo.result.document, actor);
  assert.ok(redo?.result.ok);
  const bytes = packBiuArchive({ document: redo.result.document });
  const reopened = unpackBiuArchive(bytes).document;
  for (let i = 0; i < 10; i++) {
    const old = before.pages[i].children[0],
      n = reopened.pages[i].children[0];
    assert.equal(reopened.pages[i].children.length, 1);
    assert.equal(n.id, old.id);
    assert.equal(n.x, 20);
    assert.equal(n.y, 20);
    assert.equal(n.props.partId, old.props.partId);
    assert.equal(n.props.features[0].width, 72);
    assert.notEqual(n.fallback[0].vectorPayload, old.fallback[0].vectorPayload);
    assert.deepEqual(undo.result.document.pages[i].children[0], old);
  }
  const stale = await invoke("cad_edit_part", edit, reopened);
  assert.ok(!stale.result.ok && !stale.ops?.length);
  assert.match(stale.result.error, /STALE_DIMENSION/);
  fs.writeFileSync(path.join(dir, "sheets-60.biu"), oldBytes, { flag: "wx" });
  fs.writeFileSync(path.join(dir, "sheets-72.biu"), bytes, { flag: "wx" });
  report.linked = {
    pages: reopened.pages.length,
    volume: edited.result.solidMetrics.volumeMm3,
    bytes: bytes.length,
    txBytes: Buffer.byteLength(JSON.stringify(tx)),
    ms: Math.round(performance.now() - t),
    stale: stale.result.error,
  };
  assert.equal(report.linked.volume, 25920);
  fs.writeFileSync(path.join(dir, "engineering.json"), JSON.stringify(report, null, 2) + "\n");
  console.log("engineering", JSON.stringify(report));
  return report;
}
