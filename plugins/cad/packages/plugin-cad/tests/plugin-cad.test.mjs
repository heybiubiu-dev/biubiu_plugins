import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOCALES = ["en", "zh-CN", "zh-TW", "ja", "fr", "es", "pt-BR", "cs", "id"];

// Load compiled modules via relative dist paths (after pnpm build)
const cadMod = await import("../dist/index.js");

test("9-locale dictionaries have exact key parity and zero BOM/U+FFFD", () => {
  let baseline = null;
  for (const loc of LOCALES) {
    const raw = readFileSync(path.join(PLUGIN_ROOT, "locales", `${loc}.json`), "utf8");
    assert.notEqual(raw.charCodeAt(0), 0xfeff, `${loc}.json must not contain UTF-8 BOM`);
    assert.equal(raw.includes("\r\n"), false, `${loc}.json must use LF line endings`);
    assert.equal(raw.includes("\uFFFD"), false, `${loc}.json must not contain U+FFFD`);
    const obj = JSON.parse(raw);
    const keys = Object.keys(obj).sort();
    assert.ok(keys.length >= 50, `${loc}.json should define complete dictionary`);
    for (const k of keys) {
      assert.ok(typeof obj[k] === "string" && obj[k].trim().length > 0, `${loc}.${k} must be non-empty string`);
    }
    if (!baseline) baseline = keys;
    else assert.deepEqual(keys, baseline, `${loc}.json keys must match en.json exactly`);
  }
});

test("i18n helper normalizes aliases and interpolates parameters with en fallback", () => {
  assert.equal(cadMod.normalizeCadLocale("zh_TW"), "zh-TW");
  assert.equal(cadMod.normalizeCadLocale("zh-Hans-CN"), "zh-CN");
  assert.equal(cadMod.normalizeCadLocale("pt_PT"), "pt-BR");
  assert.equal(cadMod.normalizeCadLocale("unknown-xx"), "en");
  assert.match(cadMod.tCad("dof.under_constrained", { dof: 3 }, "zh-CN"), /3/);
  assert.match(cadMod.tCad("tier2.absent", { feature: "fillet" }, "en"), /fillet/i);
});

test("R-Tree OSNAP handles 10,000 entities with P95 <= 50 ms", () => {
  const nodes = [];
  for (let i = 0; i < 10_000; i += 1) {
    const col = i % 100;
    const row = Math.floor(i / 100);
    nodes.push({
      id: `ent_${i}`,
      x: col * 50,
      y: row * 50,
      width: 30,
      height: 20,
      pluginMeta: i % 5 === 0 ? { kind: "circle" } : undefined,
    });
  }
  // Warm R-Tree build once (matching interactive drag frames reusing cached tree)
  cadMod.cadOsnapProvider.computeSnaps({
    pointerWorld: { x: 2500, y: 2500 },
    nearbyNodes: nodes,
    modifiers: { shift: false, alt: false },
  });

  const times = [];
  for (let i = 0; i < 100; i += 1) {
    const px = ((i * 73) % 100) * 50 + 1;
    const py = ((i * 41) % 100) * 50 + 1;
    const t0 = performance.now();
    const guides = cadMod.cadOsnapProvider.computeSnaps({
      pointerWorld: { x: px, y: py },
      nearbyNodes: nodes,
      modifiers: { shift: i % 10 === 0, alt: false },
    });
    times.push(performance.now() - t0);
    assert.ok(guides.length >= 1, `Expected snap guide near (${px}, ${py})`);
  }
  times.sort((a, b) => a - b);
  const p95 = times[Math.floor(times.length * 0.95)];
  assert.ok(p95 <= 50, `Expected 10k OSNAP P95 <= 50 ms, got ${p95.toFixed(3)} ms`);
});

test("jsx-fold hides expanded fallback primitives and exposes compact semantic props", t => {
  withKernel(t);
  const sheetJsx = cadMod.foldCadNodeToJsx({
    id: "sh1",
    nodeType: "cad_sheet",
    props: { title: "Bracket", sheetSize: "A3", standard: "ISO", scaleRatio: 1, units: "mm", entities: [{}, {}], views: ["front", "top"] },
    bounds: { width: 420, height: 297 },
  });
  assert.equal(sheetJsx.tag, "CadSheet");
  assert.equal(sheetJsx.summaryProps?.entityCount, 2);
  assert.equal(sheetJsx.summaryProps?.viewCount, 2);

  const solidJsx = cadMod.foldCadNodeToJsx({
    id: "s1",
    nodeType: "cad_solid_view",
    props: {
      name: "Flange",
      mesh: cadMod.buildSolidViaWasm({ features:boxFeature }),
    },
  });
  assert.equal(solidJsx.tag, "CadSolidView");
  assert.equal(solidJsx.summaryProps?.vertices, 8);
  assert.equal(solidJsx.summaryProps?.triangles, 12);
  assert.equal(solidJsx.summaryProps?.volumeMm3, 1600);
  assert.equal(solidJsx.summaryProps?.watertight, true);
  assert.equal("mesh" in (solidJsx.summaryProps ?? {}), false);
});

test("compilers emit vector_island with mm viewBox SVG, CMYK/Spot colorMappings, and portable fallbacks", async () => {
  const validated = cadMod.cadSheetCompiler.validateProps({
    title: "Test Plate",
    sheetNumber: "TP-01",
    sheetSize: "A4",
    standard: "ISO",
    scaleRatio: 1,
    units: "mm",
    entities: [
      { id: "l1", kind: "line", x1: 0, y1: 0, x2: 100, y2: 0, layer: "VISIBLE" },
      { id: "c1", kind: "circle", cx: 50, cy: 50, r: 15, layer: "CENTER" },
    ],
  });
  assert.equal(validated.ok, true);
  const compiled = await cadMod.cadSheetCompiler.compileGeometry({
    props: validated.value,
    bounds: { x: 0, y: 0, width: 297, height: 210, rotation: 0 },
    unitSystem: { unit: "mm", scaleRatio: 1, toWorldPx: (v) => v, fromWorldPx: (v) => v, formatLength: String, formatArea: String },
    resolveVariable: () => undefined,
  });
  assert.equal(compiled.island?.kind, "vector_island");
  assert.equal(compiled.island?.engine, "heybiubiu.cad:sheet");
  assert.match(compiled.island?.vectorPayload, /viewBox="0 0 297 210"/);
  assert.match(compiled.island?.vectorPayload, /width="297mm"/);
  assert.equal(compiled.island?.colorMappings?.["#DC2626"]?.spotName, "DIE_CUT");
  assert.ok(compiled.nodes.length >= 4, "Fallback primitives must be emitted for uninstalled-plugin rendering");
});

test("3D viewport supports orbit camera DTO and produces self-contained display-list-svg frames", () => {
  const mesh = {
    vertices: [0, 0, 0, 40, 0, 0, 40, 30, 0, 0, 30, 0, 0, 0, 20, 40, 0, 20, 40, 30, 20, 0, 30, 20],
    indices: [
      0, 2, 1, 0, 3, 2,
      4, 5, 6, 4, 6, 7,
      0, 1, 5, 0, 5, 4,
      2, 3, 7, 2, 7, 6,
      0, 4, 7, 0, 7, 3,
      1, 2, 6, 1, 6, 5,
    ],
    volumeMm3: 24000,
    surfaceAreaMm2: 5200,
    centroid: [20, 15, 10],
    bbox: { min: [0, 0, 0], max: [40, 30, 20] },
    isWatertight: true,
    tier: "tier1-mit",
  };
  cadMod.cadViewport3d.attach({
    instanceId: "inst-1",
    viewId: "view-1",
    bounds: { width: 320, height: 240 },
    camera: { cx: 0, cy: 0, zoom: 1, mode: "3d", orbit: { yawDeg: 40, pitchDeg: 28, distance: 120, target: [20, 15, 10], fovDeg: 45, projection: "perspective" } },
    unitConfig: { unit: "mm", scaleRatio: 1 },
    source: { nodeType: "cad_solid_view", props: { mesh, showEdges: true } },
  });
  const hit = cadMod.cadViewport3d.hitTest({
    instanceId: "inst-1",
    viewId: "view-1",
    localPoint: { x: 160, y: 120 },
    camera: { cx: 0, cy: 0, zoom: 1, mode: "3d" },
  });
  assert.equal(hit.hit, true);
  assert.equal(hit.cursor, "grab");

  const frame = cadMod.cadViewport3d.present({
    instanceId: "inst-1",
    viewId: "view-1",
    generation: 1,
    viewEpoch: 1,
    frameSeq: 1,
    sourceRevision: 1,
    bounds: { width: 320, height: 240 },
    camera: { cx: 0, cy: 0, zoom: 1, mode: "3d", orbit: { yawDeg: 65, pitchDeg: 22, distance: 120, target: [20, 15, 10], fovDeg: 45, projection: "perspective" } },
    visible: true,
  });
  assert.ok(frame);
  assert.equal(frame.format, "display-list-svg");
  assert.equal(frame.byteLength, Buffer.byteLength(frame.svgPayload, "utf8"));
  assert.match(frame.svgPayload, /<polygon /);
  cadMod.cadViewport3d.detach({ instanceId: "inst-1", viewId: "view-1" });
});

test("tier2-bridge explicitly emits diagnostic when optional OCCT adapter is absent or SHA-256 mismatched", () => {
  cadMod.registerTier2BrepAdapter(null);
  const absent = cadMod.getTier2AdapterIfVerified("fillet", "zh-CN");
  assert.equal(absent.ok, false);
  assert.equal(absent.diagnostic.code, "TIER2_OCCT_ABSENT");
  assert.match(absent.diagnostic.message, /OCCT/);

  cadMod.registerTier2BrepAdapter({
    license: "LGPL-2.1-only WITH OCCT-exception-1.0",
    expectedSha256: "a".repeat(64),
    actualSha256: "b".repeat(64),
    isReady: () => true,
    applyOperation: async () => { throw new Error("should not run"); },
    importStep: async () => { throw new Error("should not run"); },
    exportStep: async () => { throw new Error("should not run"); },
  });
  const badSha = cadMod.getTier2AdapterIfVerified("export_step", "en");
  assert.equal(badSha.ok, false);
  assert.equal(badSha.diagnostic.code, "TIER2_CHECKSUM_MISMATCH");
  cadMod.registerTier2BrepAdapter(null);
});

test("resolveSketchEntitiesForSolver maps multi-line, coordinate, and circle/arc point IDs without hardcoding p0/p1", () => {
  const points = [
    { id: "a", x: 0, y: 0 },
    { id: "b", x: 100, y: 0 },
    { id: "c", x: 100, y: 50 },
    { id: "d", x: 0, y: 50 },
  ];
  const resolved = cadMod.resolveSketchEntitiesForSolver(
    [
      { id: "l_bottom", kind: "line", p1: "a", p2: "b" },
      { id: "l_right", kind: "line", start: "b", end: "c" },
      { id: "l_top", kind: "line", x1: 100, y1: 50, x2: 0, y2: 50 },
      { id: "c_hole", kind: "circle", center: "d", radius: 6 },
      { id: "a_fillet", kind: "arc", center: "b", p1: "a", p2: "c", r: 10 },
    ],
    points,
  );
  assert.deepEqual(resolved, [
    { kind: "line", id: "l_bottom", p1: "a", p2: "b" },
    { kind: "line", id: "l_right", p1: "b", p2: "c" },
    { kind: "line", id: "l_top", p1: "c", p2: "d" },
    { kind: "circle", id: "c_hole", center: "d", radius: 6 },
    { kind: "arc", id: "a_fillet", center: "b", p1: "a", p2: "c", radius: 10 },
  ]);
  assert.throws(
    () => cadMod.resolveSketchEntitiesForSolver([{ id: "l_bad", kind: "line" }], points),
    /l_bad/,
  );
});

function realCadWasm() {
  const mod = new WebAssembly.Module(readFileSync(path.join(PLUGIN_ROOT, "dist/cad_core_wasm.wasm")));
  assert.deepEqual(WebAssembly.Module.imports(mod), []);
  return new WebAssembly.Instance(mod);
}

test("real ABI v1 rejects invalid, oversized, freed and mismatched slices without trapping", () => {
  const e = realCadWasm().exports;
  assert.equal(e.cad_alloc(0), 0);
  assert.equal(e.cad_alloc(-1), 0);
  const ptr = e.cad_alloc(4);
  assert.ok(ptr > 0 && ptr % 8 === 0);
  new Uint8Array(e.memory.buffer, ptr, 4).set(Buffer.from("ping"));
  e.cad_dealloc(ptr, 3);
  assert.ok(e.cad_invoke_json(ptr, 4, 0, 0) > 0);
  assert.equal(e.cad_invoke_json(ptr, 5, 0, 0), -1);
  assert.equal(e.cad_import_dwg_bin(-4, 20), -1);
  assert.equal(e.cad_invoke_json(ptr, 4, 0, 1), -1);
  e.cad_dealloc(ptr, 4);
  e.cad_dealloc(ptr, 4);
  assert.equal(e.cad_invoke_json(ptr, 4, 0, 0), -1);
  const error = JSON.parse(Buffer.from(e.memory.buffer, e.cad_result_ptr(), e.cad_result_len()).toString());
  assert.match(error.error, /invalid CAD input buffer/);
});

test("second allocation failure frees the real first allocation and never writes at address zero", () => {
  const e = realCadWasm().exports;
  const before = new Uint8Array(e.memory.buffer).slice(0, 16);
  for (const trap of [true, false]) {
    let first;
    const releases = [];
    cadMod.setCadWasmInstance({ exports: { ...e, cad_dealloc(ptr, len) {
      releases.push([ptr, len]);
      e.cad_dealloc(ptr, len);
    }, cad_alloc(len) {
      if (first === undefined) return first = e.cad_alloc(len);
      if (trap) throw new RangeError("allocation failed");
      return 0;
    } } });
    try {
      assert.throws(() => cadMod.invokeCadWasmJson("ping", {}));
      assert.deepEqual(releases, [[first, 4]]);
      assert.deepEqual(new Uint8Array(e.memory.buffer).slice(0, 16), before);
    } finally {
      cadMod.setCadWasmInstance(null);
    }
  }
});

test("real kernel honors sheet layer switches, custom separations and mesh bounds", async () => {
  cadMod.setCadWasmInstance(realCadWasm());
  try {
    const mesh = cadMod.buildSolidViaWasm({ features: { kind: "box", width: 3, depth: 4, height: 5 } });
    const bad = cadMod.cadMeshToRustMesh(mesh);
    bad.indices[0][1] = 12345;
    assert.throws(() => cadMod.exportStlViaWasm({ mesh: bad }), /index out of range/);
    assert.equal(cadMod.exportStlViaWasm({ mesh: cadMod.cadMeshToRustMesh(mesh) }).length, 84 + 12 * 50);
    const mapping = { colorSpace: "spot", spotName: "INK" };
    const { value: props } = cadMod.cadSheetCompiler.validateProps({
      solid: mesh, views: ["iso"], showCenterlines: false, showHiddenLines: false, colorMappings: { "#111317": mapping },
    });
    const { island } = await cadMod.cadSheetCompiler.compileGeometry({ props });
    assert.match(island.vectorPayload, /data-layer="VISIBLE"/);
    assert.doesNotMatch(island.vectorPayload, /data-layer="(CENTER|HIDDEN)"/);
    assert.deepEqual(island.colorMappings["#111317"], mapping);
  } finally {
    cadMod.setCadWasmInstance(null);
  }
});

test("cad_eval uses normalized sketch dimensions and never inserts failed or fabricated geometry", async () => {
  cadMod.setCadWasmInstance(realCadWasm());
  try {
    const ast = {
      schemaVersion: 1, id: "plate", unit: "cm", variables: { w: { value: 3 } }, layers: [], sheets: [],
      sketches: [{ id: "s", plane: "XY", dofStatus: "fully_constrained", constraints: [],
        entities: [{ kind: "rect", id: "r", origin: { x: 1, y: 2 }, width: "$w", height: 2 }] }],
      features: [{ id: "f", kind: "extrude", depth: 0.5, sketchId: "s", dependsOn: [] }],
    };
    const good = await cadMod.cadEvalTool.execute({ ast });
    assert.equal(good.result.ok, true, JSON.stringify(good.result));
    assert.ok(Math.abs(good.result.solidMetrics.volumeMm3 - 3000) < 1e-6);
    assert.deepEqual(asNode(good.ops[0]).props.solid.bbox.min, [10, 20, 0]);
    ast.features[0].dependsOn = ["f"];
    const failed = await cadMod.cadEvalTool.execute({ ast });
    assert.equal(failed.result.ok, false);
    assert.equal(failed.ops, undefined);
    for (const kind of ["extrude", "fillet", "not-a-solid"]) {
      const bad = await cadMod.cadBuildSolidTool.execute({ features: [{ kind }] });
      assert.equal(bad.result.ok, false);
      assert.equal(bad.ops, undefined);
    }
    const simple = cadMod.buildSolidViaWasm({ features: [
      { kind: "box", width: "$width", depth: 3, height: 4 }, { kind: "fillet", suppressed: true },
    ], variables: { width: 2 } });
    assert.ok(Math.abs(simple.volumeMm3 - 24) < 1e-8);
  } finally {
    cadMod.setCadWasmInstance(null);
  }
});

test("unsupported exports, adapter identity, live labels and wrapped arc SVG", () => {
  assert.throws(() => cadMod.entitiesToRustDrawing([{ id: "d1", kind: "dimension" }]), /d1/);
  try {
    for (const digest of [undefined, "", "abc"]) {
      cadMod.registerTier2BrepAdapter({ license: "LGPL-2.1-only WITH OCCT-exception-1.0",
        expectedSha256: digest, actualSha256: digest, isReady: () => true });
      assert.equal(cadMod.getTier2AdapterIfVerified("fillet").ok, false);
    }
    cadMod.setCadLocale("zh-CN");
    assert.equal(cadMod.cadBomCsvExporter.label, cadMod.tCad("exporter.cad-bom-csv"));
  } finally {
    cadMod.registerTier2BrepAdapter(null);
    cadMod.setCadLocale("en");
  }
  const svg = cadMod.renderEntitiesToMmSvg({ sheetSize: "A4", standard: "ISO", scaleRatio: 1,
    title: "test", sheetNumber: "01", showHiddenLines: false, entities: [
      { id: "a", kind: "arc", cx: 0, cy: 0, r: 10, startAngleDeg: 350, endAngleDeg: 10 },
      { id: "b", kind: "polyline", closed: true, points: [{ x: 0, y: 0 }, { x: 10, y: 0, bulge: -1 }] },
      { id: "c", kind: "line", layer: "HIDDEN", x1: 2, y1: 3, x2: 4, y2: 5 },
    ] });
  assert.match(svg, /A 10 10 0 0 1 /);
  assert.match(svg, /A 5 5 0 0 0 0 0 Z/);
  assert.doesNotMatch(svg, /stroke-dasharray="4 2"/);
});

test("Tier-1 audit rejects companion binaries and transitive imports but permits documentation strings", async () => {
  const { forbiddenTier1Artifact, forbiddenTier1Import } = await import("../../../scripts/tier1-isolation.mjs");
  for (const name of ["replicad_single.wasm", "assets/replicad_multi.wasm", "dist/renamed.wasm"]) {
    assert.equal(forbiddenTier1Artifact(name), true);
  }
  assert.equal(forbiddenTier1Artifact("dist/cad_core_wasm.wasm"), false);
  for (const source of ['import "replicad";', 'export {x} from "occt-import-js";',
    'await import("@heybiubiu/cad-brep-occt")', 'import("node:fs")']) {
    assert.equal(forbiddenTier1Import(source), true);
  }
  assert.equal(forbiddenTier1Import('const help = "Install @heybiubiu/cad-brep-occt";'), false);
});

test("sketch SVG and DXF consume solved coordinates and constrained circle radius", async () => {
  cadMod.setCadWasmInstance(realCadWasm());
  try {
    const { value: props } = cadMod.cadSketchCompiler.validateProps({
      points: [{ id: "a", x: 0, y: 0 }, { id: "b", x: 8, y: 4 }],
      entities: [{ id: "l", kind: "line", p1: "a", p2: "b" }, { id: "c", kind: "circle", center: "a", radius: 2 }],
      constraints: [{ kind: "fixed", id: "fa", point: "a", x: 10, y: 10 },
        { kind: "fixed", id: "fb", point: "b", x: 25, y: 10 }, { kind: "radius", id: "r", entity: "c", value: 5 }],
    });
    const { island } = await cadMod.cadSketchCompiler.compileGeometry({ props, bounds: { width: 100, height: 100 } });
    assert.match(island.vectorPayload, /<line x1="10" y1="10" x2="25" y2="10"/);
    assert.match(island.vectorPayload, /<circle cx="10" cy="10" r="5"/);
    const document = { children: [{ type: "plugin_node", nodeType: "cad_sketch", props }] };
    const { content } = await cadMod.cadDxfExporter.exportDocument({ document });
    const { drawing } = cadMod.invokeCadWasmJson("io.import_dxf", { dxf: content });
    assert.deepEqual(drawing.entities.find((e) => e.type === "line").end, [25, 10]);
    assert.ok(Math.abs(drawing.entities.find((e) => e.type === "circle").radius - 5) < 1e-6);
  } finally {
    cadMod.setCadWasmInstance(null);
  }
});

test("snap targets have all four rectangle sides and no spurious circle corners", () => {
  const rect = { id: "r", x: 0, y: 0, width: 100, height: 100 };
  const circle = { ...rect, pluginMeta: { kind: "circle" } };
  const targets = cadMod.extractSnapTargetsFromNodes([circle]);
  assert.equal(targets.filter((t) => t.kind === "quadrant").length, 4);
  assert.equal(targets.some((t) => t.kind === "segment" || t.kind === "endpoint"), false);
  const guides = cadMod.cadOsnapProvider.computeSnaps({ nearbyNodes: [rect], pointerWorld: { x: 99, y: 20 }, modifiers: {} });
  assert.ok(guides.some((g) => g.x === 100 && g.y === 20));
});

test("two-point tools commit preview geometry and preserve the selected entity type", async () => {
  const drag = (id, shiftKey = false) => {
    const tool = cadMod.CAD_TOOLS.find((t) => t.id === id);
    const down = { snapped: { x: 20, y: 20 }, shiftKey };
    const up = { snapped: { x: 50, y: 60 }, shiftKey };
    tool.onPointerDown(down);
    tool.onPointerMove(up);
    return tool.onPointerUp({ snapped: up.snapped }).commitOps[0];
  };
  const line = drag("cad-line", true).props.entities[0];
  assert.equal(line.x1, line.x2);
  const circle = drag("cad-circle");
  assert.equal(circle.width, 100);
  assert.equal(circle.x + circle.props.entities[0].cx, 20);
  assert.equal(circle.y + circle.props.entities[0].cy, 20);
  const arc = drag("cad-arc");
  assert.equal(arc.width, 50);
  assert.match(cadMod.entityPathData(arc.props.entities[0]), /^M 10 5 A 25 25 0 [01] 1 40 45$/);
  assert.equal(drag("cad-polyline").props.entities[0].kind, "polyline");
  assert.equal(drag("cad-constrain").props.constraints[0].value, 50);
  const dim = drag("cad-dim");
  assert.equal(cadMod.entitiesToRustDrawing(dim.props.entities).entities[0].measurement, 50);
});

test("CAD_TOOLS declares 7 unique Lucide icon slugs, conflict-free Alt+Shift shortcuts, and valid orbit overlay", () => {
  const expected = [
    ["cad-line", "slash", "Alt+Shift+L"],
    ["cad-polyline", "waypoints", "Alt+Shift+P"],
    ["cad-arc", "spline", "Alt+Shift+U"],
    ["cad-circle", "circle-dot", "Alt+Shift+C"],
    ["cad-dim", "ruler-dimension-line", "Alt+Shift+D"],
    ["cad-constrain", "lock", "Alt+Shift+K"],
    ["cad-orbit-3d", "rotate-3d", "Alt+Shift+O"],
  ];
  assert.equal(cadMod.CAD_TOOLS.length, 7);
  assert.deepEqual(
    cadMod.CAD_TOOLS.map((t) => [t.id, t.icon, t.shortcut]),
    expected,
  );
  assert.equal(new Set(cadMod.CAD_TOOLS.map((t) => t.icon)).size, 7);
  assert.equal(new Set(cadMod.CAD_TOOLS.map((t) => t.shortcut)).size, 7);

  const orbit = cadMod.CAD_TOOLS.find((t) => t.id === "cad-orbit-3d");
  orbit.onPointerDown({ x: 10, y: 10, snapped: { x: 10, y: 10 } });
  const move = orbit.onPointerMove({ x: 30, y: 20, snapped: { x: 30, y: 20 } });
  assert.equal(move.overlayPrimitives?.[0]?.kind, "label");
  assert.match(String(move.overlayPrimitives?.[0]?.text ?? ""), /3D Orbit/);
  orbit.onCancel();

  try {
    cadMod.setCadLocale("zh-CN");
    orbit.onPointerDown({ x: 10, y: 10, snapped: { x: 10, y: 10 } });
    const zhMove = orbit.onPointerMove({ x: 30, y: 20, snapped: { x: 30, y: 20 } });
    assert.match(String(zhMove.overlayPrimitives?.[0]?.text ?? ""), /3D 轨道旋转/);
    orbit.onCancel();
  } finally {
    cadMod.setCadLocale("en");
  }
});

test("library color tokens are bound and localized export failures follow the active locale", async () => {
  for (const file of ["title-blocks", "gdt-symbols"]) {
    const doc = JSON.parse(readFileSync(path.join(PLUGIN_ROOT, "libraries", file + ".lib.json"), "utf8"));
    let count = 0;
    JSON.stringify(doc.children, (key, value) => {
      if (key === "color") {
        assert.match(value, /^\$/);
        assert.equal(doc.variables[value.slice(1)]?.type, "color");
        count++;
      }
      return value;
    });
    assert.ok(count > 0);
  }
  try {
    for (const locale of LOCALES) {
      cadMod.setCadLocale(locale);
      const expected = cadMod.tCad("exporter.no_solid", { format: "STL" });
      assert.match(expected, /STL/);
      await assert.rejects(cadMod.cadStlExporter.exportDocument({ document: {} }), { message: expected });
    }
  } finally {
    cadMod.setCadLocale("en");
  }
});

function withKernel(t) {
  cadMod.setCadWasmInstance(realCadWasm());
  t.after(() => cadMod.setCadWasmInstance(null));
}

const boxFeature = { kind: "box", width: 20, height: 10, depth: 8 };
function documentWith(features) {
  return {
    schemaVersion: 1, id: "part", unit: "mm", layers: [], sheets: [], sketches: [], variables: {},
    features: features.map((f, i) => ({ id: "f" + i, dependsOn: i ? ["f" + (i - 1)] : [], ...f })),
  };
}

test("worker declares the required live viewport contract and implements its lifecycle", () => {
  const manifest = readFileSync(path.join(PLUGIN_ROOT, "biubiu.plugin.yaml"), "utf8");
  assert.match(manifest, /^capabilities:\n  requires:\n    - id: "host\.viewport"\n      major: 1\n      minMinor: 0$/m);
  const worker = readFileSync(path.join(PLUGIN_ROOT, "dist/worker.js"), "utf8");
  assert.match(worker, /viewport: cadViewport3d/);
  for (const fn of ["attach", "present", "hitTest", "detach"]) assert.equal(typeof cadMod.cadViewport3d[fn], "function");
});

test("tool commits and rotated sheets round-trip in world coordinates through DXF and DWG", async (t) => {
  withKernel(t);
  const tool = cadMod.CAD_TOOLS.find((v) => v.id === "cad-line");
  const children = [20, 90].map((x) => {
    tool.onPointerDown({ snapped: { x, y: 20 } });
    const op = tool.onPointerUp({ snapped: { x: x + 30, y: 60 } }).commitOps[0];
    assert.deepEqual([op.x, op.y], [x, 20]);
    const { x1, y1, x2, y2 } = op.props.entities[0];
    assert.deepEqual([x1, y1, x2, y2], [0, 0, 30, 40]);
    return { ...op, type: "plugin_node" };
  });
  children.push({ type: "group", x: 4, y: 6, children: [{
    type: "plugin_node", nodeType: "cad_sheet", x: 40, y: 30, rotation: 90,
    props: { entities: [{ kind: "line", x1: 0, y1: 0, x2: 30, y2: 40 }] },
  }] });
  const document = { children };
  for (const exporter of [cadMod.cadDxfExporter, cadMod.cadDwgExporter]) {
    const { content } = await exporter.exportDocument({ document });
    const drawing = typeof content === "string"
      ? cadMod.invokeCadWasmJson("io.import_dxf", { dxf: content }).drawing
      : cadMod.importDwgViaWasm(content);
    const segments = drawing.entities.map((e) => [...e.start, ...e.end].map((v) => +v.toFixed(8)));
    assert.deepEqual(segments, [[20, 20, 50, 60], [90, 20, 120, 60], [105.5, 394.5, 145.5, 364.5]]);
  }
});

function extractSvgSegments(fragment) {
  const segs = [];
  for (const m of fragment.matchAll(/<line\s+[^>]*x1="([^"]+)"[^>]*y1="([^"]+)"[^>]*x2="([^"]+)"[^>]*y2="([^"]+)"/g)) {
    segs.push([Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]);
  }
  for (const m of fragment.matchAll(/<path\s+[^>]*d="([^"]+)"/g)) {
    const tokens = m[1].match(/[MLZ]|-?\d+(?:\.\d+)?/g) ?? [];
    let i = 0;
    let start = null;
    let prev = null;
    while (i < tokens.length) {
      const tok = tokens[i++];
      if (tok === "M") {
        start = [Number(tokens[i++]), Number(tokens[i++])];
        prev = start;
      } else if (tok === "L" && prev) {
        const next = [Number(tokens[i++]), Number(tokens[i++])];
        segs.push([prev[0], prev[1], next[0], next[1]]);
        prev = next;
      } else if (tok === "Z" && prev && start) {
        if (Math.hypot(prev[0] - start[0], prev[1] - start[1]) > 1e-6) {
          segs.push([prev[0], prev[1], start[0], start[1]]);
        }
        prev = start;
      }
    }
  }
  return segs;
}

function visibleWidth(svg) {
  const group = svg.match(/<g data-layer="VISIBLE"[^>]*>([\s\S]*?)<\/g>/)[1];
  const segs = extractSvgSegments(group);
  const xs = segs.flatMap(([x1, , x2]) => [x1, x2]);
  assert.ok(xs.length > 1);
  return Math.max(...xs) - Math.min(...xs);
}

test("cad_eval sheet edits reproject geometry, layers, scale and title instead of reusing stale SVG", async (t) => {
  withKernel(t);
  const { ops } = await cadMod.cadEvalTool.execute({ ast: { ...documentWith([boxFeature]), title: "OLD TITLE" } });
  const compile = async (changes) => {
    const parsed = cadMod.cadSheetCompiler.validateProps({ ...asNode(ops[0]).props, ...changes });
    assert.equal(parsed.ok, true);
    const { island } = await cadMod.cadSheetCompiler.compileGeometry({ props: parsed.value });
    assert.equal(island.kind, "vector_island");
    return island.vectorPayload;
  };
  const original = await compile({});
  assert.match(original, /OLD TITLE/);
  assert.match(original, /data-layer="HIDDEN"/);
  assert.match(original, /data-layer="CENTER"/);
  assert.equal(visibleWidth(original), 20);
  const edited = await compile({
    title: "NEW TITLE", sheetNumber: "PART-22", scaleRatio: 2, svgPayload: original,
    showHiddenLines: false, showCenterlines: false,
  });
  assert.match(edited, /NEW TITLE/);
  assert.match(edited, /PART-22/);
  assert.match(edited, /SCALE: 1:2/);
  assert.doesNotMatch(edited, /OLD TITLE|data-layer="(?:CENTER|HIDDEN)"/);
  assert.equal(visibleWidth(edited), 10);
  assert.equal(visibleWidth(await compile({ features: [{ ...boxFeature, width: 36 }] })), 36);
});

test("engineering projections preserve millimeters on A4 through A1 and diagnose oversized views", (t) => {
  withKernel(t);
  const solid = cadMod.buildSolidViaWasm({ features: boxFeature });
  const request = { solid, views: ["front"], standard: "ISO" };
  for (const sheetSize of ["A4", "A3", "A2", "A1"]) {
    for (const scaleRatio of [1, 2]) {
      const { svg, diagnostics } = cadMod.projectViewsViaWasm({ ...request, sheetSize, scaleRatio });
      assert.equal(visibleWidth(svg), 20 / scaleRatio);
      assert.deepEqual(diagnostics, []);
    }
  }
  const big = cadMod.buildSolidViaWasm({ features: { ...boxFeature, width: 500 } });
  const { svg, diagnostics } = cadMod.projectViewsViaWasm({ ...request, solid: big, sheetSize: "A4", scaleRatio: 1 });
  assert.equal(visibleWidth(svg), 500);
  assert.match(svg, /data-diagnostic="VIEW_EXCEEDS_CELL"/);
  assert.equal(diagnostics[0].code, "VIEW_EXCEEDS_CELL");
  assert.equal(diagnostics[0].messageParams.widthMm, 500);
  const entities = [{ kind: "line", x1: 0, y1: 0, x2: 900, y2: 50 }];
  const flat = cadMod.renderEntitiesToMmSvg({ sheetSize: "A4", entities, scaleRatio: 2, title: "Test", sheetNumber: "1" });
  assert.match(flat, /scale\(0\.5\)/);
  assert.match(flat, /VIEW_EXCEEDS_CELL/);
});

test("both solid tools reject absent depth, invalid dimensions, empty booleans and open meshes without ops", async (t) => {
  withKernel(t);
  const extrude = { kind: "extrude", profile: { kind: "rect", width: 3, height: 4 } };
  // R12: height is now a valid alias, but it must pass the same dimension checks as depth.
  for (const response of await r10Solids([{ ...extrude, height: 5 }], "mm")) {
    assert.equal(+r12Mesh(response).volumeMm3.toFixed(6), 60);
  }
  for (const features of [
    [extrude], [{ ...extrude, height: 0 }], [{ ...extrude, height: -2 }],
    [{ ...extrude, depth: -2 }], [{ ...extrude, depth: 0 }],
    [{ ...extrude, depth: 2, profile: { kind: "rect", width: -3, height: 4 } }],
    [{ ...boxFeature, width: -1 }], [{ kind: "cylinder", radius: 0, height: 20 }],
    [boxFeature, { ...boxFeature, booleanOp: "subtract" }, boxFeature],
    [{ op: "sphere", radius: -3 }], [boxFeature, { ...boxFeature, booleanOp: "subtract" }],
    [boxFeature, { ...boxFeature, center: [100, 0, 0], booleanOp: "intersect" }],
    [{ op: "mesh", positions: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], indices: [[0, 1, 2]] }],
  ]) {
    for (const response of [await cadMod.cadBuildSolidTool.execute({ features }),
      await cadMod.cadEvalTool.execute({ ast: documentWith(features) })]) {
      assert.equal(response.result.ok, false, JSON.stringify(features));
      assert.equal(response.ops, undefined);
      assert.ok(response.result.error || response.result.verification?.issues.length);
    }
  }
  const ast = documentWith([{ kind: "extrude", sketchId: "sketch" }]);
  ast.sketches = [{ id: "sketch", plane: "XY", constraints: [],
    entities: [{ ...extrude.profile, id: "r", origin: { x: 0, y: 0 } }] }];
  const res = await cadMod.cadEvalTool.execute({ ast });
  assert.equal(res.result.ok, false);
  assert.match(res.result.error, /depth/);
  assert.equal(res.ops, undefined);
});

test("cad_eval rejects meter overflows without a null coordinate or insert op", async () => {
  const ast = { ...documentWith([]), unit: "m", blocks: [{ id: "B", basePoint: { x: 1e307, y: 1 }, entities: [] }] };
  const result = await cadMod.cadEvalTool.execute({ ast });
  assert.equal(result.result.stage, "verify");
  assert.equal(result.result.verification.passed, false);
  assert.equal(result.ops, undefined);
  assert.doesNotMatch(JSON.stringify(result), /"x":null/);
});

test("flat mesh conversion refuses incomplete triples and invalid indices without truncation", (t) => {
  withKernel(t);
  const mesh = cadMod.buildSolidViaWasm({ features: boxFeature });
  assert.equal(mesh.indices.length, 36);
  const normals = Array(mesh.vertices.length).fill(0);
  normals[0] = 1;
  assert.deepEqual(cadMod.cadMeshToRustMesh({ ...mesh, normals }).normals[0], [1, 0, 0]);
  for (const patch of [
    { indices: [...mesh.indices, 99999] }, { normals: [...normals, 0] }, { vertices: [...mesh.vertices, 0] },
    { normals: normals.with(0, NaN) }, { vertices: mesh.vertices.with(0, Infinity) },
    ...[-1, 0.5, 99999, NaN, Infinity].map((index) => ({ indices: mesh.indices.with(0, index) })),
  ]) assert.throws(() => cadMod.cadMeshToRustMesh({ ...mesh, ...patch }), /divisible|finite|index/);
});

