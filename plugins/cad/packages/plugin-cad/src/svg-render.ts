import { paintIndependentChunks } from "./drawing-chunks.js";
import { triangleBatches } from "./triangle-batches.js";
import type { CadEntity2D, CadMesh3D, CadSheetSize, CadStandard } from "./types.js";
import { type SectionPlane, type CadViewKind, isViewKind, entityLayer, entityIsVisible, sheetDimensions, type CadOrientation } from "./types.js";
import { utf8Encode } from "./utf8.js";
import { dimensionMeasurement } from "./transform-2d.js";

export function escXml(raw: unknown): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function utf8ByteLength(text: string): number {
  return utf8Encode(text).byteLength;
}

export function fmtNum(n: number, digits = 3): string {
  if (!Number.isFinite(n)) return "0";
  const rounded = Number(n.toFixed(digits));
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

/**
 * Simple FNV-1a 64-bit hex hash (pure JS, zero node:crypto dependency) for deterministic `paramHash`.
 */
export function fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5 >>> 0;
  let h2 = 0x811c9dc5 >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

export function buildPortableFallbackNodes(input: {
  idPrefix: string;
  title: string;
  subtitle: string;
  width: number;
  height: number;
  entities?: ReadonlyArray<CadEntity2D>;
  accentColor?: string;
}): Array<Record<string, unknown>> {
  const { idPrefix, title, subtitle, width, height, entities } = input;
  const w = Math.max(10, width);
  const h = Math.max(10, height);
  const accent = input.accentColor ?? "#0369A1";
  const nodes: Array<Record<string, unknown>> = [
    {
      id: `${idPrefix}_paper`,
      type: "rectangle",
      name: `${title} Sheet`,
      x: 0,
      y: 0,
      width: w,
      height: h,
      fill: [{ type: "color", color: "#FFFFFF" }],
      stroke: { thickness: 0.7, fill: [{ type: "color", color: "#0F172A" }] },
    },
    {
      id: `${idPrefix}_border`,
      type: "rectangle",
      name: "Inner Border",
      x: Math.min(10, w * 0.04),
      y: Math.min(10, h * 0.04),
      width: Math.max(4, w - Math.min(20, w * 0.08)),
      height: Math.max(4, h - Math.min(20, h * 0.08)),
      fill: [],
      stroke: { thickness: 0.35, fill: [{ type: "color", color: "#475569" }] },
    },
    {
      id: `${idPrefix}_title`,
      type: "text",
      name: "Title",
      x: Math.min(16, w * 0.06),
      y: Math.max(4, h - Math.min(24, h * 0.14)),
      width: Math.max(20, w * 0.65),
      height: Math.min(12, h * 0.08),
      content: title,
      fontSize: Math.max(3.5, Math.min(14, h * 0.032)),
      fill: [{ type: "color", color: "#0F172A" }],
    },
    {
      id: `${idPrefix}_meta`,
      type: "text",
      name: "Metadata",
      x: Math.min(16, w * 0.06),
      y: Math.max(4, h - Math.min(13, h * 0.075)),
      width: Math.max(20, w * 0.65),
      height: Math.min(8, h * 0.05),
      content: subtitle,
      fontSize: Math.max(2.8, Math.min(10, h * 0.022)),
      fill: [{ type: "color", color: accent }],
    },
  ];

  if (entities && entities.length > 0) {
    // Include up to 64 simplified native vector fallback primitives so uninstalled hosts see real geometry.
    const cap = Math.min(entities.length, 64);
    for (let i = 0; i < cap; i += 1) {
      const e = entities[i]!;
      if (e.kind === "line" && typeof e.x1 === "number" && typeof e.y1 === "number" && typeof e.x2 === "number" && typeof e.y2 === "number") {
        nodes.push({
          id: `${idPrefix}_fb_${i}`,
          type: "path",
          name: e.id || `line_${i}`,
          x: Math.min(e.x1, e.x2),
          y: Math.min(e.y1, e.y2),
          width: Math.max(1, Math.abs(e.x2 - e.x1)),
          height: Math.max(1, Math.abs(e.y2 - e.y1)),
          geometry: `M ${fmtNum(e.x1 - Math.min(e.x1, e.x2))} ${fmtNum(e.y1 - Math.min(e.y1, e.y2))} L ${fmtNum(e.x2 - Math.min(e.x1, e.x2))} ${fmtNum(e.y2 - Math.min(e.y1, e.y2))}`,
          stroke: { thickness: 0.5, fill: [{ type: "color", color: "#0F172A" }] },
        });
      } else if (e.kind === "circle" && typeof e.cx === "number" && typeof e.cy === "number" && typeof e.r === "number") {
        const d = Math.max(1, e.r * 2);
        nodes.push({
          id: `${idPrefix}_fb_${i}`,
          type: "ellipse",
          name: e.id || `circle_${i}`,
          x: e.cx - e.r,
          y: e.cy - e.r,
          width: d,
          height: d,
          fill: [],
          stroke: { thickness: 0.5, fill: [{ type: "color", color: "#0F172A" }] },
        });
      }
    }
  }

  return nodes;
}

export function entityPathData(e: CadEntity2D): string {
  if (e.kind === "arc" && typeof e.cx === "number" && typeof e.cy === "number" && typeof e.r === "number") {
    const a0 = ((e.startAngleDeg ?? 0) * Math.PI) / 180;
    const a1 = ((e.endAngleDeg ?? 90) * Math.PI) / 180;
    const sx = e.cx + e.r * Math.cos(a0);
    const sy = e.cy + e.r * Math.sin(a0);
    const ex = e.cx + e.r * Math.cos(a1);
    const ey = e.cy + e.r * Math.sin(a1);
    const tau = Math.PI * 2;
    const sweep = 1;
    const large = ((a1 - a0) % tau + tau) % tau > Math.PI ? 1 : 0;
    return `M ${fmtNum(sx)} ${fmtNum(sy)} A ${fmtNum(e.r)} ${fmtNum(e.r)} 0 ${large} ${sweep} ${fmtNum(ex)} ${fmtNum(ey)}`;
  } else if (e.kind === "polyline" && Array.isArray(e.points) && e.points.length >= 2) {
    const segs: string[] = [`M ${fmtNum(e.points[0]!.x)} ${fmtNum(e.points[0]!.y)}`];
    for (let i = 1; i < e.points.length + (e.closed ? 1 : 0); i += 1) {
      const prev = e.points[i - 1]!;
      const curr = e.points[i % e.points.length]!;
      const bulge = prev.bulge ?? 0;
      if (Math.abs(bulge) > 1e-6) {
        const chord = Math.hypot(curr.x - prev.x, curr.y - prev.y);
        const theta = 4 * Math.atan(Math.abs(bulge));
        const r = chord / (2 * Math.sin(theta * 0.5));
        const sweep = bulge > 0 ? 1 : 0;
        const large = Math.abs(bulge) > 1 ? 1 : 0;
        segs.push(`A ${fmtNum(r)} ${fmtNum(r)} 0 ${large} ${sweep} ${fmtNum(curr.x)} ${fmtNum(curr.y)}`);
      } else {
        segs.push(`L ${fmtNum(curr.x)} ${fmtNum(curr.y)}`);
      }
    }
    if (e.closed) segs.push("Z");
    return segs.join(" ");
  }
  return "";
}

const GDT_VECTOR_SYMBOLS = new Set([
  "⏥", "⏤", "○", "⌭", "⌒", "⌓", "∥", "⊥", "∠", "⌖", "◎", "⌯", "↗", "⌰",
]);

function normalizeSvgTextGlyphs(raw: string): string {
  return raw.replaceAll("\u2300", "\u00D8");
}

function arrowHeadPath(tipX: number, tipY: number, fromX: number, fromY: number, fill: string, len = 2.2, halfW = 0.45, minDist = 4.5): string {
  const dx = tipX - fromX;
  const dy = tipY - fromY;
  const dist = Math.hypot(dx, dy);
  if (dist < minDist) return "";
  const ux = dx / dist;
  const uy = dy / dist;
  const bx = tipX - ux * len;
  const by = tipY - uy * len;
  const px = -uy * halfW;
  const py = ux * halfW;
  return `<path d="M ${fmtNum(tipX)} ${fmtNum(tipY)} L ${fmtNum(bx + px)} ${fmtNum(by + py)} L ${fmtNum(bx - px)} ${fmtNum(by - py)} Z" fill="${fill}" stroke="none"/>`;
}

export function formatIsoScale(scaleRatio: number): string {
  if (!Number.isFinite(scaleRatio) || scaleRatio <= 1e-6) return "1:1";
  if (scaleRatio >= 1 - 1e-6) return `1:${fmtNum(scaleRatio, 2)}`;
  return `${fmtNum(1 / scaleRatio, 2)}:1`;
}

function renderGdtSymbolVector(sym: string, cx: number, cy: number, size: number, stroke = "#0F172A"): string {
  const r = size * 0.42;
  const sw = Math.max(0.18, size * 0.085);
  const f = (v: number) => fmtNum(v, 3);
  let body = "";
  switch (sym) {
    case "⏥": // flatness
      body = `<path d="M ${f(cx - r * 0.9)} ${f(cy + r * 0.55)} L ${f(cx - r * 0.3)} ${f(cy - r * 0.55)} L ${f(cx + r * 0.9)} ${f(cy - r * 0.55)} L ${f(cx + r * 0.3)} ${f(cy + r * 0.55)} Z"/>`;
      break;
    case "⏤": // straightness
      body = `<line x1="${f(cx - r)}" y1="${f(cy)}" x2="${f(cx + r)}" y2="${f(cy)}"/>`;
      break;
    case "○": // circularity
      body = `<circle cx="${f(cx)}" cy="${f(cy)}" r="${f(r * 0.85)}"/>`;
      break;
    case "⌭": // cylindricity
      body = `<circle cx="${f(cx)}" cy="${f(cy)}" r="${f(r * 0.55)}"/><line x1="${f(cx - r * 0.95)}" y1="${f(cy + r * 0.7)}" x2="${f(cx - r * 0.15)}" y2="${f(cy - r * 0.85)}"/><line x1="${f(cx + r * 0.15)}" y1="${f(cy + r * 0.85)}" x2="${f(cx + r * 0.95)}" y2="${f(cy - r * 0.7)}"/>`;
      break;
    case "⌒": // profile of a line
      body = `<path d="M ${f(cx - r * 0.9)} ${f(cy + r * 0.4)} A ${f(r * 0.9)} ${f(r * 0.9)} 0 0 1 ${f(cx + r * 0.9)} ${f(cy + r * 0.4)}"/>`;
      break;
    case "⌓": // profile of a surface
      body = `<path d="M ${f(cx - r * 0.9)} ${f(cy + r * 0.4)} A ${f(r * 0.9)} ${f(r * 0.9)} 0 0 1 ${f(cx + r * 0.9)} ${f(cy + r * 0.4)} Z"/>`;
      break;
    case "∥": // parallelism
      body = `<line x1="${f(cx - r * 0.75)}" y1="${f(cy + r * 0.8)}" x2="${f(cx - r * 0.05)}" y2="${f(cy - r * 0.8)}"/><line x1="${f(cx + r * 0.05)}" y1="${f(cy + r * 0.8)}" x2="${f(cx + r * 0.75)}" y2="${f(cy - r * 0.8)}"/>`;
      break;
    case "⊥": // perpendicularity
      body = `<line x1="${f(cx - r * 0.85)}" y1="${f(cy + r * 0.75)}" x2="${f(cx + r * 0.85)}" y2="${f(cy + r * 0.75)}"/><line x1="${f(cx)}" y1="${f(cy + r * 0.75)}" x2="${f(cx)}" y2="${f(cy - r * 0.85)}"/>`;
      break;
    case "∠": // angularity
      body = `<path d="M ${f(cx + r * 0.85)} ${f(cy + r * 0.7)} L ${f(cx - r * 0.85)} ${f(cy + r * 0.7)} L ${f(cx + r * 0.65)} ${f(cy - r * 0.75)}"/>`;
      break;
    case "⌖": // position
      body = `<circle cx="${f(cx)}" cy="${f(cy)}" r="${f(r * 0.55)}"/><line x1="${f(cx - r)}" y1="${f(cy)}" x2="${f(cx + r)}" y2="${f(cy)}"/><line x1="${f(cx)}" y1="${f(cy - r)}" x2="${f(cx)}" y2="${f(cy + r)}"/>`;
      break;
    case "◎": // concentricity
      body = `<circle cx="${f(cx)}" cy="${f(cy)}" r="${f(r * 0.85)}"/><circle cx="${f(cx)}" cy="${f(cy)}" r="${f(r * 0.45)}"/>`;
      break;
    case "⌯": // symmetry
      body = `<line x1="${f(cx - r * 0.9)}" y1="${f(cy)}" x2="${f(cx + r * 0.9)}" y2="${f(cy)}"/><line x1="${f(cx - r * 0.5)}" y1="${f(cy - r * 0.55)}" x2="${f(cx + r * 0.5)}" y2="${f(cy - r * 0.55)}"/><line x1="${f(cx - r * 0.5)}" y1="${f(cy + r * 0.55)}" x2="${f(cx + r * 0.5)}" y2="${f(cy + r * 0.55)}"/>`;
      break;
    case "↗": // circular runout
      body = `<line x1="${f(cx - r * 0.65)}" y1="${f(cy + r * 0.8)}" x2="${f(cx + r * 0.55)}" y2="${f(cy - r * 0.75)}"/><path d="M ${f(cx + r * 0.1)} ${f(cy - r * 0.65)} L ${f(cx + r * 0.55)} ${f(cy - r * 0.75)} L ${f(cx + r * 0.65)} ${f(cy - r * 0.25)}"/>`;
      break;
    case "⌰": // total runout
      body = `<line x1="${f(cx - r * 0.9)}" y1="${f(cy + r * 0.7)}" x2="${f(cx - r * 0.1)}" y2="${f(cy - r * 0.7)}"/><line x1="${f(cx - r * 0.05)}" y1="${f(cy + r * 0.7)}" x2="${f(cx + r * 0.75)}" y2="${f(cy - r * 0.7)}"/><line x1="${f(cx - r * 0.9)}" y1="${f(cy + r * 0.7)}" x2="${f(cx - r * 0.05)}" y2="${f(cy + r * 0.7)}"/><path d="M ${f(cx - r * 0.45)} ${f(cy - r * 0.58)} L ${f(cx - r * 0.1)} ${f(cy - r * 0.7)} L ${f(cx)} ${f(cy - r * 0.35)}"/><path d="M ${f(cx + r * 0.4)} ${f(cy - r * 0.58)} L ${f(cx + r * 0.75)} ${f(cy - r * 0.7)} L ${f(cx + r * 0.85)} ${f(cy - r * 0.35)}"/>`;
      break;
    default:
      return "";
  }
  return `<g data-gdt-symbol="${escXml(sym)}" fill="none" stroke="${stroke}" stroke-width="${f(sw)}" stroke-linecap="round" stroke-linejoin="round"><title>${escXml(sym)}</title>${body}</g>`;
}

interface PrimitiveInput {
  entities: ReadonlyArray<CadEntity2D>;
  showCenterlines?: boolean;
  showHiddenLines?: boolean;
  strokeScale?: number;
}

export function renderEntityPrimitives(input: PrimitiveInput): string {
  return paintIndependentChunks(input, entities => paintPrimitives({ ...input, entities }));
}

function paintPrimitives(input: PrimitiveInput): string {
  const s = Number.isFinite(input.strokeScale) && input.strokeScale! > 0 ? input.strokeScale! : 1;
  const scaleFont = (raw?: number) => (s > 2 && typeof raw === "number" && raw > 20 ? raw : (raw ?? 3.5) * s);
  const parts: string[] = [];
  for (const e of input.entities) {
    const layer = entityLayer(e).toUpperCase();
    const construction = e.construction || layer === "CONSTRUCTION";
    const isCenter = layer.includes("CENTER");
    const isHidden = layer.includes("HIDDEN");
    const isDim = layer.includes("DIM");
    if (!entityIsVisible(e,input)) continue;
    parts.push(`<g data-layer="${escXml(entityLayer(e))}">`);
    const stroke = construction ? "#64748B" : isCenter ? "#0284C7" : isDim ? "#047857" : isHidden ? "#475569" : "#0F172A";
    const dash = construction
      ? ` stroke-dasharray="${fmtNum(3 * s)} ${fmtNum(1.5 * s)}"`
      : isCenter
        ? ` stroke-dasharray="${fmtNum(8 * s)} ${fmtNum(2 * s)} ${fmtNum(2 * s)} ${fmtNum(2 * s)}"`
        : isHidden
          ? ` stroke-dasharray="${fmtNum(4 * s)} ${fmtNum(2 * s)}"`
          : "";
    const sw = fmtNum((construction ? 0.18 : isCenter || isDim ? 0.25 : isHidden ? 0.3 : 0.5) * s);
    if (e.kind === "point" && e.x1 !== undefined && e.y1 !== undefined) {
      parts.push(`<circle cx="${fmtNum(e.x1)}" cy="${fmtNum(e.y1)}" r="${fmtNum(0.25 * s)}" fill="${stroke}"/>`);
    } else if (e.kind === "hatch" && e.loops?.length) {
      const path = e.loops.map((loop) => "M " + loop.map((p) => fmtNum(p.x)+" "+fmtNum(p.y)).join(" L ") + " Z").join(" ");
      let fill = stroke;
      if ((e.pattern ?? "SOLID").toUpperCase() !== "SOLID") {
        const id = "hatch-" + parts.length;
        const pitch = fmtNum(Math.max(0.1 * s, 3 * (e.scale ?? 1) * s));
        parts.push(`<defs><pattern id="${id}" width="${pitch}" height="${pitch}" patternUnits="userSpaceOnUse" patternTransform="rotate(${fmtNum(e.rotationDeg ?? 0)})"><path d="M 0 0 V ${pitch}" stroke="${stroke}" stroke-width="${fmtNum(0.35 * s)}"/></pattern></defs>`);
        fill = "url(#" + id + ")";
      }
      parts.push(`<path d="${path}" fill="${fill}" fill-rule="evenodd"/>`);
    } else if ((e.kind === "line" || e.kind === "dimension") && typeof e.x1 === "number" && typeof e.y1 === "number" && typeof e.x2 === "number" && typeof e.y2 === "number") {
      if (e.dimKind === "linear" && e.textAt) {
        const angle = (e.dimRotationDeg ?? 0)*Math.PI/180, c = Math.cos(angle), sn = Math.sin(angle);
        const {x,y} = e.textAt;
        const projPt = (px:number,py:number) => {
          const along = (px-x)*c + (py-y)*sn;
          return [x+along*c, y+along*sn] as const;
        };
        const [d1x, d1y] = projPt(e.x1, e.y1);
        const [d2x, d2y] = projPt(e.x2, e.y2);
        const path = ["M",fmtNum(e.x1),fmtNum(e.y1),"L",fmtNum(d1x)+" "+fmtNum(d1y),fmtNum(d2x)+" "+fmtNum(d2y),fmtNum(e.x2),fmtNum(e.y2)];
        parts.push(`<path d="${path.join(" ")}" fill="none" stroke="${stroke}" stroke-width="${sw}"${dash}/>`);
        if (e.kind === "dimension") {
          parts.push(arrowHeadPath(d1x, d1y, d2x, d2y, stroke, 2.2 * s, 0.45 * s, 4.5 * s));
          parts.push(arrowHeadPath(d2x, d2y, d1x, d1y, stroke, 2.2 * s, 0.45 * s, 4.5 * s));
        }
      } else if (e.dimKind !== "angular" || !e.p15) {
        parts.push(`<line x1="${fmtNum(e.x1)}" y1="${fmtNum(e.y1)}" x2="${fmtNum(e.x2)}" y2="${fmtNum(e.y2)}" stroke="${stroke}" stroke-width="${sw}"${dash}/>`);
        if (e.kind === "dimension" && e.dimKind === "diameter") {
          parts.push(arrowHeadPath(e.x1, e.y1, e.x2, e.y2, stroke, 2.2 * s, 0.45 * s, 4.5 * s));
          parts.push(arrowHeadPath(e.x2, e.y2, e.x1, e.y1, stroke, 2.2 * s, 0.45 * s, 4.5 * s));
        } else if (e.kind === "dimension" && e.dimKind === "radius") {
          parts.push(arrowHeadPath(e.x2, e.y2, e.x1, e.y1, stroke, 2.2 * s, 0.45 * s, 4.5 * s));
        } else if (e.kind === "line" && e.id?.endsWith(".leader0")) {
          parts.push(arrowHeadPath(e.x1, e.y1, e.x2, e.y2, stroke, 2.4 * s, 0.55 * s, 4.5 * s));
        }
      }
      if (e.kind === "dimension") {
        const x = e.textAt?.x ?? (e.x1+e.x2)/2, y = e.textAt?.y ?? (e.y1+e.y2)/2;
        const fontSize = scaleFont(e.heightMm);
        const value = fmtNum(dimensionMeasurement(e), 2);
        if ((e.dimKind === "radius" || e.dimKind === "diameter") && e.textAt) {
          let ax = e.x2;
          let ay = e.y2;
          if (e.dimKind === "diameter") {
            const d1 = Math.hypot(e.textAt.x - e.x1, e.textAt.y - e.y1);
            const d2 = Math.hypot(e.textAt.x - e.x2, e.textAt.y - e.y2);
            if (d1 < d2) {
              ax = e.x1;
              ay = e.y1;
            }
          }
          const dx = e.textAt.x - ax, dy = e.textAt.y - ay;
          const dist = Math.hypot(dx, dy);
          if (dist > fontSize * 0.8) {
            const stop = Math.max(0, dist - fontSize * 0.7);
            const lx = ax + (dx / dist) * stop;
            const ly = ay + (dy / dist) * stop;
            parts.push(`<line x1="${fmtNum(ax)}" y1="${fmtNum(ay)}" x2="${fmtNum(lx)}" y2="${fmtNum(ly)}" stroke="${stroke}" stroke-width="${sw}"/>`);
          }
        }
        if (e.dimKind === "angular" && e.p15) {
          const vertex = e.p15, end = e.p16 && e.definition ? e.definition : { x:e.x2, y:e.y2 };
          const start = e.p16 ? { x:e.x2, y:e.y2 } : vertex;
          parts.push(`<path d="M ${fmtNum(e.x1)} ${fmtNum(e.y1)} L ${fmtNum(start.x)} ${fmtNum(start.y)} M ${fmtNum(vertex.x)} ${fmtNum(vertex.y)} L ${fmtNum(end.x)} ${fmtNum(end.y)}" stroke="${stroke}" stroke-width="${sw}" fill="none"/>`);
        }
        const formatted = e.dimKind === "angular" ? value+"°" : e.dimKind === "radius" ? "R"+value
          : e.dimKind === "diameter" ? "Ø"+value : value;
        const label = normalizeSvgTextGlyphs((e.text ?? "<>").replaceAll("<>", formatted));
        // Compute opaque white halo rect + alphabetic baseline shift so Skia's SVG display-list
        // recorder (which rejects `dominant-baseline` and stroked `<text>`) renders crisp text.
        let estTextW = 0;
        for (const ch of label) {
          estTextW += ch.charCodeAt(0) > 0x7f ? fontSize * 0.92 : fontSize * 0.62;
        }
        const haloW = Math.max(fontSize * 1.4, estTextW + fontSize * 0.5);
        const haloH = fontSize * 1.32;
        const textY = y + fontSize * 0.35;
        parts.push(`<rect x="${fmtNum(x - haloW * 0.5)}" y="${fmtNum(y - haloH * 0.5)}" width="${fmtNum(haloW)}" height="${fmtNum(haloH)}" fill="#FFFFFF" stroke="none"/>`);
        parts.push(`<text x="${fmtNum(x)}" y="${fmtNum(textY)}" text-anchor="middle" fill="${stroke}" stroke="none" font-size="${fmtNum(fontSize)}">${escXml(label)}</text>`);
      }
    } else if (e.kind === "circle" && typeof e.cx === "number" && typeof e.cy === "number" && typeof e.r === "number") {
      parts.push(`<circle cx="${fmtNum(e.cx)}" cy="${fmtNum(e.cy)}" r="${fmtNum(e.r)}" fill="none" stroke="${stroke}" stroke-width="${sw}"${dash}/>`);
    } else if (e.kind === "arc" || e.kind === "polyline") {
      const path = entityPathData(e);
      if (path) {
        if (e.id?.endsWith(".datumTri") || e.id?.endsWith(".datumFrameTri")) {
          parts.push(`<path d="${path}" fill="#0F172A" stroke="none"/>`);
        } else if (e.id?.endsWith(".datumBox")) {
          parts.push(`<path d="${path}" fill="#FFFFFF" stroke="#0F172A" stroke-width="${fmtNum(0.35 * s)}"/>`);
        } else {
          parts.push(`<path d="${path}" fill="none" stroke="${stroke}" stroke-width="${sw}"${dash}/>`);
        }
      }
    } else if (e.kind === "text" && typeof e.x1 === "number" && typeof e.y1 === "number" && e.text) {
      const trimmed = e.text.trim();
      const fontSize = scaleFont(e.heightMm);
      if (layer === "GDT" && GDT_VECTOR_SYMBOLS.has(trimmed)) {
        const vec = renderGdtSymbolVector(trimmed, e.x1 + fontSize * 0.31, e.y1 - fontSize * 0.35, fontSize * 1.15);
        if (vec) {
          parts.push(vec);
          parts.push("</g>");
          continue;
        }
      }
      const anchor = e.id?.endsWith(".datumText") ? ' text-anchor="middle"' : "";
      const flags = e.flags ?? 0, origin = fmtNum(e.x1)+" "+fmtNum(e.y1);
      const flip = flags & 6 ? ` translate(${origin}) scale(${flags & 2 ? -1 : 1} ${flags & 4 ? -1 : 1}) translate(${fmtNum(-e.x1)} ${fmtNum(-e.y1)})` : "";
      parts.push(`<text x="${fmtNum(e.x1)}" y="${fmtNum(e.y1)}"${anchor} fill="#0F172A" stroke="none" font-family="sans-serif" font-size="${fmtNum(fontSize)}" transform="rotate(${fmtNum(e.rotationDeg ?? 0)} ${fmtNum(e.x1)} ${fmtNum(e.y1)})${flip}">${escXml(normalizeSvgTextGlyphs(e.text))}</text>`);
    }
    parts.push("</g>");
  }
  return parts.join("");
}

export function sheetLayout(input: { sheetSize:CadSheetSize; orientation?:CadOrientation; scaleRatio:number; entities:readonly CadEntity2D[] }, precomputed?: {
  minX: number; minY: number; maxX: number; maxY: number;
  gMinX: number; gMinY: number; gMaxX: number; gMaxY: number;
  circles: Array<{ cx: number; cy: number; r: number }>;
  centerLines: Array<{ x1: number; y1: number; x2: number; y2: number }>;
}) {
  const [sheetW,sheetH] = sheetDimensions(input.sheetSize,input.orientation);
  // Center at the declared paper scale, never shrink to fit behind the title block.
  let minX = precomputed ? precomputed.minX : Infinity;
  let minY = precomputed ? precomputed.minY : Infinity;
  let maxX = precomputed ? precomputed.maxX : -Infinity;
  let maxY = precomputed ? precomputed.maxY : -Infinity;
  let gMinX = precomputed ? precomputed.gMinX : Infinity;
  let gMinY = precomputed ? precomputed.gMinY : Infinity;
  let gMaxX = precomputed ? precomputed.gMaxX : -Infinity;
  let gMaxY = precomputed ? precomputed.gMaxY : -Infinity;
  const circles: Array<{ cx: number; cy: number; r: number }> = precomputed ? precomputed.circles : [];
  const centerLines: Array<{ x1: number; y1: number; x2: number; y2: number }> = precomputed ? precomputed.centerLines : [];
  const expandGeom = (px: number, py: number) => {
    gMinX = Math.min(gMinX, px);
    gMinY = Math.min(gMinY, py);
    gMaxX = Math.max(gMaxX, px);
    gMaxY = Math.max(gMaxY, py);
  };
  if (!precomputed) for (const e of input.entities) {
    const isGeom = e.kind !== "dimension" && e.kind !== "text" && !e.construction;
    const isCtr = entityLayer(e).toUpperCase().includes("CENTER");
    if (isCtr && typeof e.x1 === "number" && typeof e.y1 === "number" && typeof e.x2 === "number" && typeof e.y2 === "number") {
      centerLines.push({ x1: e.x1, y1: e.y1, x2: e.x2, y2: e.y2 });
    }
    if (typeof e.x1 === "number" && typeof e.y1 === "number") {
      minX = Math.min(minX, e.x1);
      minY = Math.min(minY, e.y1);
      maxX = Math.max(maxX, e.x1);
      maxY = Math.max(maxY, e.y1);
      if (isGeom) expandGeom(e.x1, e.y1);
    }
    if (typeof e.x2 === "number" && typeof e.y2 === "number") {
      minX = Math.min(minX, e.x2);
      minY = Math.min(minY, e.y2);
      maxX = Math.max(maxX, e.x2);
      maxY = Math.max(maxY, e.y2);
      if (isGeom) expandGeom(e.x2, e.y2);
    }
    if (typeof e.cx === "number" && typeof e.cy === "number" && typeof e.r === "number") {
      minX = Math.min(minX, e.cx - e.r);
      minY = Math.min(minY, e.cy - e.r);
      maxX = Math.max(maxX, e.cx + e.r);
      maxY = Math.max(maxY, e.cy + e.r);
      if (isGeom) {
        expandGeom(e.cx - e.r, e.cy - e.r);
        expandGeom(e.cx + e.r, e.cy + e.r);
        circles.push({ cx: e.cx, cy: e.cy, r: e.r });
      }
    }
    for (const points of [e.points, e.textAt ? [e.textAt] : undefined, ...(e.loops ?? [])]) {
      for (const p of points ?? []) {
        minX = Math.min(minX, p.x);
        minY = Math.min(minY, p.y);
        maxX = Math.max(maxX, p.x);
        maxY = Math.max(maxY, p.y);
        if (isGeom && points !== (e.textAt ? [e.textAt] : undefined)) expandGeom(p.x, p.y);
      }
    }
  }

  const tbScale = Math.min(1.45, Math.max(1.0, Math.sqrt(sheetW / 297)));
  const tbW = Math.min(Math.round(156 * tbScale), sheetW - 28);
  const tbH = Math.round(34 * tbScale);
  const drawW = sheetW - 44;
  const drawH = sheetH - 36 - tbH;
  const hasBounds = Number.isFinite(minX) && Number.isFinite(maxX) && maxX >= minX;
  const spanW = hasBounds ? maxX - minX : 1;
  const spanH = hasBounds ? maxY - minY : 1;
  const paperScale = 1 / input.scaleRatio;
  const exceeds = spanW * paperScale > drawW || spanH * paperScale > drawH;
  const tx = hasBounds ? 22 + (drawW - spanW * paperScale) * 0.5 - minX * paperScale : 22;
  const ty = hasBounds ? 20 + (drawH - spanH * paperScale) * 0.5 - minY * paperScale : 20;

  return { tx, ty, paperScale, tbScale, tbW, tbH, circles, centerLines, gMinX, gMinY, gMaxX, gMaxY, exceeds };
}

/**
 * Compact `<path>` batching for dense spatial tile sheets (Item 4).
 * Groups visible geometry into style buckets so a 10,000-entity tile emits
 * < 16 `<path>` elements (~140 KB SVG) instead of 10,000 `<line>` elements.
 * Regular single-sheet drawings continue using `renderEntityPrimitives`.
 */
export function renderCompactTileSvg(input: {
  width: number;
  height: number;
  entities: ReadonlyArray<CadEntity2D>;
  showCenterlines?: boolean;
  showHiddenLines?: boolean;
  tileId?: string;
}): string {
  const w = Math.max(1, input.width);
  const h = Math.max(1, input.height);
  const buckets = new Map<string, { layer: string; stroke: string; sw: number; dash: string; fill?: boolean; parts: string[] }>();
  const textParts: string[] = [];
  const bucketFor = (layer: string, stroke: string, sw: number, dash: string, fill = false) => {
    const key = `${layer}\u0000${stroke}\u0000${sw}\u0000${dash}\u0000${fill ? 1 : 0}`;
    let b = buckets.get(key);
    if (!b) {
      b = { layer, stroke, sw, dash, fill, parts: [] };
      buckets.set(key, b);
    }
    return b;
  };
  const compactArc = (cx: number, cy: number, r: number, a0Deg: number, a1Deg: number) => {
    const a0 = (a0Deg * Math.PI) / 180;
    const a1 = (a1Deg * Math.PI) / 180;
    const sx = cx + r * Math.cos(a0);
    const sy = cy + r * Math.sin(a0);
    const ex = cx + r * Math.cos(a1);
    const ey = cy + r * Math.sin(a1);
    const tau = Math.PI * 2;
    const large = (((a1 - a0) % tau) + tau) % tau > Math.PI ? 1 : 0;
    return `M${fmtNum(sx, 2)} ${fmtNum(sy, 2)}A${fmtNum(r, 2)} ${fmtNum(r, 2)} 0 ${large} 1 ${fmtNum(ex, 2)} ${fmtNum(ey, 2)}`;
  };
  for (const e of input.entities) {
    if (!entityIsVisible(e, input)) continue;
    const rawLayer = entityLayer(e);
    const layer = rawLayer.toUpperCase();
    const construction = e.construction || layer === "CONSTRUCTION";
    const isCenter = layer.includes("CENTER");
    const isHidden = layer.includes("HIDDEN");
    const isDim = layer.includes("DIM");
    const stroke = construction ? "#64748B" : isCenter ? "#0284C7" : isDim ? "#047857" : isHidden ? "#475569" : "#0F172A";
    const dash = construction ? "3 1.5" : isCenter ? "8 2 2 2" : isHidden ? "4 2" : "";
    const sw = construction ? 0.18 : isCenter || isDim ? 0.25 : isHidden ? 0.3 : 0.5;
    if (e.kind === "line" && typeof e.x1 === "number" && typeof e.y1 === "number" && typeof e.x2 === "number" && typeof e.y2 === "number") {
      bucketFor(rawLayer, stroke, sw, dash).parts.push(`M${fmtNum(e.x1, 2)} ${fmtNum(e.y1, 2)}L${fmtNum(e.x2, 2)} ${fmtNum(e.y2, 2)}`);
    } else if (e.kind === "circle" && typeof e.cx === "number" && typeof e.cy === "number" && typeof e.r === "number") {
      const cx = fmtNum(e.cx, 2);
      const cy = fmtNum(e.cy, 2);
      const r = fmtNum(e.r, 2);
      const lx = fmtNum(e.cx - e.r, 2);
      const rx = fmtNum(e.cx + e.r, 2);
      bucketFor(rawLayer, stroke, sw, dash).parts.push(`M${lx} ${cy}A${r} ${r} 0 1 0 ${rx} ${cy}A${r} ${r} 0 1 0 ${lx} ${cy}Z`);
    } else if (e.kind === "arc" && typeof e.cx === "number" && typeof e.cy === "number" && typeof e.r === "number") {
      bucketFor(rawLayer, stroke, sw, dash).parts.push(compactArc(e.cx, e.cy, e.r, e.startAngleDeg ?? 0, e.endAngleDeg ?? 90));
    } else if (e.kind === "polyline" && Array.isArray(e.points) && e.points.length >= 2) {
      const segs: string[] = [`M${fmtNum(e.points[0]!.x, 2)} ${fmtNum(e.points[0]!.y, 2)}`];
      for (let i = 1; i < e.points.length + (e.closed ? 1 : 0); i += 1) {
        const prev = e.points[i - 1]!;
        const curr = e.points[i % e.points.length]!;
        const bulge = prev.bulge ?? 0;
        if (Math.abs(bulge) > 1e-6) {
          const chord = Math.hypot(curr.x - prev.x, curr.y - prev.y);
          const theta = 4 * Math.atan(Math.abs(bulge));
          const r = chord / (2 * Math.sin(theta * 0.5));
          const sweep = bulge > 0 ? 1 : 0;
          const large = Math.abs(bulge) > 1 ? 1 : 0;
          segs.push(`A${fmtNum(r, 2)} ${fmtNum(r, 2)} 0 ${large} ${sweep} ${fmtNum(curr.x, 2)} ${fmtNum(curr.y, 2)}`);
        } else {
          segs.push(`L${fmtNum(curr.x, 2)} ${fmtNum(curr.y, 2)}`);
        }
      }
      if (e.closed) segs.push("Z");
      bucketFor(rawLayer, stroke, sw, dash).parts.push(segs.join(""));
    } else if (e.kind === "point" && typeof e.x1 === "number" && typeof e.y1 === "number") {
      const x = fmtNum(e.x1 - 0.25, 2);
      const y = fmtNum(e.y1, 2);
      const xr = fmtNum(e.x1 + 0.25, 2);
      bucketFor(rawLayer, stroke, sw, "", true).parts.push(`M${x} ${y}A0.25 0.25 0 1 0 ${xr} ${y}A0.25 0.25 0 1 0 ${x} ${y}Z`);
    } else if (e.kind === "text" && typeof e.x1 === "number" && typeof e.y1 === "number" && e.text) {
      textParts.push(`<text x="${fmtNum(e.x1, 2)}" y="${fmtNum(e.y1, 2)}" fill="${stroke}" font-family="sans-serif" font-size="${fmtNum(e.heightMm ?? 3.5, 2)}">${escXml(normalizeSvgTextGlyphs(e.text))}</text>`);
    }
  }
  const tileAttr = input.tileId ? ` data-tile-id="${escXml(input.tileId)}"` : "";
  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg"${tileAttr} viewBox="0 0 ${fmtNum(w, 1)} ${fmtNum(h, 1)}" width="${fmtNum(w, 1)}mm" height="${fmtNum(h, 1)}mm">`,
  ];
  for (const b of buckets.values()) {
    if (!b.parts.length) continue;
    const dashAttr = b.dash ? ` stroke-dasharray="${b.dash}"` : "";
    if (b.fill) {
      out.push(`<path data-layer="${escXml(b.layer)}" d="${b.parts.join("")}" fill="${b.stroke}" stroke="none"/>`);
    } else {
      out.push(`<path data-layer="${escXml(b.layer)}" d="${b.parts.join("")}" fill="none" stroke="${b.stroke}" stroke-width="${b.sw}"${dashAttr}/>`);
    }
  }
  if (textParts.length) out.push(textParts.join(""));
  out.push("</svg>");
  return out.join("");
}

