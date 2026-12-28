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

use std::alloc::{Layout, alloc, dealloc};
use std::cell::RefCell;
use std::collections::HashMap;
use std::slice;

use cad_geom2d::{
    BoolOp2D, OsnapIndex, OsnapMode, SnapEntity, Vertex2, boolean_polygons_2d,
    offset_polyline_bulge, resolve_self_intersections,
};
use cad_hlr_drafting::{ProjectionView, SheetSvgRequest, emit_sheet_svg, project_hlr_view};
use cad_io::{
    CadDrawing, ShxOutlineRequest, decode_tch_from_dxf_bytes, export_dwg_bytes, export_dxf_string,
    import_dwg_bytes, import_dxf_bytes, outline_shx_text, parse_step_ast,
};
use cad_solid3d::{
    SolidBuildRequest, SolidFeature, SolidMesh, build_solid, evaluate_feature, export_3mf_bytes,
    export_obj_string, export_stl_ascii, export_stl_binary, pack_mesh_binary,
};
use cad_solver::{SketchSolveRequest, solve_sketch};
use serde::Deserialize;
use serde_json::{Value, json};

thread_local! {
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

unsafe fn read_slice<'a>(ptr: u32, len: u32) -> &'a [u8] {
    if len == 0 || ptr == 0 {
        return &[];
    }
    unsafe { slice::from_raw_parts(ptr as *const u8, len as usize) }
}

unsafe fn read_str<'a>(ptr: u32, len: u32) -> Result<&'a str, String> {
    std::str::from_utf8(unsafe { read_slice(ptr, len) }).map_err(|e| format!("invalid UTF-8: {e}"))
}

#[unsafe(no_mangle)]
pub extern "C" fn cad_abi_version() -> u32 {
    1
}

#[unsafe(no_mangle)]
pub extern "C" fn cad_alloc(len: u32) -> u32 {
    if len == 0 {
        return 0;
    }
    let layout = match Layout::from_size_align(len as usize, 8) {
        Ok(l) => l,
        Err(_) => return 0,
    };
    let ptr = unsafe { alloc(layout) };
    ptr as u32
}

#[unsafe(no_mangle)]
pub extern "C" fn cad_dealloc(ptr: u32, len: u32) {
    if ptr == 0 || len == 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len as usize, 8) {
        unsafe { dealloc(ptr as *mut u8, layout) };
    }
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

fn resolve_solid_mesh(req_json: &str) -> Result<(SolidMesh, String), String> {
    let val: Value = serde_json::from_str(req_json).map_err(|e| format!("invalid JSON: {e}"))?;
    let name = val
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("biubiu_part")
        .to_string();
    if let Some(mesh_val) = val.get("mesh") {
        let mesh: SolidMesh =
            serde_json::from_value(mesh_val.clone()).map_err(|e| format!("invalid mesh: {e}"))?;
        return Ok((mesh, name));
    }
    if let Some(feat_val) = val.get("feature") {
        let feat: SolidFeature = serde_json::from_value(feat_val.clone())
            .map_err(|e| format!("invalid feature: {e}"))?;
        return Ok((evaluate_feature(&feat)?, name));
    }
    let feat: SolidFeature =
        serde_json::from_value(val).map_err(|e| format!("expected {{feature}} or {{mesh}}: {e}"))?;
    Ok((evaluate_feature(&feat)?, name))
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
            let dxf = export_dxf_string(&drawing);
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
            let res = project_hlr_view(&mesh, req.view, req.section_point, req.section_normal);
            Ok(json!({ "ok": true, "projection": res }))
        }
        "hlr.emit_svg" => {
            let req: SheetSvgRequest = serde_json::from_str(req_json).map_err(|e| e.to_string())?;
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
    let bytes = unsafe { read_slice(dwg_ptr, dwg_len) };
    match import_dwg_bytes(bytes) {
        Ok(drawing) => store_json_ok(&json!({ "ok": true, "drawing": drawing })),
        Err(e) => store_err("dwg_import_failed", &e),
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
pub extern "C" fn cad_export_stl_bin(req_ptr: u32, req_len: u32, ascii: u32) -> i32 {
    let req = match unsafe { read_str(req_ptr, req_len) } {
        Ok(s) => s,
        Err(e) => return store_err("invalid_req_utf8", &e),
    };
    let (mesh, name) = match resolve_solid_mesh(req) {
        Ok(m) => m,
        Err(e) => return store_err("solid_build_failed", &e),
    };
    if ascii != 0 {
        store_bytes(export_stl_ascii(&mesh, &name).into_bytes())
    } else {
        store_bytes(export_stl_binary(&mesh))
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn cad_export_3mf_bin(req_ptr: u32, req_len: u32) -> i32 {
    let req = match unsafe { read_str(req_ptr, req_len) } {
        Ok(s) => s,
        Err(e) => return store_err("invalid_req_utf8", &e),
    };
    let (mesh, name) = match resolve_solid_mesh(req) {
        Ok(m) => m,
        Err(e) => return store_err("solid_build_failed", &e),
    };
    match export_3mf_bytes(&mesh, &name) {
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
