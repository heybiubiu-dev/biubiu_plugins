import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  BREP_I18N_KEYS,
  CadBrepEngine,
  TIER2_OCCT_PROVENANCE,
  buildRelativePluginWasmPath,
  buildWebCacheKey,
  checkMeshWatertight,
  computeTriangleMeshMetrics,
  fromManifoldMesh,
  toManifoldMesh,
  type BrepWasmLoader,
} from "../index.js";
import {
  createNodeBrepEngine,
  createNodeBrepLoader,
  installWasmToNodeCache,
} from "../node-cache.js";
import { computeBrep } from "../companion-job.js";
import { Worker } from "node:worker_threads";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// dist/test/brep-occt.test.js -> repo root is 4 levels up
const repoRoot = path.resolve(__dirname, "../../../..");
const fixturesRoot = path.join(repoRoot, "fixtures");
const requireFromHere = createRequire(import.meta.url);

function emptyLoader(): BrepWasmLoader {
  return {
    async loadReplicadWasm() {
      return null;
    },
    async loadOcctImportWasm() {
      return null;
    },
  };
}

function makeTempDir(prefix: string): Promise<string> {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

test("missing Tier-2 WASM emits structured i18n diagnostics with zero fake geometry", async () => {
  const engine = new CadBrepEngine({ loader: emptyLoader() });
  const status = await engine.getStatus();
  assert.equal(status.available, false);
  assert.equal(status.replicad.available, false);
  assert.equal(status.occtImport.available, false);

  const buildRes = await engine.buildSolid({ kind: "box", widthMm: 10, depthMm: 10, heightMm: 10 });
  assert.equal(buildRes.ok, false);
  assert.equal(buildRes.diagnostics[0]?.code, "BREP_WASM_NOT_INSTALLED");
  assert.equal(buildRes.diagnostics[0]?.i18nKey, BREP_I18N_KEYS.BREP_WASM_NOT_INSTALLED);

  const stepRes = await engine.importStep("ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n");
  assert.equal(stepRes.ok, false);
  assert.equal(stepRes.diagnostics[0]?.code, "BREP_WASM_NOT_INSTALLED");
  engine.dispose();
});

test("invalid WASM header and SHA-256 mismatch are rejected strictly", async () => {
  const badMagicEngine = new CadBrepEngine({
    loader: {
      async loadReplicadWasm() {
        return { bytes: new Uint8Array([1, 2, 3, 4]), source: "memory" };
      },
      async loadOcctImportWasm() {
        return null;
      },
    },
  });
  const badMagicRes = await badMagicEngine.buildSolid({ kind: "box", widthMm: 10, depthMm: 10, heightMm: 10 });
  assert.equal(badMagicRes.ok, false);
  assert.equal(badMagicRes.diagnostics[0]?.code, "BREP_WASM_INVALID_BINARY");
  badMagicEngine.dispose();

  const wrongHashBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0xde, 0xad]);
  const mismatchEngine = new CadBrepEngine({
    loader: {
      async loadReplicadWasm() {
        return { bytes: wrongHashBytes, source: "user-override", location: "/tmp/fake.wasm" };
      },
      async loadOcctImportWasm() {
        return null;
      },
      allowUnverifiedOverride: false,
    },
  });
  const mismatchRes = await mismatchEngine.buildSolid({ kind: "box", widthMm: 10, depthMm: 10, heightMm: 10 });
  assert.equal(mismatchRes.ok, false);
  assert.equal(mismatchRes.diagnostics[0]?.code, "BREP_WASM_SHA256_MISMATCH");
  mismatchEngine.dispose();
});

test("cache path helpers block traversal and build canonical content-addressed keys", () => {
  const sha = TIER2_OCCT_PROVENANCE.replicadOcct.sha256;
  assert.equal(buildWebCacheKey(sha, "replicad_single.wasm"), `https://biubiu.local/plugin-wasm/${sha}/replicad_single.wasm`);
  assert.equal(buildRelativePluginWasmPath(sha, "replicad_single.wasm"), `.biubiu/plugin-wasm/${sha}/replicad_single.wasm`);
  assert.throws(() => buildWebCacheKey("not-a-sha", "a.wasm"));
  assert.throws(() => buildWebCacheKey(sha, "../escape.wasm"));
});

