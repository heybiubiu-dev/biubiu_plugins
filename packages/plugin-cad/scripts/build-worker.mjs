import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(PLUGIN_ROOT, "../..");
const LOCALES = ["en", "zh-CN", "zh-TW", "ja", "fr", "es", "pt-BR", "cs", "id"];
const ALLOWED_EXTERNALS = new Set([
  "@biubiu/plugin-sdk",
  "@biubiu/i18n",
  "@biubiu/schema",
  "@biubiu/ai-core",
  "@biubiu/icons",
]);

function generateLocalesModule() {
  const localesDir = path.join(PLUGIN_ROOT, "locales");
  const data = {};
  let baselineKeys = null;
  for (const loc of LOCALES) {
    const file = path.join(localesDir, `${loc}.json`);
    if (!existsSync(file)) {
      throw new Error(`Missing locale file: ${file}`);
    }
    const raw = readFileSync(file, "utf8");
    if (raw.charCodeAt(0) === 0xfeff) {
      throw new Error(`BOM detected in locale file: ${file}`);
    }
    if (raw.includes("\uFFFD")) {
      throw new Error(`U+FFFD detected in locale file: ${file}`);
    }
    const parsed = JSON.parse(raw);
    const keys = Object.keys(parsed).sort();
    if (!baselineKeys) {
      baselineKeys = keys;
    } else {
      const missing = baselineKeys.filter((k) => !(k in parsed));
      const extra = keys.filter((k) => !baselineKeys.includes(k));
      if (missing.length > 0 || extra.length > 0) {
        throw new Error(`Locale key mismatch in ${loc}.json: missing=[${missing.join(", ")}] extra=[${extra.join(", ")}]`);
      }
    }
    data[loc] = parsed;
  }

  const out = `// Auto-generated from locales/*.json by scripts/build-worker.mjs. Do not edit manually.
import type { CadLocale } from "./types.js";

export const LOCALES_DATA: Readonly<Record<CadLocale, Readonly<Record<string, string>>>> = ${JSON.stringify(data, null, 2)};
`;
  writeFileSync(path.join(PLUGIN_ROOT, "src/locales-data.ts"), out, "utf8");
  console.log(`[build-worker] Verified 9 locales (${baselineKeys.length} keys each) -> src/locales-data.ts`);
}

function runTsc() {
  const tscBin = path.join(REPO_ROOT, "node_modules/typescript/bin/tsc");
  if (!existsSync(tscBin)) {
    throw new Error(`TypeScript compiler not found at ${tscBin}. Run pnpm install at repo root first.`);
  }
  const distDir = path.join(PLUGIN_ROOT, "dist");
  if (existsSync(distDir)) {
    rmSync(distDir, { recursive: true, force: true });
  }
  execFileSync(process.execPath, [tscBin, "-p", path.join(PLUGIN_ROOT, "tsconfig.json")], {
    stdio: "inherit",
    cwd: PLUGIN_ROOT,
  });
}

function bundleCadDsl() {
  const dslDist = path.join(REPO_ROOT, "packages/cad-dsl/dist");
  const targetDir = path.join(PLUGIN_ROOT, "dist/cad-dsl");
  if (!existsSync(path.join(dslDist, "index.js"))) {
    throw new Error(`@heybiubiu/cad-dsl build output missing at ${dslDist}/index.js. Build packages/cad-dsl first.`);
  }
  mkdirSync(targetDir, { recursive: true });
  for (const entry of readdirSync(dslDist)) {
    if (!entry.endsWith(".js") || entry.endsWith(".test.js")) continue;
    cpSync(path.join(dslDist, entry), path.join(targetDir, entry));
  }
  // Rewrite bare "@heybiubiu/cad-dsl" imports in emitted plugin JS to relative "./cad-dsl/index.js"
  const distDir = path.join(PLUGIN_ROOT, "dist");
  for (const entry of readdirSync(distDir)) {
    if (!entry.endsWith(".js")) continue;
    const abs = path.join(distDir, entry);
    const src = readFileSync(abs, "utf8");
    const rewritten = src
      .replaceAll('from "@heybiubiu/cad-dsl"', 'from "./cad-dsl/index.js"')
      .replaceAll("from '@heybiubiu/cad-dsl'", 'from "./cad-dsl/index.js"');
    if (rewritten !== src) {
      writeFileSync(abs, rewritten, "utf8");
    }
  }
  console.log(`[build-worker] Bundled @heybiubiu/cad-dsl JS modules -> dist/cad-dsl/`);
}

function copyRuntimeAssets() {
  const wasmSrc = path.join(REPO_ROOT, "crates/cad-wasm/dist/cad_core_wasm.wasm");
  const wasmDst = path.join(PLUGIN_ROOT, "dist/cad_core_wasm.wasm");
  if (existsSync(wasmSrc)) {
    cpSync(wasmSrc, wasmDst);
    console.log(`[build-worker] Copied cad_core_wasm.wasm (${statSync(wasmDst).size} bytes) -> dist/cad_core_wasm.wasm`);
  } else {
    console.warn(`[build-worker] WARNING: ${wasmSrc} not found yet (Rust WASM build pending).`);
  }

  const shxSrc = path.join(REPO_ROOT, "assets/fonts-shx");
  const shxDst = path.join(PLUGIN_ROOT, "assets/fonts-shx");
  if (existsSync(shxSrc)) {
    if (existsSync(shxDst)) rmSync(shxDst, { recursive: true, force: true });
    mkdirSync(shxDst, { recursive: true });
    cpSync(shxSrc, shxDst, { recursive: true });
    console.log(`[build-worker] Copied clean-room SHX fonts -> assets/fonts-shx/`);
  } else {
    console.warn(`[build-worker] WARNING: ${shxSrc} not found yet.`);
  }
}

function auditDistImports() {
  const distDir = path.join(PLUGIN_ROOT, "dist");
  const importRe = /(?:import|export)\s+(?:[^"'()]*?\s+from\s+)?["']([^"']+)["']/g;
  const dynImportRe = /import\s*\(\s*["']([^"']+)["']\s*\)/g;
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!ent.name.endsWith(".js")) continue;
      const src = readFileSync(abs, "utf8");
      if (src.includes("\r\n")) {
        writeFileSync(abs, src.replaceAll("\r\n", "\n"), "utf8");
      }
      const checkSpec = (spec) => {
        if (spec.startsWith("node:")) {
          throw new Error(`Forbidden node:* import "${spec}" in ${abs}`);
        }
        if (spec.startsWith("./") || spec.startsWith("../")) {
          if (spec.endsWith(".wasm")) return;
          const resolved = path.resolve(path.dirname(abs), spec);
          if (!existsSync(resolved)) {
            throw new Error(`Unresolved relative import "${spec}" in ${abs} -> ${resolved}`);
          }
          return;
        }
        if (!ALLOWED_EXTERNALS.has(spec)) {
          throw new Error(`Forbidden external npm import "${spec}" in ${abs}`);
        }
      };
      for (const m of src.matchAll(importRe)) checkSpec(m[1]);
      for (const m of src.matchAll(dynImportRe)) checkSpec(m[1]);
    }
  };
  walk(distDir);
  console.log(`[build-worker] Audited dist/**/*.js: ZERO node:* imports, ZERO unauthorized externals.`);
}

generateLocalesModule();
runTsc();
bundleCadDsl();
copyRuntimeAssets();
auditDistImports();
