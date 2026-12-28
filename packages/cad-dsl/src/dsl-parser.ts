import type {
  BooleanOpKind,
  CadCorridor,
  CadDocumentAst,
  CadDraftingStandard,
  CadDrawingSheet,
  CadLayer,
  CadLineType,
  CadScalarExpr,
  CadSketch,
  CadTurningCircle,
  CadVariableDef,
  DrawingView,
  DrawingViewKind,
  IsoPaperSize,
  Point2DExpr,
  SheetOrientation,
  SketchConstraint,
  SketchConstraintKind,
  SketchEntity2D,
  SketchPlanePreset,
  SolidFeatureNode,
} from "./ast.js";
import { PAPER_SIZES_MM } from "./ast.js";
import { isCadLengthUnit, parseScaleRatio, type CadLengthUnit } from "./units.js";

export interface DslParseError {
  readonly line: number;
  readonly message: string;
}

export interface DslParseResult {
  readonly ok: boolean;
  readonly document: CadDocumentAst;
  readonly errors: DslParseError[];
}

const CONSTRAINT_KINDS = new Set<SketchConstraintKind>([
  "coincident",
  "horizontal",
  "vertical",
  "parallel",
  "perpendicular",
  "tangent",
  "concentric",
  "equal",
  "distance",
  "angle",
  "symmetric",
  "fixed",
  "radius",
  "diameter",
]);

const LINE_TYPES = new Set<CadLineType>([
  "continuous",
  "dashed",
  "hidden",
  "center",
  "phantom",
  "dotted",
]);

const VIEW_KINDS = new Set<DrawingViewKind>([
  "front",
  "top",
  "bottom",
  "left",
  "right",
  "back",
  "iso",
  "section",
  "detail",
]);

const PAPER_KEYS = new Set<string>(Object.keys(PAPER_SIZES_MM));

function stripComments(line: string): string {
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"' && line[i - 1] !== "\\") {
      inQuote = !inQuote;
      continue;
    }
    if (!inQuote) {
      if (ch === "#") return line.slice(0, i);
      if (ch === "/" && line[i + 1] === "/") return line.slice(0, i);
    }
  }
  return line;
}

function tokenizeLine(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  const n = line.length;
  while (i < n) {
    const ch = line[i] ?? "";
    if (ch === " " || ch === "\t") {
      i++;
      continue;
    }
    if (ch === '"') {
      const start = i;
      i++;
      while (i < n && (line[i] !== '"' || line[i - 1] === "\\")) i++;
      if (i >= n) throw new SyntaxError(`Unterminated string literal at column ${start + 1}`);
      i++;
      out.push(line.slice(start, i));
      continue;
    }
    if (ch === "(" || ch === "[") {
      const close = ch === "(" ? ")" : "]";
      const start = i;
      let depth = 0;
      let inQuote = false;
      while (i < n) {
        const c = line[i];
        if (c === '"' && line[i - 1] !== "\\") inQuote = !inQuote;
        else if (!inQuote) {
          if (c === ch) depth++;
          else if (c === close) {
            depth--;
            if (depth === 0) {
              i++;
              break;
            }
          }
        }
        i++;
      }
      if (depth !== 0) throw new SyntaxError(`Unclosed "${ch}" at column ${start + 1}`);
      out.push(line.slice(start, i));
      continue;
    }
    const start = i;
    while (i < n && line[i] !== " " && line[i] !== "\t") {
      const c = line[i];
      if (c === "(" || c === "[") {
        const close = c === "(" ? ")" : "]";
        let depth = 0;
        while (i < n) {
          if (line[i] === c) depth++;
          else if (line[i] === close) {
            depth--;
            if (depth === 0) {
              i++;
              break;
            }
          }
          i++;
        }
        continue;
      }
      i++;
    }
    out.push(line.slice(start, i));
  }
  return out;
}

function unquote(token: string): string {
  if (token.startsWith('"') && token.endsWith('"') && token.length >= 2) {
    return token.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return token;
}

function parseScalarExpr(raw: string): CadScalarExpr {
  const s = unquote(raw).trim();
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(s)) {
    return Number(s);
  }
  return s;
}

