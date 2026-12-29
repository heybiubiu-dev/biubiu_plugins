// SPDX-License-Identifier: MIT
//! Conservative in-memory DWG edit. R2000 keeps its object stream directly
//! in the file. Do not use a flattened DXF view as the source of a DWG write.
use mitcad_drafting::{dwg, entity::EntityKind, modify, space::SpaceId, transform::Similarity};
use mitcad_dwg::{
    Version,
    bits::{self, BitReader, BitWriter},
    container,
    crc::crc16,
    objects::{self, EntityData, Kind},
    objmap,
};
use std::ops::Range;

pub struct Candidate {
    pub bytes: Vec<u8>,
    pub object: Range<usize>,
    pub xy_bits: Range<usize>,
    undo: Vec<(usize, Vec<u8>)>,
}

impl Candidate {
    /// Run after an edit only if no other change superseded the candidate.
    /// Reversing a geometric translation alone cannot recover original LZ opcodes.
    pub fn undo(self, current: &mut [u8]) -> Result<(), String> {
        if current != self.bytes {
            return Err("stale DWG revision".into());
        }
        for (start, data) in self.undo {
            current[start..start + data.len()].copy_from_slice(&data);
        }
        Ok(())
    }
}

fn undo_runs(before: &[u8], after: &[u8]) -> Vec<(usize, Vec<u8>)> {
    let mut runs = Vec::new();
    let mut i = 0;
    while i < before.len() {
        if before[i] == after[i] {
            i += 1;
            continue;
        }
        let start = i;
        while i < before.len() && before[i] != after[i] {
            i += 1;
        }
        runs.push((start, before[start..i].to_vec()));
    }
    runs
}

// Preserve the original DD representation, including the two compact forms
// whose omitted bytes are inherited from the start coordinate.
fn axis(r: &mut BitReader, w: &mut BitWriter, delta: f64) -> Result<(), String> {
    let a = r.rd().map_err(|e| e.to_string())?;
    let pos = r.position();
    let mode = r.bb().map_err(|e| e.to_string())?;
    r.set_position(pos);
    let b = r.dd(a).map_err(|e| e.to_string())?;
    let (x, y) = (a + delta, b + delta);
    if !x.is_finite() || !y.is_finite() || (delta != 0. && (x == a || y == b)) {
        return Err("coordinate overflow or sub-precision move".into());
    }
    let (s, t) = (x.to_le_bytes(), y.to_le_bytes());
    w.rd(x).bb(mode);
    match mode {
        0 if s == t => (),
        1 if s[4..] == t[4..] => {
            w.bytes(&t[..4]);
        }
        2 if s[6..] == t[6..] => {
            w.bytes(&t[4..6]).bytes(&t[..4]);
        }
        3 => {
            w.rd(y);
        }
        _ => return Err("move would resize the LINE object".into()),
    }
    Ok(())
}

/// Returns a separate candidate only. Does not repair dimensions, associative
/// references, extents, thumbnails or signatures. Not a general-purpose save.
pub fn translate_line(
    file: &[u8],
    handle: u64,
    dx_mm: f64,
    dy_mm: f64,
) -> Result<Candidate, String> {
    if !dx_mm.is_finite() || !dy_mm.is_finite() || (dx_mm == 0. && dy_mm == 0.) {
        return Err("invalid movement".into());
    }
    let v = container::version_of(file).map_err(|e| e.to_string())?;
    if v < Version::R2000 {
        return Err("unsupported container version".into());
    }
    if v >= Version::R2004 && file.get(24..28) != Some(&[0u8; 4]) {
        return Err("unsupported DWG security flags".into());
    }
    let (_, sections) = container::read(file).map_err(|e| e.to_string())?;
    let bytes = sections.objects.as_slice();
    let map = objmap::read(&sections.handles).map_err(|e| e.to_string())?;
    let start =
        usize::try_from(*map.get(&handle).ok_or("unknown handle")?).map_err(|e| e.to_string())?;
    if start >= bytes.len() {
        return Err("object start out of bounds".into());
    }
    let mut data = start;
    let len = bits::modular_short(bytes, &mut data).map_err(|e| e.to_string())? as usize;
    if v >= Version::R2010 {
        bits::modular_char(bytes, &mut data, false).map_err(|e| e.to_string())?;
    }
    let end = data
        .checked_add(len)
        .filter(|&e| e <= bytes.len().saturating_sub(2))
        .ok_or("truncated object")?;
    if map
        .iter()
        .any(|(&h, &o)| h != handle && (start as u64..(end + 2) as u64).contains(&o))
    {
        return Err("overlapping object map".into());
    }
    if crc16(0xc0c1, &bytes[start..end]).to_le_bytes() != bytes[end..end + 2] {
        return Err("bad source object CRC".into());
    }
    let (raw, at) = objects::read_located(bytes, start, v, &[]).map_err(|e| e.to_string())?;
    let Kind::Entity(common, EntityData::Line { .. }) = raw.kind else {
        return Err("not a LINE".into());
    };
    if raw.handle != handle || common.entmode != 2 || common.invisible {
        return Err("not a visible model LINE".into());
    }
    let mut expected = dwg::read(file)?.dxf.drafting;
    let mm = expected.header.units.mm_per_unit().ok_or("units missing")?;
    let mut found = expected.model.iter().filter(|e| e.handle.0 == handle);
    let line = found.next().ok_or("not in model")?;
    let id = line.handle;
    if found.next().is_some()
        || !matches!(line.kind, EntityKind::Line(_))
        || common.layer != Some(line.common.layer.0)
        || !expected.tables.layers.iter().any(|l| {
            l.handle == line.common.layer
                && !l.off
                && !l.locked
                && !l.frozen
                && !l.name.contains('|')
        })
    {
        return Err("protected or ambiguous line".into());
    }
    drop(found);
    let delta = [dx_mm / mm, dy_mm / mm];
    modify::transform(
        &mut expected,
        &SpaceId::Model,
        &[id],
        &Similarity::translation(delta),
        false,
    )?;
    let mut r = BitReader::at(bytes, v, at.ok_or("missing entity offset")?, end * 8);
    r.bit().map_err(|e| e.to_string())?; // Z-is-zero, unchanged
    let first = r.position();
    let mut w = BitWriter::new(v);
    for d in delta {
        axis(&mut r, &mut w, d)?;
    }
    if first + w.len != r.position() || first < data * 8 || r.position() > end * 8 {
        return Err("unsafe bit range".into());
    }
    let mut out = bytes.to_vec();
    for i in 0..w.len {
        let j = first + i;
        let mask = 0x80 >> (j % 8);
        if w.data[i / 8] & (0x80 >> (i % 8)) != 0 {
            out[j / 8] |= mask;
        } else {
            out[j / 8] &= !mask;
        }
    }
    let checksum = crc16(0xc0c1, &out[start..end]);
    out[end..end + 2].copy_from_slice(&checksum.to_le_bytes());
    let out = if v == Version::R2000 {
        out
    } else if v == Version::R2007 {
        mitcad_dwg::r2007::patch_object_page(file, &out, start..end + 2)
            .map_err(|e| e.to_string())?
    } else {
        crate::dwg_pages::replace(file, &out, start..end + 2)?
    };
    if file.len() != out.len() || out == file || dwg::read(&out)?.dxf.drafting != expected {
        return Err("native state differs after patch".into());
    }
    Ok(Candidate {
        undo: undo_runs(file, &out),
        bytes: out,
        object: start..end + 2,
        xy_bits: first..r.position(),
    })
}
