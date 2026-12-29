// SPDX-License-Identifier: MIT
//! Real 3D mesh exporters: binary/ASCII `.stl`, OPC-ZIP `.3mf` (via vendored `mitcad-3mf`),
//! Wavefront `.obj`, and compact binary mesh buffer for zero-copy 3D viewports.

use std::fmt::Write as _;

use mitcad_3mf::{Mesh as M3fMesh, Model as M3fModel, Part as M3fPart, Placement};

use crate::mesh::{SolidMesh, cross3, norm3, sub3};

const STL_VOL_TARGET_MM3: f64 = 1e-6;

#[inline]
fn f32_pt(p: [f32; 3]) -> [f64; 3] {
    [p[0] as f64, p[1] as f64, p[2] as f64]
}

#[inline]
fn tet_vol_rel(a: [f64; 3], b: [f64; 3], c: [f64; 3], r: [f64; 3]) -> f64 {
    let (ax, ay, az) = (a[0] - r[0], a[1] - r[1], a[2] - r[2]);
    let (bx, by, bz) = (b[0] - r[0], b[1] - r[1], b[2] - r[2]);
    let (cx, cy, cz) = (c[0] - r[0], c[1] - r[1], c[2] - r[2]);
    (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6.0
}

fn validate_stl(mesh: &SolidMesh) -> Result<(), String> {
    if mesh.positions.is_empty() || mesh.indices.is_empty() {
        return Err("mesh must contain at least one triangle".into());
    }
    if mesh.indices.iter().flatten().any(|&i| i as usize >= mesh.positions.len()) {
        return Err("mesh index out of range".into());
    }
    Ok(())
}

/// Quantize a single part / connected component's unique vertices to `f32` using
/// watertight 1-ULP volume compensation (exact `f32` coordinates are never modified).
fn quantize_component_vertices(
    positions: &[[f64; 3]],
    tris: &[[u32; 3]],
    cumulative_error_mm3: &mut f64,
) -> Vec<[f32; 3]> {
    let mut g2l = std::collections::HashMap::<u32, usize>::new();
    let mut exact_pos = Vec::<[f64; 3]>::new();
    let mut local_tris = Vec::<[usize; 3]>::with_capacity(tris.len());
    for &tri in tris {
        let mut lt = [0usize; 3];
        for (slot, &gi) in lt.iter_mut().zip(tri.iter()) {
            let next = exact_pos.len();
            let id = *g2l.entry(gi).or_insert_with(|| {
                exact_pos.push(positions[gi as usize]);
                next
            });
            *slot = id;
        }
        local_tris.push(lt);
    }

    let nv = exact_pos.len();
    let mut p32: Vec<[f32; 3]> = exact_pos
        .iter()
        .map(|p| [p[0] as f32, p[1] as f32, p[2] as f32])
        .collect();
    if local_tris.is_empty() {
        return Vec::new();
    }

    let ref_lv = local_tris[0][0];
    let ref_exact = exact_pos[ref_lv];
    let v_exact: f64 = local_tris
        .iter()
        .map(|&[i0, i1, i2]| tet_vol_rel(exact_pos[i0], exact_pos[i1], exact_pos[i2], ref_exact))
        .sum();

    let ref32 = f32_pt(p32[ref_lv]);
    let mut v_quant: f64 = local_tris
        .iter()
        .map(|&[i0, i1, i2]| tet_vol_rel(f32_pt(p32[i0]), f32_pt(p32[i1]), f32_pt(p32[i2]), ref32))
        .sum();

    let mut total_err = (v_quant - v_exact) + *cumulative_error_mm3;
    if total_err.abs() >= STL_VOL_TARGET_MM3 {
        // Precompute the sole legal 1-ULP alternate bracket strictly for inexact coordinates.
        // Exact f32 coordinates (e.g. integer bounds 18.0, 22.0, 5.0, 7.0) stay None forever.
        let mut alt: Vec<[Option<f32>; 3]> = vec![[None; 3]; nv];
        let mut has_any_alt = false;
        for v in 0..nv {
            for k in 0..3 {
                let q = p32[v][k];
                let q64 = q as f64;
                let exact = exact_pos[v][k];
                if q64 != exact {
                    let cand = if q64 < exact { q.next_up() } else { q.next_down() };
                    if cand.is_finite() {
                        alt[v][k] = Some(cand);
                        has_any_alt = true;
                    }
                }
            }
        }
        if has_any_alt {
            let mut adj: Vec<Vec<usize>> = vec![Vec::new(); nv];
            for (ti, &[i0, i1, i2]) in local_tris.iter().enumerate() {
                adj[i0].push(ti);
                adj[i1].push(ti);
                adj[i2].push(ti);
            }
            let mut cur_val = p32.clone();
            let max_iters = (nv * 3).max(64);
            for _ in 0..max_iters {
                let abs_err = total_err.abs();
                if abs_err < STL_VOL_TARGET_MM3 {
                    break;
                }
                let mut best: Option<(usize, usize, f32, f64, f64)> = None;
                for v in 0..nv {
                    if v == ref_lv || adj[v].is_empty() {
                        continue;
                    }
                    let base = f32_pt(cur_val[v]);
                    for k in 0..3 {
                        let Some(other) = alt[v][k] else { continue };
                        let mut shifted = base;
                        shifted[k] = other as f64;
                        let mut delta_v = 0.0_f64;
                        for &ti in &adj[v] {
                            let [i0, i1, i2] = local_tris[ti];
                            let a0 = f32_pt(cur_val[i0]);
                            let b0 = f32_pt(cur_val[i1]);
                            let c0 = f32_pt(cur_val[i2]);
                            let a1 = if i0 == v { shifted } else { a0 };
                            let b1 = if i1 == v { shifted } else { b0 };
                            let c1 = if i2 == v { shifted } else { c0 };
                            delta_v += tet_vol_rel(a1, b1, c1, ref32) - tet_vol_rel(a0, b0, c0, ref32);
                        }
                        let next_abs = (total_err + delta_v).abs();
                        if next_abs < abs_err
                            && best.is_none_or(|(_, _, _, _, babs)| next_abs < babs)
                        {
                            best = Some((v, k, other, delta_v, next_abs));
                        }
                    }
                }
                let Some((bv, bk, new_f32, delta_v, _)) = best else {
                    break;
                };
                let prev_f32 = cur_val[bv][bk];
                cur_val[bv][bk] = new_f32;
                alt[bv][bk] = Some(prev_f32);
                v_quant += delta_v;
                total_err = (v_quant - v_exact) + *cumulative_error_mm3;
            }
            p32 = cur_val;
        }
        // Recompute exact quantized volume relative to the emitted reference vertex.
        let ref32_final = f32_pt(p32[ref_lv]);
        v_quant = local_tris
            .iter()
            .map(|&[i0, i1, i2]| {
                tet_vol_rel(f32_pt(p32[i0]), f32_pt(p32[i1]), f32_pt(p32[i2]), ref32_final)
            })
            .sum();
    }
    *cumulative_error_mm3 += v_quant - v_exact;

    let mut out = Vec::with_capacity(local_tris.len() * 3);
    for &[i0, i1, i2] in &local_tris {
        out.push(p32[i0]);
        out.push(p32[i1]);
        out.push(p32[i2]);
    }
    out
}

fn find_root(parent: &mut [usize], mut x: usize) -> usize {
    while parent[x] != x {
        parent[x] = parent[parent[x]];
        x = parent[x];
    }
    x
}

fn union_idx(parent: &mut [usize], a: usize, b: usize) {
    let ra = find_root(parent, a);
    let rb = find_root(parent, b);
    if ra != rb {
        if ra < rb {
            parent[rb] = ra;
        } else {
            parent[ra] = rb;
        }
    }
}

fn write_stl_header(out: &mut Vec<u8>, tri_count: usize) {
    let mut header = [0u8; 80];
    let tag = b"biubiu-cad-plugin MIT solid3d binary STL (mm)";
    header[..tag.len()].copy_from_slice(tag);
    out.extend_from_slice(&header);
    out.extend_from_slice(&(tri_count as u32).to_le_bytes());
}

fn emit_stl_facet(out: &mut Vec<u8>, n: [f64; 3], a: [f32; 3], b: [f32; 3], c: [f32; 3]) {
    for comp in n {
        out.extend_from_slice(&(comp as f32).to_le_bytes());
    }
    for v in [a, b, c] {
        for comp in v {
            out.extend_from_slice(&comp.to_le_bytes());
        }
    }
    out.extend_from_slice(&0u16.to_le_bytes());
}

/// Export multiple parts in exact part & triangle order with watertight 1-ULP
/// volume compensation tracking cumulative error across all parts.
pub fn export_stl_binary_parts(parts: &[SolidMesh]) -> Result<Vec<u8>, String> {
    if parts.is_empty() {
        return Err("mesh must contain at least one triangle".into());
    }
    let mut total_tris = 0usize;
    for part in parts {
        validate_stl(part)?;
        total_tris = total_tris
            .checked_add(part.indices.len())
            .ok_or_else(|| "STL triangle count overflow".to_string())?;
    }
    let mut out = Vec::with_capacity(84 + total_tris * 50);
    write_stl_header(&mut out, total_tris);

    let mut cumulative_error_mm3 = 0.0_f64;
    for part in parts {
        let qverts = quantize_component_vertices(
            &part.positions,
            &part.indices,
            &mut cumulative_error_mm3,
        );
        for (ti, &[i0, i1, i2]) in part.indices.iter().enumerate() {
            let a = part.positions[i0 as usize];
            let b = part.positions[i1 as usize];
            let c = part.positions[i2 as usize];
            let n = norm3(cross3(sub3(b, a), sub3(c, a)));
            emit_stl_facet(&mut out, n, qverts[ti * 3], qverts[ti * 3 + 1], qverts[ti * 3 + 2]);
        }
    }
    Ok(out)
}

pub fn export_stl_binary(mesh: &SolidMesh) -> Result<Vec<u8>, String> {
    validate_stl(mesh)?;
    let nv = mesh.positions.len();
    let nt = mesh.indices.len();
    let mut parent: Vec<usize> = (0..nv).collect();
    for &[i0, i1, i2] in &mesh.indices {
        union_idx(&mut parent, i0 as usize, i1 as usize);
        union_idx(&mut parent, i1 as usize, i2 as usize);
    }
    let mut comp_id_map = std::collections::HashMap::<usize, usize>::new();
    let mut comp_tris: Vec<Vec<(usize, [u32; 3])>> = Vec::new();
    for (ti, &tri) in mesh.indices.iter().enumerate() {
        let r = find_root(&mut parent, tri[0] as usize);
        let cid = *comp_id_map.entry(r).or_insert_with(|| {
            let id = comp_tris.len();
            comp_tris.push(Vec::new());
            id
        });
        comp_tris[cid].push((ti, tri));
    }

    let mut q_tri_verts: Vec<[[f32; 3]; 3]> = vec![[[0.0; 3]; 3]; nt];
    let mut cumulative_error_mm3 = 0.0_f64;
    for group in comp_tris {
        let tris_only: Vec<[u32; 3]> = group.iter().map(|&(_, t)| t).collect();
        let qverts = quantize_component_vertices(
            &mesh.positions,
            &tris_only,
            &mut cumulative_error_mm3,
        );
        for (local_i, (orig_ti, _)) in group.into_iter().enumerate() {
            q_tri_verts[orig_ti] = [
                qverts[local_i * 3],
                qverts[local_i * 3 + 1],
                qverts[local_i * 3 + 2],
            ];
        }
    }

    let mut out = Vec::with_capacity(84 + nt * 50);
    write_stl_header(&mut out, nt);
    for (ti, &[i0, i1, i2]) in mesh.indices.iter().enumerate() {
        let a = mesh.positions[i0 as usize];
        let b = mesh.positions[i1 as usize];
        let c = mesh.positions[i2 as usize];
        let n = norm3(cross3(sub3(b, a), sub3(c, a)));
        let [qa, qb, qc] = q_tri_verts[ti];
        emit_stl_facet(&mut out, n, qa, qb, qc);
    }
    Ok(out)
}

pub fn export_stl_ascii(mesh: &SolidMesh, name: &str) -> Result<String, String> {
    validate_stl(mesh)?;
    let safe_name = name.replace(['\r', '\n'], "_");
    // Shortest round-trip decimals: fixed precision can collapse translated vertices.
    let mut s = String::with_capacity(mesh.indices.len() * 200 + 64);
    let _ = writeln!(s, "solid {safe_name}");
    for &[i0, i1, i2] in &mesh.indices {
        let a = mesh.positions[i0 as usize];
        let b = mesh.positions[i1 as usize];
        let c = mesh.positions[i2 as usize];
        let n = norm3(cross3(sub3(b, a), sub3(c, a)));
        let _ = writeln!(
            s,
            "  facet normal {:.6} {:.6} {:.6}\n    outer loop\n      vertex {} {} {}\n      vertex {} {} {}\n      vertex {} {} {}\n    endloop\n  endfacet",
            n[0], n[1], n[2], a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]
        );
    }
    let _ = writeln!(s, "endsolid {safe_name}");
    Ok(s)
}