export function renderEntitiesToMmSvg(input: {
  sheetSize: CadSheetSize;
  orientation?: CadOrientation;
  standard: CadStandard;
  scaleRatio: number;
  title: string;
  sheetNumber: string;
  material?: string;
  revision?: string;
  verificationSummary?: string;
  entities: ReadonlyArray<CadEntity2D>;
  showCenterlines?: boolean;
  showHiddenLines?: boolean;
  precomputedBounds?: {
    minX: number; minY: number; maxX: number; maxY: number;
    gMinX: number; gMinY: number; gMaxX: number; gMaxY: number;
    circles: Array<{ cx: number; cy: number; r: number }>;
    centerLines: Array<{ x1: number; y1: number; x2: number; y2: number }>;
  };
  precomputedPrimitivesSvg?: string;
}): string {
  const [sheetW, sheetH] = sheetDimensions(input.sheetSize, input.orientation);
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${fmtNum(sheetW, 1)} ${fmtNum(sheetH, 1)}" width="${fmtNum(sheetW, 1)}mm" height="${fmtNum(sheetH, 1)}mm">`,
    `<rect x="0" y="0" width="${fmtNum(sheetW, 1)}" height="${fmtNum(sheetH, 1)}" fill="#FFFFFF"/>`,
    `<rect x="10" y="10" width="${fmtNum(sheetW - 20, 1)}" height="${fmtNum(sheetH - 20, 1)}" fill="none" stroke="#0F172A" stroke-width="0.7"/>`,
    `<rect x="12" y="12" width="${fmtNum(sheetW - 24, 1)}" height="${fmtNum(sheetH - 24, 1)}" fill="none" stroke="#475569" stroke-width="0.25"/>`,
  ];

  const { tx, ty, paperScale, tbScale, tbW, tbH, circles, centerLines, gMinX, gMinY, gMaxX, gMaxY, exceeds } = sheetLayout(input, input.precomputedBounds);
  const strokeScale = Number.isFinite(input.scaleRatio) && input.scaleRatio > 0 ? input.scaleRatio : 1;
  if (exceeds) parts.push('<metadata data-diagnostic="VIEW_EXCEEDS_CELL"/>');
  parts.push(`<g transform="translate(${fmtNum(tx)} ${fmtNum(ty)}) scale(${paperScale})">`);
  if (input.showCenterlines !== false) {
    const autoCtr: string[] = [];
    const hasLineNear = (px: number, py: number) =>
      centerLines.some((l) => {
        const dx = l.x2 - l.x1;
        const dy = l.y2 - l.y1;
        const len2 = dx * dx + dy * dy;
        if (len2 < 1e-6) return false;
        const t = Math.max(0, Math.min(1, ((px - l.x1) * dx + (py - l.y1) * dy) / len2));
        return Math.hypot(px - (l.x1 + dx * t), py - (l.y1 + dy * t)) <= 1.0 * strokeScale;
      });
    for (const c of circles) {
      if (!hasLineNear(c.cx, c.cy)) {
        const ext = c.r + 3 * strokeScale;
        autoCtr.push(
          `<line x1="${fmtNum(c.cx - ext)}" y1="${fmtNum(c.cy)}" x2="${fmtNum(c.cx + ext)}" y2="${fmtNum(c.cy)}"/>`,
          `<line x1="${fmtNum(c.cx)}" y1="${fmtNum(c.cy - ext)}" x2="${fmtNum(c.cx)}" y2="${fmtNum(c.cy + ext)}"/>`,
        );
      }
    }
    if (centerLines.length === 0 && Number.isFinite(gMinX) && Number.isFinite(gMaxX)) {
      const gw = gMaxX - gMinX;
      const gh = gMaxY - gMinY;
      if (gw >= 10 && gh >= 10) {
        const cx = (gMinX + gMaxX) * 0.5;
        const cy = (gMinY + gMaxY) * 0.5;
        if (!hasLineNear(cx, cy)) {
          autoCtr.push(
            `<line x1="${fmtNum(gMinX - 3 * strokeScale)}" y1="${fmtNum(cy)}" x2="${fmtNum(gMaxX + 3 * strokeScale)}" y2="${fmtNum(cy)}"/>`,
            `<line x1="${fmtNum(cx)}" y1="${fmtNum(gMinY - 3 * strokeScale)}" x2="${fmtNum(cx)}" y2="${fmtNum(gMaxY + 3 * strokeScale)}"/>`,
          );
        }
      }
    }
    if (autoCtr.length > 0) {
      parts.push(`<g data-layer="CENTER" fill="none" stroke="#DC2626" stroke-width="${fmtNum(0.16 * strokeScale)}" stroke-dasharray="${fmtNum(5 * strokeScale)} ${fmtNum(1.2 * strokeScale)} ${fmtNum(0.8 * strokeScale)} ${fmtNum(1.2 * strokeScale)}">${autoCtr.join("")}</g>`);
    }
  }
  parts.push(input.precomputedPrimitivesSvg !== undefined ? input.precomputedPrimitivesSvg : renderEntityPrimitives({ ...input, strokeScale }));
  parts.push(`</g>`);

  // ISO/GB/ASME 4-row multi-cell Title block anchored flush inside inner border (12 mm margin),
  // scaled proportionally with sheet width (A4 156x34, A3 186x40, A2 221x48).
  const isThirdAngle = String(input.standard).toUpperCase() === "ASME";
  const angleLabel = isThirdAngle ? "3rd Angle" : "1st Angle";
  const symAttr = isThirdAngle ? "third-angle" : "first-angle";
  const tbX = sheetW - 12 - tbW;
  const tbY = sheetH - 12 - tbH;
  const symW = Math.min(24 * tbScale, tbW * 0.25);
  const ttx = tbX + symW;
  const symCy = tbY + tbH * 0.5;
  const symROuter = 4.6 * tbScale;
  const symRInner = 2.4 * tbScale;
  const symAxisHalf = 5.8 * tbScale;
  const ccx = isThirdAngle ? tbX + symW * 0.27 : tbX + symW * 0.73;
  const coneX0 = isThirdAngle ? tbX + symW * 0.56 : tbX + symW * 0.12;
  const coneX1 = isThirdAngle ? tbX + symW * 0.88 : tbX + symW * 0.44;
  const scaleLabel = formatIsoScale(input.scaleRatio);
  const matStr = input.material?.trim() || "UNSPECIFIED";
  const revStr = input.revision?.trim() || "";
  const titleText =
    input.sheetNumber && !input.title.toLowerCase().includes(input.sheetNumber.trim().toLowerCase())
      ? `${input.title}  ${input.sheetNumber}`
      : input.title;
  const revPart = revStr ? `  REV: ${revStr}` : "";
  const metaText = `STD: ${input.standard} (${angleLabel})  SCALE: ${scaleLabel}  SIZE: ${input.sheetSize}${revPart}  MAT: ${matStr}  UNIT: mm`;
  const rawVerify = input.verificationSummary?.trim() ?? "";
  const verifyLines = rawVerify ? rawVerify.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
  const ver1 = verifyLines[0] ?? `STD: ${input.standard}  KERNEL: Tier-1 MIT`;
  const ver2 = verifyLines[1] ?? "T1: MIT (T2 OCCT: absent) | DIAG: 0";
  const textUnits = (s: string) => Math.max(1, [...s].reduce((a, ch) => a + (ch.charCodeAt(0) > 0x7f ? 1.0 : 0.62), 0));
  const usableW = Math.max(16, tbW - symW - 6 * tbScale);
  const titleFs = Math.max(2.6, Math.min(3.8 * tbScale, usableW / textUnits(titleText)));
  const metaFs = Math.max(2.1, Math.min(2.7 * tbScale, usableW / textUnits(metaText)));
  const ver1Fs = Math.max(2.0, Math.min(2.6 * tbScale, usableW / textUnits(ver1)));
  const ver2Fs = Math.max(1.9, Math.min(2.5 * tbScale, usableW / textUnits(ver2)));
  const textX = ttx + 3 * tbScale;

  parts.push(`<g id="layer-title" data-layer="TITLE_BLOCK" fill="none" stroke="#0F172A" stroke-width="0.35">`);
  parts.push(`<rect x="${fmtNum(tbX, 2)}" y="${fmtNum(tbY, 2)}" width="${fmtNum(tbW, 2)}" height="${fmtNum(tbH, 2)}" fill="#FFFFFF"/>`);
  parts.push(`<line x1="${fmtNum(ttx, 2)}" y1="${fmtNum(tbY, 2)}" x2="${fmtNum(ttx, 2)}" y2="${fmtNum(tbY + tbH, 2)}"/>`);
  for (const dy of [tbH * 0.28, tbH * 0.515, tbH * 0.75]) {
    parts.push(`<line x1="${fmtNum(ttx, 2)}" y1="${fmtNum(tbY + dy, 2)}" x2="${fmtNum(tbX + tbW, 2)}" y2="${fmtNum(tbY + dy, 2)}"/>`);
  }
  parts.push(`<g data-projection-symbol="${symAttr}" fill="none" stroke="#0F172A" stroke-width="0.3">`);
  parts.push(`<line x1="${fmtNum(tbX + 1.5 * tbScale, 2)}" y1="${fmtNum(symCy, 2)}" x2="${fmtNum(ttx - 1.5 * tbScale, 2)}" y2="${fmtNum(symCy, 2)}" stroke="#DC2626" stroke-width="0.16" stroke-dasharray="2.4 0.8 0.5 0.8"/>`);
  parts.push(`<line x1="${fmtNum(ccx, 2)}" y1="${fmtNum(symCy - symAxisHalf, 2)}" x2="${fmtNum(ccx, 2)}" y2="${fmtNum(symCy + symAxisHalf, 2)}" stroke="#DC2626" stroke-width="0.16" stroke-dasharray="2.4 0.8 0.5 0.8"/>`);
  parts.push(`<path d="M ${fmtNum(coneX0, 2)} ${fmtNum(symCy - symRInner, 2)} L ${fmtNum(coneX1, 2)} ${fmtNum(symCy - symROuter, 2)} L ${fmtNum(coneX1, 2)} ${fmtNum(symCy + symROuter, 2)} L ${fmtNum(coneX0, 2)} ${fmtNum(symCy + symRInner, 2)} Z"/>`);
  parts.push(`<circle cx="${fmtNum(ccx, 2)}" cy="${fmtNum(symCy, 2)}" r="${fmtNum(symROuter, 2)}"/>`);
  parts.push(`<circle cx="${fmtNum(ccx, 2)}" cy="${fmtNum(symCy, 2)}" r="${fmtNum(symRInner, 2)}"/>`);
  parts.push(`</g>`);
  parts.push(`<text x="${fmtNum(textX, 2)}" y="${fmtNum(tbY + tbH * 0.195, 2)}" fill="#0F172A" stroke="none" font-family="sans-serif" font-size="${fmtNum(titleFs, 2)}">${escXml(titleText)}</text>`);
  parts.push(`<text x="${fmtNum(textX, 2)}" y="${fmtNum(tbY + tbH * 0.435, 2)}" fill="#0F172A" stroke="none" font-family="monospace" font-size="${fmtNum(metaFs, 2)}">${escXml(metaText)}</text>`);
  parts.push(`<text x="${fmtNum(textX, 2)}" y="${fmtNum(tbY + tbH * 0.67, 2)}" fill="#0F172A" stroke="none" font-family="monospace" font-size="${fmtNum(ver1Fs, 2)}">${escXml(ver1)}</text>`);
  parts.push(`<text x="${fmtNum(textX, 2)}" y="${fmtNum(tbY + tbH * 0.91, 2)}" fill="#1E293B" stroke="none" font-family="monospace" font-size="${fmtNum(ver2Fs, 2)}">${escXml(ver2)}</text>`);
  parts.push(`</g>`);
  parts.push(`</svg>`);
  return parts.join("");
}

