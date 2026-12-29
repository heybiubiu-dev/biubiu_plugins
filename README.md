# `biubiu_plugins`

Official standalone open-source `.biupkg` plugins for [Biubiu](https://heybiubiu.dev/).

Built-in core domain plugins remain inside the private Biubiu host repository and are **not** hosted here. Every plugin under `plugins/` builds against the public Open Plugin SPI, maintains its own lockfiles/toolchain/license gate, and ships as a self-contained `.biupkg` archive.

## Repository Layout

```text
biubiu_plugins/
  package.json                 # Lightweight root orchestrator (no shared pnpm workspace)
  scripts/
    resolve-host-root.mjs      # Shared ESM host-root discovery (submodule + sibling + env)
    resolve-host-root.cjs      # Shared CJS host-root discovery
    resolve-host-root.test.mjs # Unit tests for host-root resolution
  plugins/
    cad/                       # heybiubiu.cad (MIT Tier-1 WASM + optional isolated Tier-2 OCCT)
```

> Each plugin keeps its own `pnpm-workspace.yaml` / `pnpm-lock.yaml` / `Cargo.toml` so plugin builds remain decoupled from the host monorepo and from each other.

## Plugins

| Directory | Plugin ID | License | Summary |
|---|---|---|---|
| [`plugins/cad`](plugins/cad) | `heybiubiu.cad` | MIT (Tier-1 core) | 4-runtime dual-tier WASM CAD plugin (DWG/DXF/SHX/Solver/CSG/HLR + optional isolated Tier-2 OCCT B-Rep/STEP) |

## Development & Submodule Workflow

- **Workspace isolation**: Keep `biubiu_plugins` completely outside the host `pnpm-workspace.yaml` and `turbo.json` so plugins remain decoupled and independently buildable.
- **Per-plugin verification**: Before committing changes under `plugins/<name>/`, run that plugin's independent build, tests, `pack:verify`, and `license:audit` (and `pnpm run test:scripts` if modifying root `scripts/`).
- **Push order**: When updating the host repo's submodule gitlink, always commit and push `biubiu_plugins` (`main`) **first**, then commit and push the host gitlink pointer update.

## Host Root Resolution

Plugin verification/integration scripts resolve the Biubiu host checkout via `scripts/resolve-host-root.{mjs,cjs}` in order:

1. Explicit CLI/argument override (when provided).
2. `BIUBIU_HOST_ROOT` environment variable.
3. Upward directory walk (up to 8 levels):
   - Submodule layout: `<biubiu>/biubiu_plugins/plugins/<name>` → `<biubiu>`
   - Standalone sibling layout: `<workspace>/biubiu_plugins/plugins/<name>` + `<workspace>/biubiu` → `<workspace>/biubiu`

A directory qualifies as a Biubiu host root when both `packages/plugin-sdk/package.json` and `packages/plugin-host/package.json` exist.

## Quick Commands

```bash
# Test shared repository scripts
pnpm run test:scripts

# Install, build, test, pack, and audit the CAD plugin
pnpm run cad:install
pnpm run cad:build:wasm
pnpm run cad:build
pnpm run cad:test
pnpm run cad:pack:verify
pnpm run cad:license:audit
```
