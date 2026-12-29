import { isCadLengthUnit, LENGTH_UNIT_TO_MM, toMillimeters } from "./units.js";

export type CadScalarValue = number | boolean | string;

export type ExprAst =
  | { readonly kind: "number"; readonly value: number; readonly unit?: string }
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "var"; readonly name: string }
  | { readonly kind: "unary"; readonly op: "+" | "-" | "!"; readonly operand: ExprAst }
  | {
      readonly kind: "binary";
      readonly op:
        | "+"
        | "-"
        | "*"
        | "/"
        | "%"
        | "^"
        | "=="
        | "!="
        | "<"
        | "<="
        | ">"
        | ">="
        | "&&"
        | "||";
      readonly left: ExprAst;
      readonly right: ExprAst;
    }
  | {
      readonly kind: "ternary";
      readonly test: ExprAst;
      readonly consequent: ExprAst;
      readonly alternate: ExprAst;
    }
  | { readonly kind: "call"; readonly name: string; readonly args: readonly ExprAst[] };

interface Token {
  readonly kind: "number" | "ident" | "var" | "op" | "punct" | "eof";
  readonly text: string;
  readonly pos: number;
  readonly unit?: string;
}

export interface ExpressionDiagnostic {
  readonly code:
    | "EXPR_SYNTAX_ERROR"
    | "EXPR_UNDEFINED_VAR"
    | "EXPR_CYCLE"
    | "EXPR_DIV_ZERO"
    | "EXPR_NON_FINITE"
    | "EXPR_TYPE_ERROR"
    | "EXPR_UNKNOWN_FN"
    | "VAR_OUT_OF_RANGE";
  readonly message: string;
  readonly variable?: string;
  readonly expression?: string;
}

export interface VariableEvalResult {
  readonly values: Record<string, CadScalarValue>;
  readonly numericMm: Record<string, number>;
  readonly order: string[];
  readonly diagnostics: ExpressionDiagnostic[];
}

const MAX_EXPR_DEPTH = 64;
const TWO_CHAR_OPS = new Set(["==", "!=", "<=", ">=", "&&", "||"]);
const SINGLE_CHAR_OPS = new Set(["+", "-", "*", "/", "%", "^", "<", ">", "!"]);
const PUNCT = new Set(["(", ")", ",", "?", ":"]);

function isIdentStart(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_";
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9") || ch === ".";
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

export function tokenizeExpression(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = source.length;

  while (i < n) {
    const ch = source[i] ?? "";
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }

    if (isDigit(ch) || (ch === "." && i + 1 < n && isDigit(source[i + 1] ?? ""))) {
      const start = i;
      while (i < n && isDigit(source[i] ?? "")) i++;
      if (i < n && source[i] === ".") {
        i++;
        while (i < n && isDigit(source[i] ?? "")) i++;
      }
      if (i < n && (source[i] === "e" || source[i] === "E")) {
        const expStart = i;
        i++;
        if (i < n && (source[i] === "+" || source[i] === "-")) i++;
        if (i < n && isDigit(source[i] ?? "")) {
          while (i < n && isDigit(source[i] ?? "")) i++;
        } else {
          i = expStart;
        }
      }
      const numText = source.slice(start, i);
      let unit: string | undefined;
      if (i < n && isIdentStart(source[i] ?? "")) {
        const uStart = i;
        while (i < n && isIdentStart(source[i] ?? "")) i++;
        const candidate = source.slice(uStart, i).toLowerCase();
        if (isCadLengthUnit(candidate) || candidate === "deg" || candidate === "rad") {
          unit = candidate;
        } else {
          throw new SyntaxError(`Unsupported unit suffix "${candidate}" at position ${uStart}`);
        }
      }
      tokens.push(unit === undefined ? { kind: "number", text: numText, pos: start } : { kind: "number", text: numText, pos: start, unit });
      continue;
    }

    if (ch === "$") {
      const start = i;
      i++;
      if (i >= n || !isIdentStart(source[i] ?? "")) {
        throw new SyntaxError(`Expected variable name after "$" at position ${start}`);
      }
      while (i < n && isIdentPart(source[i] ?? "")) i++;
      const name = source.slice(start + 1, i);
      tokens.push({ kind: "var", text: name, pos: start });
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      while (i < n && isIdentPart(source[i] ?? "")) i++;
      tokens.push({ kind: "ident", text: source.slice(start, i), pos: start });
      continue;
    }

    const two = source.slice(i, i + 2);
    if (TWO_CHAR_OPS.has(two)) {
      tokens.push({ kind: "op", text: two, pos: i });
      i += 2;
      continue;
    }

    if (SINGLE_CHAR_OPS.has(ch)) {
      tokens.push({ kind: "op", text: ch, pos: i });
      i++;
      continue;
    }

    if (PUNCT.has(ch)) {
      tokens.push({ kind: "punct", text: ch, pos: i });
      i++;
      continue;
    }

    throw new SyntaxError(`Unexpected character "${ch}" at position ${i}`);
  }

  tokens.push({ kind: "eof", text: "", pos: n });
  return tokens;
}

class ExprParser {
  private index = 0;

  constructor(private readonly tokens: readonly Token[]) {}

  private peek(): Token {
    return this.tokens[this.index] ?? { kind: "eof", text: "", pos: -1 };
  }

  private consume(): Token {
    const tok = this.peek();
    this.index++;
    return tok;
  }

  private match(kind: Token["kind"], text?: string): boolean {
    const tok = this.peek();
    if (tok.kind !== kind) return false;
    if (text !== undefined && tok.text !== text) return false;
    this.index++;
    return true;
  }

  parse(): ExprAst {
    const node = this.parseTernary(0);
    const trailing = this.peek();
    if (trailing.kind !== "eof") {
      throw new SyntaxError(`Unexpected token "${trailing.text}" at position ${trailing.pos}`);
    }
    return node;
  }

