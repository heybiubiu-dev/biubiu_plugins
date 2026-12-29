// SPDX-License-Identifier: MIT
//! Biubiu: fixed-size AC1021 edit, not a reconstructed drawing. Retain every
//! unrelated page and map entry; refresh both copies of edited metadata.
use super::*;
use std::collections::BTreeSet;
use std::ops::Range;

fn literals(stored: &[u8], plain: &[u8]) -> Result<Vec<u8>, DwgError> {
    if stored.len() == plain.len() {
        return Ok(plain.to_vec());
    }
    let mut out = stored.to_vec();
    decode_with_literals(stored, plain.len(), &mut Vec::new(), |src, dest, n| {
        let mut run = Vec::with_capacity(n);
        store_literals(&plain[dest..dest + n], &mut run);
        out[src..src + n].copy_from_slice(&run);
    })?;
    if decompress(&out, plain.len())? != plain {
        return Err(corrupt("R2007 edit affects a back-reference"));
    }
    Ok(out)
}

fn codewords(
    bytes: &mut [u8],
    code: &Code,
    update: impl FnOnce(&mut Vec<u8>) -> Result<(), DwgError>,
) -> Result<(), DwgError> {
    let mut words = rs_data(bytes, bytes.len() / 255, code.k, true)?;
    if code.encode(&words) != bytes {
        return Err(corrupt("R2007 page parity mismatch"));
    }
    update(&mut words)?;
    let coded = code.encode(&words);
    bytes
        .get_mut(..coded.len())
        .ok_or_else(|| corrupt("coded page overflow"))?
        .copy_from_slice(&coded);
    Ok(())
}

fn repeated(words: &mut [u8], old: &[u8], new: &[u8], count: usize) -> Result<(), DwgError> {
    if old.is_empty() || old.len() != new.len() || count == 0 {
        return Err(corrupt("invalid repeated unit"));
    }
    for i in 0..count {
        let start = i * round_up(old.len(), 8);
        let unit = words
            .get_mut(start..start + old.len())
            .ok_or_else(|| corrupt("missing repeated unit"))?;
        if unit != old {
            return Err(corrupt("inconsistent repeated unit"));
        }
        unit.copy_from_slice(new);
    }
    Ok(())
}

fn object_entry(map: &[u8], span: Range<usize>) -> Result<usize, DwgError> {
    let mut at = 0;
    let mut hit = None;
    let mut budget = 64usize * 1024 * 1024;
    while at + 64 <= map.len() {
        let len = usize::try_from(u64_at(map, at + 32)?).map_err(|_| corrupt("bad name length"))?;
        let count =
            usize::try_from(u64_at(map, at + 56)?).map_err(|_| corrupt("bad page count"))?;
        let encoded = u64_at(map, at + 48)?;
        let encrypted = u64_at(map, at + 16)?;
        at += 64;
        if len > map.len() - at || count > (map.len() - at - len) / 56 {
            return Err(corrupt("short section map"));
        }
        // Validate *all* entries before calling the writer's strict verifier.
        // Even unused sections must fit the 32-bit Worker address space.
        for i in 0..count {
            let e = at + len + 56 * i;
            let size = usize::try_from(u64_at(map, e + 24)?).map_err(|_| corrupt("page size"))?;
            let packed = u64_at(map, e + 32)?;
            if size > 1024 * 1024 || packed > 1024 * 1024 {
                return Err(corrupt("oversized page"));
            }
            budget = budget
                .checked_sub(size.max(packed as usize))
                .ok_or_else(|| corrupt("page budget"))?;
        }
        let name = map[at..at + len]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|b| u16::from_le_bytes(*b))
            .take_while(|&c| c != 0);
        at += len;
        if name.eq(container::OBJECTS.encode_utf16()) {
            if encoded != 4 || encrypted != 0 {
                return Err(corrupt("unsupported object section"));
            }
            for i in 0..count {
                let entry = at + 56 * i;
                let origin = u64_at(map, entry)?;
                if origin <= span.start as u64
                    && origin.saturating_add(u64_at(map, entry + 24)?) >= span.end as u64
                {
                    if hit.replace(entry).is_some() {
                        return Err(corrupt("ambiguous object page"));
                    }
                }
            }
        }
        at += count * 56;
    }
    hit.ok_or_else(|| corrupt("record spans pages"))
}