test("Node atomic cache install and user-override WASM resolution work end-to-end", async () => {
  const tmpCache = await makeTempDir("biubiu-cad-wasm-cache-");
  try {
    const bundledWasmPath = requireFromHere.resolve("replicad-opencascadejs/wasm");
    const installed = await installWasmToNodeCache(
      bundledWasmPath,
      TIER2_OCCT_PROVENANCE.replicadOcct.sha256,
      TIER2_OCCT_PROVENANCE.replicadOcct.filename,
      tmpCache,
    );
    assert.equal(installed.sha256, TIER2_OCCT_PROVENANCE.replicadOcct.sha256);
    assert.equal(installed.bytes, TIER2_OCCT_PROVENANCE.replicadOcct.bytes);

    const cacheLoader = createNodeBrepLoader({
      cacheDir: tmpCache,
      allowBundledFallback: false,
      ignoreEnv: true,
    });
    const loaded = await cacheLoader.loadReplicadWasm();
    assert.ok(loaded);
    assert.equal(loaded.source, "cache");
    assert.equal(loaded.bytes.byteLength, TIER2_OCCT_PROVENANCE.replicadOcct.bytes);

    // User-replaceable path test (copy real WASM + append harmless custom section metadata byte? No: use valid copy with exact path).
    const overridePath = path.join(tmpCache, "custom_replicad.wasm");
    await fsp.copyFile(bundledWasmPath, overridePath);
    const overrideEngine = createNodeBrepEngine({
      brepWasmPath: overridePath,
      allowBundledFallback: false,
      ignoreEnv: true,
    });
    const status = await overrideEngine.getStatus();
    assert.equal(status.replicad.available, true);
    assert.equal(status.replicad.source, "user-override");
    assert.equal(status.replicad.verified, true);
    overrideEngine.dispose();
  } finally {
    await fsp.rm(tmpCache, { recursive: true, force: true });
  }
});

