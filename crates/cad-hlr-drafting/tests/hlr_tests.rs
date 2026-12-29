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
    assert!(svg_res.svg.contains("stroke-dasharray=\"3.2 1.8\""));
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
                source_feature_id: None, label: None,
            }).collect(),
        });
        assert_eq!(sheet.diagnostics.iter().any(|d| d.code == "VIEW_OVERLAPS_VIEW" && d.view_index == 1), overlap);
    }
}

#[test]
fn title_block_rounds_scale_ratio_and_autofits_long_bilingual_title() {
    let sheet = emit_sheet_svg(&SheetSvgRequest {
        title: "多孔冷却板装配图 / PERFORATED COOLING PLATE ASSY CP-120-060-2X4-REV-B".into(),
        standard: "ISO".into(),
        width_mm: 420.,
        height_mm: 297.,
        scale_ratio: 4.0 / 3.0,
        views: vec![],
        view_specs: vec![],
        dimensions: vec![],
        gdt_frames: vec![],
        color_mappings: BTreeMap::new(),
        title_block_fields: BTreeMap::new(),
    });
    assert!(sheet.svg.contains("SCALE: 1:1.33 "), "got svg:\n{}", sheet.svg);
    assert!(!sheet.svg.contains("1.333333"), "floating noise in scale label");
    let title_fs_str = sheet
        .svg
        .split("font-family=\"sans-serif\" font-size=\"")
        .nth(1)
        .and_then(|s| s.split('"').next())
        .expect("missing title font-size");
    let title_fs: f64 = title_fs_str.parse().unwrap();
    assert!(title_fs < 3.8 && title_fs >= 2.6, "expected shrunk title font-size, got {title_fs}");
}

#[test]
fn iso_view_label_clears_title_block_on_a3_four_view() {
    let part = csg_boolean(
        &make_box(140.0, 100.0, 12.0, [0.0, 0.0, 6.0]),
        &make_box(100.0, 10.0, 82.0, [0.0, 25.0, 51.0]),
        CsgOp::Union,
    );
    let views = [
        ProjectionView::Front,
        ProjectionView::Top,
        ProjectionView::Right,
        ProjectionView::Iso,
    ]
    .into_iter()
    .map(|v| project_hlr_view(&part, v, None, None).unwrap())
    .collect();
    let sheet = emit_sheet_svg(&SheetSvgRequest {
        title: "Motor Mount".into(),
        standard: "ISO".into(),
        width_mm: 420.0,
        height_mm: 297.0,
        scale_ratio: 1.0,
        views,
        view_specs: vec![],
        dimensions: vec![],
        gdt_frames: vec![],
        color_mappings: BTreeMap::new(),
        title_block_fields: BTreeMap::new(),
    });
    let mut boxes: Vec<(&str, f64, f64)> = Vec::new();
    for (tag, name) in [
        ("id=\"view-0-FRONT\"", "FRONT"),
        ("id=\"view-1-TOP\"", "TOP"),
        ("id=\"view-2-RIGHT\"", "RIGHT"),
        ("id=\"view-3-ISO\"", "ISO"),
    ] {
        let group = sheet.svg.split(tag).nth(1).expect("missing view group");
        let text_el = group.split("<text ").nth(1).expect("missing view label");
        let lx: f64 = text_el.split("x=\"").nth(1).and_then(|s| s.split('"').next()).unwrap().parse().unwrap();
        let ly: f64 = text_el.split("y=\"").nth(1).and_then(|s| s.split('"').next()).unwrap().parse().unwrap();
        // Scaled A3 title block: tb_w = 186, tb_h = 40 -> tb_x = 222 mm, tb_y = 245 mm.
        assert!(!(lx + 16.0 > 220.5 && ly + 1.5 > 243.5), "{name} label ({lx},{ly}) overlaps title block");
        assert!(ly > 12.0 && ly < 285.0, "{name} label y={ly} outside inner border");
        for &(prev_name, px, py) in &boxes {
            let x_ov = (lx - px).abs() < 32.0;
            let y_ov = (ly - py).abs() < 5.0;
            assert!(!(x_ov && y_ov), "{name} ({lx},{ly}) overlaps {prev_name} ({px},{py})");
        }
        boxes.push((name, lx, ly));
    }
}

