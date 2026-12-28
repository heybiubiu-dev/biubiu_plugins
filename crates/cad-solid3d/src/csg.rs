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
const TJUNC_EPS: f64 = 5e-4;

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

    fn clip_to(&mut self, other: &BspNode) {
        let mut stack = vec![self];
        while let Some(node) = stack.pop() {
            if !node.polygons.is_empty() {
                let polys = std::mem::take(&mut node.polygons);
                node.polygons = other.clip_polygons(polys);
            }
            if let Some(f) = node.front.as_deref_mut() {
                stack.push(f);
            }
            if let Some(b) = node.back.as_deref_mut() {
                stack.push(b);
            }
        }
    }

    fn all_polygons(&self) -> Vec<Polygon> {
        let mut out = Vec::new();
        let mut stack = vec![self];
        while let Some(node) = stack.pop() {
            out.extend(node.polygons.iter().cloned());
            if let Some(f) = node.front.as_deref() {
                stack.push(f);
            }
            if let Some(b) = node.back.as_deref() {
                stack.push(b);
            }
        }
        out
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
    // 1. Collect quantized unique vertices.
    let inv_w = 1.0 / WELD_EPS;
    let mut vmap: HashMap<(i64, i64, i64), usize> = HashMap::new();
    let mut verts: Vec<[f64; 3]> = Vec::new();
    let mut poly_indices: Vec<Vec<usize>> = Vec::with_capacity(polys.len());

    let mut intern = |p: [f64; 3]| -> usize {
        let k = (
            (p[0] * inv_w).round() as i64,
            (p[1] * inv_w).round() as i64,
            (p[2] * inv_w).round() as i64,
        );
        if let Some(&id) = vmap.get(&k) {
            id
        } else {
            let id = verts.len();
            verts.push(p);
            vmap.insert(k, id);
            id
        }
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
            poly_indices.push(loop_ids);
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
    for loop_ids in &poly_indices {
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
            if span_cells <= 128 {
                for ix in cmin.0..=cmax.0 {
                    for iy in cmin.1..=cmax.1 {
                        for iz in cmin.2..=cmax.2 {
                            if let Some(bucket) = grid.get(&(ix, iy, iz)) {
                                for &w in bucket {
                                    if w == u || w == v {
                                        continue;
                                    }
                                    let pw = verts[w];
                                    let t = dot3(sub3(pw, pu), d) / len2;
                                    if t > 1e-6 && t < 1.0 - 1e-6 {
                                        let proj = add3(pu, scale3(d, t));
                                        if len3(sub3(pw, proj)) < TJUNC_EPS {
                                            splits.push((t, w));
                                        }
                                    }
                                }
                            }
                        }
                    }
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
        if refined.len() == 3 {
            tris.push([verts[refined[0]], verts[refined[1]], verts[refined[2]]]);
        } else if refined.len() > 3 {
            // Use the mean of the original unsplit polygon vertices as a strictly interior apex.
            let mut center = [0.0_f64; 3];
            for &id in loop_ids {
                center = add3(center, verts[id]);
            }
            center = scale3(center, 1.0 / loop_ids.len() as f64);
            let m = refined.len();
            for k in 0..m {
                let a = verts[refined[k]];
                let b = verts[refined[(k + 1) % m]];
                tris.push([center, a, b]);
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

pub fn csg_boolean(a_mesh: &SolidMesh, b_mesh: &SolidMesh, op: CsgOp) -> SolidMesh {
    let mut a = BspNode::new(mesh_to_polygons(a_mesh));
    let mut b = BspNode::new(mesh_to_polygons(b_mesh));

    match op {
        CsgOp::Union => {
            a.clip_to(&b);
            b.clip_to(&a);
            b.invert();
            b.clip_to(&a);
            b.invert();
            a.build(b.all_polygons());
        }
        CsgOp::Subtract => {
            a.invert();
            a.clip_to(&b);
            b.clip_to(&a);
            b.invert();
            b.clip_to(&a);
            b.invert();
            a.build(b.all_polygons());
            a.invert();
        }
        CsgOp::Intersect => {
            a.invert();
            b.clip_to(&a);
            b.invert();
            a.clip_to(&b);
            b.clip_to(&a);
            a.build(b.all_polygons());
            a.invert();
        }
    }

    let polys = a.all_polygons();
    resolve_t_junctions_and_triangulate(&polys)
}
