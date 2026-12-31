import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveBiubiuHostRoot } from "../../../scripts/resolve-host-root.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_DIR = path.join(REPO_ROOT, "packages/plugin-cad");
const BIUBIU_ROOT = resolveBiubiuHostRoot(REPO_ROOT);
const OUT_BIUPKG = path.join(REPO_ROOT, "heybiubiu-cad-0.1.0.biupkg");

const importHost = (rel) => import(pathToFileURL(path.join(BIUBIU_ROOT, rel)).href);

const packager = await importHost("packages/plugin-sdk/dist/packager.js");
const biupkgCore = await importHost("packages/plugin-sdk/dist/biupkg-core.js");
const manifestSdk = await importHost("packages/plugin-sdk/dist/manifest.js");
const contractsSdk = await importHost("packages/plugin-sdk/dist/contracts.js");
const pluginHostMod = await importHost("packages/plugin-host/dist/index.js");
const browserHostMod = await importHost("packages/plugin-host/dist/browser.js");
const aiCoreMod = await importHost("packages/ai-core/dist/capability-router.js");
const pdfCmykMod = await importHost("packages/headless-core/dist/pdf-cmyk-x4.js");
const skiaNodeMod = await importHost("packages/headless-core/dist/skia-renderer-node.js");

// 1. Validate plugin directory & WASM presence
const wasmPath = path.join(PLUGIN_DIR, "dist/cad_core_wasm.wasm");
if (!existsSync(wasmPath)) {
  throw new Error(`Missing required Tier-1 WASM binary at ${wasmPath}. Build Rust kernel and rerun build-worker.mjs.`);
}

const dirVal = await packager.validatePluginDirectory(PLUGIN_DIR, {
  maxTotalBytes: 128 * 1024 * 1024,
});
assert.equal(dirVal.ok, true, `validatePluginDirectory failed:\n${dirVal.errors.join("\n")}`);
console.log(`[pack-and-verify] Directory valid: ${dirVal.files.length} files, ${dirVal.totalBytes} bytes`);

// 2. Verify preview.svg self-contained check & authoringRoutes < 350 tokens
const previewSvg = readFileSync(path.join(PLUGIN_DIR, "docs/preview.svg"), "utf8");
const svgErr = biupkgCore.validateSelfContainedSvgMarkup(previewSvg, "docs/preview.svg");
assert.equal(svgErr, null, `preview.svg rejected: ${svgErr}`);

const rawManifest = readFileSync(path.join(PLUGIN_DIR, "biubiu.plugin.yaml"), "utf8");
const manifest = manifestSdk.parsePluginManifest(rawManifest);
assert.equal(manifest.id, "heybiubiu.cad");
assert.equal(manifest.license, "MIT");
assert.equal(manifest.kind, "worker-plugin");

const routes = (manifest.ai?.authoringRoutes ?? []).map((r) => ({
  pluginId: manifest.id,
  id: r.id,
  capabilityId: r.capabilityId,
  operation: r.operation,
  toolName: manifestSdk.pluginMcpToolName(manifest.id, r.capabilityId.split(".").pop()),
  representation: r.representation,
  editability: r.editability,
  streaming: r.streaming,
  whenToUse: r.whenToUse,
}));
for (const r of routes) {
  assert.ok(r.whenToUse.length <= 160, `whenToUse too long (${r.whenToUse.length}): ${r.id}`);
  assert.equal(/[\r\n]/.test(r.whenToUse), false, `whenToUse must be single-line: ${r.id}`);
}
const routePrompt = aiCoreMod.assembleCapabilityRoutingPrompt({
  pluginRoutes: routes,
  activeToolNames: ["execute", "get_jsx", "xpath_query", "take_screenshot", "lint_document", "plugin_tool", ...routes.map((r) => r.toolName)],
});
const estTokens = Math.ceil(routePrompt.length / 4);
assert.ok(estTokens < 350, `authoringRoutes prompt exceeded 350 tokens (est ${estTokens})`);
console.log(`[pack-and-verify] authoringRoutes prompt estTokens=${estTokens} (< 350)`);

// 3. Audit libraries/*.lib.json for 100% $variable binding (0 raw hex colors)
for (const relLib of manifest.libraries) {
  const libRaw = JSON.parse(readFileSync(path.join(PLUGIN_DIR, relLib), "utf8"));
  const audit = packager.auditPluginLibraryJson(libRaw, relLib);
  assert.equal(audit.ok, true, `Library audit failed for ${relLib}: ${audit.errors.join("; ")}`);
  assert.equal(audit.hexViolations.length, 0, `${relLib} has raw hex colors`);
  console.log(`[pack-and-verify] Library ${relLib}: ${audit.reusableCount} reusable, ${audit.variableCount} vars, 0 raw hex`);
}

// 4. Pack deterministic .biupkg + .biupkg.sha256 & verify contents isolation
const packed = await packager.packPluginDirectory(PLUGIN_DIR, {
  outPath: OUT_BIUPKG,
  writeSha256File: true,
});
assert.ok(packed.sha256 && packed.sha256.length === 64);
const verified = await packager.verifyBiupkgFile(OUT_BIUPKG, { expectedSha256: packed.sha256 });
assert.equal(verified.manifest.id, "heybiubiu.cad");

