// SPDX-License-Identifier: MIT
//! Parametric 3D solid feature builders: primitives, Extrude (with holes), Revolve,
//! NURBS Loft/Sweep (`curvo`), Linear/Circular patterns, Mirror, and Section Cut.

use cad_geom2d::signed_area_2d;
use serde::{Deserialize, Serialize};

use crate::csg::{CsgOp, csg_boolean};
use crate::mesh::{SolidMesh, add3, cross3, dot3, len3, merge_meshes, norm3, scale3, sub3, transform_mesh, weld_triangles};
use crate::nurbs::{NurbsCurve3, NurbsSurface3};

pub fn make_box(width: f64, depth: f64, height: f64, center: [f64; 3]) -> SolidMesh {
    let hx = width.abs() * 0.5;
    let hy = depth.abs() * 0.5;
    let hz = height.abs() * 0.5;
    let [cx, cy, cz] = center;
    let p = [
        [cx - hx, cy - hy, cz - hz], // 0
        [cx + hx, cy - hy, cz - hz], // 1
        [cx + hx, cy + hy, cz - hz], // 2
        [cx - hx, cy + hy, cz - hz], // 3
        [cx - hx, cy - hy, cz + hz], // 4
        [cx + hx, cy - hy, cz + hz], // 5
        [cx + hx, cy + hy, cz + hz], // 6
        [cx - hx, cy + hy, cz + hz], // 7
    ];
    let tris = [
        // Bottom (-Z)
        [p[0], p[2], p[1]], [p[0], p[3], p[2]],
        // Top (+Z)
        [p[4], p[5], p[6]], [p[4], p[6], p[7]],
        // Front (-Y)
        [p[0], p[1], p[5]], [p[0], p[5], p[4]],
        // Back (+Y)
        [p[2], p[3], p[7]], [p[2], p[7], p[6]],
        // Left (-X)
        [p[3], p[0], p[4]], [p[3], p[4], p[7]],
        // Right (+X)
        [p[1], p[2], p[6]], [p[1], p[6], p[5]],
    ];
    weld_triangles(&tris, 1e-6)
}

pub fn make_cylinder(radius: f64, height: f64, segments: usize, center: [f64; 3]) -> SolidMesh {
    make_cone(radius, radius, height, segments, center)
}

pub fn make_cone(
    r_bottom: f64,
    r_top: f64,
    height: f64,
    segments: usize,
    center: [f64; 3],
) -> SolidMesh {
    let segs = segments.max(8);
    let hz = height.abs() * 0.5;
    let z0 = center[2] - hz;
    let z1 = center[2] + hz;
    let rb = r_bottom.max(0.0);
    let rt = r_top.max(0.0);
    let mut tris = Vec::new();
    let bot_c = [center[0], center[1], z0];
    let top_c = [center[0], center[1], z1];

    for i in 0..segs {
        let a0 = std::f64::consts::TAU * (i as f64 / segs as f64);
        let a1 = std::f64::consts::TAU * ((i + 1) as f64 / segs as f64);
        let b0 = [center[0] + rb * a0.cos(), center[1] + rb * a0.sin(), z0];
        let b1 = [center[0] + rb * a1.cos(), center[1] + rb * a1.sin(), z0];
        let t0 = [center[0] + rt * a0.cos(), center[1] + rt * a0.sin(), z1];
        let t1 = [center[0] + rt * a1.cos(), center[1] + rt * a1.sin(), z1];

        if rb > 1e-6 {
            tris.push([bot_c, b1, b0]);
        }
        if rt > 1e-6 {
            tris.push([top_c, t0, t1]);
        }
        if rb > 1e-6 && rt > 1e-6 {
            tris.push([b0, b1, t1]);
            tris.push([b0, t1, t0]);
        } else if rb > 1e-6 {
            tris.push([b0, b1, top_c]);
        } else if rt > 1e-6 {
            tris.push([bot_c, t1, t0]);
        }
    }
    weld_triangles(&tris, 1e-6)
}