  private parseTernary(depth: number): ExprAst {
    if (depth > MAX_EXPR_DEPTH) throw new SyntaxError("Expression nesting limit exceeded");
    const test = this.parseLogicalOr(depth + 1);
    if (this.match("punct", "?")) {
      const consequent = this.parseTernary(depth + 1);
      if (!this.match("punct", ":")) {
        throw new SyntaxError(`Expected ":" in ternary expression at position ${this.peek().pos}`);
      }
      const alternate = this.parseTernary(depth + 1);
      return { kind: "ternary", test, consequent, alternate };
    }
    return test;
  }

  private parseLogicalOr(depth: number): ExprAst {
    let left = this.parseLogicalAnd(depth + 1);
    while (this.match("op", "||")) {
      left = { kind: "binary", op: "||", left, right: this.parseLogicalAnd(depth + 1) };
    }
    return left;
  }

  private parseLogicalAnd(depth: number): ExprAst {
    let left = this.parseEquality(depth + 1);
    while (this.match("op", "&&")) {
      left = { kind: "binary", op: "&&", left, right: this.parseEquality(depth + 1) };
    }
    return left;
  }

  private parseEquality(depth: number): ExprAst {
    let left = this.parseComparison(depth + 1);
    while (true) {
      if (this.match("op", "==")) {
        left = { kind: "binary", op: "==", left, right: this.parseComparison(depth + 1) };
      } else if (this.match("op", "!=")) {
        left = { kind: "binary", op: "!=", left, right: this.parseComparison(depth + 1) };
      } else {
        return left;
      }
    }
  }

  private parseComparison(depth: number): ExprAst {
    let left = this.parseAdditive(depth + 1);
    while (true) {
      if (this.match("op", "<")) {
        left = { kind: "binary", op: "<", left, right: this.parseAdditive(depth + 1) };
      } else if (this.match("op", "<=")) {
        left = { kind: "binary", op: "<=", left, right: this.parseAdditive(depth + 1) };
      } else if (this.match("op", ">")) {
        left = { kind: "binary", op: ">", left, right: this.parseAdditive(depth + 1) };
      } else if (this.match("op", ">=")) {
        left = { kind: "binary", op: ">=", left, right: this.parseAdditive(depth + 1) };
      } else {
        return left;
      }
    }
  }

  private parseAdditive(depth: number): ExprAst {
    let left = this.parseMultiplicative(depth + 1);
    while (true) {
      if (this.match("op", "+")) {
        left = { kind: "binary", op: "+", left, right: this.parseMultiplicative(depth + 1) };
      } else if (this.match("op", "-")) {
        left = { kind: "binary", op: "-", left, right: this.parseMultiplicative(depth + 1) };
      } else {
        return left;
      }
    }
  }

  private parseMultiplicative(depth: number): ExprAst {
    let left = this.parsePower(depth + 1);
    while (true) {
      if (this.match("op", "*")) {
        left = { kind: "binary", op: "*", left, right: this.parsePower(depth + 1) };
      } else if (this.match("op", "/")) {
        left = { kind: "binary", op: "/", left, right: this.parsePower(depth + 1) };
      } else if (this.match("op", "%")) {
        left = { kind: "binary", op: "%", left, right: this.parsePower(depth + 1) };
      } else {
        return left;
      }
    }
  }

  private parsePower(depth: number): ExprAst {
    const base = this.parseUnary(depth + 1);
    if (this.match("op", "^")) {
      return { kind: "binary", op: "^", left: base, right: this.parsePower(depth + 1) };
    }
    return base;
  }

  private parseUnary(depth: number): ExprAst {
    if (depth > MAX_EXPR_DEPTH) throw new SyntaxError("Expression nesting limit exceeded");
    if (this.match("op", "+")) return { kind: "unary", op: "+", operand: this.parseUnary(depth + 1) };
    if (this.match("op", "-")) return { kind: "unary", op: "-", operand: this.parseUnary(depth + 1) };
    if (this.match("op", "!")) return { kind: "unary", op: "!", operand: this.parseUnary(depth + 1) };
    return this.parsePrimary(depth + 1);
  }

  private parsePrimary(depth: number): ExprAst {
    const tok = this.consume();
    if (tok.kind === "number") {
      const value = Number(tok.text);
      if (!Number.isFinite(value)) throw new RangeError("Non-finite expression literal");
      return tok.unit === undefined ? { kind: "number", value } : { kind: "number", value, unit: tok.unit };
    }
    if (tok.kind === "var") {
      return { kind: "var", name: tok.text };
    }
    if (tok.kind === "ident") {
      if (tok.text === "true") return { kind: "boolean", value: true };
      if (tok.text === "false") return { kind: "boolean", value: false };
      if (this.match("punct", "(")) {
        const args: ExprAst[] = [];
        if (!this.match("punct", ")")) {
          do {
            args.push(this.parseTernary(depth + 1));
          } while (this.match("punct", ","));
          if (!this.match("punct", ")")) {
            throw new SyntaxError(`Expected ")" after function arguments at position ${this.peek().pos}`);
          }
        }
        return { kind: "call", name: tok.text.toLowerCase(), args };
      }
      if (tok.text === "PI" || tok.text === "pi") return { kind: "number", value: Math.PI };
      throw new SyntaxError(`Unexpected identifier "${tok.text}" (use "$${tok.text}" for variable references)`);
    }
    if (tok.kind === "punct" && tok.text === "(") {
      const inner = this.parseTernary(depth + 1);
      if (!this.match("punct", ")")) {
        throw new SyntaxError(`Expected ")" at position ${this.peek().pos}`);
      }
      return inner;
    }
    throw new SyntaxError(`Unexpected token "${tok.text}" at position ${tok.pos}`);
  }
}

