# `biubiu-cad-plugin` (`heybiubiu.cad`)

> **Repository**: `https://github.com/heybiubiu-dev/biubiu-cad-plugin`
> **Main License**: **`MIT`** (Tier-1 core & `heybiubiu-cad-0.1.0.biupkg`: 100% MIT-Permissive; optional isolated Tier-2 `@heybiubiu/cad-brep-occt`: `LGPL-2.1-only WITH OCCT-exception-1.0` — see [`packages/cad-brep-occt/LICENSE.OCCT.md`](packages/cad-brep-occt/LICENSE.OCCT.md))
> **Plugin Format**: `manifestVersion: "1.0"`, `kind: "worker-plugin"`, `id: "heybiubiu.cad"`, 4-runtime isomorphic (**Desktop / Web / Headless CLI / MCP**)

## Dual-Tier WASM Architecture

1. **Tier-1 Pure MIT Core (`crates/*` + `packages/cad-dsl` + `packages/plugin-cad`)** — bundled in `heybiubiu-cad-0.1.0.biupkg`:
   - `cad-io`: `mitcad-dwg` (R13–R2018 read, R2000–R2018 write), `mitcad-dxf`, clean-room SHX vector glyph engine (`assets/fonts-shx/`), clean-room `TCH_*` group-code decoder, structured `CadImportDiagnostic[]`, and pure-Rust ISO 10303-21 STEP AST parser.
   - `cad-geom2d`: R-Tree OSNAP queries, arc-preserving (`bulge`) polyline offsets, robust 2D polygon booleans, self-intersection repair.
   - `cad-solver`: Nonlinear 2D sketch constraint solver (`mitcad-solver`, sparse LDL^T) with DOF diagnostics and conflicting constraint IDs.
   - `cad-solid3d`: Parametric watertight 3D CSG booleans (`Union`/`Subtract`/`Intersect`), Extrude/Revolve, pure-Rust rational NURBS Loft/Sweep, exact volume/area/centroid/bbox metrics, binary/ASCII `.stl`, OPC-ZIP `.3mf` (`mitcad-3mf`), and `.obj` exporters.
   - `cad-hlr-drafting`: 3D-to-2D Hidden-Line Removal (HLR) projections (`front`/`top`/`right`/`iso`/`section`), ISO/GB/ASME associative dimensions & GD&T frames, R-Tree label anti-overlap, and millimeter `viewBox` self-contained SVG with CTB/CMYK/Spot `colorMappings` for `pdf-cmyk-x4.ts`.
   - `@heybiubiu/cad-dsl`: Zero-Node-dep Code-Mode parametric CAD AST, mm unit normalizer, DAG + Tier-2 promotion detector, and 3-layer deterministic verification gate.
2. **Tier-2 Optional Lazy Exact B-Rep (`packages/cad-brep-occt`)** — physically excluded from `heybiubiu-cad-0.1.0.biupkg`:
   - Headless OpenCASCADE (`replicad-opencascadejs@1.2.1` OCCT 8.0 + `occt-import-js@0.0.23` OCCT 7.6.1) for analytical rolling-ball `Fillet`, `Chamfer`, `Shell`, and ISO 10303-21 `STEP` (AP214/AP242) / `IGES` import.
   - When absent or SHA-256 mismatched, the plugin emits explicit localized diagnostics (`tier2.absent` / `tier2.checksum_mismatch`) and never fabricates fillets or fake STEP files.

## Real Measured Metrics (Verified `win32-x64`, Node `v24.15.0`)

