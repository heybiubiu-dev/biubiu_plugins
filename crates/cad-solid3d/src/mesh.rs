// SPDX-License-Identifier: MIT
//! Watertight triangle mesh data structures, mass properties, and topology checks.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SolidMesh {
    pub positions: Vec<[f64; 3]>,
    pub normals: Vec<[f64; 3]>,
    pub indices: Vec<[u32; 3]>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SolidMetrics {
    pub volume_mm3: f64,
    pub area_mm2: f64,
    pub centroid: [f64; 3],
    pub bbox_min: [f64; 3],
    pub bbox_max: [f64; 3],
    pub is_watertight: bool,
    pub open_edge_count: usize,
    pub non_manifold_edge_count: usize,
    pub vertex_count: usize,
    pub triangle_count: usize,
}

#[inline]
pub fn sub3(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

#[inline]
pub fn add3(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

#[inline]
pub fn scale3(a: [f64; 3], s: f64) -> [f64; 3] {
    [a[0] * s, a[1] * s, a[2] * s]
}

#[inline]
pub fn dot3(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
pub fn cross3(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

#[inline]
pub fn len3(a: [f64; 3]) -> f64 {
    dot3(a, a).sqrt()
}

#[inline]
pub fn norm3(a: [f64; 3]) -> [f64; 3] {
    let l = len3(a);
    if l > 1e-12 {
        [a[0] / l, a[1] / l, a[2] / l]
    } else {
        [0.0, 0.0, 1.0]
    }
}

#[inline]
fn quant_key(p: [f64; 3], inv_eps: f64) -> (i64, i64, i64) {
    (
        (p[0] * inv_eps).round() as i64,
        (p[1] * inv_eps).round() as i64,
        (p[2] * inv_eps).round() as i64,
    )
}

/// Welds coincident vertices, drops degenerate triangles, enforces positive outward volume,
/// and recomputes smooth-or-flat vertex normals.
pub fn weld_triangles(tris: &[[[f64; 3]; 3]], eps: f64) -> SolidMesh {
    let weld_eps = eps.max(1e-7);
    let inv_eps = 1.0 / weld_eps;
    let mut map: HashMap<(i64, i64, i64), Vec<u32>> = HashMap::new();
    let mut positions: Vec<[f64; 3]> = Vec::new();
    let mut indices: Vec<[u32; 3]> = Vec::with_capacity(tris.len());

    let mut intern = |p: [f64; 3]| -> u32 {
        let k = quant_key(p, inv_eps);
        for dx in -1..=1 {
            for dy in -1..=1 {
                for dz in -1..=1 {
                    if let Some(bucket) = map.get(&(k.0 + dx, k.1 + dy, k.2 + dz)) {
                        for &id in bucket {
                            if len3(sub3(p, positions[id as usize])) <= weld_eps {
                                return id;
                            }
                        }
                    }
                }
            }
        }
        let id = positions.len() as u32;
        positions.push(p);
        map.entry(k).or_default().push(id);
        id
    };

    for t in tris {
        let i0 = intern(t[0]);
        let i1 = intern(t[1]);
        let i2 = intern(t[2]);
        if i0 == i1 || i1 == i2 || i2 == i0 {
            continue;
        }
        indices.push([i0, i1, i2]);
    }
    drop(intern);
    indices.retain(|&[i0, i1, i2]| {
        let n = cross3(
            sub3(positions[i1 as usize], positions[i0 as usize]),
            sub3(positions[i2 as usize], positions[i0 as usize]),
        );
        len3(n) >= 1e-12
    });

    // Cancel opposite duplicate triangles (internal coplanar artifacts).
    let mut tri_map: HashMap<[u32; 3], Vec<([u32; 3], bool)>> = HashMap::new();
    for tri in indices.drain(..) {
        let mut key = tri;
        key.sort_unstable();
        let entry = tri_map.entry(key).or_default();
        // Check parity vs sorted key to distinguish same vs opposite winding.
        let same_parity = (tri[0] == key[0] && tri[1] == key[1])
            || (tri[1] == key[0] && tri[2] == key[1])
            || (tri[2] == key[0] && tri[0] == key[1]);
        if let Some(pos) = entry.iter().position(|(_, p)| *p != same_parity) {
            entry.remove(pos);
        } else {
            entry.push((tri, same_parity));
        }
    }
    for vals in tri_map.into_values() {
        for (tri, _) in vals {
            indices.push(tri);
        }
    }

    // Hash iteration must not change vertex remapping, HLR edge directions
    // or the order of metric accumulation between parametric replays.
    indices.sort_unstable();

    // Flip winding if signed volume is negative.
    // Integrate in a local frame to avoid cancellation far from the origin.
    let origin = positions.first().copied().unwrap_or_default();
    let mut signed_vol = 0.0_f64;
    for &[i0, i1, i2] in &indices {
        let a = positions[i0 as usize];
        let b = positions[i1 as usize];
        let c = positions[i2 as usize];
        signed_vol += dot3(sub3(a, origin), cross3(sub3(b, a), sub3(c, a))) / 6.0;
    }
    if signed_vol < 0.0 {
        for tri in &mut indices {
            tri.swap(1, 2);
        }
    }

    // Compact unused vertices.
    let mut remap = vec![u32::MAX; positions.len()];
    let mut clean_pos = Vec::with_capacity(positions.len());
    for tri in &mut indices {
        for idx in tri.iter_mut() {
            let old = *idx as usize;
            if remap[old] == u32::MAX {
                remap[old] = clean_pos.len() as u32;
                clean_pos.push(positions[old]);
            }
            *idx = remap[old];
        }
    }

    let normals = compute_vertex_normals(&clean_pos, &indices);
    SolidMesh {
        positions: clean_pos,
        normals,
        indices,
    }
}

pub fn compute_vertex_normals(positions: &[[f64; 3]], indices: &[[u32; 3]]) -> Vec<[f64; 3]> {
    let mut acc = vec![[0.0_f64; 3]; positions.len()];
    for &[i0, i1, i2] in indices {
        let a = positions[i0 as usize];
        let b = positions[i1 as usize];
        let c = positions[i2 as usize];
        let fnrm = cross3(sub3(b, a), sub3(c, a));
        acc[i0 as usize] = add3(acc[i0 as usize], fnrm);
        acc[i1 as usize] = add3(acc[i1 as usize], fnrm);
        acc[i2 as usize] = add3(acc[i2 as usize], fnrm);
    }
    acc.into_iter().map(norm3).collect()
}

struct Shell {
    faces: Vec<usize>,
    min: [f64; 3],
    max: [f64; 3],
    six_volume: f64,
}

// Moller-Trumbore parity. Never count a shared edge twice: retry a different
// deterministic direction on boundary hits, and fail closed if still ambiguous.
fn contains(mesh: &SolidMesh, shell: &Shell, point: [f64; 3]) -> Option<bool> {
    const EPS: f64 = 1e-10;
    'ray: for dir in [
        [1., 2f64.sqrt(), 3f64.sqrt()],
        [-5f64.sqrt(), 1., 7f64.sqrt()],
        [11f64.sqrt(), -13f64.sqrt(), 1.],
    ] {
        let mut inside = false;
        for &face in &shell.faces {
            let [a, b, c] = mesh.indices[face].map(|i| mesh.positions[i as usize]);
            let e = sub3(b, a);
            let f = sub3(c, a);
            let p = cross3(dir, f);
            let det = dot3(e, p);
            if det.abs() <= 1e-14 * len3(cross3(e, f)) {
                continue;
            }
            let delta = sub3(point, a);
            let u = dot3(delta, p) / det;
            if u < -EPS || u > 1. + EPS {
                continue;
            }
            let q = cross3(delta, e);
            let v = dot3(dir, q) / det;
            if v < -EPS || u + v > 1. + EPS {
                continue;
            }
            let t = dot3(f, q) / det;
            if t < -EPS {
                continue;
            }
            if t <= EPS || u <= EPS || v <= EPS || u + v >= 1. - EPS {
                continue 'ray;
            }
            inside = !inside;
        }
        return Some(inside);
    }
    None
}

// AABB broadphase uses the weld tolerance. Bound narrow-phase slack by the
// local altitude too: a tiny cone tip must not collapse into its next facet.
const CONTACT: f64 = 1e-7;
type Point = [f64; 3];

struct Facet {
    ids: [u32; 3],
    points: [Point; 3],
    normal: Point,
    lo: Point,
    hi: Point,
    eps: f64,
}

impl Facet {
    fn new(mesh: &SolidMesh, ids: [u32; 3]) -> Self {
        let points = ids.map(|i| mesh.positions[i as usize]);
        let [a, b, c] = points;
        let n = cross3(sub3(b, a), sub3(c, a));
        let area = len3(n);
        let longest = len3(sub3(b, a)).max(len3(sub3(c, b))).max(len3(sub3(a, c)));
        Self {
            ids, points, normal: scale3(n, 1. / area),
            lo: [0, 1, 2].map(|d| a[d].min(b[d]).min(c[d])),
            hi: [0, 1, 2].map(|d| a[d].max(b[d]).max(c[d])),
            eps: CONTACT * (area / longest).min(1.),
        }
    }

    // Intersect the segment with the face plane, then clip its parameter
    // interval against the three in-plane half-spaces. For a coplanar
    // segment the initial interval is the entire edge, not a single hit.
    fn hits(&self, p: Point, q: Point, eps: f64) -> bool {
        let h = dot3(self.normal, sub3(p, self.points[0]));
        let k = dot3(self.normal, sub3(q, self.points[0]));
        if h.min(k) > eps || h.max(k) < -eps {
            return false;
        }
        let (mut lo, mut hi) = if h.abs().max(k.abs()) <= eps {
            (0., 1.)
        } else {
            let t = (h / (h - k)).clamp(0., 1.);
            (t, t)
        };
        for i in 0..3 {
            let a = self.points[i];
            let inward = cross3(self.normal, sub3(self.points[(i + 1) % 3], a));
            let slack = eps * len3(inward);
            let u = dot3(inward, sub3(p, a)) + slack;
            let v = dot3(inward, sub3(q, a)) + slack;
            if u < 0. && v < 0. {
                return false;
            }
            if u < 0. {
                lo = lo.max(u / (u - v));
            } else if v < 0. {
                hi = hi.min(u / (u - v));
            }
            if lo > hi {
                return false;
            }
        }
        true
    }
}

fn triangles_intersect_3d(a: &Facet, b: &Facet) -> bool {
    let shared = a.ids.iter().filter(|i| b.ids.contains(i)).count();
    // Consistent half-edge winding: only a coplanar fold-back can overlap
    // beyond a shared edge. With one shared point, any longer intersection
    // must reach the edge opposite that point on at least one triangle.
    if shared >= 2 {
        return shared == 3 || len3(add3(a.normal, b.normal)) <= CONTACT;
    }
    let eps = a.eps.min(b.eps);
    for (source, target) in [(a, b), (b, a)] {
        for i in 0..3 {
            if shared == 1 && !target.ids.contains(&source.ids[i]) {
                continue;
            }
            if target.hits(source.points[(i + 1) % 3], source.points[(i + 2) % 3], eps) {
                return true;
            }
        }
    }
    false
}

fn overlaps(a: &Facet, lo: Point, hi: Point) -> bool {
    (0..3).all(|d| a.hi[d] + CONTACT >= lo[d] && hi[d] + CONTACT >= a.lo[d])
}

// Median-split BVH, stored as ranges of the reordered facet array. Query
// each face only against later leaves, including faces in other shells.
struct Bounds {
    lo: Point,
    hi: Point,
    start: usize,
    end: usize,
    children: Option<Box<[Bounds; 2]>>,
}

impl Bounds {
    fn build(faces: &mut [Facet], start: usize) -> Self {
        let mut lo = faces[0].lo;
        let mut hi = faces[0].hi;
        for f in &faces[1..] {
            for d in 0..3 {
                lo[d] = lo[d].min(f.lo[d]);
                hi[d] = hi[d].max(f.hi[d]);
            }
        }
        let end = start + faces.len();
        let children = (faces.len() > 8).then(|| {
            let extent = sub3(hi, lo);
            let d = (0..3).max_by(|&a, &b| extent[a].total_cmp(&extent[b])).unwrap();
            let mid = faces.len() / 2;
            faces.select_nth_unstable_by(mid, |a, b| (a.lo[d] + a.hi[d]).total_cmp(&(b.lo[d] + b.hi[d])));
            let (left, right) = faces.split_at_mut(mid);
            Box::new([Self::build(left, start), Self::build(right, start + mid)])
        });
        Self { lo, hi, start, end, children }
    }

    fn intersects(&self, faces: &[Facet], i: usize) -> bool {
        let a = &faces[i];
        if self.end <= i + 1 || !overlaps(a, self.lo, self.hi) {
            return false;
        }
        if let Some(children) = &self.children {
            return children.iter().any(|child| child.intersects(faces, i));
        }
        faces[self.start.max(i + 1)..self.end].iter().any(|b| {
            overlaps(a, b.lo, b.hi) && triangles_intersect_3d(a, b)
        })
    }
}

fn has_intersections(mesh: &SolidMesh) -> bool {
    let mut faces: Vec<_> = mesh.indices.iter().map(|&ids| Facet::new(mesh, ids)).collect();
    let tree = Bounds::build(&mut faces, 0);
    (0..faces.len()).any(|i| tree.intersects(&faces, i))
}

// The edge check pairs each half-edge with exactly one opposite half-edge.
// Following consecutive pairs around a vertex must visit its entire fan.
fn valid_shells(mesh: &SolidMesh, neighbors: &[[usize; 3]]) -> bool {
    let mut fans = vec![(0, 0); mesh.positions.len()];
    let mut unique = HashSet::with_capacity(mesh.indices.len());
    for (face, tri) in mesh.indices.iter().enumerate() {
        let mut key = tri.map(|i| quant_key(mesh.positions[i as usize], 1e7));
        key.sort_unstable();
        if !unique.insert(key) {
            return false;
        }
        for &i in tri {
            let fan = &mut fans[i as usize];
            fan.0 = face;
            fan.1 += 1;
        }
    }
    drop(unique);
    for (i, (start, count)) in fans.into_iter().enumerate() {
        if count < 3 {
            return false;
        }
        let mut face = start;
        for step in 1..=count {
            let Some(slot) = mesh.indices[face].iter().position(|&v| v as usize == i) else {
                return false;
            };
            face = neighbors[face][slot];
            if (face == start) != (step == count) {
                return false;
            }
        }
    }

    if has_intersections(mesh) {
        return false;
    }

    let mut visited = vec![false; mesh.indices.len()];
    let mut shells = Vec::new();
    for start in 0..visited.len() {
        if visited[start] {
            continue;
        }
        let origin = mesh.positions[mesh.indices[start][0] as usize];
        let mut shell = Shell {
            faces: vec![start],
            min: origin,
            max: origin,
            six_volume: 0.,
        };
        visited[start] = true;
        let mut cursor = 0;
        while cursor < shell.faces.len() {
            let face = shell.faces[cursor];
            cursor += 1;
            let [a, b, c] = mesh.indices[face].map(|i| mesh.positions[i as usize]);
            shell.six_volume += dot3(sub3(a, origin), cross3(sub3(b, a), sub3(c, a)));
            for p in [a, b, c] {
                for k in 0..3 {
                    shell.min[k] = shell.min[k].min(p[k]);
                    shell.max[k] = shell.max[k].max(p[k]);
                }
            }
            for next in neighbors[face] {
                if !visited[next] {
                    visited[next] = true;
                    shell.faces.push(next);
                }
            }
        }
        if !shell.six_volume.is_finite() || shell.six_volume.abs() <= 6e-12 {
            return false;
        }
        shells.push(shell);
    }
    for (i, shell) in shells.iter().enumerate() {
        let point = mesh.positions[mesh.indices[shell.faces[0]][0] as usize];
        let mut cavity = false;
        for (j, other) in shells.iter().enumerate() {
            if i == j || (0..3).any(|k| shell.min[k] < other.min[k] || shell.max[k] > other.max[k]) {
                continue;
            }
            let Some(inside) = contains(mesh, other, point) else {
                return false;
            };
            cavity ^= inside;
        }
        if (shell.six_volume < 0.) != cavity {
            return false;
        }
    }
    true
}

pub fn compute_metrics(mesh: &SolidMesh) -> SolidMetrics {
    if mesh.positions.is_empty() || mesh.indices.is_empty() {
        return SolidMetrics {
            volume_mm3: 0.0,
            area_mm2: 0.0,
            centroid: [0.0; 3],
            bbox_min: [0.0; 3],
            bbox_max: [0.0; 3],
            is_watertight: false,
            open_edge_count: 0,
            non_manifold_edge_count: 0,
            vertex_count: 0,
            triangle_count: 0,
        };
    }

    let mut bmin = [f64::INFINITY; 3];
    let mut bmax = [f64::NEG_INFINITY; 3];
    for p in &mesh.positions {
        for k in 0..3 {
            bmin[k] = bmin[k].min(p[k]);
            bmax[k] = bmax[k].max(p[k]);
        }
    }

    let origin = mesh.positions[0];
    let mut six_volume = 0.0_f64;
    let mut area = 0.0_f64;
    let mut vol_centroid = [0.0_f64; 3];
    let mut degenerate = false;
    // Undirected edge -> first face/slot, incidence count, winding balance.
    let mut edges = HashMap::new();
    let mut neighbors = vec![[usize::MAX; 3]; mesh.indices.len()];
    for (face, &[i0, i1, i2]) in mesh.indices.iter().enumerate() {
        let a = mesh.positions[i0 as usize];
        let b = mesh.positions[i1 as usize];
        let c = mesh.positions[i2 as usize];
        let cr = cross3(sub3(b, a), sub3(c, a));
        let twice_area = len3(cr);
        degenerate |= !twice_area.is_finite() || twice_area < 1e-12;
        area += 0.5 * twice_area;
        // Accumulate determinants before dividing; repeated 1/6 rounding
        // otherwise perturbs even integer-dimension boxes.
        let tet_v = dot3(sub3(a, origin), cr);
        six_volume += tet_v;
        let tet_c = scale3(
            add3(sub3(a, origin), add3(sub3(b, origin), sub3(c, origin))),
            0.25,
        );
        vol_centroid[0] += tet_v * tet_c[0];
        vol_centroid[1] += tet_v * tet_c[1];
        vol_centroid[2] += tet_v * tet_c[2];

        for (slot, (u, v)) in [(i0, i1), (i1, i2), (i2, i0)].into_iter().enumerate() {
            let (prev, side, count, balance) =
                edges.entry((u.min(v), u.max(v))).or_insert((face, slot, 0, 0));
            if *count == 1 {
                neighbors[*prev][*side] = face;
                neighbors[face][slot] = *prev;
            }
            *count += 1;
            *balance += if u < v { 1 } else { -1 };
        }
    }

    let open_edge_count = edges.values().filter(|e| e.3 != 0).count();
    let non_manifold_edge_count = edges.values().filter(|e| e.2 != 2).count();
    drop(edges);
    let is_watertight = !degenerate
        && six_volume > 0.0
        && open_edge_count == 0
        && non_manifold_edge_count == 0
        && mesh.indices.len() >= 4
        && valid_shells(mesh, &neighbors);

    let signed_vol = six_volume / 6.0;
    let centroid = if signed_vol.abs() > 1e-12 {
        add3(origin, scale3(vol_centroid, 1.0 / six_volume))
    } else {
        [
            0.5 * (bmin[0] + bmax[0]),
            0.5 * (bmin[1] + bmax[1]),
            0.5 * (bmin[2] + bmax[2]),
        ]
    };

    SolidMetrics {
        volume_mm3: signed_vol.abs(),
        area_mm2: area,
        centroid,
        bbox_min: bmin,
        bbox_max: bmax,
        is_watertight,
        open_edge_count,
        non_manifold_edge_count,
        vertex_count: mesh.positions.len(),
        triangle_count: mesh.indices.len(),
    }
}

pub fn merge_meshes(meshes: &[SolidMesh]) -> SolidMesh {
    let mut positions = Vec::new();
    let mut normals = Vec::new();
    let mut indices = Vec::new();
    for m in meshes {
        let base = positions.len() as u32;
        positions.extend_from_slice(&m.positions);
        normals.extend_from_slice(&m.normals);
        for &[i0, i1, i2] in &m.indices {
            indices.push([i0 + base, i1 + base, i2 + base]);
        }
    }
    SolidMesh {
        positions,
        normals,
        indices,
    }
}

pub fn transform_mesh(mesh: &SolidMesh, xform: impl Fn([f64; 3]) -> [f64; 3]) -> SolidMesh {
    let positions: Vec<[f64; 3]> = mesh.positions.iter().copied().map(xform).collect();
    let tris: Vec<[[f64; 3]; 3]> = mesh
        .indices
        .iter()
        .map(|&[i0, i1, i2]| [positions[i0 as usize], positions[i1 as usize], positions[i2 as usize]])
        .collect();
    weld_triangles(&tris, 1e-5)
}
