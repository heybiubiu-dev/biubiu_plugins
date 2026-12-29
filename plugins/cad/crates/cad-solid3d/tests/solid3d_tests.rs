// SPDX-License-Identifier: MIT
use cad_solid3d::{
    CsgOp, SolidFeature, compute_metrics, csg_boolean, evaluate_feature, export_3mf_bytes,
    export_obj_string, export_stl_ascii, export_stl_binary, extrude_2d, make_box, make_cylinder,
    nurbs_loft, nurbs_sweep, revolve_2d, section_cut_2d,
};

#[test]
fn primitives_and_csg_watertight_volumes() {
    let b1 = make_box(40.0, 20.0, 10.0, [0.0, 0.0, 0.0]);
    let m1 = compute_metrics(&b1);
    assert!(m1.is_watertight, "box must be watertight: {m1:?}");
    assert!((m1.volume_mm3 - 8000.0).abs() < 1e-3);
    assert!((m1.area_mm2 - 2800.0).abs() < 1e-3);

    // Union of two overlapping boxes
    let b2 = make_box(40.0, 20.0, 10.0, [20.0, 0.0, 0.0]);
    let u = csg_boolean(&b1, &b2, CsgOp::Union);
    let mu = compute_metrics(&u);
    assert!(mu.is_watertight, "union must be watertight: {mu:?}");
    assert!((mu.volume_mm3 - 12000.0).abs() < 1.0, "union vol={}", mu.volume_mm3);

    // Intersection of two overlapping boxes
    let inter = csg_boolean(&b1, &b2, CsgOp::Intersect);
    let mi = compute_metrics(&inter);
    assert!(mi.is_watertight, "intersect must be watertight: {mi:?}");
    assert!((mi.volume_mm3 - 4000.0).abs() < 1.0, "inter vol={}", mi.volume_mm3);

    // Subtract cylinder through-hole from plate
    let cyl = make_cylinder(5.0, 20.0, 32, [0.0, 0.0, 0.0]);
    let plate = csg_boolean(&b1, &cyl, CsgOp::Subtract);
    let mp = compute_metrics(&plate);
    let expected = 8000.0 - std::f64::consts::PI * 25.0 * 10.0;
    assert!(mp.is_watertight, "plate-with-hole must be watertight: {mp:?}");
    assert!((mp.volume_mm3 - expected).abs() < 20.0, "got={}, expected={expected}", mp.volume_mm3);

    // Section cut at z = 0 produces outer + inner loop
    let loops = section_cut_2d(&plate, [0.0, 0.0, 0.0], [0.0, 0.0, 1.0]);
    assert!(loops.len() >= 2, "expected outer + hole section loops, got {}", loops.len());
}

#[test]
fn extrude_revolve_loft_sweep_and_patterns() {
    let ext = extrude_2d(
        &[[-20.0, -10.0], [20.0, -10.0], [20.0, 10.0], [-20.0, 10.0]],
        &[vec![[-5.0, -5.0], [5.0, -5.0], [5.0, 5.0], [-5.0, 5.0]]],
        10.0,
        0.0,
    )
    .expect("extrude");
    let me = compute_metrics(&ext);
    assert!(me.is_watertight, "extrude with hole: {me:?}");
    assert!((me.volume_mm3 - 7000.0).abs() < 1.0);

    // Revolve ring/collar (r=10..20, h=10)
    let rev = revolve_2d(&[[10.0, 0.0], [20.0, 0.0], [20.0, 10.0], [10.0, 10.0]], 360.0, 32)
        .expect("revolve");
    let mr = compute_metrics(&rev);
    let expected_rev = std::f64::consts::PI * (400.0 - 100.0) * 10.0;
    assert!(mr.is_watertight, "revolve: {mr:?}");
    assert!((mr.volume_mm3 - expected_rev).abs() < 150.0);

    // NURBS Loft (curvo)
    let p0 = vec![[-10.0, -10.0, 0.0], [10.0, -10.0, 0.0], [10.0, 10.0, 0.0], [-10.0, 10.0, 0.0]];
    let p1 = vec![[-5.0, -5.0, 20.0], [5.0, -5.0, 20.0], [5.0, 5.0, 20.0], [-5.0, 5.0, 20.0]];
    let loft = nurbs_loft(&[p0, p1], 24, 10).expect("loft");
    assert!(compute_metrics(&loft).volume_mm3 > 1000.0);

    // NURBS Sweep (curvo)
    let prof = vec![[-2.0, -2.0, 0.0], [2.0, -2.0, 0.0], [2.0, 2.0, 0.0], [-2.0, 2.0, 0.0]];
    let rail = vec![[0.0, 0.0, 0.0], [0.0, 5.0, 10.0], [0.0, 0.0, 20.0]];
    let swept = nurbs_sweep(&prof, &rail, 16, 12).expect("sweep");
    assert!(compute_metrics(&swept).volume_mm3 > 10.0);

    // Patterns & Mirror
    let pat = evaluate_feature(&SolidFeature::LinearPattern {
        target: Box::new(SolidFeature::Box {
            width: 5.0,
            depth: 5.0,
            height: 5.0,
            center: [0.0, 0.0, 0.0],
        }),
        step: [10.0, 0.0, 0.0],
        count: 3,
    })
    .unwrap();
    assert!((compute_metrics(&pat).volume_mm3 - 375.0).abs() < 1e-2);
}

