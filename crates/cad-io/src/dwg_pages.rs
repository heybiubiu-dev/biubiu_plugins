// SPDX-License-Identifier: MIT
//! Re-seal one existing unencrypted object page. Keep every address, stored
//! length, compressed command and unrelated byte intact, or decline the edit.
use mitcad_dwg::{container, crc::page_checksum, lz};
use std::ops::Range;

pub(super) fn replace(file: &[u8], objects: &[u8], span: Range<usize>) -> Result<Vec<u8>, String> {
    let (infos, map) = container::r2004_pages(file).map_err(|e| e.to_string())?;
    let info = infos
        .iter()
        .find(|i| i.name == container::OBJECTS)
        .ok_or("missing objects")?;
    if info.encrypted == 1 || info.page_size > 1024 * 1024 {
        return Err("unsupported object page".into());
    }
    let page_size = info.page_size as usize;
    let mut matching = info.pages.iter().filter(|(_, _, at)| {
        *at <= span.start as u64 && at.saturating_add(info.page_size) >= span.end as u64
    });
    let &(number, declared, at) = matching.next().ok_or("object crosses pages")?;
    if matching.next().is_some()
        || infos
            .iter()
            .flat_map(|i| &i.pages)
            .filter(|x| x.0 == number)
            .count()
            != 1
    {
        return Err("ambiguous page".into());
    }
    let &(addr, total) = map.get(&number).ok_or("unknown page")?;
    let addr = usize::try_from(addr).map_err(|e| e.to_string())?;
    let mut page = file
        .get(addr..)
        .and_then(|x| x.get(..total as usize))
        .ok_or("truncated page")?
        .to_vec();
    if page.len() < 32 {
        return Err("missing header".into());
    }
    let mask = 0x4164_536bu32 ^ addr as u32;
    let mut head: [u32; 8] = std::array::from_fn(|i| {
        u32::from_le_bytes(page[4 * i..4 * i + 4].try_into().unwrap()) ^ mask
    });
    if head[0] != container::DATA_PAGE_TYPE
        || head[2] != declared
        || u64::from(head[4]) + (u64::from(head[5]) << 32) != at
    {
        return Err("inconsistent page map".into());
    }
    let payload = page
        .get_mut(32..)
        .and_then(|x| x.get_mut(..declared as usize))
        .ok_or("truncated payload")?;
    let header_sum = |mut h: [u32; 8]| {
        h[6] = 0;
        page_checksum(
            h[7],
            &h.into_iter().flat_map(u32::to_le_bytes).collect::<Vec<_>>(),
        )
    };
    if head[7] != page_checksum(0, payload) || head[6] != header_sum(head) {
        return Err("bad page checksum".into());
    }
    let mut body = if info.compressed {
        lz::decompress(payload, page_size).map_err(|e| e.to_string())?
    } else {
        payload.to_vec()
    };
    let region = span.start - at as usize..span.end - at as usize;
    body.get_mut(region)
        .ok_or("short page")?
        .copy_from_slice(&objects[span]);
    if info.compressed {
        payload.copy_from_slice(&lz::replace_literals(payload, &body).map_err(|e| e.to_string())?);
    } else {
        payload.copy_from_slice(&body);
    }
    head[7] = page_checksum(0, payload);
    head[6] = header_sum(head);
    for i in [6, 7] {
        page[4 * i..4 * i + 4].copy_from_slice(&(head[i] ^ mask).to_le_bytes());
    }
    let mut result = file.to_vec();
    result[addr..addr + page.len()].copy_from_slice(&page);
    let (_, check) = container::read(&result).map_err(|e| e.to_string())?;
    if check.objects != objects {
        return Err("object section mismatch".into());
    }
    Ok(result)
}