const viewportRequest = {
  instanceId: "part-1", viewId: "live", bounds: { width: 320, height: 240 },
  camera: { cx: 0, cy: 0, zoom: 1 }, visible: true, generation: 1, sourceRevision: 1, viewEpoch: 1, frameSeq: 1,
};

test("64-segment sphere props stay compact and replay from JSON for viewport, compiler and STL", async (t) => {
  withKernel(t);
  const features = [{ kind: "sphere", radius: "$r", segments: 64 }];
  const variables = { r: 12 };
  const build = await cadMod.cadBuildSolidTool.execute({ features, variables });
  const sheet = await cadMod.cadEvalTool.execute({ ast: { ...documentWith(features), variables: { r: { value: 12 } } } });
  assert.ok(Buffer.byteLength(JSON.stringify(build.result.solid)) > 64 * 1024);
  for (const response of [build, sheet]) {
    assert.equal(response.result.ok, true);
    const { nodeType, props } = JSON.parse(JSON.stringify(asNode(response.ops[0])));
    assert.ok(Buffer.byteLength(JSON.stringify(props)) < 48 * 1024);
    assert.equal(props.solid ?? props.mesh ?? props.svgPayload, undefined);
    assert.equal(props.metrics.triangleCount, build.result.solid.indices.length / 3);
    assert.equal(props.metrics.isWatertight, true);
    cadMod.setCadWasmInstance(realCadWasm());
    const compiler = cadMod.CAD_COMPILERS.find((c) => c.nodeType === nodeType);
    const { value } = compiler.validateProps(props);
    const { island } = await compiler.compileGeometry({ props: value, bounds: viewportRequest.bounds });
    assert.match(island.vectorPayload, nodeType === "cad_sheet" ? /data-layer="VISIBLE"/ : /<polygon /);
    const viewport = cadMod.cadViewport3d;
    const source = { nodeType, props };
    assert.equal(viewport.attach({ ...viewportRequest, source }).ok, true);
    const hit = viewport.hitTest({ ...viewportRequest, localPoint: { x: 120, y: 100 } });
    assert.equal(hit.subObjectId, "cad_solid_body");
    assert.match(viewport.present(viewportRequest).svgPayload, /<polygon /);
    viewport.detach(viewportRequest);
    assert.equal(viewport.present(viewportRequest), null);
    const { content } = await cadMod.cadStlExporter.exportDocument({
      document: { children: [{ type: "plugin_node", ...source }] },
    });
    assert.equal(content.length, 84 + props.metrics.triangleCount * 50);
  }
  const oversized = await cadMod.cadBuildSolidTool.execute({ name: "中".repeat(25000), features, variables });
  assert.equal(oversized.result.ok, false);
  assert.equal(oversized.ops, undefined);
});

test("2D camera pans and zooms geometry; perspective and orthographic orbit sizes respond to distance", (t) => {
  withKernel(t);
  const mesh = cadMod.buildSolidViaWasm({ features: boxFeature });
  const viewport = cadMod.cadViewport3d;
  viewport.attach({ ...viewportRequest, source: { nodeType: "cad_solid_view", props: { mesh } } });
  t.after(() => viewport.detach(viewportRequest));
  const frame = (camera) => viewport.present({ ...viewportRequest, camera }).svgPayload;
  const extent = (camera) => {
    const vertices = [...frame(camera).matchAll(/<polygon points="([^"]+)"/g)]
      .flatMap((m) => m[1].split(" ").map((p) => p.split(",").map(Number)));
    assert.ok(vertices.length > 0);
    const xs = vertices.map(([x]) => x), ys = vertices.map(([, y]) => y);
    return { width: Math.max(...xs) - Math.min(...xs), x: Math.min(...xs), y: Math.min(...ys) };
  };
  const base = extent(viewportRequest.camera);
  const pan = extent({ mode: "2d", cx: 10, cy: -15, zoom: 1 });
  assert.ok(Math.abs(pan.x - base.x + 10) < 0.11 && Math.abs(pan.y - base.y - 15) < 0.11);
  assert.ok(Math.abs(extent({ cx: 0, cy: 0, zoom: 2 }).width - 2 * base.width) < 0.3);
  for (const projection of ["perspective", "orthographic"]) {
    const size = (distance, orthoScale = 1) => extent({ ...viewportRequest.camera, mode: "3d",
      orbit: { yawDeg: 35, pitchDeg: 30, target: [0, 0, 0], projection, distance, orthoScale } }).width;
    assert.ok(size(5) > 1.9 * size(10));
    if (projection === "orthographic") assert.ok(size(5) > 1.9 * size(5, 2));
  }
  viewport.attach({ ...viewportRequest, source: { nodeType: "cad_sketch",
    props: { entities: [{ kind: "line", x1: 0, y1: 0, x2: 10, y2: 20 }] } } });
  assert.match(frame({ mode: "2d", cx: 10, cy: -15, zoom: 2 }), /translate\(-180 -90\) scale\(2\).*<line/);
});

test("live host locale drives worker labels and per-call overrides do not leak between RPCs", async (t) => {
  const worker = readFileSync(path.join(PLUGIN_ROOT, "dist/worker.js"), "utf8");
  assert.match(worker, /import \{ getLocale \} from "@biubiu\/i18n"/);
  assert.match(worker, /bindCadLocaleProvider\(getLocale\)/);
  let locale;
  cadMod.bindCadLocaleProvider(() => locale);
  t.after(() => cadMod.bindCadLocaleProvider(undefined));
  for (const current of LOCALES) {
    locale = current;
    const dictionary = JSON.parse(readFileSync(path.join(PLUGIN_ROOT, "locales", locale + ".json"), "utf8"));
    assert.equal(cadMod.getCadLocale(), locale);
    assert.equal(cadMod.cadBomCsvExporter.label, dictionary["exporter.cad-bom-csv"]);
    const evaluate = async (input, context) => (await cadMod.cadEvalTool.execute({ ast: documentWith([]), ...input }, context)).ops[0].node.props.title;
    assert.equal(await evaluate({}, { locale: "fr" }), cadMod.tCad("sheet.title_default", {}, "fr"));
    assert.equal(await evaluate({ locale: "ja" }, { locale: "fr" }), cadMod.tCad("sheet.title_default", {}, "ja"));
    assert.equal(await evaluate({}), dictionary["sheet.title_default"]);
  }
});

const asNode = (op) => (op?.type === "append_node" && op.node ? op.node : { ...op, type: "plugin_node" });
const drawingExporters = [cadMod.cadDxfExporter, cadMod.cadDwgExporter];
async function roundTrip(exporter, children) {
  const { content } = await exporter.exportDocument({ document: { children } });
  return (typeof content === "string"
    ? cadMod.invokeCadWasmJson("io.import_dxf", { dxf: content }).drawing
    : cadMod.importDwgViaWasm(content)).entities;
}
async function compileSheet(raw) {
  const p = cadMod.cadSheetCompiler.validateProps(raw);
  assert.equal(p.ok, true, p.error);
  return cadMod.cadSheetCompiler.compileGeometry({ props: p.value });
}
const rectangleDsl = "sketch base plane=XY {\n  rect r1 (0, 0) (20, 10)\n}";

test("C-P1-01: cm raw, nested and descriptor features become mm before evaluation", async (t) => {
  withKernel(t);
  const run = (feature) => cadMod.cadEvalTool.execute({ ast: { ...documentWith([feature]), unit: "cm" } });
  const box = await run(boxFeature);
  assert.equal(box.result.solidMetrics.volumeMm3, 1_600_000);
  const { width, height, depth } = asNode(box.ops[0]).props.features[0];
  assert.deepEqual([width, height, depth], [200, 100, 80]);
  const nested = await run({ op: "linearPattern", step: [12, 0, 0], count: 2,
    target: { op: "translate", offset: [2, 3, 4], target: { op: "cone", rBottom: 3, rTop: 1, height: 5, segments: 16 } } });
  const feature = asNode(nested.ops[0]).props.features[0];
  assert.deepEqual(feature.step, [120, 0, 0]);
  assert.deepEqual(feature.target.offset, [20, 30, 40]);
  assert.deepEqual(feature.target.target, { op: "cone", rBottom: 30, rTop: 10, height: 50, segments: 16 });
  assert.equal(feature.count, 2);
  for (const f of [{ kind: "unknown" }, { op: "rotate", target: { op: "unknown" } }]) {
    const invalid = await run(f);
    assert.equal(invalid.result.stage, "verify");
    assert.equal(invalid.ops, undefined);
  }
});

test("C-P1-02: pure 2D DSL rectangles render distinct mm geometry and round-trip", async (t) => {
  withKernel(t);
  const drawings = [];
  for (const [w, h] of [[20, 10], [70, 30]]) {
    const sourceCode = rectangleDsl.replace("20, 10", w + ", " + h);
    const { ops } = await cadMod.cadEvalTool.execute({ sourceCode });
    const props = asNode(ops[0]).props;
    assert.equal(props.entities?.length, 4);
    const svg = (await compileSheet(props)).island.vectorPayload;
    assert.ok(svg.includes('x2="' + w + '" y2="' + h + '"'));
    drawings.push(svg);
    for (const exporter of drawingExporters) {
      const lines = await roundTrip(exporter, [asNode(ops[0])]);
      assert.equal(lines.length, 4);
      assert.ok(lines.some((l) => l.end[0] === w && l.end[1] === h));
    }
    const inline = await cadMod.cadEvalTool.execute({ sourceCode: sourceCode.replaceAll("\n", " ") });
    assert.deepEqual(asNode(inline.ops[0]).props.entities, props.entities);
  }
  assert.notEqual(...drawings);
});

test("C-P1-03: HLR export uses actual SVG cells, filters, scale and world origin", async (t) => {
  withKernel(t);
  const { ops } = await cadMod.cadEvalTool.execute({ sourceCode: rectangleDsl + "\nextrude block from=base depth=8" });
  for (const exporter of drawingExporters) {
    for (const show of [true, false]) {
      const props = { ...asNode(ops[0]).props, scaleRatio: 2, showCenterlines: show, showHiddenLines: show };
      const entities = await roundTrip(exporter, [{ ...asNode(ops[0]), x: 4, y: 6, props }]);
      const lines = entities.filter((e) => e.layer === "VISIBLE");
      assert.ok(lines.length > 0);
      for (const layer of ["CENTER", "HIDDEN"]) assert.equal(entities.some((e) => e.layer === layer), show);
      const svg = (await compileSheet(props)).island.vectorPayload;
      const visible = [...svg.matchAll(/<g data-layer="VISIBLE"[^>]*>([\s\S]*?)<\/g>/g)]
        .flatMap((m) => extractSvgSegments(m[1]));
      assert.equal(visible.length, lines.length);
      for (const [x, y, u, v] of visible) {
        assert.ok(lines.some((l) =>
          Math.hypot(l.start[0]-4-x, l.start[1]-6-y, l.end[0]-4-u, l.end[1]-6-v) < 0.0011 ||
          Math.hypot(l.start[0]-4-u, l.start[1]-6-v, l.end[0]-4-x, l.end[1]-6-y) < 0.0011
        ));
      }
    }
  }
});
test("C-P1-03: empty drawings are refused in both formats", async (t) => {
  withKernel(t);
  for (const exporter of drawingExporters) await assert.rejects(roundTrip(exporter, []),
    { message: cadMod.tCad("exporter.no_2d_geometry") });
});

test("C-P1-04: canvas-centered 90 degree rotation, flips, nested pivot and mirrored sweep", async (t) => {
  withKernel(t);
  const node = { type: "plugin_node", nodeType: "cad_sketch", x: 20, y: 20, width: 40, height: 40,
    props: { entities: [{ kind: "line", x1: 0, y1: 0, x2: 40, y2: 40 }] } };
  const children = [{ ...node, rotation: 90 }, { ...node, flipX: true }, { ...node, flipY: true },
    { type: "group", x: 5, y: 10, width: 100, height: 100, rotation: 90, children: [{ ...node, flipX: true }] },
    { ...node, flipX: true, props: { entities: [
      { kind: "arc", cx: 10, cy: 20, r: 5, startAngleDeg: 0, endAngleDeg: 90 },
      { kind: "polyline", points: [{ x: 0, y: 0, bulge: 0.5 }, { x: 10, y: 20 }] },
    ] } }];
  for (const exporter of drawingExporters) {
    const entities = await roundTrip(exporter, children);
    assert.deepEqual(entities.filter((e) => e.type === "line").map((l) => [...l.start, ...l.end].map(Math.round)),
      [[20,60,60,20], [60,20,20,60], [20,60,60,20], [25,50,65,90]]);
    const arc = entities.find((e) => e.type === "arc");
    assert.deepEqual(arc.center, [50, 40]);
    assert.ok(Math.abs(arc.startAngle - Math.PI/2) < 1e-6 && Math.abs(arc.endAngle - Math.PI) < 1e-6);
    assert.equal(entities.find((e) => e.type === "lwPolyline").vertices[0].bulge, -0.5);
  }
});

test("C-P1-05: A0 left and portrait A3 back are not substituted", async (t) => {
  withKernel(t);
  for (const [size, orientation, view, width, height] of [
    ["A0","landscape","left",1189,841], ["A3","portrait","back",297,420], ["A3","portrait","bottom",297,420],
  ]) {
    const sourceCode = rectangleDsl + "\nextrude part from=base depth=8\nsheet s size=" + size + " orientation=" + orientation + " views=[" + view + "]";
    const { ops, result } = await cadMod.cadEvalTool.execute({ sourceCode });
    assert.equal(result.ok, true);
    assert.deepEqual(asNode(ops[0]).props.views, [view]);
    const compiled = await compileSheet(asNode(ops[0]).props);
    assert.deepEqual(compiled.computedBounds, { width, height });
    assert.ok(compiled.island.vectorPayload.includes('data-view="' + view.toUpperCase() + '"'));
    assert.ok(compiled.island.vectorPayload.includes('viewBox="0 0 ' + width + '.00 ' + height + '.00"') ||
      compiled.island.vectorPayload.includes('viewBox="0 0 ' + width + ' ' + height + '"'));
  }
});
test("C-P1-05: unsupported size, orientation and view reject at all boundaries", async (t) => {
  withKernel(t);
  const solid = cadMod.buildSolidViaWasm({ features: boxFeature });
  for (const [args, props] of [["orientation=diagonal", { orientation: "diagonal" }],
    ["size=B9", { sheetSize: "B9" }], ["views=[bogus]", { views: ["bogus"] }]]) {
    assert.equal((await cadMod.cadEvalTool.execute({ sourceCode: "sheet s " + args })).result.ok, false);
    assert.equal(cadMod.cadSheetCompiler.validateProps(props).ok, false);
    assert.equal((await cadMod.cadProjectViewsTool.execute({ solid, ...props })).result.ok, false);
  }
});

function stlWidth(content) {
  const stl = Buffer.from(content), xs = [];
  for (let i = 84; i < stl.length; i += 50) {
    for (let k = 12; k <= 36; k += 12) xs.push(stl.readFloatLE(i + k));
  }
  return Math.max(...xs) - Math.min(...xs);
}
test("C-P1-06: BOM, foldToJsx and STL all replay width over stale cached metrics", async (t) => {
  withKernel(t);
  const { ops } = await cadMod.cadBuildSolidTool.execute({ features: [{ ...boxFeature }] });
  const node = asNode(ops[0]);
  node.props.metrics = { ...node.props.mesh };
  node.props.features[0].width = 40;
  const document = { children: [node] };
  assert.equal(stlWidth((await cadMod.cadStlExporter.exportDocument({ document })).content), 40);
  assert.match((await cadMod.cadBomCsvExporter.exportDocument({ document })).content, /40\.0×8\.0×10\.0,3200\.00/);
  assert.equal(cadMod.foldCadNodeToJsx(node).summaryProps.volumeMm3, 3200);
});

async function modelXml(bytes) {
  const { inflateRawSync } = await import("node:zlib");
  const zip = Buffer.from(bytes);
  let pos = zip.readUInt32LE(zip.lastIndexOf(Buffer.from("PK\x05\x06")) + 16);
  while (zip.readUInt32LE(pos) === 0x02014b50) {
    const nameLen = zip.readUInt16LE(pos + 28);
    if (zip.toString("utf8", pos + 46, pos + 46 + nameLen).endsWith(".model")) {
      const local = zip.readUInt32LE(pos + 42);
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const payload = zip.subarray(start, start + zip.readUInt32LE(pos + 20));
      return (zip.readUInt16LE(pos + 10) === 8 ? inflateRawSync(payload) : payload).toString();
    }
    pos += 46 + nameLen + zip.readUInt16LE(pos + 30) + zip.readUInt16LE(pos + 32);
  }
  assert.fail("Missing model XML");
}
test("C-P1-07: both solid orders keep 372 STL/3MF triangles and refuse compound STEP", async (t) => {
  withKernel(t);
  const nodes = [boxFeature, { kind: "sphere", radius: 4, center: [50, 0, 0], segments: 20 }]
    .map((f) => ({ type: "plugin_node", nodeType: "cad_solid_view", props: { features: [f] } }));
  for (const children of [nodes, nodes.toReversed()]) {
    const document = { children };
    const stl = (await cadMod.cadStlExporter.exportDocument({ document })).content;
    assert.equal(Buffer.from(stl).readUInt32LE(80), 372);
    assert.equal(stlWidth(stl), 64);
    const xml = await modelXml((await cadMod.cad3mfExporter.exportDocument({ document })).content);
    assert.equal([...xml.matchAll(/<triangle\b/g)].length, 372);
    await assert.rejects(cadMod.cadStepExporter.exportDocument({ document }),
      { message: cadMod.tCad("exporter.multiple_solids_unsupported") });
  }
});

test("C-P1-08: pattern counts fail closed instead of being clamped", async (t) => {
  withKernel(t);
  for (const circular of [false, true]) {
    const op = circular ? "circularPattern" : "linearPattern";
    const params = circular ? { axis: [0, 0, 1] } : { step: [30, 0, 0] };
    const target = { ...boxFeature, center: [40, 0, 0], op: "box" };
    for (const count of [65, 0]) {
      const response = await cadMod.cadBuildSolidTool.execute({ features: [{ op, target, ...params, count }] });
      assert.equal(response.result.ok, false);
      assert.match(response.result.error, count ? /exceeds maximum \(64\)/ : /at least 1/);
      assert.equal(response.ops, undefined);
    }
    for (const kind of [op, op.replace("Pattern", "_pattern")]) {
      const built = await cadMod.cadBuildSolidTool.execute({ features: [{ kind, target, ...params, count: 3 }] });
      assert.equal(built.result.ok, true, built.result.error);
      assert.ok(Math.abs(built.result.solid.volumeMm3 - 4800) < 1e-6);
      assert.equal(built.result.solid.bbox.max[0], circular ? 50 : 110);
    }
  }
  for (const bad of [{ op: "linearPattern", step: [Infinity, 0, 0] }, { op: "circularPattern", axis: [0,0,1e-18] },
    { op: "circularPattern", axis: [0,0,1], totalAngleDeg: NaN }]) {
    const res = await cadMod.cadBuildSolidTool.execute({ features: [{ ...bad, target: { ...boxFeature, op: "box" }, count: 3 }] });
    assert.equal(res.result.ok, false);
    assert.equal(res.ops, undefined);
  }
});

