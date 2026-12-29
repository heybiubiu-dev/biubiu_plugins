#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Never overwrite inputs, even on re-runs. Hash the exact bytes read and written.
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { cpus } from "node:os";
import { fileURLToPath } from "node:url";
import * as cad from "../packages/plugin-cad/dist/index.js";
import { tryResolveBiubiuHostRoot } from "../../../scripts/resolve-host-root.mjs";

const dir = process.argv[2];
if (!dir) throw Error("usage: node scripts/cad-baseline.mjs <directory of DXF/DWG copies>");
const files = readdirSync(dir)
  .filter((f) => /\.(dwg|dxf)$/i.test(f))
  .sort();
if (!files.length) throw Error("No DXF/DWG files");
const out = resolve(".temp/cad", "run-" + Date.now());
mkdirSync(out, { recursive: true });
const sha = (b) => createHash("sha256").update(b).digest("hex");
const wasm = readFileSync("packages/plugin-cad/dist/cad_core_wasm.wasm");
cad.setCadWasmModule(new WebAssembly.Module(wasm));
function revision(root) {
  if (!root) return null;
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  return { head: git("rev-parse", "HEAD"), changes: git("status", "--short", "-uall").split("\n") };
}
const hostRoot = tryResolveBiubiuHostRoot(dirname(fileURLToPath(import.meta.url)));
const report = {
  plugin: revision("."),
  host: revision(hostRoot),
  cpu: cpus()[0]?.model,
  node: process.version,
  wasm: sha(wasm),
  files: [],
};
for (const name of files) {
  const start = performance.now();
  const source = resolve(dir, name),
    bytes = readFileSync(source);
  const row = {
    name,
    bytes: bytes.length,
    sha256: sha(bytes),
    parse: "FAIL",
    canvas: "BLOCKED",
    normalized: "BLOCKED",
    edit: "BLOCKED",
    write: "BLOCKED",
    reopen: "BLOCKED",
    independent: "BLOCKED",
  };
  const dwg = /\.dwg$/i.test(name);
  // Latin-1 is a byte-preserving transport, NOT a claim about the source codepage.
  const textContent = bytes.toString("latin1");
  const parse = (data) =>
    dwg ? cad.importDwgViaWasm(data) : cad.invokeCadWasmJson("io.import_dxf", { dxf: data }).drawing;
  try {
    const drawing = parse(dwg ? bytes : textContent);
    row.parse = "PASS";
    row.entities = drawing.entities.length;
    row.diagnostics = drawing.diagnostics?.length;
    try {
      const data = dwg ? cad.exportDwgViaWasm(drawing, 2018) : cad.invokeCadWasmJson("io.export_dxf", drawing).dxf;
      if (parse(data).entities.length !== row.entities) throw Error("model count changed");
      row.normalized = "PASS";
    } catch (e) {
      row.normalized = "FAIL";
      row.normalizedError = String(e);
    }
    if (!dwg) {
      const patch = async (args) => {
        const { result } = await cad.cadPatchDxfTool.execute({ textContent, ...args });
        if (!result.ok) throw Error(result.error);
        return result;
      };
      row.edit = "FAIL";
      const page = await patch({});
      const target = page.lines[0];
      if (!target) throw Error("No eligible model LINE");
      row.handle = target.handle;
      row.unit = page.unit;
      const edited = await patch({ move: { handle: target.handle, dxMm: 10, dyMm: 0 } });
      row.edit = "PASS";
      const dest = join(out, name);
      row.write = "FAIL";
      writeFileSync(dest, edited.textContent, { flag: "wx", encoding: "latin1" });
      row.write = "PASS";
      row.reopen = "FAIL";
      const copy = readFileSync(dest);
      row.outputSha256 = sha(copy);
      if (parse(copy.toString("latin1")).entities.length !== row.entities) throw Error("model count changed");
      row.reopen = "PASS";
      const audit = spawnSync("python", ["scripts/audit-dxf.py", source, dest, row.handle], { encoding: "utf8" });
      if (audit.status !== 0) {
        row.independent = audit.error || audit.stderr.includes("No module named") ? "BLOCKED" : "FAIL";
        row.reason = audit.error?.message ?? audit.stderr.slice(-500);
      } else {
        row.audit = JSON.parse(audit.stdout);
        row.independent = row.audit.errors || row.audit.fixes ? "FAIL" : "PASS";
      }
    } else row.reason = "No fidelity-safe DWG editing path";
  } catch (e) {
    row.reason = String(e);
  }
  row.elapsedMs = performance.now() - start;
  row.peakRssKiB = process.resourceUsage().maxRSS;
  report.files.push(row);
  console.log(JSON.stringify(row));
  if (row.independent !== "PASS") process.exitCode = 1;
}
writeFileSync(join(out, "metrics.json"), JSON.stringify(report, null, 2) + "\n");
console.log(out);