export function parseExpression(source: string): ExprAst {
  const tokens = tokenizeExpression(source);
  return new ExprParser(tokens).parse();
}

export function collectExpressionVars(ast: ExprAst, out: Set<string> = new Set()): Set<string> {
  switch (ast.kind) {
    case "var":
      out.add(ast.name);
      return out;
    case "unary":
      return collectExpressionVars(ast.operand, out);
    case "binary":
      collectExpressionVars(ast.left, out);
      return collectExpressionVars(ast.right, out);
    case "ternary":
      collectExpressionVars(ast.test, out);
      collectExpressionVars(ast.consequent, out);
      return collectExpressionVars(ast.alternate, out);
    case "call":
      for (const arg of ast.args) collectExpressionVars(arg, out);
      return out;
    case "number":
    case "boolean":
      return out;
  }
}

function asFiniteNumber(v: CadScalarValue, context: string): number {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new TypeError(`Expected finite number for ${context}, got ${String(v)}`);
  }
  return v;
}

function ensureArgCount(name: string, args: readonly number[], min: number, max = min): void {
  if (args.length < min || args.length > max) {
    const expected = min === max ? String(min) : `${min}..${max}`;
    throw new RangeError(`Function "${name}" expects ${expected} argument(s), got ${args.length}`);
  }
}

export function evaluateExpressionAst(
  ast: ExprAst,
  env: Readonly<Record<string, CadScalarValue>>,
): CadScalarValue {
  switch (ast.kind) {
    case "number": {
      if (ast.unit === undefined) return ast.value;
      if (isCadLengthUnit(ast.unit)) {
        return toMillimeters(ast.value, ast.unit);
      }
      if (ast.unit === "rad") {
        return (ast.value * 180) / Math.PI;
      }
      return ast.value;
    }
    case "boolean":
      return ast.value;
    case "var": {
      if (!Object.hasOwn(env, ast.name)) {
        throw new ReferenceError(`Undefined variable "$${ast.name}"`);
      }
      const val = env[ast.name];
      if (val === undefined) {
        throw new ReferenceError(`Undefined variable "$${ast.name}"`);
      }
      return val;
    }
    case "unary": {
      const val = evaluateExpressionAst(ast.operand, env);
      if (ast.op === "!") return !Boolean(val);
      const num = asFiniteNumber(val, `unary ${ast.op}`);
      return ast.op === "-" ? -num : num;
    }
    case "binary": {
      if (ast.op === "&&") {
        const l = evaluateExpressionAst(ast.left, env);
        return Boolean(l) ? evaluateExpressionAst(ast.right, env) : false;
      }
      if (ast.op === "||") {
        const l = evaluateExpressionAst(ast.left, env);
        return Boolean(l) ? true : evaluateExpressionAst(ast.right, env);
      }
      const left = evaluateExpressionAst(ast.left, env);
      const right = evaluateExpressionAst(ast.right, env);
      if (ast.op === "==") return left === right;
      if (ast.op === "!=") return left !== right;
      const l = asFiniteNumber(left, `operator "${ast.op}" left operand`);
      const r = asFiniteNumber(right, `operator "${ast.op}" right operand`);
      let res: number | boolean;
      switch (ast.op) {
        case "+":
          res = l + r;
          break;
        case "-":
          res = l - r;
          break;
        case "*":
          res = l * r;
          break;
        case "/":
          if (Math.abs(r) === 0) throw new RangeError("Division by zero");
          res = l / r;
          break;
        case "%":
          if (Math.abs(r) === 0) throw new RangeError("Modulo by zero");
          res = l % r;
          break;
        case "^":
          res = Math.pow(l, r);
          break;
        case "<":
          res = l < r;
          break;
        case "<=":
          res = l <= r;
          break;
        case ">":
          res = l > r;
          break;
        case ">=":
          res = l >= r;
          break;
      }
      if (typeof res === "number" && !Number.isFinite(res)) {
        throw new RangeError(`Non-finite result from "${ast.op}"`);
      }
      return res;
    }
    case "ternary": {
      const test = evaluateExpressionAst(ast.test, env);
      return Boolean(test)
        ? evaluateExpressionAst(ast.consequent, env)
        : evaluateExpressionAst(ast.alternate, env);
    }
    case "call": {
      if (ast.name === "pi") {
        if (ast.args.length !== 0) throw new RangeError('Function "pi" expects 0 arguments');
        return Math.PI;
      }
      const nums = ast.args.map((arg, i) =>
        asFiniteNumber(evaluateExpressionAst(arg, env), `${ast.name} arg[${i}]`),
      );
      let out: number;
      switch (ast.name) {
        case "abs":
          ensureArgCount("abs", nums, 1);
          out = Math.abs(nums[0] ?? 0);
          break;
        case "sqrt":
          ensureArgCount("sqrt", nums, 1);
          out = Math.sqrt(nums[0] ?? 0);
          break;
        case "sin":
          ensureArgCount("sin", nums, 1);
          out = Math.sin(((nums[0] ?? 0) * Math.PI) / 180);
          break;
        case "cos":
          ensureArgCount("cos", nums, 1);
          out = Math.cos(((nums[0] ?? 0) * Math.PI) / 180);
          break;
        case "tan":
          ensureArgCount("tan", nums, 1);
          out = Math.tan(((nums[0] ?? 0) * Math.PI) / 180);
          break;
        case "asin":
          ensureArgCount("asin", nums, 1);
          out = (Math.asin(nums[0] ?? 0) * 180) / Math.PI;
          break;
        case "acos":
          ensureArgCount("acos", nums, 1);
          out = (Math.acos(nums[0] ?? 0) * 180) / Math.PI;
          break;
        case "atan":
          ensureArgCount("atan", nums, 1);
          out = (Math.atan(nums[0] ?? 0) * 180) / Math.PI;
          break;
        case "atan2":
          ensureArgCount("atan2", nums, 2);
          out = (Math.atan2(nums[0] ?? 0, nums[1] ?? 0) * 180) / Math.PI;
          break;
        case "rad":
          ensureArgCount("rad", nums, 1);
          out = ((nums[0] ?? 0) * Math.PI) / 180;
          break;
        case "deg":
          ensureArgCount("deg", nums, 1);
          out = ((nums[0] ?? 0) * 180) / Math.PI;
          break;
        case "floor":
          ensureArgCount("floor", nums, 1);
          out = Math.floor(nums[0] ?? 0);
          break;
        case "ceil":
          ensureArgCount("ceil", nums, 1);
          out = Math.ceil(nums[0] ?? 0);
          break;
        case "round":
          ensureArgCount("round", nums, 1);
          out = Math.round(nums[0] ?? 0);
          break;
        case "min":
          ensureArgCount("min", nums, 1, 32);
          out = Math.min(...nums);
          break;
        case "max":
          ensureArgCount("max", nums, 1, 32);
          out = Math.max(...nums);
          break;
        case "clamp":
          ensureArgCount("clamp", nums, 3);
          out = Math.min(Math.max(nums[0] ?? 0, nums[1] ?? 0), nums[2] ?? 0);
          break;
        case "hypot":
          ensureArgCount("hypot", nums, 1, 16);
          out = Math.hypot(...nums);
          break;
        default:
          throw new Error(`Unknown function "${ast.name}"`);
      }
      if (!Number.isFinite(out)) {
        throw new RangeError(`Function "${ast.name}" produced non-finite value`);
      }
      return out;
    }
  }
}