#[test]
fn iso_first_angle_places_top_below_front_and_right_beside_front() {
    let part = make_box(60.0, 40.0, 20.0, [0.0, 0.0, 10.0]);
    let views = [
        ProjectionView::Front,
        ProjectionView::Top,
        ProjectionView::Right,
        ProjectionView::Iso,
    ]
    .into_iter()
    .map(|v| project_hlr_view(&part, v, None, None).unwrap())
    .collect();
    let mut tb = BTreeMap::new();
    tb.insert("verification".to_string(), "SOLID: WATERTIGHT | V: 48000.0 mm3\nT1: MIT (T2 OCCT: absent) | DIAG: 0".to_string());
    let sheet = emit_sheet_svg(&SheetSvgRequest {
        title: "First Angle Block".into(),
        standard: "ISO".into(),
        width_mm: 420.0,
        height_mm: 297.0,
        scale_ratio: 1.0,
        views,
        view_specs: vec![],
        dimensions: vec![],
        gdt_frames: vec![],
        color_mappings: BTreeMap::new(),
        title_block_fields: tb,
    });
    let front = sheet.view_cells[0];
    let top = sheet.view_cells[1];
    let right = sheet.view_cells[2];
    let iso = sheet.view_cells[3];
    assert!((front[0] - top[0]).abs() < 1e-6, "TOP must align vertically under FRONT");
    assert!(top[1] > front[1], "TOP must sit below FRONT in ISO first-angle");
    assert!((front[1] - right[1]).abs() < 1e-6, "RIGHT must align horizontally beside FRONT");
    assert!(right[0] < front[0], "RIGHT must sit LEFT of FRONT in ISO first-angle");
    assert!(iso[0] < front[0], "ISO sits in bottom-left away from title block");
    assert!(sheet.svg.contains("data-projection-symbol=\"first-angle\""));
    assert!(sheet.svg.contains("SOLID: WATERTIGHT | V: 48000.0 mm3"));
    assert!(sheet.svg.contains("T1: MIT (T2 OCCT: absent) | DIAG: 0"));
    assert!(sheet.svg.contains("rect x=\"222.00\" y=\"245.00\" width=\"186.00\" height=\"40.00\""));

    // Verify LEFT view sits RIGHT of FRONT in ISO first-angle
    let left_views = [
        ProjectionView::Front,
        ProjectionView::Top,
        ProjectionView::Left,
        ProjectionView::Iso,
    ]
    .into_iter()
    .map(|v| project_hlr_view(&part, v, None, None).unwrap())
    .collect();
    let left_sheet = emit_sheet_svg(&SheetSvgRequest {
        title: "First Angle Left".into(),
        standard: "ISO".into(),
        width_mm: 420.0,
        height_mm: 297.0,
        scale_ratio: 1.0,
        views: left_views,
        view_specs: vec![],
        dimensions: vec![],
        gdt_frames: vec![],
        color_mappings: BTreeMap::new(),
        title_block_fields: BTreeMap::new(),
    });
    assert!(left_sheet.view_cells[2][0] > left_sheet.view_cells[0][0], "LEFT must sit RIGHT of FRONT in ISO first-angle");
}

