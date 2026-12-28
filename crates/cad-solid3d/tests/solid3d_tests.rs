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