#[test]
fn exporters_stl_3mf_and_obj_are_valid() {
    let b = make_box(20.0, 15.0, 10.0, [0.0, 0.0, 0.0]);
    let stl_bin = export_stl_binary(&b).unwrap();
    assert_eq!(stl_bin.len(), 84 + 50 * b.indices.len());

    let stl_txt = export_stl_ascii(&b, "block").unwrap();
    assert!(stl_txt.starts_with("solid block") && stl_txt.contains("endsolid block"));

    let m3f = export_3mf_bytes(&b, "block").expect("3mf export");
    assert!(m3f.starts_with(b"PK\x03\x04"), "3MF must be a valid ZIP archive");

    let obj = export_obj_string(&b, "block");
    assert!(obj.contains("\nv ") && obj.contains("\nf "));
}

#[test]
fn translated_mass_properties_and_closed_profiles() {
    let center = [1e9, -1e9, 1e9];
    let m = compute_metrics(&make_box(4., 6., 8., center));
    assert!((m.volume_mm3 - 192.).abs() < 1e-8, "{m:?}");
    assert_eq!(m.centroid, center);
    let mut profile = vec![[1., 0.], [3., 0.], [3., 2.], [1., 2.], [1., 0.]];
    let ext = compute_metrics(&extrude_2d(&profile, &[], 3., 0.).unwrap());
    assert!(ext.is_watertight && (ext.volume_mm3 - 12.).abs() < 1e-8, "{ext:?}");
    for angle in [90., -90.] {
        let m = compute_metrics(&revolve_2d(&profile, angle, 64).unwrap());
        assert!(m.is_watertight, "{m:?}");
        assert!((m.volume_mm3 - 4. * std::f64::consts::PI).abs() < 0.01);
        profile.reverse();
    }
}

#[test]
fn invalid_dimensions_and_empty_or_open_solids_fail_closed() {
    use cad_solid3d::{SolidBuildRequest, SolidFeature, build_solid};
    let build = |feature| build_solid(&SolidBuildRequest { feature, section_plane: None });
    let cube = SolidFeature::Box { width: 2., height: 2., depth: 2., center: [0.; 3] };
    let empty = SolidFeature::Subtract { a: Box::new(cube.clone()), b: Box::new(cube.clone()) };
    assert!(build(empty.clone()).is_err());
    assert!(build(SolidFeature::Union { a: Box::new(empty), b: Box::new(cube) }).is_err());
    for dim in [-1., 0., f64::INFINITY] {
        assert!(build(SolidFeature::Box { width: dim, height: 1., depth: 1., center: [0.; 3] }).is_err());
        assert!(build(SolidFeature::Sphere { radius: dim, segments: 12, center: [0.; 3] }).is_err());
        assert!(extrude_2d(&[[0., 0.], [1., 0.], [0., 1.]], &[], dim, 0.).is_err());
    }
    assert!(build(SolidFeature::Mesh {
        positions: vec![[0., 0., 0.], [1., 0., 0.], [0., 1., 0.]], indices: vec![[0, 1, 2]],
    }).is_err());
}

#[test]
fn overlapping_and_coincident_patterns() {
    let target = Box::new(SolidFeature::Box { width: 20., depth: 8., height: 10., center: [0.; 3] });
    let linear = |x| evaluate_feature(&SolidFeature::LinearPattern {
        target: target.clone(), count: 3, step: [x, 0., 0.],
    });
    let metrics = compute_metrics(&linear(1.).unwrap());
    assert!(metrics.is_watertight && (metrics.volume_mm3 - 1760.).abs() < 1e-7, "{metrics:?}");
    assert!(linear(0.).is_err());
    assert!(linear(0.000005).is_err());
    for angle in [0., 361., -361., 360.] {
        assert!(evaluate_feature(&SolidFeature::CircularPattern {
            target: target.clone(), count: 4, axis: [0., 0., 1.], total_angle_deg: angle,
        }).is_err());
    }
}

#[test]
fn empty_stl_rejected_in_both_encodings() {
    let mut mesh = make_box(20., 8., 10., [0.; 3]);
    mesh.indices.clear();
    assert!(export_stl_binary(&mesh).is_err());
    assert!(export_stl_ascii(&mesh, "empty").is_err());
}

#[test]
fn r5_invalid_transforms_fail_before_mesh_construction() {
    let target = Box::new(SolidFeature::Box { width: 20., depth: 8., height: 10., center: [0.; 3] });
    for axis in [[0.; 3], [1e-10, 0., 0.], [f64::NAN; 3], [f64::INFINITY; 3]] {
        assert!(evaluate_feature(&SolidFeature::Rotate { target: target.clone(), axis, angle_deg: 30. }).is_err());
        assert!(evaluate_feature(&SolidFeature::Mirror {
            target: target.clone(), plane_point: [0.; 3], plane_normal: axis,
        }).is_err());
    }
    assert!(evaluate_feature(&SolidFeature::Rotate {
        target: target.clone(), axis: [0., 0., 1.], angle_deg: f64::NAN,
    }).is_err());
    assert!(evaluate_feature(&SolidFeature::Mirror {
        target: target.clone(), plane_point: [f64::NAN; 3], plane_normal: [0., 0., 1.],
    }).is_err());
    assert!(evaluate_feature(&SolidFeature::Translate { target, offset: [f64::INFINITY; 3] }).is_err());
}