function orbitExtent(svg) {
  const vertices = [...svg.matchAll(/<polygon points="([^"]+)"/g)]
    .flatMap((m) => m[1].split(" ").map((p) => p.split(",").map(Number)));
  assert.ok(vertices.length);
  const xs = vertices.map(([x]) => x), ys = vertices.map(([, y]) => y);
  return [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
}
test("C-P2-01: first five-pixel Alt drag frames an off-origin box and pan remains relative", (t) => {
  withKernel(t);
  const mesh = cadMod.buildSolidViaWasm({ features: { ...boxFeature, center: [100,0,0] } });
  const viewport = cadMod.cadViewport3d;
  viewport.attach({ ...viewportRequest, source: { nodeType: "cad_solid_view", props: { mesh } } });
  t.after(() => viewport.detach(viewportRequest));
  const camera = (x) => ({ mode: "3d", cx: 0, cy: 0, zoom: 1,
    orbit: { yawDeg: 35 + 5 * 0.5, pitchDeg: 30, target: [x,0,0], projection: "perspective", distance: 5 } });
  const frame = (camera) => orbitExtent(viewport.present({ ...viewportRequest, camera }).svgPayload);
  for (const c of [viewportRequest.camera, camera(0), camera(1), camera(0)]) {
    const [x, u, y, v] = frame(c);
    assert.ok(x >= 0 && u <= 320 && y >= 0 && v <= 240 && x < 160 && u > 160 && y < 120 && v > 120);
  }
  assert.ok(frame(camera(1))[0] < frame(camera(0))[0]);
  assert.deepEqual(cadMod.resolveOrbitCamera(camera(0), mesh).target, mesh.centroid);
});

test("C-P2-03: Z-up box presets match orthographic HLR extents and poles", async (t) => {
  withKernel(t);
  const mesh = cadMod.buildSolidViaWasm({ features: { ...boxFeature, width: 40 } });
  for (const [viewMode, ratio] of Object.entries({ front: 4, top: 5, right: 0.8, left: 0.8, back: 4, bottom: 5 })) {
    const compiler = cadMod.cadSolidViewCompiler;
    const { value: props } = compiler.validateProps({ mesh, viewMode, projection: "orthographic" });
    const { island } = await compiler.compileGeometry({ props, bounds: viewportRequest.bounds });
    const [x, u, y, v] = orbitExtent(island.vectorPayload);
    assert.ok(Math.abs((u-x)/(v-y) - ratio) < 0.02, viewMode);
  }
  for (const pitchDeg of [90,-90]) assert.equal(cadMod.resolveOrbitCamera({ mode: "3d", orbit: { pitchDeg } }, mesh).pitchDeg, pitchDeg);
});

test("C-P2-04: either cone apex is valid, two zero radii and negative radii are not", async (t) => {
  withKernel(t);
  for (const descriptor of [{ op: "cone" }, { kind: "cone" }]) {
    for (const [rBottom, rTop] of [[10,0],[0,10],[0,0],[-1,5]]) {
      const { result, ops } = await cadMod.cadBuildSolidTool.execute({ features: [{ ...descriptor, rBottom, rTop, height: 20, segments: 128 }] });
      if (rBottom + rTop === 10) {
        assert.equal(result.ok, true, result.error);
        assert.equal(result.solid.isWatertight, true);
        assert.ok(Math.abs(result.solid.volumeMm3 / (Math.PI * 100 * 20 / 3) - 1) < 0.0005);
      } else {
        assert.equal(result.ok, false);
        assert.equal(ops, undefined);
      }
    }
  }
});

test("C-P1-02: solved lines, rounded corners, sampled curves, inserts, hatch holes and text", async (t) => {
  withKernel(t);
  const p = (x,y) => ({x,y});
  const ast = {
    ...documentWith([]), variables: { w: { value: 12 } },
    sketches: [{ id: "a", plane: "XY", entities: [{ id:"l", kind:"line", start:p(0,0), end:p("$w",2) }],
      constraints: [{ kind:"horizontal", id:"h", refs:["l"] }] },
      { id:"b", plane:"XY", constraints:[], entities:[
        { kind:"point", id:"pt", p:p(1,1) },
        { kind:"rect", id:"r", origin:p(2,2), width:"$w", height:6, cornerRadius:1 },
        { kind:"ellipse", id:"e", center:p(2,2), rx:4, ry:2, rotationDeg:30 },
        { kind:"spline", id:"s", degree:2, controlPoints:[p(0,0),p(1,3),p(2,0)] },
        { kind:"polyline", id:"poly", vertices:[{x:1,y:1,bulge:0.5},p(5,1),p(5,3)], closed:true },
        { kind:"text", id:"note", position:p(4,5), content:"A&B", heightMm:4, rotationDeg:15 },
      ] }],
    blocks: [{ id:"B", name:"B", basePoint:p(1,2), entities:[{id:"c", kind:"circle", center:p(2,2), radius:3}] }],
    blockInserts: [{id:"i",blockId:"B",position:p(10,20),rotationDeg:90,scaleX:2,scaleY:2}],
    hatches: [{id:"fill",pattern:"SOLID",boundaryLoops:[[p(0,0),p(10,0),p(10,10),p(0,10)],[p(1,1),p(2,1),p(2,2)]]}],
    dimensions: [{id:"d",kind:"linear",anchorPoints:[p(0,0),p("$w",0)],textPos:p(6,5),textOverride:"width"}],
  };
  const { result, ops } = await cadMod.cadEvalTool.execute({ ast });
  assert.equal(result.ok, true, JSON.stringify(result));
  const props = asNode(ops[0]).props, es = props.entities;
  const get = (id) => es.find((e) => e.id === id);
  assert.ok(Math.abs(get("l").y2-get("l").y1)<1e-5);
  assert.equal(es.filter((e) => e.kind==="arc").length, 4);
  assert.equal(get("pt").x1, 1);
  assert.equal(get("e").closed, true);
  assert.ok(get("s").points.some((v) => v.y>1 && v.y<2));
  assert.equal(get("poly").points[0].bulge, 0.5);
  assert.equal(get("poly").closed, true);
  const circle = es.find((e) => e.kind==="circle");
  assert.deepEqual([circle.cx, circle.cy, circle.r], [10,22,6]);
  const svg = (await compileSheet(props)).island.vectorPayload;
  assert.match(svg, /A&amp;B/);
  assert.match(svg, /fill-rule="evenodd"/);
  assert.match(svg, />width</);
  const drawing = cadMod.entitiesToRustDrawing(es);
  assert.equal(drawing.entities.find((e) => e.type==="hatch").loops.length, 2);
  assert.deepEqual(drawing.entities.find((e) => e.type==="dimension").textAt, [6,5]);
  for (const exporter of drawingExporters) {
    const exported = await roundTrip(exporter, [asNode(ops[0])]);
    assert.ok(exported.some((e) => e.type === "circle" && e.radius === 6));
  }
});

test("C-P2-03: analytical edges and tessellation use the identical camera basis", (t) => {
  withKernel(t);
  const mesh = cadMod.buildSolidViaWasm({ features: { ...boxFeature, width: 40 } });
  const points = [[-20,-4,5], [20,-4,5]];
  for (const [yawDeg, pitchDeg] of [[0,0],[45,35.26438968],[0,-90]]) {
    const svg = cadMod.renderMeshOrbitToSvg({
      mesh: { ...mesh, analyticalEdges:[{id:"top-edge", points}] }, width:320, height:240,
      camera:{ yawDeg, pitchDeg, target:mesh.centroid, projection:"orthographic", distance:5, fovDeg:45 },
    });
    const vertices = new Set([...svg.matchAll(/<polygon points="([^"]+)"/g)].flatMap((m) => m[1].split(" ")));
    const edge = svg.match(/<polyline points="([^"]+)"/)[1].split(" ");
    assert.equal(edge.length, 2);
    for (const end of edge) assert.ok(vertices.has(end), end);
  }
});

const partDsl = rectangleDsl + "\nextrude e from=base depth=5\n";
const sixViews = ["front","top","left","right","bottom","back"];
const point = (x,y) => ({x,y});
async function checkedDrawing(exporter, op) {
  const { content } = await exporter.exportDocument({ document:{ children:[asNode(op)] } });
  const drawing = typeof content === "string"
    ? cadMod.invokeCadWasmJson("io.import_dxf", { dxf:content }).drawing : cadMod.importDwgViaWasm(content);
  assert.deepEqual(drawing.diagnostics.filter(d => d.code === "dxf_defect"), []);
  assert.ok(!drawing.entities.some(e => e.type === "unknown"));
  return drawing;
}

test("D-P1-01: infer cm count transitively without scaling, reject mixed dimensions", async t => {
  withKernel(t);
  const pattern = { kind:"linearPattern", count:"$n", step:[2,0,0], target:{kind:"box",width:1,height:1,depth:1} };
  for (const variables of [{n:{value:3}}, {n:{value:"$k + 1"},k:{value:2}}]) {
    const ast = {...documentWith([pattern]), unit:"cm", variables};
    const {result,ops} = await cadMod.cadEvalTool.execute({ast});
    assert.equal(result.ok,true,result.error);
    assert.equal(asNode(ops[0]).props.variables.n,3);
    assert.equal(result.solidMetrics.volumeMm3,3000);
    assert.equal(asNode(ops[0]).props.solid.bbox.max[0],45);
  }
  const mixed = {...pattern, count:"$s", target:{...pattern.target, width:"$s"}};
  const {result,ops} = await cadMod.cadEvalTool.execute({ast:{...documentWith([mixed]),unit:"cm",variables:{s:{value:3}}}});
  assert.equal(result.verification.passed,false);
  assert.match(result.verification.issues[0].message,/AMBIGUOUS_VARIABLE_DIMENSION/);
  assert.equal(ops,undefined);
});

test("D-P1-02: six HLR projections do not export the extrusion sketch", async t => {
  withKernel(t);
  const {ops} = await cadMod.cadEvalTool.execute({sourceCode:partDsl+"sheet s size=A0 orientation=portrait scale=1:2 views=["+sixViews+"]"});
  // Each orthographic view of a rectangular box emits 4 visible + 4 hidden + 2 centerlines = 10
  // (previously 18 due to spurious coplanar edge-on wall diagonals).
  for (const exporter of drawingExporters) {
    const {entities} = await checkedDrawing(exporter,ops[0]);
    assert.equal(entities.length,60);
    assert.deepEqual(["VISIBLE","HIDDEN","CENTER"].map(l=>entities.filter(e=>e.layer===l && e.type==="line").length),[24,24,12]);
  }
  const svg = (await compileSheet(asNode(ops[0]).props)).island.vectorPayload;
  assert.doesNotMatch(svg,/data-layer="0"/);
  for (const [layer,count] of Object.entries({VISIBLE:24,HIDDEN:24,CENTER:12})) {
    const groups = [...svg.matchAll(new RegExp('<g data-layer="'+layer+'"[^>]*>(.*?)</g>',"gs"))];
    assert.equal(groups.flatMap(m=>extractSvgSegments(m[1])).length,count);
  }
});

test("D-P1-02: construction drafting survives alongside a solid", async t => {
  withKernel(t);
  const ast = {...documentWith([boxFeature]), sketches:[{id:"draft",plane:"XY",constraints:[],entities:[
    {id:"c",kind:"line",start:point(1,2),end:point(4,5),construction:true,layer:"0"}]}]};
  const {ops} = await cadMod.cadEvalTool.execute({ast});
  assert.equal(asNode(ops[0]).props.entities[0].construction,true);
  assert.match((await compileSheet(asNode(ops[0]).props)).island.vectorPayload,/data-layer="CONSTRUCTION"[^]*?stroke-dasharray/);
  for (const exporter of drawingExporters) {
    const drawing = await checkedDrawing(exporter,ops[0]);
    assert.ok(drawing.layers.some(l=>l.name==="CONSTRUCTION"));
    assert.equal(drawing.entities.filter(e=>e.layer==="CONSTRUCTION").length,1);
  }
});

const dimensions = ["linear","aligned","ordinate","radius","diameter","angular","angular"].map((kind,i)=>({
  id:"dim"+i,kind,textPos:point(35+i*35,40),
  anchorPoints:i===5 ? [point(10,0),point(0,0),point(0,10)] :
    i===6 ? [point(0,0),point(10,0),point(3,3),point(8,8)] : [point(1,2),point(11,2)],
}));
test("D-P1-03: true 3/4-anchor angles, radial labels and zero rays", async t => {
  withKernel(t);
  const run = dimensions=>cadMod.cadEvalTool.execute({ast:{...documentWith([]),dimensions}});
  const {ops}=await run(dimensions);
  assert.deepEqual(asNode(ops[0]).props.entities.slice(-2).map(e=>Math.round(e.measurement)),[90,45]);
  const svg=(await compileSheet(asNode(ops[0]).props)).island.vectorPayload;
  for(const label of ["90°","45°","R10","Ø10"]) assert.ok(svg.includes(">"+label+"<"),label);
  assert.equal((await run([{...dimensions[5],anchorPoints:[point(1,1),point(1,1),point(2,2)]}])).result.ok,false);
});
test("D-P1-03: all dimension subtypes survive DXF and DWG with their definition points", async t => {
  withKernel(t);
  const {ops}=await cadMod.cadEvalTool.execute({ast:{...documentWith([]),dimensions}});
  for(const exporter of drawingExporters) {
    const {entities}=await checkedDrawing(exporter,ops[0]);
    assert.deepEqual(entities.map(e=>e.dimKind),["linear","aligned","ordinate","radius","diameter","angular3point","angular"]);
    assert.deepEqual(entities.slice(3).map(e=>e.p15),[[11,2],[11,2],[0,0],[3,3]]);
    assert.deepEqual(entities[6].p16,[245,40]);
    assert.deepEqual(entities.slice(5).map(e=>Math.round(e.measurement)),[90,45]);
  }
});
test("D-P1-03: sheet dimensions and feature control frames in both 2D and HLR", async t => {
  withKernel(t);
  for(const features of [[],[boxFeature]]) {
    const ast={...documentWith(features),dimensions:[dimensions[5]],gdtFrames:[{id:"g",characteristic:"position",
      position:point(100,80),heightMm:8,toleranceValueMm:0.05,diameterZone:true,datums:["A","B"],
      leaderPoints:[point(60,60),point(70,70)]}]};
    const {ops}=await cadMod.cadEvalTool.execute({ast});
    const svg=(await compileSheet(asNode(ops[0]).props)).island.vectorPayload;
    for(const label of ["90°","Ø0.05","A","B"]) assert.ok(svg.includes(">"+label+"<"),label);
    for(const exporter of drawingExporters) {
      const {entities}=await checkedDrawing(exporter,ops[0]);
      assert.ok(entities.some(e=>e.type==="dimension"));
      assert.equal(entities.filter(e=>e.layer==="GDT" && e.type==="text").length,4);
      assert.ok(entities.filter(e=>e.layer==="GDT" && e.type==="line").length>=8);
    }
  }
});

test("D-P1-04: insert all sheets; view origin, scale, visibility and overflow are shared", async t=>{
  withKernel(t);
  const s={id:"a",name:"A",size:"A3",scale:"1:1",views:[{id:"v",kind:"front",scale:"1:2",originMm:point(75,60),
    showHiddenLines:false,showCenterLines:false},{id:"w",kind:"top",originMm:point(200,90)}]};
  const ast={...documentWith([boxFeature]),sheets:[s,{...s,id:"b",size:"A4",views:[{id:"u",kind:"right",originMm:point(1,1)}]}]};
  const {result,ops}=await cadMod.cadEvalTool.execute({ast});
  assert.deepEqual(ops.map(o=>asNode(o).x),[0,460]);
  assert.deepEqual(result.nodeIds,ops.map(o=>asNode(o).id));
  assert.equal(result.nodeId,asNode(ops[0]).id);
  assert.notEqual(asNode(ops[0]).id,asNode(ops[1]).id);
  assert.ok(asNode(ops[1]).props.diagnostics.some(d=>d.code==="VIEW_EXCEEDS_CELL"));
  const svg=(await compileSheet(asNode(ops[0]).props)).island.vectorPayload;
  assert.equal(visibleWidth(svg),10);
  const overrides = await cadMod.cadProjectViewsTool.execute({solid:asNode(ops[0]).props.solid,
    showHiddenLines:false,showCenterlines:false,viewSpecs:[{kind:"front",showHiddenLines:true,showCenterLines:true}]});
  assert.match(overrides.result.svg,/data-layer="HIDDEN"/);
  assert.match(overrides.result.svg,/data-layer="CENTER"/);
  assert.equal(svg.match(/data-layer="HIDDEN"/g).length,1);
  assert.equal(svg.match(/data-layer="CENTER"/g).length,1);
  for(const exporter of drawingExporters) {
    const {entities}=await checkedDrawing(exporter,ops[0]);
    const front=entities.filter(e=>e.start[0]<120);
    assert.ok(front.every(e=>e.layer==="VISIBLE"));
    const xs=front.flatMap(e=>[e.start[0],e.end[0]]),ys=front.flatMap(e=>[e.start[1],e.end[1]]);
    assert.deepEqual([Math.min(...xs),Math.max(...xs),Math.min(...ys),Math.max(...ys)],[70,80,57.5,62.5]);
  }
});

test("D-P1-05: reject coincident solids and union overlapping instances",t=>{
  withKernel(t);
  const build = feature=>cadMod.buildSolidViaWasm({features:{target:boxFeature,count:3,...feature}});
  const linear={op:"linearPattern",step:[1,0,0]};
  const solid=build(linear);
  assert.equal(solid.isWatertight,true);
  assert.ok(Math.abs(solid.volumeMm3-1760)<1e-7);
  assert.equal(solid.bbox.max[0]-solid.bbox.min[0],22);
  assert.throws(()=>build({...linear,step:[0,0,0]}),/non-zero/);
  const circular=build({op:"circularPattern",axis:[0,0,1],target:{...boxFeature,center:[4,0,0]},count:2,totalAngleDeg:360});
  assert.equal(circular.isWatertight,true);
  assert.ok(Math.abs(circular.volumeMm3-2240)<1e-7);
  for(const totalAngleDeg of [0,361,-361,360])
    assert.throws(()=>build({op:"circularPattern",axis:[0,0,1],count:4,totalAngleDeg}),/angle|coincident/);
});

test("D-P1-06: explicitly empty stored meshes cannot project or export",async t=>{
  withKernel(t);
  const empty={...cadMod.buildSolidViaWasm({features:boxFeature}),vertices:[],indices:[]};
  const rust={positions:[],indices:[],normals:[]};
  assert.equal(cadMod.resolveNodeMesh({}),undefined);
  assert.throws(()=>cadMod.cadMeshToRustMesh(empty),/at least one triangle/);
  for(const props of [{solid:empty},{mesh:empty,features:[boxFeature]}]) {
    assert.throws(()=>cadMod.resolveNodeMesh(props),/at least one triangle/);
    for(const exporter of [...drawingExporters,cadMod.cadStlExporter]) {
      await assert.rejects(exporter.exportDocument({document:{children:[{type:"plugin_node",nodeType:"cad_sheet",props}]}}),/at least one triangle/);
    }
  }
  assert.throws(()=>cadMod.invokeCadWasmJson("hlr.project",{mesh:rust,view:"front"}),/at least one triangle/);
  for(const ascii of [true,false]) assert.throws(()=>cadMod.exportStlViaWasm({mesh:rust},ascii),/at least one triangle/);
});

test("D-P2-01: DSL uses actual HLR grid cells, not synthetic model bounds",async t=>{
  withKernel(t);
  for(const orientation of ["portrait","landscape"]) for(const size of ["A3","A4"]) {
    const views=size==="A3"?sixViews:sixViews.slice(0,2);
    const sourceCode=partDsl+"sheet s size="+size+" orientation="+orientation+" scale=1:2 views=["+views+"]";
    const {result,ops}=await cadMod.cadEvalTool.execute({sourceCode});
    assert.equal(result.ok,true,size+" "+orientation);
    for(const v of result.verification.healedDocument.sheets[0].views) {
      assert.equal(v.originMm,undefined);
      assert.equal(v.bboxMm,undefined);
    }
    const projected=await cadMod.cadProjectViewsTool.execute({solid:asNode(ops[0]).props.solid,views,size,orientation,scaleRatio:2});
    const prims=svg=>svg.match(/<(?:line|path) [^>]+>/g);
    assert.deepEqual(prims((await compileSheet(asNode(ops[0]).props)).island.vectorPayload),prims(projected.result.svg));
  }
});

test("D-P2-02: DSL patterns and mirrors replace consumed extrusions",async t=>{
  withKernel(t);
  for(const [command,volume] of [["pattern_linear p target=e spacing=30 count=3",3000],
    ["pattern_circular p target=e angle=360 count=4",4000],["mirror m target=e plane=YZ",1000]]) {
    const {result,ops}=await cadMod.cadEvalTool.execute({sourceCode:partDsl.replace("(0, 0)","(30, 0)")+command});
    assert.equal(result.ok,true,result.error);
    const {features} = asNode(ops[0]).props;
    assert.deepEqual(features.map(f=>f.id),["e",command.split(" ")[1]]);
    assert.equal(features[1].targetFeatureId,"e");
    assert.equal(features[1].target,undefined);
    const root = cadMod.normalizeSolidFeature(features);
    assert.equal(root.op,command.startsWith("mirror") ? "mirror" : command.startsWith("pattern_linear") ? "linearPattern" : "circularPattern");
    assert.equal(root.target.op,"extrude");
    assert.ok(Math.abs(result.solidMetrics.volumeMm3-volume)<1e-6);
    if(command.startsWith("mirror")) assert.equal(asNode(ops[0]).props.solid.bbox.max[0],-30);
  }
});

test("D-P2-03: first pan and reattach use centroid-relative Y-up host offsets",t=>{
  withKernel(t);
  const viewport=cadMod.cadViewport3d;
  const mesh=cadMod.buildSolidViaWasm({features:{...boxFeature,center:[100,0,0]}});
  const attach=camera=>viewport.attach({...viewportRequest,camera,source:{nodeType:"cad_solid_view",props:{mesh}}});
  t.after(()=>viewport.detach(viewportRequest));
  const camera=target=>({mode:"3d",orbit:{yawDeg:0,pitchDeg:0,distance:5,target,projection:"orthographic"}});
  const frame=target=>orbitExtent(viewport.present({...viewportRequest,camera:camera(target)}).svgPayload);
  attach(viewportRequest.camera);
  const direct=frame([1,0,0]);
  assert.ok(direct[0]>0 && direct[0]<160 && direct[1]>160 && direct[1]<320);
  const initial=frame([0,0,0]);
  assert.deepEqual(frame([1,0,0]),direct);
  assert.ok(frame([0,1,0])[2]>initial[2]+1);
  attach(camera([1,0,0]));
  assert.deepEqual(frame([1,0,0]),direct);
});

test("D-P2-04: live presets match static orthographic views; section clips in 3D",async t=>{
  withKernel(t);
  const mesh=cadMod.buildSolidViaWasm({features:{...boxFeature,width:40}});
  const viewport=cadMod.cadViewport3d, compiler=cadMod.cadSolidViewCompiler;
  t.after(()=>viewport.detach(viewportRequest));
  async function frame(viewMode,overrides={}) {
    const {value:props}=compiler.validateProps({mesh,viewMode,projection:"orthographic",...overrides});
    viewport.attach({...viewportRequest,source:{nodeType:"cad_solid_view",props}});
    const svg=viewport.present(viewportRequest).svgPayload;
    const {island}=await compiler.compileGeometry({props,bounds:viewportRequest.bounds});
    assert.deepEqual(orbitExtent(svg),orbitExtent(island.vectorPayload));
    return svg;
  }
  for(const [mode,ratio] of Object.entries({front:4,top:5,right:0.8})) {
    const [x,u,y,v]=orbitExtent(await frame(mode));
    assert.ok(Math.abs((u-x)/(v-y)-ratio)<0.02);
  }
  const section=await frame("section");
  assert.notDeepEqual(orbitExtent(section),orbitExtent(await frame("iso",{yawDeg:25,pitchDeg:20})));
  assert.match(section,/data-layer="CUT"/);
  const half=orbitExtent(await frame("section",{yawDeg:0,pitchDeg:0,sectionPlane:{point:[0,0,0],normal:[1,0,0]}}));
  assert.equal(half[1],160);
});

test("D-P2-06: text reflection flags survive both formats and SVG",async t=>{
  withKernel(t);
  const text={kind:"text",id:"t",x1:15,y1:20,text:"AB",heightMm:4};
  const node={type:"plugin_node",nodeType:"cad_sketch",width:40,height:40,props:{entities:[text]}};
  for(const exporter of drawingExporters) {
    const entities=await roundTrip(exporter,[{...node,flipX:true},{...node,flipY:true}]);
    assert.deepEqual(entities.map(e=>[e.text,e.flags]),[["AB",2],["AB",4]]);
  }
  for(const [flags,scale] of [[2,"scale(-1 1)"],[4,"scale(1 -1)"]])
    assert.ok(cadMod.renderEntityPrimitives({entities:[{...text,flags}]}).includes(scale));
});

test("D-P1-01: variable heights and scales are dimensioned before sheet rendering", async t=>{
  withKernel(t);
  const ast={...documentWith([boxFeature]),unit:"cm",variables:{h:{value:0.5},s:{value:0.5}},
    sheets:[{id:"s",size:"A3",scale:"$s",views:[{kind:"front",id:"front",scale:"$s"}]}],
    dimensions:[{...dimensions[5],textHeightMm:"$h"}],
    gdtFrames:[{id:"g",characteristic:"flatness",heightMm:"$h",datums:[],position:point(8,8),toleranceValueMm:0.01}]};
  const {result,ops}=await cadMod.cadEvalTool.execute({ast});
  assert.equal(result.ok,true);
  assert.equal(asNode(ops[0]).props.viewSpecs[0].scaleRatio,2);
  assert.equal(asNode(ops[0]).props.entities[0].heightMm,5);
  assert.equal(asNode(ops[0]).props.entities.find(e=>e.layer==="GDT" && e.kind==="text").heightMm,2.75);
});

test("D-P1-06: invalid stored mesh props cannot turn into compiler placeholders", t=>{
  withKernel(t);
  for(const [compiler,key] of [[cadMod.cadSheetCompiler,"solid"],[cadMod.cadSolidViewCompiler,"mesh"]]){
    assert.equal(compiler.validateProps({}).ok,true);
    for(const bad of [null,false,{}, {vertices:[],indices:[]}]){
      assert.equal(compiler.validateProps({[key]:bad}).ok,false);
    }
  }
});

test("R5 B1: length times scalar is scaled once", async t => {
  withKernel(t);
  const ast = {...documentWith([{kind:"box",width:"$w * $s",depth:1,height:1}]),unit:"cm",
    variables:{w:{value:2,unit:"cm"},s:{value:3}}};
  const {result,ops} = await cadMod.cadEvalTool.execute({ast});
  assert.equal(result.ok,true,result.error);
  assert.deepEqual(asNode(ops[0]).props.variables,{w:20,s:3});
  assert.equal(result.solidMetrics.volumeMm3,6000);
});

const patternWith = (count,width) => ({kind:"linearPattern",count,step:[5,0,0],target:{kind:"box",width,height:1,depth:1}});
test("R5 B1: explicit length cannot also count instances", async t => {
  withKernel(t);
  const ast = {...documentWith([patternWith("$s","$s")]),unit:"cm",variables:{s:{value:3,unit:"cm"}}};
  const {result,ops} = await cadMod.cadEvalTool.execute({ast});
  assert.equal(result.ok,false);
  assert.match(result.verification.issues[0].message,/AMBIGUOUS_VARIABLE_DIMENSION: \$s/);
  assert.equal(ops,undefined);
});

test("R5 B1: length divided by count stays a length", async t => {
  withKernel(t);
  for (const n of [{value:3,unit:"count"},{value:3}]) {
    const ast = {...documentWith([patternWith("$n","$w / $n")]),unit:"cm",variables:{w:{value:6,unit:"cm"},n}};
    const {result,ops} = await cadMod.cadEvalTool.execute({ast});
    assert.equal(result.ok,true,result.error);
    assert.equal(asNode(ops[0]).props.variables.n,3);
    assert.equal(asNode(ops[0]).props.solid.bbox.min[0],-10);
    assert.equal(result.solidMetrics.volumeMm3,6000);
  }
});

function extrudeSketch(entities,constraints=[]) {
  return cadMod.cadEvalTool.execute({ast:{...documentWith([{kind:"extrude",sketchId:"sk",depth:5}]),
    sketches:[{id:"sk",plane:"XY",entities,constraints}]}});
}
const profileRect = [{kind:"rect",id:"r",origin:point(0,0),width:20,height:8},
  {kind:"line",id:"c",start:point(0,0),end:point(10,10),construction:true}];
const distances = [15,40].map(value=>({id:"d"+value,kind:"distance",refs:["r.p0","r.p1"],value}));

test("R5 B2: conflicting constraints on consumed rect refuse insertion", async t => {
  withKernel(t);
  const {result,ops}=await extrudeSketch(profileRect,distances);
  assert.equal(result.ok,false);
  assert.match(result.error,/Over-constrained/);
  assert.equal(ops,undefined);
});
test("R5 B2: solved rect drives volume; same-sketch construction survives both formats", async t => {
  withKernel(t);
  for(const constraints of [[],distances.slice(0,1)]) {
    const {result,ops}=await extrudeSketch(profileRect,constraints);
    assert.equal(result.ok,true,result.error);
    assert.ok(Math.abs(result.solidMetrics.volumeMm3-(constraints.length ? 600 : 800))<1e-4);
    for(const exporter of drawingExporters) {
      const drawing=await checkedDrawing(exporter,ops[0]);
      assert.equal(drawing.entities.filter(e=>e.layer==="CONSTRUCTION").length,1);
    }
  }
});
test("R5 B2: circle, closed polyline and unordered line loop extrude solved geometry",async t=>{
  withKernel(t);
  const circle=await extrudeSketch([{id:"c",kind:"circle",center:point(1,2),radius:2}],
    [{id:"radius",kind:"radius",refs:["c"],value:4}]);
  assert.equal(circle.result.ok,true,circle.result.error);
  assert.ok(Math.abs(asNode(circle.ops[0]).props.solid.bbox.max[0]-5)<1e-5);
  const vertices=[point(0,0),point(10,0),point(10,5),point(0,5)];
  for(const entities of [[{kind:"polyline",id:"p",vertices,closed:true}],
    [0,2,1,3].map(i=>({kind:"line",id:"l"+i,start:vertices[i],end:vertices[(i+1)%4]}))]) {
    const {result}=await extrudeSketch(entities);
    assert.equal(result.ok,true,result.error);
    assert.equal(result.solidMetrics.volumeMm3,250);
  }
});

test("R5 B3: multiple sheets, legacy sheets and shared part IDs export just one part",async t=>{
  withKernel(t);
  const ast={...documentWith([boxFeature]),sheets:["front","top"].map(kind=>({
    id:kind,name:kind,size:"A3",views:[{id:"v",kind}]}))};
  const {ops}=await cadMod.cadEvalTool.execute({ast});
  assert.equal(ops.length,2);
  for (const variant of ["normal","legacy","shared"]) {
    const children=ops.map(asNode).map(n=>({...n,nodeType:variant==="shared"?"cad_solid_view":n.nodeType,
      props:{...n.props,...(variant==="legacy" && {partId:undefined})}}));
    const document={children};
    assert.equal(Buffer.from((await cadMod.cadStlExporter.exportDocument({document})).content).readUInt32LE(80),12);
    const xml=await modelXml((await cadMod.cad3mfExporter.exportDocument({document})).content);
    assert.equal([...xml.matchAll(/<triangle\b/g)].length,12);
    await assert.rejects(cadMod.cadStepExporter.exportDocument({document}),{message:cadMod.tCad("tier2.step_export_unavailable")});
    const rows=(await cadMod.cadBomCsvExporter.exportDocument({document})).content.trim().split("\n");
    assert.equal(rows.length,2);
    assert.equal(rows[1].split(",")[5],"1");
    assert.match(rows[1],/1600\.00/);
  }
  assert.match(asNode(ops[0]).props.partId, new RegExp("^" + asNode(ops[0]).id + "#[0-9]+$"));
  assert.equal(asNode(ops[1]).props.partId, asNode(ops[0]).props.partId);
});

test("R5 B4: projected and ordinate measurements and flags survive DXF/DWG",async t=>{
  withKernel(t);
  const a=point(0,0),b=point(3,4),up=point(3,20),right=point(20,4);
  const dimensions=[{kind:"aligned"},{kind:"linear"},{kind:"linear",textPos:right},
    {kind:"ordinate",leaderPoints:[up],textPos:right},{kind:"ordinate",textPos:right},
    {kind:"ordinate",anchorPoints:[b],axis:"x",textPos:right},{kind:"linear",rotationDeg:90}]
    .map((dim,i)=>({id:"d"+i,textPos:up,anchorPoints:[a,b],...dim}));
  const {ops}=await cadMod.cadEvalTool.execute({ast:{...documentWith([]),dimensions}});
  const entities=asNode(ops[0]).props.entities;
  assert.deepEqual(entities.map(e=>e.measurement),[5,3,4,3,4,3,4]);
  assert.deepEqual(entities.slice(3,6).map(e=>e.ordinateX),[true,false,true]);
  assert.deepEqual(entities.slice(1,3).map(e=>e.dimRotationDeg),[0,90]);
  for(const exporter of drawingExporters) {
    const drawing=await checkedDrawing(exporter,ops[0]);
    assert.deepEqual(drawing.diagnostics,[]);
    const dims=drawing.entities;
    assert.deepEqual(dims.map(e=>e.measurement),[5,3,4,3,4,3,4]);
    assert.deepEqual(dims.slice(3,6).map(e=>e.ordinateX),[true,false,true]);
    assert.ok(Math.abs(dims[2].rotation-Math.PI/2)<1e-8);
    assert.deepEqual(dims[3].definition,[0,0]);
    assert.deepEqual(dims[3].p13,[3,4]);
  }
});

test("R5 B5: top attach seeds host orbit for first horizontal Alt drag",t=>{
  withKernel(t);
  const viewport=cadMod.cadViewport3d;
  t.after(()=>viewport.detach(viewportRequest));
  const mesh=cadMod.buildSolidViaWasm({features:boxFeature});
  const req={...viewportRequest,source:{nodeType:"cad_solid_view",props:{mesh,viewMode:"top",projection:"orthographic"}}};
  const seeded=viewport.attach(req);
  assert.deepEqual(seeded,{ok:true,camera:{...req.camera,mode:"3d",orbit:{
    yawDeg:0,pitchDeg:90,distance:5,target:[0,0,0],fovDeg:45,projection:"orthographic"}}});
  const camera={...seeded.camera,orbit:{...seeded.camera.orbit,yawDeg:seeded.camera.orbit.yawDeg+5*0.5}};
  const orbit=cadMod.resolveOrbitCamera(camera,mesh);
  assert.equal(orbit.pitchDeg,90);
  assert.equal(orbit.projection,"orthographic");
  assert.match(viewport.present({...req,camera}).svgPayload,/<polygon /);
  assert.deepEqual(viewport.attach({...req,camera}),{ok:true});
  assert.deepEqual(viewport.attach(viewportRequest),{ok:true});
});

test("R5 B6: duplicate raw origins fail; separated views export; actual overlap diagnosed",async t=>{
  withKernel(t);
  const sourceCode=partDsl+"sheet s views=[front,top] origins=[(75,60),(220,60)]";
  const {result,ops}=await cadMod.cadEvalTool.execute({sourceCode});
  assert.equal(result.ok,true,result.error);
  assert.deepEqual(result.diagnostics,[]);
  for(const exporter of drawingExporters) assert.ok((await checkedDrawing(exporter,ops[0])).entities.length>0);
  const run=x=>cadMod.cadEvalTool.execute({ast:{...documentWith([boxFeature]),sheets:[{
    id:"s",name:"s",size:"A3",views:["front","top"].map((kind,i)=>({kind,id:kind,originMm:point(i?x:75,60)}))}]}});
  const bad=await run(75);
  assert.equal(bad.result.ok,false);
  assert.equal(bad.ops,undefined);
  assert.ok(bad.result.verification.issues.some(i=>i.code==="VIEW_OVERLAPS_VIEW"));
  assert.ok((await run(80)).result.diagnostics.some(i=>i.code==="VIEW_OVERLAPS_VIEW"));
});

for(const kind of ["mirror","rotate"]) test("R5 B7: zero vector rejected for "+kind,async t=>{
  withKernel(t);
  const feature=kind==="mirror"?{kind,planeNormal:[0,0,0]}:{kind,axis:[0,0,0],angleDeg:30};
  const ast=documentWith([{...feature,target:boxFeature}]);
  const {result,ops}=await cadMod.cadEvalTool.execute({ast});
  assert.equal(result.ok,false);
  assert.equal(ops,undefined);
  assert.throws(()=>cadMod.normalizeSolidFeature(ast.features[0]),/non-zero/);
});

test("R5 B2: nested extrude cannot bypass a solved sketch via inline geometry", async t=>{
  withKernel(t);
  const ast={...documentWith([{kind:"translate",offset:[10,0,0],target:{
    kind:"extrude",sketchId:"sk",depth:5,outer:[[0,0],[1,0],[0,1]]}}]),
    sketches:[{id:"sk",plane:"XY",entities:profileRect,constraints:distances.slice(0,1)}]};
  const {result}=await cadMod.cadEvalTool.execute({ast});
  assert.equal(result.ok,true,result.error);
  assert.ok(Math.abs(result.solidMetrics.volumeMm3-600)<1e-4);
});

async function evalBoxSheet(width, nodeId) {
  const sourceCode = rectangleDsl.replace("(20, 10)", "(" + width + ", 10)") + "\nextrude e from=base depth=8";
  const { result, ops } = await cadMod.cadEvalTool.execute({ sourceCode, nodeId });
  assert.equal(result.ok, true, JSON.stringify(result.errors ?? result.error));
  assert.equal(asNode(ops[0]).id, nodeId);
  return asNode(ops[0]);
}

async function checkTwoParts(nodes) {
  for (const children of [nodes, nodes.toReversed()]) {
    const document = { children };
    const stl = (await cadMod.cadStlExporter.exportDocument({ document })).content;
    assert.equal(Buffer.from(stl).readUInt32LE(80), 24);
    const xml = await modelXml((await cadMod.cad3mfExporter.exportDocument({ document })).content);
    assert.equal([...xml.matchAll(/<triangle\b/g)].length, 24);
    await assert.rejects(cadMod.cadStepExporter.exportDocument({ document }),
      { message: cadMod.tCad("exporter.multiple_solids_unsupported") });
    const csv = (await cadMod.cadBomCsvExporter.exportDocument({ document })).content;
    assert.deepEqual(csv.trim().split("\n").slice(1).map(row => row.split(",")[7]).sort(), ["1600.00", "2400.00"]);
  }
}

test("R6 P1-1: independent sourceCode evaluations export both parts in either order", async t => {
  withKernel(t);
  const a = await evalBoxSheet(20, "first"), b = await evalBoxSheet(30, "second");
  await checkTwoParts([a, b]);
  assert.notEqual(a.props.partId, b.props.partId);
  const another = await evalBoxSheet(20, "first");
  assert.notEqual(a.props.partId, another.props.partId);
  const stl = await cadMod.cadStlExporter.exportDocument({ document: { children: [a, another] } });
  assert.equal(Buffer.from(stl.content).readUInt32LE(80), 24);
});

test("R6 P1-1: duplicated sheet with edited features retains both geometries", async t => {
  withKernel(t);
  const a = await evalBoxSheet(20, "original");
  const b = { ...a, id: "edited", props: { ...a.props, features: [{ ...boxFeature, width: 30 }] } };
  await checkTwoParts([a, b]);
});

for (const [label, count, variables] of [
  ["length literal", "2mm", {}],
  ["mixed addition", "$n + 1cm", { n: { unit: "count", value: 2 } }],
  ["typed definition", "$n", { n: { unit: "count", value: "2mm" } }],
]) test("R6 P1-2: count rejects " + label, async t => {
  withKernel(t);
  const ast = { ...documentWith([{ kind: "linearPattern", target: boxFeature, step: [30,0,0], count }]), variables };
  const { result, ops } = await cadMod.cadEvalTool.execute({ ast });
  assert.equal(result.ok, false);
  assert.match(result.verification.issues[0].message, /DIMENSION_MISMATCH/);
  assert.equal(ops, undefined);
});

for (const width of ["$w % 3", "$w % 3cm"]) test("R6 P1-2: cm modulo " + width, async t => {
  withKernel(t);
  const ast = { ...documentWith([{ kind: "box", width, depth: 1, height: 1 }]),
    unit: "cm", variables: { w: { value: 5, unit: "cm" } } };
  const { result } = await cadMod.cadEvalTool.execute({ ast });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.solidMetrics.volumeMm3, 2000);
});

test("R6 P1-2: mm length rejects product of two unconstrained variables", async t => {
  withKernel(t);
  const ast = { ...documentWith([{ ...boxFeature, width: "$a * $b" }]),
    variables: { a: { value: 2 }, b: { value: 3 } } };
  const { result, ops } = await cadMod.cadEvalTool.execute({ ast });
  assert.equal(result.ok, false);
  assert.match(result.verification.issues[0].message, /AMBIGUOUS_VARIABLE_DIMENSION/);
  assert.equal(ops, undefined);
});

for (const [units, factor, volume] of [["mm",1,2], ["cm",10,2000], ["m",1000,2e9], ["in",25.4,32774.128]]) {
  test("R6 P1-3: cad_build_solid canonicalizes " + units + " features and variables", async t => {
    withKernel(t);
    for (const width of [2, "$w"]) {
      const { result, ops } = await cadMod.cadBuildSolidTool.execute({
        units, features: [{ kind: "box", width, depth: 1, height: 1 }], variables: { w: 2 },
      });
      assert.equal(result.ok, true, result.error);
      assert.ok(Math.abs(result.solid.volumeMm3 - volume) < 1e-6, String(result.solid.volumeMm3));
      const { props } = asNode(ops[0]);
      assert.equal(props.units, "mm");
      assert.equal(props.features[0].depth, factor);
      if (width === "$w") assert.deepEqual(props.variables, { w: 2 * factor });
      else assert.equal(props.features[0].width, 2 * factor);
    }
  });
}

test("R6 P1-3: unsupported build units cannot insert an mm solid", async t => {
  withKernel(t);
  const { result, ops } = await cadMod.cadBuildSolidTool.execute({ units: "ft", features: [boxFeature] });
  assert.equal(result.ok, false);
  assert.equal(ops, undefined);
});

for (const [label, transform, expectedPoint, ordinateX, degrees] of [
  ["90 degrees", { rotation: 90, documentRotation: true }, [4,-3], false, 0],
  ["30 degrees", { rotation: 30, documentRotation: true }, [3*Math.sqrt(3)/2+2, 2*Math.sqrt(3)-1.5], true, -30],
  ["flipX", { flipX: true, documentFlip: true }, [-3,4], true, 0],
  ["flipY", { flipY: true, documentFlip: true }, [3,-4], true, 0],
]) test("R6 P1-4: X ordinate DXF/DWG round trip after " + label, async t => {
  withKernel(t);
  const dimensions = [{ id: "d", kind: "ordinate", axis: "x", anchorPoints: [point(0,0),point(3,4)], textPos: point(3,20) }];
  const { ops } = await cadMod.cadEvalTool.execute({ ast: { ...documentWith([]), dimensions } });
  const children = [{ ...asNode(ops[0]), ...transform }];
  if (degrees !== 0) {
    const { content } = await cadMod.cadDxfExporter.exportDocument({ document: { children } });
    const record = content.split(/\r?\nAcDbDimension\r?\n/).at(-1).split(/\r?\nAcDbOrdinateDimension\r?\n/)[0];
    const direction = record.match(/\r?\n\s*51\r?\n\s*([^\r\n]+)/);
    assert.ok(direction && Math.abs(Number(direction[1]) + degrees) < 1e-8);
  }
  for (const exporter of drawingExporters) {
    const [dim] = await roundTrip(exporter, children);
    assert.deepEqual(dim.definition, [0,0]);
    assert.ok(Math.hypot(dim.p13[0]-expectedPoint[0], dim.p13[1]-expectedPoint[1]) < 1e-8);
    assert.equal(dim.ordinateX, ordinateX);
    assert.ok(Math.abs(dim.rotation - degrees*Math.PI/180) < 1e-8, String(dim.rotation));
    assert.ok(Math.abs(dim.measurement-3) < 1e-8);
  }
});

test("R6 P1-4: reflected scale respects rotated UCS and leaves angular values unchanged", async () => {
  const { transformEntity } = await import("../dist/transform-2d.js");
  const e = { kind: "dimension", dimKind: "ordinate", x1: 3, y1: 4, x2: 3, y2: 20,
    ordinateX: false, definition: point(0,0), dimRotationDeg: 90, measurement: 3 };
  const matrix = [0,2,2,0,0,0];
  const world = transformEntity(matrix, e);
  assert.equal(world.ordinateX, false);
  assert.equal(world.dimRotationDeg, 0);
  assert.equal(world.measurement, 6);
  for (const dimKind of ["linear","aligned","radius","diameter","angular"]) {
    const dim = transformEntity(matrix, { ...e, dimKind });
    assert.equal(dim.measurement, dimKind === "angular" ? 3 : 6);
  }
});

test("R6 P1-4: SVG and CAD exports use the rotated ordinate, not leader length", async t => {
  withKernel(t);
  const dimensions = [{ id: "d", kind: "ordinate", axis: "x", rotationDeg: 90,
    anchorPoints: [point(0,0),point(3,4)], textPos: point(3,20) }];
  const { ops } = await cadMod.cadEvalTool.execute({ ast: { ...documentWith([]), dimensions } });
  const [dim] = asNode(ops[0]).props.entities;
  assert.equal(dim.measurement, 4);
  const entities = [{ ...dim, measurement: undefined }];
  assert.match(cadMod.renderEntityPrimitives({ entities }), />4<\/text>/);
  for (const exporter of drawingExporters) {
    const [out] = await roundTrip(exporter, [{ ...asNode(ops[0]), props: { ...asNode(ops[0]).props, entities } }]);
    assert.equal(out.ordinateX, false);
    assert.equal(out.measurement, 4);
  }
});

test("R6 P2-2: cad_project_views rejects duplicate explicit origins only", async t => {
  withKernel(t);
  const solid = cadMod.buildSolidViaWasm({ features: boxFeature });
  const project = x => cadMod.cadProjectViewsTool.execute({ solid, viewSpecs: [
    { kind: "front", originMm: point(75,60) }, { kind: "top", originMm: point(x,60) },
  ] });
  for (const x of [75, 75.0005]) {
    const { result } = await project(x);
    assert.equal(result.ok, false);
    assert.equal(result.error, "VIEW_OVERLAPS_VIEW");
  }
  assert.equal((await project(220)).result.ok, true);
});

test("R6 P2-3: zero translate cannot emit eval or build ops", async t => {
  withKernel(t);
  const feature = { kind: "translate", offset: [0,0,0], target: boxFeature };
  for (const response of [await cadMod.cadEvalTool.execute({ ast: documentWith([feature]) }),
    await cadMod.cadBuildSolidTool.execute({ features: [feature] })]) {
    assert.equal(response.result.ok, false);
    assert.equal(response.ops?.length ?? 0, 0);
  }
  assert.throws(() => cadMod.normalizeSolidFeature(feature), /non-zero/);
});

import Ajv from "ajv";
import { parse as parseYaml } from "yaml";

test("R7 P2-4: parsed tool schemas validate actual eval, import and projection inputs", async t => {
  withKernel(t);
  const { ai } = parseYaml(readFileSync(path.join(PLUGIN_ROOT, "biubiu.plugin.yaml"), "utf8"));
  const ajv = new Ajv();
  function schema(handler) {
    return ajv.compile(ai.mcpTools.find(tool => tool.name === handler.name).inputSchema);
  }
  const evaluate = schema(cadMod.cadEvalTool);
  const drawing = schema(cadMod.cadImportDrawingTool);
  const project = schema(cadMod.cadProjectViewsTool);
  for (const input of [{}, { sourceCode:"   " }, { ast: null }, { ast:documentWith([boxFeature]) }, { sourceCode:rectangleDsl }]) {
    assert.equal(evaluate(input), (await cadMod.cadEvalTool.execute(input)).result.ok, JSON.stringify(input));
  }
  const node = await evalBoxSheet(20, "manifest");
  for (const [format, exporter] of [["dxf",cadMod.cadDxfExporter],["dwg",cadMod.cadDwgExporter]]) {
    const { content } = await exporter.exportDocument({ document:{children:[node]} });
    const input = format === "dxf" ? {format,textContent:content} : {format,dataBase64:Buffer.from(content).toString("base64")};
    assert.equal(drawing(input), true);
    assert.equal((await cadMod.cadImportDrawingTool.execute(input)).result.ok, true);
  }
  for (const input of [{format:"dwg"},{format:"step",textContent:" "},{format:"dwg",textContent:"x"},{format:"dxf",dataBase64:"eA=="}]) {
    assert.equal(drawing(input), false);
    assert.equal((await cadMod.cadImportDrawingTool.execute(input)).result.ok, false);
  }
  assert.equal(drawing({format:"step",textContent:"ISO-10303-21;"}),true);
  const full = { solid:node.props.solid, size:"A4", locale:"en", title:"Gearbox", sheetNumber:"REV-07",
    showCenterLines:false, viewSpecs:[{kind:"front",showCenterLines:true,showHiddenLines:false,scaleRatio:1}] };
  assert.equal(project(full), true);
  const { result } = await cadMod.cadProjectViewsTool.execute(full);
  assert.equal(result.ok, true);
  assert.match(result.svg, /Gearbox/);
  assert.match(result.svg, /REV-07/);
  for (const key of ["locale","title","sheetNumber","showCenterLines","showCenterlines","showHiddenLines","size"]) {
    const invalid = {...full,[key]:42};
    assert.equal(project(invalid), false, key);
    assert.equal((await cadMod.cadProjectViewsTool.execute(invalid)).result.ok,false,key);
  }
  for (const input of [{}, {...full,scaleRatio:0}, {...full,size:"A9"}, {...full,viewSpecs:[{kind:"front",showCenterLines:42}]}]) {
    assert.equal(project(input), false);
    assert.equal((await cadMod.cadProjectViewsTool.execute(input)).result.ok,false);
  }
});

test("R7 B1: reject broken caches before replay, projection and every physical export", async t => {
  withKernel(t);
  const node = await evalBoxSheet(20, "broken");
  const original = node.props.solid;
  const open = {...original,indices:original.indices.slice(3)};
  const flipped = {...original,indices:[original.indices[1],original.indices[0],...original.indices.slice(2)]};
  const flat = {...original,indices:[original.indices[1],...original.indices.slice(1)]};
  for (const props of [{mesh:open},{solid:open},{mesh:open,features:[boxFeature]},{mesh:flipped},{mesh:flat},
    {metrics:{...original,isWatertight:false}},{metrics:{...original,volumeMm3:0}}]) {
    for (const compiler of [cadMod.cadSheetCompiler,cadMod.cadSolidViewCompiler]) {
      assert.equal(compiler.validateProps(props).ok,false);
    }
    const document = {children:[{...node,props}]};
    for (const exporter of [cadMod.cadStlExporter,cadMod.cad3mfExporter,cadMod.cadStepExporter,cadMod.cadBomCsvExporter,...drawingExporters]) {
      await assert.rejects(exporter.exportDocument({document}),/watertight|degenerate|metrics|winding/i);
    }
  }
  assert.equal((await cadMod.cadProjectViewsTool.execute({solid:open})).result.ok,false);
  const raw = cadMod.cadMeshToRustMesh(open);
  assert.throws(() => cadMod.exportStlViaWasm({mesh:raw},false),/watertight/);
  assert.throws(() => cadMod.export3mfViaWasm({mesh:raw}),/watertight/);
  cadMod.setCadWasmInstance(null);
  assert.equal(cadMod.cadSheetCompiler.validateProps({solid:open}).ok,false);
  const stale = {...original,volumeMm3:5,surfaceAreaMm2:2,bbox:{min:[0,0,0],max:[1,1,1]}};
  const fixed = cadMod.resolveNodeMesh({mesh:stale});
  assert.equal(fixed.volumeMm3,1600);
  assert.equal(fixed.surfaceAreaMm2,880);
  assert.deepEqual(fixed.bbox,original.bbox);
  const csv = await cadMod.cadBomCsvExporter.exportDocument({document:{children:[{...node,props:{mesh:stale}}]}});
  assert.match(csv.content,/1600\.00/);
});

test("R7 B2: unknown variable units fail in DSL and raw AST", async t => {
  withKernel(t);
  for (const unit of ["ft","bogus"]) {
    const sourceCode = "unit cm\nparam $w = 2 unit="+unit+"\nsketch base plane=XY { rect r (0,0) ($w,1) }\nextrude e from=base depth=1";
    const ast = documentWith([boxFeature]);
    for (const input of [{sourceCode},{ast:{...ast,unit}},{ast:{...ast,variables:{w:{unit,value:2}}}}]) {
      const {result,ops} = await cadMod.cadEvalTool.execute(input);
      assert.equal(result.ok,false);
      assert.equal(ops,undefined);
    }
  }
});

async function evalAndBuild(features, variables) {
  return [await cadMod.cadEvalTool.execute({ast:{...documentWith(features),variables}}),
    await cadMod.cadBuildSolidTool.execute({features,variables})];
}

test("R7 B3: angular variables cannot supply pattern counts", async t => {
  withKernel(t);
  const pattern = {kind:"linearPattern",target:boxFeature,step:[30,0,0],count:"$n"};
  for (const unit of ["deg","rad"]) {
    for (const {result,ops} of await evalAndBuild([pattern],{n:{unit,value:unit==="deg"?2:Math.PI/90}})) {
      assert.equal(result.ok,false);
      assert.equal(ops,undefined);
    }
  }
});

