// SPDX-License-Identifier: MIT
// Bounded Worker-local LRU chunk cache (max 256 chunks) across lowering,
// verification, bounds/annotation scanning, SVG rendering, and snap keying.
// Keys compare exact serialized chunk strings + full context (never short hashes).
import type { CadDocumentAst, SketchEntity2D } from "@heybiubiu/cad-dsl";
import { entityLayer, type CadEntity2D } from "./types.js";

export interface ChunkBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface ChunkBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  gMinX: number;
  gMinY: number;
  gMaxX: number;
  gMaxY: number;
  circles: Array<{ cx: number; cy: number; r: number }>;
  centerLines: Array<{ x1: number; y1: number; x2: number; y2: number }>;
}

export interface ChunkDimBox {
  id: string;
  box: ChunkBox;
  leader?: [number, number, number, number];
}

export interface ChunkGdtBox {
  id: string;
  box: ChunkBox;
}

export interface ChunkCacheContext {
  sketchId: string;
  unit: string;
  layer: string;
  variablesJson: string;
  scaleRatio: number;
  standard: string;
  showHiddenLines: boolean;
  showCenterlines: boolean;
}

export interface CachedChunkEntry {
  readonly key: string;
  readonly blockString: string;
  readonly contextKey: string;
  readonly astEntities?: readonly SketchEntity2D[];
  readonly entityIds: ReadonlySet<string>;
  readonly entities2d: CadEntity2D[];
  readonly bounds: ChunkBounds;
  readonly dimBoxes: ChunkDimBox[];
  readonly gdtBoxes: ChunkGdtBox[];
  readonly svgFragment?: string;
  readonly snapChunkKey: string;
  readonly hasHatch: boolean;
}

type LowerChunk = {
  key: string;
  geometry: CadEntity2D[];
  paint?: { flags: number; svg: string };
};

export const CHUNK_SIZE = 128;
export const MAX_CHUNK_CACHE_ENTRIES = 256;
const simple = new Set(["rect", "point", "line", "arc", "circle"]);

// Signed zero can affect numeric expressions. Do not let JSON coerce it
// or a non-finite input to a key shared with a different drawing.
export function safeJsonKey(value: unknown): string | undefined {
  let safe = true;
  const serialized = JSON.stringify(value, (_key, item) => {
    if (typeof item === "number" && (!Number.isFinite(item) || Object.is(item, -0))) safe = false;
    return item;
  });
  return safe ? serialized : undefined;
}

export function buildChunkCacheKey(blockString: string, ctx: ChunkCacheContext): string | undefined {
  const contextKey = safeJsonKey([
    ctx.sketchId,
    ctx.unit,
    ctx.layer,
    ctx.variablesJson,
    ctx.scaleRatio,
    ctx.standard,
    ctx.showHiddenLines,
    ctx.showCenterlines,
  ]);
  if (contextKey === undefined) return undefined;
  return `${contextKey}\u0000${blockString}`;
}

// Worker-local bounded LRU (max 256 full-pipeline chunk entries).
const chunkLru = new Map<string, CachedChunkEntry>();
const chunkHeads = new WeakMap<CadEntity2D, CachedChunkEntry>();

let previous: { context: string; chunks: LowerChunk[] } | undefined;
const lowerHeads = new WeakMap<CadEntity2D, LowerChunk>();

let chunkStats = { hits: 0, misses: 0, evictions: 0 };

export function getChunkCacheStats() {
  return { ...chunkStats, size: chunkLru.size };
}

export function resetChunkCacheStats(): void {
  chunkStats = { hits: 0, misses: 0, evictions: 0 };
}

export function clearChunkCache(): void {
  chunkLru.clear();
  previous = undefined;
  resetChunkCacheStats();
}

export function getChunkCacheEntry(blockString: string, ctx: ChunkCacheContext): CachedChunkEntry | undefined {
  const key = buildChunkCacheKey(blockString, ctx);
  if (key === undefined) {
    chunkStats.misses += 1;
    return undefined;
  }
  const hit = chunkLru.get(key);
  if (!hit) {
    chunkStats.misses += 1;
    return undefined;
  }
  chunkLru.delete(key);
  chunkLru.set(key, hit);
  chunkStats.hits += 1;
  return hit;
}

export function setChunkCacheEntry(
  blockString: string,
  ctx: ChunkCacheContext,
  data: Omit<CachedChunkEntry, "key" | "blockString" | "contextKey">,
): CachedChunkEntry | undefined {
  const contextKey = safeJsonKey([
    ctx.sketchId,
    ctx.unit,
    ctx.layer,
    ctx.variablesJson,
    ctx.scaleRatio,
    ctx.standard,
    ctx.showHiddenLines,
    ctx.showCenterlines,
  ]);
  if (contextKey === undefined) return undefined;
  const key = `${contextKey}\u0000${blockString}`;
  const entry: CachedChunkEntry = {
    key,
    blockString,
    contextKey,
    ...data,
  };
  if (chunkLru.has(key)) chunkLru.delete(key);
  chunkLru.set(key, entry);
  if (entry.entities2d.length) chunkHeads.set(entry.entities2d[0]!, entry);
  while (chunkLru.size > MAX_CHUNK_CACHE_ENTRIES) {
    const oldest = chunkLru.keys().next().value;
    if (oldest === undefined) break;
    chunkLru.delete(oldest);
    chunkStats.evictions += 1;
  }
  return entry;
}