| Metric | Measured Value |
|---|---|
| `cad_core_wasm.wasm` (raw / stripped, `wasm-opt -Oz`) | `3,843,690 B` raw → **`3,153,262 B`** (`3.01 MiB`), `0` host imports |
| `cad_core_wasm.wasm` Brotli (`q=6` harness / `build-wasm.mjs` max-q) | `1,134,853 B` / `989,397 B` |
| `cad_core_wasm.wasm` SHA-256 | `e1951f0a8cb9a187842a7182ed8bedac70226b58a84ffe30864eb1cf22c78c39` |
| Clean-room SHX fonts (`assets/fonts-shx/`, 3 files incl. `PROVENANCE.json`) | `34,559 B` raw / `7,375 B` Brotli |
| `heybiubiu-cad-0.1.0.biupkg` (46 files, MIT-only) | **`1,413,438 B`** (`1.35 MiB`, uncompressed `3,577,042 B`) |
| `heybiubiu-cad-0.1.0.biupkg` SHA-256 | `685d604d1b929c39a9195f681448844a23234f4a4bfc79bb0a7e9fd48159637b` |
| `NodeWorkerTransport` boot / cold-start (`pack-and-verify.mjs` / `bench-spi-harness.mjs`) | `820.5 ms` / `1,343.19 ms` (`+49.01 MiB` RSS, `+31.53 MiB` heap) |
| Real Chromium module Web Worker (`deferBinaryFiles` transferable WASM) | PASS (`solver res=3.12e-12 mm`, `solid V=8,000 mm³`) |
| 10,000-entity R-Tree OSNAP (JS `CadSnapRTree`, 200 queries) | `treeBuildMs=94.885 ms`, `p50=0.049 ms`, **`p95=0.087 ms`** (`<= 50 ms`) |
| 10,000-entity R-Tree OSNAP (Rust WASM `geom2d.osnap_query`) | `p50=0.026 ms`, **`p95=0.048 ms`** |
| Nonlinear 2D solver (`cad_solve_sketch`, horizontal+dist / `valueDeg` angle) | `fully_constrained`, `dof=0`, `maxResidual=6.77e-13` / `5.47e-19 mm`; **5/5 golden sketch fixtures PASS** (incl. `radius` / `diameter`) |
| Watertight 3D CSG subtract (`cad_build_solid`, 80×40×12 − Ø16) | `isWatertight=true`, `V=36,014.7 mm³`, `285` verts / `570` tris |
| CSG build throughput (10 runs) | `p50=1.87 ms`, `p95=706.03 ms` (first-run WASM JIT warmup) |
| 1,000-line DXF import throughput (WASM) | `130.21 ms` (**`7,680 entities/sec`**) |
| `cad_sheet` HLR 4-view `vector_island` | `101,607` chars SVG + `4` portable native fallbacks |
| 3D `ViewportCameraDto` frame (`validateViewportFrame`) | PASS (`79,116 B`) |
| `pdf-cmyk-x4.ts` true vector PDF/X-4 (`fogra39`, `TrimBox`, `BleedBox`) | PASS (`933,381 B`) |
| Uninstalled-plugin zero-crash fallback render (`renderDocumentToSvg`) | PASS (`101,711` chars SVG) |
| `authoringRoutes` prompt token estimate | `203` tokens (`< 350`) |
| `.lib.json` token audit (`title-blocks`, `gdt-symbols`) | `7` reusable components, `13` variables, **`0` raw hex** |
| Locales (`en`, `zh-CN`, `zh-TW`, `ja`, `fr`, `es`, `pt-BR`, `cs`, `id`) | `9/9` locales, `65` matching keys each |
| License audit (`scripts/license-audit.mjs` + `cargo-deny 0.22.3`) | `cargo=77 npm=3 shx=2 tier2=7 biupkg=1 bundles=2` — **PASS (`licenses ok`, 0 errors, 0 warnings)** |

## Commands

```bash
# Build Rust Tier-1 WASM kernel & run crate tests
cargo test --workspace
node scripts/build-wasm.mjs

# Build TypeScript packages & plugin worker bundle
pnpm --filter @heybiubiu/cad-dsl build
node packages/plugin-cad/scripts/build-worker.mjs
node --test packages/plugin-cad/tests/plugin-cad.test.mjs

# Pack .biupkg + run 4-runtime host E2E, PDF/X-4, fallback render, and benchmarks
node scripts/pack-and-verify.mjs
node scripts/bench-spi-harness.mjs
node scripts/license-audit.mjs
```

## Third-Party Notices

See [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) for upstream commit SHAs, crate/npm provenance, and SPDX attribution.