#[test]
fn iso_suppresses_hidden_and_centerlines_and_scale_uses_iso_5455() {
    let plate = csg_boolean(
        &make_box(60.0, 30.0, 20.0, [0.0, 0.0, 0.0]),
        &make_cylinder(6.0, 30.0, 32, [0.0, 0.0, 0.0]),
        CsgOp::Subtract,
    );
    let iso = project_hlr_view(&plate, ProjectionView::Iso, None, None).unwrap();
    assert!(iso.centerlines.is_empty(), "ISO view must not emit 2D screen-aligned crosshairs");
    let front = project_hlr_view(&plate, ProjectionView::Front, None, None).unwrap();
    let sheet = emit_sheet_svg(&SheetSvgRequest {
        title: "Enlarged Shaft".into(),
        standard: "ISO".into(),
        width_mm: 297.0,
        height_mm: 210.0,
        scale_ratio: 0.5,
        views: vec![front, iso],
        view_specs: vec![],
        dimensions: vec![],
        gdt_frames: vec![],
        color_mappings: BTreeMap::new(),
        title_block_fields: BTreeMap::new(),
    });
    assert!(sheet.svg.contains("SCALE: 2:1 "), "expected ISO 5455 2:1 scale label");
    let iso_group = sheet.svg.split("id=\"view-1-ISO\"").nth(1).unwrap().split("</g>\n  <g").next().unwrap();
    assert!(!iso_group.contains("data-layer=\"HIDDEN\""), "ISO must suppress hidden lines by default");
    let front_group = sheet.svg.split("id=\"view-0-FRONT\"").nth(1).unwrap().split("</g>\n  <g").next().unwrap();
    assert!(front_group.contains("<path d=\"M "), "orthographic view must chain continuous <path> primitives");
}

#[test]
fn flange_top_view_emits_pcd_pitch_circle_centerline() {
    let outer = make_cylinder(50.0, 12.0, 64, [0.0, 0.0, 6.0]);
    let bore = make_cylinder(20.0, 16.0, 48, [0.0, 0.0, 6.0]);
    let mut flange = csg_boolean(&outer, &bore, CsgOp::Subtract);
    for k in 0..4 {
        let ang = (k as f64) * std::f64::consts::FRAC_PI_2;
        let hole = make_cylinder(5.0, 16.0, 32, [38.0 * ang.cos(), 38.0 * ang.sin(), 6.0]);
        flange = csg_boolean(&flange, &hole, CsgOp::Subtract);
    }
    let top = project_hlr_view(&flange, ProjectionView::Top, None, None).unwrap();
    let pcd_segs = top
        .centerlines
        .iter()
        .filter(|s| {
            let r0 = s.start[0].hypot(s.start[1]);
            let r1 = s.end[0].hypot(s.end[1]);
            (r0 - 38.0).abs() < 0.5 && (r1 - 38.0).abs() < 0.5
        })
        .count();
    assert!(pcd_segs >= 48, "expected PCD Ø76 centerline segments, got {pcd_segs}; vis={} hid={} ctr={}", top.visible.len(), top.hidden.len(), top.centerlines.len());
    // Side view (Front) must show hidden dashed lines for the bore and off-axis bolt holes.
    let front = project_hlr_view(&flange, ProjectionView::Front, None, None).unwrap();
    assert!(!front.hidden.is_empty(), "flange side view must emit hidden lines for internal holes");
}

#[test]
fn high_segment_cylinder_hole_emits_hidden_silhouettes() {
    let block = csg_boolean(
        &make_box(60.0, 40.0, 10.0, [0.0, 0.0, 5.0]),
        &make_cylinder(8.0, 18.0, 360, [0.0, 0.0, 5.0]),
        CsgOp::Subtract,
    );
    let front = project_hlr_view(&block, ProjectionView::Front, None, None).unwrap();
    // Vertical bore walls at x = ±8 mm must survive in front.hidden even at 360 segments.
    let vertical_bore_hidden = front
        .hidden
        .iter()
        .filter(|s| (s.start[0].abs() - 8.0).abs() < 0.2 && (s.end[0].abs() - 8.0).abs() < 0.2 && (s.start[1] - s.end[1]).abs() > 2.0)
        .count();
    assert!(vertical_bore_hidden >= 2, "expected vertical hidden bore lines, got {vertical_bore_hidden}");
}

