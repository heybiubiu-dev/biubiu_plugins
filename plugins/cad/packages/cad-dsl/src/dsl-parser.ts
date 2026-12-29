import type {
  BooleanOpKind,
  CadCorridor,
  CadDocumentAst,
  CadDimension,
  CadDraftingStandard,
  CadDrawingSheet,
  CadGdtFrame,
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
  SketchConstraint,
  SketchConstraintKind,
  SketchEntity2D,
  SketchPlanePreset,
  SolidFeatureNode,
} from "./ast.js";
import { DRAWING_VIEW_KINDS, PAPER_SIZES_MM } from "./ast.js";
import {
  assertConstraintValues, assertDocumentIdentifiers, assertDocumentValues, characteristics,
  constraintKinds, dimensionKinds, isValidVariableName, sameJsonValue,
} from "./dsl-validation.js";
import { parseExpression } from "./expression.js";
import { isCadLengthUnit, isCadVariableUnit, parseScaleRatio, type CadLengthUnit } from "./units.js";

export interface DslParseError {
  readonly line: number;
  readonly message: string;
}

export interface DslParseResult {
  readonly ok: boolean;
  readonly document: CadDocumentAst;
  readonly errors: DslParseError[];
}

const CONSTRAINT_KINDS = new Set(constraintKinds);

const LINE_TYPES = new Set<CadLineType>([
  "continuous",
  "dashed",
  "hidden",
  "center",
  "phantom",
]);

const VIEW_KINDS = new Set<string>(DRAWING_VIEW_KINDS);

const PAPER_KEYS = new Set<string>(Object.keys(PAPER_SIZES_MM));

function stripComments(line: string): string {
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuote && ch === "\\") { i++; continue; }
    if (ch === '"') {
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

// Split only outside quotes and balanced groups. Lists and lines share the
// scanner so labels can contain commas, brackets and escaped quotes.
function splitGrouped(text: string, list = false): string[] {
  const tokens: string[] = [];
  const stack: string[] = [];
  let start = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted && ch === "\\") { i++; continue; }
    if (ch === '"') quoted = !quoted;
    else if (!quoted) {
      if (ch === "(" || ch === "[") stack.push(ch === "(" ? ")" : "]");
      else if (ch === ")" || ch === "]") {
        if (stack.pop() !== ch) throw new SyntaxError("Unmatched " + ch);
      } else if (!stack.length && (list ? ch === "," : /\s/.test(ch))) {
        if (list || i > start) tokens.push(text.slice(start, i).trim());
        start = i + 1;
      }
    }
  }
  if (quoted || stack.length) throw new SyntaxError("Unclosed quote or group");
  if (list || start < text.length) tokens.push(text.slice(start).trim());
  return tokens;
}

function tokenizeLine(line: string): string[] {
  return splitGrouped(line);
}

function unquote(token: string): string {
  if (!token.startsWith('"')) return token;
  return JSON.parse(token) as string;
}

const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function parseFiniteNumberAttr(raw: string, label: string): number {
  const text = raw.trim();
  const n = Number(text);
  if (!DECIMAL.test(text) || !Number.isFinite(n)) throw new SyntaxError("Invalid " + label + ": " + raw);
  return n;
}

function parseSheetScale(raw: string): CadScalarExpr {
  if (raw.includes("$") || (raw.startsWith("(") && raw.endsWith(")"))) {
    parseExpression(raw);
    return raw;
  }
  const ratio = parseScaleRatio(raw.includes(":") ? raw : parseFiniteNumberAttr(raw, "scale"));
  if (!Number.isFinite(ratio) || ratio <= 0) throw new SyntaxError("Invalid sheet scale");
  return raw.includes(":") ? raw : ratio;
}

function parseScalarExpr(raw: string): CadScalarExpr {
  const s = unquote(raw).trim();
  if (!s || /^[+-]?(NaN|Infinity)$/i.test(s)) throw new SyntaxError("Invalid scalar: " + raw);
  if (DECIMAL.test(s)) return parseFiniteNumberAttr(s, "scalar");
  parseExpression(s);
  return s;
}

function tupleParts(raw: string): string[] {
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
  return parts;
}

function vector3(raw: string): [CadScalarExpr, CadScalarExpr, CadScalarExpr] {
  const parts = tupleParts(raw.replace(/^\[/, "(").replace(/\]$/, ")"));
  if (parts.length !== 3 || parts.some(p => !p)) throw new SyntaxError("Expected 3 coordinates");
  return [parseScalarExpr(parts[0]!), parseScalarExpr(parts[1]!), parseScalarExpr(parts[2]!)];
}

function parsePointTuple(raw: string): Point2DExpr {
  const parts = tupleParts(raw);
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new SyntaxError(`Expected 2 coordinates in point tuple "${raw}"`);
  }
  return { x: parseScalarExpr(parts[0]), y: parseScalarExpr(parts[1]) };
}

function tupleList(raw: string): string[] {
  if (!raw.startsWith("[") || !raw.endsWith("]")) throw new SyntaxError("Expected a list of points");
  return tupleParts("(" + raw.slice(1,-1) + ")");
}

function parseKvArgs(tokens: readonly string[], allowedKeys: readonly string[], arity?: number): { positional: string[]; kv: Record<string, string> } {
  const positional: string[] = [];
  const kv: Record<string, string> = Object.create(null);
  for (const tok of tokens) {
    const eqIdx = tok.indexOf("=");
    if (eqIdx === 0 || eqIdx === tok.length - 1) throw new SyntaxError("Expected key=value without spaces");
    const key = tok.slice(0, eqIdx);
    if (eqIdx > 0 && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) {
      if (!allowedKeys.includes(key)) throw new SyntaxError(`Unknown attribute "${key}"`);
      if (Object.hasOwn(kv,key)) throw new SyntaxError("Duplicate attribute: " + key);
      kv[key] = unquote(tok.slice(eqIdx + 1));
    } else {
      positional.push(tok);
    }
  }
  if (arity !== undefined && positional.length !== arity) {
    throw new SyntaxError("Expected " + arity + " positional arguments, got " + positional.length);
  }
  return { positional, kv };
}

function exclusiveAttr(kv: Readonly<Record<string, string | undefined>>, primary: string, alias: string, label: string) {
  if (kv[primary] !== undefined && kv[alias] !== undefined) {
    throw new SyntaxError("Duplicate attribute: " + label + " " + primary + "/" + alias);
  }
  return kv[primary] ?? kv[alias];
}

function parseList(raw: string | undefined): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  const body = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  if (!body.trim()) return [];
  const items = splitGrouped(body, true).map(unquote);
  if (items.some(item => !item.trim())) throw new SyntaxError("Empty list item");
  return items;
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
  if (raw === undefined || raw === "XY") return "XY";
  if (raw === "XZ" || raw === "YZ") return raw;
  throw new SyntaxError(`Unsupported sketch plane "${raw}" (expected XY, XZ, or YZ)`);
}

function parseBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new SyntaxError(`Expected boolean true/false, got "${raw}"`);
}

const ENTITY_KEYS = ["layer", "construction"];
const FEATURE_KEYS = ["suppressed", "op", "depends", "label", "precision", "bendRadius"];
const VIEW_FLAGS = ["showHiddenLines", "showCenterlines", "showCenterLines"];

function flags(kv: Record<string, string>, ...keys: string[]) {
  return Object.fromEntries(keys.filter(key => kv[key] !== undefined).map(key => [key, parseBool(kv[key])]));
}

function parseStandard(raw: string): CadDraftingStandard {
  const s = raw === "GB/T" ? "GB" : raw;
  if (s !== "ISO" && s !== "GB" && s !== "ASME") throw new SyntaxError("Unsupported drafting standard " + raw);
  return s;
}

function featureOptions(kv: Record<string, string>) {
  const precision = kv.precision;
  if (precision !== undefined && precision !== "csg_fast" && precision !== "brep_exact") {
    throw new SyntaxError("Unsupported precision " + precision);
  }
  const suppressed = parseBool(kv.suppressed);
  const op = kv.op;
  if (op !== undefined && op !== "union" && op !== "subtract" && op !== "intersect") {
    throw new SyntaxError(`Unsupported boolean op "${op}"`);
  }
  return {
    ...(kv.label !== undefined && { label: kv.label }),
    ...(precision !== undefined && { precision: precision as NonNullable<SolidFeatureNode["precision"]> }),
    ...(kv.bendRadius !== undefined && { bendRadius: parseScalarExpr(kv.bendRadius) }),
    ...(suppressed !== undefined && { suppressed }),
    ...(op !== undefined && { booleanOp: op as BooleanOpKind }),
  };
}

function normalizeSchema(raw: string | undefined): "AP203" | "AP214" | "AP242" | undefined {
  if (raw === undefined || raw === "AP203" || raw === "AP214" || raw === "AP242") return raw;
  throw new SyntaxError("Unsupported STEP schema " + raw);
}