#[test]
fn r6_translate_rejects_zero_and_sub_tolerance_offsets() {
    let target = Box::new(SolidFeature::Box { width: 20., depth: 8., height: 10., center: [0.; 3] });
    for offset in [[0.; 3], [1e-10, 0., 0.]] {
        let result = evaluate_feature(&SolidFeature::Translate { target: target.clone(), offset });
        assert_eq!(result.unwrap_err(), "translate offset must be finite and non-zero");
    }
    assert!(evaluate_feature(&SolidFeature::Translate { target, offset: [0., 0., 1.] }).is_ok());
}

#[test]
fn r7_b8_minimum_primitive_dimension() {
    for radius in [1e-6, 1e-5, 1e-4] {
        for feature in [
            SolidFeature::Sphere { radius, segments: 24, center: [0.; 3] },
            SolidFeature::Cone { r_bottom: radius, r_top: 0., height: 1., segments: 24, center: [0.; 3] },
            SolidFeature::Box { width: radius, depth: 1., height: 1., center: [0.; 3] },
            SolidFeature::Cylinder { radius, height: 1., segments: 24, center: [0.; 3] },
        ] {
            assert_eq!(evaluate_feature(&feature).is_ok(), radius >= 1e-4);
        }
    }
}

#[test]
fn r9_b3_crossing_sweeps_fail_in_builder() {
    let profile = [[0.,0.,0.], [2.,0.,0.], [2.,4.,0.], [0.,4.,0.]];
    let closed = [[0.,0.,0.], [20.,20.,0.], [0.,20.,0.], [20.,0.,0.], [0.,0.,0.]];
    let open = [[0.,0.,0.], [0.,0.,10.], [10.,0.,10.], [10.,0.,0.], [1.,0.,0.], [1.,0.,5.]];
    for rail in [&closed[..], &open[..]] {
        assert!(nurbs_sweep(&profile, rail, 16, 12).is_err(), "{rail:?}");
    }
}

#[test]
fn r9_b6_closed_sweep_placement_is_sampling_invariant() {
    let mut profile = vec![[0.,0.,0.], [10.,0.,0.], [10.,5.,0.], [5.,10.,0.], [0.,5.,0.]];
    let rail = [[0.,0.,0.], [30.,0.,0.], [30.,30.,0.], [0.,30.,0.], [0.,0.,0.]];
    let sweep = |p: &[[f64;3]]| compute_metrics(&nurbs_sweep(p, &rail, 16, 12).unwrap());
    let a = sweep(&profile);
    profile.insert(1, [5.,0.,0.]);
    let b = sweep(&profile);
    assert!(a.is_watertight && b.is_watertight);
    for d in 0..3 {
        assert!((a.bbox_min[d]-b.bbox_min[d]).abs() < 1e-12);
        assert!((a.bbox_max[d]-b.bbox_max[d]).abs() < 1e-12);
        assert!((a.centroid[d]-b.centroid[d]).abs() < 1e-12);
    }
}

#[test]
fn r10_extrude_holes_must_be_valid_and_watertight() {
    let outer = [[0., 0.], [10., 0.], [10., 10.], [0., 10.]];
    let hole = vec![[2., 2.], [4., 2.], [4., 4.], [2., 4.]];
    let mesh = extrude_2d(&outer, &[hole.clone()], 10., 0.).unwrap();
    let metrics = cad_solid3d::checked_metrics(&mesh).unwrap();
    assert!((metrics.volume_mm3 - 960.).abs() < 1e-8);
    for n in 0..3 {
        assert_eq!(
            extrude_2d(&outer, &[hole[..n].to_vec()], 10., 0.).unwrap_err(),
            "extrude hole loop needs at least 3 vertices"
        );
    }
    assert!(extrude_2d(&outer, &[outer.to_vec()], 10., 0.).is_err());
}

#[test]
fn r12_single_copy_circular_pattern_still_validates_angle() {
    let circular = |total_angle_deg| evaluate_feature(&SolidFeature::CircularPattern {
        target: Box::new(SolidFeature::Box { width: 1., depth: 1., height: 1., center: [4., 0., 0.] }),
        axis: [0., 0., 1.],
        count: 1,
        total_angle_deg,
    });
    for angle in [0., 361., -361., f64::NAN, f64::INFINITY] {
        assert!(circular(angle).is_err(), "accepted angle {angle}");
    }
    for angle in [-360., 180., 360.] {
        assert!(circular(angle).is_ok());
    }
}

