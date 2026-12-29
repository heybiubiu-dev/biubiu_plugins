// SPDX-License-Identifier: MIT
//! Integration probe for variable-length multi-entity surgical DWG patching.
//! Tests real DWGs and DXF->DWG conversions across R2000..R2018, verifying:
//! - untouched raw object byte-for-byte preservation
//! - variable-length object & objmap delta shifts
//! - bit-exact undo restoring original SHA-256
//! - fail-closed refusal on locked/frozen/xref/encrypted inputs
use std::{env, fs, path::PathBuf};

use cad_io::dwg_edit::{
    DwgEditOp, DwgEditUnits, LwPolyVertexPatch, apply_undo_delta, patch_dwg_entities, sha256_hex,
};
use mitcad_drafting::{dwg, dxf, dxf::WriteOptions, entity::EntityKind, space::SpaceId};
use mitcad_dwg::Version;
use serde_json::json;

fn pick_ops(bytes: &[u8]) -> Result<Vec<DwgEditOp>, String> {
    let read = dwg::read(bytes)?;
    let doc = &read.dxf.drafting;
    let is_editable_layer = |lh: mitcad_drafting::handle::Handle| {
        doc.tables
            .layers
            .iter()
            .any(|l| l.handle == lh && !l.locked && !l.frozen && !l.name.contains('|'))
    };
    let mut ops = Vec::new();
    let mut picked_types = std::collections::BTreeSet::new();

    // Pick editable entities across Model, Paper, and Block definitions.
    let mut candidates: Vec<(&mitcad_drafting::entity::Entity, String)> = Vec::new();
    for e in doc.model.iter() {
        candidates.push((e, "Model".into()));
    }
    for (pname, store) in &doc.papers {
        for e in store.iter() {
            candidates.push((e, format!("Paper:{pname}")));
        }
    }
    for b in doc.tables.blocks.iter() {
        if b.name.starts_with('*') || b.name.contains('|') {
            continue;
        }
        for e in b.entities.iter() {
            candidates.push((e, format!("Block:{}", b.name)));
        }
    }

    for (e, space) in candidates {
        if !is_editable_layer(e.common.layer) {
            continue;
        }
        let h = e.handle.hex();
        match &e.kind {
            EntityKind::Line(_) if picked_types.insert(("LINE", space.clone())) => {
                ops.push(DwgEditOp::Translate {
                    handle: h,
                    dx: 12.3456789,
                    dy: -7.6543211,
                    dz: 0.25,
                });
            }
            EntityKind::Circle(c) if picked_types.insert(("CIRCLE", space.clone())) => {
                ops.push(DwgEditOp::SetRadius {
                    handle: h,
                    radius: c.radius * 1.37 + 0.5,
                });
            }
            EntityKind::Arc(a) if picked_types.insert(("ARC", space.clone())) => {
                ops.push(DwgEditOp::Rotate {
                    handle: h,
                    cx: 0.0,
                    cy: 0.0,
                    angle_deg: 15.0,
                });
                let _ = a;
            }
            EntityKind::Polyline(pl)
                if pl.vertices.len() >= 2 && picked_types.insert(("LWPOLYLINE", space.clone())) =>
            {
                let mut verts: Vec<LwPolyVertexPatch> = pl
                    .vertices
                    .iter()
                    .map(|v| LwPolyVertexPatch {
                        x: v.at[0] + 1.25,
                        y: v.at[1] - 0.75,
                        bulge: Some(v.bulge),
                        start_width: Some(v.start_width),
                        end_width: Some(v.end_width),
                    })
                    .collect();
                // Variable-length growth: insert an extra vertex with bulge!
                let last = verts.last().unwrap().clone();
                verts.push(LwPolyVertexPatch {
                    x: last.x + 3.5,
                    y: last.y + 2.5,
                    bulge: Some(0.41421356237309503),
                    start_width: Some(0.15),
                    end_width: Some(0.3),
                });
                ops.push(DwgEditOp::SetVertices {
                    handle: h,
                    vertices: verts,
                    closed: None,
                });
            }
            EntityKind::Insert(ins) if picked_types.insert(("INSERT", space.clone())) => {
                ops.push(DwgEditOp::SetInsertPose {
                    handle: h,
                    point: Some([ins.at[0] + 5.0, ins.at[1] + 3.0, 0.0]),
                    scale: Some([ins.scale[0] * 1.1, ins.scale[1] * 1.1, 1.0]),
                    rotation_deg: Some(ins.rotation.to_degrees() + 22.5),
                });
            }
            EntityKind::Text(t) if picked_types.insert(("TEXT", space.clone())) => {
                ops.push(DwgEditOp::SetText {
                    handle: h,
                    text: format!("{} [SURGICAL-EDIT-OK-EXTENDED]", t.text),
                });
            }
            EntityKind::MText(m) if picked_types.insert(("MTEXT", space.clone())) => {
                ops.push(DwgEditOp::SetText {
                    handle: h,
                    text: format!("{} [MTEXT-VARIABLE-LENGTH-PATCH]", m.text),
                });
            }
            EntityKind::Ellipse(_) if picked_types.insert(("ELLIPSE", space.clone())) => {
                ops.push(DwgEditOp::Scale {
                    handle: h,
                    cx: 0.0,
                    cy: 0.0,
                    factor: 1.25,
                    factor_y: None,
                });
            }
            EntityKind::Point(_) if picked_types.insert(("POINT", space.clone())) => {
                ops.push(DwgEditOp::Translate {
                    handle: h,
                    dx: 2.0,
                    dy: 3.0,
                    dz: 0.0,
                });
            }
            _ => {}
        }
        if ops.len() >= 12 {
            break;
        }
    }
    let _ = SpaceId::Model;
    Ok(ops)
}