test("R7 B3: radian expressions convert to degrees exactly once", async t => {
  withKernel(t);
  const rotation = {kind:"rotate",target:{...boxFeature,depth:10},axis:[0,0,1],angleDeg:"$a"};
  for (const value of [String(Math.PI/2),Math.PI/2,"3.141592653589793 / 2","1.5707963267948966rad","90deg","$b / 2","pi() / 2","PI / 2","rad(90deg)","deg(rad(90deg))","45deg + pi()/4"]) {
    for (const {result,ops} of await evalAndBuild([rotation],{a:{unit:"rad",value},b:{unit:"rad",value:Math.PI}})) {
      assert.equal(result.ok,true,JSON.stringify(result.error ?? result.verification?.issues));
      const {bbox} = result.solid ?? asNode(ops[0]).props.solid;
      assert.ok(Math.abs(bbox.max[0]-bbox.min[0]-10)<1e-8,JSON.stringify(bbox));
      assert.ok(Math.abs(bbox.max[1]-bbox.min[1]-20)<1e-8);
    }
  }
});

const offsetBase = "sketch base plane=XY { rect r (2,0) (20,10) }\n";
const overlap = offsetBase+"sketch hole plane=XY { rect h1 (12,0) (20,10) }\nextrude e from=base depth=8\nextrude h from=hole depth=8\n";
for (const [label,sourceCode,volume,min,max] of [
  ["offset XY","unit cm\nsketch base plane=XY z=2 { rect r (0,0) (2,1) }\nextrude e from=base depth=1",2000,[0,0,20],[20,10,30]],
  ["XZ","sketch base plane=XZ offset=3 { rect r (2,1) (20,10) }\nextrude e from=base depth=8",1600,[2,3,1],[22,11,11]],
  ["YZ","sketch base plane=YZ offset=3 { rect r (2,1) (20,10) }\nextrude e from=base depth=8",1600,[3,2,1],[11,22,11]],
  ["revolve",offsetBase+"revolve rev from=base angle=360",12*Math.sin(Math.PI/12)*4800,[-22,-22,0],[22,22,10]],
  ["revolve X",offsetBase+"revolve rev from=base axis=[1,0,0] angle=180",12*Math.sin(Math.PI/24)*4800,[0,0,-22],[10,22,22]],
  ["subtract",overlap+"boolean cut op=subtract target=e tools=[h]",800,[2,0,0],[12,10,8]],
  ["union",overlap+"boolean join op=union target=e tools=[h]",2400,[2,0,0],[32,10,8]],
  ["intersect",overlap+"boolean common op=intersect target=e tools=[h]",800,[12,0,0],[22,10,8]],
  ["loft",offsetBase+"sketch end plane=XY offset=8 { rect s (2,0) (20,10) }\nloft l profiles=[base,end]",1600,[2,0,0],[22,10,8]],
  ["closed sweep","sketch base plane=XY { rect r (2,0) (2,4) }\nsketch hole plane=XY { rect rail (0,0) (20,10) }\nsweep s from=base path=hole",480,[-1,-1,-2],[21,11,2]],
  ["sweep",offsetBase+"sketch rail plane=XZ offset=2 { line path (0,0) (0,8) }\nsweep s from=base path=rail",1600,[-10,-3,0],[10,7,8]],
]) test("R7 B4: lower and replay "+label, async t => {
  withKernel(t);
  const {result,ops} = await cadMod.cadEvalTool.execute({sourceCode});
  assert.equal(result.ok,true,JSON.stringify(result.error ?? result.errors ?? result.verification?.issues));
  const mesh = cadMod.resolveNodeMesh(asNode(ops[0]).props);
  assert.equal(mesh.isWatertight,true);
  assert.ok(Math.abs(mesh.volumeMm3-volume)<1e-6,String(mesh.volumeMm3));
  for (const [i,x] of [...min,...max].entries()) assert.ok(Math.abs([...mesh.bbox.min,...mesh.bbox.max][i]-x)<1e-7,JSON.stringify(mesh.bbox));
  if (label === "loft" || label === "revolve") {
    const invalid = label === "loft" ? sourceCode.replace("offset=8","offset=0") : sourceCode.replace("(2,","(-2,");
    const rejected = await cadMod.cadEvalTool.execute({sourceCode:invalid});
    assert.equal(rejected.result.ok,false);
    assert.match(rejected.result.error, /coplanar|non-negative/);
  }
});

test("R7 B5: dimensionless ratios multiply symmetrically", async t => {
  withKernel(t);
  for (const width of ["($w / 2cm) * 3","3 * ($w / 2cm)","$w * $w","($w / 2cm) * ($w / 2cm)"]) {
    const ast = {...documentWith([{kind:"box",width,depth:1,height:1}]),unit:"cm",variables:{w:{value:4,unit:"cm"}}};
    const {result} = await cadMod.cadEvalTool.execute({ast});
    assert.equal(result.ok,width.includes("3"),JSON.stringify(result.verification?.issues));
    if (result.ok) assert.equal(result.solidMetrics.volumeMm3,6000);
  }
});

test("R7 B7: only CAD-owned islands and nodes enter the BOM", async () => {
  const island = {type:"vector_island",width:300,height:100};
  const children = [{...island,id:"chart",engine:"other:chart"},{...island,id:"unknown"},
    {id:"foreign",type:"plugin_node",nodeType:"other_chart"},{...island,id:"owned",pluginId:"heybiubiu.cad"},
    {...island,id:"engine",engine:"heybiubiu.cad:sheet"},{type:"plugin_node",id:"legacy",nodeType:"cad_sketch"}];
  const {content} = await cadMod.cadBomCsvExporter.exportDocument({document:{children}});
  assert.deepEqual(content.trim().split("\n").slice(1).map(row=>row.split(",")[1]),["owned","engine","legacy"]);
});

test("R7 B8: enforce primitive precision before sphere or cone construction", async t => {
  withKernel(t);
  for (const radius of [1e-6,1e-5,1e-4]) {
    const sphere = {kind:"sphere",radius};
    const cone = {kind:"cone",rBottom:radius,rTop:0,height:1};
    for (const feature of [sphere,cone]) {
      if (radius<1e-4) assert.throws(()=>cadMod.normalizeSolidFeature(feature),/precision|0\.0001|1e-4/);
      const {result} = await cadMod.cadBuildSolidTool.execute({features:[feature]});
      assert.equal(result.ok,radius===1e-4,result.error);
      if (result.ok) assert.equal(result.solid.bbox.max[0],radius);
    }
  }
});

import { evaluateVariables, formatCadDsl, parseCadDsl } from "@heybiubiu/cad-dsl";

function appendBoxShell(box, factor, dx, reversed) {
  const offset = box.vertices.length / 3;
  const copy = box.vertices.map((v,i) => v*factor + (i%3 === 0 ? dx : 0));
  const faces = box.indices.map(i => i + offset);
  return {...box, vertices:[...box.vertices,...copy], indices:[...box.indices,...(reversed ? faces.reverse() : faces)]};
}

for (const [label, corrupt] of [
  ["R9 B1 partial overlap", box => appendBoxShell(box,0.5,8,false)],
  ["R9 B1 diagonal overlap", box => {
    const copy = appendBoxShell(box,1,10,false);
    copy.vertices = copy.vertices.map((v,i)=>i < box.vertices.length ? v : v+[0,5,4][i%3]);
    return copy;
  }],
  ["R9 B1 coplanar contact", box => appendBoxShell(box,0.5,15,false)],
  ["R9 B3 folded single shell", box => {
    const vertices = [...box.vertices];
    vertices.splice(0,3,-1.2*vertices[0],0,0);
    return {...box,vertices};
  }],
  ["P1-01 inverted exterior", box => appendBoxShell(box,0.5,40,true)],
  ["P1-01 coincident shells", box => appendBoxShell(box,1,0,false)],
  ["P1-01 positive cavity", box => appendBoxShell(box,0.5,0,false)],
  ["P2-01 orphan", box => ({...box,vertices:[...box.vertices,500,500,500]})],
]) test((label.startsWith("R9") ? label : "R8 "+label)+" rejected at every boundary", async t => {
  withKernel(t);
  const box = cadMod.buildSolidViaWasm({features:[boxFeature]});
  const solid = corrupt(box), mesh = cadMod.cadMeshToRustMesh(solid);
  const document = {children:[{type:"plugin_node",nodeType:"cad_sheet",id:"bad",props:{solid}}]};
  const accepted = [];
  for (const [name, run] of [
    ["STL",()=>cadMod.exportStlViaWasm({mesh},false)],
    ["3MF",()=>cadMod.export3mfViaWasm({mesh})],
    ["HLR",()=>cadMod.invokeCadWasmJson("hlr.project",{mesh,view:"front"})],
    ["BOM",()=>cadMod.cadBomCsvExporter.exportDocument({document})],
    ["stored",()=>cadMod.verifyStoredSolidMesh(solid)],
  ]) {
    try { await run(); accepted.push(name); }
    catch (err) { assert.match(String(err), /watertight|winding|manifold|shell/i); }
  }
  if ((await cadMod.cadProjectViewsTool.execute({solid})).result.ok) accepted.push("project");
  if ((await cadMod.cadInspectBrepTool.execute({solid})).result.ok) accepted.push("inspect");
  for (const compiler of [cadMod.cadSheetCompiler,cadMod.cadSolidViewCompiler]) {
    if (compiler.validateProps({solid}).ok) accepted.push(compiler.nodeType);
  }
  assert.deepEqual(accepted,[]);
  for (const [dx,reversed,volume] of [[40,false,1800],[0,true,1400]]) {
    const valid = appendBoxShell(box,0.5,dx,reversed);
    assert.equal(cadMod.verifyStoredSolidMesh(valid).volumeMm3,volume);
    const raw = cadMod.cadMeshToRustMesh(valid);
    assert.ok(cadMod.exportStlViaWasm({mesh:raw},false).length > 84);
    assert.ok(cadMod.export3mfViaWasm({mesh:raw}).length > 0);
    assert.equal((await cadMod.cadProjectViewsTool.execute({solid:valid})).result.ok,true);
    const csv = await cadMod.cadBomCsvExporter.exportDocument({document:{children:[{...document.children[0],props:{solid:valid}}]}});
    assert.equal(csv.content.trim().split("\n")[1].split(",")[7],volume.toFixed(2));
  }
});

for (const [value,degrees,round="R8 P1-02"] of [
  ...[
    "((45deg + pi()/4) / 45deg) * (pi()/4)", "(pi()/4) * ((45deg + pi()/4) / 45deg)",
    "(90deg / (45deg + pi()/4)) * (pi()/2)", "(pi()/2) * (90deg / (45deg + pi()/4))",
    "abs(45deg + pi()/4)", "hypot(45deg + pi()/4,0)",
    "clamp(max(min(abs(45deg + pi()/4),120deg),60deg),0,pi())",
    "(45deg + pi()/4 >= 89deg) ? pi()/2 : 0",
    "deg(rad(45deg + pi()/4))", "sin(45deg + pi()/4) * (pi()/2)",
  ].map(value=>[value,90,"R9 B2"]),
  ["(45deg + pi()/4) * 1",90],["2 * (45deg + pi()/4)",180],
  ["(45deg + pi()/4) / 1",90],["-(45deg + pi()/4)",-90],["(90deg / 45deg) * (pi()/4)",90],
]) test(round+" mixed radians: "+value, async t => {
  withKernel(t);
  const variables = {a:{unit:"rad",value}};
  const rotation = {kind:"rotate",target:{...boxFeature,height:8,depth:10},axis:[0,0,1],angleDeg:"$a"};
  const responses = await evalAndBuild([rotation],variables);
  assert.equal(evaluateVariables(variables).numericMm.a,degrees);
  for (const {result,ops} of responses) {
    assert.equal(result.ok,true,JSON.stringify(result.verification?.issues ?? result.error));
    const {bbox} = result.solid ?? asNode(ops[0]).props.solid;
    const expected = degrees===180 ? [20,10,8] : [10,20,8];
    assert.ok(bbox.max.every((v,i)=>Math.abs(v-bbox.min[i]-expected[i])<1e-8),JSON.stringify(bbox));
  }
});

const pentagon = "polyline r (0,0) (10,0) (10,5) (5,10) (0,5) closed=true";
for (const [label,profile,feature,volume] of [
  ["P1-03 miter","rect r (0,0) (2,4)","sketch rail plane=XZ {\n line p (0,0) (0,10)\n line q (0,10) (10,10)\n}\nsweep s from=base path=rail",160],
  ["P1-03 inline miter","rect r (0,0) (2,4)","sketch rail plane=XZ { line p (0,0) (0,10); line q (0,10) (10,10) }\nsweep s from=base path=rail",160],
  ["P1-04 sweep",pentagon,"sketch rail plane=XZ { line p (0,0) (0,10) }\nsweep s from=base path=rail",750],
  ["P1-04 loft",pentagon,"sketch end plane=XY offset=10 { "+pentagon+" }\nloft l profiles=[base,end]",750],
]) test("R8 "+label+" preserves polygon vertices", async t => {
  withKernel(t);
  const base = "sketch base plane=XY { "+profile+" }\n";
  const {result,ops} = await cadMod.cadEvalTool.execute({sourceCode:base+feature});
  assert.equal(result.ok,true,JSON.stringify(result.errors ?? result.verification?.issues ?? result.error));
  const mesh = cadMod.resolveNodeMesh(asNode(ops[0]).props);
  assert.equal(mesh.isWatertight,true);
  assert.ok(Math.abs(mesh.volumeMm3-volume)<1e-7,String(mesh.volumeMm3));
  if (label.endsWith("loft")) {
    assert.equal(mesh.bbox.max[1],10);
    const extrusion = await cadMod.cadEvalTool.execute({sourceCode:base+"extrude e from=base depth=10"});
    assert.equal(extrusion.result.solidMetrics.volumeMm3,volume);
  }
});

const linear20 = {...dimensions[0],anchorPoints:[point(0,0),point(20,0)],textPos:point(10,5)};
test("R8 P1-05 manufacturing tolerance text survives SVG, DXF and DWG", async t => {
  withKernel(t);
  const outputs = [new Set(),new Set(),new Set()];
  for (const [tolerance,text,textOverride] of [
    [undefined,"<>"],[{fitClass:"H7"},"<> H7"],[{plusMm:0.015,minusMm:0.003},"<> +0.015/-0.003"],
    [{plusMm:0.01,minusMm:0.01},"<> \u00b10.01"],
    [{fitClass:"H7",plusMm:0,minusMm:0.005},"W <> H7 +0/-0.005","W <>"],
  ]) {
    const ast = {...documentWith([]),dimensions:[{...linear20,tolerance,textOverride}]};
    const {ops,result} = await cadMod.cadEvalTool.execute({ast});
    assert.equal(result.ok,true);
    const svg = (await compileSheet(asNode(ops[0]).props)).island.vectorPayload;
    assert.ok(svg.includes(">"+text.replace("<>","20")+"<"),text);
    assert.deepEqual(asNode(ops[0]).props.entities[0].tolerance,tolerance);
    outputs[0].add(svg);
    for (const [i,exporter] of drawingExporters.entries()) {
      const {content} = await exporter.exportDocument({document:{children:[asNode(ops[0])]}});
      outputs[i+1].add(Buffer.from(content).toString("base64"));
      const drawing = typeof content === "string" ? cadMod.invokeCadWasmJson("io.import_dxf",{dxf:content}).drawing : cadMod.importDwgViaWasm(content);
      assert.equal(drawing.entities[0].measurement,20);
      assert.equal(drawing.entities[0].text,text);
    }
  }
  assert.deepEqual(outputs.map(o=>o.size),[5,5,5]);
});

test("R8 P1-05 tolerance DSL round trip and invalid ASTs", async t => {
  withKernel(t);
  for (const attrs of ["plus=0.015 minus=0.003","tolPlus=0.015 tolMinus=0.003"]) {
    const parsed = parseCadDsl("dimension d linear anchors=[(0,0),(20,0)] textAt=(10,5) fit=H7 "+attrs);
    assert.equal(parsed.ok,true);
    const expected = {fitClass:"H7",plusMm:0.015,minusMm:0.003};
    assert.deepEqual(parsed.document.dimensions[0].tolerance,expected);
    assert.deepEqual(parseCadDsl(formatCadDsl(parsed.document)).document.dimensions[0].tolerance,expected);
  }
  for (const tolerance of [null,[],{fitClass:42},{fitClass:" "},{plusMm:"1"},{minusMm:Infinity}]) {
    const ast = {...documentWith([]),dimensions:[{...linear20,tolerance}]};
    assert.equal((await cadMod.cadEvalTool.execute({ast})).result.ok,false);
  }
});

test("R8 P2-02 Ajv and all six MCP handlers reject malformed optional fields", async t => {
  withKernel(t);
  const {ai} = parseYaml(readFileSync(path.join(PLUGIN_ROOT,"biubiu.plugin.yaml"),"utf8"));
  const ajv = new Ajv();
  const node = await evalBoxSheet(20,"schema"), solid = node.props.solid;
  const {content:textContent} = await cadMod.cadDxfExporter.exportDocument({document:{children:[node]}});
  const failures = [];
  for (const [handler,base,invalid] of [
    [cadMod.cadEvalTool,{ast:documentWith([boxFeature])},[{sourceCode:" "},{locale:42},{nodeId:false},{sourceCode:rectangleDsl,ast:[]}]],
    [cadMod.cadImportDrawingTool,{format:"dxf",textContent},[{fileName:42},{locale:42},{dataBase64:" "},{format:"DXF"}]],
    [cadMod.cadProjectViewsTool,{solid},[{standard:"bogus"},{scaleRatio:true},{scaleRatio:"1"},
      {views:["front"],viewSpecs:[{kind:"top"}]},{views:["front"],viewSpecs:[{kind:"front"}]},{viewSpecs:[{kind:"front",scaleRatio:true}]}]],
    [cadMod.cadBuildSolidTool,{features:[boxFeature]},[{name:42},{variables:[]},{tierPreference:"other"},{locale:42}]],
    [cadMod.cadSolveSketchTool,{sketch:{points:[],constraints:[]}},[{toleranceMm:"0.01"},{toleranceMm:1},{sketch:[]}]],
    [cadMod.cadInspectBrepTool,{},[{solid:[]},{stepText:42},{checkTier2:"yes"},{locale:42}]],
  ]) {
    const validate = ajv.compile(ai.mcpTools.find(tool=>tool.name===handler.name).inputSchema);
    for (const fields of invalid) {
      const input = {...base,...fields};
      const schemaOk = validate(input);
      let runtimeOk;
      try { runtimeOk = (await handler.execute(input)).result.ok; } catch { runtimeOk = "threw"; }
      if (schemaOk || schemaOk !== runtimeOk) failures.push([handler.name,fields,schemaOk,runtimeOk]);
    }
  }
  assert.deepEqual(failures,[]);
});

test("R8 P2-03 duplicate attributes cannot overwrite invalid values", () => {
  for (const line of ["param $w = 2 unit=ft unit=mm","var $w = 2 min=1 min=0","param $w = 2 max=3 max=4",
    "extrude e from=base depth=1 depth=2"]) {
    const parsed = parseCadDsl(line);
    assert.equal(parsed.ok,false,line);
    assert.match(parsed.errors[0].message,/duplicate/i);
  }
});

for (const foreign of [
  {type:"plugin_node",nodeType:"cad_sheet",props:{size:"square"}},
  {type:"vector_island",engine:"heybiubiu.cad:sheet"},
]) test("R8 P2-04 ignore foreign "+foreign.type+" before CAD layout and BOM",async () => {
  const children = [{...foreign,pluginId:"other.chart",id:"foreign"},{type:"plugin_node",nodeType:"cad_sketch",id:"owned"}];
  const {content} = await cadMod.cadBomCsvExporter.exportDocument({document:{children}});
  assert.deepEqual(content.trim().split("\n").slice(1).map(r=>r.split(",")[1]),["owned"]);
});

test("R9 B3: non-adjacent sweep spans cannot overlap", async t => {
  withKernel(t);
  const sourceCode = "sketch base plane=XY { rect r (0,0) (2,4) }\n"+
    "sketch rail plane=XZ { line a (0,0) (0,10); line b (0,10) (10,10); line c (10,10) (10,0); "+
    "line d (10,0) (1,0); line e (1,0) (1,5) }\nsweep s from=base path=rail";
  const feature = {kind:"sweep",profile:[[0,0,0],[2,0,0],[2,4,0],[0,4,0]],
    rail:[[0,0,0],[0,0,10],[10,0,10],[10,0,0],[1,0,0],[1,0,5]]};
  const responses = [await cadMod.cadEvalTool.execute({sourceCode}),await cadMod.cadBuildSolidTool.execute({features:[feature]})];
  assert.deepEqual(responses.map(({result}) => result.ok),[false,false]);
  for (const {result,ops} of responses) {
    assert.match(result.error,/intersect|watertight|manifold/i);
    assert.equal(ops,undefined);
  }
});

test("R9 B4: signed upper and lower limits must be ordered at every boundary", async t => {
  withKernel(t);
  const {lowerDrawing} = await import("../dist/lower-2d.js");
  const failures = [];
  for (const [plusMm,minusMm,valid] of [[-0.003,0.015,true],[0.015,-0.003,true],[-0.015,-0.003,false],
    [-0.015,0.003,false],[-0.003,undefined,false],[undefined,-0.003,false],[0.003,-0.003,true]]) {
    const tolerance = {plusMm,minusMm};
    const attrs = (plusMm===undefined?"":" plus="+plusMm)+(minusMm===undefined?"":" minus="+minusMm);
    const parsed = parseCadDsl("dimension d linear anchors=[(0,0),(20,0)] textAt=(10,5)"+attrs);
    const ast = {...documentWith([]),dimensions:[{...linear20,tolerance}]};
    const {result} = await cadMod.cadEvalTool.execute({ast});
    let lowered = true;
    try { lowerDrawing(ast,{}); } catch (err) { assert.match(String(err),/tolerance/i); lowered = false; }
    if ([parsed.ok,result.ok,lowered].some(ok=>ok!==valid)) failures.push([attrs,parsed.ok,result.ok,lowered]);
  }
  assert.deepEqual(failures,[]);
});

test("R9 B5: inspect verifies topology and recomputes hollow metrics",async t=>{
  withKernel(t);
  const box = cadMod.buildSolidViaWasm({features:[boxFeature]});
  const solid = appendBoxShell(box,0.5,0,true);
  const {result} = await cadMod.cadInspectBrepTool.execute({solid});
  assert.equal(result.ok,true);
  assert.deepEqual(result.metrics,{volumeMm3:1400,surfaceAreaMm2:box.surfaceAreaMm2*1.25,centroid:[0,0,0],
    bbox:box.bbox,isWatertight:true,tier:box.tier});
  const broken = {...box,indices:box.indices.slice(3),volumeMm3:99999};
  assert.equal((await cadMod.cadInspectBrepTool.execute({solid:broken})).result.ok,false);
});

test("R9 B5: inspect handles malformed STEP",async t=>{
  withKernel(t);
  const {result} = await cadMod.cadInspectBrepTool.execute({stepText:"not a STEP document"});
  assert.equal(result.ok,false);
  assert.ok(result.error);
});

test("R9 B6: sweep uses area centroid independent of collinear samples",async t=>{
  withKernel(t);
  const meshes = [];
  for (const profile of [pentagon,pentagon.replace("(10,0)","(5,0) (10,0)")]) {
    const sourceCode = "sketch base plane=XY { "+profile+" }\nsketch rail plane=XZ { line p (0,0) (0,10) }\nsweep s from=base path=rail";
    const {result,ops} = await cadMod.cadEvalTool.execute({sourceCode});
    assert.equal(result.ok,true,result.error);
    meshes.push(cadMod.resolveNodeMesh(asNode(ops[0]).props));
  }
  for (const {bbox,centroid} of meshes) {
    assert.ok(Math.abs(bbox.max[1]-55/9)<1e-12,JSON.stringify(bbox));
    assert.ok([...bbox.min,...bbox.max,...centroid].every((v,i)=>Math.abs(v-[-5,-35/9,0,5,55/9,10,0,0,5][i])<1e-12));
  }
});

test("R9 B7 + B5: Ajv and MCP structural input parity",async t=>{
  withKernel(t);
  const {ai} = parseYaml(readFileSync(path.join(PLUGIN_ROOT,"biubiu.plugin.yaml"),"utf8"));
  const ajv = new Ajv();
  const failures = [];
  const box = cadMod.buildSolidViaWasm({features:[boxFeature]});
  for (const [tool,inputs,valid] of [
    [cadMod.cadSolveSketchTool,[{sketch:{}},{sketch:{points:[{id:"p",x:1}]}},{sketch:{points:[],lines:[null]}}],false],
    [cadMod.cadSolveSketchTool,[{sketch:{points:[],constraints:[]}}],true],
    [cadMod.cadBuildSolidTool,[{features:[]},{features:[null]}],false],
    ...[cadMod.cadInspectBrepTool,cadMod.cadProjectViewsTool].flatMap(tool=>[
      [tool,[{solid:{}},{solid:{vertices:[]}},{solid:{positions:42,indices:[]}}],false],
      [tool,[{solid:box}],true],
      // Rust triples are internal; MCP requires the flat CadMesh3D layout.
      [tool,[{solid:cadMod.cadMeshToRustMesh(box)}],false],
    ]),
  ]) {
    const validate = ajv.compile(ai.mcpTools.find(entry=>entry.name===tool.name).inputSchema);
    for (const input of inputs) {
      const schemaOk = validate(input);
      let runtimeOk;
      try { runtimeOk = (await tool.execute(input)).result.ok; } catch (e) { runtimeOk = String(e); }
      if (schemaOk!==valid || runtimeOk!==valid) failures.push([tool.name,valid,schemaOk,runtimeOk]);
    }
  }
  assert.deepEqual(failures,[]);
  assert.equal((await cadMod.cadBuildSolidTool.execute({features:[{...boxFeature,suppressed:true}]})).result.ok,false);
  assert.equal((await cadMod.cadSolveSketchTool.execute({sketch:{points:[],constraints:[{}]}})).result.ok,false);
});

import { normalizeDocumentToMm, resolveNumericParam } from "@heybiubiu/cad-dsl";

async function r10Solids(features, unit, variables = {}) {
  return [
    await cadMod.cadEvalTool.execute({ast:{...documentWith(features),unit,variables}}),
    await cadMod.cadBuildSolidTool.execute({features,units:unit,variables}),
  ];
}

const rectProfile = {profile:{kind:"rect",width:10,height:10}};
const outerProfile = {outer:[[0,0],[10,0],[10,10],[0,10]]};
const holeLoop = [[2,2],[4,2],[4,4],[2,4]];
for (const [shape,unit,loop] of [
  [rectProfile,"mm",holeLoop],
  [rectProfile,"cm",holeLoop.map(([x,y])=>({x,y}))],
  [outerProfile,"cm",holeLoop.map(([x,y])=>({x,y}))],
]) test("R10 P1-01 through hole: "+Object.keys(shape)[0]+" "+unit,async t=>{
  withKernel(t);
  const responses = await r10Solids([{kind:"extrude",depth:10,...shape,holes:[loop]}],unit);
  const expected = unit==="cm" ? 960000 : 960;
  const metrics = responses.map(({result})=>result.solidMetrics ?? result.solid ?? result.error);
  assert.deepEqual(metrics.map(m=>[m?.isWatertight,m?.volumeMm3?.toFixed(6)]),
    Array(2).fill([true,expected.toFixed(6)]));
});

test("R10 P1-01 invalid loops never produce a solid",async t=>{
  withKernel(t);
  const accepted = [];
  for (const shape of [rectProfile,outerProfile]) {
    for (const holes of [null,{},[{}],[[]],[holeLoop.slice(0,2)]]) {
      const responses = await r10Solids([{kind:"extrude",depth:10,...shape,holes}],"mm");
      responses.forEach(({result,ops},i)=>{
        if (result.ok!==false || ops?.length) accepted.push([Object.keys(shape)[0],holes,i]);
      });
    }
  }
  assert.deepEqual(accepted,[]);
});

const ratioExpr = "(($w + 2) / 4cm)";
const rightAngleExpr = "90deg * "+ratioExpr;
const widthCm = {w:{unit:"cm",value:2}};
test("R10 P1-02 cm inline angle rotates both solids through 90 degrees",async t=>{
  withKernel(t);
  const rotation = {kind:"rotate",target:{kind:"box",width:2,depth:1,height:0.8},axis:[0,0,1],angleDeg:rightAngleExpr};
  const responses = await r10Solids([rotation],"cm",widthCm);
  assert.deepEqual(responses.map(({result,ops})=>{
    assert.equal(result.ok,true,result.error);
    const {bbox} = result.solid ?? asNode(ops[0]).props.solid;
    return bbox.max.map((v,i)=>+(v-bbox.min[i]).toFixed(6));
  }),[[10,20,8],[10,20,8]]);
});

test("R10 P1-02 inline length ratios normalize across drawing and nested feature slots",()=>{
  const p = {x:0,y:0}, angle = rightAngleExpr, scale = ratioExpr;
  const counts = ["count","segments","divsU","divsV","divs_u","divs_v"];
  const target = {...boxFeature,...Object.fromEntries(counts.map(k=>[k,scale]))};
  const doc = normalizeDocumentToMm({
    ...documentWith([{kind:"rotate",target,angle,angleDeg:angle,axis:[0,0,1]}]),unit:"cm",variables:widthCm,
    sketches:[{id:"s",plane:"XY",entities:[
      {kind:"arc",center:p,radius:1,startAngleDeg:angle,endAngleDeg:angle},
      {kind:"ellipse",center:p,rx:2,ry:1,rotationDeg:angle},
      {kind:"polyline",vertices:[{...p,bulge:scale}]},
    ],constraints:[{kind:"angle",value:angle},{kind:"angle",valueDeg:angle}]}],
    blocks:[{id:"b",entities:[{kind:"text",position:p,heightMm:1,rotationDeg:angle}]}],
    blockInserts:[{position:p,rotationDeg:angle,scaleX:scale,scaleY:scale}],
    hatches:[{boundaryLoops:[[p]],scale,angleDeg:angle}],
    dimensions:[{kind:"angular",anchorPoints:[p],textPos:p,rotationDeg:angle,value:angle}],
  });
  const [{entities:[arc,ellipse,poly],constraints}] = doc.sketches;
  const [insert] = doc.blockInserts, [hatch] = doc.hatches, [dim] = doc.dimensions, [f] = doc.features;
  const resolve = v=>resolveNumericParam(v,evaluateVariables(doc.variables).numericMm);
  const angles = [arc.startAngleDeg,arc.endAngleDeg,ellipse.rotationDeg,constraints[0].value,constraints[1].valueDeg,
    doc.blocks[0].entities[0].rotationDeg,insert.rotationDeg,hatch.angleDeg,dim.rotationDeg,dim.value,f.angle,f.angleDeg];
  const scalars = [poly.vertices[0].bulge,insert.scaleX,insert.scaleY,hatch.scale,...counts.map(k=>f.target[k])];
  assert.deepEqual([...angles,...scalars].map(resolve),[...angles.map(()=>90),...scalars.map(()=>1)]);
});

for (const [definition,ok] of [
  [{value:Math.PI/2,max:Math.PI},true],
  [{value:"45deg + pi()/4",max:Math.PI},true],
  [{value:0.5,min:1},false],
]) test("R10 P1-03 rad bounds: "+definition.value,async t=>{
  withKernel(t);
  const variables = {a:{unit:"rad",...definition}};
  const responses = await evalAndBuild([{kind:"rotate",target:boxFeature,axis:[0,0,1],angleDeg:"$a"}],variables);
  assert.deepEqual(responses.map(({result})=>result.ok),[ok,ok]);
  assert.deepEqual(evaluateVariables(variables).diagnostics.map(d=>d.code),ok?[]:["VAR_OUT_OF_RANGE"]);
});

test("R10 P1-03 direct variable bounds use canonical units and reject invalid ranges",()=>{
  const failures = [];
  for (const unit of ["cm","m","in","rad"]) {
    for (const bounds of [{min:1,max:1},{min:2},{min:NaN},{max:Infinity},{min:1+1e-12,max:1}]) {
      const valid = bounds.min===1 && bounds.max===1;
      const {diagnostics} = evaluateVariables({w:{unit,value:1,...bounds}});
      if (valid ? diagnostics.length : !diagnostics.some(d=>d.code==="VAR_OUT_OF_RANGE")) failures.push([unit,bounds]);
    }
  }
  assert.deepEqual(failures,[]);
});

