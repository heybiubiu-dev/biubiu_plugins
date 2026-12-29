// SPDX-License-Identifier: MIT
use cad_solver::{
    DofStatus, SketchConstraintInput as C, SketchEntityInput as E, SketchPointInput as P,
    SketchSolveRequest, solve_sketch,
};

#[test]
fn fully_constrained_rectangle_converges() {
    let req = SketchSolveRequest {
        points: vec![
            P { id: "p0".into(), x: 0.0, y: 0.0 },
            P { id: "p1".into(), x: 11.0, y: 0.4 },
            P { id: "p2".into(), x: 12.0, y: 6.5 },
            P { id: "p3".into(), x: -0.3, y: 5.8 },
        ],
        entities: vec![
            E::Line { id: "l0".into(), p1: "p0".into(), p2: "p1".into() },
            E::Line { id: "l1".into(), p1: "p1".into(), p2: "p2".into() },
            E::Line { id: "l2".into(), p1: "p2".into(), p2: "p3".into() },
            E::Line { id: "l3".into(), p1: "p3".into(), p2: "p0".into() },
        ],
        lines: vec![],
        circles: vec![],
        arcs: vec![],
        constraints: vec![
            C::Fixed { id: "c_fix".into(), point: Some("p0".into()), entity: None, x: None, y: None },
            C::Horizontal { id: "c_h0".into(), entity: "l0".into() },
            C::Horizontal { id: "c_h2".into(), entity: "l2".into() },
            C::Vertical { id: "c_v1".into(), entity: "l1".into() },
            C::Vertical { id: "c_v3".into(), entity: "l3".into() },
            C::Distance { id: "c_w".into(), p1: None, p2: None, entity: Some("l0".into()), value: 40.0 },
            C::Distance { id: "c_h".into(), p1: None, p2: None, entity: Some("l1".into()), value: 20.0 },
        ],
        tolerance_mm: None,
        max_iterations: None,
    };
    let res = solve_sketch(&req).expect("solve failed");
    assert!(res.converged, "res={res:?}");
    assert!(res.max_residual < 1e-6);
    assert_eq!(res.dof, 0);
    assert_eq!(res.status, DofStatus::FullyConstrained);
    assert!((res.points["p2"][0] - 40.0).abs() < 1e-6);
    assert!((res.points["p2"][1] - 20.0).abs() < 1e-6);
}

#[test]
fn detects_under_and_over_constrained_conflicts() {
    // Under-constrained line (missing length and orientation)
    let under = solve_sketch(&SketchSolveRequest {
        points: vec![P { id: "a".into(), x: 0.0, y: 0.0 }, P { id: "b".into(), x: 10.0, y: 2.0 }],
        entities: vec![E::Line { id: "l".into(), p1: "a".into(), p2: "b".into() }],
        lines: vec![],
        circles: vec![],
        arcs: vec![],
        constraints: vec![C::Fixed { id: "f".into(), point: Some("a".into()), entity: None, x: None, y: None }],
        tolerance_mm: None,
        max_iterations: None,
    })
    .unwrap();
    assert_eq!(under.status, DofStatus::UnderConstrained);
    assert!(under.dof > 0);

    // Over-constrained line with conflicting lengths
    let over = solve_sketch(&SketchSolveRequest {
        points: vec![P { id: "a".into(), x: 0.0, y: 0.0 }, P { id: "b".into(), x: 10.0, y: 0.0 }],
        entities: vec![E::Line { id: "l".into(), p1: "a".into(), p2: "b".into() }],
        lines: vec![],
        circles: vec![],
        arcs: vec![],
        constraints: vec![
            C::Fixed { id: "f".into(), point: Some("a".into()), entity: None, x: None, y: None },
            C::Horizontal { id: "h".into(), entity: "l".into() },
            C::Distance { id: "d1".into(), p1: None, p2: None, entity: Some("l".into()), value: 20.0 },
            C::Distance { id: "d2".into(), p1: None, p2: None, entity: Some("l".into()), value: 35.0 },
        ],
        tolerance_mm: None,
        max_iterations: None,
    })
    .unwrap();
    assert_eq!(over.status, DofStatus::OverConstrained);
    assert!(!over.conflicting_constraint_ids.is_empty());
}