const archiveBytes = new Uint8Array(readFileSync(OUT_BIUPKG));
const unpacked = await biupkgCore.unpackBiupkgFromBytes(archiveBytes, { expectedSha256: packed.sha256 });
const entryNames = [...unpacked.files.keys()];
for (const forbidden of ["cad-brep-occt", "occt-import-js", "replicad", "fixtures/", "node_modules/", ".test.", "lgpl"]) {
  const hit = entryNames.find((e) => e.toLowerCase().includes(forbidden));
  assert.equal(hit, undefined, `Forbidden entry leaked into MIT .biupkg: ${hit}`);
}
for (const req of [
  "biubiu.plugin.yaml",
  "dist/worker.js",
  "dist/cad_core_wasm.wasm",
  "assets/fonts-shx/PROVENANCE.json",
  "docs/DETAIL.md",
  "docs/preview.svg",
  "quality/rubric.json",
  "quality/lint-rules.json",
  "skills/heybiubiu.cad.studio.md",
  ".biupkg-integrity.json",
]) {
  assert.ok(unpacked.files.has(req), `Missing required .biupkg entry: ${req}`);
}
console.log(`[pack-and-verify] Packed ${path.basename(OUT_BIUPKG)}: ${packed.compressedBytes} bytes (uncompressed ${packed.uncompressedBytes} bytes), sha256=${packed.sha256}`);

// 5. Real NodeWorkerTransport (@biubiu/plugin-host PluginHost) E2E
const workDir = mkdtempSync(path.join(tmpdir(), "biubiu-cad-verify-"));
const stateDir = path.join(workDir, "state");
mkdirSync(stateDir, { recursive: true });
let nodeHost = null;
let browserHost = null;
let compiledSheetIsland = null;
let compiledSheetFallbacks = null;
let builtSolid = null;

