import { sheetLayout, fmtNum } from "./svg-render.js";
// SPDX-License-Identifier: MIT
import type { SnapGuide, SnapProvider } from "@biubiu/plugin-sdk";
import { ensureCadWasmInstance, invokeCadWasmJson } from "./wasm-bridge.js";
import { drawingEntities } from "./sheet-source.js";
import { collectTileEntitiesInBox, isTileSourceText, unpackSourceBlocks } from "./source-code.js";
import { resolveSketchGeometry } from "./sketch-geometry.js";
import { entityIsVisible, type CadEntity2D, type CadSheetProps, type CadSketchProps } from "./types.js";
import { tCad } from "./i18n.js";

type Node = Parameters<SnapProvider["computeSnaps"]>[0]["nearbyNodes"][number];
type Hit = { mode: string; point: [number, number] };
type IndexEntry = { instance: WebAssembly.Instance; key: string; handle: number };

let cached: IndexEntry | undefined;
const MAX_SHEET_INDICES = 128;
const sheetIndices = new Map<string, IndexEntry>();

function isTileProps(props: Record<string, unknown>): boolean {
  return props.tileId !== undefined || props.compactPaths === true;
}

export function hasEntityModel(n: Node): boolean {
  const m = n.pluginMeta as Record<string, unknown> | undefined;
  return (
    !!m && (Array.isArray(m.entities) || m.sourceSheet !== undefined || m.tileId !== undefined || !!m.solid || !!m.features || !!m.mesh)
  );
}

function primitives(nodes: readonly Node[], compiled?: readonly CadEntity2D[]) {
  const out: Record<string, unknown>[] = [];
  for (const n of nodes) {
    const props = n.pluginMeta as Record<string, unknown>;
    const tile = isTileProps(props);
    const entities =
      props.sourceSheet !== undefined
        ? (compiled ?? drawingEntities(props))
        : resolveSketchGeometry(props as CadSketchProps).entities;
    const sheet = props as CadSheetProps;
    // Spatial tiles store world-scale local mm geometry with no paper-frame centering offset.
    const frame = !tile && props.sourceSheet !== undefined && entities ? sheetLayout({ ...sheet, entities }) : undefined;
    const scale = frame?.paperScale ?? 1;
    const x = n.x + (frame ? Number(fmtNum(frame.tx)) : 0);
    const y = n.y + (frame ? Number(fmtNum(frame.ty)) : 0);
    for (const e of entities ?? []) {
      if (!entityIsVisible(e, props)) continue;
      const id = n.id + ":" + e.id;
      const kind = e.kind;
      if (kind === "line" && [e.x1, e.y1, e.x2, e.y2].every(Number.isFinite)) {
        out.push({
          id,
          kind,
          start: [x + scale * e.x1!, y + scale * e.y1!],
          end: [x + scale * e.x2!, y + scale * e.y2!],
        });
      } else if ((kind === "circle" || kind === "arc") && [e.cx, e.cy, e.r].every(Number.isFinite) && e.r! > 0) {
        const center = [x + scale * e.cx!, y + scale * e.cy!];
        if (kind === "circle") out.push({ id, kind, center, radius: scale * e.r! });
        else if (Number.isFinite(e.startAngleDeg) && Number.isFinite(e.endAngleDeg)) {
          out.push({
            id,
            kind,
            center,
            radius: scale * e.r!,
            startAngle: (e.startAngleDeg! * Math.PI) / 180,
            endAngle: (e.endAngleDeg! * Math.PI) / 180,
          });
        }
      } else if (kind === "polyline" && e.points?.length) {
        out.push({
          id,
          kind,
          closed: e.closed,
          vertices: e.points.map((p) => ({ x: x + scale * p.x, y: y + scale * p.y, bulge: p.bulge ?? 0 })),
        });
      }
    }
  }
  return out;
}

// Bounded LRU of compiled sheet / spatial tile OSNAP indices so multi-tile
// 1M-entity canvases never rebuild untouched tiles on pointer moves or edits.
function sheetKey(p: Record<string, unknown>) {
  return JSON.stringify([
    p.sourceCode,
    p.sourceSheet,
    p.tileId ?? null,
    p.compactPaths === true,
    p.sheetSize,
    p.orientation,
    p.scaleRatio,
    p.showHiddenLines !== false,
    p.showCenterlines !== false,
  ]);
}

