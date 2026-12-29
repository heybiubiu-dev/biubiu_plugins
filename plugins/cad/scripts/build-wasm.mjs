#!/usr/bin/env node
/**
 * Build & strip `crates/cad-wasm` into `crates/cad-wasm/dist/cad_core_wasm.wasm`
 * using Binaryen `wasm-opt` with H07 hygiene checks (no debug/name/producers sections,
 * no local host paths or `.rs` source leaks).
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { brotliCompressSync, gzipSync } from "node:zlib";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = join(REPO_ROOT, "crates", "cad-wasm", "dist");
const TARGET_RELEASE_DIR = join(REPO_ROOT, "target", "wasm32-unknown-unknown", "release");

const FORBIDDEN_CUSTOM_SECTIONS = new Set([
  "name",
  "producers",
  "sourceMappingURL",
  "external_debug_info",
]);
const FORBIDDEN_ASCII_NEEDLES = [
  "biubiu_plugins",
  "biubiu_cad_plugin",
  "crates/cad-wasm",
  "crates\\cad-wasm",
  "E:/workspace",
  "E:\\workspace",
  "C:\\Users\\",
  "C:/Users/",
];

function readUleb128(buf, offset) {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.byteLength) {
    const byte = buf[pos++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result >>> 0, nextOffset: pos };
    shift += 7;
    if (shift > 35) throw new Error("[cad-wasm] Invalid ULEB128 in WASM section header");
  }
  throw new Error("[cad-wasm] Truncated ULEB128 in WASM");
}

export function inspectWasmBinaryForH07(rawBuf, label) {
  const buf = Buffer.from(rawBuf.buffer ?? rawBuf, rawBuf.byteOffset ?? 0, rawBuf.byteLength);
  const failures = [];
  if (buf.byteLength < 8 || buf[0] !== 0x00 || buf[1] !== 0x61 || buf[2] !== 0x73 || buf[3] !== 0x6d) {
    return [`H07 invalid WASM magic: ${label}`];
  }
  if (buf.readUInt32LE(4) !== 1) {
    return [`H07 unsupported WASM version: ${label}`];
  }
  let pos = 8;
  while (pos < buf.byteLength) {
    const sectionId = buf[pos++];
    const sizeInfo = readUleb128(buf, pos);
    pos = sizeInfo.nextOffset;
    const end = pos + sizeInfo.value;
    if (end > buf.byteLength) {
      failures.push(`H07 truncated WASM section (id=${sectionId}): ${label}`);
      break;
    }
    if (sectionId === 0) {
      const nameLenInfo = readUleb128(buf, pos);
      const nameStart = nameLenInfo.nextOffset;
      const nameEnd = nameStart + nameLenInfo.value;
      if (nameEnd > end) {
        failures.push(`H07 corrupted custom section name: ${label}`);
      } else {
        const name = buf.subarray(nameStart, nameEnd).toString("utf8");
        if (
          FORBIDDEN_CUSTOM_SECTIONS.has(name) ||
          name.startsWith(".debug") ||
          name.startsWith("reloc.")
        ) {
          failures.push(`H07 forbidden WASM custom section "${name}": ${label}`);
        }
      }
    }
    pos = end;
  }

  const ascii = buf.toString("latin1");
  for (const needle of FORBIDDEN_ASCII_NEEDLES) {
    if (ascii.includes(needle)) {
      failures.push(`H07 forbidden path leak "${needle}": ${label}`);
    }
  }
  if (/[A-Za-z0-9_/-]{2,}\.rs\b/.test(ascii)) {
    failures.push(`H07 forbidden .rs source path string in WASM: ${label}`);
  }
  if (/rustc\/[0-9a-f]{20,}/i.test(ascii)) {
    failures.push(`H07 forbidden rustc commit path string in WASM: ${label}`);
  }
  return failures;
}

function readRustcCommitHash() {
  const res = spawnSync("rustc", ["-vV"], { encoding: "utf8" });
  if (res.status !== 0) return null;
  const m = /^commit-hash:\s*([0-9a-f]{20,})/im.exec(res.stdout);
  return m ? m[1] : null;
}

function scrubWasmDataSectionPaths(rawBuf) {
  const buf = Buffer.from(rawBuf);
  if (buf.byteLength < 8 || buf[0] !== 0x00 || buf[1] !== 0x61 || buf[2] !== 0x73 || buf[3] !== 0x6d) {
    return { buf, scrubbedCount: 0 };
  }
  const PATTERNS = [
    /\/rustc\/[0-9a-f]{20,}\/[A-Za-z0-9_./\\-]+\.rs/gi,
    /\/rust\/deps\/[A-Za-z0-9_./\\-]+\.rs/gi,
    /(?:\/[A-Za-z0-9_.-]+)?[\\/]\.cargo[\\/]registry[\\/]src[\\/][A-Za-z0-9_./\\-]+\.rs/gi,
    /(?:index\.crates\.io-[0-9a-f]+|registry[\\/]src|cargo[\\/]registry|crates\.io-[0-9a-f]+)[A-Za-z0-9_./\\-]*\.rs/gi,
    /[A-Za-z0-9_./\\-]{2,}\.rs\b/g,
  ];
  let scrubbedCount = 0;
  let pos = 8;
  while (pos < buf.byteLength) {
    const sectionId = buf[pos++];
    const sizeInfo = readUleb128(buf, pos);
    pos = sizeInfo.nextOffset;
    const end = pos + sizeInfo.value;
    if (end > buf.byteLength) break;
    if (sectionId === 11) {
      let text = buf.subarray(pos, end).toString("latin1");
      let changed = false;
      for (const re of PATTERNS) {
        text = text.replace(re, (match) => {
          changed = true;
          scrubbedCount += 1;
          return "-".repeat(match.length);
        });
      }
      if (changed) {
        buf.write(text, pos, end - pos, "latin1");
      }
    }
    pos = end;
  }
  return { buf, scrubbedCount };
}

export function findWasmOpt(env = process.env) {
  const fromPath = spawnSync(process.platform === "win32" ? "where" : "which", ["wasm-opt"], {
    encoding: "utf8",
    env,
  });
  if (fromPath.status === 0) {
    const first = fromPath.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (first && existsSync(first)) return first;
  }
  const envBin = env.WASM_OPT_PATH?.trim();
  if (envBin && existsSync(envBin)) return envBin;
  const localRoot = env.LOCALAPPDATA
    ? join(env.LOCALAPPDATA, "biubiu-tools", "binaryen")
    : join(homedir(), ".local", "biubiu-tools", "binaryen");
  if (existsSync(localRoot)) {
    const exeName = process.platform === "win32" ? "wasm-opt.exe" : "wasm-opt";
    const walk = (dir) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, ent.name);
        if (ent.isDirectory()) {
          const hit = walk(full);
          if (hit) return hit;
        } else if (ent.isFile() && ent.name.toLowerCase() === exeName) {
          return full;
        }
      }
      return null;
    };
    const found = walk(localRoot);
    if (found) return found;
  }
  return null;
}

export function buildCadWasm() {
  const wasmOpt = findWasmOpt();
  if (!wasmOpt) {
    throw new Error(
      "[cad-wasm] Missing Binaryen wasm-opt binary (install into %LOCALAPPDATA%\\biubiu-tools\\binaryen or set WASM_OPT_PATH).",
    );
  }
  const verRes = spawnSync(wasmOpt, ["--version"], { encoding: "utf8" });
  if (verRes.status !== 0) {
    throw new Error(`[cad-wasm] wasm-opt failed to run: ${verRes.stderr || verRes.stdout}`);
  }
  console.log(`[cad-wasm] using ${wasmOpt} (${(verRes.stdout || verRes.stderr).trim()})`);

  const cargoHome = process.env.CARGO_HOME || join(homedir(), ".cargo");
  const rustupHome = process.env.RUSTUP_HOME || join(homedir(), ".rustup");
  const userHome = homedir();
  const rustcCommit = readRustcCommitHash();
  const remapFlags = [
    "--remap-path-scope=all",
    `--remap-path-prefix=${REPO_ROOT}=/b`,
    `--remap-path-prefix=${cargoHome}=/c`,
    `--remap-path-prefix=${rustupHome}=/r`,
    `--remap-path-prefix=${userHome}=/u`,
    ...(rustcCommit ? [`--remap-path-prefix=/rustc/${rustcCommit}=/s`] : []),
  ];
  const existingRustFlags = process.env.RUSTFLAGS ? `${process.env.RUSTFLAGS} ` : "";
  const cargoEnv = {
    ...process.env,
    RUSTFLAGS: `${existingRustFlags}${remapFlags.join(" ")}`,
  };

  const cargoRes = spawnSync(
    "cargo",
    ["build", "--release", "--target", "wasm32-unknown-unknown", "-p", "cad-wasm"],
    {
      cwd: REPO_ROOT,
      env: cargoEnv,
      stdio: "inherit",
    },
  );
  if (cargoRes.status !== 0) {
    throw new Error(`[cad-wasm] cargo build failed (exit=${cargoRes.status})`);
  }

  mkdirSync(DIST_DIR, { recursive: true });
  const rawPath = join(TARGET_RELEASE_DIR, "cad_core_wasm.wasm");
  const outPath = join(DIST_DIR, "cad_core_wasm.wasm");
  if (!existsSync(rawPath)) {
    throw new Error(`[cad-wasm] Missing cargo output: ${rawPath}`);
  }
  const rawBytes = statSync(rawPath).size;
  const optRes = spawnSync(
    wasmOpt,
    [
      "-Oz",
      "--enable-bulk-memory-opt",
      "--enable-nontrapping-float-to-int",
      "--enable-sign-ext",
      "--enable-mutable-globals",
      "--enable-reference-types",
      "--strip-debug",
      "--strip-producers",
      "--strip-dwarf",
      "-o",
      outPath,
      rawPath,
    ],
    { encoding: "utf8" },
  );
  if (optRes.status !== 0) {
    throw new Error(`[cad-wasm] wasm-opt failed: ${optRes.stderr || optRes.stdout}`);
  }
  const { buf: outBuf, scrubbedCount } = scrubWasmDataSectionPaths(readFileSync(outPath));
  if (scrubbedCount > 0) {
    writeFileSync(outPath, outBuf);
  }
  const compiledModule = new WebAssembly.Module(outBuf);
  const wasmImports = WebAssembly.Module.imports(compiledModule);
  if (wasmImports.length > 0) {
    throw new Error(
      `[cad-wasm] Standalone C-ABI invariant violated: expected 0 imports, got ${wasmImports.length} (${wasmImports.map((i) => `${i.module}.${i.name}`).slice(0, 8).join(", ")})`,
    );
  }
  const failures = inspectWasmBinaryForH07(outBuf, "crates/cad-wasm/dist/cad_core_wasm.wasm");
  if (failures.length > 0) {
    throw new Error(`[cad-wasm] H07 strip audit failed:\n  - ${failures.join("\n  - ")}`);
  }
  const sha256 = createHash("sha256").update(outBuf).digest("hex");
  const gzipBytes = gzipSync(outBuf, { level: 9 }).byteLength;
  const brotliBytes = brotliCompressSync(outBuf).byteLength;
  const meta = {
    artifact: "crates/cad-wasm/dist/cad_core_wasm.wasm",
    abiVersion: 1,
    rawBytes,
    strippedBytes: outBuf.byteLength,
    gzipBytes,
    brotliBytes,
    sha256,
    scrubbedCount,
  };
  writeFileSync(join(DIST_DIR, "cad_core_wasm.meta.json"), JSON.stringify(meta, null, 2) + "\n", "utf8");
  console.log(
    `[cad-wasm] ok cad_core_wasm.wasm: raw=${(rawBytes / 1024).toFixed(1)} KiB -> stripped=${(outBuf.byteLength / 1024).toFixed(1)} KiB (gzip=${(gzipBytes / 1024).toFixed(1)} KiB, br=${(brotliBytes / 1024).toFixed(1)} KiB, sha256=${sha256.slice(0, 16)}..., scrubbed=${scrubbedCount})`,
  );
  return meta;
}

const isMainModule = Boolean(
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href,
);
if (isMainModule) {
  buildCadWasm();
}
