// SPDX-License-Identifier: MIT
//! Pure-Rust rational NURBS curve & surface engine (Cox-de Boor basis evaluation,
//! uniform clamped knot vectors, skinned Loft surface, and Rotation-Minimizing
//! Parallel-Transport Frame Sweep surface). Zero external/JS/wasm-bindgen deps.

use crate::mesh::{add3, cross3, dot3, len3, norm3, scale3, sub3};

#[derive(Clone, Debug)]
pub struct NurbsCurve3 {
    pub degree: usize,
    pub control_points: Vec<[f64; 3]>,
    pub weights: Vec<f64>,
    pub knots: Vec<f64>,
}

impl NurbsCurve3 {
    pub fn try_new(
        degree: usize,
        control_points: Vec<[f64; 3]>,
        weights: Option<Vec<f64>>,
        knots: Vec<f64>,
    ) -> Result<Self, String> {
        let n = control_points.len();
        if n < 2 {
            return Err("NURBS curve needs at least 2 control points".to_string());
        }
        if degree >= n {
            return Err(format!(
                "NURBS degree {degree} must be < control point count {n}"
            ));
        }
        if knots.len() != n + degree + 1 {
            return Err(format!(
                "NURBS knot vector length {} != {}",
                knots.len(),
                n + degree + 1
            ));
        }
        let w = weights.unwrap_or_else(|| vec![1.0; n]);
        if w.len() != n {
            return Err("NURBS weights length must match control points".to_string());
        }
        Ok(Self {
            degree,
            control_points,
            weights: w,
            knots,
        })
    }

    pub fn clamped_uniform(points: Vec<[f64; 3]>, max_degree: usize) -> Result<Self, String> {
        let n = points.len();
        if n < 2 {
            return Err("NURBS curve needs at least 2 points".to_string());
        }
        let degree = (n - 1).min(max_degree.max(1));
        let mut knots = Vec::with_capacity(n + degree + 1);
        for _ in 0..=degree {
            knots.push(0.0);
        }
        let inner = n - degree - 1;
        for i in 1..=inner {
            knots.push(i as f64 / (inner + 1) as f64);
        }
        for _ in 0..=degree {
            knots.push(1.0);
        }
        Self::try_new(degree, points, None, knots)
    }

    pub fn domain(&self) -> (f64, f64) {
        (self.knots[self.degree], self.knots[self.control_points.len()])
    }

    fn find_span(&self, u: f64) -> usize {
        let n = self.control_points.len() - 1;
        let p = self.degree;
        if u >= self.knots[n + 1] {
            return n;
        }
        if u <= self.knots[p] {
            return p;
        }
        let mut low = p;
        let mut high = n + 1;
        let mut mid = (low + high) / 2;
        while u < self.knots[mid] || u >= self.knots[mid + 1] {
            if u < self.knots[mid] {
                high = mid;
            } else {
                low = mid;
            }
            mid = (low + high) / 2;
            if high - low <= 1 {
                break;
            }
        }
        mid
    }

    fn basis_funs(&self, span: usize, u: f64) -> Vec<f64> {
        let p = self.degree;
        let mut n_vals = vec![0.0_f64; p + 1];
        let mut left = vec![0.0_f64; p + 1];
        let mut right = vec![0.0_f64; p + 1];
        n_vals[0] = 1.0;
        for j in 1..=p {
            left[j] = u - self.knots[span + 1 - j];
            right[j] = self.knots[span + j] - u;
            let mut saved = 0.0;
            for r in 0..j {
                let denom = right[r + 1] + left[j - r];
                let temp = if denom.abs() > 1e-12 {
                    n_vals[r] / denom
                } else {
                    0.0
                };
                n_vals[r] = saved + right[r + 1] * temp;
                saved = left[j - r] * temp;
            }
            n_vals[j] = saved;
        }
        n_vals
    }

    /// Evaluates rational point C(u) via Cox-de Boor.
    pub fn point_at(&self, u: f64) -> [f64; 3] {
        let (u0, u1) = self.domain();
        let uc = u.clamp(u0, u1);
        let span = self.find_span(uc);
        let basis = self.basis_funs(span, uc);
        let mut num = [0.0_f64; 3];
        let mut den = 0.0_f64;
        for i in 0..=self.degree {
            let idx = span - self.degree + i;
            let w = self.weights[idx] * basis[i];
            let cp = self.control_points[idx];
            num[0] += w * cp[0];
            num[1] += w * cp[1];
            num[2] += w * cp[2];
            den += w;
        }
        if den.abs() > 1e-12 {
            [num[0] / den, num[1] / den, num[2] / den]
        } else {
            self.control_points[span]
        }
    }

    pub fn tangent_at(&self, u: f64) -> [f64; 3] {
        let (u0, u1) = self.domain();
        let h = ((u1 - u0) * 1e-4).max(1e-6);
        let a = self.point_at((u - h).max(u0));
        let b = self.point_at((u + h).min(u1));
        norm3(sub3(b, a))
    }
}