function dropIndexEntry(entry: IndexEntry | undefined) {
  if (!entry) return;
  try {
    invokeCadWasmJson("geom2d.osnap_drop", { handle: entry.handle });
  } catch {
    // Ignore stale/reset WASM instance drops.
  }
}

function ensureSheetIndex(instance: WebAssembly.Instance, props: Record<string, unknown>, compiled?: readonly CadEntity2D[]): IndexEntry {
  const key = sheetKey(props);
  const existing = sheetIndices.get(key);
  if (existing && existing.instance === instance) {
    sheetIndices.delete(key);
    sheetIndices.set(key, existing);
    return existing;
  }
  if (existing) {
    sheetIndices.delete(key);
  }
  const entities = primitives(
    [{ id: String(props.tileId ?? "sheet"), x: 0, y: 0, width: 0, height: 0, pluginMeta: props }],
    compiled,
  );
  const { handle } = invokeCadWasmJson<{ handle: number }>("geom2d.osnap_index", { entities });
  const entry: IndexEntry = { instance, key, handle };
  sheetIndices.set(key, entry);
  while (sheetIndices.size > MAX_SHEET_INDICES) {
    const oldestKey = sheetIndices.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = sheetIndices.get(oldestKey);
    sheetIndices.delete(oldestKey);
    if (oldest && oldest.instance === instance) dropIndexEntry(oldest);
  }
  return entry;
}

export function invalidateTileSnapIndex(tileId: string): void {
  const token = JSON.stringify(tileId);
  for (const [key, entry] of [...sheetIndices.entries()]) {
    if (key.includes(token)) {
      sheetIndices.delete(key);
      if (ensureCadWasmInstance() === entry.instance) dropIndexEntry(entry);
    }
  }
}

export function warmTileSnapIndex(props: Record<string, unknown>, compiled?: readonly CadEntity2D[]): boolean {
  const instance = ensureCadWasmInstance();
  if (!instance || props.sourceSheet === undefined || typeof props.sourceCode !== "string") return false;
  ensureSheetIndex(instance, props, compiled);
  return true;
}

export function indexCompiledSheet(props: CadSheetProps) {
  const instance = ensureCadWasmInstance();
  if (!instance || props.sourceSheet === undefined || !props.entities || props.entities.length < 512) return;
  ensureSheetIndex(instance, props, props.entities);
}

function queryRaw(handle: number, x: number, y: number, radius: number, dx = 0, dy = 0): Array<{ mode: string; x: number; y: number; dist: number }> {
  // A scaled drawing can contain thousands of endpoints inside the cursor
  // aperture. Once eight nearer guides exist, farther hits cannot rank.
  let hits: Hit[] = [];
  for (const r of [radius / 64, radius / 16, radius / 4, radius]) {
    hits = invokeCadWasmJson<{ hits: Hit[] }>("geom2d.osnap_query", {
      handle,
      cursor: [x - dx, y - dy],
      radius: r,
    }).hits;
    if (hits.length >= 8) break;
  }
  return hits.slice(0, 8).map(({ mode, point: [px, py] }) => {
    const wx = px + dx;
    const wy = py + dy;
    return { mode, x: wx, y: wy, dist: Math.hypot(wx - x, wy - y) };
  });
}

function query(handle: number, x: number, y: number, radius: number, dx = 0, dy = 0): SnapGuide[] {
  return queryRaw(handle, x, y, radius, dx, dy).map(({ mode, x: wx, y: wy }) => ({
    kind: "point",
    x: wx,
    y: wy,
    label: tCad("snap." + mode),
  }));
}

