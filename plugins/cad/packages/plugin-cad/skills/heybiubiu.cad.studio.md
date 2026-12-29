---
name: heybiubiu-cad-studio
description: Precision 2D/3D engineering CAD studio (DWG/DXF, SHX strokes, nonlinear 2D sketch constraints, watertight 3D CSG, HLR 3-view projections, GD&T, optional lazy Tier-2 OCCT B-Rep/STEP).
license: MIT
domain: cad-engineering
priority: primary-craft
role: primary-craft
---

# Biubiu CAD Studio (`heybiubiu.cad`)

1. **Tool Routing**:
   - **`plugin__heybiubiu_cad__cad_eval`** (primary): Parametric DSL `sourceCode` OR JSON `ast` (mutually exclusive — never pass both). Solves 2D constraints, builds watertight 3D CSG solids, projects HLR drawing sheets (`vector_island` SVG in mm), runs 3-layer verification, and commits a `plugin_node` directly onto the canvas. For surgical Turn-2 edits, pass the existing `nodeId` to update the node in place.
   - **`plugin__heybiubiu_cad__cad_solve_sketch`** (read-only solver check): Use when you want raw solver JSON (`status`, `dof`, `maxResidual`, `points`, `circles`, `conflictingConstraintIds`). When a drawing node must also be saved on canvas, call `cad_eval` as well.
   - **`plugin__heybiubiu_cad__cad_build_solid`**: Standalone 3D CSG `cad_solid_view` node (`features[]`, optional `variables`, optional `nodeId`).
   - **`plugin__heybiubiu_cad__cad_project_views`**, **`cad_import_drawing`** (`dxf`/`dwg`/`step`), **`cad_inspect_brep`**, **`cad_check_rules`**: Projection, import/readback, Tier-2 status check, and verification.
   - **`cad_import_drawing` is inspection, not insertion**. For large DXF/DWG use `page:{collection:"entities",offset:0,limit:64}`, then `nextOffset` with the same input. Other collections: layers, diagnostics, blocks; use blockIndex to see members. Omitted records are not empty geometry. Never reconstruct a source file from a page or diagnostic records.
   - **`cad_edit_part`**: Supply first sheet nodeId, featureId, field, expectedMm and valueMm to edit a literal box, cylinder or sphere dimension on all linked structured mm AST sheets. Do not recreate missing sheets or overwrite local changes. For large cad_eval edits use verificationDetail: "summary" to avoid echoing the verified AST.
   - **`cad_build_assembly`**: Choose at or a sibling mate. Example mate:{to:"base",face:"z+",gap:1} follows the opposite planar face of a box or vertical cylinder. Point mates use anchor and target in the two local frames. Quarter-turn rz only. CSG bounds overlap remains blocked.
   - **`cad_patch_dwg`**: Experimental DWG copy only. Supply original dataBase64 (at most 1 MiB) and move:{handle,dxMm,dyMm} for a visible model LINE. Retain the original for undo. Return the candidate as a separate file; never overwrite or certify arbitrary edits. Extents, associative dimensions, and thumbnails are not regenerated. Require independent review in the receiving CAD. Never fall back to flattening.
   - **`cad_patch_dxf`**: inspect original DXF text for editable model LINE handles; pass the same original text with `move:{handle:"A8",dxMm:10,dyMm:0}` using a returned handle. Save the returned text to a separate copy in its original encoding and independently audit before delivery. No DWG write-back, no implicit canvas change.
   - Section planes use model mm and nonzero normals: `sheet sh size=A3 views=[front,section] sectionPlanes=[auto,[0,0,25,0,0,1]]`. For large drawings keep the source AST; re-evaluate it with the same nodeId. Never hand-edit a packed source or the expanded line cache.
   - **Never** hand-craft raw SVG or guess coordinates for orthographic projections. Finish every creation turn with standalone `take_screenshot`.

