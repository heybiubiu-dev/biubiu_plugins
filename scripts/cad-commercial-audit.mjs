#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * Multi-engine independent CAD verification harness.
 *
 * Cross-verifies:
 *   - DWG: mitcad-dwg (Tier-1 Rust WASM) + standalone LibreDWG Web 0.10.3 (.temp/cad/independent/)
 *          + auto-detect ODA File Converter (OdDbAudit via ACAD2018 DXF Audit=1)
 *          + native FreeCAD + ODA DWG write/edit/round-trip (importDWG.insert + Draft.make_line + importDWG.export)
 *          + auto-detect Autodesk accoreconsole.exe (reports BLOCKED_NO_COMMERCIAL_BINARY when absent)
 *   - STEP: pure-Rust ISO-10303-21 STEP AST + Replicad/OCCT 8.0 companion + independent occt-import-js (OCCT 7.6.1)
 *           + native FreeCAD (auto-detected C:\Program Files\FreeCAD*\bin\freecadcmd.exe):
 *             - step.freecad_read: Part.read validity, closed solids, Volume & Area parity (relErr < 1e-6)
 *             - step.freecad_edit_roundtrip: real B-Rep boolean Ø6 through-hole cut in FreeCAD, export STEP,
 *               re-import into Biubiu Tier-2 OCCT companion (relErr < 1e-6 on Volume & Area)
 *   - STL: native FreeCAD Mesh.Mesh check (binary + ASCII STL: CountFacets, isSolid, hasNonManifolds, |Volume - expected| < 0.001)
 *   - DXF: native FreeCAD C++ importDXF.insert check (non-zero geometry creation, layers, units)
 *
 * Usage:
 *   node scripts/cad-commercial-audit.mjs
 *     [--dwg <orig.dwg> <edited.dwg>]...
 *     [--step <file.step>]...
 *     [--stl <file.stl>]... [--expected-facets <N>] [--expected-volume <mm3>]
 *     [--dxf <file.dxf>]...
 *     [--json <out.json>]
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);

function flagValues(name, count = 1) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === name && i + count < args.length) {
      out.push(count === 1 ? args[i + 1] : args.slice(i + 1, i + 1 + count));
      i += count;
    }
  }
  return out;
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function findExecutable(candidates, whichNames) {
  for (const full of candidates) {
    if (full && fs.existsSync(full)) return full;
  }
  const cmd = process.platform === "win32" ? "where.exe" : "which";
  for (const name of whichNames) {
    try {
      const out = execFileSync(cmd, [name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
        .trim()
        .split(/\r?\n/)[0];
      if (out && fs.existsSync(out)) return out;
    } catch {
      // Not installed
    }
  }
  return null;
}

function scanGlobFreeCadBins() {
  const found = [];
  const roots = [];
  if (process.platform === "win32") {
    roots.push("C:\\Program Files");
    if (process.env.LOCALAPPDATA) roots.push(path.join(process.env.LOCALAPPDATA, "Programs"));
  }
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(root);
    } catch {
      continue;
    }
    const matching = entries
      .filter((name) => /^FreeCAD/i.test(name))
      .sort()
      .reverse();
    for (const dirName of matching) {
      for (const exe of ["freecadcmd.exe", "FreeCADCmd.exe"]) {
        const candidate = path.join(root, dirName, "bin", exe);
        if (fs.existsSync(candidate)) found.push(candidate);
      }
    }
  }
  return found;
}

function scanGlobOdaBins() {
  const found = [];
  if (process.platform !== "win32") return found;
  for (const root of ["C:\\Program Files\\ODA", "C:\\Program Files (x86)\\ODA"]) {
    if (!fs.existsSync(root)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(root);
    } catch {
      continue;
    }
    const matching = entries
      .filter((name) => /^ODAFileConverter/i.test(name))
      .sort()
      .reverse();
    for (const dirName of matching) {
      const candidate = path.join(root, dirName, "ODAFileConverter.exe");
      if (fs.existsSync(candidate)) found.push(candidate);
    }
  }
  return found;
}

function detectCommercialBinaries() {
  const accoreCandidates = [
    process.env.ACCORECONSOLE_PATH ?? "",
    "C:\\Program Files\\Autodesk\\AutoCAD 2026\\accoreconsole.exe",
    "C:\\Program Files\\Autodesk\\AutoCAD 2025\\accoreconsole.exe",
    "C:\\Program Files\\Autodesk\\AutoCAD 2024\\accoreconsole.exe",
    "C:\\Program Files\\Autodesk\\AutoCAD 2023\\accoreconsole.exe",
    "C:\\Program Files\\Autodesk\\AutoCAD 2022\\accoreconsole.exe",
  ];
  const freecadCandidates = [
    process.env.FREECAD_CMD_PATH ?? "",
    ...scanGlobFreeCadBins(),
    "/Applications/FreeCAD.app/Contents/Resources/bin/freecadcmd",
  ];
  const odaCandidates = [
    process.env.ODA_FILE_CONVERTER_PATH ?? "",
    ...scanGlobOdaBins(),
  ];
  return {
    accoreconsole: findExecutable(accoreCandidates, ["accoreconsole.exe", "accoreconsole"]),
    freecad: findExecutable(freecadCandidates, ["freecadcmd.exe", "FreeCADCmd.exe", "freecadcmd"]),
    odaFileConverter: findExecutable(odaCandidates, ["ODAFileConverter.exe", "ODAFileConverter"]),
  };
}

