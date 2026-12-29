// SPDX-License-Identifier: MIT
//! `cad-wasm`: Clean C-ABI linear-memory exports for `cad_core_wasm.wasm`.
//!
//! ABI v1 contract:
//! - `cad_abi_version() -> u32` (returns `1`)
//! - `cad_alloc(len: u32) -> u32`
//! - `cad_dealloc(ptr: u32, len: u32)`
//! - `cad_result_ptr() -> u32`
//! - `cad_result_len() -> u32`
//! - `cad_result_clear()`
//! - `cad_invoke_json(op_ptr, op_len, req_ptr, req_len) -> i32`
//!   Returns `>= 0` = byte length of UTF-8 JSON result in `[cad_result_ptr(), +len)`.
//!   Returns `< 0` = error (`-1`), with UTF-8 JSON `{ok:false,code,error}` in result buffer.
//! - Binary fast-path entrypoints (zero Base64 overhead):
//!   - `cad_import_dwg_bin(dwg_ptr, dwg_len) -> i32` (raw `.dwg` -> JSON `CadDrawing`)
//!   - `cad_export_dwg_bin(req_ptr, req_len, ver_code) -> i32` (JSON `CadDrawing` -> raw `.dwg`)
//!   - `cad_export_stl_bin(req_ptr, req_len, ascii) -> i32` (JSON `SolidBuildRequest` -> `.stl` bytes)
//!   - `cad_export_3mf_bin(req_ptr, req_len) -> i32` (JSON `SolidBuildRequest` -> OPC-ZIP `.3mf` bytes)
//!   - `cad_export_obj_bin(req_ptr, req_len) -> i32` (JSON `SolidBuildRequest` -> `.obj` UTF-8 bytes)
//!   - `cad_mesh_pack_bin(req_ptr, req_len) -> i32` (JSON `SolidBuildRequest` -> `BCAD` binary buffer)

use std::cell::RefCell;
use std::collections::HashMap;
use std::slice;

use cad_geom2d::{
    BoolOp2D, OsnapIndex, OsnapMode, SnapEntity, Vertex2, boolean_polygons_2d,
    offset_polyline_bulge, resolve_self_intersections,
};
use cad_hlr_drafting::{ProjectionView, SheetSvgRequest, emit_sheet_svg, project_hlr_view};
use cad_io::{
    CadDrawing, ShxOutlineRequest, decode_tch_from_dxf_bytes, dwg_edit, export_dwg_bytes,
    export_dwg_packed_bytes, export_dxf_string, import_dwg_bytes, import_dxf_bytes,
    outline_shx_text, parse_step_ast,
};
use cad_solid3d::{
    CsgOp, SolidBuildRequest, SolidFeature, SolidMesh, build_solid, compute_metrics, csg_boolean,
    evaluate_feature, export_obj_string, export_stl_ascii, export_stl_binary_parts,
    pack_mesh_binary,
};
use cad_solver::{SketchSolveRequest, solve_sketch};
use serde::Deserialize;
use serde_json::{Value, json};

thread_local! {
    static INPUTS: RefCell<HashMap<u32, (Vec<u64>, u32)>> = RefCell::new(HashMap::new());
    static RESULT_BUF: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static OSNAP_INDEXES: RefCell<HashMap<u32, OsnapIndex>> = RefCell::new(HashMap::new());
    static NEXT_INDEX_ID: RefCell<u32> = const { RefCell::new(1) };
}

fn store_bytes(bytes: Vec<u8>) -> i32 {
    let len = bytes.len();
    RESULT_BUF.with(|b| {
        *b.borrow_mut() = bytes;
    });
    i32::try_from(len).unwrap_or(i32::MAX)
}

fn store_json_ok(val: &Value) -> i32 {
    match serde_json::to_vec(val) {
        Ok(bytes) => store_bytes(bytes),
        Err(e) => store_err("serialize_error", &e.to_string()),
    }
}

