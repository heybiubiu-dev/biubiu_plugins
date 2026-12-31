# `biubiu-cad-plugin` (`heybiubiu.cad`)

> **Repository**: `https://github.com/heybiubiu-dev/biubiu_plugins/tree/main/plugins/cad`
> **Main License**: **`MIT`** (Tier-1 core & `heybiubiu-cad-0.1.1.biupkg`: 100% MIT-Permissive; optional isolated Tier-2 `@heybiubiu/cad-brep-occt`: `LGPL-2.1-only WITH OCCT-exception-1.0` — see [`packages/cad-brep-occt/LICENSE.OCCT.md`](packages/cad-brep-occt/LICENSE.OCCT.md))
> **Plugin Format**: `manifestVersion: "1.0"`, `kind: "worker-plugin"`, `id: "heybiubiu.cad"`, 4-runtime isomorphic (**Desktop / Web / Headless CLI / MCP**)

## Dual-Tier WASM Architecture

1. **Tier-1 Pure MIT Core (`crates/*` + `packages/cad-dsl` + `packages/plugin-cad`)** — bundled in `heybiubiu-cad-0.1.1.biupkg`:
   - `cad-io`: `mitcad-dwg` (R13–R2018 read, R2000–R2018 write), `mitcad-dxf`, clean-room SHX vector glyph engine (`assets/fonts-shx/`), clean-room `TCH_*` group-code decoder, structured `CadImportDiagnostic[]`, and pure-Rust ISO 10303-21 STEP AST parser.
   - `cad-geom2d`: R-Tree OSNAP queries, arc-preserving (`bulge`) polyline offsets, robust 2D polygon booleans, self-intersection repair.
   - `cad-solver`: Nonlinear 2D sketch constraint solver (`mitcad-solver`, sparse LDL^T) with DOF diagnostics and conflicting constraint IDs.
   - `cad-solid3d`: Parametric watertight 3D CSG booleans (`Union`/`Subtract`/`Intersect`), Extrude/Revolve, pure-Rust rational NURBS Loft/Sweep, exact volume/area/centroid/bbox metrics, binary/ASCII `.stl`, OPC-ZIP `.3mf` (`mitcad-3mf`), and `.obj` exporters.
   - `cad-hlr-drafting`: 3D-to-2D Hidden-Line Removal (HLR) projections (`front`/`top`/`right`/`left`/`back`/`bottom`/`iso`/`section`) across `A4`–`A0` landscape/portrait sheets, ISO/GB/ASME associative dimensions & GD&T frames, R-Tree label anti-overlap, and millimeter `viewBox` self-contained SVG with CTB/CMYK/Spot `colorMappings` for `pdf-cmyk-x4.ts`.
   - `@heybiubiu/cad-dsl`: Zero-Node-dep Code-Mode parametric CAD AST, mm unit normalizer, DAG + Tier-2 promotion detector, and 3-layer deterministic verification gate.
2. **Tier-2 Optional Lazy Exact B-Rep (`packages/cad-brep-occt`)** — physically excluded from `heybiubiu-cad-0.1.1.biupkg`:
   - Headless OpenCASCADE (`replicad-opencascadejs@1.2.1` OCCT 8.0 + `occt-import-js@0.0.23` OCCT 7.6.1) for analytical rolling-ball `Fillet`, `Chamfer`, `Shell`, and ISO 10303-21 `STEP` (AP214/AP242) / `IGES` import.
   - When absent or SHA-256 mismatched, the plugin emits explicit localized diagnostics (`tier2.absent` / `tier2.checksum_mismatch`) and never fabricates fillets or fake STEP files.

## Real Measured Metrics (Verified `win32-x64`, Node `v24.15.0`)

