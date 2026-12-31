#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * 1,000,000-Entity Full-Canvas Spatial Tile Soak Test (Windows Electron + CanvasKitRenderer).
 *
 * Usage:
 *   node scripts/cad-million-canvas-soak.mjs [--minutes=<N>] [--min-ops=<N>] [--biupkg=<path>] [--out=<json>]
 *
 * Hygiene (AGENTS.md §2):
 *   - Clears ELECTRON_RUN_AS_NODE and strips tmp-probe from PATH
 *   - Acquires gate-lock ("cad-million-soak")
 *   - Uses unique --biubiu-probe-tag, freshUserData: true, isolatedHome: true
 *   - Cleans up strictly via replica.close() / reapRepoElectron (never wide kills)
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveBiubiuHostRoot } from "../../../scripts/resolve-host-root.mjs";

// Environment hygiene before any Electron/probe imports
delete process.env.ELECTRON_RUN_AS_NODE;
if (process.env.PATH) {
  process.env.PATH = process.env.PATH
    .split(path.delimiter)
    .filter((entry) => !/tmp-probe/i.test(entry))
    .join(path.delimiter);
}

const CAD_ROOT = fileURLToPath(new URL("../", import.meta.url));
const HOST_ROOT = resolveBiubiuHostRoot(CAD_ROOT);
process.env.BIUBIU_HOST_ROOT = HOST_ROOT;

const argv = process.argv.slice(2);
function getFlag(name, fallback) {
  for (const a of argv) {
    if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
  }
  return fallback;
}

const minutes = Number(getFlag("--minutes", "10"));
if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 180) {
  throw new Error(`Invalid --minutes value: ${minutes}`);
}
const minOps = Number(getFlag("--min-ops", "0"));
const continueOnSnapTimeout = argv.includes("--continue-on-snap-timeout");
const pkgPath = path.resolve(getFlag("--biupkg", path.join(CAD_ROOT, "heybiubiu-cad-0.1.1.biupkg")));
const shaPath = `${pkgPath}.sha256`;
const expectedSha = fs.readFileSync(shaPath, "utf8").trim().split(/\s/)[0];
assert.equal(createHash("sha256").update(fs.readFileSync(pkgPath)).digest("hex"), expectedSha, "biupkg SHA-256 mismatch");

const loadHost = (rel) => import(pathToFileURL(path.join(HOST_ROOT, rel)).href);
const { launchReplica } = await loadHost("scripts/lib/replica-probe.mjs");
const { acquireGateLock } = await loadHost("scripts/lib/gate-lock.mjs");
const { reapRepoElectron } = await loadHost("scripts/lib/preflight.mjs");
const { packBiuArchive, unpackBiuArchive, unpackProjectArchive, detectBiuArchiveKind } = await loadHost("packages/biu-archive/dist/index.js");
const { PluginHost } = await loadHost("packages/plugin-host/dist/index.js");
const { applyPluginDocumentOps } = await loadHost("packages/canvas-mcp/dist/index.js");

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function measureElectronRssKiB(tag) {
  if (process.platform !== "win32") return Math.round(process.memoryUsage().rss / 1024);
  try {
    const ps = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${tag}*' } | Measure-Object -Property WorkingSetSize -Sum | Select-Object -ExpandProperty Sum`;
    const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const bytes = Number(out);
    if (Number.isFinite(bytes) && bytes > 0) return Math.round(bytes / 1024);
  } catch {
    // Fallback to host RSS if WMI query is unavailable
  }
  return Math.round(process.memoryUsage().rss / 1024);
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(3));
}

const lock = acquireGateLock("cad-million-soak");
const workRoot = fs.mkdtempSync(path.resolve(HOST_ROOT, ".temp", "cad-1m-soak-"));
const workspace = path.join(workRoot, "workspace");
const projectsRoot = path.join(workRoot, "projects");
const launcherDir = path.join(workRoot, "dist-electron");
fs.mkdirSync(workspace, { recursive: true });
fs.mkdirSync(projectsRoot, { recursive: true });
fs.mkdirSync(launcherDir, { recursive: true });