fn le32_at(b: &[u8], at: usize) -> Result<u32, String> {
    let s = b.get(at..at + 4).ok_or("truncated section map")?;
    Ok(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

fn le64_at(b: &[u8], at: usize) -> Result<u64, String> {
    let s = b.get(at..at + 8).ok_or("truncated section map")?;
    Ok(u64::from_le_bytes([
        s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7],
    ]))
}

fn decode_system_page(file: &[u8], address: usize, kind: u32) -> Result<Vec<u8>, String> {
    let found = le32_at(file, address)?;
    if found != kind {
        return Err(format!("system page at {address:#x} has type {found:#x}, expected {kind:#x}"));
    }
    let size = le32_at(file, address + 4)? as usize;
    let compressed = le32_at(file, address + 8)? as usize;
    let method = le32_at(file, address + 12)?;
    let limit = file.len().saturating_mul(64).max(1 << 20);
    if size > limit {
        return Err("oversized system page".into());
    }
    let data = file
        .get(address + 0x14..address + 0x14 + compressed)
        .ok_or("truncated system page")?;
    if method == 2 {
        let mut out = lz::decompress(data, size).map_err(|e| e.to_string())?;
        out.resize(size, 0);
        Ok(out)
    } else {
        Ok(data.to_vec())
    }
}

fn encode_system_page(kind: u32, data: &[u8]) -> Vec<u8> {
    let compressed = lz::compress(data);
    let mut out = Vec::with_capacity(0x14 + compressed.len() + 0x20);
    for x in [kind, data.len() as u32, compressed.len() as u32, 2u32, 0u32] {
        out.extend_from_slice(&x.to_le_bytes());
    }
    let sum = page_checksum(page_checksum(0, &out), &compressed);
    out[16..20].copy_from_slice(&sum.to_le_bytes());
    out.extend_from_slice(&compressed);
    out.resize(out.len().div_ceil(0x20) * 0x20, 0);
    out
}

fn encode_data_page(addr: u64, section_id: u32, start: u64, stored: &[u8]) -> Vec<u8> {
    let mut head = [0u32; 8];
    head[0] = container::DATA_PAGE_TYPE;
    head[1] = section_id;
    head[2] = stored.len() as u32;
    head[3] = (32 + stored.len()).div_ceil(0x20) as u32 * 0x20;
    head[4] = start as u32;
    head[5] = (start >> 32) as u32;
    head[7] = page_checksum(0, stored);
    let plain_head: Vec<u8> = head.iter().flat_map(|w| w.to_le_bytes()).collect();
    head[6] = page_checksum(head[7], &plain_head);
    let mask = 0x4164_536b_u32 ^ addr as u32;
    let mut out = Vec::with_capacity(head[3] as usize);
    for w in head {
        out.extend_from_slice(&(w ^ mask).to_le_bytes());
    }
    out.extend_from_slice(stored);
    out.resize(out.len().div_ceil(0x20) * 0x20, 0);
    out
}

struct R2004SecEntry {
    size: u64,
    page_size: u32,
    unknown1: u32,
    compressed_flag: u32,
    section_id: u32,
    encrypted: u32,
    name_raw: [u8; 64],
    name: String,
    pages: Vec<(u32, u32, u64)>,
}

/// Variable-length repack of `AcDb:AcDbObjects` and `AcDb:Handles` for
/// R2004, R2010, R2013, and R2018 containers. All untouched sections keep
/// their exact raw compressed bytes; only modified/new pages are compressed.
pub(super) fn repack_sections(
    file: &[u8],
    new_objects: &[u8],
    new_handles: &[u8],
) -> Result<Vec<u8>, String> {
    if file.len() < 0x100 || file.get(24..28) != Some(&[0u8; 4]) {
        return Err("unsupported or encrypted DWG container".into());
    }
    let (_, before) = container::read(file).map_err(|e| e.to_string())?;
    let hdr_info = container::r2004_header(file).map_err(|e| e.to_string())?;
    let (_, page_addrs) = container::r2004_pages(file).map_err(|e| e.to_string())?;
    let (smap_addr, _) = *page_addrs
        .get(&hdr_info.section_map_id)
        .ok_or("missing section map page")?;
    let raw_smap = decode_system_page(file, smap_addr as usize, container::SECTION_MAP_TYPE)?;

    let smap_hdr = raw_smap.get(..0x14).ok_or("short section map header")?.to_vec();
    let count = le32_at(&raw_smap, 0)? as usize;
    let mut at = 0x14usize;
    let mut entries = Vec::with_capacity(count);
    let mut max_id = 0u32;
    for (&id, _) in &page_addrs {
        if id > max_id {
            max_id = id;
        }
    }
    for _ in 0..count {
        let size = le64_at(&raw_smap, at)?;
        let page_count = le32_at(&raw_smap, at + 8)? as usize;
        let page_size = le32_at(&raw_smap, at + 12)?;
        let unknown1 = le32_at(&raw_smap, at + 16)?;
        let compressed_flag = le32_at(&raw_smap, at + 20)?;
        let section_id = le32_at(&raw_smap, at + 24)?;
        let encrypted = le32_at(&raw_smap, at + 28)?;
        let name_slice = raw_smap
            .get(at + 0x20..at + 0x60)
            .ok_or("truncated section name")?;
        let mut name_raw = [0u8; 64];
        name_raw.copy_from_slice(name_slice);
        let name = mitcad_dwg::bits::latin1(&name_raw);
        at += 0x60;
        let mut pages = Vec::with_capacity(page_count.min(raw_smap.len() / 16));
        for _ in 0..page_count {
            let num = le32_at(&raw_smap, at)?;
            let stored_len = le32_at(&raw_smap, at + 4)?;
            let start = le64_at(&raw_smap, at + 8)?;
            if num > max_id {
                max_id = num;
            }
            pages.push((num, stored_len, start));
            at += 16;
        }
        entries.push(R2004SecEntry {
            size,
            page_size,
            unknown1,
            compressed_flag,
            section_id,
            encrypted,
            name_raw,
            name,
            pages,
        });
    }

    let mut max_data_id = 0u32;
    for sec in &entries {
        for &(num, _, _) in &sec.pages {
            if num > max_data_id {
                max_data_id = num;
            }
        }
    }
    let mut next_id = max_data_id
        .checked_add(1)
        .ok_or("page id overflow")?;
    let mut out_pages = Vec::<(u32, Vec<u8>)>::new();
    let mut first_page_addr = std::collections::BTreeMap::<String, u64>::new();
    let mut addr = 0x100u64;

    for sec in &mut entries {
        let replacement = match sec.name.as_str() {
            container::OBJECTS => Some((before.objects.as_slice(), new_objects)),
            container::HANDLES => Some((before.handles.as_slice(), new_handles)),
            _ => None,
        };
        if let Some((old_data, new_data)) = replacement {
            if sec.encrypted == 1 {
                return Err(format!("encrypted section {}", sec.name));
            }
            let page_sz = sec.page_size as usize;
            if page_sz == 0 || page_sz > 1024 * 1024 {
                return Err("invalid section page size".into());
            }
            let is_compressed = sec.compressed_flag == 2;
            let mut old_by_start = std::collections::BTreeMap::<u64, (u32, u32, u64)>::new();
            for p in sec.pages.drain(..) {
                old_by_start.insert(p.2, p);
            }
            let mut new_list = Vec::new();
            for (k, chunk) in new_data.chunks(page_sz).enumerate() {
                let start = (k * page_sz) as u64;
                let start_u = start as usize;
                let mut raw_full = chunk.to_vec();
                raw_full.resize(page_sz, 0);
                // Reuse untouched raw compressed page bytes when the chunk content matches exactly.
                let reusable = old_by_start.get(&start).filter(|(num, _, _)| {
                    page_addrs.contains_key(num)
                        && old_data
                            .get(start_u..start_u + chunk.len())
                            .is_some_and(|s| s == chunk)
                        && (old_data.len().saturating_sub(start_u).min(page_sz) == chunk.len())
                });
                let (num, stored_len, page_bytes) = if let Some(&(num, stored_len, _)) = reusable {
                    let (old_addr, total) = page_addrs[&num];
                    let old_addr_u = usize::try_from(old_addr).map_err(|e| e.to_string())?;
                    let mut raw_page = file
                        .get(old_addr_u..old_addr_u + total as usize)
                        .ok_or("truncated page")?
                        .to_vec();
                    let old_mask = 0x4164_536b_u32 ^ old_addr as u32;
                    let new_mask = 0x4164_536b_u32 ^ addr as u32;
                    for i in 0..8 {
                        let w = u32::from_le_bytes(raw_page[4 * i..4 * i + 4].try_into().unwrap())
                            ^ old_mask;
                        raw_page[4 * i..4 * i + 4].copy_from_slice(&(w ^ new_mask).to_le_bytes());
                    }
                    (num, stored_len, raw_page)
                } else {
                    let num = if let Some(&(prev_num, _, _)) = old_by_start.get(&start) {
                        prev_num
                    } else {
                        let fresh = next_id;
                        next_id = next_id.checked_add(1).ok_or("page id overflow")?;
                        fresh
                    };
                    let stored = if is_compressed {
                        lz::compress(&raw_full)
                    } else {
                        raw_full
                    };
                    let stored_len = u32::try_from(stored.len()).map_err(|e| e.to_string())?;
                    let page_bytes = encode_data_page(addr, sec.section_id, start, &stored);
                    (num, stored_len, page_bytes)
                };
                first_page_addr.entry(sec.name.clone()).or_insert(addr);
                addr += page_bytes.len() as u64;
                out_pages.push((num, page_bytes));
                new_list.push((num, stored_len, start));
            }
            sec.size = new_data.len() as u64;
            sec.pages = new_list;
        } else {
            for &(num, _, _) in &sec.pages {
                let &(old_addr, total) = page_addrs
                    .get(&num)
                    .ok_or_else(|| format!("missing page {num} in page map"))?;
                let old_addr_u = usize::try_from(old_addr).map_err(|e| e.to_string())?;
                let mut raw_page = file
                    .get(old_addr_u..old_addr_u + total as usize)
                    .ok_or("truncated page")?
                    .to_vec();
                if raw_page.len() < 32 {
                    return Err("truncated data page header".into());
                }
                if old_addr != addr {
                    let old_mask = 0x4164_536b_u32 ^ old_addr as u32;
                    let new_mask = 0x4164_536b_u32 ^ addr as u32;
                    for i in 0..8 {
                        let w = u32::from_le_bytes(raw_page[4 * i..4 * i + 4].try_into().unwrap())
                            ^ old_mask;
                        raw_page[4 * i..4 * i + 4].copy_from_slice(&(w ^ new_mask).to_le_bytes());
                    }
                }
                first_page_addr.entry(sec.name.clone()).or_insert(addr);
                addr += raw_page.len() as u64;
                out_pages.push((num, raw_page));
            }
        }
    }

    // Re-serialize section map preserving exact entry order and flags.
    let mut smap = smap_hdr;
    for sec in &entries {
        smap.extend_from_slice(&sec.size.to_le_bytes());
        for w in [
            sec.pages.len() as u32,
            sec.page_size,
            sec.unknown1,
            sec.compressed_flag,
            sec.section_id,
            sec.encrypted,
        ] {
            smap.extend_from_slice(&w.to_le_bytes());
        }
        smap.extend_from_slice(&sec.name_raw);
        for &(num, stored_len, start) in &sec.pages {
            smap.extend_from_slice(&num.to_le_bytes());
            smap.extend_from_slice(&stored_len.to_le_bytes());
            smap.extend_from_slice(&start.to_le_bytes());
        }
    }
    let section_map_id = if hdr_info.section_map_id >= next_id {
        hdr_info.section_map_id
    } else {
        next_id
    };
    let section_map = encode_system_page(container::SECTION_MAP_TYPE, &smap);
    let page_map_id = if hdr_info.page_map_id > section_map_id {
        hdr_info.page_map_id
    } else {
        section_map_id.checked_add(1).ok_or("page id overflow")?
    };
    let _ = max_id;
    let total_page_count = (out_pages.len() + 2) as u32;

    let build_pm = |own: u32| {
        let mut m = Vec::with_capacity((out_pages.len() + 2) * 8);
        for (num, bytes) in &out_pages {
            m.extend_from_slice(&num.to_le_bytes());
            m.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
        }
        for (num, sz) in [
            (section_map_id, section_map.len() as u32),
            (page_map_id, own),
        ] {
            m.extend_from_slice(&num.to_le_bytes());
            m.extend_from_slice(&sz.to_le_bytes());
        }
        encode_system_page(container::PAGE_MAP_TYPE, &m)
    };
    let mut pm = build_pm(0);
    for _ in 0..4 {
        pm = build_pm(pm.len() as u32);
    }

    let section_map_at = addr;
    let page_map_at = section_map_at + section_map.len() as u64;
    let stored_map = 0x14 + le32_at(&pm, 8)? as usize;
    let end = page_map_at + pm.len() as u64;
    let second = page_map_at + stored_map as u64 + 0x14;

    // Decode & update masked 0x6c file header, keeping header[0..0x80] intact except section addrs.
    let mask = container::magic_sequence(0x100);
    let mut h: Vec<u8> = file[0x80..0x80 + 0x6c]
        .iter()
        .zip(&mask)
        .map(|(a, b)| a ^ b)
        .collect();
    let put32 = |buf: &mut [u8], off: usize, v: u32| buf[off..off + 4].copy_from_slice(&v.to_le_bytes());
    let put64 = |buf: &mut [u8], off: usize, v: u64| buf[off..off + 8].copy_from_slice(&v.to_le_bytes());
    put32(&mut h, 0x18, 0);
    put32(&mut h, 0x1c, 0);
    put32(&mut h, 0x20, 0);
    put32(&mut h, 0x28, page_map_id);
    put64(&mut h, 0x2c, end - 0x100);
    put64(&mut h, 0x34, second);
    put32(&mut h, 0x3c, 0);
    put32(&mut h, 0x40, total_page_count);
    put32(&mut h, 0x50, page_map_id);
    put64(&mut h, 0x54, page_map_at - 0x100);
    put32(&mut h, 0x5c, section_map_id);
    put32(&mut h, 0x60, page_map_id);
    put32(&mut h, 0x64, 0);
    put32(&mut h, 0x68, 0);
    let crc = mitcad_dwg::crc::crc32(0, &h);
    put32(&mut h, 0x68, crc);
    let masked: Vec<u8> = h.iter().zip(&mask).map(|(a, b)| a ^ b).collect();

    let mut hdr0 = file[..0x80].to_vec();
    for (name, off) in [
        ("AcDb:Preview", 0x0dusize),
        ("AcDb:SummaryInfo", 0x20usize),
        ("AcDb:AppInfo", 0x30usize),
    ] {
        if let Some(&a) = first_page_addr.get(name) {
            put32(&mut hdr0, off, a as u32 + 0x20);
        }
    }

    let mut out = Vec::with_capacity(second as usize + 0x6c);
    out.extend_from_slice(&hdr0);
    out.extend_from_slice(&masked);
    out.extend_from_slice(&mask[0x100 - 0x14..]);
    for (_, bytes) in out_pages {
        out.extend_from_slice(&bytes);
    }
    out.extend_from_slice(&section_map);
    out.extend_from_slice(&pm[..stored_map]);
    for w in [container::PAGE_MAP_TYPE, 0u32, 0, 2, 0] {
        out.extend_from_slice(&w.to_le_bytes());
    }
    debug_assert_eq!(out.len() as u64, second);
    out.extend_from_slice(&masked);

    let (_, check) = container::read(&out).map_err(|e| e.to_string())?;
    if check.objects != new_objects || check.handles != new_handles {
        return Err("repacked object or handle section mismatch".into());
    }
    Ok(out)
}
