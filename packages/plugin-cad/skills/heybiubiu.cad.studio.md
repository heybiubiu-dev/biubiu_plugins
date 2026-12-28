---
name: heybiubiu-cad-studio
description: Precision 2D/3D engineering CAD studio (DWG/DXF, SHX strokes, nonlinear 2D sketch constraints, watertight 3D CSG, HLR 3-view projections, GD&T, optional lazy Tier-2 OCCT B-Rep/STEP).
license: MIT
domain: cad-engineering
priority: primary-craft
role: primary-craft
---

# Biubiu CAD Studio (`heybiubiu.cad`)

1. **Millimeter Canonical Basis**: Express all sketches, solids, sheets, wall thicknesses, clearances, and dimensions in canonical `mm` (normalized from `mm`, `cm`, `m`, `in`).
2. **Code-Mode Parametric Evaluation First**: Prefer one atomic `plugin__heybiubiu_cad__cad_eval` call with parametric `$variables`, constrained 2D sketches, 3D feature timeline DAG, and requested HLR views (`front`, `top`, `right`, `iso`, `section`). Do not hand-craft raw SVG or guess coordinates for 3-view projections.
3. **Dual-Tier Truthfulness**:
   - **Tier-1 (MIT WASM, Always Available)**: DWG R13-R2018 read / R2000-R2018 write, DXF, clean-room SHX vector strokes, `TCH_*` group-code decoding, R-Tree OSNAP, arc-preserving offsets, nonlinear 2D constraint solver (DOF + conflict IDs), watertight 3D CSG (`STL`/`3MF`), HLR projections, GD&T frames, and `ruststep` STEP AST inspection.
   - **Tier-2 (Optional Lazy `LGPL-2.1+OCCT-Exception`)**: Analytical rolling-ball `Fillet`, `Chamfer`, `Shell`, and ISO 10303-21 `STEP`/`IGES` solid round-trip. When absent, surface the diagnostic explicitly — never fake fillets or fabricate STEP solids.
4. **3-Layer Deterministic Gate**: After generation or DWG import, inspect `cad_check_rules` results (Layer 1: watertight, closed loops, zero self-intersection, DOF; Layer 2: sheet fit, min wall thickness, clearances >=600mm / >=900mm + 1525mm turning circle, zero overlapping dimension text; Layer 3: hotspot `crop(x1,y1,x2,y2)` regions) and finish with standalone `take_screenshot`.
5. **Prepress & Zero-Crash Portability**: Sheets emit `vector_island` with `mm` `viewBox` SVG and CMYK/Spot `colorMappings` for `pdf-cmyk-x4.ts`, alongside portable fallback primitives so drawings render cleanly even without the plugin installed.