function parsePointTuple(raw: string): Point2DExpr {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) {
    throw new SyntaxError(`Expected point tuple "(x, y)", got "${raw}"`);
  }
  const inner = trimmed.slice(1, -1);
  // Split at top-level comma (respecting nested parens)
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "," && depth === 0) {
      parts.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(inner.slice(start).trim());
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new SyntaxError(`Expected 2 coordinates in point tuple "${raw}"`);
  }
  return { x: parseScalarExpr(parts[0]), y: parseScalarExpr(parts[1]) };
}

function parseKvArgs(tokens: readonly string[]): { positional: string[]; kv: Record<string, string> } {
  const positional: string[] = [];
  const kv: Record<string, string> = {};
  for (const tok of tokens) {
    const eqIdx = tok.indexOf("=");
    if (eqIdx > 0 && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tok.slice(0, eqIdx))) {
      kv[tok.slice(0, eqIdx)] = unquote(tok.slice(eqIdx + 1));
    } else {
      positional.push(tok);
    }
  }
  return { positional, kv };
}

function parseList(raw: string | undefined): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  const body = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  if (!body.trim()) return [];
  return body
    .split(",")
    .map((s) => unquote(s.trim()))
    .filter(Boolean);
}

function splitDeps(kv: Readonly<Record<string, string>>, fallback: readonly (string | undefined)[]): string[] {
  const explicit = parseList(kv["depends"]);
  const set = new Set<string>(explicit);
  for (const item of fallback) {
    if (item) set.add(item);
  }
  return [...set];
}

function parsePlane(raw: string | undefined): SketchPlanePreset {
  if (!raw || raw === "XY") return "XY";
  if (raw === "XZ" || raw === "YZ") return raw;
  throw new SyntaxError(`Unsupported sketch plane "${raw}" (expected XY, XZ, or YZ)`);
}

function parseBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new SyntaxError(`Expected boolean true/false, got "${raw}"`);
}

function normalizeSchema(raw: string | undefined): "AP203" | "AP214" | "AP242" | undefined {
  if (raw === "AP203" || raw === "AP214" || raw === "AP242") return raw;
  return undefined;
}