2. **Verified CAD DSL Syntax Reference** (every directive parsed by `@heybiubiu/cad-dsl`):
   ```text
   unit mm                      # mm | cm | m | in (internally normalized to mm)
   standard ISO                 # ISO | GB | ASME
   title "Part Name"
   param $thick = 12 min=2 max=100 unit=mm

   layer VISIBLE lineType=continuous lineWeight=0.5 color="#0F172A"
   layer HIDDEN lineType=hidden lineWeight=0.25 color="#475569"
   layer CENTER lineType=center lineWeight=0.25 color="#0284C7"

   # 2D sketch (plane: XY | XZ | YZ, optional offset=<expr>)
   sketch base plane=XY {
     rect r1 (0,0) (80,50) r=6                  # optional corner radius r=
     line b (0,0) (100,0)
     circle c1 (50,30) r=12
     arc a1 (10,10) r=6 start=0 end=90
     polyline p1 (0,0) (10,0,0.414) (10,10) closed=true   # optional bulge
     constrain fixed b.start
     constrain horizontal b
     constrain distance b value=100
     constrain diameter c1 value=24             # or radius <id> value=<r>
     constrain coincident l1.end l2.start
     constrain perpendicular l1 l2
     constrain symmetric p1 p2 axisRef=axis_line
   }

   # 3D solid features (primitives use center=[x,y,z]; boolean ops: union | subtract | intersect)
   box blk width=80 depth=50 height=40 center=[0,0,0]
   cylinder hole radius=8 height=44 segments=64 center=[0,0,0]
   cone frustum rBottom=20 rTop=12 height=50 segments=64 center=[0,0,25]
   extrude body from=base depth=$thick
   revolve shaft from=half_profile angle=360 segments=64 axis=[0,0,1]
   loft trans profiles=[prof_bot,prof_top]
   sweep pipe from=cross_sec path=rail_sk
   pattern_linear hole_row target=hole count=4 spacing=20 dir=[1,0,0]
   pattern_circular bolt_pat target=bolt_hole count=4 angle=360 axis=[0,0,1]
   mirror side_b target=side_a plane=YZ
   boolean final op=subtract target=blk tools=[hole]
   fillet f1 target=blk radius=10 edges=vertical    # Tier-2 OCCT exact B-Rep
   chamfer c1 target=f1 distance=2 edges=top       # Tier-2 OCCT exact B-Rep
   shell sh target=c1 thickness=4 faces=top        # Tier-2 OCCT exact B-Rep (apply shell BEFORE top-edge chamfer!)

   # Drawing sheet (size: A4|A3|A2|A1|A0, orientation: landscape|portrait)
   # Note: partNumber and titleBlock JSON are mutually exclusive!
   sheet sh1 size=A3 orientation=landscape standard=ISO scale=1 views=[front,top,right,iso] viewSources=[auto,auto,final,final] titleBlock="{\"title\":\"Part Name\",\"partNumber\":\"P-001\",\"revision\":\"A\"}"

   # Annotations (sheet mm for 3D HLR sheets; sketch (x,y) coords for pure 2D-only sheets)
   # Only add plus=/minus= when tolerances are explicitly requested.
   dimension d_len linear anchors=[(40,80),(140,80)] textAt=(90,65) axis=x
   dimension d_dia diameter anchors=[(80,80),(104,80)] textAt=(115,65) fit=H7
   gdt g_flat flatness tolerance=0.05 at=(30,255) leaders=[(80,220)] target=A
   gdt g_perp perpendicularity tolerance=0.05 datums=[A] at=(110,255) leaders=[(120,180)]
   ```