fn store_err(code: &str, msg: &str) -> i32 {
    let body = json!({
        "ok": false,
        "code": code,
        "error": msg,
    });
    let bytes = serde_json::to_vec(&body).unwrap_or_else(|_| b"{\"ok\":false}".to_vec());
    RESULT_BUF.with(|b| {
        *b.borrow_mut() = bytes;
    });
    -1
}

// Only live, initialized ABI allocations may be read. No host callbacks can
// free an input while dispatch is borrowing it (standalone, zero imports).
unsafe fn read_slice<'a>(ptr: u32, len: u32) -> Result<&'a [u8], String> {
    if len == 0 {
        return Ok(&[]);
    }
    INPUTS.with(|inputs| {
        let inputs = inputs.borrow();
        let (words, _) = inputs.get(&ptr)
            .filter(|(_, capacity)| len <= *capacity)
            .ok_or_else(|| "invalid CAD input buffer".to_string())?;
        Ok(unsafe { slice::from_raw_parts(words.as_ptr().cast::<u8>(), len as usize) })
    })
}

unsafe fn read_str<'a>(ptr: u32, len: u32) -> Result<&'a str, String> {
    std::str::from_utf8(unsafe { read_slice(ptr, len)? }).map_err(|e| format!("invalid UTF-8: {e}"))
}

#[unsafe(no_mangle)]
pub extern "C" fn cad_abi_version() -> u32 {
    1
}

#[unsafe(no_mangle)]
pub extern "C" fn cad_alloc(len: u32) -> u32 {
    if len == 0 || len > i32::MAX as u32 {
        return 0;
    }
    let count = (len as usize).div_ceil(8);
    let mut words = Vec::<u64>::new();
    if words.try_reserve_exact(count).is_err() {
        return 0;
    }
    words.resize(count, 0);
    let Ok(ptr) = u32::try_from(words.as_mut_ptr() as usize) else {
        return 0; // ABI v1 addresses are wasm32 offsets, never truncated native pointers.
    };
    INPUTS.with(|inputs| {
        inputs.borrow_mut().insert(ptr, (words, len));
    });
    ptr
}

