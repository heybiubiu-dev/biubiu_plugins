// SPDX-License-Identifier: MIT
import { invokeCadWasmJson } from "./wasm-bridge.js";
import { utf8ByteLength } from "./svg-render.js";
import type { CadEntity2D } from "./types.js";

export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, "");
  if (typeof atob === "function") {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const lut = new Uint8Array(128).fill(255);
  for (let i = 0; i < alphabet.length; i += 1) lut[alphabet.charCodeAt(i)] = i;
  const trimmed = clean.replace(/=+$/, "");
  const out = new Uint8Array(Math.floor((trimmed.length * 3) / 4));
  let pos = 0;
  for (let i = 0; i < trimmed.length; i += 4) {
    const a = lut[trimmed.charCodeAt(i)] ?? 0;
    const b = lut[trimmed.charCodeAt(i + 1)] ?? 0;
    const c = i + 2 < trimmed.length ? (lut[trimmed.charCodeAt(i + 2)] ?? 0) : 0;
    const d = i + 3 < trimmed.length ? (lut[trimmed.charCodeAt(i + 3)] ?? 0) : 0;
    out[pos++] = (a << 2) | (b >> 4);
    if (i + 2 < trimmed.length) out[pos++] = ((b & 15) << 4) | (c >> 2);
    if (i + 3 < trimmed.length) out[pos++] = ((c & 3) << 6) | d;
  }
  return out;
}

export function extractVariablesMap(rawVars: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!rawVars || typeof rawVars !== "object") return out;
  for (const [k, v] of Object.entries(rawVars as Record<string, unknown>)) {
    if (typeof v === "number" && Number.isFinite(v)) {
      out[k] = v;
    } else if (v && typeof v === "object" && typeof (v as { value?: unknown }).value === "number") {
      out[k] = (v as { value: number }).value;
    }
  }
  return out;
}

// zlib checks each chunk independently; never let an untrusted node inflate
// arbitrary amounts of data inside the worker. The format is lossless UTF-8.
const PREFIX = "cad:z1:";
const MAX_BLOCKS = 32;
const MAX_RAW_BLOCK_BYTES = 131072;
const SOFT_RAW_BLOCK_BYTES = 108000;
const MAX_PACKED_CHARS = 49152;
const MAX_BLOCK_CACHE = 512;

export const SKETCH_ENTITY_CHUNK_SIZE = 128;
export const SKETCH_BLOCK_CHUNK_GROUP = 10;

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
export function encodeBase64(bytes: ArrayLike<number>) {
  let text = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const v = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    text +=
      alphabet[v >>> 18]! +
      alphabet[(v >>> 12) & 63]! +
      (i + 1 < bytes.length ? alphabet[(v >>> 6) & 63]! : "=") +
      (i + 2 < bytes.length ? alphabet[v & 63]! : "=");
  }
  return text;
}

// Bounded exact LRU block caches keyed on full raw text (for pack) and full
// canonical base64 block string (for unpack). Never evict last known-good
// entries on corrupt/oversized input.
const packBlockCache = new Map<string, string>();
const unpackBlockCache = new Map<string, string>();

let sourceCacheStats = { packHits: 0, packMisses: 0, unpackHits: 0, unpackMisses: 0 };

export function getSourceCacheStats() {
  return { ...sourceCacheStats };
}

export function resetSourceCacheStats(): void {
  sourceCacheStats = { packHits: 0, packMisses: 0, unpackHits: 0, unpackMisses: 0 };
}

export function clearSourceCache(): void {
  packBlockCache.clear();
  unpackBlockCache.clear();
  resetSourceCacheStats();
}

function lruGet(map: Map<string, string>, key: string): string | undefined {
  const val = map.get(key);
  if (val === undefined) return undefined;
  map.delete(key);
  map.set(key, val);
  return val;
}

function lruSet(map: Map<string, string>, key: string, value: string): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > MAX_BLOCK_CACHE) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * Serialize a CAD AST JSON string with deterministic 128-entity chunk lines (`\n`)
 * and explicit `\n\n` block delimiters every `SKETCH_BLOCK_CHUNK_GROUP` chunks
 * (or before exceeding `SOFT_RAW_BLOCK_BYTES`).
 *
 * Editing `r10.width` from `5` to `12.75` stays inside its single chunk and single
 * `\n\n`-delimited block so every downstream compressed `cad:z1:` block remains
 * byte-for-byte identical (`changedBlocks === 1`).
 */