export function parseCadDsl(source: string, docId = "cad-doc"): DslParseResult {
  const errors: DslParseError[] = [];
  let unit: CadLengthUnit = "mm";
  let standard: CadDraftingStandard | undefined;
  let title: string | undefined;
  const variables: Record<string, CadVariableDef> = {};
  const layers: CadLayer[] = [];
  const sketches: CadSketch[] = [];
  const features: SolidFeatureNode[] = [];
  const sheets: CadDrawingSheet[] = [];
  const corridors: CadCorridor[] = [];
  const turningCircles: CadTurningCircle[] = [];

  let activeSketch: {
    id: string;
    plane: SketchPlanePreset;
    layer?: string;
    entities: SketchEntity2D[];
    constraints: SketchConstraint[];
    constraintSeq: number;
  } | null = null;

  const lines = source.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const cleaned = stripComments(lines[idx] ?? "").trim();
    if (!cleaned) continue;

    if (cleaned === "}") {
      if (!activeSketch) {
        errors.push({ line: lineNo, message: 'Unexpected closing brace "}"' });
        continue;
      }
      sketches.push({
        id: activeSketch.id,
        plane: activeSketch.plane,
        ...(activeSketch.layer !== undefined ? { layer: activeSketch.layer } : {}),
        entities: activeSketch.entities,
        constraints: activeSketch.constraints,
      });
      activeSketch = null;
      continue;
    }

    let tokens: string[];
    try {
      tokens = tokenizeLine(cleaned);
    } catch (err) {
      errors.push({ line: lineNo, message: err instanceof Error ? err.message : String(err) });
      continue;
    }

    const head = tokens[0]?.toLowerCase() ?? "";
    const rest = tokens.slice(1);

    try {
      if (activeSketch) {
        if (head === "rect") {
          const { positional, kv } = parseKvArgs(rest);
          const id = positional[0];
          const p0 = positional[1];
          const p1 = positional[2];
          if (!id || !p0 || !p1) throw new SyntaxError("rect requires: rect <id> (x,y) (w,h) or width=... height=...");
          const origin = parsePointTuple(p0);
          const dims = parsePointTuple(p1);
          const cornerRadius = kv["r"] !== undefined ? parseScalarExpr(kv["r"]) : undefined;
          activeSketch.entities.push({
            kind: "rect",
            id,
            origin,
            width: dims.x,
            height: dims.y,
            ...(cornerRadius !== undefined ? { cornerRadius } : {}),
            ...(kv["layer"] !== undefined ? { layer: kv["layer"] } : {}),
          });
        } else if (head === "line") {
          const { positional, kv } = parseKvArgs(rest);
          const id = positional[0];
          if (!id || !positional[1] || !positional[2]) {
            throw new SyntaxError("line requires: line <id> (x1,y1) (x2,y2)");
          }
          const construction = parseBool(kv["construction"]);
          activeSketch.entities.push({
            kind: "line",
            id,
            start: parsePointTuple(positional[1]),
            end: parsePointTuple(positional[2]),
            ...(construction !== undefined ? { construction } : {}),
            ...(kv["layer"] !== undefined ? { layer: kv["layer"] } : {}),
          });
        } else if (head === "circle") {
          const { positional, kv } = parseKvArgs(rest);
          const id = positional[0];
          const radiusRaw = kv["r"] ?? kv["radius"];
          if (!id || !positional[1] || radiusRaw === undefined) {
            throw new SyntaxError("circle requires: circle <id> (cx,cy) r=<expr>");
          }
          activeSketch.entities.push({
            kind: "circle",
            id,
            center: parsePointTuple(positional[1]),
            radius: parseScalarExpr(radiusRaw),
            ...(kv["layer"] !== undefined ? { layer: kv["layer"] } : {}),
          });
        } else if (head === "arc") {
          const { positional, kv } = parseKvArgs(rest);
          const id = positional[0];
          const radiusRaw = kv["r"] ?? kv["radius"];
          const startRaw = kv["start"];
          const endRaw = kv["end"];
          if (!id || !positional[1] || !radiusRaw || !startRaw || !endRaw) {
            throw new SyntaxError("arc requires: arc <id> (cx,cy) r=<expr> start=<deg> end=<deg>");
          }
          activeSketch.entities.push({
            kind: "arc",
            id,
            center: parsePointTuple(positional[1]),
            radius: parseScalarExpr(radiusRaw),
            startAngleDeg: parseScalarExpr(startRaw),
            endAngleDeg: parseScalarExpr(endRaw),
            ...(kv["layer"] !== undefined ? { layer: kv["layer"] } : {}),
          });
        } else if (head === "point") {
          const { positional, kv } = parseKvArgs(rest);
          if (!positional[0] || !positional[1]) {
            throw new SyntaxError("point requires: point <id> (x,y)");
          }
          activeSketch.entities.push({
            kind: "point",
            id: positional[0],
            p: parsePointTuple(positional[1]),
            ...(kv["layer"] !== undefined ? { layer: kv["layer"] } : {}),
          });
        } else if (head === "polyline") {
          const { positional, kv } = parseKvArgs(rest);
          const id = positional[0];
          if (!id) throw new SyntaxError("polyline requires an id and at least 2 points");
          const closed = parseBool(kv["closed"]) ?? false;
          const vertices = positional.slice(1).map((tok) => {
            const p = parsePointTuple(tok);
            return { x: p.x, y: p.y };
          });
          if (vertices.length < 2) throw new SyntaxError("polyline requires at least 2 vertex tuples");
          activeSketch.entities.push({
            kind: "polyline",
            id,
            vertices,
            closed,
            ...(kv["layer"] !== undefined ? { layer: kv["layer"] } : {}),
          });
        } else if (head === "text") {
          const { positional, kv } = parseKvArgs(rest);
          if (!positional[0] || !positional[1] || !positional[2]) {
            throw new SyntaxError('text requires: text <id> (x,y) "content" height=<mm>');
          }
          activeSketch.entities.push({
            kind: "text",
            id: positional[0],
            position: parsePointTuple(positional[1]),
            content: unquote(positional[2]),
            heightMm: parseScalarExpr(kv["height"] ?? "3.5"),
            ...(kv["layer"] !== undefined ? { layer: kv["layer"] } : {}),
          });
        } else if (head === "constrain") {
          const { positional, kv } = parseKvArgs(rest);
          const kind = positional[0] as SketchConstraintKind | undefined;
          if (!kind || !CONSTRAINT_KINDS.has(kind)) {
            throw new SyntaxError(`Unknown sketch constraint kind "${String(kind)}"`);
          }
          const refsRaw = positional[1];
          const refs =
            refsRaw && refsRaw.startsWith("(") && refsRaw.endsWith(")")
              ? refsRaw
                  .slice(1, -1)
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean)
              : positional.slice(1, kind === "distance" || kind === "angle" || kind === "radius" || kind === "diameter" ? -1 : undefined);
          const valueRaw =
            kv["value"] ??
            ((kind === "distance" || kind === "angle" || kind === "radius" || kind === "diameter") && positional.length >= 3
              ? positional[positional.length - 1]
              : undefined);
          activeSketch.constraintSeq += 1;
          const id = kv["id"] ?? `${activeSketch.id}_c${activeSketch.constraintSeq}`;
          activeSketch.constraints.push({
            id,
            kind,
            refs,
            ...(valueRaw !== undefined ? { value: parseScalarExpr(valueRaw) } : {}),
          });
        } else {
          throw new SyntaxError(`Unknown statement "${head}" inside sketch "${activeSketch.id}"`);
        }
        continue;
      }

      if (head === "unit") {
        const u = rest[0]?.toLowerCase() ?? "";
        if (!isCadLengthUnit(u)) throw new SyntaxError(`Unsupported unit "${u}"`);
        unit = u;
      } else if (head === "standard") {
        const s = rest[0]?.toUpperCase();
        if (s !== "ISO" && s !== "GB" && s !== "ASME") {
          throw new SyntaxError(`Unsupported drafting standard "${String(s)}"`);
        }
        standard = s;
      } else if (head === "title") {
        if (!rest[0]) throw new SyntaxError('title requires a string literal, e.g. title "Bracket"');
        title = unquote(rest.join(" "));
      } else if (head === "param" || head === "var") {
        const rawName = rest[0];
        if (!rawName || !rawName.startsWith("$") || rest[1] !== "=") {
          throw new SyntaxError("param syntax: param $name = <expr> [min=...] [max=...]");
        }
        const name = rawName.slice(1);
        const exprTokens: string[] = [];
        const kv: Record<string, string> = {};
        for (const tok of rest.slice(2)) {
          const eq = tok.indexOf("=");
          if (eq > 0 && (tok.slice(0, eq) === "min" || tok.slice(0, eq) === "max" || tok.slice(0, eq) === "unit")) {
            kv[tok.slice(0, eq)] = unquote(tok.slice(eq + 1));
          } else {
            exprTokens.push(tok);
          }
        }
        const exprStr = exprTokens.join(" ").trim();
        if (!exprStr) throw new SyntaxError(`param "$${name}" is missing an expression`);
        const min = kv["min"] !== undefined ? Number(kv["min"]) : undefined;
        const max = kv["max"] !== undefined ? Number(kv["max"]) : undefined;
        const rawUnit = kv["unit"];
        const varUnit =
          rawUnit !== undefined && (isCadLengthUnit(rawUnit) || rawUnit === "deg" || rawUnit === "rad")
            ? rawUnit
            : undefined;
        variables[name] = {
          value: parseScalarExpr(exprStr),
          ...(varUnit !== undefined ? { unit: varUnit } : {}),
          ...(min !== undefined && Number.isFinite(min) ? { min } : {}),
          ...(max !== undefined && Number.isFinite(max) ? { max } : {}),
        };
      } else if (head === "layer") {
        const { positional, kv } = parseKvArgs(rest);
        const id = positional[0];
        if (!id) throw new SyntaxError("layer requires an id");
        const ltRaw = kv["lineType"] as CadLineType | undefined;
        if (ltRaw !== undefined && !LINE_TYPES.has(ltRaw)) {
          throw new SyntaxError(`Unsupported lineType "${ltRaw}"`);
        }
        const lw = kv["lineWeight"] !== undefined ? Number(kv["lineWeight"]) : undefined;
        const color = kv["color"];
        layers.push({
          id,
          name: kv["name"] ?? id,
          ...(color !== undefined
            ? color.startsWith("$")
              ? { colorToken: color }
              : { colorHex: color }
            : {}),
          ...(ltRaw !== undefined ? { lineType: ltRaw } : {}),
          ...(lw !== undefined && Number.isFinite(lw) ? { lineWeightMm: lw } : {}),
          ...(kv["spot"] !== undefined ? { spotColor: kv["spot"] } : {}),
        });
      } else if (head === "sketch") {
        const endsWithBrace = rest[rest.length - 1] === "{";
        const body = endsWithBrace ? rest.slice(0, -1) : rest;
        const { positional, kv } = parseKvArgs(body);
        const id = positional[0];
        if (!id) throw new SyntaxError("sketch requires an id");
        if (!endsWithBrace) throw new SyntaxError(`sketch "${id}" must open with "{"`);
        activeSketch = {
          id,
          plane: parsePlane(kv["plane"]),
          ...(kv["layer"] !== undefined ? { layer: kv["layer"] } : {}),
          entities: [],
          constraints: [],
          constraintSeq: 0,
        };
      } else if (head === "extrude") {
        const { positional, kv } = parseKvArgs(rest);
        const id = positional[0];
        const sketchId = kv["from"] ?? kv["sketch"];
        const depth = kv["depth"];
        if (!id || !sketchId || depth === undefined) {
          throw new SyntaxError("extrude requires: extrude <id> from=<sketch> depth=<expr>");
        }
        features.push({
          id,
          kind: "extrude",
          sketchId,
          depth: parseScalarExpr(depth),
          dependsOn: splitDeps(kv, []),
          ...(kv["thickness"] !== undefined ? { thickness: parseScalarExpr(kv["thickness"]) } : {}),
          ...(parseBool(kv["suppressed"]) ? { suppressed: true } : {}),
        });
      } else if (head === "revolve") {
        const { positional, kv } = parseKvArgs(rest);
        const id = positional[0];
        const sketchId = kv["from"] ?? kv["sketch"];
        if (!id || !sketchId) throw new SyntaxError("revolve requires: revolve <id> from=<sketch> [angle=360]");
        features.push({
          id,
          kind: "revolve",
          sketchId,
          angleDeg: parseScalarExpr(kv["angle"] ?? "360"),
          dependsOn: splitDeps(kv, []),
        });
      } else if (head === "sweep") {
        const { positional, kv } = parseKvArgs(rest);
        const id = positional[0];
        const sketchId = kv["from"] ?? kv["sketch"];
        const pathSketchId = kv["path"];
        if (!id || !sketchId || !pathSketchId) {
          throw new SyntaxError("sweep requires: sweep <id> from=<sketch> path=<sketch>");
        }
        features.push({ id, kind: "sweep", sketchId, pathSketchId, dependsOn: splitDeps(kv, []) });
      } else if (head === "loft") {
        const { positional, kv } = parseKvArgs(rest);
        const id = positional[0];
        const profileIds = parseList(kv["profiles"]);
        if (!id || profileIds.length < 2) {
          throw new SyntaxError("loft requires: loft <id> profiles=[s1,s2]");
        }
        features.push({ id, kind: "loft", profileIds, dependsOn: splitDeps(kv, []) });
      } else if (head === "boolean") {
        const { positional, kv } = parseKvArgs(rest);
        const id = positional[0];
        const op = (kv["op"] ?? "union") as BooleanOpKind;
        const target = kv["target"];
        const tools = parseList(kv["tools"]);
        if (!id || !target || tools.length === 0) {
          throw new SyntaxError("boolean requires: boolean <id> op=union|subtract|intersect target=<id> tools=[...]");
        }
        if (op !== "union" && op !== "subtract" && op !== "intersect") {
          throw new SyntaxError(`Unsupported boolean op "${op}"`);
        }
        features.push({
          id,
          kind: "boolean",
          booleanOp: op,
          targetFeatureId: target,
          toolFeatureIds: tools,
          dependsOn: splitDeps(kv, [target, ...tools]),
        });
      } else if (head === "fillet" || head === "chamfer" || head === "shell" || head === "draft") {
        const { positional, kv } = parseKvArgs(rest);
        const id = positional[0];
        const target = kv["target"];
        if (!id || !target) throw new SyntaxError(`${head} requires: ${head} <id> target=<id> ...`);
        const suppressed = parseBool(kv["suppressed"]);
        features.push({
          id,
          kind: head,
          targetFeatureId: target,
          dependsOn: splitDeps(kv, [target]),
          ...(kv["radius"] !== undefined ? { radius: parseScalarExpr(kv["radius"]) } : {}),
          ...(kv["distance"] !== undefined ? { distance: parseScalarExpr(kv["distance"]) } : {}),
          ...(kv["thickness"] !== undefined ? { thickness: parseScalarExpr(kv["thickness"]) } : {}),
          ...(kv["angle"] !== undefined ? { angleDeg: parseScalarExpr(kv["angle"]) } : {}),
          ...(kv["edges"] !== undefined ? { edgeSelector: kv["edges"] } : {}),
          ...(kv["faces"] !== undefined ? { faceSelector: kv["faces"] } : {}),
          ...(suppressed ? { suppressed: true } : {}),
        });
      } else if (head === "pattern_linear") {
        const { positional, kv } = parseKvArgs(rest);
        const id = positional[0];
        const target = kv["target"];
        if (!id || !target) throw new SyntaxError("pattern_linear requires id and target");
        features.push({
          id,
          kind: "pattern_linear",
          targetFeatureId: target,
          dependsOn: splitDeps(kv, [target]),
          count: parseScalarExpr(kv["count"] ?? "2"),
          spacing: parseScalarExpr(kv["spacing"] ?? "10"),
        });
      } else if (head === "pattern_circular") {
        const { positional, kv } = parseKvArgs(rest);
        const id = positional[0];
        const target = kv["target"];
        if (!id || !target) throw new SyntaxError("pattern_circular requires id and target");
        features.push({
          id,
          kind: "pattern_circular",
          targetFeatureId: target,
          dependsOn: splitDeps(kv, [target]),
          count: parseScalarExpr(kv["count"] ?? "4"),
          angleDeg: parseScalarExpr(kv["angle"] ?? "360"),
        });
      } else if (head === "mirror") {
        const { positional, kv } = parseKvArgs(rest);
        const id = positional[0];
        const target = kv["target"];
        if (!id || !target) throw new SyntaxError("mirror requires id and target");
        features.push({
          id,
          kind: "mirror",
          targetFeatureId: target,
          plane: parsePlane(kv["plane"]),
          dependsOn: splitDeps(kv, [target]),
        });
      } else if (
        head === "import_step" ||
        head === "importstep" ||
        head === "export_step" ||
        head === "exportstep" ||
        head === "import_iges" ||
        head === "importiges" ||
        head === "export_iges" ||
        head === "exportiges"
      ) {
        const normalizedKind =
          head === "importstep"
            ? "import_step"
            : head === "exportstep"
              ? "export_step"
              : head === "importiges"
                ? "import_iges"
                : head === "exportiges"
                  ? "export_iges"
                  : head;
        const { positional, kv } = parseKvArgs(rest);
        const id = positional[0];
        if (!id || !kv["file"]) throw new SyntaxError(`${head} requires id and file="..."`);
        const schema = normalizeSchema(kv["schema"]);
        const target = kv["target"];
        features.push({
          id,
          kind: normalizedKind,
          filePath: kv["file"],
          ...(target !== undefined ? { targetFeatureId: target } : {}),
          ...(schema !== undefined ? { schema } : {}),
          dependsOn: splitDeps(kv, [target]),
        });
      } else if (head === "sheet") {
        const { positional, kv } = parseKvArgs(rest);
        const id = positional[0];
        if (!id) throw new SyntaxError("sheet requires an id");
        const sizeRaw = (kv["size"] ?? "A3").toUpperCase();
        if (!PAPER_KEYS.has(sizeRaw)) throw new SyntaxError(`Unsupported sheet size "${sizeRaw}"`);
        const size = sizeRaw as IsoPaperSize;
        const orientation: SheetOrientation =
          kv["orientation"] === "portrait" ? "portrait" : "landscape";
        const scaleRatio = kv["scale"] !== undefined ? parseScaleRatio(kv["scale"]) : 1;
        const viewTokens = parseList(kv["views"]);
        const views: DrawingView[] = (viewTokens.length > 0 ? viewTokens : ["front"]).map((v, i) => {
          const kind = (VIEW_KINDS.has(v as DrawingViewKind) ? v : "front") as DrawingViewKind;
          const x = 30 + (i % 2) * 160;
          const y = 30 + Math.floor(i / 2) * 110;
          return {
            id: `${id}_${kind}_${i}`,
            kind,
            scale: scaleRatio,
            originMm: { x, y },
            bboxMm: { minX: x, minY: y, maxX: x + 100, maxY: y + 80 },
            showHiddenLines: true,
            showCenterLines: true,
          };
        });
        sheets.push({
          id,
          name: kv["name"] ?? id,
          size,
          orientation,
          scale: scaleRatio,
          views,
        });
      } else if (head === "corridor") {
        const { positional, kv } = parseKvArgs(rest);
        const id = positional[0];
        const width = kv["width"];
        if (!id || width === undefined) throw new SyntaxError("corridor requires: corridor <id> width=<expr>");
        const accessible = parseBool(kv["accessible"]);
        corridors.push({
          id,
          clearWidthMm: parseScalarExpr(width),
          ...(accessible !== undefined ? { accessible } : {}),
        });
      } else if (head === "turning_circle") {
        const { positional, kv } = parseKvArgs(rest);
        const id = positional[0];
        const diam = kv["diameter"];
        if (!id || !positional[1] || diam === undefined) {
          throw new SyntaxError("turning_circle requires: turning_circle <id> (x,y) diameter=<expr>");
        }
        turningCircles.push({
          id,
          center: parsePointTuple(positional[1]),
          diameterMm: parseScalarExpr(diam),
        });
      } else {
        throw new SyntaxError(`Unknown CAD DSL directive "${head}"`);
      }
    } catch (err) {
      errors.push({ line: lineNo, message: err instanceof Error ? err.message : String(err) });
    }
  }

  if (activeSketch) {
    errors.push({
      line: lines.length,
      message: `Unclosed sketch block "${activeSketch.id}" (missing "}")`,
    });
  }

  const document: CadDocumentAst = {
    schemaVersion: 1,
    id: docId,
    ...(title !== undefined ? { title } : {}),
    unit,
    ...(standard !== undefined ? { standard } : {}),
    variables,
    layers,
    sketches,
    features,
    sheets,
    ...(corridors.length > 0 ? { corridors } : {}),
    ...(turningCircles.length > 0 ? { turningCircles } : {}),
  };

  return {
    ok: errors.length === 0,
    document,
    errors,
  };
}

