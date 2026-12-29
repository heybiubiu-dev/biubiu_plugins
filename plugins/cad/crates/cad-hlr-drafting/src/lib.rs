// SPDX-License-Identifier: MIT
//! `cad-hlr-drafting`: Real 3D-to-2D Hidden-Line Removal (HLR) projection
//! (Front / Top / Right / Iso / Section), ISO/GB/ASME associative dimensions & GD&T
//! frames, R-Tree label anti-overlap, and millimeter `viewBox` self-contained SVG
//! emission with layer / CTB / Spot `colorMappings`.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;

use cad_solid3d::mesh::{SolidMesh, cross3, dot3, len3, norm3, sub3};
use cad_solid3d::builders::section_cut_2d;
use rstar::{AABB, RTree, RTreeObject};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectionView {
    Front,
    Top,
    Right,
    Left,
    Back,
    Bottom,
    Iso,
    Section,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathSegment2D {
    pub start: [f64; 2],
    pub end: [f64; 2],
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectedViewResult {
    pub view: ProjectionView,
    pub visible: Vec<PathSegment2D>,
    pub hidden: Vec<PathSegment2D>,
    pub centerlines: Vec<PathSegment2D>,
    pub section_hatch: Vec<PathSegment2D>,
    pub bbox_min: [f64; 2],
    pub bbox_max: [f64; 2],
}

#[derive(Clone, Debug)]
struct ProjTri {
    a: [f64; 3], // (sx, sy, depth) — larger depth is closer to camera
    b: [f64; 3],
    c: [f64; 3],
    vidx: [u32; 3],
    min: [f64; 2],
    max: [f64; 2],
}

impl RTreeObject for ProjTri {
    type Envelope = AABB<[f64; 2]>;
    fn envelope(&self) -> Self::Envelope {
        AABB::from_corners(self.min, self.max)
    }
}

#[derive(Clone, Debug)]
struct LabelRect {
    min: [f64; 2],
    max: [f64; 2],
}

impl RTreeObject for LabelRect {
    type Envelope = AABB<[f64; 2]>;
    fn envelope(&self) -> Self::Envelope {
        AABB::from_corners(self.min, self.max)
    }
}

fn camera_basis(view: ProjectionView, section_normal: Option<[f64; 3]>) -> ([f64; 3], [f64; 3], [f64; 3]) {
    // Returns (right, up, towards_camera). Depth = dot(p, towards_camera).
    match view {
        ProjectionView::Front => ([1.0, 0.0, 0.0], [0.0, 0.0, 1.0], [0.0, -1.0, 0.0]),
        ProjectionView::Top => ([1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]),
        ProjectionView::Right => ([0.0, 1.0, 0.0], [0.0, 0.0, 1.0], [1.0, 0.0, 0.0]),
        ProjectionView::Left => ([0.0, -1.0, 0.0], [0.0, 0.0, 1.0], [-1.0, 0.0, 0.0]),
        ProjectionView::Back => ([-1.0, 0.0, 0.0], [0.0, 0.0, 1.0], [0.0, 1.0, 0.0]),
        ProjectionView::Bottom => ([1.0, 0.0, 0.0], [0.0, -1.0, 0.0], [0.0, 0.0, -1.0]),
        ProjectionView::Iso => {
            let fwd = norm3([1.0, -1.0, 1.0]);
            let right = norm3(cross3([0.0, 0.0, 1.0], fwd));
            let up = norm3(cross3(fwd, right));
            // Standard front-right-top isometric view
            (right, up, fwd)
        }
        ProjectionView::Section => {
            let cam = norm3(section_normal.unwrap_or([0.0, -1.0, 0.0]));
            let ref_up = if cam[2].abs() < 0.9 { [0.0, 0.0, 1.0] } else { [0.0, 1.0, 0.0] };
            let right = norm3(cross3(ref_up, cam));
            let up = norm3(cross3(cam, right));
            (right, up, cam)
        }
    }
}

// Barycentric weights and depth separation are affine along an edge.
// Clip against all four half-spaces instead of sampling past thin occluders.
fn hidden_interval(p0: [f64; 3], p1: [f64; 3], tri: &ProjTri, eps: f64) -> Option<(f64, f64)> {
    let a = sub3(tri.a, tri.c);
    let b = sub3(tri.b, tri.c);
    let det = a[0] * b[1] - a[1] * b[0];
    let constraints = |p| {
        let d = sub3(p, tri.c);
        let u = (d[0] * b[1] - d[1] * b[0]) / det;
        let v = (a[0] * d[1] - a[1] * d[0]) / det;
        [u, v, 1.0 - u - v, u * a[2] + v * b[2] - d[2] - eps]
    };
    let (mut lo, mut hi) = (0.0_f64, 1.0_f64);
    for (left, right) in constraints(p0).into_iter().zip(constraints(p1)) {
        if left < 0.0 && right < 0.0 {
            return None;
        }
        if left < 0.0 {
            lo = lo.max(left / (left - right));
        } else if right < 0.0 {
            hi = hi.min(left / (left - right));
        }
    }
    (lo < hi).then_some((lo, hi))
}

/// Projects a 3D `SolidMesh` into 2D paths with real R-Tree depth occlusion HLR.
pub fn project_hlr_view(
    mesh: &SolidMesh,
    view: ProjectionView,
    section_point: Option<[f64; 3]>,
    section_normal: Option<[f64; 3]>,
) -> Result<ProjectedViewResult, String> {
    if mesh.positions.is_empty() || mesh.indices.is_empty() {
        return Err("cannot project empty mesh".into());
    }
    if mesh.indices.iter().flatten().any(|&i| i as usize >= mesh.positions.len()) {
        return Err("mesh index out of range".into());
    }
    let (right, up, cam) = camera_basis(view, section_normal);
    let proj = |p: [f64; 3]| -> [f64; 3] { [dot3(p, right), dot3(p, up), dot3(p, cam)] };

    let proj_verts: Vec<[f64; 3]> = mesh.positions.iter().copied().map(proj).collect();

    let mut face_normals: Vec<[f64; 3]> = Vec::with_capacity(mesh.indices.len());
    let mut is_sliver: Vec<bool> = Vec::with_capacity(mesh.indices.len());
    let mut rtree_tris: Vec<ProjTri> = Vec::with_capacity(mesh.indices.len());
    let mut edge_faces: BTreeMap<(u32, u32), Vec<usize>> = BTreeMap::new();

    for (fi, &tri) in mesh.indices.iter().enumerate() {
        let a3 = mesh.positions[tri[0] as usize];
        let b3 = mesh.positions[tri[1] as usize];
        let c3 = mesh.positions[tri[2] as usize];
        let cr = cross3(sub3(b3, a3), sub3(c3, a3));
        let twice_area = len3(cr);
        let e0 = len3(sub3(b3, a3));
        let e1 = len3(sub3(c3, b3));
        let e2 = len3(sub3(a3, c3));
        let longest = e0.max(e1).max(e2).max(1e-12);
        let alt = twice_area / longest;
        is_sliver.push(alt < 1e-3 && (alt / longest) < 1e-3);
        let n = norm3(cr);
        face_normals.push(n);

        let pa = proj_verts[tri[0] as usize];
        let pb = proj_verts[tri[1] as usize];
        let pc = proj_verts[tri[2] as usize];
        let min_x = pa[0].min(pb[0]).min(pc[0]);
        let max_x = pa[0].max(pb[0]).max(pc[0]);
        let min_y = pa[1].min(pb[1]).min(pc[1]);
        let max_y = pa[1].max(pb[1]).max(pc[1]);
        let area2 = ((pb[0] - pa[0]) * (pc[1] - pa[1]) - (pb[1] - pa[1]) * (pc[0] - pa[0])).abs();
        if area2 > 1e-8 {
            rtree_tris.push(ProjTri {
                a: pa,
                b: pb,
                c: pc,
                vidx: tri,
                min: [min_x, min_y],
                max: [max_x, max_y],
            });
        }
        for (u, v) in [(tri[0], tri[1]), (tri[1], tri[2]), (tri[2], tri[0])] {
            let key = if u < v { (u, v) } else { (v, u) };
            edge_faces.entry(key).or_default().push(fi);
        }
    }

    if is_sliver.iter().any(|&s| s) {
        let mut adj_normal_acc = vec![[0.0_f64; 3]; mesh.indices.len()];
        for (&(u, v), faces) in &edge_faces {
            if let [f1, f2] = faces.as_slice() {
                let s1 = is_sliver[*f1];
                let s2 = is_sliver[*f2];
                if s1 != s2 {
                    let edge_len = len3(sub3(mesh.positions[v as usize], mesh.positions[u as usize]));
                    let (sliver_idx, neighbor_n) = if s1 {
                        (*f1, face_normals[*f2])
                    } else {
                        (*f2, face_normals[*f1])
                    };
                    adj_normal_acc[sliver_idx][0] += neighbor_n[0] * edge_len;
                    adj_normal_acc[sliver_idx][1] += neighbor_n[1] * edge_len;
                    adj_normal_acc[sliver_idx][2] += neighbor_n[2] * edge_len;
                }
            }
        }
        for (fi, acc) in adj_normal_acc.into_iter().enumerate() {
            if is_sliver[fi] && len3(acc) > 1e-12 {
                face_normals[fi] = norm3(acc);
            }
        }
    }

    let tri_tree = RTree::bulk_load(rtree_tris);

    let mut bmin = [f64::INFINITY; 2];
    let mut bmax = [f64::NEG_INFINITY; 2];
    for pv in &proj_verts {
        bmin[0] = bmin[0].min(pv[0]);
        bmin[1] = bmin[1].min(pv[1]);
        bmax[0] = bmax[0].max(pv[0]);
        bmax[1] = bmax[1].max(pv[1]);
    }
    if !bmin.iter().chain(&bmax).all(|v| v.is_finite()) {
        return Err("non-finite projection bounds".into());
    }
    let diag = (bmax[0] - bmin[0]).hypot(bmax[1] - bmin[1]).max(1.0);
    let depth_eps = diag * 1e-4;

    let mut visible = Vec::new();
    let mut hidden = Vec::new();
    let crease_cos = 22.0_f64.to_radians().cos();

    for (&(u, v), faces) in &edge_faces {
        let is_feature = match faces.as_slice() {
            [_single] => true,
            [f1, f2] => {
                let n1 = face_normals[*f1];
                let n2 = face_normals[*f2];
                let sharp = dot3(n1, n2) < crease_cos;
                let d1 = dot3(n1, cam);
                let d2 = dot3(n2, cam);
                // Exclude coplanar edge-on interior diagonals while keeping silhouettes of
                // curved cylinders (including high-segment bores) whose facet normal is orthogonal to the view ray.
                let non_coplanar = dot3(n1, n2) < 1.0 - 1e-9;
                let sil = non_coplanar && ((d1 > 1e-6 && d2 <= 1e-6) || (d2 > 1e-6 && d1 <= 1e-6));
                sharp || sil
            }
            _ => true,
        };
        if !is_feature {
            continue;
        }
        let p0 = proj_verts[u as usize];
        let p1 = proj_verts[v as usize];
        let seg_len = (p1[0] - p0[0]).hypot(p1[1] - p0[1]);
        if seg_len < 1e-4 {
            continue;
        }

        let env = AABB::from_corners([p0[0], p0[1]], [p1[0], p1[1]]);
        let mut intervals: Vec<_> = tri_tree.locate_in_envelope_intersecting(env)
            .filter(|tri| !(tri.vidx.contains(&u) && tri.vidx.contains(&v)))
            .filter_map(|tri| hidden_interval(p0, p1, tri, depth_eps))
            .collect();
        intervals.sort_unstable_by(|a, b| a.0.total_cmp(&b.0));
        let at = |t: f64| [
            p0[0] + (p1[0] - p0[0]) * t,
            p0[1] + (p1[1] - p0[1]) * t,
        ];
        let mut cursor = 0.0_f64;
        let mut spans = intervals.into_iter().peekable();
        while let Some((start, mut end)) = spans.next() {
            while let Some(&(_, next_end)) = spans.peek().filter(|i| i.0 <= end + 1e-10) {
                end = end.max(next_end);
                spans.next();
            }
            if start > cursor + 1e-10 {
                visible.push(PathSegment2D { start: at(cursor), end: at(start) });
            }
            hidden.push(PathSegment2D { start: at(start), end: at(end) });
            cursor = end;
        }
        if cursor < 1.0 - 1e-10 {
            visible.push(PathSegment2D { start: at(cursor), end: at(1.0) });
        }
    }

    // Smart engineering centerlines: omit 2D crosshairs on isometric views; on orthographic
    // views emit symmetry axes only when geometry is actually symmetric, add hole crosshairs
    // on detected visible circles, and draw a PCD pitch circle when >=3 equal holes share a center.
    let cx = 0.5 * (bmin[0] + bmax[0]);
    let cy = 0.5 * (bmin[1] + bmax[1]);
    let ext = 2.5_f64.min(diag * 0.03);
    let mut centerlines = Vec::new();
    if !matches!(view, ProjectionView::Iso) {
        let sym_tol = (diag * 0.02).max(0.4);
        let cell_size = sym_tol.max(0.4);
        let mut vert_buckets: BTreeMap<(i64, i64), Vec<[f64; 2]>> = BTreeMap::new();
        // Weight symmetry checks by visible segment length so dense hole chords cannot mask an asymmetric L-wall.
        let mut weighted_samples: Vec<([f64; 2], f64)> = Vec::with_capacity(visible.len() * 3);
        let mut total_w = 0.0_f64;
        for s in &visible {
            let slen = (s.end[0] - s.start[0]).hypot(s.end[1] - s.start[1]);
            if slen < 1e-6 {
                continue;
            }
            let w = slen / 3.0;
            let mid = [0.5 * (s.start[0] + s.end[0]), 0.5 * (s.start[1] + s.end[1])];
            for p in [s.start, s.end, mid] {
                let key = ((p[0] / cell_size).floor() as i64, (p[1] / cell_size).floor() as i64);
                vert_buckets.entry(key).or_default().push(p);
                weighted_samples.push((p, w));
                total_w += w;
            }
        }
        let has_near = |qx: f64, qy: f64| -> bool {
            let bx = (qx / cell_size).floor() as i64;
            let by = (qy / cell_size).floor() as i64;
            for dx in -1..=1 {
                for dy in -1..=1 {
                    if let Some(bucket) = vert_buckets.get(&(bx + dx, by + dy)) {
                        if bucket.iter().any(|p| (p[0] - qx).hypot(p[1] - qy) <= sym_tol) {
                            return true;
                        }
                    }
                }
            }
            false
        };
        let x_hit_w: f64 = weighted_samples
            .iter()
            .filter(|(p, _)| has_near(2.0 * cx - p[0], p[1]))
            .map(|(_, w)| *w)
            .sum();
        let y_hit_w: f64 = weighted_samples
            .iter()
            .filter(|(p, _)| has_near(p[0], 2.0 * cy - p[1]))
            .map(|(_, w)| *w)
            .sum();
        // Require >=92% length-weighted symmetric visible edges (tolerates T-junction splits while rejecting L-profiles).
        let is_x_sym = total_w > 0.0 && (x_hit_w / total_w) >= 0.92;
        let is_y_sym = total_w > 0.0 && (y_hit_w / total_w) >= 0.92;
        if is_y_sym {
            centerlines.push(PathSegment2D {
                start: [bmin[0] - ext, cy],
                end: [bmax[0] + ext, cy],
            });
        }
        if is_x_sym {
            centerlines.push(PathSegment2D {
                start: [cx, bmin[1] - ext],
                end: [cx, bmax[1] + ext],
            });
        }

        let circles = detect_visible_circles(&visible);
        let covered_by_axis = |ox: f64, oy: f64| -> (bool, bool) {
            (is_y_sym && (oy - cy).abs() <= 0.35, is_x_sym && (ox - cx).abs() <= 0.35)
        };
        for &(center, r) in &circles {
            let (has_h, has_v) = covered_by_axis(center[0], center[1]);
            let c_ext = r + 2.0;
            if !has_h {
                centerlines.push(PathSegment2D {
                    start: [center[0] - c_ext, center[1]],
                    end: [center[0] + c_ext, center[1]],
                });
            }
            if !has_v {
                centerlines.push(PathSegment2D {
                    start: [center[0], center[1] - c_ext],
                    end: [center[0], center[1] + c_ext],
                });
            }
        }
        // Detect >=3 equal-radius holes sharing a common pitch circle around their centroid.
        let mut used_circle = vec![false; circles.len()];
        for i in 0..circles.len() {
            if used_circle[i] {
                continue;
            }
            let r0 = circles[i].1;
            let group: Vec<usize> = (0..circles.len())
                .filter(|&j| !used_circle[j] && (circles[j].1 - r0).abs() <= 0.15)
                .collect();
            if group.len() >= 3 {
                let mut px = 0.0;
                let mut py = 0.0;
                for &j in &group {
                    px += circles[j].0[0];
                    py += circles[j].0[1];
                }
                px /= group.len() as f64;
                py /= group.len() as f64;
                let dists: Vec<f64> = group
                    .iter()
                    .map(|&j| (circles[j].0[0] - px).hypot(circles[j].0[1] - py))
                    .collect();
                let r_pcd = dists.iter().sum::<f64>() / dists.len() as f64;
                // Only emit a PCD pitch circle when it lies inside the projected part bbox
                // (avoids drawing an oversized circumcircle around 4 corner holes of a rectangular plate).
                let fits_inside_bbox = px - r_pcd >= bmin[0] - 0.5
                    && px + r_pcd <= bmax[0] + 0.5
                    && py - r_pcd >= bmin[1] - 0.5
                    && py + r_pcd <= bmax[1] + 0.5;
                if fits_inside_bbox && r_pcd > r0 * 1.5 && dists.iter().all(|&d| (d - r_pcd).abs() <= 0.25) {
                    for &j in &group {
                        used_circle[j] = true;
                    }
                    let steps = 64usize;
                    for s in 0..steps {
                        let a0 = (s as f64) * std::f64::consts::TAU / (steps as f64);
                        let a1 = ((s + 1) as f64) * std::f64::consts::TAU / (steps as f64);
                        centerlines.push(PathSegment2D {
                            start: [px + r_pcd * a0.cos(), py + r_pcd * a0.sin()],
                            end: [px + r_pcd * a1.cos(), py + r_pcd * a1.sin()],
                        });
                    }
                }
            }
        }
    }

    // Section hatch lines (45° ISO/GB metal hatch clipped across section loops).
    let mut section_hatch = Vec::new();
    if matches!(view, ProjectionView::Section) {
        let sp = section_point.unwrap_or([0.0, 0.0, 0.0]);
        let sn = section_normal.unwrap_or([0.0, -1.0, 0.0]);
        // Cuts are plane-local, whereas projected edges are world-relative.
        let mut loops = section_cut_2d(mesh, sp, sn);
        let offset = proj(sp);
        for p in loops.iter_mut().flatten() {
            p[0] += offset[0];
            p[1] += offset[1];
        }
        for lp in &loops {
            for i in 0..lp.len() {
                let a = lp[i];
                let b = lp[(i + 1) % lp.len()];
                visible.push(PathSegment2D { start: a, end: b });
            }
        }
        if !loops.is_empty() {
            section_hatch = generate_45_hatch(&loops, (diag / 28.0).max(2.0));
        }
    }

    Ok(ProjectedViewResult {
        view,
        visible,
        hidden,
        centerlines,
        section_hatch,
        bbox_min: bmin,
        bbox_max: bmax,
    })
}

fn chain_segments(segs: &[PathSegment2D]) -> Vec<(Vec<[f64; 2]>, bool)> {
    const TOL: f64 = 1e-3;
    const CELL: f64 = 1e-3;
    if segs.is_empty() {
        return Vec::new();
    }
    let key = |p: [f64; 2]| ((p[0] / CELL).round() as i64, (p[1] / CELL).round() as i64);
    let mut adj: BTreeMap<(i64, i64), Vec<(usize, bool)>> = BTreeMap::new();
    for (idx, s) in segs.iter().enumerate() {
        adj.entry(key(s.start)).or_default().push((idx, false));
        adj.entry(key(s.end)).or_default().push((idx, true));
    }
    let take_next = |pt: [f64; 2], prev_pt: Option<[f64; 2]>, used: &mut [bool]| -> Option<[f64; 2]> {
        let (bx, by) = key(pt);
        let mut fallback: Option<(usize, [f64; 2])> = None;
        for dx in -1..=1 {
            for dy in -1..=1 {
                if let Some(entries) = adj.get(&(bx + dx, by + dy)) {
                    for &(idx, is_end) in entries {
                        if used[idx] {
                            continue;
                        }
                        let s = &segs[idx];
                        let here = if is_end { s.end } else { s.start };
                        if (here[0] - pt[0]).hypot(here[1] - pt[1]) <= TOL {
                            let other = if is_end { s.start } else { s.end };
                            let is_backtrack = prev_pt
                                .map(|pp| (other[0] - pp[0]).hypot(other[1] - pp[1]) <= TOL)
                                .unwrap_or(false);
                            if !is_backtrack {
                                used[idx] = true;
                                return Some(other);
                            }
                            if fallback.is_none() {
                                fallback = Some((idx, other));
                            }
                        }
                    }
                }
            }
        }
        if let Some((idx, other)) = fallback {
            used[idx] = true;
            return Some(other);
        }
        None
    };
    let mut used = vec![false; segs.len()];
    let mut chains = Vec::new();
    for i in 0..segs.len() {
        if used[i] {
            continue;
        }
        used[i] = true;
        let mut pts = vec![segs[i].start, segs[i].end];
        while let Some(next) = take_next(
            *pts.last().unwrap(),
            (pts.len() >= 2).then(|| pts[pts.len() - 2]),
            &mut used,
        ) {
            pts.push(next);
        }
        while let Some(prev) = take_next(pts[0], (pts.len() >= 2).then(|| pts[1]), &mut used) {
            pts.insert(0, prev);
        }
        let closed = pts.len() >= 3
            && (pts[0][0] - pts[pts.len() - 1][0]).hypot(pts[0][1] - pts[pts.len() - 1][1]) <= TOL;
        if closed {
            pts.pop();
        }
        chains.push((pts, closed));
    }
    chains
}

fn detect_visible_circles(visible: &[PathSegment2D]) -> Vec<([f64; 2], f64)> {
    const CELL: f64 = 1e-2;
    const TOL: f64 = 1e-2;
    if visible.is_empty() {
        return Vec::new();
    }
    let key = |p: [f64; 2]| ((p[0] / CELL).round() as i64, (p[1] / CELL).round() as i64);
    let mut adj: BTreeMap<(i64, i64), Vec<usize>> = BTreeMap::new();
    for (idx, s) in visible.iter().enumerate() {
        adj.entry(key(s.start)).or_default().push(idx);
        adj.entry(key(s.end)).or_default().push(idx);
    }
    let mut visited = vec![false; visible.len()];
    let mut out: Vec<([f64; 2], f64)> = Vec::new();
    for start_idx in 0..visible.len() {
        if visited[start_idx] {
            continue;
        }
        visited[start_idx] = true;
        let mut stack = vec![start_idx];
        let mut raw_pts: Vec<[f64; 2]> = Vec::new();
        while let Some(curr) = stack.pop() {
            let s = &visible[curr];
            raw_pts.push(s.start);
            raw_pts.push(s.end);
            for pt in [s.start, s.end] {
                let (bx, by) = key(pt);
                for dx in -1..=1 {
                    for dy in -1..=1 {
                        if let Some(neighbors) = adj.get(&(bx + dx, by + dy)) {
                            for &ni in neighbors {
                                if visited[ni] {
                                    continue;
                                }
                                let ns = &visible[ni];
                                if (ns.start[0] - pt[0]).hypot(ns.start[1] - pt[1]) <= TOL
                                    || (ns.end[0] - pt[0]).hypot(ns.end[1] - pt[1]) <= TOL
                                {
                                    visited[ni] = true;
                                    stack.push(ni);
                                }
                            }
                        }
                    }
                }
            }
        }
        // Deduplicate vertices within 1e-3 mm.
        let mut unique_buckets: BTreeMap<(i64, i64), Vec<[f64; 2]>> = BTreeMap::new();
        let mut unique_pts: Vec<[f64; 2]> = Vec::new();
        for p in raw_pts {
            let k = ((p[0] * 500.0).round() as i64, (p[1] * 500.0).round() as i64);
            let mut exists = false;
            'outer: for dx in -1..=1 {
                for dy in -1..=1 {
                    if let Some(bucket) = unique_buckets.get(&(k.0 + dx, k.1 + dy)) {
                        if bucket.iter().any(|q| (q[0] - p[0]).hypot(q[1] - p[1]) <= 1e-3) {
                            exists = true;
                            break 'outer;
                        }
                    }
                }
            }
            if !exists {
                unique_buckets.entry(k).or_default().push(p);
                unique_pts.push(p);
            }
        }
        if unique_pts.len() < 12 {
            continue;
        }
        let mut min_x = f64::INFINITY;
        let mut max_x = f64::NEG_INFINITY;
        let mut min_y = f64::INFINITY;
        let mut max_y = f64::NEG_INFINITY;
        for p in &unique_pts {
            min_x = min_x.min(p[0]);
            max_x = max_x.max(p[0]);
            min_y = min_y.min(p[1]);
            max_y = max_y.max(p[1]);
        }
        let wx = max_x - min_x;
        let wy = max_y - min_y;
        let ox = 0.5 * (min_x + max_x);
        let oy = 0.5 * (min_y + max_y);
        let r = 0.25 * (wx + wy);
        if r < 1.5 {
            continue;
        }
        if (wx - wy).abs() > (0.04 * 2.0 * r).max(0.25) {
            continue;
        }
        let tol = (0.04 * r).max(0.2);
        if !unique_pts.iter().all(|p| ((p[0] - ox).hypot(p[1] - oy) - r).abs() <= tol) {
            continue;
        }
        let mut quads = [false; 4];
        for p in &unique_pts {
            let dx = p[0] - ox;
            let dy = p[1] - oy;
            let q = match (dx >= 0.0, dy >= 0.0) {
                (true, true) => 0,
                (false, true) => 1,
                (false, false) => 2,
                (true, false) => 3,
            };
            quads[q] = true;
        }
        if !quads.into_iter().all(|v| v) {
            continue;
        }
        let dup = out
            .iter()
            .any(|&(c, cr)| (c[0] - ox).hypot(c[1] - oy) <= 0.25 && (cr - r).abs() <= 0.25);
        if !dup {
            out.push(([ox, oy], r));
        }
    }
    out
}

fn format_chained_paths(svg: &mut String, segs: &[PathSegment2D], tx: impl Fn([f64; 2]) -> [f64; 2]) {
    for (pts, closed) in chain_segments(segs) {
        if pts.len() < 2 {
            continue;
        }
        let mut d = String::with_capacity(pts.len() * 18);
        let p0 = tx(pts[0]);
        let _ = write!(d, "M {:.3} {:.3}", p0[0], p0[1]);
        for &p in &pts[1..] {
            let tp = tx(p);
            let _ = write!(d, " L {:.3} {:.3}", tp[0], tp[1]);
        }
        if closed {
            d.push_str(" Z");
        }
        let _ = writeln!(svg, "      <path d=\"{d}\"/>");
    }
}

fn trim_2dp(val: f64) -> String {
    let s = format!("{val:.2}");
    let trimmed = s.trim_end_matches('0').trim_end_matches('.');
    if trimmed.is_empty() {
        "0".to_string()
    } else {
        trimmed.to_string()
    }
}

fn dedup_segments(segs: &[PathSegment2D]) -> Vec<PathSegment2D> {
    let q = |p: [f64; 2]| ((p[0] * 1000.0).round() as i64, (p[1] * 1000.0).round() as i64);
    let mut seen: std::collections::HashSet<((i64, i64), (i64, i64))> =
        std::collections::HashSet::with_capacity(segs.len());
    let mut out = Vec::with_capacity(segs.len());
    for s in segs {
        let a = q(s.start);
        let b = q(s.end);
        let key = if a <= b { (a, b) } else { (b, a) };
        if seen.insert(key) {
            out.push(s.clone());
        }
    }
    out
}

fn format_iso_scale_label(scale_ratio: f64) -> String {
    if !scale_ratio.is_finite() || scale_ratio <= 1e-6 {
        "1:1".to_string()
    } else if scale_ratio >= 1.0 - 1e-6 {
        format!("1:{}", trim_2dp(scale_ratio))
    } else {
        format!("{}:1", trim_2dp(1.0 / scale_ratio))
    }
}

fn generate_45_hatch(loops: &[Vec<[f64; 2]>], spacing: f64) -> Vec<PathSegment2D> {
    let mut min_d = f64::INFINITY;
    let mut max_d = f64::NEG_INFINITY;
    for lp in loops {
        for p in lp {
            let d = p[1] - p[0];
            min_d = min_d.min(d);
            max_d = max_d.max(d);
        }
    }
    let mut out = Vec::new();
    let mut c = min_d + spacing * 0.5;
    while c < max_d {
        // Line y = x + c -> intersect with every segment.
        let mut xs = Vec::new();
        for lp in loops {
            let n = lp.len();
            for i in 0..n {
                let a = lp[i];
                let b = lp[(i + 1) % n];
                let fa = a[1] - a[0] - c;
                let fb = b[1] - b[0] - c;
                if (fa >= 0.0 && fb < 0.0) || (fa < 0.0 && fb >= 0.0) {
                    let t = fa / (fa - fb);
                    xs.push(a[0] + t * (b[0] - a[0]));
                }
            }
        }
        xs.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        for pair in xs.chunks_exact(2) {
            out.push(PathSegment2D {
                start: [pair[0], pair[0] + c],
                end: [pair[1], pair[1] + c],
            });
        }
        c += spacing;
    }
    out
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DimensionSpec {
    pub id: String,
    #[serde(default = "default_dim_standard")]
    pub standard: String, // "ISO" | "GB" | "ASME"
    pub p1: [f64; 2],
    pub p2: [f64; 2],
    #[serde(default)]
    pub offset: f64,
    #[serde(default)]
    pub text_override: Option<String>,
}

fn default_dim_standard() -> String {
    "ISO".to_string()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GdtFrameSpec {
    pub id: String,
    pub symbol: String, // e.g., "⊥", "∥", "◎", "□", "⌖"
    pub tolerance: String,
    #[serde(default)]
    pub datums: Vec<String>,
    pub anchor: [f64; 2],
    pub leader_end: [f64; 2],
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerColorMapping {
    pub stroke_hex: String,
    #[serde(default = "default_stroke_mm")]
    pub stroke_width_mm: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spot_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cmyk: Option<[f64; 4]>,
}

fn default_stroke_mm() -> f64 {
    0.25
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewSpec {
    pub scale_ratio: Option<f64>,
    pub origin_mm: Option<SheetPoint>,
    pub show_hidden_lines: Option<bool>,
    #[serde(alias = "showCenterLines")]
    pub show_centerlines: Option<bool>,
    #[serde(default)]
    pub source_feature_id: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SheetPoint {
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SheetSvgRequest {
    #[serde(default)]
    pub view_specs: Vec<ViewSpec>,
    #[serde(default = "full_scale")]
    pub scale_ratio: f64,
    pub title: String,
    #[serde(default = "default_standard")]
    pub standard: String,
    pub width_mm: f64,
    pub height_mm: f64,
    #[serde(default)]
    pub views: Vec<ProjectedViewResult>,
    #[serde(default)]
    pub dimensions: Vec<DimensionSpec>,
    #[serde(default)]
    pub gdt_frames: Vec<GdtFrameSpec>,
    #[serde(default)]
    pub color_mappings: BTreeMap<String, LayerColorMapping>,
    #[serde(default)]
    pub title_block_fields: BTreeMap<String, String>,
}

fn full_scale() -> f64 { 1.0 }

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SheetDiagnostic {
    pub code: String,
    pub view_index: usize,
    pub width_mm: f64,
    pub height_mm: f64,
}

fn default_standard() -> String {
    "GB/T".to_string()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SheetSvgResult {
    /// Paper center, projected model center and reciprocal scale, shared with CAD exporters.
    pub view_cells: Vec<[f64; 5]>,
    #[serde(default)]
    pub view_label_boxes: Vec<[f64; 4]>,
    pub diagnostics: Vec<SheetDiagnostic>,
    pub svg: String,
    pub width_mm: f64,
    pub height_mm: f64,
    pub color_mappings: BTreeMap<String, LayerColorMapping>,
    pub labels_staggered: usize,
}

fn xml_esc(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn default_ctb_mappings() -> BTreeMap<String, LayerColorMapping> {
    let mut m = BTreeMap::new();
    m.insert(
        "VISIBLE".to_string(),
        LayerColorMapping {
            stroke_hex: "#111317".to_string(),
            stroke_width_mm: 0.45,
            spot_name: Some("CAD_VISIBLE".to_string()),
            cmyk: Some([0.0, 0.0, 0.0, 1.0]),
        },
    );
    m.insert(
        "HIDDEN".to_string(),
        LayerColorMapping {
            stroke_hex: "#334155".to_string(),
            stroke_width_mm: 0.22,
            spot_name: Some("CAD_HIDDEN".to_string()),
            cmyk: Some([0.0, 0.0, 0.0, 0.72]),
        },
    );
    m.insert(
        "CENTER".to_string(),
        LayerColorMapping {
            stroke_hex: "#DC2626".to_string(),
            stroke_width_mm: 0.13,
            spot_name: Some("CAD_CENTER".to_string()),
            cmyk: Some([0.0, 0.9, 0.9, 0.0]),
        },
    );
    m.insert(
        "HATCH".to_string(),
        LayerColorMapping {
            stroke_hex: "#6B7280".to_string(),
            stroke_width_mm: 0.13,
            spot_name: Some("CAD_HATCH".to_string()),
            cmyk: Some([0.0, 0.0, 0.0, 0.45]),
        },
    );
    m.insert(
        "DIMS".to_string(),
        LayerColorMapping {
            stroke_hex: "#0F766E".to_string(),
            stroke_width_mm: 0.18,
            spot_name: Some("CAD_DIMS".to_string()),
            cmyk: Some([0.85, 0.0, 0.35, 0.3]),
        },
    );
    m.insert(
        "GDT".to_string(),
        LayerColorMapping {
            stroke_hex: "#1D4ED8".to_string(),
            stroke_width_mm: 0.25,
            spot_name: Some("CAD_GDT".to_string()),
            cmyk: Some([0.9, 0.55, 0.0, 0.0]),
        },
    );
    m
}

/// Emits a self-contained millimeter-`viewBox` SVG with ISO/GB/ASME dimensions, GD&T
/// feature control frames, R-Tree label anti-overlap staggering, and CTB/Spot mappings.
pub fn emit_sheet_svg(req: &SheetSvgRequest) -> SheetSvgResult {
    let w = req.width_mm.max(50.0);
    let h = req.height_mm.max(40.0);
    let mut ctb = default_ctb_mappings();
    for (k, v) in &req.color_mappings {
        ctb.insert(k.to_ascii_uppercase(), v.clone());
    }

    let get_style = |layer: &str| -> (String, f64, String) {
        let entry = ctb
            .get(&layer.to_ascii_uppercase())
            .cloned()
            .unwrap_or(LayerColorMapping {
                stroke_hex: "#111317".to_string(),
                stroke_width_mm: 0.25,
                spot_name: None,
                cmyk: None,
            });
        let spot = entry
            .spot_name
            .map(|s| format!(" data-spot-color=\"{}\"", xml_esc(&s)))
            .unwrap_or_default();
        (xml_esc(&entry.stroke_hex), entry.stroke_width_mm, spot)
    };

    let mut svg = String::with_capacity(8192);
    let _ = writeln!(
        svg,
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{w:.2}mm\" height=\"{h:.2}mm\" viewBox=\"0 0 {w:.2} {h:.2}\" data-standard=\"{}\">",
        xml_esc(&req.standard)
    );
    let _ = writeln!(
        svg,
        "  <rect x=\"0\" y=\"0\" width=\"{w:.2}\" height=\"{h:.2}\" fill=\"#FFFFFF\"/>"
    );
    // Drawing border (ISO 7200 double border: outer 10 mm frame + inner 12 mm frame)
    let _ = writeln!(
        svg,
        "  <g id=\"layer-border\" data-layer=\"BORDER\" fill=\"none\">"
    );
    let _ = writeln!(
        svg,
        "    <rect x=\"10\" y=\"10\" width=\"{:.2}\" height=\"{:.2}\" stroke=\"#0F172A\" stroke-width=\"0.65\"/>",
        w - 20.0,
        h - 20.0
    );
    let _ = writeln!(
        svg,
        "    <rect x=\"12\" y=\"12\" width=\"{:.2}\" height=\"{:.2}\" stroke=\"#475569\" stroke-width=\"0.25\"/>",
        w - 24.0,
        h - 24.0
    );
    let _ = writeln!(svg, "  </g>");

    // Place views cleanly in a 2x2 grid if multiple views are supplied.
    let mut placed_tree: RTree<LabelRect> = RTree::new();
    let mut labels_staggered = 0usize;

    let (vis_col, vis_sw, vis_spot) = get_style("VISIBLE");
    let (hid_col, hid_sw, hid_spot) = get_style("HIDDEN");
    let (ctr_col, ctr_sw, ctr_spot) = get_style("CENTER");
    let (hat_col, hat_sw, hat_spot) = get_style("HATCH");

    // Compute title block geometry anchored flush to the inner drawing frame (12 mm margin),
    // scaling proportionally on larger ISO sheets (A4 156x34, A3 186x40, A2 221x48).
    let tb_scale = (w / 297.0).sqrt().clamp(1.0, 1.45);
    let tb_w = (156.0 * tb_scale).round().min(w - 28.0);
    let tb_h = (34.0 * tb_scale).round();
    let tb_x = w - 12.0 - tb_w;
    let tb_y = h - 12.0 - tb_h;
    let tb_rect = LabelRect {
        min: [tb_x - 1.5, tb_y - 1.5],
        max: [tb_x + tb_w + 1.5, tb_y + tb_h + 1.5],
    };

    let n_views = req.views.len().max(1);
    let cols = if n_views == 1 { 1 } else { 2 };
    let rows = (n_views + cols - 1) / cols;
    let avail_w = (w - 30.0).max(20.0);
    let avail_h = (h - 34.0 - tb_h).max(20.0);
    let cell_w = avail_w / cols as f64;
    let cell_h = avail_h / rows as f64;

    // Assign standard ISO/GB first-angle or ASME third-angle slots for distinct 3/4-view sheets.
    let is_third_angle = req.standard.eq_ignore_ascii_case("ASME");
    let slot_for: Vec<(usize, usize)> = {
        let mut slots: Vec<(usize, usize)> = (0..req.views.len())
            .map(|idx| (idx % cols, idx / cols))
            .collect();
        if cols == 2 && rows == 2 && req.views.len() >= 3 {
            let has_front = req.views.iter().any(|v| v.view == ProjectionView::Front);
            let has_top = req.views.iter().any(|v| v.view == ProjectionView::Top);
            let has_right = req.views.iter().any(|v| v.view == ProjectionView::Right);
            let has_left = req.views.iter().any(|v| v.view == ProjectionView::Left);
            let has_side = has_right || has_left;
            let all_distinct = {
                let mut seen = Vec::with_capacity(req.views.len());
                req.views.iter().all(|v| {
                    let dup = seen.contains(&v.view);
                    seen.push(v.view);
                    !dup
                })
            };
            if has_front && has_top && has_side && all_distinct {
                let right_only = has_right && !has_left;
                for (idx, view) in req.views.iter().enumerate() {
                    slots[idx] = match (is_third_angle, right_only, view.view) {
                        // ISO/GB First-Angle: Right sits left of Front; Left sits right of Front; Top sits below Front.
                        (false, true, ProjectionView::Right) => (0, 0),
                        (false, true, ProjectionView::Front) => (1, 0),
                        (false, true, ProjectionView::Top) => (1, 1),
                        (false, true, _) => (0, 1),
                        (false, false, ProjectionView::Front) => (0, 0),
                        (false, false, ProjectionView::Left) => (1, 0),
                        (false, false, ProjectionView::Top) => (0, 1),
                        (false, false, _) => (1, 1),
                        // ASME Third-Angle: Top sits above Front; Right sits right of Front; Left sits left of Front.
                        (true, true, ProjectionView::Top) => (0, 0),
                        (true, true, ProjectionView::Front) => (0, 1),
                        (true, true, ProjectionView::Right) => (1, 1),
                        (true, true, _) => (1, 0),
                        (true, false, ProjectionView::Top) => (1, 0),
                        (true, false, ProjectionView::Left) => (0, 1),
                        (true, false, ProjectionView::Front) => (1, 1),
                        (true, false, _) => (0, 0),
                    };
                }
            } else if has_front && has_top && !has_side {
                // Keep FRONT and TOP vertically aligned in column 0 even when auxiliary/ISO views repeat (e.g., viewSources).
                let front_idx = req.views.iter().position(|v| v.view == ProjectionView::Front);
                let top_idx = req.views.iter().position(|v| v.view == ProjectionView::Top);
                if let (Some(fi), Some(ti)) = (front_idx, top_idx) {
                    slots[fi] = if is_third_angle { (0, 1) } else { (0, 0) };
                    slots[ti] = if is_third_angle { (0, 0) } else { (0, 1) };
                    let mut extra_row = 0usize;
                    for idx in 0..req.views.len() {
                        if idx == fi || idx == ti {
                            continue;
                        }
                        slots[idx] = (1, extra_row.min(rows - 1));
                        extra_row += 1;
                    }
                }
            }
        }
        slots
    };

    // Precompute all view placements and footprints so label collision checks see every view.
    let mut diagnostics = Vec::new();
    let mut view_cells = Vec::with_capacity(req.views.len());
    let mut view_label_boxes = Vec::with_capacity(req.views.len());
    let mut footprints: Vec<LabelRect> = Vec::with_capacity(req.views.len());
    let mut placements: Vec<(f64, f64, f64, f64, f64, f64, f64, bool, bool)> = Vec::with_capacity(req.views.len());
    for (idx, view) in req.views.iter().enumerate() {
        let (col, row) = slot_for[idx];
        let vw = view.bbox_max[0] - view.bbox_min[0];
        let vh = view.bbox_max[1] - view.bbox_min[1];
        let spec = req.view_specs.get(idx);
        let scale = spec.and_then(|s| s.scale_ratio).unwrap_or(req.scale_ratio).recip();
        let origin = spec.and_then(|s| s.origin_mm.as_ref());
        let cx = origin.map_or(15.0 + cell_w * (col as f64 + 0.5), |p| p.x);
        let mut cy = origin.map_or(15.0 + cell_h * (row as f64 + 0.5) - 4.0, |p| p.y);
        if origin.is_none()
            && cx + 16.0 > tb_x - 2.0
            && cx - 16.0 < tb_x + tb_w + 2.0
            && cy + vh * 0.5 * scale + 9.0 > tb_y - 1.5
        {
            let target_cy = tb_y - 10.5 - vh * 0.5 * scale;
            let min_cy = 15.0 + cell_h * (row as f64) + vh * 0.5 * scale + 2.0;
            if target_cy >= min_cy {
                cy = target_cy;
            } else {
                cy = cy.min(min_cy);
            }
        }
        // Keep bottom-row auto-placed views (e.g. ISO in left column) clear below top-row view labels.
        if origin.is_none() && rows == 2 && row == 1 {
            let x_min = cx - vw * 0.5 * scale;
            let x_max = cx + vw * 0.5 * scale;
            let mut min_allowed_cy = cy;
            for prev in &footprints {
                let prev_cy = 0.5 * (prev.min[1] + prev.max[1]);
                let x_overlap = prev.min[0] < x_max && x_min < prev.max[0];
                if x_overlap && prev_cy < cy {
                    let cand = prev.max[1] + 12.0 + vh * 0.5 * scale;
                    if cand > min_allowed_cy {
                        min_allowed_cy = cand;
                    }
                }
            }
            if min_allowed_cy > cy {
                let max_cy = if x_max < tb_x - 2.0 {
                    h - 22.0 - vh * 0.5 * scale
                } else {
                    tb_y - 10.5 - vh * 0.5 * scale
                };
                cy = min_allowed_cy.min(max_cy).max(cy);
            }
        }
        // Compare actual projected extents in paper space; touching edges are not overlap.
        let bounds = LabelRect {
            min: [cx - vw * scale / 2., cy - vh * scale / 2.],
            max: [cx + vw * scale / 2., cy + vh * scale / 2.],
        };
        if footprints.iter().any(|prev| (0..2).all(|i|
            prev.min[i] < bounds.max[i] && bounds.min[i] < prev.max[i]
        )) {
            diagnostics.push(SheetDiagnostic {
                code: "VIEW_OVERLAPS_VIEW".into(), view_index: idx,
                width_mm: vw * scale, height_mm: vh * scale,
            });
        }
        footprints.push(bounds);
        let exceeds_cell = if origin.is_some() {
            cx - vw * scale / 2. < 15. || cx + vw * scale / 2. > w - 15.
                || cy - vh * scale / 2. < 15. || cy + vh * scale / 2. + 8. > tb_y
        } else {
            vw * scale > cell_w || vh * scale + 8.0 > cell_h
        };
        if exceeds_cell {
            diagnostics.push(SheetDiagnostic {
                code: "VIEW_EXCEEDS_CELL".into(), view_index: idx,
                width_mm: vw * scale, height_mm: vh * scale,
            });
        }
        let mx = 0.5 * (view.bbox_min[0] + view.bbox_max[0]);
        let my = 0.5 * (view.bbox_min[1] + view.bbox_max[1]);
        view_cells.push([cx, cy, mx, my, scale]);
        placements.push((cx, cy, mx, my, scale, vw, vh, exceeds_cell, origin.is_some()));
    }

    let rects_overlap = |a: &LabelRect, b: &LabelRect| {
        a.min[0] < b.max[0] && b.min[0] < a.max[0] && a.min[1] < b.max[1] && b.min[1] < a.max[1]
    };

    let distinct_sources: BTreeSet<&str> = req
        .view_specs
        .iter()
        .filter_map(|s| s.label.as_deref().or(s.source_feature_id.as_deref()))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    let show_source_tags = distinct_sources.len() >= 2;

    for (idx, view) in req.views.iter().enumerate() {
        let (cx, cy, mx, my, scale, _vw, vh, exceeds_cell, has_origin) = placements[idx];
        let spec = req.view_specs.get(idx);
        let tx = |p: [f64; 2]| -> [f64; 2] { [cx + (p[0] - mx) * scale, cy - (p[1] - my) * scale] };
        let tx_ctr = |p: [f64; 2]| -> [f64; 2] {
            let pt = tx(p);
            [pt[0].clamp(13.0, w - 13.0), pt[1].clamp(13.0, h - 13.0)]
        };

        let vname = format!("{:?}", view.view).to_ascii_uppercase();
        let kind_count = req.views.iter().filter(|v| v.view == view.view).count();
        let vlabel = if kind_count > 1 || show_source_tags {
            let tag = spec
                .and_then(|s| s.label.as_deref().or(s.source_feature_id.as_deref()))
                .map(str::trim)
                .filter(|s| !s.is_empty());
            match tag {
                Some(t) => format!("{vname} ({t})"),
                None => vname.clone(),
            }
        } else {
            vname.clone()
        };
        let warning = if exceeds_cell { r#" data-diagnostic="VIEW_EXCEEDS_CELL""# } else { "" };
        let _ = writeln!(svg, "  <g id=\"view-{idx}-{vname}\" data-view=\"{vname}\"{warning}>");

        if !view.section_hatch.is_empty() {
            let _ = writeln!(
                svg,
                "    <g data-layer=\"HATCH\" fill=\"none\" stroke=\"{hat_col}\" stroke-width=\"{hat_sw:.2}\"{hat_spot}>"
            );
            for s in &view.section_hatch {
                let a = tx(s.start);
                let b = tx(s.end);
                let _ = writeln!(
                    svg,
                    "      <line x1=\"{:.3}\" y1=\"{:.3}\" x2=\"{:.3}\" y2=\"{:.3}\"/>",
                    a[0], a[1], b[0], b[1]
                );
            }
            let _ = writeln!(svg, "    </g>");
        }
        let show_hidden = spec
            .and_then(|s| s.show_hidden_lines)
            .unwrap_or(!matches!(view.view, ProjectionView::Iso));
        if !view.hidden.is_empty() && show_hidden {
            let dedup_hid = dedup_segments(&view.hidden);
            let _ = writeln!(
                svg,
                "    <g data-layer=\"HIDDEN\" fill=\"none\" stroke=\"{hid_col}\" stroke-width=\"{hid_sw:.2}\" stroke-dasharray=\"3.2 1.8\"{hid_spot}>"
            );
            format_chained_paths(&mut svg, &dedup_hid, tx);
            let _ = writeln!(svg, "    </g>");
        }
        let _ = writeln!(
            svg,
            "    <g data-layer=\"VISIBLE\" fill=\"none\" stroke=\"{vis_col}\" stroke-width=\"{vis_sw:.2}\" stroke-linecap=\"round\" stroke-linejoin=\"round\"{vis_spot}>"
        );
        format_chained_paths(&mut svg, &view.visible, tx);
        let _ = writeln!(svg, "    </g>");

        if !view.centerlines.is_empty() && spec.and_then(|s| s.show_centerlines) != Some(false) {
            let _ = writeln!(
                svg,
                "    <g data-layer=\"CENTER\" fill=\"none\" stroke=\"{ctr_col}\" stroke-width=\"{ctr_sw:.2}\" stroke-dasharray=\"5 1.2 0.8 1.2\"{ctr_spot}>"
            );
            format_chained_paths(&mut svg, &view.centerlines, tx_ctr);
            let _ = writeln!(svg, "    </g>");
        }

        // View title label: prefer below view; avoid title block, other view footprints, and prior labels.
        let half_w = (vlabel.chars().count() as f64 * 1.15).max(16.0);
        let label_rect = |lx: f64, ly: f64| LabelRect {
            min: [lx - half_w, ly - 3.5],
            max: [lx + half_w, ly + 1.5],
        };
        let is_clear = |r: &LabelRect| {
            !rects_overlap(r, &tb_rect)
                && r.min[0] >= 12.5
                && r.max[0] <= w - 12.5
                && r.min[1] >= 12.5
                && r.max[1] <= h - 12.5
                && placed_tree
                    .locate_in_envelope_intersecting(AABB::from_corners(r.min, r.max))
                    .next()
                    .is_none()
        };
        let is_clear_of_views = |r: &LabelRect| {
            footprints
                .iter()
                .enumerate()
                .all(|(j, fp)| j == idx || !rects_overlap(r, fp))
        };
        let mut lx = cx;
        let mut ly = (cy + vh * 0.5 * scale + 7.5).min(h - 15.0);
        if !has_origin {
            let default_r = label_rect(lx, ly);
            if !is_clear(&default_r) {
                let left_tb_x = (tb_x - 18.0).min(cx).max(28.5);
                let left_tb_y = ly.min(h - 16.0);
                let left_tb_r = label_rect(left_tb_x, left_tb_y);
                let above_y = (cy - vh * 0.5 * scale - 3.0).max(16.0);
                let above_r = label_rect(cx, above_y);
                if rects_overlap(&default_r, &tb_rect) && is_clear(&left_tb_r) && is_clear_of_views(&left_tb_r) {
                    lx = left_tb_x;
                    ly = left_tb_y;
                } else if is_clear(&above_r) && is_clear_of_views(&above_r) {
                    ly = above_y;
                } else if is_clear(&left_tb_r) {
                    lx = left_tb_x;
                    ly = left_tb_y;
                } else {
                    for step in 1..=8 {
                        let cand_y = (ly - step as f64 * 5.0).max(16.0);
                        let cand_r = label_rect(lx, cand_y);
                        if is_clear(&cand_r) && is_clear_of_views(&cand_r) {
                            ly = cand_y;
                            break;
                        }
                    }
                }
            }
        }
        let lb = label_rect(lx, ly);
        view_label_boxes.push([lb.min[0], lb.min[1], lb.max[0], lb.max[1]]);
        placed_tree.insert(lb);
        let _ = writeln!(
            svg,
            "    <text x=\"{lx:.2}\" y=\"{ly:.2}\" font-family=\"sans-serif\" font-size=\"3.5\" text-anchor=\"middle\" fill=\"#111317\">{}</text>",
            xml_esc(&vlabel)
        );
        let _ = writeln!(svg, "  </g>");
    }

    // Associative dimensions with R-Tree label anti-overlap staggering.
    let (dim_col, dim_sw, dim_spot) = get_style("DIMS");
    if !req.dimensions.is_empty() {
        let _ = writeln!(
            svg,
            "  <g id=\"layer-dims\" data-layer=\"DIMS\" fill=\"none\" stroke=\"{dim_col}\" stroke-width=\"{dim_sw:.2}\"{dim_spot}>"
        );
        for d in &req.dimensions {
            let dx = d.p2[0] - d.p1[0];
            let dy = d.p2[1] - d.p1[1];
            let dist = dx.hypot(dy);
            let (nx, ny) = if dist > 1e-6 {
                (-dy / dist, dx / dist)
            } else {
                (0.0, -1.0)
            };
            let off = if d.offset.abs() > 1e-3 { d.offset } else { 8.0 };
            let mut lx = 0.5 * (d.p1[0] + d.p2[0]) + nx * off;
            let mut ly = 0.5 * (d.p1[1] + d.p2[1]) + ny * off;
            let text = d
                .text_override
                .clone()
                .unwrap_or_else(|| format!("{dist:.2}"));
            let tw = (text.chars().count() as f64 * 2.1).max(8.0);
            let th = 4.2;

            let mut step = 0usize;
            while step < 12 {
                let env = AABB::from_corners([lx - tw * 0.5, ly - th], [lx + tw * 0.5, ly + 0.8]);
                if placed_tree.locate_in_envelope_intersecting(env).next().is_none() {
                    break;
                }
                lx += nx * 5.0;
                ly += ny * 5.0;
                step += 1;
            }
            if step > 0 {
                labels_staggered += 1;
            }
            placed_tree.insert(LabelRect {
                min: [lx - tw * 0.5, ly - th],
                max: [lx + tw * 0.5, ly + 0.8],
            });
            let off = off + step as f64 * 5.0;
            let d1 = [d.p1[0] + nx * off, d.p1[1] + ny * off];
            let d2 = [d.p2[0] + nx * off, d.p2[1] + ny * off];
            let _ = writeln!(
                svg,
                "    <line x1=\"{:.2}\" y1=\"{:.2}\" x2=\"{:.2}\" y2=\"{:.2}\"/>",
                d.p1[0], d.p1[1], d1[0], d1[1]
            );
            let _ = writeln!(
                svg,
                "    <line x1=\"{:.2}\" y1=\"{:.2}\" x2=\"{:.2}\" y2=\"{:.2}\"/>",
                d.p2[0], d.p2[1], d2[0], d2[1]
            );
            let _ = writeln!(
                svg,
                "    <line x1=\"{:.2}\" y1=\"{:.2}\" x2=\"{:.2}\" y2=\"{:.2}\"/>",
                d1[0], d1[1], d2[0], d2[1]
            );
            let _ = writeln!(
                svg,
                "    <text x=\"{lx:.2}\" y=\"{:.2}\" font-family=\"monospace\" font-size=\"3.0\" text-anchor=\"middle\" fill=\"{dim_col}\" stroke=\"none\">{}</text>",
                ly - 0.8,
                xml_esc(&text)
            );
        }
        let _ = writeln!(svg, "  </g>");
    }

    // GD&T feature control frames with R-Tree anti-overlap.
    let (gdt_col, gdt_sw, gdt_spot) = get_style("GDT");
    if !req.gdt_frames.is_empty() {
        let _ = writeln!(
            svg,
            "  <g id=\"layer-gdt\" data-layer=\"GDT\" fill=\"none\" stroke=\"{gdt_col}\" stroke-width=\"{gdt_sw:.2}\"{gdt_spot}>"
        );
        for g in &req.gdt_frames {
            let cells = 2 + g.datums.len();
            let fw = cells as f64 * 8.0 + 4.0;
            let fh = 6.0;
            let fx = g.leader_end[0];
            let mut fy = g.leader_end[1] - fh * 0.5;
            let mut step = 0usize;
            while step < 12 {
                let env = AABB::from_corners([fx, fy], [fx + fw, fy + fh]);
                if placed_tree.locate_in_envelope_intersecting(env).next().is_none() {
                    break;
                }
                fy -= fh + 2.0;
                step += 1;
            }
            if step > 0 {
                labels_staggered += 1;
            }
            placed_tree.insert(LabelRect {
                min: [fx, fy],
                max: [fx + fw, fy + fh],
            });
            let _ = writeln!(
                svg,
                "    <line x1=\"{:.2}\" y1=\"{:.2}\" x2=\"{fx:.2}\" y2=\"{:.2}\"/>",
                g.anchor[0],
                g.anchor[1],
                fy + fh * 0.5
            );
            let _ = writeln!(
                svg,
                "    <rect x=\"{fx:.2}\" y=\"{fy:.2}\" width=\"{fw:.2}\" height=\"{fh:.2}\" fill=\"#FFFFFF\"/>"
            );
            let _ = writeln!(
                svg,
                "    <text x=\"{:.2}\" y=\"{:.2}\" font-family=\"sans-serif\" font-size=\"3.4\" text-anchor=\"middle\" fill=\"{gdt_col}\" stroke=\"none\">{}</text>",
                fx + 4.0,
                fy + 4.3,
                xml_esc(&g.symbol)
            );
            let _ = writeln!(
                svg,
                "    <line x1=\"{:.2}\" y1=\"{fy:.2}\" x2=\"{:.2}\" y2=\"{:.2}\"/>",
                fx + 8.0,
                fx + 8.0,
                fy + fh
            );
            let _ = writeln!(
                svg,
                "    <text x=\"{:.2}\" y=\"{:.2}\" font-family=\"monospace\" font-size=\"3.0\" text-anchor=\"middle\" fill=\"{gdt_col}\" stroke=\"none\">{}</text>",
                fx + 14.0,
                fy + 4.2,
                xml_esc(&g.tolerance)
            );
            let mut cx_pos = fx + 20.0;
            for dm in &g.datums {
                let _ = writeln!(
                    svg,
                    "    <line x1=\"{cx_pos:.2}\" y1=\"{fy:.2}\" x2=\"{cx_pos:.2}\" y2=\"{:.2}\"/>",
                    fy + fh
                );
                let _ = writeln!(
                    svg,
                    "    <text x=\"{:.2}\" y=\"{:.2}\" font-family=\"monospace\" font-size=\"3.0\" text-anchor=\"middle\" fill=\"{gdt_col}\" stroke=\"none\">{}</text>",
                    cx_pos + 4.0,
                    fy + 4.2,
                    xml_esc(dm)
                );
                cx_pos += 8.0;
            }
        }
        let _ = writeln!(svg, "  </g>");
    }

    // ISO/GB/ASME 4-row multi-cell Title block anchored flush inside inner border (12 mm margin).
    let scale_label = format_iso_scale_label(req.scale_ratio);
    let number = req.title_block_fields.get("sheetNumber").map(String::as_str).unwrap_or("");
    let mat_label = req
        .title_block_fields
        .get("material")
        .map(String::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("UNSPECIFIED");
    let rev_label = req
        .title_block_fields
        .get("revision")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let size_label = req
        .title_block_fields
        .get("sheetSize")
        .map(String::as_str)
        .filter(|s| !s.trim().is_empty());
    let angle_label = if is_third_angle { "3rd Angle" } else { "1st Angle" };
    let sym_attr = if is_third_angle { "third-angle" } else { "first-angle" };
    let title_text = if number.is_empty()
        || req
            .title
            .to_ascii_lowercase()
            .contains(&number.trim().to_ascii_lowercase())
    {
        req.title.clone()
    } else {
        format!("{}  {}", req.title, number)
    };
    let size_part = size_label
        .map(|s| format!("  SIZE: {s}"))
        .unwrap_or_default();
    let rev_part = rev_label
        .map(|r| format!("  REV: {r}"))
        .unwrap_or_default();
    let meta_text = format!(
        "STD: {} ({})  SCALE: {}{}{}  MAT: {}  UNIT: mm",
        req.standard, angle_label, scale_label, size_part, rev_part, mat_label
    );
    let verify_raw = req
        .title_block_fields
        .get("verification")
        .map(String::as_str)
        .unwrap_or("");
    let (ver1, ver2) = if !verify_raw.trim().is_empty() {
        let mut lines = verify_raw.lines().map(str::trim).filter(|l| !l.is_empty());
        let l1 = lines.next().unwrap_or("").to_string();
        let l2 = lines
            .next()
            .map(ToString::to_string)
            .unwrap_or_else(|| "T1: MIT (T2 OCCT: absent) | DIAG: 0".to_string());
        (l1, l2)
    } else {
        (
            format!("STD: {}  KERNEL: Tier-1 MIT", req.standard),
            "T1: MIT (T2 OCCT: absent) | DIAG: 0".to_string(),
        )
    };
    let sym_w = (24.0 * tb_scale).min(tb_w * 0.25);
    let tx = tb_x + sym_w;
    let sym_cy = tb_y + tb_h * 0.5;
    let sym_r_outer = 4.6 * tb_scale;
    let sym_r_inner = 2.4 * tb_scale;
    let sym_axis_half = 5.8 * tb_scale;
    let text_units = |s: &str| -> f64 {
        s.chars()
            .map(|c| if c.is_ascii() { 0.62 } else { 1.0 })
            .sum::<f64>()
            .max(1.0)
    };
    let usable_w = (tb_w - sym_w - 6.0 * tb_scale).max(16.0);
    let title_fs = (3.8 * tb_scale).min(usable_w / text_units(&title_text)).max(2.6);
    let meta_fs = (2.7 * tb_scale).min(usable_w / text_units(&meta_text)).max(2.1);
    let ver1_fs = (2.6 * tb_scale).min(usable_w / text_units(&ver1)).max(2.0);
    let ver2_fs = (2.5 * tb_scale).min(usable_w / text_units(&ver2)).max(1.9);
    let _ = writeln!(
        svg,
        "  <g id=\"layer-title\" data-layer=\"TITLE_BLOCK\" fill=\"none\" stroke=\"#0F172A\" stroke-width=\"0.35\">"
    );
    let _ = writeln!(
        svg,
        "    <rect x=\"{tb_x:.2}\" y=\"{tb_y:.2}\" width=\"{tb_w:.2}\" height=\"{tb_h:.2}\" fill=\"#FFFFFF\"/>"
    );
    let _ = writeln!(
        svg,
        "    <line x1=\"{tx:.2}\" y1=\"{tb_y:.2}\" x2=\"{tx:.2}\" y2=\"{:.2}\"/>",
        tb_y + tb_h
    );
    for dy in [tb_h * 0.28, tb_h * 0.515, tb_h * 0.75] {
        let _ = writeln!(
            svg,
            "    <line x1=\"{tx:.2}\" y1=\"{:.2}\" x2=\"{:.2}\" y2=\"{:.2}\"/>",
            tb_y + dy,
            tb_x + tb_w,
            tb_y + dy
        );
    }
    let _ = writeln!(
        svg,
        "    <g data-projection-symbol=\"{sym_attr}\" fill=\"none\" stroke=\"#0F172A\" stroke-width=\"0.3\">"
    );
    let (ccx, cone_x0, cone_x1) = if is_third_angle {
        (tb_x + sym_w * 0.27, tb_x + sym_w * 0.56, tb_x + sym_w * 0.88)
    } else {
        (tb_x + sym_w * 0.73, tb_x + sym_w * 0.12, tb_x + sym_w * 0.44)
    };
    let _ = writeln!(
        svg,
        "      <line x1=\"{:.2}\" y1=\"{sym_cy:.2}\" x2=\"{:.2}\" y2=\"{sym_cy:.2}\" stroke=\"#DC2626\" stroke-width=\"0.16\" stroke-dasharray=\"2.4 0.8 0.5 0.8\"/>",
        tb_x + 1.5 * tb_scale,
        tx - 1.5 * tb_scale
    );
    let _ = writeln!(
        svg,
        "      <line x1=\"{ccx:.2}\" y1=\"{:.2}\" x2=\"{ccx:.2}\" y2=\"{:.2}\" stroke=\"#DC2626\" stroke-width=\"0.16\" stroke-dasharray=\"2.4 0.8 0.5 0.8\"/>",
        sym_cy - sym_axis_half,
        sym_cy + sym_axis_half
    );
    let _ = writeln!(
        svg,
        "      <path d=\"M {cone_x0:.2} {:.2} L {cone_x1:.2} {:.2} L {cone_x1:.2} {:.2} L {cone_x0:.2} {:.2} Z\"/>",
        sym_cy - sym_r_inner,
        sym_cy - sym_r_outer,
        sym_cy + sym_r_outer,
        sym_cy + sym_r_inner
    );
    let _ = writeln!(svg, "      <circle cx=\"{ccx:.2}\" cy=\"{sym_cy:.2}\" r=\"{sym_r_outer:.2}\"/>");
    let _ = writeln!(svg, "      <circle cx=\"{ccx:.2}\" cy=\"{sym_cy:.2}\" r=\"{sym_r_inner:.2}\"/>");
    let _ = writeln!(svg, "    </g>");
    let text_x = tx + 3.0 * tb_scale;
    let _ = writeln!(
        svg,
        "    <text x=\"{text_x:.2}\" y=\"{:.2}\" font-family=\"sans-serif\" font-size=\"{title_fs:.2}\" fill=\"#0F172A\" stroke=\"none\">{}</text>",
        tb_y + tb_h * 0.195,
        xml_esc(&title_text)
    );
    let _ = writeln!(
        svg,
        "    <text x=\"{text_x:.2}\" y=\"{:.2}\" font-family=\"monospace\" font-size=\"{meta_fs:.2}\" fill=\"#0F172A\" stroke=\"none\">{}</text>",
        tb_y + tb_h * 0.435,
        xml_esc(&meta_text)
    );
    let _ = writeln!(
        svg,
        "    <text x=\"{text_x:.2}\" y=\"{:.2}\" font-family=\"monospace\" font-size=\"{ver1_fs:.2}\" fill=\"#0F172A\" stroke=\"none\">{}</text>",
        tb_y + tb_h * 0.67,
        xml_esc(&ver1)
    );
    let _ = writeln!(
        svg,
        "    <text x=\"{text_x:.2}\" y=\"{:.2}\" font-family=\"monospace\" font-size=\"{ver2_fs:.2}\" fill=\"#1E293B\" stroke=\"none\">{}</text>",
        tb_y + tb_h * 0.91,
        xml_esc(&ver2)
    );
    let _ = writeln!(svg, "  </g>");
    let _ = writeln!(svg, "</svg>");

    SheetSvgResult {
        view_cells,
        view_label_boxes,
        diagnostics,
        svg,
        width_mm: w,
        height_mm: h,
        color_mappings: ctb,
        labels_staggered,
    }
}
