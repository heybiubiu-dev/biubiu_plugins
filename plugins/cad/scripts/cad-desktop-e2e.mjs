#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import fs from "node:fs";
import { engineeringCases } from "./cad-engineering-cases.mjs";
import { rect } from "./cad-dense-input.mjs";
import path from "node:path";
import net from "node:net";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { resolveBiubiuHostRoot } from "../../../scripts/resolve-host-root.mjs";
const cad = fileURLToPath(new URL("../", import.meta.url));
const host = resolveBiubiuHostRoot(cad);
const sample = process.argv[2];
if (!sample) throw Error("Expected the assembly.biu from cad-assembly-regression.mjs --large");
const load = (p) => import(pathToFileURL(path.join(host, p)));
const { launchReplica } = await load("scripts/lib/replica-probe.mjs");
const { acquireGateLock } = await load("scripts/lib/gate-lock.mjs");
const { unpackProjectArchive } = await load("packages/biu-archive/dist/index.js");
const lock = acquireGateLock("cad-desktop");
process.env.BIUBIU_HOST_ROOT = host;
const root = fs.mkdtempSync(path.resolve(host, ".temp", "cad-real-"));
console.log("root", root);
const workspace = path.join(root, "workspace");
fs.mkdirSync(workspace);
const file = path.join(workspace, "assembly.biu");
fs.copyFileSync(sample, file);
const pkg = path.join(cad, "heybiubiu-cad-0.1.1.biupkg");
const sha = fs
  .readFileSync(pkg + ".sha256", "utf8")
  .trim()
  .split(/\s/)[0];
assert.equal(createHash("sha256").update(fs.readFileSync(pkg)).digest("hex"), sha);
console.log("package", sha);
process.env.BIUBIU_DEBUG_UI = "1";
process.env.BIUBIU_SKIP_LOGIN_GATE = "1";
process.env.BIUBIU_PROJECTS_ROOT = path.join(root, "projects");
fs.mkdirSync(process.env.BIUBIU_PROJECTS_ROOT);
const port = () =>
  new Promise((ok, fail) => {
    const srv = net.createServer();
    srv.on("error", fail);
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => ok(p));
    });
  });