#[unsafe(no_mangle)]
pub extern "C" fn cad_dealloc(ptr: u32, len: u32) {
    INPUTS.with(|inputs| {
        let mut inputs = inputs.borrow_mut();
        if inputs.get(&ptr).is_some_and(|(_, size)| *size == len) {
            inputs.remove(&ptr);
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn cad_result_ptr() -> u32 {
    RESULT_BUF.with(|b| b.borrow().as_ptr() as u32)
}

#[unsafe(no_mangle)]
pub extern "C" fn cad_result_len() -> u32 {
    RESULT_BUF.with(|b| b.borrow().len() as u32)
}

#[unsafe(no_mangle)]
pub extern "C" fn cad_result_clear() {
    RESULT_BUF.with(|b| {
        b.borrow_mut().clear();
    });
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OsnapBuildReq {
    entities: Vec<SnapEntity>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OsnapQueryReq {
    #[serde(default)]
    handle: Option<u32>,
    #[serde(default)]
    entities: Option<Vec<SnapEntity>>,
    cursor: [f64; 2],
    radius: f64,
    #[serde(default)]
    modes: Vec<OsnapMode>,
    #[serde(default)]
    from_point: Option<[f64; 2]>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OffsetReq {
    vertices: Vec<Vertex2>,
    #[serde(default = "default_true")]
    closed: bool,
    distance: f64,
}
fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Bool2DReq {
    subject: Vec<Vertex2>,
    clip: Vec<Vertex2>,
    op: BoolOp2D,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RepairPolyReq {
    ring: Vec<[f64; 2]>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HlrProjectReq {
    #[serde(default)]
    feature: Option<SolidFeature>,
    #[serde(default)]
    mesh: Option<SolidMesh>,
    view: ProjectionView,
    #[serde(default)]
    section_point: Option<[f64; 3]>,
    #[serde(default)]
    section_normal: Option<[f64; 3]>,
}

fn validate_mesh(mesh: &SolidMesh) -> Result<(), String> {
    if mesh.positions.is_empty() || mesh.indices.is_empty() {
        return Err("mesh must contain at least one triangle".into());
    }
    if mesh.normals.len() != mesh.positions.len() {
        return Err("mesh needs one normal per position".into());
    }
    cad_solid3d::checked_metrics(mesh).map(|_| ())
}

fn resolve_solid_mesh(req_json: &str) -> Result<(SolidMesh, String), String> {
    let (mut parts, name) = resolve_parts(req_json, false)?;
    Ok((parts.remove(0), name))
}

// Distinct document parts can share local coordinates. Validate each solid
// before flattening for STL; never interpret an invalid mesh as an assembly.
fn resolve_parts(req_json: &str, assembly: bool) -> Result<(Vec<SolidMesh>, String), String> {
    let val: Value = serde_json::from_str(req_json).map_err(|e| format!("invalid JSON: {e}"))?;
    resolve_parts_value(val, assembly)
}

fn resolve_parts_value(val: Value, assembly: bool) -> Result<(Vec<SolidMesh>, String), String> {
    if val.get("placements").is_some() {
        return Err("placements require 3MF export".into());
    }
    let name = val
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("biubiu_part")
        .to_string();
    if assembly && val.get("parts").is_some() {
        if val.get("mesh").is_some() || val.get("feature").is_some() {
            return Err("expected either parts or a single solid".into());
        }
        let parts: Vec<SolidMesh> =
            serde_json::from_value(val["parts"].clone()).map_err(|e| format!("invalid parts: {e}"))?;
        if parts.is_empty() {
            return Err("empty assembly".into());
        }
        for part in &parts {
            validate_mesh(part)?;
        }
        return Ok((parts, name));
    }
    if let Some(mesh_val) = val.get("mesh") {
        let mesh: SolidMesh =
            serde_json::from_value(mesh_val.clone()).map_err(|e| format!("invalid mesh: {e}"))?;
        validate_mesh(&mesh)?;
        return Ok((vec![mesh], name));
    }
    let feature = val.get("feature").cloned().unwrap_or(val);
    let feat: SolidFeature =
        serde_json::from_value(feature).map_err(|e| format!("expected {{feature}} or {{mesh}}: {e}"))?;
    let mesh = evaluate_feature(&feat)?;
    validate_mesh(&mesh)?;
    Ok((vec![mesh], name))
}

/// Core JSON dispatch entrypoint used across Node VM and Browser Web Worker sandboxes.
pub fn dispatch_json(op: &str, req_json: &str) -> Result<Value, String> {
    match op {
        "ping" => Ok(json!({
            "ok": true,
            "abi": 1,
            "version": env!("CARGO_PKG_VERSION"),
            "kernel": "cad_core_wasm",
            "license": "MIT",
            "modules": ["cad-io", "cad-geom2d", "cad-solver", "cad-solid3d", "cad-hlr-drafting"]
        })),
        "source.pack" => {
            let text: String = serde_json::from_str(req_json).map_err(|e| e.to_string())?;
            if text.len() > 131072 {
                return Err("source chunk too large".into());
            }
            let bytes = miniz_oxide::deflate::compress_to_vec_zlib(text.as_bytes(), 9);
            Ok(json!({"ok": true, "bytes": bytes}))
        }
        "source.unpack" => {
            let bytes: Vec<u8> = serde_json::from_str(req_json).map_err(|e| e.to_string())?;
            let raw = miniz_oxide::inflate::decompress_to_vec_zlib_with_limit(&bytes, 131072)
                .map_err(|_| "invalid or oversized source chunk")?;
            let text = String::from_utf8(raw).map_err(|e| e.to_string())?;
            Ok(json!({"ok": true, "text": text}))
        }
        "io.import_dxf" => {
            let v: Value = serde_json::from_str(req_json).map_err(|e| e.to_string())?;
            let text = v
                .get("dxf")
                .and_then(Value::as_str)
                .ok_or_else(|| "missing 'dxf' string field".to_string())?;
            let drawing = import_dxf_bytes(text.as_bytes())?;
            Ok(json!({ "ok": true, "drawing": drawing }))
        }
        "io.export_dxf" => {
            let drawing: CadDrawing = serde_json::from_str(req_json).map_err(|e| e.to_string())?;
            let dxf = export_dxf_string(&drawing)?;
            Ok(json!({ "ok": true, "dxf": dxf }))
        }
        "io.decode_tch" => {
            let v: Value = serde_json::from_str(req_json).map_err(|e| e.to_string())?;
            let text = v
                .get("dxf")
                .and_then(Value::as_str)
                .ok_or_else(|| "missing 'dxf' string field".to_string())?;
            let report = decode_tch_from_dxf_bytes(text.as_bytes())?;
            Ok(json!({ "ok": true, "report": report }))
        }
        "io.parse_step_ast" => {
            let v: Value = serde_json::from_str(req_json).map_err(|e| e.to_string())?;
            let text = v
                .get("step")
                .and_then(Value::as_str)
                .ok_or_else(|| "missing 'step' string field".to_string())?;
            let doc = parse_step_ast(text)?;
            Ok(json!({ "ok": true, "document": doc }))
        }
        "io.shx_outline" => {
            let req: ShxOutlineRequest =
                serde_json::from_str(req_json).map_err(|e| e.to_string())?;
            let out = outline_shx_text(&req)?;
            Ok(json!({ "ok": true, "outline": out }))
        }
        "geom2d.osnap_index" => {
            let req: OsnapBuildReq = serde_json::from_str(req_json).map_err(|e| e.to_string())?;
            let count = req.entities.len();
            let index = OsnapIndex::build(req.entities);
            let handle = NEXT_INDEX_ID.with(|n| {
                let mut g = n.borrow_mut();
                let id = *g;
                *g = g.wrapping_add(1).max(1);
                id
            });
            OSNAP_INDEXES.with(|m| {
                m.borrow_mut().insert(handle, index);
            });
            Ok(json!({ "ok": true, "handle": handle, "entityCount": count }))
        }
        "geom2d.osnap_drop" => {
            let v: Value = serde_json::from_str(req_json).map_err(|e| e.to_string())?;
            let handle = v
                .get("handle")
                .and_then(Value::as_u64)
                .ok_or_else(|| "missing 'handle'".to_string())? as u32;
            let removed = OSNAP_INDEXES.with(|m| m.borrow_mut().remove(&handle).is_some());
            Ok(json!({ "ok": true, "removed": removed }))
        }
        "geom2d.osnap_query" | "geom2d.osnap" => {
            let req: OsnapQueryReq = serde_json::from_str(req_json).map_err(|e| e.to_string())?;
            let hits = if let Some(h) = req.handle {
                OSNAP_INDEXES.with(|m| {
                    m.borrow()
                        .get(&h)
                        .map(|idx| idx.query(req.cursor, req.radius, &req.modes, req.from_point))
                        .ok_or_else(|| format!("unknown osnap index handle {h}"))
                })?
            } else if let Some(ents) = req.entities {
                let idx = OsnapIndex::build(ents);
                idx.query(req.cursor, req.radius, &req.modes, req.from_point)
            } else {
                return Err("osnap_query requires either 'handle' or 'entities'".to_string());
            };
            Ok(json!({ "ok": true, "hits": hits }))
        }
        "geom2d.offset" => {
            let req: OffsetReq = serde_json::from_str(req_json).map_err(|e| e.to_string())?;
            let out = offset_polyline_bulge(&req.vertices, req.closed, req.distance);
            Ok(json!({ "ok": true, "polylines": out }))
        }
        "geom2d.boolean" => {
            let req: Bool2DReq = serde_json::from_str(req_json).map_err(|e| e.to_string())?;
            let out = boolean_polygons_2d(&req.subject, &req.clip, req.op);
            Ok(json!({ "ok": true, "polylines": out }))
        }
        "geom2d.repair_self_intersection" => {
            let req: RepairPolyReq = serde_json::from_str(req_json).map_err(|e| e.to_string())?;
            let out = resolve_self_intersections(&req.ring);
            Ok(json!({ "ok": true, "polylines": out }))
        }
        "solver.solve" => {
            let req: SketchSolveRequest =
                serde_json::from_str(req_json).map_err(|e| e.to_string())?;
            let res = solve_sketch(&req)?;
            Ok(json!({ "ok": true, "result": res }))
        }
        "solid.interference_volume" => {
            let v: Value = serde_json::from_str(req_json).map_err(|e| e.to_string())?;
            let a_val = v
                .get("a")
                .cloned()
                .ok_or_else(|| "solid.interference_volume requires 'a'".to_string())?;
            let b_val = v
                .get("b")
                .cloned()
                .ok_or_else(|| "solid.interference_volume requires 'b'".to_string())?;
            let (mut pa, _) = resolve_parts_value(a_val, false)?;
            let (mut pb, _) = resolve_parts_value(b_val, false)?;
            let mesh_a = pa.remove(0);
            let mesh_b = pb.remove(0);
            let ma = compute_metrics(&mesh_a);
            let mb = compute_metrics(&mesh_b);
            let disjoint = (0..3).any(|k| {
                ma.bbox_max[k] < mb.bbox_min[k] || mb.bbox_max[k] < ma.bbox_min[k]
            });
            if disjoint {
                Ok(json!({
                    "ok": true,
                    "overlaps": false,
                    "volumeMm3": 0.0,
                    "isWatertight": true,
                    "triangleCount": 0
                }))
            } else {
                let common = csg_boolean(&mesh_a, &mesh_b, CsgOp::Intersect);
                if common.indices.is_empty() {
                    Ok(json!({
                        "ok": true,
                        "overlaps": false,
                        "volumeMm3": 0.0,
                        "isWatertight": true,
                        "triangleCount": 0
                    }))
                } else {
                    let mc = compute_metrics(&common);
                    let vol = if mc.volume_mm3.is_finite() { mc.volume_mm3 } else { 0.0 };
                    Ok(json!({
                        "ok": true,
                        "overlaps": vol > 1e-6,
                        "volumeMm3": vol,
                        "isWatertight": mc.is_watertight,
                        "triangleCount": mc.triangle_count
                    }))
                }
            }
        }
        "dwg.patch_entities" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct DwgPatchJsonReq {
                dwg_base64: String,
                ops: Vec<dwg_edit::DwgEditOp>,
                #[serde(default)]
                units: dwg_edit::DwgEditUnits,
            }
            let req: DwgPatchJsonReq =
                serde_json::from_str(req_json).map_err(|e| format!("invalid dwg.patch_entities request: {e}"))?;
            let input = dwg_edit::base64_decode(&req.dwg_base64)?;
            let res = dwg_edit::patch_dwg_entities(&input, &req.ops, req.units)?;
            Ok(json!({
                "ok": true,
                "dwgBase64": dwg_edit::base64_encode(&res.bytes),
                "report": res.report,
                "undoDelta": res.undo,
            }))
        }
        "dwg.apply_undo" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct DwgUndoJsonReq {
                dwg_base64: String,
                undo_delta: dwg_edit::DwgUndoDelta,
            }
            let req: DwgUndoJsonReq =
                serde_json::from_str(req_json).map_err(|e| format!("invalid dwg.apply_undo request: {e}"))?;
            let current = dwg_edit::base64_decode(&req.dwg_base64)?;
            let restored = dwg_edit::apply_undo_delta(&current, &req.undo_delta)?;
            Ok(json!({
                "ok": true,
                "dwgBase64": dwg_edit::base64_encode(&restored),
                "sha256": dwg_edit::sha256_hex(&restored),
            }))
        }
        "solid3d.build" => {
            let req: SolidBuildRequest =
                serde_json::from_str(req_json).map_err(|e| e.to_string())?;
            let res = build_solid(&req)?;
            Ok(json!({ "ok": true, "solid": res }))
        }
        "hlr.project" => {
            let req: HlrProjectReq = serde_json::from_str(req_json).map_err(|e| e.to_string())?;
            let mesh = if let Some(m) = req.mesh {
                m
            } else if let Some(f) = req.feature {
                evaluate_feature(&f)?
            } else {
                return Err("hlr.project requires 'mesh' or 'feature'".to_string());
            };
            validate_mesh(&mesh)?;
            let res = project_hlr_view(&mesh, req.view, req.section_point, req.section_normal)?;
            Ok(json!({ "ok": true, "projection": res }))
        }
        "hlr.emit_svg" => {
            let req: SheetSvgRequest = serde_json::from_str(req_json).map_err(|e| e.to_string())?;
            if std::iter::once(req.scale_ratio).chain(req.view_specs.iter().filter_map(|s| s.scale_ratio))
                .any(|r| !r.is_finite() || !r.recip().is_finite() || r <= 0.) {
                return Err("scaleRatio must be positive and finite".into());
            }
            let res = emit_sheet_svg(&req);
            Ok(json!({ "ok": true, "sheet": res }))
        }
        _ => Err(format!("unknown CAD WASM operation '{op}'")),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn cad_invoke_json(op_ptr: u32, op_len: u32, req_ptr: u32, req_len: u32) -> i32 {
    let op = match unsafe { read_str(op_ptr, op_len) } {
        Ok(s) => s,
        Err(e) => return store_err("invalid_op_utf8", &e),
    };
    let req = match unsafe { read_str(req_ptr, req_len) } {
        Ok(s) => s,
        Err(e) => return store_err("invalid_req_utf8", &e),
    };
    match dispatch_json(op, req) {
        Ok(v) => store_json_ok(&v),
        Err(e) => store_err("op_failed", &e),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn cad_import_dwg_bin(dwg_ptr: u32, dwg_len: u32) -> i32 {
    let bytes = match unsafe { read_slice(dwg_ptr, dwg_len) } {
        Ok(bytes) => bytes,
        Err(e) => return store_err("invalid_dwg_buffer", &e),
    };
    match import_dwg_bytes(bytes) {
        Ok(drawing) => store_json_ok(&json!({ "ok": true, "drawing": drawing })),
        Err(e) => store_err("dwg_import_failed", &e),
    }
}

/// Experimental copy only. Split handles avoid precision loss at the JS boundary.
#[unsafe(no_mangle)]
pub extern "C" fn cad_move_line_bin(
    ptr: u32, len: u32, high: u32, low: u32, dx_mm: f64, dy_mm: f64,
) -> i32 {
    if len == 0 || len > 1024 * 1024 {
        return store_err("dwg_edit_limit", "DWG_EDIT_LIMIT");
    }
    let input = match unsafe { read_slice(ptr, len) } {
        Ok(bytes) => bytes,
        Err(e) => return store_err("invalid_dwg_buffer", &e),
    };
    let handle = (u64::from(high) << 32) | u64::from(low);
    match cad_io::dwg_line::translate_line(input, handle, dx_mm, dy_mm) {
        Ok(candidate) => store_bytes(candidate.bytes),
        Err(e) => store_err("dwg_edit_refused", &e),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn cad_export_dwg_bin(req_ptr: u32, req_len: u32, ver_code: u32) -> i32 {
    let req = match unsafe { read_str(req_ptr, req_len) } {
        Ok(s) => s,
        Err(e) => return store_err("invalid_req_utf8", &e),
    };
    let drawing: CadDrawing = match serde_json::from_str(req) {
        Ok(d) => d,
        Err(e) => return store_err("invalid_drawing_json", &e.to_string()),
    };
    match export_dwg_bytes(&drawing, ver_code) {
        Ok(bytes) => store_bytes(bytes),
        Err(e) => store_err("dwg_export_failed", &e),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn cad_export_dwg_packed_bin(req_ptr: u32, req_len: u32, ver_code: u32) -> i32 {
    let packed = match unsafe { read_slice(req_ptr, req_len) } {
        Ok(b) => b,
        Err(e) => return store_err("invalid_dwg_packed_buffer", &e),
    };
    match export_dwg_packed_bytes(packed, ver_code) {
        Ok(bytes) => store_bytes(bytes),
        Err(e) => store_err("dwg_export_failed", &e),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn cad_export_stl_bin(req_ptr: u32, req_len: u32, ascii: u32) -> i32 {
    let req = match unsafe { read_str(req_ptr, req_len) } {
        Ok(s) => s,
        Err(e) => return store_err("invalid_req_utf8", &e),
    };
    let (mut parts, name) = match resolve_parts(req, true) {
        Ok(m) => m,
        Err(e) => return store_err("solid_build_failed", &e),
    };
    let result = if ascii != 0 {
        let mesh = if parts.len() == 1 {
            parts.remove(0)
        } else {
            cad_solid3d::mesh::merge_meshes(&parts)
        };
        export_stl_ascii(&mesh, &name).map(String::into_bytes)
    } else {
        export_stl_binary_parts(&parts)
    };
    match result {
        Ok(bytes) => store_bytes(bytes),
        Err(e) => store_err("solid_build_failed", &e),
    }
}

fn export_3mf_request(req: &str) -> Result<Vec<u8>, String> {
    use cad_solid3d::exporters::{PartPose, export_3mf_assembly};
    let mut val: Value = serde_json::from_str(req).map_err(|e| e.to_string())?;
    let poses: Option<Vec<Vec<PartPose>>> = val.as_object_mut()
        .and_then(|o| o.remove("placements"))
        .map(serde_json::from_value).transpose().map_err(|e| e.to_string())?;
    if poses.is_some() && val.get("parts").is_none() {
        return Err("3MF placements require explicit parts".into());
    }
    let (parts, name) = resolve_parts_value(val, true)?;
    export_3mf_assembly(&parts, &name, poses.as_deref())
}

#[unsafe(no_mangle)]
pub extern "C" fn cad_export_3mf_bin(req_ptr: u32, req_len: u32) -> i32 {
    let req = match unsafe { read_str(req_ptr, req_len) } {
        Ok(s) => s,
        Err(e) => return store_err("invalid_req_utf8", &e),
    };
    match export_3mf_request(req) {
        Ok(bytes) => store_bytes(bytes),
        Err(e) => store_err("export_3mf_failed", &e),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn cad_export_obj_bin(req_ptr: u32, req_len: u32) -> i32 {
    let req = match unsafe { read_str(req_ptr, req_len) } {
        Ok(s) => s,
        Err(e) => return store_err("invalid_req_utf8", &e),
    };
    let (mesh, name) = match resolve_solid_mesh(req) {
        Ok(m) => m,
        Err(e) => return store_err("solid_build_failed", &e),
    };
    store_bytes(export_obj_string(&mesh, &name).into_bytes())
}

#[unsafe(no_mangle)]
pub extern "C" fn cad_mesh_pack_bin(req_ptr: u32, req_len: u32) -> i32 {
    let req = match unsafe { read_str(req_ptr, req_len) } {
        Ok(s) => s,
        Err(e) => return store_err("invalid_req_utf8", &e),
    };
    let (mesh, _) = match resolve_solid_mesh(req) {
        Ok(m) => m,
        Err(e) => return store_err("solid_build_failed", &e),
    };
    store_bytes(pack_mesh_binary(&mesh))
}
