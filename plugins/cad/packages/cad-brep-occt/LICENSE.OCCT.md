# Tier-2 OpenCASCADE B-Rep WASM Companion — License & Provenance (`LGPL-2.1-only WITH OCCT-exception-1.0`)

This package (`@heybiubiu/cad-brep-occt`) is **physically isolated** from the MIT-licensed root repository (`biubiu-cad-plugin`) and is **explicitly excluded** from the main MIT plugin archive (`heybiubiu-cad-0.1.1.biupkg`) via `.biupkgignore` (Decision D2 Option A).

## 1. Applicable License

- **Wrapper glue in `packages/cad-brep-occt/src/`**: Compatible with `LGPL-2.1-only WITH OCCT-exception-1.0` (distributed as a separate optional companion package).
- **Open CASCADE Technology (OCCT) WASM binaries**: **`LGPL-2.1-only WITH OCCT-exception-1.0`**.
  - Upstream OCCT license notice: `https://dev.opencascade.org/resources/licensing`
  - Unmodified upstream LGPL-2.1 text bundled with dependencies:
    - `node_modules/replicad-opencascadejs/LICENSE`
    - `node_modules/occt-import-js/dist/license.occt.txt`
    - `node_modules/occt-import-js/dist/license.occt-import-js.txt`

The OCCT Exception (version 1.0) grants additional permission to link and use OCCT object/WASM code as an independent library without propagating LGPL source disclosure requirements to unrelated MIT application code. Note that the two unmodified upstream npm wrapper packages (`replicad-opencascadejs@1.2.1` and `occt-import-js@0.0.23`) declare plain `LGPL-2.1-only` / `LGPL-2.1` in their `package.json` and bundle the standard LGPL-2.1 text without appending the OCCT-exception-1.0 addendum. Because `@heybiubiu/cad-brep-occt` is physically isolated from the MIT plugin archive, dynamically loaded at runtime, ships `build-occt-wasm.sh`, and supports user-replaceable `.wasm` paths, it satisfies the stricter `LGPL-2.1-only` relinking requirements as well.

## 2. Exact Upstream Version Provenance & SHA-256 Checksums

| Package | Version | npm SPDX | Effective License | Upstream / Build Provenance | WASM Artifact | Size (bytes) | SHA-256 |
|---|---|---|---|---|---|---|---|
| `replicad` | `1.2.2` | `MIT` | `MIT` | `https://replicad.xyz` (deps: `flatbush@4.10.0` `ISC`, `opentype.js@2.0.2` `MIT`) | JS/TS wrapper | — | — |
| `replicad-opencascadejs` | `1.2.1` | `LGPL-2.1-only` | `LGPL-2.1-only WITH OCCT-exception-1.0` | `gitHead: 5e4ad9bb5a35bb9ae0571e91c25fa1897ba0570c`; built with `ghcr.io/taucad/opencascade.js:3.1.0-single-threaded` (runtime emits `Open CASCADE 8.0` / `V8_0_1` in STEP header) | `dist/replicad_single.wasm` | `22942327` | `a9335919fa64bfeaee3e241d3139ad134022682429c6688e20d8ca12093d33d9` |
| `replicad-opencascadejs` (multi-thread optional ref) | `1.2.1` | `LGPL-2.1-only` | `LGPL-2.1-only WITH OCCT-exception-1.0` | `ghcr.io/taucad/opencascade.js:3.1.0-multi-threaded` (not loaded by default in non-COOP/COEP hosts) | `dist/replicad_multi.wasm` | `22475349` | `0ef8a780af86de92c4b74a39f27ae6ed9c5c47a7e7003d48331dc3fc196cb70e` |
| `occt-import-js` | `0.0.23` | `LGPL-2.1` | `LGPL-2.1-only WITH OCCT-exception-1.0` | `https://github.com/kovacsv/occt-import-js` (pinned upstream OCCT `7.6.1`) | `dist/occt-import-js.wasm` | `7604031` | `33391fc9d94ea5c869a6718488bf0a9a464222bac9bdc764dfe1690cef281952` |

