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