export interface OrbitCamera {
  yawDeg: number;
  pitchDeg: number;
  distance: number;
  orthoScale?: number;
  cx?: number;
  cy?: number;
  zoom?: number;
  target: readonly [number, number, number];
  fovDeg: number;
  projection: "perspective" | "orthographic";
}

const presets: Record<CadViewKind, readonly [number, number]> = {
  iso:[45,35.26438968], left:[-90,0], back:[180,0], bottom:[0,-90],
  front:[0,0], top:[0,90], right:[90,0], section:[25,20],
};

export function isSectionPlane(value: unknown): value is SectionPlane {
  const plane = value as SectionPlane | undefined;
  const vector = (v: unknown) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
  return !!plane && vector(plane.point) && vector(plane.normal) && Math.hypot(...plane.normal) > 0;
}

export function solidPreset(props: Readonly<Record<string, unknown>>, mesh?: CadMesh3D | null) {
  const view = isViewKind(props.viewMode) ? props.viewMode : "iso";
  const [yaw, pitch] = presets[view];
  const camera: OrbitCamera = {
    yawDeg: typeof props.yawDeg === "number" ? props.yawDeg : yaw,
    pitchDeg: typeof props.pitchDeg === "number" ? props.pitchDeg : pitch,
    distance: typeof props.distance === "number" ? props.distance : 0,
    target: mesh?.centroid ?? [0,0,0], fovDeg:45,
    projection: props.projection === "orthographic" ? "orthographic" : "perspective",
  };
  const sectionPlane: SectionPlane | undefined = view !== "section" ? undefined
    : isSectionPlane(props.sectionPlane) ? props.sectionPlane : { point:camera.target, normal:[0,-1,0] };
  return {camera,sectionPlane};
}

