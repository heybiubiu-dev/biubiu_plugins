# Third-Party Notices

This main repository (`biubiu-cad-plugin`) and the Tier-1 core package (`heybiubiu-cad-0.1.0.biupkg`) are licensed under the **MIT License** (see [`LICENSE`](LICENSE)).

All Tier-1 Rust, TypeScript, and font dependencies comply strictly with MIT-Permissive licenses (`MIT`, `Apache-2.0`, `Apache-2.0 WITH LLVM-exception`, `BSD-2-Clause`, `BSD-3-Clause`, `BSL-1.0`, `CC0-1.0`, `ISC`, `Unicode-3.0`, `Zlib`).

---

## 1. Vendored Pure-Rust MIT CAD Core (`crates/vendor/mitcad/`)

- **Upstream repository**: `https://github.com/mitcad/Mitcad`
- **Tag / Version**: `v0.97.0`
- **Exact Commit SHA**: `88257ad2eb4f26f0d1deb677a14b2011c4541d45`
- **License**: `MIT` (`Copyright (c) 2026 MitCad contributors`)
- **Isolation note**: Strictly pure-Rust `core/*` crates only; all upstream C++/Qt6/OCCT desktop components are excluded.
- **Vendored crates (15)**:
  - `mitcad-vec3`
  - `mitcad-reading`
  - `mitcad-test-time`
  - `mitcad-expr`
  - `mitcad-print-keys`
  - `mitcad-appinfo`
  - `mitcad-model-base`
  - `mitcad-asm`
  - `mitcad-dxf`
  - `mitcad-geom2d`
  - `mitcad-dwg`
  - `mitcad-solver`
  - `mitcad-drafting`
  - `mitcad-zip`
  - `mitcad-3mf`

### Embedded Adapted Store (`crates/vendor/mitcad/third_party/cadcraft/store.rs`)

- **Upstream repository**: `https://github.com/storytold/cadcraft`
- **Exact Commit SHA**: `8273ef22d6170d81c2aeec8bcf5d53d9f8c02ff0`
- **License**: `MIT OR Apache-2.0` (used under `MIT`; `LICENSE-MIT` and `LICENSE-APACHE` preserved alongside)
- **Copyright**: `Copyright (c) 2026 ArtCraft Team and the CADCraft contributors`

### Embedded SHP Base Font (`crates/vendor/mitcad/core/drafting/fonts/mitcad-lines.shp`)

- **SPDX License**: `MIT`
- **Description**: MitCad Lines single-stroke Unicode stroke font.

---

## 2. TypeScript / Tooling Dependencies

| Package | Scope | License | Notes |
|---|---|---|---|
| `typescript` (`5.9.3`) | Root `devDependencies` | `Apache-2.0` | Build-time compiler only; not bundled in runtime `.biupkg` |
| `ajv` (`8.21.0`) | `packages/plugin-cad` `devDependencies` | `MIT` | Test-only JSON-Schema validator (transitive deps: `fast-deep-equal@3.1.5` `MIT`, `fast-uri@3.1.9` `BSD-3-Clause`, `json-schema-traverse@1.0.0` `MIT`, `require-from-string@2.0.2` `MIT`); excluded from runtime `.biupkg` |
| `yaml` (`2.9.1`) | `packages/plugin-cad` `devDependencies` | `ISC` | Test-only manifest YAML parser; excluded from runtime `.biupkg` |
| `@heybiubiu/cad-dsl` | Workspace (`packages/cad-dsl`) | `MIT` | Zero runtime dependencies, zero Node builtins |

---

## 3. Tier-1 Crates.io Dependencies (`Cargo.lock`)

Exact resolved snapshot from `cargo metadata --format-version 1`: **77** total crates (**21** local workspace/vendored + **56** registry crates; `ahash` pinned to `0.8.12`, zero `wasm-bindgen`/`getrandom`/`curvo`/`argmin`/`nalgebra`). Enforced continuously by `cargo-deny` (`deny.toml`) and `node scripts/license-audit.mjs`.

