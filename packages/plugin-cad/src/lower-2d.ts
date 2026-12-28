import {
  assertConstraintValues, resolveNumericParam, stitchLineLoop, dimensionAxis, tessellatePolyline, type CadDocumentAst, type Point2DExpr, type SketchEntity2D,
} from "@heybiubiu/cad-dsl";
import { hasCadWasm } from "./wasm-bridge.js";
import { resolveSketchGeometry } from "./compilers.js";
import { projectedLength, transformEntity, type Matrix } from "./transform-2d.js";
import { entityLayer, type CadEntity2D, type CadPoint2D } from "./types.js";

function dimensionText(override: string | undefined, tolerance: CadEntity2D["tolerance"]) {
  if (!tolerance) return override;
  const {fitClass,plusMm,minusMm} = tolerance;
  const parts = [override ?? "<>"];
  if (fitClass) parts.push(fitClass.trim());
  if (plusMm !== undefined || minusMm !== undefined) {
    const upper = plusMm ?? 0, lower = minusMm ?? 0;
    if (upper < -lower) throw new RangeError("Inverted dimension tolerance");
    const signed = (v: number) => v >= 0 ? "+" + v : String(v);
    parts.push(upper === lower && upper > 0 ? "±" + upper : signed(upper) + "/" + signed(-lower));
  }
  return parts.join(" ");
}

const rad = Math.PI / 180;
type Point = CadPoint2D;

// Clamped uniform B-spline (de Boor). Repeat the first degree controls for periodic curves.
function spline(points: Point[], degree: number, closed: boolean): Point[] {
  if (points.length < 2 || !Number.isInteger(degree) || degree < 1 || degree > 32) throw new Error("Invalid spline");
  const d = Math.min(degree, points.length - 1);
  const controls = closed ? points.concat(points.slice(0, d)) : points;
  const spans = controls.length - d;
  const knot = (i: number) => closed ? i-d : Math.max(0, Math.min(spans, i-d));
  const count = Math.max(32, 8 * spans);
  return Array.from({ length: closed ? count : count+1 }, (_, sample) => {
    const u = spans * sample / count;
    const span = Math.min(spans-1, Math.floor(u));
    const q = controls.slice(span, span+d+1);
    for (let level = 1; level <= d; level++) {
      for (let j = d; j >= level; j--) {
        const k = span+j, lo = knot(k);
        const t = (u-lo) / (knot(k+d+1-level)-lo);
        const a = q[j-1]!, b = q[j]!;
        q[j] = { x: a.x+(b.x-a.x)*t, y: a.y+(b.y-a.y)*t };
      }
    }
    return q[d]!;
  });
}

function flattenCurve(e: CadEntity2D): CadEntity2D {
  if (e.kind === "polyline" && e.points?.some((v) => v.bulge)) {
    return { ...e, points: tessellatePolyline(e.points, !!e.closed) };
  }
  if (e.kind !== "circle" && e.kind !== "arc") return e;
  const closed = e.kind === "circle", start = e.startAngleDeg ?? 0;
  const sweep = closed ? 360 : (((e.endAngleDeg ?? 90)-start)%360+360)%360;
  const points = Array.from({ length: closed ? 64 : 65 }, (_, i) => {
    const a = (start+sweep*i/64)*rad;
    return { x: e.cx! + e.r!*Math.cos(a), y: e.cy! + e.r!*Math.sin(a) };
  });
  return { kind: "polyline", construction: e.construction, layer: e.layer, id: e.id, points, closed };
}

function angularDegrees(anchors: Point[]): number {
  if (anchors.length !== 3 && anchors.length !== 4) throw new Error("Angular dimension requires 3 or 4 anchors");
  const [a,b,c,d] = anchors as [Point,Point,Point,Point?];
  const ux = d ? b.x-a.x : a.x-b.x, uy = d ? b.y-a.y : a.y-b.y;
  const vx = d ? d.x-c.x : c.x-b.x, vy = d ? d.y-c.y : c.y-b.y;
  const u = Math.hypot(ux,uy), v = Math.hypot(vx,vy);
  if (!u || !v) throw new Error("Degenerate angular dimension ray");
  return Math.acos(Math.max(-1,Math.min(1,(ux/u)*(vx/v)+(uy/u)*(vy/v)))) / rad;
}