test("R10 P2-01 STEP inspection and Tier-1 import reject partial and malformed files",async t=>{
  withKernel(t);
  const step = readFileSync(path.join(PLUGIN_ROOT,"../../fixtures/step/l_bracket_ap242.step"),"utf8");
  const failures = [];
  for (const [tool,input] of [
    [cadMod.cadInspectBrepTool,stepText=>({stepText})],
    [cadMod.cadImportDrawingTool,textContent=>({format:"step",textContent})],
  ]) {
    const {result} = await tool.execute(input(step));
    assert.equal(result.ok,true,result.error);
    assert.equal((result.stepAst ?? result.metadata.document).entityCount,step.match(/^#\d+\s*=/gm).length);
    for (const [label,text] of [
      ["blank","  "],["banner","ISO-10303-21;"],["truncated",step.slice(0,step.lastIndexOf("ENDSEC;"))],
      ["empty RHS",step.replace(/#1\s*=[^;]*;/,"#1=;")],["bad syntax","ISO-10303-21;HEADER;("],
    ]) {
      try {
        const bad = await tool.execute(input(text));
        if (bad.result.ok!==false || !bad.result.error) failures.push([tool.name,label,bad.result.ok]);
      } catch (err) { failures.push([tool.name,label,String(err)]); }
    }
  }
  assert.deepEqual(failures,[]);
});

test("R10 P2-02 Ajv and MCP reject structurally invalid nested items",async t=>{
  withKernel(t);
  const {ai} = parseYaml(readFileSync(path.join(PLUGIN_ROOT,"biubiu.plugin.yaml"),"utf8"));
  const ajv = new Ajv(), failures = [];
  const invalidSketches = [
    {constraints:[{}]},{lines:[{}]},{entities:[{}]},{arcs:[{id:"a",center:"c"}]},
    {circles:[{id:"c",center:"p"}]},{constraints:[{id:" ",kind:"fixed",point:"p"}]},
    {entities:[{id:"L",kind:" "}]},{lines:[{id:"L",start:"p",p2:"q"}]},
  ].map(items=>({sketch:{points:[],...items}}));
  const invalidSolids = [{solid:{vertices:[],indices:[]}},{solid:{positions:[],indices:[0,1,2,3]}},
    {solid:{vertices:[0,1,2,3],indices:[0,1,2]}}];
  for (const [tool,inputs] of [
    [cadMod.cadSolveSketchTool,invalidSketches],
    [cadMod.cadBuildSolidTool,[{features:[{}]},{features:[{op:" "}]},{features:[{...boxFeature,op:""}]}]],
    [cadMod.cadProjectViewsTool,invalidSolids],[cadMod.cadInspectBrepTool,invalidSolids],
  ]) {
    const validate = ajv.compile(ai.mcpTools.find(entry=>entry.name===tool.name).inputSchema);
    for (const input of inputs) {
      const schema = validate(input);
      const {result} = await tool.execute(input);
      if (schema || result.ok!==false || !result.error) failures.push([tool.name,input,schema,result.ok]);
    }
  }
  assert.deepEqual(failures,[]);
});

for (const unit of ["mm", "cm"]) {
  test("R11 B1 sketch through-holes stay on all three planes in " + unit, async t => {
    withKernel(t);
    const expected = unit === "mm" ? 960 : 960000;
    const volumes = {};
    for (const plane of ["XY", "XZ", "YZ"]) {
      const sketch = { id: "sk", plane, constraints: [], dofStatus: "fully_constrained",
        entities: [{ ...rectProfile.profile, id: "r", origin: { x: 0, y: 0 } }] };
      const run = holes => cadMod.cadEvalTool.execute({ ast: {
        ...documentWith([{ kind: "extrude", sketchId: "sk", depth: 10, holes }]),
        unit, sketches: [sketch], variables: { w: { value: 2, unit } },
      } });
      const mixed = [["$w", 2], { x: "$w + 2", y: "$w" }, [4, "$w * 2"], { x: 2, y: 4 }];
      volumes[plane] = [];
      for (const loop of [holeLoop, mixed]) {
        const { result } = await run([loop]);
        assert.equal(result.ok, true, JSON.stringify(result.verification?.issues ?? result.error));
        assert.equal(result.solidMetrics.isWatertight, true);
        volumes[plane].push(+result.solidMetrics.volumeMm3.toFixed(6));
      }
      for (const holes of [null, {}, [{}], [[...holeLoop, [1, 2, 3]]]]) {
        const { result, ops } = await run(holes);
        assert.equal(result.ok, false);
        assert.ok(!ops?.length);
      }
    }
    const pair = [expected, expected];
    assert.deepEqual(volumes, { XY: pair, XZ: pair, YZ: pair });
  });
}

for (const angleDeg of [
  "90deg * sqrt(" + ratioExpr + ")",
  "90deg * sin(90deg * " + ratioExpr + ")",
  "90deg * cos(360deg * " + ratioExpr + ")",
  "2 * atan2(" + ratioExpr + ", 1)",
  "deg(pi() / 2 * " + ratioExpr + ")",
  "90deg * rad(180deg * " + ratioExpr + ") / pi()",
]) test("R11 B2 normalize lengths inside " + angleDeg, async t => {
  withKernel(t);
  const rotation = { kind: "rotate", target: { kind: "box", width: 2, depth: 1, height: 0.8 },
    axis: [0, 0, 1], angleDeg };
  const responses = await r10Solids([rotation], "cm", widthCm);
  assert.deepEqual(responses.map(({ result, ops }) => {
    assert.equal(result.ok, true, JSON.stringify(result.verification?.issues ?? result.error));
    const { bbox } = result.solid ?? asNode(ops[0]).props.solid;
    return bbox.max.map((v, i) => +(v - bbox.min[i]).toFixed(6));
  }), [[10, 20, 8], [10, 20, 8]]);
});

for (const bounds of [{ min: NaN }, { max: Infinity }, { min: 3, max: 2 }, { min: 2 }, { max: 0 }]) {
  test("R11 B3 structured radian range diagnostics: " + Object.entries(bounds), async t => {
    withKernel(t);
    const variables = { a: { unit: "rad", value: 1, ...bounds } };
    const { diagnostics } = evaluateVariables(variables);
    assert.deepEqual(diagnostics.map(d => d.code), ["VAR_OUT_OF_RANGE"]);
    const [evaluation, build] = await evalAndBuild([boxFeature], variables);
    for (const { result, ops } of [evaluation, build]) {
      assert.equal(result.ok, false);
      assert.equal(result.stage, "verify");
      assert.ok(!ops?.length);
    }
    assert.deepEqual([evaluation.result.verification.issues[0].code, build.result.code],
      ["VAR_OUT_OF_RANGE", "VAR_OUT_OF_RANGE"]);
    assert.deepEqual(build.result.diagnostics, diagnostics);
    assert.equal(build.result.error, diagnostics[0].message);
  });
}

for (const [tool, input] of [
  [cadMod.cadInspectBrepTool, stepText => ({ stepText })],
  [cadMod.cadImportDrawingTool, textContent => ({ format: "step", textContent })],
]) test("R11 B5 STEP enumerations cannot consume adjacent records: " + tool.name, async t => {
  withKernel(t);
  const readStep = name => readFileSync(path.join(PLUGIN_ROOT, "../../fixtures/step", name + ".step"), "utf8");
  for (const name of ["l_bracket_ap242", "l_bracket_ap214", "flanged_housing_shell_ap242", "stepped_shaft_revolve_ap242"]) {
    const step = readStep(name);
    const { result } = await tool.execute(input(step));
    assert.equal(result.ok, true, result.error);
    assert.equal((result.stepAst ?? result.metadata.document).entityCount, step.match(/^#\d+\s*=/gm).length);
  }
  const step = readStep("l_bracket_ap242");
  const broken = step.replace("#32,.T.);", "#32,.T);").replace("#19,.T.);", "#19,T.);");
  assert.match(broken, /#32,\.T\);\s*#18 = FACE_BOUND\('',#19,T\.\);/);
  const { result, ops } = await tool.execute(input(broken));
  assert.equal(result.ok, false, "accepted entity count: " + (result.stepAst ?? result.metadata?.document)?.entityCount);
  assert.match(result.error, /malformed STEP enumeration token/);
  assert.ok(!ops?.length);
});

for (const tool of [cadMod.cadProjectViewsTool, cadMod.cadInspectBrepTool]) {
  test("R11 B6 flat mesh schema agrees with runtime: " + tool.name, async t => {
    withKernel(t);
    const { ai } = parseYaml(readFileSync(path.join(PLUGIN_ROOT, "biubiu.plugin.yaml"), "utf8"));
    const validate = new Ajv().compile(ai.mcpTools.find(entry => entry.name === tool.name).inputSchema);
    const box = cadMod.buildSolidViaWasm({ features: boxFeature });
    const { vertices, indices } = box;
    const invalid = {
      short: { vertices: [0, 1, 2, 3], indices: [0, 1, 2, 3] },
      nullVertices: { vertices: Array(12).fill(null), indices },
      stringIndices: { vertices, indices: Array(12).fill("a") },
      positionsOnly: { positions: vertices, indices },
      fractionalIndex: { vertices, indices: [0.5, ...indices.slice(1)] },
      negativeIndex: { vertices, indices: [-1, ...indices.slice(1)] },
      badNormals: { ...box, normals: Array(12).fill(null) },
    };
    const accepted = [];
    for (const [label, solid] of Object.entries(invalid)) {
      if (validate({ solid })) accepted.push("schema: " + label);
      const { result } = await tool.execute({ solid });
      if (result.ok !== false || !result.error) accepted.push("runtime: " + label);
    }
    for (const solid of [box, { vertices, indices }]) {
      assert.equal(validate({ solid }), true, JSON.stringify(validate.errors));
      const { result } = await tool.execute({ solid });
      assert.equal(result.ok, true, result.error);
    }
    assert.deepEqual(accepted, []);
  });
}

function r12Mesh({ result, ops }) {
  assert.equal(result.ok, true, JSON.stringify(result.verification?.issues ?? result.error));
  const mesh = result.solid ?? asNode(ops[0]).props.solid;
  assert.equal(mesh.isWatertight, true);
  return mesh;
}

const r12Size = ({ bbox }) => bbox.max.map((x, i) => +(x - bbox.min[i]).toFixed(4));
const r12Box = { kind: "box", width: 10, depth: 10, height: 10, center: [5,5,5] };

for (const plane of ["XY", "XZ", "YZ"]) {
  for (const [op, volume] of [["subtract", 960], ["intersect", 40], ["union", 1008]]) {
    test("R12 B1 sketch boolean " + plane + " " + op, async t => {
      withKernel(t);
      for (const field of ["booleanOp", "operation"]) {
        const ast = documentWith([r12Box, { kind: "extrude", sketchId: "s", depth: 12, [field]: op }]);
        ast.sketches.push({ id: "s", plane, constraints: [], entities: [
          { kind: "rect", id: "r", origin: { x: 2, y: 2 }, width: 2, height: 2 },
        ] });
        const evaluation = await cadMod.cadEvalTool.execute({ ast });
        assert.equal(+r12Mesh(evaluation).volumeMm3.toFixed(6), volume);
        const { features } = asNode(evaluation.ops[0]).props;
        assert.equal(features[1][field], op);
        if (plane !== "XY") assert.equal(field in features[1].target, false);
        const replay = await cadMod.cadBuildSolidTool.execute({ features });
        assert.equal(+r12Mesh(replay).volumeMm3.toFixed(6), volume);
      }
    });
  }
}

for (const unit of ["cm", "mm"]) {
  test("R12 B2 scalar direction condition in " + unit, async t => {
    withKernel(t);
    const target = unit === "cm" ? { kind: "box", width: 2, depth: 1, height: 0.8 }
      : { kind: "box", width: "2cm", depth: 10, height: 8 };
    const axis = [1, 0, unit === "cm" ? "$w < 3 ? 1 : 0" : "$w < 3cm ? 1 : 0"];
    const responses = await r10Solids([{ kind: "rotate", target, axis,
      angleDeg: unit === "cm" ? 90 : "1.5707963267948966rad" }], unit, widthCm);
    for (const response of responses) assert.deepEqual(r12Size(r12Mesh(response)), [21.0711, 19.799, 21.0711]);
  });
}

test("R12 B2 nested direction aliases and spline degree resolve lengths but not scalar results", () => {
  const expr = "$w < 3 ? 1 : 0";
  const keys = ["axis", "dir", "direction", "normal", "planeNormal", "plane_normal", "sectionNormal", "section_normal", "xAxis"];
  const target = { kind: "box", ...Object.fromEntries(keys.map(k => [k, [{ x: expr, y: 0, z: 1 }]])) };
  const doc = normalizeDocumentToMm({ ...documentWith([{ kind: "rotate", target }]), unit: "cm", variables: widthCm,
    sketches: [{ id: "s", plane: "XY", constraints: [], entities: [{ kind: "spline", id: "p", controlPoints: [], degree: expr }] }] });
  const vars = evaluateVariables(doc.variables).values;
  for (const k of keys) assert.equal(resolveNumericParam(doc.features[0].target[k][0].x, vars), 1, k);
  assert.equal(resolveNumericParam(doc.sketches[0].entities[0].degree, vars), 1);
});

for (const attr of ["min=NaN", "max=Infinity", "max=-Infinity", "max=oops", "max=", 'min="   "']) {
  test("R12 B3 invalid param " + attr, async () => {
    const { result } = await cadMod.cadEvalTool.execute({ sourceCode: "param $a = 1 unit=rad " + attr });
    assert.equal(result.ok, false);
    assert.equal(result.stage, "parse");
  });
}

test("R12 B3 strict numeric attributes and distinct bound diagnostics", async () => {
  for (const prefix of ["layer l lineWeight=", "sheet s scale=",
    "dimension d linear anchors=[(0,0),(2,0)] textAt=(1,1) plus="]) {
    for (const bad of ["", '""', "NaN", "1e999", "oops", "0x10"]) assert.equal(parseCadDsl(prefix + bad).ok, false, prefix + bad);
  }
  const { result } = await cadMod.cadEvalTool.execute({ sourceCode: "param $a = 1 unit=rad min=2 max=1" });
  assert.equal(result.verification.issues[0].code, "VAR_OUT_OF_RANGE");
});

const r12Seed = { id: "seed", kind: "box", width: 1, depth: 1, height: 1, center: [4,0,0] };
for (const [descriptor, expected] of [
  [{ kind: "pattern_circular", count: 2, axis: [0,0,1], angleDeg: 180 }, [2,2,0]],
  [{ kind: "pattern_linear", count: 2, dir: [0,2,0], spacing: 6 }, [4,3,0]],
  [{ kind: "mirror", plane: "YZ" }, [-4,0,0]],
]) test("R12 B4 inline and referenced " + descriptor.kind, async t => {
  withKernel(t);
  const inline = [{ ...descriptor, target: r12Seed }];
  const referenced = [r12Seed, { ...descriptor, id: "result", dependsOn: ["seed"], targetFeatureId: "seed" }];
  for (const features of [inline, referenced]) {
    for (const response of await r10Solids(features, "mm")) {
      const mesh = r12Mesh(response);
      assert.deepEqual(mesh.centroid.map(x => Math.round(x * 1e6) / 1e6 || 0), expected);
      assert.equal(+mesh.volumeMm3.toFixed(6), descriptor.kind === "mirror" ? 1 : 2);
    }
  }
});

test("R12 B4 circular aliases validate even a single instance; invalid spacing and normals fail closed", async t => {
  withKernel(t);
  const circular = { op: "circularPattern", target: r12Seed, axis: [0,0,1], count: 1 };
  for (const key of ["angleDeg", "angle_deg", "angle", "totalAngleDeg", "total_angle_deg"]) {
    for (const angle of [0, 361, -361, Infinity]) {
      for (const { result } of await r10Solids([{ ...circular, [key]: angle }], "mm")) assert.equal(result.ok, false, key);
    }
  }
  for (const patch of [{ dir: [0,0,0] }, { spacing: 0 }, { spacing: Infinity }, { dir: [0,NaN,0] }]) {
    const feature = { kind: "linearPattern", target: r12Seed, count: 1, spacing: 1, dir: [1,0,0], ...patch };
    for (const { result } of await r10Solids([feature], "mm")) assert.equal(result.ok, false);
  }
  for (const { result } of await r10Solids([{ kind: "mirror", target: r12Seed, plane: "ZZ" }], "mm")) assert.equal(result.ok, false);
});

test("R12 B4 extrusion aliases and explicit boolean references use the same operands in both tools", async t => {
  withKernel(t);
  for (const descriptor of [{ op: "extrude", depth: 12 }, { kind: "extrude", height: 12 }]) {
    const cutter = { ...descriptor, id: "cut", dependsOn: [], outer: holeLoop };
    for (const response of await r10Solids([{ ...r12Box, id: "stock" }, cutter,
      { kind: "boolean", id: "finish", dependsOn: [], booleanOp: "subtract", targetFeatureId: "stock", toolFeatureIds: ["cut"] }], "mm")) {
      assert.equal(+r12Mesh(response).volumeMm3.toFixed(6), 960);
    }
  }
});

const r12Features = [
  "extrude x from=s depth=15", "revolve x from=s", "sweep x from=s path=s", "loft x profiles=[s,s]",
  "boolean x op=subtract target=e tools=[e]", "pattern_linear x target=e", "pattern_circular x target=e",
  "mirror x target=e plane=YZ", "fillet x target=e", "chamfer x target=e", "shell x target=e", "draft x target=e",
  ...["import_step","export_step","import_iges","export_iges"].map(kind => kind + ' x file="part.ext"'),
];
for (const line of r12Features) test("R12 B5 suppression round trip " + line.split(" ")[0], async t => {
  withKernel(t);
  const source = "sketch s { rect r (0,0) (10,10) }\nextrude e from=s depth=5\n" + line;
  const parsed = parseCadDsl(source);
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  parsed.document.features[1].suppressed = true;
  const sourceCode = formatCadDsl(parsed.document);
  const mesh = r12Mesh(await cadMod.cadEvalTool.execute({ sourceCode }));
  assert.equal(+mesh.volumeMm3.toFixed(6), 500);
  assert.deepEqual(r12Size(mesh), [10,10,5]);
  assert.equal(parseCadDsl(sourceCode).document.features[1].suppressed, true);
  assert.equal(parseCadDsl(source + " suppressed=maybe").ok, false);
});

test("R12 B5 strict op and spaced expressions survive DSL formatting", () => {
  for (const line of r12Features.slice(0,4)) {
    const doc = parseCadDsl(line).document;
    doc.features[0].booleanOp = "subtract";
    assert.equal(parseCadDsl(formatCadDsl(doc)).document.features[0].booleanOp, "subtract");
    assert.equal(parseCadDsl(line + " op=maybe").ok, false);
  }
  const expr = "$n + 1";
  const p = { x: 0, y: 0 };
  const doc = documentWith([
    { kind: "extrude", sketchId: "s", depth: expr, thickness: expr },
    { kind: "pattern_linear", targetFeatureId: "f0", spacing: expr, count: expr },
    { kind: "fillet", targetFeatureId: "f1", radius: expr, distance: expr, angleDeg: expr },
  ]);
  doc.sketches.push({ id: "s", plane: "XY", layer: "A B", constraints: [
    { id: "c", kind: "angle", refs: ["a","b"], value: expr },
  ], entities: [
    { kind: "arc", id: "a", center: p, radius: expr, startAngleDeg: expr, endAngleDeg: expr },
    { kind: "text", id: "b", position: p, content: "abc", heightMm: expr, rotationDeg: expr },
    { kind: "polyline", id: "c", closed: false, vertices: [{ ...p, bulge: expr }, { x: 4, y: 3 }] },
  ] });
  doc.dimensions = [{ id: "d", kind: "linear", anchorPoints: [p,p], textPos: p, value: expr }];
  const formatted = formatCadDsl(doc);
  const parsed = parseCadDsl(formatted);
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  const { features: [e,l,f], sketches: [s], dimensions: [d] } = parsed.document;
  assert.equal(s.layer, "A B");
  const [a,b,c] = s.entities;
  for (const field of [e.depth,e.thickness,l.spacing,l.count,f.radius,f.distance,f.angleDeg,
    s.constraints[0].value,a.radius,a.startAngleDeg,a.endAngleDeg,b.heightMm,b.rotationDeg,c.vertices[0].bulge,d.value]) {
    assert.equal(resolveNumericParam(field, { n: 3 }), 4);
  }
  assert.equal(formatCadDsl(parsed.document), formatted);
});

for (const tool of [cadMod.cadProjectViewsTool, cadMod.cadInspectBrepTool]) {
  test("R12 B6 deprecated positions alongside valid mesh: " + tool.name, async t => {
    withKernel(t);
    const { ai } = parseYaml(readFileSync(path.join(PLUGIN_ROOT, "biubiu.plugin.yaml"), "utf8"));
    const validate = new Ajv().compile(ai.mcpTools.find(entry => entry.name === tool.name).inputSchema);
    const mesh = cadMod.buildSolidViaWasm({ features: boxFeature });
    const accepted = [];
    for (const positions of [[0,1,2], [], null, undefined]) {
      const solid = { ...mesh, positions };
      if (positions !== undefined && validate({ solid })) accepted.push("schema " + positions);
      if ((await tool.execute({ solid })).result.ok !== false) accepted.push("runtime " + positions);
      try { cadMod.cadMeshToRustMesh(solid); accepted.push("bridge " + positions); } catch (err) { assert.match(String(err), /positions/); }
    }
    assert.deepEqual(accepted, []);
    // Draft-07 cannot express length % 3 for an unbounded flat array. Enforce it at the bridge.
    const malformed = { ...mesh, vertices: [...mesh.vertices, 0] };
    assert.throws(() => cadMod.cadMeshToRustMesh(malformed), /divisible by 3/);
    assert.equal((await tool.execute({ solid: malformed })).result.ok, false);
  });
}

for (const line of [
  "revolve tool from=a axis=(1,0,0)",
  "loft tool profiles=[a,b]",
  "sweep tool from=a path=rail",
]) test("R12 B1 sequential intersect on " + line.split(" ")[0], async t => {
  withKernel(t);
  const source = "sketch a { rect a (1,0) (1,2) }\nsketch b plane=XY offset=4 { rect b (1,0) (1,2) }\n" +
    "sketch rail plane=XZ { line path (0,0) (0,4) }\n" + line;
  const parsed = parseCadDsl(source);
  assert.equal(parsed.ok, true);
  const expected = r12Mesh(await cadMod.cadEvalTool.execute({ ast: parsed.document })).volumeMm3;
  const stock = { ...r12Box, id: "stock", center: [0,0,0], dependsOn: [] };
  const tool = { ...parsed.document.features[0], booleanOp: "intersect" };
  const result = await cadMod.cadEvalTool.execute({ ast: { ...parsed.document, features: [stock, tool] } });
  for (const response of [result, await cadMod.cadBuildSolidTool.execute({ features: asNode(result.ops?.[0]).props.features })]) {
    assert.ok(Math.abs(r12Mesh(response).volumeMm3 - expected) < 1e-6);
  }
});

test("R12 B2 drawing ratios preserve lengths in sheet and view scale conditions", () => {
  const scale = "$w < 3 ? 0.5 : 1";
  const { sheets, variables } = normalizeDocumentToMm({ ...documentWith([]), unit: "cm", variables: widthCm,
    sheets: [{ id: "page", size: "A3", scale, views: [{ kind: "front", scale }, { kind: "top", scale: "1:2" }] }] });
  for (const expr of [sheets[0].scale, sheets[0].views[0].scale]) {
    assert.equal(resolveNumericParam(expr, evaluateVariables(variables).values), 0.5);
  }
  assert.equal(sheets[0].views[1].scale, "1:2");
});

test("R12 B4 forward references follow the same feature order in both tools", async t => {
  withKernel(t);
  const pattern = { kind: "pattern_circular", id: "result", targetFeatureId: "seed", count: 2, angleDeg: 180 };
  for (const response of await r10Solids([pattern, { ...r12Seed, dependsOn: [] }], "mm")) {
    const mesh = r12Mesh(response);
    assert.ok(mesh.centroid.every((x, i) => Math.abs(x - [2,2,0][i]) < 1e-6));
  }
});

test("R12 B5 sheet scale expressions round trip without weakening numeric parsing", () => {
  const sheet = { id: "s", size: "A3", scale: "$factor / 2", views: [{ kind: "front" }] };
  const source = formatCadDsl({ ...documentWith([]), sheets: [sheet] });
  const parsed = parseCadDsl(source);
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  assert.equal(resolveNumericParam(parsed.document.sheets[0].scale, { factor: 1 }), 0.5);
  assert.equal(parseCadDsl("sheet s scale=($factor + )").ok, false);
});

const r13Stock = { id: "stock", kind: "box", width: 10, depth: 10, height: 10, dependsOn: [] };
const r13Cut = { id: "cut", kind: "box", width: 2, depth: 2, height: 12, dependsOn: ["stock"], booleanOp: "subtract" };
const r13Sketch = "param $n = 5\nsketch s { rect r (0,0) (10,10) }\n";
const r13Solid = r13Sketch + "extrude e from=s depth=5";

async function r13Stl(op) {
  const { content } = await cadMod.cadStlExporter.exportDocument({ document: { children: [asNode(op)] } });
  const stl = Buffer.from(content);
  assert.equal(stl.length, 84 + 50 * stl.readUInt32LE(80));
  let volume6 = 0, maxZ = -Infinity;
  for (let i = 84; i < stl.length; i += 50) {
    const [a,b,c,d,e,f,g,h,j] = Array.from({ length: 9 }, (_, k) => stl.readFloatLE(i + 12 + 4*k));
    volume6 += a*(e*j-f*h) - b*(d*j-f*g) + c*(d*h-e*g);
    maxZ = Math.max(maxZ,c,f,j);
  }
  return { volume: Math.abs(volume6)/6, maxZ };
}

test("R13 P1-01 forward dependsOn orders both meshes and binary STL", async t => {
  withKernel(t);
  for (const response of await r10Solids([r13Cut,r13Stock], "mm")) {
    assert.equal(+r12Mesh(response).volumeMm3.toFixed(6), 960);
    const stl = await r13Stl(response.ops[0]);
    assert.deepEqual({ volume: +stl.volume.toFixed(6), maxZ: stl.maxZ }, { volume: 960, maxZ: 5 });
  }
});

for (const [code,second] of [
  ["DAG_MISSING_DEP", { ...r13Cut, dependsOn: ["missing"] }],
  ["DAG_CYCLE", { ...r13Cut, dependsOn: ["cut"] }],
  ["DAG_DUPLICATE_ID", r13Stock],
]) test("R13 P1-01 identical verification diagnostics " + code, async t => {
  withKernel(t);
  const results = (await r10Solids([r13Stock,second], "mm")).map(r => r.result);
  assert.deepEqual(results.map(r => [r.ok,r.stage,r.code]), Array(2).fill([false,"verify",code]));
  assert.deepEqual(results[0].diagnostics,results[1].diagnostics);
  assert.equal(results[1].error,results[1].diagnostics[0].message);
});

test("R13 P1-01 malformed dependencies and partially anonymous graphs fail closed", async t => {
  withKernel(t);
  const invalid = [];
  for (const fields of [{ dependsOn: "x" }, { dependsOn: [" "] }, { targetFeatureId: 1 },
    { toolFeatureIds: [] }, { toolFeatureIds: [""] }, { id: " ", dependsOn: ["stock"] }]) {
    const features = [r13Stock,{ ...r13Cut, ...fields }];
    if ((await cadMod.cadBuildSolidTool.execute({ features })).result.error !== "INVALID_INPUT") invalid.push(fields);
  }
  const features = [boxFeature, r13Cut];
  assert.equal((await cadMod.cadBuildSolidTool.execute({ features })).result.error,"INVALID_INPUT");
  assert.deepEqual(invalid,[]);
});

for (const line of ["extrude e from=s depth=$n + 1","extrude e from=s depth=5 suppressed = true",
  "extrude e from=s depth=5 suppressed = maybe","param $a = 1 min = NaN","param $a = 1 foo=2",
  "extrude e from=s depth = 5","extrude e from=s depth=5 typo=true","param $a = 1 max="]) {
  test("R13 P1-02 reject " + line, async t => {
    withKernel(t);
    const sourceCode = r13Sketch + line;
    const { result } = await cadMod.cadEvalTool.execute({ sourceCode });
    assert.deepEqual([parseCadDsl(sourceCode).ok,result.ok,result.stage],[false,false,"parse"]);
  });
}

test("R13 P1-02 exact positional arity throughout the grammar", () => {
  const invalid = ["unit mm","standard ISO","layer L","sheet S","corridor C width=1",
    "turning_circle c (0,0) diameter=4","dimension d linear anchors=[(0,0),(1,0)] textAt=(0,2)",
    ...r12Features,"box b width=1 depth=1 height=1","section_cut f target=b plane=XY distance=2",
    "gdt g position tolerance=1 at=(1,1)"].map(s => s + " extra");
  invalid.push("sketch s extra { point a (0,0) }");
  for (const s of ["point a (0,0)", "line l (1,0) (0,1)", "rect r (0,0) (1,1)", "circle c (1,1) r=2",
    "arc a (0,0) r=1 start=0 end=10", 'text t (0,0) "A"', "constrain horizontal (l)", "constrain horizontal l",
    "polyline p (1,1) (2,2)", "ellipse e (0,0) rx=1 ry=2", "spline s (1,1) (2,2)"]) {
    invalid.push("sketch s { " + s + " extra }");
  }
  assert.deepEqual(invalid.filter(line => parseCadDsl(line).ok),[]);
});

test("R13 P1-02 grouped or quoted scalar remains a 600 mm3 solid", async t => {
  withKernel(t);
  for (const depth of ["($n + 1)", '"$n + 1"']) {
    const sourceCode = r13Sketch + "extrude e from=s depth=" + depth;
    assert.equal(parseCadDsl(sourceCode).ok,true);
    assert.equal(+r12Mesh(await cadMod.cadEvalTool.execute({ sourceCode })).volumeMm3.toFixed(6),600);
  }
});

function r13Validator(tool) {
  const { ai } = parseYaml(readFileSync(path.join(PLUGIN_ROOT,"biubiu.plugin.yaml"),"utf8"));
  return new Ajv().compile(ai.mcpTools.find(item => item.name === tool.name).inputSchema);
}

for (const tool of [cadMod.cadEvalTool,cadMod.cadBuildSolidTool]) {
  test("R13 P1-03 Ajv and runtime suppression " + tool.name, async t => {
    withKernel(t);
    const validate = r13Validator(tool), failures = [];
    const input = features => tool === cadMod.cadEvalTool ? { ast: documentWith(features) } : { features };
    for (const suppressed of ["false","maybe",0,1,{}]) {
      const args = input([r13Stock,{ ...r13Cut,suppressed }]);
      if (validate(args)) failures.push(["schema",suppressed]);
      if ((await tool.execute(args)).result.ok !== false) failures.push(["runtime",suppressed]);
    }
    for (const suppressed of [true,false]) {
      const args = input([r13Stock,{ ...r13Cut,suppressed }]);
      assert.equal(validate(args),true,JSON.stringify(validate.errors));
      assert.equal(+r12Mesh(await tool.execute(args)).volumeMm3.toFixed(6),suppressed ? 1000 : 960);
    }
    assert.deepEqual(failures,[]);
  });

  test("R14 P1-01 nested operands " + tool.name, async t => {
    withKernel(t);
    const validate = r13Validator(tool);
    const failures = [];
    for (const [key, suppressed] of [["a","false"],["b","false"],["target","false"],["target","maybe"],["target.a.b","false"]]) {
      const pair = { kind:"subtract",a:r13Stock,b:r13Cut };
      const nested = key === "target.a.b" ? { kind:"translate",offset:[1,0,0],target:{...pair,a:pair} }
        : key === "target" ? { kind:"translate",target:r13Stock,offset:[1,0,0] } : pair;
      const args = tool === cadMod.cadEvalTool ? { ast: documentWith([nested]) } : { features:[nested] };
      assert.equal(validate(args),true,JSON.stringify(validate.errors));
      const path = key.split("."), leaf = path.pop();
      const parent = path.reduce((node,k) => node[k],nested);
      parent[leaf] = { ...parent[leaf], suppressed };
      const bad = tool === cadMod.cadEvalTool ? { ast: documentWith([nested]) } : { features:[nested] };
      if (validate(bad)) failures.push(["Ajv",key,suppressed]);
      if ((await tool.execute(bad)).result.ok !== false) failures.push(["runtime",key,suppressed]);
      assert.throws(() => cadMod.buildSolidViaWasm({ features:[nested] }),/suppressed/);
    }
    assert.deepEqual(failures,[]);
  });
}

test("R14 P1-01 Ajv and runtime validate drawing flags", async t => {
  withKernel(t);
  const validate = r13Validator(cadMod.cadEvalTool), failures = [];
  for (const [path,keys] of Object.entries({
    sketches:["expectedClosed"], "sketches.entities":["closed","construction"],
    "blocks.entities":["construction","closed"],solidMetrics:["isWatertight"],
    sheets:["showHiddenLines","showCenterlines","showCenterLines"],
    "sheets.views":["showHiddenLines","showCenterlines","showCenterLines"],
    layers:["visible","locked","printable"], corridors:["accessible"], gdtFrames:["diameterZone"],
  })) for (const key of keys) {
    const ast = parseCadDsl(r13Solid + "\nsheet sh\nlayer L\ncorridor c width=2000").document;
    ast.gdtFrames = [{ id:"g", characteristic:"position", toleranceValueMm:1, datums:[], position:point(0,0) }];
    ast.blocks = [{ id:"b",name:"B",basePoint:point(0,0),entities:[{kind:"point",id:"p",p:point(1,2)}] }];
    ast.solidMetrics = [{featureId:"e",isWatertight:true,volumeMm3:500,areaMm2:400}];
    assert.equal(validate({ ast }),true,JSON.stringify(validate.errors));
    path.split(".").reduce((obj,k) => obj[k][0],ast)[key] = "false";
    if (validate({ ast })) failures.push("schema "+path+"."+key);
    if ((await cadMod.cadEvalTool.execute({ ast })).result.ok !== false) failures.push("runtime "+path+"."+key);
  }
  assert.deepEqual(failures,[]);
});

function r13RoundTrip(ast) {
  const parsed = parseCadDsl(formatCadDsl(ast));
  assert.equal(parsed.ok,true,JSON.stringify(parsed.errors));
  return parsed.document;
}

const r13View = { id:"v",kind:"front",scale:"1:2",showHiddenLines:false,showCenterlines:false };
const r13Sheet = { id:"sh",name:"Drawing",size:"A3",orientation:"landscape",scale:"1:1",views:[r13View] };
test("R13 P1-04 sheet and per-view overrides survive real DXF/DWG projection", async t => {
  withKernel(t);
  const ast = r13RoundTrip({ ...parseCadDsl(r13Solid).document,sheets:[r13Sheet] });
  const { ops,result } = await cadMod.cadEvalTool.execute({ ast });
  assert.equal(result.ok,true,JSON.stringify(result));
  for (const exporter of drawingExporters) {
    const { entities } = await checkedDrawing(exporter,ops[0]);
    const xs = entities.flatMap(e => [e.start[0],e.end[0]]);
    assert.equal(Math.max(...xs)-Math.min(...xs),5);
    assert.deepEqual([...new Set(entities.map(e => e.layer))],["VISIBLE"]);
  }
});

test("R13 P1-04 sheet aliases, IDs, title block, lists and grouped scales", () => {
  const sheet = { ...r13Sheet,standard:"GB",projection:"third_angle",showHiddenLines:true,showCenterLines:false,
    titleBlock:{ partNumber:"Part #42" },views:[r13View,{id:"t",kind:"top",sectionLabel:'A, "B" ]'},
      {id:"r",kind:"right",scale:0.5,showCenterLines:true},{id:"l",kind:"left",scale:"($factor / 2)"}] };
  assert.deepEqual(r13RoundTrip({ ...documentWith([]),sheets:[sheet] }).sheets[0],sheet);
  for (const attr of ["viewScales=[1,2]","viewHidden=[maybe]","viewLabels=[]","viewCenter=[true,false]"]) {
    assert.equal(parseCadDsl("sheet sh views=[front] "+attr).ok,false);
  }
});

test("R13 P1-04 annotated tolerance survives DXF and DWG", async t => {
  withKernel(t);
  const dim = { ...linear20, textOverride:"4X <> THRU", textHeightMm:3, standard:"ISO",
    viewId:"v", tolerance:{plusMm:0.015,minusMm:0.003} };
  const ast = r13RoundTrip({ ...documentWith([]),dimensions:[dim] });
  const { ops,result } = await cadMod.cadEvalTool.execute({ ast });
  assert.equal(result.ok,true,JSON.stringify(result));
  for (const exporter of drawingExporters) {
    const { entities } = await checkedDrawing(exporter,ops[0]);
    assert.equal(entities[0].text,"4X <> THRU +0.015/-0.003");
  }
  assert.deepEqual(ast.dimensions[0],dim);
});

for (const feature of [
  { kind:"box",width:1,depth:2,height:3 },{ kind:"cylinder",radius:1,height:2 },
  { kind:"cone",rBottom:3,rTop:1,height:2 },{ kind:"sphere",radius:5 },
  { kind:"section_cut",targetFeatureId:"seed",plane:"XZ",distance:2 },
]) test("R13 P2-01 round trip " + feature.kind, () => {
  for (const suppressed of [true,false]) {
    const ast = documentWith([{ ...feature,booleanOp:"subtract",dependsOn:["seed"],suppressed }]);
    assert.deepEqual(r13RoundTrip(ast).features,ast.features);
  }
});

test("R13 P2-01 ellipse, spline, sketch and layer flags", () => {
  const ast = documentWith([]);
  ast.layers.push({ id:"L",name:"L",visible:false,locked:true,printable:false });
  ast.sketches.push({ id:"s",plane:"XY",expectedClosed:false,constraints:[],entities:[
    { id:"e",kind:"ellipse",center:point(1,2),rx:4,ry:2,rotationDeg:15,construction:false,layer:"L" },
    { id:"s1",kind:"spline",controlPoints:[point(0,0),point(1,1),point(2,0)],degree:2,closed:false,construction:true },
  ] });
  const parsed = r13RoundTrip(ast);
  assert.deepEqual(parsed.sketches,ast.sketches);
  assert.deepEqual(parsed.layers,ast.layers);
});

test("R13 P2-01 unsupported geometry never silently vanishes", () => {
  for (const kind of ["mesh","translate","rotate","union","subtract","intersect","linearPattern","linear_pattern","circularPattern","circular_pattern"]) {
    assert.throws(() => formatCadDsl(documentWith([{ kind }])),new RegExp('Cannot format raw feature kind "' + kind + '" as CAD DSL'));
  }
  for (const key of ["blocks","blockInserts","hatches"]) assert.throws(() => formatCadDsl({ ...documentWith([]),[key]:[{}] }),new RegExp(key));
  for (const option of [{size:{widthMm:20,heightMm:30}},{marginsMm:{left:1,right:1,top:1,bottom:1}}]) {
    assert.throws(() => formatCadDsl({ ...documentWith([]),sheets:[{ ...r13Sheet,...option }] }));
  }
  for (const sketch of [{ plane:{} },{ plane:"XY",entities:[{kind:"unknown"}] }]) {
    assert.throws(() => formatCadDsl({ ...documentWith([]),sketches:[{ id:"s",entities:[],constraints:[],...sketch }] }));
  }
});

const r14Stock = { kind:"box",width:10,height:10,depth:10 };
const r14Cut = { kind:"box",width:2,height:12,depth:2 };
const r14Off = { ...r14Cut,suppressed:true };
const r14Boolean = { id:"finish",kind:"boolean",dependsOn:[],booleanOp:"subtract",targetFeatureId:"stock",toolFeatureIds:["cut"] };

async function r14Volumes(features, volume) {
  for (const response of await r10Solids(features,"mm")) {
    assert.equal(+r12Mesh(response).volumeMm3.toFixed(6),volume);
    assert.equal(+(await r13Stl(response.ops[0])).volume.toFixed(6),volume);
  }
}

for (const op of ["subtract","intersect","union"]) {
  test("R14 P1-02 suppressed b: " + op, async t => {
    withKernel(t);
    await r14Volumes([{kind:op,a:r14Stock,b:r14Off}],1000);
  });
  test("R14 P1-02 suppressed a: " + op, async t => {
    withKernel(t);
    const features = [{kind:op,a:{...r14Stock,suppressed:true},b:r14Cut}];
    if (op === "union") return r14Volumes(features,48);
    for (const { result } of await r10Solids(features,"mm")) {
      assert.equal(result.ok,false);
      assert.match(result.error,/Target solid operand is suppressed/);
    }
  });
}

test("R14 P1-02 suppressed wrappers disappear from arrays, not empty solids", async t => {
  withKernel(t);
  const wrappers = ["translate","rotate","mirror","linearPattern","circularPattern"].map(kind => ({
    kind,target:r14Off,offset:[20,0,0],axis:[0,0,1],angleDeg:60,count:2,step:[20,0,0],
  }));
  wrappers.push({ kind:"union",a:r14Off,b:r14Off });
  await r14Volumes([...wrappers,r14Stock],1000);
  assert.throws(() => cadMod.buildSolidViaWasm({features:wrappers}),/At least one solid feature/);
  assert.throws(() => cadMod.buildSolidViaWasm({features:r14Off}),/At least one solid feature/);
});

test("R14 P1-02 referenced suppressed tool vs suppressed target vs missing operand",async t => {
  withKernel(t);
  await r14Volumes([r13Stock,{...r13Cut,suppressed:true},r14Boolean],1000);
  for (const {result} of await r10Solids([{...r13Stock,suppressed:true},r13Cut,r14Boolean],"mm")) {
    assert.equal(result.ok,false);
    assert.match(result.error,/Target solid operand is suppressed/);
  }
  for (const {result} of await r10Solids([r13Stock,{...r14Boolean,dependsOn:[]}],"mm")) {
    assert.equal(result.code,"DAG_MISSING_DEP");
  }
});

test("R14 P1-03 off-stock cutter survives DSL, meshes and binary STL",async t => {
  withKernel(t);
  const doc = r13RoundTrip(documentWith([r13Stock,{...r13Cut,center:[20,0,0]}]));
  await r14Volumes(doc.features,1000);
  assert.deepEqual(doc.features[1].center,[20,0,0]);
});

test("R14 P1-03 primitive centers are lengths, tessellation counts are dimensionless",() => {
  const features = [
    {kind:"cylinder",radius:2,height:3}, {kind:"cone",rBottom:2,rTop:1,height:4}, {kind:"sphere",radius:3},
  ].map(f => ({...f,center:[2,1,-3],segments:32}));
  features.push({kind:"revolve",sketchId:"s",segments:24,angleDeg:270});
  const doc = {...documentWith(features),unit:"cm"};
  const parsed = r13RoundTrip(doc);
  assert.deepEqual(parsed.features,doc.features);
  const normalized = normalizeDocumentToMm(parsed);
  for (const f of normalized.features.slice(0,3)) assert.deepEqual(f.center,[20,10,-30]);
  assert.deepEqual(normalized.features.map(f => f.segments),[32,32,32,24]);
});

test("R14 P1-03 reject unrepresentable feature properties and extrude conflicts",() => {
  for (const key of ["offset","planePoint","planeNormal","profile","outer","holes","z0","target","a","b","segments","center","customProp"]) {
    const ast = parseCadDsl(r13Solid).document;
    ast.features[0][key] = key === "z0" ? 5 : [1,2,3];
    assert.throws(() => formatCadDsl(ast),new RegExp('Cannot losslessly format property "' + key + '"'));
  }
  const ast = parseCadDsl(r13Solid).document;
  ast.features[0].height = 7;
  assert.throws(() => formatCadDsl(ast),/height|depth/);
});

test("R14 P1-03 every formatted object refuses unknown properties",() => {
  const ast = parseCadDsl(r13Solid + "\nlayer L\ncorridor C width=20\nturning_circle t (1,1) diameter=5\ngdt g position tolerance=1 at=(1,1)").document;
  ast.sketches[0].constraints = [{id:"k",kind:"horizontal",refs:["r"]}];
  ast.dimensions = [{...linear20,tolerance:{plusMm:1}}];
  ast.sheets = [{...r13Sheet,titleBlock:{partNumber:"123"}}];
  formatCadDsl(ast);
  for (const path of ["","variables.n","layers.0","sketches.0","sketches.0.entities.0","sketches.0.entities.0.origin",
    "sketches.0.constraints.0","features.0","dimensions.0","dimensions.0.tolerance","dimensions.0.anchorPoints.0",
    "gdtFrames.0","corridors.0","turningCircles.0","sheets.0","sheets.0.views.0","sheets.0.titleBlock"]) {
    const bad = structuredClone(ast);
    const item = path ? path.split(".").reduce((o,k) => o[k],bad) : bad;
    item.customProp = 123;
    assert.throws(() => formatCadDsl(bad),/Cannot losslessly format property "customProp"/,path);
  }
});

for (const line of ["extrude e from=s depth=5 height=7","extrude e from=s depth=NaN height=7",
  "extrude e from=s sketch=s depth=5","revolve e from=s sketch=s","sweep e from=s sketch=s path=p",
  "sketch s offset=1 z=2 { point p (0,0) }","sketch s { circle c (0,0) r=5 radius=6 }",
  "sketch s { arc c (0,0) r=5 radius=6 start=0 end=90 }","sheet s origin=(1,1) origins=[(1,1)]",
  "sheet s showCenterlines=true showCenterLines=true","sheet s viewCenter=[true] viewCenterLines=[false]",
  ...["NaN","Infinity","+Infinity","-Infinity"].map(n => "extrude e from=s depth=" + n)]) {
  test("R14 P1-04 reject DSL " + line,() => assert.equal(parseCadDsl(line).ok,false));
}

for (const f of [
  {kind:"extrude",outer:outerProfile.outer,depth:5,height:7},
  {kind:"circularPattern",target:r14Stock,count:2,totalAngleDeg:180,angleDeg:90},
  {kind:"cone",rBottom:2,r_bottom:4,rTop:1,height:2},
  {kind:"revolve",profileRz:[[0,0],[2,0],[2,1]],profile_rz:[[0,0],[3,0],[3,1]]},
  {kind:"mirror",target:r14Stock,planePoint:[1,2,3],plane_point:[1,2,0]},
  {kind:"linearPattern",target:r14Stock,dir:[1,0,0],direction:[0,1,0],spacing:20,count:2},
  {...r14Stock,op:"sphere"}, {...r14Stock,booleanOp:"subtract",operation:"union"},
]) test("R14 P1-04 reject conflicting JSON " + JSON.stringify(f), async t => {
  withKernel(t);
  for (const {result} of await r10Solids([f],"mm")) assert.equal(result.ok,false);
  assert.throws(() => cadMod.buildSolidViaWasm({features:[{kind:"translate",target:f,offset:[1,0,0]}]}),/conflict/i);
});

test("R14 P1-04 reject conflicting drawing aliases and accept equivalent JSON vectors",async t => {
  withKernel(t);
  for (const view of [true,false]) {
    const sheet = structuredClone(r13Sheet);
    Object.assign(view ? sheet.views[0] : sheet,{showCenterlines:false,showCenterLines:true});
    const { result } = await cadMod.cadEvalTool.execute({ast:{...documentWith([r14Stock]),sheets:[sheet]}});
    assert.equal(result.ok,false);
  }
  await r14Volumes([{kind:"mirror",target:r14Stock,planeNormal:[0,0,1],plane_normal:[0,0,1]}],1000);
});

for (const tool of [cadMod.cadEvalTool,cadMod.cadBuildSolidTool]) {
  test("R14 P2-01 timeline identity " + tool.name, async t => {
    withKernel(t);
    const run = async features => (await tool.execute(tool === cadMod.cadEvalTool
      ? {ast:{...documentWith([]),features}} : {features})).result;
    const stock = {...r14Stock,id:"stock"};
    assert.equal((await run([stock,r14Cut])).ok,false);
    assert.equal((await run([r14Stock,{...r14Cut,id:" "}])).ok,false);
    assert.equal((await run([r14Stock,{...r14Cut,booleanOp:"subtract"}])).ok,true);
    for (const suppressed of [true,false]) {
      const result = await run([stock,{...stock,suppressed}]);
      assert.deepEqual([result.ok,result.stage,result.code],[false,"verify","DAG_DUPLICATE_ID"]);
    }
  });
}

const r15StockOff = { ...r13Stock, suppressed:true };
function r15Rejected(response) {
  assert.equal(response.result.ok,false);
  assert.equal(response.ops?.length ?? 0,0);
}

for (const tool of [cadMod.cadEvalTool,cadMod.cadBuildSolidTool]) {
  const input = features => tool === cadMod.cadEvalTool ? {ast:documentWith(features)} : {features};
  for (const booleanOp of ["subtract","intersect"]) {
    for (const previous of [[],[r15StockOff],[{...r13Stock,id:"other"},r15StockOff]]) {
      test("R15 B1 "+tool.name+" "+booleanOp+" invalid stock, preceding="+previous.length,async t => {
        withKernel(t);
        const cut = {...r13Cut,booleanOp,dependsOn:previous.length ? ["stock"] : []};
        r15Rejected(await tool.execute(input([...previous,cut])));
      });
    }
  }
  for (const id of ["cut suppressed=true","cut center=(20,0,0)"]) {
    test("R15 B2 "+tool.name+" injected ID "+id,async t => {
      withKernel(t);
      const args = input([r13Stock,{...r13Cut,id}]);
      const schema = r13Validator(tool)(args);
      const { result,ops } = await tool.execute(args);
      assert.deepEqual([schema,result.ok,ops?.length ?? 0],[false,false,0]);
    });
  }
}

test("R15 B1 direct array lowering cannot promote a cutter to a solid",async () => {
  const {normalizeSolidFeature} = await import("../dist/wasm-bridge.js");
  for (const operation of ["subtract","intersect"]) {
    assert.throws(() => normalizeSolidFeature([r15StockOff,{...r14Cut,operation}],{}),/suppressed or missing/);
  }
});

for (const id of ["cut suppressed=true","cut center=(20,0,0)"]) {
  test("R15 B2 formatter refuses injected ID "+id,() => {
    assert.throws(() => formatCadDsl(documentWith([r13Stock,{...r13Cut,id}])));
  });
}
test("R15 B2 unsafe references, variable names and reserved view slots",async t => {
  withKernel(t);
  for (const source of ['extrude e from="bad id" depth=1','sheet s views=[front] viewIds=["auto"]',
    'sheet s views=[front] viewSources=["bad id"]','sketch s { line a (0,0) (1,1); constrain fixed (bad id) }']) {
    assert.equal(parseCadDsl(source).ok,false,source);
  }
  const base = {...documentWith([r13Stock]),title:"Sheet #1",id:"part one"};
  assert.equal(r13RoundTrip(base).id,base.id);
  for (const fields of [
    {variables:{"bad-name":{value:1}}},
    {sheets:[{...r13Sheet,views:[{...r13View,id:"auto"}]}]},
    {sheets:[{...r13Sheet,views:[{...r13View,sourceFeatureId:"auto"}]}]},
    {sketches:[{id:"sk",plane:"XY",entities:[],constraints:[{kind:"fixed",id:"c",refs:["bad id"]}]}]},
  ]) {
    const ast = {...base,...fields};
    assert.throws(() => formatCadDsl(ast));
    r15Rejected(await cadMod.cadEvalTool.execute({ast}));
  }
});

for (const key of ["offset", Symbol("offset")]) test("R15 B6 hidden own key "+String(key),() => {
  const doc = documentWith([r13Stock]);
  Object.defineProperty(doc.features[0],key,{value:[1,2,3],enumerable:false});
  assert.throws(() => formatCadDsl(doc));
});

const r15Lines = "sketch s { line a (0,0) (10,0); line b (0,0) (0,10); constrain ";
for (const constraint of ["angle (a,b) value=30 valueDeg=90","angle (a,b) 30 valueDeg=90",
  "horizontal (a) value=1","distance (a) valueDeg=5","parallel (a,b) valueDeg=30"]) {
  test("R15 B3 reject "+constraint,() => assert.equal(parseCadDsl(r15Lines+constraint+" }").ok,false));
}
test("R15 B3 JSON angle aliases in cad_eval",async t => {
  withKernel(t);
  const ast = parseCadDsl(r15Lines+"angle (a,b) valueDeg=90 }").document;
  const c = ast.sketches[0].constraints[0];
  c.value = 90;
  assert.equal((await cadMod.cadEvalTool.execute({ast})).result.ok,true);
  c.value = 30;
  r15Rejected(await cadMod.cadEvalTool.execute({ast}));
  assert.throws(() => formatCadDsl(ast));
});
test("R15 B3 JSON angle aliases in cad_solve_sketch",async t => {
  withKernel(t);
  const c = {id:"c",kind:"angle",e1:"a",e2:"b",value:90,valueDeg:90};
  const sketch = {points:[{id:"p",x:0,y:0},{id:"q",x:10,y:0},{id:"r",x:0,y:10}],
    lines:[{id:"a",start:"p",end:"q"},{id:"b",start:"p",end:"r"}],constraints:[c]};
  assert.equal((await cadMod.cadSolveSketchTool.execute({sketch})).result.ok,true);
  c.value = 30;
  r15Rejected(await cadMod.cadSolveSketchTool.execute({sketch}));
  sketch.constraints = [{id:"c",kind:"horizontal",entity:"a",valueDeg:0}];
  r15Rejected(await cadMod.cadSolveSketchTool.execute({sketch}));
});

function r15Source(id) {
  return "param $w = 2\nbox stock width=10 depth=10 height=10\n"+
    "box small width=$w depth=2 height=2 center=(20,0,0)\n"+
    "box off width=1 depth=1 height=1 suppressed=true\n"+
    "sheet sh views=[front] scale=1:1 viewSources=["+id+"]";
}
for (const [id,width] of [["stock",10],["small",2]]) {
  test("R15 B4 "+id+" width survives DSL, SVG, real DXF and DWG reimport",async t => {
    withKernel(t);
    const sourceCode = r15Source(id);
    const ast = r13RoundTrip(parseCadDsl(sourceCode).document);
    assert.equal(ast.sheets[0].views[0].sourceFeatureId,id);
    for (const input of [{sourceCode},{ast}]) {
      const {result,ops} = await cadMod.cadEvalTool.execute(input);
      assert.equal(result.ok,true,JSON.stringify(result));
      for (const exporter of drawingExporters) {
        const {entities} = await checkedDrawing(exporter,ops[0]);
        const xs = entities.filter(e => e.layer === "VISIBLE").flatMap(e => [e.start[0],e.end[0]]);
        assert.equal(Math.max(...xs)-Math.min(...xs),width);
      }
      const {props} = asNode(ops[0]);
      assert.equal(visibleWidth((await compileSheet(props)).island.vectorPayload),width);
      assert.equal(props.viewFeatureBodies,undefined);
      assert.equal(cadMod.cadSheetCompiler.validateProps({...props,features:[],viewFeatureBodies:{}}).ok,false);
    }
  });
}
for (const id of ["missing","off"]) test("R15 B4 reject view source "+id,async t => {
  withKernel(t);
  const response = await cadMod.cadEvalTool.execute({sourceCode:r15Source(id)});
  r15Rejected(response);
  assert.ok(response.result.verification.issues.some(i => i.code === "VIEW_MISSING_SOURCE"));
});
test("R15 B4 sequential cut source is cumulative and not the cutter or final union",async t => {
  withKernel(t);
  const features = [r13Stock,r13Cut,{...r13Stock,id:"extra",center:[30,0,0]}];
  const ast = {...documentWith(features),sheets:[{...r13Sheet,views:[{id:"v",kind:"front",sourceFeatureId:"cut"}]}]};
  const {ops,result} = await cadMod.cadEvalTool.execute({ast});
  assert.equal(result.ok,true);
  assert.equal(visibleWidth((await compileSheet(asNode(ops[0]).props)).island.vectorPayload),10);
});
test("R15 B4 cad_project_views validates source IDs and requires actual source meshes",async t => {
  withKernel(t);
  const build = async f => (await cadMod.cadBuildSolidTool.execute({features:[f]})).result.solid;
  const solid = await build(r14Stock), small = await build(r14Cut);
  const tool = cadMod.cadProjectViewsTool, validate = r13Validator(tool);
  const args = sourceFeatureId => ({solid,viewSpecs:[{kind:"front",sourceFeatureId}]});
  assert.equal(validate(args("bad id")),false);
  r15Rejected(await tool.execute(args("small")));
  const input = {...args("small"),sourceSolids:{small}};
  assert.equal(validate(input),true);
  const { result } = await tool.execute(input);
  assert.equal(result.ok,true);
  assert.equal(visibleWidth(result.svg),2);
});

test("R15 B5 cad_eval schema and runtime reject dual inputs",async t => {
  withKernel(t);
  const input = {ast:documentWith([r13Stock]),sourceCode:r15Source("stock")};
  const schema = r13Validator(cadMod.cadEvalTool)(input);
  const {result,ops} = await cadMod.cadEvalTool.execute(input);
  assert.deepEqual([schema,result.ok,ops?.length ?? 0],[false,false,0]);
});

const r16Other = { ...r13Stock, id:"other", width:20, depth:20, height:20 };
const r16Wrapped = { id:"stock", dependsOn:[], kind:"translate", offset:[2,0,0], target:{...r14Stock,suppressed:true} };
for (const booleanOp of ["subtract","intersect"]) {
  for (const dependsOn of [["stock"],["other","stock"]]) {
    const cut = {...r13Cut,booleanOp,dependsOn};
    test("R16 direct suppressed dependency "+booleanOp+" "+dependsOn, t => {
      withKernel(t);
      for (const stock of [r15StockOff,r16Wrapped]) {
        assert.throws(() => cadMod.buildSolidViaWasm({features:[r16Other,stock,cut]}),/Target solid operand is suppressed/);
      }
    });
    for (const tool of [cadMod.cadEvalTool,cadMod.cadBuildSolidTool]) {
      test("R16 wrapped dependency "+tool.name+" "+booleanOp+" "+dependsOn, async t => {
        withKernel(t);
        for (const stock of [r16Wrapped,r15StockOff]) {
          const features = [r16Other,stock,cut];
          const response = await tool.execute(tool === cadMod.cadEvalTool ? {ast:documentWith(features)} : {features});
          r15Rejected(response);
          assert.match(response.result.error,/Target solid operand is suppressed/);
        }
      });
    }
  }
}
test("R16 direct named arrays validate dependency graph, retaining anonymous operands", t => {
  withKernel(t);
  const build = features => cadMod.buildSolidViaWasm({features});
  for (const invalid of [r13Stock,{...r13Cut,dependsOn:["cut"]},{...r13Cut,dependsOn:["missing"]},
    {...r13Cut,id:"bad id"},{...r13Cut,dependsOn:"stock"}]) assert.throws(() => build([r13Stock,invalid]));
  assert.equal(+build([r13Cut,r13Stock]).volumeMm3.toFixed(6),960);
  assert.equal(+build([r14Stock,{...r14Cut,operation:"subtract"}]).volumeMm3.toFixed(6),960);
});
test("R16 consumed boolean target cannot be an effectively suppressed union",async t => {
  withKernel(t);
  const stock = {id:"stock",kind:"union",a:r16Wrapped,b:r14Off,dependsOn:[]};
  for (const response of await r10Solids([stock,{...r13Cut,booleanOp:"union",dependsOn:[]},r14Boolean],"mm")) {
    r15Rejected(response);
    assert.match(response.result.error,/Target solid operand is suppressed/);
  }
});

const r16Box = "box stock width=10 depth=10 height=10\n";
for (const [pattern,id,width] of [[false,"stock",14],[true,"stock",14],[true,"p",44]]) {
  test("R16 live view "+id+" pattern="+pattern+" in SVG, DXF, DWG and BOM",async t => {
    withKernel(t);
    const sourceCode = r16Box + (pattern ? "pattern_linear p target=stock spacing=30 count=2\n" : "") +
      "sheet sh views=[front] scale=1:1 viewSources=["+id+"]";
    const {result,ops} = await cadMod.cadEvalTool.execute({sourceCode});
    assert.equal(result.ok,true,JSON.stringify(result));
    const op = JSON.parse(JSON.stringify(asNode(ops[0]))), root = op.props.features[0];
    assert.equal(root.id,"stock");
    assert.equal(op.props.features.filter(f => f.id === "stock").length,1);
    root.width = 14;
    assert.equal(visibleWidth((await compileSheet(asNode(op).props)).island.vectorPayload),width);
    for (const exporter of drawingExporters) {
      const {entities} = await checkedDrawing(exporter,op);
      const xs = entities.filter(e => e.layer === "VISIBLE").flatMap(e => [e.start[0],e.end[0]]);
      assert.equal(Math.max(...xs)-Math.min(...xs),width);
    }
    const {content} = await cadMod.cadBomCsvExporter.exportDocument({document:{children:[asNode(op)]}});
    assert.ok(content.includes((pattern ? 44 : 14)+".0\u00d710.0\u00d710.0,"+(pattern ? "2800.00" : "1400.00")),content);
    assert.equal(op.props.viewFeatureBodies,undefined);
    const stale = {...op.props,viewFeatureBodies:{[id]:r13Stock}};
    assert.equal(visibleWidth((await compileSheet(stale)).island.vectorPayload),width);
    assert.equal(cadMod.cadSheetCompiler.validateProps({...stale,features:[r16Other]}).ok,false);
  });
}
for (const value of ["10\nunit cm","10 unit=cm","10; unit cm","10 # comment","10 // comment","", "1 +",{},NaN,Infinity]) {
  test("R16 reject variable "+JSON.stringify(value)+" "+String(value).replace(/\n/g," "),() => {
    assert.throws(() => formatCadDsl({...documentWith([]),variables:{w:{value}}}));
  });
}
test("R16 refuse malformed bounds, units, scalar and vector expressions",() => {
  for (const attrs of [{unit:"invalid"},{min:NaN},{max:Infinity},{min:"1"}]) {
    assert.throws(() => formatCadDsl({...documentWith([]),variables:{w:{value:1,...attrs}}}));
  }
  for (const patch of [{width:"10\nunit cm"},{width:"1+"},{center:["1\n",0,0]}]) {
    assert.throws(() => formatCadDsl(documentWith([{...r13Stock,...patch}])));
  }
});
for (const field of ["variables","features","dependsOn"]) {
  for (const key of ["w",Symbol("extra")]) test("R16 reject hidden property "+field+" "+String(key),() => {
    const doc = documentWith([r13Stock]);
    const obj = field === "dependsOn" ? (doc.features[0].dependsOn = []) : doc[field];
    Object.defineProperty(obj,key,{value:{value:1},enumerable:typeof key === "symbol"});
    assert.throws(() => formatCadDsl(doc));
  });
}
test("R16 reject array holes, expandos, hidden indices and custom prototypes",() => {
  for (const dependsOn of [Array(1),Object.assign([],{extra:true}),
    Object.defineProperty([],"0",{value:"stock"}),new (class extends Array {})()]) {
    assert.throws(() => formatCadDsl(documentWith([{...r13Stock,dependsOn}])));
  }
});

const r17Pattern = {id:"p",kind:"pattern_linear",dependsOn:[],targetFeatureId:"stock",count:1,spacing:30};
async function r17View(op, width) {
  assert.equal(visibleWidth((await compileSheet(asNode(op).props)).island.vectorPayload),width);
  for (const exporter of drawingExporters) {
    const {entities} = await checkedDrawing(exporter,op);
    const xs = entities.filter(e => e.layer === "VISIBLE").flatMap(e => [e.start[0],e.end[0]]);
    assert.equal(Math.max(...xs)-Math.min(...xs),width);
  }
}
test("R17 P1-01 pattern consumes the cumulative cut, not the cutter",async t => {
  withKernel(t);
  const sourceCode = r16Box+"box cut width=2 depth=2 height=12 depends=[stock] op=subtract\n"+
    "pattern_linear p target=cut spacing=30 count=1\nsheet sh views=[front] scale=1:1 viewSources=[cut]";
  const response = await cadMod.cadEvalTool.execute({sourceCode});
  assert.equal(+r12Mesh(response).volumeMm3.toFixed(6),960);
  await r17View(response.ops[0],10);
  assert.deepEqual(asNode(response.ops[0]).props.features.map(f=>f.id),["stock","cut","p"]);
});
for (const order of [[r13Stock,r13Cut,r17Pattern],[r13Stock,r17Pattern,r13Cut],[r13Cut,r13Stock,r17Pattern]]) {
  test("R17 P1-01 live stock dependency "+order.map(f=>f.id),async t => {
    withKernel(t);
    const features = [{...r16Other,center:[-40,0,0]},...order];
    await r14Volumes(features,8960);
    assert.equal(+cadMod.buildSolidViaWasm({features}).volumeMm3.toFixed(6),8960);
    const twice = features.map(f => f === r17Pattern ? {...f,count:2} : f);
    const cutFirst = order.indexOf(r13Cut) < order.indexOf(r17Pattern);
    assert.equal(+cadMod.buildSolidViaWasm({features:twice}).volumeMm3.toFixed(6),cutFirst ? 9920 : 9960);
  });
}
test("R17 P1-02 one shared editable stock survives JSON and sibling reordering",async t => {
  withKernel(t);
  const sourceCode = r16Box+"pattern_linear px target=stock spacing=30 count=2\n"+
    "pattern_linear py target=stock spacing=30 count=2 dir=(0,1,0)\nsheet sh views=[front] scale=1:1 viewSources=[stock]";
  const {ops,result} = await cadMod.cadEvalTool.execute({sourceCode});
  assert.equal(result.ok,true,JSON.stringify(result));
  const op = JSON.parse(JSON.stringify(asNode(ops[0]))), features = op.props.features;
  assert.deepEqual(features.map(f=>f.id),["stock","px","py"]);
  assert.equal(features.filter(f=>f.target).length,0);
  features[0].width = 14;
  for (const list of [features,[features[2],features[1],features[0]]]) {
    op.props.features = list;
    await r17View(op,14);
    const {content} = await cadMod.cadBomCsvExporter.exportDocument({document:{children:[asNode(op)]}});
    assert.match(content,/,4200\.00,/);
    const cut = cadMod.buildSolidViaWasm({features:[...list,r13Cut]});
    assert.equal(+cut.volumeMm3.toFixed(6),4160);
  }
});
test("R17 P1-02 conflicting inline definitions fail before choosing a body",async t => {
  withKernel(t);
  const features = [10,14].map((width,i)=>({id:"p"+i,kind:"translate",offset:[30*(i+1),0,0],target:{...r13Stock,width}}));
  const conflict = /Conflicting duplicate feature definition for stock/;
  assert.throws(()=>cadMod.buildSolidViaWasm({features}),conflict);
  assert.throws(()=>cadMod.deriveFeatureBodiesFromFeatures(features),conflict);
  for (const compiler of [cadMod.cadSheetCompiler,cadMod.cadSolidViewCompiler]) {
    const validated = compiler.validateProps({features});
    assert.equal(validated.ok,false);
    assert.match(validated.error,conflict);
    const document = {children:[{type:"plugin_node",id:"n",nodeType:compiler.nodeType,props:{features}}]};
    for (const exporter of [cadMod.cadStlExporter,cadMod.cadBomCsvExporter]) {
      await assert.rejects(exporter.exportDocument({document}),conflict);
    }
  }
  assert.throws(()=>cadMod.buildSolidViaWasm({features:{op:"union",a:r13Stock,b:{...r13Stock,width:14}}}),conflict);
  features[1].target.width = 10;
  assert.equal(+cadMod.buildSolidViaWasm({features}).volumeMm3.toFixed(6),2000);
});
test("R17 P1-03 reject injected precision, enums and wrong scalar types at every boundary",async t => {
  withKernel(t);
  const validate = r13Validator(cadMod.cadEvalTool), failures = [];
  const base = documentWith([r13Stock,{...r13Stock,id:"next",center:[30,0,0]}]);
  assert.equal(validate({ast:base}),true);
  for (const [key,value] of [["precision","csg_fast op=subtract"],["precision","csg_fast center=(20,0,0)"],
    ["booleanOp","merge"],["operation","merge"],["schema","AP999"],["plane","XX"],["label",42]]) {
    const ast = structuredClone(base);
    ast.features[1][key] = value;
    await invalid(ast,key+":"+value);
  }
  for (const patch of [{unit:"ft"},{standard:"bad"},{variables:{x:{value:1,unit:"degx"}}},{variables:{x:{value:1,unit:"scalar"}}},
    ...[{lineType:"bad"},{lineType:"dotted"},{lineWeightMm:-1},{locked:"true"}].map(attrs=>({layers:[{id:"l",name:"L",...attrs}]})),
    ...[{titleBlock:{partNumber:42}},{titleBlock:{customFields:{width:5}}},{size:"A5"},{projection:"bad"},{orientation:"bad"},{showHiddenLines:"false"},{views:[{id:"v",kind:"side"}]}]
      .map(attrs=>({sheets:[{...r13Sheet,...attrs}]})),
    {sketches:[{id:"s",plane:"XY",entities:[],constraints:[{id:"c",kind:"bad",refs:[]}]}]},
    ...[{kind:"bad"},{axis:"z"},{tolerance:{plusMm:"2"}}].map(attrs=>({dimensions:[
      {id:"d",kind:"linear",anchorPoints:[point(0,0),point(10,0)],textPos:point(5,2),...attrs}]})),
    ...[{characteristic:"bad"},{materialCondition:"bad"}].map(attrs=>({gdtFrames:[
      {id:"g",characteristic:"position",toleranceValueMm:1,datums:["A"],position:point(0,0),...attrs}]}))]) {
    await invalid({...base,...patch},JSON.stringify(patch));
  }
  async function invalid(ast,label) {
    if (validate({ast})) failures.push("schema "+label);
    if ((await cadMod.cadEvalTool.execute({ast})).result.ok !== false) failures.push("runtime "+label);
    try { formatCadDsl(ast); failures.push("format "+label); } catch {}
  }
  assert.deepEqual(failures,[]);
});
test("R17 P1-03 parser rejects invalid tokens and formatter detects lost nested fields",() => {
  for (const input of ["box x width=1 depth=1 height=1 precision=medium","sheet sh views=[front] orientation=up",
    "layer L lineType=zigzag","sketch s plane=XX { }"]) assert.equal(parseCadDsl(input).ok,false,input);
  const ast = {...documentWith([r13Stock]),sheets:[{...r13Sheet,titleBlock:{partNumber:"A-42"}}]};
  assert.deepEqual(r13RoundTrip(ast).sheets,ast.sheets);
  ast.sheets[0].titleBlock.partNumber = 42;
  assert.throws(()=>formatCadDsl(ast));
  // Both strings are individually legal. Reparsing a token-shaped hex field
  // would silently move it into colorToken, changing the layer definition.
  const changed = {...documentWith([]),layers:[{id:"L",name:"L",colorHex:"$accent"}]};
  assert.throws(()=>formatCadDsl(changed),/round-trip changed/);
  const trimFit = {...documentWith([]),dimensions:[{...linear20,tolerance:{fitClass:" H7 "}}]};
  assert.throws(()=>formatCadDsl(trimFit),/round-trip changed/);
});
for (const compiler of [cadMod.cadSheetCompiler,cadMod.cadSolidViewCompiler]) {
  for (const features of [[],[r15StockOff],[r16Wrapped]]) {
    test("R17 P1-04 "+compiler.nodeType+" empty "+(features[0]?.kind ?? "array"),async t => {
      withKernel(t);
      const {ops} = await cadMod.cadEvalTool.execute({sourceCode:r16Box});
      const mesh = asNode(ops[0]).props.solid, props = {...asNode(ops[0]).props,features,metrics:mesh,mesh};
      const node = {...asNode(ops[0]),nodeType:compiler.nodeType,props}, document = {children:[node]};
      assert.equal(cadMod.resolveNodeMesh(props),undefined);
      const validated = compiler.validateProps(props);
      assert.equal(validated.ok,true,validated.error);
      if (!features.length) for (const k of ["solid","mesh","metrics"]) assert.equal(validated.value[k],undefined);
      const compiled = await compiler.compileGeometry({props:validated.value,bounds:viewportRequest.bounds});
      if (compiler === cadMod.cadSheetCompiler) {
        assert.doesNotMatch(compiled.island.vectorPayload,/data-layer="VISIBLE"|<polygon\b/);
      } else {
        assert.equal(compiled.island.kind,"raster_island");
        assert.equal(compiled.island.sourceIR.volumeMm3,null);
        assert.equal(compiled.island.sourceIR.triangleCount,undefined);
        assert.equal(compiled.island.vectorPayload,undefined);
      }
      assert.equal(cadMod.foldCadNodeToJsx(node).summaryProps.volumeMm3,undefined);
      for (const exporter of drawingExporters) await assert.rejects(exporter.exportDocument({document}),
        {message:cadMod.tCad("exporter.no_2d_geometry")});
      for (const [exporter,format] of [[cadMod.cadStlExporter,"STL"],[cadMod.cad3mfExporter,"3MF"],[cadMod.cadStepExporter,"STEP"]]) {
        await assert.rejects(exporter.exportDocument({document}),{message:cadMod.tCad("exporter.no_solid",{format})});
      }
      const csv = (await cadMod.cadBomCsvExporter.exportDocument({document})).content;
      assert.equal(csv.trim().split("\n").length,1);
      assert.equal(compiler.validateProps({...props,features:{}}).ok,false);
      assert.throws(()=>cadMod.resolveNodeMesh({...props,features:{}}),/Invalid features/);
      const corrupt = {...props,mesh:{...mesh,indices:[]}};
      assert.equal(compiler.validateProps(corrupt).ok,false);
      assert.throws(()=>cadMod.resolveNodeMesh(corrupt));
      const badMetrics = {...props,metrics:{...mesh,volumeMm3:NaN}};
      assert.equal(compiler.validateProps(badMetrics).ok,false);
      assert.throws(()=>cadMod.resolveNodeMesh(badMetrics),/metrics/);
      assert.equal(cadMod.foldCadNodeToJsx({...node,props:{mesh}}).summaryProps.volumeMm3,1000);
    });
  }
}
test("R17 P2-01 reject partly named or anonymous reference arrays, keep raw operands",t => {
  withKernel(t);
  const build = features=>cadMod.buildSolidViaWasm({features});
  for (const features of [[r13Stock,r14Cut],[r14Stock,r13Cut],...[{dependsOn:[]},{targetFeatureId:"stock"},
    {toolFeatureIds:["stock"]}].map(ref=>[{...r14Stock,...ref}])]) assert.throws(()=>build(features));
  assert.equal(+build([r14Stock,{...r14Cut,operation:"subtract"}]).volumeMm3.toFixed(6),960);
});


test("Shift-Left: cad_eval and cad_build_solid emit canonical append_node with compiled vector_island fallback", async (t) => {
  withKernel(t);
  const evalRes = await cadMod.cadEvalTool.execute({
    sourceCode: [
      'unit mm',
      'standard ISO',
      'title "Top Level Title"',
      'box b width=60 depth=40 height=10 center=[0,0,0]',
      'cylinder h radius=8 height=14 segments=32 center=[0,0,0]',
      'boolean plate op=subtract target=b tools=[h]',
      'sheet s1 size=A3 orientation=landscape views=[front,top,right] titleBlock="{\\"title\\":\\"Motor Mount Rev-B\\",\\"partNumber\\":\\"MM-002\\"}"',
    ].join("\n"),
    nodeId: "cad_mm_1",
  });
  assert.equal(evalRes.result.ok, true, JSON.stringify(evalRes.result));
  assert.equal(evalRes.result.nodeId, "cad_mm_1");
  const evalOp = evalRes.ops[0];
  assert.equal(evalOp.type, "append_node");
  assert.equal(evalOp.node.type, "plugin_node");
  assert.equal(evalOp.node.id, "cad_mm_1");
  assert.equal(evalOp.node.pluginId, "heybiubiu.cad");
  assert.equal(evalOp.node.nodeType, "cad_sheet");
  assert.equal(evalOp.node.props.title, "Motor Mount Rev-B");
  assert.equal(evalOp.node.fallback[0].type, "vector_island");
  assert.match(evalOp.node.fallback[0].vectorPayload, /Motor Mount Rev-B/);
  assert.match(evalOp.node.fallback[0].vectorPayload, /<svg/);

  const solidRes = await cadMod.cadBuildSolidTool.execute({
    name: "TestBlock",
    nodeId: "solid_blk_1",
    features: [{ kind: "box", width: 20, depth: 10, height: 5 }],
  });
  assert.equal(solidRes.result.ok, true, JSON.stringify(solidRes.result));
  assert.equal(solidRes.result.nodeId, "solid_blk_1");
  const solidOp = solidRes.ops[0];
  assert.equal(solidOp.type, "append_node");
  assert.equal(solidOp.node.type, "plugin_node");
  assert.equal(solidOp.node.id, "solid_blk_1");
  assert.equal(solidOp.node.nodeType, "cad_solid_view");
  assert.equal(solidOp.node.fallback[0].type, "vector_island");
  assert.match(solidOp.node.fallback[0].vectorPayload, /<svg/);
});

test("Shift-Left: cad_eval exposes sketchSolves DOF and maxResidual from WASM constraint solver", async (t) => {
  withKernel(t);
  const res = await cadMod.cadEvalTool.execute({
    sourceCode: [
      "unit mm",
      "sketch sk1 plane=XY {",
      "  line b (0,0) (100,0)",
      "  line l (0,0) (0,60)",
      "  circle c (50,30) r=12",
      "  constrain fixed b.start",
      "  constrain coincident l.start b.start",
      "  constrain horizontal b",
      "  constrain vertical l",
      "  constrain distance b value=100",
      "  constrain distance l value=60",
      "  constrain diameter c value=24",
      "}",
      "sheet s1 size=A4 orientation=landscape views=[front]",
    ].join("\n"),
  });
  assert.equal(res.result.ok, true, JSON.stringify(res.result));
  assert.ok(Array.isArray(res.result.sketchSolves) && res.result.sketchSolves.length === 1);
  const s = res.result.sketchSolves[0];
  assert.equal(s.sketchId, "sk1");
  assert.equal(typeof s.dof, "number");
  assert.equal(typeof s.maxResidual, "number");
  assert.ok(s.maxResidual <= 1e-6, "Expected maxResidual <= 1e-6, got " + s.maxResidual);
  assert.deepEqual(res.ops[0].node.props.sketchSolves, res.result.sketchSolves);
});

test("Shift-Left: SVG renders Ø (U+00D8), vector GD&T symbols, white dimension halo, and radius leader", async (t) => {
  withKernel(t);
  const res = await cadMod.cadEvalTool.execute({
    sourceCode: [
      "unit mm",
      "standard GB",
      'title "GDT Vector Check"',
      "box blk width=80 depth=50 height=12 center=[0,0,0]",
      "sheet s1 size=A3 orientation=landscape standard=GB views=[front,top,right,iso]",
      "dimension d_dia diameter anchors=[(50,50),(74,50)] textAt=(95,35) textOverride=\"⌀24 H7\"",
      "dimension d_rad radius anchors=[(50,50),(60,40)] textAt=(80,25)",
      "gdt g1 flatness tolerance=0.05 at=(30,255)",
      "gdt g2 perpendicularity tolerance=0.05 datums=[A] at=(110,255)",
    ].join("\n"),
    nodeId: "gdt_vec_1",
  });
  assert.equal(res.result.ok, true, JSON.stringify(res.result));
  assert.ok(Array.isArray(res.result.viewLayouts) && res.result.viewLayouts.length === 4);
  assert.ok(res.result.titleBlockBox && res.result.titleBlockBox.maxX <= 420);
  const svg = res.ops[0].node.fallback[0].vectorPayload;
  assert.equal(svg.includes("\u2300"), false, "SVG must not emit U+2300 tofu glyph");
  assert.match(svg, /Ø24 H7/);
  assert.equal(/dominant-baseline=/i.test(svg), false, "SVG must not emit dominant-baseline (rejected by Skia vector_island)");
  assert.equal(/paint-order=/i.test(svg), false, "SVG must not emit paint-order (rejected by Skia vector_island)");
  for (const m of svg.matchAll(/<text\b[^>]*>/g)) {
    const tag = m[0];
    if (/stroke=/.test(tag)) assert.match(tag, /stroke="none"/, `text tag must not carry visible stroke: ${tag}`);
  }
  assert.match(svg, /<rect x="[^"]+" y="[^"]+" width="[^"]+" height="[^"]+" fill="#FFFFFF" stroke="none"\/>/);
  assert.match(svg, /data-gdt-symbol="⏥"/);
  assert.match(svg, /data-gdt-symbol="⊥"/);
  assert.equal(
    res.ops[0].node.props.entities.some((e) => e.layer === "GDT" && e.kind === "text" && e.text === "⏥"),
    true,
    "GDT text entity must remain intact for DXF/DWG export",
  );
  // Readable verification error instead of empty message
  const bad = await cadMod.cadEvalTool.execute({
    sourceCode: "unit mm\nsheet s1 size=A4 views=[front] scale=1\n",
    ast: {},
  });
  assert.equal(bad.result.ok, false);
});

test("Shift-Left: cm L-bracket polyline preserves pure $var references for parametric reactivity", async (t) => {
  withKernel(t);
  const res = await cadMod.cadEvalTool.execute({
    sourceCode: [
      "unit cm",
      "standard ISO",
      'title "Parametric L Bracket"',
      "param $L = 8 min=2 max=20 unit=cm",
      "param $W = 4 min=1 max=12 unit=cm",
      "param $H = 6 min=2 max=20 unit=cm",
      "param $T = 0.8 min=0.2 max=2 unit=cm",
      "sketch profile plane=XZ {",
      "  polyline web (0,0) ($L,0) ($L,$T) ($T,$T) ($T,$H) (0,$H) closed=true",
      "}",
      "extrude body from=profile depth=$W",
      "sheet s1 size=A3 orientation=landscape views=[front]",
    ].join("\n"),
    nodeId: "param_l_1",
  });
  assert.equal(res.result.ok, true, JSON.stringify(res.result));
  const props = res.ops[0].node.props;
  assert.equal(props.variables.T, 8);
  const b1 = await cadMod.cadBuildSolidTool.execute({ features: props.features, variables: props.variables });
  const b2 = await cadMod.cadBuildSolidTool.execute({ features: props.features, variables: { ...props.variables, T: 12 } });
  assert.equal(b1.result.ok, true, JSON.stringify(b1.result));
  assert.equal(b2.result.ok, true, JSON.stringify(b2.result));
  assert.ok(Math.abs(b1.result.solid.volumeMm3 - 42240) < 1e-2, `got ${b1.result.solid.volumeMm3}`);
  assert.ok(Math.abs(b2.result.solid.volumeMm3 - 61440) < 1e-2, `got ${b2.result.solid.volumeMm3}`);
});

test("Shift-Left: STL exporter deduplicates unlabelled cad_solid_view matching an existing cad_sheet", async (t) => {
  withKernel(t);
  const res = await cadMod.cadEvalTool.execute({
    sourceCode: [
      "unit mm",
      "box blk width=60 depth=40 height=10 center=[0,0,5]",
      "cylinder hole radius=8 height=14 segments=32 center=[0,0,5]",
      "boolean final op=subtract target=blk tools=[hole]",
      "sheet s1 size=A3 orientation=landscape views=[front]",
    ].join("\n"),
    nodeId: "dedup_sheet_1",
  });
  assert.equal(res.result.ok, true, JSON.stringify(res.result));
  const sheetNode = asNode(res.ops[0]);
  const mesh = cadMod.resolveNodeMesh(sheetNode.props);
  assert.ok(mesh);
  const previewNode = {
    id: "preview_dup_1",
    type: "plugin_node",
    nodeType: "cad_solid_view",
    pluginId: "heybiubiu.cad",
    props: { solid: mesh, features: sheetNode.props.features, variables: sheetNode.props.variables },
  };
  const stlSingle = Buffer.from((await cadMod.cadStlExporter.exportDocument({ document: { children: [sheetNode] } })).content);
  const stlWithPreview = Buffer.from((await cadMod.cadStlExporter.exportDocument({ document: { children: [sheetNode, previewNode] } })).content);
  assert.equal(stlWithPreview.readUInt32LE(80), stlSingle.readUInt32LE(80));
  assert.equal(stlWithPreview.byteLength, stlSingle.byteLength);
});

test("Shift-Left: ISO 5455 scale, inner-anchored 4-row title block, and GD&T leader/datum graphics", async (t) => {
  withKernel(t);
  assert.equal(cadMod.formatIsoScale(0.5), "2:1");
  assert.equal(cadMod.formatIsoScale(1), "1:1");
  assert.equal(cadMod.formatIsoScale(2), "1:2");

  const svg2d = cadMod.renderEntitiesToMmSvg({
    sheetSize: "A3",
    orientation: "landscape",
    standard: "ISO",
    scaleRatio: 0.5,
    title: "Scale Test",
    sheetNumber: "SC-01",
    verificationSummary: "LINE_ONE_REAL\nLINE_TWO_REAL",
    entities: [{ id: "l1", kind: "line", layer: "VISIBLE", x1: 0, y1: 0, x2: 40, y2: 20 }],
  });
  assert.match(svg2d, /SCALE: 2:1/);
  assert.match(svg2d, /SIZE: A3/);
  assert.match(svg2d, /MAT: UNSPECIFIED/);
  assert.match(svg2d, /LINE_ONE_REAL/);
  assert.match(svg2d, /LINE_TWO_REAL/);
  assert.match(svg2d, /rect x="222" y="245" width="186" height="40"/);

  const evalRes = await cadMod.cadEvalTool.execute({
    sourceCode: [
      "unit mm",
      "standard ISO",
      "box b width=60 depth=40 height=12 center=[0,0,6]",
      "sheet s1 size=A3 orientation=landscape views=[front,top,right,iso]",
      "gdt g_flat flatness tolerance=0.05 at=(120,220) leaders=[(160,180)] target=A",
      "gdt g_perp perpendicularity tolerance=0.05 datums=[A] at=(200,220) leaders=[(220,160)]",
    ].join("\n"),
    nodeId: "gdt_leader_test",
  });
  assert.equal(evalRes.result.ok, true, JSON.stringify(evalRes.result));
  assert.deepEqual(evalRes.result.titleBlockBox, { minX: 222, minY: 245, maxX: 408, maxY: 285 });
  const sheetSvg = (await compileSheet(asNode(evalRes.ops[0]).props)).island.vectorPayload;
  assert.match(sheetSvg, /fill="#0F172A" stroke="none"/); // solid datum triangle & frame triangle
  assert.doesNotMatch(sheetSvg, /fill="#FFFFFF" stroke="#0F172A" stroke-width="0\.28"/); // no old mid-leader datum box
  assert.match(sheetSvg, /fill="#FFFFFF" stroke="#0F172A" stroke-width="0\.35"/); // frame-attached upright ISO 5459 datum box
  assert.match(sheetSvg, /text-anchor="middle" fill="#0F172A" stroke="none" font-family="sans-serif" font-size="3\.2"[^>]*>A<\/text>/);
  assert.match(sheetSvg, /PARAMETRIC CSG: 1 features \(DOF 0, RES 0\.0e\+0, CONFLICTS 0\)/);
  assert.match(sheetSvg, /TRIS:/); // 2-line 3D telemetry
  assert.match(sheetSvg, /DIAG:/);
  assert.match(sheetSvg, /<path d="M [^"]+" fill="#0F172A" stroke="none"\/>/); // filled arrowhead/datum tri
});

test("Shift-Left: scaled 3D sheets display true model mm, short datum leaders skip overlapping box, duplicate ISO gets subtitles", async (t) => {
  withKernel(t);
  // scale=0.5 -> SCALE: 1:2 (scaleRatio=2.0), so 50 mm paper dim displays 100 model mm
  const scaledHalf = await cadMod.cadEvalTool.execute({
    sourceCode: [
      "unit mm",
      "standard ISO",
      "box b width=100 depth=40 height=12 center=(0,0,6)",
      "sheet s1 size=A4 orientation=landscape scale=0.5 views=[front,top,right]",
      "dimension d_w linear anchors=[(100,100),(150,100)] textAt=(125,90) axis=x",
    ].join("\n"),
    nodeId: "scaled_half_1",
  });
  assert.equal(scaledHalf.result.ok, true, JSON.stringify(scaledHalf.result));
  assert.equal(asNode(scaledHalf.ops[0]).props.entities[0].measurement, 100);
  const svgHalf = asNode(scaledHalf.ops[0]).fallback[0].vectorPayload;
  assert.match(svgHalf, />100<\/text>/);

  // scale=1.5 -> SCALE: 1.5:1 (scaleRatio=0.6667), so 90 mm paper dim displays 60 model mm
  const scaledUp = await cadMod.cadEvalTool.execute({
    sourceCode: [
      "unit mm",
      "standard ISO",
      "box b width=60 depth=40 height=10 center=(0,0,5)",
      "sheet s1 size=A3 orientation=landscape scale=1.5 views=[front,top,right]",
      "dimension d_w linear anchors=[(100,100),(190,100)] textAt=(145,90) axis=x",
    ].join("\n"),
    nodeId: "scaled_up_1",
  });
  assert.equal(scaledUp.result.ok, true, JSON.stringify(scaledUp.result));
  assert.equal(asNode(scaledUp.ops[0]).props.entities[0].measurement, 60);

  // Short datum leader (dist = 6 mm) emits solid triangle + frame-attached upright [A] box strictly below frame
  const shortDatum = await cadMod.cadEvalTool.execute({
    sourceCode: [
      "unit mm",
      "standard ISO",
      "sketch sk1 plane=XY { rect r1 (0,0) (80,50) }",
      "sheet s1 size=A4 orientation=landscape views=[front]",
      "gdt g1 flatness tolerance=0.05 at=(30,10) leaders=[(30,4)] target=A",
    ].join("\n"),
    nodeId: "short_datum_1",
  });
  assert.equal(shortDatum.result.ok, true, JSON.stringify(shortDatum.result));
  const ents = asNode(shortDatum.ops[0]).props.entities;
  assert.ok(ents.some((e) => e.id === "g1.datumTri"));
  assert.ok(ents.some((e) => e.id === "g1.datumFrameTri"));
  const shortBox = ents.find((e) => e.id === "g1.datumBox");
  assert.ok(shortBox && shortBox.points.every((p) => p.y > 13.5), "datumBox must sit strictly below GD&T frame");
  assert.ok(ents.some((e) => e.id === "g1.datumText" && e.text === "A"));

  // Duplicate ISO views with viewSources vertically align FRONT/TOP and emit subtitles
  const dupIso = await cadMod.cadEvalTool.execute({
    sourceCode: [
      "unit mm",
      "standard ISO",
      "box plate width=120 depth=60 height=10 center=(0,0,5)",
      "cylinder h0 radius=4 height=14 segments=32 center=(-45,-15,5)",
      "boolean single_cut op=subtract target=plate tools=[h0]",
      "cylinder h1 radius=4 height=14 segments=32 center=(45,15,5)",
      "boolean final op=subtract target=single_cut tools=[h1]",
      "sheet s1 size=A2 orientation=landscape views=[front,top,iso,iso] viewSources=[auto,auto,single_cut,final]",
    ].join("\n"),
    nodeId: "dup_iso_1",
  });
  assert.equal(dupIso.result.ok, true, JSON.stringify(dupIso.result));
  const dupSvg = asNode(dupIso.ops[0]).fallback[0].vectorPayload;
  assert.match(dupSvg, />ISO \(single_cut\)<\/text>/);
  assert.match(dupSvg, />ISO \(final\)<\/text>/);
  const f = dupIso.result.viewLayouts[0];
  const tLayout = dupIso.result.viewLayouts[1];
  assert.ok(Math.abs(f.centerX - tLayout.centerX) < 1e-3, `FRONT/TOP centerX mismatch: ${f.centerX} vs ${tLayout.centerX}`);
  assert.ok(tLayout.centerY > f.centerY, "TOP must sit below FRONT");

  // Long datum leader (dist = 30 mm) keeps leader clear and attaches upright [A] box below GD&T frame
  const longDatum = await cadMod.cadEvalTool.execute({
    sourceCode: [
      "unit mm",
      "standard ISO",
      "sketch sk1 plane=XY { rect r1 (0,0) (80,50) }",
      "sheet s1 size=A4 orientation=landscape views=[front]",
      "gdt g1 flatness tolerance=0.05 at=(30,50) leaders=[(30,20)] target=A",
    ].join("\n"),
    nodeId: "long_datum_1",
  });
  assert.equal(longDatum.result.ok, true, JSON.stringify(longDatum.result));
  const longEnts = asNode(longDatum.ops[0]).props.entities;
  assert.ok(longEnts.some((e) => e.id === "g1.datumTri"));
  assert.ok(longEnts.some((e) => e.id === "g1.datumFrameTri"));
  const longBox = longEnts.find((e) => e.id === "g1.datumBox");
  assert.ok(longBox && longBox.points.every((p) => p.y > 53.5), "frame-attached datumBox must not overlap upward leader");
  assert.ok(longEnts.some((e) => e.id === "g1.datumText" && e.text === "A"));

  // Near-bottom frame flips attached datum box above the frame top
  const botDatum = await cadMod.cadEvalTool.execute({
    sourceCode: [
      "unit mm",
      "standard ISO",
      "sketch sk1 plane=XY { rect r1 (0,0) (80,50) }",
      "sheet s1 size=A3 orientation=landscape views=[front]",
      "gdt g1 flatness tolerance=0.05 at=(30,268) leaders=[(30,250)] target=A",
    ].join("\n"),
    nodeId: "bot_datum_1",
  });
  assert.equal(botDatum.result.ok, true, JSON.stringify(botDatum.result));
  const botBox = asNode(botDatum.ops[0]).props.entities.find((e) => e.id === "g1.datumBox");
  assert.ok(botBox && botBox.points.every((p) => p.y < 264.5), "near-bottom datumBox must flip above frame top");

  // Dimension rendering formats 23.9994 as Ø24 while keeping 2dp precision like 12.25
  const dimSvg = cadMod.renderEntityPrimitives({
    entities: [
      { id: "d1", kind: "dimension", dimKind: "diameter", x1: 0, y1: 0, x2: 23.9994, y2: 0, measurement: 23.9994, layer: "DIM" },
      { id: "d2", kind: "dimension", dimKind: "linear", x1: 0, y1: 10, x2: 12.25, y2: 10, measurement: 12.25, layer: "DIM" },
    ],
  });
  assert.match(dimSvg, />Ø24<\/text>/);
  assert.match(dimSvg, />12\.25<\/text>/);

  // Non-duplicate [front,top,right,iso] with >=2 distinct viewSources emits subtitles on every view
  const multiSrc = await cadMod.cadEvalTool.execute({
    sourceCode: [
      "unit mm",
      "standard ISO",
      "box plate width=120 depth=60 height=10 center=(0,0,5)",
      "cylinder h0 radius=4 height=14 segments=32 center=(-45,-15,5)",
      "boolean single_cut op=subtract target=plate tools=[h0]",
      "cylinder h1 radius=4 height=14 segments=32 center=(45,15,5)",
      "boolean final op=subtract target=single_cut tools=[h1]",
      "sheet s1 size=A2 orientation=landscape views=[front,top,right,iso] viewSources=[single_cut,single_cut,final,final]",
    ].join("\n"),
    nodeId: "multi_src_1",
  });
  assert.equal(multiSrc.result.ok, true, JSON.stringify(multiSrc.result));
  const multiSvg = asNode(multiSrc.ops[0]).fallback[0].vectorPayload;
  assert.match(multiSvg, />FRONT \(single_cut\)<\/text>/);
  assert.match(multiSvg, />RIGHT \(final\)<\/text>/);
});

test("Shift-Left: nearer-anchor diameter leaders, multi-sketch DOF summary, and draftingWarnings audit", async (t) => {
  withKernel(t);
  // Diameter leader chooses whichever endpoint is nearer to textAt (avoiding slash across bore/flange)
  const diaLeftSvg = cadMod.renderEntityPrimitives({
    entities: [
      { id: "dl", kind: "dimension", dimKind: "diameter", x1: 10, y1: 50, x2: 30, y2: 50, textAt: { x: 2, y: 50 }, measurement: 20, layer: "DIM" },
      { id: "dr", kind: "dimension", dimKind: "diameter", x1: 10, y1: 80, x2: 30, y2: 80, textAt: { x: 40, y: 80 }, measurement: 20, layer: "DIM" },
    ],
  });
  assert.match(diaLeftSvg, /<line x1="10" y1="50" x2=/);
  assert.match(diaLeftSvg, /<line x1="30" y1="80" x2=/);

  // auditDraftingLayout catches label hit, annotation collision, projection mismatch, non-standard scale, and unconstrained sketch
  const audited = cadMod.auditDraftingLayout({
    entities: [
      { id: "d1", kind: "dimension", dimKind: "linear", x1: 50, y1: 100, x2: 90, y2: 100, textAt: { x: 70, y: 120 }, measurement: 40, layer: "DIM" },
      { id: "d2", kind: "dimension", dimKind: "linear", x1: 50, y1: 100, x2: 90, y2: 100, textAt: { x: 71, y: 120 }, measurement: 40, layer: "DIM" },
    ],
    viewLayouts: [
      { view: "front", centerX: 70, centerY: 140, minX: 40, maxX: 100, minY: 130, maxY: 160, scale: 0.75, labelBox: { minX: 54, minY: 118, maxX: 86, maxY: 123 } },
      { view: "top", centerX: 70, centerY: 80, minX: 40, maxX: 100, minY: 60, maxY: 100, scale: 0.75 },
    ],
    standard: "ISO",
    sheetScale: 0.75,
    sketchCount: 1,
    sketchSolveCount: 0,
    hasSolid: true,
  });
  const codes = new Set(audited.map((w) => w.code));
  assert.ok(codes.has("ANNOTATION_HITS_VIEW_LABEL"), `missing ANNOTATION_HITS_VIEW_LABEL: ${[...codes]}`);
  assert.ok(codes.has("ANNOTATION_COLLISION"), `missing ANNOTATION_COLLISION: ${[...codes]}`);
  assert.ok(codes.has("PROJECTION_LAYOUT_MISMATCH"), `missing PROJECTION_LAYOUT_MISMATCH: ${[...codes]}`);
  assert.ok(codes.has("NON_STANDARD_SCALE"), `missing NON_STANDARD_SCALE: ${[...codes]}`);
  assert.ok(codes.has("UNCONSTRAINED_SKETCH"), `missing UNCONSTRAINED_SKETCH: ${[...codes]}`);

  // cad_eval wires labelBox from Rust WASM and emits draftingWarnings for non-standard scale=0.75
  const warnEval = await cadMod.cadEvalTool.execute({
    sourceCode: [
      "unit mm",
      "standard ISO",
      "box blk width=80 depth=50 height=20 center=(0,0,10)",
      "sheet s1 size=A3 orientation=landscape scale=0.75 views=[front,top,right]",
    ].join("\n"),
    nodeId: "drafting_warn_test",
  });
  assert.equal(warnEval.result.ok, true, JSON.stringify(warnEval.result));
  assert.ok(warnEval.result.viewLayouts.every((v) => v.labelBox && Number.isFinite(v.labelBox.minX)));
  assert.ok(warnEval.result.draftingWarnings?.some((w) => w.code === "NON_STANDARD_SCALE"));

  // Multi-sketch solve summary aggregates all sketches
  const multiSk = await cadMod.cadEvalTool.execute({
    sourceCode: [
      "unit mm",
      "standard ISO",
      "sketch s1 plane=XY {",
      "  line a (0,0) (40,0)",
      "  constrain fixed a.start",
      "  constrain horizontal a",
      "  constrain distance a value=40",
      "}",
      "sketch s2 plane=XY {",
      "  line b (0,20) (60,20)",
      "  constrain fixed b.start",
      "  constrain horizontal b",
      "  constrain distance b value=60",
      "}",
      "sheet sh1 size=A4 orientation=landscape views=[front]",
    ].join("\n"),
    nodeId: "multi_sk_test",
  });
  assert.equal(multiSk.result.ok, true, JSON.stringify(multiSk.result));
  const multiSkSvg = asNode(multiSk.ops[0]).fallback[0].vectorPayload;
  assert.match(multiSkSvg, /SKETCHES\(2\): fully_constrained \| DOF: 0/);
});

test("Shift-Left: diameter center-to-rim warning and GD&T interior-elbow leader sanitization", async (t) => {
  withKernel(t);
  // 2D center+rim diameter anchor (Q02 pattern) emits DIAMETER_ANCHOR_HALF_SPAN; opposite rim points stay clean
  const warn2d = cadMod.auditDraftingLayout({
    entities: [
      { id: "c1", kind: "circle", cx: 50, cy: 30, r: 12, layer: "VISIBLE" },
      { id: "d_bad", kind: "dimension", dimKind: "diameter", x1: 50, y1: 30, x2: 62, y2: 30, textAt: { x: 84, y: 70 }, measurement: 12, layer: "DIM" },
    ],
    viewLayouts: [],
    standard: "ISO",
    sheetScale: 1,
    sketchCount: 1,
    sketchSolveCount: 1,
    hasSolid: false,
  });
  assert.ok(warn2d.some((w) => w.code === "DIAMETER_ANCHOR_HALF_SPAN"), JSON.stringify(warn2d));

  const clean2d = cadMod.auditDraftingLayout({
    entities: [
      { id: "c1", kind: "circle", cx: 50, cy: 30, r: 12, layer: "VISIBLE" },
      { id: "d_ok", kind: "dimension", dimKind: "diameter", x1: 38, y1: 30, x2: 62, y2: 30, textAt: { x: 84, y: 70 }, measurement: 24, layer: "DIM" },
    ],
    viewLayouts: [],
    standard: "ISO",
    sheetScale: 1,
    sketchCount: 1,
    sketchSolveCount: 1,
    hasSolid: false,
  });
  assert.ok(!clean2d.some((w) => w.code === "DIAMETER_ANCHOR_HALF_SPAN"), JSON.stringify(clean2d));

  // 3D view-center+rim diameter anchor (Q09 pattern) emits DIAMETER_ANCHOR_HALF_SPAN
  const warn3d = cadMod.auditDraftingLayout({
    entities: [
      { id: "d_bore", kind: "dimension", dimKind: "diameter", x1: 307.5, y1: 178.25, x2: 311.52, y2: 183.98, textAt: { x: 384, y: 196 }, measurement: 7, layer: "DIM" },
    ],
    viewLayouts: [
      { view: "top", centerX: 307.5, centerY: 178.25, minX: 262.5, maxX: 352.5, minY: 133.25, maxY: 223.25, scale: 1 },
    ],
    standard: "GB",
    sheetScale: 1,
    sketchCount: 1,
    sketchSolveCount: 1,
    hasSolid: true,
  });
  assert.ok(warn3d.some((w) => w.code === "DIAMETER_ANCHOR_HALF_SPAN"), JSON.stringify(warn3d));

  // 3D proper opposite-rim diameter stays clean
  const clean3d = cadMod.auditDraftingLayout({
    entities: [
      { id: "d_bore", kind: "dimension", dimKind: "diameter", x1: 300.5, y1: 178.25, x2: 314.5, y2: 178.25, textAt: { x: 384, y: 196 }, measurement: 14, layer: "DIM" },
    ],
    viewLayouts: [
      { view: "top", centerX: 307.5, centerY: 178.25, minX: 262.5, maxX: 352.5, minY: 133.25, maxY: 223.25, scale: 1 },
    ],
    standard: "GB",
    sheetScale: 1,
    sketchCount: 1,
    sketchSolveCount: 1,
    hasSolid: true,
  });
  assert.ok(!clean3d.some((w) => w.code === "DIAMETER_ANCHOR_HALF_SPAN"), JSON.stringify(clean3d));

  // GD&T with 2-point leader whose 2nd elbow sits inside/adjacent to frame drops the interior elbow
  const gdtEval = await cadMod.cadEvalTool.execute({
    sourceCode: [
      "unit mm",
      "standard ISO",
      "sketch sk1 plane=XY { rect r1 (0,0) (80,50) }",
      "sheet s1 size=A3 orientation=landscape views=[front]",
      "gdt g_perp perpendicularity tolerance=0.03 datums=[A] at=(224,62) leaders=[(298.5,72.5),(253,66)]",
    ].join("\n"),
    nodeId: "gdt_elbow_clip",
  });
  assert.equal(gdtEval.result.ok, true, JSON.stringify(gdtEval.result));
  const gEnts = asNode(gdtEval.ops[0]).props.entities.filter((e) => e.id?.startsWith("g_perp."));
  const leaderSegs = gEnts.filter((e) => e.id === "g_perp.leader0" || (e.kind === "line" && e.x1 !== e.x2 && e.y1 !== e.y2));
  assert.equal(leaderSegs.length, 1, `interior elbow must be dropped; got ${JSON.stringify(leaderSegs)}`);
  assert.equal(leaderSegs[0].x1, 298.5);
  assert.equal(leaderSegs[0].y1, 72.5);
  assert.ok(leaderSegs[0].x2 > 250, `expected attach to right frame edge, got ${leaderSegs[0].x2}`);
  assert.equal(leaderSegs[0].y2, 62);
});

test("Shift-Left: ANNOTATION_OUT_OF_BOUNDS catches unit-cm sheet-mm coordinates scaled off-page", async (t) => {
  withKernel(t);
  const badCm = await cadMod.cadEvalTool.execute({
    sourceCode: [
      "unit cm",
      "standard ISO",
      "param $arm_len = 8 unit=cm",
      "param $arm_w = 4 unit=cm",
      "param $wall = 0.8 unit=cm",
      "box base width=$arm_len depth=$arm_w height=$wall center=[$arm_len/2,0,$wall/2]",
      "sheet sh1 size=A3 orientation=landscape views=[front,top,right,iso]",
      "dimension d_height linear axis=y anchors=[(267.5,36.75),(267.5,96.75)] textAt=(252,66.75) value=60",
    ].join("\n"),
    nodeId: "oob_cm_bad",
  });
  assert.equal(badCm.result.ok, true, JSON.stringify(badCm.result));
  const oob = badCm.result.draftingWarnings?.find((w) => w.code === "ANNOTATION_OUT_OF_BOUNDS");
  assert.ok(oob, `expected ANNOTATION_OUT_OF_BOUNDS, got ${JSON.stringify(badCm.result.draftingWarnings)}`);
  assert.match(oob.message, /unit cm/);

  const goodMm = await cadMod.cadEvalTool.execute({
    sourceCode: [
      "unit mm",
      "standard ISO",
      "param $arm_len = 8 unit=cm",
      "param $arm_w = 4 unit=cm",
      "param $wall = 0.8 unit=cm",
      "box base width=$arm_len depth=$arm_w height=$wall center=[$arm_len/2,0,$wall/2]",
      "sheet sh1 size=A3 orientation=landscape views=[front,top,right,iso]",
      "dimension d_height linear axis=y anchors=[(267.5,36.75),(267.5,96.75)] textAt=(252,66.75) value=60",
    ].join("\n"),
    nodeId: "oob_mm_good",
  });
  assert.equal(goodMm.result.ok, true, JSON.stringify(goodMm.result));
  assert.ok(
    !(goodMm.result.draftingWarnings ?? []).some((w) => w.code === "ANNOTATION_OUT_OF_BOUNDS"),
    JSON.stringify(goodMm.result.draftingWarnings),
  );
});

test("Shift-Left: auto-grid A3 4-view motor mount auto-scales to 1:2 with zero overlap, and cylinder segments=720 clamps to 128", async (t) => {
  withKernel(t);
  const autoFit = await cadMod.cadEvalTool.execute({
    sourceCode: [
      "unit mm",
      "standard ISO",
      "box base width=140 depth=100 height=12 center=[0,0,6]",
      "box wall width=100 depth=10 height=80 center=[0,45,52]",
      "boolean body op=union target=base tools=[wall]",
      "sheet sh1 size=A3 orientation=landscape standard=ISO scale=1 views=[front,top,right,iso]",
    ].join("\n"),
    nodeId: "autofit_a3_mount",
  });
  assert.equal(autoFit.result.ok, true, JSON.stringify(autoFit.result));
  assert.ok(
    !autoFit.result.diagnostics.some((d) => d.code === "VIEW_OVERLAPS_VIEW" || d.code === "VIEW_EXCEEDS_CELL"),
    JSON.stringify(autoFit.result.diagnostics),
  );
  assert.ok(
    autoFit.result.draftingWarnings?.some((w) => w.code === "AUTO_SCALED_TO_FIT"),
    JSON.stringify(autoFit.result.draftingWarnings),
  );
  const fitSvg = asNode(autoFit.ops[0]).fallback[0].vectorPayload;
  assert.match(fitSvg, /SCALE: 1:2 /);
  const vls = autoFit.result.viewLayouts;
  for (let i = 0; i < vls.length; i += 1) {
    for (let j = i + 1; j < vls.length; j += 1) {
      const a = vls[i];
      const b = vls[j];
      const ov = a.minX < b.maxX && b.minX < a.maxX && a.minY < b.maxY && b.minY < a.maxY;
      assert.equal(ov, false, `views ${a.view} and ${b.view} still overlap: ${JSON.stringify([a, b])}`);
    }
  }

  const clamped = await cadMod.cadEvalTool.execute({
    sourceCode: [
      "unit mm",
      "standard ISO",
      "box blank width=60 depth=40 height=10 center=[0,0,0]",
      "cylinder bore radius=8 height=14 segments=720 center=[0,0,0]",
      "boolean final op=subtract target=blank tools=[bore]",
      "sheet sh1 size=A3 orientation=landscape views=[front,top,right,iso]",
    ].join("\n"),
    nodeId: "clamp_720_test",
  });
  assert.equal(clamped.result.ok, true, JSON.stringify(clamped.result));
  assert.equal(clamped.result.solidMetrics.isWatertight, true);
  assert.ok(clamped.result.solidMetrics.triangleCount < 2500, `expected clamped tris < 2500, got ${clamped.result.solidMetrics.triangleCount}`);
});


test("DXF source patch preserves opaque records, translates inches and refuses ambiguous or protected input", async t => {
  cadMod.setCadWasmInstance(realCadWasm());
  t.after(() => cadMod.setCadWasmInstance(null));
  const node = { type:"plugin_node",pluginId:"heybiubiu.cad",nodeType:"cad_sketch",
    props:{ entities:[{ id:"l",kind:"line",x1:1,y1:2,x2:3,y2:4 }] } };
  const {content} = await cadMod.cadDxfExporter.exportDocument({document:{children:[node]}});
  const text = content.replace(/(\$INSUNITS\s+70\s+)4\b/, (_,prefix)=>prefix+"1")
    .replace(/(\r?\n\s*0\r?\nEOF)/,"\n999\nopaque Ω$1");
  const call = async (textContent,move) => (await cadMod.cadPatchDxfTool.execute({textContent,move})).result;
  const page = await call(text);
  assert.equal(page.ok,true,page.error);
  assert.equal(page.mmPerUnit,25.4);
  assert.equal(page.editableCount,1);
  const move = {handle:page.lines[0].handle,dxMm:25.4,dyMm:-50.8};
  const edited = await call(text,move);
  assert.equal(edited.ok,true,edited.error);
  assert.match(edited.textContent,/opaque Ω/);
  assert.deepEqual((await call(edited.textContent)).lines[0].xy,[2,0,4,2]);
  const locked = text.replace(/(\nLAYER\s+5\s+[^\n]+[\s\S]*?\n\s*70\s+)0\b/,(_,p)=>p+"4");
  assert.notEqual(locked,text);
  const duplicate = text.replace(/(\nLINE\s+5\s+[^\n]+\n)/, (_,s)=>s+"5\n"+move.handle+"\n");
  assert.notEqual(duplicate,text);
  for (const [source,change] of [[locked,move],[duplicate,move],[text,{...move,handle:"BAD"}],
    [text,{...move,dxMm:NaN}],[text.replace(/\$INSUNITS/,"$NO_UNITS"),move]]) {
    const refused = await call(source,change);
    assert.equal(refused.ok,false);
    assert.equal(refused.textContent,undefined);
  }
});

test("source-owned drawing recompiles and exports changes without trusting stale edges", async t => {
  cadMod.setCadWasmInstance(realCadWasm());
  t.after(() => cadMod.setCadWasmInstance(null));
  const ast = {schemaVersion:1,id:"part",unit:"mm",variables:{},layers:[],sheets:[],features:[],
    sketches:[{id:"s",plane:"XY",constraints:[],entities:[{kind:"rect",id:"r",origin:{x:20,y:20},width:5,height:5}]}]};
  const {ops} = await cadMod.cadEvalTool.execute({ast});
  const node = ops[0].node;
  const before = await cadMod.cadSheetCompiler.compileGeometry({props:node.props});
  ast.sketches[0].entities[0].width = 9;
  node.props.sourceCode = JSON.stringify(ast);
  const next = await cadMod.cadSheetCompiler.compileGeometry({props:node.props});
  assert.notEqual(next.island.vectorPayload,before.island.vectorPayload);
  const {content} = await cadMod.cadDxfExporter.exportDocument({document:{children:[node]}});
  const {drawing} = cadMod.invokeCadWasmJson("io.import_dxf",{dxf:content});
  assert.deepEqual(drawing.entities[0].end,[29,20]);
  const entities = ast.sketches[0].entities;
  for (let i=1;i<1200;i++) entities.push({...entities[0],id:"r"+i,origin:{x:8*(i%30),y:8*Math.floor(i/30)}});
  const large = (await cadMod.cadEvalTool.execute({ast})).ops[0].node;
  assert.match(large.props.sourceCode,/^cad:z1:/);
  assert.deepEqual(JSON.parse(cadMod.unpackSource(large.props.sourceCode)),ast);
  assert.equal(large.props.entities,undefined);
  const invalid = large.props.sourceCode.replace(/^cad:z1:./,"cad:z1:A");
  assert.notEqual(invalid,large.props.sourceCode);
  await assert.rejects(cadMod.cadSheetCompiler.compileGeometry({props:{...large.props,sourceCode:invalid}}));
  const replay = await cadMod.cadEvalTool.execute({sourceCode:large.props.sourceCode});
  assert.equal(replay.ops[0].node.fallback[0].vectorPayload,large.fallback[0].vectorPayload);
});

test("entity OSNAP ignores box corners, reuses cloned data and follows geometry edits", t => {
  cadMod.setCadWasmInstance(realCadWasm());
  t.after(() => cadMod.setCadWasmInstance(null));
  const a = {id:"a",kind:"line",x1:0,y1:0,x2:100,y2:100};
  const b = {id:"b",kind:"line",x1:30,y1:80,x2:30,y2:0};
  const node = {id:"n",x:10,y:10,width:100,height:100,pluginMeta:{entities:[a,b]}};
  const query = (x,y,activeNodeId) => cadMod.cadOsnapProvider.computeSnaps({
    nearbyNodes:[structuredClone(node)],pointerWorld:{x,y},modifiers:{},activeNodeId});
  assert.deepEqual(query(110,10),[]);
  assert.ok(query(110,110).some(g=>g.x===110 && g.y===110));
  assert.ok(query(40,40).some(g=>g.x===40 && g.y===40 && g.label===cadMod.tCad("snap.intersection")));
  assert.deepEqual(query(40,40,"n"),[]);
  a.y2=0;
  assert.deepEqual(query(110,110),[]);
  assert.ok(query(110,10).some(g=>g.x===110 && g.y===10));
});

test("section planes move the actual cut and hatch through a stepped shaft", t => {
  withKernel(t);
  const solid = cadMod.buildSolidViaWasm({features:[{id:"shaft",kind:"revolve",
    profileRz:[[0,0],[15,0],[15,20],[8,20],[8,40],[0,40]],segments:32,angleDeg:360}]});
  for (const [z,radius] of [[10,15],[30,8]]) {
    const collectEntities=[];
    const {viewLayouts:[v]}=cadMod.projectViewsViaWasm({solid,standard:"ISO",sheetSize:"A3",
      scaleRatio:1, views:["section"], viewSpecs:[{kind:"section",
        sectionPlane:{point:[0,0,z],normal:[0,0,3]}}],collectEntities});
    const hatch=collectEntities.filter(e=>e.layer==="HATCH");
    assert.ok(hatch.length>5);
    for (const line of hatch) {
      for (const [x,y] of [[line.x1,line.y1],[line.x2,line.y2]]) {
        const distance=Math.hypot(x-v.centerX,y-v.centerY);
        assert.ok(distance<=radius+1e-5 && distance>=radius*Math.cos(Math.PI/32)-1e-5);
      }
    }
  }
  const plane={point:[0,0,0],normal:[0,0,0]};
  assert.equal(cadMod.sheetOptions({viewSpecs:[{kind:"section",sectionPlane:plane}]}),null);
  assert.equal(cadMod.sheetOptions({viewSpecs:[{kind:"top",sectionPlane:{...plane,normal:[0,0,1]}}]}),null);
});

test("orbit hit testing misses blank space and through holes even inside the viewport", t => {
  withKernel(t);
  const mesh=cadMod.buildSolidViaWasm({features:[{id:"ring",kind:"extrude",depth:5,
    outer:[[-30,-30],[30,-30],[30,30],[-30,30]],holes:[[[-6,-6],[6,-6],[6,6],[-6,6]]]}]});
  const camera={cx:0,cy:0,zoom:1,mode:"3d",orbit:{target:[0,0,0],distance:5,
    yawDeg:0,pitchDeg:90,projection:"orthographic"}};
  const view={...viewportRequest,camera,source:{nodeType:"cad_solid_view",props:{mesh}}};
  const viewport=cadMod.cadViewport3d;
  assert.equal(viewport.attach(view).ok,true);
  t.after(()=>viewport.detach(view));
  const hit=(x,y)=>viewport.hitTest({...view,localPoint:{x,y}}).hit;
  assert.equal(hit(160,120),false);
  assert.equal(hit(1,1),false);
  assert.equal(hit(195,120),true);
});

test("large drawing inspection is bounded, pageable and has no implicit insert", async t => {
  withKernel(t);
  const entities=Array.from({length:700},(_,i)=>({ kind:"line", id:"l"+i, x1:i,y1:0,x2:i,y2:20 }));
  const node={ type:"plugin_node",pluginId:"heybiubiu.cad",nodeType:"cad_sketch",props:{entities} };
  const {content:textContent}=await cadMod.cadDxfExporter.exportDocument({document:{children:[node]}});
  const query=page=>cadMod.cadImportDrawingTool.execute({format:"dxf",textContent,page});
  const first=await query();
  assert.equal(first.ops,undefined);
  assert.equal(first.result.entityCount,700);
  assert.equal(first.result.drawing,undefined);
  assert.equal(first.result.items.length,64);
  assert.ok(Buffer.byteLength(JSON.stringify(first))<65536);
  const second=await query({offset:first.result.nextOffset,limit:2});
  assert.deepEqual(second.result.items.map(x=>x.start),[[64,0],[65,0]]);
  const last=await query({offset:699});
  assert.equal(last.result.nextOffset,null);
  assert.equal(last.result.items.length,1);
  for (const page of [{offset:-1},{limit:257},{blockIndex:9999},{collection:"foo"}]) {
    assert.equal((await query(page)).result.ok,false);
  }
});

test("paged archive mirrors do not duplicate geometry and lint after IPC", async t => {
  withKernel(t);
  const a={id:"a",type:"plugin_node",nodeType:"cad_sketch",pluginId:"heybiubiu.cad",
    props:{entities:[{id:"l",kind:"line",x1:0,y1:0,x2:1,y2:0}],sourceCode:"cad:z1:bad"}};
  const b={...a,id:"b",x:10};
  const document={pages:[{id:"p1",children:[a]},{id:"p2",children:[b]}],children:[structuredClone(a)]};
  const {content}=await cadMod.cadDxfExporter.exportDocument({document});
  const {drawing}=cadMod.invokeCadWasmJson("io.import_dxf",{dxf:content});
  assert.deepEqual(drawing.entities.map(e=>e.start),[[0,0],[10,0]]);
  const lint=await cadMod.cadLint.runLint(document,{});
  assert.deepEqual(lint.findings.filter(f=>f.rule==="CAD_SOURCE_INVALID").map(f=>f.nodeId),["a","b"]);
});

test("projected triangles batch disjoint faces without moving overlaps across another fill or a barrier", async () => {
  const { triangleBatches } = await import("../dist/triangle-batches.js");
  const renderer = triangleBatches(1024, 1024);
  const tri = (fill, x, size = 2) => {
    const points = [x, 10, x + size, 10, x, 10 + size];
    renderer.add(fill, points.join(" "), ...points);
  };
  tri("red", 4);
  tri("blue", 5);
  tri("red", 6);
  tri("red", 100);
  tri("grey", -100, 1400);
  tri("red", -1);
  tri("blue", 1);
  const paths = [];
  renderer.emit(paths);
  assert.deepEqual(paths.map(p => /fill="([^"]+)"/.exec(p)[1]), ["red", "blue", "red", "grey", "red", "blue"]);
  assert.equal(paths[0], '<path fill="red" d="M4 10 6 10 4 12ZM100 10 102 10 100 12Z"/>');
  assert.match(paths[2], /M6 10 /);
  assert.match(paths[4], /M-1 10 /);
});

test("triangle batches cap path length and do not omit the final partial group", async () => {
  const { triangleBatches } = await import("../dist/triangle-batches.js");
  const renderer = triangleBatches(4096, 4096);
  for (let i = 0; i < 257; i++) {
    const x = (i % 32) * 64 + 8, y = Math.floor(i / 32) * 64 + 8;
    const points = [x, y, x + 3, y, x, y + 3];
    renderer.add("red", points.join(" "), ...points);
  }
  const paths = [];
  renderer.emit(paths);
  assert.deepEqual(paths.map(p => p.match(/M/g).length), [256, 1]);
});

test("large sketch reuses only identical geometry and paint; rejects stale context and reorders safely", async () => {
  const { lowerSketch } = await import("../dist/lower-2d.js");
  const { paintIndependentChunks, lowerIndependentChunks } = await import("../dist/drawing-chunks.js");
  const { renderEntityPrimitives } = await import("../dist/svg-render.js");
  const sketch = { id: "dense", plane: "XY", constraints: [], layer: "HIDDEN", entities:
    Array.from({length: 9400}, (_,i) => ({kind:"rect",id:"r"+i,origin:{x:i,y:4},width:5,height:5})) };
  const before = lowerSketch(sketch, {});
  const render = entities => renderEntityPrimitives({entities});
  const original = render(before);
  const modified = structuredClone(sketch);
  modified.entities[4890].width = 9;
  const after = lowerSketch(modified, {});
  assert.equal(after.length, 37600);
  assert.equal(after.filter((e,i)=>e===before[i]).length, 37600-512);
  assert.ok(Object.isFrozen(after[0]));
  let painted = 0;
  const warm = paintIndependentChunks({ entities: after }, group => {
    painted += group.length;
    return render(structuredClone(group));
  });
  assert.equal(painted, 512);
  assert.notEqual(warm, original);
  assert.equal(warm, render(structuredClone(after)));
  assert.equal(renderEntityPrimitives({ entities:after, showHiddenLines:false }), "");
  assert.equal(render(after), warm);
  const swapped = after.slice();
  [swapped[1],swapped[513]]=[swapped[513],swapped[1]];
  assert.equal(render(swapped),render(structuredClone(swapped)));
  assert.notEqual(render(swapped),warm);
  const withHatch = [...after, {id:"h",kind:"hatch",pattern:"ANSI31",loops:[[{x:0,y:0},{x:5,y:0},{x:0,y:5}]]}];
  assert.equal(render(withHatch), render(structuredClone(withHatch)));
  assert.notEqual(lowerSketch(modified, {x:1})[0],after[0]);
  const changedLayer = lowerSketch({...modified,layer:"CENTER"},{x:1});
  assert.equal(changedLayer[0].layer,"CENTER");
  assert.equal(lowerIndependentChunks({...modified,constraints:[{}]}, {}, () => assert.fail()),undefined);
  assert.equal(lowerIndependentChunks(modified, {x:NaN}, () => assert.fail()),undefined);
  assert.equal(lowerIndependentChunks(modified, {x:-0}, () => assert.fail()),undefined);
});

test("source cache keeps exact UTF-8, rejects bad blocks even on warm reads and recovers", async t => {
  cadMod.setCadWasmInstance(realCadWasm());
  t.after(() => cadMod.setCadWasmInstance(null));
  const { packSource, unpackSource } = await import("../dist/source-code.js");
  const a = "a".repeat(95999)+"🔧"+"车床".repeat(18000);
  const b = a.slice(0,-1)+"轴";
  const p = packSource(a), q = packSource(b);
  assert.ok(p && q && p !== q);
  assert.equal(p.split(".")[0], q.split(".")[0]);
  assert.equal(unpackSource(p),a);
  assert.equal(unpackSource(q),b);
  assert.throws(()=>unpackSource(q+".AAAA"));
  assert.throws(()=>unpackSource(q+".".repeat(34)),/CAD_SOURCE_LIMIT/);
  assert.equal(unpackSource(q),b);
  assert.equal(packSource(a),p);
});

test("assembly: planar and point mates resolve forward references, rotations and resize", t => {
  withKernel(t);
  const block={kind:"box",width:12,depth:4,height:2};
  const tree={definitions:[{id:"body",features:[block]},{id:"pin",features:[{kind:"cylinder",radius:1,height:4}]}],
    instances:[{id:"cap",ref:"pin",mate:{to:"column",face:"z+",gap:1}},
      {id:"column",ref:"body",rz:90,at:[10,20,30]},
      {id:"marker",ref:"body",rz:90,mate:{to:"column",target:[18,0,0],anchor:[1,0,0]}}]};
  const run=()=>cadMod.resolveAssembly({assembly:tree});
  const initial=run();
  assert.deepEqual(initial.bom[0].placements,[{at:[10,20,34],rz:90}]);
  assert.deepEqual(initial.bom[1].placements[1],{at:[11,38,30],rz:180});
  block.height=8;
  assert.equal(run().bom[0].placements[0].at[2],37);
  tree.instances[0].mate.face="x+";
  assert.throws(run,/NONPLANAR/);
  tree.instances[0].mate={to:"cap",face:"z+"};
  assert.throws(run,/CYCLIC/);
  tree.instances[0].mate={to:"missing",face:"z+"};
  assert.throws(run,/MATE_TARGET/);
  tree.instances[0].at=[0,0,0];
  assert.throws(run,/PLACEMENT/);
});

test("assembly: analytic interference is not AABB overlap or polygon overlap", t=>{
  withKernel(t);
  const cyl={kind:"cylinder",radius:1,height:2,segments:9};
  const sphere={kind:"sphere",radius:1,segments:16};
  const box={kind:"box",width:2,depth:2,height:2};
  function pair(a,b,at){
    return cadMod.resolveAssembly({assembly:{definitions:[{id:"a",features:[a]},{id:"b",features:[b]}],
      instances:[{id:"first",ref:"a",at:[0,0,0]},{id:"second",ref:"b",at}]}});
  }
  for (const [a,b,pass,fail] of [
    [box,cyl,[1.8,1.8,0],[1.6,1.6,0]],
    [sphere,box,[1.7,1.7,1.7],[1.5,1.5,1.5]],
    [sphere,cyl,[1.8,0,1.8],[1.6,0,1.6]],
    [cyl,cyl,[1.5,1.5,0],[1.99,0,0]],
    [sphere,sphere,[1.5,1.5,0],[1.4,1.4,0]],
  ]) {
    assert.equal(pair(a,b,pass).instances.length,2);
    assert.equal(pair(b,a,[2,0,0]).instances.length,2);
    assert.throws(()=>pair(a,b,fail),/OVERLAPPING/);
    assert.throws(()=>pair(b,a,fail),/OVERLAPPING/);
  }
});

test("CAD linked part edits reject independent edits, missing members, locks and stale values", async t=>{
  withKernel(t);
  const req={nodeId:"drawing",ast:{schemaVersion:1,id:"motor",title:"Rotor",unit:"mm",variables:{},layers:[],sketches:[],features:[{id:"plate",kind:"box",width:60,depth:30,height:12,dependsOn:[]}],
sheets:Array.from({length:10},(_,i)=>({id:"s"+i,name:"page"+i,size:"A3",views:[{id:"v",kind:i%2?"iso":"front"}]}))}};
const edit={nodeId:"drawing",featureId:"plate",field:"width",expectedMm:60,valueMm:72};

  const {ops}=await cadMod.cadEvalTool.execute(req,{});
  const live=ops.map(o=>o.node);
  const run=(children,change=edit)=>cadMod.cadEditPartTool.execute(change,{document:{children}});
  const good=await run(live);
  assert.equal(good.ops.length,10);
  assert.equal(good.result.solidMetrics.volumeMm3,25920);
  for(const [mutate,pattern] of [
    [nodes=>nodes.pop(),/GROUP/],
    [nodes=>nodes[8].locked=true,/LOCKED/],
    [nodes=>nodes[6].props.scaleRatio=3,/DIVERGED/],
    [nodes=>nodes[3].props.sourceCode="{}",/DIVERGED/],
    [nodes=>nodes[4].id=nodes[3].id,/DUPLICATE/],
  ]){
    const nodes=structuredClone(live);mutate(nodes);
    const result=await run(nodes);
    assert.equal(result.result.ok,false);
    assert.match(result.result.error,pattern);
    assert.equal(result.ops,undefined);
  }
  const stale=await run(live,{...edit,expectedMm:59});
  assert.match(stale.result.error,/STALE/);
  assert.equal(stale.ops,undefined);
});

test("CAD DWG copy: malformed requests and unknown or locked targets never yield output", async t=>{
  withKernel(t);
  const buffer=readFileSync(path.join(PLUGIN_ROOT,"../../fixtures/dwg/mechanical_flange_r2010.dwg"));
  const dataBase64=buffer.toString("base64");
  const move={handle:"13",dxMm:10,dyMm:0};
  for(const arg of [{dataBase64,move},{dataBase64,move:{...move,handle:"ffffffffffffffff"}},
      {dataBase64,move:{...move,dxMm:0}},{dataBase64,move:{...move,dxMm:Infinity}},
      {dataBase64:"AA?=",move},{dataBase64:"AB==",move},{dataBase64,move,filePath:"out.dwg"}]){
    const out=await cadMod.cadPatchDwgTool.execute(arg,{});
    assert.equal(out.result.ok,false);
    assert.equal(out.result.dataBase64,undefined);
    assert.equal(out.ops,undefined);
  }
});

test("Item 2: end-to-end incremental compile mutates 1 block & 1 chunk on r10.width 5->12.75 with bit-exact cold parity", async t => {
  withKernel(t);
  const { createHash } = await import("node:crypto");
  const { clearChunkCache, getChunkCacheStats, setChunkCacheEntry, computeChunkBounds } = await import("../dist/drawing-chunks.js");
  const { clearSourceCache } = await import("../dist/source-code.js");
  const { rect } = await import("../../../scripts/cad-dense-input.mjs");
  const sha = s => createHash("sha256").update(s).digest("hex");

  // 1. Verify bounded 256-entry Worker-local LRU eviction
  clearChunkCache();
  const baseCtx = { sketchId: "lru", unit: "mm", layer: "0", variablesJson: "{}", scaleRatio: 1, standard: "ISO", showHiddenLines: true, showCenterlines: true };
  for (let i = 0; i < 280; i += 1) {
    setChunkCacheEntry(`[${i}]`, baseCtx, {
      entityIds: new Set([`e${i}`]),
      entities2d: [],
      bounds: computeChunkBounds([]),
      dimBoxes: [],
      gdtBoxes: [],
      svgFragment: "",
      snapChunkKey: `[${i}]`,
      hasHatch: false,
    });
  }
  const lruStats = getChunkCacheStats();
  assert.equal(lruStats.size, 256);
  assert.ok(lruStats.evictions >= 24);

  // 2. Full-AST incremental recompile on 9,400 rects: r10.width 5 -> 12.75 (length-changing edit near start!)
  clearChunkCache();
  clearSourceCache();
  const input = rect(9400);
  const first = await cadMod.cadEvalTool.execute({ ...input, nodeId: "inc", verificationDetail: "summary" });
  assert.equal(first.result.ok, true, first.result.error);
  assert.equal(first.result.incremental.totalChunks, 74);
  assert.equal(first.result.incremental.recomputedChunks, 74);
  assert.equal(first.result.incremental.cachedChunks, 0);
  assert.equal(first.result.incremental.totalEntities, 9400);

  const firstNode = first.ops[0].node;
  const firstBlocks = firstNode.props.sourceCode.split(".");
  assert.ok(firstBlocks.length > 1 && firstBlocks.length <= 32);
  assert.ok(Buffer.byteLength(JSON.stringify(firstNode.props), "utf8") <= 48 * 1024);

  input.ast.sketches[0].entities[10].width = 12.75;
  const second = await cadMod.cadEvalTool.execute({ ...input, nodeId: "inc", verificationDetail: "summary" });
  assert.equal(second.result.ok, true, second.result.error);
  assert.deepEqual(second.result.incremental, {
    totalChunks: 74,
    recomputedChunks: 1,
    cachedChunks: 73,
    totalEntities: 9400,
    recomputedEntities: 128,
  });
  const secondNode = second.ops[0].node;
  const secondBlocks = secondNode.props.sourceCode.split(".");
  assert.equal(secondBlocks.length, firstBlocks.length);
  assert.equal(secondBlocks.filter((b, i) => b !== firstBlocks[i]).length, 1, "r10.width 5->12.75 must mutate ONLY 1 cad:z1: block");
  assert.ok((secondNode.fallback[0].vectorPayload.match(/<line /g) ?? []).length >= 37600, "Regular single-sheet drawings must keep <line > elements");

  // 3. Patch mode on existing nodeId in context.document
  const patched = await cadMod.cadEvalTool.execute(
    {
      nodeId: "inc",
      verificationDetail: "summary",
      patch: { sketchId: "s", updates: [{ id: "r4890", patch: { width: 9 } }] },
    },
    { document: { pages: [{ id: "p1", children: [secondNode] }], children: [] } },
  );
  assert.equal(patched.result.ok, true, patched.result.error);
  assert.equal(patched.ops[0].type, "update_node");
  assert.equal(patched.result.incremental.recomputedChunks, 1);
  assert.equal(patched.result.incremental.cachedChunks, 73);
  const patchedSvg = patched.ops[0].patch.fallback[0].vectorPayload;
  const patchedSrc = patched.ops[0].patch.props.sourceCode;
  assert.equal(patchedSrc.split(".").filter((b, i) => b !== secondBlocks[i]).length, 1);

  // 4. Bit-exact parity with fresh cold compile
  clearChunkCache();
  clearSourceCache();
  input.ast.sketches[0].entities[4890].width = 9;
  const cold = await cadMod.cadEvalTool.execute({ ...input, nodeId: "inc", verificationDetail: "summary" });
  assert.equal(cold.result.ok, true, cold.result.error);
  assert.equal(sha(patchedSvg), sha(cold.ops[0].node.fallback[0].vectorPayload));
  assert.equal(patchedSrc, cold.ops[0].node.props.sourceCode);

  // 5. Reject locked node in patch mode & duplicate chunk IDs
  const locked = await cadMod.cadEvalTool.execute(
    { nodeId: "inc", patch: { sketchId: "s", updates: [{ id: "r0", patch: { width: 3 } }] } },
    { document: { pages: [{ id: "p1", children: [{ ...secondNode, locked: true }] }], children: [] } },
  );
  assert.equal(locked.result.ok, false);
  assert.match(locked.result.error, /LOCKED/);
});

test("Item 4: compact <path> tile SVG, TILE1 delta round-trip, 100-tile canvas build, single-tile patch, OSNAP & export", async t => {
  withKernel(t);
  const { encodeTileSource, decodeTileSource, packSource, unpackSource } = await import("../dist/source-code.js");
  const { renderCompactTileSvg } = await import("../dist/svg-render.js");

  // 1. Compact <path> batching for 10,000-line tile: ~140 KB SVG, < 16 <path> elements, 0 <line> elements
  const lines10k = Array.from({ length: 10000 }, (_, i) => {
    const x = (i % 100) * 10, y = Math.floor(i / 100) * 10;
    return { id: `l${i}`, kind: "line", layer: "VISIBLE", x1: x, y1: y, x2: x + 6, y2: y + 4 };
  });
  const tileSvg = renderCompactTileSvg({ width: 1000, height: 1000, entities: lines10k, tileId: "t_0_0" });
  const pathCount = (tileSvg.match(/<path /g) ?? []).length;
  assert.ok(pathCount >= 1 && pathCount < 16, `Expected < 16 <path> elements, got ${pathCount}`);
  assert.equal((tileSvg.match(/<line /g) ?? []).length, 0);
  assert.ok(Buffer.byteLength(tileSvg, "utf8") < 250_000, `Unexpected tile SVG bytes: ${Buffer.byteLength(tileSvg, "utf8")}`);

  // 2. TILE1 delta lossless round-trip (heterogeneous + bulge + custom layer + custom ID)
  const mixed = [
    { id: "t:e0", kind: "line", layer: "VISIBLE", x1: 1.25, y1: 2.5, x2: 10.75, y2: 8.125 },
    { id: "custom_c", kind: "circle", layer: "CENTER", cx: 50, cy: 40, r: 12.5 },
    { id: "t:e2", kind: "arc", layer: "HIDDEN", cx: 80, cy: 20, r: 10, startAngleDeg: 350, endAngleDeg: 10 },
    { id: "t:e3", kind: "polyline", layer: "0", closed: true, points: [{ x: 0, y: 0, bulge: 0.5 }, { x: 10, y: 0 }, { x: 10, y: 10 }] },
    { id: "t:e4", kind: "point", layer: "DIM", x1: 33.3, y1: 44.4 },
  ];
  const encoded = encodeTileSource({ tileId: "t", width: 1000, height: 1000, idPrefix: "t:e", entities: mixed });
  const decoded = decodeTileSource(unpackSource(packSource(encoded)));
  assert.deepEqual(decoded.entities, mixed);

  // 3. Build 2x2 tiled canvas (40,000 heterogeneous entities), patch 1 entity in 1 tile, verify OSNAP + DXF/DWG export
  const built = await cadMod.cadBuildTiledCanvasTool.execute({
    cols: 2,
    rows: 2,
    tileWidthMm: 1000,
    tileHeightMm: 1000,
    entitiesPerTile: 2000,
    nodeIdPrefix: "tile",
  });
  assert.equal(built.result.ok, true, built.result.error);
  assert.equal(built.result.tileCount, 4);
  assert.equal(built.result.totalEntities, 8000);
  assert.ok(built.result.maxPropsBytes < 48 * 1024);
  assert.ok(built.result.maxSvgPaths < 16);

  const tiles = built.ops.map((o) => o.node);
  const doc = { version: "2.40", activePageId: "p1", pages: [{ id: "p1", children: tiles }], children: [] };
  const targetBefore = tiles[1].props.sourceCode;
  const patchRes = await cadMod.cadPatchTileEntityTool.execute(
    { nodeId: tiles[1].id, entityIndex: 0, update: { dx: 2.5, dy: 0 } },
    { document: doc },
  );
  assert.equal(patchRes.result.ok, true, patchRes.result.error);
  assert.equal(patchRes.result.changedNodes, 1);
  assert.equal(patchRes.ops.length, 1);
  assert.equal(patchRes.ops[0].type, "update_node");
  assert.equal(patchRes.ops[0].nodeId, tiles[1].id);
  assert.notEqual(patchRes.ops[0].patch.props.sourceCode, targetBefore);

  // Apply patched node
  const nextTiles = tiles.map((n, i) => (i === 1 ? { ...n, props: patchRes.ops[0].patch.props, fallback: patchRes.ops[0].patch.fallback } : n));
  const nextDoc = { ...doc, pages: [{ id: "p1", children: nextTiles }] };

  // OSNAP must hit world coordinates of entity 0 inside tile_0_1 without paper-frame offset
  const tile1Ents = decodeTileSource(unpackSource(nextTiles[1].props.sourceCode)).entities;
  const e0 = tile1Ents[0];
  const worldPt = { x: nextTiles[1].x + e0.x1, y: nextTiles[1].y + e0.y1 };
  const snaps = cadMod.cadOsnapProvider.computeSnaps({
    pointerWorld: worldPt,
    nearbyNodes: nextTiles.map((n) => ({ id: n.id, x: n.x, y: n.y, width: n.width, height: n.height, pluginMeta: n.props })),
    modifiers: { shift: false, alt: false },
  });
  assert.ok(snaps.some((g) => Math.abs(g.x - worldPt.x) < 1e-3 && Math.abs(g.y - worldPt.y) < 1e-3), `Expected world snap at ${JSON.stringify(worldPt)}, got ${JSON.stringify(snaps)}`);

  // DXF & DWG export must include all 8,000 entities across 4 tiles with zero duplicate title-block frames
  for (const exp of [cadMod.cadDxfExporter, cadMod.cadDwgExporter]) {
    const out = await exp.exportDocument({ document: nextDoc });
    const drawing = typeof out.content === "string"
      ? cadMod.invokeCadWasmJson("io.import_dxf", { dxf: out.content }).drawing
      : cadMod.importDwgViaWasm(out.content);
    assert.equal(drawing.entities.length, 8000);
  }
});

test("Wave 1.5: >48 KiB tier2-occt props compact safely and replay via companion without Tier-1 fallback", async (t) => {
  withKernel(t);
  const sphereMesh = cadMod.buildSolidViaWasm({ features: [{ kind: "sphere", radius: 12, segments: 64 }] });
  assert.ok(Buffer.byteLength(JSON.stringify(sphereMesh)) > 64 * 1024);
  const OCCT_SHA = "a9335919fa64bfeaee3e241d3139ad134022682429c6688e20d8ca12093d33d9";
  const stepText = "ISO-10303-21;\nHEADER;\nFILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF'));\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n";
  const opsSeen = [];
  const host = {
    async invokeCompanion({ request }) {
      const req = JSON.parse(request);
      opsSeen.push(req.op);
      return JSON.stringify({
        meta: {
          tier: "tier2-occt",
          kernel: "replicad-opencascadejs",
          wasmVerified: true,
          wasmSha256: OCCT_SHA,
          license: "LGPL-2.1-only WITH OCCT-exception-1.0",
        },
        metrics: {
          isValid: true,
          isWatertight: true,
          solidCount: 1,
          volumeMm3: sphereMesh.volumeMm3,
          surfaceAreaMm2: sphereMesh.surfaceAreaMm2,
          centroidMm: sphereMesh.centroid,
          bboxMinMm: sphereMesh.bbox.min,
          bboxMaxMm: sphereMesh.bbox.max,
        },
        vertices: sphereMesh.vertices,
        indices: sphereMesh.indices,
        ...(req.op === "export" ? { schema: "AP242", step: stepText } : {}),
      });
    },
  };
  const features = [{ kind: "box", width: 20, height: 20, depth: 10 }, { kind: "fillet", radius: 2 }];
  const build = await cadMod.cadBuildSolidTool.execute({ features, tierPreference: "tier2-occt" }, { host });
  assert.equal(build.result.ok, true, JSON.stringify(build.result));
  const solidNode = JSON.parse(JSON.stringify(asNode(build.ops[0])));
  assert.ok(Buffer.byteLength(JSON.stringify(solidNode.props)) < 48 * 1024);
  assert.equal(solidNode.props.mesh, undefined);
  assert.equal(solidNode.props.metrics.tier, "tier2-occt");
  assert.equal(typeof solidNode.props.metrics.exactRecipe, "string");
  assert.equal(solidNode.props.metrics.triangleCount, sphereMesh.indices.length / 3);

  // Never fall through to Tier-1 for compacted tier2-occt nodes
  assert.equal(cadMod.resolveNodeMesh(solidNode.props), undefined);
  assert.equal(cadMod.resolveNodeMeshForFold(solidNode.props), undefined);
  const mutated = structuredClone(solidNode.props);
  mutated.features[1].radius = 3;
  assert.throws(() => cadMod.resolveNodeMesh(mutated), /BREP_STALE_PREVIEW/);
  assert.throws(() => cadMod.resolveNodeMeshForFold(mutated), /BREP_STALE_PREVIEW/);

  // Compiler validateProps preserves compacted tier2-occt metrics
  const vSolid = cadMod.cadSolidViewCompiler.validateProps(solidNode.props);
  assert.equal(vSolid.ok, true, vSolid.error);
  assert.equal(vSolid.value.metrics.tier, "tier2-occt");
  assert.equal(vSolid.value.metrics.exactRecipe, solidNode.props.metrics.exactRecipe);

  // foldToJsx and lint preserve compacted tier2-occt metadata with zero false tier2 warning
  const jsx = cadMod.foldCadNodeToJsx(solidNode);
  assert.equal(jsx.summaryProps.tier, "tier2-occt");
  assert.equal(jsx.summaryProps.watertight, true);
  assert.equal(jsx.summaryProps.triangles, sphereMesh.indices.length / 3);
  const lint = await cadMod.cadLint.runLint(
    { children: [solidNode] },
    { unit: "mm", scaleRatio: 1 },
  );
  assert.equal(lint.findings.length, 0, JSON.stringify(lint.findings));

  const document = { children: [solidNode] };
  // Offline BOM falls back to props.metrics without invoking companion
  opsSeen.length = 0;
  const bom = await cadMod.cadBomCsvExporter.exportDocument({ document });
  assert.equal(opsSeen.length, 0);
  assert.match(bom.content, new RegExp(sphereMesh.volumeMm3.toFixed(2)));

  // STEP & STL fail closed when companion absent
  await assert.rejects(cadMod.cadStepExporter.exportDocument({ document }), /Tier-2|OCCT/i);
  await assert.rejects(cadMod.cadStlExporter.exportDocument({ document }), /Tier-2|OCCT/i);

  // STEP replays exactly once with op="export"
  opsSeen.length = 0;
  const stepOut = await cadMod.cadStepExporter.exportDocument({ document, host });
  assert.deepEqual(opsSeen, ["export"]);
  assert.equal(stepOut.content, stepText);

  // STL replays via companion with op="build"
  opsSeen.length = 0;
  const stlOut = await cadMod.cadStlExporter.exportDocument({ document, host });
  assert.deepEqual(opsSeen, ["build"]);
  assert.equal(stlOut.content.length, 84 + sphereMesh.indices.length / 3 * 50);

  // Multi-sketch summary must NOT claim fully_constrained when remaining DOF > 0
  const mixedSk = await cadMod.cadEvalTool.execute({
    sourceCode: [
      "unit mm",
      "standard ISO",
      "sketch s_full plane=XY {",
      "  line a (0,0) (40,0)",
      "  constrain fixed a.start",
      "  constrain horizontal a",
      "  constrain distance a value=40",
      "}",
      "sketch s_under plane=XY {",
      "  circle pin (0,100) r=3",
      "  constrain diameter pin value=6",
      "}",
      "sheet sh1 size=A3 orientation=landscape views=[front]",
    ].join("\n"),
    nodeId: "mixed_sk_test",
  });
  assert.equal(mixedSk.result.ok, true, JSON.stringify(mixedSk.result));
  const mixedSvg = asNode(mixedSk.ops[0]).fallback[0].vectorPayload;
  assert.match(mixedSvg, /SKETCHES\(2\): under_constrained \| DOF: 2/);
});

test("Wave 2: 1:50 pure-2D strokeScale, clean orbit crease edges, and RADIUS_SINGLE_ANCHOR warning", async (t) => {
  withKernel(t);
  // 1. 1:50 pure-2D architectural sheet keeps paper-space strokes/text legible and passes ISO 5455 scale check
  const arch = await cadMod.cadEvalTool.execute({
    sourceCode: [
      "unit mm",
      "standard GB",
      'title "Arch Test"',
      "sketch s1 plane=XY {",
      "  line w1 (0,0) (12600,0)",
      "  line w2 (12600,0) (12600,8400)",
      "}",
      "sheet sh1 size=A2 orientation=landscape standard=GB scale=0.02 views=[]",
      "dimension d_span linear anchors=[(0,0),(12600,0)] textAt=(6300,-600) axis=x",
    ].join("\n"),
    nodeId: "wave2_arch_scale",
  });
  assert.equal(arch.result.ok, true, JSON.stringify(arch.result));
  assert.equal(arch.result.draftingWarnings?.some((w) => w.code === "NON_STANDARD_SCALE"), false);
  const archSvg = asNode(arch.ops[0]).fallback[0].vectorPayload;
  assert.match(archSvg, /stroke-width="25"/, "0.5 mm paper stroke at 1:50 must be 25 model mm");
  assert.match(archSvg, /font-size="175"/, "3.5 mm paper text at 1:50 must be 175 model mm");

  // 2. Orbit 3D box preview suppresses coplanar triangulation diagonals (<=12 real cube edges, no triangle stroke)
  const buildBox = await cadMod.cadBuildSolidTool.execute({ features: [{ kind: "box", width: 20, height: 10, depth: 15 }] });
  assert.equal(buildBox.result.ok, true, JSON.stringify(buildBox.result));
  const orbitSvg = asNode(buildBox.ops[0]).fallback[0].vectorPayload;
  const edgeLines = (orbitSvg.match(/<line [^>]*stroke="#1E293B"/g) ?? []).length;
  assert.ok(edgeLines > 0 && edgeLines <= 12, `expected <=12 cube crease edges (no diagonals), got ${edgeLines}`);
  assert.doesNotMatch(orbitSvg, /<polygon [^>]*stroke="#1E293B"/);

  // 3. Single-anchor radius without value/textOverride emits RADIUS_SINGLE_ANCHOR
  const radWarn = await cadMod.cadEvalTool.execute({
    sourceCode: [
      "unit mm",
      "standard ISO",
      "box blk width=40 depth=30 height=20 center=[0,0,0]",
      "sheet sh1 size=A3 orientation=landscape standard=ISO scale=1 views=[front,top]",
      "dimension d_bad radius anchors=[(250,140)] textAt=(223,128)",
    ].join("\n"),
    nodeId: "wave2_rad_warn",
  });
  assert.equal(radWarn.result.ok, true, JSON.stringify(radWarn.result));
  assert.ok(
    radWarn.result.draftingWarnings?.some((w) => w.code === "RADIUS_SINGLE_ANCHOR"),
    JSON.stringify(radWarn.result.draftingWarnings),
  );
});