| Metric | Measured Value |
|---|---|
| `cad_core_wasm.wasm` (raw / stripped, `wasm-opt -Oz`) | `3,941,085 B` raw → **`3,231,446 B`** (`3.08 MiB`), `0` host imports |
| `cad_core_wasm.wasm` Brotli (`q=6` harness / `q=11` max) | `1,160,793 B` / `1,012,084 B` |
| `cad_core_wasm.wasm` SHA-256 | `d099b0adb409399b7e3d0f681feb043fd9a245c05f20fa1a0fdff4976c3485e9` |
| Clean-room SHX fonts (`assets/fonts-shx/`, 3 files incl. `PROVENANCE.json`) | `34,559 B` raw / `7,375 B` Brotli |
| `heybiubiu-cad-0.1.1.biupkg` (63 payload files + 1 integrity manifest = 64 ZIP entries, MIT-only) | **`1,787,819 B`** (`1.70 MiB`, uncompressed `4,774,116 B`) |
| `heybiubiu-cad-0.1.1.biupkg` SHA-256 | `4b651d6c73d38f9cd94986412a11685f9bcae0568bf18302c09cd520d1d13551` |
| `NodeWorkerTransport` boot / cold-start (`pack-and-verify.mjs` / `bench-spi-harness.mjs`) | `880.7 ms` / `1,018.56 ms` (`+62.93 MiB` RSS, `+17.04 MiB` heap delta) |
| Real Chromium module Web Worker (`deferBinaryFiles` transferable WASM) | PASS (`solver res=3.12e-12 mm`, `solid V=8,000 mm³`) |
| 10,000-entity R-Tree OSNAP (JS `CadSnapRTree`, 200 queries) | `treeBuildMs=91.313 ms`, `p50=0.461 ms`, **`p95=0.712 ms`** (`<= 50 ms`) |
| 10,000-entity R-Tree OSNAP (Rust WASM `geom2d.osnap_query`, 200 queries) | `treeBuildMs=59.481 ms`, `p50=0.027 ms`, **`p95=0.045 ms`** |
| Nonlinear 2D solver (`cad_solve_sketch`, horizontal+dist / `valueDeg` angle) | `fully_constrained`, `dof=0`, `maxResidual=6.77e-13` / `5.47e-19 mm`; **5/5 golden sketch fixtures PASS** (incl. `radius` / `diameter`) |
| Watertight 3D CSG subtract (`cad_build_solid`, 80×40×12 − Ø16) | `isWatertight=true`, `V=36,014.7 mm³`, `329` verts / `658` tris |
| Solid build throughput (10 runs, single box) | `p50=1.28 ms`, `p95=642.39 ms` (10 sequential runs incl. initial cold run) |
| 1,000-line DXF import throughput (WASM) | `95.30 ms` (**`10,494 entities/sec`**) |
| `cad_sheet` HLR 4-view `vector_island` | `133,722` chars SVG + `4` portable native fallbacks |
| 3D `ViewportCameraDto` frame (`validateViewportFrame`) | PASS (`91,844 B`) |
| `pdf-cmyk-x4.ts` true vector PDF/X-4 (`fogra39`, `TrimBox`, `BleedBox`) | PASS (`972,182 B`) |
| Uninstalled-plugin zero-crash fallback render (`renderDocumentToSvg`) | PASS (`133,827` chars SVG) |
| `authoringRoutes` prompt token estimate | `203` tokens (`< 350`) |
| `.lib.json` token audit (`title-blocks`, `gdt-symbols`) | `7` reusable components, `13` variables, **`0` raw hex** |
| Locales (`en`, `zh-CN`, `zh-TW`, `ja`, `fr`, `es`, `pt-BR`, `cs`, `id`) | `9/9` locales, **`75` matching keys each** |
| Test suites (`cargo test --workspace` / `pnpm test`) | **`44/44` Rust pass** (`cad-geom2d` 4, `cad-hlr-drafting` 5, `cad-io` 11, `cad-solid3d` 14, `cad-solver` 7, `cad-wasm` 3) / **`418/418` TS pass** (`cad-dsl` 25, `cad-brep-occt` 10, `plugin-cad` 383) |
| License audit (`scripts/license-audit.mjs` + `cargo-deny 0.22.3`) | `cargo=77 npm=10 shx=2 tier2=7 biupkg=1 bundles=37` — **PASS (`licenses ok`, 0 errors, 0 warnings)** |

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