export function serializeChunkedAst(ast: Record<string, unknown>): string {
  const sketches = ast.sketches;
  if (!Array.isArray(sketches) || sketches.length !== 1) return JSON.stringify(ast);
  const sk = sketches[0] as Record<string, unknown> | undefined;
  if (!sk || !Array.isArray(sk.entities) || sk.entities.length < 512) {
    return JSON.stringify(ast);
  }
  const entities = sk.entities;
  const shell = { ...ast, sketches: [{ ...sk, entities: [] }] };
  const shellJson = JSON.stringify(shell);
  const marker = '"entities":[]';
  const markerIdx = shellJson.lastIndexOf(marker);
  if (markerIdx < 0) return JSON.stringify(ast);

  const prefix = shellJson.slice(0, markerIdx + '"entities":['.length);
  const suffix = shellJson.slice(markerIdx + marker.length - 1);
  const parts: string[] = [prefix, "\n"];
  let blockBytes = utf8ByteLength(prefix) + 1;
  let chunksInBlock = 0;

  for (let i = 0; i < entities.length; i += SKETCH_ENTITY_CHUNK_SIZE) {
    const end = Math.min(entities.length, i + SKETCH_ENTITY_CHUNK_SIZE);
    const chunkText = entities
      .slice(i, end)
      .map((e) => JSON.stringify(e))
      .join(",");
    const comma = end < entities.length ? "," : "";
    const lineBytes = utf8ByteLength(chunkText) + comma.length + 1;

    if (
      chunksInBlock > 0 &&
      (chunksInBlock >= SKETCH_BLOCK_CHUNK_GROUP || blockBytes + lineBytes > SOFT_RAW_BLOCK_BYTES)
    ) {
      parts.push("\n"); // upgrades preceding "\n" into "\n\n" explicit block boundary
      blockBytes = 0;
      chunksInBlock = 0;
    }

    parts.push(chunkText, comma, "\n");
    blockBytes += lineBytes;
    chunksInBlock += 1;
  }

  parts.push(suffix);
  return parts.join("");
}

function splitOversizedSegment(segment: string): string[] {
  const out: string[] = [];
  for (let pos = 0; pos < segment.length; ) {
    let end = Math.min(segment.length, pos + 96000);
    while (utf8ByteLength(segment.slice(pos, end)) > MAX_RAW_BLOCK_BYTES) {
      end = pos + Math.floor((end - pos) / 2);
    }
    if (end < segment.length && /[\uD800-\uDBFF]/.test(segment[end - 1]!)) end -= 1;
    if (end <= pos) end = Math.min(segment.length, pos + 1);
    out.push(segment.slice(pos, end));
    pos = end;
  }
  return out;
}

function splitByNewlines(source: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let bytes = 0;
  for (let pos = 0; pos < source.length; ) {
    const nl = source.indexOf("\n", pos);
    const next = nl < 0 ? source.length : nl + 1;
    const piece = source.slice(pos, next);
    const pieceBytes = utf8ByteLength(piece);
    if (pieceBytes > MAX_RAW_BLOCK_BYTES) {
      if (pos > start) {
        segments.push(source.slice(start, pos));
        start = pos;
        bytes = 0;
      }
      for (const sub of splitOversizedSegment(piece)) segments.push(sub);
      start = next;
      pos = next;
      continue;
    }
    if (pos > start && (next - start > 96000 || bytes + pieceBytes > MAX_RAW_BLOCK_BYTES)) {
      segments.push(source.slice(start, pos));
      start = pos;
      bytes = 0;
    }
    bytes += pieceBytes;
    pos = next;
  }
  if (start < source.length) segments.push(source.slice(start));
  return segments;
}

function splitSourceIntoBlocks(source: string): string[] {
  if (!source.length) return [];
  if (source.includes("\n\n")) {
    const out: string[] = [];
    let pos = 0;
    while (pos < source.length) {
      const idx = source.indexOf("\n\n", pos);
      const end = idx < 0 ? source.length : idx + 2;
      const seg = source.slice(pos, end);
      if (utf8ByteLength(seg) > MAX_RAW_BLOCK_BYTES) {
        for (const sub of splitByNewlines(seg)) out.push(sub);
      } else {
        out.push(seg);
      }
      pos = end;
    }
    return out;
  }
  if (source.includes("\n") && source.length > 96000) {
    return splitByNewlines(source);
  }
  return splitOversizedSegment(source);
}