export function computeChunkBounds(entities: readonly CadEntity2D[]): ChunkBounds {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let gMinX = Infinity;
  let gMinY = Infinity;
  let gMaxX = -Infinity;
  let gMaxY = -Infinity;
  const circles: Array<{ cx: number; cy: number; r: number }> = [];
  const centerLines: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  const expandGeom = (px: number, py: number) => {
    if (px < gMinX) gMinX = px;
    if (py < gMinY) gMinY = py;
    if (px > gMaxX) gMaxX = px;
    if (py > gMaxY) gMaxY = py;
  };
  for (const e of entities) {
    const isGeom = e.kind !== "dimension" && e.kind !== "text" && !e.construction;
    const isCtr = entityLayer(e).toUpperCase().includes("CENTER");
    if (isCtr && typeof e.x1 === "number" && typeof e.y1 === "number" && typeof e.x2 === "number" && typeof e.y2 === "number") {
      centerLines.push({ x1: e.x1, y1: e.y1, x2: e.x2, y2: e.y2 });
    }
    if (typeof e.x1 === "number" && typeof e.y1 === "number") {
      if (e.x1 < minX) minX = e.x1;
      if (e.y1 < minY) minY = e.y1;
      if (e.x1 > maxX) maxX = e.x1;
      if (e.y1 > maxY) maxY = e.y1;
      if (isGeom) expandGeom(e.x1, e.y1);
    }
    if (typeof e.x2 === "number" && typeof e.y2 === "number") {
      if (e.x2 < minX) minX = e.x2;
      if (e.y2 < minY) minY = e.y2;
      if (e.x2 > maxX) maxX = e.x2;
      if (e.y2 > maxY) maxY = e.y2;
      if (isGeom) expandGeom(e.x2, e.y2);
    }
    if (typeof e.cx === "number" && typeof e.cy === "number" && typeof e.r === "number") {
      if (e.cx - e.r < minX) minX = e.cx - e.r;
      if (e.cy - e.r < minY) minY = e.cy - e.r;
      if (e.cx + e.r > maxX) maxX = e.cx + e.r;
      if (e.cy + e.r > maxY) maxY = e.cy + e.r;
      if (isGeom) {
        expandGeom(e.cx - e.r, e.cy - e.r);
        expandGeom(e.cx + e.r, e.cy + e.r);
        circles.push({ cx: e.cx, cy: e.cy, r: e.r });
      }
    }
    if (e.points) {
      for (const p of e.points) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
        if (isGeom) expandGeom(p.x, p.y);
      }
    }
    if (e.textAt) {
      if (e.textAt.x < minX) minX = e.textAt.x;
      if (e.textAt.y < minY) minY = e.textAt.y;
      if (e.textAt.x > maxX) maxX = e.textAt.x;
      if (e.textAt.y > maxY) maxY = e.textAt.y;
    }
    if (e.loops) {
      for (const loop of e.loops) {
        for (const p of loop) {
          if (p.x < minX) minX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.x > maxX) maxX = p.x;
          if (p.y > maxY) maxY = p.y;
          if (isGeom) expandGeom(p.x, p.y);
        }
      }
    }
  }
  return { minX, minY, maxX, maxY, gMinX, gMinY, gMaxX, gMaxY, circles, centerLines };
}

export function mergeChunkBounds(list: readonly ChunkBounds[]): ChunkBounds {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let gMinX = Infinity;
  let gMinY = Infinity;
  let gMaxX = -Infinity;
  let gMaxY = -Infinity;
  const circles: Array<{ cx: number; cy: number; r: number }> = [];
  const centerLines: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  for (const b of list) {
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
    if (b.gMinX < gMinX) gMinX = b.gMinX;
    if (b.gMinY < gMinY) gMinY = b.gMinY;
    if (b.gMaxX > gMaxX) gMaxX = b.gMaxX;
    if (b.gMaxY > gMaxY) gMaxY = b.gMaxY;
    for (const c of b.circles) circles.push(c);
    for (const l of b.centerLines) centerLines.push(l);
  }
  return { minX, minY, maxX, maxY, gMinX, gMinY, gMaxX, gMaxY, circles, centerLines };
}

export function isEligibleSimpleSketch(sketch: CadDocumentAst["sketches"][number]): boolean {
  return (
    sketch.constraints.length === 0 &&
    sketch.entities.length >= 512 &&
    sketch.entities.length <= 32768 &&
    sketch.entities.every((e) => simple.has(e.kind))
  );
}

