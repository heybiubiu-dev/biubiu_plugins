// SPDX-License-Identifier: MIT
//! `cad-io`: Bidirectional DWG (R13-R2018 read, R2000-R2018 write), modern DXF,
//! clean-room SHX vector glyph engine, clean-room TArch `TCH_*` group-code decoder,
//! structured import diagnostics, and pure-Rust ISO 10303-21 STEP AST parser.

pub mod convert;
pub mod dwg_edit;
pub mod dwg_line;
mod dwg_pages;
pub mod shx;
pub mod step_ast;
pub mod tch;

use mitcad_drafting::dwg as mit_dwg;
use mitcad_drafting::dxf::{self as mit_dxf, DxfVersion, WriteOptions};
use mitcad_dwg::Version as DwgVersion;
use serde::{Deserialize, Serialize};

pub use convert::{
    CadBlockDef, CadDrawing, CadEntity, CadLayer, CadVertex, cad_drawing_to_drafting,
    drafting_to_cad_drawing,
};
pub use shx::{ShxOutlineRequest, ShxOutlineResult, ShxStrokeSegment, measure_shx_width, outline_shx_text};
pub use step_ast::{StepAstDocument, StepEntity, StepHeader, StepValue, parse_step_ast};
pub use tch::{TchDecodeReport, TchDecodedEntity, decode_tch_from_dxf_bytes, decode_tch_from_pairs};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CadImportDiagnostic {
    pub severity: String,
    pub code: String,
    pub i18n_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entity_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layer: Option<String>,
    pub message: String,
}

/// Imports a binary `.dwg` file (R13-R2018) via pure-Rust MIT `mitcad-dwg` + `mitcad-drafting`.
pub fn import_dwg_bytes(bytes: &[u8]) -> Result<CadDrawing, String> {
    let read = mit_dwg::read(bytes)?;
    let mut diagnostics = Vec::new();
    for (kind, count) in &read.dxf.not_read {
        diagnostics.push(CadImportDiagnostic {
            severity: "warning".to_string(),
            code: "dwg_entity_not_read".to_string(),
            i18n_key: "cad.diag.dwgEntityNotRead".to_string(),
            handle: None,
            entity_type: Some(kind.clone()),
            layer: None,
            message: format!("{count} {kind} entity/entities could not be decoded into 2D geometry."),
        });
    }
    for defect in &read.dxf.defects {
        diagnostics.push(CadImportDiagnostic {
            severity: "warning".to_string(),
            code: "dwg_defect".to_string(),
            i18n_key: "cad.diag.dwgDefect".to_string(),
            // Per `mitcad_drafting::dwg::DwgRead`: in DWG reads `defect.line` carries the object handle.
            handle: Some(format!("{:X}", defect.line)),
            entity_type: None,
            layer: None,
            message: defect.reason.clone(),
        });
    }
    if read.proxies > 0 {
        diagnostics.push(CadImportDiagnostic {
            severity: "info".to_string(),
            code: "dwg_proxy_graphics".to_string(),
            i18n_key: "cad.diag.dwgProxyGraphics".to_string(),
            handle: None,
            entity_type: Some("ACAD_PROXY_ENTITY".to_string()),
            layer: None,
            message: format!("{} entity/entities represented via proxy graphics.", read.proxies),
        });
    }
    for (kind, count) in &read.kept {
        diagnostics.push(CadImportDiagnostic {
            severity: "info".to_string(),
            code: "dwg_kept_raw".to_string(),
            i18n_key: "cad.diag.dwgKeptRaw".to_string(),
            handle: None,
            entity_type: Some(kind.clone()),
            layer: None,
            message: format!("{count} {kind} object(s) preserved raw for lossless round-trip."),
        });
    }
    Ok(drafting_to_cad_drawing(
        &read.dxf.drafting,
        read.version.id().to_string(),
        diagnostics,
    ))
}

/// Parses version code (2000, 2004, 2007, 2010, 2013, 2018) to `mitcad_dwg::Version`.
pub fn parse_dwg_write_version(ver_code: u32) -> DwgVersion {
    match ver_code {
        2004 => DwgVersion::R2004,
        2007 => DwgVersion::R2007,
        2010 => DwgVersion::R2010,
        2013 => DwgVersion::R2013,
        2018 => DwgVersion::R2018,
        _ => DwgVersion::R2000,
    }
}

/// Exports a `CadDrawing` to binary `.dwg` (R2000-R2018).
pub fn export_dwg_bytes(drawing: &CadDrawing, ver_code: u32) -> Result<Vec<u8>, String> {
    let drafting = cad_drawing_to_drafting(drawing)?;
    let version = parse_dwg_write_version(ver_code);
    let opts = WriteOptions::default();
    let written = mit_dwg::write(&drafting, &opts, Some(version))?;
    if !written.left_out.is_empty() {
        return Err(format!("DWG writer omitted entities: {:?}", written.left_out));
    }
    Ok(written.bytes)
}

