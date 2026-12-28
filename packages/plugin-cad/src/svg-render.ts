import type { CadEntity2D, CadMesh3D, CadSheetSize, CadStandard } from "./types.js";
import { SHEET_DIMENSIONS_MM } from "./types.js";
import { utf8Encode } from "./utf8.js";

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
  const accent = input.accentColor ?? "#0284C7";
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

export function renderEntitiesToMmSvg(input: {
  sheetSize: CadSheetSize;
  standard: CadStandard;
  scaleRatio: number;
  title: string;
  sheetNumber: string;
  entities: ReadonlyArray<CadEntity2D>;
  showCenterlines?: boolean;
}): string {
  const [sheetW, sheetH] = SHEET_DIMENSIONS_MM[input.sheetSize] ?? SHEET_DIMENSIONS_MM.A3;
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${fmtNum(sheetW, 1)} ${fmtNum(sheetH, 1)}" width="${fmtNum(sheetW, 1)}mm" height="${fmtNum(sheetH, 1)}mm">`,
    `<rect x="0" y="0" width="${fmtNum(sheetW, 1)}" height="${fmtNum(sheetH, 1)}" fill="#FFFFFF"/>`,
    `<rect x="10" y="10" width="${fmtNum(sheetW - 20, 1)}" height="${fmtNum(sheetH - 20, 1)}" fill="none" stroke="#0F172A" stroke-width="0.7"/>`,
    `<rect x="12" y="12" width="${fmtNum(sheetW - 24, 1)}" height="${fmtNum(sheetH - 24, 1)}" fill="none" stroke="#475569" stroke-width="0.25"/>`,
  ];

  // Auto-fit entities inside drawing region if bounds exceed sheet
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const e of input.entities) {
    if (typeof e.x1 === "number" && typeof e.y1 === "number") {
      minX = Math.min(minX, e.x1);
      minY = Math.min(minY, e.y1);
      maxX = Math.max(maxX, e.x1);
      maxY = Math.max(maxY, e.y1);
    }
    if (typeof e.x2 === "number" && typeof e.y2 === "number") {
      minX = Math.min(minX, e.x2);
      minY = Math.min(minY, e.y2);
      maxX = Math.max(maxX, e.x2);
      maxY = Math.max(maxY, e.y2);
    }
    if (typeof e.cx === "number" && typeof e.cy === "number" && typeof e.r === "number") {
      minX = Math.min(minX, e.cx - e.r);
      minY = Math.min(minY, e.cy - e.r);
      maxX = Math.max(maxX, e.cx + e.r);
      maxY = Math.max(maxY, e.cy + e.r);
    }
    if (Array.isArray(e.points)) {
      for (const p of e.points) {
        minX = Math.min(minX, p.x);
        minY = Math.min(minY, p.y);
        maxX = Math.max(maxX, p.x);
        maxY = Math.max(maxY, p.y);
      }
    }
  }

  const drawW = sheetW - 44;
  const drawH = sheetH - 72;
  const hasBounds = Number.isFinite(minX) && Number.isFinite(maxX) && maxX >= minX;
  const spanW = hasBounds ? Math.max(1, maxX - minX) : 1;
  const spanH = hasBounds ? Math.max(1, maxY - minY) : 1;
  const fitScale = hasBounds ? Math.min(drawW / spanW, drawH / spanH, 1 / Math.max(0.1, input.scaleRatio)) : 1;
  const tx = hasBounds ? 22 + (drawW - spanW * fitScale) * 0.5 - minX * fitScale : 22;
  const ty = hasBounds ? 22 + (drawH - spanH * fitScale) * 0.5 - minY * fitScale : 22;

  parts.push(`<g transform="translate(${fmtNum(tx)} ${fmtNum(ty)}) scale(${fmtNum(fitScale, 5)})">`);
  for (const e of input.entities) {
    const layer = (e.layer ?? "0").toUpperCase();
    const isCenter = layer.includes("CENTER");
    const isHidden = layer.includes("HIDDEN");
    const isDim = layer.includes("DIM");
    if (isCenter && input.showCenterlines === false) continue;
    const stroke = isCenter ? "#0284C7" : isDim ? "#059669" : isHidden ? "#475569" : "#0F172A";
    const dash = isCenter ? ` stroke-dasharray="8 2 2 2"` : isHidden ? ` stroke-dasharray="4 2"` : "";
    const sw = isCenter || isDim ? 0.25 : isHidden ? 0.3 : 0.5;
    if (e.kind === "line" && typeof e.x1 === "number" && typeof e.y1 === "number" && typeof e.x2 === "number" && typeof e.y2 === "number") {
      parts.push(`<line x1="${fmtNum(e.x1)}" y1="${fmtNum(e.y1)}" x2="${fmtNum(e.x2)}" y2="${fmtNum(e.y2)}" stroke="${stroke}" stroke-width="${sw}"${dash}/>`);
    } else if (e.kind === "circle" && typeof e.cx === "number" && typeof e.cy === "number" && typeof e.r === "number") {
      parts.push(`<circle cx="${fmtNum(e.cx)}" cy="${fmtNum(e.cy)}" r="${fmtNum(e.r)}" fill="none" stroke="${stroke}" stroke-width="${sw}"${dash}/>`);
    } else if (e.kind === "arc" && typeof e.cx === "number" && typeof e.cy === "number" && typeof e.r === "number") {
      const a0 = ((e.startAngleDeg ?? 0) * Math.PI) / 180;
      const a1 = ((e.endAngleDeg ?? 90) * Math.PI) / 180;
      const sx = e.cx + e.r * Math.cos(a0);
      const sy = e.cy + e.r * Math.sin(a0);
      const ex = e.cx + e.r * Math.cos(a1);
      const ey = e.cy + e.r * Math.sin(a1);
      const sweep = a1 >= a0 ? 1 : 0;
      const large = Math.abs(e.endAngleDeg! - e.startAngleDeg!) > 180 ? 1 : 0;
      parts.push(`<path d="M ${fmtNum(sx)} ${fmtNum(sy)} A ${fmtNum(e.r)} ${fmtNum(e.r)} 0 ${large} ${sweep} ${fmtNum(ex)} ${fmtNum(ey)}" fill="none" stroke="${stroke}" stroke-width="${sw}"${dash}/>`);
    } else if (e.kind === "polyline" && Array.isArray(e.points) && e.points.length >= 2) {
      const segs: string[] = [`M ${fmtNum(e.points[0]!.x)} ${fmtNum(e.points[0]!.y)}`];
      for (let i = 1; i < e.points.length; i += 1) {
        const prev = e.points[i - 1]!;
        const curr = e.points[i]!;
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
      parts.push(`<path d="${segs.join(" ")}" fill="none" stroke="${stroke}" stroke-width="${sw}"${dash}/>`);
    } else if (e.kind === "text" && typeof e.x1 === "number" && typeof e.y1 === "number" && e.text) {
      parts.push(`<text x="${fmtNum(e.x1)}" y="${fmtNum(e.y1)}" fill="#0F172A" font-family="sans-serif" font-size="3.5">${escXml(e.text)}</text>`);
    }
  }
  parts.push(`</g>`);

  // Title block
  const tbW = Math.min(180, sheetW * 0.45);
  const tbH = 34;
  const tbX = sheetW - 12 - tbW;
  const tbY = sheetH - 12 - tbH;
  parts.push(`<rect x="${fmtNum(tbX, 1)}" y="${fmtNum(tbY, 1)}" width="${fmtNum(tbW, 1)}" height="${tbH}" fill="#F8FAFC" stroke="#0F172A" stroke-width="0.5"/>`);
  parts.push(`<line x1="${fmtNum(tbX, 1)}" y1="${fmtNum(tbY + 18, 1)}" x2="${fmtNum(tbX + tbW, 1)}" y2="${fmtNum(tbY + 18, 1)}" stroke="#475569" stroke-width="0.25"/>`);
  parts.push(`<text x="${fmtNum(tbX + 4, 1)}" y="${fmtNum(tbY + 12, 1)}" fill="#0F172A" font-family="sans-serif" font-size="5">${escXml(input.title)}</text>`);
  parts.push(`<text x="${fmtNum(tbX + 4, 1)}" y="${fmtNum(tbY + 28, 1)}" fill="#475569" font-family="monospace" font-size="3.5">${escXml(input.sheetNumber)} | ${input.standard} | 1:${fmtNum(input.scaleRatio, 2)} | mm</text>`);
  parts.push(`</svg>`);
  return parts.join("");
}