/**
 * Extract raw 128-entity chunk lines directly from a `serializeChunkedAst` JSON
 * text without calling `JSON.parse` on untouched entity chunks.
 * Returns `undefined` if the text does not match the chunked layout.
 */
export function extractChunkStringsFromText(rawJson: string): {
  shellJson: string;
  chunkLines: string[];
} | undefined {
  const marker = '"entities":[\n';
  const idx = rawJson.indexOf(marker);
  if (idx < 0) return undefined;
  const bodyStart = idx + marker.length;
  const bodyEnd = rawJson.indexOf("\n]", bodyStart);
  if (bodyEnd < 0) return undefined;
  const body = rawJson.slice(bodyStart, bodyEnd);
  const chunkLines = body
    .split(/\n+/)
    .map((line) => (line.endsWith(",") ? line.slice(0, -1) : line))
    .filter((line) => line.length > 0);
  if (!chunkLines.length) return undefined;
  const shellJson = rawJson.slice(0, idx + '"entities":['.length) + rawJson.slice(bodyEnd + 1);
  return { shellJson, chunkLines };
}

export function lowerIndependentChunks(
  sketch: CadDocumentAst["sketches"][number],
  vars: Record<string, number>,
  lower: (e: SketchEntity2D, layer?: string) => CadEntity2D[],
): CadEntity2D[] | undefined {
  const input = sketch.entities;
  if (
    sketch.constraints.length ||
    input.length < 512 ||
    input.length > 12288 ||
    !input.every((e) => simple.has(e.kind))
  )
    return;
  const context = safeJsonKey([sketch.id, sketch.layer, vars]);
  if (context === undefined) return;
  const prior = previous?.context === context ? previous.chunks : [];
  const chunks: LowerChunk[] = [];
  const result: CadEntity2D[] = [];
  let chars = context.length;
  for (let i = 0; i < input.length; i += CHUNK_SIZE) {
    const group = input.slice(i, i + CHUNK_SIZE);
    const key = safeJsonKey(group);
    if (key === undefined) return;
    chars += key.length;
    if (chars > 2 * 1024 * 1024) return;
    let chunk = prior[chunks.length];
    if (chunk?.key !== key) {
      // Fall back to Worker-local LRU entry before re-lowering.
      const lruHit = chunkLru.get(`${safeJsonKey([sketch.id, "mm", sketch.layer ?? "0", safeJsonKey(vars) ?? "{}", 1, "ISO", true, true]) ?? ""}\u0000${key}`);
      if (lruHit && lruHit.blockString === key) {
        chunk = { key, geometry: lruHit.entities2d };
      } else {
        const geometry = group.flatMap((e) => lower(e, sketch.layer));
        // The eligible primitives have only scalar output fields.
        for (const entity of geometry) Object.freeze(entity);
        chunk = { key, geometry };
      }
      if (chunk.geometry.length) lowerHeads.set(chunk.geometry[0]!, chunk);
    }
    chunks.push(chunk);
    result.push(...chunk.geometry);
  }
  previous = { context, chunks };
  return result;
}

export function paintIndependentChunks(
  input: { entities: readonly CadEntity2D[]; showCenterlines?: boolean; showHiddenLines?: boolean },
  paint: (entities: readonly CadEntity2D[]) => string,
): string {
  const { entities } = input;
  // Pattern ids depend on the preceding primitive count; keep that stream whole.
  if (entities.length < 512 || entities.some((e) => e.kind === "hatch")) return paint(entities);
  const flags = Number(input.showCenterlines === false) + 2 * Number(input.showHiddenLines === false);
  let start = 0;
  const pieces: string[] = [];
  for (let i = 0; i < entities.length; i++) {
    const first = entities[i]!;
    const lruChunk = chunkHeads.get(first);
    if (lruChunk && lruChunk.svgFragment !== undefined && lruChunk.entities2d.every((e, j) => entities[i + j] === e)) {
      const ctxShowHidden = input.showHiddenLines !== false;
      const ctxShowCenter = input.showCenterlines !== false;
      if (lruChunk.contextKey.endsWith(`,${ctxShowHidden},${ctxShowCenter}]`)) {
        if (i > start) pieces.push(paint(entities.slice(start, i)));
        pieces.push(lruChunk.svgFragment);
        start = i + lruChunk.entities2d.length;
        i = start - 1;
        continue;
      }
    }
    const chunk = lowerHeads.get(first);
    if (!chunk || !chunk.geometry.every((e, j) => entities[i + j] === e)) continue;
    if (i > start) pieces.push(paint(entities.slice(start, i)));
    if (chunk.paint?.flags === flags) pieces.push(chunk.paint.svg);
    else {
      const svg = paint(chunk.geometry);
      // At most 96 groups, one visibility variant each; do not pin a huge SVG.
      chunk.paint = svg.length <= 98304 ? { flags, svg } : undefined;
      pieces.push(svg);
    }
    start = i + chunk.geometry.length;
    i = start - 1;
  }
  if (!start) return paint(entities);
  if (start < entities.length) pieces.push(paint(entities.slice(start)));
  return pieces.join("");
}