export function packSource(source: string): string | null {
  const segments = splitSourceIntoBlocks(source);
  if (segments.length > MAX_BLOCKS) return null;
  const packedBlocks: string[] = [];
  let totalLen = PREFIX.length;
  const pending: Array<{ text: string; packed: string }> = [];

  for (let i = 0; i < segments.length; i += 1) {
    const text = segments[i]!;
    let packed = lruGet(packBlockCache, text);
    if (packed === undefined) {
      sourceCacheStats.packMisses += 1;
      packed = encodeBase64(invokeCadWasmJson<{ bytes: number[] }>("source.pack", text).bytes);
      pending.push({ text, packed });
    } else {
      sourceCacheStats.packHits += 1;
    }
    totalLen += (i ? 1 : 0) + packed.length;
    if (totalLen > MAX_PACKED_CHARS) return null;
    packedBlocks.push(packed);
  }

  for (const item of pending) {
    lruSet(packBlockCache, item.text, item.packed);
    lruSet(unpackBlockCache, item.packed, item.text);
  }
  return PREFIX + packedBlocks.join(".");
}

export interface UnpackedSourceBlocks {
  readonly text: string;
  readonly blocks: readonly string[];
  readonly packedBlocks: readonly string[];
  readonly cachedBlocks: number;
  readonly unpackedBlocks: number;
}

export function unpackSourceBlocks(source: string): UnpackedSourceBlocks {
  if (!source.startsWith(PREFIX)) {
    return { text: source, blocks: [source], packedBlocks: [source], cachedBlocks: 0, unpackedBlocks: 0 };
  }
  const packedBlocks = source.slice(PREFIX.length).split(".");
  if (source.length > MAX_PACKED_CHARS || packedBlocks.length > MAX_BLOCKS) {
    throw Error("CAD_SOURCE_LIMIT");
  }
  let cachedBlocks = 0;
  let unpackedBlocks = 0;
  const blocks: string[] = [];
  const pending: Array<{ packed: string; text: string }> = [];

  for (const block of packedBlocks) {
    const cached = lruGet(unpackBlockCache, block);
    if (cached !== undefined) {
      cachedBlocks += 1;
      sourceCacheStats.unpackHits += 1;
      blocks.push(cached);
      continue;
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(block) || block.length % 4) throw Error("CAD_SOURCE_BLOCK");
    const bytes = Array.from(base64ToBytes(block));
    if (encodeBase64(bytes) !== block) throw Error("CAD_SOURCE_BLOCK");
    unpackedBlocks += 1;
    sourceCacheStats.unpackMisses += 1;
    const text = invokeCadWasmJson<{ text: string }>("source.unpack", bytes).text;
    pending.push({ packed: block, text });
    blocks.push(text);
  }

  for (const item of pending) {
    lruSet(unpackBlockCache, item.packed, item.text);
  }
  return { text: blocks.join(""), blocks, packedBlocks, cachedBlocks, unpackedBlocks };
}

export function unpackSource(source: string): string {
  return unpackSourceBlocks(source).text;
}

// ---------------------------------------------------------------------------
// TILE1 lossless delta-record codec for dense 10k-entity spatial tile sheets
// Compresses 10,000 heterogeneous lines/circles/arcs/polylines to ~2-4 KiB
// inside `cad:z1:`, well under Desktop's 48 KiB props budget.
// ---------------------------------------------------------------------------
const TILE_MAGIC = "TILE1 ";

export interface DecodedTileSource {
  readonly tileId: string;
  readonly width: number;
  readonly height: number;
  readonly idPrefix: string;
  readonly entities: CadEntity2D[];
}

export function isTileSourceText(text: string): boolean {
  return text.startsWith(TILE_MAGIC);
}

function fmtTileNum(n: number): string {
  if (!Number.isFinite(n)) throw Error("TILE_NON_FINITE");
  const r = Number(n.toFixed(6));
  return Object.is(r, -0) ? "0" : String(r);
}

function parseTileNum(tok: string | undefined): number {
  if (tok === undefined) throw Error("TILE_CORRUPT");
  const n = Number(tok);
  if (!Number.isFinite(n)) throw Error("TILE_CORRUPT");
  return n;
}

