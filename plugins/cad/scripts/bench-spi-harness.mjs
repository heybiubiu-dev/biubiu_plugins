import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { brotliCompressSync, constants as zlibConstants } from "node:zlib";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_DIR = path.join(REPO_ROOT, "packages/plugin-cad");
const BIUBIU_ROOT = process.env.BIUBIU_HOST_ROOT
  ? path.resolve(process.env.BIUBIU_HOST_ROOT)
  : path.resolve(REPO_ROOT, "../../biubiu");
const BIUPKG_PATH = path.join(REPO_ROOT, "heybiubiu-cad-0.1.0.biupkg");
const OUT_JSON = path.join(REPO_ROOT, ".temp/bench-spi-report.json");

function brotliSize(bytes) {
  return brotliCompressSync(bytes, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 },
  }).byteLength;
}

function dirSize(dir) {
  if (!existsSync(dir)) return { rawBytes: 0, brotliBytes: 0, fileCount: 0 };
  let rawBytes = 0;
  let brotliBytes = 0;
  let fileCount = 0;
  const walk = (d) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, ent.name);
      if (ent.isDirectory()) walk(abs);
      else {
        const b = readFileSync(abs);
        rawBytes += b.byteLength;
        brotliBytes += brotliSize(b);
        fileCount += 1;
      }
    }
  };
  walk(dir);
  return { rawBytes, brotliBytes, fileCount };
}

const report = {
  timestamp: new Date().toISOString(),
  nodeVersion: process.version,
  platform: `${process.platform}-${process.arch}`,
  artifacts: {},
  osnap10k: {},
  hostColdStart: {},
  throughput: {},
};

// 1. Artifact byte sizes
const wasmPath = existsSync(path.join(PLUGIN_DIR, "dist/cad_core_wasm.wasm"))
  ? path.join(PLUGIN_DIR, "dist/cad_core_wasm.wasm")
  : path.join(REPO_ROOT, "crates/cad-wasm/dist/cad_core_wasm.wasm");

if (existsSync(wasmPath)) {
  const wb = readFileSync(wasmPath);
  report.artifacts.cadCoreWasm = {
    path: path.relative(REPO_ROOT, wasmPath).replaceAll("\\", "/"),
    rawBytes: wb.byteLength,
    brotliBytes: brotliSize(wb),
  };
} else {
  report.artifacts.cadCoreWasm = { missing: true };
}

report.artifacts.shxFonts = dirSize(path.join(REPO_ROOT, "assets/fonts-shx"));
if (existsSync(BIUPKG_PATH)) {
  const pb = readFileSync(BIUPKG_PATH);
  report.artifacts.biupkg = {
    path: path.basename(BIUPKG_PATH),
    bytes: statSync(BIUPKG_PATH).size,
    brotliBytes: brotliSize(pb),
  };
}

// 2. 10,000-entity R-Tree OSNAP benchmark
const cadMod = await import(pathToFileURL(path.join(PLUGIN_DIR, "dist/index.js")).href);
const nodes = [];
for (let i = 0; i < 10_000; i += 1) {
  nodes.push({
    id: `ent_${i}`,
    x: (i % 100) * 50,
    y: Math.floor(i / 100) * 50,
    width: 30,
    height: 20,
    pluginMeta: i % 5 === 0 ? { kind: "circle" } : undefined,
  });
}
const tBuild0 = performance.now();
cadMod.cadOsnapProvider.computeSnaps({
  pointerWorld: { x: 2500, y: 2500 },
  nearbyNodes: nodes,
  modifiers: { shift: false, alt: false },
});
const buildMs = performance.now() - tBuild0;

const samples = [];
for (let i = 0; i < 200; i += 1) {
  const px = ((i * 73) % 100) * 50 + 2;
  const py = ((i * 41) % 100) * 50 + 2;
  const t0 = performance.now();
  cadMod.cadOsnapProvider.computeSnaps({
    pointerWorld: { x: px, y: py },
    nearbyNodes: nodes,
    modifiers: { shift: i % 10 === 0, alt: false },
  });
  samples.push(performance.now() - t0);
}
samples.sort((a, b) => a - b);
report.osnap10k = {
  entityCount: 10_000,
  treeBuildMs: Number(buildMs.toFixed(3)),
  queryCount: samples.length,
  p50Ms: Number(samples[Math.floor(samples.length * 0.5)].toFixed(3)),
  p95Ms: Number(samples[Math.floor(samples.length * 0.95)].toFixed(3)),
  p99Ms: Number(samples[Math.floor(samples.length * 0.99)].toFixed(3)),
  maxMs: Number(samples[samples.length - 1].toFixed(3)),
};

