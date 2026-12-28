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

test("jsx-fold hides expanded fallback primitives and exposes compact semantic props", () => {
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
      mesh: {
        vertices: [0, 0, 0, 10, 0, 0, 0, 10, 0],
        indices: [0, 1, 2],
        volumeMm3: 1234.56,
        isWatertight: true,
        tier: "tier1-mit",
      },
    },
  });
  assert.equal(solidJsx.tag, "CadSolidView");
  assert.equal(solidJsx.summaryProps?.vertices, 3);
  assert.equal(solidJsx.summaryProps?.triangles, 1);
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