test("real OCCT rolling-ball Fillet, Chamfer, and Shell produce exact analytical volumes and watertight meshes", async () => {
  const engine = createNodeBrepEngine({ ignoreEnv: true });
  try {
    // Fillet 40x30x20 box R=3 on all edges
    const filletRes = await engine.buildSolid({
      kind: "fillet",
      radiusMm: 3,
      shape: { kind: "box", widthMm: 40, depthMm: 30, heightMm: 20 },
    });
    assert.equal(filletRes.ok, true);
    assert.equal(filletRes.engine.kernel, "replicad-opencascadejs");
    assert.equal(filletRes.engine.wasmVerified, true);
    assert.equal(filletRes.metrics.isValid, true);
    assert.equal(filletRes.metrics.isWatertight, true);
    // Exact OCCT rolling-ball fillet volume verified against analytical edge+corner deduction (~23340.849 mm^3)
    assert.ok(
      Math.abs(filletRes.metrics.volumeMm3 - 23340.849375) < 0.01,
      `unexpected fillet volume: ${filletRes.metrics.volumeMm3}`,
    );

    // Chamfer 40x30x20 box d=2 on all edges
    // Analytical: 24000 - 4*(40+30+20)*2 + 8*(16/3) = 24000 - 720 + 42.666667 = 23322.666667 mm^3
    const chamferRes = await engine.buildSolid({
      kind: "chamfer",
      distanceMm: 2,
      shape: { kind: "box", widthMm: 40, depthMm: 30, heightMm: 20 },
    });
    assert.equal(chamferRes.ok, true);
    assert.equal(chamferRes.metrics.isValid, true);
    assert.equal(chamferRes.metrics.isWatertight, true);
    const expectedChamferVol = 24000 - 720 + (8 * 16) / 3;
    assert.ok(
      Math.abs(chamferRes.metrics.volumeMm3 - expectedChamferVol) < 0.01,
      `unexpected chamfer volume: ${chamferRes.metrics.volumeMm3} vs ${expectedChamferVol}`,
    );

    // Shell 40x30x20 box t=2 open at top (z=20)
    // Exact analytical: 40*30*20 - 36*26*18 = 24000 - 16848 = 7152 mm^3
    const shellRes = await engine.buildSolid({
      kind: "shell",
      thicknessMm: 2,
      openFaces: { kind: "atZ", zMm: 20 },
      shape: { kind: "box", widthMm: 40, depthMm: 30, heightMm: 20 },
    });
    assert.equal(shellRes.ok, true);
    assert.equal(shellRes.metrics.isValid, true);
    assert.equal(shellRes.metrics.isWatertight, true);
    assert.ok(
      Math.abs(shellRes.metrics.volumeMm3 - 7152) < 0.01,
      `unexpected shell volume: ${shellRes.metrics.volumeMm3}`,
    );

    // Verify manifold-3d interop round-trip preserves watertightness & volume
    const mMesh = toManifoldMesh(shellRes.mesh);
    assert.equal(mMesh.numProp, 3);
    assert.ok(mMesh.vertProperties.length > 0);
    assert.ok(mMesh.triVerts.length > 0);
    const back = fromManifoldMesh(mMesh);
    assert.equal(checkMeshWatertight(back), true);
    const mMetrics = computeTriangleMeshMetrics(back);
    assert.ok(Math.abs(mMetrics.volumeMm3 - 7152) < 1.0);

    // Wave 2: fillet -> shell(normal [0,0,1]) -> chamfer succeeds as hollow housing (~97,947 mm³)
    const filBox = {
      kind: "fillet" as const,
      radiusMm: 10,
      edges: { kind: "vertical" as const },
      shape: { kind: "box" as const, widthMm: 120, depthMm: 80, heightMm: 45, centered: true },
    };
    const hollowHousing = await engine.buildSolid({
      kind: "chamfer",
      distanceMm: 1.5,
      edges: { kind: "atZ", zMm: 22.5 },
      shape: {
        kind: "shell",
        thicknessMm: 4,
        openFaces: { kind: "normal", direction: [0, 0, 1] },
        shape: filBox,
      },
    });
    assert.equal(hollowHousing.ok, true, hollowHousing.ok ? "" : JSON.stringify(hollowHousing.diagnostics));
    assert.ok(hollowHousing.metrics.volumeMm3 < 105_000 && hollowHousing.metrics.volumeMm3 > 90_000,
      `expected hollow volume ~97,947 mm³, got ${hollowHousing.metrics.volumeMm3}`);

    // Wave 2: fillet -> chamfer -> shell(normal [0,0,1]) MUST fail closed instead of silent no-op (~426,622 mm³)
    const badOrder = await engine.buildSolid({
      kind: "shell",
      thicknessMm: 4,
      openFaces: { kind: "normal", direction: [0, 0, 1] },
      shape: {
        kind: "chamfer",
        distanceMm: 2,
        edges: { kind: "horizontal" },
        shape: filBox,
      },
    });
    assert.equal(badOrder.ok, false);
    assert.equal(badOrder.diagnostics[0]?.code, "BREP_SHELL_FAILED");
  } finally {
    engine.dispose();
  }
});