#[test]
fn q09_loft_flange_with_bore_and_circular_bolts_is_watertight() {
    let circle_pts = |r: f64, z: f64, n: usize| -> Vec<[f64; 3]> {
        (0..n)
            .map(|i| {
                let a = std::f64::consts::TAU * (i as f64 / n as f64);
                [r * a.cos(), r * a.sin(), z]
            })
            .collect()
    };
    let loft = SolidFeature::Loft {
        profiles: vec![circle_pts(20.0, 12.0, 64), circle_pts(12.0, 62.0, 64)],
        divs_u: 64,
        divs_v: 12,
    };
    let base = SolidFeature::Cylinder {
        radius: 45.0,
        height: 12.0,
        segments: 48,
        center: [0.0, 0.0, 6.0],
    };
    let body = SolidFeature::Union {
        a: Box::new(base),
        b: Box::new(loft),
    };
    let bore = SolidFeature::Cylinder {
        radius: 8.0,
        height: 80.0,
        segments: 48,
        center: [0.0, 0.0, 30.0],
    };
    let bolt_seed = SolidFeature::Cylinder {
        radius: 4.0,
        height: 20.0,
        segments: 24,
        center: [34.0, 0.0, 6.0],
    };
    let bolts = SolidFeature::CircularPattern {
        target: Box::new(bolt_seed),
        axis: [0.0, 0.0, 1.0],
        count: 4,
        total_angle_deg: 360.0,
    };
    let bored = SolidFeature::Subtract {
        a: Box::new(body.clone()),
        b: Box::new(bore.clone()),
    };
    let final_seq = SolidFeature::Subtract {
        a: Box::new(bored),
        b: Box::new(bolts),
    };
    let mesh = evaluate_feature(&final_seq).unwrap();
    let metrics = cad_solid3d::checked_metrics(&mesh).expect("loft+flange+bore+bolts should be watertight");
    assert!(metrics.is_watertight, "{metrics:?}");
    assert!(metrics.volume_mm3 > 100_000.0 && metrics.volume_mm3 < 105_000.0, "{metrics:?}");
    assert!(mesh.indices.len() < 12_000, "unexpected triangle explosion: {}", mesh.indices.len());
}

#[test]
fn q10_motor_mount_watertight_and_bounded_triangles() {
    let base = SolidFeature::Box { width: 140.0, depth: 100.0, height: 12.0, center: [0.0, 0.0, 6.0] };
    let wall = SolidFeature::Box { width: 100.0, depth: 10.0, height: 80.0, center: [0.0, -45.0, 52.0] };
    // Side gusset ribs overlapping slightly into base & wall to avoid edge-only non-manifold contact
    let rib_l = SolidFeature::Rotate {
        axis: [0.0, 1.0, 0.0],
        angle_deg: -90.0,
        target: Box::new(SolidFeature::Extrude {
            outer: vec![[12.0, -40.0], [12.0, 10.0], [62.0, -40.0]],
            holes: vec![],
            height: 8.0,
            z0: -48.0,
        }),
    };
    let rib_r = SolidFeature::Rotate {
        axis: [0.0, 1.0, 0.0],
        angle_deg: -90.0,
        target: Box::new(SolidFeature::Extrude {
            outer: vec![[12.0, -40.0], [12.0, 10.0], [62.0, -40.0]],
            holes: vec![],
            height: 8.0,
            z0: 40.0,
        }),
    };
    let mut body = SolidFeature::Union { a: Box::new(base), b: Box::new(wall) };
    body = SolidFeature::Union { a: Box::new(body), b: Box::new(rib_l) };
    body = SolidFeature::Union { a: Box::new(body), b: Box::new(rib_r) };
    // Corner holes in base
    for (cx, cy) in [(-55.0, -25.0), (55.0, -25.0), (-55.0, 35.0), (55.0, 35.0)] {
        body = SolidFeature::Subtract {
            a: Box::new(body),
            b: Box::new(SolidFeature::Cylinder { radius: 5.0, height: 24.0, segments: 24, center: [cx, cy, 6.0] }),
        };
    }
    // Bore + 4xM6 on vertical wall (along Y axis; Rotate(X, +90) maps (x, y, z) -> (x, -z, y))
    let bore = SolidFeature::Rotate {
        axis: [1.0, 0.0, 0.0],
        angle_deg: 90.0,
        target: Box::new(SolidFeature::Cylinder { radius: 25.0, height: 30.0, segments: 48, center: [0.0, 52.0, 45.0] }),
    };
    body = SolidFeature::Subtract { a: Box::new(body), b: Box::new(bore) };
    for i in 0..4 {
        let ang = (i as f64) * std::f64::consts::FRAC_PI_2;
        let mx = 35.0 * ang.cos();
        let mz = 52.0 + 35.0 * ang.sin();
        let m6 = SolidFeature::Rotate {
            axis: [1.0, 0.0, 0.0],
            angle_deg: 90.0,
            target: Box::new(SolidFeature::Cylinder { radius: 3.3, height: 30.0, segments: 24, center: [mx, mz, 45.0] }),
        };
        body = SolidFeature::Subtract { a: Box::new(body), b: Box::new(m6) };
    }
    let mesh = evaluate_feature(&body).unwrap();
    let metrics = cad_solid3d::checked_metrics(&mesh).expect("motor mount should be watertight");
    assert!(metrics.is_watertight, "{metrics:?}");
    assert!(metrics.volume_mm3 > 200_000.0 && metrics.volume_mm3 < 245_000.0, "{metrics:?}");
    assert!(mesh.indices.len() < 12_000, "unexpected triangle explosion: {}", mesh.indices.len());
}