### Capability Matrix & Explicit Boundaries

- **STEP (ISO 10303-21 AP214 & AP242) import & export**: Provided by `replicad-opencascadejs@1.2.1` (`STEPControl_Reader` / `STEPControl_Writer`).
- **Analytical rolling-ball `Fillet`, `Chamfer`, `Shell`**: Provided by `replicad-opencascadejs@1.2.1` (`BRepFilletAPI_MakeFillet`, `BRepFilletAPI_MakeChamfer`, `BRepOffsetAPI_MakeThickSolid`).
- **Analytical B-Rep edge curves & HLR projection**: Provided by `replicad-opencascadejs@1.2.1` (`TopExp_Explorer` + `BRepAdaptor_Curve` + `HLRBRep_Algo`).
- **IGES & BREP import**: Provided by `occt-import-js@0.0.23` (`ReadIgesFile` / `ReadBrepFile`).
- **IGES export**: **Not exposed** in stock `replicad-opencascadejs@1.2.1` (`IGESControl_Writer` is omitted from that build). Calling `exportIges()` emits a structured diagnostic (`BREP_IGES_EXPORT_REQUIRES_CUSTOM_WASM`) rather than fabricating an IGES file. Users needing IGES export can rebuild the companion `.wasm` using `build-occt-wasm.sh --enable-iges-writer`.

## 3. Rebuilding & Replacing the `.wasm` Binary (LGPL-2.1 Relinking Right)

To comply with LGPL-2.1 relinking rights, users may rebuild either WASM binary from upstream source using [`build-occt-wasm.sh`](./build-occt-wasm.sh) and supply the replacement path at runtime via:

1. **Programmatic config**: `new CadBrepEngine({ loader: createNodeBrepLoader({ brepWasmPath: "/path/to/custom.wasm", allowUnverifiedOverride: true }) })`
2. **Environment variables** (Desktop / CLI / MCP):
   - `BIUBIU_CAD_BREP_WASM_PATH=/path/to/custom_replicad_single.wasm`
   - `BIUBIU_CAD_OCCT_IMPORT_WASM_PATH=/path/to/custom_occt-import-js.wasm`
   - `BIUBIU_CAD_BREP_ALLOW_UNVERIFIED_OVERRIDE=1` (otherwise SHA-256 verification enforces the pinned checksum above)
3. **Content-addressed host cache**:
   - Desktop / CLI / MCP: `~/.biubiu/plugin-wasm/<sha256>/<filename>`
   - Web / Web Worker: Cache Storage bucket `biubiu-plugin-wasm-v1` under `https://biubiu.local/plugin-wasm/<sha256>/<filename>`

When a user-replaced binary is loaded, `@heybiubiu/cad-brep-occt` checks the WebAssembly binary magic header (`\0asm\x01\0\0\0`) and emits an informational diagnostic (`BREP_USER_OVERRIDE_ACTIVE`) containing the replacement SHA-256 digest.

## 4. Explicit Exclusion Declaration

This companion package contains **zero code or binaries** from:
- `GPL-2.0` / `GPL-3.0` projects (e.g., `LibreDWG`, `libdxfrw`, `SolveSpace`, `OpenSCAD`, `pymeshlab`, `gmsh`, `ccx`, `freecad-web` `qtloader.js`)
- `AGPL-3.0-only` projects (e.g., `maiyulao-cad >= v12.0.0`, `brepkit`, `Chili3D`)
- `LGPL-3.0-only` GUI toolkits (e.g., Qt6, PySide6, IfcOpenShell)
- Non-commercial / patent-encumbered projects (e.g., `CADFit`, `Hunyuan3D-2`)
- Unverified provenance packages (e.g., `step-parser@0.1.11`)