/// Decodes a compact `CDWG` v1 binary stream and writes a binary `.dwg` (R2000-R2018)
/// directly via `mitcad_dwg::fast_write` without JSON parsing or DXF tokenization of entities.
pub fn export_dwg_packed_bytes(packed: &[u8], ver_code: u32) -> Result<Vec<u8>, String> {
    use mitcad_drafting::handle::Handle;
    use mitcad_drafting::space::Drafting;
    use mitcad_drafting::tables::Layer;
    use mitcad_dwg::fast_write::{FastDrawing2D, FastEntity2D, write_fast_2d_with_skeleton};

    let mut pos = 0usize;
    let take = |pos: &mut usize, n: usize| -> Result<&[u8], String> {
        let end = pos.checked_add(n).ok_or_else(|| "packed DWG stream overflow".to_string())?;
        let slice = packed
            .get(*pos..end)
            .ok_or_else(|| "packed DWG stream truncated".to_string())?;
        *pos = end;
        Ok(slice)
    };
    let read_u8 = |pos: &mut usize| -> Result<u8, String> { Ok(take(pos, 1)?[0]) };
    let read_u16 = |pos: &mut usize| -> Result<u16, String> {
        let b = take(pos, 2)?;
        Ok(u16::from_le_bytes([b[0], b[1]]))
    };
    let read_u32 = |pos: &mut usize| -> Result<u32, String> {
        let b = take(pos, 4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    };
    let read_f64 = |pos: &mut usize| -> Result<f64, String> {
        let b = take(pos, 8)?;
        let v = f64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]);
        if !v.is_finite() {
            return Err("non-finite coordinate in packed DWG stream".into());
        }
        Ok(v)
    };

    if take(&mut pos, 4)? != b"CDWG" {
        return Err("invalid CDWG magic header".into());
    }
    let format_ver = read_u32(&mut pos)?;
    if format_ver != 1 {
        return Err(format!("unsupported CDWG format version {format_ver}"));
    }
    let unit_code = read_u8(&mut pos)?;
    let layer_count = read_u32(&mut pos)? as usize;
    if layer_count == 0 || layer_count > 65_535 {
        return Err(format!("invalid CDWG layer count {layer_count}"));
    }
    let mut layers = Vec::with_capacity(layer_count);
    for _ in 0..layer_count {
        let len = read_u16(&mut pos)? as usize;
        let raw = take(&mut pos, len)?;
        let name = std::str::from_utf8(raw)
            .map_err(|e| format!("invalid layer UTF-8 in CDWG: {e}"))?
            .to_string();
        layers.push(name);
    }
    let entity_count = read_u32(&mut pos)? as usize;
    if entity_count > 2_000_000 {
        return Err(format!("CDWG entity count {entity_count} exceeds safety cap"));
    }
    let mut entities = Vec::with_capacity(entity_count);
    for _ in 0..entity_count {
        let tag = read_u8(&mut pos)?;
        let layer_idx = read_u16(&mut pos)?;
        if usize::from(layer_idx) >= layer_count {
            return Err(format!("CDWG entity references invalid layer index {layer_idx}"));
        }
        let ent = match tag {
            1 => FastEntity2D::Line {
                layer_idx,
                x1: read_f64(&mut pos)?,
                y1: read_f64(&mut pos)?,
                x2: read_f64(&mut pos)?,
                y2: read_f64(&mut pos)?,
            },
            2 => {
                let cx = read_f64(&mut pos)?;
                let cy = read_f64(&mut pos)?;
                let r = read_f64(&mut pos)?;
                if r <= 0.0 {
                    return Err("CDWG circle radius must be positive".into());
                }
                FastEntity2D::Circle { layer_idx, cx, cy, r }
            }
            3 => {
                let cx = read_f64(&mut pos)?;
                let cy = read_f64(&mut pos)?;
                let r = read_f64(&mut pos)?;
                let start_rad = read_f64(&mut pos)?;
                let end_rad = read_f64(&mut pos)?;
                if r <= 0.0 {
                    return Err("CDWG arc radius must be positive".into());
                }
                FastEntity2D::Arc { layer_idx, cx, cy, r, start_rad, end_rad }
            }
            4 => {
                let closed = match read_u8(&mut pos)? {
                    0 => false,
                    1 => true,
                    other => return Err(format!("invalid CDWG polyline closed flag {other}")),
                };
                let vert_count = read_u32(&mut pos)? as usize;
                if vert_count < 2 || vert_count > 100_000 {
                    return Err(format!("invalid CDWG polyline vertex count {vert_count}"));
                }
                let mut vertices = Vec::with_capacity(vert_count);
                for _ in 0..vert_count {
                    let x = read_f64(&mut pos)?;
                    let y = read_f64(&mut pos)?;
                    let bulge = read_f64(&mut pos)?;
                    vertices.push([x, y, bulge]);
                }
                FastEntity2D::LwPolyline { layer_idx, closed, vertices }
            }
            other => return Err(format!("unknown CDWG entity tag {other}")),
        };
        entities.push(ent);
    }
    if pos != packed.len() {
        return Err(format!("trailing bytes in CDWG stream ({} unused)", packed.len() - pos));
    }

    let version = parse_dwg_write_version(ver_code);
    let form = DxfVersion::of_code(version.id())
        .ok_or_else(|| format!("{} drawings are not written", version.name()))?;
    let unit_name = match unit_code {
        1 => "inches",
        2 => "feet",
        4 => "millimeters",
        5 => "centimeters",
        6 => "meters",
        _ => "unitless",
    };
    let mut skeleton = Drafting::new();
    if let Some(u) = mitcad_drafting::units::unit_by_name(unit_name) {
        skeleton.header_mut().units.unit = u;
    }
    for name in &layers {
        if name.eq_ignore_ascii_case("0") {
            continue;
        }
        let exists = skeleton.tables.layers.iter().any(|l| l.name.eq_ignore_ascii_case(name));
        if !exists {
            let handle = skeleton.next_handle();
            let layer = Layer {
                handle,
                name: name.clone(),
                color: mitcad_drafting::entity::Color::Index(7),
                linetype: Handle::NONE,
                lineweight: mitcad_drafting::Lineweight::Default,
                alpha: None,
                off: false,
                frozen: false,
                locked: false,
                plot: true,
                description: String::new(),
                plot_style: Handle::NONE,
                attached: Default::default(),
            };
            skeleton.tables_mut().layers.insert(layer);
        }
    }
    let opts = WriteOptions { version: Some(form), ..Default::default() };
    let text = mit_dxf::write_bytes(&skeleton, &opts);
    let pairs = mitcad_dxf::tokenize(&text).map_err(|e| e.to_string())?;
    let fast_drawing = FastDrawing2D { layers, entities, time: None };
    write_fast_2d_with_skeleton(&pairs, &fast_drawing, version).map_err(|e| e.to_string())
}