// IPC clones arrays on each move. Compare the actual model and placement,
// not array identity, counts, or an unchecked caller-supplied revision.
export function entitySnaps(nodes: readonly Node[], x: number, y: number, radius: number): SnapGuide[] {
  const instance = ensureCadWasmInstance();
  if (!instance || !nodes.length) return [];

  // Filter to nodes whose bounding box intersects pointerWorld +/- radius when spatial tiles are present.
  const hasTile = nodes.some((n) => isTileProps(n.pluginMeta as Record<string, unknown>));
  if (hasTile) {
    const hits: Array<{ mode: string; x: number; y: number; dist: number }> = [];
    for (const n of nodes) {
      const p = n.pluginMeta as Record<string, unknown>;
      const minX = Math.min(n.x, n.x + n.width);
      const maxX = Math.max(n.x, n.x + n.width);
      const minY = Math.min(n.y, n.y + n.height);
      const maxY = Math.max(n.y, n.y + n.height);
      if (maxX < x - radius || minX > x + radius || maxY < y - radius || minY > y + radius) continue;
      if (p.sourceSheet !== undefined) {
        const key = sheetKey(p);
        const existing = sheetIndices.get(key);
        if (existing && existing.instance === instance) {
          sheetIndices.delete(key);
          sheetIndices.set(key, existing);
          hits.push(...queryRaw(existing.handle, x, y, radius, n.x, n.y));
          continue;
        }
        if (typeof p.sourceCode === "string") {
          const { text: raw } = unpackSourceBlocks(p.sourceCode);
          if (isTileSourceText(raw)) {
            const nearby = collectTileEntitiesInBox(
              raw,
              x - n.x - radius,
              y - n.y - radius,
              x - n.x + radius,
              y - n.y + radius,
            );
            if (nearby.length) {
              const prims = primitives([n], nearby);
              if (prims.length) {
                const { handle } = invokeCadWasmJson<{ handle: number }>("geom2d.osnap_index", { entities: prims });
                try {
                  // Aperture is already pre-filtered to `radius` with ~10-30 candidates,
                  // so a single WASM query avoids 3 extra progressive-radius round-trips.
                  const q = invokeCadWasmJson<{ hits: Hit[] }>("geom2d.osnap_query", {
                    handle,
                    cursor: [x, y],
                    radius,
                  }).hits;
                  for (const { mode, point: [px, py] } of q.slice(0, 8)) {
                    hits.push({ mode, x: px, y: py, dist: Math.hypot(px - x, py - y) });
                  }
                } finally {
                  dropIndexEntry({ instance, key, handle });
                }
              }
            }
            continue;
          }
        }
        const idx = ensureSheetIndex(instance, p);
        hits.push(...queryRaw(idx.handle, x, y, radius, n.x, n.y));
      } else {
        const key = JSON.stringify([n.id, n.x, n.y, p]);
        if (!cached || cached.key !== key || cached.instance !== instance) {
          if (cached?.instance === instance) dropIndexEntry(cached);
          cached = undefined;
          const { handle } = invokeCadWasmJson<{ handle: number }>("geom2d.osnap_index", {
            entities: primitives([n]),
          });
          cached = { instance, key, handle };
        }
        hits.push(...queryRaw(cached.handle, x, y, radius));
      }
    }
    hits.sort((a, b) => a.dist - b.dist);
    return hits.slice(0, 8).map(({ mode, x: wx, y: wy }) => ({
      kind: "point",
      x: wx,
      y: wy,
      label: tCad("snap." + mode),
    }));
  }

  if (nodes.length === 1) {
    const n = nodes[0]!;
    const p = n.pluginMeta as Record<string, unknown>;
    if (p.sourceSheet !== undefined) {
      const key = sheetKey(p);
      const existing = sheetIndices.get(key);
      if (existing && existing.instance === instance) {
        sheetIndices.delete(key);
        sheetIndices.set(key, existing);
        return query(existing.handle, x, y, radius, n.x, n.y);
      }
    }
  }
  const key = JSON.stringify(nodes.map((n) => [n.id, n.x, n.y, n.pluginMeta]));
  if (!cached || cached.key !== key || cached.instance !== instance) {
    if (cached?.instance === instance) dropIndexEntry(cached);
    cached = undefined;
    const { handle } = invokeCadWasmJson<{ handle: number }>("geom2d.osnap_index", {
      entities: primitives(nodes),
    });
    cached = { instance, key, handle };
  }
  return query(cached.handle, x, y, radius);
}