type XYZ = SectionPlane["point"];
// Clip in world space before perspective division. Retain the original bounds
// and target so moving the cutting plane never moves or rescales the camera.
function clipSection(mesh: CadMesh3D, plane: SectionPlane) {
  const { point, normal } = plane;
  const distance = (p: XYZ) => (p[0]-point[0])*normal[0]+(p[1]-point[1])*normal[1]+(p[2]-point[2])*normal[2];
  const vertex = (i: number): XYZ => [mesh.vertices[3*i]!, mesh.vertices[3*i+1]!, mesh.vertices[3*i+2]!];
  function crossing(a: XYZ, b: XYZ, da: number, db: number): XYZ {
    const t = da/(da-db);
    return [a[0]+t*(b[0]-a[0]), a[1]+t*(b[1]-a[1]), a[2]+t*(b[2]-a[2])];
  }
  const vertices: number[] = [], indices: number[] = [], cuts: [XYZ, XYZ][] = [];
  for (let i=0; i<mesh.indices.length; i+=3) {
    const poly: XYZ[] = [], cut: XYZ[] = [];
    let a = vertex(mesh.indices[i+2]!), da = distance(a);
    for (let j=0; j<3; j++) {
      const b = vertex(mesh.indices[i+j]!), db = distance(b);
      if ((da <= 0) !== (db <= 0)) {
        const p = crossing(a,b,da,db);
        cut.push(p);
        if (da !== 0 && db !== 0) poly.push(p);
      }
      if (db <= 0) poly.push(b);
      a=b; da=db;
    }
    if (cut.length === 2) cuts.push([cut[0]!,cut[1]!]);
    if (poly.length < 3) continue;
    const start = vertices.length / 3;
    for (const p of poly) vertices.push(...p);
    for (let j=2; j<poly.length; j++) indices.push(start,start+j-1,start+j);
  }
  const analyticalEdges = [];
  for (const {id,points} of mesh.analyticalEdges ?? []) {
    for (let i=1; i<points.length; i++) {
      const a = points[i-1]!, b = points[i]!, da = distance(a), db = distance(b);
      if (da > 0 && db > 0) continue;
      analyticalEdges.push({id, points:[da > 0 ? crossing(a,b,da,db) : a, db > 0 ? crossing(a,b,da,db) : b]});
    }
  }
  return { mesh:{...mesh,vertices,indices,analyticalEdges}, cuts };
}