/// Evaluates a skinned NURBS Loft surface across `>= 2` closed cross-section curves
/// (interpolating/blending along V via clamped uniform B-spline of degree `<= 3`).
pub struct NurbsSurface3 {
    pub degree_u: usize,
    pub degree_v: usize,
    pub grid: Vec<Vec<[f64; 3]>>, // [v_row][u_col]
    pub knots_u: Vec<f64>,
    pub knots_v: Vec<f64>,
}

// Reconcile distinct parameter domains before merging the uniform samples
// with every section's knots. Degree-one corners must survive skinning.
fn profile_parameters(profiles: &[NurbsCurve3], samples: usize) -> Result<Vec<f64>, String> {
    let n = samples.max(8) - 1;
    let mut params: Vec<_> = (0..=n).map(|i| i as f64 / n as f64).collect();
    for profile in profiles {
        let (lo, hi) = profile.domain();
        if hi <= lo {
            return Err("invalid profile knot domain".into());
        }
        for &k in &profile.knots {
            if k >= lo && k <= hi {
                params.push((k - lo) / (hi - lo));
            }
        }
    }
    params.sort_by(f64::total_cmp);
    params.dedup_by(|a, b| (*a - *b).abs() <= 1e-9);
    Ok(params)
}

fn is_closed_ring(row: &[[f64; 3]]) -> bool {
    row.len() >= 4 && len3(sub3(row[0], *row.last().unwrap())) <= 1e-6
}

/// Rotate and optionally reverse a closed loft cross-section ring so its seam
/// and winding match the previous section, eliminating 90/180-degree twist bowties.
fn align_closed_ring(prev: &[[f64; 3]], curr: &[[f64; 3]]) -> Vec<[f64; 3]> {
    let m = prev.len() - 1;
    if m < 3 || curr.len() - 1 != m {
        return curr.to_vec();
    }
    let centroid = |pts: &[[f64; 3]]| -> [f64; 3] {
        let mut c = [0.0; 3];
        for p in &pts[..m] {
            c = add3(c, *p);
        }
        scale3(c, 1.0 / m as f64)
    };
    let cp = centroid(prev);
    let cc = centroid(curr);
    let mut best_cost = f64::INFINITY;
    let mut best_shift = 0usize;
    let mut best_rev = false;
    for rev in [false, true] {
        for shift in 0..m {
            let mut cost = 0.0;
            for k in 0..m {
                let ci = if rev {
                    (shift + m - k) % m
                } else {
                    (shift + k) % m
                };
                let d = sub3(sub3(prev[k], cp), sub3(curr[ci], cc));
                cost += dot3(d, d);
            }
            if cost < best_cost {
                best_cost = cost;
                best_shift = shift;
                best_rev = rev;
            }
        }
    }
    let mut out = Vec::with_capacity(curr.len());
    for k in 0..m {
        let ci = if best_rev {
            (best_shift + m - k) % m
        } else {
            (best_shift + k) % m
        };
        out.push(curr[ci]);
    }
    out.push(out[0]);
    out
}

impl NurbsSurface3 {
    pub fn try_loft(profiles: &[NurbsCurve3], sample_u: usize, max_deg_v: usize) -> Result<Self, String> {
        if profiles.len() < 2 {
            return Err("NURBS loft requires at least 2 profiles".to_string());
        }
        let params = profile_parameters(profiles, sample_u)?;
        let nu = params.len();
        let nv = profiles.len();
        if (nu-1).saturating_mul(nv) > crate::builders::MAX_CELLS {
            return Err("loft tessellation budget exceeded".into());
        }
        let mut grid: Vec<Vec<[f64; 3]>> = Vec::with_capacity(nv);
        for prof in profiles {
            let (u0, u1) = prof.domain();
            let row: Vec<[f64; 3]> = params.iter().map(|&u| prof.point_at(u0 + (u1-u0)*u)).collect();
            let aligned = if let Some(prev) = grid.last() {
                if is_closed_ring(prev) && is_closed_ring(&row) {
                    align_closed_ring(prev, &row)
                } else {
                    row
                }
            } else {
                row
            };
            grid.push(aligned);
        }
        let deg_v = (nv - 1).min(max_deg_v.max(1));
        let deg_u = 1;
        let knots_u = clamped_knots(nu, deg_u);
        let knots_v = clamped_knots(nv, deg_v);
        Ok(Self {
            degree_u: deg_u,
            degree_v: deg_v,
            grid,
            knots_u,
            knots_v,
        })
    }