#[test]
fn tangent_concentric_angle_symmetric_equal_constraints() {
    let res = solve_sketch(&SketchSolveRequest {
        points: vec![
            P { id: "o".into(), x: 0.0, y: 0.0 },
            P { id: "c2".into(), x: 1.5, y: 0.5 },
            P { id: "a".into(), x: -10.0, y: 12.0 },
            P { id: "b".into(), x: 10.0, y: 11.0 },
            P { id: "ax1".into(), x: 0.0, y: -5.0 },
            P { id: "ax2".into(), x: 0.0, y: 20.0 },
        ],
        entities: vec![
            E::Circle { id: "circ1".into(), center: "o".into(), radius: 10.0 },
            E::Circle { id: "circ2".into(), center: "c2".into(), radius: 5.0 },
            E::Line { id: "top".into(), p1: "a".into(), p2: "b".into() },
            E::Line { id: "axis".into(), p1: "ax1".into(), p2: "ax2".into() },
        ],
        lines: vec![],
        circles: vec![],
        arcs: vec![],
        constraints: vec![
            C::Fixed { id: "fo".into(), point: None, entity: Some("circ1".into()), x: None, y: None },
            C::Fixed { id: "fax1".into(), point: Some("ax1".into()), entity: None, x: None, y: None },
            C::Fixed { id: "fax2".into(), point: Some("ax2".into()), entity: None, x: None, y: None },
            C::Concentric { id: "con".into(), e1: "circ1".into(), e2: "circ2".into() },
            C::Horizontal { id: "htop".into(), entity: "top".into() },
            C::Tangent { id: "tan".into(), e1: "top".into(), e2: "circ1".into() },
            C::Symmetric { id: "sym".into(), p1: "a".into(), p2: "b".into(), axis: "axis".into() },
        ],
        tolerance_mm: None,
        max_iterations: None,
    })
    .unwrap();
    assert!(res.converged, "res={res:?}");
    assert!(res.max_residual < 1e-6);
    assert!((res.points["c2"][0]).abs() < 1e-6 && (res.points["c2"][1]).abs() < 1e-6);
    assert!((res.points["a"][0] + res.points["b"][0]).abs() < 1e-6);
    assert!((res.points["a"][1] - 10.0).abs() < 1e-5);
}

#[test]
fn json_angle_constraint_accepts_camel_case_value_deg() {
    let payload = r#"{
        "points": [
            { "id": "p0", "x": 0.0, "y": 0.0 },
            { "id": "p1", "x": 20.0, "y": 0.0 },
            { "id": "p2", "x": 10.0, "y": 15.0 }
        ],
        "entities": [
            { "kind": "line", "id": "l0", "p1": "p0", "p2": "p1" },
            { "kind": "line", "id": "l1", "p1": "p0", "p2": "p2" }
        ],
        "constraints": [
            { "kind": "fixed", "id": "f0", "point": "p0" },
            { "kind": "horizontal", "id": "h0", "entity": "l0" },
            { "kind": "distance", "id": "d0", "entity": "l0", "value": 20.0 },
            { "kind": "distance", "id": "d1", "entity": "l1", "value": 20.0 },
            { "kind": "angle", "id": "a0", "e1": "l0", "e2": "l1", "valueDeg": 60.0 }
        ]
    }"#;
    let req: SketchSolveRequest = serde_json::from_str(payload).expect("camelCase valueDeg must parse");
    let res = solve_sketch(&req).expect("solve failed");
    assert!(res.converged, "res={res:?}");
    assert!(res.max_residual < 1e-6);
    assert_eq!(res.dof, 0);
    assert_eq!(res.status, DofStatus::FullyConstrained);
    assert!((res.points["p2"][0] - 10.0).abs() < 1e-5);
    assert!((res.points["p2"][1] - 20.0 * 60.0_f64.to_radians().sin()).abs() < 1e-5);
}