export interface EvaluableVariableDef {
  readonly value: number | boolean | string;
  readonly unit?: "mm" | "cm" | "m" | "in" | "deg" | "rad" | "scalar" | "count" | "none";
  readonly min?: number;
  readonly max?: number;
}

// Explicit angles and evaluated angular references are already in degrees.
// A bare product/quotient is a single radian quantity, not radians per factor.
const DEGREE_RESULTS = new Set(["deg", "asin", "acos", "atan", "atan2"]);
const ANGLE_PRESERVING = new Set(["abs", "min", "max", "clamp", "hypot"]);
const ANGLE_ARGUMENT = new Set(["sin", "cos", "tan", "rad"]);
const COMPARISONS = new Set(["==", "!=", "<", "<=", ">", ">="]);

// Classify the result, not just the presence of an angle below it. Ratios,
// comparisons and trig calls consume angles without returning an angle.
function angleResult(ast: ExprAst, angles: ReadonlySet<string>): boolean {
  const angle = (node: ExprAst) => angleResult(node, angles);
  switch (ast.kind) {
    case "number": return ast.unit === "rad" || ast.unit === "deg";
    case "boolean": return false;
    case "var": return angles.has(ast.name);
    case "unary": return ast.op !== "!" && angle(ast.operand);
    case "ternary": return angle(ast.consequent) || angle(ast.alternate);
    case "binary":
      if (ast.op === "/") return angle(ast.left) && !angle(ast.right);
      return ["+", "-", "*", "%"].includes(ast.op) && (angle(ast.left) || angle(ast.right));
    case "call": return DEGREE_RESULTS.has(ast.name) ||
      (ANGLE_PRESERVING.has(ast.name) && ast.args.some(angle));
  }
}

function convertRadExpr(ast: ExprAst, expected: "angle" | "scalar", angles: ReadonlySet<string>): ExprAst {
  const angle = (node: ExprAst) => convertRadExpr(node, "angle", angles);
  const scalar = (node: ExprAst) => convertRadExpr(node, "scalar", angles);
  const deg = (node: ExprAst): ExprAst => ({kind:"call", name:"deg", args:[node]});
  const angular = expected === "angle";
  const convert = angular ? angle : scalar;
  const mismatch = () => { throw new RangeError("DIMENSION_MISMATCH: invalid angular expression"); };

  switch (ast.kind) {
    case "number": case "var":
      if (angleResult(ast, angles)) {
        if (!angular) mismatch();
        return ast;
      }
      return angular ? deg(ast) : ast;
    case "boolean": return ast;
    case "unary": return {...ast, operand:ast.op === "!" ? scalar(ast.operand) : convert(ast.operand)};
    case "ternary": return {...ast, test:scalar(ast.test),
      consequent:convert(ast.consequent), alternate:convert(ast.alternate)};
    case "call": {
      if (DEGREE_RESULTS.has(ast.name)) {
        if (!angular) mismatch();
        return {...ast, args:ast.args.map(scalar)};
      }
      if (ANGLE_PRESERVING.has(ast.name)) return {...ast, args:ast.args.map(convert)};
      const call = {...ast, args:ast.args.map(ANGLE_ARGUMENT.has(ast.name) ? angle : scalar)};
      return angular ? deg(call) : call;
    }
    case "binary": {
      const {op,left,right} = ast;
      if (op === "+" || op === "-" || op === "%") return {...ast,left:convert(left),right:convert(right)};
      if (angular && op === "/") {
        if (angleResult(right, angles)) mismatch();
        return {...ast,left:angle(left),right:scalar(right)};
      }
      if (angular && op === "*") {
        const a = angleResult(left, angles), b = angleResult(right, angles);
        if (a && b) mismatch();
        if (a) return {...ast,left:angle(left),right:scalar(right)};
        if (b) return {...ast,left:scalar(left),right:angle(right)};
        return deg({...ast,left:scalar(left),right:scalar(right)});
      }
      if (op === "/" || COMPARISONS.has(op)) {
        const operand = angleResult(left, angles) || angleResult(right, angles) ? angle : scalar;
        return {...ast,left:operand(left),right:operand(right)};
      }
      const expr = {...ast,left:scalar(left),right:scalar(right)};
      return angular ? deg(expr) : expr;
    }
  }
}

