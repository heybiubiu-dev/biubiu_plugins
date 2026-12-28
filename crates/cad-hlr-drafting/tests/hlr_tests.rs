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
    let front = project_hlr_view(&plate, ProjectionView::Front, None, None).unwrap();
    let top = project_hlr_view(&plate, ProjectionView::Top, None, None).unwrap();
    let right = project_hlr_view(&plate, ProjectionView::Right, None, None).unwrap();
    let iso = project_hlr_view(&plate, ProjectionView::Iso, None, None).unwrap();
    let sec = project_hlr_view(
        &plate,
        ProjectionView::Section,
        Some([0.0, 0.0, 0.0]),
        Some([0.0, -1.0, 0.0]),
    ).unwrap();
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
    let mut injected = ctb["VISIBLE"].clone();
    injected.stroke_hex = r##"#111111" onload="bad"##.into();
    ctb.insert("DIMS".into(), injected);
    let mut tb = BTreeMap::new();
    tb.insert("scale".to_string(), "1:1".to_string());
    tb.insert("material".to_string(), "6061-T6".to_string());

    let svg_res = emit_sheet_svg(&SheetSvgRequest {
        scale_ratio: 1.0,
        view_specs: vec![],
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
    assert!(!svg_res.svg.contains(r#" onload="bad"#));
    assert!(svg_res.svg.contains("onload=&quot;bad"));
    assert!(svg_res.svg.contains(r#"x1="40.00" y1="140.00" x2="100.00" y2="140.00""#));
    assert!(svg_res.labels_staggered >= 1, "overlapping dims must trigger R-Tree anti-overlap");
}

#[test]
fn horizontal_section_hatches_use_projected_world_coordinates() {
    let mesh = make_box(30., 10., 8., [80., 40., 5.]);
    let sec = project_hlr_view(&mesh, ProjectionView::Section, Some([79., 40., 5.]), Some([0., 0., 1.])).unwrap();
    assert!(!sec.section_hatch.is_empty());
    for line in sec.section_hatch {
        for [x, y] in [line.start, line.end] {
            assert!((x - 80.).abs() <= 15.000001 && (y - 40.).abs() <= 5.000001);
        }
    }
}

#[test]
fn narrow_occluder_splits_long_edge_even_between_sample_points() {
    let mesh = cad_solid3d::mesh::merge_meshes(&[
        make_box(100., 10., 1., [0., 0., 0.]),
        make_box(0.2, 20., 1., [0., 0., 3.]),
    ]);
    let view = project_hlr_view(&mesh, ProjectionView::Top, None, None).unwrap();
    assert!(view.hidden.iter().any(|s| (s.start[1] - 5.).abs() < 1e-6
        && (s.start[0].abs() - 0.1).abs() < 1e-6
        && ((s.end[0] - s.start[0]).abs() - 0.2).abs() < 1e-6));
}

#[test]
fn empty_mesh_never_fabricates_centerlines() {
    let mut mesh = make_box(20., 8., 10., [0.; 3]);
    mesh.indices.clear();
    assert_eq!(project_hlr_view(&mesh, ProjectionView::Front, None, None).unwrap_err(), "cannot project empty mesh");
}

#[test]
fn r5_overlapping_scaled_views_are_diagnosed_but_touching_edges_are_not() {
    use cad_hlr_drafting::{SheetPoint, ViewSpec};
    let part = make_box(20., 8., 10., [0.; 3]);
    for (x, overlap) in [(75., true), (89., true), (90., false), (220., false)] {
        let sheet = emit_sheet_svg(&SheetSvgRequest {
            title: "part".into(), standard: "ISO".into(), width_mm: 297., height_mm: 210.,
            scale_ratio: 1., dimensions: vec![], gdt_frames: vec![],
            color_mappings: BTreeMap::new(), title_block_fields: BTreeMap::new(),
            views: [ProjectionView::Front, ProjectionView::Top].into_iter()
                .map(|v| project_hlr_view(&part, v, None, None).unwrap()).collect(),
            view_specs: [(75., 1.), (x, 2.)].into_iter().map(|(x, ratio)| ViewSpec {
                origin_mm: Some(SheetPoint { x, y: 60. }), scale_ratio: Some(ratio),
                show_hidden_lines: None, show_centerlines: None,
            }).collect(),
        });
        assert_eq!(sheet.diagnostics.iter().any(|d| d.code == "VIEW_OVERLAPS_VIEW" && d.view_index == 1), overlap);
    }
}