#[test]
fn q10_inset_ribs_and_four_corner_holes_no_t_junction_cracks() {
    let base = SolidFeature::Box { width: 140.0, depth: 100.0, height: 12.0, center: [0.0, 0.0, 6.0] };
    let back = SolidFeature::Box { width: 100.0, depth: 10.0, height: 80.0, center: [0.0, 45.0, 52.0] };
    // Match exact YZ extrusion lowered by mcp-tools.ts (Rotate(Y, +90) maps (x, y, z) -> (z, y, -x))
    let make_rib = |z0: f64| SolidFeature::Rotate {
        axis: [0.0, 1.0, 0.0],
        angle_deg: 90.0,
        target: Box::new(SolidFeature::Extrude {
            outer: vec![[-10.0, 42.0], [-70.0, 42.0], [-10.0, -10.0]],
            holes: vec![],
            height: 10.0,
            z0,
        }),
    };
    let mut body = SolidFeature::Union { a: Box::new(base), b: Box::new(back) };
    body = SolidFeature::Union { a: Box::new(body), b: Box::new(make_rib(39.0)) };
    body = SolidFeature::Union { a: Box::new(body), b: Box::new(make_rib(-49.0)) };
    for (cx, cy) in [(-55.0, -35.0), (55.0, -35.0), (-55.0, 35.0), (55.0, 35.0)] {
        body = SolidFeature::Subtract {
            a: Box::new(body),
            b: Box::new(SolidFeature::Cylinder { radius: 5.0, height: 14.0, segments: 32, center: [cx, cy, 6.0] }),
        };
    }
    let mesh = evaluate_feature(&body).unwrap();
    let metrics = cad_solid3d::checked_metrics(&mesh)
        .expect("inset ribs + 4 corner holes across 140x100 plate must stay watertight");
    assert!(metrics.is_watertight, "{metrics:?}");
    assert_eq!(metrics.open_edge_count, 0, "{metrics:?}");
    assert_eq!(metrics.non_manifold_edge_count, 0, "{metrics:?}");
    assert!(mesh.indices.len() < 12_000, "unexpected triangle explosion: {}", mesh.indices.len());
}

#[test]
fn q10_symmetric_m6_holes_zero_t_junction_open_edges() {
    let circle_pts = |cx: f64, cy: f64, r: f64, segs: usize| -> Vec<[f64; 2]> {
        (0..segs)
            .map(|i| {
                let a = 2.0 * std::f64::consts::PI * (i as f64) / (segs as f64);
                [cx + r * a.cos(), cy + r * a.sin()]
            })
            .collect()
    };
    let base = SolidFeature::Extrude {
        outer: vec![[-70.0, -50.0], [70.0, -50.0], [70.0, 50.0], [-70.0, 50.0]],
        holes: vec![],
        height: 12.0,
        z0: 0.0,
    };
    let plate = SolidFeature::Rotate {
        axis: [1.0, 0.0, 0.0],
        angle_deg: -90.0,
        target: Box::new(SolidFeature::Extrude {
            outer: vec![[-50.0, -10.0], [50.0, -10.0], [50.0, -92.0], [-50.0, -92.0]],
            holes: vec![],
            height: 10.0,
            z0: 38.0,
        }),
    };
    let make_rib = |z0: f64| SolidFeature::Rotate {
        axis: [0.0, 1.0, 0.0],
        angle_deg: 90.0,
        target: Box::new(SolidFeature::Extrude {
            outer: vec![[-10.0, 0.0], [-20.0, 0.0], [-68.0, 40.0], [-68.0, 42.0], [-10.0, 42.0]],
            holes: vec![],
            height: 8.0,
            z0,
        }),
    };
    let mut body = SolidFeature::Union { a: Box::new(base), b: Box::new(plate) };
    body = SolidFeature::Union { a: Box::new(body), b: Box::new(make_rib(36.0)) };
    body = SolidFeature::Union { a: Box::new(body), b: Box::new(make_rib(-44.0)) };
    for (cx, cy) in [(55.0, 30.0), (55.0, -30.0), (-55.0, 30.0), (-55.0, -30.0)] {
        body = SolidFeature::Subtract {
            a: Box::new(body),
            b: Box::new(SolidFeature::Cylinder { radius: 5.5, height: 16.0, segments: 32, center: [cx, cy, 6.0] }),
        };
    }
    let bore_cut = SolidFeature::Rotate {
        axis: [1.0, 0.0, 0.0],
        angle_deg: -90.0,
        target: Box::new(SolidFeature::Extrude {
            outer: circle_pts(0.0, -52.0, 25.0, 64),
            holes: vec![],
            height: 14.0,
            z0: 36.0,
        }),
    };
    body = SolidFeature::Subtract { a: Box::new(body), b: Box::new(bore_cut) };
    for (cx, cy) in [(24.04, -76.04), (-24.04, -76.04), (24.04, -27.96), (-24.04, -27.96)] {
        let cut = SolidFeature::Rotate {
            axis: [1.0, 0.0, 0.0],
            angle_deg: -90.0,
            target: Box::new(SolidFeature::Extrude {
                outer: circle_pts(cx, cy, 2.5, 64),
                holes: vec![],
                height: 14.0,
                z0: 36.0,
            }),
        };
        body = SolidFeature::Subtract { a: Box::new(body), b: Box::new(cut) };
    }
    let mesh = evaluate_feature(&body).unwrap();
    let metrics = cad_solid3d::checked_metrics(&mesh)
        .expect("symmetric 4xM6 holes on vertical plate must stay watertight");
    assert!(metrics.is_watertight, "{metrics:?}");
    assert_eq!(metrics.open_edge_count, 0, "{metrics:?}");
    assert_eq!(metrics.non_manifold_edge_count, 0, "{metrics:?}");
    assert!(mesh.indices.len() < 12_000, "unexpected triangle explosion: {}", mesh.indices.len());
}