#[test]
fn stepped_shaft_top_hidden_dedup_prevents_double_lap_circle() {
    let s1 = make_cylinder(10.0, 25.0, 64, [0.0, 0.0, 12.5]);
    let s2 = make_cylinder(16.0, 40.0, 64, [0.0, 0.0, 45.0]);
    let s3 = make_cylinder(12.0, 30.0, 64, [0.0, 0.0, 80.0]);
    let shaft = csg_boolean(&csg_boolean(&s1, &s2, CsgOp::Union), &s3, CsgOp::Union);
    let top = project_hlr_view(&shaft, ProjectionView::Top, None, None).unwrap();
    let sheet = emit_sheet_svg(&SheetSvgRequest {
        title: "Stepped Shaft".into(),
        standard: "ISO".into(),
        width_mm: 420.0,
        height_mm: 297.0,
        scale_ratio: 1.0,
        views: vec![top],
        view_specs: vec![],
        dimensions: vec![],
        gdt_frames: vec![],
        color_mappings: BTreeMap::new(),
        title_block_fields: BTreeMap::new(),
    });
    let hid = sheet
        .svg
        .split("data-layer=\"HIDDEN\"")
        .nth(1)
        .and_then(|s| s.split("</g>").next())
        .expect("missing hidden layer");
    let inner_paths: Vec<&str> = hid.split("<path d=\"").skip(1).collect();
    for p in inner_paths {
        let d = p.split('"').next().unwrap_or("");
        let segs = d.matches(" L ").count();
        assert!(segs <= 64, "duplicate double-lap hidden circle detected: {segs} segments");
    }
}

#[test]
fn rectangular_corner_holes_do_not_emit_out_of_bounds_pcd_circle() {
    let mut plate = make_box(140.0, 100.0, 12.0, [0.0, 0.0, 6.0]);
    for sx in [-55.0, 55.0] {
        for sy in [-35.0, 35.0] {
            plate = csg_boolean(&plate, &make_cylinder(5.0, 16.0, 32, [sx, sy, 6.0]), CsgOp::Subtract);
        }
    }
    let top = project_hlr_view(&plate, ProjectionView::Top, None, None).unwrap();
    assert!(
        top.centerlines.iter().all(|s| {
            s.start[0].abs() <= 75.0 && s.end[0].abs() <= 75.0 && s.start[1].abs() <= 55.0 && s.end[1].abs() <= 55.0
        }),
        "PCD pitch circle must never extend outside rectangular plate bbox"
    );
}

#[test]
fn duplicate_iso_view_sources_align_front_top_vertically_with_subtitles() {
    use cad_hlr_drafting::ViewSpec;
    let plate = make_box(120.0, 60.0, 10.0, [0.0, 0.0, 5.0]);
    let views = [
        ProjectionView::Front,
        ProjectionView::Top,
        ProjectionView::Iso,
        ProjectionView::Iso,
    ]
    .into_iter()
    .map(|v| project_hlr_view(&plate, v, None, None).unwrap())
    .collect();
    let specs = vec![
        ViewSpec { scale_ratio: None, origin_mm: None, show_hidden_lines: None, show_centerlines: None, source_feature_id: None, label: None },
        ViewSpec { scale_ratio: None, origin_mm: None, show_hidden_lines: None, show_centerlines: None, source_feature_id: None, label: None },
        ViewSpec { scale_ratio: None, origin_mm: None, show_hidden_lines: None, show_centerlines: None, source_feature_id: Some("single_cut".into()), label: None },
        ViewSpec { scale_ratio: None, origin_mm: None, show_hidden_lines: None, show_centerlines: None, source_feature_id: Some("final".into()), label: None },
    ];
    let sheet = emit_sheet_svg(&SheetSvgRequest {
        title: "Cooling Plate".into(),
        standard: "ISO".into(),
        width_mm: 594.0,
        height_mm: 420.0,
        scale_ratio: 1.0,
        views,
        view_specs: specs,
        dimensions: vec![],
        gdt_frames: vec![],
        color_mappings: BTreeMap::new(),
        title_block_fields: BTreeMap::new(),
    });
    assert!((sheet.view_cells[0][0] - sheet.view_cells[1][0]).abs() < 1e-6, "FRONT and TOP must align vertically");
    assert!(sheet.view_cells[1][1] > sheet.view_cells[0][1], "TOP must sit below FRONT in ISO first-angle");
    assert!(sheet.svg.contains(">ISO (single_cut)</text>"));
    assert!(sheet.svg.contains(">ISO (final)</text>"));
}

