#!/usr/bin/env bash
# Reproducible Emscripten / Docker build script for the isolated Tier-2 OCCT WASM payload.
# License of produced binaries: LGPL-2.1-only WITH OCCT-exception-1.0
#
# This script lets users inspect, rebuild, and replace both Tier-2 WASM binaries:
#   1) replicad_single.wasm  (headless OCCT 8.0 / V8_0_1 via taucad/opencascade.js:3.1.0)
#   2) occt-import-js.wasm   (headless OCCT 7.6.1 STEP/IGES/BREP importer)
#
# Usage:
#   ./build-occt-wasm.sh [--target all|replicad|occt-import] [--out-dir ./dist-wasm] [--enable-iges-writer]
#
# Requirements:
#   - docker (for replicad_single.wasm pinned toolchain image)
#   - git, cmake, python3, and emsdk (for occt-import-js.wasm source rebuild)
#   - sha256sum (or shasum -a 256)

set -euo pipefail

TARGET="all"
OUT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/dist-wasm"
ENABLE_IGES_WRITER="0"

REPLICAD_OCJS_COMMIT="5e4ad9bb5a35bb9ae0571e91c25fa1897ba0570c"
OCJS_DOCKER_IMAGE="ghcr.io/taucad/opencascade.js:3.1.0-single-threaded"
OCCT_IMPORT_JS_REF="v0.0.23"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      TARGET="$2"
      shift 2
      ;;
    --out-dir)
      OUT_DIR="$2"
      shift 2
      ;;
    --enable-iges-writer)
      ENABLE_IGES_WRITER="1"
      shift
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK_DIR="${WORK_DIR:-${SCRIPT_DIR}/.build-occt-src}"
mkdir -p "${OUT_DIR}" "${WORK_DIR}"

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

build_replicad_wasm() {
  command -v docker >/dev/null 2>&1 || {
    echo "Error: docker is required to build replicad_single.wasm reproducibly." >&2
    exit 1
  }

  local repo_dir="${WORK_DIR}/replicad-opencascadejs"
  if [[ ! -d "${repo_dir}/.git" ]]; then
    git clone https://github.com/sgenoud/replicad.git "${WORK_DIR}/replicad-mono"
    mkdir -p "${repo_dir}"
  fi

  local cfg_dir="${WORK_DIR}/ocjs-config"
  mkdir -p "${cfg_dir}"

  # Headless OCCT toolkit allowlist (explicitly excludes Visualization/TKOpenGL/Qt/Python).
  cat > "${cfg_dir}/custom_build_single.yml" <<'YAML'
mainBuild:
  name: replicad_single.js
  bindings:
    - symbol: STEPControl_Reader
    - symbol: STEPControl_Writer
    - symbol: STEPCAFControl_Writer
    - symbol: XSControl_WorkSession
    - symbol: Interface_Static
    - symbol: Message_ProgressRange
    - symbol: BRepFilletAPI_MakeFillet
    - symbol: BRepFilletAPI_MakeChamfer
    - symbol: BRepOffsetAPI_MakeThickSolid
    - symbol: BRepCheck_Analyzer
    - symbol: BRepGProp
    - symbol: GProp_GProps
    - symbol: TopExp_Explorer
    - symbol: BRepAdaptor_Curve
    - symbol: HLRBRep_Algo
    - symbol: HLRBRep_HLRToShape
    - symbol: HLRAlgo_Projector
  emccFlags:
    - -O3
    - -sEXPORT_ES6=1
    - -sMODULARIZE=1
    - -sALLOW_MEMORY_GROWTH=1
    - -sMAXIMUM_MEMORY=2147483648
    - -sENVIRONMENT=web,worker,node
    - -sFILESYSTEM=1
    - --no-entry
YAML

  if [[ "${ENABLE_IGES_WRITER}" == "1" ]]; then
    cat >> "${cfg_dir}/custom_build_single.yml" <<'YAML'
# Optional custom IGES read/write symbols (requires matching bindings in opencascade.js link step).
# Added by --enable-iges-writer:
    - symbol: IGESControl_Reader
    - symbol: IGESControl_Writer
    - symbol: IGESControl_Controller
YAML
    echo "Enabled IGESControl_Reader + IGESControl_Writer bindings in custom_build_single.yml"
  fi

  echo "Reference replicad-opencascadejs gitHead: ${REPLICAD_OCJS_COMMIT}"
  echo "Pulling & running ${OCJS_DOCKER_IMAGE}..."
  docker pull "${OCJS_DOCKER_IMAGE}"
  docker run --rm \
    -v "${cfg_dir}:/src" \
    -u "$(id -u):$(id -g)" \
    "${OCJS_DOCKER_IMAGE}" \
    link custom_build_single.yml

  cp "${cfg_dir}/replicad_single.wasm" "${OUT_DIR}/replicad_single.wasm"
  cp "${cfg_dir}/replicad_single.js" "${OUT_DIR}/replicad_single.js"
  if [[ -f "${cfg_dir}/replicad_single.d.ts" ]]; then
    cp "${cfg_dir}/replicad_single.d.ts" "${OUT_DIR}/replicad_single.d.ts"
  fi
}

build_occt_import_wasm() {
  command -v emcmake >/dev/null 2>&1 || {
    echo "Error: Emscripten SDK (emcmake) is required to rebuild occt-import-js.wasm." >&2
    exit 1
  }

  local repo_dir="${WORK_DIR}/occt-import-js"
  if [[ ! -d "${repo_dir}/.git" ]]; then
    git clone --recurse-submodules --depth 1 --branch "${OCCT_IMPORT_JS_REF}" \
      https://github.com/kovacsv/occt-import-js.git "${repo_dir}"
  fi

  local build_dir="${WORK_DIR}/occt-import-js-build"
  mkdir -p "${build_dir}"
  emcmake cmake -S "${repo_dir}" -B "${build_dir}" -DCMAKE_BUILD_TYPE=Release
  cmake --build "${build_dir}" --config Release --parallel

  cp "${build_dir}/occt-import-js.wasm" "${OUT_DIR}/occt-import-js.wasm"
  cp "${build_dir}/occt-import-js.js" "${OUT_DIR}/occt-import-js.js"
}

if [[ "${TARGET}" == "all" || "${TARGET}" == "replicad" ]]; then
  build_replicad_wasm
fi

if [[ "${TARGET}" == "all" || "${TARGET}" == "occt-import" ]]; then
  build_occt_import_wasm
fi

MANIFEST="${OUT_DIR}/wasm-manifest.json"
echo "{" > "${MANIFEST}"
FIRST=1
for f in "${OUT_DIR}"/*.wasm; do
  [[ -e "$f" ]] || continue
  NAME="$(basename "$f")"
  HASH="$(sha256_file "$f")"
  SIZE="$(wc -c < "$f" | tr -d ' ')"
  if [[ "${FIRST}" -eq 0 ]]; then
    echo "," >> "${MANIFEST}"
  fi
  FIRST=0
  printf '  "%s": { "sha256": "%s", "bytes": %s, "license": "LGPL-2.1-only WITH OCCT-exception-1.0" }' \
    "${NAME}" "${HASH}" "${SIZE}" >> "${MANIFEST}"
done
printf '\n}\n' >> "${MANIFEST}"

echo "Build complete. Manifest written to ${MANIFEST}"
