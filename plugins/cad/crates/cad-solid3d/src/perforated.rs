// SPDX-License-Identifier: MIT
//! Extrude a perforated rectangular section once. Split both caps on the same
//! grid; internal seams share vertices and never generate internal side walls.
use crate::builders::{MAX_CELLS, MIN_PRIMITIVE_DIM_MM};
use crate::{SolidFeature, SolidMesh, checked_metrics, weld_triangles};
use cad_geom2d::signed_area_2d;
use mitcad_geom2d::triangulate::triangulate;

type P = [f64; 2];
const GAP: f64 = 1e-5;

pub(super) fn plate(mut node: &SolidFeature) -> Option<SolidMesh> {
    let mut holes = Vec::new();
    let mut low = f64::NEG_INFINITY;
    let mut high = f64::INFINITY;
    let mut budget = MAX_CELLS;
    while let SolidFeature::Subtract { a, b } = node {
        let SolidFeature::Cylinder {
            radius,
            height,
            center: [x, y, z],
            segments,
        } = **b
        else {
            return None;
        };
        if !(radius >= MIN_PRIMITIVE_DIM_MM && height >= MIN_PRIMITIVE_DIM_MM) {
            return None;
        }
        let count = segments.max(8);
        budget = budget.checked_sub(count)?;
        low = low.max(z - height / 2.);
        high = high.min(z + height / 2.);
        holes.push(
            (0..count)
                .map(|i| {
                    let t = std::f64::consts::TAU * (i as f64 / count as f64);
                    [x + radius * t.cos(), y + radius * t.sin()]
                })
                .collect(),
        );
        node = a;
    }
    let SolidFeature::Box {
        width,
        depth,
        height,
        center: [x, y, z],
    } = *node
    else {
        return None;
    };
    if holes.len() < 2
        || ![width, depth, height]
            .iter()
            .all(|&d| d.is_finite() && d >= MIN_PRIMITIVE_DIM_MM)
        || low > z - height / 2.
        || high < z + height / 2.
    {
        return None;
    }
    let (l, r, b, t) = (
        x - width / 2.,
        x + width / 2.,
        y - depth / 2.,
        y + depth / 2.,
    );
    extrude(
        &[[l, b], [r, b], [r, t], [l, t]],
        &holes,
        height,
        z - height / 2.,
    )
}

fn bounds(points: &[P]) -> [P; 2] {
    let mut lo = [f64::INFINITY; 2];
    let mut hi = [f64::NEG_INFINITY; 2];
    for p in points {
        for j in 0..2 {
            lo[j] = lo[j].min(p[j]);
            hi[j] = hi[j].max(p[j]);
        }
    }
    [lo, hi]
}

fn cuts(boxes: &[[P; 2]], axis: usize, start: f64, end: f64) -> Vec<f64> {
    let mut ranges: Vec<_> = boxes.iter().map(|[a, b]| (a[axis], b[axis])).collect();
    ranges.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut edge = ranges[0].1;
    let mut grid = vec![start];
    for (a, b) in ranges {
        if a - edge > GAP {
            grid.push((edge + a) * 0.5);
        }
        edge = edge.max(b);
    }
    grid.push(end);
    grid
}

