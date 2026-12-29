// SPDX-License-Identifier: MIT
//! High-throughput 2D binary DWG writer sharing `from_dxf`'s validated boilerplate skeleton
//! (tables, header, classes, named objects dictionary, layouts) while streaming entity
//! objects directly into `AcDb:Objects` with zero DXF tokenization or per-entity heap allocs.

use crate::{DwgError, Version};
use mitcad_dxf::Pair;

/// Compact 2D primitive supported by the high-throughput direct DWG writer.
#[derive(Clone, Debug, PartialEq)]
pub enum FastEntity2D {
    Line {
        layer_idx: u16,
        x1: f64,
        y1: f64,
        x2: f64,
        y2: f64,
    },
    Circle {
        layer_idx: u16,
        cx: f64,
        cy: f64,
        r: f64,
    },
    Arc {
        layer_idx: u16,
        cx: f64,
        cy: f64,
        r: f64,
        start_rad: f64,
        end_rad: f64,
    },
    LwPolyline {
        layer_idx: u16,
        closed: bool,
        /// `[x, y, bulge]` vertices.
        vertices: Vec<[f64; 3]>,
    },
}

/// Compact 2D drawing description accepted by [`write_fast_2d_with_skeleton`].
#[derive(Clone, Debug)]
pub struct FastDrawing2D {
    pub layers: Vec<String>,
    pub entities: Vec<FastEntity2D>,
    pub time: Option<f64>,
}

impl FastDrawing2D {
    pub(crate) fn validate_and_extents(&self) -> Result<Option<([f64; 3], [f64; 3])>, DwgError> {
        let mut min_x = f64::INFINITY;
        let mut min_y = f64::INFINITY;
        let mut max_x = f64::NEG_INFINITY;
        let mut max_y = f64::NEG_INFINITY;
        let mut include = |x: f64, y: f64| {
            if x < min_x {
                min_x = x;
            }
            if y < min_y {
                min_y = y;
            }
            if x > max_x {
                max_x = x;
            }
            if y > max_y {
                max_y = y;
            }
        };
        let layer_len = self.layers.len();
        if layer_len == 0 {
            return Err(DwgError::Unsupported("fast DWG writer requires at least one layer".into()));
        }
        for (i, e) in self.entities.iter().enumerate() {
            match e {
                FastEntity2D::Line { layer_idx, x1, y1, x2, y2 } => {
                    if usize::from(*layer_idx) >= layer_len {
                        return Err(DwgError::Unsupported(format!("entity {i}: invalid layer index {layer_idx}")));
                    }
                    if ![*x1, *y1, *x2, *y2].iter().all(|v| v.is_finite()) {
                        return Err(DwgError::Unsupported(format!("entity {i}: non-finite line coordinate")));
                    }
                    include(*x1, *y1);
                    include(*x2, *y2);
                }
                FastEntity2D::Circle { layer_idx, cx, cy, r } => {
                    if usize::from(*layer_idx) >= layer_len {
                        return Err(DwgError::Unsupported(format!("entity {i}: invalid layer index {layer_idx}")));
                    }
                    if ![*cx, *cy, *r].iter().all(|v| v.is_finite()) || *r <= 0.0 {
                        return Err(DwgError::Unsupported(format!("entity {i}: invalid circle geometry")));
                    }
                    include(*cx - *r, *cy - *r);
                    include(*cx + *r, *cy + *r);
                }
                FastEntity2D::Arc { layer_idx, cx, cy, r, start_rad, end_rad } => {
                    if usize::from(*layer_idx) >= layer_len {
                        return Err(DwgError::Unsupported(format!("entity {i}: invalid layer index {layer_idx}")));
                    }
                    if ![*cx, *cy, *r, *start_rad, *end_rad].iter().all(|v| v.is_finite()) || *r <= 0.0 {
                        return Err(DwgError::Unsupported(format!("entity {i}: invalid arc geometry")));
                    }
                    include(*cx - *r, *cy - *r);
                    include(*cx + *r, *cy + *r);
                }
                FastEntity2D::LwPolyline { layer_idx, vertices, .. } => {
                    if usize::from(*layer_idx) >= layer_len {
                        return Err(DwgError::Unsupported(format!("entity {i}: invalid layer index {layer_idx}")));
                    }
                    if vertices.len() < 2 {
                        return Err(DwgError::Unsupported(format!("entity {i}: polyline needs at least 2 vertices")));
                    }
                    for v in vertices {
                        if !v.iter().all(|c| c.is_finite()) {
                            return Err(DwgError::Unsupported(format!("entity {i}: non-finite polyline vertex")));
                        }
                        include(v[0], v[1]);
                    }
                }
            }
        }
        if min_x <= max_x && min_y <= max_y {
            Ok(Some(([min_x, min_y, 0.0], [max_x, max_y, 0.0])))
        } else {
            Ok(None)
        }
    }
}

/// Writes `drawing` as a binary `.dwg` of `version` using `skeleton_pairs` (a 0-entity DXF
/// produced by `mitcad_drafting::dxf::write_bytes` containing the drawing's layers and units)
/// as the exact template for header, classes, tables, dictionaries, and layouts.
pub fn write_fast_2d_with_skeleton(
    skeleton_pairs: &[Pair],
    drawing: &FastDrawing2D,
    version: Version,
) -> Result<Vec<u8>, DwgError> {
    if !crate::from_dxf::VERSIONS.contains(&version) {
        return Err(DwgError::Unsupported(format!("writing {} drawings", version.name())));
    }
    let extents = drawing.validate_and_extents()?;
    let time = drawing.time.unwrap_or_else(|| {
        #[cfg(not(target_arch = "wasm32"))]
        {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0.0, |t| t.as_secs_f64())
        }
        #[cfg(target_arch = "wasm32")]
        {
            0.0
        }
    });
    crate::from_dxf::write_fast_with_skeleton(skeleton_pairs, drawing, version, extents, time)
}
