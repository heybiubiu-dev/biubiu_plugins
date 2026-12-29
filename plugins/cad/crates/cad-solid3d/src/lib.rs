// SPDX-License-Identifier: MIT
//! `cad-solid3d`: Parametric 3D solid modeling, NURBS Loft/Sweep (`curvo`), watertight
//! 3D CSG booleans (`Union`/`Subtract`/`Intersect`), section slicing, exact mass
//! properties, and real `.stl`, `.3mf` (`mitcad-3mf`), and `.obj` exporters.

mod perforated;
pub mod builders;
pub mod csg;
pub mod exporters;
pub mod mesh;
pub mod nurbs;

use serde::{Deserialize, Serialize};

pub use builders::{
    SolidFeature, evaluate_feature, extrude_2d, make_box, make_cone, make_cylinder, make_sphere,
    mirror_mesh, nurbs_loft, nurbs_sweep, revolve_2d, section_cut_2d,
};
pub use csg::{CsgOp, csg_boolean};
pub use exporters::{
    export_3mf_bytes, export_obj_string, export_stl_ascii, export_stl_binary,
    export_stl_binary_parts, pack_mesh_binary,
};
pub use mesh::{SolidMesh, SolidMetrics, compute_metrics, weld_triangles};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SolidBuildRequest {
    pub feature: SolidFeature,
    #[serde(default)]
    pub section_plane: Option<SectionPlaneSpec>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SectionPlaneSpec {
    pub point: [f64; 3],
    pub normal: [f64; 3],
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SolidBuildResult {
    pub mesh: SolidMesh,
    pub metrics: SolidMetrics,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub section_loops_2d: Vec<Vec<[f64; 2]>>,
}

pub fn checked_metrics(mesh: &SolidMesh) -> Result<SolidMetrics, String> {
    if mesh.indices.iter().flatten().any(|&i| i as usize >= mesh.positions.len()) {
        return Err("mesh index out of range".into());
    }
    let metrics = compute_metrics(mesh);
    if mesh.positions.is_empty() || mesh.indices.is_empty() || !metrics.is_watertight
        || !metrics.area_mm2.is_finite() || !metrics.volume_mm3.is_finite() || metrics.volume_mm3 <= 0.0
    {
        return Err(format!(
            "expected a non-empty watertight solid with positive volume (verts={}, tris={}, vol={:.3}, area={:.3}, open_edges={}, non_manifold_edges={})",
            mesh.positions.len(),
            mesh.indices.len(),
            metrics.volume_mm3,
            metrics.area_mm2,
            metrics.open_edge_count,
            metrics.non_manifold_edge_count
        ));
    }
    Ok(metrics)
}

pub fn build_solid(req: &SolidBuildRequest) -> Result<SolidBuildResult, String> {
    let mesh = evaluate_feature(&req.feature)?;
    let metrics = checked_metrics(&mesh)?;
    let section_loops_2d = req
        .section_plane
        .as_ref()
        .map(|sp| section_cut_2d(&mesh, sp.point, sp.normal))
        .unwrap_or_default();
    Ok(SolidBuildResult {
        mesh,
        metrics,
        section_loops_2d,
    })
}