const symbols = {
  flatness:"⏥", straightness:"⏤", circularity:"○", cylindricity:"⌭", profile_line:"⌒", profile_surface:"⌓",
  parallelism:"∥", perpendicularity:"⊥", angularity:"∠", position:"⌖", concentricity:"◎", symmetry:"⌯",
  circular_runout:"↗", total_runout:"⌰",
};

function entityLowerer(vars: Record<string, number>) {
  const number = (value: string | number) => resolveNumericParam(value, vars);
  const point = (p: Point2DExpr) => ({ x: number(p.x), y: number(p.y) });
  return function lower(e: SketchEntity2D, layer?: string): CadEntity2D[] {
    const base = { id: e.id, construction: e.construction,
      layer: entityLayer({ construction: e.construction, layer: e.layer ?? layer }) };
    const line = (a: Point, b: Point, id = e.id): CadEntity2D =>
      ({ ...base, id, kind: "line", x1: a.x, y1: a.y, x2: b.x, y2: b.y });
    switch (e.kind) {
      case "point": {
        const p = point(e.p);
        return [{ ...base, kind: "point", x1: p.x, y1: p.y }];
      }
      case "line": return [line(point(e.start), point(e.end))];
      case "rect": {
        const { x, y } = point(e.origin);
        const w = number(e.width), h = number(e.height), r = number(e.cornerRadius ?? 0);
        if (r < 0 || r*2 > Math.min(w,h)) throw new Error("Invalid corner radius: " + e.id);
        const corners = [[x+r,y+r], [x+w-r,y+r], [x+w-r,y+h-r], [x+r,y+h-r]] as const;
        const normals = [[0,-1],[1,0],[0,1],[-1,0]] as const;
        const result: CadEntity2D[] = [];
        for (let i=0; i<4; i++) {
          const [ax,ay] = corners[i]!, [cx,cy] = corners[(i+1)%4]!;
          const [nx,ny] = normals[i]!;
          if (ax !== cx || ay !== cy) {
            result.push({ ...line({ x:ax+nx*r, y:ay+ny*r }, { x:cx+nx*r, y:cy+ny*r }, e.id+".l"+i),
              ...(!r && { p1:e.id+".p"+i, p2:e.id+".p"+((i+1)%4) }) });
          }
          if (r) result.push({ ...base, id:e.id+".a"+i, kind:"arc", cx, cy, r, startAngleDeg:i*90-90, endAngleDeg:i*90 });
        }
        return result;
      }
      case "circle":
      case "arc": {
        const c = point(e.center);
        return [{ ...base, kind:e.kind, cx:c.x, cy:c.y, r:number(e.radius),
          ...(e.kind === "arc" && { startAngleDeg:number(e.startAngleDeg), endAngleDeg:number(e.endAngleDeg) }) }];
      }
      case "ellipse": {
        const center = point(e.center), rx = number(e.rx), ry = number(e.ry);
        const a = number(e.rotationDeg ?? 0)*rad, c = Math.cos(a), s = Math.sin(a);
        const points = Array.from({length:64}, (_,i) => {
          const x = rx*Math.cos(i*Math.PI/32), y = ry*Math.sin(i*Math.PI/32);
          return { x:center.x+c*x-s*y, y:center.y+s*x+c*y };
        });
        return [{...base, kind:"polyline", closed:true, points}];
      }
      case "spline":
        return [{...base, kind:"polyline", closed:!!e.closed, points:spline(e.controlPoints.map(point), number(e.degree ?? 3), !!e.closed)}];
      case "polyline":
        return [{...base, kind:"polyline", closed:e.closed, points:e.vertices.map((v) => ({...point(v), bulge:v.bulge === undefined ? undefined : number(v.bulge)}))}];
      case "text": {
        const p = point(e.position);
        return [{...base, kind:"text", x1:p.x, y1:p.y, heightMm:number(e.heightMm), rotationDeg:number(e.rotationDeg ?? 0), text:e.content}];
      }
      default: throw new Error("Unsupported sketch entity");
    }
  };
}