test("STEP AP214 & AP242 export/import round-trip achieves < 0.1% volume error and analytical edge extraction", async () => {
  const engine = createNodeBrepEngine({ ignoreEnv: true });
  try {
    const drilledPlate = {
      kind: "subtract" as const,
      left: { kind: "box" as const, widthMm: 50, depthMm: 40, heightMm: 10 },
      right: { kind: "cylinder" as const, radiusMm: 6, heightMm: 14, locationMm: [0, 0, -2] as [number, number, number] },
    };
    const expectedVol = 50 * 40 * 10 - Math.PI * 36 * 10;

    // Test AP242 FIRST on a fresh engine to guard against OCCT default-init overriding schema to AP214
    for (const schema of ["AP242", "AP214"] as const) {
      const exported = await engine.exportStep(drilledPlate, { schema });
      assert.equal(exported.ok, true);
      assert.equal(exported.schema, schema);
      assert.ok(exported.stepData.includes("ISO-10303-21;"));
      if (schema === "AP214") {
        assert.ok(exported.stepData.includes("AUTOMOTIVE_DESIGN"));
      } else {
        assert.ok(exported.stepData.includes("AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF"));
      }
      assert.ok(Math.abs(exported.metrics.volumeMm3 - expectedVol) < 0.01);

      const reimported = await engine.importStep(exported.stepData, {
        projectViews: ["front", "top", "right", "iso"],
      });
      assert.equal(reimported.ok, true);
      assert.equal(reimported.metrics.isValid, true);
      assert.equal(reimported.metrics.isWatertight, true);

      const relErrPct = (Math.abs(reimported.metrics.volumeMm3 - expectedVol) / expectedVol) * 100;
      assert.ok(relErrPct < 0.1, `${schema} round-trip volume error too high: ${relErrPct}%`);

      // Verify analytical B-Rep edge curves include exact circle (radius 6 mm) and lines
      const circles = reimported.edges.filter((e) => e.curveType === "circle");
      const lines = reimported.edges.filter((e) => e.curveType === "line");
      assert.ok(circles.length >= 2, `expected >= 2 circular edges for bore, got ${circles.length}`);
      assert.ok(lines.length >= 12, `expected >= 12 linear edges for plate, got ${lines.length}`);
      assert.ok(circles.some((c) => Math.abs((c.radiusMm ?? 0) - 6) < 1e-4));

      // Verify real HLR projections
      assert.equal(reimported.hlr?.length, 4);
      for (const proj of reimported.hlr ?? []) {
        assert.ok(proj.visibleSvgPath.length > 0, `empty visible SVG path for ${proj.view}`);
        assert.ok(proj.combinedSvg.includes("<svg"));
        assert.ok(proj.combinedSvg.includes("mm\""));
      }
    }

    // Invalid & empty STEP inputs fail cleanly with structured diagnostics
    const emptyRes = await engine.importStep("");
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.diagnostics[0]?.code, "BREP_STEP_EMPTY");

    const badRes = await engine.importStep("not a step file");
    assert.equal(badRes.ok, false);
    assert.equal(badRes.diagnostics[0]?.code, "BREP_STEP_PARSE_FAILED");

    const guardRes = await engine.buildSolid(drilledPlate, { maxTriangles: 4 });
    assert.equal(guardRes.ok, false);
    assert.equal(guardRes.diagnostics[0]?.code, "BREP_MEMORY_GUARD");
  } finally {
    engine.dispose();
  }
});

test("occt-import-js reads real IGES and BREP files; exportIges fails honestly", async () => {
  const engine = createNodeBrepEngine({ ignoreEnv: true });
  try {
    const occtPkgDir = path.dirname(requireFromHere.resolve("occt-import-js/package.json"));
    const igesPath = path.join(occtPkgDir, "test", "testfiles", "cube-10x10mm", "Cube 10x10.igs");
    const igesBytes = await fsp.readFile(igesPath);
    const igesRes = await engine.importIges(igesBytes);
    assert.equal(igesRes.ok, true);
    assert.equal(igesRes.engine.kernel, "occt-import-js");
    assert.ok(igesRes.mesh.triangleCount >= 12);
    assert.ok(igesRes.metrics.volumeMm3 > 0);

    const brepPath = path.join(occtPkgDir, "test", "testfiles", "cax-if-brep", "as1_pe_203.brep");
    const brepBytes = await fsp.readFile(brepPath);
    const brepRes = await engine.importBrep(brepBytes);
    assert.equal(brepRes.ok, true);
    assert.ok(brepRes.mesh.triangleCount > 100);

    const exportIgesRes = await engine.exportIges({ kind: "box", widthMm: 10, depthMm: 10, heightMm: 10 });
    assert.equal(exportIgesRes.ok, false);
    assert.equal(exportIgesRes.diagnostics[0]?.code, "BREP_IGES_EXPORT_REQUIRES_CUSTOM_WASM");
  } finally {
    engine.dispose();
  }
});

