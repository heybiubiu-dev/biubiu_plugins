// SPDX-License-Identifier: MIT
use std::collections::HashMap;

use cad_solid3d::{
    SolidMesh,
    exporters::{PartPose, export_3mf_assembly, export_stl_ascii, export_stl_binary, export_stl_binary_parts},
    make_box, make_cylinder,
    mesh::merge_meshes,
};

fn f32_bytes_key(v: [f32; 3]) -> [u32; 3] {
    [v[0].to_bits(), v[1].to_bits(), v[2].to_bits()]
}

fn tet_vol(a: [f64; 3], b: [f64; 3], c: [f64; 3], r: [f64; 3]) -> f64 {
    let (ax, ay, az) = (a[0] - r[0], a[1] - r[1], a[2] - r[2]);
    let (bx, by, bz) = (b[0] - r[0], b[1] - r[1], b[2] - r[2]);
    let (cx, cy, cz) = (c[0] - r[0], c[1] - r[1], c[2] - r[2]);
    (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6.0
}

fn parse_binary_stl_and_check(parts: &[SolidMesh], bytes: &[u8]) -> (f64, usize, usize, Vec<[[f32; 3]; 3]>) {
    assert!(bytes.len() >= 84);
    let count = u32::from_le_bytes(bytes[80..84].try_into().unwrap()) as usize;
    assert_eq!(bytes.len(), 84 + count * 50);

    let mut tris = Vec::with_capacity(count);
    let mut edges: HashMap<([u32; 3], [u32; 3]), (usize, i32)> = HashMap::new();
    let mut face = 0usize;
    let mut exact_vol = 0.0_f64;
    let mut bin_vol = 0.0_f64;

    let read_pt = |f: usize, vi: usize| -> [f32; 3] {
        let off = 84 + 50 * f + 12 + 12 * vi;
        [
            f32::from_le_bytes(bytes[off..off + 4].try_into().unwrap()),
            f32::from_le_bytes(bytes[off + 4..off + 8].try_into().unwrap()),
            f32::from_le_bytes(bytes[off + 8..off + 12].try_into().unwrap()),
        ]
    };

    for part in parts {
        let ref_ex = part.positions[part.indices[0][0] as usize];
        let out0 = read_pt(face, 0);
        let ref_bin = [out0[0] as f64, out0[1] as f64, out0[2] as f64];
        for &[i0, i1, i2] in &part.indices {
            exact_vol += tet_vol(
                part.positions[i0 as usize],
                part.positions[i1 as usize],
                part.positions[i2 as usize],
                ref_ex,
            );
            let p0 = read_pt(face, 0);
            let p1 = read_pt(face, 1);
            let p2 = read_pt(face, 2);
            bin_vol += tet_vol(
                [p0[0] as f64, p0[1] as f64, p0[2] as f64],
                [p1[0] as f64, p1[1] as f64, p1[2] as f64],
                [p2[0] as f64, p2[1] as f64, p2[2] as f64],
                ref_bin,
            );
            let ks = [f32_bytes_key(p0), f32_bytes_key(p1), f32_bytes_key(p2)];
            for (u, v) in [(ks[0], ks[1]), (ks[1], ks[2]), (ks[2], ks[0])] {
                let (lo, hi, dir) = if u <= v { (u, v, 1) } else { (v, u, -1) };
                let e = edges.entry((lo, hi)).or_insert((0, 0));
                e.0 += 1;
                e.1 += dir;
            }
            tris.push([p0, p1, p2]);
            face += 1;
        }
    }
    assert_eq!(face, count);
    let open = edges.values().filter(|e| e.1 != 0).count();
    let non_manifold = edges.values().filter(|e| e.0 != 2).count();
    ((bin_vol - exact_vol).abs(), open, non_manifold, tris)
}

fn rotate_z(p: [f64; 3], rz: u16) -> [f64; 3] {
    match rz {
        0 => p,
        90 => [-p[1], p[0], p[2]],
        180 => [-p[0], -p[1], p[2]],
        270 => [p[1], -p[0], p[2]],
        _ => unreachable!(),
    }
}

fn place_mesh(base: &SolidMesh, rz: u16, at: [f64; 3]) -> SolidMesh {
    let positions: Vec<[f64; 3]> = base
        .positions
        .iter()
        .map(|&p| {
            let r = rotate_z(p, rz);
            [r[0] + at[0], r[1] + at[1], r[2] + at[2]]
        })
        .collect();
    let normals: Vec<[f64; 3]> = base.normals.iter().map(|&n| rotate_z(n, rz)).collect();
    SolidMesh {
        positions,
        normals,
        indices: base.indices.clone(),
    }
}

fn build_large_assembly(pairs: usize) -> Vec<SolidMesh> {
    let base_block = make_box(4.0, 2.0, 6.0, [0.0, 0.0, 0.0]);
    let base_pin = make_cylinder(1.5, 10.0, 16, [0.0, 0.0, 0.0]);
    let mut parts = Vec::with_capacity(pairs * 2);
    // Include an explicit integer-coordinate block with exact bounds x in [18, 22], y in [5, 7].
    parts.push(make_box(4.0, 2.0, 6.0, [20.0, 6.0, 3.0]));
    for i in 1..pairs {
        let rz = ((i % 4) * 90) as u16;
        let row = (i / 25) as f64;
        let col = (i % 25) as f64;
        // Spread across 0..1000 mm with heavy concentration in 512..1000 mm (f32 ULP = 2^-14).
        let x = if i % 2 == 0 { 520.0 + col * 18.0 } else { 20.0 + col * 18.0 };
        let y = 515.0 + row * 12.0;
        parts.push(place_mesh(&base_block, rz, [x, y, 0.0]));
    }
    for i in 0..pairs {
        let rz = ((i % 4) * 90) as u16;
        let row = (i / 25) as f64;
        let col = (i % 25) as f64;
        let x = 512.0 + col * 18.5;
        let y = 512.0 + row * 12.5;
        parts.push(place_mesh(&base_pin, rz, [x, y, 2.0]));
    }
    parts
}

#[test]
fn shared_part_placements_round_trip_and_reject_ambiguous_poses() {
    let meshes = [make_box(7., 4., 2., [0.; 3])];
    let pose = |rz| PartPose {
        at: [20., 0., 0.],
        rz: Some(rz),
        linear: None,
    };
    let s3_pose = PartPose {
        at: [10., 20., 30.],
        rz: None,
        linear: Some([[1., 0., 0.], [0., 0., -1.], [0., 1., 0.]]),
    };
    let rows = [vec![pose(0), pose(90), s3_pose]];
    let bytes = export_3mf_assembly(&meshes, "box", Some(&rows)).unwrap();
    let model = mitcad_3mf::read(&bytes).unwrap();
    assert_eq!(model.parts.len(), 1);
    let copies = &model.parts[0].placements;
    assert_eq!(copies.len(), 3);
    assert_eq!(copies[0].apply([6., 0., 0.]), [26., 0., 0.]);
    assert_eq!(copies[1].apply([6., 0., 0.]), [20., 6., 0.]);
    assert_eq!(copies[2].apply([0., 0., 5.]), [10., 15., 30.]);
    let bad_reflect = PartPose {
        at: [0.; 3],
        rz: None,
        linear: Some([[-1., 0., 0.], [0., 1., 0.], [0., 0., 1.]]),
    };
    let bad_scale = PartPose {
        at: [0.; 3],
        rz: None,
        linear: Some([[2., 0., 0.], [0., 1., 0.], [0., 0., 1.]]),
    };
    let bad_both = PartPose {
        at: [0.; 3],
        rz: Some(0),
        linear: Some([[1., 0., 0.], [0., 1., 0.], [0., 0., 1.]]),
    };
    let bad_none = PartPose {
        at: [0.; 3],
        rz: None,
        linear: None,
    };
    for bad in [
        vec![],
        vec![vec![]],
        vec![vec![pose(45)]],
        vec![vec![pose(0)], vec![pose(90)]],
        vec![vec![bad_reflect]],
        vec![vec![bad_scale]],
        vec![vec![bad_both]],
        vec![vec![bad_none]],
    ] {
        assert!(export_3mf_assembly(&meshes, "box", Some(&bad)).is_err());
    }
}

#[test]
fn ascii_vertices_preserve_sub_micron_offsets() {
    let mesh = make_box(1., 1., 1., [1000.00000012, 0., 0.]);
    let text = export_stl_ascii(&mesh, "offset").unwrap();
    let points: Vec<_> = text
        .lines()
        .filter_map(|s| s.trim().strip_prefix("vertex "))
        .map(|s| {
            s.split_whitespace()
                .map(|n| n.parse::<f64>().unwrap())
                .collect::<Vec<_>>()
        })
        .collect();
    assert_eq!(points.len(), 3 * mesh.indices.len());
    for (point, &index) in points.iter().zip(mesh.indices.iter().flatten()) {
        assert_eq!(point.as_slice(), mesh.positions[index as usize]);
    }
}

#[test]
fn binary_stl_1000_and_2000_instances_watertight_and_volume_compensated() {
    for pairs in [500usize, 1000usize] {
        let parts = build_large_assembly(pairs);
        let box0_tris = parts[0].indices.len();

        // Multi-part export path (used by solid.export_stl)
        let bytes_parts = export_stl_binary_parts(&parts).unwrap();
        let (err_p, open_p, nm_p, tris_p) = parse_binary_stl_and_check(&parts, &bytes_parts);
        assert!(
            err_p < 5e-5,
            "parts ({} inst): binary volume error {err_p} >= 5e-5",
            pairs * 2
        );
        assert_eq!(open_p, 0, "parts ({} inst): open edges = {open_p}", pairs * 2);
        assert_eq!(nm_p, 0, "parts ({} inst): non-manifold edges = {nm_p}", pairs * 2);

        // Exact integer box bounds must never be perturbed by 1-ULP flips.
        let mut xs = Vec::new();
        let mut ys = Vec::new();
        for t in &tris_p[..box0_tris] {
            for p in t {
                xs.push(p[0]);
                ys.push(p[1]);
            }
        }
        let min_x = xs.iter().copied().fold(f32::INFINITY, f32::min);
        let max_x = xs.iter().copied().fold(f32::NEG_INFINITY, f32::max);
        let min_y = ys.iter().copied().fold(f32::INFINITY, f32::min);
        let max_y = ys.iter().copied().fold(f32::NEG_INFINITY, f32::max);
        assert_eq!((min_x, max_x), (18.0, 22.0));
        assert_eq!((min_y, max_y), (5.0, 7.0));

        // Merged single-mesh export path (connected-component decomposition)
        let merged = merge_meshes(&parts);
        let bytes_merged = export_stl_binary(&merged).unwrap();
        let (err_m, open_m, nm_m, _) = parse_binary_stl_and_check(&parts, &bytes_merged);
        assert!(
            err_m < 5e-5,
            "merged ({} inst): binary volume error {err_m} >= 5e-5",
            pairs * 2
        );
        assert_eq!(open_m, 0, "merged ({} inst): open edges = {open_m}", pairs * 2);
        assert_eq!(nm_m, 0, "merged ({} inst): non-manifold edges = {nm_m}", pairs * 2);
    }
}