export function lowerSketch(sk: CadDocumentAst["sketches"][number], vars: Record<string, number>): CadEntity2D[] {
  const lower = entityLowerer(vars);
  const number = (value: string | number) => resolveNumericParam(value, vars);
  const entities = sk.entities.flatMap(e => lower(e, sk.layer));
  if (!sk.constraints.length) return entities;
  if (!hasCadWasm()) throw new Error("Sketch constraints require the CAD solver");
  const points = new Map<string, Point>();
  function add(id:string, x:number, y:number) {
    points.set(id, { id, x, y });
    return id;
  }
  const refs = entities.map((e) => {
    if (e.kind === "polyline") e.points?.forEach((v,i) => add(e.id+".p"+i,v.x,v.y));
    if (e.kind === "point") add(e.id, e.x1!, e.y1!);
    if (e.kind === "line") return { ...e,
      p1:add(e.p1 ?? e.id+".start", e.x1!, e.y1!), p2:add(e.p2 ?? e.id+".end", e.x2!, e.y2!) };
    if (e.kind === "circle" || e.kind === "arc") {
      const center = add(e.id+".center", e.cx!, e.cy!);
      if (e.kind === "circle") return { ...e, center };
      const endpoint = (name:string, deg:number) => add(e.id+name, e.cx!+e.r!*Math.cos(deg*rad), e.cy!+e.r!*Math.sin(deg*rad));
      return { ...e, center, p1:endpoint(".start",e.startAngleDeg!), p2:endpoint(".end",e.endAngleDeg!) };
    }
    return e;
  });
  const constraints: Record<string,unknown>[] = sk.constraints.map(constraint => {
    assertConstraintValues(constraint);
    const { id, kind, refs:[a,b,c], value, valueDeg, axisRef } = constraint;
    const base = { id, kind };
    const size = value === undefined ? undefined : number(value);
    switch (kind) {
      case "fixed": return points.has(a!) ? {...base, point:a} : {...base, entity:a};
      case "distance": return b ? {...base, p1:a, p2:b, value:size} : {...base, entity:a, value:size};
      case "coincident": return {...base, p1:a, p2:b};
      case "symmetric": return {...base, p1:a, p2:b, axis:axisRef ?? c};
      case "horizontal": case "vertical": case "radius": case "diameter": return {...base, entity:a, value:size};
      case "angle": return {...base, e1:a, e2:b, valueDeg:valueDeg === undefined ? size : number(valueDeg)};
      default: return {...base, e1:a, e2:b};
    }
  });
  // Rectangles remain axis-aligned when one side is driven by a distance.
  for (const e of entities) {
    if (e.kind === "line" && e.p1 && e.p2) {
      const kind = e.y1 === e.y2 ? "horizontal" : "vertical";
      if (!constraints.some(c => c.kind === kind && c.entity === e.id)) {
        constraints.push({id:e.id+".axis",kind,entity:e.id});
      }
    }
  }
  if (!points.size) throw new Error("Sketch has no solvable points: " + sk.id);
  const solved = resolveSketchGeometry({ name:sk.id, points:[...points.values()], entities:refs, constraints,
    units:"mm", offsetMm:0, dofStatus:"under_constrained" });
  if (solved.solvedStatus === "over_constrained") throw new Error("Over-constrained sketch " + sk.id);
  const coords = new Map(solved.points.map((p) => [p.id,p]));
  return solved.entities.map(e => {
    if (e.kind === "polyline" && e.points) return { ...e, points:e.points.map((v,i) => {
      const pt = coords.get(e.id+".p"+i)!;
      return { ...v, x:pt.x, y:pt.y };
    }) };
    const p = e.kind === "point" && coords.get(e.id);
    return p ? { ...e,x1:p.x,y1:p.y } : e;
  });
}

// A sketch extrusion consumes one closed, solved profile, not construction geometry.
export function extrusionLoop(entities: readonly CadEntity2D[]): Point[] {
  const profile = entities.filter(e => !e.construction && e.kind !== "point" && e.kind !== "text");
  const only = profile.length === 1 ? profile[0] : undefined;
  if (only?.kind === "circle" && !(only.r! > 0)) throw new Error("Invalid circle radius");
  if (only?.kind === "circle" || (only?.kind === "polyline" && only.closed)) {
    const points = [...(flattenCurve(only).points ?? [])];
    if (points.length > 1 && samePoint(points[0]!,points.at(-1)!)) points.pop();
    return points;
  }
  if (profile.length < 3 || profile.some(e => e.kind !== "line")) throw new Error("Expected a single closed extrusion loop");
  const segments = profile.map(e => [{x:e.x1!,y:e.y1!},{x:e.x2!,y:e.y2!}] as const);
  const loop = stitchLineLoop(segments);
  if (!loop) throw new Error("Expected a single closed extrusion loop");
  return loop;
}