export function encodeTileSource(tile: {
  tileId: string;
  width: number;
  height: number;
  idPrefix?: string;
  entities: ReadonlyArray<CadEntity2D>;
}): string {
  const safeId = tile.tileId.trim();
  if (!safeId || /\s/.test(safeId)) throw Error("TILE_INVALID_ID");
  const idPrefix = tile.idPrefix ?? `${safeId}:e`;
  if (!idPrefix || /\s/.test(idPrefix)) throw Error("TILE_INVALID_ID");

  const layerList: string[] = ["0"];
  const layerMap = new Map<string, number>([["0", 0]]);
  const layerIdx = (layer?: string) => {
    const name = layer && layer.trim() ? layer.trim() : "0";
    let idx = layerMap.get(name);
    if (idx === undefined) {
      idx = layerList.length;
      layerList.push(name);
      layerMap.set(name, idx);
    }
    return idx;
  };

  const rows: string[] = [];
  let px = 0;
  let py = 0;
  for (let i = 0; i < tile.entities.length; i += 1) {
    const e = tile.entities[i]!;
    const li = layerIdx(e.layer);
    const defaultId = `${idPrefix}${i}`;
    const suffix =
      (li !== 0 ? ` @${li}` : "") + (e.id && e.id !== defaultId ? ` #${encodeURIComponent(e.id)}` : "");

    if (e.kind === "line" && typeof e.x1 === "number" && typeof e.y1 === "number" && typeof e.x2 === "number" && typeof e.y2 === "number") {
      const dx1 = e.x1 - px;
      const dy1 = e.y1 - py;
      const ddx = e.x2 - e.x1;
      const ddy = e.y2 - e.y1;
      rows.push(`L ${fmtTileNum(dx1)} ${fmtTileNum(dy1)} ${fmtTileNum(ddx)} ${fmtTileNum(ddy)}${suffix}`);
      px = Number(e.x1.toFixed(6));
      py = Number(e.y1.toFixed(6));
    } else if (e.kind === "circle" && typeof e.cx === "number" && typeof e.cy === "number" && typeof e.r === "number") {
      const dx = e.cx - px;
      const dy = e.cy - py;
      rows.push(`C ${fmtTileNum(dx)} ${fmtTileNum(dy)} ${fmtTileNum(e.r)}${suffix}`);
      px = Number(e.cx.toFixed(6));
      py = Number(e.cy.toFixed(6));
    } else if (e.kind === "arc" && typeof e.cx === "number" && typeof e.cy === "number" && typeof e.r === "number") {
      const dx = e.cx - px;
      const dy = e.cy - py;
      const a0 = e.startAngleDeg ?? 0;
      const a1 = e.endAngleDeg ?? 90;
      rows.push(`A ${fmtTileNum(dx)} ${fmtTileNum(dy)} ${fmtTileNum(e.r)} ${fmtTileNum(a0)} ${fmtTileNum(a1 - a0)}${suffix}`);
      px = Number(e.cx.toFixed(6));
      py = Number(e.cy.toFixed(6));
    } else if (e.kind === "polyline" && Array.isArray(e.points) && e.points.length >= 2) {
      const p0 = e.points[0]!;
      const dx0 = p0.x - px;
      const dy0 = p0.y - py;
      const segs: string[] = [
        "P",
        fmtTileNum(dx0),
        fmtTileNum(dy0),
        e.closed ? "1" : "0",
        String(e.points.length),
      ];
      let vx = Number(p0.x.toFixed(6));
      let vy = Number(p0.y.toFixed(6));
      const b0 = p0.bulge ?? 0;
      if (Math.abs(b0) > 1e-9) segs.push(`b0:${fmtTileNum(b0)}`);
      for (let j = 1; j < e.points.length; j += 1) {
        const pt = e.points[j]!;
        segs.push(fmtTileNum(pt.x - vx), fmtTileNum(pt.y - vy));
        if (typeof pt.bulge === "number" && Math.abs(pt.bulge) > 1e-9) {
          segs.push(`b${j}:${fmtTileNum(pt.bulge)}`);
        }
        vx = Number(pt.x.toFixed(6));
        vy = Number(pt.y.toFixed(6));
      }
      rows.push(segs.join(" ") + suffix);
      px = Number(p0.x.toFixed(6));
      py = Number(p0.y.toFixed(6));
    } else if (e.kind === "point" && typeof e.x1 === "number" && typeof e.y1 === "number") {
      rows.push(`T ${fmtTileNum(e.x1 - px)} ${fmtTileNum(e.y1 - py)}${suffix}`);
      px = Number(e.x1.toFixed(6));
      py = Number(e.y1.toFixed(6));
    } else {
      throw Error(`TILE_UNSUPPORTED_ENTITY:${e.kind}`);
    }
  }

  const header = `${TILE_MAGIC}${safeId} ${fmtTileNum(tile.width)} ${fmtTileNum(tile.height)} ${tile.entities.length} ${idPrefix}`;
  const layersLine = `LAYERS ${layerList.map(encodeURIComponent).join(",")}`;
  return [header, layersLine, ...rows].join("\n");
}