#[test]
fn q10_base_four_diagonal_corner_holes_watertight() {
    let mut body = SolidFeature::Box {
        width: 140.0,
        depth: 100.0,
        height: 12.0,
        center: [0.0, 0.0, 6.0],
    };
    for (cx, cy) in [(57.0, 38.0), (-57.0, 38.0), (-57.0, -38.0), (57.0, -38.0)] {
        body = SolidFeature::Subtract {
            a: Box::new(body),
            b: Box::new(SolidFeature::Cylinder {
                radius: 5.5,
                height: 16.0,
                segments: 32,
                center: [cx, cy, 6.0],
            }),
        };
    }
    let mesh = evaluate_feature(&body).unwrap();
    let metrics = cad_solid3d::checked_metrics(&mesh)
        .expect("base plate subtracting 4 diagonal corner holes must stay watertight");
    assert!(metrics.is_watertight, "{metrics:?}");
    assert_eq!(metrics.open_edge_count, 0, "{metrics:?}");
    assert_eq!(metrics.non_manifold_edge_count, 0, "{metrics:?}");
    assert!(mesh.indices.len() < 8_000, "unexpected triangle explosion: {}", mesh.indices.len());
}

#[test]
fn q10_split_base_union_upright_ribs_watertight() {
    let circle_pts = |cx: f64, cy: f64, r: f64, segs: usize| -> Vec<[f64; 2]> {
        (0..segs)
            .map(|i| {
                let a = 2.0 * std::f64::consts::PI * (i as f64) / (segs as f64);
                [cx + r * a.cos(), cy + r * a.sin()]
            })
            .collect()
    };
    let mut bl = SolidFeature::Box { width: 72.0, depth: 100.0, height: 12.0, center: [-34.0, 0.0, 6.0] };
    for (cx, cy) in [(-57.0, 38.0), (-57.0, -38.0)] {
        bl = SolidFeature::Subtract {
            a: Box::new(bl),
            b: Box::new(SolidFeature::Cylinder { radius: 5.5, height: 16.0, segments: 32, center: [cx, cy, 6.0] }),
        };
    }
    let mut br = SolidFeature::Box { width: 72.0, depth: 100.0, height: 12.0, center: [34.0, 0.0, 6.0] };
    for (cx, cy) in [(57.0, 38.0), (57.0, -38.0)] {
        br = SolidFeature::Subtract {
            a: Box::new(br),
            b: Box::new(SolidFeature::Cylinder { radius: 5.5, height: 16.0, segments: 32, center: [cx, cy, 6.0] }),
        };
    }
    let b0 = SolidFeature::Union { a: Box::new(bl), b: Box::new(br) };
    let mut up = SolidFeature::Box { width: 100.0, depth: 10.0, height: 82.0, center: [0.0, 25.0, 51.0] };
    let bore = SolidFeature::Rotate {
        axis: [1.0, 0.0, 0.0],
        angle_deg: -90.0,
        target: Box::new(SolidFeature::Extrude {
            outer: circle_pts(0.0, -52.0, 25.0, 64),
            holes: vec![],
            height: 14.0,
            z0: 18.0,
        }),
    };
    up = SolidFeature::Subtract { a: Box::new(up), b: Box::new(bore) };
    for (cx, cy) in [(28.284, -80.284), (-28.284, -80.284), (-28.284, -23.716), (28.284, -23.716)] {
        let m6 = SolidFeature::Rotate {
            axis: [1.0, 0.0, 0.0],
            angle_deg: -90.0,
            target: Box::new(SolidFeature::Extrude {
                outer: circle_pts(cx, cy, 2.5, 64),
                holes: vec![],
                height: 14.0,
                z0: 18.0,
            }),
        };
        up = SolidFeature::Subtract { a: Box::new(up), b: Box::new(m6) };
    }
    let make_rib = |z0: f64| SolidFeature::Rotate {
        axis: [0.0, 1.0, 0.0],
        angle_deg: 90.0,
        target: Box::new(SolidFeature::Extrude {
            outer: vec![[-10.0, 28.0], [-10.0, 46.0], [-54.0, 28.0]],
            holes: vec![],
            height: 8.0,
            z0,
        }),
    };
    let rib_r = make_rib(41.0);
    let rib_l = make_rib(-49.0);
    // Order A (implicit union order: b0 + rib_r + rib_l + up2)
    let order_a = SolidFeature::Union {
        a: Box::new(SolidFeature::Union {
            a: Box::new(SolidFeature::Union { a: Box::new(b0.clone()), b: Box::new(rib_r.clone()) }),
            b: Box::new(rib_l.clone()),
        }),
        b: Box::new(up.clone()),
    };
    // Order B (explicit union order: b0 + up2 + rib_l + rib_r)
    let order_b = SolidFeature::Union {
        a: Box::new(SolidFeature::Union {
            a: Box::new(SolidFeature::Union { a: Box::new(b0), b: Box::new(up) }),
            b: Box::new(rib_l),
        }),
        b: Box::new(rib_r),
    };
    for (label, feat) in [("order_a", order_a), ("order_b", order_b)] {
        let mesh = evaluate_feature(&feat).unwrap();
        let metrics = cad_solid3d::checked_metrics(&mesh)
            .unwrap_or_else(|e| panic!("{label} must stay watertight: {e}"));
        assert!(metrics.is_watertight, "{label}: {metrics:?}");
        assert_eq!(metrics.open_edge_count, 0, "{label}: {metrics:?}");
        assert_eq!(metrics.non_manifold_edge_count, 0, "{label}: {metrics:?}");
    }
}