// A sweep rail is a single chain. Preserve drawing order and allow a reversed
// segment, but never join disjoint entities or silently drop extra geometry.
function railPoints(entities: readonly CadEntity2D[]): Point[] {
  const path: Point[] = [];
  for (const entity of entities) {
    if (entity.construction || entity.kind === "point" || entity.kind === "text") continue;
    const e = flattenCurve(entity);
    const points = e.kind === "line" ? [{ x:e.x1!, y:e.y1! }, { x:e.x2!, y:e.y2! }]
      : e.kind === "polyline" ? [...(e.points ?? [])] : [];
    if (points.length < 2) throw new Error("Expected a sweep rail");
    if (e.closed && !samePoint(points[0]!,points.at(-1)!)) points.push(points[0]!);
    if (path.length) {
      if (samePoint(path.at(-1)!,points.at(-1)!)) points.reverse();
      if (!samePoint(path.at(-1)!,points[0]!)) throw new Error("Disconnected sweep rail");
      points.shift();
    }
    path.push(...points);
  }
  if (path.length < 2) throw new Error("Expected a sweep rail");
  if (samePoint(path[0]!,path.at(-1)!)) path[path.length-1] = path[0]!;
  return path;
}

export function sketchSection(sketch: CadDocumentAst["sketches"][number], entities: readonly CadEntity2D[],
    vars: Record<string, number>) {
  const plane = sketch.plane;
  if (plane !== "XY" && plane !== "XZ" && plane !== "YZ") throw new Error("Expected XY, XZ or YZ sketch");
  const offset = resolveNumericParam(sketch.offsetMm ?? 0, vars);
  const world = ({x,y}: Point) => plane === "XY" ? [x,y,offset] : plane === "XZ" ? [x,offset,y] : [offset,x,y];
  return {
    plane, offset,
    profile: () => extrusionLoop(entities),
    section: () => extrusionLoop(entities).map(world),
    rail: () => railPoints(entities).map(world),
  };
}

function samePoint(a: Point,b: Point) {
  return Math.hypot(a.x-b.x,a.y-b.y) <= 1e-4;
}

