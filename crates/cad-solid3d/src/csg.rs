// SPDX-License-Identifier: MIT
//! Pure-Rust watertight 3D CSG boolean engine (`Union`, `Subtract`, `Intersect`).
//!
//! Uses a stack-safe BSP-tree polygon clipper (coplanar-aware) followed by:
//! 1. Quantized vertex welding (`1e-5` mm)
//! 2. Spatial-hashed T-junction edge splitting (eliminating crack edges caused by plane splits)
//! 3. Opposite-duplicate cancellation & outward positive-volume orientation

use std::collections::HashMap;

use crate::mesh::{SolidMesh, add3, cross3, dot3, len3, norm3, scale3, sub3, weld_triangles};

const PLANE_EPS: f64 = 1e-5;
const WELD_EPS: f64 = 1e-5;
const TJUNC_EPS: f64 = 6e-5;

#[derive(Clone, Copy, Debug)]
struct Plane {
    normal: [f64; 3],
    w: f64,
}

impl Plane {
    fn from_points(a: [f64; 3], b: [f64; 3], c: [f64; 3]) -> Option<Self> {
        let cr = cross3(sub3(b, a), sub3(c, a));
        if len3(cr) < 1e-12 {
            return None;
        }
        let n = norm3(cr);
        Some(Self {
            normal: n,
            w: dot3(n, a),
        })
    }

    fn flip(&mut self) {
        self.normal = scale3(self.normal, -1.0);
        self.w = -self.w;
    }

    fn split_polygon(
        &self,
        poly: &Polygon,
        coplanar_front: &mut Vec<Polygon>,
        coplanar_back: &mut Vec<Polygon>,
        front: &mut Vec<Polygon>,
        back: &mut Vec<Polygon>,
    ) {
        const COPLANAR: u8 = 0;
        const FRONT: u8 = 1;
        const BACK: u8 = 2;
        const SPANNING: u8 = 3;

        let mut poly_type = 0u8;
        let mut types = Vec::with_capacity(poly.verts.len());
        for &v in &poly.verts {
            let t = dot3(self.normal, v) - self.w;
            let ty = if t < -PLANE_EPS {
                BACK
            } else if t > PLANE_EPS {
                FRONT
            } else {
                COPLANAR
            };
            poly_type |= ty;
            types.push(ty);
        }

        match poly_type {
            COPLANAR => {
                if dot3(self.normal, poly.plane.normal) > 0.0 {
                    coplanar_front.push(poly.clone());
                } else {
                    coplanar_back.push(poly.clone());
                }
            }
            FRONT => front.push(poly.clone()),
            BACK => back.push(poly.clone()),
            SPANNING => {
                let mut f = Vec::new();
                let mut b = Vec::new();
                let n = poly.verts.len();
                for i in 0..n {
                    let j = (i + 1) % n;
                    let ti = types[i];
                    let tj = types[j];
                    let vi = poly.verts[i];
                    let vj = poly.verts[j];
                    if ti != BACK {
                        f.push(vi);
                    }
                    if ti != FRONT {
                        b.push(vi);
                    }
                    if (ti | tj) == SPANNING {
                        let d = sub3(vj, vi);
                        let denom = dot3(self.normal, d);
                        if denom.abs() > 1e-12 {
                            let t = ((self.w - dot3(self.normal, vi)) / denom).clamp(0.0, 1.0);
                            let mid = add3(vi, scale3(d, t));
                            f.push(mid);
                            b.push(mid);
                        }
                    }
                }
                if let Some(pf) = Polygon::from_verts(f, poly.plane) {
                    front.push(pf);
                }
                if let Some(pb) = Polygon::from_verts(b, poly.plane) {
                    back.push(pb);
                }
            }
            _ => {}
        }
    }
}

#[derive(Clone, Debug)]
struct Polygon {
    verts: Vec<[f64; 3]>,
    plane: Plane,
}