| Crate | Version | SPDX License | Repository |
|---|---|---|---|
| `adler2` | `2.0.1` | `0BSD OR MIT OR Apache-2.0` | `https://github.com/oyvindln/adler2` |
| `ahash` | `0.8.12` | `MIT OR Apache-2.0` | `https://github.com/tkaitchuck/ahash` |
| `autocfg` | `1.5.2` | `Apache-2.0 OR MIT` | `https://github.com/cuviper/autocfg` |
| `bytemuck` | `1.25.2` | `Zlib OR Apache-2.0 OR MIT` | `https://github.com/Lokathor/bytemuck` |
| `bytemuck_derive` | `1.12.1` | `Zlib OR Apache-2.0 OR MIT` | `https://github.com/Lokathor/bytemuck` |
| `byteorder` | `1.5.1` | `Unlicense OR MIT` | `https://github.com/BurntSushi/byteorder` |
| `cavalier_contours` | `0.9.0` | `MIT OR Apache-2.0` | `https://github.com/jbuckmccready/cavalier_contours` |
| `cfg-if` | `1.0.5` | `MIT OR Apache-2.0` | `https://github.com/rust-lang/cfg-if` |
| `core_detect` | `1.0.0` | `MIT/Apache-2.0` | `https://github.com/thomcc/core_detect` |
| `encoding_rs` | `0.8.44` | `(Apache-2.0 OR MIT) AND BSD-3-Clause` | `https://github.com/hsivonen/encoding_rs` |
| `foldhash` | `0.2.0` | `Zlib` | `https://github.com/orlp/foldhash` |
| `font-types` | `0.12.7` | `MIT OR Apache-2.0` | `https://github.com/googlefonts/fontations` |
| `hash32` | `0.3.1` | `MIT OR Apache-2.0` | `https://github.com/japaric/hash32` |
| `heapless` | `0.9.4` | `MIT OR Apache-2.0` | `https://github.com/rust-embedded/heapless` |
| `i_float` | `5.1.0` | `MIT` | `https://github.com/iShape-Rust/iFloat` |
| `i_key_sort` | `0.12.0` | `MIT` | `https://github.com/iShape-Rust/iKeySort` |
| `i_overlay` | `9.5.0` | `MIT OR Apache-2.0` | `https://github.com/iShape-Rust/iOverlay` |
| `i_shape` | `5.0.0` | `MIT` | `https://github.com/iShape-Rust/i_shape` |
| `i_tree` | `0.20.0` | `MIT` | `https://github.com/iShape-Rust/iTree` |
| `itoa` | `1.0.19` | `MIT OR Apache-2.0` | `https://github.com/dtolnay/itoa` |
| `libm` | `0.2.16` | `MIT` | `https://github.com/rust-lang/compiler-builtins` |
| `memchr` | `2.8.4` | `Unlicense OR MIT` | `https://github.com/BurntSushi/memchr` |
| `miniz_oxide` | `0.8.9` | `MIT OR Zlib OR Apache-2.0` | `https://github.com/Frommi/miniz_oxide/tree/master/miniz_oxide` |
| `multiversion_no_op` | `1.0.0` | `Apache-2.0 OR MIT` | `https://github.com/hsivonen/multiversion_no_op` |
| `num-traits` | `0.2.19` | `MIT OR Apache-2.0` | `https://github.com/rust-num/num-traits` |
| `once_cell` | `1.21.4` | `MIT OR Apache-2.0` | `https://github.com/matklad/once_cell` |
| `ordered-float` | `5.5.1` | `MIT` | `https://github.com/reem/rust-ordered-float` |
| `proc-macro2` | `1.0.113` | `MIT OR Apache-2.0` | `https://github.com/dtolnay/proc-macro2` |
| `quote` | `1.0.47` | `MIT OR Apache-2.0` | `https://github.com/dtolnay/quote` |
| `read-fonts` | `0.45.1` | `MIT OR Apache-2.0` | `https://github.com/googlefonts/fontations` |
| `roxmltree` | `0.20.0` | `MIT OR Apache-2.0` | `https://github.com/RazrFalcon/roxmltree` |
| `rstar` | `0.14.0` | `MIT OR Apache-2.0` | `https://github.com/georust/rstar` |
| `rustversion` | `1.0.23` | `MIT OR Apache-2.0` | `https://github.com/dtolnay/rustversion` |
| `ruzstd` | `0.9.1` | `MIT` | `https://github.com/KillingSpark/zstd-rs` |
| `scopeguard` | `1.2.0` | `MIT OR Apache-2.0` | `https://github.com/bluss/scopeguard` |
| `serde` | `1.0.230` | `MIT OR Apache-2.0` | `https://github.com/serde-rs/serde` |
| `serde_core` | `1.0.230` | `MIT OR Apache-2.0` | `https://github.com/serde-rs/serde` |
| `serde_derive` | `1.0.230` | `MIT OR Apache-2.0` | `https://github.com/serde-rs/serde` |
| `serde_json` | `1.0.157` | `MIT OR Apache-2.0` | `https://github.com/serde-rs/json` |
| `simdutf8` | `0.1.5` | `MIT OR Apache-2.0` | `https://github.com/rusticstuff/simdutf8` |
| `skrifa` | `0.48.0` | `MIT OR Apache-2.0` | `https://github.com/googlefonts/fontations` |
| `smallvec` | `1.16.7` | `MIT OR Apache-2.0` | `https://github.com/smallvec/smallvec` |
| `stable_deref_trait` | `1.2.1` | `MIT OR Apache-2.0` | `https://github.com/storyyeller/stable_deref_trait` |
| `static_aabb2d_index` | `2.1.0` | `MIT OR Apache-2.0` | `https://github.com/jbuckmccready/static_aabb2d_index` |
| `syn` | `2.0.119` | `MIT OR Apache-2.0` | `https://github.com/dtolnay/syn` |
| `syn` | `3.0.12` | `MIT OR Apache-2.0` | `https://github.com/dtolnay/syn` |
| `synstructure` | `0.14.0` | `MIT` | `https://github.com/mystor/synstructure` |
| `unicode-ident` | `1.0.27` | `(MIT OR Apache-2.0) AND Unicode-3.0` | `https://github.com/dtolnay/unicode-ident` |
| `version_check` | `0.9.5` | `MIT/Apache-2.0` | `https://github.com/SergioBenitez/version_check` |
| `yoke` | `0.8.4` | `Unicode-3.0` | `https://github.com/unicode-org/icu4x` |
| `yoke-derive` | `0.8.4` | `Unicode-3.0` | `https://github.com/unicode-org/icu4x` |
| `zerocopy` | `0.8.66` | `BSD-2-Clause OR Apache-2.0 OR MIT` | `https://github.com/google/zerocopy` |
| `zerocopy-derive` | `0.8.66` | `BSD-2-Clause OR Apache-2.0 OR MIT` | `https://github.com/google/zerocopy` |
| `zerofrom` | `0.1.8` | `Unicode-3.0` | `https://github.com/unicode-org/icu4x` |
| `zerofrom-derive` | `0.1.8` | `Unicode-3.0` | `https://github.com/unicode-org/icu4x` |
| `zmij` | `1.0.23` | `MIT` | `https://github.com/dtolnay/zmij` |

