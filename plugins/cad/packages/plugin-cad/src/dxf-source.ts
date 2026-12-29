// SPDX-License-Identifier: MIT
// Retain the complete text as the authority. The normalized drawing cannot
// represent paper space, proxy records or all of the original object graph.
import type { PluginMcpToolHandler } from "@biubiu/plugin-sdk";
import { invokeCadWasmJson, type RustCadDrawing } from "./wasm-bridge.js";

type Tag = { code: number; value: string; start: number; end: number };
type Line = { handle: string; layer: string; coords: Tag[] };
const units = new Map([
  [1, 25.4],
  [2, 304.8],
  [4, 1],
  [5, 10],
  [6, 1000],
]);
function fail(code: string): never {
  throw new Error("DXF_" + code);
}

function number(value: string) {
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) || !Number.isFinite(Number(value)))
    fail("NUMBER");
  return Number(value);
}

function index(text: string) {
  if (text.length > 16 * 1024 * 1024 || text.includes("\0")) fail("TEXT");
  const layers = new Map<string, number>();
  const lines: Line[] = [];
  const handles = new Set<string>(),
    referenced = new Set<string>();
  let section = "",
    eof = false,
    unit: number | undefined;
  let tags: Tag[] = [];
  function record() {
    if (!tags.length) return;
    const kind = tags[0]!.value;
    function tag(code: number) {
      const matches = tags.filter((t) => t.code === code);
      if (matches.length > 1) fail("AMBIGUOUS_TAG");
      return matches[0];
    }
    if (kind === "SECTION") {
      if (section || tags[1]?.code !== 2) fail("SECTION");
      section = tags[1].value;
      if (section === "HEADER") {
        for (const [i, t] of tags.entries()) {
          if (t.code !== 9 || t.value !== "$INSUNITS") continue;
          if (unit !== undefined || tags[i + 1]?.code !== 70) fail("UNITS");
          unit = number(tags[i + 1]!.value);
        }
      }
    } else if (kind === "ENDSEC") {
      if (!section) fail("SECTION");
      section = "";
    } else if (kind === "EOF") {
      if (section || tags.length !== 1) fail("EOF");
      eof = true;
    } else if (section) {
      for (const t of tags) {
        // An IDBUFFER lists handles only; moving a line preserves its identity.
        if (kind === "IDBUFFER" && t.code === 330) continue;
        if ((t.code >= 330 && t.code <= 369) || t.code === 1005) referenced.add(t.value.toUpperCase());
        if (t.code !== (kind === "DIMSTYLE" ? 105 : 5)) continue;
        const h = t.value.toUpperCase();
        if (!/^[A-F0-9]{1,16}$/.test(h)) continue;
        if (handles.has(h)) fail("DUPLICATE_HANDLE");
        handles.add(h);
      }
      if (section === "TABLES" && kind === "LAYER") {
        const name = tag(2)?.value.toUpperCase() ?? fail("LAYER");
        if (layers.has(name)) fail("DUPLICATE_LAYER");
        layers.set(name, number(tag(70)?.value ?? fail("LAYER_FLAGS")));
      }
      if (
        section === "ENTITIES" &&
        kind === "LINE" &&
        (tag(67)?.value ?? "0") === "0" &&
        (tag(410)?.value.toUpperCase() ?? "MODEL") === "MODEL" &&
        !tags.some((t) => t.code === 102 || t.code >= 1000)
      ) {
        const handle = tag(5)?.value.toUpperCase();
        const layer = tag(8)?.value;
        if (handle && layer && /^[A-F0-9]{1,16}$/.test(handle)) {
          const coords = [10, 20, 11, 21].map((c) => tag(c) ?? fail("COORDINATE"));
          for (const t of coords) number(t.value);
          lines.push({ handle, layer, coords });
        }
      }
    }
  }
  let offset = 0;
  function read() {
    const start = offset;
    let end = text.indexOf("\n", start);
    if (end < 0) end = text.length;
    offset = end + 1;
    if (text[end - 1] === "\r") end--;
    return { start, end, value: text.slice(start, end).trim() };
  }
  while (offset < text.length) {
    const key = read().value;
    if (!key && !text.slice(offset).trim()) break;
    if (!/^\d{1,4}$/.test(key) || offset >= text.length) fail("GROUP");
    const code = Number(key);
    const value = read();
    if (code === 999) continue;
    if (code === 0) {
      record();
      tags = [];
    }
    if (eof || (!tags.length && code !== 0)) fail("STRUCTURE");
    tags.push({ code, ...value });
  }
  record();
  if (!eof) fail("EOF");
  const mm = units.get(unit ?? -1) ?? fail("UNITS");
  const editable = lines.filter(
    (l) => !referenced.has(l.handle) && ((layers.get(l.layer.toUpperCase()) ?? 255) & 21) === 0,
  );
  return { editable, unit, mm };
}

function parse(text: string) {
  return invokeCadWasmJson<{ drawing: RustCadDrawing }>("io.import_dxf", { dxf: text }).drawing;
}

export const cadPatchDxfTool: PluginMcpToolHandler = {
  name: "cad_patch_dxf",
  async execute(input) {
    try {
      if (!input || typeof input !== "object") fail("INPUT");
      const { textContent, move, offset = 0 } = input as Record<string, unknown>;
      if (
        typeof textContent !== "string" ||
        typeof offset !== "number" ||
        !Number.isSafeInteger(offset) ||
        offset < 0
      )
        fail("INPUT");
      const { editable, unit, mm } = index(textContent);
      const original = parse(textContent);
      const summary = {
        entityCount: original.entities.length,
        unit,
        mmPerUnit: mm,
        editableCount: editable.length,
      };
      if (move === undefined) {
        const lines = editable
          .slice(offset, offset + 64)
          .map(({ handle, layer, coords }) => ({ handle, layer, xy: coords.map((t) => number(t.value)) }));
        return { result: { ok: true, ...summary, offset, lines } };
      }
      if (!move || typeof move !== "object") fail("MOVE");
      const { handle, dxMm, dyMm } = move as Record<string, unknown>;
      if (
        typeof handle !== "string" ||
        typeof dxMm !== "number" ||
        typeof dyMm !== "number" ||
        !Number.isFinite(dxMm) ||
        !Number.isFinite(dyMm) ||
        (!dxMm && !dyMm)
      )
        fail("MOVE");
      const line = editable.find((l) => l.handle === handle.toUpperCase()) ?? fail("NOT_EDITABLE");
      const delta = [dxMm / mm, dyMm / mm];
      let output = textContent;
      const patches = line.coords
        .map((t, i) => ({ ...t, shift: delta[i % 2]! }))
        .sort((a, b) => b.start - a.start);
      for (const t of patches) {
        if (!t.shift) continue;
        const old = number(t.value);
        const next = old + t.shift;
        if (!Number.isFinite(next) || next === old || Math.abs(next - old - t.shift) * mm > 1e-6)
          fail("PRECISION");
        output = output.slice(0, t.start) + String(next) + output.slice(t.end);
      }
      if (parse(output).entities.length !== original.entities.length) fail("REOPEN");
      return { result: { ok: true, ...summary, handle: line.handle, textContent: output } };
    } catch (error) {
      return { result: { ok: false, error: error instanceof Error ? error.message : "DXF_INVALID" } };
    }
  },
};