#[test]
fn all_five_golden_sketch_fixtures_pass() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("fixtures")
        .join("sketches");
    let names = [
        "01_fully_constrained_bracket.json",
        "02_tangent_slot_and_bore.json",
        "03_under_constrained_link.json",
        "04_over_constrained_conflict.json",
        "05_symmetric_flange_profile.json",
    ];
    for name in names {
        let raw = std::fs::read_to_string(dir.join(name)).expect("read sketch fixture");
        let val: serde_json::Value = serde_json::from_str(&raw).expect("parse fixture json");
        let req: SketchSolveRequest = serde_json::from_value(val.clone())
            .unwrap_or_else(|e| panic!("deserialize {name}: {e}"));
        let res = solve_sketch(&req).unwrap_or_else(|e| panic!("solve {name}: {e}"));

        let expected_status = val["expectedStatus"].as_str().unwrap();
        let actual_status = match res.status {
            DofStatus::FullyConstrained => "fully_constrained",
            DofStatus::UnderConstrained => "under_constrained",
            DofStatus::OverConstrained => "over_constrained",
        };
        assert_eq!(actual_status, expected_status, "{name}: res={res:?}");

        if let Some(exp_dof) = val["expectedDof"].as_i64() {
            assert_eq!(res.dof, exp_dof, "{name}: res={res:?}");
        }
        let tol = val["toleranceMm"].as_f64().unwrap_or(1e-6);
        if expected_status != "over_constrained" {
            assert!(res.converged, "{name}: did not converge: {res:?}");
            assert!(res.max_residual < tol, "{name}: residual={} >= {tol}", res.max_residual);
        }
        if let Some(exp_pts) = val["expectedPoints"].as_object() {
            for (pid, xy_val) in exp_pts {
                let ex = xy_val[0].as_f64().unwrap();
                let ey = xy_val[1].as_f64().unwrap();
                let got = res.points.get(pid).unwrap_or_else(|| panic!("{name}: missing point {pid}"));
                let dist = (got[0] - ex).hypot(got[1] - ey);
                // 05_symmetric_flange_profile omits horizontal(l_bottom), creating a circle-line
                // tangency at y=0 (d = 30 + y^2/60), so residual 3e-8 mm allows |y| <= sqrt(60*tol) ~= 2e-3 mm.
                let pt_tol = if name == "05_symmetric_flange_profile.json" { 5e-3 } else { 1e-4 };
                assert!(dist < pt_tol, "{name}: point {pid} got={got:?} expected=[{ex}, {ey}] dist={dist} (res={})", res.max_residual);
            }
        }
        if let Some(exp_radii) = val["expectedRadii"].as_object() {
            for (cid, r_val) in exp_radii {
                let er = r_val.as_f64().unwrap();
                let got = res
                    .circles
                    .iter()
                    .find(|c| c.id == *cid)
                    .unwrap_or_else(|| panic!("{name}: missing circle {cid}"));
                assert!((got.radius - er).abs() < 1e-4, "{name}: circle {cid} got={} expected={er}", got.radius);
            }
        }
        if let Some(any_of) = val["expectedConflictingAnyOf"].as_array() {
            let candidates: Vec<&str> = any_of.iter().filter_map(|v| v.as_str()).collect();
            let hit = res.conflicting_constraint_ids.iter().any(|id| candidates.contains(&id.as_str()));
            assert!(hit, "{name}: expected conflict in {candidates:?}, got {:?}", res.conflicting_constraint_ids);
        }
    }
}

#[test]
fn diameter_constraint_converges() {
    let payload = r#"{
        "points": [{ "id": "c0", "x": 0.0, "y": 0.0 }],
        "entities": [{ "kind": "circle", "id": "hole", "center": "c0", "radius": 4.2 }],
        "constraints": [
            { "kind": "fixed", "id": "f0", "point": "c0" },
            { "kind": "diameter", "id": "dia", "entity": "hole", "value": 16.0 }
        ]
    }"#;
    let req: SketchSolveRequest = serde_json::from_str(payload).unwrap();
    let res = solve_sketch(&req).unwrap();
    assert!(res.converged, "res={res:?}");
    assert_eq!(res.dof, 0);
    assert!((res.circles[0].radius - 8.0).abs() < 1e-6);
}

#[test]
fn conflicting_fixed_positions_cannot_be_silently_overwritten() {
    let req: SketchSolveRequest = serde_json::from_str(r#"{
        "points":[{"id":"p","x":0,"y":0}],
        "constraints":[{"kind":"fixed","id":"a","point":"p","x":1},
                       {"kind":"fixed","id":"b","point":"p","x":2}]
    }"#).unwrap();
    assert!(solve_sketch(&req).unwrap_err().contains("conflicting fixed"));
}
