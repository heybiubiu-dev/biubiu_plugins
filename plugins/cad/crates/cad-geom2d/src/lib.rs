// SPDX-License-Identifier: MIT
//! `cad-geom2d`: Spatial R-Tree OSNAP (< 5 ms on 10k entities), bulge-preserving
//! polyline offset (`cavalier_contours`), and robust 2D polygon booleans
//! (`cavalier_contours` for arcs + `i_overlay` fixed-point eliminating bowtie self-intersections).

use cavalier_contours::polyline::{
    BooleanOp as CcBoolOp, PlineSource, PlineSourceMut, PlineVertex, Polyline as CcPline,
};
use i_overlay::core::fill_rule::FillRule;
use i_overlay::core::overlay_rule::OverlayRule;
use i_overlay::float::overlay::FloatOverlay;
use rstar::{AABB, RTree, RTreeObject};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Vertex2 {
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub bulge: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "kind")]
pub enum SnapEntity {
    Line {
        id: String,
        start: [f64; 2],
        end: [f64; 2],
    },
    Circle {
        id: String,
        center: [f64; 2],
        radius: f64,
    },
    Arc {
        id: String,
        center: [f64; 2],
        radius: f64,
        start_angle: f64,
        end_angle: f64,
    },
    Polyline {
        id: String,
        vertices: Vec<Vertex2>,
        #[serde(default)]
        closed: bool,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OsnapMode {
    Endpoint,
    Midpoint,
    Center,
    Quadrant,
    Intersection,
    Perpendicular,
    Tangent,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OsnapHit {
    pub mode: OsnapMode,
    pub point: [f64; 2],
    pub distance: f64,
    pub entity_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secondary_entity_id: Option<String>,
}

#[derive(Clone, Debug)]
struct IndexedEntity {
    idx: usize,
    min: [f64; 2],
    max: [f64; 2],
}

impl RTreeObject for IndexedEntity {
    type Envelope = AABB<[f64; 2]>;
    fn envelope(&self) -> Self::Envelope {
        AABB::from_corners(self.min, self.max)
    }
}

fn entity_bbox(ent: &SnapEntity) -> ([f64; 2], [f64; 2]) {
    match ent {
        SnapEntity::Line { start, end, .. } => (
            [start[0].min(end[0]), start[1].min(end[1])],
            [start[0].max(end[0]), start[1].max(end[1])],
        ),
        SnapEntity::Circle { center, radius, .. }
        | SnapEntity::Arc { center, radius, .. } => (
            [center[0] - radius, center[1] - radius],
            [center[0] + radius, center[1] + radius],
        ),
        SnapEntity::Polyline { vertices, .. } => {
            if vertices.is_empty() {
                return ([0.0, 0.0], [0.0, 0.0]);
            }
            let mut min_x = f64::INFINITY;
            let mut min_y = f64::INFINITY;
            let mut max_x = f64::NEG_INFINITY;
            let mut max_y = f64::NEG_INFINITY;
            for v in vertices {
                min_x = min_x.min(v.x);
                min_y = min_y.min(v.y);
                max_x = max_x.max(v.x);
                max_y = max_y.max(v.y);
            }
            // Small conservative padding for arc bulges.
            let pad = vertices
                .iter()
                .map(|v| v.bulge.abs())
                .fold(0.0_f64, f64::max)
                * ((max_x - min_x).hypot(max_y - min_y) * 0.5);
            ([min_x - pad, min_y - pad], [max_x + pad, max_y + pad])
        }
    }
}

/// Persistent R-Tree OSNAP index backed by `rstar::RTree` (matching `mitcad-drafting`).
pub struct OsnapIndex {
    entities: Vec<SnapEntity>,
    tree: RTree<IndexedEntity>,
}

impl OsnapIndex {
    pub fn build(entities: Vec<SnapEntity>) -> Self {
        let items: Vec<IndexedEntity> = entities
            .iter()
            .enumerate()
            .map(|(idx, e)| {
                let (min, max) = entity_bbox(e);
                IndexedEntity { idx, min, max }
            })
            .collect();
        let tree = RTree::bulk_load(items);
        Self { entities, tree }
    }

    pub fn len(&self) -> usize {
        self.entities.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entities.is_empty()
    }

    /// Queries the R-Tree within `radius` around `cursor` and returns OSNAP candidates
    /// sorted by distance. Optionally pass `from_point` for perpendicular/tangent snaps.
    pub fn query(
        &self,
        cursor: [f64; 2],
        radius: f64,
        modes: &[OsnapMode],
        from_point: Option<[f64; 2]>,
    ) -> Vec<OsnapHit> {
        let r = radius.max(1e-6);
        let envelope = AABB::from_corners(
            [cursor[0] - r, cursor[1] - r],
            [cursor[0] + r, cursor[1] + r],
        );
        let candidates: Vec<&SnapEntity> = self
            .tree
            .locate_in_envelope_intersecting(envelope)
            .map(|item| &self.entities[item.idx])
            .collect();

        let want = |m: OsnapMode| modes.is_empty() || modes.contains(&m);
        let mut hits: Vec<OsnapHit> = Vec::new();
        let mut push_hit = |mode: OsnapMode, pt: [f64; 2], id: &str, sec: Option<&str>| {
            let d = (pt[0] - cursor[0]).hypot(pt[1] - cursor[1]);
            if d <= r && pt[0].is_finite() && pt[1].is_finite() {
                hits.push(OsnapHit {
                    mode,
                    point: pt,
                    distance: d,
                    entity_id: id.to_string(),
                    secondary_entity_id: sec.map(str::to_string),
                });
            }
        };

        for ent in &candidates {
            match ent {
                SnapEntity::Line { id, start, end } => {
                    if want(OsnapMode::Endpoint) {
                        push_hit(OsnapMode::Endpoint, *start, id, None);
                        push_hit(OsnapMode::Endpoint, *end, id, None);
                    }
                    if want(OsnapMode::Midpoint) {
                        push_hit(
                            OsnapMode::Midpoint,
                            [(start[0] + end[0]) * 0.5, (start[1] + end[1]) * 0.5],
                            id,
                            None,
                        );
                    }
                    if want(OsnapMode::Perpendicular) {
                        let ref_pt = from_point.unwrap_or(cursor);
                        if let Some(foot) = foot_on_segment(ref_pt, *start, *end) {
                            push_hit(OsnapMode::Perpendicular, foot, id, None);
                        }
                    }
                }
                SnapEntity::Circle { id, center, radius: cr } => {
                    if want(OsnapMode::Center) {
                        push_hit(OsnapMode::Center, *center, id, None);
                    }
                    if want(OsnapMode::Quadrant) {
                        for q in [
                            [center[0] + cr, center[1]],
                            [center[0] - cr, center[1]],
                            [center[0], center[1] + cr],
                            [center[0], center[1] - cr],
                        ] {
                            push_hit(OsnapMode::Quadrant, q, id, None);
                        }
                    }
                    if want(OsnapMode::Perpendicular) {
                        let ref_pt = from_point.unwrap_or(cursor);
                        let dx = ref_pt[0] - center[0];
                        let dy = ref_pt[1] - center[1];
                        let len = dx.hypot(dy);
                        if len > 1e-9 {
                            let near = [center[0] + dx / len * cr, center[1] + dy / len * cr];
                            push_hit(OsnapMode::Perpendicular, near, id, None);
                        }
                    }
                    if want(OsnapMode::Tangent)
                        && let Some(fp) = from_point
                    {
                        for tpt in circle_tangent_points(fp, *center, *cr) {
                            push_hit(OsnapMode::Tangent, tpt, id, None);
                        }
                    }
                }
                SnapEntity::Arc {
                    id,
                    center,
                    radius: ar,
                    start_angle,
                    end_angle,
                } => {
                    let s_pt = [
                        center[0] + ar * start_angle.cos(),
                        center[1] + ar * start_angle.sin(),
                    ];
                    let e_pt = [
                        center[0] + ar * end_angle.cos(),
                        center[1] + ar * end_angle.sin(),
                    ];
                    if want(OsnapMode::Endpoint) {
                        push_hit(OsnapMode::Endpoint, s_pt, id, None);
                        push_hit(OsnapMode::Endpoint, e_pt, id, None);
                    }
                    if want(OsnapMode::Center) {
                        push_hit(OsnapMode::Center, *center, id, None);
                    }
                    let sweep = ccw_sweep(*start_angle, *end_angle);
                    if want(OsnapMode::Midpoint) {
                        let mid_a = start_angle + sweep * 0.5;
                        push_hit(
                            OsnapMode::Midpoint,
                            [center[0] + ar * mid_a.cos(), center[1] + ar * mid_a.sin()],
                            id,
                            None,
                        );
                    }
                    if want(OsnapMode::Quadrant) {
                        for qa in [0.0, std::f64::consts::FRAC_PI_2, std::f64::consts::PI, 3.0 * std::f64::consts::FRAC_PI_2] {
                            if angle_in_ccw_arc(qa, *start_angle, *end_angle) {
                                push_hit(
                                    OsnapMode::Quadrant,
                                    [center[0] + ar * qa.cos(), center[1] + ar * qa.sin()],
                                    id,
                                    None,
                                );
                            }
                        }
                    }
                    if want(OsnapMode::Perpendicular) {
                        let ref_pt = from_point.unwrap_or(cursor);
                        let ang = (ref_pt[1] - center[1]).atan2(ref_pt[0] - center[0]);
                        if angle_in_ccw_arc(ang, *start_angle, *end_angle) {
                            push_hit(
                                OsnapMode::Perpendicular,
                                [center[0] + ar * ang.cos(), center[1] + ar * ang.sin()],
                                id,
                                None,
                            );
                        }
                    }
                    if want(OsnapMode::Tangent)
                        && let Some(fp) = from_point
                    {
                        for tpt in circle_tangent_points(fp, *center, *ar) {
                            let ang = (tpt[1] - center[1]).atan2(tpt[0] - center[0]);
                            if angle_in_ccw_arc(ang, *start_angle, *end_angle) {
                                push_hit(OsnapMode::Tangent, tpt, id, None);
                            }
                        }
                    }
                }
                SnapEntity::Polyline { id, vertices, closed } => {
                    let n = vertices.len();
                    if n == 0 {
                        continue;
                    }
                    let seg_count = if *closed && n > 1 { n } else { n.saturating_sub(1) };
                    for i in 0..n {
                        if want(OsnapMode::Endpoint) {
                            push_hit(OsnapMode::Endpoint, [vertices[i].x, vertices[i].y], id, None);
                        }
                    }
                    for i in 0..seg_count {
                        let a = &vertices[i];
                        let b = &vertices[(i + 1) % n];
                        let p0 = [a.x, a.y];
                        let p1 = [b.x, b.y];
                        if a.bulge.abs() < 1e-9 {
                            if want(OsnapMode::Midpoint) {
                                push_hit(
                                    OsnapMode::Midpoint,
                                    [(p0[0] + p1[0]) * 0.5, (p0[1] + p1[1]) * 0.5],
                                    id,
                                    None,
                                );
                            }
                            if want(OsnapMode::Perpendicular) {
                                let ref_pt = from_point.unwrap_or(cursor);
                                if let Some(foot) = foot_on_segment(ref_pt, p0, p1) {
                                    push_hit(OsnapMode::Perpendicular, foot, id, None);
                                }
                            }
                        } else if let Some((center, radius, sa, ea)) =
                            bulge_to_arc(p0, p1, a.bulge)
                        {
                            if want(OsnapMode::Center) {
                                push_hit(OsnapMode::Center, center, id, None);
                            }
                            if want(OsnapMode::Perpendicular) {
                                let p = from_point.unwrap_or(cursor);
                                let ang = (p[1] - center[1]).atan2(p[0] - center[0]);
                                if p != center && angle_in_ccw_arc(ang, sa, ea) {
                                    push_hit(OsnapMode::Perpendicular,
                                        [center[0] + radius * ang.cos(), center[1] + radius * ang.sin()],
                                        id, None);
                                }
                            }
                            if want(OsnapMode::Tangent) && let Some(fp) = from_point {
                                for pt in circle_tangent_points(fp, center, radius) {
                                    let ang = (pt[1] - center[1]).atan2(pt[0] - center[0]);
                                    if angle_in_ccw_arc(ang, sa, ea) {
                                        push_hit(OsnapMode::Tangent, pt, id, None);
                                    }
                                }
                            }
                            let sweep = ccw_sweep(sa, ea);
                            if want(OsnapMode::Midpoint) {
                                let ma = sa + sweep * 0.5;
                                push_hit(
                                    OsnapMode::Midpoint,
                                    [center[0] + radius * ma.cos(), center[1] + radius * ma.sin()],
                                    id,
                                    None,
                                );
                            }
                        }
                    }
                }
            }
        }

        // Pairwise intersections strictly among R-Tree localized candidates.
        if want(OsnapMode::Intersection) && candidates.len() >= 2 {
            let cap = candidates.len().min(64);
            for i in 0..cap {
                for j in (i + 1)..cap {
                    let (id_a, segs_a) = extract_segments(candidates[i]);
                    let (id_b, segs_b) = extract_segments(candidates[j]);
                    for sa in &segs_a {
                        for sb in &segs_b {
                            for pt in seg_intersect(sa, sb) {
                                push_hit(OsnapMode::Intersection, pt, id_a, Some(id_b));
                            }
                        }
                    }
                }
            }
        }

        hits.sort_by(|a, b| {
            a.distance
                .partial_cmp(&b.distance)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        hits
    }
}

enum Seg2 {
    Line([f64; 2], [f64; 2]),
    Circle([f64; 2], f64, Option<(f64, f64)>),
}

fn extract_segments(ent: &SnapEntity) -> (&str, Vec<Seg2>) {
    match ent {
        SnapEntity::Line { id, start, end } => (id.as_str(), vec![Seg2::Line(*start, *end)]),
        SnapEntity::Circle { id, center, radius } => {
            (id.as_str(), vec![Seg2::Circle(*center, *radius, None)])
        }
        SnapEntity::Arc {
            id,
            center,
            radius,
            start_angle,
            end_angle,
        } => (
            id.as_str(),
            vec![Seg2::Circle(*center, *radius, Some((*start_angle, *end_angle)))],
        ),
        SnapEntity::Polyline { id, vertices, closed } => {
            let n = vertices.len();
            let segs = if n < 2 {
                Vec::new()
            } else {
                let cnt = if *closed { n } else { n - 1 };
                (0..cnt)
                    .map(|i| {
                        let a = &vertices[i];
                        let b = &vertices[(i + 1) % n];
                        if a.bulge.abs() < 1e-9 {
                            Seg2::Line([a.x, a.y], [b.x, b.y])
                        } else if let Some((c, r, sa, ea)) = bulge_to_arc([a.x, a.y], [b.x, b.y], a.bulge)
                        {
                            Seg2::Circle(c, r, Some((sa, ea)))
                        } else {
                            Seg2::Line([a.x, a.y], [b.x, b.y])
                        }
                    })
                    .collect()
            };
            (id.as_str(), segs)
        }
    }
}

fn foot_on_segment(p: [f64; 2], a: [f64; 2], b: [f64; 2]) -> Option<[f64; 2]> {
    let dx = b[0] - a[0];
    let dy = b[1] - a[1];
    let len2 = dx * dx + dy * dy;
    if len2 < 1e-12 {
        return None;
    }
    let t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2;
    if (0.0..=1.0).contains(&t) {
        Some([a[0] + t * dx, a[1] + t * dy])
    } else {
        None
    }
}

fn circle_tangent_points(p: [f64; 2], c: [f64; 2], r: f64) -> Vec<[f64; 2]> {
    let dx = p[0] - c[0];
    let dy = p[1] - c[1];
    let d = dx.hypot(dy);
    if d <= r + 1e-9 || r <= 0.0 {
        return Vec::new();
    }
    let base = dy.atan2(dx);
    let offset = (r / d).clamp(-1.0, 1.0).acos();
    vec![
        [c[0] + r * (base + offset).cos(), c[1] + r * (base + offset).sin()],
        [c[0] + r * (base - offset).cos(), c[1] + r * (base - offset).sin()],
    ]
}

fn ccw_sweep(start: f64, end: f64) -> f64 {
    let tau = std::f64::consts::TAU;
    let sweep = (end.rem_euclid(tau) - start.rem_euclid(tau)).rem_euclid(tau);
    if sweep < 1e-9 { tau } else { sweep }
}

fn angle_in_ccw_arc(angle: f64, start: f64, end: f64) -> bool {
    let norm = |a: f64| a.rem_euclid(std::f64::consts::TAU);
    let s = norm(start);
    let e = norm(end);
    let a = norm(angle);
    if (e - s).abs() < 1e-9 {
        return true;
    }
    if s < e {
        a >= s - 1e-9 && a <= e + 1e-9
    } else {
        a >= s - 1e-9 || a <= e + 1e-9
    }
}

fn seg_intersect(a: &Seg2, b: &Seg2) -> Vec<[f64; 2]> {
    match (a, b) {
        (Seg2::Line(p1, p2), Seg2::Line(p3, p4)) => line_line_intersect(*p1, *p2, *p3, *p4)
            .into_iter()
            .collect(),
        (Seg2::Line(p1, p2), Seg2::Circle(c, r, arc))
        | (Seg2::Circle(c, r, arc), Seg2::Line(p1, p2)) => {
            line_circle_intersect(*p1, *p2, *c, *r, *arc)
        }
        (Seg2::Circle(c1, r1, a1), Seg2::Circle(c2, r2, a2)) => {
            circle_circle_intersect(*c1, *r1, *a1, *c2, *r2, *a2)
        }
    }
}

fn line_line_intersect(p1: [f64; 2], p2: [f64; 2], p3: [f64; 2], p4: [f64; 2]) -> Option<[f64; 2]> {
    let d1x = p2[0] - p1[0];
    let d1y = p2[1] - p1[1];
    let d2x = p4[0] - p3[0];
    let d2y = p4[1] - p3[1];
    let denom = d1x * d2y - d1y * d2x;
    if denom.abs() < 1e-12 {
        return None;
    }
    let t = ((p3[0] - p1[0]) * d2y - (p3[1] - p1[1]) * d2x) / denom;
    let u = ((p3[0] - p1[0]) * d1y - (p3[1] - p1[1]) * d1x) / denom;
    if (-1e-9..=1.0 + 1e-9).contains(&t) && (-1e-9..=1.0 + 1e-9).contains(&u) {
        Some([p1[0] + t * d1x, p1[1] + t * d1y])
    } else {
        None
    }
}

fn line_circle_intersect(
    p1: [f64; 2],
    p2: [f64; 2],
    c: [f64; 2],
    r: f64,
    arc: Option<(f64, f64)>,
) -> Vec<[f64; 2]> {
    let dx = p2[0] - p1[0];
    let dy = p2[1] - p1[1];
    let fx = p1[0] - c[0];
    let fy = p1[1] - c[1];
    let a = dx * dx + dy * dy;
    if a < 1e-12 {
        return Vec::new();
    }
    let b = 2.0 * (fx * dx + fy * dy);
    let q = fx * fx + fy * fy - r * r;
    let disc = b * b - 4.0 * a * q;
    if disc < -1e-9 {
        return Vec::new();
    }
    let sq = disc.max(0.0).sqrt();
    let ts = if sq < 1e-9 {
        vec![-b / (2.0 * a)]
    } else {
        vec![(-b - sq) / (2.0 * a), (-b + sq) / (2.0 * a)]
    };
    let mut out = Vec::new();
    for t in ts {
        if (-1e-9..=1.0 + 1e-9).contains(&t) {
            let pt = [p1[0] + t * dx, p1[1] + t * dy];
            if let Some((sa, ea)) = arc {
                let ang = (pt[1] - c[1]).atan2(pt[0] - c[0]);
                if !angle_in_ccw_arc(ang, sa, ea) {
                    continue;
                }
            }
            out.push(pt);
        }
    }
    out
}

fn circle_circle_intersect(
    c1: [f64; 2],
    r1: f64,
    a1: Option<(f64, f64)>,
    c2: [f64; 2],
    r2: f64,
    a2: Option<(f64, f64)>,
) -> Vec<[f64; 2]> {
    let dx = c2[0] - c1[0];
    let dy = c2[1] - c1[1];
    let d = dx.hypot(dy);
    if d < 1e-9 || d > r1 + r2 + 1e-9 || d < (r1 - r2).abs() - 1e-9 {
        return Vec::new();
    }
    let a = (r1 * r1 - r2 * r2 + d * d) / (2.0 * d);
    let h2 = (r1 * r1 - a * a).max(0.0);
    let h = h2.sqrt();
    let xm = c1[0] + a * dx / d;
    let ym = c1[1] + a * dy / d;
    let rx = -dy * h / d;
    let ry = dx * h / d;
    let raw = if h < 1e-9 {
        vec![[xm, ym]]
    } else {
        vec![[xm + rx, ym + ry], [xm - rx, ym - ry]]
    };
    raw.into_iter()
        .filter(|pt| {
            let ok1 = a1.is_none_or(|(s, e)| {
                angle_in_ccw_arc((pt[1] - c1[1]).atan2(pt[0] - c1[0]), s, e)
            });
            let ok2 = a2.is_none_or(|(s, e)| {
                angle_in_ccw_arc((pt[1] - c2[1]).atan2(pt[0] - c2[0]), s, e)
            });
            ok1 && ok2
        })
        .collect()
}

pub fn bulge_to_arc(p0: [f64; 2], p1: [f64; 2], bulge: f64) -> Option<([f64; 2], f64, f64, f64)> {
    if bulge.abs() < 1e-9 {
        return None;
    }
    let dx = p1[0] - p0[0];
    let dy = p1[1] - p0[1];
    let chord = dx.hypot(dy);
    if chord < 1e-9 {
        return None;
    }
    let theta = 4.0 * bulge.atan();
    let sin_half = (theta * 0.5).sin();
    if sin_half.abs() < 1e-9 {
        return None;
    }
    let radius = (chord / (2.0 * sin_half)).abs();
    let d_mid = radius * (theta * 0.5).cos();
    let mx = (p0[0] + p1[0]) * 0.5;
    let my = (p0[1] + p1[1]) * 0.5;
    let nx = -dy / chord;
    let ny = dx / chord;
    let sign = if bulge > 0.0 { 1.0 } else { -1.0 };
    let sign2 = if theta.abs() > std::f64::consts::PI {
        -sign
    } else {
        sign
    };
    let cx = mx + sign2 * nx * d_mid.abs();
    let cy = my + sign2 * ny * d_mid.abs();
    let a0 = (p0[1] - cy).atan2(p0[0] - cx);
    let a1 = (p1[1] - cy).atan2(p1[0] - cx);
    let (sa, ea) = if bulge > 0.0 { (a0, a1) } else { (a1, a0) };
    Some(([cx, cy], radius, sa, ea))
}

fn to_cc_pline(verts: &[Vertex2], closed: bool) -> CcPline<f64> {
    let mut pl = CcPline::new();
    for v in verts {
        pl.add_vertex(PlineVertex::new(v.x, v.y, v.bulge));
    }
    pl.set_is_closed(closed);
    pl
}

fn from_cc_pline(pl: &CcPline<f64>) -> PolylineResult {
    let vertices: Vec<Vertex2> = pl
        .vertex_data
        .iter()
        .map(|v| Vertex2 {
            x: v.x,
            y: v.y,
            bulge: v.bulge,
        })
        .collect();
    PolylineResult {
        vertices,
        closed: pl.is_closed(),
        area: pl.area(),
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolylineResult {
    pub vertices: Vec<Vertex2>,
    pub closed: bool,
    pub area: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BoolOp2D {
    Union,
    Difference,
    Intersection,
    Xor,
}

/// Bulge-preserving polyline parallel offset using `cavalier_contours` (`MIT OR Apache-2.0`).
/// Positive offset shifts right of CCW edges (outward for CW), matching `cavalier_contours`.
pub fn offset_polyline_bulge(
    vertices: &[Vertex2],
    closed: bool,
    distance: f64,
) -> Vec<PolylineResult> {
    let pl = to_cc_pline(vertices, closed);
    pl.parallel_offset(distance)
        .iter()
        .map(from_cc_pline)
        .collect()
}

/// Flattens a bulge-encoded polyline to pure straight-segment 2D ring coordinates.
pub fn flatten_bulge_polyline(vertices: &[Vertex2], closed: bool, arc_segments: usize) -> Vec<[f64; 2]> {
    let n = vertices.len();
    if n == 0 {
        return Vec::new();
    }
    let segs = if closed && n > 1 { n } else { n.saturating_sub(1) };
    let steps = arc_segments.max(8);
    let mut out = Vec::with_capacity(n * 2);
    for i in 0..segs {
        let a = &vertices[i];
        let b = &vertices[(i + 1) % n];
        out.push([a.x, a.y]);
        if a.bulge.abs() > 1e-9
            && let Some((center, radius, _sa, _ea)) = bulge_to_arc([a.x, a.y], [b.x, b.y], a.bulge)
        {
            let a0 = (a.y - center[1]).atan2(a.x - center[0]);
            let theta = 4.0 * a.bulge.atan();
            for k in 1..steps {
                let ang = a0 + theta * (k as f64 / steps as f64);
                out.push([center[0] + radius * ang.cos(), center[1] + radius * ang.sin()]);
            }
        }
    }
    if !closed && n > 0 {
        out.push([vertices[n - 1].x, vertices[n - 1].y]);
    }
    out
}

/// Robust 2D polygon boolean returning clean non-self-intersecting contours.
/// Uses `cavalier_contours` when arcs (`bulge != 0`) are present (preserving true arcs!)
/// and `i_overlay` fixed-point solver for general/bowtie straight-segment polygons.
pub fn boolean_polygons_2d(
    subj: &[Vertex2],
    clip: &[Vertex2],
    op: BoolOp2D,
) -> Vec<PolylineResult> {
    let has_bulge = subj.iter().any(|v| v.bulge.abs() > 1e-9)
        || clip.iter().any(|v| v.bulge.abs() > 1e-9);

    if has_bulge {
        let mut p_subj = to_cc_pline(subj, true);
        let mut p_clip = to_cc_pline(clip, true);
        if p_subj.area() < 0.0 {
            p_subj.invert_direction_mut();
        }
        if p_clip.area() < 0.0 {
            p_clip.invert_direction_mut();
        }
        let cc_op = match op {
            BoolOp2D::Union => CcBoolOp::Or,
            BoolOp2D::Difference => CcBoolOp::Not,
            BoolOp2D::Intersection => CcBoolOp::And,
            BoolOp2D::Xor => CcBoolOp::Xor,
        };
        let res = p_subj.boolean(&p_clip, cc_op);
        let mut out = Vec::new();
        for p in res.pos_plines {
            out.push(from_cc_pline(&p.pline));
        }
        for p in res.neg_plines {
            out.push(from_cc_pline(&p.pline));
        }
        return out;
    }

    // Pure straight-segment path: `i_overlay` fixed-point integer solver eliminates bowties.
    let s_ring: Vec<[f64; 2]> = subj.iter().map(|v| [v.x, v.y]).collect();
    let c_ring: Vec<[f64; 2]> = clip.iter().map(|v| [v.x, v.y]).collect();
    let rule = match op {
        BoolOp2D::Union => OverlayRule::Union,
        BoolOp2D::Difference => OverlayRule::Difference,
        BoolOp2D::Intersection => OverlayRule::Intersect,
        BoolOp2D::Xor => OverlayRule::Xor,
    };
    let mut overlay = FloatOverlay::with_subj_and_clip(&vec![s_ring], &vec![c_ring]);
    let shapes = overlay.overlay(rule, FillRule::NonZero);
    let mut results = Vec::new();
    for shape in shapes {
        for contour in shape {
            if contour.len() < 3 {
                continue;
            }
            let area = signed_area_2d(&contour);
            results.push(PolylineResult {
                vertices: contour
                    .into_iter()
                    .map(|p| Vertex2 {
                        x: p[0],
                        y: p[1],
                        bulge: 0.0,
                    })
                    .collect(),
                closed: true,
                area,
            });
        }
    }
    results
}

/// Repairs a self-intersecting (e.g., bowtie) 2D ring into simple non-overlapping loops.
pub fn resolve_self_intersections(ring: &[[f64; 2]]) -> Vec<PolylineResult> {
    let owned = vec![ring.to_vec()];
    let mut overlay = FloatOverlay::with_subj(&owned);
    let shapes = overlay.overlay(OverlayRule::Subject, FillRule::EvenOdd);
    let mut results = Vec::new();
    for shape in shapes {
        for contour in shape {
            if contour.len() < 3 {
                continue;
            }
            let area = signed_area_2d(&contour);
            if area.abs() > 1e-9 {
                results.push(PolylineResult {
                    vertices: contour
                        .into_iter()
                        .map(|p| Vertex2 {
                            x: p[0],
                            y: p[1],
                            bulge: 0.0,
                        })
                        .collect(),
                    closed: true,
                    area,
                });
            }
        }
    }
    results
}

pub fn signed_area_2d(pts: &[[f64; 2]]) -> f64 {
    if pts.len() < 3 {
        return 0.0;
    }
    let mut sum = 0.0;
    for i in 0..pts.len() {
        let a = pts[i];
        let b = pts[(i + 1) % pts.len()];
        sum += a[0] * b[1] - b[0] * a[1];
    }
    0.5 * sum
}