/// Only replace a single object range of an unsigned, structurally valid file.
pub fn patch_object_page(
    file: &[u8],
    objects: &[u8],
    span: Range<usize>,
) -> Result<Vec<u8>, DwgError> {
    if container::version_of(file)? != crate::Version::R2007 || u32_at(file, 0x18)? != 0 {
        return Err(corrupt("unsupported AC1021 input"));
    }
    let before = read(file)?;
    if span.is_empty()
        || span.end > objects.len()
        || before.objects.len() != objects.len()
        || before.objects[..span.start] != objects[..span.start]
        || before.objects[span.end..] != objects[span.end..]
    {
        return Err(corrupt("changes outside AC1021 target"));
    }
    let mut header = file_header(file)?;
    if header.len() != 0x110 || file.len() < 0x880 || file[0x80..0x480] != file[file.len() - 1024..]
    {
        return Err(corrupt("unexpected file header or backup"));
    }
    let n = |i| usize::try_from(u64_at(&header, i)?).map_err(|_| corrupt("oversized header field"));
    let pmap = system_page(file, n(0x38)?, n(0x50)?, n(0x58)?, n(0x18)?)?;
    let mut ranges = BTreeMap::new();
    let mut pos = 0x480usize;
    for row in pmap.as_chunks::<16>().0 {
        let size = usize::try_from(u64_at(row, 0)?).map_err(|_| corrupt("oversized page"))?;
        let end = pos
            .checked_add(size)
            .filter(|&end| end <= file.len() - 1024)
            .ok_or_else(|| corrupt("invalid page bound"))?;
        let id = u64_at(row, 8)?;
        if id == i64::MIN as u64 || ranges.insert(id, pos..end).is_some() {
            return Err(corrupt("duplicate page id"));
        }
        pos = end;
    }
    let range = |id: u64| {
        ranges
            .get(&id)
            .cloned()
            .ok_or_else(|| corrupt("missing page id"))
    };
    let primary = range(n(0xc0)? as u64)?;
    let backup = range(n(0xb8)? as u64)?;
    if primary == backup || file[primary.clone()] != file[backup.clone()] {
        return Err(corrupt("inconsistent section map copies"));
    }
    let (packed, plain, factor) = (n(0xb0)?, n(0xc8)?, n(0xd8)?);
    let mut map = system_page(file, primary.start - 0x480, packed, plain, factor)?;
    let e = object_entry(&map, span)?;
    let at = u64_at(&map, e)? as usize;
    let page = range(u64_at(&map, e + 16)?)?;
    let len = u64_at(&map, e + 24)? as usize;
    let stored = u64_at(&map, e + 32)? as usize;
    if page == primary
        || page == backup
        || len > 1024 * 1024
        || stored > len
        || stored == 0
        || packed == 0
        || factor == 0
        || packed > primary.len()
    {
        return Err(corrupt("unsafe page dimensions"));
    }
    check(file)?;
    let data = objects
        .get(at..at + len)
        .ok_or_else(|| corrupt("short object section"))?;
    let mut out = file.to_vec();
    let block = |range: Range<usize>, size: usize| -> Result<Range<usize>, DwgError> {
        if size > range.len() {
            return Err(corrupt("short coded page"));
        }
        Ok(range.start..range.start + size)
    };
    codewords(
        &mut out[block(page, round_up(stored, 8).div_ceil(251) * 255)?],
        &Code::data(),
        |words| {
            let raw = literals(&words[..stored], data)?;
            map[e + 40..e + 48].copy_from_slice(&u64::from(data_checksum(data)).to_le_bytes());
            map[e + 48..e + 56].copy_from_slice(&data_crc(&raw).to_le_bytes());
            words[..stored].copy_from_slice(&raw);
            Ok(())
        },
    )?;
    let system = Code::system();
    let length = round_up(packed, 8)
        .checked_mul(factor)
        .filter(|&n| n <= primary.len())
        .ok_or_else(|| corrupt("map repeats out of bounds"))?;
    let code_range = block(primary.clone(), length.div_ceil(239) * 255)?;
    codewords(&mut out[code_range], &system, |words| {
        let old = words[..packed].to_vec();
        // A checksum can itself be part of a shared LZ run. Repack only the
        // map in that case, preserving its allocation and redundancy.
        let raw = match literals(&old, &map) {
            Ok(raw) => {
                repeated(words, &old, &raw, factor)?;
                raw
            }
            Err(_) => {
                repeated(words, &old, &old, factor)?;
                let raw = compress(&map);
                let stride = round_up(raw.len(), 8);
                if stride == 0 || raw.len() >= map.len() || stride > words.len() / factor {
                    return Err(corrupt(format!(
                        "repacked section map does not fit: {} x {} vs {}",
                        stride,
                        factor,
                        words.len()
                    )));
                }
                words.truncate((stride * factor).div_ceil(239) * 239);
                words.fill(0);
                for unit in words.chunks_exact_mut(stride).take(factor) {
                    unit[..raw.len()].copy_from_slice(&raw);
                }
                header[0xb0..0xb8].copy_from_slice(&(raw.len() as u64).to_le_bytes());
                raw
            }
        };
        header[0xa8..0xb0].copy_from_slice(&data_crc(&map).to_le_bytes());
        header[0xd0..0xd8].copy_from_slice(&data_crc(&raw).to_le_bytes());
        Ok(())
    })?;
    out.copy_within(primary, backup.start);
    let crc = header_crc(&header);
    header[0x108..].copy_from_slice(&crc.to_le_bytes());
    codewords(&mut out[0x80..0x80 + 765], &system, |words| {
        let len = i32::from_le_bytes(words[24..28].try_into().unwrap()).unsigned_abs() as usize;
        if len == 0 || len > words.len() - 32 {
            return Err(corrupt("short header data"));
        }
        let old = words[..32 + len].to_vec();
        let raw = literals(&old[32..], &header)?;
        let mut new = old.clone();
        new[16..24].copy_from_slice(&stored_header_crc(&raw).to_le_bytes());
        new[32..].copy_from_slice(&raw);
        let count = words.len() / round_up(old.len(), 8);
        repeated(words, &old, &new, count)
    })?;
    out.copy_within(0x80..0x480, file.len() - 1024);
    check(&out)?;
    if read(&out)?.objects != objects {
        return Err(corrupt("R2007 object read-back mismatch"));
    }
    Ok(out)
}