---

## 4. Clean-Room SHX Stroke Fonts (`assets/fonts-shx/`)

Per-file SPDX provenance records are maintained in `assets/fonts-shx/PROVENANCE.json` and enforced by `scripts/license-audit.mjs`.

---

## 5. Physically Isolated Tier-2 Companion (`packages/cad-brep-occt/`)

The optional Tier-2 exact B-Rep / STEP / IGES companion module in `packages/cad-brep-occt/` is **physically excluded** from the main MIT `.biupkg` (via `.biupkgignore` and verified by `scripts/license-audit.mjs`).

- Allowed Tier-2 licenses are strictly limited to `MIT`, `Apache-2.0`, `ISC`, and `LGPL-2.1-only WITH OCCT-exception-1.0`, plus two explicitly pinned exact-version companion dependencies whose unmodified npm metadata declares plain `LGPL-2.1` / `LGPL-2.1-only` (without appending the OCCT-exception-1.0 addendum).
- Full provenance, reproducible Emscripten build script (`build-occt-wasm.sh`), and user-replaceable `.wasm` relinking instructions are documented separately in [`packages/cad-brep-occt/LICENSE.OCCT.md`](packages/cad-brep-occt/LICENSE.OCCT.md).

| Package | Version | Unmodified npm SPDX | Artifact | Size (bytes) | SHA-256 |
|---|---|---|---|---|---|
| `replicad` | `1.2.2` | `MIT` | JS/TS wrapper (deps: `flatbush@4.10.0` `ISC`, `opentype.js@2.0.0` `MIT`) | — | — |
| `replicad-opencascadejs` | `1.2.1` | `LGPL-2.1-only` | `dist/replicad_single.wasm` | `22942327` | `a9335919fa64bfeaee3e241d3139ad134022682429c6688e20d8ca12093d33d9` |
| `replicad-opencascadejs` (optional multi-thread ref) | `1.2.1` | `LGPL-2.1-only` | `dist/replicad_multi.wasm` | `22475349` | `0ef8a780af86de92c4b74a39f27ae6ed9c5c47a7e7003d48331dc3fc196cb70e` |
| `occt-import-js` | `0.0.23` | `LGPL-2.1` | `dist/occt-import-js.wasm` | `7604031` | `33391fc9d94ea5c869a6718488bf0a9a464222bac9bdc764dfe1690cef281952` |