export function parseCadDsl(source: string, docId?: string): DslParseResult {
  let sourceId: string | undefined;
  const errors: DslParseError[] = [];
  let unit: CadLengthUnit = "mm";
  let standard: CadDraftingStandard | undefined;
  let title: string | undefined;
  const variables: Record<string, CadVariableDef> = {};
  const layers: CadLayer[] = [];
  const sketches: CadSketch[] = [];
  const features: SolidFeatureNode[] = [];
  const sheets: CadDrawingSheet[] = [];
  const dimensions: CadDimension[] = [];
  const gdtFrames: CadGdtFrame[] = [];
  const corridors: CadCorridor[] = [];
  const turningCircles: CadTurningCircle[] = [];

  let activeSketch: {
    id: string;
    plane: SketchPlanePreset;
    offsetMm?: CadScalarExpr;
    expectedClosed?: boolean;
    layer?: string;
    entities: SketchEntity2D[];
    constraints: SketchConstraint[];
    constraintSeq: number;
  } | null = null;

  // One-line sketch blocks use the same statement parser as multiline ones.
  const lines = source.split(/\r?\n/).flatMap((line, i) => {
    const block = /^(\s*sketch\s+[^{]+\{)(.+)\}\s*$/i.exec(stripComments(line));
    if (!block) return [{text:line, lineNo:i+1}];
    // A semicolon between sketch statements is not part of the preceding
    // point tuple. Keep literal semicolons inside quoted annotations.
    const body = block[2]!;
    const statements = [block[1]!];
    let start = 0, quoted = false;
    for (let j = 0; j < body.length; ++j) {
      if (quoted && body[j] === "\\") { j++; continue; }
      if (body[j] === '"') quoted = !quoted;
      if (!quoted && body[j] === ";") {
        statements.push(body.slice(start,j));
        start = j+1;
      }
    }
    statements.push(body.slice(start),"}");
    return statements.map(text => ({text,lineNo:i+1}));
  });
  for (let idx = 0; idx < lines.length; idx++) {
    const { lineNo, text } = lines[idx]!;
    const cleaned = stripComments(text).trim();
    if (!cleaned) continue;

    if (cleaned === "}") {
      if (!activeSketch) {
        errors.push({ line: lineNo, message: 'Unexpected closing brace "}"' });
        continue;
      }
      sketches.push({
        id: activeSketch.id,
        plane: activeSketch.plane,
        ...(activeSketch.expectedClosed !== undefined && { expectedClosed: activeSketch.expectedClosed }),
        ...(activeSketch.offsetMm !== undefined && { offsetMm: activeSketch.offsetMm }),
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
          const { positional, kv } = parseKvArgs(rest, [...ENTITY_KEYS, "r"], 3);
          const id = positional[0];
          const p0 = positional[1];
          const p1 = positional[2];
          if (!id || !p0 || !p1) throw new SyntaxError("rect requires: rect <id> (x,y) (w,h)");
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
            ...flags(kv, "construction"),
            ...(kv["layer"] !== undefined ? { layer: kv["layer"] } : {}),
          });
        } else if (head === "line") {
          const { positional, kv } = parseKvArgs(rest, ENTITY_KEYS, 3);
          const id = positional[0];
          if (!id || !positional[1] || !positional[2]) {
            throw new SyntaxError("line requires: line <id> (x1,y1) (x2,y2)");
          }
          activeSketch.entities.push({
            kind: "line",
            id,
            start: parsePointTuple(positional[1]),
            end: parsePointTuple(positional[2]),
            ...flags(kv, "construction"),
            ...(kv["layer"] !== undefined ? { layer: kv["layer"] } : {}),
          });
        } else if (head === "circle") {
          const { positional, kv } = parseKvArgs(rest, [...ENTITY_KEYS, "r", "radius"], 2);
          const id = positional[0];
          const radiusRaw = exclusiveAttr(kv, "r", "radius", head);
          if (!id || !positional[1] || radiusRaw === undefined) {
            throw new SyntaxError("circle requires: circle <id> (cx,cy) r=<expr>");
          }
          activeSketch.entities.push({
            kind: "circle",
            id,
            center: parsePointTuple(positional[1]),
            radius: parseScalarExpr(radiusRaw),
            ...flags(kv, "construction"),
            ...(kv["layer"] !== undefined ? { layer: kv["layer"] } : {}),
          });
        } else if (head === "arc") {
          const { positional, kv } = parseKvArgs(rest, [...ENTITY_KEYS, "r", "radius", "start", "end"], 2);
          const id = positional[0];
          const radiusRaw = exclusiveAttr(kv, "r", "radius", head);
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
            ...flags(kv, "construction"),
            ...(kv["layer"] !== undefined ? { layer: kv["layer"] } : {}),
          });
        } else if (head === "point") {
          const { positional, kv } = parseKvArgs(rest, ENTITY_KEYS, 2);
          if (!positional[0] || !positional[1]) {
            throw new SyntaxError("point requires: point <id> (x,y)");
          }
          activeSketch.entities.push({
            kind: "point",
            id: positional[0],
            p: parsePointTuple(positional[1]),
            ...flags(kv, "construction"),
            ...(kv["layer"] !== undefined ? { layer: kv["layer"] } : {}),
          });
        } else if (head === "ellipse") {
          const { positional, kv } = parseKvArgs(rest, [...ENTITY_KEYS, "rx", "ry", "rotationDeg"], 2);
          if (!kv.rx || !kv.ry) throw new SyntaxError("ellipse requires rx and ry");
          activeSketch.entities.push({
            kind: "ellipse", id: positional[0]!, center: parsePointTuple(positional[1]!),
            rx: parseScalarExpr(kv.rx), ry: parseScalarExpr(kv.ry),
            ...(kv.rotationDeg !== undefined && { rotationDeg: parseScalarExpr(kv.rotationDeg) }),
            ...flags(kv, "construction"),
            ...(kv.layer !== undefined && { layer: kv.layer }),
          });
        } else if (head === "spline") {
          const { positional, kv } = parseKvArgs(rest, [...ENTITY_KEYS, "degree", "closed"]);
          if (positional.length < 3) throw new SyntaxError("spline requires at least 2 control points");
          activeSketch.entities.push({
            kind: "spline", id: positional[0]!, controlPoints: positional.slice(1).map(parsePointTuple),
            ...(kv.degree !== undefined && { degree: parseScalarExpr(kv.degree) }),
            ...flags(kv, "closed", "construction"),
            ...(kv.layer !== undefined && { layer: kv.layer }),
          });
        } else if (head === "polyline") {
          const { positional, kv } = parseKvArgs(rest, [...ENTITY_KEYS, "closed"]);
          const id = positional[0];
          if (!id) throw new SyntaxError("polyline requires an id and at least 2 points");
          const closed = parseBool(kv["closed"]) ?? false;
          const vertices = positional.slice(1).map((tok) => {
            const parts = tupleParts(tok);
            if (parts.length === 2) return parsePointTuple(tok);
            if (parts.length !== 3 || parts.some(part => !part)) throw new SyntaxError("Expected (x,y[,bulge])");
            return { x: parseScalarExpr(parts[0]!), y: parseScalarExpr(parts[1]!), bulge: parseScalarExpr(parts[2]!) };
          });
          if (vertices.length < 2) throw new SyntaxError("polyline requires at least 2 vertex tuples");
          activeSketch.entities.push({
            kind: "polyline",
            id,
            vertices,
            closed,
            ...flags(kv, "construction"),
            ...(kv["layer"] !== undefined ? { layer: kv["layer"] } : {}),
          });
        } else if (head === "text") {
          const { positional, kv } = parseKvArgs(rest, [...ENTITY_KEYS, "height", "rotationDeg"], 3);
          if (!positional[0] || !positional[1] || !positional[2]) {
            throw new SyntaxError('text requires: text <id> (x,y) "content" height=<mm>');
          }
          activeSketch.entities.push({
            kind: "text",
            id: positional[0],
            position: parsePointTuple(positional[1]),
            content: unquote(positional[2]),
            heightMm: parseScalarExpr(kv["height"] ?? "3.5"),
            ...(kv.rotationDeg !== undefined && { rotationDeg: parseScalarExpr(kv.rotationDeg) }),
            ...flags(kv, "construction"),
            ...(kv["layer"] !== undefined ? { layer: kv["layer"] } : {}),
          });
        } else if (head === "constrain") {
          const { positional, kv } = parseKvArgs(rest, ["id", "value", "valueDeg", "axisRef"]);
          const kind = positional[0] as SketchConstraintKind | undefined;
          if (!kind || !CONSTRAINT_KINDS.has(kind)) {
            throw new SyntaxError(`Unknown sketch constraint kind "${String(kind)}"`);
          }
          const args = positional.slice(1);
          const dimensional = ["distance", "angle", "radius", "diameter"].includes(kind);
          const named = exclusiveAttr(kv, "value", "valueDeg", "constrain angle");
          if (kv.valueDeg !== undefined && kind !== "angle") throw new SyntaxError("valueDeg requires an angle");
          if (named !== undefined && !dimensional) throw new SyntaxError("Unexpected constraint value");
          if (named !== undefined && args.length > 1 && (args[0]?.startsWith("(") ||
              (kind === "distance" && DECIMAL.test(args.at(-1)!)))) {
            throw new SyntaxError("Unexpected positional constraint value");
          }
          const valueRaw = kv.value ?? (dimensional && named === undefined ? args.pop() : undefined);
          if (dimensional && valueRaw === undefined && kv.valueDeg === undefined) {
            throw new SyntaxError("Missing constraint value");
          }
          const grouped = args[0]?.startsWith("(");
          const refs = grouped ? tupleParts(args[0]!) : args;
          const count = ["horizontal", "vertical", "radius", "diameter", "fixed"].includes(kind) ? 1
            : kind === "symmetric" && kv.axisRef === undefined ? 3 : 2;
          if ((grouped && args.length !== 1) || refs.some(ref => !ref || /[()=]/.test(ref)) ||
              (refs.length !== count && !(kind === "distance" && refs.length === 1))) {
            throw new SyntaxError("Invalid references for " + kind);
          }
          activeSketch.constraintSeq += 1;
          const id = kv["id"] ?? `${activeSketch.id}_c${activeSketch.constraintSeq}`;
          activeSketch.constraints.push({
            id,
            kind,
            refs,
            ...(valueRaw !== undefined ? { value: parseScalarExpr(valueRaw) } : {}),
            ...(kv.valueDeg !== undefined && { valueDeg: parseScalarExpr(kv.valueDeg) }),
            ...(kv.axisRef !== undefined && { axisRef: kv.axisRef }),
          });
        } else {
          throw new SyntaxError(`Unknown statement "${head}" inside sketch "${activeSketch.id}"`);
        }
        continue;
      }

      if (head === "document") {
        if (rest.length !== 1 || sourceId !== undefined) throw new SyntaxError("Expected one document id");
        sourceId = unquote(rest[0]!);
      } else if (head === "unit") {
        if (rest.length !== 1) throw new SyntaxError("Expected one unit");
        const u = rest[0] ?? "";
        if (!isCadLengthUnit(u)) throw new SyntaxError(`Unsupported unit "${u}"`);
        unit = u;
      } else if (head === "standard") {
        if (rest.length !== 1) throw new SyntaxError("Expected one standard");
        standard = parseStandard(rest[0]!);
      } else if (head === "title") {
        if (!rest[0]) throw new SyntaxError('title requires a string literal, e.g. title "Bracket"');
        title = unquote(rest.join(" "));
      } else if (head === "param" || head === "var") {
        const rawName = rest[0];
        if (!rawName || !rawName.startsWith("$") || rest[1] !== "=") {
          throw new SyntaxError("param syntax: param $name = <expr> [min=...] [max=...]");
        }
        const name = rawName.slice(1);
        if (!isValidVariableName(name)) throw new SyntaxError("Invalid variable name: " + name);
        const { positional:exprTokens, kv } = parseKvArgs(rest.slice(2), ["min","max","unit"]);
        const exprStr = exprTokens.join(" ").trim();
        if (!exprStr) throw new SyntaxError(`param "$${name}" is missing an expression`);
        const min = kv["min"] !== undefined ? parseFiniteNumberAttr(kv["min"], "min") : undefined;
        const max = kv["max"] !== undefined ? parseFiniteNumberAttr(kv["max"], "max") : undefined;
        const varUnit = kv["unit"];
        if (varUnit !== undefined && !isCadVariableUnit(varUnit)) {
          throw new SyntaxError("Unsupported variable unit: " + varUnit);
        }
        const definition: CadVariableDef = {
          value: exprStr === "true" || exprStr === "false" ? exprStr === "true" : parseScalarExpr(exprStr),
          ...(varUnit !== undefined ? { unit: varUnit } : {}),
          ...(min !== undefined ? { min } : {}),
          ...(max !== undefined ? { max } : {}),
        };
        Object.defineProperty(variables, name, { value: definition, enumerable: true, configurable: true, writable: true });
      } else if (head === "layer") {
        const { positional, kv } = parseKvArgs(rest, ["name", "lineType", "lineWeight", "color", "spot", "visible", "locked", "printable"], 1);
        const id = positional[0];
        if (!id) throw new SyntaxError("layer requires an id");
        const ltRaw = kv["lineType"] as CadLineType | undefined;
        if (ltRaw !== undefined && !LINE_TYPES.has(ltRaw)) {
          throw new SyntaxError(`Unsupported lineType "${ltRaw}"`);
        }
        const lw = kv["lineWeight"] !== undefined ? parseFiniteNumberAttr(kv["lineWeight"], "lineWeight") : undefined;
        const color = kv["color"];
        layers.push({
          id,
          name: kv["name"] ?? id,
          ...flags(kv, "visible", "locked", "printable"),
          ...(color !== undefined
            ? color.startsWith("$")
              ? { colorToken: color }
              : { colorHex: color }
            : {}),
          ...(ltRaw !== undefined ? { lineType: ltRaw } : {}),
          ...(lw !== undefined ? { lineWeightMm: lw } : {}),
          ...(kv["spot"] !== undefined ? { spotColor: kv["spot"] } : {}),
        });
      } else if (head === "sketch") {
        const endsWithBrace = rest[rest.length - 1] === "{";
        const body = endsWithBrace ? rest.slice(0, -1) : rest;
        const { positional, kv } = parseKvArgs(body, ["plane", "offset", "z", "layer", "expectedClosed"], 1);
        const id = positional[0];
        if (!id) throw new SyntaxError("sketch requires an id");
        if (!endsWithBrace) throw new SyntaxError(`sketch "${id}" must open with "{"`);
        const offset = exclusiveAttr(kv, "offset", "z", head);
        activeSketch = {
          id,
          ...(offset !== undefined && { offsetMm: parseScalarExpr(offset) }),
          plane: parsePlane(kv["plane"]),
          ...flags(kv, "expectedClosed"),
          ...(kv["layer"] !== undefined ? { layer: kv["layer"] } : {}),
          entities: [],
          constraints: [],
          constraintSeq: 0,
        };
      } else if (head === "box" || head === "cylinder" || head === "sphere" || head === "cone") {
        const fields = {
          box: ["width", "depth", "height"], cylinder: ["radius", "height"],
          sphere: ["radius"], cone: ["rBottom", "rTop", "height"],
        }[head];
        const optional = head === "box" ? ["center"] : ["center", "segments"];
        const { positional, kv } = parseKvArgs(rest, [...FEATURE_KEYS, ...fields, ...optional], 1);
        const dimensions = Object.fromEntries(fields.map(key => {
          if (kv[key] === undefined) throw new SyntaxError(head + " requires " + key);
          return [key, parseScalarExpr(kv[key])];
        }));
        features.push({
          id: positional[0]!, kind: head, ...featureOptions(kv), ...dimensions, dependsOn: splitDeps(kv, []),
          ...(kv.center !== undefined && { center: vector3(kv.center) }),
          ...(kv.segments !== undefined && { segments: parseScalarExpr(kv.segments) }),
        });
      } else if (head === "section_cut") {
        const { positional, kv } = parseKvArgs(rest, [...FEATURE_KEYS, "target", "plane", "distance"], 1);
        if (!kv.target || !kv.plane || !kv.distance) throw new SyntaxError("section_cut requires target, plane and distance");
        features.push({
          id: positional[0]!, kind: head, ...featureOptions(kv), targetFeatureId: kv.target,
          plane: parsePlane(kv.plane), distance: parseScalarExpr(kv.distance),
          dependsOn: kv.depends === undefined ? [kv.target] : parseList(kv.depends),
        });
      } else if (head === "extrude") {
        const { positional, kv } = parseKvArgs(rest, [...FEATURE_KEYS, "from", "sketch", "height", "depth", "thickness"], 1);
        const id = positional[0];
        const sketchId = exclusiveAttr(kv, "from", "sketch", head);
        const depth = exclusiveAttr(kv, "depth", "height", head);
        if (!id || !sketchId || depth === undefined) {
          throw new SyntaxError("extrude requires: extrude <id> from=<sketch> depth=<expr>");
        }
        features.push({
          id,
          ...featureOptions(kv),
          kind: "extrude",
          sketchId,
          depth: parseScalarExpr(depth),
          dependsOn: splitDeps(kv, []),
          ...(kv["thickness"] !== undefined ? { thickness: parseScalarExpr(kv["thickness"]) } : {}),
        });
      } else if (head === "revolve") {
        const { positional, kv } = parseKvArgs(rest, [...FEATURE_KEYS, "from", "sketch", "axis", "angle", "segments"], 1);
        const id = positional[0];
        const sketchId = exclusiveAttr(kv, "from", "sketch", head);
        if (!id || !sketchId) throw new SyntaxError("revolve requires: revolve <id> from=<sketch> [angle=360]");
        features.push({
          id,
          ...featureOptions(kv),
          kind: "revolve",
          sketchId,
          ...(kv.segments !== undefined && { segments: parseScalarExpr(kv.segments) }),
          ...(kv["axis"] !== undefined && { axis: vector3(kv["axis"]) }),
          angleDeg: parseScalarExpr(kv["angle"] ?? "360"),
          dependsOn: splitDeps(kv, []),
        });
      } else if (head === "sweep") {
        const { positional, kv } = parseKvArgs(rest, [...FEATURE_KEYS, "from", "sketch", "path"], 1);
        const id = positional[0];
        const sketchId = exclusiveAttr(kv, "from", "sketch", head);
        const pathSketchId = kv["path"];
        if (!id || !sketchId || !pathSketchId) {
          throw new SyntaxError("sweep requires: sweep <id> from=<sketch> path=<sketch>");
        }
        features.push({ id, ...featureOptions(kv), kind: "sweep", sketchId, pathSketchId, dependsOn: splitDeps(kv, []) });
      } else if (head === "loft") {
        const { positional, kv } = parseKvArgs(rest, [...FEATURE_KEYS, "profiles"], 1);
        const id = positional[0];
        const profileIds = parseList(kv["profiles"]);
        if (!id || profileIds.length < 2) {
          throw new SyntaxError("loft requires: loft <id> profiles=[s1,s2]");
        }
        features.push({ id, ...featureOptions(kv), kind: "loft", profileIds, dependsOn: splitDeps(kv, []) });
      } else if (head === "boolean") {
        const { positional, kv } = parseKvArgs(rest, [...FEATURE_KEYS, "target", "tools"], 1);
        const id = positional[0];
        const target = kv["target"];
        const tools = parseList(kv["tools"]);
        if (!id || !target || tools.length === 0) {
          throw new SyntaxError("boolean requires: boolean <id> op=union|subtract|intersect target=<id> tools=[...]");
        }
        features.push({
          id,
          kind: "boolean",
          booleanOp: "union",
          ...featureOptions(kv),
          targetFeatureId: target,
          toolFeatureIds: tools,
          dependsOn: splitDeps(kv, [target, ...tools]),
        });
      } else if (head === "fillet" || head === "chamfer" || head === "shell" || head === "draft") {
        const { positional, kv } = parseKvArgs(rest, [...FEATURE_KEYS, "target", "radius", "distance", "thickness", "angle", "edges", "faces"], 1);
        const id = positional[0];
        const target = kv["target"];
        if (!id || !target) throw new SyntaxError(`${head} requires: ${head} <id> target=<id> ...`);
        features.push({
          id,
          ...featureOptions(kv),
          kind: head,
          targetFeatureId: target,
          dependsOn: splitDeps(kv, [target]),
          ...(kv["radius"] !== undefined ? { radius: parseScalarExpr(kv["radius"]) } : {}),
          ...(kv["distance"] !== undefined ? { distance: parseScalarExpr(kv["distance"]) } : {}),
          ...(kv["thickness"] !== undefined ? { thickness: parseScalarExpr(kv["thickness"]) } : {}),
          ...(kv["angle"] !== undefined ? { angleDeg: parseScalarExpr(kv["angle"]) } : {}),
          ...(kv["edges"] !== undefined ? { edgeSelector: kv["edges"] } : {}),
          ...(kv["faces"] !== undefined ? { faceSelector: kv["faces"] } : {}),
        });
      } else if (head === "pattern_linear") {
        const { positional, kv } = parseKvArgs(rest, [...FEATURE_KEYS, "target", "count", "spacing", "step", "dir"], 1);
        const id = positional[0];
        const target = kv["target"];
        if (!id || !target) throw new SyntaxError("pattern_linear requires id and target");
        features.push({
          id,
          ...featureOptions(kv),
          kind: "pattern_linear",
          targetFeatureId: target,
          dependsOn: splitDeps(kv, [target]),
          count: parseScalarExpr(kv["count"] ?? "2"),
          spacing: parseScalarExpr(kv["spacing"] ?? "10"),
          ...(kv["step"] !== undefined && { step: vector3(kv["step"]) }),
          ...(kv["dir"] !== undefined && { dir: vector3(kv["dir"]) }),
        });
      } else if (head === "pattern_circular") {
        const { positional, kv } = parseKvArgs(rest, [...FEATURE_KEYS, "target", "axis", "count", "angle"], 1);
        const id = positional[0];
        const target = kv["target"];
        if (!id || !target) throw new SyntaxError("pattern_circular requires id and target");
        features.push({
          id,
          ...featureOptions(kv),
          kind: "pattern_circular",
          ...(kv["axis"] !== undefined && { axis: vector3(kv["axis"]) }),
          targetFeatureId: target,
          dependsOn: splitDeps(kv, [target]),
          count: parseScalarExpr(kv["count"] ?? "4"),
          angleDeg: parseScalarExpr(kv["angle"] ?? "360"),
        });
      } else if (head === "mirror") {
        const { positional, kv } = parseKvArgs(rest, [...FEATURE_KEYS, "target", "plane"], 1);
        const id = positional[0];
        const target = kv["target"];
        if (!id || !target) throw new SyntaxError("mirror requires id and target");
        features.push({
          id,
          ...featureOptions(kv),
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
        const { positional, kv } = parseKvArgs(rest, [...FEATURE_KEYS, "file", "schema", "target"], 1);
        const id = positional[0];
        if (!id || !kv["file"]) throw new SyntaxError(`${head} requires id and file="..."`);
        const schema = normalizeSchema(kv["schema"]);
        const target = kv["target"];
        features.push({
          id,
          ...featureOptions(kv),
          kind: normalizedKind,
          filePath: kv["file"],
          ...(target !== undefined ? { targetFeatureId: target } : {}),
          ...(schema !== undefined ? { schema } : {}),
          dependsOn: splitDeps(kv, [target]),
        });
      } else if (head === "dimension") {
        const { positional: [id, kind], kv } = parseKvArgs(rest, ["anchors", "textAt", "axis", "plus", "minus", "tolPlus", "tolMinus", "fit", "rotationDeg", "value", "leaders", "sheet", "layer", "textOverride", "textHeight", "standard", "view"], 2);
        if (!id || !kind || !dimensionKinds.includes(kind)
            || !kv.anchors || !kv.textAt) throw new SyntaxError("Expected dimension <id> <kind> anchors=[...] textAt=(x,y)");
        const axis = kv.axis;
        if (axis !== undefined && axis !== "x" && axis !== "y") throw new SyntaxError("Expected axis=x or axis=y");
        function deviation(key: string, alias: string) {
          const raw = exclusiveAttr(kv, key, alias, "dimension");
          if (raw === undefined) return undefined;
          return parseFiniteNumberAttr(raw, "dimension " + key);
        }
        const plusMm = deviation("plus","tolPlus"), minusMm = deviation("minus","tolMinus");
        if ((plusMm ?? 0) < -(minusMm ?? 0)) throw new SyntaxError("Inverted dimension tolerance");
        const fitClass = kv.fit?.trim();
        if (fitClass !== undefined && !/^[A-Za-z]{1,2}\d{1,2}(?:\/[A-Za-z]{1,2}\d{1,2})?$/.test(fitClass)) {
          throw new SyntaxError(
            `Invalid ISO 286 fit class "${fitClass}"; use notation like H7 or H7/g6, or use textOverride="..." for custom labels`,
          );
        }
        dimensions.push({
          ...((fitClass !== undefined || plusMm !== undefined || minusMm !== undefined) && { tolerance: {
            ...(fitClass !== undefined && {fitClass}), ...(plusMm !== undefined && {plusMm}), ...(minusMm !== undefined && {minusMm}),
          } }),
          id, kind: kind as CadDimension["kind"], anchorPoints: tupleList(kv.anchors).map(parsePointTuple),
          textPos: parsePointTuple(kv.textAt), ...(axis && { axis }),
          ...(kv.textOverride !== undefined && { textOverride: kv.textOverride }),
          ...(kv.textHeight !== undefined && { textHeightMm: parseScalarExpr(kv.textHeight) }),
          ...(kv.standard !== undefined && { standard: parseStandard(kv.standard) }),
          ...(kv.view !== undefined && { viewId: kv.view }),
          ...(kv.rotationDeg !== undefined && { rotationDeg: parseScalarExpr(kv.rotationDeg) }),
          ...(kv.value !== undefined && { value: parseScalarExpr(kv.value) }),
          ...(kv.leaders && { leaderPoints: tupleList(kv.leaders).map(parsePointTuple) }),
          ...(kv.sheet && { sheetId: kv.sheet }), ...(kv.layer && { layer: kv.layer }),
        });
      } else if (head === "gdt") {
        const { positional: [id, characteristic], kv } = parseKvArgs(rest, [
          "tolerance", "at", "datums", "diameterZone", "materialCondition", "target", "leaders", "height", "layer", "sheet",
        ], 2);
        const materialCondition = kv.materialCondition;
        if (!id || !characteristic || !characteristics.includes(characteristic) ||
          !kv.tolerance || !kv.at) throw new SyntaxError("Expected gdt <id> <characteristic> tolerance=... at=(x,y)");
        if (materialCondition !== undefined && materialCondition !== "MMC" && materialCondition !== "LMC" &&
            materialCondition !== "RFS") throw new SyntaxError("Invalid material condition");
        gdtFrames.push({
          id, characteristic: characteristic as CadGdtFrame["characteristic"],
          toleranceValueMm: parseScalarExpr(kv.tolerance), position: parsePointTuple(kv.at),
          datums: parseList(kv.datums), ...flags(kv, "diameterZone"),
          ...(materialCondition && { materialCondition }),
          ...(kv.target && { targetRef: kv.target }),
          ...(kv.leaders && { leaderPoints: tupleList(kv.leaders).map(parsePointTuple) }),
          ...(kv.height && { heightMm: parseScalarExpr(kv.height) }),
          ...(kv.layer && { layer: kv.layer }), ...(kv.sheet && { sheetId: kv.sheet }),
        });
      } else if (head === "sheet") {
        const { positional, kv } = parseKvArgs(rest, [...VIEW_FLAGS, "size", "orientation", "scale", "views", "origin", "origins", "name", "standard", "projection", "titleBlock", "partNumber", "viewIds", "viewScales", "viewHidden", "viewCenter", "viewCenterLines", "viewLabels", "viewNames", "viewSources", "sectionPlanes"], 1);
        const id = positional[0];
        if (!id) throw new SyntaxError("sheet requires an id");
        const sizeRaw = kv["size"] ?? "A3";
        if (!PAPER_KEYS.has(sizeRaw)) throw new SyntaxError(`Unsupported sheet size "${sizeRaw}"`);
        const size = sizeRaw as IsoPaperSize;
        const orientation = kv["orientation"] ?? "landscape";
        if (orientation !== "portrait" && orientation !== "landscape") throw new SyntaxError("Unsupported orientation: " + orientation);
        const scaleRatio = parseSheetScale(kv.scale ?? "1");
        const viewTokens = parseList(kv["views"]);
        if (kv.views === undefined) viewTokens.push("front");
        exclusiveAttr(kv, "origin", "origins", head);
        exclusiveAttr(kv, "showCenterlines", "showCenterLines", head);
        if (kv.origin !== undefined && viewTokens.length > 1) {
          throw new SyntaxError("Use origins=[...] for multiple views");
        }
        const origins = kv.origins !== undefined ? tupleList(kv.origins)
          : kv.origin !== undefined ? [kv.origin] : undefined;
        if (origins && origins.length !== viewTokens.length) throw new SyntaxError("Expected one origin per view");
        const projection = kv.projection;
        if (projection !== undefined && projection !== "first_angle" && projection !== "third_angle") {
          throw new SyntaxError("Invalid projection " + projection);
        }
        let titleBlock: CadDrawingSheet["titleBlock"];
        if (kv.titleBlock !== undefined) {
          titleBlock = JSON.parse(kv.titleBlock);
          if (!titleBlock || typeof titleBlock !== "object" || Array.isArray(titleBlock) || kv.partNumber !== undefined) {
            throw new SyntaxError("Invalid title block");
          }
          if ((titleBlock as { standard?: unknown }).standard === "GB/T") {
            titleBlock = { ...titleBlock, standard: "GB" };
          }
        } else if (kv.partNumber !== undefined) {
          titleBlock = { partNumber: kv.partNumber } as CadDrawingSheet["titleBlock"];
        }
        function viewList(key: string): (string | undefined)[] {
          const raw = kv[key];
          if (raw === undefined) return [];
          if (!raw.startsWith("[") || !raw.endsWith("]")) throw new SyntaxError("Expected list for " + key);
          const values = splitGrouped(raw.slice(1, -1), true);
          if (values.length !== viewTokens.length || values.some(value => !value)) {
            throw new SyntaxError("Expected one " + key + " entry per view");
          }
          return values.map(value => value === "auto" ? undefined : unquote(value));
        }
        const ids = viewList("viewIds"), scales = viewList("viewScales"), labels = viewList("viewLabels");
        const planes = viewList("sectionPlanes").map(raw => {
          if (raw === undefined) return undefined;
          const a = JSON.parse(raw);
          if (!Array.isArray(a) || a.length !== 6 || !a.every(Number.isFinite) || Math.hypot(...a.slice(3)) <= 1e-12) {
            throw new SyntaxError("Expected [x,y,z,nx,ny,nz] per section");
          }
          return { point:[a[0],a[1],a[2]], normal:[a[3],a[4],a[5]] } as const;
        });
        const names = viewList("viewNames"), sources = viewList("viewSources");
        const hidden = viewList("viewHidden"), center = viewList("viewCenter"), centerLines = viewList("viewCenterLines");
        const views: DrawingView[] = viewTokens.map((v, i) => {
          // "auto" leaves that slot unset; different views may use different spellings.
          exclusiveAttr({ viewCenter: center[i], viewCenterLines: centerLines[i] }, "viewCenter", "viewCenterLines", "view " + i);
          if (!VIEW_KINDS.has(v)) throw new SyntaxError("Unsupported view: " + v);
          const kind = v as DrawingViewKind;
          if (planes[i] && kind !== "section") throw new SyntaxError("Section plane requires a section view");
          const origin = origins && origins[i] !== "auto" ? parsePointTuple(origins[i]!) : undefined;
          if (origin && (typeof origin.x !== "number" || typeof origin.y !== "number")) {
            throw new SyntaxError("Sheet origin must be numeric");
          }
          return {
            id: ids[i] ?? `${id}_${kind}_${i}`,
            ...(scales[i] !== undefined && { scale: parseSheetScale(scales[i]) }),
            ...(hidden[i] !== undefined && { showHiddenLines: parseBool(hidden[i])! }),
            ...(center[i] !== undefined && { showCenterlines: parseBool(center[i])! }),
            ...(centerLines[i] !== undefined && { showCenterLines: parseBool(centerLines[i])! }),
            ...(labels[i] !== undefined && { sectionLabel: labels[i] }),
            ...(names[i] !== undefined && { label: names[i] }),
            ...(sources[i] !== undefined && { sourceFeatureId: sources[i] }),
            kind,
            ...(planes[i] && { sectionPlane:planes[i] }),
            ...(origin && { originMm: { x: origin.x as number, y: origin.y as number } }),
          };
        });
        sheets.push({
          id,
          name: kv["name"] ?? id,
          size,
          orientation,
          scale: scaleRatio,
          ...(kv.standard !== undefined && { standard: parseStandard(kv.standard) }),
          ...(projection && { projection }),
          ...(titleBlock && { titleBlock }),
          ...flags(kv, ...VIEW_FLAGS),
          views,
        });
      } else if (head === "corridor") {
        const { positional, kv } = parseKvArgs(rest, ["width", "accessible"], 1);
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
        const { positional, kv } = parseKvArgs(rest, ["diameter"], 2);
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
    id: docId ?? sourceId ?? "cad-doc",
    ...(title !== undefined ? { title } : {}),
    unit,
    ...(standard !== undefined ? { standard } : {}),
    variables,
    layers,
    sketches,
    features,
    sheets,
    ...(dimensions.length && { dimensions }),
    ...(gdtFrames.length && { gdtFrames }),
    ...(corridors.length > 0 ? { corridors } : {}),
    ...(turningCircles.length > 0 ? { turningCircles } : {}),
  };

  try {
    assertDocumentIdentifiers(document);
    assertDocumentValues(document);
  } catch (err) {
    errors.push({ line: lines.at(-1)?.lineNo ?? 1, message: err instanceof Error ? err.message : String(err) });
  }
  return {
    ok: errors.length === 0,
    document,
    errors,
  };
}

function scalarText(value: CadScalarExpr): string {
  if (typeof value === "number" && Number.isFinite(value)) return Object.is(value, -0) ? "-0" : String(value);
  if (typeof value !== "string" || !value.trim() || /[\r\n;#]|\/\//.test(value)) {
    throw new SyntaxError("Invalid CAD scalar expression");
  }
  parseExpression(value);
  return value.trim();
}

function formatScale(scale: CadScalarExpr): string {
  if (typeof scale === "string" && !scale.includes("$")) {
    if (/[\r\n]/.test(scale)) throw new SyntaxError("Invalid sheet scale");
    parseSheetScale(scale);
    return formatName(scale);
  }
  return formatScalar(scale);
}

function variableText(def: CadVariableDef): string {
  if ((def.unit !== undefined && !isCadVariableUnit(def.unit)) ||
      (def.min !== undefined && !Number.isFinite(def.min)) ||
      (def.max !== undefined && !Number.isFinite(def.max))) {
    throw new SyntaxError("Invalid variable unit or bounds");
  }
  if (typeof def.value === "boolean") return String(def.value);
  if (typeof def.value === "string" && tokenizeLine(def.value).some(token => /^[A-Za-z_]\w*=/.test(token))) {
    throw new SyntaxError("Unexpected attribute in variable expression");
  }
  const text = formatScalar(def.value);
  // Preserve string expressions even when their spelling is also a literal.
  return typeof def.value === "string" && (DECIMAL.test(text) || text === "true" || text === "false")
    ? "(" + text + ")" : text;
}

function assertPlainDictionary(obj: object, label: string): void {
  const proto = Object.getPrototypeOf(obj);
  if ((proto !== Object.prototype && proto !== null) || Reflect.ownKeys(obj).some(key =>
    typeof key !== "string" || !Object.prototype.propertyIsEnumerable.call(obj, key))) {
    throw new TypeError("Cannot losslessly format dictionary " + label);
  }
}

function assertPlainArray(arr: unknown, label: string): void {
  if (!Array.isArray(arr) || Object.getPrototypeOf(arr) !== Array.prototype ||
      Reflect.ownKeys(arr).length !== arr.length + 1) {
    throw new TypeError("Cannot losslessly format array " + label);
  }
  for (let i = 0; i < arr.length; i++) {
    if (!Object.prototype.propertyIsEnumerable.call(arr, i)) {
      throw new TypeError("Missing or hidden index in " + label);
    }
  }
}

function assertArrayFields(obj: object, keys: readonly string[]): void {
  for (const key of keys) {
    const arr = Reflect.get(obj, key);
    if (arr !== undefined) assertPlainArray(arr, key);
  }
}

// A spaced scalar must stay one attribute token. Keep already grouped
// expressions stable across repeated parse/format cycles.
function formatScalar(value: CadScalarExpr): string {
  const s = scalarText(value);
  if (!/\s/.test(s)) return s;
  if (s.startsWith("(") && s.endsWith(")") && tokenizeLine(s).length === 1) return s;
  return "(" + s + ")";
}

function formatName(value: string): string {
  return /^[\w.-]+$/.test(value) ? value : JSON.stringify(value);
}

function assertOnlyFormattedKeys(obj: object, allowedKeys: ReadonlySet<string>, label: string): void {
  for (const key of Reflect.ownKeys(obj)) {
    if (typeof key === "symbol" || !Object.prototype.propertyIsEnumerable.call(obj, key) ||
        (!allowedKeys.has(key) && Reflect.get(obj, key) !== undefined)) {
      throw new Error(`Cannot losslessly format property "${String(key)}" on ${label}`);
    }
  }
}

const entityFields: Record<SketchEntity2D["kind"], string[]> = {
  point: ["p"], line: ["start", "end"], rect: ["origin", "width", "height", "cornerRadius"],
  circle: ["center", "radius"], arc: ["center", "radius", "startAngleDeg", "endAngleDeg"],
  ellipse: ["center", "rx", "ry", "rotationDeg"], spline: ["controlPoints", "degree", "closed"],
  polyline: ["vertices", "closed"], text: ["position", "content", "heightMm", "rotationDeg"],
};

const finishFields = ["targetFeatureId", "radius", "distance", "thickness", "angleDeg", "edgeSelector", "faceSelector"];
const exchangeFields = ["filePath", "schema", "targetFeatureId"];
const featureFields: Partial<Record<SolidFeatureNode["kind"], string[]>> = {
  box: ["width", "depth", "height", "center"], cylinder: ["radius", "height", "center", "segments"],
  cone: ["rBottom", "rTop", "height", "center", "segments"], sphere: ["radius", "center", "segments"],
  extrude: ["sketchId", "depth", "height", "thickness"], revolve: ["sketchId", "axis", "angleDeg", "segments"],
  sweep: ["sketchId", "pathSketchId"], loft: ["profileIds"], boolean: ["targetFeatureId", "toolFeatureIds"],
  pattern_linear: ["targetFeatureId", "count", "spacing", "step", "dir"],
  pattern_circular: ["targetFeatureId", "count", "axis", "angleDeg"],
  mirror: ["targetFeatureId", "plane"], section_cut: ["targetFeatureId", "plane", "distance"],
  fillet: finishFields, chamfer: finishFields, shell: finishFields, draft: finishFields,
  import_step: exchangeFields, export_step: exchangeFields, import_iges: exchangeFields, export_iges: exchangeFields,
};

const pointKeys = new Set(["x", "y"]);
const vertexKeys = new Set([...pointKeys, "bulge"]);

// Only DSL expression slots can acquire parentheses for token grouping.
// Literal strings (including labels and arbitrary title-block fields) must
// round-trip byte-for-byte, even when they look like expressions.
const expressionFields = new Set([
  "x", "y", "bulge", "value", "valueDeg", "scale", "width", "height", "cornerRadius",
  "radius", "rx", "ry", "rotationDeg", "startAngleDeg", "endAngleDeg", "heightMm", "degree",
  "offsetMm", "segments", "rBottom", "rTop", "depth", "angleDeg", "thickness", "bendRadius",
  "distance", "count", "spacing", "center", "step", "dir", "axis", "textHeightMm",
  "toleranceValueMm", "clearWidthMm", "diameterMm",
]);

function canonicalValue(value: unknown, key = "", literal = false): unknown {
  if (Array.isArray(value)) return value.map(item => canonicalValue(item, key, literal));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, canonicalValue(v, k, literal || key === "titleBlock")]));
  }
  if (!literal && typeof value === "string" && expressionFields.has(key)) {
    let text = value.trim();
    while (text.startsWith("(") && text.endsWith(")")) {
      let depth = 0;
      const wraps = [...text].every((c, i, chars) => {
        if (c === "(") depth++;
        if (c === ")") depth--;
        return depth > 0 || i === chars.length - 1;
      });
      if (!wraps) break;
      text = text.slice(1, -1).trim();
    }
    return text;
  }
  return value;
}

