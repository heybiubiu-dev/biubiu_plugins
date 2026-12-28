// SPDX-License-Identifier: MIT
//! Watertight triangle mesh data structures, mass properties, and topology checks.

use std::collections::HashMap;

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
    let inv_eps = 1.0 / eps.max(1e-7);
    let mut map: HashMap<(i64, i64, i64), u32> = HashMap::new();
    let mut positions: Vec<[f64; 3]> = Vec::new();
    let mut indices: Vec<[u32; 3]> = Vec::with_capacity(tris.len());

    let mut intern = |p: [f64; 3]| -> u32 {
        let k = quant_key(p, inv_eps);
        if let Some(&id) = map.get(&k) {
            id
        } else {
            let id = positions.len() as u32;
            positions.push(p);
            map.insert(k, id);
            id
        }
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

    // Flip winding if signed volume is negative.
    let mut signed_vol = 0.0_f64;
    for &[i0, i1, i2] in &indices {
        let a = positions[i0 as usize];
        let b = positions[i1 as usize];
        let c = positions[i2 as usize];
        signed_vol += dot3(a, cross3(b, c)) / 6.0;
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

    let mut signed_vol = 0.0_f64;
    let mut area = 0.0_f64;
    let mut vol_centroid = [0.0_f64; 3];
    let mut edge_counts: HashMap<(u32, u32), i32> = HashMap::new();
    let mut undirected_counts: HashMap<(u32, u32), usize> = HashMap::new();

    for &[i0, i1, i2] in &mesh.indices {
        let a = mesh.positions[i0 as usize];
        let b = mesh.positions[i1 as usize];
        let c = mesh.positions[i2 as usize];
        let cr = cross3(sub3(b, a), sub3(c, a));
        area += 0.5 * len3(cr);
        let tet_v = dot3(a, cross3(b, c)) / 6.0;
        signed_vol += tet_v;
        let tet_c = [
            (a[0] + b[0] + c[0]) * 0.25,
            (a[1] + b[1] + c[1]) * 0.25,
            (a[2] + b[2] + c[2]) * 0.25,
        ];
        vol_centroid[0] += tet_v * tet_c[0];
        vol_centroid[1] += tet_v * tet_c[1];
        vol_centroid[2] += tet_v * tet_c[2];

        for (u, v) in [(i0, i1), (i1, i2), (i2, i0)] {
            if u < v {
                *edge_counts.entry((u, v)).or_insert(0) += 1;
                *undirected_counts.entry((u, v)).or_insert(0) += 1;
            } else {
                *edge_counts.entry((v, u)).or_insert(0) -= 1;
                *undirected_counts.entry((v, u)).or_insert(0) += 1;
            }
        }
    }

    let open_edge_count = edge_counts.values().filter(|&&bal| bal != 0).count();
    let non_manifold_edge_count = undirected_counts.values().filter(|&&cnt| cnt != 2).count();
    let is_watertight =
        open_edge_count == 0 && non_manifold_edge_count == 0 && mesh.indices.len() >= 4;

    let centroid = if signed_vol.abs() > 1e-12 {
        scale3(vol_centroid, 1.0 / signed_vol)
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
