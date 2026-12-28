// SPDX-License-Identifier: MIT
use cad_hlr_drafting::{
    DimensionSpec, GdtFrameSpec, LayerColorMapping, ProjectionView, SheetSvgRequest,
    emit_sheet_svg, project_hlr_view,
};
use cad_solid3d::{CsgOp, csg_boolean, make_box, make_cylinder};
use std::collections::BTreeMap;

#[test]
fn hlr_projects_visible_hidden_center_and_section_hatch() {
    let plate = csg_boolean(
        &make_box(60.0, 30.0, 20.0, [0.0, 0.0, 0.0]),
        &make_cylinder(6.0, 30.0, 24, [0.0, 0.0, 0.0]),
        CsgOp::Subtract,
    );
    let front = project_hlr_view(&plate, ProjectionView::Front, None, None);
    let top = project_hlr_view(&plate, ProjectionView::Top, None, None);
    let right = project_hlr_view(&plate, ProjectionView::Right, None, None);
    let iso = project_hlr_view(&plate, ProjectionView::Iso, None, None);
    let sec = project_hlr_view(
        &plate,
        ProjectionView::Section,
        Some([0.0, 0.0, 0.0]),
        Some([0.0, -1.0, 0.0]),
    );
    assert!(!front.visible.is_empty());
    assert!(!front.hidden.is_empty(), "internal hole edges must project as hidden dashed lines");
    assert!(!front.centerlines.is_empty());
    assert!(!top.visible.is_empty() && !right.visible.is_empty() && !iso.visible.is_empty());
    assert!(!sec.section_hatch.is_empty(), "section cut must emit 45-degree hatch lines");

    let mut ctb = BTreeMap::new();
    ctb.insert(
        "VISIBLE".to_string(),
        LayerColorMapping {
            stroke_hex: "#0A0A0C".to_string(),
            stroke_width_mm: 0.4,
            spot_name: Some("CAD_OUTLINE".to_string()),
            cmyk: Some([0.0, 0.0, 0.0, 1.0]),
        },
    );
    let mut tb = BTreeMap::new();
    tb.insert("scale".to_string(), "1:1".to_string());
    tb.insert("material".to_string(), "6061-T6".to_string());

    let svg_res = emit_sheet_svg(&SheetSvgRequest {
        title: "BRACKET ASSY".to_string(),
        standard: "ISO".to_string(),
        width_mm: 297.0,
        height_mm: 210.0,
        views: vec![front, top, right, iso],
        dimensions: vec![
            DimensionSpec {
                id: "d1".into(),
                standard: "ISO".into(),
                p1: [40.0, 120.0],
                p2: [100.0, 120.0],
                offset: 10.0,
                text_override: None,
            },
            DimensionSpec {
                id: "d2".into(),
                standard: "ISO".into(),
                p1: [40.0, 120.0],
                p2: [100.0, 120.0],
                offset: 10.0,
                text_override: Some("60.0 ±0.1".into()),
            },
        ],
        gdt_frames: vec![GdtFrameSpec {
            id: "g1".into(),
            symbol: "⊥".into(),
            tolerance: "0.05".into(),
            datums: vec!["A".into()],
            anchor: [80.0, 90.0],
            leader_end: [110.0, 70.0],
        }],
        color_mappings: ctb,
        title_block_fields: tb,
    });
    assert!(svg_res.svg.contains("viewBox=\"0 0 297.00 210.00\""));
    assert!(svg_res.svg.contains("data-spot-color=\"CAD_OUTLINE\""));
    assert!(svg_res.svg.contains("stroke-dasharray=\"2.4 1.4\""));
    assert!(svg_res.labels_staggered >= 1, "overlapping dims must trigger R-Tree anti-overlap");
}