export function hasInvalidBounds({ min, max }: Pick<EvaluableVariableDef, "min" | "max">): boolean {
  return (min !== undefined && !Number.isFinite(min)) ||
    (max !== undefined && !Number.isFinite(max)) ||
    (min !== undefined && max !== undefined && min > max);
}

export function evaluateVariables(
  variables: Readonly<Record<string, EvaluableVariableDef>>,
): VariableEvalResult {
  const diagnostics: ExpressionDiagnostic[] = [];
  const parsed = new Map<string, ExprAst>();
  const rawValues = new Map<string, CadScalarValue>();
  const deps = new Map<string, string[]>();

  for (const [name, def] of Object.entries(variables)) {
    if (hasInvalidBounds(def)) {
      diagnostics.push({ code: "VAR_OUT_OF_RANGE", message: `Variable "${name}" has invalid bounds`, variable: name });
    }
    if (typeof def.value === "number") {
      if (!Number.isFinite(def.value)) {
        diagnostics.push({
          code: "EXPR_NON_FINITE",
          message: `Variable "$${name}" has non-finite numeric value`,
          variable: name,
        });
        continue;
      }
      const scaled =
        def.unit !== undefined && isCadLengthUnit(def.unit)
          ? def.value * LENGTH_UNIT_TO_MM[def.unit]
          : def.unit === "rad"
            ? (def.value * 180) / Math.PI
            : def.value;
      if (!Number.isFinite(scaled)) {
        diagnostics.push({ code: "EXPR_NON_FINITE", message: "Variable unit conversion overflow", variable: name });
        continue;
      }
      rawValues.set(name, scaled);
      deps.set(name, []);
    } else if (typeof def.value === "boolean") {
      rawValues.set(name, def.value);
      deps.set(name, []);
    } else {
      const trimmed = def.value.trim();
      const exprText = trimmed.startsWith("=") ? trimmed.slice(1).trim() : trimmed;
      try {
        const ast = parseExpression(exprText);
        parsed.set(name, ast);
        deps.set(name, [...collectExpressionVars(ast)]);
      } catch (err) {
        diagnostics.push({
          code: "EXPR_SYNTAX_ERROR",
          message: `Variable "$${name}" expression syntax error: ${err instanceof Error ? err.message : String(err)}`,
          variable: name,
          expression: def.value,
        });
        deps.set(name, []);
      }
    }
  }

  // Kahn / DFS topological sort with cycle detection
  const state = new Map<string, 0 | 1 | 2>();
  const order: string[] = [];
  const cyclic = new Set<string>();

  const visit = (name: string, stack: string[]): void => {
    const st = state.get(name) ?? 0;
    if (st === 2) return;
    if (st === 1) {
      const idx = stack.indexOf(name);
      const cycle = idx >= 0 ? stack.slice(idx).concat(name) : [name];
      for (const c of cycle) cyclic.add(c);
      diagnostics.push({
        code: "EXPR_CYCLE",
        message: `Circular variable dependency detected: ${cycle.map((v) => `$${v}`).join(" -> ")}`,
        variable: name,
      });
      return;
    }
    state.set(name, 1);
    stack.push(name);
    for (const d of deps.get(name) ?? []) {
      if (Object.hasOwn(variables, d)) {
        visit(d, stack);
      }
    }
    stack.pop();
    state.set(name, 2);
    order.push(name);
  };

  for (const name of Object.keys(variables)) {
    visit(name, []);
  }

  const values: Record<string, CadScalarValue> = {};
  const numericMm: Record<string, number> = {};

  const angles = new Set<string>();
  for (const name of order) {
    if (cyclic.has(name)) continue;
    const def = variables[name];
    if (def === undefined) continue;
    if (def.unit === "rad" || def.unit === "deg") angles.add(name);
    if (rawValues.has(name)) {
      const val = rawValues.get(name);
      if (val !== undefined) {
        values[name] = val;
        if (typeof val === "number") numericMm[name] = val;
      }
    } else {
      const ast = parsed.get(name);
      if (!ast) continue;
      try {
        if (!def.unit && angleResult(ast, angles)) angles.add(name);
        const val = evaluateExpressionAst(def.unit === "rad" ? convertRadExpr(ast, "angle", angles) : ast, values);
        values[name] = val;
        if (typeof val === "number") numericMm[name] = val;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code: ExpressionDiagnostic["code"] = msg.startsWith("Undefined variable")
          ? "EXPR_UNDEFINED_VAR"
          : msg.includes("Division by zero") || msg.includes("Modulo by zero")
            ? "EXPR_DIV_ZERO"
            : msg.startsWith("Unknown function")
              ? "EXPR_UNKNOWN_FN"
              : msg.includes("non-finite") || msg.includes("Non-finite")
                ? "EXPR_NON_FINITE"
                : "EXPR_TYPE_ERROR";
        diagnostics.push({
          code,
          message: `Variable "$${name}": ${msg}`,
          variable: name,
          expression: String(def.value),
        });
      }
    }

    const finalVal = values[name];
    if (typeof finalVal === "number" && !hasInvalidBounds(def)) {
      const boundScale = def.unit !== undefined && isCadLengthUnit(def.unit)
        ? LENGTH_UNIT_TO_MM[def.unit] : def.unit === "rad" ? 180 / Math.PI : 1;
      const minVal = def.min === undefined ? undefined : def.min * boundScale;
      const maxVal = def.max === undefined ? undefined : def.max * boundScale;
      if ((minVal !== undefined && !Number.isFinite(minVal)) ||
          (maxVal !== undefined && !Number.isFinite(maxVal))) {
        diagnostics.push({
          code: "VAR_OUT_OF_RANGE",
          message: `Variable "${name}" has invalid bounds`,
          variable: name,
        });
      } else if (minVal !== undefined && finalVal < minVal - 1e-9) {
        diagnostics.push({
          code: "VAR_OUT_OF_RANGE",
          message: `Variable "$${name}" = ${finalVal} is below minimum ${minVal}`,
          variable: name,
        });
      } else if (maxVal !== undefined && finalVal > maxVal + 1e-9) {
        diagnostics.push({
          code: "VAR_OUT_OF_RANGE",
          message: `Variable "$${name}" = ${finalVal} exceeds maximum ${maxVal}`,
          variable: name,
        });
      }
    }
  }

  return { values, numericMm, order, diagnostics };
}