const launcher = path.join(root, "dist-electron");
fs.mkdirSync(launcher);
fs.writeFileSync(
  path.join(launcher, "main.js"),
  "require(" + JSON.stringify(path.join(cad, "scripts/desktop-occt.cjs")) + ")",
);
fs.writeFileSync(path.join(launcher, "package.json"), '{"type":"commonjs"}');
async function test(round) {
  const replica = await launchReplica({
    port: await port(),
    workspace,
    entryFile: path.join(launcher, "main.js"),
    tag: "cad-real-" + Date.now() + "-" + round,
    freshUserData: true,
    isolatedHome: true,
    viewport: { width: 1440, height: 900 },
    locale: "zh-CN",
  });
  const { page } = replica;
  page.setDefaultTimeout(12000);
  page.on("pageerror", (err) => console.log("pageerror", err.message.slice(0, 180)));
  page.on("console", (msg) => {
    if (msg.type() === "error") console.log("renderer", msg.text().slice(0, 170));
  });
  try {
    await page.waitForFunction(() => !!window.__biubiuDebug?.refreshPlugins);
    const ready = await page.evaluate(
      async ({ pkg, sha }) => {
        const d = window.__biubiuDebug,
          p = window.biubiu.plugins;
        const install = await p.installBiupkg(pkg, sha);
        await d.refreshPlugins();
        const installed = (await p.list()).find((v) => v.id === "heybiubiu.cad");
        return {
          install: JSON.stringify(install)?.slice(0, 200),
          enabled: installed?.enabled,
          found: !!installed,
        };
      },
      { pkg, sha },
    );
    console.log("ready", JSON.stringify(ready));
    assert.ok(ready.found && ready.enabled);
    if (round === "edit") {
      if (process.argv.includes("--engineering")) {
        await engineeringCases(
          (tool, input, document = { children: [] }) =>
            page.evaluate(
              ({ tool, input, document }) =>
                window.biubiu.plugins.invokeMcpTool("heybiubiu.cad", tool, input, {
                  document,
                  resolvedVariables: {},
                }),
              { tool, input, document },
            ),
          path.join(root, "engineering"),
        );
      }
      const exact = await page.evaluate(async () => {
        const p = window.biubiu.plugins,
          id = "heybiubiu.cad",
          context = { document: { children: [] }, resolvedVariables: {} };
        const ev = await p.invokeMcpTool(
          id,
          "cad_eval",
          {
            sourceCode:
              "box stock width=60 depth=30 height=40 center=[0,0,0]\\nfillet round target=stock radius=5 edges=vertical\\nsheet sh views=[front,top]".replaceAll(
                "\\n",
                "\n",
              ),
          },
          context,
        );
        if (!ev.result?.ok) return { ok: false, error: JSON.stringify(ev.result)?.slice(0, 360) };
        const out = await p.exportDoc(id, "cad-step", { document: { children: [ev.ops[0].node] } });
        const re = await p.invokeMcpTool(
          id,
          "cad_import_drawing",
          { format: "step", textContent: out.content },
          context,
        );
        return {
          ok: re.result.ok,
          schema: out.content.includes("AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF"),
          step: out.content,
          bytes: out.content.length,
          tier: re.result.tier,
          volume: re.result.solid?.volumeMm3,
          source: ev.result.solidMetrics.volumeMm3,
        };
      });
      const { step, ...info } = exact;
      console.log("electron STEP", info);
      assert.ok(
        exact.ok &&
          exact.schema &&
          exact.tier === "tier2-occt" &&
          Math.abs(exact.volume - (72000 - (4 - Math.PI) * 1000)) < 1e-5,
      );
      fs.writeFileSync(path.join(root, "round-r5.step"), step, { flag: "wx" });
      const dense = await page.evaluate(async (input) => {
        const context = { document: { children: [] }, resolvedVariables: {} };
        const call = async (width) => {
          input.ast.sketches[0].entities[4890].width = width;
          const t = performance.now();
          const out = await window.biubiu.plugins.invokeMcpTool(
            "heybiubiu.cad",
            "cad_eval",
            { ...input, nodeId: "probe", verificationDetail: "summary" },
            context,
          );
          if (!out.result.ok) throw Error(JSON.stringify(out.result).slice(0, 320));
          const n = out.ops[0].node;
          context.document.children = [n];
          const svg = n.fallback[0].vectorPayload;
          const ms = Math.round(performance.now() - t);
          const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(svg)));
          return {
            width,
            ms,
            hash: [...digest].map((b) => b.toString(16).padStart(2, "0")).join(""),
            edges: (svg.match(/<line /g) ?? []).length,
            chars: svg.length,
            src: n.props.sourceCode.split("."),
          };
        };
        const first = await call(5),
          next = await call(9),
          reverse = await call(5);
        return {
          chunks: first.src.length,
          changed: first.src.filter((v, i) => v !== next.src[i]).length,
          runs: [first, next, reverse].map(({ src, ...r }) => r),
        };
      }, rect(9400));
      console.log("dense", JSON.stringify(dense));
      assert.equal(dense.changed, 1);
      assert.ok(dense.chunks > 1 && dense.runs.every((r) => r.edges >= 37600));
      assert.notEqual(dense.runs[0].hash, dense.runs[1].hash);
      assert.equal(dense.runs[0].hash, dense.runs[2].hash);
      fs.writeFileSync(path.join(root, "dense.json"), JSON.stringify(dense, null, 2) + "\n");
    }
    const started = performance.now();
    const opened = await page.evaluate(async (f) => {
      const r = await window.biubiu.openPath(f);
      return [!!r?.content, r?.error];
    }, file);
    console.log("opened", opened);
    await page.waitForFunction(() => document.querySelectorAll(".layer-row").length > 0, null, { timeout: 16000 });
    const dialog = page.locator('[data-action="orphan-dismiss"]');
    if (await dialog.isVisible()) await dialog.click();
    await dialog.waitFor({ state: "hidden" });
    await page.waitForFunction(() => !!window.__biubiuDebug.node("module")?.props?.assembly);
    const snapshot = () =>
      page.evaluate(() => {
        const d = window.__biubiuDebug,
          n = d.node("module");
        return {
          width: n?.props.assembly.definitions[0].features[0].width,
          bytes: n?.fallback?.[0]?.vectorPayload?.length,
          path: d.docPath(),
          undo: d.canUndo(),
          selection: d.selection(),
        };
      });
    await page.waitForTimeout(450);
    console.log("snapshot", await snapshot());
    await page.evaluate(() => window.__biubiuDebug.select(["module"]));
    await page.waitForFunction(() => window.__biubiuDebug.selection().includes("module"));
    await page.waitForSelector('[data-plugin-prop="viewMode"]');
    await page.waitForTimeout(600);
    console.log("after selection", await snapshot(), Math.round(performance.now() - started), "ms");
    await page.screenshot({ path: path.join(root, round + "-open.png") });
    const change = (width) =>
      page.evaluate(async (width) => {
        const d = window.__biubiuDebug;
        const assembly = structuredClone(d.node("module").props.assembly);
        assembly.definitions[0].features[0].width = width;
        const t = performance.now();
        const res = await d.compileAndApplyPluginNode("module", { assembly });
        return {
          ok: res?.ok,
          error: res?.error,
          fallback: res?.fallbackUsed,
          bytes: res?.island?.vectorPayload?.length,
          ms: Math.round(performance.now() - t),
        };
      }, width);
    const bom = () =>
      page.evaluate(async () => {
        const d = window.__biubiuDebug;
        const doc = JSON.parse(d.documentJson());
        const x = await window.biubiu.plugins.exportDoc("heybiubiu.cad", "cad-bom-csv", { document: doc });
        return x.content;
      });
    const csv = await bom();
    console.log("bom", csv);
    fs.writeFileSync(path.join(root, round + "-bom.csv"), csv);
    if (round === "edit") {
      assert.equal((await snapshot()).width, 7);
      const preset = page.locator('select[data-plugin-prop="viewMode"]');
      await preset.selectOption("top");
      await page.waitForFunction(() => window.__biubiuDebug.node("module").props.viewMode === "top");
      await page.screenshot({ path: path.join(root, "top.png") });
      await preset.selectOption("iso");
      await page.waitForFunction(() => window.__biubiuDebug.node("module").props.viewMode === "iso");
      console.log("Inspector top and iso changed");
      await page.locator('[data-role="plugin-live-viewport-toggle"]').click();
      await page.waitForTimeout(1400);
      const toggle = page.locator('[data-role="plugin-live-viewport-toggle"]');
      console.log("viewport", await toggle.getAttribute("aria-pressed"));
      assert.equal(await toggle.getAttribute("aria-pressed"), "true");
      await page.mouse.move(748, 465);
      await page.keyboard.down("Alt");
      await page.mouse.down();
      await page.mouse.move(823, 502, { steps: 6 });
      await page.mouse.up();
      await page.keyboard.up("Alt");
      await page.waitForTimeout(1600);
      assert.equal(await toggle.getAttribute("aria-pressed"), "true");
      await page.screenshot({ path: path.join(root, "orbit.png") });
      await toggle.click();
      await page.locator('[data-plugin-prop="name"]').evaluate((e) => e.blur());
      const success = await change(6);
      console.log("edit", success, await snapshot());
      assert.ok(success.ok && !success.fallback);
      assert.equal((await snapshot()).width, 6);
      await page.keyboard.press("Control+z");
      console.log("undo", await snapshot());
      assert.equal((await snapshot()).width, 7);
      await page.keyboard.press("Control+Shift+z");
      console.log("redo", await snapshot());
      assert.equal((await snapshot()).width, 6);
      await page.evaluate(() => window.__biubiuDebug.save());
      const archive = unpackProjectArchive(fs.readFileSync(file), { verifyChecksums: true });
      assert.equal(archive.documents.size, 1);
      const disk = [...archive.documents.values()][0].document;
      console.log("disk", disk.pages?.[0]?.children[0]?.props?.assembly?.definitions[0]?.features[0]?.width);
      assert.equal(disk.pages[0].children[0].props.assembly.definitions[0].features[0].width, 6);
    } else {
      assert.equal((await snapshot()).width, 6);
      assert.match(await bom(), /6\.0×4\.0×2\.0,48\.00/);
      const before = await snapshot();
      const bytes = fs.readFileSync(file);
      const bad = await change(20);
      console.log("invalid", bad, await snapshot());
      assert.equal(bad.ok, false);
      assert.ok(bytes.equals(fs.readFileSync(file)));
      assert.match(bad.error, /OVERLAPPING_BOUNDS/);
      assert.deepEqual(await snapshot(), before);
      assert.match(await bom(), /6[.]0×4[.]0×2[.]0,48[.]00/);
      assert.equal((await snapshot()).width, 6);
    }
  } catch (e) {
    await page.screenshot({ path: path.join(root, round + "-error.png") }).catch(() => {});

    console.error(replica.stderr().slice(-300));
    throw e;
  } finally {
    await replica.close();
  }
}
try {
  await test("edit");
  await test("cold");
  console.log("PASS");
} finally {
  lock.release();
}
