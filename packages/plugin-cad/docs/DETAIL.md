# Biubiu CAD Studio (`heybiubiu.cad`)

4-runtime dual-tier WASM CAD worker plugin for Biubiu (**Desktop / Web / Headless CLI / MCP**).

## Dual-Tier Licensing & Isolation

- **Tier-1 Core (Bundled, 100% MIT-Permissive)**: `cad_core_wasm.wasm` (Rust `mitcad-dwg`, `mitcad-dxf`, `mitcad-geom2d`, `mitcad-drafting`, `mitcad-solver`, clean-room SHX & `TCH_*` group-code decoder, watertight 3D CSG, HLR projection, `ruststep` STEP AST), clean-room SHX font tables, and `@heybiubiu/cad-dsl`.
- **Tier-2 Exact B-Rep (Optional Lazy External Payload, `LGPL-2.1-only WITH OCCT-exception-1.0`)**: Analytical rolling-ball `Fillet`, `Chamfer`, `Shell`, and ISO 10303-21 `STEP`/`IGES` solid round-trip are physically isolated in `@heybiubiu/cad-brep-occt` outside `heybiubiu-cad-0.1.0.biupkg`. When absent, the plugin emits explicit localized diagnostics without faking geometry.

## Elements & Fidelity Islands

- `cad_sheet`: Precision millimeter engineering sheet emitting `vector_island` (`mm` `viewBox` SVG + CMYK/Spot `colorMappings` for `pdf-cmyk-x4.ts`) plus lossless native fallback primitives.
- `cad_sketch`: Nonlinear constrained 2D sketch with DOF diagnostics (`fully_constrained`, `under_constrained`, `over_constrained`) and arc-preserving offsets.
- `cad_solid_view`: Parametric watertight 3D CSG / optional B-Rep part with interactive 3D orbit viewport camera (`mode: "3d"`, `orbit`) and raster/vector fallback rendering.

## Exporters

- `.dwg` (R2000–R2018 2D), `.dxf`, `.stl` (binary), `.3mf` (OPC ZIP), `.step` (requires optional Tier-2 OCCT), `.csv` (BOM & layer schedule).