export function resolveNumericParam(
  value: number | string,
  env: Readonly<Record<string, CadScalarValue>>,
  defaultUnit: "mm" | "cm" | "m" | "in" | "deg" | "rad" = "mm",
): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new RangeError(`Non-finite numeric parameter: ${String(value)}`);
    }
    const converted = isCadLengthUnit(defaultUnit) ? value * LENGTH_UNIT_TO_MM[defaultUnit]
      : defaultUnit === "rad" ? (value * 180) / Math.PI : value;
    if (!Number.isFinite(converted)) throw new RangeError("Numeric parameter conversion overflow");
    return converted;
  }
  const ast = parseExpression(value);
  const res = evaluateExpressionAst(ast, env);
  if (typeof res !== "number" || !Number.isFinite(res)) {
    throw new TypeError(`Expression "${value}" did not evaluate to a finite number (got ${String(res)})`);
  }
  return res;
}

const TRIG_OR_SCALAR_FNS = new Set([
  "sin",
  "cos",
  "tan",
  "asin",
  "acos",
  "atan",
  "atan2",
  "deg",
  "rad",
  "pi",
]);

export type ExpressionSlot = "length" | "angular" | "dimensionless" | "direction";

// Bare literals adopt the surrounding units in sums, but are multipliers in products.
export function inferExpressionDimensions(
  expressions: readonly [ExprAst, ExpressionSlot][],
  variables: Readonly<Record<string, EvaluableVariableDef>>,
  strictProducts: boolean,
): Set<string> {
  type Slot = ExpressionSlot;
  const known = new Map<string, Slot>();
  const definitions = new Map<string, ExprAst>();
  const radianDefinitions: ExprAst[] = [];
  const scalar = "dimensionless";
  for (const [name, def] of Object.entries(variables)) {
    if (def.unit) known.set(name, isCadLengthUnit(def.unit) ? "length"
      : def.unit === "deg" || def.unit === "rad" ? "angular" : scalar);
    if (typeof def.value === "boolean") known.set(name, scalar);
    if (typeof def.value === "string") {
      const ast = parseExpression(def.value.trim().replace(/^=/, ""));
      if (def.unit === "rad") radianDefinitions.push(ast);
      else definitions.set(name, ast);
    }
  }

  function conflict(name: string): never {
    throw new RangeError("AMBIGUOUS_VARIABLE_DIMENSION: $" + name);
  }
  function bind(name: string, slot: Slot) {
    const before = known.get(name);
    if (before && before !== slot) conflict(name);
    if (!before) known.set(name, slot);
  }
  function literalSlot(unit: string): Slot {
    return isCadLengthUnit(unit) ? "length" : unit === "deg" || unit === "rad" ? "angular" : scalar;
  }
  function result(ast: ExprAst): Slot | undefined {
    switch (ast.kind) {
      case "var": return known.get(ast.name);
      case "number": return ast.unit === undefined ? undefined : literalSlot(ast.unit);
      case "boolean": return scalar;
      case "unary": return ast.op === "!" ? scalar : result(ast.operand);
      case "ternary": return result(ast.consequent) ?? result(ast.alternate);
      case "call": return DEGREE_RESULTS.has(ast.name) ? "angular"
        : TRIG_OR_SCALAR_FNS.has(ast.name) ? scalar : ast.args.map(result).find(Boolean);
      case "binary": {
        const a = result(ast.left), b = result(ast.right);
        switch (ast.op) {
          case "+": case "-": case "%": return a ?? b;
          case "*": return a === "length" || b === "length" ? "length"
            : a === scalar ? b : b === scalar ? a : undefined;
          case "/": return b === "length" || (a === "angular" && b === "angular") ? scalar : a === scalar ? scalar
            : ast.right.kind === "number" || b === scalar ? a : undefined;
          case "^": return a;
          default: return scalar;
        }
      }
    }
  }
  let unresolved: string | undefined;
  let defaultRatios = false;
  function check(ast: ExprAst, expected: Slot): void {
    switch (ast.kind) {
      case "var": return bind(ast.name, expected);
      case "boolean": return;
      case "number":
        if (ast.unit !== undefined && literalSlot(ast.unit) !== expected) {
          throw new RangeError("DIMENSION_MISMATCH: " + ast.value + ast.unit + " in " + expected + " slot");
        }
        return;
      case "unary": return check(ast.operand, ast.op === "!" ? scalar : expected);
      case "ternary":
        check(ast.test, scalar);
        check(ast.consequent, expected);
        return check(ast.alternate, expected);
      case "call": {
        if (DEGREE_RESULTS.has(ast.name) && expected !== "angular") {
          throw new RangeError("DIMENSION_MISMATCH: angle in " + expected + " slot");
        }
        const slot = ["sin","cos","tan","rad"].includes(ast.name) ? "angular"
          : TRIG_OR_SCALAR_FNS.has(ast.name) ? scalar : expected;
        for (const arg of ast.args) check(arg, slot);
        return;
      }
      case "binary": {
        const {left, right, op} = ast;
        // Sums, differences and remainders require the same dimension on both sides.
        let l: Slot = expected, r: Slot = expected;
        if (op === "*" && expected === "length") {
          const a = result(left), b = result(right);
          if (a === "length" && b === "length") {
            const name = collectExpressionVars(ast).values().next().value;
            if (name) conflict(name);
            throw new RangeError("Cannot multiply two lengths");
          }
          if (a === scalar && b === scalar) throw new RangeError("DIMENSION_MISMATCH: scalar product is not a length");
          if (a === "length" || b === scalar) r = scalar;
          else if (b === "length" || a === scalar) l = scalar;
          else if (right.kind === "number" && !right.unit) r = scalar;
          else if (left.kind === "number" && !left.unit) l = scalar;
          else {
            unresolved ??= collectExpressionVars(ast).values().next().value;
            return;
          }
        } else if (op === "*" && expected === "angular") {
          if (result(right) === "angular" || result(left) === scalar) l = scalar;
          else r = scalar;
        } else if (op === "/" && (expected === "length" || expected === "angular")) {
          r = scalar;
        } else if ((op === "/" && expected === scalar) || ["==","!=","<",">","<=",">="].includes(op)) {
          // A ratio or comparison relates its operands, not their result.
          const common = result(left) ?? result(right) ?? (defaultRatios ? scalar : undefined);
          if (!common) return;
          l = r = common;
        } else if (op === "^") {
          r = scalar;
          if (expected === "length" && !(right.kind === "number" && right.value === 1 && !right.unit)) {
            const name = collectExpressionVars(ast).values().next().value;
            if (name) conflict(name);
            throw new RangeError("Invalid length exponent");
          }
        } else if (op === "&&" || op === "||") l = r = scalar;
        check(left, l);
        check(right, r);
      }
    }
  }
  // No recursive alias expansion: each productive pass fixes at least one new variable.
  let previous: number;
  do {
    previous = known.size;
    unresolved = undefined;
    for (const [ast, slot] of expressions) check(ast, slot);
    for (const [name, ast] of definitions) {
      const slot = known.get(name) ?? result(ast);
      if (slot) {
        bind(name, slot);
        check(ast, slot);
      }
    }
    if (known.size !== previous) continue;
    // Check the same normalized slots as evaluation, after resolving angular
    // aliases. A scalar ratio can be on either side of a bare radian product.
    if (radianDefinitions.length) {
      const angles = new Set<string>();
      for (const [name, slot] of known) if (slot === "angular") angles.add(name);
      for (const ast of radianDefinitions) check(convertRadExpr(ast, "angle", angles), "angular");
      if (known.size !== previous) continue;
    }
    // Defer the scalar default until all independent evidence for length ratios is known.
    if (defaultRatios) break;
    defaultRatios = true;
  } while (true);
  if (strictProducts && unresolved) conflict(unresolved);
  return new Set(Object.keys(variables).filter(name => !known.has(name) || known.get(name) === "length"));
}

