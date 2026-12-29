// SPDX-License-Identifier: MIT
//! Probe only. Do not overwrite or publish external drawings.
use cad_io::dwg_line::translate_line;
use mitcad_drafting::{dwg, entity::EntityKind, modify, space::SpaceId, transform::Similarity};
use serde_json::json;
use std::{env, fs, path::Path};

fn main() -> Result<(), String> {
    let mut files = env::args_os().skip(1).peekable();
    let destination = if files.peek().is_some_and(|v| v == "--out") {
        files.next();
        let path = std::path::PathBuf::from(files.next().ok_or("missing output directory")?);
        fs::create_dir(&path).map_err(|e| e.to_string())?;
        Some(path)
    } else {
        None
    };
    // Optional explicit target for a single drawing. No silent first-LINE
    // fallback if the requested handle is absent or belongs to a different type.
    let (target, dx, dy) = if files.peek().is_some_and(|v| v == "--move") {
        files.next();
        let mut next = || {
            files
                .next()
                .and_then(|v| v.into_string().ok())
                .ok_or("expected --move HEX_HANDLE DX_MM DY_MM FILE")
        };
        let h = u64::from_str_radix(&next()?, 16).map_err(|e| e.to_string())?;
        let dx = next()?.parse::<f64>().map_err(|e| e.to_string())?;
        let dy = next()?.parse::<f64>().map_err(|e| e.to_string())?;
        if files.len() != 1 {
            return Err("explicit move requires one file".into());
        }
        (Some(h), dx, dy)
    } else {
        (None, 10., 0.)
    };
    if files.peek().is_none() {
        return Err("expected DWG files".into());
    }
    let mut blocked = 0;
    for file in files {
        let file = Path::new(&file);
        let bytes = fs::read(file).map_err(|e| e.to_string())?;
        let drawing = dwg::read(&bytes)?;
        let line = drawing
            .dxf
            .drafting
            .model
            .iter()
            .find(|e| {
                matches!(e.kind, EntityKind::Line(_)) && target.is_none_or(|h| h == e.handle.0)
            })
            .ok_or("no model line")?;
        let handle = line.handle.0;
        assert!(translate_line(&bytes, handle, 0., 0.).is_err());
        assert!(translate_line(&bytes, handle, f64::NAN, 0.).is_err());
        assert!(translate_line(&bytes, u64::MAX, 10., 0.).is_err());
        if drawing.version >= mitcad_dwg::Version::R2004 {
            let mut flagged = bytes.clone();
            flagged[24] = 1;
            assert!(translate_line(&flagged, handle, 10., 0.).is_err());
        }
        let result = match translate_line(&bytes, handle, dx, dy) {
            Ok(candidate) => {
                let count = bytes
                    .iter()
                    .zip(&candidate.bytes)
                    .filter(|(a, b)| a != b)
                    .count();
                assert!(count > 0);
                assert_eq!(candidate.bytes.len(), bytes.len());
                let original = mitcad_dwg::container::read(&bytes).unwrap().1;
                let changed = mitcad_dwg::container::read(&candidate.bytes).unwrap().1;
                assert_eq!(original.header, changed.header);
                assert_eq!(original.classes, changed.classes);
                assert_eq!(original.handles, changed.handles);
                assert_eq!(original.data_storage, changed.data_storage);
                for (i, (a, b)) in original.objects.iter().zip(&changed.objects).enumerate() {
                    if a == b {
                        continue;
                    }
                    assert!(candidate.object.contains(&i));
                    if i >= candidate.object.end - 2 {
                        continue;
                    }
                    for k in 0..8 {
                        if (a ^ b) & (0x80 >> k) != 0 {
                            assert!(candidate.xy_bits.contains(&(8 * i + k)))
                        }
                    }
                }
                let reverse = translate_line(&candidate.bytes, handle, -dx, -dy)?;
                assert_eq!(
                    dwg::read(&reverse.bytes)?.dxf.drafting,
                    drawing.dxf.drafting
                );
                let mut undo = candidate.bytes.clone();
                let copy = destination.as_ref().map(|_| candidate.bytes.clone());
                let stale = translate_line(&bytes, handle, dx, dy)?;
                undo[0] ^= 1;
                assert!(stale.undo(&mut undo).is_err());
                assert_eq!(undo[0], candidate.bytes[0] ^ 1);
                undo[0] ^= 1;
                if drawing.version == mitcad_dwg::Version::R2000 {
                    let mut corrupt = bytes.clone();
                    corrupt[candidate.object.end - 1] ^= 1;
                    assert!(translate_line(&corrupt, handle, 10., 0.).is_err());
                }
                let mut expected = drawing.dxf.drafting.clone();
                let scale = expected.header.units.mm_per_unit().ok_or("missing units")?;
                modify::transform(
                    &mut expected,
                    &SpaceId::Model,
                    &[line.handle],
                    &Similarity::translation([dx / scale, dy / scale]),
                    false,
                )?;
                let matches = dwg::read(&candidate.bytes)?.dxf.drafting == expected;
                assert!(matches);
                let mut report = json!({"changedBytes":count,"record":candidate.object,"xyBits":candidate.xy_bits,
                  "nativeStateMatches":matches,"deltaMm":[dx,dy],"reverseExact":reverse.bytes==bytes});
                candidate.undo(&mut undo)?;
                report["undoExact"] = json!(undo == bytes);
                assert_eq!(undo, bytes);
                if let (Some(dir), Some(data)) = (&destination, copy) {
                    use std::io::Write;
                    let mut output = fs::File::create_new(
                        dir.join(file.file_name().ok_or("missing input name")?),
                    )
                    .map_err(|e| e.to_string())?;
                    output
                        .write_all(&data)
                        .and_then(|_| output.sync_all())
                        .map_err(|e| e.to_string())?;
                }
                report
            }
            Err(e) => {
                blocked += 1;
                json!({"blocked":e})
            }
        };
        println!(
            "{}",
            json!({"input":file.file_name().unwrap().to_string_lossy(),"handle":line.handle.hex(),"size":bytes.len(),"result":result})
        );
    }
    if blocked > 0 {
        return Err(format!("{blocked} edit(s) refused"));
    }
    Ok(())
}