test("Golden Corpus fixtures/step round-trips pass < 0.1% volume error and DXF/sketch files are well-formed", async () => {
  const manifestPath = path.join(fixturesRoot, "manifest.json");
  const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8")) as {
    step: Array<{
      path: string;
      schema: string;
      referenceMetrics: { volumeMm3: number };
    }>;
    dxf: Array<{ path: string }>;
    dwg: Array<{ path: string; magic: string; bytes: number; sourceEntityCount: number; roundTripEntityCount: number }>;
    sketches: Array<{ path: string; expectedStatus: string }>;
    goldenSvg: Array<{ path: string }>;
  };

  assert.ok(manifest.step.length >= 4);
  assert.ok(manifest.dxf.length >= 2);
  assert.ok(manifest.dwg.length >= 4);
  assert.ok(manifest.sketches.length >= 5);
  assert.ok(manifest.goldenSvg.length >= 5);

  for (const dwg of manifest.dwg) {
    const buf = await fsp.readFile(path.join(fixturesRoot, dwg.path));
    assert.equal(buf.byteLength, dwg.bytes);
    assert.equal(buf.subarray(0, 6).toString("ascii"), dwg.magic);
    assert.equal(dwg.roundTripEntityCount, dwg.sourceEntityCount);
  }

  const engine = createNodeBrepEngine({ ignoreEnv: true });
  try {
    for (const entry of manifest.step) {
      const fullPath = path.join(fixturesRoot, entry.path);
      const stepData = await fsp.readFile(fullPath, "utf8");
      if (entry.schema === "AP242") {
        assert.ok(
          stepData.includes("AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF"),
          `${entry.path} is missing AP242 FILE_SCHEMA`,
        );
      } else {
        assert.ok(stepData.includes("AUTOMOTIVE_DESIGN"), `${entry.path} is missing AP214 FILE_SCHEMA`);
      }
      const res = await engine.importStep(stepData);
      assert.equal(res.ok, true, `STEP import failed for ${entry.path}`);
      assert.equal(res.metrics.isValid, true, `STEP solid invalid for ${entry.path}`);
      const errPct =
        (Math.abs(res.metrics.volumeMm3 - entry.referenceMetrics.volumeMm3) /
          entry.referenceMetrics.volumeMm3) *
        100;
      assert.ok(errPct < 0.1, `${entry.path} volume error ${errPct}% >= 0.1%`);
    }
  } finally {
    engine.dispose();
  }

  for (const dxf of manifest.dxf) {
    const content = await fsp.readFile(path.join(fixturesRoot, dxf.path), "utf8");
    assert.ok(content.includes("HEADER") && content.includes("ENTITIES") && content.includes("EOF"));
    assert.ok(!content.includes("\r"), `CRLF found in ${dxf.path}`);
    assert.ok(!content.includes("\uFFFD"), `U+FFFD found in ${dxf.path}`);
  }
  const flangeDxf = await fsp.readFile(path.join(fixturesRoot, "dxf/mechanical_flange_r2000.dxf"), "utf8");
  for (const ent of ["LWPOLYLINE", "HATCH", "BLOCK", "INSERT", "DIMENSION", "SPLINE", "ELLIPSE", "ARC", "CIRCLE", "LINE", "TEXT", "MTEXT"]) {
    assert.ok(flangeDxf.includes(`\n${ent}\n`), `missing entity ${ent} in mechanical_flange_r2000.dxf`);
  }
  assert.ok(flangeDxf.includes("\n42\n"), "missing bulge group code 42 in mechanical_flange_r2000.dxf");

  for (const svg of manifest.goldenSvg) {
    const content = await fsp.readFile(path.join(fixturesRoot, svg.path), "utf8");
    assert.ok(content.startsWith("<svg "));
    assert.ok(content.includes("viewBox="));
    assert.ok(content.includes("mm\""));
  }
});