3. **Critical Geometry & Parser Rules (Avoid Retries)**:
   - **1 Sheet = 1 Node Workflow (Finish in 2–3 Tool Calls)**: `cad_eval` already persists BOTH the 3D solid (used by STL/3MF/3D viewport) AND the HLR drawing sheet (used by DXF/DWG/BOM). Do **not** call `cad_build_solid` to add duplicate/scratch 3D nodes onto a canvas that already has a `cad_sheet` (STL exports merge all solid nodes!). When iterating or troubleshooting a `cad_sheet` on Turn 1, ALWAYS pass the existing `nodeId` so you update it in place instead of stacking duplicate sheets on the canvas. Do **not** hand-draw overlays, tables, or annotation cards with `execute` on top of `cad_sheet`. On Turn 1, complete creation in `2–3` `cad_eval` calls + `1` `take_screenshot` and **finish immediately**; do **not** call `execute`, `get_jsx`, `xpath_query`, or `lint_document` on Turn 1 to inspect or tweak a `cad_sheet` (`cad_eval` already returns `viewLayouts`, `solidMetrics`, `sketchSolves`, and `verification`). BOM CSV / DXF / DWG / STL / 3MF are exported automatically by the plugin's registered exporters from the committed `cad_sheet` node — do not spend turns drawing a BOM table via `execute` unless explicitly asked to draw a table on the canvas.
   - **2-Pass Exact Dimensioning Using `viewLayouts`**:
     - **Always** add complete, non-overlapping dimensions on EVERY 2D and 3D engineering sheet (outer dimensions, thicknesses, feature diameters, and hole locations). Never skip Pass 2 dimensioning. Place all dimensions and labels **outside** the part contour, clear of hidden lines, centerlines, and bolt holes — never route a leader through a hole.
     - **3D HLR sheets (with a 3D solid)**: Call `cad_eval` once with the geometry and requested `views` (`views=[front,top,right]` for 3-view, `[front,top,right,iso]` for 4-view, default `scale=1`, use `segments=64` on cylinders/revolve/holes for `<0.1%` volume fidelity), read the returned `viewLayouts` (`minX`, `maxX`, `minY`, `maxY`, `centerX`, `centerY`, `scale`) and `titleBlockBox`, then call `cad_eval` once more **with the same `nodeId`** to add non-overlapping `dimension` and `gdt` annotations in **sheet mm** clear of view labels (leave >= 12 mm below view labels) and clear of `titleBlockBox`. Run `take_screenshot` once to verify, then finish.
     - **Pure 2D-only sheets (sketch without 3D solid)**: `dimension` and `gdt` coordinates are in the **same 2D sketch `(x, y)` coordinate system** as the `sketch` entities (e.g., for a `100×60` sketch at `(0,0)..(100,60)`, place dimension anchors directly on `(0,0)`..`(100,60)` and `textAt` slightly outside it — the renderer auto-centers the sketch and its dimensions together on the sheet; never mix `(0,0)..(100,60)` sketch coords with `(160,162)` sheet-center coords!). Include explicit `constrain` rules where dimensions define the profile so the Rust solver verifies `DOF: 0` and `maxResidual <= 1e-6 mm`.
     - Never pass BOTH `fit=` and a `textOverride=` that already contains the fit class (e.g., pass `fit=H7` alone, or `textOverride="Ø50 H7"` without `fit=`). Use bore classes (`H7`) only on internal bores; use shaft classes (`h7` or `±0.1`) on external shafts and bosses.
   - **Strict DSL Attribute Rules (No Unknown Attributes)**:
     - `standard`: `ISO`, `GB` (or `GB/T`), `ASME`.
     - `circle`: `circle <id> (<cx>,<cy>) r=<r>` — do NOT pass `center=`.
     - `cylinder`: always Z-aligned and accepts only `radius=`, `height=`, `segments=`, `center=` (no `axis=`). To make a horizontal X/Y hole or boss, sketch a `circle` on `XZ`/`YZ` plane and `extrude`.
     - `pattern_circular`: `pattern_circular <id> target=<feat> count=<n> angle=<deg> [axis=[x,y,z]]`.
     - `dimension`: supports `anchors=`, `textAt=`, `axis=`, `value=`, `plus=`, `minus=`, `fit=`, `textOverride=` — do NOT pass `leaderPoints=`. For `radius` dimensions, pass TWO anchors `anchors=[(arcCenterX,arcCenterY),(arcRimX,arcRimY)]` (or explicit `value=`/`textOverride=`) so the printed `R` value equals the true radius. For `diameter` dimensions, ALWAYS pass TWO OPPOSITE points on the circle rim `anchors=[(cx-r,cy),(cx+r,cy)]` (NEVER center+rim — the printed `Ø` value equals the distance between the two anchors, so center+rim prints half the true diameter!).
     - `gdt`: `gdt <id> <flatness|perpendicularity|...> tolerance=<val> [datums=[A]] at=(x,y) leaders=[(tx,ty)] [target=A]`. Always attach `leaders=[(tx,ty)]` pointing to the controlled feature face/axis (and `target=A` on the primary datum feature) — never leave GD&T frames floating detached. Pass a single feature target point `leaders=[(tx,ty)]` (never pass a 2nd elbow point inside or adjacent to the GD&T frame box — the leader auto-attaches to the nearest exterior frame edge).
   - **Scale & Diameter Symbol Rules**: Keep `scale=1` whenever views fit on the sheet (e.g., A2/A3). On compact sheets when a part exceeds ~70 mm, use `scale=0.5`. For large architectural/structural 2D sheets in canonical mm (e.g., `12,600×8,400 mm`), use `scale=0.02` (`1:50`), `0.01` (`1:100`), or `0.005` (`1:200`) on `A2`/`A1` — pen weights and text auto-scale to paper mm, so keep default layer weights. On scaled diameters/features, pass explicit `value=<nominal>` or `textOverride="8x Ø12"` so printed numbers never drift to `.01`/`.02`. Use `fit=` only for real ISO 286 classes (`H7`, `H6`, `H7/g6`); use `textOverride=` for labels like `"4 WALL"` or `"C2"`. Use `Ø` (`U+00D8`) for diameter text.
   - **Unary Feature Consumption**: `mirror`, `pattern_linear`, and `pattern_circular` **consume** their `target` operand. To union both an original body and its mirrored copy, define two separate features instead of referencing the consumed ID in `boolean tools=[...]`.
   - **Exact Sketch Point/Entity IDs for Constraints**: `line L` exposes `L.start` / `L.end`; `circle C` exposes `C.center`; unrounded `rect R` exposes `R.l0..l3` and `R.p0..p3`; rounded `rect R ... r=...` exposes `R.l0..l3` and `R.a0..a3` (no `.p0`); `polyline P` exposes `P.p0..pN`.
   - **Quote hex colors (`color="#0F172A"`)**: Unquoted `#` starts a line comment in the CAD DSL parser.
   - **Boolean cutters must exceed stock faces**: Add ~2–4 mm clearance on through-holes/slots so cutters do not graze coplanar faces.
   - **3D extrusion profiles**: `extrude` accepts a non-rounded `rect`, `circle`, closed `polyline` (use bulge vertices for filleted 3D loops), or a closed loop of `line` segments. `rect ... r=<radius>` works directly for 2D sketches (`cad_sheet` / DXF), while rounded 3D extrusions should use a closed `polyline` with bulge arcs.
   - **Drafting fidelity & syntax traps**: Always keep `showHiddenLines=true` (never pass `showHiddenLines=false`) on 3D orthographic views so internal bores/slots render as dashed hidden lines. Use `segments=64` on cylinders/revolve/holes (never `>96`). On `dimension`, `minus=` is a positive downward magnitude (`plus=0.1 minus=0.1` renders `±0.1`; never pass `minus=-0.1`). Declare `unit mm` once at top of `sourceCode` (never put `unit=` on `sheet`); `sketch` only accepts `plane=XY`, `XZ`, or `YZ`. When extruding or revolving a 2D sketch profile, attach explicit `constrain` rules (`fixed`, `horizontal`/`vertical`, `distance`/`radius`/`diameter`) so the Rust solver certifies `fully_constrained (DOF 0, RES <= 1e-6 mm)` directly in the title block. Place diameter callouts outside cylindrical contours with extension lines rather than crossing the shaft interior, and keep all extension lines clear of view labels (`FRONT`/`TOP`/`RIGHT`).
   - **Multi-plane sketches (`XZ` / `YZ`)**: `plane=XY offset=<z0>` extrudes along **+Z** (`[z0, z0+depth]`); `plane=XZ offset=<y0>` extrudes along **+Y** (`[y0, y0+depth]`); `plane=YZ offset=<x0>` extrudes along **+X** (`[x0, x0+depth]`). To center a rib/wall on a symmetry plane, set `offset=-thickness/2`. Place through-cutters slightly before the stock face (e.g., `offset=y_min - 2`, `depth=thickness + 4`) and verify volume decreases after `boolean op=subtract`.
   - **`revolve` half-profile**: Sketch vertices are `(radius, z)` with `radius >= 0`. Never pass diameter as `x`. Verify each segment's `(radius, z)` order and length before calling `cad_eval`.
   - **`loft` profiles**: Profiles must be non-coplanar (distinct `offset` or planes).
   - **Title block override**: Updating `sheet.titleBlock.title` updates the rendered SVG title block even when top-level `title` differs. Do NOT pass both `partNumber=` and `titleBlock=`.
   - **Sheet layout & annotation spacing**: Keep `dimension` `textAt` and `gdt` `at` inside the printable margin and clear of the bottom-right title block (title blocks scale proportionally: A4 `156×34` at `x=[129..285], y=[164..198]`, A3 `186×40` at `x=[222..408], y=[245..285]`, A2 `221×48` at `x=[361..582], y=[360..408]`). **Omit `origins=`** so the automatic 2×2 grid places all views inside the border and clear of the title block (ISO/GB first-angle places `RIGHT` top-left, `FRONT` top-right, `TOP` bottom-right, `ISO` bottom-left; ASME third-angle places `TOP` top-left, `FRONT` bottom-left, `RIGHT` bottom-right, `ISO` top-right); if you ever pass explicit `origins=[(cx,cy),...]`, each point is the view **center** (never top-left corner). Never loop `execute` to inspect or adjust sheet layout — edit via `cad_eval({ sourceCode, nodeId })`, check once with `take_screenshot`, and finish.
   - **Pre-screenshot `draftingWarnings` self-heal**: If `cad_eval` returns non-empty `draftingWarnings[]`, fix every flagged item in place using the same `nodeId` before calling `take_screenshot`.
   - **ISO 5455 scales & bolt-circle clearance**: Use ISO 5455 standard scales (`5, 2, 1, 0.5, 0.2, 0.1, 0.05, 0.02, 0.01, 0.005` — e.g. `scale=0.5` on A3 when overall part span exceeds `120 mm`, `0.02` for 1:50 arch plans); verify bolt-circle clearance `R_pcd >= R_bore + r_bolt + 5 mm` so bolt holes never cut into central bores.
   - **Non-mm inputs (`cm`/`in`/`m`)**: Declare `unit mm` at top and specify `unit=cm` (or `in`/`m`) on `param` declarations (e.g. `param $wall = 0.8 unit=cm`) so `viewLayouts` sheet-mm coordinates in `dimension`/`gdt` stay 1:1 in mm (if using `unit cm` at top, bare `dimension`/`gdt` coordinates are multiplied by 10).
   - **Multi-hole 3D parts**: Prefer `box` / `cylinder` / `pattern_linear` / `pattern_circular` primitives (which compile directly as `PARAMETRIC CSG DOF 0`) over 8+ individual constrained drill sketches to avoid slow multi-pass builds.
   - **Minimal driving constraints & truthful tolerances**: Attach minimal `constrain` rules to driving sketches so the solver certifies `DOF 0`, and never invent unrequested tolerances or fit classes.
   - **Drafting hygiene**: Place shaft diameter callouts (`Ø20`/`Ø32`/`Ø24`) outside the shaft contour (clear of red centerlines), and preserve existing `material` in `titleBlock` during Turn-2 surgical edits.
   - **Single-feature `viewSources`**: Every non-`auto` entry in `viewSources=[...]` must reference an existing feature ID (use the intermediate boolean result ID rather than a raw cutter cylinder to show a partial-machining view). Chain the final boolean from that intermediate result (e.g. subtract remaining holes from `single_cut`) — never create two overlapping stock boxes, because unconsumed roots union together and fill intermediate holes back in.
   - **Constraint solver notes**: Inside `cad_eval`, `sketch` entities expose `<rectId>.l0..l3`, `<rectId>.p0..p3`, `<lineId>.start/.end`, `<circleId>.center`. In `cad_solve_sketch`, use explicit `points`, `entities` (`{ kind, id, p1, p2 }` or `{ kind: "circle", id, center, radius }`), and `constraints` (`fixed`, `horizontal`, `vertical`, `distance`, `radius`, `diameter`, `tangent`, `concentric`, `angle` with `valueDeg`). A solved sketch with `status === "fully_constrained"` has `dof === 0` and `maxResidual <= 1e-6`.
   - **Turn-2 surgical edits**: Locate the existing `cad_sheet` `nodeId` via `get_jsx`, read its `props.sourceCode` in **ONE** read-only `execute` call (`return Get(nodeId).props.sourceCode`), edit ONLY the requested parameter / `titleBlock` field in `sourceCode`, call `cad_eval({ sourceCode, nodeId })` once, run `take_screenshot` once to verify, and **finish immediately** (do NOT loop `execute` or `project_manage_files` to inspect/export files — all exporters run automatically on the committed `cad_sheet`).

4. **Dual-Tier Truthfulness & Verification**:
   - **Tier-1 (MIT WASM, always available)**: DWG R13-R2018 read / R2000-R2018 write, DXF, SHX strokes, nonlinear 2D constraint solver, watertight 3D CSG (`STL`/`3MF`), HLR projections, GD&T frames, and `ruststep` STEP AST inspection.
   - **Tier-2 (Optional LGPL-2.1+OCCT-Exception)**: Analytical rolling-ball `fillet`, `chamfer`, `shell`, and `STEP`/`IGES` solids. When unavailable, report the diagnostic explicitly — never fake fillets or STEP files.
   - Confirm `isWatertight === true`, expected analytic volume, DOF status, and zero Layer-1/2 errors before finishing.