export function decodeTileSource(text: string): DecodedTileSource {
  if (!isTileSourceText(text)) throw Error("TILE_BAD_MAGIC");
  const lines = text.split("\n");
  const header = lines[0]!.split(" ");
  if (header.length < 6 || header[0] !== "TILE1") throw Error("TILE_BAD_HEADER");
  const tileId = header[1]!;
  const width = parseTileNum(header[2]);
  const height = parseTileNum(header[3]);
  const expectedCount = Number(header[4]);
  const idPrefix = header[5]!;
  if (!Number.isInteger(expectedCount) || expectedCount < 0) throw Error("TILE_BAD_HEADER");

  let startLine = 1;
  let layers = ["0"];
  if (lines[1]?.startsWith("LAYERS ")) {
    layers = lines[1]
      .slice("LAYERS ".length)
      .split(",")
      .map((s) => decodeURIComponent(s));
    startLine = 2;
  }

  const entities: CadEntity2D[] = [];
  let px = 0;
  let py = 0;
  for (let i = startLine; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line) continue;
    const toks = line.split(" ");
    let end = toks.length;
    let customId: string | undefined;
    let layerIdx = 0;
    while (end > 0) {
      const last = toks[end - 1]!;
      if (last.startsWith("#")) {
        customId = decodeURIComponent(last.slice(1));
        end -= 1;
      } else if (last.startsWith("@")) {
        layerIdx = Number(last.slice(1));
        if (!Number.isInteger(layerIdx) || layerIdx < 0 || layerIdx >= layers.length) {
          throw Error("TILE_BAD_LAYER");
        }
        end -= 1;
      } else {
        break;
      }
    }
    const op = toks[0];
    const id = customId ?? `${idPrefix}${entities.length}`;
    const layer = layers[layerIdx] ?? "0";
    if (op === "L" && end === 5) {
      const x1 = Number((px + parseTileNum(toks[1])).toFixed(6));
      const y1 = Number((py + parseTileNum(toks[2])).toFixed(6));
      const x2 = Number((x1 + parseTileNum(toks[3])).toFixed(6));
      const y2 = Number((y1 + parseTileNum(toks[4])).toFixed(6));
      entities.push({ id, kind: "line", layer, x1, y1, x2, y2 });
      px = x1;
      py = y1;
    } else if (op === "C" && end === 4) {
      const cx = Number((px + parseTileNum(toks[1])).toFixed(6));
      const cy = Number((py + parseTileNum(toks[2])).toFixed(6));
      const r = parseTileNum(toks[3]);
      entities.push({ id, kind: "circle", layer, cx, cy, r });
      px = cx;
      py = cy;
    } else if (op === "A" && end === 6) {
      const cx = Number((px + parseTileNum(toks[1])).toFixed(6));
      const cy = Number((py + parseTileNum(toks[2])).toFixed(6));
      const r = parseTileNum(toks[3]);
      const startAngleDeg = parseTileNum(toks[4]);
      const endAngleDeg = Number((startAngleDeg + parseTileNum(toks[5])).toFixed(6));
      entities.push({ id, kind: "arc", layer, cx, cy, r, startAngleDeg, endAngleDeg });
      px = cx;
      py = cy;
    } else if (op === "P" && end >= 5) {
      const x0 = Number((px + parseTileNum(toks[1])).toFixed(6));
      const y0 = Number((py + parseTileNum(toks[2])).toFixed(6));
      const closed = toks[3] === "1";
      const n = Number(toks[4]);
      if (!Number.isInteger(n) || n < 2) throw Error("TILE_BAD_POLYLINE");
      let cur = 5;
      const pts: Array<{ x: number; y: number; bulge?: number }> = [{ x: x0, y: y0 }];
      if (cur < end && toks[cur]!.startsWith("b0:")) {
        pts[0]!.bulge = parseTileNum(toks[cur]!.slice(3));
        cur += 1;
      }
      let vx = x0;
      let vy = y0;
      for (let j = 1; j < n; j += 1) {
        vx = Number((vx + parseTileNum(toks[cur++])).toFixed(6));
        vy = Number((vy + parseTileNum(toks[cur++])).toFixed(6));
        const pt: { x: number; y: number; bulge?: number } = { x: vx, y: vy };
        if (cur < end && toks[cur]!.startsWith(`b${j}:`)) {
          pt.bulge = parseTileNum(toks[cur++]!.slice(`b${j}:`.length));
        }
        pts.push(pt);
      }
      entities.push({ id, kind: "polyline", layer, closed, points: pts });
      px = x0;
      py = y0;
    } else if (op === "T" && end === 3) {
      const x1 = Number((px + parseTileNum(toks[1])).toFixed(6));
      const y1 = Number((py + parseTileNum(toks[2])).toFixed(6));
      entities.push({ id, kind: "point", layer, x1, y1 });
      px = x1;
      py = y1;
    } else {
      throw Error("TILE_CORRUPT");
    }
  }

  if (entities.length !== expectedCount) throw Error("TILE_COUNT_MISMATCH");
  return { tileId, width, height, idPrefix, entities };
}

