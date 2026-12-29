// SPDX-License-Identifier: MIT
//! Bidirectional conversion between `mitcad_drafting::Drafting` and our clean
//! portable JSON `CadDrawing` model, preserving diagnostics for unsupported entities.

use std::collections::BTreeMap;

use mitcad_drafting::entity::{
    Arc as MitArc, Circle as MitCircle, Color as MitColor, Common, DimKind, Dimension as MitDim,
    Ellipse as MitEllipse, Entity, EntityKind, Hatch as MitHatch, Boundary, HatchEdge,
    Insert as MitInsert, Line as MitLine, MText as MitMText, Polyline as MitPolyline,
    Spline as MitSpline, Text as MitText, Vertex as MitVertex,
};
use mitcad_drafting::handle::Handle;
use mitcad_drafting::space::Drafting;
use mitcad_drafting::tables::{Layer, TableEntry};
use serde::{Deserialize, Serialize};

use crate::CadImportDiagnostic;
use crate::shx::measure_shx_width;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CadVertex {
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub bulge: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "type")]
pub enum CadEntity {
    Line {
        handle: String,
        layer: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        start: [f64; 2],
        end: [f64; 2],
    },
    Arc {
        handle: String,
        layer: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        center: [f64; 2],
        radius: f64,
        start_angle: f64,
        end_angle: f64,
    },
    Circle {
        handle: String,
        layer: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        center: [f64; 2],
        radius: f64,
    },
    LwPolyline {
        handle: String,
        layer: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        vertices: Vec<CadVertex>,
        closed: bool,
        #[serde(default)]
        width: f64,
    },
    Ellipse {
        handle: String,
        layer: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        center: [f64; 2],
        major_axis: [f64; 2],
        ratio: f64,
        start_param: f64,
        end_param: f64,
    },
    Spline {
        handle: String,
        layer: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        degree: u32,
        knots: Vec<f64>,
        control_points: Vec<[f64; 2]>,
        #[serde(default)]
        weights: Vec<f64>,
        closed: bool,
    },
    Hatch {
        handle: String,
        layer: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        pattern: String,
        solid: bool,
        scale: f64,
        angle: f64,
        loops: Vec<Vec<CadVertex>>,
    },
    Insert {
        handle: String,
        layer: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        block_name: String,
        position: [f64; 2],
        scale: [f64; 2],
        rotation: f64,
    },
    Dimension {
        handle: String,
        layer: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        dim_kind: String,
        #[serde(default)]
        ordinate_x: bool,
        #[serde(default)]
        rotation: f64,
        definition: [f64; 2],
        text_at: [f64; 2],
        #[serde(default, skip_serializing_if = "Option::is_none")]
        p13: Option<[f64; 2]>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        p14: Option<[f64; 2]>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        p15: Option<[f64; 2]>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        p16: Option<[f64; 2]>,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        measurement: Option<f64>,
    },
    Text {
        handle: String,
        layer: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        position: [f64; 2],
        height: f64,
        text: String,
        rotation: f64,
        width_factor: f64,
        #[serde(default)]
        shx_width: f64,
        #[serde(default)]
        flags: u16,
    },
    MText {
        handle: String,
        layer: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        position: [f64; 2],
        height: f64,
        width: f64,
        text: String,
        rotation: f64,
        #[serde(default)]
        shx_width: f64,
    },
    Unknown {
        handle: String,
        layer: String,
        dxf_type: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CadLayer {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color_hex: Option<String>,
    #[serde(default)]
    pub frozen: bool,
    #[serde(default)]
    pub locked: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CadBlockDef {
    pub name: String,
    pub entity_count: usize,
    #[serde(default)]
    pub base: [f64; 2],
    #[serde(default)]
    pub entities: Vec<CadEntity>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CadDrawing {
    pub version: String,
    pub units: String,
    pub layers: Vec<CadLayer>,
    pub blocks: Vec<CadBlockDef>,
    pub entities: Vec<CadEntity>,
    pub diagnostics: Vec<CadImportDiagnostic>,
    pub entity_counts: BTreeMap<String, usize>,
}

fn color_to_hex(c: &MitColor) -> Option<String> {
    match c {
        MitColor::Rgb([r, g, b]) => Some(format!("#{:02X}{:02X}{:02X}", r, g, b)),
        MitColor::Index(idx) => {
            let [r, g, b] = mitcad_dwg::objects::aci_rgb(*idx);
            Some(format!("#{:02X}{:02X}{:02X}", r, g, b))
        }
        _ => None,
    }
}

fn parse_hex_color(hex: &str) -> Option<MitColor> {
    let s = hex.trim().trim_start_matches('#');
    if s.len() != 6 || !s.is_ascii() {
        return None;
    }
    let r = u8::from_str_radix(&s[0..2], 16).ok()?;
    let g = u8::from_str_radix(&s[2..4], 16).ok()?;
    let b = u8::from_str_radix(&s[4..6], 16).ok()?;
    Some(MitColor::Rgb([r, g, b]))
}

fn handle_hex(h: Handle) -> String {
    format!("{:X}", h.0)
}

fn layer_name(d: &Drafting, h: Handle) -> String {
    d.tables
        .layers
        .get(h)
        .map(|l| l.name.clone())
        .unwrap_or_else(|| "0".to_string())
}

fn block_name(d: &Drafting, h: Handle) -> String {
    d.tables
        .blocks
        .get(h)
        .map(|b| b.name.clone())
        .unwrap_or_else(|| format!("BLK_{:X}", h.0))
}

fn hatch_loop_vertices(boundary: &Boundary) -> Vec<CadVertex> {
    match boundary {
        Boundary::Polyline { vertices, .. } => vertices
            .iter()
            .map(|v| CadVertex {
                x: v.at[0],
                y: v.at[1],
                bulge: v.bulge,
            })
            .collect(),
        Boundary::Edges { edges } => {
            let mut out = Vec::new();
            for e in edges {
                match e {
                    HatchEdge::Line { start, end } => {
                        if out.is_empty() {
                            out.push(CadVertex {
                                x: start[0],
                                y: start[1],
                                bulge: 0.0,
                            });
                        }
                        out.push(CadVertex {
                            x: end[0],
                            y: end[1],
                            bulge: 0.0,
                        });
                    }
                    HatchEdge::Arc {
                        center,
                        radius,
                        start_angle,
                        end_angle,
                        ccw,
                    } => {
                        let sweep = if *ccw {
                            let mut s = end_angle - start_angle;
                            while s <= 0.0 {
                                s += std::f64::consts::TAU;
                            }
                            s
                        } else {
                            let mut s = start_angle - end_angle;
                            while s <= 0.0 {
                                s += std::f64::consts::TAU;
                            }
                            -s
                        };
                        let bulge = (sweep * 0.25).tan();
                        let sx = center[0] + radius * start_angle.cos();
                        let sy = center[1] + radius * start_angle.sin();
                        let ex = center[0] + radius * end_angle.cos();
                        let ey = center[1] + radius * end_angle.sin();
                        out.push(CadVertex {
                            x: sx,
                            y: sy,
                            bulge,
                        });
                        out.push(CadVertex {
                            x: ex,
                            y: ey,
                            bulge: 0.0,
                        });
                    }
                    HatchEdge::Ellipse { center, major_axis, ratio, start, end, .. } => {
                        let a = (major_axis[0] * major_axis[0] + major_axis[1] * major_axis[1]).sqrt();
                        let b = a * ratio;
                        let rot = major_axis[1].atan2(major_axis[0]);
                        let steps = 16;
                        for k in 0..=steps {
                            let t = start + (end - start) * (k as f64 / steps as f64);
                            let lx = a * t.cos();
                            let ly = b * t.sin();
                            let wx = center[0] + lx * rot.cos() - ly * rot.sin();
                            let wy = center[1] + lx * rot.sin() + ly * rot.cos();
                            out.push(CadVertex {
                                x: wx,
                                y: wy,
                                bulge: 0.0,
                            });
                        }
                    }
                    HatchEdge::Spline { control, .. } => {
                        for pt in control {
                            out.push(CadVertex {
                                x: pt[0],
                                y: pt[1],
                                bulge: 0.0,
                            });
                        }
                    }
                }
            }
            out
        }
    }
}

pub fn drafting_to_cad_drawing(
    d: &Drafting,
    version_label: String,
    mut diagnostics: Vec<CadImportDiagnostic>,
) -> CadDrawing {
    let layers: Vec<CadLayer> = d
        .tables
        .layers
        .iter()
        .map(|l| CadLayer {
            name: l.name.clone(),
            color_hex: color_to_hex(&l.color),
            frozen: l.frozen,
            locked: l.locked,
        })
        .collect();

    let mut entity_counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut map_entity = |e: &Entity| {
        let h = handle_hex(e.handle);
        let layer = layer_name(d, e.common.layer);
        let color = color_to_hex(&e.common.color);
        match &e.kind {
            EntityKind::Line(l) => CadEntity::Line {
                handle: h,
                layer,
                color,
                start: l.start,
                end: l.end,
            },
            EntityKind::Arc(a) => CadEntity::Arc {
                handle: h,
                layer,
                color,
                center: a.center,
                radius: a.radius,
                start_angle: a.start_angle,
                end_angle: a.end_angle,
            },
            EntityKind::Circle(c) => CadEntity::Circle {
                handle: h,
                layer,
                color,
                center: c.center,
                radius: c.radius,
            },
            EntityKind::Polyline(p) => CadEntity::LwPolyline {
                handle: h,
                layer,
                color,
                vertices: p
                    .vertices
                    .iter()
                    .map(|v| CadVertex {
                        x: v.at[0],
                        y: v.at[1],
                        bulge: v.bulge,
                    })
                    .collect(),
                closed: p.closed,
                width: p.width,
            },
            EntityKind::Ellipse(el) => CadEntity::Ellipse {
                handle: h,
                layer,
                color,
                center: el.center,
                major_axis: el.major_axis,
                ratio: el.ratio,
                start_param: el.start,
                end_param: el.end,
            },
            EntityKind::Spline(sp) => CadEntity::Spline {
                handle: h,
                layer,
                color,
                degree: sp.degree,
                knots: sp.knots.clone(),
                control_points: sp.control.clone(),
                weights: sp.weights.clone(),
                closed: sp.closed,
            },
            EntityKind::Hatch(ht) => CadEntity::Hatch {
                handle: h,
                layer,
                color,
                pattern: ht.pattern.clone(),
                solid: ht.solid,
                scale: ht.scale,
                angle: ht.angle,
                loops: ht.loops.iter().map(|lp| hatch_loop_vertices(&lp.boundary)).collect(),
            },
            EntityKind::Insert(ins) => CadEntity::Insert {
                handle: h,
                layer,
                color,
                block_name: block_name(d, ins.block),
                position: ins.at,
                scale: ins.scale,
                rotation: ins.rotation,
            },
            EntityKind::Dimension(dm) => CadEntity::Dimension {
                handle: h,
                layer,
                color,
                dim_kind: format!("{:?}", dm.kind).to_ascii_lowercase(),
                ordinate_x: dm.ordinate_x,
                // For ordinates, the UCS is stored as the negative horizontal
                // direction (DXF 51, degrees), not a linear dimension angle (50).
                rotation: if dm.kind == DimKind::Ordinate {
                    dm.extra.iter().find(|g| g.0 == 51)
                        .and_then(|g| g.1.trim().parse::<f64>().ok())
                        .filter(|angle| angle.is_finite())
                        .map_or(dm.rotation, |degrees| -degrees.to_radians())
                } else {
                    dm.rotation
                },
                definition: dm.definition,
                text_at: dm.text_at,
                p13: dm.p13,
                p14: dm.p14,
                p15: dm.p15,
                p16: dm.p16,
                text: dm.text.clone(),
                measurement: dm.measurement,
            },
            EntityKind::Text(t) => CadEntity::Text {
                handle: h,
                layer,
                color,
                position: t.at,
                height: t.height,
                shx_width: measure_shx_width(&t.text, t.height, t.width_factor),
                text: t.text.clone(),
                rotation: t.rotation,
                flags: t.flags.into(),
                width_factor: t.width_factor,
            },
            EntityKind::MText(mt) => CadEntity::MText {
                handle: h,
                layer,
                color,
                position: mt.at,
                height: mt.height,
                width: mt.width,
                shx_width: measure_shx_width(&mt.text, mt.height, 1.0),
                text: mt.text.clone(),
                rotation: mt.rotation,
            },
            other => {
                let dxf_type = other.dxf_name().to_string();
                diagnostics.push(CadImportDiagnostic {
                    severity: "warning".to_string(),
                    code: "unsupported_entity".to_string(),
                    i18n_key: "cad.diag.unsupportedEntity".to_string(),
                    handle: Some(h.clone()),
                    entity_type: Some(dxf_type.clone()),
                    layer: Some(layer.clone()),
                    message: format!(
                        "Entity {dxf_type} (handle={h}) on layer '{layer}' is preserved as unsupported diagnostic metadata."
                    ),
                });
                CadEntity::Unknown {
                    handle: h,
                    layer,
                    dxf_type,
                }
            }
        }
    };
    let blocks = d.tables.blocks.iter().map(|b| CadBlockDef {
        name: b.name.clone(),
        entity_count: b.entities.len(),
        base: b.base,
        entities: b.entities.iter().map(|e| map_entity(e)).collect(),
    }).collect();
    let entities = d.model.iter().map(|e| {
        *entity_counts.entry(e.kind.dxf_name().to_string()).or_default() += 1;
        map_entity(e)
    }).collect();

    CadDrawing {
        version: version_label,
        units: mitcad_drafting::units::unit_name(d.header.units.unit).to_string(),
        layers,
        blocks,
        entities,
        diagnostics,
        entity_counts,
    }
}

fn ensure_layer(
    d: &mut Drafting,
    layer_exact: &mut std::collections::HashMap<String, Handle>,
    layer_lower: &mut std::collections::HashMap<String, Handle>,
    name: &str,
    color_hex: Option<&str>,
) -> Handle {
    if let Some(&h) = layer_exact.get(name) {
        return h;
    }
    let lower = name.to_lowercase();
    if let Some(&h) = layer_lower.get(&lower) {
        layer_exact.insert(name.to_string(), h);
        return h;
    }
    let handle = d.next_handle();
    let mut layer = Layer {
        handle,
        name: name.to_string(),
        color: MitColor::Index(7),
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
    if let Some(c) = color_hex.and_then(parse_hex_color) {
        layer.color = c;
    }
    d.tables_mut().layers.insert(layer);
    layer_exact.insert(name.to_string(), handle);
    layer_lower.insert(lower, handle);
    handle
}

fn make_common(
    d: &mut Drafting,
    layer_exact: &mut std::collections::HashMap<String, Handle>,
    layer_lower: &mut std::collections::HashMap<String, Handle>,
    layer_name: &str,
    color_hex: Option<&str>,
) -> Common {
    let lh = ensure_layer(d, layer_exact, layer_lower, layer_name, color_hex);
    let mut common = Common::on(lh);
    if let Some(c) = color_hex.and_then(parse_hex_color) {
        common.color = c;
    }
    common
}

fn parse_dim_kind(s: &str) -> DimKind {
    match s.to_ascii_lowercase().as_str() {
        "aligned" => DimKind::Aligned,
        "angular" => DimKind::Angular,
        "diameter" => DimKind::Diameter,
        "radius" => DimKind::Radius,
        "angular3point" => DimKind::Angular3Point,
        "ordinate" => DimKind::Ordinate,
        _ => DimKind::Linear,
    }
}

pub fn cad_drawing_to_drafting(drawing: &CadDrawing) -> Result<Drafting, String> {
    let mut d = Drafting::new();
    let unit = match drawing.units.as_str() {
        "mm" => "millimeters",
        "cm" => "centimeters",
        "m" => "meters",
        "in" => "inches",
        other => other,
    };
    d.header_mut().units.unit = mitcad_drafting::units::unit_by_name(unit)
        .ok_or_else(|| format!("unsupported drawing unit '{unit}'"))?;
    let default_text_style = d
        .tables
        .text_styles
        .iter()
        .next()
        .map(TableEntry::handle)
        .unwrap_or(Handle(1));
    let default_dim_style = d
        .tables
        .dim_styles
        .iter()
        .next()
        .map(TableEntry::handle)
        .unwrap_or(Handle(1));

    // Seed O(1) layer lookup maps (case-insensitive per DXF rules, exact-case fast path).
    let mut layer_exact = std::collections::HashMap::<String, Handle>::with_capacity(drawing.layers.len() + 4);
    let mut layer_lower = std::collections::HashMap::<String, Handle>::with_capacity(drawing.layers.len() + 4);
    for existing in d.tables.layers.iter() {
        layer_exact.insert(existing.name.clone(), existing.handle);
        layer_lower.insert(existing.name.to_lowercase(), existing.handle);
    }

    for l in &drawing.layers {
        let lh = ensure_layer(&mut d, &mut layer_exact, &mut layer_lower, &l.name, l.color_hex.as_deref());
        if let Some(entry) = d.tables_mut().layers.get_mut(lh) {
            if let Some(color) = l.color_hex.as_deref().and_then(parse_hex_color) {
                entry.color = color;
            }
            entry.frozen = l.frozen;
            entry.locked = l.locked;
        }
    }

    // Reserve every handle before resolving nested INSERTs, including forward references.
    let mut block_handles = std::collections::HashMap::with_capacity(drawing.blocks.len());
    for block in &drawing.blocks {
        if block.entities.len() != block.entity_count {
            return Err(format!("incomplete block definition '{}'", block.name));
        }
        let handle = d.next_handle();
        d.tables_mut().blocks.insert(mitcad_drafting::tables::BlockDef::new(handle, &block.name, block.base));
        if block_handles.insert(block.name.as_str(), handle).is_some() {
            return Err(format!("duplicate block definition '{}'", block.name));
        }
    }
    for block in &drawing.blocks {
        let handle = block_handles[block.name.as_str()];
        let contents = build_entity_store(
            &mut d,
            &mut layer_exact,
            &mut layer_lower,
            &block_handles,
            &block.entities,
            default_text_style,
            default_dim_style,
        )?;
        d.tables_mut().blocks.get_mut(handle).ok_or("missing block")?.entities = contents;
    }
    d.model = build_entity_store(
        &mut d,
        &mut layer_exact,
        &mut layer_lower,
        &block_handles,
        &drawing.entities,
        default_text_style,
        default_dim_style,
    )?;
    Ok(d)
}

fn build_entity_store(
    d: &mut Drafting,
    layer_exact: &mut std::collections::HashMap<String, Handle>,
    layer_lower: &mut std::collections::HashMap<String, Handle>,
    block_handles: &std::collections::HashMap<&str, Handle>,
    entities: &[CadEntity],
    default_text_style: Handle,
    default_dim_style: Handle,
) -> Result<mitcad_drafting::Store<Entity>, String> {
    let mut items = Vec::with_capacity(entities.len());
    for ent in entities {
        let (common, kind) = match ent {
            CadEntity::Line { layer, color, start, end, .. } => (
                make_common(d, layer_exact, layer_lower, layer, color.as_deref()),
                EntityKind::Line(MitLine {
                    start: *start,
                    end: *end,
                }),
            ),
            CadEntity::Arc { layer, color, center, radius, start_angle, end_angle, .. } => (
                make_common(d, layer_exact, layer_lower, layer, color.as_deref()),
                EntityKind::Arc(MitArc {
                    center: *center,
                    radius: *radius,
                    start_angle: *start_angle,
                    end_angle: *end_angle,
                }),
            ),
            CadEntity::Circle { layer, color, center, radius, .. } => (
                make_common(d, layer_exact, layer_lower, layer, color.as_deref()),
                EntityKind::Circle(MitCircle {
                    center: *center,
                    radius: *radius,
                }),
            ),
            CadEntity::LwPolyline { layer, color, vertices, closed, width, .. } => {
                let mut pl = MitPolyline::new(
                    vertices
                        .iter()
                        .map(|v| MitVertex {
                            at: [v.x, v.y],
                            bulge: v.bulge,
                            start_width: 0.0,
                            end_width: 0.0,
                        })
                        .collect(),
                    *closed,
                );
                pl.width = *width;
                (
                    make_common(d, layer_exact, layer_lower, layer, color.as_deref()),
                    EntityKind::Polyline(pl),
                )
            }
            CadEntity::Ellipse {
                layer,
                color,
                center,
                major_axis,
                ratio,
                start_param,
                end_param,
                ..
            } => (
                make_common(d, layer_exact, layer_lower, layer, color.as_deref()),
                EntityKind::Ellipse(MitEllipse {
                    center: *center,
                    major_axis: *major_axis,
                    ratio: *ratio,
                    start: *start_param,
                    end: *end_param,
                }),
            ),
            CadEntity::Spline {
                layer,
                color,
                degree,
                knots,
                control_points,
                weights,
                closed,
                ..
            } => (
                make_common(d, layer_exact, layer_lower, layer, color.as_deref()),
                EntityKind::Spline(MitSpline {
                    degree: *degree,
                    knots: knots.clone(),
                    control: control_points.clone(),
                    weights: weights.clone(),
                    closed: *closed,
                    ..MitSpline::default()
                }),
            ),
            CadEntity::Hatch { layer, color, pattern, solid, scale, angle, loops, .. } => {
                let mit_loops = loops
                    .iter()
                    .map(|verts| mitcad_drafting::entity::HatchLoop {
                        flags: 2,
                        boundary: Boundary::Polyline {
                            vertices: verts
                                .iter()
                                .map(|v| MitVertex {
                                    at: [v.x, v.y],
                                    bulge: v.bulge,
                                    start_width: 0.0,
                                    end_width: 0.0,
                                })
                                .collect(),
                            closed: true,
                        },
                        sources: Vec::new(),
                    })
                    .collect();
                (
                    make_common(d, layer_exact, layer_lower, layer, color.as_deref()),
                    EntityKind::Hatch(MitHatch {
                        pattern: pattern.clone(),
                        solid: *solid,
                        associative: false,
                        style: 0,
                        pattern_type: 1,
                        angle: *angle,
                        scale: *scale,
                        double: false,
                        loops: mit_loops,
                        pattern_lines: Vec::new(),
                        seeds: Vec::new(),
                        gradient: None,
                    }),
                )
            }
            CadEntity::Insert {
                layer,
                color,
                block_name: bname,
                position,
                scale,
                rotation,
                ..
            } => {
                let block_handle = *block_handles
                    .get(bname.as_str())
                    .ok_or_else(|| format!("INSERT references missing block '{bname}'"))?;
                (
                    make_common(d, layer_exact, layer_lower, layer, color.as_deref()),
                    EntityKind::Insert(MitInsert {
                        block: block_handle,
                        at: *position,
                        scale: *scale,
                        rotation: *rotation,
                        columns: 1,
                        rows: 1,
                        column_spacing: 0.0,
                        row_spacing: 0.0,
                        attributes: Vec::new(),
                        extent: None,
                    }),
                )
            }
            CadEntity::Dimension {
                layer,
                color,
                dim_kind,
                ordinate_x,
                rotation,
                definition,
                text_at,
                p13,
                p14,
                p15,
                p16,
                text,
                measurement,
                ..
            } => (
                make_common(d, layer_exact, layer_lower, layer, color.as_deref()),
                EntityKind::Dimension(Box::new(MitDim {
                    kind: parse_dim_kind(dim_kind),
                    definition: *definition,
                    text_at: *text_at,
                    p13: *p13,
                    p14: *p14,
                    p15: *p15,
                    p16: *p16,
                    rotation: *rotation,
                    oblique: 0.0,
                    text_rotation: 0.0,
                    text: text.clone(),
                    style: default_dim_style,
                    block: None,
                    measurement: *measurement,
                    leader_length: 0.0,
                    ordinate_x: *ordinate_x,
                    text_moved: false,
                    extra: if dim_kind.eq_ignore_ascii_case("ordinate") && *rotation != 0.0 {
                        vec![mitcad_drafting::RawGroup(51, (-rotation.to_degrees()).to_string())]
                    } else {
                        Vec::new()
                    },
                    links: Vec::new(),
                })),
            ),
            CadEntity::Text {
                layer,
                color,
                position,
                height,
                text,
                rotation,
                width_factor,
                flags,
                ..
            } => (
                make_common(d, layer_exact, layer_lower, layer, color.as_deref()),
                EntityKind::Text(MitText {
                    at: *position,
                    align_at: None,
                    height: *height,
                    text: text.clone(),
                    rotation: *rotation,
                    width_factor: *width_factor,
                    oblique: 0.0,
                    style: default_text_style,
                    halign: 0,
                    valign: 0,
                    flags: u8::try_from(*flags).map_err(|_| "invalid text flags")?,
                }),
            ),
            CadEntity::MText {
                layer,
                color,
                position,
                height,
                width,
                text,
                rotation,
                ..
            } => (
                make_common(d, layer_exact, layer_lower, layer, color.as_deref()),
                EntityKind::MText(MitMText {
                    at: *position,
                    height: *height,
                    width: *width,
                    attachment: 1,
                    rotation: *rotation,
                    style: default_text_style,
                    text: text.clone(),
                    line_spacing: 1.0,
                    spacing_style: Default::default(),
                    defined_height: 0.0,
                    mask: None,
                    columns: None,
                }),
            ),
            CadEntity::Unknown { handle, dxf_type, .. } => {
                return Err(format!("cannot export unsupported entity {dxf_type} ({handle})"));
            }
        };
        let handle = d.next_handle();
        let mut entity = Entity::new(handle, common, kind);
        if matches!(
            entity.kind,
            EntityKind::Insert(_)
                | EntityKind::Tolerance(_)
                | EntityKind::Text(_)
                | EntityKind::MText(_)
        ) {
            d.place(&mut entity);
        }
        items.push(entity);
    }
    mitcad_drafting::Store::from_items(items)
        .map_err(|h| format!("duplicate generated entity handle {h}"))
}

// Keep unused Entity import warning-free in case tests reference it directly.
#[allow(dead_code)]
fn _entity_marker(_: &Entity) {}