function formatCleanNumber(value: number): string {
  if (Object.is(value, -0)) return "0";
  const rounded = Number(value.toPrecision(15));
  return String(rounded);
}

export function formatExpressionAst(ast: ExprAst): string {
  switch (ast.kind) {
    case "number":
      return ast.unit !== undefined ? `${formatCleanNumber(ast.value)}${ast.unit}` : formatCleanNumber(ast.value);
    case "boolean":
      return ast.value ? "true" : "false";
    case "var":
      return `$${ast.name}`;
    case "unary": {
      const inner = formatExpressionAst(ast.operand);
      const wrap = ast.operand.kind === "binary" || ast.operand.kind === "ternary";
      return wrap ? `${ast.op}(${inner})` : `${ast.op}${inner}`;
    }
    case "binary":
      return `(${formatExpressionAst(ast.left)} ${ast.op} ${formatExpressionAst(ast.right)})`;
    case "ternary":
      return `(${formatExpressionAst(ast.test)} ? ${formatExpressionAst(ast.consequent)} : ${formatExpressionAst(ast.alternate)})`;
    case "call": {
      // The parentheses of a single-argument call already delimit its expression.
      // Don't spend another level of the parser's nesting budget on grouping it.
      const arg = ast.args[0];
      if (ast.args.length === 1 && (arg?.kind === "binary" || arg?.kind === "ternary")) {
        return ast.name + formatExpressionAst(arg);
      }
      return `${ast.name}(${ast.args.map(formatExpressionAst).join(", ")})`;
    }
  }
}

export function isLengthBearingAst(ast: ExprAst, lengthVars: ReadonlySet<string>): boolean {
  switch (ast.kind) {
    case "number":
      return ast.unit !== undefined && isCadLengthUnit(ast.unit);
    case "boolean":
      return false;
    case "var":
      return lengthVars.has(ast.name);
    case "unary":
      return ast.op !== "!" && isLengthBearingAst(ast.operand, lengthVars);
    case "binary":
      if (ast.op === "==" || ast.op === "!=" || ast.op === "<" || ast.op === "<=" || ast.op === ">" || ast.op === ">=" || ast.op === "&&" || ast.op === "||") {
        return false;
      }
      if (ast.op === "/") return isLengthBearingAst(ast.left, lengthVars) && !isLengthBearingAst(ast.right, lengthVars);
      return isLengthBearingAst(ast.left, lengthVars) || isLengthBearingAst(ast.right, lengthVars);
    case "ternary":
      return isLengthBearingAst(ast.consequent, lengthVars) || isLengthBearingAst(ast.alternate, lengthVars);
    case "call":
      if (TRIG_OR_SCALAR_FNS.has(ast.name)) return false;
      return ast.args.some((arg) => isLengthBearingAst(arg, lengthVars));
  }
}