const round6 = (v: number): number => Math.round(v * 1_000_000) / 1_000_000;

/**
 * Single-pass zero-split TILE1 aperture query returning only entities whose
 * conservative bounding box intersects `[minX, minY, maxX, maxY]`.
 * Avoids `split("\n")`/`split(" ")`/`toFixed(6)` allocation across 10k rows
 * so cold hovers on untouched tiles stay well under the 50 ms OSNAP budget.
 */
export function collectTileEntitiesInBox(
  text: string,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): CadEntity2D[] {
  if (!isTileSourceText(text)) throw Error("TILE_BAD_MAGIC");
  const len = text.length;
  let pos = 0;
  let lineEnd = text.indexOf("\n", pos);
  if (lineEnd < 0) lineEnd = len;
  const header = text.slice(0, lineEnd).split(" ");
  if (header.length < 6 || header[0] !== "TILE1") throw Error("TILE_BAD_HEADER");
  const expectedCount = Number(header[4]);
  const idPrefix = header[5]!;
  if (!Number.isInteger(expectedCount) || expectedCount < 0) throw Error("TILE_BAD_HEADER");
  pos = lineEnd + 1;

  let layers = ["0"];
  if (pos < len && text.startsWith("LAYERS ", pos)) {
    lineEnd = text.indexOf("\n", pos);
    if (lineEnd < 0) lineEnd = len;
    layers = text
      .slice(pos + 7, lineEnd)
      .split(",")
      .map((s) => decodeURIComponent(s));
    pos = lineEnd + 1;
  }

  let cur = 0;
  let curLineEnd = 0;
  const readNum = (): number => {
    while (cur < curLineEnd && text.charCodeAt(cur) === 32) cur += 1;
    if (cur >= curLineEnd) throw Error("TILE_CORRUPT");
    const c0 = text.charCodeAt(cur);
    let sign = 1;
    if (c0 === 45) {
      sign = -1;
      cur += 1;
    } else if (c0 === 43) {
      cur += 1;
    }
    const start = cur;
    let intPart = 0;
    let hasDigits = false;
    while (cur < curLineEnd) {
      const c = text.charCodeAt(cur);
      if (c >= 48 && c <= 57) {
        intPart = intPart * 10 + (c - 48);
        hasDigits = true;
        cur += 1;
      } else {
        break;
      }
    }
    let val = intPart;
    if (cur < curLineEnd && text.charCodeAt(cur) === 46) {
      cur += 1;
      let frac = 0;
      let scale = 1;
      while (cur < curLineEnd) {
        const c = text.charCodeAt(cur);
        if (c >= 48 && c <= 57) {
          frac = frac * 10 + (c - 48);
          scale *= 10;
          hasDigits = true;
          cur += 1;
        } else {
          break;
        }
      }
      val = intPart + frac / scale;
    }
    if (cur < curLineEnd) {
      const next = text.charCodeAt(cur);
      if (next !== 32) {
        // Scientific notation or malformed token: defer to strict Number() check.
        let tokEnd = cur;
        while (tokEnd < curLineEnd && text.charCodeAt(tokEnd) !== 32) tokEnd += 1;
        const n = Number(text.slice(sign === -1 || c0 === 43 ? start - 1 : start, tokEnd));
        cur = tokEnd;
        if (!Number.isFinite(n)) throw Error("TILE_CORRUPT");
        return n;
      }
    }
    if (!hasDigits) throw Error("TILE_CORRUPT");
    return sign * val;
  };

  const parseMeta = (start: number, end: number): { layerIdx: number; customId?: string } => {
    let layerIdx = 0;
    let customId: string | undefined;
    let p = start;
    while (p < end) {
      while (p < end && text.charCodeAt(p) === 32) p += 1;
      if (p >= end) break;
      const ch = text.charCodeAt(p);
      let tokEnd = text.indexOf(" ", p);
      if (tokEnd < 0 || tokEnd > end) tokEnd = end;
      if (ch === 35 /* # */) {
        customId = decodeURIComponent(text.slice(p + 1, tokEnd));
      } else if (ch === 64 /* @ */) {
        layerIdx = Number(text.slice(p + 1, tokEnd));
        if (!Number.isInteger(layerIdx) || layerIdx < 0 || layerIdx >= layers.length) {
          throw Error("TILE_BAD_LAYER");
        }
      } else {
        throw Error("TILE_CORRUPT");
      }
      p = tokEnd + 1;
    }
    return { layerIdx, customId };
  };

  const hits: CadEntity2D[] = [];
  let px = 0;
  let py = 0;
  let idx = 0;
  while (pos < len) {
    lineEnd = text.indexOf("\n", pos);
    if (lineEnd < 0) lineEnd = len;
    if (lineEnd === pos) {
      pos += 1;
      continue;
    }
    const op = text.charCodeAt(pos);
    cur = pos + 1;
    curLineEnd = lineEnd;
    const entIdx = idx++;
    if (op === 76 /* L */) {
      const x1 = round6(px + readNum());
      const y1 = round6(py + readNum());
      const x2 = round6(x1 + readNum());
      const y2 = round6(y1 + readNum());
      px = x1;
      py = y1;
      const bx0 = x1 < x2 ? x1 : x2;
      const bx1 = x1 > x2 ? x1 : x2;
      const by0 = y1 < y2 ? y1 : y2;
      const by1 = y1 > y2 ? y1 : y2;
      if (bx1 >= minX && bx0 <= maxX && by1 >= minY && by0 <= maxY) {
        const meta = parseMeta(cur, curLineEnd);
        hits.push({
          id: meta.customId ?? `${idPrefix}${entIdx}`,
          kind: "line",
          layer: layers[meta.layerIdx] ?? "0",
          x1,
          y1,
          x2,
          y2,
        });
      }
    } else if (op === 67 /* C */) {
      const cx = round6(px + readNum());
      const cy = round6(py + readNum());
      const r = readNum();
      px = cx;
      py = cy;
      if (cx + r >= minX && cx - r <= maxX && cy + r >= minY && cy - r <= maxY) {
        const meta = parseMeta(cur, curLineEnd);
        hits.push({
          id: meta.customId ?? `${idPrefix}${entIdx}`,
          kind: "circle",
          layer: layers[meta.layerIdx] ?? "0",
          cx,
          cy,
          r,
        });
      }
    } else if (op === 65 /* A */) {
      const cx = round6(px + readNum());
      const cy = round6(py + readNum());
      const r = readNum();
      const startAngleDeg = readNum();
      const endAngleDeg = round6(startAngleDeg + readNum());
      px = cx;
      py = cy;
      if (cx + r >= minX && cx - r <= maxX && cy + r >= minY && cy - r <= maxY) {
        const meta = parseMeta(cur, curLineEnd);
        hits.push({
          id: meta.customId ?? `${idPrefix}${entIdx}`,
          kind: "arc",
          layer: layers[meta.layerIdx] ?? "0",
          cx,
          cy,
          r,
          startAngleDeg,
          endAngleDeg,
        });
      }
    } else if (op === 80 /* P */) {
      const x0 = round6(px + readNum());
      const y0 = round6(py + readNum());
      const closed = readNum() === 1;
      const n = readNum();
      if (!Number.isInteger(n) || n < 2) throw Error("TILE_BAD_POLYLINE");
      const metaStartSave = cur;
      let b0 = 0;
      while (cur < curLineEnd && text.charCodeAt(cur) === 32) cur += 1;
      if (cur < curLineEnd && text.charCodeAt(cur) === 98 /* b */) {
        const colon = text.indexOf(":", cur);
        if (colon < 0 || colon >= curLineEnd) throw Error("TILE_BAD_POLYLINE");
        cur = colon + 1;
        b0 = readNum();
      }
      let vx = x0;
      let vy = y0;
      let bx0 = x0;
      let bx1 = x0;
      let by0 = y0;
      let by1 = y0;
      let maxPad = 0;
      let prevX = x0;
      let prevY = y0;
      let prevBulge = b0;
      for (let j = 1; j < n; j += 1) {
        vx = round6(vx + readNum());
        vy = round6(vy + readNum());
        if (prevBulge !== 0) {
          const pad = Math.hypot(vx - prevX, vy - prevY) * Math.abs(prevBulge) * 0.5;
          if (pad > maxPad) maxPad = pad;
        }
        if (vx < bx0) bx0 = vx;
        if (vx > bx1) bx1 = vx;
        if (vy < by0) by0 = vy;
        if (vy > by1) by1 = vy;
        let b = 0;
        while (cur < curLineEnd && text.charCodeAt(cur) === 32) cur += 1;
        if (cur < curLineEnd && text.charCodeAt(cur) === 98 /* b */) {
          const colon = text.indexOf(":", cur);
          if (colon < 0 || colon >= curLineEnd) throw Error("TILE_BAD_POLYLINE");
          cur = colon + 1;
          b = readNum();
        }
        prevX = vx;
        prevY = vy;
        prevBulge = b;
      }
      if (closed && prevBulge !== 0) {
        const pad = Math.hypot(x0 - prevX, y0 - prevY) * Math.abs(prevBulge) * 0.5;
        if (pad > maxPad) maxPad = pad;
      }
      px = x0;
      py = y0;
      if (bx1 + maxPad >= minX && bx0 - maxPad <= maxX && by1 + maxPad >= minY && by0 - maxPad <= maxY) {
        // Re-parse only the rare intersecting polyline to materialize its vertices.
        const metaEnd = cur;
        cur = metaStartSave;
        const pts: Array<{ x: number; y: number; bulge?: number }> = [{ x: x0, y: y0 }];
        while (cur < curLineEnd && text.charCodeAt(cur) === 32) cur += 1;
        if (cur < curLineEnd && text.charCodeAt(cur) === 98 /* b */) {
          const colon = text.indexOf(":", cur);
          cur = colon + 1;
          pts[0]!.bulge = readNum();
        }
        let rx = x0;
        let ry = y0;
        for (let j = 1; j < n; j += 1) {
          rx = round6(rx + readNum());
          ry = round6(ry + readNum());
          const pt: { x: number; y: number; bulge?: number } = { x: rx, y: ry };
          while (cur < curLineEnd && text.charCodeAt(cur) === 32) cur += 1;
          if (cur < curLineEnd && text.charCodeAt(cur) === 98 /* b */) {
            const colon = text.indexOf(":", cur);
            cur = colon + 1;
            pt.bulge = readNum();
          }
          pts.push(pt);
        }
        const meta = parseMeta(metaEnd, curLineEnd);
        hits.push({
          id: meta.customId ?? `${idPrefix}${entIdx}`,
          kind: "polyline",
          layer: layers[meta.layerIdx] ?? "0",
          closed,
          points: pts,
        });
      }
    } else if (op === 84 /* T */) {
      const x1 = round6(px + readNum());
      const y1 = round6(py + readNum());
      px = x1;
      py = y1;
      if (x1 >= minX && x1 <= maxX && y1 >= minY && y1 <= maxY) {
        const meta = parseMeta(cur, curLineEnd);
        hits.push({
          id: meta.customId ?? `${idPrefix}${entIdx}`,
          kind: "point",
          layer: layers[meta.layerIdx] ?? "0",
          x1,
          y1,
        });
      }
    } else {
      throw Error("TILE_CORRUPT");
    }
    pos = lineEnd + 1;
  }
  if (idx !== expectedCount) throw Error("TILE_COUNT_MISMATCH");
  return hits;
}