process.env.BIUBIU_DEBUG_UI = "1";
process.env.BIUBIU_SKIP_LOGIN_GATE = "1";
process.env.BIUBIU_PROJECTS_ROOT = projectsRoot;

const biuFile = path.join(workspace, "million-tiles.biu");
const outJsonPath = path.resolve(
  getFlag("--out", path.join(CAD_ROOT, ".temp/cad", `million-soak-${Date.now()}.json`)),
);

const COLS = 10;
const ROWS = 10;
const TILE_W = 1000;
const TILE_H = 1000;
const ENTITIES_PER_TILE = 10_000;
const EXPECTED_ENTITIES = COLS * ROWS * ENTITIES_PER_TILE;

// Launch standard Electron entry (no OCCT wrapper needed for 2D tile soak)
const hostMainJs = path.join(HOST_ROOT, "apps/desktop/dist-electron/main.js");
fs.writeFileSync(path.join(launcherDir, "main.js"), `require(${JSON.stringify(hostMainJs)});\n`, "utf8");
fs.writeFileSync(path.join(launcherDir, "package.json"), '{"type":"commonjs"}\n', "utf8");

let tileMeta = [];
let buildMs = 0;

try {
  // Phase 1: Build 1,000,000-entity tiled BiubiuDocument via real installed .biupkg in PluginHost
  const buildStateDir = path.join(workRoot, "build-state");
  fs.mkdirSync(buildStateDir, { recursive: true });
  const buildHost = new PluginHost({ stateDir: buildStateDir });
  try {
    await buildHost.init();
    await buildHost.installBiupkg(pkgPath, { expectedSha256: expectedSha });
    // Batch by 5 tiles per invokeMcpTool call (50,000 entities/batch) so each RPC stays well under the 15s hard budget.
    const t0 = performance.now();
    const BATCH_COLS = 5;
    let maxPropsBytes = 0;
    let maxSvgPaths = 0;
    let totalBuiltEntities = 0;
    const allOps = [];
    for (let r = 0; r < ROWS; r += 1) {
      for (let c0 = 0; c0 < COLS; c0 += BATCH_COLS) {
        const colCount = Math.min(BATCH_COLS, COLS - c0);
        const built = await buildHost.invokePluginMcpTool(
          "heybiubiu.cad",
          "cad_build_tiled_canvas",
          {
            cols: COLS,
            rows: ROWS,
            rowStart: r,
            rowCount: 1,
            colStart: c0,
            colCount,
            tileWidthMm: TILE_W,
            tileHeightMm: TILE_H,
            entitiesPerTile: ENTITIES_PER_TILE,
            nodeIdPrefix: "tile",
            title: "1M CAD Tile",
            compileTiles: true,
          },
          { document: { version: "2.40", activePageId: "p1", pages: [], children: [] }, resolvedVariables: {}, unitConfig: { unit: "mm", scaleRatio: 1 } },
        );
        assert.equal(built.result?.ok, true, built.result?.error);
        assert.equal(built.ops.length, colCount);
        totalBuiltEntities += built.result.totalEntities;
        maxPropsBytes = Math.max(maxPropsBytes, built.result.maxPropsBytes);
        maxSvgPaths = Math.max(maxSvgPaths, built.result.maxSvgPaths);
        for (const op of built.ops) allOps.push(op);
      }
    }
    buildMs = Math.round(performance.now() - t0);
    assert.equal(allOps.length, COLS * ROWS);
    assert.equal(totalBuiltEntities, EXPECTED_ENTITIES);
    assert.ok(maxPropsBytes < 48 * 1024, `maxPropsBytes=${maxPropsBytes} >= 48 KiB`);
    assert.ok(maxSvgPaths < 16, `maxSvgPaths=${maxSvgPaths} >= 16`);

    let doc = {
      version: "2.40",
      meta: { docId: "cad-1m-soak", title: "Million Entity CAD Canvas" },
      activePageId: "p1",
      pages: [
        { id: "p1", name: "Tiles 1M", width: COLS * TILE_W, height: ROWS * TILE_H, children: [] },
        { id: "p2", name: "Overview", width: 1200, height: 800, children: [] },
      ],
      children: [],
    };
    const applied = applyPluginDocumentOps(doc, allOps, { pageId: "p1", pluginId: "heybiubiu.cad" });
    assert.equal(applied.appliedCount, COLS * ROWS);
    doc = applied.document;
    tileMeta = doc.pages[0].children.map((n) => ({
      id: n.id,
      x: n.x,
      y: n.y,
      width: n.width,
      height: n.height,
      tileId: n.props.tileId,
    }));
    const archiveBytes = packBiuArchive({ document: doc });
    fs.writeFileSync(biuFile, archiveBytes);
    console.log(
      `[soak] Built 1M-entity tiled .biu: ${archiveBytes.byteLength} bytes, ${allOps.length} tiles, maxProps=${maxPropsBytes} B, maxSvgPaths=${maxSvgPaths}, buildMs=${buildMs}`,
    );
  } finally {
    await buildHost.dispose();
  }

  // Phase 2: Real Windows Electron + CanvasKitRenderer soak loop
  const tag = `cad-1m-soak-${Date.now()}`;
  const pageerrors = [];
  const consoleErrors = [];
  const snapSamplesMs = [];
  const snapTimeouts = [];
  let snapTimeoutCount = 0;
  let snapRewarmCount = 0;
  const overviewFrameSamplesMs = [];
  const editSamplesMs = [];
  let staleRevisionFrames = 0;
  let opCount = 0;
  let rssInitialKiB = 0;
  let rssPeakKiB = 0;
  let rssFinalKiB = 0;
  let renderBackend = "unknown";
  let soakDurationSeconds = 0;
  let lastSavedTileSource = null;
  let lastSavedTileId = null;

  const replica = await launchReplica({
    port: await pickFreePort(),
    workspace,
    entryFile: path.join(launcherDir, "main.js"),
    tag,
    freshUserData: true,
    isolatedHome: true,
    viewport: { width: 1440, height: 900 },
    locale: "en",
  });
  const { page } = replica;
  page.setDefaultTimeout(30_000);
  page.on("pageerror", (err) => pageerrors.push(String(err.message ?? err)));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text().slice(0, 240));
  });

  try {
    await page.waitForFunction(() => Boolean(window.__biubiuDebug?.refreshPlugins));
    const installOut = await page.evaluate(
      async ({ pkgPath, expectedSha }) => {
        await window.biubiu.plugins.installBiupkg(pkgPath, expectedSha);
        await window.__biubiuDebug.refreshPlugins();
        return (await window.biubiu.plugins.list()).find((p) => p.id === "heybiubiu.cad") ?? null;
      },
      { pkgPath, expectedSha },
    );
    assert.ok(installOut?.enabled, "heybiubiu.cad plugin not enabled in Electron");

    await page.evaluate(async (f) => {
      const r = await window.biubiu.openPath(f);
      if (r?.error) throw new Error(r.error);
    }, biuFile);
    await page.waitForFunction(() => Boolean(window.__biubiuDebug.node("tile_0_0")), null, { timeout: 60_000 });
    const orphanBtn = page.locator('[data-action="orphan-dismiss"]');
    if (await orphanBtn.isVisible().catch(() => false)) {
      await orphanBtn.click();
      await orphanBtn.waitFor({ state: "hidden" }).catch(() => {});
    }
    await page.waitForTimeout(800);

    const initInfo = await page.evaluate(() => ({
      backend: window.__biubiuDebug.renderBackend(),
      stats: window.__biubiuDebug.renderStats(),
      backendStats: window.__biubiuDebug.renderBackendStats(),
    }));
    renderBackend = initInfo.backend;
    assert.equal(renderBackend, "canvaskit", `Expected CanvasKitRenderer, got ${renderBackend}`);

    // Cache lightweight tile props (~250 KiB total vs 18 MB SVG fallbacks) for fast snap IPC queries.
    await page.evaluate(() => {
      const doc = JSON.parse(window.__biubiuDebug.documentJson());
      const children = doc.pages?.[0]?.children ?? doc.children ?? [];
      window.__soakTiles = Object.fromEntries(
        children.map((n) => [
          n.id,
          { id: n.id, x: n.x, y: n.y, width: n.width, height: n.height, pluginMeta: n.props },
        ]),
      );
    });

    // Pre-build the 100 WASM R-Tree tile OSNAP indices in batches of 10 so interactive
    // 50 ms computeSnaps queries hit the warm R-Tree on first touch after cold open.
    const warmAllTileSnaps = async (reason) => {
      const warmStart = performance.now();
      const warmedTiles = await page.evaluate(async () => {
        const all = Object.values(window.__soakTiles ?? {});
        let total = 0;
        for (let i = 0; i < all.length; i += 10) {
          const batch = all.slice(i, i + 10).map((n) => n.pluginMeta);
          const r = await window.biubiu.plugins.invokeMcpTool(
            "heybiubiu.cad",
            "cad_warm_tile_snaps",
            { tiles: batch },
            { document: { pages: [], children: [] }, resolvedVariables: {} },
          );
          if (!r.result?.ok) throw new Error(`cad_warm_tile_snaps failed: ${JSON.stringify(r.result)}`);
          total += r.result.warmed;
        }
        return total;
      });
      assert.equal(warmedTiles, COLS * ROWS);
      console.log(`[soak] Warmed ${warmedTiles} tile OSNAP R-Tree indices (${reason}) in ${Math.round(performance.now() - warmStart)} ms`);
    };
    await warmAllTileSnaps("initial");

    rssInitialKiB = measureElectronRssKiB(tag);
    rssPeakKiB = rssInitialKiB;
    const durationMs = minutes * 60_000;
    const soakStart = performance.now();
    let iter = 0;

    while ((performance.now() - soakStart < durationMs || opCount < minOps) && iter < 1_000_000) {
      const tile = tileMeta[iter % tileMeta.length];
      const zoom = 0.08 + (iter % 5) * 0.22;
      const panX = -(tile.x + 250) * zoom + 720;
      const panY = -(tile.y + 250) * zoom + 450;

      // 1. Pan + zoom + CanvasKit frame settle
      const frameCheck = await page.evaluate(
        async ({ zoom, panX, panY }) => {
          const tf0 = performance.now();
          window.__biubiuDebug.setView(zoom, panX, panY);
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const frameMs = performance.now() - tf0;
          const st = window.__biubiuDebug.renderStats();
          return {
            frameMs,
            stale: Number(st?.staleRevisionFrames ?? 0),
            backend: window.__biubiuDebug.renderBackend(),
          };
        },
        { zoom, panX, panY },
      );
      staleRevisionFrames = Math.max(staleRevisionFrames, frameCheck.stale);
      assert.equal(frameCheck.backend, "canvaskit");
      opCount += 2; // pan + zoom

      // 2. Interactive computePluginSnaps at working zoom (>= 0.30); overview zoom (< 0.30)
      //    tests pan/zoom frame stability across all 100 tiles (1M subpaths) separately.
      if (zoom < 0.30) {
        overviewFrameSamplesMs.push(frameCheck.frameMs);
        if (iter < 10 || iter % 25 === 0) {
          console.log(`[soak] overview iter=${iter} tile=${tile.id} zoom=${zoom.toFixed(2)} frameMs=${frameCheck.frameMs.toFixed(1)} stale=${frameCheck.stale}`);
        }
      } else {
        const px = tile.x + 50 + ((iter * 37) % 850);
        const py = tile.y + 50 + ((iter * 53) % 850);
        let snapRes;
        try {
          snapRes = await page.evaluate(
            async ({ px, py }) => {
              const all = Object.values(window.__soakTiles ?? {});
              const nearbyNodes = all.filter(
                (n) =>
                  n.x <= px + 14 && n.x + n.width >= px - 14 && n.y <= py + 14 && n.y + n.height >= py - 14,
              );
              let rendererLoopLagMs = 0;
              const tLoop0 = performance.now();
              const lagDone = new Promise((r) => setTimeout(() => { rendererLoopLagMs = performance.now() - tLoop0; r(); }, 0));
              const tBeforeInvoke = performance.now();
              try {
                const guides = await window.biubiu.plugins.computeSnaps(
                  "heybiubiu.cad",
                  { pointerWorld: { x: px, y: py }, nearbyNodes, modifiers: { shift: false, alt: false } },
                  { unit: "mm", scaleRatio: 1 },
                );
                const tAfterInvoke = performance.now();
                await lagDone;
                let settledMs = null;
                if (tAfterInvoke - tBeforeInvoke > 20) {
                  const ts0 = performance.now();
                  await window.biubiu.plugins.computeSnaps(
                    "heybiubiu.cad",
                    { pointerWorld: { x: px, y: py }, nearbyNodes, modifiers: { shift: false, alt: false } },
                    { unit: "mm", scaleRatio: 1 },
                  );
                  settledMs = performance.now() - ts0;
                }
                return {
                  ok: true,
                  ms: tAfterInvoke - tBeforeInvoke,
                  tBeforeInvoke,
                  tAfterInvoke,
                  rendererLoopLagMs,
                  settledMs,
                  count: Array.isArray(guides) ? guides.length : 0,
                  nearby: nearbyNodes.length,
                };
              } catch (err) {
                const tErr = performance.now();
                await lagDone;
                return { ok: false, ms: tErr - tBeforeInvoke, rendererLoopLagMs, error: String(err?.message ?? err), nearby: nearbyNodes.length };
              }
            },
            { px, py },
          );
        } catch (err) {
          console.error(`[soak] snap evaluate failed iter=${iter} tile=${tile.id}`, err);
          throw err;
        }
        if (!snapRes.ok) {
          const logs = await page.evaluate(() => window.biubiu.plugins.logs?.()?.catch?.(() => []) ?? []).catch(() => []);
          const snaps = await page.evaluate(() => window.biubiu.docs?.snapshots?.()?.catch?.(() => []) ?? []).catch(() => []);
          console.error(`[soak] computeSnaps failed iter=${iter} tile=${tile.id} zoom=${zoom.toFixed(2)} frameMs=${frameCheck.frameMs.toFixed(1)} ms=${snapRes.ms.toFixed(1)} loopLagMs=${Number(snapRes.rendererLoopLagMs ?? -1).toFixed(2)} nearby=${snapRes.nearby} tSinceStart=${Math.round(performance.now() - soakStart)}ms now=${Date.now()} err=${snapRes.error}`);
          console.error(`[soak] snapshots=${JSON.stringify(snaps)} consoleErrors=${JSON.stringify(consoleErrors.slice(-5))} pageerrors=${JSON.stringify(pageerrors.slice(-5))} pluginLogs=${JSON.stringify(Array.isArray(logs) ? logs.slice(-8) : logs)}`);
          if (!continueOnSnapTimeout) {
            throw new Error(`computeSnaps failed iter=${iter} tile=${tile.id}: ${snapRes.error}`);
          }
          snapTimeoutCount += 1;
          if (snapTimeouts.length < 50) {
            snapTimeouts.push({
              iter,
              tileId: tile.id,
              zoom: Number(zoom.toFixed(2)),
              frameMs: Number(frameCheck.frameMs.toFixed(1)),
              ms: Number(snapRes.ms.toFixed(1)),
              loopLagMs: Number(Number(snapRes.rendererLoopLagMs ?? -1).toFixed(2)),
              error: snapRes.error,
            });
          }
          snapSamplesMs.push(snapRes.ms);
          opCount += 1;
          // PluginHost terminates & restarts the worker on 50 ms timeout, clearing WASM R-Trees.
          await warmAllTileSnaps(`rewarm-after-timeout-${snapTimeoutCount}`);
          snapRewarmCount += 1;
        } else {
          if (iter < 6 || iter % 20 === 0 || snapRes.ms > 20) {
            console.log(
              `[soak] snap iter=${iter} tile=${tile.id} zoom=${zoom.toFixed(2)} frameMs=${frameCheck.frameMs.toFixed(1)} ms=${snapRes.ms.toFixed(2)} loopLagMs=${snapRes.rendererLoopLagMs.toFixed(2)} settledMs=${snapRes.settledMs === null ? "-" : snapRes.settledMs.toFixed(2)} prevIterEdited=${iter > 0 && (iter - 1) % 4 === 0} count=${snapRes.count} nearby=${snapRes.nearby}`,
            );
          }
          snapSamplesMs.push(snapRes.ms);
          opCount += 1;
        }
      }

      // 3. Single-tile edit + Undo/Redo every 4th iteration
      if (iter % 4 === 0) {
        const editRes = await page.evaluate(
          async ({ tileId, dx }) => {
            const node = window.__biubiuDebug.node(tileId);
            const beforeSrc = node.props.sourceCode;
            const t0 = performance.now();
            const patched = await window.biubiu.plugins.invokeMcpTool(
              "heybiubiu.cad",
              "cad_patch_tile_entity",
              { nodeId: tileId, entityIndex: 0, update: { dx, dy: 0 } },
              { document: { pages: [{ id: "p1", children: [node] }], children: [] }, resolvedVariables: {} },
            );
            if (!patched.result?.ok || patched.result.changedNodes !== 1) {
              throw new Error(`cad_patch_tile_entity failed: ${JSON.stringify(patched.result)}`);
            }
            const applied = await window.__biubiuDebug.compileAndApplyPluginNode(
              tileId,
              patched.ops[0].patch.props,
            );
            const editMs = performance.now() - t0;
            const afterNode = window.__biubiuDebug.node(tileId);
            const afterSrc = afterNode?.props?.sourceCode;
            if (afterNode && window.__soakTiles?.[tileId]) {
              window.__soakTiles[tileId].pluginMeta = afterNode.props;
            }
            return { ok: Boolean(applied?.ok), editMs, beforeSrc, afterSrc };
          },
          { tileId: tile.id, dx: iter % 8 === 0 ? 1.5 : -1.5 },
        );
        assert.ok(editRes.ok);
        assert.notEqual(editRes.beforeSrc, editRes.afterSrc);
        editSamplesMs.push(editRes.editMs);
        lastSavedTileId = tile.id;
        lastSavedTileSource = editRes.afterSrc;
        opCount += 1;

        // Ctrl+Z undo & Ctrl+Shift+Z redo
        await page.keyboard.press("Control+z");
        await page.waitForTimeout(120);
        const undoneSrc = await page.evaluate((id) => window.__biubiuDebug.node(id)?.props?.sourceCode, tile.id);
        await page.keyboard.press("Control+Shift+z");
        await page.waitForTimeout(120);
        const redoneSrc = await page.evaluate((id) => {
          const n = window.__biubiuDebug.node(id);
          if (n && window.__soakTiles?.[id]) window.__soakTiles[id].pluginMeta = n.props;
          return n?.props?.sourceCode;
        }, tile.id);
        assert.equal(undoneSrc, editRes.beforeSrc, "Undo did not restore tile sourceCode");
        assert.equal(redoneSrc, editRes.afterSrc, "Redo did not reapply tile sourceCode");
        console.log(`[soak] edit+undo+redo iter=${iter} tile=${tile.id} editMs=${editRes.editMs.toFixed(1)}`);
        opCount += 2;
      }

      // 4. Page switch check every 10th iteration
      if (iter % 10 === 0) {
        const pageBtns = page.locator(".page-row, [data-page-id]");
        const count = await pageBtns.count();
        if (count >= 2) {
          await pageBtns.nth(1).click();
          await page.waitForTimeout(80);
          await pageBtns.nth(0).click();
          await page.waitForTimeout(80);
        }
        opCount += 1;
      }

      // 5. Periodic .biu save & RSS sample every 20th iteration
      if (iter % 20 === 0) {
        const ts0 = performance.now();
        await page.evaluate(() => window.__biubiuDebug.save());
        const rss = measureElectronRssKiB(tag);
        if (rss > rssPeakKiB) rssPeakKiB = rss;
        console.log(`[soak] save iter=${iter} ms=${Math.round(performance.now() - ts0)} rssKiB=${rss}`);
        opCount += 1;
      }

      iter += 1;
    }

    await page.evaluate(() => window.__biubiuDebug.save());
    soakDurationSeconds = Number(((performance.now() - soakStart) / 1000).toFixed(3));
    rssFinalKiB = measureElectronRssKiB(tag);
    if (rssFinalKiB > rssPeakKiB) rssPeakKiB = rssFinalKiB;
  } finally {
    await replica.close();
    reapRepoElectron({ projectRoot: HOST_ROOT, runScope: tag, includeProbes: true, log: () => {} });
  }

  // Phase 3: Cold reopen verification + full 1,000,000-entity DXF/DWG export
  const rawSaved = fs.readFileSync(biuFile);
  let reopened;
  if (detectBiuArchiveKind(rawSaved) === "project-v2") {
    const pkg = unpackProjectArchive(rawSaved);
    const key = pkg.manifest.entryCanvasRelPath ?? [...pkg.documents.keys()][0];
    reopened = pkg.documents.get(key).document;
  } else {
    reopened = unpackBiuArchive(rawSaved).document;
  }
  const reopenedTiles = reopened.pages[0].children;
  assert.equal(reopenedTiles.length, COLS * ROWS);
  const reopenedEntities = reopenedTiles.reduce((sum, n) => sum + Number(n.props?.entityCount ?? 0), 0);
  assert.equal(reopenedEntities, EXPECTED_ENTITIES, `Expected ${EXPECTED_ENTITIES} entities after reopen, got ${reopenedEntities}`);
  if (lastSavedTileId && lastSavedTileSource) {
    const match = reopenedTiles.find((n) => n.id === lastSavedTileId);
    assert.equal(match?.props?.sourceCode, lastSavedTileSource, "Last edited tile did not persist across cold reopen");
  }

  // Strip cached fallback SVGs when sending 100 tiles over IPC to exporters (sourceCode is authoritative).
  const exportDoc = {
    ...reopened,
    pages: reopened.pages.map((page) => ({
      ...page,
      children: (page.children ?? []).map((n) => ({ ...n, fallback: [] })),
    })),
    children: [],
  };
  const exportStateDir = path.join(workRoot, "export-state");
  fs.mkdirSync(exportStateDir, { recursive: true });
  const exportHost = new PluginHost({ stateDir: exportStateDir });
  let dxfExport = null;
  let dwgExport = null;
  try {
    await exportHost.init();
    await exportHost.installBiupkg(pkgPath, { expectedSha256: expectedSha });
    const tDxf = performance.now();
    try {
      const dxfOut = await exportHost.exportWithPlugin("heybiubiu.cad", "cad-dxf", {
        document: exportDoc,
        resolvedVariables: {},
        unitConfig: { unit: "mm", scaleRatio: 1 },
      });
      const dxfText = typeof dxfOut.content === "string" ? dxfOut.content : new TextDecoder().decode(dxfOut.content);
      const dxfEntityCount = (dxfText.match(/^(?:LINE|CIRCLE|ARC|LWPOLYLINE)$/gm) ?? []).length;
      dxfExport = {
        ok: dxfEntityCount === EXPECTED_ENTITIES,
        bytes: Buffer.byteLength(dxfText, "utf8"),
        entityCount: dxfEntityCount,
        ms: Math.round(performance.now() - tDxf),
      };
    } catch (err) {
      dxfExport = { ok: false, error: String(err), ms: Math.round(performance.now() - tDxf) };
    }
    const tDwg = performance.now();
    try {
      const dwgOut = await exportHost.exportWithPlugin("heybiubiu.cad", "cad-dwg", {
        document: exportDoc,
        resolvedVariables: {},
        unitConfig: { unit: "mm", scaleRatio: 1 },
      });
      dwgExport = {
        ok: true,
        bytes: dwgOut.content.byteLength,
        ms: Math.round(performance.now() - tDwg),
      };
    } catch (err) {
      dwgExport = { ok: false, error: String(err), ms: Math.round(performance.now() - tDwg) };
    }
  } finally {
    await exportHost.dispose();
  }

  snapSamplesMs.sort((a, b) => a - b);
  overviewFrameSamplesMs.sort((a, b) => a - b);
  editSamplesMs.sort((a, b) => a - b);
  const report = {
    generatedAt: new Date().toISOString(),
    biupkgSha256: expectedSha,
    tileCount: COLS * ROWS,
    entityCount: reopenedEntities,
    buildMs,
    renderBackend,
    staleRevisionFrames,
    pageerrors,
    consoleErrorCount: consoleErrors.length,
    overviewFrameSamples: overviewFrameSamplesMs.length,
    overviewFrameP50Ms: percentile(overviewFrameSamplesMs, 50),
    overviewFrameP95Ms: percentile(overviewFrameSamplesMs, 95),
    overviewFrameMaxMs: percentile(overviewFrameSamplesMs, 100),
    snapSamples: snapSamplesMs.length,
    snapTimeoutCount,
    snapRewarmCount,
    snapTimeouts,
    snapP50Ms: percentile(snapSamplesMs, 50),
    snapP95Ms: percentile(snapSamplesMs, 95),
    snapMaxMs: percentile(snapSamplesMs, 100),
    editSamples: editSamplesMs.length,
    editP50Ms: percentile(editSamplesMs, 50),
    editP95Ms: percentile(editSamplesMs, 95),
    rssInitialKiB,
    rssPeakKiB,
    rssFinalKiB,
    exactDurationSeconds: soakDurationSeconds,
    opCount,
    coldReopenVerified: true,
    dxfExport,
    dwgExport,
  };
  fs.mkdirSync(path.dirname(outJsonPath), { recursive: true });
  fs.writeFileSync(outJsonPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log("[soak] REPORT", JSON.stringify(report, null, 2));

  assert.equal(staleRevisionFrames, 0, `staleRevisionFrames=${staleRevisionFrames}`);
  assert.equal(pageerrors.length, 0, `pageerrors=${JSON.stringify(pageerrors)}`);
  assert.ok(overviewFrameSamplesMs.length > 0, "No overview zoom (< 0.30) frame samples collected");
  assert.ok(snapSamplesMs.length > 0, "No working-zoom (>= 0.30) snap samples collected");
  if (snapTimeoutCount > 0 || report.snapP95Ms > 40) {
    console.error(`[soak] FAIL snap gates: snapTimeoutCount=${snapTimeoutCount}, snapP95Ms=${report.snapP95Ms} (threshold <= 40 ms)`);
    process.exitCode = 1;
  }
} finally {
  lock.release();
}