function scaleAstNode(
  ast: ExprAst,
  factor: number,
  lengthVars: ReadonlySet<string>,
  expectLength: boolean,
): { node: ExprAst; changed: boolean } {
  switch (ast.kind) {
    case "number":
      if (ast.unit !== undefined || !expectLength) {
        return { node: ast, changed: false };
      }
      return { node: { kind: "number", value: ast.value * factor }, changed: true };
    case "boolean":
    case "var":
      return { node: ast, changed: false };
    case "unary": {
      const nextExpect = ast.op === "!" ? false : expectLength;
      const inner = scaleAstNode(ast.operand, factor, lengthVars, nextExpect);
      return inner.changed
        ? { node: { kind: "unary", op: ast.op, operand: inner.node }, changed: true }
        : { node: ast, changed: false };
    }
    case "binary": {
      if (ast.op === "+" || ast.op === "-" || ast.op === "%") {
        const l = scaleAstNode(ast.left, factor, lengthVars, expectLength);
        const r = scaleAstNode(ast.right, factor, lengthVars, expectLength);
        return l.changed || r.changed
          ? { node: { kind: "binary", op: ast.op, left: l.node, right: r.node }, changed: true }
          : { node: ast, changed: false };
      }
      if (ast.op === "==" || ast.op === "!=" || ast.op === "<" || ast.op === "<=" || ast.op === ">" || ast.op === ">=") {
        const compareLength = isLengthBearingAst(ast.left, lengthVars) || isLengthBearingAst(ast.right, lengthVars);
        const l = scaleAstNode(ast.left, factor, lengthVars, compareLength);
        const r = scaleAstNode(ast.right, factor, lengthVars, compareLength);
        return l.changed || r.changed
          ? { node: { kind: "binary", op: ast.op, left: l.node, right: r.node }, changed: true }
          : { node: ast, changed: false };
      }
      if (ast.op === "&&" || ast.op === "||") {
        const l = scaleAstNode(ast.left, factor, lengthVars, false);
        const r = scaleAstNode(ast.right, factor, lengthVars, false);
        return l.changed || r.changed
          ? { node: { kind: "binary", op: ast.op, left: l.node, right: r.node }, changed: true }
          : { node: ast, changed: false };
      }
      // Even a scalar multiplier can contain lengths, e.g. w * ((w + 1) / w).
      const leftIsLen = isLengthBearingAst(ast.left, lengthVars);
      const rightIsLen = isLengthBearingAst(ast.right, lengthVars);
      const ratio = ast.op === "/" && !expectLength && (leftIsLen || rightIsLen);
      const left = scaleAstNode(ast.left, factor, lengthVars, ratio || leftIsLen);
      const right = scaleAstNode(ast.right, factor, lengthVars, ratio || rightIsLen);
      const changed = left.changed || right.changed;
      const node = changed ? { ...ast, left:left.node, right:right.node } : ast;
      if (expectLength && !leftIsLen && !rightIsLen) {
        return {
          node: { kind: "binary", op: "*", left: node, right: { kind: "number", value: factor } },
          changed: true,
        };
      }
      return { node, changed };
    }
    case "ternary": {
      const test = scaleAstNode(ast.test, factor, lengthVars, false);
      const consequent = scaleAstNode(ast.consequent, factor, lengthVars, expectLength);
      const alternate = scaleAstNode(ast.alternate, factor, lengthVars, expectLength);
      return test.changed || consequent.changed || alternate.changed
        ? {
            node: {
              kind: "ternary",
              test: test.node,
              consequent: consequent.node,
              alternate: alternate.node,
            },
            changed: true,
          }
        : { node: ast, changed: false };
    }
    case "call": {
      const scalarCall = TRIG_OR_SCALAR_FNS.has(ast.name) || ast.name === "sqrt";
      const argExpectLength = scalarCall ? false : expectLength;
      let anyChanged = false;
      const args = ast.args.map((arg) => {
        const res = scaleAstNode(arg, factor, lengthVars, argExpectLength);
        if (res.changed) anyChanged = true;
        return res.node;
      });
      const callNode: ExprAst = anyChanged ? { kind: "call", name: ast.name, args } : ast;
      if (scalarCall && expectLength && !isLengthBearingAst(ast, lengthVars)) {
        return {
          node: { kind: "binary", op: "*", left: callNode, right: { kind: "number", value: factor } },
          changed: true,
        };
      }
      return { node: callNode, changed: anyChanged };
    }
  }
}

export function scaleLengthExpression(
  expr: string,
  factor: number,
  lengthVars: ReadonlySet<string> = new Set(),
  expectLength = true,
): string {
  if (Math.abs(factor - 1) < 1e-12) return expr;
  const trimmed = expr.trim();
  const hasLeadingEq = trimmed.startsWith("=");
  const body = hasLeadingEq ? trimmed.slice(1).trim() : trimmed;
  let ast: ExprAst;
  try {
    ast = parseExpression(body);
  } catch {
    return expr;
  }
  const res = scaleAstNode(ast, factor, lengthVars, expectLength);
  if (!res.changed) return expr;
  const formatted = formatExpressionAst(res.node);
  return hasLeadingEq ? `=${formatted}` : formatted;
}

export function isProbablyScalarOnlyExpression(expr: string): boolean {
  const trimmed = expr.trim();
  const body = trimmed.startsWith("=") ? trimmed.slice(1).trim() : trimmed;
  let ast: ExprAst;
  try {
    ast = parseExpression(body);
  } catch {
    return true;
  }
  if (ast.kind === "boolean") return true;
  if (ast.kind === "call" && TRIG_OR_SCALAR_FNS.has(ast.name)) return true;
  if (
    ast.kind === "binary" &&
    (ast.op === "==" || ast.op === "!=" || ast.op === "<" || ast.op === "<=" || ast.op === ">" || ast.op === ">=" || ast.op === "&&" || ast.op === "||")
  ) {
    return true;
  }
  return false;
}