export interface OrbitCamera {
  yawDeg: number;
  pitchDeg: number;
  distance: number;
  target: readonly [number, number, number];
  fovDeg: number;
  projection: "perspective" | "orthographic";
}

/**
 * Software 3D projection of a real triangulated `CadMesh3D` into self-contained `display-list-svg`.
 * Used for 4-runtime consistency in WebGL-less Headless CLI/MCP and interactive ViewportFrameDto streaming.
 */
export function renderMeshOrbitToSvg(input: {
  mesh: CadMesh3D;
  width: number;
  height: number;
  camera: OrbitCamera;
  showEdges?: boolean;
}): string {
  const { mesh, width, height, camera } = input;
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
  const dist = Math.max(radius * 1.4, camera.distance || radius * 3.0);
  const fovRad = (Math.max(15, Math.min(110, camera.fovDeg || 45)) * Math.PI) / 180;
  const focal = (Math.min(w, h) * 0.45) / Math.tan(fovRad * 0.5);
  const orthoScale = (Math.min(w, h) * 0.36) / radius;

  for (let i = 0; i < vCount; i += 1) {
    const px = mesh.vertices[i * 3]! - tx;
    const py = mesh.vertices[i * 3 + 1]! - ty;
    const pz = mesh.vertices[i * 3 + 2]! - tz;

    // Rotate around Z (yaw), then tilt X (pitch)
    const rx = px * cy - py * sy;
    const ry = px * sy + py * cy;
    const rz = pz;

    const vx = rx;
    const vy = ry * cp - rz * sp;
    const vz = ry * sp + rz * cp;

    viewX[i] = vx;
    viewY[i] = vy;
    viewZ[i] = vz;

    const depth = Math.max(1e-3, dist - vz);
    if (camera.projection === "orthographic") {
      projX[i] = w * 0.5 + vx * orthoScale;
      projY[i] = h * 0.5 - vy * orthoScale;
    } else {
      const k = focal / depth;
      projX[i] = w * 0.5 + vx * k;
      projY[i] = h * 0.5 - vy * k;
    }
    projZ[i] = vz;
  }

  // Painter's depth sort with directional Lambert shading
  const light = [0.42, 0.55, 0.72] as const;
  const triCount = Math.floor(mesh.indices.length / 3);
  const faces: Array<{ i0: number; i1: number; i2: number; z: number; shade: number }> = [];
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
    const ndl = Math.max(0.15, Math.abs((nx * light[0] + ny * light[1] + nz * light[2]) / nLen));
    faces.push({ i0, i1, i2, z: (projZ[i0]! + projZ[i1]! + projZ[i2]!) / 3, shade: ndl });
  }
  faces.sort((a, b) => a.z - b.z);

  const svgParts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">`,
    `<rect x="0" y="0" width="${w}" height="${h}" fill="#F8FAFC"/>`,
  ];

  // Keep SVG compact for large CAD meshes by limiting polygon stroke detail past 4k triangles
  const strokeAttr = input.showEdges === false || faces.length > 4000
    ? ""
    : ` stroke="#1E293B" stroke-width="0.45" stroke-linejoin="round"`;
  for (let i = 0; i < faces.length; i += 1) {
    const f = faces[i]!;
    const base = Math.round(145 + f.shade * 95);
    const blue = Math.min(255, Math.round(base + 12));
    const fill = `rgb(${base - 8},${base},${blue})`;
    svgParts.push(
      `<polygon points="${fmtNum(projX[f.i0]!, 1)},${fmtNum(projY[f.i0]!, 1)} ${fmtNum(projX[f.i1]!, 1)},${fmtNum(projY[f.i1]!, 1)} ${fmtNum(projX[f.i2]!, 1)},${fmtNum(projY[f.i2]!, 1)}" fill="${fill}"${strokeAttr}/>`,
    );
  }

  // Analytical B-Rep edge overlay (when supplied by Tier-2 OCCT or HLR kernel)
  if (input.showEdges !== false && Array.isArray(mesh.analyticalEdges)) {
    for (const edge of mesh.analyticalEdges) {
      if (edge.points.length < 2) continue;
      const pts: string[] = [];
      for (const p of edge.points) {
        const px = p[0] - tx;
        const py = p[1] - ty;
        const pz = p[2] - tz;
        const rx = px * cy - py * sy;
        const ry = px * sy + py * cy;
        const vx = rx;
        const vy = ry * cp - pz * sp;
        const vz = ry * sp + pz * cp;
        const depth = Math.max(1e-3, dist - vz);
        const sx = camera.projection === "orthographic" ? w * 0.5 + vx * orthoScale : w * 0.5 + (vx * focal) / depth;
        const sy2 = camera.projection === "orthographic" ? h * 0.5 - vy * orthoScale : h * 0.5 - (vy * focal) / depth;
        pts.push(`${fmtNum(sx, 1)},${fmtNum(sy2, 1)}`);
      }
      svgParts.push(`<polyline points="${pts.join(" ")}" fill="none" stroke="#0F172A" stroke-width="1"/>`);
    }
  }

  svgParts.push(`</svg>`);
  return svgParts.join("");
}
