// SPDX-License-Identifier: MIT
//! Clean-room TArch (`TCH_*`) DXF proxy group-code decoder.
//!
//! Written strictly from publicly observable DXF group-code layout
//! (0=entity type, 5=handle, 8=layer, 10/20/11/21=points, 40/41/42=thickness/width/height,
//! 1=text label, 62=color). Zero code from any AGPL/GPL repository.

use mitcad_dxf::{Pair, tokenize};
use serde::{Deserialize, Serialize};

use crate::CadImportDiagnostic;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "kind")]
pub enum TchDecodedEntity {
    Wall {
        handle: String,
        layer: String,
        start: [f64; 2],
        end: [f64; 2],
        thickness_mm: f64,
        height_mm: f64,
    },
    Opening {
        handle: String,
        layer: String,
        opening_type: String,
        position: [f64; 2],
        width_mm: f64,
        height_mm: f64,
        angle_rad: f64,
    },
    Column {
        handle: String,
        layer: String,
        center: [f64; 2],
        width_mm: f64,
        depth_mm: f64,
        rotation_rad: f64,
    },
    AxisLabel {
        handle: String,
        layer: String,
        position: [f64; 2],
        label: String,
    },
    Dimension {
        handle: String,
        layer: String,
        p1: [f64; 2],
        p2: [f64; 2],
        text: String,
    },
    ProxyUnknown {
        handle: String,
        layer: String,
        dxf_type: String,
        group_count: usize,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TchDecodeReport {
    pub entities: Vec<TchDecodedEntity>,
    pub diagnostics: Vec<CadImportDiagnostic>,
    pub total_tch_found: usize,
}

fn as_f64(pair: &Pair) -> Option<f64> {
    pair.value.trim().parse::<f64>().ok().filter(|v| v.is_finite())
}

/// Decodes `TCH_*` proxy entities directly from DXF bytes.
pub fn decode_tch_from_dxf_bytes(bytes: &[u8]) -> Result<TchDecodeReport, String> {
    let pairs = tokenize(bytes).map_err(|e| format!("DXF tokenize failed: {e}"))?;
    Ok(decode_tch_from_pairs(&pairs))
}

/// Decodes `TCH_*` proxy entities from pre-tokenized DXF group pairs.
pub fn decode_tch_from_pairs(pairs: &[Pair]) -> TchDecodeReport {
    let mut entities = Vec::new();
    let mut diagnostics = Vec::new();
    let mut total_tch_found = 0usize;

    let mut i = 0;
    while i < pairs.len() {
        if pairs[i].code == 0 {
            let dtype = pairs[i].value.trim().to_ascii_uppercase();
            let mut end = i + 1;
            while end < pairs.len() && pairs[end].code != 0 {
                end += 1;
            }
            if dtype.starts_with("TCH_") {
                total_tch_found += 1;
                let slice = &pairs[i + 1..end];
                let mut handle = String::new();
                let mut layer = "0".to_string();
                let mut x10 = 0.0_f64;
                let mut y20 = 0.0_f64;
                let mut x11 = 0.0_f64;
                let mut y21 = 0.0_f64;
                let mut has_11 = false;
                let mut v40 = 0.0_f64;
                let mut v41 = 0.0_f64;
                let mut v42 = 0.0_f64;
                let mut angle_deg = 0.0_f64;
                let mut text = String::new();

                for p in slice {
                    match p.code {
                        5 => handle = p.value.trim().to_string(),
                        8 => layer = p.value.trim().to_string(),
                        10 => {
                            if let Some(v) = as_f64(p) {
                                x10 = v;
                            }
                        }
                        20 => {
                            if let Some(v) = as_f64(p) {
                                y20 = v;
                            }
                        }
                        11 => {
                            if let Some(v) = as_f64(p) {
                                x11 = v;
                                has_11 = true;
                            }
                        }
                        21 => {
                            if let Some(v) = as_f64(p) {
                                y21 = v;
                            }
                        }
                        40 => {
                            if let Some(v) = as_f64(p) {
                                v40 = v;
                            }
                        }
                        41 => {
                            if let Some(v) = as_f64(p) {
                                v41 = v;
                            }
                        }
                        42 => {
                            if let Some(v) = as_f64(p) {
                                v42 = v;
                            }
                        }
                        50 => {
                            if let Some(v) = as_f64(p) {
                                angle_deg = v;
                            }
                        }
                        1 => text = p.value.trim().to_string(),
                        _ => {}
                    }
                }

                let decoded = match dtype.as_str() {
                    "TCH_WALL" => TchDecodedEntity::Wall {
                        handle: handle.clone(),
                        layer: layer.clone(),
                        start: [x10, y20],
                        end: if has_11 { [x11, y21] } else { [x10 + v40, y20] },
                        thickness_mm: if v41 > 0.0 { v41 } else if v40 > 0.0 && has_11 { v40 } else { 200.0 },
                        height_mm: if v42 > 0.0 { v42 } else { 2800.0 },
                    },
                    "TCH_OPENING" | "TCH_DOOR" | "TCH_WINDOW" => TchDecodedEntity::Opening {
                        handle: handle.clone(),
                        layer: layer.clone(),
                        opening_type: dtype.clone(),
                        position: [x10, y20],
                        width_mm: if v40 > 0.0 { v40 } else { 900.0 },
                        height_mm: if v41 > 0.0 { v41 } else { 2100.0 },
                        angle_rad: angle_deg.to_radians(),
                    },
                    "TCH_COLUMN" => TchDecodedEntity::Column {
                        handle: handle.clone(),
                        layer: layer.clone(),
                        center: [x10, y20],
                        width_mm: if v40 > 0.0 { v40 } else { 400.0 },
                        depth_mm: if v41 > 0.0 { v41 } else if v40 > 0.0 { v40 } else { 400.0 },
                        rotation_rad: angle_deg.to_radians(),
                    },
                    "TCH_AXIS_LABEL" | "TCH_MULTILABEL" => TchDecodedEntity::AxisLabel {
                        handle: handle.clone(),
                        layer: layer.clone(),
                        position: [x10, y20],
                        label: text,
                    },
                    "TCH_DIMENSION" | "TCH_DIMENSION2" => TchDecodedEntity::Dimension {
                        handle: handle.clone(),
                        layer: layer.clone(),
                        p1: [x10, y20],
                        p2: [x11, y21],
                        text,
                    },
                    _ => {
                        diagnostics.push(CadImportDiagnostic {
                            severity: "warning".to_string(),
                            code: "tch_proxy_unmapped".to_string(),
                            i18n_key: "cad.diag.tchProxyUnmapped".to_string(),
                            handle: if handle.is_empty() { None } else { Some(handle.clone()) },
                            entity_type: Some(dtype.clone()),
                            layer: Some(layer.clone()),
                            message: format!(
                                "TArch entity {dtype} (handle={handle}) kept as proxy metadata; proprietary internal blob requires ODA/DXF explosion."
                            ),
                        });
                        TchDecodedEntity::ProxyUnknown {
                            handle,
                            layer,
                            dxf_type: dtype,
                            group_count: slice.len(),
                        }
                    }
                };
                entities.push(decoded);
            }
            i = end;
        } else {
            i += 1;
        }
    }

    TchDecodeReport {
        entities,
        diagnostics,
        total_tch_found,
    }
}
