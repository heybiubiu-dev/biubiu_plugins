// SPDX-License-Identifier: MIT
//! Parametric 3D solid feature builders: primitives, Extrude (with holes), Revolve,
//! NURBS Loft/Sweep (`curvo`), Linear/Circular patterns, Mirror, and Section Cut.

use cad_geom2d::signed_area_2d;
use serde::{Deserialize, Serialize};

use crate::csg::{CsgOp, csg_boolean};
use crate::mesh::{SolidMesh, add3, compute_metrics, cross3, dot3, len3, merge_meshes, norm3, scale3, sub3, transform_mesh, weld_triangles};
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
    let r = radius.abs();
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

    while rem.len() > 3 {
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
    let mut ring = loop_2d.to_vec();
    if ring.len() > 1 && ring.first() == ring.last() {
        ring.pop();
    }
    let ring = ensure_ccw(ring);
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
    if !height.is_finite() || height < 1e-6 {
        return Err("extrude height must be positive and at least 1e-6".to_string());
    }
    if let Some(mesh) = crate::perforated::extrude(outer, holes, height, z0) {
        return Ok(mesh);
    }
    let mut solid = extrude_simple_loop(outer, height, z0);
    for hole in holes {
        if hole.len() < 3 {
            return Err("extrude hole loop needs at least 3 vertices".to_string());
        }
        // Over-extend along Z to avoid coplanar caps during subtraction.
        let cutter = extrude_simple_loop(hole, height + 0.02, z0 - 0.01);
        solid = csg_boolean(&solid, &cutter, CsgOp::Subtract);
    }
    if !holes.is_empty() {
        crate::checked_metrics(&solid)?;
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
    if profile_rz.iter().any(|p| !p[0].is_finite() || p[0] < -1e-9) {
        return Err("revolve requires non-negative profile radii".into());
    }
    if !angle_deg.is_finite() || angle_deg == 0.0 || angle_deg.abs() > 360.0 {
        return Err("revolve requires a non-zero sweep of at most 360 degrees".into());
    }
    let mut ring = profile_rz.to_vec();
    if ring.first() == ring.last() {
        ring.pop();
    }
    let ring = ensure_ccw(ring);
    let profile_rz = ring.as_slice();
    let segs = segments.max(12);
    let full = angle_deg.abs() == 360.0;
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
                pt(0, profile_rz[i1]),
                pt(0, profile_rz[i2]),
            ]);
            tris.push([
                pt(segs, profile_rz[i0]),
                pt(segs, profile_rz[i2]),
                pt(segs, profile_rz[i1]),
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
    tessellate_and_cap_tube(&surf, dv)
}

// Closed sketch rails have no end caps. Meet adjacent straight spans at their
// bisector planes so the seam is shared, not two overlapping capped sections.
fn sweep_closed_rail(profile: &[[f64; 3]], rail: &[[f64; 3]]) -> Result<SolidMesh, String> {
    let n = rail.len();
    let profile = if profile.first() == profile.last() && !profile.is_empty() {
        &profile[..profile.len()-1]
    } else { profile };
    let m = profile.len();
    if m < 3 || n < 3 || n.saturating_mul(m) > MAX_CELLS {
        return Err("invalid closed sweep or tessellation budget exceeded".into());
    }
    let mut tangents = Vec::with_capacity(n);
    for i in 0..n {
        let span = sub3(rail[(i + 1) % n], rail[i]);
        if len3(span) < 1e-9 {
            return Err("zero-length sweep rail span".into());
        }
        tangents.push(norm3(span));
    }
    let normal = tangents.windows(2).map(|pair| cross3(pair[0], pair[1]))
        .find(|v| len3(*v) > 1e-9).map(norm3).ok_or("degenerate sweep rail")?;
    if tangents.iter().any(|&t| dot3(t, normal).abs() > 1e-8) {
        return Err("closed sweep requires a planar rail with non-zero spans".into());
    }
    let (center, profile_normal, u, v, local) = section_plane(profile)?;
    if local.is_empty() {
        return Err("closed sweep requires a planar profile".into());
    }
    // Retain the sketch's XY axes for either winding of an XY profile.
    let v = if profile_normal[2] < 0. { scale3(v, -1.) } else { v };
    let mut rings = Vec::with_capacity(n);
    for i in 0..n {
        let prev = tangents[(i+n-1)%n];
        let next = tangents[i];
        let denom = 1.0 + dot3(prev, next);
        if denom < 1e-9 {
            return Err("sweep rail reverses direction".into());
        }
        let miter = scale3(cross3(normal, add3(prev, next)), 1.0 / denom);
        let ring: Vec<_> = profile.iter().map(|&p| {
            let local = sub3(p, center);
            add3(rail[i], add3(scale3(miter, dot3(local, u)), scale3(normal, dot3(local, v))))
        }).collect();
        rings.push(ring);
    }
    let mut triangles = Vec::with_capacity(2*n*m);
    for i in 0..n {
        let a = &rings[i];
        let b = &rings[(i+1)%n];
        for j in 0..m {
            if dot3(sub3(b[j], a[j]), tangents[i]) <= 1e-9 {
                return Err("sweep profile too large for rail bend".into());
            }
            let k = (j+1)%m;
            triangles.push([a[j], a[k], b[k]]);
            triangles.push([a[j], b[k], b[j]]);
        }
    }
    finish_sweep(&triangles)
}

fn finish_sweep(triangles: &[[[f64; 3]; 3]]) -> Result<SolidMesh, String> {
    let mesh = weld_triangles(triangles, 1e-5);
    // Welding must not hide coincident spans by cancelling their faces.
    if mesh.indices.len() != triangles.len() || !compute_metrics(&mesh).is_watertight {
        return Err("self-intersecting or non-manifold sweep".into());
    }
    Ok(mesh)
}

// Newell normal in a translated frame; the projected polygon is CCW by
// construction. Return no triangulation for a non-planar loft end.
type SectionPlane = ([f64; 3], [f64; 3], [f64; 3], [f64; 3], Vec<[f64; 2]>);

fn section_plane(points: &[[f64; 3]]) -> Result<SectionPlane, String> {
    let origin = *points.first().ok_or("empty profile")?;
    let offsets: Vec<_> = points.iter().map(|&p| sub3(p, origin)).collect();
    let mut normal = [0.; 3];
    for i in 0..points.len() {
        normal = add3(normal, cross3(offsets[i], offsets[(i + 1) % points.len()]));
    }
    if len3(normal) < 1e-12 {
        return Err("degenerate profile".into());
    }
    let normal = norm3(normal);
    if offsets.iter().any(|&p| dot3(p, normal).abs() > 1e-7) {
        // A non-planar loft has no planar centroid; preserve its fan center.
        let mean = scale3(offsets.iter().copied().fold([0.; 3], add3), 1. / points.len() as f64);
        return Ok((add3(origin, mean), normal, [0.; 3], [0.; 3], Vec::new()));
    }
    let axis = if normal[0].abs() < 0.9 {
        [1., 0., 0.]
    } else {
        [0., 1., 0.]
    };
    let u = norm3(sub3(axis, scale3(normal, dot3(axis, normal))));
    let v = cross3(normal, u);
    let local: Vec<_> = offsets.iter().map(|&p| [dot3(p, u), dot3(p, v)]).collect();
    // Green's first moments in a translated orthonormal profile plane.
    let mut area2 = 0.;
    let mut moment = [0.; 2];
    for (i, a) in local.iter().enumerate() {
        let b = local[(i + 1) % local.len()];
        let weight = a[0] * b[1] - a[1] * b[0];
        area2 += weight;
        for d in 0..2 {
            moment[d] += (a[d] + b[d]) * weight;
        }
    }
    if area2.abs() < 1e-12 {
        return Err("degenerate profile".into());
    }
    let center = add3(origin, add3(scale3(u, moment[0] / (3. * area2)), scale3(v, moment[1] / (3. * area2))));
    Ok((center, normal, u, v, local))
}

fn section_frame(points: &[[f64; 3]]) -> Result<([f64; 3], [f64; 3], Vec<[usize; 3]>), String> {
    let (center, normal, _, _, local) = section_plane(points)?;
    if local.is_empty() {
        return Ok((center, normal, Vec::new()));
    }
    let caps = ear_clip_2d(&local);
    if caps.len() + 2 != points.len() {
        return Err("cannot triangulate profile".into());
    }
    Ok((center, normal, caps))
}

fn sweep_open_rail(profile: &[[f64; 3]], rail: &[[f64; 3]]) -> Result<SolidMesh, String> {
    let mut points = profile.to_vec();
    points.dedup();
    if points.len() > 1 && points.first() == points.last() {
        points.pop();
    }
    let m = points.len();
    if m < 3 || rail.len() < 2 || m.saturating_mul(rail.len()) > MAX_CELLS {
        return Err("invalid open sweep or tessellation budget exceeded".into());
    }
    let mut tangents = Vec::new();
    for pair in rail.windows(2) {
        let span = sub3(pair[1], pair[0]);
        if len3(span) < 1e-9 {
            return Err("zero-length sweep rail span".into());
        }
        tangents.push(norm3(span));
    }
    let (center, normal, caps) = section_frame(&points)?;
    if caps.is_empty() {
        return Err("open sweep requires a planar profile".into());
    }
    // Rodrigues rotation, with a deterministic in-plane half-turn axis
    // for antiparallel normals (a reflection would reverse winding).
    let cross = cross3(normal, tangents[0]);
    let cosine = dot3(normal, tangents[0]).clamp(-1., 1.);
    let sine = len3(cross);
    let axis = if sine > 1e-12 {
        scale3(cross, 1. / sine)
    } else {
        norm3(sub3(points[1], points[0]))
    };
    let mut offsets: Vec<_> = points
        .iter()
        .map(|&p| {
            let w = sub3(p, center);
            add3(
                add3(scale3(w, cosine), scale3(cross3(axis, w), sine)),
                scale3(axis, dot3(axis, w) * (1. - cosine)),
            )
        })
        .collect();
    let mut ring: Vec<_> = offsets.iter().map(|&w| add3(rail[0], w)).collect();
    let mut tris = Vec::new();
    for &[a, b, c] in &caps {
        tris.push([ring[a], ring[c], ring[b]]);
    }
    for (i, &prev) in tangents.iter().enumerate() {
        let mut end = Vec::with_capacity(m);
        if let Some(&next) = tangents.get(i + 1) {
            let sum = add3(prev, next);
            let denom = 1. + dot3(prev, next);
            if denom < 1e-9 {
                return Err("sweep rail reverses direction".into());
            }
            for w in &mut offsets {
                let ratio = dot3(*w, sum) / denom;
                end.push(add3(rail[i + 1], sub3(*w, scale3(prev, ratio))));
                *w = sub3(*w, scale3(sum, ratio));
            }
        } else {
            end.extend(offsets.iter().map(|&w| add3(rail[i + 1], w)));
        }
        for j in 0..m {
            if dot3(sub3(end[j], ring[j]), prev) <= 1e-9 {
                return Err("sweep profile too large for rail bend".into());
            }
            let k = (j + 1) % m;
            tris.push([ring[j], ring[k], end[k]]);
            tris.push([ring[j], end[k], end[j]]);
        }
        ring = end;
    }
    for [a, b, c] in caps {
        tris.push([ring[a], ring[b], ring[c]]);
    }
    finish_sweep(&tris)
}

/// Sketch rails are polylines, not control points for a smoothed spline.
pub fn nurbs_sweep(
    profile: &[[f64; 3]],
    rail: &[[f64; 3]],
    _divs_u: usize,
    _divs_v: usize,
) -> Result<SolidMesh, String> {
    if rail.len() > 1 && rail.first() == rail.last() {
        sweep_closed_rail(profile, &rail[..rail.len() - 1])
    } else {
        sweep_open_rail(profile, rail)
    }
}

fn tessellate_and_cap_tube(surf: &NurbsSurface3, divs_v: usize) -> Result<SolidMesh, String> {
    let divs_u = surf.grid[0].len() - 1;
    if divs_u.saturating_mul(divs_v) > MAX_CELLS {
        return Err("loft tessellation budget exceeded".into());
    }
    let mut tris = Vec::new();
    let mut ring = surf.grid[0][..divs_u].to_vec();
    for iv in 1..=divs_v {
        let next: Vec<_> = (0..divs_u)
            .map(|iu| surf.sample(iu as f64 / divs_u as f64, iv as f64 / divs_v as f64))
            .collect();
        for i in 0..divs_u {
            let j = (i + 1) % divs_u;
            tris.push([ring[i], ring[j], next[j]]);
            tris.push([ring[i], next[j], next[i]]);
        }
        ring = next;
    }
    for (end, points) in [(false, &surf.grid[0][..divs_u]), (true, ring.as_slice())] {
        let (center, _, caps) = section_frame(points)?;
        if caps.is_empty() {
            // Retain the 3D fan for non-planar sections only.
            for i in 0..divs_u {
                let (a, b) = (points[i], points[(i + 1) % divs_u]);
                tris.push(if end { [center, a, b] } else { [center, b, a] });
            }
        } else {
            for [a, b, c] in caps {
                tris.push(if end {
                    [points[a], points[b], points[c]]
                } else {
                    [points[a], points[c], points[b]]
                });
            }
        }
    }
    Ok(weld_triangles(&tris, 1e-5))
}

/// Real 3D plane-mesh slicing returning 2D cross-section loops in plane-local `(u, v)` coordinates.
pub fn section_cut_2d(
    mesh: &SolidMesh,
    plane_point: [f64; 3],
    plane_normal: [f64; 3],
) -> Vec<Vec<[f64; 2]>> {
    let n = norm3(plane_normal);
    let ref_up = if n[2].abs() < 0.9 { [0.0, 0.0, 1.0] } else { [0.0, 1.0, 0.0] };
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

// Rotations of symmetric solids may permute the vertices. Match in a
// tolerance-sized grid rather than depending on vertex or triangle order.
fn same_vertices(a: &SolidMesh, b: &SolidMesh, eps: f64) -> bool {
    let cell = |p: [f64; 3]| p.map(|v| (v / eps).floor() as i64);
    let mut grid = std::collections::HashMap::new();
    for &p in &a.positions {
        grid.entry(cell(p)).or_insert_with(Vec::new).push(p);
    }
    for &q in &b.positions {
        let [x,y,z] = cell(q);
        let mut matched = false;
        'search: for i in -1..=1 {
            for j in -1..=1 {
                for k in -1..=1 {
                    let key = [x.saturating_add(i), y.saturating_add(j), z.saturating_add(k)];
                    if let Some(points) = grid.get_mut(&key) {
                        if let Some(n) = points.iter().position(|&p| len3(sub3(p,q)) < eps) {
                            points.swap_remove(n);
                            matched = true;
                            break 'search;
                        }
                    }
                }
            }
        }
        if !matched { return false; }
    }
    true
}

fn combine_pattern(instances: Vec<SolidMesh>) -> Result<SolidMesh, String> {
    const EPS: f64 = 1e-5;
    let bounds: Vec<_> = instances.iter().map(|m| {
        let mut lo = [f64::INFINITY; 3];
        let mut hi = [f64::NEG_INFINITY; 3];
        for p in &m.positions {
            for i in 0..3 {
                lo[i] = lo[i].min(p[i]);
                hi[i] = hi[i].max(p[i]);
            }
        }
        (lo,hi)
    }).collect();
    let mut overlap = false;
    for (i, &(lo, hi)) in bounds.iter().enumerate() {
        for (j, &(min, max)) in bounds[..i].iter().enumerate() {
            if (0..3).all(|k| (lo[k]-min[k]).abs() < EPS && (hi[k]-max[k]).abs() < EPS)
                && same_vertices(&instances[i], &instances[j], EPS) {
                return Err("pattern produces coincident duplicate solids".into());
            }
            overlap |= (0..3).all(|k| lo[k] <= max[k] && min[k] <= hi[k]);
        }
    }
    if !overlap { return Ok(merge_meshes(&instances)); }
    let mut iter = instances.into_iter();
    let mut acc = iter.next().ok_or("empty pattern")?;
    for inst in iter {
        acc = csg_boolean(&acc, &inst, CsgOp::Union);
        crate::checked_metrics(&acc)?;
    }
    Ok(acc)
}

fn pattern_count(count: usize) -> Result<usize, String> {
    match count {
        0 => Err("pattern count must be at least 1".into()),
        1..=64 => Ok(count),
        _ => Err("solid pattern count exceeds maximum (64)".into()),
    }
}

pub(crate) const MIN_PRIMITIVE_DIM_MM: f64 = 1e-4;
pub(crate) const MAX_CELLS: usize = 250_000;

pub fn evaluate_feature(feat: &SolidFeature) -> Result<SolidMesh, String> {
    if let Some(mesh) = crate::perforated::plate(feat) {
        return Ok(mesh);
    }
    let dimensions: &[f64] = match feat {
        SolidFeature::Box { width, depth, height, .. } => &[*width, *depth, *height],
        SolidFeature::Cylinder { radius, height, .. } => &[*radius, *height],
        SolidFeature::Cone { r_bottom, r_top, height, .. } => {
            if !r_bottom.is_finite() || !r_top.is_finite() || *r_bottom < 0.0 || *r_top < 0.0
                || (*r_bottom == 0.0 && *r_top == 0.0)
            {
                return Err("cone requires non-negative finite radii and at least one positive radius".into());
            }
            if [*r_bottom, *r_top].iter().any(|&r| r != 0.0 && r < MIN_PRIMITIVE_DIM_MM) {
                return Err("cone radius below precision (1e-4 mm)".into());
            }
            &[*height]
        }
        SolidFeature::Sphere { radius, .. } => &[*radius],
        _ => &[],
    };
    if dimensions.iter().any(|d| !d.is_finite() || *d < MIN_PRIMITIVE_DIM_MM) {
        return Err("primitive dimensions must be positive and finite (minimum 1e-4 mm)".into());
    }
    // Bound computed grid sizes before loops, capacity arithmetic and BSP expansion.
    let cells = match feat {
        SolidFeature::Sphere { segments, .. } => (*segments).max(12).saturating_mul((segments / 2).max(8)),
        SolidFeature::Cylinder { segments, .. } | SolidFeature::Cone { segments, .. } => *segments,
        SolidFeature::Revolve { segments, profile_rz, .. } => (*segments).max(12).saturating_mul(profile_rz.len()),
        SolidFeature::Loft { divs_u, divs_v, profiles } => (*divs_u).max(20).saturating_mul((*divs_v).max(12).max(profiles.len())),
        SolidFeature::Sweep { divs_u, divs_v, .. } => (*divs_u).max(20).saturating_mul((*divs_v).max(16)),
        _ => 0,
    };
    if cells > MAX_CELLS {
        return Err("solid tessellation budget exceeded".into());
    }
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
        SolidFeature::Union { a, b } | SolidFeature::Subtract { a, b } | SolidFeature::Intersect { a, b } => {
            let op = match feat {
                SolidFeature::Union { .. } => CsgOp::Union,
                SolidFeature::Subtract { .. } => CsgOp::Subtract,
                _ => CsgOp::Intersect,
            };
            let ma = evaluate_feature(a)?;
            let mb = evaluate_feature(b)?;
            let result = csg_boolean(&ma, &mb, op);
            // A later union must not mask an invalid intermediate boolean.
            crate::checked_metrics(&result)?;
            Ok(result)
        }
        SolidFeature::Translate { target, offset } => {
            let offset_sq = dot3(*offset, *offset);
            if !offset_sq.is_finite() || offset_sq <= 1e-18 {
                return Err("translate offset must be finite and non-zero".into());
            }
            let m = evaluate_feature(target)?;
            Ok(transform_mesh(&m, |p| add3(p, *offset)))
        }
        SolidFeature::Rotate { target, axis, angle_deg } => {
            let axis_sq = dot3(*axis, *axis);
            if !angle_deg.is_finite() || !axis_sq.is_finite() || axis_sq <= 1e-18 {
                return Err("rotation requires a finite angle and non-zero finite axis".into());
            }
            let m = evaluate_feature(target)?;
            let rad = angle_deg.to_radians();
            Ok(transform_mesh(&m, |p| rotate_point_axis(p, *axis, rad)))
        }
        SolidFeature::LinearPattern { target, step, count } => {
            let n = pattern_count(*count)?;
            if n > 1 && len3(*step) < 1e-6 {
                return Err("linear pattern step must be non-zero when count > 1".into());
            }
            if step.iter().any(|v| !v.is_finite()) {
                return Err("linear pattern step must be finite".into());
            }
            let base = evaluate_feature(target)?;
            if base.indices.len().saturating_mul(n) > MAX_CELLS * 4 {
                return Err("solid pattern budget exceeded".into());
            }
            let mut instances = Vec::with_capacity(n);
            for i in 0..n {
                let off = scale3(*step, i as f64);
                instances.push(transform_mesh(&base, |p| add3(p, off)));
            }
            combine_pattern(instances)
        }
        SolidFeature::CircularPattern { target, axis, count, total_angle_deg } => {
            let n = pattern_count(*count)?;
            if !total_angle_deg.is_finite() || *total_angle_deg == 0. || total_angle_deg.abs() > 360. {
                return Err("circular pattern angle must be non-zero and at most 360 degrees".into());
            }
            if n > 1 && total_angle_deg.abs() < 1e-6 {
                return Err("circular pattern angle below precision".into());
            }
            let axis_sq = dot3(*axis, *axis);
            if !axis_sq.is_finite() || axis_sq <= 1e-18 {
                return Err("circular pattern requires a non-zero finite axis".into());
            }
            let base = evaluate_feature(target)?;
            if base.indices.len().saturating_mul(n) > MAX_CELLS * 4 {
                return Err("solid pattern budget exceeded".into());
            }
            let step_rad = total_angle_deg.to_radians() / n as f64;
            let mut instances = Vec::with_capacity(n);
            for i in 0..n {
                let ang = step_rad * i as f64;
                instances.push(transform_mesh(&base, |p| rotate_point_axis(p, *axis, ang)));
            }
            combine_pattern(instances)
        }
        SolidFeature::Mirror { target, plane_point, plane_normal } => {
            let normal_sq = dot3(*plane_normal, *plane_normal);
            if !plane_point.iter().all(|v| v.is_finite()) || !normal_sq.is_finite() || normal_sq <= 1e-18 {
                return Err("mirror requires a finite point and non-zero finite normal".into());
            }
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
