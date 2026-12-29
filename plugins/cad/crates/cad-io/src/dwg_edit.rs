// SPDX-License-Identifier: MIT
//! Variable-length, atomic, multi-entity surgical DWG patcher (R2000-R2018).
//!
//! Untouched objects (unknown classes, `ACAD_PROXY_ENTITY`, `3DSOLID` ACIS
//! streams, dictionaries, XRecords, layouts, viewports, reactor handles, EED,
//! proxy graphics) are preserved byte-for-byte. Edited objects are re-framed
//! with valid CRC16, `AcDb:Handles` modular-char deltas are rebuilt, and
//! container pages are repacked (R2000 locators/offsets, R2004/R2010-R2018
//! compressed pages, R2007 Reed-Solomon/LZ pages). Fails closed on encrypted
//! files, locked/frozen/xref layers, xref blocks, bad CRCs, or unsupported ops.

use std::collections::{BTreeMap, BTreeSet};

use mitcad_dwg::{
    Version,
    bits::{BitReader, BitWriter, modular_char, modular_short, write_modular_char, write_modular_short},
    classes::{self, Class},
    container,
    crc::crc16,
    objmap,
};
use serde::{Deserialize, Serialize};

const MAX_DWG_EDIT_BYTES: usize = 32 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DwgEditUnits {
    #[default]
    Drawing,
    Mm,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LwPolyVertexPatch {
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub bulge: Option<f64>,
    #[serde(default)]
    pub start_width: Option<f64>,
    #[serde(default)]
    pub end_width: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DwgEditOp {
    Translate {
        handle: String,
        dx: f64,
        dy: f64,
        #[serde(default)]
        dz: f64,
    },
    Rotate {
        handle: String,
        cx: f64,
        cy: f64,
        #[serde(alias = "angleDeg")]
        angle_deg: f64,
    },
    Scale {
        handle: String,
        cx: f64,
        cy: f64,
        factor: f64,
        #[serde(default, alias = "factorY")]
        factor_y: Option<f64>,
    },
    SetRadius {
        handle: String,
        radius: f64,
    },
    SetEndpoints {
        handle: String,
        start: [f64; 3],
        end: [f64; 3],
    },
    SetVertices {
        handle: String,
        vertices: Vec<LwPolyVertexPatch>,
        #[serde(default)]
        closed: Option<bool>,
    },
    SetText {
        handle: String,
        text: String,
    },
    SetInsertPose {
        handle: String,
        #[serde(default)]
        point: Option<[f64; 3]>,
        #[serde(default)]
        scale: Option<[f64; 3]>,
        #[serde(default, alias = "rotationDeg")]
        rotation_deg: Option<f64>,
    },
}

impl DwgEditOp {
    fn handle_str(&self) -> &str {
        match self {
            Self::Translate { handle, .. }
            | Self::Rotate { handle, .. }
            | Self::Scale { handle, .. }
            | Self::SetRadius { handle, .. }
            | Self::SetEndpoints { handle, .. }
            | Self::SetVertices { handle, .. }
            | Self::SetText { handle, .. }
            | Self::SetInsertPose { handle, .. } => handle,
        }
    }

    fn op_name(&self) -> &'static str {
        match self {
            Self::Translate { .. } => "translate",
            Self::Rotate { .. } => "rotate",
            Self::Scale { .. } => "scale",
            Self::SetRadius { .. } => "set_radius",
            Self::SetEndpoints { .. } => "set_endpoints",
            Self::SetVertices { .. } => "set_vertices",
            Self::SetText { .. } => "set_text",
            Self::SetInsertPose { .. } => "set_insert_pose",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ByteUndoRun {
    pub offset: usize,
    pub after_len: usize,
    pub before_base64: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DwgUndoDelta {
    pub before_sha256: String,
    pub after_sha256: String,
    pub original_bytes: usize,
    pub runs: Vec<ByteUndoRun>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditedEntityReport {
    pub handle: String,
    pub entity_type: String,
    pub space: String,
    pub layer: String,
    pub old_object_offset: usize,
    pub new_object_offset: usize,
    pub old_object_bytes: usize,
    pub new_object_bytes: usize,
    pub ops_applied: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DwgPatchReport {
    pub version: String,
    pub before_bytes: usize,
    pub after_bytes: usize,
    pub before_sha256: String,
    pub after_sha256: String,
    pub untouched_objects: usize,
    pub shifted_handle_count: usize,
    pub objects_section_delta_bytes: isize,
    pub handles_section_delta_bytes: isize,
    pub edited_entities: Vec<EditedEntityReport>,
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct DwgPatchResult {
    pub bytes: Vec<u8>,
    pub report: DwgPatchReport,
    pub undo: DwgUndoDelta,
}

// --- Pure-Rust SHA-256 & Base64 (zero external dependencies) ---

const K256: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

pub fn sha256_hex(data: &[u8]) -> String {
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity(data.len() + 72);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([chunk[4 * i], chunk[4 * i + 1], chunk[4 * i + 2], chunk[4 * i + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(K256[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        h = [
            h[0].wrapping_add(a),
            h[1].wrapping_add(b),
            h[2].wrapping_add(c),
            h[3].wrapping_add(d),
            h[4].wrapping_add(e),
            h[5].wrapping_add(f),
            h[6].wrapping_add(g),
            h[7].wrapping_add(hh),
        ];
    }
    let mut s = String::with_capacity(64);
    for word in h {
        use std::fmt::Write;
        let _ = write!(s, "{word:08x}");
    }
    s
}

const B64_TAB: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64_TAB[((n >> 18) & 63) as usize] as char);
        out.push(B64_TAB[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { B64_TAB[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64_TAB[(n & 63) as usize] as char } else { '=' });
    }
    out
}

pub fn base64_decode(s: &str) -> Result<Vec<u8>, String> {
    let clean: Vec<u8> = s.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if !clean.len().is_multiple_of(4) {
        return Err("invalid base64 length".into());
    }
    let val = |b: u8| -> Result<u32, String> {
        match b {
            b'A'..=b'Z' => Ok(u32::from(b - b'A')),
            b'a'..=b'z' => Ok(u32::from(b - b'a' + 26)),
            b'0'..=b'9' => Ok(u32::from(b - b'0' + 52)),
            b'+' => Ok(62),
            b'/' => Ok(63),
            _ => Err(format!("invalid base64 char: {}", b as char)),
        }
    };
    let mut out = Vec::with_capacity(clean.len() / 4 * 3);
    for chunk in clean.chunks_exact(4) {
        let a = val(chunk[0])?;
        let b = val(chunk[1])?;
        let c = if chunk[2] == b'=' { 0 } else { val(chunk[2])? };
        let d = if chunk[3] == b'=' { 0 } else { val(chunk[3])? };
        let n = (a << 18) | (b << 12) | (c << 6) | d;
        out.push((n >> 16) as u8);
        if chunk[2] != b'=' {
            out.push((n >> 8) as u8);
        }
        if chunk[3] != b'=' {
            out.push(n as u8);
        }
    }
    Ok(out)
}

fn compute_undo_delta(before: &[u8], after: &[u8]) -> DwgUndoDelta {
    let before_sha256 = sha256_hex(before);
    let after_sha256 = sha256_hex(after);
    let mut runs = Vec::new();
    if before.len() == after.len() {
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
            runs.push(ByteUndoRun {
                offset: start,
                after_len: i - start,
                before_base64: base64_encode(&before[start..i]),
            });
        }
    } else {
        let mut prefix = 0usize;
        let min_len = before.len().min(after.len());
        while prefix < min_len && before[prefix] == after[prefix] {
            prefix += 1;
        }
        let mut suffix = 0usize;
        while suffix < (min_len - prefix)
            && before[before.len() - 1 - suffix] == after[after.len() - 1 - suffix]
        {
            suffix += 1;
        }
        runs.push(ByteUndoRun {
            offset: prefix,
            after_len: after.len() - prefix - suffix,
            before_base64: base64_encode(&before[prefix..before.len() - suffix]),
        });
    }
    DwgUndoDelta {
        before_sha256,
        after_sha256,
        original_bytes: before.len(),
        runs,
    }
}

/// Applies an exact byte-delta undo produced by [`patch_dwg_entities`], verifying
/// both pre-undo (`after_sha256`) and post-undo (`before_sha256`) hashes.
pub fn apply_undo_delta(current: &[u8], undo: &DwgUndoDelta) -> Result<Vec<u8>, String> {
    if sha256_hex(current) != undo.after_sha256 {
        return Err("stale DWG revision (after_sha256 mismatch)".into());
    }
    let mut out = current.to_vec();
    // Apply runs in descending offset order so variable-length splices stay aligned.
    let mut runs = undo.runs.clone();
    runs.sort_by_key(|r| std::cmp::Reverse(r.offset));
    for run in runs {
        let end = run
            .offset
            .checked_add(run.after_len)
            .filter(|&e| e <= out.len())
            .ok_or("undo run out of bounds")?;
        let orig = base64_decode(&run.before_base64)?;
        out.splice(run.offset..end, orig);
    }
    if out.len() != undo.original_bytes || sha256_hex(&out) != undo.before_sha256 {
        return Err("undo restoration SHA-256 verification failed".into());
    }
    Ok(out)
}

pub fn parse_handle_hex(s: &str) -> Result<u64, String> {
    let trimmed = s.trim();
    let hex = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    if hex.is_empty() {
        return Err("empty handle".into());
    }
    u64::from_str_radix(hex, 16).map_err(|_| format!("invalid hex handle '{s}'"))
}

// --- Raw bit copying & framed object slicing ---

fn copy_bits(src: &[u8], start_bit: usize, end_bit: usize, dst: &mut BitWriter) {
    for b in start_bit..end_bit {
        let bit = (src[b / 8] >> (7 - (b % 8))) & 1 != 0;
        dst.bit(bit);
    }
}

fn read_rest_bits_to_vec(r: &mut BitReader, end_bit: usize) -> Vec<bool> {
    let n = end_bit.saturating_sub(r.position());
    let mut bits = Vec::with_capacity(n);
    for _ in 0..n {
        bits.push(r.bit().unwrap_or(false));
    }
    bits
}

fn push_bool_bits(dst: &mut BitWriter, bits: &[bool]) {
    for &b in bits {
        dst.bit(b);
    }
}

struct ObjectSpan {
    start: usize,
    data_start: usize,
    end: usize,      // end of object body (before CRC16)
    crc_end: usize,  // end + 2
    handle_bits: Option<usize>,
}

fn locate_object(bytes: &[u8], offset: usize, v: Version) -> Result<ObjectSpan, String> {
    if offset >= bytes.len() {
        return Err("object offset out of bounds".into());
    }
    let mut p = offset;
    let len = modular_short(bytes, &mut p).map_err(|e| e.to_string())? as usize;
    let handle_bits = if v >= Version::R2010 {
        Some(modular_char(bytes, &mut p, false).map_err(|e| e.to_string())? as usize)
    } else {
        None
    };
    let end = p
        .checked_add(len)
        .filter(|&e| e <= bytes.len().saturating_sub(2))
        .ok_or("truncated object")?;
    let crc_end = end + 2;
    if crc16(0xc0c1, &bytes[offset..end]).to_le_bytes() != bytes[end..crc_end] {
        return Err(format!("bad source object CRC at offset {offset:#x}"));
    }
    Ok(ObjectSpan {
        start: offset,
        data_start: p,
        end,
        crc_end,
        handle_bits,
    })
}

struct LayerInfo {
    name: String,
    frozen: bool,
    frozen_new: bool,
    locked: bool,
}

fn read_layer_info(
    objects: &[u8],
    map: &BTreeMap<u64, u64>,
    v: Version,
    classes: &[Class],
    layer_handle: u64,
) -> Result<LayerInfo, String> {
    let off = *map
        .get(&layer_handle)
        .ok_or_else(|| format!("missing LAYER handle {layer_handle:X}"))? as usize;
    let span = locate_object(objects, off, v)?;
    let start_bit = span.data_start * 8;
    let end_bit = span.end * 8;
    let mut r = BitReader::at(objects, v, start_bit, end_bit);
    let type_code = r.ot().map_err(|e| e.to_string())?;
    if type_code != 0x33 {
        return Err(format!("handle {layer_handle:X} is type {type_code:#x}, not LAYER"));
    }
    let handles_start = match span.handle_bits {
        Some(hb) => end_bit.checked_sub(hb).ok_or("bad layer handle_bits")?,
        None => start_bit + r.rl().map_err(|e| e.to_string())? as usize,
    };
    let _own = r.handle(0).map_err(|e| e.to_string())?;
    loop {
        let n = r.bs().map_err(|e| e.to_string())? as u16 as usize;
        if n == 0 {
            break;
        }
        let _app = r.handle(0).map_err(|e| e.to_string())?;
        r.bytes(n).map_err(|e| e.to_string())?;
    }
    let mut strings = if v >= Version::R2007 {
        r.string_stream(handles_start).map_err(|e| e.to_string())?
    } else {
        None
    };
    r.set_end(handles_start);
    let _reactors = r.bl().map_err(|e| e.to_string())?;
    if v >= Version::R2004 {
        let _xdic_missing = r.bit().map_err(|e| e.to_string())?;
    }
    if v >= Version::R2013 {
        let _has_ds = r.bit().map_err(|e| e.to_string())?;
    }
    let name = if v >= Version::R2007 {
        match &mut strings {
            Some(s) => s.text16().map_err(|e| e.to_string())?,
            None => String::new(),
        }
    } else {
        r.text8().map_err(|e| e.to_string())?
    };
    let _ = classes;
    let _xref_bit = r.bit().map_err(|e| e.to_string())?;
    if v < Version::R2007 {
        let _xref_index = r.bs().map_err(|e| e.to_string())?;
    }
    let _xref_dep = r.bit().map_err(|e| e.to_string())?;
    let f = r.bs().map_err(|e| e.to_string())?;
    Ok(LayerInfo {
        name,
        frozen: f & 1 != 0,
        frozen_new: f & 4 != 0,
        locked: f & 8 != 0,
    })
}

fn read_block_record_info(
    objects: &[u8],
    map: &BTreeMap<u64, u64>,
    v: Version,
    block_handle: u64,
) -> Result<(String, bool), String> {
    let off = *map
        .get(&block_handle)
        .ok_or_else(|| format!("missing BLOCK_RECORD handle {block_handle:X}"))? as usize;
    let span = locate_object(objects, off, v)?;
    let start_bit = span.data_start * 8;
    let end_bit = span.end * 8;
    let mut r = BitReader::at(objects, v, start_bit, end_bit);
    let type_code = r.ot().map_err(|e| e.to_string())?;
    if type_code != 0x31 {
        return Err(format!("owner handle {block_handle:X} is not BLOCK_RECORD"));
    }
    let handles_start = match span.handle_bits {
        Some(hb) => end_bit.checked_sub(hb).ok_or("bad block handle_bits")?,
        None => start_bit + r.rl().map_err(|e| e.to_string())? as usize,
    };
    let _own = r.handle(0).map_err(|e| e.to_string())?;
    loop {
        let n = r.bs().map_err(|e| e.to_string())? as u16 as usize;
        if n == 0 {
            break;
        }
        let _app = r.handle(0).map_err(|e| e.to_string())?;
        r.bytes(n).map_err(|e| e.to_string())?;
    }
    let mut strings = if v >= Version::R2007 {
        r.string_stream(handles_start).map_err(|e| e.to_string())?
    } else {
        None
    };
    r.set_end(handles_start);
    let _reactors = r.bl().map_err(|e| e.to_string())?;
    if v >= Version::R2004 {
        let _xdic_missing = r.bit().map_err(|e| e.to_string())?;
    }
    if v >= Version::R2013 {
        let _has_ds = r.bit().map_err(|e| e.to_string())?;
    }
    let name = if v >= Version::R2007 {
        match &mut strings {
            Some(s) => s.text16().map_err(|e| e.to_string())?,
            None => String::new(),
        }
    } else {
        r.text8().map_err(|e| e.to_string())?
    };
    let _xref_bit = r.bit().map_err(|e| e.to_string())?;
    if v < Version::R2007 {
        let _xref_index = r.bs().map_err(|e| e.to_string())?;
    }
    let _xref_dep = r.bit().map_err(|e| e.to_string())?;
    let _anonymous = r.bit().map_err(|e| e.to_string())?;
    let _has_attrs = r.bit().map_err(|e| e.to_string())?;
    let is_xref = r.bit().map_err(|e| e.to_string())?;
    let overlaid = r.bit().map_err(|e| e.to_string())?;
    Ok((name, is_xref || overlaid))
}

struct ParsedEntityFrame {
    span: ObjectSpan,
    type_code: u16,
    type_name: String,
    #[allow(dead_code)]
    handle: u64,
    handles_start_bit: usize,
    data_end_bit: usize,
    // Raw bit ranges inside `objects` so untouched bits are copied verbatim.
    after_rl_bit: usize,
    common_end_bit: usize,
    strings_range_bit: Option<(usize, usize)>,
    handles_common_end_bit: usize,
    entmode: u8,
    owner: u64,
    layer: u64,
}

fn parse_entity_frame(
    objects: &[u8],
    offset: usize,
    v: Version,
    classes: &[Class],
    expected_handle: u64,
) -> Result<ParsedEntityFrame, String> {
    let span = locate_object(objects, offset, v)?;
    let start_bit = span.data_start * 8;
    let end_bit = span.end * 8;
    let mut r = BitReader::at(objects, v, start_bit, end_bit);
    let type_code = r.ot().map_err(|e| e.to_string())?;
    let (type_name, is_entity) = mitcad_dwg::objects::type_info(type_code, classes);
    if !is_entity {
        return Err(format!("handle {expected_handle:X} ({type_name}) is not an entity"));
    }
    let handles_start_bit = match span.handle_bits {
        Some(hb) => end_bit
            .checked_sub(hb)
            .filter(|&hs| hs >= start_bit)
            .ok_or("handle stream larger than object")?,
        None => start_bit + r.rl().map_err(|e| e.to_string())? as usize,
    };
    if handles_start_bit > end_bit {
        return Err("handle stream start past object end".into());
    }
    let after_rl_bit = r.position();
    let own = r.handle(0).map_err(|e| e.to_string())?;
    if own.code != 0 || own.handle != expected_handle {
        return Err(format!(
            "handle mismatch: expected {expected_handle:X}, found {:X}",
            own.handle
        ));
    }
    loop {
        let n = r.bs().map_err(|e| e.to_string())? as u16 as usize;
        if n == 0 {
            break;
        }
        let _app = r.handle(0).map_err(|e| e.to_string())?;
        r.bytes(n).map_err(|e| e.to_string())?;
    }
    if r.bit().map_err(|e| e.to_string())? {
        let n = if v >= Version::R2010 {
            r.bll().map_err(|e| e.to_string())? as usize
        } else {
            r.rl().map_err(|e| e.to_string())? as usize
        };
        r.bytes(n).map_err(|e| e.to_string())?;
    }
    let strings_range_bit = if v >= Version::R2007 {
        let sr = r.string_stream(handles_start_bit).map_err(|e| e.to_string())?;
        sr.map(|s| {
            let st = s.position();
            // Compute exact end of string stream from the size trailer.
            let mut flag_end = handles_start_bit - 1;
            let mut sz_r = BitReader::at(objects, v, flag_end - 16, flag_end);
            let lo = sz_r.rs().unwrap_or(0);
            if lo & 0x8000 != 0 {
                flag_end -= 16;
            }
            (st, flag_end - 16)
        })
    } else {
        None
    };
    let data_end_bit = match strings_range_bit {
        Some((st, _)) => st,
        None if v >= Version::R2007 => handles_start_bit.saturating_sub(1),
        None => handles_start_bit,
    };

    // Advance through entity_common (matching mitcad_dwg::to_dxf::frame::entity_common).
    r.set_end(handles_start_bit);
    let mut hr = BitReader::at(objects, v, handles_start_bit, end_bit);
    let entmode = r.bb().map_err(|e| e.to_string())?;
    let reactors = r.bl().map_err(|e| e.to_string())?;
    let xdic_missing = v >= Version::R2004 && r.bit().map_err(|e| e.to_string())?;
    let _stored_body = v >= Version::R2013 && r.bit().map_err(|e| e.to_string())?;
    let nolinks = v >= Version::R2004 || r.bit().map_err(|e| e.to_string())?;
    let raw_color = r.bs().map_err(|e| e.to_string())?;
    let mut book = false;
    if v >= Version::R2004 {
        let flags = raw_color as u16 & 0xff00;
        if flags & 0x8000 != 0 {
            let _rgb = r.bl().map_err(|e| e.to_string())?;
        }
        if flags & 0x2000 != 0 {
            let _tr = r.bl().map_err(|e| e.to_string())?;
        }
        book = flags & 0x4000 != 0;
    }
    let _lt_scale = r.bd().map_err(|e| e.to_string())?;
    let lt_flags = r.bb().map_err(|e| e.to_string())?;
    let ps_flags = r.bb().map_err(|e| e.to_string())?;
    let mut mat_flags = 0u8;
    if v >= Version::R2007 {
        mat_flags = r.bb().map_err(|e| e.to_string())?;
        let _shadow_flags = r.rc().map_err(|e| e.to_string())?;
    }
    let (mut full_vs, mut face_vs, mut edge_vs) = (false, false, false);
    if v >= Version::R2010 {
        full_vs = r.bit().map_err(|e| e.to_string())?;
        face_vs = r.bit().map_err(|e| e.to_string())?;
        edge_vs = r.bit().map_err(|e| e.to_string())?;
    }
    let _inv = r.bs().map_err(|e| e.to_string())?;
    let _lw = r.rc().map_err(|e| e.to_string())?;
    let common_end_bit = r.position();

    let mut owner = 0u64;
    if entmode == 0 {
        owner = hr.handle(expected_handle).map_err(|e| e.to_string())?.handle;
    }
    for _ in 0..reactors.max(0) {
        let _ = hr.handle(expected_handle).map_err(|e| e.to_string())?;
    }
    if !xdic_missing {
        let _ = hr.handle(expected_handle).map_err(|e| e.to_string())?;
    }
    if v <= Version::R2000 && !nolinks {
        let _prev = hr.handle(expected_handle).map_err(|e| e.to_string())?;
        let _next = hr.handle(expected_handle).map_err(|e| e.to_string())?;
    }
    if v >= Version::R2004 && book {
        let _book = hr.handle(expected_handle).map_err(|e| e.to_string())?;
    }
    let layer = hr.handle(expected_handle).map_err(|e| e.to_string())?.handle;
    if lt_flags == 3 {
        let _ = hr.handle(expected_handle).map_err(|e| e.to_string())?;
    }
    if v >= Version::R2007 && mat_flags == 3 {
        let _ = hr.handle(expected_handle).map_err(|e| e.to_string())?;
    }
    if ps_flags == 3 {
        let _ = hr.handle(expected_handle).map_err(|e| e.to_string())?;
    }
    if v >= Version::R2010 {
        for present in [full_vs, face_vs, edge_vs] {
            if present {
                let _ = hr.handle(expected_handle).map_err(|e| e.to_string())?;
            }
        }
    }
    let handles_common_end_bit = hr.position();

    Ok(ParsedEntityFrame {
        span,
        type_code,
        type_name,
        handle: expected_handle,
        handles_start_bit,
        data_end_bit,
        after_rl_bit,
        common_end_bit,
        strings_range_bit,
        handles_common_end_bit,
        entmode,
        owner,
        layer,
    })
}

// --- Editable geometry payloads (round-trip faithful to mitcad-dwg) ---

enum EntityPayload {
    Line {
        start: [f64; 3],
        end: [f64; 3],
        thickness: f64,
        extrusion: [f64; 3],
    },
    Circle {
        center: [f64; 3],
        radius: f64,
        thickness: f64,
        extrusion: [f64; 3],
        angles: Option<(f64, f64)>,
    },
    Point {
        at: [f64; 3],
        thickness: f64,
        extrusion: [f64; 3],
        angle: f64,
    },
    Ellipse {
        center: [f64; 3],
        major: [f64; 3],
        extrusion: [f64; 3],
        ratio: f64,
        start: f64,
        end: f64,
    },
    LwPolyline {
        flags: i16,
        const_width: Option<f64>,
        elevation: f64,
        thickness: f64,
        normal: [f64; 3],
        pts: Vec<[f64; 2]>,
        bulges: Vec<f64>,
        ids: Vec<i32>,
        widths: Vec<(f64, f64)>,
    },
    Insert {
        is_minsert: bool,
        at: [f64; 3],
        scale: [f64; 3],
        rotation: f64,
        extrusion: [f64; 3],
        has_attribs: bool,
        owned_count: i32,
        grid: Option<(i16, i16, f64, f64)>,
    },
    Text {
        at: [f64; 3],
        align: Option<[f64; 2]>,
        extrusion: [f64; 3],
        thickness: f64,
        oblique: f64,
        rotation: f64,
        height: f64,
        width: f64,
        value: String,
        generation: i16,
        halign: i16,
        valign: i16,
        text_changed: bool,
        extra_string_bits: Vec<bool>,
    },
    MText {
        at: [f64; 3],
        extrusion: [f64; 3],
        x_axis: [f64; 3],
        rect_height: Option<f64>,
        width: f64,
        height: f64,
        attachment: i16,
        direction: i16,
        extents_height: f64,
        extents_width: f64,
        value: String,
        spacing_style: i16,
        spacing_factor: f64,
        linespace_bit: bool,
        bg_flags: Option<i32>,
        bg_tail_bits: Vec<bool>,
        r2018_tail_bits: Vec<bool>,
        text_changed: bool,
        extra_string_bits: Vec<bool>,
    },
}

fn read_string_stream_text(
    objects: &[u8],
    v: Version,
    strings_range_bit: Option<(usize, usize)>,
) -> Result<(String, Vec<bool>), String> {
    let Some((st, en)) = strings_range_bit else {
        return Ok((String::new(), Vec::new()));
    };
    let mut s = BitReader::at(objects, v, st, en);
    let val = s.text16().map_err(|e| e.to_string())?;
    let extra = read_rest_bits_to_vec(&mut s, en);
    Ok((val, extra))
}

fn read_payload(
    objects: &[u8],
    v: Version,
    frame: &ParsedEntityFrame,
) -> Result<(EntityPayload, Vec<bool>), String> {
    let mut d = BitReader::at(objects, v, frame.common_end_bit, frame.data_end_bit);
    let payload = match (frame.type_code, frame.type_name.as_str()) {
        (0x13, _) => {
            let z_zero = d.bit().map_err(|e| e.to_string())?;
            let x1 = d.rd().map_err(|e| e.to_string())?;
            let x2 = d.dd(x1).map_err(|e| e.to_string())?;
            let y1 = d.rd().map_err(|e| e.to_string())?;
            let y2 = d.dd(y1).map_err(|e| e.to_string())?;
            let (z1, z2) = if z_zero {
                (0.0, 0.0)
            } else {
                let z1 = d.rd().map_err(|e| e.to_string())?;
                (z1, d.dd(z1).map_err(|e| e.to_string())?)
            };
            let thickness = d.bt().map_err(|e| e.to_string())?;
            let extrusion = d.be().map_err(|e| e.to_string())?;
            EntityPayload::Line {
                start: [x1, y1, z1],
                end: [x2, y2, z2],
                thickness,
                extrusion,
            }
        }
        (0x11, _) | (0x12, _) => {
            let center = d.bd3().map_err(|e| e.to_string())?;
            let radius = d.bd().map_err(|e| e.to_string())?;
            let thickness = d.bt().map_err(|e| e.to_string())?;
            let extrusion = d.be().map_err(|e| e.to_string())?;
            let angles = if frame.type_code == 0x11 {
                Some((
                    d.bd().map_err(|e| e.to_string())?,
                    d.bd().map_err(|e| e.to_string())?,
                ))
            } else {
                None
            };
            EntityPayload::Circle {
                center,
                radius,
                thickness,
                extrusion,
                angles,
            }
        }
        (0x1B, _) => {
            let at = d.bd3().map_err(|e| e.to_string())?;
            let thickness = d.bt().map_err(|e| e.to_string())?;
            let extrusion = d.be().map_err(|e| e.to_string())?;
            let angle = d.bd().map_err(|e| e.to_string())?;
            EntityPayload::Point {
                at,
                thickness,
                extrusion,
                angle,
            }
        }
        (0x23, _) => {
            let center = d.bd3().map_err(|e| e.to_string())?;
            let major = d.bd3().map_err(|e| e.to_string())?;
            let extrusion = d.bd3().map_err(|e| e.to_string())?;
            let ratio = d.bd().map_err(|e| e.to_string())?;
            let start = d.bd().map_err(|e| e.to_string())?;
            let end = d.bd().map_err(|e| e.to_string())?;
            EntityPayload::Ellipse {
                center,
                major,
                extrusion,
                ratio,
                start,
                end,
            }
        }
        (_, "LWPOLYLINE") => {
            let flags = d.bs().map_err(|e| e.to_string())?;
            let const_width = if flags & 4 != 0 {
                Some(d.bd().map_err(|e| e.to_string())?)
            } else {
                None
            };
            let elevation = if flags & 8 != 0 {
                d.bd().map_err(|e| e.to_string())?
            } else {
                0.0
            };
            let thickness = if flags & 2 != 0 {
                d.bd().map_err(|e| e.to_string())?
            } else {
                0.0
            };
            let normal = if flags & 1 != 0 {
                d.bd3().map_err(|e| e.to_string())?
            } else {
                [0.0, 0.0, 1.0]
            };
            let n_pts = d.bl().map_err(|e| e.to_string())?;
            let n_bulges = if flags & 16 != 0 {
                d.bl().map_err(|e| e.to_string())?
            } else {
                0
            };
            let n_ids = if v >= Version::R2010 && flags & 1024 != 0 {
                d.bl().map_err(|e| e.to_string())?
            } else {
                0
            };
            let n_widths = if flags & 32 != 0 {
                d.bl().map_err(|e| e.to_string())?
            } else {
                0
            };
            let chk = |n: i32| -> Result<usize, String> {
                usize::try_from(n)
                    .ok()
                    .filter(|&k| k <= 1_000_000)
                    .ok_or_else(|| format!("invalid LWPOLYLINE count {n}"))
            };
            let (n_pts, n_bulges, n_ids, n_widths) = (
                chk(n_pts)?,
                chk(n_bulges)?,
                chk(n_ids)?,
                chk(n_widths)?,
            );
            let mut pts: Vec<[f64; 2]> = Vec::with_capacity(n_pts);
            for k in 0..n_pts {
                let p = if k == 0 {
                    d.rd2().map_err(|e| e.to_string())?
                } else {
                    let prev = pts[k - 1];
                    [
                        d.dd(prev[0]).map_err(|e| e.to_string())?,
                        d.dd(prev[1]).map_err(|e| e.to_string())?,
                    ]
                };
                pts.push(p);
            }
            let mut bulges = Vec::with_capacity(n_bulges);
            for _ in 0..n_bulges {
                bulges.push(d.bd().map_err(|e| e.to_string())?);
            }
            let mut ids = Vec::with_capacity(n_ids);
            for _ in 0..n_ids {
                ids.push(d.bl().map_err(|e| e.to_string())?);
            }
            let mut widths = Vec::with_capacity(n_widths);
            for _ in 0..n_widths {
                widths.push((
                    d.bd().map_err(|e| e.to_string())?,
                    d.bd().map_err(|e| e.to_string())?,
                ));
            }
            EntityPayload::LwPolyline {
                flags,
                const_width,
                elevation,
                thickness,
                normal,
                pts,
                bulges,
                ids,
                widths,
            }
        }
        (0x07, _) | (0x08, _) => {
            let is_minsert = frame.type_code == 0x08;
            let at = d.bd3().map_err(|e| e.to_string())?;
            let scale = match d.bb().map_err(|e| e.to_string())? {
                3 => [1.0; 3],
                1 => [
                    1.0,
                    d.dd(1.0).map_err(|e| e.to_string())?,
                    d.dd(1.0).map_err(|e| e.to_string())?,
                ],
                2 => {
                    let x = d.rd().map_err(|e| e.to_string())?;
                    [x; 3]
                }
                _ => {
                    let x = d.rd().map_err(|e| e.to_string())?;
                    [
                        x,
                        d.dd(x).map_err(|e| e.to_string())?,
                        d.dd(x).map_err(|e| e.to_string())?,
                    ]
                }
            };
            let rotation = d.bd().map_err(|e| e.to_string())?;
            let extrusion = d.bd3().map_err(|e| e.to_string())?;
            let has_attribs = d.bit().map_err(|e| e.to_string())?;
            let owned_count = if v >= Version::R2004 && has_attribs {
                d.bl().map_err(|e| e.to_string())?
            } else {
                0
            };
            let grid = if is_minsert {
                Some((
                    d.bs().map_err(|e| e.to_string())?,
                    d.bs().map_err(|e| e.to_string())?,
                    d.bd().map_err(|e| e.to_string())?,
                    d.bd().map_err(|e| e.to_string())?,
                ))
            } else {
                None
            };
            EntityPayload::Insert {
                is_minsert,
                at,
                scale,
                rotation,
                extrusion,
                has_attribs,
                owned_count,
                grid,
            }
        }
        (0x01, _) => {
            let flags = d.rc().map_err(|e| e.to_string())?;
            let elevation = if flags & 0x01 == 0 {
                d.rd().map_err(|e| e.to_string())?
            } else {
                0.0
            };
            let [x, y] = d.rd2().map_err(|e| e.to_string())?;
            let align = if flags & 0x02 == 0 {
                Some([
                    d.dd(x).map_err(|e| e.to_string())?,
                    d.dd(y).map_err(|e| e.to_string())?,
                ])
            } else {
                None
            };
            let extrusion = d.be().map_err(|e| e.to_string())?;
            let thickness = d.bt().map_err(|e| e.to_string())?;
            let oblique = if flags & 0x04 == 0 {
                d.rd().map_err(|e| e.to_string())?
            } else {
                0.0
            };
            let rotation = if flags & 0x08 == 0 {
                d.rd().map_err(|e| e.to_string())?
            } else {
                0.0
            };
            let height = d.rd().map_err(|e| e.to_string())?;
            let width = if flags & 0x10 == 0 {
                d.rd().map_err(|e| e.to_string())?
            } else {
                1.0
            };
            let (value, extra_string_bits) = if v >= Version::R2007 {
                read_string_stream_text(objects, v, frame.strings_range_bit)?
            } else {
                (d.text8().map_err(|e| e.to_string())?, Vec::new())
            };
            let generation = if flags & 0x20 == 0 {
                d.bs().map_err(|e| e.to_string())?
            } else {
                0
            };
            let halign = if flags & 0x40 == 0 {
                d.bs().map_err(|e| e.to_string())?
            } else {
                0
            };
            let valign = if flags & 0x80 == 0 {
                d.bs().map_err(|e| e.to_string())?
            } else {
                0
            };
            EntityPayload::Text {
                at: [x, y, elevation],
                align,
                extrusion,
                thickness,
                oblique,
                rotation,
                height,
                width,
                value,
                generation,
                halign,
                valign,
                text_changed: false,
                extra_string_bits,
            }
        }
        (0x2C, _) => {
            let at = d.bd3().map_err(|e| e.to_string())?;
            let extrusion = d.bd3().map_err(|e| e.to_string())?;
            let x_axis = d.bd3().map_err(|e| e.to_string())?;
            let rect_height = if v >= Version::R2007 {
                Some(d.bd().map_err(|e| e.to_string())?)
            } else {
                None
            };
            let width = d.bd().map_err(|e| e.to_string())?;
            let height = d.bd().map_err(|e| e.to_string())?;
            let attachment = d.bs().map_err(|e| e.to_string())?;
            let direction = d.bs().map_err(|e| e.to_string())?;
            let extents_height = d.bd().map_err(|e| e.to_string())?;
            let extents_width = d.bd().map_err(|e| e.to_string())?;
            let (value, extra_string_bits) = if v >= Version::R2007 {
                read_string_stream_text(objects, v, frame.strings_range_bit)?
            } else {
                (d.text8().map_err(|e| e.to_string())?, Vec::new())
            };
            let spacing_style = d.bs().map_err(|e| e.to_string())?;
            let spacing_factor = d.bd().map_err(|e| e.to_string())?;
            let linespace_bit = d.bit().map_err(|e| e.to_string())?;
            let (bg_flags, bg_tail_bits) = if v >= Version::R2004 {
                let flags = d.bl().map_err(|e| e.to_string())?;
                let tail_start = d.position();
                if flags & 0x11 != 0 {
                    let _scale = d.bd().map_err(|e| e.to_string())?;
                    let raw_c = d.bs().map_err(|e| e.to_string())?;
                    let cflags = raw_c as u16 & 0xff00;
                    if cflags & 0x8000 != 0 {
                        let _rgb = d.bl().map_err(|e| e.to_string())?;
                    }
                    if cflags & 0x2000 != 0 {
                        let _tr = d.bl().map_err(|e| e.to_string())?;
                    }
                    // Preserve raw background CMC bytes + transparency verbatim.
                    let _bg_tr = d.bl().map_err(|e| e.to_string())?;
                }
                let tail_end = d.position();
                let mut tmp = BitReader::at(objects, v, tail_start, tail_end);
                let bits = read_rest_bits_to_vec(&mut tmp, tail_end);
                (Some(flags), bits)
            } else {
                (None, Vec::new())
            };
            // Preserve all trailing bits (including R2018 MTEXT embedded columns) verbatim.
            let r2018_tail_bits = read_rest_bits_to_vec(&mut d, frame.data_end_bit);
            EntityPayload::MText {
                at,
                extrusion,
                x_axis,
                rect_height,
                width,
                height,
                attachment,
                direction,
                extents_height,
                extents_width,
                value,
                spacing_style,
                spacing_factor,
                linespace_bit,
                bg_flags,
                bg_tail_bits,
                r2018_tail_bits,
                text_changed: false,
                extra_string_bits,
            }
        }
        _ => {
            return Err(format!(
                "unsupported entity type '{}' ({:#x}) for surgical edit",
                frame.type_name, frame.type_code
            ));
        }
    };
    let trailing = read_rest_bits_to_vec(&mut d, frame.data_end_bit);
    Ok((payload, trailing))
}

fn rot2d(p: [f64; 2], c: [f64; 2], cos: f64, sin: f64) -> [f64; 2] {
    let dx = p[0] - c[0];
    let dy = p[1] - c[1];
    [c[0] + dx * cos - dy * sin, c[1] + dx * sin + dy * cos]
}

fn rot_vec2(v: [f64; 2], cos: f64, sin: f64) -> [f64; 2] {
    [v[0] * cos - v[1] * sin, v[0] * sin + v[1] * cos]
}

fn check_finite(vals: &[f64], label: &str) -> Result<(), String> {
    if vals.iter().all(|v| v.is_finite()) {
        Ok(())
    } else {
        Err(format!("non-finite {label}"))
    }
}

fn apply_op_to_payload(payload: &mut EntityPayload, op: &DwgEditOp, unit_scale: f64) -> Result<(), String> {
    match op {
        DwgEditOp::Translate { dx, dy, dz, .. } => {
            check_finite(&[*dx, *dy, *dz], "translate delta")?;
            let (dx, dy, dz) = (dx * unit_scale, dy * unit_scale, dz * unit_scale);
            if dx == 0.0 && dy == 0.0 && dz == 0.0 {
                return Err("zero translate delta".into());
            }
            match payload {
                EntityPayload::Line { start, end, .. } => {
                    for p in [start, end] {
                        p[0] += dx;
                        p[1] += dy;
                        p[2] += dz;
                    }
                }
                EntityPayload::Circle { center, .. }
                | EntityPayload::Ellipse { center, .. }
                | EntityPayload::Point { at: center, .. }
                | EntityPayload::Insert { at: center, .. }
                | EntityPayload::MText { at: center, .. } => {
                    center[0] += dx;
                    center[1] += dy;
                    center[2] += dz;
                }
                EntityPayload::Text { at, align, .. } => {
                    at[0] += dx;
                    at[1] += dy;
                    at[2] += dz;
                    if let Some(a) = align {
                        a[0] += dx;
                        a[1] += dy;
                    }
                }
                EntityPayload::LwPolyline {
                    pts,
                    elevation,
                    flags,
                    ..
                } => {
                    for p in pts {
                        p[0] += dx;
                        p[1] += dy;
                    }
                    if dz != 0.0 {
                        *elevation += dz;
                        if *elevation != 0.0 {
                            *flags |= 8;
                        }
                    }
                }
            }
        }
        DwgEditOp::Rotate {
            cx, cy, angle_deg, ..
        } => {
            check_finite(&[*cx, *cy, *angle_deg], "rotate parameters")?;
            let c = [cx * unit_scale, cy * unit_scale];
            let rad = angle_deg.to_radians();
            let (sin, cos) = rad.sin_cos();
            match payload {
                EntityPayload::Line { start, end, .. } => {
                    let s = rot2d([start[0], start[1]], c, cos, sin);
                    let e = rot2d([end[0], end[1]], c, cos, sin);
                    start[0] = s[0];
                    start[1] = s[1];
                    end[0] = e[0];
                    end[1] = e[1];
                }
                EntityPayload::Circle { center, angles, .. } => {
                    let nc = rot2d([center[0], center[1]], c, cos, sin);
                    center[0] = nc[0];
                    center[1] = nc[1];
                    if let Some((a0, a1)) = angles {
                        *a0 += rad;
                        *a1 += rad;
                    }
                }
                EntityPayload::Point { at, angle, .. } => {
                    let np = rot2d([at[0], at[1]], c, cos, sin);
                    at[0] = np[0];
                    at[1] = np[1];
                    *angle += rad;
                }
                EntityPayload::Ellipse { center, major, .. } => {
                    let nc = rot2d([center[0], center[1]], c, cos, sin);
                    let nm = rot_vec2([major[0], major[1]], cos, sin);
                    center[0] = nc[0];
                    center[1] = nc[1];
                    major[0] = nm[0];
                    major[1] = nm[1];
                }
                EntityPayload::LwPolyline { pts, .. } => {
                    for p in pts {
                        *p = rot2d(*p, c, cos, sin);
                    }
                }
                EntityPayload::Insert { at, rotation, .. } => {
                    let np = rot2d([at[0], at[1]], c, cos, sin);
                    at[0] = np[0];
                    at[1] = np[1];
                    *rotation += rad;
                }
                EntityPayload::Text {
                    at,
                    align,
                    rotation,
                    ..
                } => {
                    let np = rot2d([at[0], at[1]], c, cos, sin);
                    at[0] = np[0];
                    at[1] = np[1];
                    if let Some(a) = align {
                        *a = rot2d(*a, c, cos, sin);
                    }
                    *rotation += rad;
                }
                EntityPayload::MText { at, x_axis, .. } => {
                    let np = rot2d([at[0], at[1]], c, cos, sin);
                    let nx = rot_vec2([x_axis[0], x_axis[1]], cos, sin);
                    at[0] = np[0];
                    at[1] = np[1];
                    x_axis[0] = nx[0];
                    x_axis[1] = nx[1];
                }
            }
        }
        DwgEditOp::Scale {
            cx,
            cy,
            factor,
            factor_y,
            ..
        } => {
            let fx = *factor;
            let fy = factor_y.unwrap_or(fx);
            check_finite(&[*cx, *cy, fx, fy], "scale parameters")?;
            if fx <= 0.0 || fy <= 0.0 {
                return Err("scale factor must be positive".into());
            }
            let uniform = (fx - fy).abs() <= 1e-12;
            let c = [cx * unit_scale, cy * unit_scale];
            let scale_pt = |p: &mut [f64; 2]| {
                p[0] = c[0] + (p[0] - c[0]) * fx;
                p[1] = c[1] + (p[1] - c[1]) * fy;
            };
            match payload {
                EntityPayload::Line { start, end, .. } => {
                    let mut s = [start[0], start[1]];
                    let mut e = [end[0], end[1]];
                    scale_pt(&mut s);
                    scale_pt(&mut e);
                    start[0] = s[0];
                    start[1] = s[1];
                    end[0] = e[0];
                    end[1] = e[1];
                }
                EntityPayload::Circle { center, radius, .. } => {
                    if !uniform {
                        return Err("non-uniform scale not supported on CIRCLE/ARC".into());
                    }
                    let mut nc = [center[0], center[1]];
                    scale_pt(&mut nc);
                    center[0] = nc[0];
                    center[1] = nc[1];
                    *radius *= fx;
                }
                EntityPayload::Point { at, .. } => {
                    let mut np = [at[0], at[1]];
                    scale_pt(&mut np);
                    at[0] = np[0];
                    at[1] = np[1];
                }
                EntityPayload::Ellipse { center, major, .. } => {
                    if !uniform {
                        return Err("non-uniform scale not supported on ELLIPSE".into());
                    }
                    let mut nc = [center[0], center[1]];
                    scale_pt(&mut nc);
                    center[0] = nc[0];
                    center[1] = nc[1];
                    major[0] *= fx;
                    major[1] *= fx;
                    major[2] *= fx;
                }
                EntityPayload::LwPolyline {
                    pts,
                    bulges,
                    widths,
                    const_width,
                    ..
                } => {
                    if !uniform && bulges.iter().any(|&b| b != 0.0) {
                        return Err("non-uniform scale not supported on bulged LWPOLYLINE".into());
                    }
                    for p in pts {
                        scale_pt(p);
                    }
                    if uniform {
                        for (s, e) in widths {
                            *s *= fx;
                            *e *= fx;
                        }
                        if let Some(cw) = const_width {
                            *cw *= fx;
                        }
                    }
                }
                EntityPayload::Insert { at, scale, .. } => {
                    let mut np = [at[0], at[1]];
                    scale_pt(&mut np);
                    at[0] = np[0];
                    at[1] = np[1];
                    scale[0] *= fx;
                    scale[1] *= fy;
                }
                EntityPayload::Text {
                    at, align, height, ..
                } => {
                    let mut np = [at[0], at[1]];
                    scale_pt(&mut np);
                    at[0] = np[0];
                    at[1] = np[1];
                    if let Some(a) = align {
                        scale_pt(a);
                    }
                    *height *= fy;
                }
                EntityPayload::MText {
                    at,
                    rect_height,
                    width,
                    height,
                    extents_height,
                    extents_width,
                    ..
                } => {
                    if !uniform {
                        return Err("non-uniform scale not supported on MTEXT".into());
                    }
                    let mut np = [at[0], at[1]];
                    scale_pt(&mut np);
                    at[0] = np[0];
                    at[1] = np[1];
                    *width *= fx;
                    *height *= fx;
                    *extents_width *= fx;
                    *extents_height *= fx;
                    if let Some(rh) = rect_height {
                        *rh *= fx;
                    }
                }
            }
        }
        DwgEditOp::SetRadius { radius, .. } => {
            check_finite(&[*radius], "radius")?;
            if *radius <= 0.0 {
                return Err("radius must be positive".into());
            }
            match payload {
                EntityPayload::Circle { radius: r, .. } => *r = radius * unit_scale,
                _ => return Err("set_radius only applies to CIRCLE or ARC".into()),
            }
        }
        DwgEditOp::SetEndpoints { start, end, .. } => {
            check_finite(start, "start endpoint")?;
            check_finite(end, "end endpoint")?;
            match payload {
                EntityPayload::Line {
                    start: s, end: e, ..
                } => {
                    *s = [start[0] * unit_scale, start[1] * unit_scale, start[2] * unit_scale];
                    *e = [end[0] * unit_scale, end[1] * unit_scale, end[2] * unit_scale];
                }
                _ => return Err("set_endpoints only applies to LINE".into()),
            }
        }
        DwgEditOp::SetVertices {
            vertices, closed, ..
        } => {
            if vertices.len() < 2 {
                return Err("LWPOLYLINE requires at least 2 vertices".into());
            }
            match payload {
                EntityPayload::LwPolyline {
                    flags,
                    pts,
                    bulges,
                    ids,
                    widths,
                    ..
                } => {
                    let old_bulges = bulges.clone();
                    let old_widths = widths.clone();
                    let old_ids = ids.clone();
                    let mut new_pts = Vec::with_capacity(vertices.len());
                    let mut new_bulges = Vec::with_capacity(vertices.len());
                    let mut new_widths = Vec::with_capacity(vertices.len());
                    let mut new_ids = Vec::with_capacity(vertices.len());
                    for (i, vx) in vertices.iter().enumerate() {
                        check_finite(&[vx.x, vx.y], "polyline vertex")?;
                        new_pts.push([vx.x * unit_scale, vx.y * unit_scale]);
                        let b = vx
                            .bulge
                            .unwrap_or_else(|| old_bulges.get(i).copied().unwrap_or(0.0));
                        check_finite(&[b], "polyline bulge")?;
                        new_bulges.push(b);
                        let (ow_s, ow_e) = old_widths.get(i).copied().unwrap_or((0.0, 0.0));
                        let sw = vx.start_width.map_or(ow_s, |w| w * unit_scale);
                        let ew = vx.end_width.map_or(ow_e, |w| w * unit_scale);
                        check_finite(&[sw, ew], "polyline width")?;
                        new_widths.push((sw, ew));
                        new_ids.push(old_ids.get(i).copied().unwrap_or(0));
                    }
                    let has_bulge = new_bulges.iter().any(|&b| b != 0.0);
                    let has_width = new_widths.iter().any(|&(s, e)| s != 0.0 || e != 0.0);
                    *flags &= !(16 | 32);
                    if has_bulge {
                        *flags |= 16;
                        *bulges = new_bulges;
                    } else {
                        bulges.clear();
                    }
                    if has_width {
                        *flags |= 32;
                        *widths = new_widths;
                    } else {
                        widths.clear();
                    }
                    if *flags & 1024 != 0 {
                        *ids = new_ids;
                    }
                    if let Some(cl) = closed {
                        if *cl {
                            *flags |= 512;
                        } else {
                            *flags &= !512;
                        }
                    }
                    *pts = new_pts;
                }
                _ => return Err("set_vertices only applies to LWPOLYLINE".into()),
            }
        }
        DwgEditOp::SetText { text, .. } => match payload {
            EntityPayload::Text {
                value,
                text_changed,
                ..
            }
            | EntityPayload::MText {
                value,
                text_changed,
                ..
            } => {
                *value = text.clone();
                *text_changed = true;
            }
            _ => return Err("set_text only applies to TEXT or MTEXT".into()),
        },
        DwgEditOp::SetInsertPose {
            point,
            scale,
            rotation_deg,
            ..
        } => match payload {
            EntityPayload::Insert {
                at,
                scale: sc,
                rotation,
                ..
            } => {
                if let Some(p) = point {
                    check_finite(p, "insert point")?;
                    *at = [p[0] * unit_scale, p[1] * unit_scale, p[2] * unit_scale];
                }
                if let Some(s) = scale {
                    check_finite(s, "insert scale")?;
                    if s.iter().any(|&v| v == 0.0) {
                        return Err("insert scale must be non-zero".into());
                    }
                    *sc = *s;
                }
                if let Some(deg) = rotation_deg {
                    check_finite(&[*deg], "insert rotation")?;
                    *rotation = deg.to_radians();
                }
            }
            _ => return Err("set_insert_pose only applies to INSERT/MINSERT".into()),
        },
    }
    Ok(())
}

fn write_text_string_stream(
    v: Version,
    value: &str,
    extra_bits: &[bool],
) -> BitWriter {
    let mut s = BitWriter::new(v);
    s.text16(value);
    push_bool_bits(&mut s, extra_bits);
    s
}

fn encode_patched_object(
    objects: &[u8],
    v: Version,
    frame: &ParsedEntityFrame,
    payload: &EntityPayload,
    trailing_bits: &[bool],
) -> Result<Vec<u8>, String> {
    let mut data = BitWriter::new(v);
    let mut custom_strings: Option<BitWriter> = None;
    let mut copy_original_strings = false;

    match payload {
        EntityPayload::Line {
            start,
            end,
            thickness,
            extrusion,
        } => {
            let z_zero = start[2] == 0.0 && end[2] == 0.0;
            data.bit(z_zero)
                .rd(start[0])
                .dd(end[0], start[0])
                .rd(start[1])
                .dd(end[1], start[1]);
            if !z_zero {
                data.rd(start[2]).dd(end[2], start[2]);
            }
            data.bt(*thickness).be(*extrusion);
        }
        EntityPayload::Circle {
            center,
            radius,
            thickness,
            extrusion,
            angles,
        } => {
            data.bd3(*center).bd(*radius).bt(*thickness).be(*extrusion);
            if let Some((a0, a1)) = angles {
                data.bd(*a0).bd(*a1);
            }
        }
        EntityPayload::Point {
            at,
            thickness,
            extrusion,
            angle,
        } => {
            data.bd3(*at).bt(*thickness).be(*extrusion).bd(*angle);
        }
        EntityPayload::Ellipse {
            center,
            major,
            extrusion,
            ratio,
            start,
            end,
        } => {
            data.bd3(*center)
                .bd3(*major)
                .bd3(*extrusion)
                .bd(*ratio)
                .bd(*start)
                .bd(*end);
        }
        EntityPayload::LwPolyline {
            flags,
            const_width,
            elevation,
            thickness,
            normal,
            pts,
            bulges,
            ids,
            widths,
        } => {
            data.bs(*flags);
            if *flags & 4 != 0 {
                data.bd(const_width.unwrap_or(0.0));
            }
            if *flags & 8 != 0 {
                data.bd(*elevation);
            }
            if *flags & 2 != 0 {
                data.bd(*thickness);
            }
            if *flags & 1 != 0 {
                data.bd3(*normal);
            }
            data.bl(pts.len() as i32);
            if *flags & 16 != 0 {
                data.bl(bulges.len() as i32);
            }
            if v >= Version::R2010 && *flags & 1024 != 0 {
                data.bl(ids.len() as i32);
            }
            if *flags & 32 != 0 {
                data.bl(widths.len() as i32);
            }
            let mut prev = [0.0; 2];
            for (k, &p) in pts.iter().enumerate() {
                if k == 0 {
                    data.rd(p[0]).rd(p[1]);
                } else {
                    data.dd(p[0], prev[0]).dd(p[1], prev[1]);
                }
                prev = p;
            }
            if *flags & 16 != 0 {
                for &b in bulges {
                    data.bd(b);
                }
            }
            if v >= Version::R2010 && *flags & 1024 != 0 {
                for &id in ids {
                    data.bl(id);
                }
            }
            if *flags & 32 != 0 {
                for &(sw, ew) in widths {
                    data.bd(sw).bd(ew);
                }
            }
        }
        EntityPayload::Insert {
            is_minsert,
            at,
            scale,
            rotation,
            extrusion,
            has_attribs,
            owned_count,
            grid,
        } => {
            data.bd3(*at);
            let [x, y, z] = *scale;
            if *scale == [1.0; 3] {
                data.bb(3);
            } else if x == 1.0 {
                data.bb(1).dd(y, 1.0).dd(z, 1.0);
            } else if y == x && z == x {
                data.bb(2).rd(x);
            } else {
                data.bb(0).rd(x).dd(y, x).dd(z, x);
            }
            data.bd(*rotation).bd3(*extrusion).bit(*has_attribs);
            if v >= Version::R2004 && *has_attribs {
                data.bl(*owned_count);
            }
            if *is_minsert {
                let (cols, rows, cs, rs) = grid.unwrap_or((1, 1, 0.0, 0.0));
                data.bs(cols).bs(rows).bd(cs).bd(rs);
            }
        }
        EntityPayload::Text {
            at,
            align,
            extrusion,
            thickness,
            oblique,
            rotation,
            height,
            width,
            value,
            generation,
            halign,
            valign,
            text_changed,
            extra_string_bits,
        } => {
            let mut flags = 0u8;
            if at[2] == 0.0 {
                flags |= 0x01;
            }
            if align.is_none() {
                flags |= 0x02;
            }
            if *oblique == 0.0 {
                flags |= 0x04;
            }
            if *rotation == 0.0 {
                flags |= 0x08;
            }
            if *width == 1.0 {
                flags |= 0x10;
            }
            if *generation == 0 {
                flags |= 0x20;
            }
            if *halign == 0 {
                flags |= 0x40;
            }
            if *valign == 0 {
                flags |= 0x80;
            }
            data.rc(flags);
            if flags & 0x01 == 0 {
                data.rd(at[2]);
            }
            data.rd(at[0]).rd(at[1]);
            if let Some(a) = align {
                data.dd(a[0], at[0]).dd(a[1], at[1]);
            }
            data.be(*extrusion).bt(*thickness);
            if flags & 0x04 == 0 {
                data.rd(*oblique);
            }
            if flags & 0x08 == 0 {
                data.rd(*rotation);
            }
            data.rd(*height);
            if flags & 0x10 == 0 {
                data.rd(*width);
            }
            if v >= Version::R2007 {
                if *text_changed {
                    custom_strings = Some(write_text_string_stream(v, value, extra_string_bits));
                } else {
                    copy_original_strings = true;
                }
            } else {
                let encoded = mitcad_dwg::write::encode(value);
                data.bs(encoded.len() as i16).bytes(&encoded);
            }
            if flags & 0x20 == 0 {
                data.bs(*generation);
            }
            if flags & 0x40 == 0 {
                data.bs(*halign);
            }
            if flags & 0x80 == 0 {
                data.bs(*valign);
            }
        }
        EntityPayload::MText {
            at,
            extrusion,
            x_axis,
            rect_height,
            width,
            height,
            attachment,
            direction,
            extents_height,
            extents_width,
            value,
            spacing_style,
            spacing_factor,
            linespace_bit,
            bg_flags,
            bg_tail_bits,
            r2018_tail_bits,
            text_changed,
            extra_string_bits,
        } => {
            data.bd3(*at).bd3(*extrusion).bd3(*x_axis);
            if v >= Version::R2007 {
                data.bd(rect_height.unwrap_or(0.0));
            }
            data.bd(*width)
                .bd(*height)
                .bs(*attachment)
                .bs(*direction)
                .bd(*extents_height)
                .bd(*extents_width);
            if v >= Version::R2007 {
                if *text_changed {
                    custom_strings = Some(write_text_string_stream(v, value, extra_string_bits));
                } else {
                    copy_original_strings = true;
                }
            } else {
                let encoded = mitcad_dwg::write::encode(value);
                data.bs(encoded.len() as i16).bytes(&encoded);
            }
            data.bs(*spacing_style)
                .bd(*spacing_factor)
                .bit(*linespace_bit);
            if let Some(flags) = bg_flags {
                data.bl(*flags);
                push_bool_bits(&mut data, bg_tail_bits);
            }
            push_bool_bits(&mut data, r2018_tail_bits);
        }
    }

    // Preserve any unparsed trailing bits in the object data stream verbatim.
    if !matches!(payload, EntityPayload::MText { .. }) {
        push_bool_bits(&mut data, trailing_bits);
    }

    // Reassemble the full framed object: type_code + [RL endbit] + raw prefix/common
    // + new geometry data + [string stream for R2007+] + exact original handle stream.
    let mut head = BitWriter::new(v);
    head.ot(frame.type_code);

    let mut after = BitWriter::new(v);
    copy_bits(objects, frame.after_rl_bit, frame.common_end_bit, &mut after);

    if v >= Version::R2007 {
        if let Some(ss) = custom_strings {
            if ss.len > 0 {
                data.append(&ss);
                let size = ss.len;
                if size >= 0x8000 {
                    data.rs((size >> 15) as u16)
                        .rs((size & 0x7fff) as u16 | 0x8000);
                } else {
                    data.rs(size as u16);
                }
                data.bit(true);
            } else {
                data.bit(false);
            }
        } else if copy_original_strings || frame.strings_range_bit.is_some() {
            // Copy original string stream bits + size trailer + flag bit verbatim.
            if let Some((st, _)) = frame.strings_range_bit {
                copy_bits(objects, st, frame.handles_start_bit, &mut data);
            } else {
                data.bit(false);
            }
        } else {
            data.bit(false);
        }
    }

    let has_rl = v <= Version::R2007;
    let endbit = head.len + after.len + data.len + if has_rl { 32 } else { 0 };
    let mut all = head;
    if has_rl {
        all.rl(endbit as u32);
    }
    all.append(&after);
    all.append(&data);
    // Advance past exact entity-specific handles so stale original alignment
    // padding bits (1..7 bits) are NEVER appended before `all.align()` (which
    // would otherwise create 8..14 trailing bits that strict ODA reads as an
    // extra bogus handle).
    let mut hr = BitReader::at(objects, v, frame.handles_common_end_bit, frame.span.end * 8);
    let extra_handle_count = match payload {
        EntityPayload::Line { .. }
        | EntityPayload::Circle { .. }
        | EntityPayload::Point { .. }
        | EntityPayload::Ellipse { .. }
        | EntityPayload::LwPolyline { .. } => 0usize,
        EntityPayload::Text { .. } => 1,
        EntityPayload::MText { r2018_tail_bits, .. } => {
            if v >= Version::R2018 && r2018_tail_bits.first().copied().unwrap_or(false) {
                2
            } else {
                1
            }
        }
        EntityPayload::Insert {
            has_attribs,
            owned_count,
            ..
        } => {
            if !*has_attribs {
                1
            } else if v >= Version::R2004 {
                1 + usize::try_from(*owned_count).unwrap_or(0) + 1
            } else {
                1 + 2 + 1
            }
        }
    };
    for _ in 0..extra_handle_count {
        if hr.remaining() < 8 {
            return Err("truncated entity handle stream".into());
        }
        hr.handle(frame.handle).map_err(|e| e.to_string())?;
    }
    let exact_handles_end_bit = hr.position();
    copy_bits(objects, frame.handles_start_bit, exact_handles_end_bit, &mut all);
    all.align();
    // In R2010+, handle_bits is measured from the byte-aligned end of the
    // object body back to `endbit` (matching `fixture::ObjectWriter::finish`).
    let handle_stream_bits = all.len - endbit;

    let mut out = Vec::with_capacity(all.data.len() + 12);
    write_modular_short(&mut out, all.data.len() as u64);
    if v >= Version::R2010 {
        write_modular_char(&mut out, handle_stream_bits as u64);
    }
    out.extend_from_slice(&all.data);
    let crc = crc16(0xc0c1, &out);
    out.extend_from_slice(&crc.to_le_bytes());
    Ok(out)
}

fn repack_r2000(
    file: &[u8],
    splices: &[(usize, usize, Vec<u8>)], // sorted ascending by start, non-overlapping
    orig_map: &BTreeMap<u64, u64>,
    edited_new_starts: &mut BTreeMap<u64, usize>,
) -> Result<(Vec<u8>, isize, isize), String> {
    if file.len() < 0x19 {
        return Err("truncated R2000 header".into());
    }
    let count = u32::from_le_bytes(file[0x15..0x19].try_into().unwrap()) as usize;
    if count > 16 {
        return Err("invalid R2000 locator count".into());
    }
    let crc_at = 0x19 + count * 9;
    if file.len() < crc_at + 2 {
        return Err("truncated R2000 locators".into());
    }
    let orig_crc = u16::from_le_bytes([file[crc_at], file[crc_at + 1]]);
    let crc_mask = orig_crc ^ crc16(0, &file[..crc_at]);

    let mut locators = Vec::<(u8, usize, usize)>::with_capacity(count);
    let mut handles_idx = None;
    for i in 0..count {
        let off = 0x19 + i * 9;
        let num = file[off];
        let seeker = u32::from_le_bytes(file[off + 1..off + 5].try_into().unwrap()) as usize;
        let size = u32::from_le_bytes(file[off + 5..off + 9].try_into().unwrap()) as usize;
        if num == 2 {
            handles_idx = Some(i);
        }
        locators.push((num, seeker, size));
    }
    let h_idx = handles_idx.ok_or("missing R2000 object map locator")?;
    let (_, orig_h_seeker, orig_h_size) = locators[h_idx];

    // Verify no edit splice overlaps any locator section.
    for &(s, e, _) in splices {
        for &(_, l_seek, l_sz) in &locators {
            if l_sz > 0 && s < l_seek + l_sz && e > l_seek {
                return Err("object splice overlaps R2000 section locator".into());
            }
        }
    }

    // Splice objects first in a single forward pass.
    let mut obj_buf = Vec::with_capacity(file.len());
    let mut cursor = 0usize;
    let mut cum_delta = 0isize;
    for (s, e, new_bytes) in splices {
        obj_buf.extend_from_slice(&file[cursor..*s]);
        obj_buf.extend_from_slice(new_bytes);
        cursor = *e;
        cum_delta += new_bytes.len() as isize - (*e - *s) as isize;
    }
    obj_buf.extend_from_slice(&file[cursor..]);
    let objects_delta = cum_delta;

    // Shift locators and preview pointer after object splices.
    let shift_pos = |pos: usize, edits: &[(usize, usize, isize)]| -> usize {
        let mut p = pos as isize;
        for &(s, e, d) in edits {
            if pos >= e {
                p += d;
            } else if pos > s {
                p = pos as isize;
            }
        }
        p as usize
    };
    let obj_edits: Vec<(usize, usize, isize)> = splices
        .iter()
        .map(|(s, e, b)| (*s, *e, b.len() as isize - (*e - *s) as isize))
        .collect();

    let mut preview_at = u32::from_le_bytes(file[0x0d..0x11].try_into().unwrap()) as usize;
    if preview_at > 0 {
        preview_at = shift_pos(preview_at, &obj_edits);
    }
    for (_, seeker, sz) in &mut locators {
        if *sz > 0 {
            *seeker = shift_pos(*seeker, &obj_edits);
        }
    }

    // Shift every handle offset in objmap by all preceding splices.
    let mut shifted_map = BTreeMap::new();
    for (&h, &orig_off) in orig_map {
        let new_off = shift_pos(orig_off as usize, &obj_edits);
        shifted_map.insert(h, new_off as u64);
    }
    for (_, off) in edited_new_starts.iter_mut() {
        *off = shift_pos(*off, &obj_edits);
    }

    // Encode new AcDb:Handles and splice it at locators[h_idx].1; iterate in case
    // handles section sits before some object (rare, converges immediately).
    let mut h_seeker = locators[h_idx].1;
    let mut h_old_size = orig_h_size;
    let mut new_h_bytes = objmap::write(&shifted_map);
    let mut handles_delta = new_h_bytes.len() as isize - h_old_size as isize;
    if shifted_map.values().any(|&loc| loc as usize >= h_seeker + h_old_size) && handles_delta != 0 {
        for _ in 0..4 {
            let next_map: BTreeMap<u64, u64> = shifted_map
                .iter()
                .map(|(&h, &loc)| {
                    let l = loc as usize;
                    let nl = if l >= h_seeker + h_old_size {
                        (l as isize + handles_delta) as u64
                    } else {
                        loc
                    };
                    (h, nl)
                })
                .collect();
            let cand = objmap::write(&next_map);
            let cand_delta = cand.len() as isize - orig_h_size as isize;
            if cand_delta == handles_delta {
                new_h_bytes = cand;
                break;
            }
            new_h_bytes = cand;
            handles_delta = cand_delta;
        }
        // Shift edited_new_starts and locators/preview if after handles section.
        let h_end = h_seeker + h_old_size;
        for (_, off) in edited_new_starts.iter_mut() {
            if *off >= h_end {
                *off = (*off as isize + handles_delta) as usize;
            }
        }
        for (i, (_, seeker, sz)) in locators.iter_mut().enumerate() {
            if i != h_idx && *sz > 0 && *seeker >= h_end {
                *seeker = (*seeker as isize + handles_delta) as usize;
            }
        }
        if preview_at >= h_end {
            preview_at = (preview_at as isize + handles_delta) as usize;
        }
    } else {
        let h_end = h_seeker + h_old_size;
        for (i, (_, seeker, sz)) in locators.iter_mut().enumerate() {
            if i != h_idx && *sz > 0 && *seeker >= h_end {
                *seeker = (*seeker as isize + handles_delta) as usize;
            }
        }
        if preview_at >= h_end {
            preview_at = (preview_at as isize + handles_delta) as usize;
        }
    }

    let _ = orig_h_seeker;
    let h_end = h_seeker + h_old_size;
    let _ = &mut h_old_size;
    locators[h_idx].2 = new_h_bytes.len();
    obj_buf.splice(h_seeker..h_end, new_h_bytes);

    // Update preview pointer, optional R2000 SecondHeader, section locators, and header CRC16.
    update_r2000_second_header(&mut obj_buf, &file, &mut locators, &mut preview_at)?;
    obj_buf[0x0d..0x11].copy_from_slice(&(preview_at as u32).to_le_bytes());
    for (i, (num, seeker, sz)) in locators.iter().enumerate() {
        let off = 0x19 + i * 9;
        obj_buf[off] = *num;
        obj_buf[off + 1..off + 5].copy_from_slice(&(*seeker as u32).to_le_bytes());
        obj_buf[off + 5..off + 9].copy_from_slice(&(*sz as u32).to_le_bytes());
    }
    let new_crc = crc16(0, &obj_buf[..crc_at]) ^ crc_mask;
    obj_buf[crc_at..crc_at + 2].copy_from_slice(&new_crc.to_le_bytes());
    let _ = &mut h_seeker;

    Ok((obj_buf, objects_delta, handles_delta))
}

const R2000_SEC2_START: [u8; 16] = [
    0xd4, 0x7b, 0x21, 0xce, 0x28, 0x93, 0x9f, 0xbf, 0x53, 0x24, 0x40, 0x09, 0x12, 0x3c, 0xaa, 0x01,
];
const R2000_SEC2_END: [u8; 16] = [
    0x2b, 0x84, 0xde, 0x31, 0xd7, 0x6c, 0x60, 0x40, 0xac, 0xdb, 0xbf, 0xf6, 0xed, 0xc3, 0x55, 0xfe,
];

fn update_r2000_second_header(
    obj_buf: &mut Vec<u8>,
    orig_file: &[u8],
    new_locators: &mut [(u8, usize, usize)],
    preview_at: &mut usize,
) -> Result<(), String> {
    // Only act if the original file actually carries an intact R2000 SecondHeader.
    let Some(orig_idx) = orig_file
        .windows(16)
        .rposition(|w| w == R2000_SEC2_START)
    else {
        return Ok(());
    };
    let Some(orig_size_bytes) = orig_file.get(orig_idx + 16..orig_idx + 20) else {
        return Ok(());
    };
    let orig_size = u32::from_le_bytes(orig_size_bytes.try_into().unwrap()) as usize;
    if orig_size < 32
        || orig_idx + 16 + orig_size + 16 > orig_file.len()
        || orig_file[orig_idx + 16 + orig_size..orig_idx + 16 + orig_size + 16] != R2000_SEC2_END
    {
        return Ok(());
    }
    let orig_body = &orig_file[orig_idx + 16..orig_idx + 16 + orig_size];
    let crc_off = orig_size - 10;
    let stored_crc = u16::from_le_bytes([orig_body[crc_off], orig_body[crc_off + 1]]);
    if crc16(0xc0c1, &orig_body[..crc_off]) != stored_crc {
        return Ok(());
    }
    // Locate the SecondHeader in obj_buf (may have shifted due to object/handles splices).
    let Some(new_idx) = obj_buf
        .windows(16)
        .rposition(|w| w == R2000_SEC2_START)
    else {
        return Err("R2000 SecondHeader disappeared during repack".into());
    };
    if new_idx + 16 + orig_size + 16 > obj_buf.len()
        || obj_buf[new_idx + 16 + orig_size..new_idx + 16 + orig_size + 16] != R2000_SEC2_END
    {
        return Err("R2000 SecondHeader bounds drifted during repack".into());
    }

    // Parse original locator table from the file header so we can verify an exact match.
    let lcount = u32::from_le_bytes(orig_file[0x15..0x19].try_into().unwrap()) as usize;
    let mut orig_locs = BTreeMap::<u8, (usize, usize)>::new();
    for i in 0..lcount {
        let off = 0x19 + i * 9;
        let num = orig_file[off];
        let seek = u32::from_le_bytes(orig_file[off + 1..off + 5].try_into().unwrap()) as usize;
        let sz = u32::from_le_bytes(orig_file[off + 5..off + 9].try_into().unwrap()) as usize;
        orig_locs.insert(num, (seek, sz));
    }
    let new_locs: BTreeMap<u8, (usize, usize)> = new_locators
        .iter()
        .map(|&(n, s, z)| (n, (s, z)))
        .collect();

    // Verify BL file_offset immediately after RL size.
    let mut r0 = BitReader::at(orig_body, Version::R2000, 32, crc_off * 8);
    let addr = r0.bl().map_err(|e| e.to_string())? as usize;
    if addr != orig_idx {
        return Err("R2000 SecondHeader self-offset mismatch".into());
    }
    let after_addr_bit = r0.position();

    // Find the exact (RC count, (RC recno, BL seeker, BL size)*count) bit span.
    let mut found: Option<(usize, usize, Vec<(u8, usize, usize)>)> = None;
    let search_end = (crc_off * 8).min(360);
    for start_bit in (after_addr_bit..search_end).step_by(1) {
        let mut r = BitReader::at(orig_body, Version::R2000, start_bit, crc_off * 8);
        let Ok(cnt) = r.rc() else { continue };
        if cnt as usize != lcount {
            continue;
        }
        let mut ok = true;
        let mut recs = Vec::with_capacity(cnt as usize);
        for _ in 0..cnt {
            let (Ok(num), Ok(sk), Ok(sz)) = (r.rc(), r.bl(), r.bl()) else {
                ok = false;
                break;
            };
            let sk = sk as u32 as usize;
            let sz = sz as u32 as usize;
            let Some(&(osk, osz)) = orig_locs.get(&num) else {
                ok = false;
                break;
            };
            // AutoCAD leaves template/unused entries as (0, 0) in SecondHeader.
            if (sk != osk || sz != osz) && !(sk == 0 && sz == 0) {
                ok = false;
                break;
            }
            recs.push((num, sk, sz));
        }
        if ok && recs.len() == lcount {
            found = Some((start_bit + 8, r.position(), recs));
            break;
        }
    }
    let Some((recs_start_bit, recs_end_bit, orig_recs)) = found else {
        return Err("could not locate section table in R2000 SecondHeader".into());
    };

    // Rebuild body: RL placeholder + updated BL(new_idx) + raw middle + updated recs + raw tail.
    let mut bw = BitWriter::new(Version::R2000);
    bw.rl(0);
    bw.bl(new_idx as i32);
    copy_bits(orig_body, after_addr_bit, recs_start_bit, &mut bw);
    for (num, old_sk, old_sz) in orig_recs {
        bw.rc(num);
        if old_sk == 0 && old_sz == 0 {
            bw.bl(0).bl(0);
        } else {
            let (nsk, nsz) = new_locs[&num];
            bw.bl(nsk as i32).bl(nsz as i32);
        }
    }
    copy_bits(orig_body, recs_end_bit, crc_off * 8, &mut bw);
    bw.align();
    let new_crc_off = bw.data.len();
    let new_size = new_crc_off + 10;
    let mut new_body = bw.data;
    new_body.resize(new_size, 0);
    new_body[0..4].copy_from_slice(&(new_size as u32).to_le_bytes());
    // Copy the 8-byte trailer after CRC16 verbatim.
    new_body[new_crc_off + 2..new_size].copy_from_slice(&orig_body[crc_off + 2..orig_size]);
    let new_crc = crc16(0xc0c1, &new_body[..new_crc_off]);
    new_body[new_crc_off..new_crc_off + 2].copy_from_slice(&new_crc.to_le_bytes());

    let sec2_delta = new_size as isize - orig_size as isize;
    let old_sec2_end = new_idx + 16 + orig_size;
    obj_buf.splice(new_idx + 16..old_sec2_end, new_body);
    if sec2_delta != 0 {
        if *preview_at >= old_sec2_end {
            *preview_at = (*preview_at as isize + sec2_delta) as usize;
        }
        for (_, s, z) in new_locators.iter_mut() {
            if *z > 0 && *s >= old_sec2_end {
                *s = (*s as isize + sec2_delta) as usize;
            }
        }
    }
    Ok(())
}

/// Performs atomic, variable-length multi-entity surgical edits on a DWG file
/// (R2000, R2004, R2007, R2010, R2013, R2018), returning the patched bytes,
/// structured report, and exact byte-delta undo runs.
pub fn patch_dwg_entities(
    file: &[u8],
    ops: &[DwgEditOp],
    units: DwgEditUnits,
) -> Result<DwgPatchResult, String> {
    if file.is_empty() || file.len() > MAX_DWG_EDIT_BYTES {
        return Err("DWG input empty or exceeds 32 MiB surgical edit limit".into());
    }
    if ops.is_empty() {
        return Err("no edit operations provided".into());
    }
    let v = container::version_of(file).map_err(|e| e.to_string())?;
    if v < Version::R2000 {
        return Err(format!("unsupported DWG version {} for surgical edit", v.name()));
    }
    if v >= Version::R2004 && file.get(24..28) != Some(&[0u8; 4]) {
        return Err("encrypted or security-flagged DWG refused".into());
    }

    let (_, sections) = container::read(file).map_err(|e| e.to_string())?;
    let objects = &sections.objects;
    let map = objmap::read(&sections.handles).map_err(|e| e.to_string())?;
    let classes = classes::read(&sections.classes, v, sections.maintenance).unwrap_or_default();

    let unit_scale = match units {
        DwgEditUnits::Drawing => 1.0,
        DwgEditUnits::Mm => {
            let hdr = mitcad_dwg::header::read(&sections.header, v, sections.maintenance)
                .map_err(|e| format!("failed to read header units: {e}"))?;
            let mm = hdr
                .insunits
                .and_then(|c| mitcad_dwg::Units::from_code(i32::from(c)))
                .and_then(mitcad_dwg::Units::millimeters)
                .ok_or("drawing declares no $INSUNITS for mm edit")?;
            1.0 / mm
        }
    };

    // Group ops by target handle while preserving op order.
    let mut ops_by_handle = BTreeMap::<u64, Vec<&DwgEditOp>>::new();
    for op in ops {
        let h = parse_handle_hex(op.handle_str())?;
        ops_by_handle.entry(h).or_default().push(op);
    }

    // Validate handle uniqueness across object offsets (detect corrupt aliased maps).
    let mut seen_target_offsets = BTreeSet::<usize>::new();
    struct PlannedPatch {
        handle: u64,
        start: usize,
        crc_end: usize,
        new_obj: Vec<u8>,
        entity_type: String,
        space: String,
        layer: String,
        ops_applied: Vec<String>,
    }
    let mut planned = Vec::<PlannedPatch>::with_capacity(ops_by_handle.len());

    // Pre-collect sorted (offset, handle) pairs to verify zero overlap against target spans.
    let all_offsets: Vec<(u64, u64)> = map.iter().map(|(&h, &o)| (o, h)).collect();

    for (&handle, handle_ops) in &ops_by_handle {
        let off = usize::try_from(
            *map.get(&handle)
                .ok_or_else(|| format!("unknown handle {handle:X}"))?,
        )
        .map_err(|e| e.to_string())?;
        if !seen_target_offsets.insert(off) {
            return Err(format!("duplicate offset for handle {handle:X}"));
        }
        let frame = parse_entity_frame(objects, off, v, &classes, handle)?;
        // Fail closed on overlapping object map entries.
        if all_offsets.iter().any(|&(o, oh)| {
            oh != handle && (frame.span.start as u64..frame.span.crc_end as u64).contains(&o)
        }) {
            return Err(format!("overlapping object map entry inside handle {handle:X}"));
        }
        // Fail closed on locked, frozen, or xref layers.
        let layer_info = read_layer_info(objects, &map, v, &classes, frame.layer)?;
        if layer_info.locked
            || layer_info.frozen
            || layer_info.frozen_new
            || layer_info.name.contains('|')
        {
            return Err(format!(
                "refusing edit on protected/xref layer '{}' (handle {handle:X})",
                layer_info.name
            ));
        }
        let space = match frame.entmode {
            2 => "Model".to_string(),
            1 => "Paper".to_string(),
            0 => {
                let (bname, is_xref) = read_block_record_info(objects, &map, v, frame.owner)?;
                if is_xref || bname.contains('|') {
                    return Err(format!(
                        "refusing edit inside xref block '{bname}' (handle {handle:X})"
                    ));
                }
                format!("Block:{bname}")
            }
            other => return Err(format!("unsupported entmode {other} on handle {handle:X}")),
        };

        let (mut payload, trailing) = read_payload(objects, v, &frame)?;
        let mut ops_applied = Vec::with_capacity(handle_ops.len());
        for op in handle_ops {
            apply_op_to_payload(&mut payload, op, unit_scale)?;
            ops_applied.push(op.op_name().to_string());
        }
        let new_obj = encode_patched_object(objects, v, &frame, &payload, &trailing)?;
        planned.push(PlannedPatch {
            handle,
            start: frame.span.start,
            crc_end: frame.span.crc_end,
            new_obj,
            entity_type: frame.type_name,
            space,
            layer: layer_info.name,
            ops_applied,
        });
    }

    // Sort patches by byte offset ascending and reject overlapping edit spans.
    planned.sort_by_key(|p| p.start);
    for pair in planned.windows(2) {
        if pair[0].crc_end > pair[1].start {
            return Err("overlapping target object spans".into());
        }
    }

    let first_edit_start = planned[0].start;
    let shifted_handle_count = map
        .values()
        .filter(|&&off| (off as usize) >= planned[0].crc_end)
        .count();

    let mut edited_new_starts = BTreeMap::<u64, usize>::new();
    for p in &planned {
        edited_new_starts.insert(p.handle, p.start);
    }

    let (out_bytes, objects_delta, handles_delta) = if v == Version::R2000 {
        let splices: Vec<(usize, usize, Vec<u8>)> = planned
            .iter()
            .map(|p| (p.start, p.crc_end, p.new_obj.clone()))
            .collect();
        repack_r2000(file, &splices, &map, &mut edited_new_starts)?
    } else {
        // Splice objects stream in a single linear forward pass; preserve every untouched byte verbatim.
        let mut new_objects = Vec::with_capacity(objects.len() + 256);
        let mut cursor = 0usize;
        let mut cum_delta = 0isize;
        let mut edits = Vec::<(usize, usize, isize)>::with_capacity(planned.len());
        for p in &planned {
            new_objects.extend_from_slice(&objects[cursor..p.start]);
            edited_new_starts.insert(p.handle, new_objects.len());
            new_objects.extend_from_slice(&p.new_obj);
            let d = p.new_obj.len() as isize - (p.crc_end - p.start) as isize;
            edits.push((p.start, p.crc_end, d));
            cum_delta += d;
            cursor = p.crc_end;
        }
        new_objects.extend_from_slice(&objects[cursor..]);

        // Shift every handle offset after each splice (regardless of handle numeric order).
        let mut shifted_map = BTreeMap::new();
        for (&h, &orig_off) in &map {
            let mut off = orig_off as isize;
            for &(s, e, d) in &edits {
                if (orig_off as usize) >= e {
                    off += d;
                } else {
                    let _ = s;
                }
            }
            shifted_map.insert(h, off as u64);
        }
        let new_handles = objmap::write(&shifted_map);
        let handles_delta = new_handles.len() as isize - sections.handles.len() as isize;
        let _ = first_edit_start;

        let repacked = if v == Version::R2007 {
            mitcad_dwg::r2007::repack_sections(file, &new_objects, &new_handles)
                .map_err(|e| e.to_string())?
        } else {
            crate::dwg_pages::repack_sections(file, &new_objects, &new_handles)?
        };
        (repacked, cum_delta, handles_delta)
    };

    // Final container + object map integrity check.
    let (v_after, after_sec) = container::read(&out_bytes).map_err(|e| e.to_string())?;
    if v_after != v {
        return Err("DWG version changed after patch".into());
    }
    let after_map = objmap::read(&after_sec.handles).map_err(|e| e.to_string())?;
    if after_map.len() != map.len() {
        return Err("object map entry count changed after patch".into());
    }
    // Verify every untouched object's raw bytes remain bit-exact!
    for (&h, &orig_off) in &map {
        if ops_by_handle.contains_key(&h) {
            continue;
        }
        let new_off = *after_map
            .get(&h)
            .ok_or_else(|| format!("handle {h:X} missing after patch"))? as usize;
        let orig_sp = locate_object(objects, orig_off as usize, v)?;
        let new_sp = locate_object(&after_sec.objects, new_off, v)?;
        if objects[orig_sp.start..orig_sp.crc_end] != after_sec.objects[new_sp.start..new_sp.crc_end] {
            return Err(format!("untouched object {h:X} drifted after patch"));
        }
    }

    let undo = compute_undo_delta(file, &out_bytes);
    // Self-verify undo restores exact original file SHA-256.
    let restored = apply_undo_delta(&out_bytes, &undo)?;
    if restored != file {
        return Err("undo self-verification failed".into());
    }

    let edited_entities: Vec<EditedEntityReport> = planned
        .into_iter()
        .map(|p| EditedEntityReport {
            handle: format!("{:X}", p.handle),
            entity_type: p.entity_type,
            space: p.space,
            layer: p.layer,
            old_object_offset: p.start,
            new_object_offset: edited_new_starts.get(&p.handle).copied().unwrap_or(p.start),
            old_object_bytes: p.crc_end - p.start,
            new_object_bytes: p.new_obj.len(),
            ops_applied: p.ops_applied,
        })
        .collect();

    let report = DwgPatchReport {
        version: v.id().to_string(),
        before_bytes: file.len(),
        after_bytes: out_bytes.len(),
        before_sha256: undo.before_sha256.clone(),
        after_sha256: undo.after_sha256.clone(),
        untouched_objects: map.len() - ops_by_handle.len(),
        shifted_handle_count,
        objects_section_delta_bytes: objects_delta,
        handles_section_delta_bytes: handles_delta,
        edited_entities,
        warnings: vec![
            "dimensions, associative references, extents, thumbnails, and signatures are not regenerated".into(),
        ],
    };

    Ok(DwgPatchResult {
        bytes: out_bytes,
        report,
        undo,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use mitcad_drafting::{
        dwg,
        dxf::{self, WriteOptions},
        entity::EntityKind,
        space::Drafting,
    };

    fn synthetic_doc(locked_layer: bool, frozen_layer: bool) -> Drafting {
        let layer_flags = if locked_layer {
            4
        } else if frozen_layer {
            1
        } else {
            0
        };
        let layer_name = if locked_layer {
            "LOCKED"
        } else if frozen_layer {
            "FROZEN"
        } else {
            "WORK"
        };
        let dxf = format!(
            "0\nSECTION\n2\nHEADER\n9\n$ACADVER\n1\nAC1015\n9\n$INSUNITS\n70\n4\n0\nENDSEC\n\
0\nSECTION\n2\nTABLES\n0\nTABLE\n2\nLAYER\n70\n2\n\
0\nLAYER\n2\n0\n70\n0\n62\n7\n6\nContinuous\n\
0\nLAYER\n2\n{layer_name}\n70\n{layer_flags}\n62\n3\n6\nContinuous\n\
0\nENDTAB\n0\nENDSEC\n\
0\nSECTION\n2\nENTITIES\n\
0\nLINE\n8\n{layer_name}\n10\n0\n20\n0\n11\n50\n21\n0\n\
0\nCIRCLE\n8\n{layer_name}\n10\n10\n20\n10\n40\n5\n\
0\nLWPOLYLINE\n8\n{layer_name}\n90\n3\n70\n1\n10\n0\n20\n0\n40\n0.2\n41\n0.4\n42\n0.5\n10\n20\n20\n0\n10\n20\n20\n10\n42\n-0.25\n\
0\nTEXT\n8\n{layer_name}\n10\n5\n20\n25\n40\n3.5\n1\nORIG\n\
0\nMTEXT\n8\n{layer_name}\n10\n5\n20\n35\n40\n2.5\n41\n80\n1\nMTEXT_ORIG\n\
0\nENDSEC\n0\nEOF\n"
        );
        dxf::read(dxf.as_bytes()).unwrap().drafting
    }

    #[test]
    fn multipage_growth_and_undo_across_all_versions() {
        let doc = synthetic_doc(false, false);
        let big_verts: Vec<LwPolyVertexPatch> = (0..1800)
            .map(|i| LwPolyVertexPatch {
                x: i as f64 * 1.5,
                y: (i as f64 * 0.1).sin() * 10.0,
                bulge: Some(if i % 5 == 0 { 0.25 } else { 0.0 }),
                start_width: Some(0.1),
                end_width: Some(0.2),
            })
            .collect();

        for ver in [
            Version::R2000,
            Version::R2004,
            Version::R2007,
            Version::R2010,
            Version::R2013,
            Version::R2018,
        ] {
            let written = dwg::write(&doc, &WriteOptions::default(), Some(ver)).unwrap();
            let orig = written.bytes;
            let read0 = dwg::read(&orig).unwrap();
            let mut line_h = None;
            let mut poly_h = None;
            let mut text_h = None;
            let mut circle_h = None;
            for e in read0.dxf.drafting.model.iter() {
                match e.kind {
                    EntityKind::Line(_) => line_h = Some(e.handle.hex()),
                    EntityKind::Polyline(_) => poly_h = Some(e.handle.hex()),
                    EntityKind::Text(_) => text_h = Some(e.handle.hex()),
                    EntityKind::Circle(_) => circle_h = Some(e.handle.hex()),
                    _ => {}
                }
            }
            let ops = vec![
                DwgEditOp::Translate {
                    handle: line_h.unwrap(),
                    dx: 10.0,
                    dy: -5.0,
                    dz: 0.0,
                },
                DwgEditOp::SetRadius {
                    handle: circle_h.unwrap(),
                    radius: 12.5,
                },
                DwgEditOp::SetVertices {
                    handle: poly_h.unwrap(),
                    vertices: big_verts.clone(),
                    closed: Some(true),
                },
                DwgEditOp::SetText {
                    handle: text_h.unwrap(),
                    text: "MULTIPAGE_GROWTH_OK".into(),
                },
            ];
            let res = patch_dwg_entities(&orig, &ops, DwgEditUnits::Drawing)
                .unwrap_or_else(|e| panic!("{} failed: {e}", ver.name()));
            // Confirm objects section genuinely grew past a 0x7400 (29,696-byte) page boundary.
            assert!(
                res.report.objects_section_delta_bytes > 30_000,
                "{}: expected >30KB growth, got {}",
                ver.name(),
                res.report.objects_section_delta_bytes
            );
            let read1 = dwg::read(&res.bytes).unwrap();
            assert_eq!(read1.dxf.drafting.model.len(), read0.dxf.drafting.model.len());
            let restored = apply_undo_delta(&res.bytes, &res.undo).unwrap();
            assert_eq!(restored, orig, "{}: undo did not restore original bytes", ver.name());

            // Fail-closed: encrypted security flag rejected on R2004+.
            if ver >= Version::R2004 {
                let mut enc = orig.clone();
                enc[24] = 1;
                assert!(patch_dwg_entities(&enc, &ops[..1], DwgEditUnits::Drawing).is_err());
            }
            // Fail-closed: unknown handle and zero translate rejected.
            assert!(
                patch_dwg_entities(
                    &orig,
                    &[DwgEditOp::Translate { handle: "FFFFFF".into(), dx: 1.0, dy: 0.0, dz: 0.0 }],
                    DwgEditUnits::Drawing,
                )
                .is_err()
            );
            assert!(
                patch_dwg_entities(
                    &orig,
                    &[DwgEditOp::Translate { handle: ops[0].handle_str().into(), dx: 0.0, dy: 0.0, dz: 0.0 }],
                    DwgEditUnits::Drawing,
                )
                .is_err()
            );
        }
    }

    #[test]
    fn fails_closed_on_locked_and_frozen_layers() {
        for (locked, frozen) in [(true, false), (false, true)] {
            let doc = synthetic_doc(locked, frozen);
            let written = dwg::write(&doc, &WriteOptions::default(), Some(Version::R2018)).unwrap();
            let read = dwg::read(&written.bytes).unwrap();
            let h = read
                .dxf
                .drafting
                .model
                .iter()
                .find(|e| matches!(e.kind, EntityKind::Line(_)))
                .unwrap()
                .handle
                .hex();
            let err = patch_dwg_entities(
                &written.bytes,
                &[DwgEditOp::Translate { handle: h, dx: 1.0, dy: 0.0, dz: 0.0 }],
                DwgEditUnits::Drawing,
            )
            .unwrap_err();
            assert!(err.contains("protected/xref"), "unexpected err: {err}");
        }
    }
}