test("OCCT releases real operands and roots on success and mesh guard failure; mirrors respect plane offsets", async () => {
  const engine = createNodeBrepEngine({ ignoreEnv: true });
  const replicad = await import("replicad");
  const proto = replicad.Shape.prototype;
  const original = proto.delete;
  const released = new Set<object>();
  proto.delete = function () {
    if (this instanceof replicad.Solid || this instanceof replicad.Compound) released.add(this);
    original.call(this);
  };
  const box = { kind: "box", widthMm: 4, depthMm: 6, heightMm: 8 } as const;
  try {
    const result = await engine.buildSolid({
      kind: "union", left: box, right: { kind: "translate", shape: box, offsetMm: [2, 0, 0] },
    });
    assert.equal(result.ok, true);
    assert.ok(released.size >= 4, "translation receiver, two operands and boolean result");
    released.clear();
    const bad = await engine.buildSolid(box, { maxTriangles: 1 });
    assert.equal(bad.ok, false);
    assert.ok(released.size > 0, "mesh guard must still release the box");
    for (const plane of ["YZ", "XZ"] as const) {
      const mirrored = await engine.buildSolid({ kind: "mirror", plane, shape: box, offsetMm: 10 });
      assert.equal(mirrored.ok, true);
      assert.ok(Math.abs(mirrored.metrics.centroidMm[plane === "YZ" ? 0 : 1] - 20) < 1e-6);
    }
  } finally {
    proto.delete = original;
    engine.dispose();
  }
});

test("OCCT instantiates the verified snapshot, not the caller-owned loader buffer", async () => {
  const bytes = await fsp.readFile(requireFromHere.resolve("replicad-opencascadejs/wasm"));
  const engine = new CadBrepEngine({
    loader: { ...emptyLoader(), async loadReplicadWasm() { return { bytes, source: "memory" }; } },
    async replicadInit(options) {
      const init = (await import("replicad-opencascadejs")).default;
      const binary = options["wasmBinary"] as Uint8Array;
      assert.notEqual(binary.buffer, bytes.buffer);
      bytes[0] = 1;
      assert.equal(binary[0], 0);
      return init(options);
    },
  });
  try {
    const result = await engine.buildSolid({ kind: "box", widthMm: 1, depthMm: 2, heightMm: 3 });
    assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
    assert.ok(Math.abs(result.metrics.volumeMm3 - 6) < 1e-8);
  } finally {
    engine.dispose();
  }
});

test("four vertical fillets R3 to R5 preserve exact analytic volumes through AP242", async () => {
  const engine = createNodeBrepEngine({ignoreEnv:true});
  try {
    for (const radiusMm of [3,5]) {
      const body = await engine.buildSolid({
        kind:"fillet", radiusMm, edges:{kind:"vertical"},
        shape:{kind:"box", widthMm:60, depthMm:30, heightMm:40},
      }, { exportStep:"AP242" });
      assert.equal(body.ok,true);
      assert.equal(body.stepSchema,"AP242");
      assert.ok(body.stepData);
      const reopened = await engine.importStep(body.stepData);
      assert.equal(reopened.ok,true);
      const analytic = 60*30*40 - (4-Math.PI)*radiusMm**2*40;
      for (const result of [body,reopened]) {
        assert.equal(result.engine.wasmVerified,true);
        assert.equal(result.metrics.isValid,true);
        assert.equal(result.metrics.solidCount,1);
        assert.ok(Math.abs(result.metrics.volumeMm3 - analytic) < analytic * 1e-6);
      }
    }
  } finally { engine.dispose(); }
});