    /// Sweeps a planar/3D cross-section curve along a 3D NURBS rail using
    /// Rotation-Minimizing Frames (RMF / double-reflection parallel transport).
    pub fn try_sweep(
        profile: &NurbsCurve3,
        rail: &NurbsCurve3,
        sample_u: usize,
        sample_v: usize,
    ) -> Result<Self, String> {
        let params = profile_parameters(std::slice::from_ref(profile), sample_u)?;
        let nu = params.len();
        let nv = sample_v.max(8);
        let (pu0, pu1) = profile.domain();
        let (rv0, rv1) = rail.domain();

        let prof_pts: Vec<_> = params.iter().map(|&u| profile.point_at(pu0 + (pu1-pu0)*u)).collect();
        let mut center = [0.0; 3];
        // The closed seam is sampled at both ends; count it only once.
        for p in &prof_pts[..nu - 1] {
            center = add3(center, *p);
        }
        center = scale3(center, 1.0 / (nu - 1) as f64);
        let local_pts: Vec<[f64; 2]> = prof_pts
            .iter()
            .map(|p| [p[0] - center[0], p[1] - center[1]])
            .collect();

        // Compute Rotation-Minimizing Frames along the rail.
        let mut centers = Vec::with_capacity(nv);
        let mut tangents = Vec::with_capacity(nv);
        for j in 0..nv {
            let v = rv0 + (rv1 - rv0) * (j as f64 / (nv - 1) as f64);
            centers.push(rail.point_at(v));
            tangents.push(rail.tangent_at(v));
        }

        let t0 = tangents[0];
        let ref_up = if t0[0].abs() < 0.9 { [1.0, 0.0, 0.0] } else { [0.0, 1.0, 0.0] };
        let mut r = norm3(sub3(ref_up, scale3(t0, dot3(ref_up, t0))));
        let mut s = norm3(cross3(t0, r));

        let mut grid = Vec::with_capacity(nv);
        for j in 0..nv {
            if j > 0 {
                // Wang's double reflection method for twist-free parallel transport.
                let v1 = sub3(centers[j], centers[j - 1]);
                let c1 = dot3(v1, v1);
                if c1 > 1e-12 {
                    let r_l = sub3(r, scale3(v1, 2.0 * dot3(v1, r) / c1));
                    let t_l = sub3(tangents[j - 1], scale3(v1, 2.0 * dot3(v1, tangents[j - 1]) / c1));
                    let v2 = sub3(tangents[j], t_l);
                    let c2 = dot3(v2, v2);
                    if c2 > 1e-12 {
                        r = norm3(sub3(r_l, scale3(v2, 2.0 * dot3(v2, r_l) / c2)));
                    } else {
                        r = norm3(r_l);
                    }
                    s = norm3(cross3(tangents[j], r));
                }
            }
            let c = centers[j];
            let row: Vec<[f64; 3]> = local_pts
                .iter()
                .map(|lp| add3(add3(c, scale3(r, lp[0])), scale3(s, lp[1])))
                .collect();
            grid.push(row);
        }

        let deg_v = (nv - 1).min(3);
        let knots_u = clamped_knots(nu, 1);
        let knots_v = clamped_knots(nv, deg_v);
        Ok(Self {
            degree_u: 1,
            degree_v: deg_v,
            grid,
            knots_u,
            knots_v,
        })
    }

    pub fn sample(&self, u_norm: f64, v_norm: f64) -> [f64; 3] {
        let nv = self.grid.len();
        let nu = self.grid[0].len();
        let uf = u_norm.clamp(0.0, 1.0) * (nu - 1) as f64;
        let ui = (uf.floor() as usize).min(nu - 2);
        let u_alpha = uf - ui as f64;

        // Interpolate each V row linearly along U, then evaluate V as a NURBS curve.
        let col_pts: Vec<[f64; 3]> = (0..nv)
            .map(|v| {
                let a = self.grid[v][ui];
                let b = self.grid[v][ui + 1];
                [
                    a[0] + (b[0] - a[0]) * u_alpha,
                    a[1] + (b[1] - a[1]) * u_alpha,
                    a[2] + (b[2] - a[2]) * u_alpha,
                ]
            })
            .collect();
        let v_curve = NurbsCurve3 {
            degree: self.degree_v,
            control_points: col_pts,
            weights: vec![1.0; nv],
            knots: self.knots_v.clone(),
        };
        let (v0, v1) = v_curve.domain();
        let vc = v0 + (v1 - v0) * v_norm.clamp(0.0, 1.0);
        if !vc.is_finite() || len3(v_curve.point_at(vc)) > 1e12 {
            self.grid[0][ui]
        } else {
            v_curve.point_at(vc)
        }
    }
}

fn clamped_knots(n: usize, degree: usize) -> Vec<f64> {
    let mut knots = Vec::with_capacity(n + degree + 1);
    for _ in 0..=degree {
        knots.push(0.0);
    }
    let inner = n.saturating_sub(degree + 1);
    for i in 1..=inner {
        knots.push(i as f64 / (inner + 1) as f64);
    }
    for _ in 0..=degree {
        knots.push(1.0);
    }
    knots
}