#[test]
fn distinct_view_sources_emit_subtitles_even_without_duplicate_view_kinds() {
    let plate = make_box(120.0, 60.0, 10.0, [0.0, 0.0, 5.0]);
    let views = [
        ProjectionView::Front,
        ProjectionView::Top,
        ProjectionView::Right,
        ProjectionView::Iso,
    ]
    .into_iter()
    .map(|v| project_hlr_view(&plate, v, None, None).unwrap())
    .collect::<Vec<_>>();
    let mk_spec = |src: Option<&str>| cad_hlr_drafting::ViewSpec {
        scale_ratio: None,
        origin_mm: None,
        show_hidden_lines: None,
        show_centerlines: None,
        source_feature_id: src.map(String::from),
        label: None,
    };
    let sheet_multi = emit_sheet_svg(&SheetSvgRequest {
        title: "Cooling Plate".into(),
        standard: "ISO".into(),
        width_mm: 594.0,
        height_mm: 420.0,
        scale_ratio: 1.0,
        views: views.clone(),
        view_specs: vec![
            mk_spec(Some("single_cut")),
            mk_spec(Some("single_cut")),
            mk_spec(Some("final")),
            mk_spec(Some("final")),
        ],
        dimensions: vec![],
        gdt_frames: vec![],
        color_mappings: BTreeMap::new(),
        title_block_fields: BTreeMap::new(),
    });
    assert!(sheet_multi.svg.contains(">FRONT (single_cut)</text>"));
    assert!(sheet_multi.svg.contains(">TOP (single_cut)</text>"));
    assert!(sheet_multi.svg.contains(">RIGHT (final)</text>"));
    assert!(sheet_multi.svg.contains(">ISO (final)</text>"));

    let sheet_single = emit_sheet_svg(&SheetSvgRequest {
        title: "Cooling Plate".into(),
        standard: "ISO".into(),
        width_mm: 594.0,
        height_mm: 420.0,
        scale_ratio: 1.0,
        views,
        view_specs: vec![
            mk_spec(None),
            mk_spec(None),
            mk_spec(Some("final")),
            mk_spec(Some("final")),
        ],
        dimensions: vec![],
        gdt_frames: vec![],
        color_mappings: BTreeMap::new(),
        title_block_fields: BTreeMap::new(),
    });
    assert!(sheet_single.svg.contains(">FRONT</text>"));
    assert!(sheet_single.svg.contains(">TOP</text>"));
    assert!(sheet_single.svg.contains(">RIGHT</text>"));
    assert!(sheet_single.svg.contains(">ISO</text>"));
}

#[test]
fn loft_flange_bore_right_view_suppresses_sliver_hidden_lines() {
    use cad_solid3d::{SolidFeature, evaluate_feature};
    let circle_pts = |r: f64, segs: usize| -> Vec<[f64; 2]> {
        (0..segs)
            .map(|i| {
                let a = 2.0 * std::f64::consts::PI * (i as f64) / (segs as f64);
                [r * a.cos(), r * a.sin()]
            })
            .collect()
    };
    let flange = SolidFeature::Extrude {
        outer: circle_pts(48.0, 64),
        holes: vec![],
        height: 12.0,
        z0: 0.0,
    };
    let loft = SolidFeature::Cone {
        r_bottom: 20.0,
        r_top: 12.0,
        height: 50.0,
        segments: 64,
        center: [0.0, 0.0, 25.0],
    };
    let bore = SolidFeature::Cylinder {
        radius: 8.0,
        height: 64.0,
        segments: 64,
        center: [0.0, 0.0, 25.0],
    };
    let solid = SolidFeature::Subtract {
        a: Box::new(SolidFeature::Union { a: Box::new(flange), b: Box::new(loft) }),
        b: Box::new(bore),
    };
    let mesh = evaluate_feature(&solid).unwrap();
    let rv = project_hlr_view(&mesh, ProjectionView::Right, None, None).unwrap();
    let interior_vert_hidden: Vec<_> = rv
        .hidden
        .iter()
        .filter(|s| {
            (s.end[1] - s.start[1]).abs() > 5.0
                && s.start[0].abs() < 7.5
                && s.end[0].abs() < 7.5
        })
        .collect();
    assert!(
        interior_vert_hidden.is_empty(),
        "unexpected interior vertical hidden segments in RIGHT view: {interior_vert_hidden:?}"
    );
}

