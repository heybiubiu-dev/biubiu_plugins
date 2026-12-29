// SPDX-License-Identifier: MIT
//! `cad-solver`: Nonlinear 2D sketch constraint solver built on vendored MIT
//! `mitcad-solver` (sparse LDL^T + automatic differentiation).
//!
//! Supports: coincident, horizontal, vertical, parallel, perpendicular, tangent,
//! concentric, equal, distance, radius, diameter, angle, symmetric, fixed.
//! Reports convergence residual (< 1e-6 mm), DOF status (`fully_constrained`,
//! `under_constrained`, `over_constrained`), and conflicting/redundant constraint IDs.

use std::collections::HashMap;

use mitcad_solver::{
    Constraint as MitConstraint, ConstraintId, EntityId, PointId, SolveOptions, SolveStatus, System,
};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SketchPointInput {
    pub id: String,
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum SketchEntityInput {
    Line {
        id: String,
        p1: String,
        p2: String,
    },
    Circle {
        id: String,
        center: String,
        radius: f64,
    },
    Arc {
        id: String,
        center: String,
        p1: String,
        p2: String,
        #[serde(default)]
        radius: Option<f64>,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "kind")]
pub enum SketchConstraintInput {
    Coincident {
        id: String,
        p1: String,
        p2: String,
    },
    Horizontal {
        id: String,
        #[serde(alias = "line")]
        entity: String,
    },
    Vertical {
        id: String,
        #[serde(alias = "line")]
        entity: String,
    },
    Parallel {
        id: String,
        #[serde(alias = "a", alias = "lineA")]
        e1: String,
        #[serde(alias = "b", alias = "lineB")]
        e2: String,
    },
    Perpendicular {
        id: String,
        #[serde(alias = "a", alias = "lineA")]
        e1: String,
        #[serde(alias = "b", alias = "lineB")]
        e2: String,
    },
    Tangent {
        id: String,
        #[serde(alias = "line", alias = "a")]
        e1: String,
        #[serde(alias = "circle", alias = "b")]
        e2: String,
    },
    Concentric {
        id: String,
        #[serde(alias = "circleA", alias = "a")]
        e1: String,
        #[serde(alias = "circleB", alias = "b")]
        e2: String,
    },
    Equal {
        id: String,
        #[serde(alias = "a", alias = "lineA")]
        e1: String,
        #[serde(alias = "b", alias = "lineB")]
        e2: String,
    },
    Distance {
        id: String,
        #[serde(default, alias = "a")]
        p1: Option<String>,
        #[serde(default, alias = "b")]
        p2: Option<String>,
        #[serde(default, alias = "line")]
        entity: Option<String>,
        value: f64,
    },
    Radius {
        id: String,
        #[serde(alias = "circle")]
        entity: String,
        value: f64,
    },
    Diameter {
        id: String,
        #[serde(alias = "circle")]
        entity: String,
        value: f64,
    },
    Angle {
        id: String,
        #[serde(alias = "a", alias = "lineA")]
        e1: String,
        #[serde(alias = "b", alias = "lineB")]
        e2: String,
        /// Angle in degrees (converted internally to radians).
        value_deg: f64,
    },
    Symmetric {
        id: String,
        #[serde(alias = "pointA")]
        p1: String,
        #[serde(alias = "pointB")]
        p2: String,
        axis: String,
    },
    Fixed {
        id: String,
        #[serde(default)]
        point: Option<String>,
        #[serde(default)]
        entity: Option<String>,
        #[serde(default)]
        x: Option<f64>,
        #[serde(default)]
        y: Option<f64>,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SketchLineFixtureInput {
    pub id: String,
    #[serde(alias = "p1")]
    pub start: String,
    #[serde(alias = "p2")]
    pub end: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SketchCircleFixtureInput {
    pub id: String,
    pub center: String,
    pub radius: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SketchArcFixtureInput {
    pub id: String,
    pub center: String,
    #[serde(alias = "start")]
    pub p1: String,
    #[serde(alias = "end")]
    pub p2: String,
    #[serde(default)]
    pub radius: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SketchSolveRequest {
    pub points: Vec<SketchPointInput>,
    #[serde(default)]
    pub entities: Vec<SketchEntityInput>,
    #[serde(default)]
    pub lines: Vec<SketchLineFixtureInput>,
    #[serde(default)]
    pub circles: Vec<SketchCircleFixtureInput>,
    #[serde(default)]
    pub arcs: Vec<SketchArcFixtureInput>,
    #[serde(default)]
    pub constraints: Vec<SketchConstraintInput>,
    #[serde(default)]
    pub tolerance_mm: Option<f64>,
    #[serde(default)]
    pub max_iterations: Option<usize>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SolvedCircleOut {
    pub id: String,
    pub center: String,
    pub radius: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DofStatus {
    FullyConstrained,
    UnderConstrained,
    OverConstrained,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SketchSolveResult {
    pub converged: bool,
    pub max_residual: f64,
    pub iterations: usize,
    pub dof: i64,
    pub status: DofStatus,
    pub conflicting_constraint_ids: Vec<String>,
    pub redundant_constraint_ids: Vec<String>,
    pub points: HashMap<String, [f64; 2]>,
    pub circles: Vec<SolvedCircleOut>,
    pub solver_status: String,
}

pub fn solve_sketch(req: &SketchSolveRequest) -> Result<SketchSolveResult, String> {
    let mut sys = System::new();
    let mut pt_map: HashMap<String, PointId> = HashMap::new();
    let mut ent_map: HashMap<String, EntityId> = HashMap::new();
    let mut c_map: HashMap<ConstraintId, String> = HashMap::new();
    let mut circle_meta: Vec<(String, String, EntityId)> = Vec::new();

    let mut fixed_overrides: HashMap<&str, (Option<f64>, Option<f64>)> = HashMap::new();
    for c in &req.constraints {
        if let SketchConstraintInput::Fixed {
            point: Some(pt),
            x,
            y,
            ..
        } = c
            && (x.is_some() || y.is_some())
        {
            if let Some(xv) = x && !xv.is_finite() {
                return Err(format!("non-finite fixed x coordinate for point '{pt}'"));
            }
            if let Some(yv) = y && !yv.is_finite() {
                return Err(format!("non-finite fixed y coordinate for point '{pt}'"));
            }
            let previous = fixed_overrides.entry(pt.as_str()).or_default();
            if previous.0.zip(*x).is_some_and(|(a, b)| a != b)
                || previous.1.zip(*y).is_some_and(|(a, b)| a != b)
            {
                return Err(format!("conflicting fixed coordinates for point '{pt}'"));
            }
            *previous = (x.or(previous.0), y.or(previous.1));
        }
    }

    for p in &req.points {
        let (fx, fy) = fixed_overrides.get(p.id.as_str()).copied().unwrap_or((None, None));
        let px = fx.unwrap_or(p.x);
        let py = fy.unwrap_or(p.y);
        if !px.is_finite() || !py.is_finite() {
            return Err(format!("non-finite coordinate for point '{}'", p.id));
        }
        let pid = sys.add_point(px, py);
        if pt_map.insert(p.id.clone(), pid).is_some() {
            return Err(format!("duplicate point '{}'", p.id));
        }
    }

    for e in &req.entities {
        match e {
            SketchEntityInput::Line { id, p1, p2 } => {
                let a = *pt_map.get(p1).ok_or_else(|| format!("unknown point '{p1}'"))?;
                let b = *pt_map.get(p2).ok_or_else(|| format!("unknown point '{p2}'"))?;
                let eid = sys.add_line(a, b).map_err(|err| format!("{err:?}"))?;
                ent_map.insert(id.clone(), eid);
            }
            SketchEntityInput::Circle { id, center, radius } => {
                let c = *pt_map
                    .get(center)
                    .ok_or_else(|| format!("unknown center point '{center}'"))?;
                let eid = sys
                    .add_circle(c, radius.max(1e-4))
                    .map_err(|err| format!("{err:?}"))?;
                ent_map.insert(id.clone(), eid);
                circle_meta.push((id.clone(), center.clone(), eid));
            }
            SketchEntityInput::Arc { id, center, p1, p2, .. } => {
                let c = *pt_map
                    .get(center)
                    .ok_or_else(|| format!("unknown center point '{center}'"))?;
                let a = *pt_map.get(p1).ok_or_else(|| format!("unknown point '{p1}'"))?;
                let b = *pt_map.get(p2).ok_or_else(|| format!("unknown point '{p2}'"))?;
                let eid = sys.add_arc(c, a, b).map_err(|err| format!("{err:?}"))?;
                ent_map.insert(id.clone(), eid);
                circle_meta.push((id.clone(), center.clone(), eid));
            }
        }
    }

    for l in &req.lines {
        if ent_map.contains_key(&l.id) {
            continue;
        }
        let a = *pt_map.get(&l.start).ok_or_else(|| format!("unknown point '{}'", l.start))?;
        let b = *pt_map.get(&l.end).ok_or_else(|| format!("unknown point '{}'", l.end))?;
        let eid = sys.add_line(a, b).map_err(|err| format!("{err:?}"))?;
        ent_map.insert(l.id.clone(), eid);
    }

    for ci in &req.circles {
        if ent_map.contains_key(&ci.id) {
            continue;
        }
        let c = *pt_map.get(&ci.center).ok_or_else(|| format!("unknown center point '{}'", ci.center))?;
        let eid = sys
            .add_circle(c, ci.radius.max(1e-4))
            .map_err(|err| format!("{err:?}"))?;
        ent_map.insert(ci.id.clone(), eid);
        circle_meta.push((ci.id.clone(), ci.center.clone(), eid));
    }

    for ar in &req.arcs {
        if ent_map.contains_key(&ar.id) {
            continue;
        }
        let c = *pt_map.get(&ar.center).ok_or_else(|| format!("unknown center point '{}'", ar.center))?;
        let a = *pt_map.get(&ar.p1).ok_or_else(|| format!("unknown point '{}'", ar.p1))?;
        let b = *pt_map.get(&ar.p2).ok_or_else(|| format!("unknown point '{}'", ar.p2))?;
        let eid = sys.add_arc(c, a, b).map_err(|err| format!("{err:?}"))?;
        ent_map.insert(ar.id.clone(), eid);
        circle_meta.push((ar.id.clone(), ar.center.clone(), eid));
    }

    let get_pt = |name: &str| -> Result<PointId, String> {
        pt_map
            .get(name)
            .copied()
            .ok_or_else(|| format!("unknown point '{name}'"))
    };
    let get_ent = |name: &str| -> Result<EntityId, String> {
        ent_map
            .get(name)
            .copied()
            .ok_or_else(|| format!("unknown entity '{name}'"))
    };

    for c in &req.constraints {
        let (ext_id, mit_c) = match c {
            SketchConstraintInput::Coincident { id, p1, p2 } => {
                (id, MitConstraint::Coincident(get_pt(p1)?, get_pt(p2)?))
            }
            SketchConstraintInput::Horizontal { id, entity } => {
                (id, MitConstraint::Horizontal(get_ent(entity)?))
            }
            SketchConstraintInput::Vertical { id, entity } => {
                (id, MitConstraint::Vertical(get_ent(entity)?))
            }
            SketchConstraintInput::Parallel { id, e1, e2 } => {
                (id, MitConstraint::Parallel(get_ent(e1)?, get_ent(e2)?))
            }
            SketchConstraintInput::Perpendicular { id, e1, e2 } => {
                (id, MitConstraint::Perpendicular(get_ent(e1)?, get_ent(e2)?))
            }
            SketchConstraintInput::Tangent { id, e1, e2 } => {
                (id, MitConstraint::Tangent(get_ent(e1)?, get_ent(e2)?))
            }
            SketchConstraintInput::Concentric { id, e1, e2 } => {
                (id, MitConstraint::Concentric(get_ent(e1)?, get_ent(e2)?))
            }
            SketchConstraintInput::Equal { id, e1, e2 } => {
                (id, MitConstraint::Equal(get_ent(e1)?, get_ent(e2)?))
            }
            SketchConstraintInput::Distance {
                id,
                p1,
                p2,
                entity,
                value,
            } => {
                let mc = if let (Some(a), Some(b)) = (p1.as_deref(), p2.as_deref()) {
                    MitConstraint::Distance {
                        a: get_pt(a)?,
                        b: get_pt(b)?,
                        value: *value,
                    }
                } else if let Some(en) = entity.as_deref() {
                    MitConstraint::Length {
                        line: get_ent(en)?,
                        value: *value,
                    }
                } else {
                    return Err(format!("distance constraint '{id}' needs (p1, p2) or entity"));
                };
                (id, mc)
            }
            SketchConstraintInput::Radius { id, entity, value } => (
                id,
                MitConstraint::Radius {
                    entity: get_ent(entity)?,
                    value: *value,
                },
            ),
            SketchConstraintInput::Diameter { id, entity, value } => (
                id,
                MitConstraint::Diameter {
                    entity: get_ent(entity)?,
                    value: *value,
                },
            ),
            SketchConstraintInput::Angle {
                id,
                e1,
                e2,
                value_deg,
            } => (
                id,
                MitConstraint::Angle {
                    a: get_ent(e1)?,
                    b: get_ent(e2)?,
                    value: value_deg.to_radians(),
                    supplement: None,
                },
            ),
            SketchConstraintInput::Symmetric { id, p1, p2, axis } => (
                id,
                MitConstraint::SymmetricPoints {
                    a: get_pt(p1)?,
                    b: get_pt(p2)?,
                    axis: get_ent(axis)?,
                },
            ),
            SketchConstraintInput::Fixed { id, point, entity, .. } => {
                let mc = if let Some(pt) = point.as_deref() {
                    MitConstraint::FixPoint(get_pt(pt)?)
                } else if let Some(en) = entity.as_deref() {
                    MitConstraint::FixEntity(get_ent(en)?)
                } else {
                    return Err(format!("fixed constraint '{id}' needs point or entity"));
                };
                (id, mc)
            }
        };
        let cid = sys
            .add_constraint(mit_c)
            .map_err(|err| format!("constraint '{ext_id}': {err:?}"))?;
        c_map.insert(cid, ext_id.clone());
    }

    let mut opts = SolveOptions::default();
    if let Some(tol) = req.tolerance_mm {
        opts.tolerance = tol.min(1e-6).max(1e-12);
    } else {
        opts.tolerance = 1e-9;
    }
    if let Some(max_it) = req.max_iterations {
        opts.max_iterations = max_it.max(10);
    }

    let sr = sys.solve(&opts);
    let analysis = sys.analyze();

    let converged = sr.status == SolveStatus::Converged && sr.residual < 1e-6;
    let max_residual = sr.residual;
    let iterations = sr.iterations;
    let solver_status_str = format!("{:?}", sr.status).to_ascii_lowercase();

    let mut conflicting_constraint_ids: Vec<String> = sr
        .conflicting()
        .into_iter()
        .chain(analysis.conflicting_constraints())
        .filter_map(|cid| c_map.get(&cid).cloned())
        .collect();
    conflicting_constraint_ids.sort();
    conflicting_constraint_ids.dedup();

    let mut redundant_constraint_ids: Vec<String> = analysis
        .redundant_constraints()
        .into_iter()
        .filter_map(|cid| c_map.get(&cid).cloned())
        .collect();
    redundant_constraint_ids.sort();
    redundant_constraint_ids.dedup();

    let dof = analysis.dof as i64;
    let status = if !conflicting_constraint_ids.is_empty()
        || !redundant_constraint_ids.is_empty()
        || dof < 0
    {
        DofStatus::OverConstrained
    } else if dof == 0 {
        DofStatus::FullyConstrained
    } else {
        DofStatus::UnderConstrained
    };

    let mut points = HashMap::new();
    for (name, pid) in &pt_map {
        if let Some(xy) = sys.point(*pid) {
            points.insert(name.clone(), xy);
        }
    }

    let mut circles = Vec::new();
    for (id, center, eid) in circle_meta {
        if let Some(r) = sys.radius(eid) {
            circles.push(SolvedCircleOut { id, center, radius: r });
        }
    }

    Ok(SketchSolveResult {
        converged,
        max_residual,
        iterations,
        dof,
        status,
        conflicting_constraint_ids,
        redundant_constraint_ids,
        points,
        circles,
        solver_status: solver_status_str,
    })
}
