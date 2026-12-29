// SPDX-License-Identifier: MIT
//! Clean-room SHX vector stroke font engine built on `mitcad_drafting::shx`.
//!
//! Uses only MIT-licensed clean-room shape fonts in `assets/fonts-shx/`:
//! - `simplex-clean.shp` (from MitCad v0.97.0 `mitcad-lines.shp`, MIT)
//! - `cjk-engineering-clean.shp` (original clean-room CJK engineering strokes, MIT)
//! Zero proprietary Autodesk `.shx` files or copyleft fonts are bundled.

use std::sync::{Arc, OnceLock};

use mitcad_drafting::shx::{
    BigEncoding, ShapeFont, StyleFonts, TextShape, compile_shp, outline_text,
};
use serde::{Deserialize, Serialize};

pub const SIMPLEX_SHP: &str = include_str!("../../../assets/fonts-shx/simplex-clean.shp");
pub const CJK_ENG_SHP: &str = include_str!("../../../assets/fonts-shx/cjk-engineering-clean.shp");

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShxOutlineRequest {
    pub text: String,
    #[serde(default = "default_height")]
    pub height: f64,
    #[serde(default = "default_one")]
    pub width_factor: f64,
    #[serde(default)]
    pub oblique_deg: f64,
    #[serde(default)]
    pub font: Option<String>,
}

fn default_height() -> f64 {
    2.5
}
fn default_one() -> f64 {
    1.0
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShxStrokeSegment {
    pub points: Vec<[f64; 2]>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShxOutlineResult {
    pub strokes: Vec<ShxStrokeSegment>,
    pub width: f64,
    pub height: f64,
    pub missing_glyphs: usize,
    pub font_used: String,
}

static SIMPLEX_FONT: OnceLock<ShapeFont> = OnceLock::new();
static CJK_FONT: OnceLock<ShapeFont> = OnceLock::new();

pub fn simplex_font() -> Result<&'static ShapeFont, String> {
    if let Some(f) = SIMPLEX_FONT.get() {
        return Ok(f);
    }
    let compiled = compile_shp(SIMPLEX_SHP).map_err(|e| format!("simplex-clean.shp: {e}"))?;
    let _ = SIMPLEX_FONT.set(compiled);
    Ok(SIMPLEX_FONT.get().expect("initialized"))
}

pub fn cjk_font() -> Result<&'static ShapeFont, String> {
    if let Some(f) = CJK_FONT.get() {
        return Ok(f);
    }
    let compiled = compile_shp(CJK_ENG_SHP).map_err(|e| format!("cjk-engineering-clean.shp: {e}"))?;
    let _ = CJK_FONT.set(compiled);
    Ok(CJK_FONT.get().expect("initialized"))
}

/// Outlines ASCII, engineering symbols, and CJK characters using clean-room SHX fonts.
pub fn outline_shx_text(req: &ShxOutlineRequest) -> Result<ShxOutlineResult, String> {
    let simplex = simplex_font()?;
    let cjk = cjk_font()?;
    let height = if req.height.is_finite() && req.height > 0.0 {
        req.height
    } else {
        2.5
    };
    let width_factor = if req.width_factor.is_finite() && req.width_factor > 0.0 {
        req.width_factor
    } else {
        1.0
    };
    let oblique_rad = req.oblique_deg.to_radians();

    let mut strokes: Vec<ShxStrokeSegment> = Vec::new();
    let mut cursor_x = 0.0_f64;
    let mut missing = 0_usize;

    let style_simplex = StyleFonts {
        main: Arc::new(simplex.clone()),
        big: None,
        encoding: BigEncoding::Gbk,
    };
    let style_cjk = StyleFonts {
        main: Arc::new(cjk.clone()),
        big: None,
        encoding: BigEncoding::Gbk,
    };

    for ch in req.text.chars() {
        if ch == '\n' {
            continue;
        }
        let code = ch as u32;
        let use_cjk = code > 0x00FF && cjk.shape(code).is_some();
        let style = if use_cjk {
            &style_cjk
        } else if simplex.shape(code).is_some() {
            &style_simplex
        } else if cjk.shape(code).is_some() {
            &style_cjk
        } else {
            // Fallback: draw a crisp CAD missing-glyph box and record missing count.
            missing += 1;
            let w = height * (if code > 0x2000 { 0.9 } else { 0.6 }) * width_factor;
            let h = height;
            let pad = w * 0.1;
            let shear = h * oblique_rad.tan();
            strokes.push(ShxStrokeSegment {
                points: vec![
                    [cursor_x + pad, 0.0],
                    [cursor_x + w - pad, 0.0],
                    [cursor_x + w - pad + shear, h],
                    [cursor_x + pad + shear, h],
                    [cursor_x + pad, 0.0],
                ],
            });
            cursor_x += w * 1.15;
            continue;
        };

        let s = ch.to_string();
        let shape = TextShape {
            height,
            width_factor,
            oblique: oblique_rad,
            backward: false,
            upside_down: false,
            vertical: false,
        };
        let out = outline_text(style, &s, &shape);
        let advance = out.width();
        missing += out.missing;
        for seg in out.strokes {
            let pts: Vec<[f64; 2]> = seg.into_iter().map(|p| [p[0] + cursor_x, p[1]]).collect();
            if pts.len() >= 2 {
                strokes.push(ShxStrokeSegment { points: pts });
            }
        }
        cursor_x += if advance > 0.0 {
            advance
        } else {
            height * 0.6 * width_factor
        };
    }

    Ok(ShxOutlineResult {
        strokes,
        width: cursor_x,
        height,
        missing_glyphs: missing,
        font_used: req
            .font
            .clone()
            .unwrap_or_else(|| "simplex-clean+cjk-engineering-clean".to_string()),
    })
}

/// Measure text advance width in drawing units via clean-room SHX fonts.
pub fn measure_shx_width(text: &str, height: f64, width_factor: f64) -> f64 {
    outline_shx_text(&ShxOutlineRequest {
        text: text.to_string(),
        height,
        width_factor,
        oblique_deg: 0.0,
        font: None,
    })
    .map(|r| r.width)
    .unwrap_or_else(|_| text.chars().count() as f64 * height * 0.65 * width_factor)
}