pub(super) fn extrude(outer: &[P], holes: &[Vec<P>], height: f64, z: f64) -> Option<SolidMesh> {
    if holes.is_empty() || holes.len() > 4096 {
        return None;
    }
    let outer = if outer.first() == outer.last() {
        outer.get(1..)?
    } else {
        outer
    };
    let [[l, b], [r, t]] = bounds(outer);
    if outer.len() != 4
        || ![[l, b], [r, b], [r, t], [l, t]]
            .iter()
            .all(|p| outer.contains(p))
        || signed_area_2d(outer).abs() < (r - l) * (t - b) * 0.99
    {
        return None;
    }
    let mut area = (r - l) * (t - b);
    let mut boxes = Vec::<[P; 2]>::new();
    let mut rings = Vec::new();
    let mut budget = MAX_CELLS;
    for hole in holes {
        let mut ring = hole.clone();
        if ring.first() == ring.last() {
            ring.pop();
        }
        budget = budget.checked_sub(ring.len())?;
        if ring.len() < 3 || ring.len() > 4096 || !ring.iter().flatten().all(|v| v.is_finite()) {
            return None;
        }
        let [lo, hi] = bounds(&ring);
        if lo[0] <= l + GAP
            || lo[1] <= b + GAP
            || hi[0] >= r - GAP
            || hi[1] >= t - GAP
            || boxes
                .iter()
                .any(|[a, c]| (0..2).all(|j| lo[j] <= c[j] + GAP && hi[j] >= a[j] - GAP))
        {
            return None;
        }
        // Strictly convex, simple contours only. Reject stars as well as concavities.
        let signed = signed_area_2d(&ring);
        if signed > 0. {
            ring.reverse();
        }
        for (i, &p) in ring.iter().enumerate() {
            let k = (i + 1) % ring.len();
            let q = ring[k];
            if ring.iter().enumerate().any(|(j, v)| {
                j != i && j != k && (q[0] - p[0]) * (v[1] - p[1]) >= (q[1] - p[1]) * (v[0] - p[0])
            }) {
                return None;
            }
        }
        area -= signed.abs();
        boxes.push([lo, hi]);
        rings.push(ring);
    }
    let xs = cuts(&boxes, 0, l, r);
    let ys = cuts(&boxes, 1, b, t);
    let nx = xs.len() - 1;
    let ny = ys.len() - 1;
    if nx * ny > holes.len() * 4 {
        return None;
    }
    let mut cells = vec![Vec::new(); nx * ny];
    for ([a, _], ring) in boxes.iter().zip(rings) {
        let x = xs.partition_point(|&v| v < a[0]) - 1;
        let y = ys.partition_point(|&v| v < a[1]) - 1;
        cells[y * nx + x].push(ring);
    }
    let mut tris = Vec::new();
    let top = |[x, y, _]: [f64; 3]| [x, y, z + height];
    for (j, y) in ys.windows(2).enumerate() {
        for (i, x) in xs.windows(2).enumerate() {
            let mut points = vec![
                [x[0], y[0], z],
                [x[1], y[0], z],
                [x[1], y[1], z],
                [x[0], y[1], z],
            ];
            let mut wall = |a, b| {
                tris.push([a, b, top(b)]);
                tris.push([a, top(b), top(a)]);
            };
            for (k, outside) in [j == 0, i + 1 == nx, j + 1 == ny, i == 0]
                .into_iter()
                .enumerate()
            {
                if outside {
                    wall(points[k], points[(k + 1) % 4]);
                }
            }
            let mut inner = Vec::new();
            for ring in &cells[j * nx + i] {
                let start = points.len();
                points.extend(ring.iter().map(|&[x, y]| [x, y, z]));
                for k in 0..ring.len() {
                    wall(points[start + k], points[start + (k + 1) % ring.len()]);
                }
                inner.push((start as u32..points.len() as u32).collect());
            }
            if points.len() > 4096 {
                return None;
            }
            let cap = triangulate(&points, &[0, 1, 2, 3], &inner);
            if cap.len() != points.len() + 2 * inner.len() - 2 {
                return None;
            }
            for triangle in cap {
                let [a, b, c] = triangle.map(|id| points[id as usize]);
                if (b[0] - a[0]) * (c[1] - a[1]) <= (b[1] - a[1]) * (c[0] - a[0]) {
                    return None;
                }
                tris.push([a, c, b]);
                tris.push([top(a), top(b), top(c)]);
            }
        }
    }
    let mesh = weld_triangles(&tris, 1e-6);
    let metrics = checked_metrics(&mesh).ok()?;
    ((metrics.volume_mm3 - area * height).abs() <= 1e-8 * area * height).then_some(mesh)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn stock(n: usize) -> SolidFeature {
        let mut f = SolidFeature::Box {
            width: 160.,
            depth: 120.,
            height: 12.,
            center: [0., 0., 6.],
        };
        for i in 0..n {
            let c = SolidFeature::Cylinder {
                radius: 4.,
                height: 20.,
                segments: 32,
                center: [-70. + 20. * (i % 8) as f64, -50. + 20. * (i / 8) as f64, 6.],
            };
            f = SolidFeature::Subtract {
                a: Box::new(f),
                b: Box::new(c),
            };
        }
        f
    }
    #[test]
    fn perforations_have_polygon_volume_and_genus() {
        let m = plate(&stock(48)).unwrap();
        let v = checked_metrics(&m).unwrap();
        let expected = 12. * (160. * 120. - 48. * 16. * 16. * (std::f64::consts::TAU / 32.).sin());
        assert!((v.volume_mm3 - expected).abs() < 1e-6);
        assert_eq!(
            m.positions.len() as i64 - m.indices.len() as i64 / 2,
            2 - 2 * 48
        );
    }
    #[test]
    fn partial_overlapping_and_outside_cuts_are_not_optimized() {
        assert!(plate(&stock(49)).is_none());
        for center in [[-70., -50., 6.], [-50., -50., 11.], [-76., 0., 6.]] {
            let mut f = stock(2);
            if let SolidFeature::Subtract { b, .. } = &mut f {
                **b = SolidFeature::Cylinder {
                    radius: 4.,
                    height: 20.,
                    segments: 32,
                    center,
                };
            }
            assert!(plate(&f).is_none());
        }
    }
}