pub fn make_sphere(radius: f64, segs_u: usize, segs_v: usize, center: [f64; 3]) -> SolidMesh {
    let su = segs_u.max(12);
    let sv = segs_v.max(8);
    let r = radius.abs().max(1e-4);
    let pt = |u: usize, v: usize| -> [f64; 3] {
        let phi = std::f64::consts::PI * (v as f64 / sv as f64);
        let theta = std::f64::consts::TAU * (u as f64 / su as f64);
        [
            center[0] + r * phi.sin() * theta.cos(),
            center[1] + r * phi.sin() * theta.sin(),
            center[2] + r * phi.cos(),
        ]
    };
    let mut tris = Vec::new();
    for v in 0..sv {
        for u in 0..su {
            let p00 = pt(u, v);
            let p10 = pt((u + 1) % su, v);
            let p01 = pt(u, v + 1);
            let p11 = pt((u + 1) % su, v + 1);
            if v > 0 {
                tris.push([p00, p01, p10]);
            }
            if v + 1 < sv {
                tris.push([p10, p01, p11]);
            }
        }
    }
    weld_triangles(&tris, 1e-6)
}

/// Simple ear-clipping triangulation for a single CCW 2D polygon loop.
fn ear_clip_2d(poly: &[[f64; 2]]) -> Vec<[usize; 3]> {
    let mut rem: Vec<usize> = (0..poly.len()).collect();
    if signed_area_2d(poly) < 0.0 {
        rem.reverse();
    }
    let mut tris = Vec::new();
    let cross2 = |a: [f64; 2], b: [f64; 2], c: [f64; 2]| {
        (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
    };
    let pt_in_tri = |p: [f64; 2], a: [f64; 2], b: [f64; 2], c: [f64; 2]| {
        let c1 = cross2(a, b, p);
        let c2 = cross2(b, c, p);
        let c3 = cross2(c, a, p);
        c1 >= -1e-9 && c2 >= -1e-9 && c3 >= -1e-9
    };

    let mut guard = poly.len() * poly.len() + 16;
    while rem.len() > 3 && guard > 0 {
        guard -= 1;
        let m = rem.len();
        let mut clipped = false;
        for i in 0..m {
            let prev = rem[(i + m - 1) % m];
            let curr = rem[i];
            let next = rem[(i + 1) % m];
            let a = poly[prev];
            let b = poly[curr];
            let c = poly[next];
            if cross2(a, b, c) <= 1e-10 {
                continue;
            }
            let any_inside = rem
                .iter()
                .any(|&idx| idx != prev && idx != curr && idx != next && pt_in_tri(poly[idx], a, b, c));
            if !any_inside {
                tris.push([prev, curr, next]);
                rem.remove(i);
                clipped = true;
                break;
            }
        }
        if !clipped {
            break;
        }
    }
    if rem.len() == 3 {
        tris.push([rem[0], rem[1], rem[2]]);
    }
    tris
}

fn ensure_ccw(mut ring: Vec<[f64; 2]>) -> Vec<[f64; 2]> {
    if signed_area_2d(&ring) < 0.0 {
        ring.reverse();
    }
    ring
}

fn extrude_simple_loop(loop_2d: &[[f64; 2]], height: f64, z0: f64) -> SolidMesh {
    let ring = ensure_ccw(loop_2d.to_vec());
    let z1 = z0 + height;
    let n = ring.len();
    let cap_tris = ear_clip_2d(&ring);
    let mut tris = Vec::with_capacity(n * 2 + cap_tris.len() * 2);
    for &[i0, i1, i2] in &cap_tris {
        let a = ring[i0];
        let b = ring[i1];
        let c = ring[i2];
        tris.push([[a[0], a[1], z1], [b[0], b[1], z1], [c[0], c[1], z1]]);
        tris.push([[a[0], a[1], z0], [c[0], c[1], z0], [b[0], b[1], z0]]);
    }
    for i in 0..n {
        let a = ring[i];
        let b = ring[(i + 1) % n];
        tris.push([[a[0], a[1], z0], [b[0], b[1], z0], [b[0], b[1], z1]]);
        tris.push([[a[0], a[1], z0], [b[0], b[1], z1], [a[0], a[1], z1]]);
    }
    weld_triangles(&tris, 1e-6)
}

/// Watertight extrusion of a 2D outer profile with optional inner holes (subtracted via CSG).
pub fn extrude_2d(
    outer: &[[f64; 2]],
    holes: &[Vec<[f64; 2]>],
    height: f64,
    z0: f64,
) -> Result<SolidMesh, String> {
    if outer.len() < 3 {
        return Err("extrude outer loop needs at least 3 vertices".to_string());
    }
    if height.abs() < 1e-6 {
        return Err("extrude height must be non-zero".to_string());
    }
    let (base_z, h) = if height >= 0.0 {
        (z0, height)
    } else {
        (z0 + height, -height)
    };
    let mut solid = extrude_simple_loop(outer, h, base_z);
    for hole in holes {
        if hole.len() >= 3 {
            // Slightly over-extend hole along Z so top/bottom caps punch cleanly without coplanar ambiguity.
            let cutter = extrude_simple_loop(hole, h + 0.02, base_z - 0.01);
            solid = csg_boolean(&solid, &cutter, CsgOp::Subtract);
        }
    }
    Ok(solid)
}

/// Solid of revolution around the +Z axis (`profile_rz` = `[radius, z]` points).
pub fn revolve_2d(
    profile_rz: &[[f64; 2]],
    angle_deg: f64,
    segments: usize,
) -> Result<SolidMesh, String> {
    if profile_rz.len() < 2 {
        return Err("revolve profile needs at least 2 points".to_string());
    }
    let segs = segments.max(12);
    let full = angle_deg.abs() >= 359.99;
    let sweep = if full {
        std::f64::consts::TAU
    } else {
        angle_deg.to_radians()
    };
    let ring_count = if full { segs } else { segs + 1 };
    let n = profile_rz.len();
    let mut tris = Vec::new();
    let pt = |k: usize, p: [f64; 2]| -> [f64; 3] {
        let ang = sweep * (k as f64 / segs as f64);
        [p[0].max(0.0) * ang.cos(), p[0].max(0.0) * ang.sin(), p[1]]
    };
    for s in 0..segs {
        let s_next = (s + 1) % ring_count;
        for i in 0..n {
            let j = (i + 1) % n;
            let p00 = pt(s, profile_rz[i]);
            let p10 = pt(s_next, profile_rz[i]);
            let p01 = pt(s, profile_rz[j]);
            let p11 = pt(s_next, profile_rz[j]);
            tris.push([p00, p10, p11]);
            tris.push([p00, p11, p01]);
        }
    }
    if !full && n >= 3 {
        let cap_tris = ear_clip_2d(profile_rz);
        for &[i0, i1, i2] in &cap_tris {
            tris.push([
                pt(0, profile_rz[i0]),
                pt(0, profile_rz[i2]),
                pt(0, profile_rz[i1]),
            ]);
            tris.push([
                pt(segs, profile_rz[i0]),
                pt(segs, profile_rz[i1]),
                pt(segs, profile_rz[i2]),
            ]);
        }
    }
    Ok(weld_triangles(&tris, 1e-5))
}

fn close_nurbs_loop(pts: &[[f64; 3]]) -> Result<NurbsCurve3, String> {
    let mut clean: Vec<[f64; 3]> = pts.to_vec();
    if clean.len() < 3 {
        return Err("NURBS profile needs at least 3 points".to_string());
    }
    let first = clean[0];
    let last = *clean.last().unwrap();
    if len3(sub3(first, last)) > 1e-6 {
        clean.push(first);
    }
    NurbsCurve3::clamped_uniform(clean, 1)
}

fn open_nurbs_curve(pts: &[[f64; 3]]) -> Result<NurbsCurve3, String> {
    NurbsCurve3::clamped_uniform(pts.to_vec(), 3)
}

/// Real rational NURBS Loft via Cox-de Boor skinned B-spline surface, sealed with planar end caps.
pub fn nurbs_loft(profiles: &[Vec<[f64; 3]>], divs_u: usize, divs_v: usize) -> Result<SolidMesh, String> {
    if profiles.len() < 2 {
        return Err("nurbs loft needs at least 2 profiles".to_string());
    }
    let curves: Vec<NurbsCurve3> = profiles
        .iter()
        .map(|p| close_nurbs_loop(p))
        .collect::<Result<_, _>>()?;
    let du = divs_u.max(20);
    let dv = divs_v.max(12);
    let surf = NurbsSurface3::try_loft(&curves, du + 1, 3)?;
    Ok(tessellate_and_cap_tube(&surf, du, dv))
}

/// Real rational NURBS Sweep via Rotation-Minimizing Parallel-Transport Frames, sealed with end caps.
pub fn nurbs_sweep(
    profile: &[[f64; 3]],
    rail: &[[f64; 3]],
    divs_u: usize,
    divs_v: usize,
) -> Result<SolidMesh, String> {
    let prof_c = close_nurbs_loop(profile)?;
    let rail_c = open_nurbs_curve(rail)?;
    let du = divs_u.max(20);
    let dv = divs_v.max(16);
    let surf = NurbsSurface3::try_sweep(&prof_c, &rail_c, du + 1, dv + 1)?;
    Ok(tessellate_and_cap_tube(&surf, du, dv))
}

fn tessellate_and_cap_tube(surf: &NurbsSurface3, divs_u: usize, divs_v: usize) -> SolidMesh {
    let mut tris = Vec::new();
    let sample = |iu: usize, iv: usize| -> [f64; 3] {
        surf.sample(iu as f64 / divs_u as f64, iv as f64 / divs_v as f64)
    };

    for iv in 0..divs_v {
        for iu in 0..divs_u {
            let p00 = sample(iu, iv);
            let p10 = sample((iu + 1) % divs_u, iv);
            let p01 = sample(iu, iv + 1);
            let p11 = sample((iu + 1) % divs_u, iv + 1);
            tris.push([p00, p10, p11]);
            tris.push([p00, p11, p01]);
        }
    }

    // Seal start (v=0) and end (v=divs_v) caps with centroids.
    let mut c0 = [0.0; 3];
    let mut c1 = [0.0; 3];
    for iu in 0..divs_u {
        c0 = add3(c0, sample(iu, 0));
        c1 = add3(c1, sample(iu, divs_v));
    }
    c0 = scale3(c0, 1.0 / divs_u as f64);
    c1 = scale3(c1, 1.0 / divs_u as f64);
    for iu in 0..divs_u {
        let a0 = sample(iu, 0);
        let b0 = sample((iu + 1) % divs_u, 0);
        tris.push([c0, b0, a0]);
        let a1 = sample(iu, divs_v);
        let b1 = sample((iu + 1) % divs_u, divs_v);
        tris.push([c1, a1, b1]);
    }
    weld_triangles(&tris, 1e-5)
}

/// Real 3D plane-mesh slicing returning 2D cross-section loops in plane-local `(u, v)` coordinates.
pub fn section_cut_2d(
    mesh: &SolidMesh,
    plane_point: [f64; 3],
    plane_normal: [f64; 3],
) -> Vec<Vec<[f64; 2]>> {
    let n = norm3(plane_normal);
    let ref_up = if n[2].abs() < 0.9 { [0.0, 0.0, 1.0] } else { [1.0, 0.0, 0.0] };
    let u_axis = norm3(cross3(ref_up, n));
    let v_axis = norm3(cross3(n, u_axis));

    let project = |p: [f64; 3]| -> [f64; 2] {
        let d = sub3(p, plane_point);
        [dot3(d, u_axis), dot3(d, v_axis)]
    };

    let mut segs: Vec<([f64; 2], [f64; 2])> = Vec::new();
    for &[i0, i1, i2] in &mesh.indices {
        let pts = [
            mesh.positions[i0 as usize],
            mesh.positions[i1 as usize],
            mesh.positions[i2 as usize],
        ];
        let ds = [
            dot3(sub3(pts[0], plane_point), n),
            dot3(sub3(pts[1], plane_point), n),
            dot3(sub3(pts[2], plane_point), n),
        ];
        let mut hits = Vec::with_capacity(2);
        for e in [(0, 1), (1, 2), (2, 0)] {
            let d0 = ds[e.0];
            let d1 = ds[e.1];
            if (d0 >= 0.0 && d1 < 0.0) || (d0 < 0.0 && d1 >= 0.0) {
                let t = d0 / (d0 - d1);
                let hit = add3(pts[e.0], scale3(sub3(pts[e.1], pts[e.0]), t));
                hits.push(project(hit));
            }
        }
        if hits.len() == 2 {
            let len = (hits[1][0] - hits[0][0]).hypot(hits[1][1] - hits[0][1]);
            if len > 1e-6 {
                segs.push((hits[0], hits[1]));
            }
        }
    }

    // Stitch segments into closed loops greedily.
    let mut used = vec![false; segs.len()];
    let mut loops = Vec::new();
    let dist2 = |a: [f64; 2], b: [f64; 2]| (a[0] - b[0]).hypot(a[1] - b[1]);
    for i in 0..segs.len() {
        if used[i] {
            continue;
        }
        used[i] = true;
        let mut chain = vec![segs[i].0, segs[i].1];
        loop {
            let tail = *chain.last().unwrap();
            if chain.len() >= 3 && dist2(tail, chain[0]) < 1e-3 {
                chain.pop();
                break;
            }
            let mut found = None;
            for j in 0..segs.len() {
                if used[j] {
                    continue;
                }
                if dist2(tail, segs[j].0) < 1e-3 {
                    found = Some((j, segs[j].1));
                    break;
                } else if dist2(tail, segs[j].1) < 1e-3 {
                    found = Some((j, segs[j].0));
                    break;
                }
            }
            if let Some((j, next_pt)) = found {
                used[j] = true;
                chain.push(next_pt);
            } else {
                break;
            }
        }
        if chain.len() >= 3 {
            loops.push(chain);
        }
    }
    loops
}

pub fn mirror_mesh(mesh: &SolidMesh, point: [f64; 3], normal: [f64; 3]) -> SolidMesh {
    let n = norm3(normal);
    let mirrored = transform_mesh(mesh, |p| {
        let d = dot3(sub3(p, point), n);
        sub3(p, scale3(n, 2.0 * d))
    });
    // Mirroring inverts orientation; weld_triangles auto-orients positive signed volume!
    mirrored
}

pub fn rotate_point_axis(p: [f64; 3], axis: [f64; 3], angle_rad: f64) -> [f64; 3] {
    let k = norm3(axis);
    let c = angle_rad.cos();
    let s = angle_rad.sin();
    let term1 = scale3(p, c);
    let term2 = scale3(cross3(k, p), s);
    let term3 = scale3(k, dot3(k, p) * (1.0 - c));
    add3(add3(term1, term2), term3)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "op")]
