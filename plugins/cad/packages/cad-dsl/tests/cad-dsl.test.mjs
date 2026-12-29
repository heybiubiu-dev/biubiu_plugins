import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  convertLength,
  createCadDocument,
  detectTier2Promotion,
  evaluateVariables,
  findSelfIntersections,
  formatCadDsl,
  formatScaleRatio,
  fromMillimeters,
  getDownstreamFeatureIds,
  normalizeAngleDeg,
  normalizeDocumentToMm,
  normalizeUnitValue,
  parseCadDsl,
  parseExpression,
  parseScaleRatio,
  polygonArea,
  recommendStandardScale,
  scaleLengthExpression,
  sortFeatureTimeline,
  staggerOverlappingDimensions,
  tessellatePolyline,
  toMillimeters,
  verifyCadDocument,
} from "../dist/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");

test("zero-Node-builtin and zero-eval invariant in @heybiubiu/cad-dsl src & dist", () => {
  for (const dirName of ["src", "dist"]) {
    const dir = path.join(pkgRoot, dirName);
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".ts") || f.endsWith(".js"));
    assert.ok(files.length > 0, `expected files in ${dirName}`);
    for (const file of files) {
      const content = fs.readFileSync(path.join(dir, file), "utf8");
      assert.doesNotMatch(content, /from\s+["']node:/, `${dirName}/${file} imports node:*`);
      assert.doesNotMatch(content, /require\(["']node:/, `${dirName}/${file} requires node:*`);
      assert.doesNotMatch(content, /\bprocess\.|\bBuffer\.|\beval\s*\(|new\s+Function\b/, `${dirName}/${file} uses forbidden runtime global`);
    }
  }
});

test("canonical mm unit conversions and scale helpers", () => {
  assert.equal(toMillimeters(10, "mm"), 10);
  assert.equal(toMillimeters(2.5, "cm"), 25);
  assert.equal(toMillimeters(1.2, "m"), 1200);
  assert.equal(toMillimeters(1, "in"), 25.4);
  assert.equal(fromMillimeters(25.4, "in"), 1);
  assert.ok(Math.abs(convertLength(1, "in", "cm") - 2.54) < 1e-12);

  assert.equal(normalizeUnitValue("2.5 in").valueMm, 63.5);
  assert.equal(normalizeUnitValue("0.5m").valueMm, 500);
  assert.equal(normalizeUnitValue("12 cm").valueMm, 120);
  assert.equal(normalizeUnitValue(42, "cm").valueMm, 420);
  assert.throws(() => normalizeUnitValue("12 ft"), /Invalid length quantity/);

  assert.ok(Math.abs(normalizeAngleDeg("1.5707963267948966 rad") - 90) < 1e-9);
  assert.equal(normalizeAngleDeg("45deg"), 45);

  assert.equal(parseScaleRatio("1:2"), 0.5);
  assert.equal(parseScaleRatio("2:1"), 2);
  assert.equal(formatScaleRatio(0.5), "1:2");
  assert.equal(formatScaleRatio(2), "2:1");
  assert.equal(recommendStandardScale(0.35), 0.2);
});

test("expression parser & topological variable evaluator", () => {
  const res = evaluateVariables({
    width: { value: "4in" },
    height: { value: 50, unit: "mm" },
    diag: { value: "hypot($width, $height)" },
    wall: { value: "max(2, $height * 0.08)", min: 2, max: 10 },
    angleCos: { value: "cos(60)" },
    flag: { value: "$width > 100 ? 10 : 20" },
    power: { value: "2 ^ 3 ^ 2" }, // right-associative => 2^9 = 512
  });
  assert.equal(res.diagnostics.length, 0, JSON.stringify(res.diagnostics));
  assert.ok(Math.abs(res.numericMm.width - 101.6) < 1e-9);
  assert.ok(Math.abs(res.numericMm.diag - Math.hypot(101.6, 50)) < 1e-9);
  assert.equal(res.numericMm.wall, 4);
  assert.ok(Math.abs(res.numericMm.angleCos - 0.5) < 1e-9);
  assert.equal(res.numericMm.flag, 10);
  assert.equal(res.numericMm.power, 512);

  // Cycle detection
  const cyclic = evaluateVariables({
    a: { value: "$b + 1" },
    b: { value: "$a + 1" },
  });
  assert.ok(cyclic.diagnostics.some((d) => d.code === "EXPR_CYCLE"));

  // Division by zero & undefined var & range
  const bad = evaluateVariables({
    z: { value: "10 / 0" },
    u: { value: "$missing + 1" },
    r: { value: 1, min: 5 },
  });
  assert.ok(bad.diagnostics.some((d) => d.code === "EXPR_DIV_ZERO"));
  assert.ok(bad.diagnostics.some((d) => d.code === "EXPR_UNDEFINED_VAR"));
  assert.ok(bad.diagnostics.some((d) => d.code === "VAR_OUT_OF_RANGE"));

  assert.throws(() => parseExpression("width + 1"), /variable references/);
});

test("DSL parser & formatter round-trip and Tier-2 promotion detector", () => {
  const source = [
    "unit mm",
    "standard ISO",
    'title "Mounting Bracket"',
    "param $w = 120mm",
    "param $h = 80mm",
    'layer CUT color="$cad.layer.cut" lineType=continuous lineWeight=0.25 spot="DIE_CUT"',
    "sketch base plane=XY {",
    "  rect r1 (0, 0) ($w, $h)",
    "  circle c1 ($w / 2, $h / 2) r=10",
    "  constrain distance (r1.p0, r1.p1) $w id=c_w",
    "}",
    "extrude body from=base depth=12",
    'fillet edge_r target=body radius=3 edges="top"',
    'export_step out target=body file="bracket.step" schema=AP214',
    "sheet s1 size=A3 scale=1:1 views=[front, top, right, iso]",
  ].join("\n");

  const parsed = parseCadDsl(source, "bracket");
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  assert.equal(parsed.document.sketches.length, 1);
  assert.equal(parsed.document.features.length, 3);
  assert.equal(parsed.document.sheets.length, 1);
  assert.equal(parsed.document.sheets[0].views.length, 4);

  const promotion = detectTier2Promotion(parsed.document);
  assert.equal(promotion.required, true);
  assert.equal(promotion.tier, "tier2");
  assert.deepEqual(promotion.operations.sort(), ["exportStep", "fillet"]);

  const formatted = formatCadDsl(parsed.document);
  const reparsed = parseCadDsl(formatted, "bracket");
  assert.equal(reparsed.ok, true, JSON.stringify(reparsed.errors));
  assert.equal(reparsed.document.features.length, 3);
  assert.equal(reparsed.document.layers[0].spotColor, "DIE_CUT");

  // CamelCase aliases
  const aliased = parseCadDsl('importStep imp file="part.step"\nexportStep exp target=imp file="out.step"');
  assert.equal(aliased.ok, true);
  assert.deepEqual(detectTier2Promotion(aliased.document).operations.sort(), ["exportStep", "importStep"]);

  // Suppressed Tier-2 feature demotes cleanly back to Tier-1
  const csgOnly = parseCadDsl(
    'sketch s plane=XY {\n  rect r (0,0) (10,10)\n}\nextrude b from=s depth=5\nfillet f target=b radius=1 suppressed=true',
  );
  assert.equal(csgOnly.ok, true);
  const demoted = detectTier2Promotion(csgOnly.document);
  assert.equal(demoted.required, false);
  assert.equal(demoted.tier, "tier1");
  assert.equal(demoted.suppressedReasons.length, 1);
});

test("3D feature timeline DAG sorting, downstream lookup, and cycle detection", () => {
  const sorted = sortFeatureTimeline(
    [
      { id: "cut", kind: "boolean", booleanOp: "subtract", targetFeatureId: "base", toolFeatureIds: ["hole"], dependsOn: [] },
      { id: "hole", kind: "extrude", sketchId: "s_hole", depth: 20, dependsOn: [] },
      { id: "base", kind: "extrude", sketchId: "s_base", depth: 10, dependsOn: [] },
    ],
    new Set(["s_base", "s_hole"]),
  );
  assert.equal(sorted.diagnostics.length, 0);
  assert.ok(sorted.orderIds.indexOf("base") < sorted.orderIds.indexOf("cut"));
  assert.ok(sorted.orderIds.indexOf("hole") < sorted.orderIds.indexOf("cut"));
  assert.deepEqual(getDownstreamFeatureIds(sorted.sorted, "base"), ["cut"]);

  const cyclic = sortFeatureTimeline([
    { id: "a", kind: "mirror", targetFeatureId: "b", dependsOn: [] },
    { id: "b", kind: "mirror", targetFeatureId: "a", dependsOn: [] },
  ]);
  assert.ok(cyclic.diagnostics.some((d) => d.code === "DAG_CYCLE"));
});

test("geometry2d bulge tessellation and bowtie self-intersection detection", () => {
  const semicircle = tessellatePolyline(
    [
      { x: 0, y: 0, bulge: 1 },
      { x: 10, y: 0, bulge: 0 },
    ],
    false,
  );
  assert.ok(semicircle.length > 5);
  assert.ok(Math.abs(polygonArea([...semicircle]) - 0.5 * Math.PI * 25) < 1.5);

  const bowtie = [
    { x: 0, y: 0 },
    { x: 10, y: 10 },
    { x: 10, y: 0 },
    { x: 0, y: 10 },
  ];
  assert.ok(findSelfIntersections(bowtie, true).length >= 1);

  const square = [
    { x: 0, y: 0 },
    { x: 10, y: 0 },
    { x: 10, y: 10 },
    { x: 0, y: 10 },
  ];
  assert.equal(findSelfIntersections(square, true).length, 0);
  assert.equal(polygonArea(square), 100);
});

test("3-layer verification gate catches Layer 1 topology & DOF errors", () => {
  const badDoc = createCadDocument({
    id: "bad-l1",
    sketches: [
      {
        id: "open_sk",
        plane: "XY",
        dofStatus: "over_constrained",
        conflictingConstraintIds: ["c1", "c2"],
        entities: [
          { kind: "line", id: "l1", start: { x: 0, y: 0 }, end: { x: 10, y: 0 } },
          { kind: "line", id: "l2", start: { x: 10, y: 0 }, end: { x: 10, y: 10 } },
        ],
        constraints: [],
      },
      {
        id: "bowtie_sk",
        plane: "XY",
        entities: [
          {
            kind: "polyline",
            id: "poly_bad",
            closed: true,
            vertices: [
              { x: 0, y: 0 },
              { x: 20, y: 20 },
              { x: 20, y: 0 },
              { x: 0, y: 20 },
            ],
          },
        ],
        constraints: [],
      },
      {
        id: "cross_lines",
        plane: "XY",
        entities: [
          { kind: "line", id: "a", start: { x: 0, y: 0 }, end: { x: 10, y: 10 } },
          { kind: "line", id: "b", start: { x: 0, y: 10 }, end: { x: 10, y: 0 } },
        ],
        constraints: [],
      },
    ],
    features: [{ id: "ext1", kind: "extrude", sketchId: "open_sk", depth: 5, dependsOn: [] }],
    solidMetrics: [
      { featureId: "ext1", isWatertight: false, volumeMm3: -12, areaMm2: 0, nonManifoldEdges: 3 },
    ],
  });

  const report = verifyCadDocument(badDoc);
  assert.equal(report.passed, false);
  assert.equal(report.layer1.passed, false);
  const codes = new Set(report.layer1.issues.map((i) => i.code));
  assert.ok(codes.has("OPEN_LOOP"));
  assert.ok(codes.has("DOF_OVER_CONSTRAINED"));
  assert.ok(codes.has("SELF_INTERSECTION"));
  assert.ok(codes.has("NON_WATERTIGHT_SOLID"));
  assert.ok(codes.has("NON_MANIFOLD_EDGES"));
  assert.ok(codes.has("NON_POSITIVE_VOLUME"));
  assert.ok(codes.has("NON_POSITIVE_AREA"));
});

test("3-layer verification gate checks Layer 2 rules, auto-staggers dimensions, and emits Layer 3 hotspot crops", () => {
  const doc = createCadDocument({
    id: "floorplan-check",
    sheets: [
      {
        id: "sh1",
        name: "A3 Plan",
        size: "A3",
        orientation: "landscape",
        views: [
          {
            id: "v_out",
            kind: "front",
            scale: "1:1",
            originMm: { x: 30, y: 30 },
            bboxMm: { minX: 30, minY: 30, maxX: 450, maxY: 200 },
          },
        ],
        titleBlock: {
          id: "tb1",
          standard: "ISO",
          title: "Plan",
          bboxMm: { minX: 250, minY: 10, maxX: 410, maxY: 60 },
        },
      },
    ],
    features: [
      { id: "wall", kind: "extrude", depth: 0.4, dependsOn: [] },
      { id: "f1", kind: "fillet", targetFeatureId: "wall", radius: 0.05, bendRadius: 0.2, dependsOn: ["wall"] },
    ],
    corridors: [
      { id: "c_std", clearWidthMm: 550, accessible: false },
      { id: "c_acc", clearWidthMm: 820, accessible: true },
    ],
    turningCircles: [
      { id: "tc_small", center: { x: 100, y: 100 }, diameterMm: 1400 },
      { id: "tc_obs", center: { x: 2000, y: 2000 }, diameterMm: 1600 },
    ],
    obstacles: [
      { id: "column_1", bboxMm: { minX: 2200, minY: 1900, maxX: 2400, maxY: 2100 } },
    ],
    dimensions: [
      { id: "d1", kind: "linear", sheetId: "sh1", anchorPoints: [{ x: 100, y: 100 }, { x: 150, y: 100 }], textPos: { x: 125, y: 120 }, value: 50, textHeightMm: 3.5 },
      { id: "d2", kind: "linear", sheetId: "sh1", anchorPoints: [{ x: 100, y: 100 }, { x: 155, y: 100 }], textPos: { x: 125, y: 120 }, value: 55, textHeightMm: 3.5 },
      { id: "d3", kind: "linear", sheetId: "sh1", anchorPoints: [{ x: 100, y: 100 }, { x: 160, y: 100 }], textPos: { x: 125, y: 120 }, value: 60, textHeightMm: 2.0 },
    ],
    gdtFrames: [
      { id: "g1", characteristic: "flatness", toleranceValueMm: 0.05, datums: ["A"], position: { x: 125, y: 120 }, sheetId: "sh1" },
    ],
  });

  const report = verifyCadDocument(doc, { autoHeal: true });
  assert.equal(report.passed, false);
  const l2Codes = new Set(report.layer2.issues.map((i) => i.code));
  assert.ok(l2Codes.has("VIEW_OUT_OF_SHEET_BOUNDS"));
  assert.ok(l2Codes.has("VIEW_OVERLAPS_TITLE_BLOCK"));
  assert.ok(l2Codes.has("MIN_THICKNESS_VIOLATION"));
  assert.ok(l2Codes.has("MIN_FILLET_RADIUS_VIOLATION"));
  assert.ok(l2Codes.has("MIN_BEND_RADIUS_VIOLATION"));
  assert.ok(l2Codes.has("CORRIDOR_CLEARANCE"));
  assert.ok(l2Codes.has("CORRIDOR_ACCESSIBLE_CLEARANCE"));
  assert.ok(l2Codes.has("TURNING_CIRCLE_TOO_SMALL"));
  assert.ok(l2Codes.has("TURNING_CIRCLE_OBSTRUCTED"));
  assert.ok(l2Codes.has("TEXT_HEIGHT_TOO_SMALL"));

  // Auto-stagger healer resolved all overlapping dimensions + GD&T frame!
  assert.ok(report.healingActions.length >= 3);
  assert.equal(l2Codes.has("DIMENSION_TEXT_OVERLAP"), false);

  // Layer 3 hotspot crops include title block, dense dimensions, and issue hotspots
  const reasons = new Set(report.hotspotCrops.map((c) => c.reason));
  assert.ok(reasons.has("title_block"));
  assert.ok(reasons.has("dense_dimensions"));
  assert.ok(reasons.has("clearance_junction") || reasons.has("issue_hotspot"));
  for (const crop of report.hotspotCrops) {
    assert.ok(crop.bboxMm.x2 > crop.bboxMm.x1);
    assert.ok(crop.bboxMm.y2 > crop.bboxMm.y1);
    if (crop.normalizedRect) {
      assert.ok(crop.normalizedRect.x1 >= 0 && crop.normalizedRect.x2 <= 1);
      assert.ok(crop.normalizedRect.y1 >= 0 && crop.normalizedRect.y2 <= 1);
    }
  }
});

test("inch-unit document normalizes cleanly to canonical mm and passes verification", () => {
  const inchDoc = createCadDocument({
    id: "inch-plate",
    unit: "in",
    variables: { plate_w: { value: 4, unit: "in" } },
    sketches: [
      {
        id: "base",
        plane: "XY",
        dofStatus: "fully_constrained",
        entities: [{ kind: "rect", id: "r1", origin: { x: 0, y: 0 }, width: "$plate_w", height: 2 }],
        constraints: [],
      },
    ],
    features: [{ id: "ext", kind: "extrude", sketchId: "base", depth: 0.5, dependsOn: [] }],
    solidMetrics: [{ featureId: "ext", isWatertight: true, volumeMm3: 65548.256, areaMm2: 14193.52 }],
    corridors: [{ id: "aisle", clearWidthMm: 40, accessible: true }], // 40 in = 1016 mm >= 900 mm
    turningCircles: [{ id: "tc", center: { x: 0, y: 0 }, diameterMm: 61 }], // 61 in = 1549.4 mm >= 1525 mm
  });

  const normalized = normalizeDocumentToMm(inchDoc);
  assert.equal(normalized.unit, "mm");
  assert.ok(Math.abs(normalized.variables.plate_w.value - 101.6) < 1e-9);
  assert.equal(normalized.features[0].depth, 12.7);
  assert.equal(normalized.corridors[0].clearWidthMm, 1016);
  assert.ok(Math.abs(normalized.turningCircles[0].diameterMm - 1549.4) < 1e-9);

  const report = verifyCadDocument(inchDoc);
  assert.equal(report.passed, true, JSON.stringify(report.issues));
  assert.equal(report.tier2Promotion.tier, "tier1");
});

test("normalizeDocumentToMm scales bare unitless literals in expressions while preserving explicit units, $vars, and multipliers", () => {
  const doc = createCadDocument({
    id: "inch-exprs",
    unit: "in",
    variables: {
      w: { value: 4, unit: "in" }, // 101.6 mm
      w_plus_bare: { value: "$w + 1" }, // 101.6 + 25.4 = 127 mm
      w_plus_explicit: { value: "$w + 10mm" }, // 101.6 + 10 = 111.6 mm
      w_times_scalar: { value: "$w * 2" }, // 203.2 mm (multiplier 2 MUST NOT scale!)
      w_div_scalar: { value: "$w / 2" }, // 50.8 mm (divisor 2 MUST NOT scale!)
      bare_sum: { value: "2 + 3" }, // 5 in = 127 mm
      bare_prod: { value: "2 * 3" }, // 6 in = 152.4 mm
      angle_cos: { value: "cos(60)" }, // scalar 0.5 MUST NOT scale!
    },
    sketches: [
      {
        id: "sk",
        plane: "XY",
        entities: [
          {
            kind: "rect",
            id: "r1",
            origin: { x: 0, y: 0 },
            width: "2 + 3", // 127 mm
            height: "$w + 10mm", // 111.6 mm
          },
        ],
        constraints: [],
      },
    ],
    features: [{ id: "ext", kind: "extrude", sketchId: "sk", depth: "max($w / 2, 1)", dependsOn: [] }],
  });

  const normalized = normalizeDocumentToMm(doc);
  assert.equal(normalized.unit, "mm");
  const evalRes = evaluateVariables(normalized.variables);
  assert.equal(evalRes.diagnostics.length, 0, JSON.stringify(evalRes.diagnostics));
  assert.ok(Math.abs(evalRes.numericMm.w - 101.6) < 1e-9);
  assert.ok(Math.abs(evalRes.numericMm.w_plus_bare - 127) < 1e-9);
  assert.ok(Math.abs(evalRes.numericMm.w_plus_explicit - 111.6) < 1e-9);
  assert.ok(Math.abs(evalRes.numericMm.w_times_scalar - 203.2) < 1e-9);
  assert.ok(Math.abs(evalRes.numericMm.w_div_scalar - 50.8) < 1e-9);
  assert.ok(Math.abs(evalRes.numericMm.bare_sum - 127) < 1e-9);
  assert.ok(Math.abs(evalRes.numericMm.bare_prod - 152.4) < 1e-9);
  assert.ok(Math.abs(evalRes.numericMm.angle_cos - 0.5) < 1e-9);

  // Verify entity & feature expressions evaluate to exact mm
  const rect = normalized.sketches[0].entities[0];
  assert.equal(rect.width, "(50.8 + 76.2)");
  assert.equal(rect.height, "$w + 10mm");
  const scaledDepth = scaleLengthExpression("max($w / 2, 1)", 25.4, new Set(["w"]));
  assert.equal(scaledDepth, "max(($w / 2), 25.4)");
  assert.equal(normalized.features[0].depth, "max(($w / 2), 25.4)");

  // Compare ternary and explicit unit preservation
  assert.equal(
    scaleLengthExpression("$w > 2 ? $w + 1 : 3mm", 25.4, new Set(["w"])),
    "(($w > 50.8) ? ($w + 25.4) : 3mm)",
  );
  // Nested trig inside length expression leaves 60 deg untouched while scaling outer length
  assert.equal(scaleLengthExpression("2 * cos(60)", 25.4, new Set()), "((2 * cos(60)) * 25.4)");
});

test("staggerOverlappingDimensions separates stacked labels with leader tip sync", () => {
  const res = staggerOverlappingDimensions(
    [
      {
        id: "a",
        kind: "linear",
        anchorPoints: [{ x: 0, y: 0 }, { x: 10, y: 0 }],
        textPos: { x: 50, y: 50 },
        value: 10,
      },
      {
        id: "b",
        kind: "linear",
        anchorPoints: [{ x: 0, y: 0 }, { x: 12, y: 0 }],
        textPos: { x: 50, y: 50 },
        value: 12,
        leaderPoints: [{ x: 12, y: 0 }, { x: 50, y: 50 }],
      },
    ],
    [],
    {},
    6,
  );
  assert.equal(res.remainingOverlaps, 0);
  assert.ok(res.dimensions[1].textPos.y > res.dimensions[0].textPos.y);
  assert.deepEqual(res.dimensions[1].leaderPoints[0], { x: 12, y: 0 });
  assert.deepEqual(res.dimensions[1].leaderPoints[1], res.dimensions[1].textPos);
});

test("mixed-unit variables, block geometry, inserts and hatch loops normalize once", () => {
  const mixed = normalizeDocumentToMm(createCadDocument({
    id: "mixed", variables: { w: { value: 2, unit: "in", max: 3 }, d: { value: "2+3", unit: "cm" } },
  }));
  assert.equal(mixed.variables.w.value, 50.8);
  assert.equal(evaluateVariables(mixed.variables).values.d, 50);
  assert.equal(normalizeDocumentToMm(mixed), mixed);
  const p = { x: 1, y: 2 };
  const scaled = normalizeDocumentToMm(createCadDocument({
    id: "blocks", unit: "cm", blocks: [{ id: "b", basePoint: p, entities: [{ kind: "point", p }] }],
    blockInserts: [{ blockId: "b", position: p, scaleX: 2 }], hatches: [{ boundaryLoops: [[p]] }],
  }));
  for (const point of [scaled.blocks[0].basePoint, scaled.blocks[0].entities[0].p,
    scaled.blockInserts[0].position, scaled.hatches[0].boundaryLoops[0][0]]) {
    assert.deepEqual(point, { x: 10, y: 20 });
  }
  assert.equal(scaled.blockInserts[0].scaleX, 2);
});

test("expression limits reject overflow and inherited object members", () => {
  assert.throws(() => parseExpression("1e999"));
  assert.throws(() => normalizeAngleDeg("1e999rad"));
  assert.throws(() => toMillimeters(1e308, "m"));
  assert.ok(evaluateVariables({ x: { value: "$constructor" } }).diagnostics.some((d) => d.code === "EXPR_UNDEFINED_VAR"));
});

test("reverse dependency chains do not exhaust the JS stack or include the source as its own downstream", () => {
  const chain = Array.from({ length: 12000 }, (_, i) => ({
    id: String(i), kind: "extrude", dependsOn: i === 11999 ? [] : [String(i + 1)],
  }));
  const result = sortFeatureTimeline(chain);
  assert.equal(result.orderIds[0], "11999");
  assert.equal(result.orderIds.length, chain.length);
  chain.at(-1).dependsOn = ["0"];
  assert.ok(sortFeatureTimeline(chain).diagnostics.some((d) => d.code === "DAG_CYCLE"));
  assert.equal(getDownstreamFeatureIds(chain, "0").length, chain.length - 1);
});

test("verification rejects overflow throughout converted geometry before healing or JSON", () => {
  const p = { x: 1e307, y: 1 }, zero = { x: 0, y: 0 };
  for (const data of [
    { blocks: [{ id: "b", basePoint: p, entities: [] }] },
    { blocks: [{ id: "b", entities: [{ kind: "circle", center: zero, radius: p.x }] }] },
    { blockInserts: [{ position: p }] },
    { blockInserts: [{ position: zero, scaleX: Infinity }] },
    { hatches: [{ boundaryLoops: [[zero, p, zero]] }] },
    { sketches: [{ id: "s", entities: [{ kind: "point", p }], constraints: [] }] },
    { dimensions: [{ anchorPoints: [zero], textPos: zero, value: p.x }] },
    { dimensions: [{ anchorPoints: [zero], textPos: p }] },
    { variables: { length: { value: 1, max: p.x } } },
  ]) {
    const doc = createCadDocument({ id: "overflow", unit: "m", ...data });
    assert.throws(() => normalizeDocumentToMm(doc), /Non-finite CAD value/);
    const report = verifyCadDocument(doc);
    assert.equal(report.passed, false);
    assert.equal(report.issues[0].code, "INVALID_UNIT_CONVERSION");
    assert.doesNotMatch(JSON.stringify(report), /:null/);
  }
  const expr = createCadDocument({ id: "expr", blockInserts: [{ position: zero, scaleY: "1e307 * 1000" }] });
  assert.equal(verifyCadDocument(expr).issues[0].code, "INVALID_SCALAR");
});

test("C-P1-01: recursively scale dimensional arrays but not directions, angles or indices", () => {
  const p = [1,2,3], q = [10,20,30], uv = [1,2];
  const feature = {
    op: "union", id: "body", dependsOn: [],
    a: { op: "mirror", plane_point: p, plane_normal: p, planePoint: p, planeNormal: p,
      target: { op: "mesh", positions: [p], indices: [p] } },
    b: { op: "circularPattern", count: 3, axis: p, total_angle_deg: 90, totalAngleDeg: 90,
      target: { op:"cone", r_bottom: 2, r_top: 0, height: 3, center: p, segments: 32 } },
  };
  const doc = createCadDocument({ id:"scale", unit:"cm", features:[
    feature,
    { op:"loft", profiles:[[p]], divs_u:4, divsV:6 },
    { op:"sweep", rail:[p], profile:[p], divsU:5, divs_v:7 },
    { op:"revolve", profile_rz:[uv], profileRz:[uv], angleDeg:90, angle_deg:90 },
    { op:"extrude", outer:[uv], holes:[[uv]], z0:2, height:5 },
    { kind:"extrude", depth:3, profile:{kind:"rect", origin:{x:1,y:2}, width:3, height:4, cornerRadius:1} },
  ] });
  const [root, loft, sweep, revolve, extrude, rect] = normalizeDocumentToMm(doc).features;
  assert.deepEqual(root.a, { op:"mirror", plane_point:q, planePoint:q, planeNormal:p, plane_normal:p,
    target:{op:"mesh",positions:[q],indices:[p]} });
  assert.deepEqual(root.b, { ...feature.b, target:{op:"cone",r_bottom:20,r_top:0,height:30,center:q,segments:32} });
  assert.deepEqual(loft, {op:"loft", profiles:[[q]], divs_u:4, divsV:6});
  assert.deepEqual(sweep, {op:"sweep", rail:[q], profile:[q], divsU:5, divs_v:7});
  assert.deepEqual(revolve, {op:"revolve", profile_rz:[[10,20]], profileRz:[[10,20]], angleDeg:90, angle_deg:90});
  assert.deepEqual(extrude, {op:"extrude", outer:[[10,20]], holes:[[[10,20]]], z0:20, height:50});
  assert.deepEqual(rect, {kind:"extrude", depth:30, profile:{kind:"rect", origin:{x:10,y:20}, width:30, height:40, cornerRadius:10}});
  assert.deepEqual(feature.a.plane_point, [1,2,3]);
});

test("C-P1-05: raw sheet AST verification refuses unsupported options without throwing", () => {
  for (const patch of [{ size:"B9" }, { orientation:"diagonal" }, { views:[{ kind:"bogus" }] }]) {
    const doc = createCadDocument({ id:"invalid", sheets:[{id:"s", name:"s", size:"A3", views:[], ...patch}] });
    const report = verifyCadDocument(doc);
    assert.equal(report.passed, false);
    assert.equal(report.issues[0].code, "INVALID_SHEET");
  }
});

test("D-P1-01: infer slot categories across nested features, drawings and variable aliases", () => {
  const p={x:0,y:0};
  const scalarKeys=["n","k","segments","u","v","angle","direction","rotation","sx","sy","hatch","degree","sheet","view","arc","constraint","dimension"];
  const variables=Object.fromEntries(scalarKeys.map(k=>[k,{value:2}]));
  variables.n={value:"$k + 1"};
  const doc=createCadDocument({id:"dimensions",unit:"cm",variables:{...variables,w:{value:4},r:{value:1},
    count:{value:5,unit:"count"},factor:{value:3,unit:"scalar"}},
    features:[{kind:"linearPattern",count:"$n",step:["$w",0,0],target:{kind:"rotate",axis:["$direction",0,0],angle_deg:"$angle",
      target:{kind:"loft",divs_u:"$u",divsV:"$v",segments:"$segments",profiles:[[[0,0,"$r"]]]}}}],
    sketches:[{id:"s",plane:"XY",constraints:[{kind:"angle",value:"$constraint"}],entities:[
      {kind:"arc",center:p,startAngleDeg:"$arc",endAngleDeg:180,radius:"$r"}]}],
    dimensions:[{kind:"angular",value:"$dimension",textPos:p,anchorPoints:[p,p,p]}],
    blocks:[{id:"b",entities:[{kind:"spline",degree:"$degree",controlPoints:[p,p]}]}],
    blockInserts:[{blockId:"b",position:p,rotationDeg:"$rotation",scaleX:"$sx",scaleY:"$sy"}],
    hatches:[{scale:"$hatch",boundaryLoops:[]}],
    gdtFrames:[{position:p,toleranceValueMm:"$r"}],
    sheets:[{size:"A3",scale:"$sheet",views:[{kind:"front",scale:"$view"}]}]});
  const normalized=normalizeDocumentToMm(doc);
  const {numericMm}=evaluateVariables(normalized.variables);
  for(const k of scalarKeys) assert.equal(numericMm[k],k==="n"?3:2,k);
  assert.deepEqual([numericMm.w,numericMm.r,numericMm.count,numericMm.factor],[40,10,5,3]);
  for(const patch of [{corridors:[{clearWidthMm:"$k"}]}, {turningCircles:[{diameterMm:"$n",center:p}]},
    {gdtFrames:[{position:p,toleranceValueMm:"$direction"}]}]) {
    assert.throws(()=>normalizeDocumentToMm({...doc,...patch}),/AMBIGUOUS_VARIABLE_DIMENSION/);
  }
});

test("D-P1-02/D-P2-01/02: DSL retains construction, explicit origin and pattern parameters", () => {
  const source=["sketch base plane=XY {","rect r (30,0) (20,10)","circle c (1,1) r=1 construction=true","}",
    "extrude e from=base depth=5","pattern_linear p target=e spacing=30 dir=(0,1,0) count=3",
    "mirror m target=p plane=XZ","sheet s size=A3 origin=(80,90) views=[front]"].join("\n");
  const parsed=parseCadDsl(source);
  assert.equal(parsed.ok,true);
  for(const doc of [parsed.document,parseCadDsl(formatCadDsl(parsed.document)).document]){
    assert.equal(doc.sketches[0].entities[1].construction,true);
    assert.deepEqual(doc.features[1].dir,[0,1,0]);
    assert.equal(doc.features[1].count,3);
    assert.equal(doc.features[1].spacing,30);
    assert.equal(doc.features[2].plane,"XZ");
    assert.deepEqual(doc.sheets[0].views[0].originMm,{x:80,y:90});
    assert.equal(doc.sheets[0].views[0].bboxMm,undefined);
  }
});

test("R5 B1: AST product fixed point, ratios, comparisons and explicit units",()=>{
  const normalize=(width,vars={},extra={},unit="cm")=>normalizeDocumentToMm(createCadDocument({
    id:"typed",unit,variables:{a:{value:3},b:{value:2},...vars},features:[{kind:"box",width,...extra}]}));
  const values=(...args)=>evaluateVariables(normalize(...args).variables).numericMm;
  assert.throws(()=>normalize("$a * $b"),/AMBIGUOUS_VARIABLE_DIMENSION/);
  assert.throws(()=>normalize("$a ^ 2"),/AMBIGUOUS_VARIABLE_DIMENSION/);
  assert.throws(()=>normalize("$a * $b",{}, {height:"$a",depth:"$b"}),/AMBIGUOUS_VARIABLE_DIMENSION/);
  assert.throws(()=>normalize("$a",{a:{value:1,unit:"count"}},{},"mm"),/AMBIGUOUS_VARIABLE_DIMENSION: \$a/);
  assert.throws(()=>normalize("$a",{a:{value:1,unit:"mm"}},{axis:["$a",0,0]},"mm"),/AMBIGUOUS_VARIABLE_DIMENSION/);
  assert.throws(()=>normalize("$a",{a:{value:1,unit:"cm"}},{angleDeg:"$a"}),/AMBIGUOUS_VARIABLE_DIMENSION/);
  assert.throws(()=>normalize("$a > $b ? $a : 1",{b:{value:1,unit:"scalar"}}),/AMBIGUOUS_VARIABLE_DIMENSION/);
  assert.deepEqual(values("$a * $b",{}, {height:"$b"}),{a:3,b:20});
  assert.deepEqual(values("$a * $b",{b:{value:"$n",unit:"none"},n:{value:2}}),{a:30,n:2,b:2});
  assert.deepEqual(values("sin($a) * max(abs($b), 1)"),{a:3,b:20});
  assert.deepEqual(values("$a > $b ? $a : 1",{}, {count:"$a / $b"}),{a:30,b:20});
  assert.deepEqual(values("clamp($a, 1, 5) / $b",{}, {count:"$b"}),{a:30,b:2});
});

test("R5 B4: dimension axis and rotation expressions round trip",()=>{
  const parsed=parseCadDsl("dimension d linear anchors=[(0,0),(3,4)] textAt=(10,4) axis=y rotationDeg=$angle");
  assert.equal(parsed.ok,true,JSON.stringify(parsed.errors));
  const [dim]=parsed.document.dimensions;
  assert.equal(dim.axis,"y");
  assert.equal(dim.rotationDeg,"$angle");
  assert.deepEqual(parseCadDsl(formatCadDsl(parsed.document)).document.dimensions,[dim]);
});

test("R5 B6: one explicit origin per sheet view",()=>{
  const prefix="sheet s views=[front,top] ";
  for(const arg of ["origin=(75,60)","origins=[(75,60)]","origins=[(75,60),(220,60),(0,0)]"])
    assert.equal(parseCadDsl(prefix+arg).ok,false,arg);
  const parsed=parseCadDsl(prefix+"origins=[(75,60),(220,60)]");
  assert.equal(parsed.ok,true);
  const views=parsed.document.sheets[0].views;
  assert.deepEqual(views.map(v=>v.originMm),[{x:75,y:60},{x:220,y:60}]);
  assert.deepEqual(parseCadDsl(formatCadDsl(parsed.document)).document.sheets[0].views,views);
});

test("R5 B1: unit literals, scalar division and nested ratios propagate to leaves",()=>{
  const normalized=(width,count,variables)=>normalizeDocumentToMm(createCadDocument({id:"expr",unit:"cm",variables,
    features:[{kind:"box",width,count}]}));
  const scalar={s:{value:3,unit:"count"}}, length={w:{value:2,unit:"cm"}};
  assert.throws(()=>normalized("$w * 2cm",1,length),/AMBIGUOUS_VARIABLE_DIMENSION/);
  assert.equal(evaluateVariables(normalized("$s * 2cm",1,scalar).variables).values.s,3);
  assert.equal(evaluateVariables(normalized(1,"$n / 2",{n:{value:6}}).variables).values.n,6);
  const {features:[feature],variables}=normalized("$w * (($w + 1) / $w)",1,length);
  assert.equal(evaluateVariables({...variables,answer:{value:feature.width}}).values.answer,30);
});

test("R5 B1: length ratios use document units inside count expressions and definitions",()=>{
  const doc=createCadDocument({id:"ratios",unit:"cm",variables:{
    w:{value:4,unit:"cm"},n:{unit:"count",value:"($w + 2) / 2"}},
    features:[{kind:"linearPattern",count:"($w + 2) / 2",step:[5,0,0]}]});
  const normalized=normalizeDocumentToMm(doc);
  const {values}=evaluateVariables({...normalized.variables,inline:{value:normalized.features[0].count}});
  assert.deepEqual(values,{w:40,n:3,inline:3});
});

test("R7 B4: sketch plane offsets survive formatting and unit normalization", () => {
  const parsed = parseCadDsl("unit cm\nsketch a plane=XZ z=2 { rect r (0,0) (1,2) }");
  assert.equal(parsed.ok,true);
  const doc = parseCadDsl(formatCadDsl(parsed.document)).document;
  assert.equal(doc.sketches[0].offsetMm,2);
  assert.equal(normalizeDocumentToMm(doc).sketches[0].offsetMm,20);
});

test("titleBlock without bboxMm never crashes verifyCadDocument and still detects default bottom-right overlap", () => {
  const parsed = parseCadDsl(
    'unit mm\nstandard ISO\ntitle "No BBox Test"\nsheet s1 size=A3 orientation=landscape views=[front] partNumber=P-01',
  );
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  const report = verifyCadDocument(parsed.document, { autoHeal: true });
  assert.equal(report.passed, true);
  assert.ok(report.hotspotCrops.some((c) => c.reason === "title_block"));

  const overlapDoc = {
    ...parsed.document,
    sheets: [
      {
        ...parsed.document.sheets[0],
        titleBlock: { id: "tb1", standard: "ISO", title: "Overlap Check" },
        views: [
          {
            id: "v1",
            kind: "front",
            bboxMm: { minX: 250, minY: 255, maxX: 350, maxY: 280 },
          },
        ],
      },
    ],
  };
  const overlapReport = verifyCadDocument(overlapDoc, { autoHeal: false });
  assert.equal(overlapReport.passed, false);
  assert.ok(
    overlapReport.layer2.issues.some((i) => i.code === "VIEW_OVERLAPS_TITLE_BLOCK"),
    JSON.stringify(overlapReport.layer2.issues),
  );
});

test("Shift-Left: standard GB/T aliases to GB at top-level and inside titleBlock JSON", () => {
  const src = [
    "unit mm",
    "standard GB/T",
    'title "GBT Alias Test"',
    'sheet s1 size=A3 orientation=landscape standard=GB/T views=[front] titleBlock="{\\"title\\":\\"GBT Alias\\",\\"standard\\":\\"GB/T\\"}"',
  ].join("\n");
  const parsed = parseCadDsl(src);
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  assert.equal(parsed.document.standard, "GB");
  assert.equal(parsed.document.sheets[0].standard, "GB");
  assert.equal(parsed.document.sheets[0].titleBlock.standard, "GB");
  const report = verifyCadDocument(parsed.document, { autoHeal: true });
  assert.equal(report.passed, true, JSON.stringify(report));
});

test("Shift-Left: JSON AST sketch omitting constraints normalizes and validates without throwing", () => {
  const ast = {
    schemaVersion: 1,
    id: "missing_constraints_doc",
    title: "Missing Constraints",
    unit: "mm",
    standard: "ISO",
    variables: {},
    layers: [],
    sketches: [
      {
        id: "sk1",
        plane: "XY",
        entities: [
          { id: "r1", kind: "rect", origin: { x: 0, y: 0 }, width: 40, height: 20 },
        ],
      },
    ],
    features: [],
    sheets: [{ id: "s1", size: "A3", orientation: "landscape", standard: "ISO", views: [] }],
  };
  const report = verifyCadDocument(ast, { autoHeal: true });
  assert.equal(report.passed, true, JSON.stringify(report));
});

test("section planes round-trip by view, preserving model millimetres and the normal", () => {
  const source = "sheet page size=A3 views=[front,section] sectionPlanes=[auto,[0,0,25,0,0,1]]";
  const parsed = parseCadDsl(source);
  assert.equal(parsed.ok,true);
  const again = parseCadDsl(formatCadDsl(parsed.document));
  assert.equal(again.ok,true);
  assert.equal(again.document.sheets[0].views[0].sectionPlane,undefined);
  assert.deepEqual(again.document.sheets[0].views[1].sectionPlane,{point:[0,0,25],normal:[0,0,1]});
  for (const invalid of [source.replace("front,section","front,top"),
    source.replace("25,0,0,1","25,0,0,0"),source.replace("auto,","")]) {
    assert.equal(parseCadDsl(invalid).ok,false);
  }
});
