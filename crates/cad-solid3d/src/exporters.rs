// SPDX-License-Identifier: MIT
//! Real 3D mesh exporters: binary/ASCII `.stl`, OPC-ZIP `.3mf` (via vendored `mitcad-3mf`),
//! Wavefront `.obj`, and compact binary mesh buffer for zero-copy 3D viewports.

use std::fmt::Write as _;

use mitcad_3mf::{Mesh as M3fMesh, Model as M3fModel, Part as M3fPart, Placement};

use crate::mesh::{SolidMesh, cross3, norm3, sub3};

fn validate_stl(mesh: &SolidMesh) -> Result<(), String> {
    if mesh.positions.is_empty() || mesh.indices.is_empty() {
        return Err("mesh must contain at least one triangle".into());
    }
    if mesh.indices.iter().flatten().any(|&i| i as usize >= mesh.positions.len()) {
        return Err("mesh index out of range".into());
    }
    Ok(())
}

pub fn export_stl_binary(mesh: &SolidMesh) -> Result<Vec<u8>, String> {
    validate_stl(mesh)?;
    let mut out = Vec::with_capacity(84 + mesh.indices.len() * 50);
    let mut header = [0u8; 80];
    let tag = b"biubiu-cad-plugin MIT solid3d binary STL (mm)";
    header[..tag.len()].copy_from_slice(tag);
    out.extend_from_slice(&header);
    out.extend_from_slice(&(mesh.indices.len() as u32).to_le_bytes());

    for &[i0, i1, i2] in &mesh.indices {
        let a = mesh.positions[i0 as usize];
        let b = mesh.positions[i1 as usize];
        let c = mesh.positions[i2 as usize];
        let n = norm3(cross3(sub3(b, a), sub3(c, a)));
        for v in [n, a, b, c] {
            for comp in v {
                out.extend_from_slice(&(comp as f32).to_le_bytes());
            }
        }
        out.extend_from_slice(&0u16.to_le_bytes());
    }
    Ok(out)
}

pub fn export_stl_ascii(mesh: &SolidMesh, name: &str) -> Result<String, String> {
    validate_stl(mesh)?;
    let safe_name = name.replace(['\r', '\n'], "_");
    let mut s = String::with_capacity(mesh.indices.len() * 200 + 64);
    let _ = writeln!(s, "solid {safe_name}");
    for &[i0, i1, i2] in &mesh.indices {
        let a = mesh.positions[i0 as usize];
        let b = mesh.positions[i1 as usize];
        let c = mesh.positions[i2 as usize];
        let n = norm3(cross3(sub3(b, a), sub3(c, a)));
        let _ = writeln!(
            s,
            "  facet normal {:.6} {:.6} {:.6}\n    outer loop\n      vertex {:.6} {:.6} {:.6}\n      vertex {:.6} {:.6} {:.6}\n      vertex {:.6} {:.6} {:.6}\n    endloop\n  endfacet",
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
    if meshes.is_empty() || meshes.iter().any(|m| m.indices.is_empty()) {
        return Err("cannot export empty mesh to 3MF".to_string());
    }
    let parts = meshes
        .iter()
        .map(|mesh| M3fPart {
            name: name.to_string(),
            color: Some([0.8, 1.0, 0.0]),
            mesh: M3fMesh {
                vertices: mesh.positions.clone(),
                triangles: mesh.indices.clone(),
                triangle_colors: Vec::new(),
                triangle_paint: Vec::new(),
            },
            placements: vec![Placement::IDENTITY],
            metadata: Vec::new(),
        })
        .collect();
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
