// SPDX-License-Identifier: MIT
//! `cad-hlr-drafting`: Real 3D-to-2D Hidden-Line Removal (HLR) projection
//! (Front / Top / Right / Iso / Section), ISO/GB/ASME associative dimensions & GD&T
//! frames, R-Tree label anti-overlap, and millimeter `viewBox` self-contained SVG
//! emission with layer / CTB / Spot `colorMappings`.

use std::collections::{BTreeMap, HashMap};
use std::fmt::Write as _;

use cad_solid3d::mesh::{SolidMesh, cross3, dot3, norm3, sub3};
use cad_solid3d::builders::section_cut_2d;
use rstar::{AABB, RTree, RTreeObject};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectionView {
    Front,
    Top,
    Right,
    Iso,
    Section,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathSegment2D {
    pub start: [f64; 2],
    pub end: [f64; 2],
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectedViewResult {
    pub view: ProjectionView,
    pub visible: Vec<PathSegment2D>,
    pub hidden: Vec<PathSegment2D>,
    pub centerlines: Vec<PathSegment2D>,
    pub section_hatch: Vec<PathSegment2D>,
    pub bbox_min: [f64; 2],
    pub bbox_max: [f64; 2],
}

#[derive(Clone, Debug)]
struct ProjTri {
    a: [f64; 3], // (sx, sy, depth) — larger depth is closer to camera
    b: [f64; 3],
    c: [f64; 3],
    vidx: [u32; 3],
    min: [f64; 2],
    max: [f64; 2],
}

impl RTreeObject for ProjTri {
    type Envelope = AABB<[f64; 2]>;
    fn envelope(&self) -> Self::Envelope {
        AABB::from_corners(self.min, self.max)
    }
}

#[derive(Clone, Debug)]
struct LabelRect {
    min: [f64; 2],
    max: [f64; 2],
}

impl RTreeObject for LabelRect {
    type Envelope = AABB<[f64; 2]>;
    fn envelope(&self) -> Self::Envelope {
        AABB::from_corners(self.min, self.max)
    }
}

fn camera_basis(view: ProjectionView, section_normal: Option<[f64; 3]>) -> ([f64; 3], [f64; 3], [f64; 3]) {
    // Returns (right, up, towards_camera). Depth = dot(p, towards_camera).
    match view {
        ProjectionView::Front => ([1.0, 0.0, 0.0], [0.0, 0.0, 1.0], [0.0, -1.0, 0.0]),
        ProjectionView::Top => ([1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]),
        ProjectionView::Right => ([0.0, 1.0, 0.0], [0.0, 0.0, 1.0], [1.0, 0.0, 0.0]),
        ProjectionView::Iso => {
            let fwd = norm3([1.0, -1.0, 0.816_496_58]);
            let right = norm3(cross3([0.0, 0.0, 1.0], fwd));
            let up = norm3(cross3(fwd, right));
            // Standard front-right-top isometric view
            (norm3([-right[0], -right[1], -right[2]]), up, fwd)
        }
        ProjectionView::Section => {
            let cam = norm3(section_normal.unwrap_or([0.0, -1.0, 0.0]));
            let ref_up = if cam[2].abs() < 0.9 { [0.0, 0.0, 1.0] } else { [0.0, 1.0, 0.0] };
            let right = norm3(cross3(ref_up, cam));
            let up = norm3(cross3(cam, right));
            (right, up, cam)
        }
    }
}

fn point_in_tri_depth(sx: f64, sy: f64, tri: &ProjTri) -> Option<f64> {
    let (ax, ay, az) = (tri.a[0], tri.a[1], tri.a[2]);
    let (bx, by, bz) = (tri.b[0], tri.b[1], tri.b[2]);
    let (cx, cy, cz) = (tri.c[0], tri.c[1], tri.c[2]);
    let denom = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if denom.abs() < 1e-10 {
        return None;
    }
    let w1 = ((by - cy) * (sx - cx) + (cx - bx) * (sy - cy)) / denom;
    let w2 = ((cy - ay) * (sx - cx) + (ax - cx) * (sy - cy)) / denom;
    let w3 = 1.0 - w1 - w2;
    if w1 >= -1e-6 && w2 >= -1e-6 && w3 >= -1e-6 {
        Some(w1 * az + w2 * bz + w3 * cz)
    } else {
        None
    }
}

fn is_point_occluded(
    tree: &RTree<ProjTri>,
    sx: f64,
    sy: f64,
    depth: f64,
    edge_v0: u32,
    edge_v1: u32,
    eps: f64,
) -> bool {
    let env = AABB::from_corners([sx - 1e-5, sy - 1e-5], [sx + 1e-5, sy + 1e-5]);
    for tri in tree.locate_in_envelope_intersecting(env) {
        let shares_edge = tri.vidx.contains(&edge_v0) && tri.vidx.contains(&edge_v1);
        if shares_edge {
            continue;
        }
        if let Some(tri_z) = point_in_tri_depth(sx, sy, tri)
            && tri_z > depth + eps
        {
            return true;
        }
    }
    false
}

/// Projects a 3D `SolidMesh` into 2D paths with real R-Tree depth occlusion HLR.
pub fn project_hlr_view(
    mesh: &SolidMesh,
    view: ProjectionView,
    section_point: Option<[f64; 3]>,
    section_normal: Option<[f64; 3]>,
) -> ProjectedViewResult {
    let (right, up, cam) = camera_basis(view, section_normal);
    let proj = |p: [f64; 3]| -> [f64; 3] { [dot3(p, right), dot3(p, up), dot3(p, cam)] };

    let proj_verts: Vec<[f64; 3]> = mesh.positions.iter().copied().map(proj).collect();

    let mut face_normals: Vec<[f64; 3]> = Vec::with_capacity(mesh.indices.len());
    let mut rtree_tris: Vec<ProjTri> = Vec::with_capacity(mesh.indices.len());
    let mut edge_faces: HashMap<(u32, u32), Vec<usize>> = HashMap::new();

    for (fi, &tri) in mesh.indices.iter().enumerate() {
        let a3 = mesh.positions[tri[0] as usize];
        let b3 = mesh.positions[tri[1] as usize];
        let c3 = mesh.positions[tri[2] as usize];
        let n = norm3(cross3(sub3(b3, a3), sub3(c3, a3)));
        face_normals.push(n);

        let pa = proj_verts[tri[0] as usize];
        let pb = proj_verts[tri[1] as usize];
        let pc = proj_verts[tri[2] as usize];
        let min_x = pa[0].min(pb[0]).min(pc[0]);
        let max_x = pa[0].max(pb[0]).max(pc[0]);
        let min_y = pa[1].min(pb[1]).min(pc[1]);
        let max_y = pa[1].max(pb[1]).max(pc[1]);
        let area2 = ((pb[0] - pa[0]) * (pc[1] - pa[1]) - (pb[1] - pa[1]) * (pc[0] - pa[0])).abs();
        if area2 > 1e-8 {
            rtree_tris.push(ProjTri {
                a: pa,
                b: pb,
                c: pc,
                vidx: tri,
                min: [min_x, min_y],
                max: [max_x, max_y],
            });
        }
        for (u, v) in [(tri[0], tri[1]), (tri[1], tri[2]), (tri[2], tri[0])] {
            let key = if u < v { (u, v) } else { (v, u) };
            edge_faces.entry(key).or_default().push(fi);
        }
    }

    let tri_tree = RTree::bulk_load(rtree_tris);

    let mut bmin = [f64::INFINITY; 2];
    let mut bmax = [f64::NEG_INFINITY; 2];
    for pv in &proj_verts {
        bmin[0] = bmin[0].min(pv[0]);
        bmin[1] = bmin[1].min(pv[1]);
        bmax[0] = bmax[0].max(pv[0]);
        bmax[1] = bmax[1].max(pv[1]);
    }
    if !bmin[0].is_finite() {
        bmin = [0.0, 0.0];
        bmax = [100.0, 100.0];
    }
    let diag = (bmax[0] - bmin[0]).hypot(bmax[1] - bmin[1]).max(1.0);
    let depth_eps = diag * 1e-4;

    let mut visible = Vec::new();
    let mut hidden = Vec::new();
    let crease_cos = 22.0_f64.to_radians().cos();

    for (&(u, v), faces) in &edge_faces {
        let is_feature = match faces.as_slice() {
            [_single] => true,
            [f1, f2] => {
                let n1 = face_normals[*f1];
                let n2 = face_normals[*f2];
                let sharp = dot3(n1, n2) < crease_cos;
                let sil = dot3(n1, cam) * dot3(n2, cam) <= 0.0;
                sharp || sil
            }
            _ => true,
        };
        if !is_feature {
            continue;
        }
        let p0 = proj_verts[u as usize];
        let p1 = proj_verts[v as usize];
        let seg_len = (p1[0] - p0[0]).hypot(p1[1] - p0[1]);
        if seg_len < 1e-4 {
            continue;
        }

        // Adaptive subdivision along edge to split exact visible / hidden transitions.
        let samples = ((seg_len / (diag / 40.0)).ceil() as usize).clamp(4, 32);
        let mut run_start_t = 0.0_f64;
        let eval_occ = |t: f64| -> bool {
            let sx = p0[0] + (p1[0] - p0[0]) * t;
            let sy = p0[1] + (p1[1] - p0[1]) * t;
            let dz = p0[2] + (p1[2] - p0[2]) * t;
            is_point_occluded(&tri_tree, sx, sy, dz, u, v, depth_eps)
        };
        let mut prev_occ = eval_occ(0.5 / samples as f64);

        for s in 1..samples {
            let t_mid = (s as f64 + 0.5) / samples as f64;
            let cur_occ = eval_occ(t_mid);
            if cur_occ != prev_occ {
                // Binary search transition boundary.
                let mut lo = (s as f64 - 0.5) / samples as f64;
                let mut hi = t_mid;
                for _ in 0..6 {
                    let mid = 0.5 * (lo + hi);
                    if eval_occ(mid) == prev_occ {
                        lo = mid;
                    } else {
                        hi = mid;
                    }
                }
                let t_split = 0.5 * (lo + hi);
                let seg = PathSegment2D {
                    start: [
                        p0[0] + (p1[0] - p0[0]) * run_start_t,
                        p0[1] + (p1[1] - p0[1]) * run_start_t,
                    ],
                    end: [
                        p0[0] + (p1[0] - p0[0]) * t_split,
                        p0[1] + (p1[1] - p0[1]) * t_split,
                    ],
                };
                if prev_occ {
                    hidden.push(seg);
                } else {
                    visible.push(seg);
                }
                run_start_t = t_split;
                prev_occ = cur_occ;
            }
        }
        let seg = PathSegment2D {
            start: [
                p0[0] + (p1[0] - p0[0]) * run_start_t,
                p0[1] + (p1[1] - p0[1]) * run_start_t,
            ],
            end: [p1[0], p1[1]],
        };
        if prev_occ {
            hidden.push(seg);
        } else {
            visible.push(seg);
        }
    }

    // Centerlines across projected bbox symmetry axes.
    let cx = 0.5 * (bmin[0] + bmax[0]);
    let cy = 0.5 * (bmin[1] + bmax[1]);
    let ext = diag * 0.04;
    let centerlines = vec![
        PathSegment2D {
            start: [bmin[0] - ext, cy],
            end: [bmax[0] + ext, cy],
        },
        PathSegment2D {
            start: [cx, bmin[1] - ext],
            end: [cx, bmax[1] + ext],
        },
    ];

    // Section hatch lines (45° ISO/GB metal hatch clipped across section loops).
    let mut section_hatch = Vec::new();
    if matches!(view, ProjectionView::Section) {
        let sp = section_point.unwrap_or([0.0, 0.0, 0.0]);
        let sn = section_normal.unwrap_or([0.0, -1.0, 0.0]);
        let loops = section_cut_2d(mesh, sp, sn);
        for lp in &loops {
            for i in 0..lp.len() {
                let a = lp[i];
                let b = lp[(i + 1) % lp.len()];
                visible.push(PathSegment2D { start: a, end: b });
            }
        }
        if !loops.is_empty() {
            section_hatch = generate_45_hatch(&loops, (diag / 28.0).max(2.0));
        }
    }

    ProjectedViewResult {
        view,
        visible,
        hidden,
        centerlines,
        section_hatch,
        bbox_min: bmin,
        bbox_max: bmax,
    }
}

fn generate_45_hatch(loops: &[Vec<[f64; 2]>], spacing: f64) -> Vec<PathSegment2D> {
    let mut min_d = f64::INFINITY;
    let mut max_d = f64::NEG_INFINITY;
    for lp in loops {
        for p in lp {
            let d = p[1] - p[0];
            min_d = min_d.min(d);
            max_d = max_d.max(d);
        }
    }
    let mut out = Vec::new();
    let mut c = min_d + spacing * 0.5;
    while c < max_d {
        // Line y = x + c -> intersect with every segment.
        let mut xs = Vec::new();
        for lp in loops {
            let n = lp.len();
            for i in 0..n {
                let a = lp[i];
                let b = lp[(i + 1) % n];
                let fa = a[1] - a[0] - c;
                let fb = b[1] - b[0] - c;
                if (fa >= 0.0 && fb < 0.0) || (fa < 0.0 && fb >= 0.0) {
                    let t = fa / (fa - fb);
                    xs.push(a[0] + t * (b[0] - a[0]));
                }
            }
        }
        xs.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        for pair in xs.chunks_exact(2) {
            out.push(PathSegment2D {
                start: [pair[0], pair[0] + c],
                end: [pair[1], pair[1] + c],
            });
        }
        c += spacing;
    }
    out
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DimensionSpec {
    pub id: String,
    #[serde(default = "default_dim_standard")]
    pub standard: String, // "ISO" | "GB" | "ASME"
    pub p1: [f64; 2],
    pub p2: [f64; 2],
    #[serde(default)]
    pub offset: f64,
    #[serde(default)]
    pub text_override: Option<String>,
}

fn default_dim_standard() -> String {
    "ISO".to_string()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GdtFrameSpec {
    pub id: String,
    pub symbol: String, // e.g., "⊥", "∥", "◎", "□", "⌖"
    pub tolerance: String,
    #[serde(default)]
    pub datums: Vec<String>,
    pub anchor: [f64; 2],
    pub leader_end: [f64; 2],
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerColorMapping {
    pub stroke_hex: String,
    #[serde(default = "default_stroke_mm")]
    pub stroke_width_mm: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spot_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cmyk: Option<[f64; 4]>,
}

fn default_stroke_mm() -> f64 {
    0.25
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SheetSvgRequest {
    pub title: String,
    #[serde(default = "default_standard")]
    pub standard: String,
    pub width_mm: f64,
    pub height_mm: f64,
    #[serde(default)]
    pub views: Vec<ProjectedViewResult>,
    #[serde(default)]
    pub dimensions: Vec<DimensionSpec>,
    #[serde(default)]
    pub gdt_frames: Vec<GdtFrameSpec>,
    #[serde(default)]
    pub color_mappings: BTreeMap<String, LayerColorMapping>,
    #[serde(default)]
    pub title_block_fields: BTreeMap<String, String>,
}

fn default_standard() -> String {
    "GB/T".to_string()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SheetSvgResult {
    pub svg: String,
    pub width_mm: f64,
    pub height_mm: f64,
    pub color_mappings: BTreeMap<String, LayerColorMapping>,
    pub labels_staggered: usize,
}

fn xml_esc(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn default_ctb_mappings() -> BTreeMap<String, LayerColorMapping> {
    let mut m = BTreeMap::new();
    m.insert(
        "VISIBLE".to_string(),
        LayerColorMapping {
            stroke_hex: "#111317".to_string(),
            stroke_width_mm: 0.35,
            spot_name: Some("CAD_VISIBLE".to_string()),
            cmyk: Some([0.0, 0.0, 0.0, 1.0]),
        },
    );
    m.insert(
        "HIDDEN".to_string(),
        LayerColorMapping {
            stroke_hex: "#4B5563".to_string(),
            stroke_width_mm: 0.18,
            spot_name: Some("CAD_HIDDEN".to_string()),
            cmyk: Some([0.0, 0.0, 0.0, 0.65]),
        },
    );
    m.insert(
        "CENTER".to_string(),
        LayerColorMapping {
            stroke_hex: "#DC2626".to_string(),
            stroke_width_mm: 0.13,
            spot_name: Some("CAD_CENTER".to_string()),
            cmyk: Some([0.0, 0.9, 0.9, 0.0]),
        },
    );
    m.insert(
        "HATCH".to_string(),
        LayerColorMapping {
            stroke_hex: "#6B7280".to_string(),
            stroke_width_mm: 0.13,
            spot_name: Some("CAD_HATCH".to_string()),
            cmyk: Some([0.0, 0.0, 0.0, 0.45]),
        },
    );
    m.insert(
        "DIMS".to_string(),
        LayerColorMapping {
            stroke_hex: "#0F766E".to_string(),
            stroke_width_mm: 0.18,
            spot_name: Some("CAD_DIMS".to_string()),
            cmyk: Some([0.85, 0.0, 0.35, 0.3]),
        },
    );
    m.insert(
        "GDT".to_string(),
        LayerColorMapping {
            stroke_hex: "#1D4ED8".to_string(),
            stroke_width_mm: 0.25,
            spot_name: Some("CAD_GDT".to_string()),
            cmyk: Some([0.9, 0.55, 0.0, 0.0]),
        },
    );
    m
}

/// Emits a self-contained millimeter-`viewBox` SVG with ISO/GB/ASME dimensions, GD&T
/// feature control frames, R-Tree label anti-overlap staggering, and CTB/Spot mappings.
pub fn emit_sheet_svg(req: &SheetSvgRequest) -> SheetSvgResult {
    let w = req.width_mm.max(50.0);
    let h = req.height_mm.max(40.0);
    let mut ctb = default_ctb_mappings();
    for (k, v) in &req.color_mappings {
        ctb.insert(k.to_ascii_uppercase(), v.clone());
    }

    let get_style = |layer: &str| -> (String, f64, String) {
        let entry = ctb
            .get(&layer.to_ascii_uppercase())
            .cloned()
            .unwrap_or(LayerColorMapping {
                stroke_hex: "#111317".to_string(),
                stroke_width_mm: 0.25,
                spot_name: None,
                cmyk: None,
            });
        let spot = entry
            .spot_name
            .map(|s| format!(" data-spot-color=\"{}\"", xml_esc(&s)))
            .unwrap_or_default();
        (entry.stroke_hex, entry.stroke_width_mm, spot)
    };

    let mut svg = String::with_capacity(8192);
    let _ = writeln!(
        svg,
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{w:.2}mm\" height=\"{h:.2}mm\" viewBox=\"0 0 {w:.2} {h:.2}\" data-standard=\"{}\">",
        xml_esc(&req.standard)
    );
    let _ = writeln!(
        svg,
        "  <rect x=\"0\" y=\"0\" width=\"{w:.2}\" height=\"{h:.2}\" fill=\"#FFFFFF\"/>"
    );
    // Drawing border (ISO/GB 10 mm margin)
    let _ = writeln!(
        svg,
        "  <g id=\"layer-border\" data-layer=\"BORDER\" fill=\"none\" stroke=\"#111317\" stroke-width=\"0.5\">"
    );
    let _ = writeln!(
        svg,
        "    <rect x=\"10\" y=\"10\" width=\"{:.2}\" height=\"{:.2}\"/>",
        w - 20.0,
        h - 20.0
    );
    let _ = writeln!(svg, "  </g>");

    // Place views cleanly in a 2x2 grid if multiple views are supplied.
    let mut placed_tree: RTree<LabelRect> = RTree::new();
    let mut labels_staggered = 0usize;

    let (vis_col, vis_sw, vis_spot) = get_style("VISIBLE");
    let (hid_col, hid_sw, hid_spot) = get_style("HIDDEN");
    let (ctr_col, ctr_sw, ctr_spot) = get_style("CENTER");
    let (hat_col, hat_sw, hat_spot) = get_style("HATCH");

    let n_views = req.views.len().max(1);
    let cols = if n_views == 1 { 1 } else { 2 };
    let rows = (n_views + cols - 1) / cols;
    let avail_w = (w - 30.0).max(20.0);
    let avail_h = (h - 48.0).max(20.0);
    let cell_w = avail_w / cols as f64;
    let cell_h = avail_h / rows as f64;

    for (idx, view) in req.views.iter().enumerate() {
        let col = idx % cols;
        let row = idx / cols;
        let vw = (view.bbox_max[0] - view.bbox_min[0]).max(1.0);
        let vh = (view.bbox_max[1] - view.bbox_min[1]).max(1.0);
        let scale = ((cell_w * 0.78) / vw).min((cell_h * 0.72) / vh);
        let cx = 15.0 + cell_w * (col as f64 + 0.5);
        let cy = 15.0 + cell_h * (row as f64 + 0.5);
        let mx = 0.5 * (view.bbox_min[0] + view.bbox_max[0]);
        let my = 0.5 * (view.bbox_min[1] + view.bbox_max[1]);
        let tx = |p: [f64; 2]| -> [f64; 2] { [cx + (p[0] - mx) * scale, cy - (p[1] - my) * scale] };

        let vname = format!("{:?}", view.view).to_ascii_uppercase();
        let _ = writeln!(svg, "  <g id=\"view-{idx}-{vname}\" data-view=\"{vname}\">");

        if !view.section_hatch.is_empty() {
            let _ = writeln!(
                svg,
                "    <g data-layer=\"HATCH\" fill=\"none\" stroke=\"{hat_col}\" stroke-width=\"{hat_sw:.2}\"{hat_spot}>"
            );
            for s in &view.section_hatch {
                let a = tx(s.start);
                let b = tx(s.end);
                let _ = writeln!(
                    svg,
                    "      <line x1=\"{:.3}\" y1=\"{:.3}\" x2=\"{:.3}\" y2=\"{:.3}\"/>",
                    a[0], a[1], b[0], b[1]
                );
            }
            let _ = writeln!(svg, "    </g>");
        }
        if !view.hidden.is_empty() {
            let _ = writeln!(
                svg,
                "    <g data-layer=\"HIDDEN\" fill=\"none\" stroke=\"{hid_col}\" stroke-width=\"{hid_sw:.2}\" stroke-dasharray=\"2.4 1.4\"{hid_spot}>"
            );
            for s in &view.hidden {
                let a = tx(s.start);
                let b = tx(s.end);
                let _ = writeln!(
                    svg,
                    "      <line x1=\"{:.3}\" y1=\"{:.3}\" x2=\"{:.3}\" y2=\"{:.3}\"/>",
                    a[0], a[1], b[0], b[1]
                );
            }
            let _ = writeln!(svg, "    </g>");
        }
        let _ = writeln!(
            svg,
            "    <g data-layer=\"VISIBLE\" fill=\"none\" stroke=\"{vis_col}\" stroke-width=\"{vis_sw:.2}\" stroke-linecap=\"round\"{vis_spot}>"
        );
        for s in &view.visible {
            let a = tx(s.start);
            let b = tx(s.end);
            let _ = writeln!(
                svg,
                "      <line x1=\"{:.3}\" y1=\"{:.3}\" x2=\"{:.3}\" y2=\"{:.3}\"/>",
                a[0], a[1], b[0], b[1]
            );
        }
        let _ = writeln!(svg, "    </g>");

        if !view.centerlines.is_empty() {
            let _ = writeln!(
                svg,
                "    <g data-layer=\"CENTER\" fill=\"none\" stroke=\"{ctr_col}\" stroke-width=\"{ctr_sw:.2}\" stroke-dasharray=\"5 1.2 0.8 1.2\"{ctr_spot}>"
            );
            for s in &view.centerlines {
                let a = tx(s.start);
                let b = tx(s.end);
                let _ = writeln!(
                    svg,
                    "      <line x1=\"{:.3}\" y1=\"{:.3}\" x2=\"{:.3}\" y2=\"{:.3}\"/>",
                    a[0], a[1], b[0], b[1]
                );
            }
            let _ = writeln!(svg, "    </g>");
        }

        // View title label registered in R-Tree.
        let ly = cy + vh * 0.5 * scale + 6.0;
        placed_tree.insert(LabelRect {
            min: [cx - 16.0, ly - 3.5],
            max: [cx + 16.0, ly + 1.5],
        });
        let _ = writeln!(
            svg,
            "    <text x=\"{cx:.2}\" y=\"{ly:.2}\" font-family=\"sans-serif\" font-size=\"3.5\" text-anchor=\"middle\" fill=\"#111317\">{vname}</text>"
        );
        let _ = writeln!(svg, "  </g>");
    }

    // Associative dimensions with R-Tree label anti-overlap staggering.
    let (dim_col, dim_sw, dim_spot) = get_style("DIMS");
    if !req.dimensions.is_empty() {
        let _ = writeln!(
            svg,
            "  <g id=\"layer-dims\" data-layer=\"DIMS\" fill=\"none\" stroke=\"{dim_col}\" stroke-width=\"{dim_sw:.2}\"{dim_spot}>"
        );
        for d in &req.dimensions {
            let dx = d.p2[0] - d.p1[0];
            let dy = d.p2[1] - d.p1[1];
            let dist = dx.hypot(dy);
            let (nx, ny) = if dist > 1e-6 {
                (-dy / dist, dx / dist)
            } else {
                (0.0, -1.0)
            };
            let off = if d.offset.abs() > 1e-3 { d.offset } else { 8.0 };
            let mut lx = 0.5 * (d.p1[0] + d.p2[0]) + nx * off;
            let mut ly = 0.5 * (d.p1[1] + d.p2[1]) + ny * off;
            let text = d
                .text_override
                .clone()
                .unwrap_or_else(|| format!("{dist:.2}"));
            let tw = (text.chars().count() as f64 * 2.1).max(8.0);
            let th = 4.2;

            let mut step = 0usize;
            while step < 12 {
                let env = AABB::from_corners([lx - tw * 0.5, ly - th], [lx + tw * 0.5, ly + 0.8]);
                if placed_tree.locate_in_envelope_intersecting(env).next().is_none() {
                    break;
                }
                lx += nx * 5.0;
                ly += ny * 5.0;
                step += 1;
            }
            if step > 0 {
                labels_staggered += 1;
            }
            placed_tree.insert(LabelRect {
                min: [lx - tw * 0.5, ly - th],
                max: [lx + tw * 0.5, ly + 0.8],
            });
            let d1 = [d.p1[0] + nx * off, d.p1[1] + ny * off];
            let d2 = [d.p2[0] + nx * off, d.p2[1] + ny * off];
            let _ = writeln!(
                svg,
                "    <line x1=\"{:.2}\" y1=\"{:.2}\" x2=\"{:.2}\" y2=\"{:.2}\"/>",
                d.p1[0], d.p1[1], d1[0], d1[1]
            );
            let _ = writeln!(
                svg,
                "    <line x1=\"{:.2}\" y1=\"{:.2}\" x2=\"{:.2}\" y2=\"{:.2}\"/>",
                d.p2[0], d.p2[1], d2[0], d2[1]
            );
            let _ = writeln!(
                svg,
                "    <line x1=\"{:.2}\" y1=\"{:.2}\" x2=\"{:.2}\" y2=\"{:.2}\"/>",
                d1[0], d1[1], d2[0], d2[1]
            );
            let _ = writeln!(
                svg,
                "    <text x=\"{lx:.2}\" y=\"{:.2}\" font-family=\"monospace\" font-size=\"3.0\" text-anchor=\"middle\" fill=\"{dim_col}\" stroke=\"none\">{}</text>",
                ly - 0.8,
                xml_esc(&text)
            );
        }
        let _ = writeln!(svg, "  </g>");
    }

    // GD&T feature control frames with R-Tree anti-overlap.
    let (gdt_col, gdt_sw, gdt_spot) = get_style("GDT");
    if !req.gdt_frames.is_empty() {
        let _ = writeln!(
            svg,
            "  <g id=\"layer-gdt\" data-layer=\"GDT\" fill=\"none\" stroke=\"{gdt_col}\" stroke-width=\"{gdt_sw:.2}\"{gdt_spot}>"
        );
        for g in &req.gdt_frames {
            let cells = 2 + g.datums.len();
            let fw = cells as f64 * 8.0 + 4.0;
            let fh = 6.0;
            let fx = g.leader_end[0];
            let mut fy = g.leader_end[1] - fh * 0.5;
            let mut step = 0usize;
            while step < 12 {
                let env = AABB::from_corners([fx, fy], [fx + fw, fy + fh]);
                if placed_tree.locate_in_envelope_intersecting(env).next().is_none() {
                    break;
                }
                fy -= fh + 2.0;
                step += 1;
            }
            if step > 0 {
                labels_staggered += 1;
            }
            placed_tree.insert(LabelRect {
                min: [fx, fy],
                max: [fx + fw, fy + fh],
            });
            let _ = writeln!(
                svg,
                "    <line x1=\"{:.2}\" y1=\"{:.2}\" x2=\"{fx:.2}\" y2=\"{:.2}\"/>",
                g.anchor[0],
                g.anchor[1],
                fy + fh * 0.5
            );
            let _ = writeln!(
                svg,
                "    <rect x=\"{fx:.2}\" y=\"{fy:.2}\" width=\"{fw:.2}\" height=\"{fh:.2}\" fill=\"#FFFFFF\"/>"
            );
            let _ = writeln!(
                svg,
                "    <text x=\"{:.2}\" y=\"{:.2}\" font-family=\"sans-serif\" font-size=\"3.4\" text-anchor=\"middle\" fill=\"{gdt_col}\" stroke=\"none\">{}</text>",
                fx + 4.0,
                fy + 4.3,
                xml_esc(&g.symbol)
            );
            let _ = writeln!(
                svg,
                "    <line x1=\"{:.2}\" y1=\"{fy:.2}\" x2=\"{:.2}\" y2=\"{:.2}\"/>",
                fx + 8.0,
                fx + 8.0,
                fy + fh
            );
            let _ = writeln!(
                svg,
                "    <text x=\"{:.2}\" y=\"{:.2}\" font-family=\"monospace\" font-size=\"3.0\" text-anchor=\"middle\" fill=\"{gdt_col}\" stroke=\"none\">{}</text>",
                fx + 14.0,
                fy + 4.2,
                xml_esc(&g.tolerance)
            );
            let mut cx_pos = fx + 20.0;
            for dm in &g.datums {
                let _ = writeln!(
                    svg,
                    "    <line x1=\"{cx_pos:.2}\" y1=\"{fy:.2}\" x2=\"{cx_pos:.2}\" y2=\"{:.2}\"/>",
                    fy + fh
                );
                let _ = writeln!(
                    svg,
                    "    <text x=\"{:.2}\" y=\"{:.2}\" font-family=\"monospace\" font-size=\"3.0\" text-anchor=\"middle\" fill=\"{gdt_col}\" stroke=\"none\">{}</text>",
                    cx_pos + 4.0,
                    fy + 4.2,
                    xml_esc(dm)
                );
                cx_pos += 8.0;
            }
        }
        let _ = writeln!(svg, "  </g>");
    }

    // ISO/GB Title block at bottom-right.
    let tb_w = 110.0_f64.min(w - 24.0);
    let tb_h = 22.0;
    let tb_x = w - 10.0 - tb_w;
    let tb_y = h - 10.0 - tb_h;
    let scale_label = req
        .title_block_fields
        .get("scale")
        .map(String::as_str)
        .unwrap_or("1:1");
    let mat_label = req
        .title_block_fields
        .get("material")
        .map(String::as_str)
        .unwrap_or("6061-T6");
    let _ = writeln!(
        svg,
        "  <g id=\"layer-title\" data-layer=\"TITLE_BLOCK\" fill=\"none\" stroke=\"#111317\" stroke-width=\"0.35\">"
    );
    let _ = writeln!(
        svg,
        "    <rect x=\"{tb_x:.2}\" y=\"{tb_y:.2}\" width=\"{tb_w:.2}\" height=\"{tb_h:.2}\" fill=\"#FFFFFF\"/>"
    );
    let _ = writeln!(
        svg,
        "    <line x1=\"{tb_x:.2}\" y1=\"{:.2}\" x2=\"{:.2}\" y2=\"{:.2}\"/>",
        tb_y + 11.0,
        tb_x + tb_w,
        tb_y + 11.0
    );
    let _ = writeln!(
        svg,
        "    <text x=\"{:.2}\" y=\"{:.2}\" font-family=\"sans-serif\" font-size=\"4.0\" fill=\"#111317\" stroke=\"none\">{}</text>",
        tb_x + 4.0,
        tb_y + 7.2,
        xml_esc(&req.title)
    );
    let _ = writeln!(
        svg,
        "    <text x=\"{:.2}\" y=\"{:.2}\" font-family=\"monospace\" font-size=\"2.8\" fill=\"#374151\" stroke=\"none\">STD: {}  SCALE: {}  MAT: {}  UNIT: mm</text>",
        tb_x + 4.0,
        tb_y + 17.5,
        xml_esc(&req.standard),
        xml_esc(scale_label),
        xml_esc(mat_label)
    );
    let _ = writeln!(svg, "  </g>");
    let _ = writeln!(svg, "</svg>");

    SheetSvgResult {
        svg,
        width_mm: w,
        height_mm: h,
        color_mappings: ctb,
        labels_staggered,
    }
}