pub fn export_3mf_bytes(mesh: &SolidMesh, name: &str) -> Result<Vec<u8>, String> {
    export_3mf_parts(std::slice::from_ref(mesh), name)
}

pub fn export_3mf_parts(meshes: &[SolidMesh], name: &str) -> Result<Vec<u8>, String> {
    export_3mf_assembly(meshes, name, None)
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PartPose {
    pub at: [f64; 3],
    #[serde(default)]
    pub rz: Option<u16>,
    #[serde(default)]
    pub linear: Option<[[f64; 3]; 3]>,
}

fn validate_so3(m: [[f64; 3]; 3]) -> Result<[[f64; 3]; 3], String> {
    if !m.iter().flatten().all(|v| v.is_finite()) {
        return Err("invalid 3MF rotation matrix".into());
    }
    // Check R^T * R ≈ I and det(R) ≈ +1 (proper rigid rotation only).
    for i in 0..3 {
        for j in 0..3 {
            let dot = m[0][i] * m[0][j] + m[1][i] * m[1][j] + m[2][i] * m[2][j];
            let expected = if i == j { 1.0 } else { 0.0 };
            if (dot - expected).abs() > 1e-6 {
                return Err("3MF linear matrix must be orthonormal".into());
            }
        }
    }
    let det = m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
        - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
        + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
    if (det - 1.0).abs() > 1e-6 {
        return Err("3MF linear matrix must have determinant +1".into());
    }
    Ok(m)
}

impl PartPose {
    fn placement(&self) -> Result<Placement, String> {
        if !self.at.iter().all(|v| v.is_finite() && v.abs() <= 1e6) {
            return Err("invalid 3MF translation".into());
        }
        let linear = match (self.linear, self.rz) {
            (Some(m), None) => validate_so3(m)?,
            (None, Some(rz)) => {
                let (c, s) = match rz {
                    0 => (1., 0.),
                    90 => (0., 1.),
                    180 => (-1., 0.),
                    270 => (0., -1.),
                    _ => return Err("invalid 3MF rotation".into()),
                };
                [[c, -s, 0.], [s, c, 0.], [0., 0., 1.]]
            }
            (Some(_), Some(_)) => return Err("specify either rz or linear, not both".into()),
            (None, None) => return Err("missing 3MF rotation (rz or linear)".into()),
        };
        Ok(Placement {
            linear,
            translation: self.at,
        })
    }
}

pub fn export_3mf_assembly(
    meshes: &[SolidMesh],
    name: &str,
    poses: Option<&[Vec<PartPose>]>,
) -> Result<Vec<u8>, String> {
    if let Some(rows) = poses {
        if rows.len() != meshes.len() || rows.iter().any(|row| row.is_empty() || row.len() > 1024) {
            return Err("expected 1-1024 placements per 3MF part".into());
        }
    }
    if meshes.is_empty() || meshes.iter().any(|m| m.indices.is_empty()) {
        return Err("cannot export empty mesh to 3MF".to_string());
    }
    let parts = meshes
        .iter()
        .enumerate()
        .map(|(i, mesh)| Ok(M3fPart {
            name: name.to_string(),
            color: Some([0.8, 1.0, 0.0]),
            mesh: M3fMesh {
                vertices: mesh.positions.clone(),
                triangles: mesh.indices.clone(),
                triangle_colors: Vec::new(),
                triangle_paint: Vec::new(),
            },
            placements: match poses {
                Some(rows) => rows[i].iter().map(PartPose::placement).collect::<Result<Vec<_>, _>>()?,
                None => vec![Placement::IDENTITY],
            },
            metadata: Vec::new(),
        }))
        .collect::<Result<Vec<_>, String>>()?;
    let model = M3fModel {
        name: name.to_string(),
        parts,
        application: "biubiu-cad-plugin".to_string(),
        metadata: Vec::new(),
        namespaces: Vec::new(),
        files: Vec::new(),
        unit: mitcad_3mf::Unit::Millimeter,
        objects: Vec::new(),
        modifiers: Vec::new(),
    };
    mitcad_3mf::write(&model).map_err(|e| format!("3MF write failed: {e}"))
}

pub fn export_obj_string(mesh: &SolidMesh, name: &str) -> String {
    let mut s = String::with_capacity(mesh.positions.len() * 48 + mesh.indices.len() * 32);
    let _ = writeln!(s, "# biubiu-cad-plugin Wavefront OBJ (mm)");
    let _ = writeln!(s, "o {}", name.replace(['\r', '\n', ' '], "_"));
    for p in &mesh.positions {
        let _ = writeln!(s, "v {:.6} {:.6} {:.6}", p[0], p[1], p[2]);
    }
    for n in &mesh.normals {
        let _ = writeln!(s, "vn {:.6} {:.6} {:.6}", n[0], n[1], n[2]);
    }
    for &[i0, i1, i2] in &mesh.indices {
        let a = i0 + 1;
        let b = i1 + 1;
        let c = i2 + 1;
        let _ = writeln!(s, "f {a}//{a} {b}//{b} {c}//{c}");
    }
    s
}

/// Binary packed mesh format (`BCAD` + u32 version=1 + u32 vCount + u32 tCount + f32[v*3] pos + f32[v*3] norm + u32[t*3] idx).
pub fn pack_mesh_binary(mesh: &SolidMesh) -> Vec<u8> {
    let vc = mesh.positions.len() as u32;
    let tc = mesh.indices.len() as u32;
    let total = 16 + (vc as usize) * 24 + (tc as usize) * 12;
    let mut buf = Vec::with_capacity(total);
    buf.extend_from_slice(b"BCAD");
    buf.extend_from_slice(&1u32.to_le_bytes());
    buf.extend_from_slice(&vc.to_le_bytes());
    buf.extend_from_slice(&tc.to_le_bytes());
    for p in &mesh.positions {
        buf.extend_from_slice(&(p[0] as f32).to_le_bytes());
        buf.extend_from_slice(&(p[1] as f32).to_le_bytes());
        buf.extend_from_slice(&(p[2] as f32).to_le_bytes());
    }
    for n in &mesh.normals {
        buf.extend_from_slice(&(n[0] as f32).to_le_bytes());
        buf.extend_from_slice(&(n[1] as f32).to_le_bytes());
        buf.extend_from_slice(&(n[2] as f32).to_le_bytes());
    }
    for &[i0, i1, i2] in &mesh.indices {
        buf.extend_from_slice(&i0.to_le_bytes());
        buf.extend_from_slice(&i1.to_le_bytes());
        buf.extend_from_slice(&i2.to_le_bytes());
    }
    buf
}