function countDxfSectionEntities(dxfText) {
  const lines = dxfText.split(/\r?\n/);
  let section = "";
  let modelEntities = 0;
  let blockEntities = 0;
  let blocks = 0;
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = lines[i].trim();
    const val = lines[i + 1].trim();
    if (code === "0" && val === "SECTION" && i + 3 < lines.length && lines[i + 2].trim() === "2") {
      section = lines[i + 3].trim();
      i += 2;
    } else if (code === "0" && val === "ENDSEC") {
      section = "";
    } else if (code === "0") {
      if (section === "ENTITIES" && val !== "ENDSEC" && val !== "VERTEX" && val !== "SEQEND" && val !== "ATTRIB") {
        modelEntities += 1;
      } else if (section === "BLOCKS") {
        if (val === "BLOCK") blocks += 1;
        else if (val !== "ENDBLK" && val !== "VERTEX" && val !== "SEQEND" && val !== "ATTRIB") {
          blockEntities += 1;
        }
      }
    }
  }
  return { modelEntities, blockEntities, blocks };
}

function runOdaAudit(odaBin, dwgPath) {
  const tempRoot = fs.mkdtempSync(path.join(REPO_ROOT, ".temp/cad/oda-"));
  const inDir = path.join(tempRoot, "in");
  const outDir = path.join(tempRoot, "out");
  fs.mkdirSync(inDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  const baseName = path.basename(dwgPath);
  fs.copyFileSync(dwgPath, path.join(inDir, baseName));
  try {
    execFileSync(odaBin, [inDir, outDir, "ACAD2018", "DXF", "0", "1", "*.dwg"], {
      encoding: "utf8",
      timeout: 120_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outFiles = fs.readdirSync(outDir);
    const errFiles = outFiles.filter((f) => /\.err$/i.test(f));
    const errDetails = {};
    for (const ef of errFiles) {
      errDetails[ef] = fs.readFileSync(path.join(outDir, ef), "utf8").trim().slice(0, 1000);
    }
    const dxfFile = outFiles.find((f) => /\.dxf$/i.test(f));
    if (!dxfFile) {
      return { ok: false, error: "ODA produced no DXF output", errFiles, errDetails };
    }
    const dxfText = fs.readFileSync(path.join(outDir, dxfFile), "utf8");
    const counts = countDxfSectionEntities(dxfText);
    return {
      ok: dxfText.length > 0 && errFiles.length === 0,
      dxfBytes: Buffer.byteLength(dxfText, "utf8"),
      errFiles,
      ...(errFiles.length ? { errDetails } : {}),
      ...counts,
    };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function runFreeCadPython(freecadBin, pySource, timeoutMs = 120_000) {
  const tempDir = path.join(REPO_ROOT, ".temp/cad");
  fs.mkdirSync(tempDir, { recursive: true });
  const scriptPath = path.join(tempDir, `fc_audit_${Date.now()}_${Math.random().toString(16).slice(2)}.py`);
  fs.writeFileSync(scriptPath, pySource, "utf8");
  try {
    const out = execFileSync(freecadBin, [scriptPath], {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const line = out.split(/\r?\n/).find((l) => l.startsWith("AUDIT_JSON:"));
    if (!line) throw new Error(`FreeCAD output missing AUDIT_JSON marker: ${out.slice(0, 400)}`);
    return JSON.parse(line.slice("AUDIT_JSON:".length));
  } finally {
    try {
      fs.unlinkSync(scriptPath);
    } catch {
      // Ignore cleanup errors
    }
  }
}

async function loadMitcadWasm() {
  const cadMod = await import(pathToFileURL(path.join(REPO_ROOT, "packages/plugin-cad/dist/index.js")).href);
  const wasmPath = path.join(REPO_ROOT, "packages/plugin-cad/dist/cad_core_wasm.wasm");
  if (!fs.existsSync(wasmPath)) throw new Error(`Missing ${wasmPath}`);
  cadMod.setCadWasmInstance(new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(wasmPath)), {}));
  return cadMod;
}

async function loadLibreDwg() {
  const indDir = path.join(REPO_ROOT, ".temp/cad/independent");
  const pkgEntry = path.join(indDir, "node_modules/@mlightcad/libredwg-web/dist/libredwg-web.js");
  const wasmDir = path.join(indDir, "node_modules/@mlightcad/libredwg-web/wasm") + path.sep;
  if (!fs.existsSync(pkgEntry) || !fs.existsSync(wasmDir)) return null;
  const mod = await import(pathToFileURL(pkgEntry).href);
  const ld = await mod.LibreDwg.create(wasmDir);
  return {
    read(filePath) {
      const bytes = fs.readFileSync(filePath);
      const wasm = ld.wasmInstance;
      const tmpName = `audit_${Date.now()}_${Math.random().toString(16).slice(2)}.dwg`;
      wasm.FS.writeFile(tmpName, bytes);
      const { data: ptr, error } = wasm.dwg_read_file(tmpName);
      try {
        wasm.FS.unlink(tmpName);
      } catch {
        // Ignore cleanup failure
      }
      if (!ptr) return { ok: false, error, status: error };
      try {
        return { ok: true, error, status: error, ...ld.convertEx(ptr) };
      } finally {
        ld.dwg_free(ptr);
      }
    },
  };
}

async function loadOcctImportJs() {
  const occtPkg = path.join(REPO_ROOT, "packages/cad-brep-occt/node_modules/occt-import-js/dist/occt-import-js.js");
  if (!fs.existsSync(occtPkg)) return null;
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const initOcct = req(occtPkg);
  return initOcct({ locateFile: (file) => path.join(path.dirname(occtPkg), file) });
}

function meshVolumeMm3(meshes) {
  let total = 0;
  for (const m of meshes) {
    const pos = m.attributes?.position?.array ?? [];
    const idx = m.index?.array ?? [];
    if (pos.length < 9 || idx.length < 3) continue;
    const rx = pos[idx[0] * 3];
    const ry = pos[idx[0] * 3 + 1];
    const rz = pos[idx[0] * 3 + 2];
    for (let i = 0; i < idx.length; i += 3) {
      const i0 = idx[i] * 3;
      const i1 = idx[i + 1] * 3;
      const i2 = idx[i + 2] * 3;
      const ax = pos[i0] - rx, ay = pos[i0 + 1] - ry, az = pos[i0 + 2] - rz;
      const bx = pos[i1] - rx, by = pos[i1 + 1] - ry, bz = pos[i1 + 2] - rz;
      const cx = pos[i2] - rx, cy = pos[i2 + 1] - ry, cz = pos[i2 + 2] - rz;
      total += (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
    }
  }
  return Math.abs(total);
}

const binaries = detectCommercialBinaries();
let freecadVersion = null;
if (binaries.freecad) {
  try {
    freecadVersion = runFreeCadPython(
      binaries.freecad,
      `import json, FreeCAD\nprint("AUDIT_JSON:" + json.dumps({"version": FreeCAD.Version()}))\n`,
      30_000,
    ).version;
  } catch {
    freecadVersion = null;
  }
}

const report = {
  generatedAt: new Date().toISOString(),
  commercialBinaries: {
    accoreconsole: binaries.accoreconsole ?? null,
    freecad: binaries.freecad ?? null,
    freecadVersion,
    odaFileConverter: binaries.odaFileConverter ?? null,
  },
  gates: [],
};

const addGate = (name, status, details) => {
  report.gates.push({ ...details, name, status });
  console.log(`[cad-commercial-audit] ${status} ${name}`, JSON.stringify(details));
};

const cadMod = await loadMitcadWasm();
const libreDwg = await loadLibreDwg();
const occtImport = await loadOcctImportJs();

let replicadMod = null;
const brepEntry = path.join(REPO_ROOT, "packages/cad-brep-occt/dist/companion.js");
if (fs.existsSync(brepEntry)) {
  try {
    replicadMod = await import(pathToFileURL(brepEntry).href);
  } catch {
    replicadMod = null;
  }
}

async function importStepViaReplicad(stepText) {
  if (!replicadMod?.createOcctCompanions) return null;
  const companions = replicadMod.createOcctCompanions();
  const invoke = companions.get("heybiubiu.cad");
  if (typeof invoke !== "function") throw new Error("OCCT companion missing heybiubiu.cad handler");
  return JSON.parse(await invoke(JSON.stringify({ op: "import", text: stepText })));
}

// ---------------------------------------------------------------------------
// 1. DWG gates (mitcad-dwg + LibreDWG Web 0.10.3 + accoreconsole auto-detect)
// ---------------------------------------------------------------------------
const dwgPairs = flagValues("--dwg", 2);
const defaultDwgs = [
  "fixtures/dwg/mechanical_flange_r2000.dwg",
  "fixtures/dwg/mechanical_flange_r2010.dwg",
  "fixtures/dwg/mechanical_flange_r2018.dwg",
  "fixtures/dwg/room_floorplan_clearance_r2000.dwg",
].map((p) => path.join(REPO_ROOT, p)).filter((p) => fs.existsSync(p));

const dwgFilesToAudit = dwgPairs.length
  ? dwgPairs.map(([a, b]) => ({
      label: `${path.basename(a)} -> ${path.basename(b)}`,
      orig: path.resolve(a),
      edited: path.resolve(b),
    }))
  : defaultDwgs.map((f) => ({ label: path.basename(f), orig: f, edited: null }));

for (const item of dwgFilesToAudit) {
  const target = item.edited ?? item.orig;
  const bytes = fs.readFileSync(target);
  try {
    const mit = cadMod.importDwgViaWasm(bytes);
    addGate(`dwg.mitcad:${item.label}`, "PASS", {
      sha256: sha256(bytes),
      byteLength: bytes.byteLength,
      version: mit.version,
      entities: mit.entities.length,
      layers: mit.layers?.length ?? 0,
      blocks: mit.blocks?.length ?? 0,
      diagnostics: mit.diagnostics?.length ?? 0,
    });
  } catch (err) {
    addGate(`dwg.mitcad:${item.label}`, "FAIL", { error: String(err) });
  }

  if (!libreDwg) {
    addGate(`dwg.libredwg:${item.label}`, "BLOCKED_NO_COMMERCIAL_BINARY", {
      reason: "Standalone LibreDWG Web 0.10.3 not found in .temp/cad/independent/",
    });
  } else {
    try {
      const ldRes = libreDwg.read(target);
      const origRes = item.edited ? libreDwg.read(item.orig) : null;
      const entityCount = ldRes.database?.entities?.length ?? 0;
      const blockCount = ldRes.database?.tables?.BLOCK_RECORD?.entries?.length ?? 0;
      const origEntityCount = origRes ? (origRes.database?.entities?.length ?? 0) : entityCount;
      const origStatus = origRes ? origRes.status : ldRes.status;
      const newErrorBits = item.edited ? (ldRes.status & ~origStatus) : 0;
      const nonCriticalWarningBits = ldRes.status & 127;
      // Fail on critical errors (>= 128), zero entities, entity count mismatch, or newly introduced error bits on edited DWGs.
      const ok = Boolean(
        ldRes.ok &&
          ldRes.status < 128 &&
          entityCount > 0 &&
          (!origRes || (origRes.ok && entityCount === origEntityCount)) &&
          newErrorBits === 0,
      );
      addGate(`dwg.libredwg:${item.label}`, ok ? "PASS" : "FAIL", {
        libredwgStatus: ldRes.status,
        ...(nonCriticalWarningBits ? { warningBits: nonCriticalWarningBits } : {}),
        ...(item.edited ? { origLibredwgStatus: origStatus, newErrorBits, origEntities: origEntityCount } : {}),
        entities: entityCount,
        blocks: blockCount,
      });
    } catch (err) {
      addGate(`dwg.libredwg:${item.label}`, "FAIL", { error: String(err) });
    }
  }

  if (!binaries.odaFileConverter) {
    addGate(`dwg.oda_audit:${item.label}`, "BLOCKED_NO_COMMERCIAL_BINARY", {
      reason: "ODAFileConverter.exe not installed on host",
    });
  } else {
    try {
      const editedAudit = runOdaAudit(binaries.odaFileConverter, target);
      const origAudit = item.edited ? runOdaAudit(binaries.odaFileConverter, item.orig) : null;
      const countMatch = !origAudit || editedAudit.modelEntities === origAudit.modelEntities;
      const blockMatch = !origAudit || editedAudit.blocks === origAudit.blocks;
      const newErrs = editedAudit.errFiles.filter((f) => !(origAudit?.errFiles ?? []).includes(f));
      const ok = Boolean(
        editedAudit.dxfBytes > 0 &&
          newErrs.length === 0 &&
          editedAudit.errFiles.length === 0 &&
          countMatch &&
          blockMatch,
      );
      addGate(`dwg.oda_audit:${item.label}`, ok ? "PASS" : "FAIL", {
        dxfBytes: editedAudit.dxfBytes,
        modelEntities: editedAudit.modelEntities,
        blockEntities: editedAudit.blockEntities,
        blocks: editedAudit.blocks,
        errFiles: editedAudit.errFiles,
        ...(editedAudit.errDetails ? { errDetails: editedAudit.errDetails } : {}),
        ...(origAudit
          ? {
              origModelEntities: origAudit.modelEntities,
              origBlocks: origAudit.blocks,
              origErrFiles: origAudit.errFiles,
            }
          : {}),
      });
    } catch (err) {
      addGate(`dwg.oda_audit:${item.label}`, "FAIL", { error: String(err) });
    }
  }

  if (!binaries.accoreconsole) {
    addGate(`dwg.accoreconsole:${item.label}`, "BLOCKED_NO_COMMERCIAL_BINARY", {
      reason: "Autodesk accoreconsole.exe not installed on host",
    });
  } else {
    try {
      const scrPath = path.join(REPO_ROOT, ".temp/cad", `audit_${Date.now()}.scr`);
      fs.mkdirSync(path.dirname(scrPath), { recursive: true });
      fs.writeFileSync(scrPath, "AUDIT\nY\nQUIT\nN\n", "utf8");
      const out = execFileSync(binaries.accoreconsole, ["/i", target, "/s", scrPath, "/l", "en-US"], {
        encoding: "utf8",
        timeout: 60_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      fs.unlinkSync(scrPath);
      const errorsFound = /Total errors found\s+(\d+)/i.exec(out)?.[1];
      addGate(`dwg.accoreconsole:${item.label}`, errorsFound === "0" ? "PASS" : "FAIL", {
        totalErrorsFound: errorsFound ?? "unknown",
      });
    } catch (err) {
      addGate(`dwg.accoreconsole:${item.label}`, "FAIL", { error: String(err) });
    }
  }
}

// 1b. Native FreeCAD 26.3 + ODA File Converter DWG write/edit/round-trip on representative DWG(s)
const rtCandidates = dwgFilesToAudit.filter((item) =>
  /12-example_2018|mechanical_flange_r2018/i.test(path.basename(item.edited ?? item.orig)),
);
const rtTargets = rtCandidates.length ? rtCandidates.slice(0, 2) : dwgFilesToAudit.slice(0, 1);
for (const item of rtTargets) {
  const target = item.edited ?? item.orig;
  if (!binaries.freecad || !binaries.odaFileConverter) {
    addGate(`dwg.freecad_oda_roundtrip:${item.label}`, "BLOCKED_NO_COMMERCIAL_BINARY", {
      reason: "Requires both FreeCAD CLI and ODAFileConverter.exe",
    });
    continue;
  }
  const rtDir = fs.mkdtempSync(path.join(REPO_ROOT, ".temp/cad/dwg-rt-"));
  const baseOut = path.join(rtDir, "base.dwg");
  const editedOut = path.join(rtDir, "edited.dwg");
  try {
    const rtRes = runFreeCadPython(
      binaries.freecad,
      `import json, FreeCAD, importDWG, Draft
oda = importDWG.get_oda_converter()
doc = FreeCAD.newDocument("DwgRt")
importDWG.insert(${JSON.stringify(target)}, doc.Name)
orig_objs = [o for o in doc.Objects if hasattr(o, "Shape")]
orig_total = len(doc.Objects)
if len(orig_objs) > 0:
    importDWG.export(orig_objs, ${JSON.stringify(baseOut)})
line = Draft.make_line(FreeCAD.Vector(123.45, 67.89, 0), FreeCAD.Vector(234.56, 78.90, 0))
doc.recompute()
all_objs = [o for o in doc.Objects if hasattr(o, "Shape")]
importDWG.export(all_objs, ${JSON.stringify(editedOut)})
FreeCAD.closeDocument(doc.Name)
print("AUDIT_JSON:" + json.dumps({
  "odaDetected": oda,
  "origTotalObjects": orig_total,
  "origShapeObjects": len(orig_objs),
  "editedShapeObjects": len(all_objs),
  "baseExists": len(orig_objs) > 0,
}))
`,
    );
    const baseRe = fs.existsSync(baseOut) ? cadMod.importDwgViaWasm(fs.readFileSync(baseOut)) : { entities: [] };
    const editRe = cadMod.importDwgViaWasm(fs.readFileSync(editedOut));
    const addedLine = editRe.entities.find(
      (e) =>
        e.type === "line" &&
        Array.isArray(e.start) &&
        Array.isArray(e.end) &&
        Math.abs(e.start[0] - 123.45) < 1e-3 &&
        Math.abs(e.start[1] - 67.89) < 1e-3 &&
        Math.abs(e.end[0] - 234.56) < 1e-3 &&
        Math.abs(e.end[1] - 78.9) < 1e-3,
    );
    const delta = editRe.entities.length - baseRe.entities.length;
    const ok = Boolean(rtRes.origShapeObjects > 0 && delta === 1 && addedLine);
    addGate(`dwg.freecad_oda_roundtrip:${item.label}`, ok ? "PASS" : "FAIL", {
      odaDetected: rtRes.odaDetected,
      origShapeObjects: rtRes.origShapeObjects,
      baseEntitiesReimported: baseRe.entities.length,
      editedEntitiesReimported: editRe.entities.length,
      entityDelta: delta,
      addedLineFound: Boolean(addedLine),
    });
  } catch (err) {
    addGate(`dwg.freecad_oda_roundtrip:${item.label}`, "FAIL", { error: String(err) });
  } finally {
    fs.rmSync(rtDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 2. STEP gates (Rust AST + Replicad OCCT 8.0 + occt-import-js 7.6.1 + FreeCAD 26.3 read & edit round-trip)
// ---------------------------------------------------------------------------
let stepFiles = flagValues("--step", 1).map((p) => path.resolve(p));
if (!stepFiles.length) {
  const tempCad = path.join(REPO_ROOT, ".temp/cad");
  if (fs.existsSync(tempCad)) {
    stepFiles = fs
      .readdirSync(tempCad)
      .filter((f) => /\.(step|stp)$/i.test(f) && !f.startsWith("freecad-edited-"))
      .map((f) => path.join(tempCad, f))
      .slice(0, 1);
  }
}

if (!stepFiles.length) {
  addGate("step.inputs", "BLOCKED_NO_COMMERCIAL_BINARY", {
    reason: "No --step file supplied and no .step files found in .temp/cad/",
  });
}

for (const stepPath of stepFiles) {
  const label = path.basename(stepPath);
  const text = fs.readFileSync(stepPath, "utf8");
  const bytes = fs.readFileSync(stepPath);

  // 2a. Pure-Rust ISO-10303-21 STEP AST
  try {
    const ast = cadMod.invokeCadWasmJson("io.parse_step_ast", { step: text });
    const errs = (ast.document?.diagnostics ?? []).filter((d) => d.severity === "error");
    addGate(`step.rust_ast:${label}`, errs.length === 0 ? "PASS" : "FAIL", {
      sha256: sha256(bytes),
      schema: ast.document?.header?.fileSchemas?.[0] ?? ast.document?.schema ?? null,
      entityCount: ast.document?.entities?.length ?? 0,
      errors: errs.length,
    });
  } catch (err) {
    addGate(`step.rust_ast:${label}`, "FAIL", { error: String(err) });
  }

  // 2b. Replicad / OCCT 8.0 companion
  let replicadVol = null;
  let replicadArea = null;
  if (!replicadMod?.createOcctCompanions) {
    addGate(`step.occt_replicad:${label}`, "BLOCKED_NO_COMMERCIAL_BINARY", {
      reason: "packages/cad-brep-occt/dist/companion.js not built",
    });
  } else {
    try {
      const reply = await importStepViaReplicad(text);
      const metrics = reply?.metrics ?? reply?.solid;
      if (!metrics?.isWatertight) throw new Error("Imported STEP solid is not watertight");
      replicadVol = metrics.volumeMm3;
      replicadArea = metrics.surfaceAreaMm2;
      addGate(`step.occt_replicad:${label}`, "PASS", {
        volumeMm3: metrics.volumeMm3,
        surfaceAreaMm2: metrics.surfaceAreaMm2,
        isWatertight: metrics.isWatertight,
        wasmSha256: reply.meta?.wasmSha256 ?? null,
      });
    } catch (err) {
      addGate(`step.occt_replicad:${label}`, "FAIL", { error: String(err) });
    }
  }

  // 2c. Independent occt-import-js (OCCT 7.6.1)
  if (!occtImport) {
    addGate(`step.occt_import_js:${label}`, "BLOCKED_NO_COMMERCIAL_BINARY", {
      reason: "occt-import-js not installed under packages/cad-brep-occt/node_modules/",
    });
  } else {
    try {
      const res = occtImport.ReadStepFile(new Uint8Array(bytes), null);
      if (!res?.success || !Array.isArray(res.meshes) || !res.meshes.length) {
        throw new Error("occt-import-js failed to parse STEP meshes");
      }
      const vol = meshVolumeMm3(res.meshes);
      const relErr = replicadVol !== null && replicadVol > 0 ? Math.abs(vol - replicadVol) / replicadVol : null;
      const ok = relErr === null || relErr < 1e-2;
      addGate(`step.occt_import_js:${label}`, ok ? "PASS" : "FAIL", {
        meshCount: res.meshes.length,
        tessellatedVolumeMm3: Number(vol.toFixed(4)),
        relErrVsReplicad: relErr !== null ? Number(relErr.toExponential(3)) : null,
      });
    } catch (err) {
      addGate(`step.occt_import_js:${label}`, "FAIL", { error: String(err) });
    }
  }

  // 2d. FreeCAD native C++ STEP read & edit round-trip
  if (!binaries.freecad) {
    addGate(`step.freecad_read:${label}`, "BLOCKED_NO_COMMERCIAL_BINARY", {
      reason: "FreeCAD CLI binary not installed on host",
    });
    addGate(`step.freecad_edit_roundtrip:${label}`, "BLOCKED_NO_COMMERCIAL_BINARY", {
      reason: "FreeCAD CLI binary not installed on host",
    });
  } else {
    try {
      const readRes = runFreeCadPython(
        binaries.freecad,
        `import json, Part
s = Part.read(${JSON.stringify(stepPath)})
solids = list(s.Solids)
print("AUDIT_JSON:" + json.dumps({
  "isValid": bool(s.isValid()),
  "solidCount": len(solids),
  "allClosed": len(solids) > 0 and all(bool(x.isClosed()) for x in solids),
  "volumeMm3": float(s.Volume),
  "surfaceAreaMm2": float(s.Area),
}))
`,
      );
      const volRelErr = replicadVol !== null && replicadVol > 0
        ? Math.abs(readRes.volumeMm3 - replicadVol) / replicadVol
        : null;
      const areaRelErr = replicadArea !== null && replicadArea > 0
        ? Math.abs(readRes.surfaceAreaMm2 - replicadArea) / replicadArea
        : null;
      const ok = Boolean(
        readRes.isValid &&
          readRes.solidCount >= 1 &&
          readRes.allClosed &&
          (volRelErr === null || volRelErr < 1e-6) &&
          (areaRelErr === null || areaRelErr < 1e-6),
      );
      addGate(`step.freecad_read:${label}`, ok ? "PASS" : "FAIL", {
        ...readRes,
        volRelErrVsReplicad: volRelErr !== null ? Number(volRelErr.toExponential(3)) : null,
        areaRelErrVsReplicad: areaRelErr !== null ? Number(areaRelErr.toExponential(3)) : null,
      });
    } catch (err) {
      addGate(`step.freecad_read:${label}`, "FAIL", { error: String(err) });
    }

    const editedStepPath = path.join(
      REPO_ROOT,
      ".temp/cad",
      `freecad-edited-${path.basename(stepPath, path.extname(stepPath))}-${Date.now()}.step`,
    );
    try {
      const editRes = runFreeCadPython(
        binaries.freecad,
        `import json, FreeCAD, Part
s = Part.read(${JSON.stringify(stepPath)})
bb = s.BoundBox
cx = (bb.XMin + bb.XMax) * 0.5
cy = (bb.YMin + bb.YMax) * 0.5
tool = Part.makeCylinder(3.0, bb.ZLength + 4.0, FreeCAD.Vector(cx, cy, bb.ZMin - 2.0), FreeCAD.Vector(0, 0, 1))
edited = s.cut(tool)
solids = list(edited.Solids)
edited.exportStep(${JSON.stringify(editedStepPath)})
print("AUDIT_JSON:" + json.dumps({
  "origVolumeMm3": float(s.Volume),
  "editedVolumeMm3": float(edited.Volume),
  "editedAreaMm2": float(edited.Area),
  "isValid": bool(edited.isValid()),
  "solidCount": len(solids),
  "allClosed": len(solids) > 0 and all(bool(x.isClosed()) for x in solids),
  "holeDiameterMm": 6.0,
  "outPath": ${JSON.stringify(editedStepPath)},
}))
`,
      );
      const editedText = fs.readFileSync(editedStepPath, "utf8");
      const reimp = await importStepViaReplicad(editedText);
      const reMetrics = reimp?.metrics ?? reimp?.solid;
      const volRelErr = reMetrics
        ? Math.abs(reMetrics.volumeMm3 - editRes.editedVolumeMm3) / editRes.editedVolumeMm3
        : null;
      const areaRelErr = reMetrics
        ? Math.abs(reMetrics.surfaceAreaMm2 - editRes.editedAreaMm2) / editRes.editedAreaMm2
        : null;
      const ok = Boolean(
        editRes.isValid &&
          editRes.solidCount >= 1 &&
          editRes.allClosed &&
          editRes.editedVolumeMm3 < editRes.origVolumeMm3 - 1e-3 &&
          reMetrics?.isWatertight === true &&
          volRelErr !== null && volRelErr < 1e-6 &&
          areaRelErr !== null && areaRelErr < 1e-6,
      );
      addGate(`step.freecad_edit_roundtrip:${label}`, ok ? "PASS" : "FAIL", {
        ...editRes,
        biubiuReimportVolumeMm3: reMetrics?.volumeMm3 ?? null,
        biubiuReimportAreaMm2: reMetrics?.surfaceAreaMm2 ?? null,
        biubiuReimportWatertight: reMetrics?.isWatertight ?? false,
        volRelErr: volRelErr !== null ? Number(volRelErr.toExponential(3)) : null,
        areaRelErr: areaRelErr !== null ? Number(areaRelErr.toExponential(3)) : null,
      });
    } catch (err) {
      addGate(`step.freecad_edit_roundtrip:${label}`, "FAIL", { error: String(err) });
    }
  }
}

// ---------------------------------------------------------------------------
// 3. STL gates (FreeCAD Mesh.Mesh native C++ binary + ASCII STL verification)
// ---------------------------------------------------------------------------
let stlFiles = flagValues("--stl", 1).map((p) => path.resolve(p));
const expectedFacetsFlag = flagValues("--expected-facets", 1)[0];
const expectedVolumeFlag = flagValues("--expected-volume", 1)[0];
if (!stlFiles.length) {
  const tempCad = path.join(REPO_ROOT, ".temp/cad");
  if (fs.existsSync(tempCad)) {
    const dirs = fs
      .readdirSync(tempCad)
      .filter((d) => d.startsWith("assembly-1000-"))
      .map((d) => path.join(tempCad, d))
      .filter((d) => fs.existsSync(path.join(d, "assembly.stl")))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    if (dirs[0]) {
      stlFiles.push(path.join(dirs[0], "assembly.stl"));
      const ascii = path.join(dirs[0], "assembly-ascii.stl");
      if (fs.existsSync(ascii)) stlFiles.push(ascii);
    }
  }
}

for (const stlPath of stlFiles) {
  const label = path.basename(stlPath);
  const isAssembly1000 = path.basename(path.dirname(stlPath)).startsWith("assembly-1000-");
  const expectedFacets = expectedFacetsFlag
    ? Number(expectedFacetsFlag)
    : isAssembly1000
      ? 38000
      : null;
  const expectedVolume = expectedVolumeFlag
    ? Number(expectedVolumeFlag)
    : isAssembly1000
      ? 32592.201188381267
      : null;

  if (!binaries.freecad) {
    addGate(`stl.freecad:${label}`, "BLOCKED_NO_COMMERCIAL_BINARY", {
      reason: "FreeCAD CLI binary not installed on host",
    });
    continue;
  }
  try {
    const meshRes = runFreeCadPython(
      binaries.freecad,
      `import json, Mesh
p = ${JSON.stringify(stlPath)}
m = Mesh.Mesh(p)
comps = m.getSeparateComponents()
f64_world = 0.0
for f in m.Facets:
    (ax,ay,az),(bx,by,bz),(cx,cy,cz) = f.Points
    f64_world += (ax*(by*cz-bz*cy)+ay*(bz*cx-bx*cz)+az*(bx*cy-by*cx))/6.0
f64_comp = 0.0
for comp in comps:
    rx, ry, rz = comp.Facets[0].Points[0]
    for f in comp.Facets:
        (ax,ay,az),(bx,by,bz),(cx,cy,cz) = f.Points
        ax-=rx; ay-=ry; az-=rz; bx-=rx; by-=ry; bz-=rz; cx-=rx; cy-=ry; cz-=rz
        f64_comp += (ax*(by*cz-bz*cy)+ay*(bz*cx-bx*cz)+az*(bx*cy-by*cx))/6.0
ascii_f64 = None
with open(p, "rb") as fp:
    head = fp.read(64)
if head.startswith(b"solid ") and b"facet normal" in open(p, "rb").read(2048):
    vals = []
    tot = 0.0
    for line in open(p, "r", encoding="utf-8", errors="strict"):
        s = line.strip()
        if s.startswith("vertex "):
            vals.extend(float(x) for x in s.split()[1:4])
            if len(vals) == 9:
                ax,ay,az,bx,by,bz,cx,cy,cz = vals
                tot += (ax*(by*cz-bz*cy)+ay*(bz*cx-bx*cz)+az*(bx*cy-by*cx))/6.0
                vals.clear()
    ascii_f64 = tot
print("AUDIT_JSON:" + json.dumps({
  "countFacets": int(m.CountFacets),
  "countPoints": int(m.CountPoints),
  "componentCount": len(comps),
  "isSolid": bool(m.isSolid()),
  "hasNonManifolds": bool(m.hasNonManifolds()),
  "freecadRawVolumeF32Mm3": float(m.Volume),
  "freecadFacetVolumeF64Mm3": float(f64_comp),
  "freecadWorldVolumeF64Mm3": float(f64_world),
  "asciiTextVolumeF64Mm3": ascii_f64,
  "areaMm2": float(m.Area),
}))
`,
    );
    const preciseVol = meshRes.asciiTextVolumeF64Mm3 !== null
      ? meshRes.asciiTextVolumeF64Mm3
      : meshRes.freecadFacetVolumeF64Mm3;
    const volErr = expectedVolume !== null ? Math.abs(preciseVol - expectedVolume) : null;
    const ok = Boolean(
      meshRes.countFacets > 0 &&
        (expectedFacets === null || meshRes.countFacets === expectedFacets) &&
        meshRes.isSolid &&
        !meshRes.hasNonManifolds &&
        (volErr === null || volErr < 0.001),
    );
    addGate(`stl.freecad:${label}`, ok ? "PASS" : "FAIL", {
      ...meshRes,
      ...(expectedFacets !== null ? { expectedFacets } : {}),
      ...(expectedVolume !== null ? { expectedVolumeMm3: expectedVolume, absVolErrMm3: Number(volErr.toExponential(3)) } : {}),
    });
  } catch (err) {
    addGate(`stl.freecad:${label}`, "FAIL", { error: String(err) });
  }
}

// ---------------------------------------------------------------------------
// 4. DXF gates (FreeCAD C++ importDXF.insert verification)
// ---------------------------------------------------------------------------
let dxfFiles = flagValues("--dxf", 1).map((p) => path.resolve(p));
if (!dxfFiles.length) {
  const dxfDir = path.join(REPO_ROOT, "fixtures/dxf");
  if (fs.existsSync(dxfDir)) {
    dxfFiles = fs
      .readdirSync(dxfDir)
      .filter((f) => /\.dxf$/i.test(f))
      .map((f) => path.join(dxfDir, f));
  }
}

for (const dxfPath of dxfFiles) {
  const label = path.basename(dxfPath);
  if (!binaries.freecad) {
    addGate(`dxf.freecad:${label}`, "BLOCKED_NO_COMMERCIAL_BINARY", {
      reason: "FreeCAD CLI binary not installed on host",
    });
    continue;
  }
  try {
    const dxfRes = runFreeCadPython(
      binaries.freecad,
      `import json, re, FreeCAD, importDXF
p = ${JSON.stringify(dxfPath)}
insunits = None
with open(p, "r", encoding="utf-8", errors="ignore") as f:
    txt = f.read()
m = re.search(r"\\$INSUNITS\\s*\\n\\s*70\\s*\\n\\s*(\\d+)", txt)
if m:
    insunits = int(m.group(1))
doc = FreeCAD.newDocument("DxfAudit")
importDXF.insert(p, doc.Name)
objs = list(doc.Objects)
geom = [o for o in objs if hasattr(o, "Shape") and not o.TypeId.startswith("App::")]
layers = [o.Label for o in objs if o.TypeId in ("App::FeaturePython",) and "Layer" in getattr(o, "Name", "")]
FreeCAD.closeDocument(doc.Name)
print("AUDIT_JSON:" + json.dumps({
  "totalObjects": len(objs),
  "geometryObjects": len(geom),
  "insunits": insunits,
  "layers": layers,
}))
`,
    );
    const ok = Boolean(dxfRes.totalObjects > 0 && dxfRes.geometryObjects > 0);
    addGate(`dxf.freecad:${label}`, ok ? "PASS" : "FAIL", dxfRes);
  } catch (err) {
    addGate(`dxf.freecad:${label}`, "FAIL", { error: String(err) });
  }
}

const jsonOut = flagValues("--json", 1)[0];
if (jsonOut) {
  fs.mkdirSync(path.dirname(path.resolve(jsonOut)), { recursive: true });
  fs.writeFileSync(path.resolve(jsonOut), JSON.stringify(report, null, 2) + "\n", "utf8");
}

const failed = report.gates.filter((g) => g.status === "FAIL");
const blocked = report.gates.filter((g) => g.status === "BLOCKED_NO_COMMERCIAL_BINARY");
const passed = report.gates.filter((g) => g.status === "PASS");
console.log(
  `[cad-commercial-audit] Summary: PASS=${passed.length} FAIL=${failed.length} BLOCKED_NO_COMMERCIAL_BINARY=${blocked.length}`,
);
process.exit(failed.length === 0 ? 0 : 1);
