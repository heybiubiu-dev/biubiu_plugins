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
    let stl_bin = export_stl_binary(&b);
    assert_eq!(stl_bin.len(), 84 + 50 * b.indices.len());

    let stl_txt = export_stl_ascii(&b, "block");
    assert!(stl_txt.starts_with("solid block") && stl_txt.contains("endsolid block"));

    let m3f = export_3mf_bytes(&b, "block").expect("3mf export");
    assert!(m3f.starts_with(b"PK\x03\x04"), "3MF must be a valid ZIP archive");

    let obj = export_obj_string(&b, "block");
    assert!(obj.contains("\nv ") && obj.contains("\nf "));
}