interface OrbitProjectionInput {
  mesh: CadMesh3D;
  width: number;
  height: number;
  camera: OrbitCamera;
  sectionPlane?: SectionPlane;
  showEdges?: boolean;
}

function projectOrbit(input:OrbitProjectionInput) {
  const { width, height, camera } = input;
  const section = input.sectionPlane && clipSection(input.mesh,input.sectionPlane);
  const mesh = section?.mesh ?? input.mesh;
  const w = Math.max(16, Math.round(width));
  const h = Math.max(16, Math.round(height));
  const yaw = (camera.yawDeg * Math.PI) / 180;
  const pitch = (camera.pitchDeg * Math.PI) / 180;
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);

  const tx = camera.target[0];
  const ty = camera.target[1];
  const tz = camera.target[2];

  const vCount = Math.floor(mesh.vertices.length / 3);
  const projX = new Float64Array(vCount);
  const projY = new Float64Array(vCount);
  const projZ = new Float64Array(vCount);
  const viewX = new Float64Array(vCount);
  const viewY = new Float64Array(vCount);
  const viewZ = new Float64Array(vCount);

  const bboxDx = mesh.bbox.max[0] - mesh.bbox.min[0];
  const bboxDy = mesh.bbox.max[1] - mesh.bbox.min[1];
  const bboxDz = mesh.bbox.max[2] - mesh.bbox.min[2];
  const radius = Math.max(1, Math.hypot(bboxDx, bboxDy, bboxDz) * 0.5);
  // Desktop initializes orbit distance to 5 independent of the model's mm size.
  // Treat it as a normalized dolly, not an absolute distance inside large solids.
  const dolly = camera.distance > 0 ? 5 / camera.distance : 1;
  // Dolly until the near side approaches the camera, then use optical zoom
  // instead of moving the camera inside the mesh or clamping further input.
  const dist = radius * Math.max(1.4, 3 / dolly);
  const opticalZoom = dolly * dist / (3 * radius);
  const zoom = camera.zoom ?? 1;
  const originX = w * 0.5 - (camera.cx ?? 0) * zoom;
  const originY = h * 0.5 - (camera.cy ?? 0) * zoom;
  const fovRad = (Math.max(15, Math.min(110, camera.fovDeg || 45)) * Math.PI) / 180;
  const focal = (Math.min(w, h) * 0.45) / Math.tan(fovRad * 0.5);
  const orthoScale = (Math.min(w, h) * 0.36) / (radius * (camera.orthoScale ?? 1));
  const projectionScale = (vz: number) => zoom * (camera.projection === "orthographic"
    ? orthoScale * dolly : focal * opticalZoom / Math.max(1e-3, dist - vz));

  // Z-up right-handed camera: dot with right, up, towards-camera.
  // Mesh faces and analytical curves must use the exact same basis.
  const viewPoint = (x: number, y: number, z: number) => [
    x * cy + y * sy,
    -x * sy * sp + y * cy * sp + z * cp,
    x * sy * cp - y * cy * cp + z * sp,
  ] as const;

  for (let i = 0; i < vCount; i += 1) {
    const px = mesh.vertices[i * 3]! - tx;
    const py = mesh.vertices[i * 3 + 1]! - ty;
    const pz = mesh.vertices[i * 3 + 2]! - tz;

    const [vx, vy, vz] = viewPoint(px, py, pz);

    viewX[i] = vx;
    viewY[i] = vy;
    viewZ[i] = vz;

    const k = projectionScale(vz);
    projX[i] = originX + vx * k;
    projY[i] = originY - vy * k;
    projZ[i] = vz;
  }

  return { mesh, section, w, h, vCount, tx, ty, tz, projX, projY, projZ, viewX, viewY, viewZ, viewPoint, projectionScale, originX, originY };
}