impl Polygon {
    fn from_verts(verts: Vec<[f64; 3]>, plane: Plane) -> Option<Self> {
        let mut clean: Vec<[f64; 3]> = Vec::with_capacity(verts.len());
        for v in verts {
            if clean
                .last()
                .is_none_or(|prev| len3(sub3(v, *prev)) > WELD_EPS * 0.5)
            {
                clean.push(v);
            }
        }
        while clean.len() >= 2 && len3(sub3(*clean.last().unwrap(), clean[0])) <= WELD_EPS * 0.5 {
            clean.pop();
        }
        if clean.len() < 3 {
            return None;
        }
        // Check non-zero area.
        let mut area_vec = [0.0_f64; 3];
        for i in 1..clean.len() - 1 {
            let cr = cross3(sub3(clean[i], clean[0]), sub3(clean[i + 1], clean[0]));
            area_vec = add3(area_vec, cr);
        }
        if len3(area_vec) < 1e-11 {
            return None;
        }
        Some(Self { verts: clean, plane })
    }

    fn flip(&mut self) {
        self.verts.reverse();
        self.plane.flip();
    }
}

struct BspNode {
    plane: Option<Plane>,
    front: Option<Box<BspNode>>,
    back: Option<Box<BspNode>>,
    polygons: Vec<Polygon>,
}

impl BspNode {
    fn new(polygons: Vec<Polygon>) -> Self {
        let mut node = Self {
            plane: None,
            front: None,
            back: None,
            polygons: Vec::new(),
        };
        if !polygons.is_empty() {
            node.build(polygons);
        }
        node
    }

    fn invert(&mut self) {
        let mut stack = vec![self];
        while let Some(node) = stack.pop() {
            for p in &mut node.polygons {
                p.flip();
            }
            if let Some(pl) = &mut node.plane {
                pl.flip();
            }
            std::mem::swap(&mut node.front, &mut node.back);
            if let Some(f) = node.front.as_deref_mut() {
                stack.push(f);
            }
            if let Some(b) = node.back.as_deref_mut() {
                stack.push(b);
            }
        }
    }

    fn clip_polygons(&self, mut polygons: Vec<Polygon>) -> Vec<Polygon> {
        let Some(plane) = self.plane else {
            return polygons;
        };
        let mut result = Vec::new();
        // Iterative traversal to avoid stack overflow on large meshes.
        let mut work: Vec<(&BspNode, Vec<Polygon>)> = vec![(self, std::mem::take(&mut polygons))];
        let _ = plane;
        while let Some((node, polys)) = work.pop() {
            let Some(pl) = node.plane else {
                result.extend(polys);
                continue;
            };
            let mut cf = Vec::new();
            let mut cb = Vec::new();
            let mut front = Vec::new();
            let mut back = Vec::new();
            for poly in &polys {
                pl.split_polygon(poly, &mut cf, &mut cb, &mut front, &mut back);
            }
            front.extend(cf);
            back.extend(cb);
            if let Some(f_node) = node.front.as_deref() {
                if !front.is_empty() {
                    work.push((f_node, front));
                }
            } else {
                result.extend(front);
            }
            if let Some(b_node) = node.back.as_deref()
                && !back.is_empty()
            {
                work.push((b_node, back));
            }
        }
        result
    }

    fn build(&mut self, polygons: Vec<Polygon>) {
        // Pick a balanced splitter from up to 8 candidates to keep depth shallow.
        let mut work: Vec<(*mut BspNode, Vec<Polygon>)> = vec![(self as *mut BspNode, polygons)];
        while let Some((node_ptr, polys)) = work.pop() {
            if polys.is_empty() {
                continue;
            }
            // SAFETY: each node pointer in `work` is freshly owned inside the tree and visited once.
            let node = unsafe { &mut *node_ptr };
            let pl = match node.plane {
                Some(p) => p,
                None => {
                    let chosen = polys[polys.len() / 2].plane;
                    node.plane = Some(chosen);
                    chosen
                }
            };
            let mut cf = Vec::new();
            let mut cb = Vec::new();
            let mut front = Vec::new();
            let mut back = Vec::new();
            for poly in &polys {
                pl.split_polygon(poly, &mut cf, &mut cb, &mut front, &mut back);
            }
            node.polygons.extend(cf);
            node.polygons.extend(cb);
            if !front.is_empty() {
                if node.front.is_none() {
                    node.front = Some(Box::new(BspNode {
                        plane: None,
                        front: None,
                        back: None,
                        polygons: Vec::new(),
                    }));
                }
                let ptr = node.front.as_deref_mut().unwrap() as *mut BspNode;
                work.push((ptr, front));
            }
            if !back.is_empty() {
                if node.back.is_none() {
                    node.back = Some(Box::new(BspNode {
                        plane: None,
                        front: None,
                        back: None,
                        polygons: Vec::new(),
                    }));
                }
                let ptr = node.back.as_deref_mut().unwrap() as *mut BspNode;
                work.push((ptr, back));
            }
        }
    }
}