test("curved extrude (line/arc/arcBulge + hole), revolve, and cone hit exact analytical volumes (< 1e-6 rel err)", async () => {
  const engine = createNodeBrepEngine({ ignoreEnv: true });
  try {
    // 1. Extrude rectangle with semicircular top arc (arcBulge) and circular inner hole (two 3-point arcs)
    // Rect 20x10 (area 200) + top semicircle r=10 (area 50*pi) - hole r=3 (area 9*pi), height 5
    const stadiumHalfVol = (20 * 10 + 0.5 * Math.PI * 100 - Math.PI * 9) * 5;
    const extRes = await engine.buildSolid({
      kind: "extrude",
      heightMm: 5,
      profile: {
        start: [-10, 0],
        segments: [
          { kind: "line", to: [10, 0] },
          { kind: "line", to: [10, 10] },
          { kind: "arc", to: [-10, 10], via: [0, 20] },
          { kind: "line", to: [-10, 0] },
        ],
      },
      holes: [
        {
          start: [3, 5],
          segments: [
            { kind: "arcBulge", to: [-3, 5], bulge: 1 },
            { kind: "arcBulge", to: [3, 5], bulge: 1 },
          ],
        },
      ],
    });
    assert.equal(extRes.ok, true, JSON.stringify(extRes));
    assert.equal(extRes.metrics.isValid, true);
    assert.equal(extRes.metrics.isWatertight, true);
    const extErr = Math.abs(extRes.metrics.volumeMm3 - stadiumHalfVol) / stadiumHalfVol;
    assert.ok(extErr < 1e-6, `extrude rel error too high: ${extErr} (${extRes.metrics.volumeMm3} vs ${stadiumHalfVol})`);

    // 2. Revolve hollow bushing 360 deg and 180 deg
    const revProfile = {
      start: [2, 0] as [number, number],
      segments: [
        { kind: "line" as const, to: [5, 0] as [number, number] },
        { kind: "line" as const, to: [5, 10] as [number, number] },
        { kind: "line" as const, to: [2, 10] as [number, number] },
        { kind: "line" as const, to: [2, 0] as [number, number] },
      ],
    };
    const bushingVol = Math.PI * (25 - 4) * 10;
    for (const angleDeg of [360, 180]) {
      const revRes = await engine.buildSolid({ kind: "revolve", profile: revProfile, angleDeg });
      assert.equal(revRes.ok, true, JSON.stringify(revRes));
      const expected = bushingVol * (angleDeg / 360);
      const err = Math.abs(revRes.metrics.volumeMm3 - expected) / expected;
      assert.ok(err < 1e-6, `revolve ${angleDeg} rel error too high: ${err}`);
    }

    // 3. Cone frustum, upright cone, and inverted cone
    for (const [rb, rt, h] of [[6, 2, 10], [5, 0, 9], [0, 4, 8]] as const) {
      const coneRes = await engine.buildSolid({ kind: "cone", rBottomMm: rb, rTopMm: rt, heightMm: h });
      assert.equal(coneRes.ok, true, JSON.stringify(coneRes));
      const expected = (Math.PI * h * (rb * rb + rb * rt + rt * rt)) / 3;
      const err = Math.abs(coneRes.metrics.volumeMm3 - expected) / expected;
      assert.ok(err < 1e-6, `cone (${rb},${rt},${h}) rel error too high: ${err}`);
    }
  } finally {
    engine.dispose();
  }
});