// Use the same clipped triangles and camera as the actual display list. A
// triangle index is transient and must not become a persistent B-Rep face ID.
export function orbitBodyContains(input: OrbitProjectionInput, x:number, y:number): boolean {
  const {mesh,projX,projY}=projectOrbit(input);
  const side=(i:number,j:number,px:number,py:number)=>
    (projX[j]!-projX[i]!)*(py-projY[i]!)-(projY[j]!-projY[i]!)*(px-projX[i]!);
  for (let k=0;k+2<mesh.indices.length;k+=3) {
    const a=mesh.indices[k]!, b=mesh.indices[k+1]!, c=mesh.indices[k+2]!;
    const area=side(a,b,projX[c]!,projY[c]!);
    if (!Number.isFinite(area) || Math.abs(area)<1e-9) continue;
    const sign=Math.sign(area);
    if (sign*side(a,b,x,y)>=-1e-8 && sign*side(b,c,x,y)>=-1e-8 &&
        sign*side(c,a,x,y)>=-1e-8) return true;
  }
  return false;
}

/**
 * Software 3D projection of a real triangulated `CadMesh3D` into self-contained `display-list-svg`.
 * Used for 4-runtime consistency in WebGL-less Headless CLI/MCP and interactive ViewportFrameDto streaming.
 */