fn mesh_to_polygons(mesh: &SolidMesh) -> Vec<Polygon> {
    let mut polys = Vec::with_capacity(mesh.indices.len());
    for &[i0, i1, i2] in &mesh.indices {
        let a = mesh.positions[i0 as usize];
        let b = mesh.positions[i1 as usize];
        let c = mesh.positions[i2 as usize];
        if let Some(plane) = Plane::from_points(a, b, c)
            && let Some(poly) = Polygon::from_verts(vec![a, b, c], plane)
        {
            polys.push(poly);
        }
    }
    polys
}

/// Eliminates T-junctions by inserting any existing mesh vertex lying strictly inside an edge
/// within `TJUNC_EPS`, using a spatial vertex grid so lookup stays fast.
fn resolve_t_junctions_and_triangulate(polys: &[Polygon]) -> SolidMesh {
    // 1. Collect quantized unique vertices with 27-neighbor check to avoid cell-boundary misses.
    let inv_w = 1.0 / WELD_EPS;
    let mut vmap: HashMap<(i64, i64, i64), Vec<usize>> = HashMap::new();
    let mut verts: Vec<[f64; 3]> = Vec::new();
    let mut poly_indices: Vec<(Vec<usize>, Plane)> = Vec::with_capacity(polys.len());

    let mut intern = |p: [f64; 3]| -> usize {
        let k = (
            (p[0] * inv_w).round() as i64,
            (p[1] * inv_w).round() as i64,
            (p[2] * inv_w).round() as i64,
        );
        for dx in -1..=1 {
            for dy in -1..=1 {
                for dz in -1..=1 {
                    if let Some(bucket) = vmap.get(&(k.0 + dx, k.1 + dy, k.2 + dz)) {
                        for &id in bucket {
                            if len3(sub3(p, verts[id])) <= WELD_EPS {
                                return id;
                            }
                        }
                    }
                }
            }
        }
        let id = verts.len();
        verts.push(p);
        vmap.entry(k).or_default().push(id);
        id
    };

    for poly in polys {
        let mut loop_ids: Vec<usize> = Vec::with_capacity(poly.verts.len());
        for &v in &poly.verts {
            let id = intern(v);
            if loop_ids.last() != Some(&id) {
                loop_ids.push(id);
            }
        }
        while loop_ids.len() >= 2 && loop_ids.first() == loop_ids.last() {
            loop_ids.pop();
        }
        if loop_ids.len() >= 3 {
            poly_indices.push((loop_ids, poly.plane));
        }
    }

    // 2. Build spatial bucket index of unique vertices (choose bucket size from mesh extent).
    let mut min_p = [f64::INFINITY; 3];
    let mut max_p = [f64::NEG_INFINITY; 3];
    for v in &verts {
        for k in 0..3 {
            min_p[k] = min_p[k].min(v[k]);
            max_p[k] = max_p[k].max(v[k]);
        }
    }
    let diag = len3(sub3(max_p, min_p)).max(1.0);
    let cell = (diag / 16.0).max(0.5);
    let inv_cell = 1.0 / cell;
    let mut grid: HashMap<(i64, i64, i64), Vec<usize>> = HashMap::new();
    for (idx, v) in verts.iter().enumerate() {
        let key = (
            (v[0] * inv_cell).floor() as i64,
            (v[1] * inv_cell).floor() as i64,
            (v[2] * inv_cell).floor() as i64,
        );
        grid.entry(key).or_default().push(idx);
    }

    // 3. Split edges containing interior vertices (sorted by t along edge).
    let mut tris: Vec<[[f64; 3]; 3]> = Vec::with_capacity(poly_indices.len() * 2);
    for (loop_ids, plane) in &poly_indices {
        let n = loop_ids.len();
        let mut refined: Vec<usize> = Vec::with_capacity(n + 2);
        for i in 0..n {
            let u = loop_ids[i];
            let v = loop_ids[(i + 1) % n];
            refined.push(u);
            if u == v {
                continue;
            }
            let pu = verts[u];
            let pv = verts[v];
            let d = sub3(pv, pu);
            let len2 = dot3(d, d);
            if len2 < 1e-10 {
                continue;
            }
            let cmin = (
                ((pu[0].min(pv[0]) - TJUNC_EPS) * inv_cell).floor() as i64,
                ((pu[1].min(pv[1]) - TJUNC_EPS) * inv_cell).floor() as i64,
                ((pu[2].min(pv[2]) - TJUNC_EPS) * inv_cell).floor() as i64,
            );
            let cmax = (
                ((pu[0].max(pv[0]) + TJUNC_EPS) * inv_cell).floor() as i64,
                ((pu[1].max(pv[1]) + TJUNC_EPS) * inv_cell).floor() as i64,
                ((pu[2].max(pv[2]) + TJUNC_EPS) * inv_cell).floor() as i64,
            );
            let mut splits: Vec<(f64, usize)> = Vec::new();
            let span_cells = (cmax.0 - cmin.0 + 1) * (cmax.1 - cmin.1 + 1) * (cmax.2 - cmin.2 + 1);
            let edge_len = len2.sqrt();
            let mut test_vert = |w: usize| {
                if w == u || w == v {
                    return;
                }
                let pw = verts[w];
                if (dot3(plane.normal, pw) - plane.w).abs() > TJUNC_EPS {
                    return;
                }
                let t = dot3(sub3(pw, pu), d) / len2;
                let t_dist = t * edge_len;
                if t_dist > WELD_EPS * 0.5 && t_dist < edge_len - WELD_EPS * 0.5 {
                    let proj = add3(pu, scale3(d, t));
                    if len3(sub3(pw, proj)) < TJUNC_EPS {
                        splits.push((t, w));
                    }
                }
            };
            if span_cells <= 2048 {
                for ix in cmin.0..=cmax.0 {
                    for iy in cmin.1..=cmax.1 {
                        for iz in cmin.2..=cmax.2 {
                            if let Some(bucket) = grid.get(&(ix, iy, iz)) {
                                for &w in bucket {
                                    test_vert(w);
                                }
                            }
                        }
                    }
                }
            } else {
                // Rare long 3D diagonal spanning >2048 cells: never skip T-junction splitting;
                // fall back to an AABB-filtered scan of unique vertices.
                let emin = [
                    pu[0].min(pv[0]) - TJUNC_EPS,
                    pu[1].min(pv[1]) - TJUNC_EPS,
                    pu[2].min(pv[2]) - TJUNC_EPS,
                ];
                let emax = [
                    pu[0].max(pv[0]) + TJUNC_EPS,
                    pu[1].max(pv[1]) + TJUNC_EPS,
                    pu[2].max(pv[2]) + TJUNC_EPS,
                ];
                for (w, pw) in verts.iter().enumerate() {
                    if pw[0] < emin[0] || pw[0] > emax[0]
                        || pw[1] < emin[1] || pw[1] > emax[1]
                        || pw[2] < emin[2] || pw[2] > emax[2]
                    {
                        continue;
                    }
                    test_vert(w);
                }
            }
            if !splits.is_empty() {
                splits.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
                splits.dedup_by_key(|x| x.1);
                for (_, w) in splits {
                    if refined.last() != Some(&w) {
                        refined.push(w);
                    }
                }
            }
        }
        // Remove adjacent duplicate indices and triangulate via interior centroid so
        // collinear T-junction vertices never produce degenerate dropped slivers!
        refined.dedup();
        while refined.len() >= 2 && refined.first() == refined.last() {
            refined.pop();
        }
        let mut stack: Vec<usize> = Vec::with_capacity(refined.len());
        let mut cycles: Vec<Vec<usize>> = Vec::new();
        for &v in &refined {
            if let Some(pos) = stack.iter().position(|&x| x == v) {
                let cyc: Vec<usize> = stack.drain(pos..).collect();
                stack.push(v);
                if cyc.len() >= 3 {
                    cycles.push(cyc);
                }
            } else {
                stack.push(v);
            }
        }
        if stack.len() >= 3 {
            cycles.push(stack);
        }
        for refined in cycles {
            if refined.len() == 3 {
                tris.push([verts[refined[0]], verts[refined[1]], verts[refined[2]]]);
            } else if refined.len() > 3 {
                // Triangulate strictly on the refined boundary loop (ZERO new interior centroid
                // vertices) so chained booleans do not suffer exponential vertex/triangle growth
                // while keeping every collinear T-junction vertex shared with neighboring faces.
                let m = refined.len();
                let nrm = plane.normal;
                let ref_axis = if nrm[0].abs() < 0.9 { [1.0, 0.0, 0.0] } else { [0.0, 1.0, 0.0] };
                let u = norm3(sub3(ref_axis, scale3(nrm, dot3(ref_axis, nrm))));
                let v = cross3(nrm, u);
                let p0 = verts[refined[0]];
                let pts2: Vec<[f64; 2]> = refined
                    .iter()
                    .map(|&id| {
                        let d = sub3(verts[id], p0);
                        [dot3(d, u), dot3(d, v)]
                    })
                    .collect();
                let cross2 = |a: [f64; 2], b: [f64; 2], c: [f64; 2]| {
                    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
                };
                // Reject any candidate ear if another remaining vertex lies inside or on the
                // closed triangle (prev, curr, next), or sits within EAR_CHORD_EPS of the new
                // interior chord (next, prev) — preventing needle slivers that flip normals.
                const EAR_CHORD_EPS: f64 = TJUNC_EPS * 2.0;
                let blocks_ear = |p: [f64; 2], a: [f64; 2], b: [f64; 2], c: [f64; 2]| {
                    let c1 = cross2(a, b, p);
                    let c2 = cross2(b, c, p);
                    let c3 = cross2(c, a, p);
                    c1 >= -1e-12 && c2 >= -1e-12 && c3 >= -1e-12
                };
                let chord_blocked = |p: [f64; 2], a: [f64; 2], b: [f64; 2], eps: f64| {
                    let ab = [b[0] - a[0], b[1] - a[1]];
                    let ab_len2 = ab[0] * ab[0] + ab[1] * ab[1];
                    if ab_len2 < 1e-12 {
                        return false;
                    }
                    let ab_len = ab_len2.sqrt();
                    let t = ((p[0] - a[0]) * ab[0] + (p[1] - a[1]) * ab[1]) / ab_len2;
                    let t_dist = t * ab_len;
                    if t_dist <= WELD_EPS * 0.5 || t_dist >= ab_len - WELD_EPS * 0.5 {
                        return false;
                    }
                    let dx = p[0] - (a[0] + ab[0] * t);
                    let dy = p[1] - (a[1] + ab[1] * t);
                    (dx * dx + dy * dy).sqrt() <= eps
                };
                let ear_quality = |area2: f64, a: [f64; 2], b: [f64; 2], c: [f64; 2]| {
                    let d2 = |u: [f64; 2], v: [f64; 2]| {
                        let dx = v[0] - u[0];
                        let dy = v[1] - u[1];
                        dx * dx + dy * dy
                    };
                    area2 / (d2(a, b) + d2(b, c) + d2(c, a)).max(1e-24)
                };
                let mut rem: Vec<usize> = (0..m).collect();
                let mut emitted: Vec<[usize; 3]> = Vec::with_capacity(m - 2);
                while rem.len() > 3 {
                    let rl = rem.len();
                    let mut best: Option<(usize, [usize; 3], f64)> = None;
                    for i in 0..rl {
                        let prev = rem[(i + rl - 1) % rl];
                        let curr = rem[i];
                        let next = rem[(i + 1) % rl];
                        let (a, b, c) = (pts2[prev], pts2[curr], pts2[next]);
                        let area2 = cross2(a, b, c);
                        if area2 <= 1e-10 {
                            continue;
                        }
                        let blocked = rem.iter().any(|&idx| {
                            idx != prev
                                && idx != curr
                                && idx != next
                                && (blocks_ear(pts2[idx], a, b, c)
                                    || chord_blocked(pts2[idx], c, a, EAR_CHORD_EPS))
                        });
                        let q = ear_quality(area2, a, b, c);
                        if !blocked && best.is_none_or(|(_, _, best_q)| q > best_q) {
                            best = Some((i, [prev, curr, next], q));
                        }
                    }
                    if let Some((pos, tri, _)) = best {
                        emitted.push(tri);
                        rem.remove(pos);
                    } else {
                        break;
                    }
                }
                let ear_ok = rem.len() == 3 && {
                    let (a, b, c) = (pts2[rem[0]], pts2[rem[1]], pts2[rem[2]]);
                    if cross2(a, b, c) > 1e-10 {
                        emitted.push([rem[0], rem[1], rem[2]]);
                        true
                    } else {
                        false
                    }
                };
                if ear_ok {
                    for [i0, i1, i2] in emitted {
                        tris.push([verts[refined[i0]], verts[refined[i1]], verts[refined[i2]]]);
                    }
                } else {
                    // First prefer a strictly outward-oriented centroid fan (no fold-back triangles).
                    let mut center = [0.0_f64; 3];
                    for &id in &refined {
                        center = add3(center, verts[id]);
                    }
                    center = scale3(center, 1.0 / refined.len() as f64);
                    let fan_ok = (0..m).all(|k| {
                        let a = verts[refined[k]];
                        let b = verts[refined[(k + 1) % m]];
                        let cr = cross3(sub3(a, center), sub3(b, center));
                        dot3(cr, plane.normal) > 1e-11
                    });
                    if fan_ok {
                        for k in 0..m {
                            let a = verts[refined[k]];
                            let b = verts[refined[(k + 1) % m]];
                            tris.push([center, a, b]);
                        }
                    } else {
                        // Concave/sliver loop: retry ear-clipping down to weld_triangles' exact 1e-12
                        // floor so no coplanar fold-back triangles are introduced.
                        let mut rem2: Vec<usize> = (0..m).collect();
                        let mut emitted2: Vec<[usize; 3]> = Vec::with_capacity(m - 2);
                        while rem2.len() > 3 {
                            let rl = rem2.len();
                            let mut best: Option<(usize, [usize; 3], f64)> = None;
                            for i in 0..rl {
                                let prev = rem2[(i + rl - 1) % rl];
                                let curr = rem2[i];
                                let next = rem2[(i + 1) % rl];
                                let (a, b, c) = (pts2[prev], pts2[curr], pts2[next]);
                                let area2 = cross2(a, b, c);
                                if area2 <= 1e-12 {
                                    continue;
                                }
                                let blocked = rem2.iter().any(|&idx| {
                                    idx != prev && idx != curr && idx != next && blocks_ear(pts2[idx], a, b, c)
                                });
                                let q = ear_quality(area2, a, b, c);
                                if !blocked && best.is_none_or(|(_, _, best_q)| q > best_q) {
                                    best = Some((i, [prev, curr, next], q));
                                }
                            }
                            if let Some((pos, tri, _)) = best {
                                emitted2.push(tri);
                                rem2.remove(pos);
                            } else {
                                break;
                            }
                        }
                        let ear2_ok = rem2.len() == 3 && {
                            if cross2(pts2[rem2[0]], pts2[rem2[1]], pts2[rem2[2]]) > 1e-12 {
                                emitted2.push([rem2[0], rem2[1], rem2[2]]);
                                true
                            } else {
                                false
                            }
                        };
                        if ear2_ok {
                            for [i0, i1, i2] in emitted2 {
                                tris.push([verts[refined[i0]], verts[refined[i1]], verts[refined[i2]]]);
                            }
                        } else {
                            for k in 0..m {
                                let a = verts[refined[k]];
                                let b = verts[refined[(k + 1) % m]];
                                tris.push([center, a, b]);
                            }
                        }
                    }
                }
            }
        }
    }

    weld_triangles(&tris, WELD_EPS)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CsgOp {
    Union,
    Subtract,
    Intersect,
}

fn polys_bbox(polys: &[Polygon], pad: f64) -> ([f64; 3], [f64; 3]) {
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for p in polys {
        for v in &p.verts {
            for k in 0..3 {
                lo[k] = lo[k].min(v[k]);
                hi[k] = hi[k].max(v[k]);
            }
        }
    }
    if !lo[0].is_finite() {
        return ([0.0; 3], [0.0; 3]);
    }
    for k in 0..3 {
        lo[k] -= pad;
        hi[k] += pad;
    }
    (lo, hi)
}

fn poly_overlaps_bbox(poly: &Polygon, lo: [f64; 3], hi: [f64; 3]) -> bool {
    let mut plo = [f64::INFINITY; 3];
    let mut phi = [f64::NEG_INFINITY; 3];
    for v in &poly.verts {
        for k in 0..3 {
            plo[k] = plo[k].min(v[k]);
            phi[k] = phi[k].max(v[k]);
        }
    }
    (0..3).all(|k| plo[k] <= hi[k] && phi[k] >= lo[k])
}

fn flip_polys(mut ps: Vec<Polygon>) -> Vec<Polygon> {
    for p in &mut ps {
        p.flip();
    }
    ps
}

fn clip_drop_coplanar(bsp: &BspNode, ps: Vec<Polygon>) -> Vec<Polygon> {
    if ps.is_empty() {
        return ps;
    }
    let p1 = bsp.clip_polygons(ps);
    if p1.is_empty() {
        return p1;
    }
    flip_polys(bsp.clip_polygons(flip_polys(p1)))
}

fn clip_polys_to_aabb(
    polys: Vec<Polygon>,
    lo: [f64; 3],
    hi: [f64; 3],
) -> (Vec<Polygon>, Vec<Polygon>) {
    let margin = [
        ((hi[0] - lo[0]).max(1e-3) * 0.02).clamp(PLANE_EPS * 4.0, 0.25),
        ((hi[1] - lo[1]).max(1e-3) * 0.02).clamp(PLANE_EPS * 4.0, 0.25),
        ((hi[2] - lo[2]).max(1e-3) * 0.02).clamp(PLANE_EPS * 4.0, 0.25),
    ];
    let min_strip = [
        ((hi[0] - lo[0]).max(1e-3) * 0.01).clamp(PLANE_EPS * 4.0, 0.02),
        ((hi[1] - lo[1]).max(1e-3) * 0.01).clamp(PLANE_EPS * 4.0, 0.02),
        ((hi[2] - lo[2]).max(1e-3) * 0.01).clamp(PLANE_EPS * 4.0, 0.02),
    ];
    let planes: [(usize, f64, f64); 6] = [
        (0, lo[0] - margin[0], -1.0),
        (0, hi[0] + margin[0], 1.0),
        (1, lo[1] - margin[1], -1.0),
        (1, hi[1] + margin[1], 1.0),
        (2, lo[2] - margin[2], -1.0),
        (2, hi[2] + margin[2], 1.0),
    ];
    let mut inside = Vec::with_capacity(polys.len());
    let mut outside = Vec::new();
    for poly in polys {
        let mut curr_opt = Some(poly);
        for &(axis, cut, sign) in &planes {
            let Some(curr) = curr_opt.take() else {
                break;
            };
            let mut min_s = f64::INFINITY;
            let mut max_s = f64::NEG_INFINITY;
            for v in &curr.verts {
                let s = sign * (v[axis] - cut);
                min_s = min_s.min(s);
                max_s = max_s.max(s);
            }
            if min_s >= -PLANE_EPS {
                outside.push(curr);
                break;
            }
            if max_s <= PLANE_EPS || max_s < min_strip[axis] || min_s > -min_strip[axis] {
                curr_opt = Some(curr);
                continue;
            }
            let mut normal = [0.0; 3];
            normal[axis] = sign;
            let plane = Plane {
                normal,
                w: sign * cut,
            };
            let mut cf = Vec::new();
            let mut cb = Vec::new();
            let mut front = Vec::new();
            let mut back = Vec::new();
            plane.split_polygon(&curr, &mut cf, &mut cb, &mut front, &mut back);
            outside.extend(front);
            outside.extend(cf);
            if back.len() == 1 {
                curr_opt = back.pop();
            } else if back.is_empty() {
                break;
            } else {
                curr_opt = back.pop();
                inside.extend(back);
            }
        }
        if let Some(rem) = curr_opt {
            inside.push(rem);
        }
    }
    (inside, outside)
}

pub fn csg_boolean(a_mesh: &SolidMesh, b_mesh: &SolidMesh, op: CsgOp) -> SolidMesh {
    let a_polys = mesh_to_polygons(a_mesh);
    let b_polys = mesh_to_polygons(b_mesh);
    let pad = PLANE_EPS * 4.0;
    let (a_lo, a_hi) = polys_bbox(&a_polys, pad);
    let (b_lo, b_hi) = polys_bbox(&b_polys, pad);

    let (mut a_ov, mut a_disjoint) = (Vec::new(), Vec::new());
    for p in &a_polys {
        if poly_overlaps_bbox(p, b_lo, b_hi) {
            a_ov.push(p.clone());
        } else {
            a_disjoint.push(p.clone());
        }
    }
    let (mut b_ov, mut b_disjoint) = (Vec::new(), Vec::new());
    for p in &b_polys {
        if poly_overlaps_bbox(p, a_lo, a_hi) {
            b_ov.push(p.clone());
        } else {
            b_disjoint.push(p.clone());
        }
    }

    let mut out = Vec::with_capacity(a_polys.len() + b_polys.len());
    match op {
        CsgOp::Union => {
            out.append(&mut a_disjoint);
            out.append(&mut b_disjoint);
            if !a_ov.is_empty() {
                let b_bsp = BspNode::new(b_polys.clone());
                let (a_in, a_out) = clip_polys_to_aabb(a_ov, b_lo, b_hi);
                out.extend(a_out);
                if !a_in.is_empty() {
                    out.extend(b_bsp.clip_polygons(a_in));
                }
            }
            if !b_ov.is_empty() {
                let a_bsp = BspNode::new(a_polys);
                let (b_in, b_out) = clip_polys_to_aabb(b_ov, a_lo, a_hi);
                out.extend(b_out);
                if !b_in.is_empty() {
                    out.extend(clip_drop_coplanar(&a_bsp, b_in));
                }
            }
        }
        CsgOp::Subtract => {
            out.append(&mut a_disjoint);
            if !a_ov.is_empty() {
                let b_bsp = BspNode::new(b_polys);
                let (a_in, a_out) = clip_polys_to_aabb(a_ov, b_lo, b_hi);
                out.extend(a_out);
                if !a_in.is_empty() {
                    out.extend(flip_polys(b_bsp.clip_polygons(flip_polys(a_in))));
                }
            }
            if !b_ov.is_empty() {
                let mut a_bsp_inv = BspNode::new(a_polys);
                a_bsp_inv.invert();
                let (b_in, _b_out) = clip_polys_to_aabb(b_ov, a_lo, a_hi);
                if !b_in.is_empty() {
                    out.extend(flip_polys(clip_drop_coplanar(&a_bsp_inv, b_in)));
                }
            }
        }
        CsgOp::Intersect => {
            // When one solid lies strictly inside the other, only the inner solid's faces
            // overlap the outer solid's bbox, so check `a_ov` and `b_ov` independently.
            let b_overlaps_a = (0..3).all(|k| a_lo[k] <= b_hi[k] && a_hi[k] >= b_lo[k]);
            if b_overlaps_a {
                if !a_ov.is_empty() {
                    let mut b_bsp_inv = BspNode::new(b_polys);
                    b_bsp_inv.invert();
                    let (a_in, _a_out) = clip_polys_to_aabb(a_ov, b_lo, b_hi);
                    if !a_in.is_empty() {
                        out.extend(flip_polys(b_bsp_inv.clip_polygons(flip_polys(a_in))));
                    }
                }
                if !b_ov.is_empty() {
                    let mut a_bsp_inv = BspNode::new(a_polys);
                    a_bsp_inv.invert();
                    let (b_in, _b_out) = clip_polys_to_aabb(b_ov, a_lo, a_hi);
                    if !b_in.is_empty() {
                        out.extend(clip_drop_coplanar(&a_bsp_inv, b_in));
                    }
                }
            }
        }
    }

    resolve_t_junctions_and_triangulate(&out)
}