struct R2007SectionEntry {
    hdr: [u8; 64],
    name_bytes: Vec<u8>,
    name: String,
    size: u64,
    max_page: u64,
    encrypted: u64,
    encoding: u64,
    pages: Vec<[u64; 7]>,
}

/// Variable-length repack of `AcDb:AcDbObjects` and `AcDb:Handles` in an
/// unencrypted R2007 (AC1021) file. Every untouched section's raw coded page
/// bytes and metadata are preserved verbatim; modified/grown pages are
/// re-compressed and Reed-Solomon coded, system maps and header CRCs are
/// recomputed, and the output is validated with [`check`].
pub fn repack_sections(
    file: &[u8],
    new_objects: &[u8],
    new_handles: &[u8],
) -> Result<Vec<u8>, DwgError> {
    if container::version_of(file)? != crate::Version::R2007 || u32_at(file, 0x18)? != 0 {
        return Err(corrupt("unsupported AC1021 input"));
    }
    if file.len() < 0x880 {
        return Err(corrupt("truncated AC1021 file"));
    }
    let before = read(file)?;
    let mut header = file_header(file)?;
    if header.len() != 0x110 {
        return Err(corrupt("unexpected AC1021 header size"));
    }
    let g = |h: &[u8], i: usize| -> Result<usize, DwgError> {
        usize::try_from(u64_at(h, i)?).map_err(|_| corrupt("oversized header field"))
    };
    let orig_pmap = system_page(
        file,
        g(&header, 0x38)?,
        g(&header, 0x50)?,
        g(&header, 0x58)?,
        g(&header, 0x18)?,
    )?;
    let mut orig_ranges = BTreeMap::<u64, Range<usize>>::new();
    let mut pos = 0x480usize;
    let mut max_page_id = 0u64;
    for row in orig_pmap.as_chunks::<16>().0 {
        let size = usize::try_from(u64_at(row, 0)?).map_err(|_| corrupt("oversized page"))?;
        let end = pos
            .checked_add(size)
            .filter(|&e| e <= file.len() - 1024)
            .ok_or_else(|| corrupt("invalid page bound"))?;
        let id_raw = u64_at(row, 8)? as i64;
        if id_raw == i64::MIN {
            return Err(corrupt("invalid page id"));
        }
        let id_abs = id_raw.unsigned_abs();
        if id_abs > max_page_id {
            max_page_id = id_abs;
        }
        if id_raw > 0 {
            if orig_ranges.insert(id_abs, pos..end).is_some() {
                return Err(corrupt("duplicate page id"));
            }
        }
        pos = end;
    }
    let pmap_id = u64_at(&header, 0x40)?;
    let pmap_backup_id = u64_at(&header, 0x30)?;
    let smap_id = u64_at(&header, 0xc0)?;
    let smap_backup_id = u64_at(&header, 0xb8)?;
    let smap_range = orig_ranges
        .get(&smap_id)
        .cloned()
        .ok_or_else(|| corrupt("missing section map page"))?;
    let orig_smap = system_page(
        file,
        smap_range.start - 0x480,
        g(&header, 0xb0)?,
        g(&header, 0xc8)?,
        g(&header, 0xd8)?,
    )?;

    // Parse all section map entries, preserving order and every raw header field.
    let mut sec_entries = Vec::<R2007SectionEntry>::new();
    let mut at = 0usize;
    while at + 64 <= orig_smap.len() {
        let mut hdr = [0u8; 64];
        hdr.copy_from_slice(&orig_smap[at..at + 64]);
        let size = u64_at(&hdr, 0)?;
        let max_page = u64_at(&hdr, 8)?;
        let encrypted = u64_at(&hdr, 16)?;
        let name_len = usize::try_from(u64_at(&hdr, 32)?).map_err(|_| corrupt("bad name length"))?;
        let encoding = u64_at(&hdr, 48)?;
        let count = usize::try_from(u64_at(&hdr, 56)?).map_err(|_| corrupt("bad page count"))?;
        at += 64;
        if name_len > orig_smap.len() - at || count > (orig_smap.len() - at - name_len) / 56 {
            return Err(corrupt("short section map"));
        }
        let name_bytes = orig_smap[at..at + name_len].to_vec();
        at += name_len;
        let units: Vec<u16> = name_bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes(*c))
            .take_while(|&u| u != 0)
            .collect();
        let name = String::from_utf16_lossy(&units);
        let mut pages = Vec::with_capacity(count);
        for _ in 0..count {
            let mut e = [0u64; 7];
            for (k, slot) in e.iter_mut().enumerate() {
                *slot = u64_at(&orig_smap, at + 8 * k)?;
            }
            at += 56;
            pages.push(e);
        }
        sec_entries.push(R2007SectionEntry {
            hdr,
            name_bytes,
            name,
            size,
            max_page,
            encrypted,
            encoding,
            pages,
        });
    }

    // Build updated section map entries while indexing page bytes by ID,
    // then emit data pages in their original physical `pmap` order (appending
    // newly allocated pages right before the section map) so header/metadata
    // offsets like 0x2c stay aligned with the real file layout.
    let mut next_id = max_page_id
        .max(pmap_id)
        .max(pmap_backup_id)
        .max(smap_id)
        .max(smap_backup_id)
        .checked_add(1)
        .ok_or_else(|| corrupt("page id overflow"))?;
    let system_code = Code::system();
    let data_code = Code::data();
    let mut page_bytes_by_id = BTreeMap::<u64, Vec<u8>>::new();
    let mut sec_first_id = BTreeMap::<String, u64>::new();
    let mut data_page_ids = BTreeSet::<u64>::new();

    for sec in &mut sec_entries {
        let replacement = match sec.name.as_str() {
            container::OBJECTS => Some((before.objects.as_slice(), new_objects)),
            container::HANDLES => Some((before.handles.as_slice(), new_handles)),
            _ => None,
        };
        if let Some((old_data, new_data)) = replacement {
            if sec.encrypted == 1 || sec.encoding != 4 {
                return Err(corrupt(format!("unsupported section encoding for {}", sec.name)));
            }
            let max_chunk = usize::try_from(sec.max_page)
                .ok()
                .filter(|&n| n > 0 && n <= 1024 * 1024)
                .ok_or_else(|| corrupt("invalid section page size"))?;
            let old_pages = std::mem::take(&mut sec.pages);
            let mut old_by_off = BTreeMap::<u64, [u64; 7]>::new();
            for p in &old_pages {
                old_by_off.insert(p[0], *p);
            }
            // Build chunk plan: when the new section matches the original length,
            // reuse original variable-sized page boundaries so untouched pages keep
            // their exact raw bytes, IDs, and max-page fields; otherwise split by
            // `max_chunk`, reusing original page IDs in order before allocating new ones.
            let mut chunks: Vec<(u64, u64, &[u8], Option<[u64; 7]>)> = Vec::new();
            if new_data.len() == old_data.len() && !old_pages.is_empty() {
                let mut sorted = old_pages.clone();
                sorted.sort_by_key(|e| e[0]);
                let mut covered = 0usize;
                let mut valid = true;
                for entry in &sorted {
                    let off = entry[0] as usize;
                    let plain = entry[3] as usize;
                    if off != covered || off.saturating_add(plain) > new_data.len() {
                        valid = false;
                        break;
                    }
                    covered += plain;
                }
                if valid && covered == new_data.len() {
                    for entry in sorted {
                        let off = entry[0] as usize;
                        let plain = entry[3] as usize;
                        chunks.push((entry[0], entry[1], &new_data[off..off + plain], Some(entry)));
                    }
                }
            }
            if chunks.is_empty() {
                // Keep exact unchanged prefix pages when editing a later page so
                // ODA sees minimal churn and preserves original page sizes/IDs.
                let mut sorted = old_pages.clone();
                sorted.sort_by_key(|e| e[0]);
                let mut cursor = 0usize;
                for entry in &sorted {
                    let off = entry[0] as usize;
                    let plain = entry[3] as usize;
                    if off == cursor
                        && off.saturating_add(plain) <= old_data.len()
                        && off.saturating_add(plain) <= new_data.len()
                        && old_data[off..off + plain] == new_data[off..off + plain]
                        && orig_ranges.contains_key(&entry[2])
                    {
                        chunks.push((entry[0], entry[1], &new_data[off..off + plain], Some(*entry)));
                        cursor += plain;
                    } else {
                        break;
                    }
                }
                let mut k = 0usize;
                let tail = &new_data[cursor..];
                for slice in tail.chunks(max_chunk) {
                    let off = (cursor + k * max_chunk) as u64;
                    let prev = sorted
                        .iter()
                        .copied()
                        .find(|e| e[0] == off)
                        .or_else(|| old_by_off.get(&off).copied());
                    chunks.push((off, max_chunk as u64, slice, prev));
                    k += 1;
                }
                if tail.is_empty() && chunks.is_empty() {
                    chunks.push((0, max_chunk as u64, &[], None));
                }
            }
            // Collect unused original IDs belonging to this section before bumping next_id.
            let mut pool: Vec<u64> = old_pages
                .iter()
                .map(|e| e[2])
                .filter(|id| !data_page_ids.contains(id))
                .collect();
            let mut assigned_ids = BTreeSet::<u64>::new();
            let mut new_entries = Vec::with_capacity(chunks.len());
            for (off, page_max, chunk, prev_opt) in chunks {
                let off_u = off as usize;
                let reusable = prev_opt.filter(|entry| {
                    entry[3] as usize == chunk.len()
                        && old_data
                            .get(off_u..off_u + chunk.len())
                            .is_some_and(|old_slice| old_slice == chunk)
                        && orig_ranges.contains_key(&entry[2])
                        && !assigned_ids.contains(&entry[2])
                });
                let (id, raw_page, entry) = if let Some(entry) = reusable {
                    let id = entry[2];
                    pool.retain(|&x| x != id);
                    let r = orig_ranges.get(&id).unwrap().clone();
                    (id, file[r].to_vec(), entry)
                } else {
                    let id = if let Some(prev) = prev_opt.filter(|e| !assigned_ids.contains(&e[2]) && !data_page_ids.contains(&e[2])) {
                        pool.retain(|&x| x != prev[2]);
                        prev[2]
                    } else if let Some(recycled) = pool.pop() {
                        recycled
                    } else {
                        let fresh = next_id;
                        next_id = next_id.checked_add(1).ok_or_else(|| corrupt("page id overflow"))?;
                        fresh
                    };
                    let packed = compress(chunk);
                    let mut stored = if packed.len() < chunk.len() {
                        packed
                    } else {
                        chunk.to_vec()
                    };
                    let stored_len = stored.len();
                    let crc = data_crc(&stored);
                    stored.resize(round_up(stored_len, 8), 0);
                    let mut coded = data_code.encode(&stored);
                    coded.resize(round_up(coded.len(), 0x20), 0);
                    let entry = [
                        off,
                        page_max.max(chunk.len() as u64),
                        id,
                        chunk.len() as u64,
                        stored_len as u64,
                        u64::from(data_checksum(chunk)),
                        crc,
                    ];
                    (id, coded, entry)
                };
                assigned_ids.insert(id);
                data_page_ids.insert(id);
                sec_first_id.entry(sec.name.clone()).or_insert(id);
                page_bytes_by_id.insert(id, raw_page);
                new_entries.push(entry);
            }
            sec.size = new_data.len() as u64;
            sec.pages = new_entries;
        } else {
            for entry in &sec.pages {
                let id = entry[2];
                let r = orig_ranges
                    .get(&id)
                    .ok_or_else(|| corrupt(format!("missing page {id}")))?;
                data_page_ids.insert(id);
                sec_first_id.entry(sec.name.clone()).or_insert(id);
                page_bytes_by_id.insert(id, file[r.clone()].to_vec());
            }
        }
    }

    // Strict ODA R2007 loader requires every data page ID < smap_id < pmap_id.
    let max_data_id = data_page_ids.iter().next_back().copied().unwrap_or(0);
    let (smap_id, smap_backup_id, pmap_id, pmap_backup_id) =
        if max_data_id >= smap_id.min(smap_backup_id).min(pmap_id).min(pmap_backup_id) {
            let s = max_data_id
                .checked_add(1)
                .ok_or_else(|| corrupt("page id overflow"))?;
            let sb = s
                .checked_add(1)
                .ok_or_else(|| corrupt("page id overflow"))?;
            let p = sb
                .checked_add(3)
                .ok_or_else(|| corrupt("page id overflow"))?;
            let pb = p
                .checked_add(1)
                .ok_or_else(|| corrupt("page id overflow"))?;
            (s, sb, p, pb)
        } else {
            (smap_id, smap_backup_id, pmap_id, pmap_backup_id)
        };

    let mut out_pages = Vec::<(u64, Vec<u8>)>::with_capacity(page_bytes_by_id.len());
    let mut id_to_idx = BTreeMap::<u64, usize>::new();
    for row in orig_pmap.as_chunks::<16>().0 {
        let id_raw = u64_at(row, 8)? as i64;
        if id_raw > 0 {
            let id = id_raw as u64;
            if let Some(bytes) = page_bytes_by_id.remove(&id) {
                id_to_idx.insert(id, out_pages.len());
                out_pages.push((id, bytes));
            }
        }
    }
    for (id, bytes) in page_bytes_by_id {
        id_to_idx.insert(id, out_pages.len());
        out_pages.push((id, bytes));
    }
    let first_page_idx: BTreeMap<String, usize> = sec_first_id
        .into_iter()
        .filter_map(|(k, id)| id_to_idx.get(&id).copied().map(|idx| (k, idx)))
        .collect();

    // Re-serialize section map preserving all section metadata and updated entries.
    let mut smap = Vec::new();
    for sec in &sec_entries {
        let mut hdr = sec.hdr;
        hdr[0..8].copy_from_slice(&sec.size.to_le_bytes());
        hdr[56..64].copy_from_slice(&(sec.pages.len() as u64).to_le_bytes());
        smap.extend_from_slice(&hdr);
        smap.extend_from_slice(&sec.name_bytes);
        for entry in &sec.pages {
            for field in entry {
                smap.extend_from_slice(&field.to_le_bytes());
            }
        }
    }
    let (smap_page, smap_stored, smap_factor) = coded_system_page(&system_code, &smap);

    // Build page map (self + backup, data pages, section map + backup).
    let total_pmap_entries = out_pages.len() + 4;
    let pmap_len = 16 * total_pmap_entries;
    let pmap_size = system_page_size(pmap_len);
    let mut pmap = Vec::with_capacity(pmap_len);
    let push_pair = |buf: &mut Vec<u8>, size: usize, id: u64| {
        buf.extend_from_slice(&(size as u64).to_le_bytes());
        buf.extend_from_slice(&id.to_le_bytes());
    };
    push_pair(&mut pmap, pmap_size, pmap_id);
    push_pair(&mut pmap, pmap_size, pmap_backup_id);
    let mut page_offsets = Vec::with_capacity(out_pages.len());
    let mut rel_off = 2 * pmap_size;
    for (id, bytes) in &out_pages {
        page_offsets.push(rel_off);
        push_pair(&mut pmap, bytes.len(), *id);
        rel_off += bytes.len();
    }
    push_pair(&mut pmap, smap_page.len(), smap_id);
    push_pair(&mut pmap, smap_page.len(), smap_backup_id);
    let end = rel_off + 2 * smap_page.len();
    let (pmap_page, pmap_stored, pmap_factor) = coded_system_page(&system_code, &pmap);
    if pmap_page.len() != pmap_size {
        return Err(corrupt("R2007 page map size mismatch"));
    }

    // Update file header fields (preserving seeds & encrypted CRC seed slots).
    let put = |h: &mut [u8], off: usize, val: u64| h[off..off + 8].copy_from_slice(&val.to_le_bytes());
    put(&mut header, 0x08, (0x480 + end + 0x400) as u64);
    put(&mut header, 0x10, data_crc(&pmap_stored));
    put(&mut header, 0x18, pmap_factor as u64);
    put(&mut header, 0x28, pmap_page.len() as u64);
    put(&mut header, 0x30, pmap_backup_id);
    put(&mut header, 0x38, 0);
    put(&mut header, 0x40, pmap_id);
    put(&mut header, 0x48, end as u64);
    put(&mut header, 0x50, pmap_stored.len() as u64);
    put(&mut header, 0x58, pmap.len() as u64);
    put(&mut header, 0x60, total_pmap_entries as u64);
    put(&mut header, 0x68, pmap_backup_id);
    put(&mut header, 0x80, data_crc(&pmap));
    put(&mut header, 0xa0, sec_entries.len() as u64);
    put(&mut header, 0xa8, data_crc(&smap));
    put(&mut header, 0xb0, smap_stored.len() as u64);
    put(&mut header, 0xb8, smap_backup_id);
    put(&mut header, 0xc0, smap_id);
    put(&mut header, 0xc8, smap.len() as u64);
    put(&mut header, 0xd0, data_crc(&smap_stored));
    put(&mut header, 0xd8, smap_factor as u64);
    let hcrc = header_crc(&header);
    put(&mut header, 0x108, hcrc);

    // Re-encode the 0x400-byte file header page preserving original check data & sequence key.
    let orig_words = rs_data(&file[0x80..0x80 + 3 * 255], 3, 239, true)?;
    let orig_key = u64_at(&orig_words, 0x08)?;
    let orig_seq_crc = u64_at(&orig_words, 0x00)?;
    let (hdata, hdata_crc) = header_data(&header);
    let hsize = if hdata.len() < header.len() {
        hdata.len() as i32
    } else {
        -(header.len() as i32)
    };
    let mut unit = Vec::with_capacity(0x20 + hdata.len() + 8);
    unit.extend_from_slice(&orig_seq_crc.to_le_bytes());
    unit.extend_from_slice(&orig_key.to_le_bytes());
    unit.extend_from_slice(&hdata_crc.to_le_bytes());
    unit.extend_from_slice(&hsize.to_le_bytes());
    unit.extend_from_slice(&[0u8; 4]);
    unit.extend_from_slice(&hdata);
    unit.resize(round_up(unit.len(), 8), 0);
    let random = Random::new(u64_at(&header, 0x100)?);
    let mut words = unit.repeat((3 * 239 / unit.len()).max(1));
    words.truncate(3 * 239);
    random.pad(&mut words, 3 * 239);
    let mut hpage = system_code.encode(&words);
    random.pad(&mut hpage, 0x3d8);
    hpage.extend_from_slice(&file[0x458..0x480]);
    if hpage.len() != 0x400 {
        return Err(corrupt("R2007 header page length mismatch"));
    }

    // Assemble file, updating metadata header page addresses if present.
    let mut meta = file[..0x80].to_vec();
    let sec_addr = |name: &str| -> u32 {
        first_page_idx
            .get(name)
            .map_or(0, |&idx| (0x480 + page_offsets[idx]) as u32)
    };
    for (name, off) in [
        ("AcDb:Preview", 0x0dusize),
        ("AcDb:SummaryInfo", 0x20usize),
        ("AcDb:AppInfo", 0x2cusize),
    ] {
        if first_page_idx.contains_key(name) {
            meta[off..off + 4].copy_from_slice(&sec_addr(name).to_le_bytes());
        }
    }

    let mut out = Vec::with_capacity(0x480 + end + 0x400);
    out.extend_from_slice(&meta);
    out.extend_from_slice(&hpage);
    out.extend_from_slice(&pmap_page);
    out.extend_from_slice(&pmap_page);
    for (_, bytes) in out_pages {
        out.extend_from_slice(&bytes);
    }
    out.extend_from_slice(&smap_page);
    out.extend_from_slice(&smap_page);
    out.extend_from_slice(&hpage);

    check(&out)?;
    let verified = read(&out)?;
    if verified.objects != new_objects || verified.handles != new_handles {
        return Err(corrupt("R2007 repacked section verification mismatch"));
    }
    Ok(out)
}