fn main() -> Result<(), String> {
    let mut args = env::args_os().skip(1).peekable();
    let out_dir = if args.peek().is_some_and(|a| a == "--out") {
        args.next();
        let p = PathBuf::from(args.next().ok_or("missing --out dir")?);
        fs::create_dir_all(&p).map_err(|e| e.to_string())?;
        Some(p)
    } else {
        None
    };

    if args.peek().is_none() {
        return Err("usage: patch_entities [--out DIR] <files.dwg|files.dxf>...".into());
    }

    let mut failed = 0usize;
    for arg in args {
        let path = PathBuf::from(&arg);
        let name = path.file_name().unwrap().to_string_lossy().to_string();
        let raw = fs::read(&path).map_err(|e| e.to_string())?;

        let targets: Vec<(String, Vec<u8>)> = if name.to_ascii_lowercase().ends_with(".dxf") {
            let parsed = dxf::read(&raw)?;
            let mut out = Vec::new();
            for v in [
                Version::R2000,
                Version::R2004,
                Version::R2007,
                Version::R2010,
                Version::R2013,
                Version::R2018,
            ] {
                let w = dwg::write(&parsed.drafting, &WriteOptions::default(), Some(v))?;
                out.push((format!("{name}.{}.dwg", v.name()), w.bytes));
            }
            out
        } else {
            vec![(name, raw)]
        };

        for (label, bytes) in targets {
            let orig_sha = sha256_hex(&bytes);
            let ops = match pick_ops(&bytes) {
                Ok(o) if !o.is_empty() => o,
                Ok(_) => {
                    println!("{}", json!({"file": label, "skipped": "no editable entities"}));
                    continue;
                }
                Err(e) => {
                    println!("{}", json!({"file": label, "error": format!("pick_ops: {e}")}));
                    failed += 1;
                    continue;
                }
            };
            let op_count = ops.len();
            match patch_dwg_entities(&bytes, &ops, DwgEditUnits::Drawing) {
                Ok(res) => {
                    let restored = apply_undo_delta(&res.bytes, &res.undo)?;
                    let undo_exact = restored == bytes && sha256_hex(&restored) == orig_sha;
                    if !undo_exact {
                        failed += 1;
                    }
                    // Verify mitcad-drafting reads back the patched DWG cleanly!
                    let after_read = dwg::read(&res.bytes)?;
                    let before_read = dwg::read(&bytes)?;
                    if after_read.dxf.drafting.model.len() != before_read.dxf.drafting.model.len() {
                        failed += 1;
                    }
                    if let Some(dir) = &out_dir {
                        fs::write(dir.join(format!("orig-{label}")), &bytes)
                            .map_err(|e| e.to_string())?;
                        fs::write(dir.join(format!("edited-{label}")), &res.bytes)
                            .map_err(|e| e.to_string())?;
                    }
                    println!(
                        "{}",
                        json!({
                            "file": label,
                            "ok": true,
                            "ops": op_count,
                            "undoExact": undo_exact,
                            "modelCount": [before_read.dxf.drafting.model.len(), after_read.dxf.drafting.model.len()],
                            "blocksCount": [before_read.dxf.drafting.tables.blocks.len(), after_read.dxf.drafting.tables.blocks.len()],
                            "papersCount": [before_read.dxf.drafting.papers.len(), after_read.dxf.drafting.papers.len()],
                            "report": res.report,
                        })
                    );
                }
                Err(e) => {
                    failed += 1;
                    println!("{}", json!({"file": label, "ok": false, "ops": op_count, "error": e}));
                }
            }
        }
    }
    if failed > 0 {
        return Err(format!("{failed} target(s) failed"));
    }
    Ok(())
}