try {
  nodeHost = new pluginHostMod.PluginHost({ stateDir });
  await nodeHost.init();
  const tBoot0 = performance.now();
  const installed = await nodeHost.installBiupkg(OUT_BIUPKG, { expectedSha256: packed.sha256 });
  const bootMs = performance.now() - tBoot0;
  assert.equal(installed.manifest.id, "heybiubiu.cad");
  const dto = nodeHost.listPlugins().find((p) => p.id === "heybiubiu.cad");
  assert.ok(dto && dto.status === "ready", `Plugin status not ready: ${dto?.status} (${dto?.lastError ?? ""})`);
  console.log(`[pack-and-verify] NodeWorkerTransport boot: ${bootMs.toFixed(1)} ms, status=ready`);

  const expectedToolIcons = [
    ["cad-line", "slash", "Alt+Shift+L"],
    ["cad-polyline", "waypoints", "Alt+Shift+P"],
    ["cad-arc", "spline", "Alt+Shift+U"],
    ["cad-circle", "circle-dot", "Alt+Shift+C"],
    ["cad-dim", "ruler-dimension-line", "Alt+Shift+D"],
    ["cad-constrain", "lock", "Alt+Shift+K"],
    ["cad-orbit-3d", "rotate-3d", "Alt+Shift+O"],
  ];
  const nodeTools = await nodeHost.getCanvasTools("heybiubiu.cad");
  assert.equal(nodeTools.length, 7, `Expected 7 CAD canvas tools, got ${nodeTools.length}`);
  assert.deepEqual(
    nodeTools.map((t) => [t.id, t.icon, t.shortcut]),
    expectedToolIcons,
    "NodeWorkerTransport listTools must surface all 7 distinct CAD tool icons and conflict-free shortcuts",
  );
  assert.equal(new Set(nodeTools.map((t) => t.icon)).size, 7, "CAD tool icons must be unique");
  assert.equal(new Set(nodeTools.map((t) => t.shortcut)).size, 7, "CAD tool shortcuts must be unique");
  console.log(`[pack-and-verify] NodeWorkerTransport listTools: 7 tools with distinct icons & shortcuts OK`);

  // Test 2D Sketch constraint solve via real Rust mitcad-solver in WASM
  const sketchRes = await nodeHost.invokePluginMcpTool("heybiubiu.cad", "cad_solve_sketch", {
    sketch: {
      points: [
        { id: "p0", x: 0, y: 0 },
        { id: "p1", x: 98.2, y: 1.4 },
      ],
      entities: [
        { kind: "line", id: "l0", p1: "p0", p2: "p1" },
      ],
      constraints: [
        { kind: "fixed", id: "c_fix", point: "p0" },
        { kind: "horizontal", id: "c_h", entity: "l0" },
        { kind: "distance", id: "c_d", entity: "l0", value: 100 },
      ],
    },
    toleranceMm: 1e-6,
  }, { document: { pages: [] }, resolvedVariables: {}, unitConfig: { unit: "mm", scaleRatio: 1 } });
  assert.equal(sketchRes.result?.ok, true, `cad_solve_sketch failed: ${JSON.stringify(sketchRes)}`);
  assert.ok(sketchRes.result.maxResidual < 1e-6, `Expected residual < 1e-6 mm, got ${sketchRes.result.maxResidual}`);
  console.log(`[pack-and-verify] cad_solve_sketch (WASM): status=${sketchRes.result.status}, dof=${sketchRes.result.dof}, maxResidual=${sketchRes.result.maxResidual}`);

  // Test camelCase valueDeg angle constraint solve (regression for #38)
  const angleRes = await nodeHost.invokePluginMcpTool("heybiubiu.cad", "cad_solve_sketch", {
    sketch: {
      points: [
        { id: "p0", x: 0, y: 0 },
        { id: "p1", x: 20, y: 0 },
        { id: "p2", x: 11, y: 15 },
      ],
      entities: [
        { kind: "line", id: "l1", p1: "p0", p2: "p1" },
        { kind: "line", id: "l2", p1: "p0", p2: "p2" },
      ],
      constraints: [
        { kind: "fixed", id: "cf", point: "p0" },
        { kind: "horizontal", id: "ch", entity: "l1" },
        { kind: "distance", id: "cd1", entity: "l1", value: 20 },
        { kind: "distance", id: "cd2", entity: "l2", value: 20 },
        { kind: "angle", id: "ca", e1: "l1", e2: "l2", valueDeg: 60 },
      ],
    },
    toleranceMm: 1e-6,
  }, { document: { pages: [] }, resolvedVariables: {}, unitConfig: { unit: "mm", scaleRatio: 1 } });
  assert.equal(angleRes.result?.ok, true, `cad_solve_sketch angle valueDeg failed: ${JSON.stringify(angleRes)}`);
  assert.equal(angleRes.result.status, "fully_constrained");
  assert.ok(angleRes.result.maxResidual < 1e-6);
  console.log(`[pack-and-verify] cad_solve_sketch angle valueDeg (WASM): status=${angleRes.result.status}, maxResidual=${angleRes.result.maxResidual}`);

  // Test 3D Solid CSG build via real Rust WASM (box minus cylinder hole)
  const solidRes = await nodeHost.invokePluginMcpTool("heybiubiu.cad", "cad_build_solid", {
    name: "VerifyBracket",
    features: [
      {
        op: "subtract",
        a: { op: "box", width: 80, depth: 40, height: 12, center: [0, 0, 0] },
        b: { op: "cylinder", radius: 8, height: 24, segments: 24, center: [0, 0, 0] },
      },
    ],
    tierPreference: "tier1-mit",
  }, { document: { pages: [] }, resolvedVariables: {}, unitConfig: { unit: "mm", scaleRatio: 1 } });
  assert.equal(solidRes.result?.ok, true, `cad_build_solid failed: ${JSON.stringify(solidRes)}`);
  builtSolid = solidRes.result.solid;
  assert.equal(builtSolid.isWatertight, true, "CSG solid must be watertight");
  assert.ok(builtSolid.volumeMm3 > 30_000 && builtSolid.volumeMm3 < 38_400, `Unexpected subtracted CSG volume: ${builtSolid.volumeMm3}`);
  // Shift-Left: verify cad_build_solid ops apply cleanly through Biubiu's canonical applyPluginDocumentOps
  const canvasMcpMod = await importHost("packages/canvas-mcp/dist/index.js");
  const appliedSolid = canvasMcpMod.applyPluginDocumentOps(
    { version: "2.40", activePageId: "p1", pages: [{ id: "p1", name: "Page 1", children: [] }], children: [] },
    solidRes.ops,
    { pageId: "p1", pluginId: "heybiubiu.cad" },
  );
  assert.equal(appliedSolid.appliedCount, 1, "cad_build_solid ops must apply via applyPluginDocumentOps");
  assert.equal(appliedSolid.document.pages[0].children[0]?.fallback?.[0]?.type, "vector_island");
  console.log(`[pack-and-verify] cad_build_solid (WASM CSG): watertight=${builtSolid.isWatertight}, V=${builtSolid.volumeMm3.toFixed(1)} mm³, verts=${builtSolid.vertices.length / 3}, tris=${builtSolid.indices.length / 3}, applyPluginDocumentOps=OK`);

  // Shift-Left: verify cad_eval ops apply cleanly through Biubiu's canonical applyPluginDocumentOps with vector_island fallback
  const evalCheck = await nodeHost.invokePluginMcpTool("heybiubiu.cad", "cad_eval", {
    sourceCode: 'unit mm\nstandard ISO\ntitle "Pack Verify"\nbox b width=40 depth=20 height=10 center=[0,0,0]\nsheet s1 size=A4 orientation=landscape views=[front,top,right] partNumber=PV-01',
    nodeId: "pv_sheet_1",
  }, { document: { pages: [] }, resolvedVariables: {}, unitConfig: { unit: "mm", scaleRatio: 1 } });
  assert.equal(evalCheck.result?.ok, true, `cad_eval failed: ${JSON.stringify(evalCheck)}`);
  const appliedEval = canvasMcpMod.applyPluginDocumentOps(
    { version: "2.40", activePageId: "p1", pages: [{ id: "p1", name: "Page 1", children: [] }], children: [] },
    evalCheck.ops,
    { pageId: "p1", pluginId: "heybiubiu.cad" },
  );
  assert.equal(appliedEval.appliedCount, 1, "cad_eval ops must apply via applyPluginDocumentOps");
  assert.equal(appliedEval.document.pages[0].children[0]?.fallback?.[0]?.type, "vector_island");
  assert.ok(appliedEval.document.pages[0].children[0]?.fallback?.[0]?.vectorPayload?.includes("<svg"));
  console.log(`[pack-and-verify] cad_eval (applyPluginDocumentOps): applied=${appliedEval.appliedCount}, vector_island=OK`);

  // Test HLR projection & cad_sheet compilation (vector_island + CMYK colorMappings + fallbacks)
  const compiled = await nodeHost.compilePluginNode("heybiubiu.cad", {
    nodeType: "cad_sheet",
    props: {
      title: "Verify Bracket",
      sheetNumber: "VB-001",
      sheetSize: "A3",
      standard: "ISO",
      scaleRatio: 1,
      units: "mm",
      solid: builtSolid,
      views: ["front", "top", "right", "iso"],
    },
    x: 0,
    y: 0,
    width: 420,
    height: 297,
  }, { unitConfig: { unit: "mm", scaleRatio: 1 }, computeTier: "heavy" });
  if (!compiled.island) {
    console.log("[pack-and-verify] DEBUG compiled:", JSON.stringify(compiled, null, 2).slice(0, 800));
  }
  assert.equal(compiled.island?.kind, "vector_island");
  assert.ok(compiled.island?.vectorPayload?.includes("<svg"), "vector_island SVG missing");
  assert.ok(compiled.island?.colorMappings && Object.keys(compiled.island.colorMappings).length > 0, "colorMappings missing");
  assert.ok(Array.isArray(compiled.nodes) && compiled.nodes.length >= 4, "fallback nodes missing");
  compiledSheetIsland = compiled.island;
  compiledSheetFallbacks = compiled.nodes;
  console.log(`[pack-and-verify] cad_sheet HLR compiled: vector_island=${compiled.island.vectorPayload.length} chars, fallbacks=${compiled.nodes.length}`);

  // Test JSX folding
  const folded = await nodeHost.foldPluginNodeToJsx("heybiubiu.cad", {
    id: "solid_1",
    nodeType: "cad_solid_view",
    props: { name: "VerifyBracket", mesh: builtSolid },
  });
  assert.equal(folded?.tag, "CadSolidView");
  assert.equal(folded?.summaryProps?.watertight, true);

  // Test real DXF fixture import if available
  const dxfFixtureDir = path.join(REPO_ROOT, "fixtures/dxf");
  if (existsSync(dxfFixtureDir)) {
    const dxfFile = readdirSync(dxfFixtureDir).find((f) => f.toLowerCase().endsWith(".dxf"));
    if (dxfFile) {
      const dxfText = readFileSync(path.join(dxfFixtureDir, dxfFile), "utf8");
      const imp = await nodeHost.invokePluginMcpTool("heybiubiu.cad", "cad_import_drawing", {
        format: "dxf",
        textContent: dxfText,
        fileName: dxfFile,
      }, { document: { pages: [] }, resolvedVariables: {}, unitConfig: { unit: "mm", scaleRatio: 1 } });
      assert.equal(imp.result?.ok, true, `DXF import failed on ${dxfFile}`);
      console.log(`[pack-and-verify] DXF import (${dxfFile}): ${imp.result.entityCount} entities, ${imp.result.diagnostics.length} diagnostics`);
    }
  }

  // Test real DWG fixture import if available
  const dwgFixtureDir = path.join(REPO_ROOT, "fixtures/dwg");
  if (existsSync(dwgFixtureDir)) {
    const dwgFile = readdirSync(dwgFixtureDir).find((f) => f.toLowerCase().endsWith(".dwg"));
    if (dwgFile) {
      const dwgBytes = readFileSync(path.join(dwgFixtureDir, dwgFile));
      const imp = await nodeHost.invokePluginMcpTool("heybiubiu.cad", "cad_import_drawing", {
        format: "dwg",
        dataBase64: dwgBytes.toString("base64"),
        fileName: dwgFile,
      }, { document: { pages: [] }, resolvedVariables: {}, unitConfig: { unit: "mm", scaleRatio: 1 } });
      assert.equal(imp.result?.ok, true, `DWG import failed on ${dwgFile}`);
      console.log(`[pack-and-verify] DWG import (${dwgFile}): ${imp.result.entityCount} entities, ${imp.result.diagnostics.length} diagnostics`);
    }
  }

  // Test honest Tier-2 absent diagnostic (no fake STEP solid!)
  const inspectRes = await nodeHost.invokePluginMcpTool("heybiubiu.cad", "cad_inspect_brep", {
    checkTier2: true,
    locale: "zh-CN",
  }, { document: { pages: [] }, resolvedVariables: {}, unitConfig: { unit: "mm", scaleRatio: 1 } });
  assert.equal(inspectRes.result?.tier2Status?.available, false);
  await assert.rejects(
    nodeHost.exportWithPlugin("heybiubiu.cad", "cad-step", {
      document: { meta: { title: "Verify" }, children: [{ id: "s1", type: "plugin_node", pluginId: "heybiubiu.cad", nodeType: "cad_solid_view", props: { mesh: builtSolid } }] },
      resolvedVariables: {},
      unitConfig: { unit: "mm", scaleRatio: 1 },
    }),
    /STEP|OCCT|Tier-2/i,
  );

  // Test STL / 3MF / DXF / DWG / BOM CSV exporters
  const docForExport = {
    meta: { title: "VerifyBracket" },
    children: [
      {
        id: "s1",
        type: "plugin_node",
        pluginId: "heybiubiu.cad",
        nodeType: "cad_solid_view",
        width: 80,
        height: 40,
        props: {
          mesh: builtSolid,
          entities: [
            { id: "e1", kind: "line", x1: 0, y1: 0, x2: 80, y2: 0, layer: "VISIBLE" },
            { id: "e2", kind: "circle", cx: 40, cy: 20, r: 8, layer: "VISIBLE" },
            { id: "t1", kind: "text", x1: 10, y1: 10, text: "BRACKET", layer: "TEXT" },
          ],
        },
      },
    ],
  };
  for (const expId of ["cad-stl", "cad-3mf", "cad-dxf", "cad-dwg", "cad-bom-csv"]) {
    const out = await nodeHost.exportWithPlugin("heybiubiu.cad", expId, {
      document: docForExport,
      resolvedVariables: {},
      unitConfig: { unit: "mm", scaleRatio: 1 },
    });
    const len = typeof out.content === "string" ? out.content.length : out.content.byteLength;
    assert.ok(len > 0, `Exporter ${expId} produced empty output`);
    console.log(`[pack-and-verify] Exporter ${expId}: ${len} bytes (${out.suggestedFileName})`);
  }

  // Test 3D viewport protocol + validateViewportFrame
  const att = await nodeHost.attachViewport("heybiubiu.cad", {
    instanceId: "vp-inst-1",
    viewId: "vp-view-1",
    bounds: { width: 320, height: 240 },
    camera: { cx: 0, cy: 0, zoom: 1, mode: "3d", orbit: { yawDeg: 35, pitchDeg: 25, distance: 160, target: [0, 0, 0], fovDeg: 45, projection: "perspective" } },
    unitConfig: { unit: "mm", scaleRatio: 1 },
    source: { nodeType: "cad_solid_view", props: { mesh: builtSolid, showEdges: true } },
    sourceRevision: 1,
    viewEpoch: 1,
  });
  assert.equal(att.ok, true, `attachViewport failed: ${att.ok ? "" : att.error}`);
  const pres = await nodeHost.presentViewportFrame("heybiubiu.cad", {
    instanceId: "vp-inst-1",
    viewId: "vp-view-1",
    viewEpoch: 1,
    frameSeq: 1,
    sourceRevision: 1,
    bounds: { width: 320, height: 240 },
    camera: { cx: 0, cy: 0, zoom: 1, mode: "3d", orbit: { yawDeg: 60, pitchDeg: 20, distance: 160, target: [0, 0, 0], fovDeg: 45, projection: "perspective" } },
    visible: true,
    computeTier: "heavy",
  });
  assert.equal(pres.ok, true, `presentViewportFrame failed: ${pres.ok ? "" : pres.error}`);
  assert.ok(pres.frame, "presentViewportFrame returned null frame");
  const val = contractsSdk.validateViewportFrame(pres.frame, {
    instanceId: "vp-inst-1",
    viewId: "vp-view-1",
    generation: pres.generation,
    sourceRevision: 1,
    viewEpoch: 1,
    lastAcceptedFrameSeq: 0,
  });
  assert.equal(val.ok, true, `validateViewportFrame failed: ${val.reason ?? ""}`);
  await nodeHost.detachViewport("heybiubiu.cad", { instanceId: "vp-inst-1", viewId: "vp-view-1" });
  console.log(`[pack-and-verify] 3D Viewport frame validated: ${pres.frame.byteLength} bytes`);

  // 6. Real Chromium module Web Worker execution (deferBinaryFiles + transferable ArrayBuffer .wasm)
  const hostReq = createRequire(path.join(BIUBIU_ROOT, "packages/plugin-host/package.json"));
  const pw = hostReq("playwright-core");
  const pinnedChrome = "C:\\Users\\wangp\\AppData\\Local\\ms-playwright\\chromium-1255\\chrome-win64\\chrome.exe";
  const executablePath = existsSync(pinnedChrome) ? pinnedChrome : pw.chromium.executablePath();
  const bootstrapSrc = browserHostMod.buildBrowserWebWorkerBootstrapSource(
    {
      pluginId: "heybiubiu.cad",
      entryUrl: "virtual://heybiubiu.cad/dist/worker.js",
      entryPath: "dist/worker.js",
      permissions: manifest.permissions,
      virtualFiles: unpacked.files,
    },
    { deferBinaryFiles: true },
  );
  const wasmBytesForWeb = unpacked.files.get("dist/cad_core_wasm.wasm");
  assert.ok(wasmBytesForWeb && wasmBytesForWeb.byteLength > 0, "Missing dist/cad_core_wasm.wasm in unpacked .biupkg");
  const wasmB64ForTransfer = Buffer.from(wasmBytesForWeb).toString("base64");

  const engineering = process.argv.includes("--engineering");
  const companionFiles = engineering ? await (await import("./web-occt-assets.mjs")).webOcctAssets(BIUBIU_ROOT) : new Map();
  if (engineering) for(const file of ["host-call-policy","vector-reply"]) {
    companionFiles.set("/host/"+file+".js",readFileSync(path.join(BIUBIU_ROOT,"packages/plugin-host/dist",file+".js")));
  }
  const webServer = http.createServer((_req, res) => {
    if(companionFiles.has(_req.url)){
      res.writeHead(200,{"content-type":_req.url.endsWith(".wasm")?"application/wasm":"text/javascript"});
      res.end(companionFiles.get(_req.url));return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html><body></body></html>");
  });
  let webBrowser = null;
  try {
    await new Promise((resolve) => webServer.listen(0, "127.0.0.1", resolve));
    const addr = webServer.address();
    webBrowser = await pw.chromium.launch({ executablePath, headless: true });
    const page = await webBrowser.newPage();
    await page.goto(`http://127.0.0.1:${addr.port}/`);

    const workerRes = await page.evaluate(
      async ({ src, wasmB64 }) => {
        const binStr = atob(wasmB64);
        const wasmBuf = new ArrayBuffer(binStr.length);
        const wasmView = new Uint8Array(wasmBuf);
        for (let i = 0; i < binStr.length; i += 1) wasmView[i] = binStr.charCodeAt(i);

        const url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
        const worker = new Worker(url, { type: "module" });
        const reqs = [
          { method: "ping", params: {} },
          { method: "listTools", params: {} },
          {
            method: "compileGeometry",
            params: {
              nodeType: "cad_sheet",
              props: {
                title: "Chromium Parity Sheet",
                sheetNumber: "CP-001",
                sheetSize: "A3",
                standard: "ISO",
                scaleRatio: 1,
                units: "mm",
                entities: [{ id: "l1", kind: "line", x1: 0, y1: 0, x2: 120, y2: 0, layer: "VISIBLE" }],
              },
              bounds: { x: 0, y: 0, width: 420, height: 297, rotation: 0 },
              unitConfig: { unit: "mm", scaleRatio: 1 },
            },
          },
          {
            method: "invokeMcpTool",
            params: {
              toolName: "cad_solve_sketch",
              input: {
                sketch: {
                  points: [
                    { id: "p0", x: 0, y: 0 },
                    { id: "p1", x: 48.5, y: 2.1 },
                  ],
                  entities: [{ kind: "line", id: "l0", p1: "p0", p2: "p1" }],
                  constraints: [
                    { kind: "fixed", id: "c_fix", point: "p0" },
                    { kind: "horizontal", id: "c_h", entity: "l0" },
                    { kind: "distance", id: "c_d", entity: "l0", value: 50 },
                  ],
                },
                toleranceMm: 1e-6,
              },
              document: { pages: [] },
              resolvedVariables: {},
              unitConfig: { unit: "mm", scaleRatio: 1 },
            },
          },
          {
            method: "invokeMcpTool",
            params: {
              toolName: "cad_build_solid",
              input: {
                name: "ChromiumSolid",
                features: [{ op: "box", width: 40, depth: 20, height: 10, center: [0, 0, 0] }],
                tierPreference: "tier1-mit",
              },
              document: { pages: [] },
              resolvedVariables: {},
              unitConfig: { unit: "mm", scaleRatio: 1 },
            },
          },
        ];

        return await new Promise((resolve) => {
          const out = [];
          let idx = 0;
          const finish = () => {
            clearTimeout(timer);
            try { worker.postMessage({ kind: "__biubiu_cleanup" }); } catch {}
            worker.terminate();
            URL.revokeObjectURL(url);
            resolve(out);
          };
          const timer = setTimeout(() => {
            out.push({ ok: false, error: "chromium-worker-timeout" });
            finish();
          }, 20000);

          const sendNext = () => {
            if (idx >= reqs.length) {
              finish();
              return;
            }
            const r = reqs[idx];
            worker.postMessage({ kind: "rpc-request", id: `c-${idx}`, method: r.method, params: r.params });
          };

          worker.addEventListener("error", (ev) => {
            out.push({ ok: false, error: ev.message || "worker-error" });
            finish();
          });
          worker.addEventListener("message", (ev) => {
            const d = ev.data;
            if (!d || typeof d !== "object") return;
            if (d.kind === "rpc-response") {
              out.push({ ok: Boolean(d.ok), result: d.result, error: d.error });
              idx += 1;
              sendNext();
            }
          });

          // Deliver .wasm binary via transferable ArrayBuffer (matches createWebWorkerTransportFactory deferBinaryFiles)
          worker.postMessage({ kind: "__biubiu_binary_files", entries: [["dist/cad_core_wasm.wasm", wasmBuf]] }, [wasmBuf]);
          sendNext();
        });
      },
      { src: bootstrapSrc, wasmB64: wasmB64ForTransfer },
    );

    assert.equal(workerRes.length, 5, `Unexpected Chromium Worker RPC count: ${JSON.stringify(workerRes)}`);
    assert.equal(workerRes[0].ok, true, `Chromium ping failed: ${workerRes[0].error}`);
    assert.equal(workerRes[1].ok, true, `Chromium listTools failed: ${workerRes[1].error}`);
    assert.deepEqual(
      workerRes[1].result.map((t) => [t.id, t.icon, t.shortcut]),
      expectedToolIcons,
      "Chromium Web Worker listTools must match NodeWorkerTransport CAD tool icons and shortcuts",
    );
    assert.equal(workerRes[2].ok, true, `Chromium compileGeometry failed: ${workerRes[2].error}`);
    assert.equal(workerRes[2].result?.island?.kind, "vector_island");
    assert.equal(workerRes[2].result?.island?.engine, "heybiubiu.cad:sheet");
    assert.equal(workerRes[3].ok, true, `Chromium cad_solve_sketch failed: ${workerRes[3].error}`);
    assert.equal(workerRes[3].result?.result?.status, "fully_constrained");
    assert.ok(workerRes[3].result?.result?.maxResidual < 1e-6);
    assert.equal(workerRes[4].ok, true, `Chromium cad_build_solid failed: ${workerRes[4].error}`);
    assert.equal(workerRes[4].result?.result?.solid?.isWatertight, true);
    assert.ok(Math.abs(workerRes[4].result?.result?.solid?.volumeMm3 - 8000) < 1e-3);
    console.log(
      `[pack-and-verify] Real Chromium module Web Worker PASS (listTools icons=7, deferBinaryFiles WASM, solver res=${workerRes[3].result.result.maxResidual}, solid V=${workerRes[4].result.result.solid.volumeMm3} mm³)`,
    );
    if (process.argv.includes("--engineering")) {
      const { engineeringCases } = await import("./cad-engineering-cases.mjs");
      const results = path.join(REPO_ROOT, ".temp", "cad", "web-" + Date.now());
      console.log("[pack-and-verify] Engineering results:", results);
      // A single isolated module Worker processes the entire edit/replay sequence.
      const client = await page.evaluateHandle(async ({src,binary,manifest}) => {
        const {createWebOcctCompanions}=await import("/occt/web-companion.js");
        const {callCompanion,authorizeAndValidateHostCall}=await import("/host/host-call-policy.js");
        const {vectorReply}=await import("/host/vector-reply.js");
        const providers=createWebOcctCompanions();
        const url = URL.createObjectURL(new Blob([src],{type:"text/javascript"}));
        const worker = new Worker(url,{type:"module"});
        const wasm = Uint8Array.from(atob(binary), c=>c.charCodeAt(0)).buffer;
        worker.postMessage({kind:"__biubiu_binary_files",entries:[["dist/cad_core_wasm.wasm",wasm]]},[wasm]);
        let seq=0;
        return {
          close(){worker.terminate();URL.revokeObjectURL(url)},
          run(params,method="invokeMcpTool") {
            const base=method==="invokeMcpTool"?vectorReply.capture(params,manifest.id):undefined;
            return new Promise((resolve,reject)=>{
              const id="eng-"+(++seq);
              const timer=setTimeout(()=>reject(Error("engineering RPC timeout")),20000);
              worker.onerror=e=>{clearTimeout(timer);reject(Error(e.message))};
              worker.onmessage=async ({data})=>{
                if(data.kind==="host-call"){
                  const response={kind:"host-response",id:data.id};
                  try{
                    const auth=authorizeAndValidateHostCall(manifest,data.method,data.params);
                    if(!auth.allowed||data.method!=="invokeCompanion")throw Error(auth.reason||"Host call denied");
                    const result=await callCompanion(providers,manifest.id,data.params.request);
                    worker.postMessage({...response,ok:true,result});
                  }catch(e){worker.postMessage({...response,ok:false,error:String(e)})}
                  return;
                }
                if(data.kind!=="rpc-response"||data.id!==id)return;
                clearTimeout(timer);
                if(data.ok){try{resolve(vectorReply.decode(base,data.result,data.vectorSplice))}catch(e){reject(e)}}
                else reject(Error(String(data.error)));
              };
              worker.postMessage({kind:"rpc-request",method,id,params,acceptVectorSplice:!!base});
            });
          }
        };
      },{src:bootstrapSrc,binary:wasmB64ForTransfer,manifest});
      try{
        await engineeringCases((toolName,input,document={children:[]})=>
          client.evaluate((api,p)=>api.run(p),{toolName,input,document,resolvedVariables:{},unitConfig:{unit:"mm",scaleRatio:1}}),results);
        const exact=await client.evaluate(async api=>{
          const ctx={document:{children:[]},resolvedVariables:{},unitConfig:{unit:"mm",scaleRatio:1}};
          const sourceCode=["box stock width=60 depth=30 height=40 center=[0,0,0]","fillet round target=stock radius=5 edges=vertical","sheet sh views=[front,top]"].join("\n");
          const build=await api.run({...ctx,toolName:"cad_eval",input:{sourceCode}});
          if(!build.result.ok)throw Error(JSON.stringify(build.result).slice(0,300));
          const out=await api.run({...ctx,document:{children:[build.ops[0].node]},exporterId:"cad-step"},"exportDocument");
          const {result}=await api.run({...ctx,toolName:"cad_import_drawing",input:{format:"step",textContent:out.content}});
          return {schema:out.content.includes("AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF"),bytes:out.content.length,tier:result.tier,volume:result.solid?.volumeMm3};
        });
        console.log("Web OCCT",JSON.stringify(exact));
        assert.ok(exact.schema && exact.tier==="tier2-occt" && Math.abs(exact.volume-(72000-(4-Math.PI)*1000)) < 1e-5);
      }finally{
        await client.evaluate(api=>api.close());
        await client.dispose();
      }
    }
  } finally {
    if (webBrowser) await webBrowser.close().catch(() => {});
    webServer.close();
  }

  // 7. True vector PDF/X-4 passthrough via pdf-cmyk-x4.ts
  const pdfBytes = await pdfCmykMod.renderPrintSvgPagesToCmykPdf(
    [
      {
        svg: compiledSheetIsland.vectorPayload,
        width: 420 * (72 / 25.4),
        height: 297 * (72 / 25.4),
        bleedPt: { top: 8.5, right: 8.5, bottom: 8.5, left: 8.5 },
        trimMarks: true,
      },
    ],
    {
      colorMode: "cmyk",
      pdfx4: true,
      iccProfile: "fogra39",
      title: "Biubiu CAD PDF/X-4 Verification",
    },
  );
  const pdfLatin1 = Buffer.from(pdfBytes).toString("latin1");
  assert.ok(pdfLatin1.startsWith("%PDF-"), "PDF header missing");
  assert.ok(pdfLatin1.includes("/GTS_PDFX"), "PDF/X-4 OutputIntent missing");
  assert.ok(pdfLatin1.includes("/TrimBox"), "TrimBox missing");
  assert.ok(pdfLatin1.includes("/BleedBox"), "BleedBox missing");
  assert.ok(pdfBytes.byteLength > 1024, "PDF/X-4 output suspiciously small");
  console.log(`[pack-and-verify] pdf-cmyk-x4.ts true vector PDF/X-4 PASS (${pdfBytes.byteLength} bytes)`);

  // 8. Uninstalled-plugin zero-crash fallback render check via headless-core (no heybiubiu.cad loaded)
  const portableDoc = {
    version: "2.40",
    meta: { docId: "uninstalled-fallback-check", title: "CAD Fallback" },
    children: [
      {
        id: "sheet_node",
        type: "plugin_node",
        pluginId: "heybiubiu.cad",
        nodeType: "cad_sheet",
        propsVersion: 1,
        props: {},
        x: 0,
        y: 0,
        width: 420,
        height: 297,
        fallback: compiledSheetFallbacks,
      },
      {
        id: "sheet_island",
        type: "vector_island",
        engine: "heybiubiu.cad:sheet",
        x: 0,
        y: 0,
        width: 420,
        height: 297,
        sourceCode: compiledSheetIsland.sourceCode,
        vectorPayload: compiledSheetIsland.vectorPayload,
      },
    ],
  };
  const rendered = await skiaNodeMod.renderDocumentToSvg(portableDoc);
  assert.ok(rendered.svg && rendered.svg.includes("<svg"), "Uninstalled fallback render failed");
  console.log(`[pack-and-verify] Uninstalled-plugin zero-crash fallback render PASS (${rendered.svg.length} chars SVG)`);

  console.log("[pack-and-verify] ALL CHECKS PASSED.");
} catch (err) {
  console.error("[pack-and-verify] ERROR:", err);
  throw err;
} finally {
  if (nodeHost && typeof nodeHost.dispose === "function") await nodeHost.dispose().catch(() => {});
  else if (nodeHost && typeof nodeHost.close === "function") await nodeHost.close().catch(() => {});
  if (browserHost && typeof browserHost.dispose === "function") await browserHost.dispose().catch(() => {});
  rmSync(workDir, { recursive: true, force: true });
}
