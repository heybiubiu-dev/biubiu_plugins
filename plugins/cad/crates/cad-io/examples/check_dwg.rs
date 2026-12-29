// SPDX-License-Identifier: MIT
//! Compare native DWG writes in memory; deliberately never publish a candidate
//! with unverified proxies, layer state, paper geometry or object dictionaries.
use mitcad_drafting::{
    dwg, dxf::WriteOptions, entity::EntityKind, modify, space::SpaceId, transform::Similarity,
};
use serde_json::{Value, json};
use std::{env, fs, path::Path};

fn probe(path: &Path) -> Result<Value, String> {
    let source = dwg::read(&fs::read(path).map_err(|e| e.to_string())?)?;
    let original = &source.dxf.drafting;
    let mut rows = Vec::new();
    for move_line in [false, true] {
        let mut doc = original.clone();
        let mut target = None;
        if move_line {
            let Some(mm) = doc.header.units.mm_per_unit() else {
                rows.push(json!({"blocked":"no declared units"}));
                continue;
            };
            let Some(handle) = doc
                .model
                .iter()
                .find(|e| {
                    matches!(&e.kind, EntityKind::Line(_))
                        && doc
                            .tables
                            .layers
                            .iter()
                            .any(|l| l.handle == e.common.layer && !l.locked && !l.frozen)
                })
                .map(|e| e.handle)
            else {
                rows.push(json!({"blocked":"no editable model line"}));
                continue;
            };
            modify::transform(
                &mut doc,
                &SpaceId::Model,
                &[handle],
                &Similarity::translation([10. / mm, 0.]),
                false,
            )?;
            target = Some(handle);
        }
        let written = dwg::write(&doc, &WriteOptions::default(), Some(source.version))?;
        let read = dwg::read(&written.bytes)?;
        let after = &read.dxf.drafting;
        let line = target.map(|h| {
            let expected = doc.model.iter().find(|e| e.handle == h);
            let found = after.model.iter().find(|e| e.handle == h);
            expected.is_some() && expected == found
        });
        let missing: Vec<_> = doc
            .model
            .iter()
            .filter(|e| !after.model.iter().any(|f| f.handle == e.handle))
            .map(|e| format!("{}:{}", e.handle.hex(), e.kind.dxf_name()))
            .collect();
        let extra: Vec<_> = after
            .model
            .iter()
            .filter(|e| !doc.model.iter().any(|f| f.handle == e.handle))
            .map(|e| format!("{}:{}", e.handle.hex(), e.kind.dxf_name()))
            .collect();
        rows.push(json!({"missing":missing,"extra":extra,"readNotRead":read.dxf.not_read,"failed":read.failed,"move":move_line,"handle":target.map(|h|h.hex()),"targetEqual":line,
            "bytes":written.bytes.len(),"omitted":written.left_out,"warnings":written.warnings.len(),
            "sameUnits":doc.header.units==after.header.units,"sameModel":doc.model==after.model,
            "sameBlocks":doc.tables.blocks==after.tables.blocks,"samePaper":doc.papers==after.papers,
            "sameObjects":doc.objects==after.objects,"sameLayers":doc.tables.layers==after.tables.layers,
            "modelCount":[doc.model.len(),after.model.len()],"sameNativeState":doc==*after}));
    }
    Ok(
        json!({"file":path.file_name().and_then(|v|v.to_str()),"version":source.version.id(),
        "sourceFailed":source.failed,"sourceFlattened":source.flattened,"sourceProxies":source.proxies,
        "sourceNotRead":source.dxf.not_read,"rows":rows}),
    )
}
fn main() -> Result<(), String> {
    let mut count = 0;
    for name in env::args_os().skip(1) {
        let p = Path::new(&name);
        println!("{}", probe(p)?);
        count += 1;
    }
    if count == 0 {
        return Err("pass DWG paths".into());
    }
    Ok(())
}