test("computeBrep assembly_interference verifies flush contact, coaxial clearance, penetration volume, and SE(3) tilt", async () => {
  const plateRecipe = {
    v: 2,
    op: {
      kind: "subtract",
      left: { kind: "box", widthMm: 20, depthMm: 20, heightMm: 12, centered: true },
      right: { kind: "cylinder", radiusMm: 4.0, heightMm: 20, locationMm: [0, 0, -10], direction: [0, 0, 1] },
    },
  };
  const pinRecipe = (r: number) => ({
    v: 2,
    op: { kind: "cylinder", radiusMm: r, heightMm: 12, locationMm: [0, 0, -6], direction: [0, 0, 1] },
  });
  const tilt45X = [
    1, 0, 0, 0,
    0, Math.SQRT1_2, -Math.SQRT1_2, 0,
    0, Math.SQRT1_2, Math.SQRT1_2, 0,
  ];
  const ident = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];

  // Coaxial clearance (3.95) & exact fit (4.0) -> 0 clashes, even under 45-degree 3D tilt!
  for (const rPin of [3.95, 4.0]) {
    const raw = await computeBrep(
      JSON.stringify({
        op: "assembly_interference",
        definitions: { plate: plateRecipe, pin: pinRecipe(rPin) },
        occurrences: [
          { path: "plate", ref: "plate", matrix: tilt45X },
          { path: "pin", ref: "pin", matrix: tilt45X },
        ],
        pairs: [[0, 1]],
      }),
      createNodeBrepEngine({ ignoreEnv: true }),
    );
    const parsed = JSON.parse(raw);
    assert.equal(parsed.meta.wasmVerified, true);
    assert.equal(parsed.clashes.length, 0, `expected 0 clashes for rPin=${rPin}, got ${JSON.stringify(parsed.clashes)}`);
  }

  // Coaxial interference (r_hole=4.0, r_pin=4.2, h=12) -> pi*(4.2^2 - 4.0^2)*12 = 61.82654342264715 mm^3
  const expectedVol = Math.PI * (4.2 * 4.2 - 4.0 * 4.0) * 12;
  const clashRaw = await computeBrep(
    JSON.stringify({
      op: "assembly_interference",
      definitions: { plate: plateRecipe, pin: pinRecipe(4.2) },
      occurrences: [
        { path: "plate", ref: "plate", matrix: tilt45X },
        { path: "pin", ref: "pin", matrix: tilt45X },
      ],
      pairs: [[0, 1]],
    }),
    createNodeBrepEngine({ ignoreEnv: true }),
  );
  const clashParsed = JSON.parse(clashRaw);
  assert.equal(clashParsed.clashes.length, 1);
  assert.equal(clashParsed.clashes[0].pathA, "plate");
  assert.equal(clashParsed.clashes[0].pathB, "pin");
  assert.ok(
    Math.abs(clashParsed.clashes[0].volumeMm3 - expectedVol) / expectedVol < 1e-6,
    `unexpected penetration volume: ${clashParsed.clashes[0].volumeMm3} vs ${expectedVol}`,
  );

  // Flush planar, cylinder-cylinder, and sphere-sphere tangency -> 0 clashes
  const tanRaw = await computeBrep(
    JSON.stringify({
      op: "assembly_interference",
      definitions: {
        box: { v: 2, op: { kind: "box", widthMm: 10, depthMm: 10, heightMm: 10, centered: true } },
        cyl: { v: 2, op: { kind: "cylinder", radiusMm: 3, heightMm: 10, locationMm: [0, 0, -5] } },
        sph: { v: 2, op: { kind: "sphere", radiusMm: 3 } },
      },
      occurrences: [
        { path: "b1", ref: "box", at: [0, 0, 0], matrix: ident },
        { path: "b2", ref: "box", at: [10, 0, 0] },
        { path: "c1", ref: "cyl", at: [8, 0, 0] },
        { path: "c2", ref: "cyl", at: [14, 0, 0] },
        { path: "s1", ref: "sph", at: [0, 20, 0] },
        { path: "s2", ref: "sph", at: [6, 20, 0] },
      ],
      pairs: [[0, 1], [0, 2], [2, 3], [4, 5]],
    }),
    createNodeBrepEngine({ ignoreEnv: true }),
  );
  assert.equal(JSON.parse(tanRaw).clashes.length, 0);
});

test("companion worker supports both biubiu-companion-compute and legacy cad-occt-compute envelopes", async () => {
  const workerUrl = new URL("../companion.js", import.meta.url);
  const req = JSON.stringify({ op: "build", recipe: { size: [2, 3, 4], center: [0, 0, 0], finishes: [] } });

  const runWorker = (kind: string) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const w = new Worker(workerUrl, { workerData: { kind, raw: req }, execArgv: [] });
      w.once("error", reject);
      w.once("message", (msg) => {
        w.terminate().finally(() => resolve(msg as Record<string, unknown>));
      });
    });

  const hostMsg = await runWorker("biubiu-companion-compute");
  assert.equal(hostMsg.ok, true);
  assert.equal(typeof hostMsg.result, "string");
  assert.ok(Math.abs(JSON.parse(hostMsg.result as string).metrics.volumeMm3 - 24) < 1e-6);

  const legacyMsg = await runWorker("cad-occt-compute");
  assert.equal(typeof legacyMsg.value, "string");
  assert.ok(Math.abs(JSON.parse(legacyMsg.value as string).metrics.volumeMm3 - 24) < 1e-6);
});