pub enum SolidFeature {
    Box {
        width: f64,
        depth: f64,
        height: f64,
        #[serde(default)]
        center: [f64; 3],
    },
    Cylinder {
        radius: f64,
        height: f64,
        #[serde(default = "default_segs")]
        segments: usize,
        #[serde(default)]
        center: [f64; 3],
    },
    Cone {
        r_bottom: f64,
        r_top: f64,
        height: f64,
        #[serde(default = "default_segs")]
        segments: usize,
        #[serde(default)]
        center: [f64; 3],
    },
    Sphere {
        radius: f64,
        #[serde(default = "default_segs")]
        segments: usize,
        #[serde(default)]
        center: [f64; 3],
    },
    Extrude {
        outer: Vec<[f64; 2]>,
        #[serde(default)]
        holes: Vec<Vec<[f64; 2]>>,
        height: f64,
        #[serde(default)]
        z0: f64,
    },
    Revolve {
        profile_rz: Vec<[f64; 2]>,
        #[serde(default = "default_360")]
        angle_deg: f64,
        #[serde(default = "default_segs")]
        segments: usize,
    },
    Loft {
        profiles: Vec<Vec<[f64; 3]>>,
        #[serde(default = "default_segs")]
        divs_u: usize,
        #[serde(default = "default_divs_v")]
        divs_v: usize,
    },
    Sweep {
        profile: Vec<[f64; 3]>,
        rail: Vec<[f64; 3]>,
        #[serde(default = "default_segs")]
        divs_u: usize,
        #[serde(default = "default_divs_v")]
        divs_v: usize,
    },
    Union {
        a: Box<SolidFeature>,
        b: Box<SolidFeature>,
    },
    Subtract {
        a: Box<SolidFeature>,
        b: Box<SolidFeature>,
    },
    Intersect {
        a: Box<SolidFeature>,
        b: Box<SolidFeature>,
    },
    Translate {
        target: Box<SolidFeature>,
        offset: [f64; 3],
    },
    Rotate {
        target: Box<SolidFeature>,
        axis: [f64; 3],
        angle_deg: f64,
    },
    LinearPattern {
        target: Box<SolidFeature>,
        step: [f64; 3],
        count: usize,
    },
    CircularPattern {
        target: Box<SolidFeature>,
        axis: [f64; 3],
        count: usize,
        #[serde(default = "default_360")]
        total_angle_deg: f64,
    },
    Mirror {
        target: Box<SolidFeature>,
        #[serde(default)]
        plane_point: [f64; 3],
        plane_normal: [f64; 3],
    },
    Mesh {
        positions: Vec<[f64; 3]>,
        indices: Vec<[u32; 3]>,
    },
}