// 3. NodeWorkerTransport cold-start & CSG/DXF throughput (if .biupkg built)
if (existsSync(BIUPKG_PATH) && existsSync(path.join(BIUBIU_ROOT, "packages/plugin-host/dist/index.js"))) {
  const pluginHostMod = await import(pathToFileURL(path.join(BIUBIU_ROOT, "packages/plugin-host/dist/index.js")).href);
  const workDir = mkdtempSync(path.join(tmpdir(), "biubiu-cad-bench-"));
  const stateDir = path.join(workDir, "state");
  mkdirSync(stateDir, { recursive: true });
  let host = null;
  try {
    const rssBefore = process.memoryUsage().rss;
    const heapBefore = process.memoryUsage().heapUsed;
    host = new pluginHostMod.PluginHost({ stateDir });
    await host.init();
    const t0 = performance.now();
    await host.installBiupkg(BIUPKG_PATH);
    const coldStartMs = performance.now() - t0;
    const rssAfter = process.memoryUsage().rss;
    const heapAfter = process.memoryUsage().heapUsed;
    report.hostColdStart = {
      transport: "NodeWorkerTransport",
      coldStartMs: Number(coldStartMs.toFixed(2)),
      rssDeltaMiB: Number(((rssAfter - rssBefore) / (1024 * 1024)).toFixed(2)),
      heapDeltaMiB: Number(((heapAfter - heapBefore) / (1024 * 1024)).toFixed(2)),
    };

    // CSG build latency
    const csgTimes = [];
    for (let i = 0; i < 10; i += 1) {
      const tc0 = performance.now();
      await host.invokePluginMcpTool("heybiubiu.cad", "cad_build_solid", {
        name: `BenchPart_${i}`,
        features: [{ op: "box", width: 80 + i, depth: 40, height: 12, center: [0, 0, 0] }],
        tierPreference: "tier1-mit",
      }, { document: { pages: [] }, resolvedVariables: {}, unitConfig: { unit: "mm", scaleRatio: 1 } });
      csgTimes.push(performance.now() - tc0);
    }
    csgTimes.sort((a, b) => a - b);
    report.throughput.csgBuild = {
      runs: csgTimes.length,
      p50Ms: Number(csgTimes[Math.floor(csgTimes.length * 0.5)].toFixed(2)),
      p95Ms: Number(csgTimes[Math.floor(csgTimes.length * 0.95)].toFixed(2)),
    };

    // Synthetic 1,000-entity DXF import throughput
    const dxfLines = ["0", "SECTION", "2", "ENTITIES"];
    for (let i = 0; i < 1000; i += 1) {
      dxfLines.push("0", "LINE", "8", "0", "10", String(i), "20", "0", "11", String(i), "21", "100");
    }
    dxfLines.push("0", "ENDSEC", "0", "EOF");
    const dxfText = dxfLines.join("\n");
    const td0 = performance.now();
    const dxfRes = await host.invokePluginMcpTool("heybiubiu.cad", "cad_import_drawing", {
      format: "dxf",
      textContent: dxfText,
      fileName: "bench-1000.dxf",
    }, { document: { pages: [] }, resolvedVariables: {}, unitConfig: { unit: "mm", scaleRatio: 1 } });
    const dxfMs = performance.now() - td0;
    report.throughput.dxf1000Lines = {
      ok: Boolean(dxfRes?.result?.ok),
      entityCount: dxfRes?.result?.entityCount ?? 0,
      importMs: Number(dxfMs.toFixed(2)),
      entitiesPerSec: Number(((dxfRes?.result?.entityCount ?? 1000) / Math.max(0.001, dxfMs / 1000)).toFixed(0)),
    };
  } finally {
    if (host && typeof host.dispose === "function") await host.dispose().catch(() => {});
    else if (host && typeof host.close === "function") await host.close().catch(() => {});
    rmSync(workDir, { recursive: true, force: true });
  }
}

mkdirSync(path.dirname(OUT_JSON), { recursive: true });
writeFileSync(OUT_JSON, `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(JSON.stringify(report, null, 2));