function canonicalDocument(doc: CadDocumentAst): unknown {
  return canonicalValue({
    ...doc, id: doc.id ?? "cad-doc",
    layers: doc.layers.map(layer => ({ ...layer, name:layer.name ?? layer.id })),
    features: doc.features.map(f => {
      if (f.kind === "section_cut") return { ...f, dependsOn:f.dependsOn ?? [] };
      if (f.kind !== "extrude") return f;
      const { height, ...rest } = f;
      return { ...rest, depth:f.depth ?? height };
    }),
    sheets: doc.sheets.map(sheet => ({
      ...sheet, name:sheet.name ?? sheet.id, orientation:sheet.orientation ?? "landscape", scale:sheet.scale ?? 1,
      // The parser assigns a deterministic identifier to anonymous view slots.
      views: sheet.views.map((v, i) => ({ ...v, id:v.id ?? sheet.id + "_" + v.kind + "_" + i })),
    })),
  });
}

export function formatCadDsl(doc: CadDocumentAst): string {
  assertPlainDictionary(doc.variables, "variables");
  assertArrayFields(doc, ["layers", "sketches", "features", "dimensions", "gdtFrames", "corridors",
    "turningCircles", "sheets", "blocks", "blockInserts", "hatches", "obstacles"]);
  assertDocumentIdentifiers(doc);
  assertOnlyFormattedKeys(doc, new Set(["schemaVersion", "id", "unit", "standard", "title", "variables", "layers",
    "sketches", "features", "dimensions", "gdtFrames", "corridors", "turningCircles", "sheets",
    "blocks", "blockInserts", "hatches", "obstacles"]), "document");
  // These collections have no DSL production, not even for an empty record.
  for (const key of ["blocks", "blockInserts", "hatches", "obstacles"] as const) {
    for (const item of doc[key] ?? []) {
      assertOnlyFormattedKeys(item, new Set(), key);
      throw new Error("Cannot format " + key + " as CAD DSL");
    }
  }
  const lines: string[] = [];
  if (doc.schemaVersion !== undefined && doc.schemaVersion !== 1) throw new Error("Unsupported CAD schemaVersion");
  lines.push(`unit ${doc.unit}`);
  if (doc.id !== undefined && doc.id !== "cad-doc") lines.push("document " + JSON.stringify(doc.id));
  if (doc.standard) lines.push(`standard ${doc.standard}`);
  if (doc.title !== undefined) lines.push("title " + JSON.stringify(doc.title));

  for (const [name, def] of Object.entries(doc.variables)) {
    assertOnlyFormattedKeys(def, new Set(["value", "unit", "min", "max"]), "variable " + name);
    const parts = [`param $${name} = ${variableText(def)}`];
    if (def.unit) parts.push(`unit=${def.unit}`);
    if (def.min !== undefined) parts.push(`min=${scalarText(def.min)}`);
    if (def.max !== undefined) parts.push(`max=${scalarText(def.max)}`);
    lines.push(parts.join(" "));
  }

  for (const layer of doc.layers === undefined ? [] : doc.layers) {
    assertOnlyFormattedKeys(layer, new Set(["id", "name", "colorToken", "colorHex", "lineType", "lineWeightMm",
      "spotColor", "visible", "locked", "printable"]), "layer " + layer.id);
    if (layer.colorToken !== undefined && layer.colorHex !== undefined) throw new Error("Cannot format two layer colors");
    const parts = [`layer ${layer.id}`];
    if (layer.name && layer.name !== layer.id) parts.push("name=" + formatName(layer.name));
    if (layer.colorToken) parts.push("color=" + JSON.stringify(layer.colorToken));
    else if (layer.colorHex) parts.push("color=" + JSON.stringify(layer.colorHex));
    if (layer.lineType) parts.push(`lineType=${layer.lineType}`);
    if (layer.lineWeightMm !== undefined) parts.push(`lineWeight=${layer.lineWeightMm}`);
    if (layer.spotColor) parts.push("spot=" + JSON.stringify(layer.spotColor));
    for (const key of ["visible", "locked", "printable"] as const) {
      if (layer[key] !== undefined) parts.push(key + "=" + layer[key]);
    }
    lines.push(parts.join(" "));
  }

  for (const sk of doc.sketches) {
    assertArrayFields(sk, ["entities", "constraints"]);
    assertOnlyFormattedKeys(sk, new Set(["id", "plane", "expectedClosed", "offsetMm", "layer", "entities", "constraints"]),
      "sketch " + sk.id);
    if (typeof sk.plane !== "string") throw new Error("Cannot format custom sketch plane as CAD DSL");
    const plane = parsePlane(sk.plane);
    const closed = sk.expectedClosed === undefined ? "" : " expectedClosed=" + sk.expectedClosed;
    const value = sk.offsetMm;
    const offset = value === undefined ? "" : " offset=" + formatScalar(value);
    const layer = sk.layer === undefined ? "" : " layer=" + formatName(sk.layer);
    lines.push(`sketch ${sk.id} plane=${plane}${offset}${layer}${closed} {`);
    for (const ent of sk.entities) {
      assertArrayFields(ent, ["vertices", "controlPoints"]);
      if (!Object.hasOwn(entityFields, ent.kind)) throw new Error("Cannot format sketch entity kind " + ent.kind);
      assertOnlyFormattedKeys(ent, new Set(["kind", "id", "layer", "construction", ...entityFields[ent.kind]]),
        "entity " + ent.id);
      for (const key of ["p", "start", "end", "origin", "center", "position"]) {
        const point = (ent as unknown as Record<string, object>)[key];
        if (point !== undefined) assertOnlyFormattedKeys(point, pointKeys, ent.id + "." + key);
      }
      const before = lines.length;
      switch (ent.kind) {
        case "rect":
          lines.push(
            `  rect ${ent.id} (${scalarText(ent.origin.x)}, ${scalarText(ent.origin.y)}) (${scalarText(ent.width)}, ${scalarText(ent.height)})${ent.cornerRadius !== undefined ? ` r=${formatScalar(ent.cornerRadius)}` : ""}`,
          );
          break;
        case "line":
          lines.push(`  line ${ent.id} (${scalarText(ent.start.x)}, ${scalarText(ent.start.y)}) (${scalarText(ent.end.x)}, ${scalarText(ent.end.y)})`);
          break;
        case "circle":
          lines.push(`  circle ${ent.id} (${scalarText(ent.center.x)}, ${scalarText(ent.center.y)}) r=${formatScalar(ent.radius)}`);
          break;
        case "arc":
          lines.push(
            `  arc ${ent.id} (${scalarText(ent.center.x)}, ${scalarText(ent.center.y)}) r=${formatScalar(ent.radius)} start=${formatScalar(ent.startAngleDeg)} end=${formatScalar(ent.endAngleDeg)}`,
          );
          break;
        case "point":
          lines.push(`  point ${ent.id} (${scalarText(ent.p.x)}, ${scalarText(ent.p.y)})`);
          break;
        case "ellipse":
          lines.push(`  ellipse ${ent.id} (${scalarText(ent.center.x)}, ${scalarText(ent.center.y)}) rx=${formatScalar(ent.rx)} ry=${formatScalar(ent.ry)}` +
            (ent.rotationDeg !== undefined ? " rotationDeg=" + formatScalar(ent.rotationDeg) : ""));
          break;
        case "spline":
          for (const point of ent.controlPoints) assertOnlyFormattedKeys(point, pointKeys, "spline control point");
          if (ent.controlPoints.length < 2) throw new Error("Cannot format spline without two control points");
          lines.push(`  spline ${ent.id} ${ent.controlPoints.map(p => `(${scalarText(p.x)}, ${scalarText(p.y)})`).join(" ")}` +
            (ent.degree !== undefined ? " degree=" + formatScalar(ent.degree) : "") +
            (ent.closed !== undefined ? " closed=" + ent.closed : ""));
          break;
        case "polyline":
          for (const vertex of ent.vertices) assertOnlyFormattedKeys(vertex, vertexKeys, "polyline vertex");
          if (ent.vertices.length < 2) throw new Error("Cannot format polyline without two vertices");
          lines.push(
            `  polyline ${ent.id} ${ent.vertices.map(v => `(${scalarText(v.x)}, ${scalarText(v.y)}${v.bulge !== undefined ? ", " + scalarText(v.bulge) : ""})`).join(" ")} closed=${ent.closed}`,
          );
          break;
        case "text":
          lines.push(
            `  text ${ent.id} (${scalarText(ent.position.x)}, ${scalarText(ent.position.y)}) ${JSON.stringify(ent.content)} height=${formatScalar(ent.heightMm)}${ent.rotationDeg !== undefined ? " rotationDeg=" + formatScalar(ent.rotationDeg) : ""}`,
          );
          break;
        default:
          throw new Error("Cannot format sketch entity kind " + (ent as { kind: string }).kind);
      }
      if (ent.construction !== undefined) lines[before] += " construction=" + ent.construction;
      if (ent.layer) lines[before] += " layer=" + formatName(ent.layer);
    }
    for (const c of sk.constraints ?? []) {
      assertPlainArray(c.refs, "refs");
      assertOnlyFormattedKeys(c, new Set(["kind", "id", "refs", "value", "valueDeg", "axisRef"]), "constraint " + c.id);
      const args = [`  constrain ${c.kind} (${c.refs.join(", ")})`, "id=" + c.id];
      assertConstraintValues(c);
      if (c.value !== undefined && c.valueDeg === undefined) args.push("value=" + formatScalar(c.value));
      if (c.valueDeg !== undefined) args.push("valueDeg=" + formatScalar(c.valueDeg));
      if (c.axisRef !== undefined) args.push("axisRef=" + formatName(c.axisRef));
      lines.push(args.join(" "));
    }
    lines.push("}");
  }

  for (const f of doc.features) {
    assertArrayFields(f, ["dependsOn", "profileIds", "toolFeatureIds", "center", "axis", "dir", "step"]);
    if (!Object.hasOwn(featureFields, f.kind)) {
      throw new Error(`Cannot format raw feature kind "${f.kind}" as CAD DSL`);
    }
    assertOnlyFormattedKeys(f, new Set(["kind", "id", "dependsOn", "label", "precision", "bendRadius", "booleanOp",
      "suppressed", ...featureFields[f.kind]!]), "feature " + f.id);
    if (f.kind === "extrude" && f.height !== undefined && f.depth !== undefined && !Object.is(f.height, f.depth)) {
      throw new Error("Cannot losslessly format conflicting extrude height and depth");
    }
    if (f.plane !== undefined && typeof f.plane !== "string") throw new Error("Cannot format custom feature plane");
    const base: string[] = [f.kind, f.id];
    if (f.label !== undefined) base.push("label=" + formatName(f.label));
    if (f.precision !== undefined) base.push("precision=" + f.precision);
    if (f.bendRadius !== undefined) base.push("bendRadius=" + formatScalar(f.bendRadius));
    if (f.kind === "section_cut" && !f.dependsOn?.length) base.push("depends=[]");
    if (f.center !== undefined) base.push("center=(" + f.center.map(scalarText).join(",") + ")");
    if (f.segments !== undefined) base.push("segments=" + formatScalar(f.segments));
    if (f.width !== undefined) base.push("width=" + formatScalar(f.width));
    if (f.height !== undefined && f.kind !== "extrude") base.push("height=" + formatScalar(f.height));
    if (f.rBottom !== undefined) base.push("rBottom=" + formatScalar(f.rBottom));
    if (f.rTop !== undefined) base.push("rTop=" + formatScalar(f.rTop));
    if (f.dependsOn?.length) base.push("depends=[" + f.dependsOn.join(",") + "]");
    if (f.sketchId) base.push(`from=${f.sketchId}`);
    if (f.pathSketchId) base.push(`path=${f.pathSketchId}`);
    if (f.profileIds?.length) base.push(`profiles=[${f.profileIds.join(",")}]`);
    if (f.booleanOp) base.push(`op=${f.booleanOp}`);
    if (f.targetFeatureId) base.push(`target=${f.targetFeatureId}`);
    if (f.toolFeatureIds?.length) base.push(`tools=[${f.toolFeatureIds.join(",")}]`);
    if (f.count !== undefined) base.push("count=" + formatScalar(f.count));
    if (f.spacing !== undefined) base.push("spacing=" + formatScalar(f.spacing));
    if (f.step) base.push("step=("+f.step.map(scalarText).join(",")+")");
    if (f.dir) base.push("dir=("+f.dir.map(scalarText).join(",")+")");
    if (f.axis) base.push("axis=("+f.axis.map(scalarText).join(",")+")");
    if (typeof f.plane === "string") base.push("plane="+f.plane);
    const depth = f.kind === "extrude" ? f.height ?? f.depth : f.depth;
    if (depth !== undefined) base.push(`depth=${formatScalar(depth)}`);
    if (f.angleDeg !== undefined) base.push(`angle=${formatScalar(f.angleDeg)}`);
    if (f.radius !== undefined) base.push(`radius=${formatScalar(f.radius)}`);
    if (f.distance !== undefined) base.push(`distance=${formatScalar(f.distance)}`);
    if (f.thickness !== undefined) base.push(`thickness=${formatScalar(f.thickness)}`);
    if (f.filePath) base.push("file=" + JSON.stringify(f.filePath));
    if (f.schema) base.push(`schema=${f.schema}`);
    if (f.edgeSelector) base.push("edges=" + JSON.stringify(f.edgeSelector));
    if (f.faceSelector) base.push("faces=" + JSON.stringify(f.faceSelector));
    if (f.suppressed !== undefined) base.push("suppressed=" + f.suppressed);
    lines.push(base.join(" "));
  }

  const tuple = (p: Point2DExpr) => {
    assertOnlyFormattedKeys(p, pointKeys, "point");
    return "(" + scalarText(p.x) + "," + scalarText(p.y) + ")";
  };
  for (const dim of doc.dimensions ?? []) {
    assertArrayFields(dim, ["anchorPoints", "leaderPoints"]);
    assertOnlyFormattedKeys(dim, new Set(["id", "kind", "anchorPoints", "textPos", "axis", "textOverride",
      "textHeightMm", "viewId", "standard", "tolerance", "rotationDeg", "value", "leaderPoints", "sheetId", "layer"]),
      "dimension " + dim.id);
    if (dim.tolerance) assertOnlyFormattedKeys(dim.tolerance, new Set(["fitClass", "plusMm", "minusMm"]), "tolerance");
    const args = ["dimension", dim.id, dim.kind, "anchors=["+dim.anchorPoints.map(tuple).join(",")+"]", "textAt="+tuple(dim.textPos)];
    if (dim.axis) args.push("axis="+dim.axis);
    if (dim.textOverride !== undefined) args.push("textOverride=" + JSON.stringify(dim.textOverride));
    if (dim.textHeightMm !== undefined) args.push("textHeight=" + formatScalar(dim.textHeightMm));
    if (dim.viewId !== undefined) args.push("view=" + formatName(dim.viewId));
    if (dim.standard !== undefined) args.push("standard=" + dim.standard);
    const tolerance = dim.tolerance;
    if (tolerance?.fitClass !== undefined) {
      const fit = tolerance.fitClass.trim();
      args.push("fit=" + (/^[\w.-]+$/.test(fit) ? fit : JSON.stringify(fit)));
    }
    if (tolerance?.plusMm !== undefined) args.push("plus="+tolerance.plusMm);
    if (tolerance?.minusMm !== undefined) args.push("minus="+tolerance.minusMm);
    if (dim.rotationDeg !== undefined) args.push("rotationDeg=" + formatScalar(dim.rotationDeg));
    if (dim.value !== undefined) args.push("value=" + formatScalar(dim.value));
    if (dim.leaderPoints?.length) args.push("leaders=["+dim.leaderPoints.map(tuple).join(",")+"]");
    if (dim.sheetId) args.push("sheet=" + formatName(dim.sheetId));
    if (dim.layer) args.push("layer=" + formatName(dim.layer));
    lines.push(args.join(" "));
  }

  for (const frame of doc.gdtFrames ?? []) {
    assertArrayFields(frame, ["datums", "leaderPoints"]);
    assertOnlyFormattedKeys(frame, new Set(["id", "characteristic", "toleranceValueMm", "position", "datums",
      "diameterZone", "materialCondition", "targetRef", "leaderPoints", "heightMm", "layer", "sheetId"]), "GD&T " + frame.id);
    const args = ["gdt", frame.id, frame.characteristic, "tolerance=" + formatScalar(frame.toleranceValueMm),
      "at=" + tuple(frame.position), "datums=[" + frame.datums.map(formatName).join(",") + "]"];
    if (frame.diameterZone !== undefined) args.push("diameterZone=" + frame.diameterZone);
    if (frame.materialCondition) args.push("materialCondition=" + frame.materialCondition);
    if (frame.targetRef) args.push("target=" + formatName(frame.targetRef));
    if (frame.leaderPoints?.length) args.push("leaders=[" + frame.leaderPoints.map(tuple).join(",") + "]");
    if (frame.heightMm !== undefined) args.push("height=" + formatScalar(frame.heightMm));
    if (frame.layer) args.push("layer=" + formatName(frame.layer));
    if (frame.sheetId) args.push("sheet=" + formatName(frame.sheetId));
    lines.push(args.join(" "));
  }

  for (const c of doc.corridors ?? []) {
    assertOnlyFormattedKeys(c, new Set(["id", "clearWidthMm", "accessible"]), "corridor " + c.id);
    lines.push(`corridor ${c.id} width=${formatScalar(c.clearWidthMm)}` +
      (c.accessible === undefined ? "" : " accessible=" + c.accessible));
  }
  for (const c of doc.turningCircles ?? []) {
    assertOnlyFormattedKeys(c, new Set(["id", "center", "diameterMm"]), "turning circle " + c.id);
    lines.push(`turning_circle ${c.id} ${tuple(c.center)} diameter=${formatScalar(c.diameterMm)}`);
  }

  for (const s of doc.sheets) {
    if (typeof s.size !== "string") throw new Error("Cannot format custom sheet size as CAD DSL");
    assertPlainArray(s.views, "views");
    assertOnlyFormattedKeys(s, new Set(["id", "name", "size", "orientation", "scale", "views", "standard",
      "projection", "titleBlock", ...VIEW_FLAGS]), "sheet " + s.id);
    for (const v of s.views) {
      assertOnlyFormattedKeys(v, new Set(["id", "kind", "originMm", "sectionPlane", "scale", "sectionLabel", "label",
        "sourceFeatureId", ...VIEW_FLAGS]), "view " + v.id);
    }
    const size = s.size;
    const scale = s.scale ?? 1;
    const scaleText = formatScale(scale);
    const views = s.views.map((v) => v.kind).join(",");
    const origins = s.views.map(v => v.originMm ? tuple(v.originMm) : "auto");
    const placement = !s.views.some(v => v.originMm) ? "" : s.views.length === 1
      ? " origin="+origins[0] : " origins=["+origins.join(",")+"]";
    const parts = [`sheet ${s.id} size=${size} orientation=${s.orientation ?? "landscape"} scale=${scaleText} views=[${views}]${placement}`];
    if (s.name && s.name !== s.id) parts.push("name=" + formatName(s.name));
    for (const key of ["standard", "projection", "showHiddenLines", "showCenterlines", "showCenterLines"] as const) {
      if (s[key] !== undefined) parts.push(key + "=" + s[key]);
    }
    if (s.titleBlock) {
      // The full titleBlock production serializes these fields as JSON, including
      // custom annotations and the title block's (not the view's) bounding box.
      assertOnlyFormattedKeys(s.titleBlock, new Set(["id", "standard", "title", "partNumber", "revision", "author",
        "scaleText", "material", "unit", "date", "projection", "sheetIndex", "sheetCount", "bboxMm", "customFields"]),
        "title block");
      if (s.titleBlock.customFields !== undefined) assertPlainDictionary(s.titleBlock.customFields, "customFields");
      if (s.titleBlock.bboxMm) {
        assertOnlyFormattedKeys(s.titleBlock.bboxMm, new Set(["minX", "minY", "maxX", "maxY"]), "title block bounds");
      }
      if (Object.keys(s.titleBlock).length === 1 && s.titleBlock.partNumber !== undefined) {
        parts.push("partNumber=" + formatName(s.titleBlock.partNumber));
      } else {
        parts.push("titleBlock=" + JSON.stringify(JSON.stringify(s.titleBlock)));
      }
    }
    function viewList(key: string, get: (v: DrawingView) => string | undefined) {
      const values = s.views.map(get);
      if (values.some(value => value !== undefined)) {
        parts.push(key + "=[" + values.map(value => value ?? "auto").join(",") + "]");
      }
    }
    const literal = (value?: string | boolean) => value === undefined ? undefined : JSON.stringify(value);
    viewList("viewIds", v => literal(v.id));
    viewList("viewScales", v => v.scale === undefined ? undefined : formatScale(v.scale));
    viewList("viewHidden", v => literal(v.showHiddenLines));
    viewList("viewCenter", v => literal(v.showCenterlines));
    viewList("viewCenterLines", v => literal(v.showCenterLines));
    viewList("viewLabels", v => literal(v.sectionLabel));
    viewList("viewNames", v => literal(v.label));
    viewList("viewSources", v => literal(v.sourceFeatureId));
    viewList("sectionPlanes", v => v.sectionPlane && JSON.stringify([...v.sectionPlane.point, ...v.sectionPlane.normal]));
    lines.push(parts.join(" "));
  }

  // Optional AST slots also permit incomplete feature descriptors. Never
  // return a script the grammar itself cannot read back.
  assertDocumentValues(doc);
  const source = lines.join("\n") + "\n";
  const reparsed = parseCadDsl(source);
  if (!reparsed.ok) {
    const error = reparsed.errors[0]!;
    throw new Error("Cannot format CAD DSL at line " + error.line + ": " + error.message);
  }
  if (!sameJsonValue(canonicalDocument(doc), canonicalDocument(reparsed.document))) {
    throw new Error("Cannot losslessly format CAD DSL: round-trip changed the document");
  }
  return source;
}