#[test]
fn q10_motor_mount_chained_unions_and_subtractions_watertight() {
    let circle_pts = |cx: f64, cy: f64, r: f64, segs: usize| -> Vec<[f64; 2]> {
        (0..segs)
            .map(|i| {
                let a = 2.0 * std::f64::consts::PI * (i as f64) / (segs as f64);
                [cx + r * a.cos(), cy + r * a.sin()]
            })
            .collect()
    };
    let build_mount = |base_h: f64, segs: usize| -> SolidFeature {
        let base_blk = SolidFeature::Box {
            width: 140.0,
            depth: 100.0,
            height: base_h,
            center: [0.0, 0.0, base_h * 0.5],
        };
        let plate_blk = SolidFeature::Box {
            width: 100.0,
            depth: 10.0,
            height: 80.0,
            center: [0.0, 45.0, base_h + 40.0],
        };
        let mut solid = SolidFeature::Union {
            a: Box::new(base_blk),
            b: Box::new(plate_blk),
        };
        let rib_tri = |x0: f64| SolidFeature::Rotate {
            axis: [0.0, 1.0, 0.0],
            angle_deg: 90.0,
            target: Box::new(SolidFeature::Extrude {
                outer: vec![[-base_h, 12.0], [-base_h, 40.0], [-(base_h + 60.0), 40.0]],
                holes: vec![],
                height: 8.0,
                z0: x0,
            }),
        };
        solid = SolidFeature::Union { a: Box::new(solid), b: Box::new(rib_tri(40.0)) };
        solid = SolidFeature::Union { a: Box::new(solid), b: Box::new(rib_tri(-48.0)) };
        for (cx, cy) in [(56.0, 36.0), (56.0, -36.0), (-56.0, 36.0), (-56.0, -36.0)] {
            solid = SolidFeature::Subtract {
                a: Box::new(solid),
                b: Box::new(SolidFeature::Cylinder {
                    radius: 5.5,
                    height: base_h + 8.0,
                    segments: segs,
                    center: [cx, cy, base_h * 0.5],
                }),
            };
        }
        let xz_cyl = |u: f64, v: f64, r: f64| SolidFeature::Rotate {
            axis: [1.0, 0.0, 0.0],
            angle_deg: -90.0,
            target: Box::new(SolidFeature::Extrude {
                outer: circle_pts(u, -v, r, segs),
                holes: vec![],
                height: 18.0,
                z0: 36.0,
            }),
        };
        solid = SolidFeature::Subtract { a: Box::new(solid), b: Box::new(xz_cyl(0.0, base_h + 40.0, 25.0)) };
        for (u, v) in [(34.0, base_h + 40.0), (-34.0, base_h + 40.0), (0.0, base_h + 74.0), (0.0, base_h + 6.0)] {
            solid = SolidFeature::Subtract { a: Box::new(solid), b: Box::new(xz_cyl(u, v, 3.0)) };
        }
        solid
    };

    // 1. Exact Q10 base+plate - 4 holes (segments=64 AND segments=32)
    for segs in [64usize, 32usize] {
        let mut s = SolidFeature::Union {
            a: Box::new(SolidFeature::Box { width: 140.0, depth: 100.0, height: 12.0, center: [0.0, 0.0, 6.0] }),
            b: Box::new(SolidFeature::Box { width: 100.0, depth: 10.0, height: 80.0, center: [0.0, 45.0, 52.0] }),
        };
        for (cx, cy) in [(56.0, 36.0), (56.0, -36.0), (-56.0, 36.0), (-56.0, -36.0)] {
            s = SolidFeature::Subtract {
                a: Box::new(s),
                b: Box::new(SolidFeature::Cylinder { radius: 5.5, height: 20.0, segments: segs, center: [cx, cy, 6.0] }),
            };
        }
        let mesh = evaluate_feature(&s).unwrap();
        let metrics = cad_solid3d::checked_metrics(&mesh)
            .unwrap_or_else(|e| panic!("(base+plate)-4holes seg={segs} failed: {e}"));
        let analytic = 140.0 * 100.0 * 12.0 + 100.0 * 10.0 * 80.0 - 4.0 * std::f64::consts::PI * 5.5 * 5.5 * 12.0;
        let rel_err = (metrics.volume_mm3 - analytic).abs() / analytic;
        assert!(rel_err < 0.005, "seg={segs} vol={} analytic={analytic} rel_err={rel_err}", metrics.volume_mm3);
    }

    // 2. Full Q10 Turn 1 (base_h=12) and Turn 2 (base_h=16)
    let m1 = cad_solid3d::checked_metrics(&evaluate_feature(&build_mount(12.0, 64)).unwrap())
        .expect("Q10 Turn 1 must be watertight");
    let m2 = cad_solid3d::checked_metrics(&evaluate_feature(&build_mount(16.0, 64)).unwrap())
        .expect("Q10 Turn 2 must be watertight");
    let base_hole_area = 4.0 * std::f64::consts::PI * 5.5 * 5.5;
    let plate_bore_area = std::f64::consts::PI * 25.0 * 25.0 + 4.0 * std::f64::consts::PI * 3.0 * 3.0;
    let rib_vol = 2.0 * (0.5 * 28.0 * 60.0) * 8.0;
    let analytic_t1 = 140.0 * 100.0 * 12.0 + 100.0 * 10.0 * 80.0 + rib_vol - base_hole_area * 12.0 - plate_bore_area * 10.0;
    assert!((m1.volume_mm3 - analytic_t1).abs() / analytic_t1 < 0.005, "t1={} analytic={analytic_t1}", m1.volume_mm3);
    let analytic_delta = (140.0 * 100.0 - base_hole_area) * 4.0;
    assert!(((m2.volume_mm3 - m1.volume_mm3) - analytic_delta).abs() / analytic_delta < 0.01, "delta={} analytic={analytic_delta}", m2.volume_mm3 - m1.volume_mm3);

    // 3. Overlapping multi-cylinder subtraction
    let ov = SolidFeature::Subtract {
        a: Box::new(SolidFeature::Subtract {
            a: Box::new(SolidFeature::Box { width: 60.0, depth: 40.0, height: 10.0, center: [0.0, 0.0, 5.0] }),
            b: Box::new(SolidFeature::Cylinder { radius: 10.0, height: 20.0, segments: 64, center: [0.0, 0.0, 5.0] }),
        }),
        b: Box::new(SolidFeature::Cylinder { radius: 10.0, height: 20.0, segments: 64, center: [6.0, 0.0, 5.0] }),
    };
    let ov_metrics = cad_solid3d::checked_metrics(&evaluate_feature(&ov).unwrap())
        .expect("overlapping cylinder subtraction must stay watertight");
    assert!(ov_metrics.is_watertight && ov_metrics.open_edge_count == 0 && ov_metrics.non_manifold_edge_count == 0);
}

