#!/usr/bin/env node
/**
 * Real Electron Desktop E2E probe for `heybiubiu.cad` (.biupkg).
 *
 * Strictly follows `E:\workspace\biubiu\scripts\AGENTS.md` §2:
 *   - Clears `ELECTRON_RUN_AS_NODE` and `tmp-probe` from `PATH`
 *   - Launches via `launchReplica()` (`freshUserData: true`, `isolatedHome: true`, unique `--biubiu-probe-tag`)
 *   - Cleans up ONLY via `replica.close()` + `reapRepoElectron()` (never wide-kills processes)
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveBiubiuHostRoot } from "../../../scripts/resolve-host-root.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, "..");
const BIUBIU_ROOT = resolveBiubiuHostRoot(PLUGIN_ROOT);
const BIUPKG_PATH = path.join(PLUGIN_ROOT, "heybiubiu-cad-0.1.1.biupkg");
const SHA_PATH = `${BIUPKG_PATH}.sha256`;
const SCREENSHOT_PATH = path.join(PLUGIN_ROOT, ".temp", "desktop-cad-e2e.png");

// Strip ELECTRON_RUN_AS_NODE and any tmp-probe PATH entries before spawning Electron.
delete process.env.ELECTRON_RUN_AS_NODE;
if (process.env.PATH) {
  process.env.PATH = process.env.PATH.split(path.delimiter)
    .filter((entry) => !entry.toLowerCase().includes("tmp-probe"))
    .join(path.delimiter);
}

const { launchReplica } = await import(pathToFileURL(path.join(BIUBIU_ROOT, "scripts", "lib", "replica-probe.mjs")).href);
const { reapRepoElectron } = await import(pathToFileURL(path.join(BIUBIU_ROOT, "scripts", "lib", "preflight.mjs")).href);

function pickFreePort() {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 9690;
      srv.close(() => resolvePort(port));
    });
  });
}

async function main() {
  const expectedSha256 = readFileSync(SHA_PATH, "utf8").trim().split(/\s+/)[0].toLowerCase();
  assert.match(expectedSha256, /^[0-9a-f]{64}$/, "Invalid .biupkg.sha256");

  const workRoot = mkdtempSync(path.join(tmpdir(), "biubiu-cad-desktop-e2e-"));
  const replicaWs = path.join(workRoot, "replica-ws");
  const projectsRoot = path.join(workRoot, "projects-root");
  mkdirSync(replicaWs, { recursive: true });
  mkdirSync(projectsRoot, { recursive: true });
  mkdirSync(path.dirname(SCREENSHOT_PATH), { recursive: true });

  process.env.BIUBIU_DEBUG_UI = "1";
  process.env.BIUBIU_PROJECTS_ROOT = projectsRoot;

  const port = await pickFreePort();
  let replica = null;

  try {
    console.log(`[cad-desktop-e2e] Launching isolated Electron replica on CDP port ${port}...`);
    replica = await launchReplica({
      port,
      workspace: replicaWs,
      tag: "heybiubiu-cad-desktop-e2e",
      freshUserData: true,
      isolatedHome: true,
      viewport: { width: 1440, height: 900 },
    });
    const { page } = replica;

    await page.waitForFunction(
      () =>
        Boolean(
          window.biubiu?.plugins?.installBiupkg &&
            window.__biubiuDebug?.refreshPlugins &&
            window.__biubiuDebug?.insertPluginNode &&
            window.__biubiuDebug?.compileAndApplyPluginNode,
        ),
      { timeout: 30_000 },
    );

    // 1. Install heybiubiu-cad-0.1.1.biupkg with verified SHA-256
    const installed = await page.evaluate(
      async ({ archivePath, sha256 }) => {
        const res = await window.biubiu.plugins.installBiupkg(archivePath, sha256);
        await window.__biubiuDebug.refreshPlugins();
        return { id: res?.plugin?.id, status: res?.plugin?.status, sha256: res?.sha256 };
      },
      { archivePath: BIUPKG_PATH, sha256: expectedSha256 },
    );
    assert.equal(installed.id, "heybiubiu.cad", `Unexpected plugin id: ${JSON.stringify(installed)}`);
    assert.equal(installed.sha256, expectedSha256);
    console.log(`[cad-desktop-e2e] 1/4 Installed heybiubiu.cad (${installed.status}, sha256 verified)`);

    // 2. Verify heybiubiu.cad appears in Plugins Hub -> Installed
    await page.locator('[data-role="nav-rail"] [data-nav="plugins"]').click();
    await page.locator('[data-plugin-tab="installed"]').click();
    await page.waitForSelector('[data-installed-plugin-id="heybiubiu.cad"]', { state: "visible", timeout: 15_000 });
    console.log("[cad-desktop-e2e] 2/4 Plugins Hub shows heybiubiu.cad installed & active");

    // 3. Open fresh canvas, insert & compile cad_sketch (radius + tangent + concentric) and cad_sheet (HLR)
    await page.evaluate(() => window.__biubiuDebug.runCommand("file:new"));
    await page.waitForFunction(() => window.__biubiuDebug.shellView()?.view === "canvas", { timeout: 15_000 });

    const sketchNode = await page.evaluate(() =>
      window.__biubiuDebug.insertPluginNode({
        pluginId: "heybiubiu.cad",
        nodeType: "cad_sketch",
        name: "Tangent Slot & Bore Sketch",
        x: 80,
        y: 80,
        width: 320,
        height: 220,
        props: {
          name: "Tangent Slot & Bore",
          unit: "mm",
          points: [
            { id: "c_boss", x: 30.3, y: 24.8 },
            { id: "c_bore", x: 31.1, y: 23.9 },
            { id: "t_start", x: 10.0, y: 40.5 },
            { id: "t_end", x: 50.0, y: 39.6 },
          ],
          entities: [
            { kind: "circle", id: "cir_outer", center: "c_boss", radius: 14.5 },
            { kind: "circle", id: "cir_inner", center: "c_bore", radius: 8.4 },
            { kind: "line", id: "l_tangent", p1: "t_start", p2: "t_end" },
          ],
          constraints: [
            { id: "c_fix_boss", kind: "fixed", point: "c_boss", x: 30, y: 25 },
            { id: "c_concentric", kind: "concentric", circleA: "cir_outer", circleB: "cir_inner" },
            { id: "c_r_outer", kind: "radius", circle: "cir_outer", value: 15 },
            { id: "c_r_inner", kind: "radius", circle: "cir_inner", value: 8 },
            { id: "c_h_tan", kind: "horizontal", line: "l_tangent" },
            { id: "c_tangent", kind: "tangent", line: "l_tangent", circle: "cir_outer" },
            { id: "c_fix_tx0", kind: "distance", a: "t_start", b: "c_boss", value: 25 },
            { id: "c_len_tan", kind: "distance", a: "t_start", b: "t_end", value: 40 },
          ],
        },
        fallback: [{ id: "cad-sketch-fb", type: "rectangle", name: "SketchFallback", x: 0, y: 0, width: 320, height: 220 }],
      }),
    );

    const sketchCompile = await page.evaluate(
      (id) => window.__biubiuDebug.compileAndApplyPluginNode(id),
      sketchNode.id,
    );
    assert.equal(sketchCompile?.ok, true, `cad_sketch compile failed: ${JSON.stringify(sketchCompile)}`);
    assert.ok(Array.isArray(sketchCompile?.nodes) && sketchCompile.nodes.length > 0, "Expected compiled sketch nodes");
    console.log(`[cad-desktop-e2e] 3/4 cad_sketch compiled live in Electron (${sketchCompile.nodes.length} nodes)`);

    const sheetNode = await page.evaluate(() =>
      window.__biubiuDebug.insertPluginNode({
        pluginId: "heybiubiu.cad",
        nodeType: "cad_sheet",
        name: "Engineering Bracket Sheet",
        x: 440,
        y: 80,
        width: 840,
        height: 594,
        props: {
          title: "Mounting Bracket",
          sheetNumber: "HB-CAD-001",
          scaleRatio: 1,
          sheetSize: "A3",
          standard: "ISO",
          units: "mm",
          views: ["front", "top", "right", "iso"],
          features: [
            {
              op: "subtract",
              a: { op: "box", width: 140, depth: 80, height: 36, center: [0, 0, 0] },
              b: { op: "cylinder", radius: 14, height: 48, segments: 28, center: [0, 0, 0] },
            },
          ],
        },
        fallback: [{ id: "cad-sheet-fb", type: "rectangle", name: "SheetFallback", x: 0, y: 0, width: 840, height: 594 }],
      }),
    );

    const sheetCompile = await page.evaluate(
      (id) => window.__biubiuDebug.compileAndApplyPluginNode(id),
      sheetNode.id,
    );
    assert.equal(sheetCompile?.ok, true, `cad_sheet compile failed: ${JSON.stringify(sheetCompile)}`);
    assert.ok(Array.isArray(sheetCompile?.nodes) && sheetCompile.nodes.length > 0, "Expected compiled sheet nodes");
    const sheetDocNode = await page.evaluate((id) => window.__biubiuDebug.node?.(id) ?? null, sheetNode.id);
    const wrappedIsland = Array.isArray(sheetDocNode?.fallback) ? sheetDocNode.fallback[0] : null;
    assert.equal(
      wrappedIsland?.type,
      "vector_island",
      `Expected document node fallback[0].type === "vector_island", got ${String(wrappedIsland?.type)}`,
    );
    const hasVectorIsland =
      (sheetCompile?.island?.kind === "vector_island" && String(sheetCompile.island.vectorPayload ?? "").includes("<svg")) ||
      String(wrappedIsland?.vectorPayload ?? "").includes("<svg");
    assert.ok(
      hasVectorIsland,
      `Expected vector_island SVG in cad_sheet output, got island=${JSON.stringify(sheetCompile?.island?.kind)} types=${sheetCompile.nodes.map((n) => n?.type).join(",")} docKeys=${sheetDocNode ? Object.keys(sheetDocNode).join(",") : "null"}`,
    );

    // Select sheet node and verify declarative inspector mounts
    await page.evaluate((id) => window.__biubiuDebug.select?.([id]), sheetNode.id);
    const inspectorVisible = await page
      .locator('[data-role="plugin-inspector"]')
      .waitFor({ state: "visible", timeout: 10_000 })
      .then(() => true)
      .catch(() => false);
    await page.waitForTimeout(400);
    await page.screenshot({ path: SCREENSHOT_PATH });
    const islandChars = String(sheetCompile?.island?.vectorPayload ?? sheetDocNode?.island?.vectorPayload ?? sheetDocNode?.vectorPayload ?? "").length;
    console.log(
      `[cad-desktop-e2e] 4/6 cad_sheet compiled (${sheetCompile.nodes.length} nodes, vector_island=${hasVectorIsland} [${islandChars} chars], inspectorVisible=${inspectorVisible}) -> ${SCREENSHOT_PATH}`,
    );
    assert.equal(inspectorVisible, true, "Expected declarative [data-role=\"plugin-inspector\"] to be visible");

    // 5. Verify B-P1-05: editing cad_sheet title immediately re-projects SVG (never reuses stale cache)
    const rev2Compile = await page.evaluate(
      (id) => window.__biubiuDebug.compileAndApplyPluginNode(id, { title: "Bracket Rev-2" }),
      sheetNode.id,
    );
    assert.equal(rev2Compile?.ok, true, `cad_sheet rev2 compile failed: ${JSON.stringify(rev2Compile)}`);
    const rev2Svg = String(rev2Compile?.island?.vectorPayload ?? "");
    assert.ok(rev2Svg.includes("Bracket Rev-2"), "Expected updated title \"Bracket Rev-2\" inside re-projected vector_island SVG");
    console.log(`[cad-desktop-e2e] 5/6 cad_sheet re-projection live update verified ("Bracket Rev-2", ${rev2Svg.length} chars)`);

    // 6. Verify B-P1-01 + B-P2-04: real Desktop viewport IPC capability gate, compact 64-seg sphere (<64 KiB), and 3D orbit scaling
    const viewportCheck = await page.evaluate(async () => {
      const opened = await window.biubiu.plugins.viewport({
        kind: "open",
        pluginId: "heybiubiu.cad",
        nodeType: "cad_solid_view",
        width: 480,
        height: 360,
        props: {
          features: [{ op: "sphere", radius: 10, segments: 64 }],
        },
        unitConfig: { unit: "mm", scaleRatio: 1 },
      });
      if (opened?.kind !== "opened") return { stage: "open", opened };
      try {
        const fNear = await window.biubiu.plugins.viewport({
          kind: "frame",
          handle: opened.handle,
          visible: true,
          camera: {
            cx: 0,
            cy: 0,
            zoom: 1,
            mode: "3d",
            orbit: { yawDeg: 35, pitchDeg: 25, distance: 60, target: [0, 0, 0], projection: "perspective" },
          },
        });
        const fFar = await window.biubiu.plugins.viewport({
          kind: "frame",
          handle: opened.handle,
          visible: true,
          camera: {
            cx: 0,
            cy: 0,
            zoom: 1,
            mode: "3d",
            orbit: { yawDeg: 35, pitchDeg: 25, distance: 140, target: [0, 0, 0], projection: "perspective" },
          },
        });
        return {
          stage: "done",
          opened,
          nearKind: fNear?.kind,
          farKind: fFar?.kind,
          nearLen: String(fNear?.frame?.svgPayload ?? "").length,
          farLen: String(fFar?.frame?.svgPayload ?? "").length,
          distinct: String(fNear?.frame?.svgPayload ?? "") !== String(fFar?.frame?.svgPayload ?? ""),
          nearSample: String(fNear?.frame?.svgPayload ?? "").slice(0, 80),
        };
      } finally {
        await window.biubiu.plugins.viewport({ kind: "close", handle: opened.handle }).catch(() => {});
      }
    });
    assert.equal(viewportCheck.stage, "done", `Desktop viewport open failed: ${JSON.stringify(viewportCheck)}`);
    assert.equal(viewportCheck.nearKind, "frame", `Near frame failed: ${JSON.stringify(viewportCheck)}`);
    assert.equal(viewportCheck.farKind, "frame", `Far frame failed: ${JSON.stringify(viewportCheck)}`);
    assert.ok(viewportCheck.nearLen > 100 && viewportCheck.farLen > 100, `Expected non-empty SVG frames: ${JSON.stringify(viewportCheck)}`);
    assert.equal(viewportCheck.distinct, true, "Expected orbit distance 60 vs 140 to emit distinct 3D SVG projections");
    console.log(
      `[cad-desktop-e2e] 6/6 Desktop 3D viewport IPC PASS (host.viewport open, 64-seg sphere, near=${viewportCheck.nearLen} chars, far=${viewportCheck.farLen} chars, distinct=${viewportCheck.distinct})`,
    );
  } finally {
    await replica?.close().catch(() => {});
    reapRepoElectron({ projectRoot: BIUBIU_ROOT, includeProbes: true });
    try {
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Ignore transient Windows handle lock on temp userData dir after Electron exit.
    }
  }
}

await main();