/// Imports an ASCII DXF file (modern entities incl. LWPOLYLINE bulge, ELLIPSE, SPLINE, HATCH, BLOCK/INSERT, DIMENSION, TEXT/MTEXT).
pub fn import_dxf_bytes(bytes: &[u8]) -> Result<CadDrawing, String> {
    let read = mit_dxf::read(bytes)?;
    let mut diagnostics = Vec::new();
    for (kind, count) in &read.not_read {
        diagnostics.push(CadImportDiagnostic {
            severity: "warning".to_string(),
            code: "dxf_entity_not_read".to_string(),
            i18n_key: "cad.diag.dxfEntityNotRead".to_string(),
            handle: None,
            entity_type: Some(kind.clone()),
            layer: None,
            message: format!("{count} {kind} entity/entities skipped by 2D DXF reader."),
        });
    }
    for defect in &read.defects {
        diagnostics.push(CadImportDiagnostic {
            severity: "warning".to_string(),
            code: "dxf_defect".to_string(),
            i18n_key: "cad.diag.dxfDefect".to_string(),
            handle: None,
            entity_type: None,
            layer: None,
            message: format!("line {}: {}", defect.line, defect.reason),
        });
    }
    for w in &read.warnings {
        diagnostics.push(CadImportDiagnostic {
            severity: "info".to_string(),
            code: "dxf_warning".to_string(),
            i18n_key: "cad.diag.dxfWarning".to_string(),
            handle: None,
            entity_type: None,
            layer: None,
            message: w.clone(),
        });
    }
    // Also surface clean-room TCH_* proxy decoding hints when present.
    let tch_report = decode_tch_from_dxf_bytes(bytes).ok();
    if let Some(tr) = tch_report
        && tr.total_tch_found > 0
    {
        diagnostics.extend(tr.diagnostics);
    }
    let ver = mit_dxf::version(&read.drafting);
    Ok(drafting_to_cad_drawing(&read.drafting, ver, diagnostics))
}

/// Exports a `CadDrawing` to modern DXF text (AC1032 / R2018).
pub fn export_dxf_string(drawing: &CadDrawing) -> Result<String, String> {
    let drafting = cad_drawing_to_drafting(drawing)?;
    let mut opts = WriteOptions::default();
    opts.version = Some(DxfVersion::R2018);
    Ok(mit_dxf::write(&drafting, &opts))
}
