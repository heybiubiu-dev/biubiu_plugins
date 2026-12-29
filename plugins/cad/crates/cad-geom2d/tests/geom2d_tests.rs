// SPDX-License-Identifier: MIT
use cad_geom2d::{
    BoolOp2D, OsnapIndex, OsnapMode, SnapEntity, Vertex2, boolean_polygons_2d,
    offset_polyline_bulge, resolve_self_intersections,
};
use std::time::Instant;

#[test]
fn osnap_10k_entities_fast_and_accurate() {
    let mut ents = Vec::with_capacity(10_000);
    for i in 0..10_000 {
        let x = (i % 100) as f64 * 20.0;
        let y = (i / 100) as f64 * 20.0;
        if i % 3 == 0 {
            ents.push(SnapEntity::Circle {
                id: format!("c{i}"),
                center: [x + 5.0, y + 5.0],
                radius: 4.0,
            });
        } else {
            ents.push(SnapEntity::Line {
                id: format!("l{i}"),
                start: [x, y],
                end: [x + 10.0, y],
            });
        }
    }
    let idx = OsnapIndex::build(ents);
    // Warm up query path then time 20 queries.
    let _ = idx.query([1000.0, 1000.0], 15.0, &[], None);
    let t0 = Instant::now();
    let hits = idx.query(
        [1000.1, 1000.1],
        10.0,
        &[OsnapMode::Endpoint, OsnapMode::Midpoint, OsnapMode::Center, OsnapMode::Quadrant],
        None,
    );
    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
    assert!(!hits.is_empty());
    assert!(elapsed_ms < 5.0, "10k OSNAP query took {elapsed_ms:.3} ms (expected < 5 ms)");
}

#[test]
fn osnap_intersection_perpendicular_tangent() {
    let idx = OsnapIndex::build(vec![
        SnapEntity::Line { id: "h".into(), start: [0.0, 10.0], end: [20.0, 10.0] },
        SnapEntity::Line { id: "v".into(), start: [10.0, 0.0], end: [10.0, 20.0] },
        SnapEntity::Circle { id: "c".into(), center: [50.0, 0.0], radius: 10.0 },
    ]);
    let ix = idx.query([10.2, 10.2], 3.0, &[OsnapMode::Intersection], None);
    assert!(ix.iter().any(|h| (h.point[0] - 10.0).abs() < 1e-4 && (h.point[1] - 10.0).abs() < 1e-4));

    let perp = idx.query([5.0, 10.0], 3.0, &[OsnapMode::Perpendicular], Some([5.0, 0.0]));
    assert!(perp.iter().any(|h| (h.point[0] - 5.0).abs() < 1e-4 && (h.point[1] - 10.0).abs() < 1e-4));

    // From (50, 20) to circle (50,0) r=10: tangent points have y = r^2 / d = 5.0
    let tan = idx.query([58.66, 5.0], 3.0, &[OsnapMode::Tangent], Some([50.0, 20.0]));
    assert!(tan.iter().any(|h| (h.point[1] - 5.0).abs() < 1e-2));
}

#[test]
fn bulge_offset_preserves_arcs_and_booleans_eliminate_bowties() {
    // Rounded-end slot (two straight sides + two semicircular arcs bulge=1.0).
    let slot = vec![
        Vertex2 { x: 0.0, y: 0.0, bulge: 0.0 },
        Vertex2 { x: 40.0, y: 0.0, bulge: 1.0 },
        Vertex2 { x: 40.0, y: 20.0, bulge: 0.0 },
        Vertex2 { x: 0.0, y: 20.0, bulge: 1.0 },
    ];
    let out = offset_polyline_bulge(&slot, true, -5.0);
    assert!(!out.is_empty());
    assert!(
        out[0].vertices.iter().any(|v| v.bulge.abs() > 0.5),
        "bulge arcs must be preserved after offset"
    );
    assert!(out[0].area.abs() > 800.0 + std::f64::consts::PI * 100.0);

    // Boolean union of two overlapping squares
    let sq_a = vec![
        Vertex2 { x: 0.0, y: 0.0, bulge: 0.0 },
        Vertex2 { x: 10.0, y: 0.0, bulge: 0.0 },
        Vertex2 { x: 10.0, y: 10.0, bulge: 0.0 },
        Vertex2 { x: 0.0, y: 10.0, bulge: 0.0 },
    ];
    let sq_b = vec![
        Vertex2 { x: 5.0, y: 0.0, bulge: 0.0 },
        Vertex2 { x: 15.0, y: 0.0, bulge: 0.0 },
        Vertex2 { x: 15.0, y: 10.0, bulge: 0.0 },
        Vertex2 { x: 5.0, y: 10.0, bulge: 0.0 },
    ];
    let u = boolean_polygons_2d(&sq_a, &sq_b, BoolOp2D::Union);
    assert_eq!(u.len(), 1);
    assert!((u[0].area.abs() - 150.0).abs() < 1e-2);

    let d = boolean_polygons_2d(&sq_a, &sq_b, BoolOp2D::Difference);
    assert!((d[0].area.abs() - 50.0).abs() < 1e-2);

    let i = boolean_polygons_2d(&sq_a, &sq_b, BoolOp2D::Intersection);
    assert!((i[0].area.abs() - 50.0).abs() < 1e-2);

    let x = boolean_polygons_2d(&sq_a, &sq_b, BoolOp2D::Xor);
    let x_area: f64 = x.iter().map(|p| p.area.abs()).sum();
    assert!((x_area - 100.0).abs() < 1e-2);

    // Self-intersecting bowtie repaired into two disjoint triangles (total area = 50).
    let bowtie = vec![[0.0, 0.0], [10.0, 10.0], [10.0, 0.0], [0.0, 10.0]];
    let repaired = resolve_self_intersections(&bowtie);
    assert_eq!(repaired.len(), 2, "bowtie must split into 2 simple triangles");
    let total_area: f64 = repaired.iter().map(|p| p.area.abs()).sum();
    assert!((total_area - 50.0).abs() < 1e-2);
}

#[test]
fn bulge_snaps_follow_only_the_actual_semicircle() {
    let idx = OsnapIndex::build(vec![SnapEntity::Polyline {
        id: "arc".into(),
        vertices: vec![Vertex2 { x: -5., y: 0., bulge: 1. }, Vertex2 { x: 5., y: 0., bulge: 0. }],
        closed: false,
    }]);
    let foot = idx.query([0., -5.], 0.01, &[OsnapMode::Perpendicular], Some([0., -10.]));
    assert_eq!(foot.len(), 1);
    let hits = idx.query([0., 0.], 6., &[OsnapMode::Tangent], Some([10., 0.]));
    assert_eq!(hits.len(), 1);
    assert!((hits[0].point[0] - 2.5).abs() < 1e-9 && hits[0].point[1] < 0.);
}