export function formatCadDsl(doc: CadDocumentAst): string {
  const lines: string[] = [];
  lines.push(`unit ${doc.unit}`);
  if (doc.standard) lines.push(`standard ${doc.standard}`);
  if (doc.title) lines.push(`title "${doc.title.replace(/"/g, '\\"')}"`);

  for (const [name, def] of Object.entries(doc.variables)) {
    const parts = [`param $${name} = ${String(def.value)}`];
    if (def.min !== undefined) parts.push(`min=${def.min}`);
    if (def.max !== undefined) parts.push(`max=${def.max}`);
    lines.push(parts.join(" "));
  }

  for (const layer of doc.layers) {
    const parts = [`layer ${layer.id}`];
    if (layer.colorToken) parts.push(`color="${layer.colorToken}"`);
    else if (layer.colorHex) parts.push(`color="${layer.colorHex}"`);
    if (layer.lineType) parts.push(`lineType=${layer.lineType}`);
    if (layer.lineWeightMm !== undefined) parts.push(`lineWeight=${layer.lineWeightMm}`);
    if (layer.spotColor) parts.push(`spot="${layer.spotColor}"`);
    lines.push(parts.join(" "));
  }

  for (const sk of doc.sketches) {
    const plane = typeof sk.plane === "string" ? sk.plane : "XY";
    lines.push(`sketch ${sk.id} plane=${plane} {`);
    for (const ent of sk.entities) {
      switch (ent.kind) {
        case "rect":
          lines.push(
            `  rect ${ent.id} (${ent.origin.x}, ${ent.origin.y}) (${ent.width}, ${ent.height})${ent.cornerRadius !== undefined ? ` r=${ent.cornerRadius}` : ""}`,
          );
          break;
        case "line":
          lines.push(`  line ${ent.id} (${ent.start.x}, ${ent.start.y}) (${ent.end.x}, ${ent.end.y})`);
          break;
        case "circle":
          lines.push(`  circle ${ent.id} (${ent.center.x}, ${ent.center.y}) r=${ent.radius}`);
          break;
        case "arc":
          lines.push(
            `  arc ${ent.id} (${ent.center.x}, ${ent.center.y}) r=${ent.radius} start=${ent.startAngleDeg} end=${ent.endAngleDeg}`,
          );
          break;
        case "point":
          lines.push(`  point ${ent.id} (${ent.p.x}, ${ent.p.y})`);
          break;
        case "polyline":
          lines.push(
            `  polyline ${ent.id} ${ent.vertices.map((v) => `(${v.x}, ${v.y})`).join(" ")} closed=${ent.closed}`,
          );
          break;
        case "text":
          lines.push(
            `  text ${ent.id} (${ent.position.x}, ${ent.position.y}) "${ent.content.replace(/"/g, '\\"')}" height=${ent.heightMm}`,
          );
          break;
        default:
          break;
      }
    }
    for (const c of sk.constraints) {
      lines.push(
        `  constrain ${c.kind} (${c.refs.join(", ")})${c.value !== undefined ? ` ${c.value}` : ""} id=${c.id}`,
      );
    }
    lines.push("}");
  }

  for (const f of doc.features) {
    const base: string[] = [f.kind, f.id];
    if (f.sketchId) base.push(`from=${f.sketchId}`);
    if (f.pathSketchId) base.push(`path=${f.pathSketchId}`);
    if (f.profileIds?.length) base.push(`profiles=[${f.profileIds.join(",")}]`);
    if (f.booleanOp) base.push(`op=${f.booleanOp}`);
    if (f.targetFeatureId) base.push(`target=${f.targetFeatureId}`);
    if (f.toolFeatureIds?.length) base.push(`tools=[${f.toolFeatureIds.join(",")}]`);
    if (f.depth !== undefined) base.push(`depth=${f.depth}`);
    if (f.angleDeg !== undefined) base.push(`angle=${f.angleDeg}`);
    if (f.radius !== undefined) base.push(`radius=${f.radius}`);
    if (f.distance !== undefined) base.push(`distance=${f.distance}`);
    if (f.thickness !== undefined) base.push(`thickness=${f.thickness}`);
    if (f.filePath) base.push(`file="${f.filePath}"`);
    if (f.schema) base.push(`schema=${f.schema}`);
    if (f.edgeSelector) base.push(`edges="${f.edgeSelector}"`);
    if (f.faceSelector) base.push(`faces="${f.faceSelector}"`);
    if (f.suppressed) base.push("suppressed=true");
    lines.push(base.join(" "));
  }

  for (const s of doc.sheets) {
    const size = typeof s.size === "string" ? s.size : "A3";
    const views = s.views.map((v) => v.kind).join(",");
    lines.push(
      `sheet ${s.id} size=${size} orientation=${s.orientation ?? "landscape"} scale=${s.scale ?? 1} views=[${views}]`,
    );
  }

  return lines.join("\n") + "\n";
}