#[test]
fn square_to_circle_loft_aligns_seam_without_twist() {
    let square = vec![
        [-35.0, -35.0, 10.0],
        [35.0, -35.0, 10.0],
        [35.0, 35.0, 10.0],
        [-35.0, 35.0, 10.0],
    ];
    let circle_ccw: Vec<[f64; 3]> = (0..64)
        .map(|i| {
            let a = std::f64::consts::TAU * (i as f64 / 64.0);
            [28.0 * a.cos(), 28.0 * a.sin(), 75.0]
        })
        .collect();
    let circle_cw: Vec<[f64; 3]> = circle_ccw.iter().copied().rev().collect();
    for (label, upper) in [("ccw", circle_ccw), ("cw", circle_cw)] {
        let mesh = nurbs_loft(&[square.clone(), upper], 48, 12).expect("square-to-circle loft");
        let metrics = cad_solid3d::checked_metrics(&mesh).expect("loft must be watertight");
        // Untwisted square(70x70) -> circle(r=28), h=65: volume ~ 230k-245k mm^3.
        // A 135-degree twisted hourglass collapses well below 140k mm^3.
        assert!(
            metrics.volume_mm3 > 215_000.0 && metrics.volume_mm3 < 255_000.0,
            "{label} loft volume out of untwisted range: {}",
            metrics.volume_mm3
        );
        // Verify mid-height cross-section width stays between circle diameter (56) and square (70).
        let mid_xs: Vec<f64> = mesh
            .positions
            .iter()
            .filter(|p| (p[2] - 42.5).abs() < 4.0)
            .map(|p| p[0].abs())
            .collect();
        let mid_max_x = mid_xs.into_iter().fold(0.0_f64, f64::max);
        assert!(
            mid_max_x > 26.0,
            "{label} loft pinched at mid-height: max |x|={mid_max_x}"
        );
    }
}