export function renderMeshOrbitToSvg(input:OrbitProjectionInput):string {
  const { mesh, section, w, h, vCount, tx, ty, tz, projX, projY, projZ, viewX, viewY, viewZ, viewPoint, projectionScale, originX, originY } = projectOrbit(input);
  // Painter's depth sort with directional Lambert shading
  const light = [0.42, 0.55, 0.72] as const;
  const triCount = Math.floor(mesh.indices.length / 3);
  const faces: Array<{ i0: number; i1: number; i2: number; z: number; shade: number; nx: number; ny: number; nz: number; interior: boolean }> = [];
  for (let t = 0; t < triCount; t += 1) {
    const i0 = mesh.indices[t * 3]!;
    const i1 = mesh.indices[t * 3 + 1]!;
    const i2 = mesh.indices[t * 3 + 2]!;
    if (i0 >= vCount || i1 >= vCount || i2 >= vCount) continue;
    const ax = viewX[i1]! - viewX[i0]!;
    const ay = viewY[i1]! - viewY[i0]!;
    const az = viewZ[i1]! - viewZ[i0]!;
    const bx = viewX[i2]! - viewX[i0]!;
    const by = viewY[i2]! - viewY[i0]!;
    const bz = viewZ[i2]! - viewZ[i0]!;
    const nx = ay * bz - az * by;
    const ny = az * bx - ax * bz;
    const nz = ax * by - ay * bx;
    const nLen = Math.hypot(nx, ny, nz);
    if (nLen < 1e-9) continue;
    const unx = nx / nLen;
    const uny = ny / nLen;
    const unz = nz / nLen;
    const ndl = Math.max(0.15, Math.abs(unx * light[0] + uny * light[1] + unz * light[2]));
    faces.push({ i0, i1, i2, z: (projZ[i0]! + projZ[i1]! + projZ[i2]!) / 3, shade: ndl, nx: unx, ny: uny, nz: unz, interior: !!section && unz < 0 });
  }
  faces.sort((a, b) => a.z - b.z);

  const svgParts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">`,
    `<rect x="0" y="0" width="${w}" height="${h}" fill="#F8FAFC"/>`,
  ];

  // Suppress coplanar internal triangulation diagonals: keep only boundary, silhouette, or >25° crease edges.
  const CREASE_COS = Math.cos((25 * Math.PI) / 180);
  const drawCreaseEdges = input.showEdges !== false && faces.length <= 4000;
  const edgeIncident = drawCreaseEdges ? new Map<string, number[]>() : null;
  const vKey = (idx: number) =>
    `${Math.round(mesh.vertices[idx * 3]! * 1000)},${Math.round(mesh.vertices[idx * 3 + 1]! * 1000)},${Math.round(mesh.vertices[idx * 3 + 2]! * 1000)}`;
  const edgeKey = (a: number, b: number) => {
    const ka = vKey(a);
    const kb = vKey(b);
    return ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
  };
  if (edgeIncident) {
    for (let fi = 0; fi < faces.length; fi += 1) {
      const f = faces[fi]!;
      for (const [u, v] of [[f.i0, f.i1], [f.i1, f.i2], [f.i2, f.i0]] as const) {
        const k = edgeKey(u, v);
        const list = edgeIncident.get(k);
        if (list) list.push(fi);
        else edgeIncident.set(k, [fi]);
      }
    }
  }
  const emittedEdges = drawCreaseEdges ? new Set<string>() : null;
  const batches = faces.length > 4000 ? triangleBatches(w, h) : null;
  for (let i = 0; i < faces.length; i += 1) {
    const f = faces[i]!;
    const base = Math.round(145 + f.shade * 95);
    const blue = Math.min(255, Math.round(base + 12));
    const fill = f.interior ? `rgb(${base+8},${base-12},${base-28})` : `rgb(${base - 8},${base},${blue})`;
    const ax = projX[f.i0]!, ay = projY[f.i0]!, bx = projX[f.i1]!, by = projY[f.i1]!;
    const cx = projX[f.i2]!, cy = projY[f.i2]!;
    const points = `${fmtNum(ax,1)},${fmtNum(ay,1)} ${fmtNum(bx,1)},${fmtNum(by,1)} ${fmtNum(cx,1)},${fmtNum(cy,1)}`;
    if (batches) batches.add(fill, points, ax, ay, bx, by, cx, cy);
    else svgParts.push(`<polygon points="${points}" fill="${fill}" stroke="${fill}" stroke-width="0.35" stroke-linejoin="round"/>`);
    if (edgeIncident && emittedEdges) {
      for (const [u, v] of [[f.i0, f.i1], [f.i1, f.i2], [f.i2, f.i0]] as const) {
        const k = edgeKey(u, v);
        const inc = edgeIncident.get(k);
        if (!inc) continue;
        let isFeature = inc.length === 1;
        if (!isFeature) {
          for (const oi of inc) {
            if (oi === i) continue;
            const o = faces[oi]!;
            const dot = f.nx * o.nx + f.ny * o.ny + f.nz * o.nz;
            if (dot < CREASE_COS || (f.nz >= 0) !== (o.nz >= 0)) {
              isFeature = true;
              break;
            }
          }
        }
        if (isFeature && f.nz >= -1e-6 && !emittedEdges.has(k)) {
          emittedEdges.add(k);
          svgParts.push(`<line x1="${fmtNum(projX[u]!,1)}" y1="${fmtNum(projY[u]!,1)}" x2="${fmtNum(projX[v]!,1)}" y2="${fmtNum(projY[v]!,1)}" stroke="#1E293B" stroke-width="0.85" stroke-linecap="round"/>`);
        }
      }
    }
  }
  batches?.emit(svgParts);

  // Analytical B-Rep edge overlay (when supplied by Tier-2 OCCT or HLR kernel)
  if (input.showEdges !== false && Array.isArray(mesh.analyticalEdges)) {
    for (const edge of mesh.analyticalEdges) {
      if (edge.points.length < 2) continue;
      const pts: string[] = [];
      for (const p of edge.points) {
        const px = p[0] - tx;
        const py = p[1] - ty;
        const pz = p[2] - tz;
        const [vx, vy, vz] = viewPoint(px, py, pz);
        const k = projectionScale(vz);
        const sx = originX + vx * k;
        const sy2 = originY - vy * k;
        pts.push(`${fmtNum(sx, 1)},${fmtNum(sy2, 1)}`);
      }
      svgParts.push(`<polyline points="${pts.join(" ")}" fill="none" stroke="#0F172A" stroke-width="1"/>`);
    }
  }

  if (section?.cuts.length) {
    const project = (p: XYZ) => {
      const [x,y,z] = viewPoint(p[0]-tx,p[1]-ty,p[2]-tz);
      const k = projectionScale(z);
      return fmtNum(originX+x*k,2)+" "+fmtNum(originY-y*k,2);
    };
    const path = section.cuts.map(([a,b]) => "M "+project(a)+" L "+project(b)).join(" ");
    svgParts.push(`<path data-layer="CUT" d="${path}" fill="none" stroke="#DC2626" stroke-width="1.6" stroke-linecap="round"/>`);
  }
  svgParts.push(`</svg>`);
  return svgParts.join("");
}