fn default_segs() -> usize {
    24
}
fn default_divs_v() -> usize {
    12
}
fn default_360() -> f64 {
    360.0
}

pub fn evaluate_feature(feat: &SolidFeature) -> Result<SolidMesh, String> {
    match feat {
        SolidFeature::Box { width, depth, height, center } => {
            Ok(make_box(*width, *depth, *height, *center))
        }
        SolidFeature::Cylinder { radius, height, segments, center } => {
            Ok(make_cylinder(*radius, *height, *segments, *center))
        }
        SolidFeature::Cone { r_bottom, r_top, height, segments, center } => {
            Ok(make_cone(*r_bottom, *r_top, *height, *segments, *center))
        }
        SolidFeature::Sphere { radius, segments, center } => {
            Ok(make_sphere(*radius, *segments, (*segments / 2).max(8), *center))
        }
        SolidFeature::Extrude { outer, holes, height, z0 } => {
            extrude_2d(outer, holes, *height, *z0)
        }
        SolidFeature::Revolve { profile_rz, angle_deg, segments } => {
            revolve_2d(profile_rz, *angle_deg, *segments)
        }
        SolidFeature::Loft { profiles, divs_u, divs_v } => nurbs_loft(profiles, *divs_u, *divs_v),
        SolidFeature::Sweep { profile, rail, divs_u, divs_v } => {
            nurbs_sweep(profile, rail, *divs_u, *divs_v)
        }
        SolidFeature::Union { a, b } => {
            let ma = evaluate_feature(a)?;
            let mb = evaluate_feature(b)?;
            Ok(csg_boolean(&ma, &mb, CsgOp::Union))
        }
        SolidFeature::Subtract { a, b } => {
            let ma = evaluate_feature(a)?;
            let mb = evaluate_feature(b)?;
            Ok(csg_boolean(&ma, &mb, CsgOp::Subtract))
        }
        SolidFeature::Intersect { a, b } => {
            let ma = evaluate_feature(a)?;
            let mb = evaluate_feature(b)?;
            Ok(csg_boolean(&ma, &mb, CsgOp::Intersect))
        }
        SolidFeature::Translate { target, offset } => {
            let m = evaluate_feature(target)?;
            Ok(transform_mesh(&m, |p| add3(p, *offset)))
        }
        SolidFeature::Rotate { target, axis, angle_deg } => {
            let m = evaluate_feature(target)?;
            let rad = angle_deg.to_radians();
            Ok(transform_mesh(&m, |p| rotate_point_axis(p, *axis, rad)))
        }
        SolidFeature::LinearPattern { target, step, count } => {
            let base = evaluate_feature(target)?;
            let n = (*count).clamp(1, 64);
            let mut instances = Vec::with_capacity(n);
            for i in 0..n {
                let off = scale3(*step, i as f64);
                instances.push(transform_mesh(&base, |p| add3(p, off)));
            }
            Ok(merge_meshes(&instances))
        }
        SolidFeature::CircularPattern { target, axis, count, total_angle_deg } => {
            let base = evaluate_feature(target)?;
            let n = (*count).clamp(1, 64);
            let step_rad = total_angle_deg.to_radians() / n as f64;
            let mut instances = Vec::with_capacity(n);
            for i in 0..n {
                let ang = step_rad * i as f64;
                instances.push(transform_mesh(&base, |p| rotate_point_axis(p, *axis, ang)));
            }
            Ok(merge_meshes(&instances))
        }
        SolidFeature::Mirror { target, plane_point, plane_normal } => {
            let base = evaluate_feature(target)?;
            Ok(mirror_mesh(&base, *plane_point, *plane_normal))
        }
        SolidFeature::Mesh { positions, indices } => {
            let mut tris = Vec::with_capacity(indices.len());
            for &[i0, i1, i2] in indices {
                let a = *positions
                    .get(i0 as usize)
                    .ok_or_else(|| "mesh index out of range".to_string())?;
                let b = *positions
                    .get(i1 as usize)
                    .ok_or_else(|| "mesh index out of range".to_string())?;
                let c = *positions
                    .get(i2 as usize)
                    .ok_or_else(|| "mesh index out of range".to_string())?;
                tris.push([a, b, c]);
            }
            Ok(weld_triangles(&tris, 1e-6))
        }
    }
}

#[allow(dead_code)]
fn _unused_len_helper(v: [f64; 3]) -> f64 {
    len3(v)
}