#[test]
fn view_label_boxes_and_proportional_title_blocks_clear_a3_and_a2() {
    let part = make_box(120.0, 60.0, 16.0, [0.0, 0.0, 8.0]);
    for (w, h, exp_x, exp_y, exp_w, exp_h) in [
        (297.0, 210.0, 129.0, 164.0, 156.0, 34.0),
        (420.0, 297.0, 222.0, 245.0, 186.0, 40.0),
        (594.0, 420.0, 361.0, 360.0, 221.0, 48.0),
    ] {
        let views: Vec<_> = [
            ProjectionView::Front,
            ProjectionView::Top,
            ProjectionView::Right,
            ProjectionView::Iso,
        ]
        .into_iter()
        .map(|v| project_hlr_view(&part, v, None, None).unwrap())
        .collect();
        let sheet = emit_sheet_svg(&SheetSvgRequest {
            title: "Proportional Sheet".into(),
            standard: "ISO".into(),
            width_mm: w,
            height_mm: h,
            scale_ratio: 1.0,
            views,
            view_specs: vec![],
            dimensions: vec![],
            gdt_frames: vec![],
            color_mappings: BTreeMap::new(),
            title_block_fields: BTreeMap::new(),
        });
        assert_eq!(sheet.view_label_boxes.len(), 4);
        let expected_rect = format!(
            "rect x=\"{exp_x:.2}\" y=\"{exp_y:.2}\" width=\"{exp_w:.2}\" height=\"{exp_h:.2}\""
        );
        assert!(sheet.svg.contains(&expected_rect), "missing {expected_rect} for {w}x{h}");
        for lb in &sheet.view_label_boxes {
            let ov_tb = lb[0] < exp_x + exp_w + 1.5
                && lb[2] > exp_x - 1.5
                && lb[1] < exp_y + exp_h + 1.5
                && lb[3] > exp_y - 1.5;
            assert!(!ov_tb, "label {lb:?} overlaps {w}x{h} title block ({exp_x},{exp_y},{exp_w},{exp_h})");
        }
    }
}

#[test]
fn a3_four_view_iso_shifts_into_left_column_below_right_label() {
    let part = make_box(100.0, 80.0, 80.0, [0.0, 0.0, 40.0]);
    let views: Vec<_> = [
        ProjectionView::Front,
        ProjectionView::Top,
        ProjectionView::Right,
        ProjectionView::Iso,
    ]
    .into_iter()
    .map(|v| project_hlr_view(&part, v, None, None).unwrap())
    .collect();
    let iso_vh = views[3].bbox_max[1] - views[3].bbox_min[1];
    let sheet = emit_sheet_svg(&SheetSvgRequest {
        title: "Medium 4-View".into(),
        standard: "ISO".into(),
        width_mm: 420.0,
        height_mm: 297.0,
        scale_ratio: 1.0,
        views,
        view_specs: vec![],
        dimensions: vec![],
        gdt_frames: vec![],
        color_mappings: BTreeMap::new(),
        title_block_fields: BTreeMap::new(),
    });
    assert!(
        !sheet.diagnostics.iter().any(|d| d.code == "VIEW_OVERLAPS_VIEW"),
        "unexpected overlap diagnostics: {:?}",
        sheet.diagnostics
    );
    let right_label_bot = sheet.view_label_boxes[2][3];
    let iso_top = sheet.view_cells[3][1] - iso_vh * 0.5;
    assert!(
        iso_top >= right_label_bot - 0.1,
        "ISO top ({iso_top:.2}) must clear RIGHT label bottom ({right_label_bot:.2})"
    );
}