export function lowerDrawing(doc: CadDocumentAst, vars: Record<string, number>,
    excluded: ReadonlySet<string> = new Set(), sheetId?: string,
    solved?: ReadonlyMap<string, CadEntity2D[]>): CadEntity2D[] {
  const number = (value: string | number) => resolveNumericParam(value, vars);
  const point = (p: Point2DExpr) => ({ x: number(p.x), y: number(p.y) });
  const output: CadEntity2D[] = [];

  const lower = entityLowerer(vars);
  for (const sk of doc.sketches) {
    for (const e of solved?.get(sk.id) ?? lowerSketch(sk,vars)) {
      if (!excluded.has(sk.id)) output.push(e);
      else if (e.construction) output.push({...e,layer:"CONSTRUCTION"});
    }
  }

  const blocks = new Map(doc.blocks?.map((b) => [b.id, b]));
  for (const insert of doc.blockInserts ?? []) {
    const block = blocks.get(insert.blockId);
    if (!block) throw new Error("Missing block " + insert.blockId);
    const origin = block.basePoint ? point(block.basePoint) : {x:0,y:0};
    const at = point(insert.position), angle = number(insert.rotationDeg ?? 0)*rad;
    const sx = number(insert.scaleX ?? 1), sy = number(insert.scaleY ?? 1);
    const a = sx*Math.cos(angle), b = sx*Math.sin(angle), c = -sy*Math.sin(angle), d = sy*Math.cos(angle);
    const matrix: Matrix = [a,b,c,d,at.x-a*origin.x-c*origin.y,at.y-b*origin.x-d*origin.y];
    for (const raw of block.entities) for (const item of lower(raw,insert.layer)) {
      const e = Math.abs(sx) === Math.abs(sy) ? item : flattenCurve(item);
      output.push({ ...transformEntity(matrix,e), id:insert.id+"."+item.id });
    }
  }
  for (const h of doc.hatches ?? []) {
    output.push({ id:h.id, kind:"hatch", layer:h.layer, pattern:h.pattern, scale:number(h.scale ?? 1), rotationDeg:number(h.angleDeg ?? 0),
      loops:h.boundaryLoops.map((loop) => loop.map(point)) });
  }
  for (const dim of doc.dimensions ?? []) {
    if (sheetId && dim.sheetId && sheetId !== dim.sheetId) continue;
    const anchors = dim.anchorPoints.map(point);
    const textAt = point(dim.textPos);
    const leader = dim.leaderPoints?.[0] ? point(dim.leaderPoints[0]) : textAt;
    const ordinate = dim.kind === "ordinate";
    if (!anchors.length || (ordinate && anchors.length > 2)) throw new Error("Invalid dimension anchors " + dim.id);
    const a = ordinate && anchors.length === 1 ? {x:0,y:0} : anchors[0]!;
    const b = anchors[1] ?? (ordinate ? anchors[0]! : leader);
    const angular = dim.kind === "angular";
    const dx = b.x-a.x, dy = b.y-a.y;
    const axis = dim.axis ?? dimensionAxis(dim.kind,a,b,ordinate ? leader : textAt);
    const ordinateX = axis === "x";
    const dimRotationDeg = dim.rotationDeg !== undefined ? number(dim.rotationDeg) : !ordinate && axis === "y" ? 90 : 0;
    const measured = angular ? angularDegrees(anchors)
      : ordinate ? projectedLength(dx, dy, dimRotationDeg, ordinateX)
      : dim.kind === "linear" ? projectedLength(dx, dy, dimRotationDeg)
      : Math.hypot(dx,dy);
    const three = angular && anchors.length === 3;
    const radial = dim.kind === "radius" || dim.kind === "diameter";
    // DXF 13/14 are ray endpoints for a three-point angle; 15 is its vertex.
    // For a two-line angle 15/10 define line two, 16 lies on the dimension arc.
    const end = three ? anchors[2]! : b;
    output.push({ id:dim.id, kind:"dimension", layer:dim.layer ?? "DIM", dimKind:dim.kind,
      x1:a.x, y1:a.y, x2:end.x, y2:end.y, textAt, text:dimensionText(dim.textOverride,dim.tolerance),
      ...(dim.tolerance && {tolerance:dim.tolerance}), heightMm:number(dim.textHeightMm ?? 3.5),
      ...(dim.kind === "linear" && { definition:textAt, dimRotationDeg }),
      // Ordinate DXF 10 = datum, 13 = feature, 14 = leader endpoint.
      ...(ordinate && { definition:a, x1:b.x, y1:b.y, x2:leader.x, y2:leader.y, ordinateX, dimRotationDeg }),
      ...(angular && (three ? { definition:textAt, p15:b } : { definition:anchors[3], p15:anchors[2], p16:textAt })),
      ...(radial && { definition:a, p15:b }),
      measurement:dim.value === undefined ? measured : number(dim.value) });
  }
  for (const g of doc.gdtFrames ?? []) {
    if (sheetId && g.sheetId && sheetId !== g.sheetId) continue;
    const layer = g.layer ?? "GDT", at = point(g.position), h = number(g.heightMm ?? 7);
    const material = g.materialCondition
      ? { MMC:"Ⓜ", LMC:"Ⓛ", RFS:"Ⓢ" }[g.materialCondition] : "";
    const tolerance = (g.diameterZone ? "⌀" : "") + number(g.toleranceValueMm) + material;
    const cells = [symbols[g.characteristic], tolerance, ...g.datums];
    const top = at.y-h/2, bottom = at.y+h/2;
    let x = at.x, serial = 0;
    const line = (x1:number,y1:number,x2:number,y2:number) =>
      output.push({ id:g.id+".l"+serial++, layer, kind:"line", x1,y1,x2,y2 });
    line(x,top,x,bottom);
    for (const text of cells) {
      const width = Math.max(1.2*h, (text.length*0.4+0.6)*h);
      output.push({ id:g.id+".t"+serial++, layer, kind:"text", text, heightMm:h*0.55,
        x1:x+(width-text.length*h*0.34)/2, y1:at.y+h*0.19 });
      x += width;
      line(x,top,x,bottom);
    }
    line(at.x,top,x,top);
    line(at.x,bottom,x,bottom);
    const leader = [...(g.leaderPoints ?? []).map(point),at];
    for (let i=1; i<leader.length; i++) {
      const a = leader[i-1]!, b = leader[i]!;
      if (a.x !== b.x || a.y !== b.y) line(a.x,a.y,b.x,b.y);
    }
  }
  return output;
}
