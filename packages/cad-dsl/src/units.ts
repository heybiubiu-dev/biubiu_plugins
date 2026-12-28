export type CadLengthUnit = "mm" | "cm" | "m" | "in";
export type CadAngleUnit = "deg" | "rad";

export function isCadVariableUnit(unit: string): unit is CadLengthUnit | CadAngleUnit | "scalar" | "count" | "none" {
  return isCadLengthUnit(unit) || unit === "deg" || unit === "rad"
    || unit === "scalar" || unit === "count" || unit === "none";
}

export const LENGTH_UNIT_TO_MM: Readonly<Record<CadLengthUnit, number>> = {
  mm: 1,
  cm: 10,
  m: 1000,
  in: 25.4,
};

export const SUPPORTED_LENGTH_UNITS: readonly CadLengthUnit[] = ["mm", "cm", "m", "in"];

export interface NormalizedUnitValue {
  readonly valueMm: number;
  readonly originalValue: number;
  readonly originalUnit: CadLengthUnit;
}

export type CadQuantityInput = number | `${number}${CadLengthUnit}` | string;

const LENGTH_QUANTITY_RE = /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(mm|cm|m|in)?\s*$/i;
const ANGLE_QUANTITY_RE = /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(deg|rad)?\s*$/i;
const SCALE_RATIO_RE = /^\s*(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)\s*$/;

export function isCadLengthUnit(value: string): value is CadLengthUnit {
  return value === "mm" || value === "cm" || value === "m" || value === "in";
}

export function toMillimeters(value: number, unit: CadLengthUnit = "mm"): number {
  if (!Number.isFinite(value)) {
    throw new RangeError(`Cannot convert non-finite length value: ${String(value)}`);
  }
  const factor = LENGTH_UNIT_TO_MM[unit];
  if (factor === undefined) {
    throw new RangeError(`Unsupported length unit: ${String(unit)}`);
  }
  const mm = value * factor;
  if (!Number.isFinite(mm)) throw new RangeError("Length conversion overflow");
  return mm;
}

export function fromMillimeters(valueMm: number, targetUnit: CadLengthUnit): number {
  if (!Number.isFinite(valueMm)) {
    throw new RangeError(`Cannot convert non-finite mm value: ${String(valueMm)}`);
  }
  const factor = LENGTH_UNIT_TO_MM[targetUnit];
  if (factor === undefined) {
    throw new RangeError(`Unsupported length unit: ${String(targetUnit)}`);
  }
  return valueMm / factor;
}

export function convertLength(value: number, from: CadLengthUnit, to: CadLengthUnit): number {
  if (from === to) {
    if (!Number.isFinite(value)) {
      throw new RangeError(`Cannot convert non-finite length value: ${String(value)}`);
    }
    return value;
  }
  return fromMillimeters(toMillimeters(value, from), to);
}

export function normalizeUnitValue(
  input: number | string,
  defaultUnit: CadLengthUnit = "mm",
): NormalizedUnitValue {
  if (typeof input === "number") {
    return {
      valueMm: toMillimeters(input, defaultUnit),
      originalValue: input,
      originalUnit: defaultUnit,
    };
  }
  const match = LENGTH_QUANTITY_RE.exec(input);
  if (!match) {
    throw new SyntaxError(`Invalid length quantity: "${input}"`);
  }
  const rawNum = Number(match[1]);
  const rawUnit = match[2]?.toLowerCase();
  const unit: CadLengthUnit =
    rawUnit === undefined ? defaultUnit : isCadLengthUnit(rawUnit) ? rawUnit : defaultUnit;
  return {
    valueMm: toMillimeters(rawNum, unit),
    originalValue: rawNum,
    originalUnit: unit,
  };
}

export function normalizeAngleDeg(input: number | string, defaultUnit: CadAngleUnit = "deg"): number {
  if (typeof input === "number") {
    if (!Number.isFinite(input)) {
      throw new RangeError(`Cannot normalize non-finite angle: ${String(input)}`);
    }
    const deg = defaultUnit === "rad" ? (input * 180) / Math.PI : input;
    if (!Number.isFinite(deg)) throw new RangeError("Angle conversion overflow");
    return deg;
  }
  const match = ANGLE_QUANTITY_RE.exec(input);
  if (!match) {
    throw new SyntaxError(`Invalid angle quantity: "${input}"`);
  }
  const rawNum = Number(match[1]);
  const unit = match[2]?.toLowerCase() ?? defaultUnit;
  return normalizeAngleDeg(rawNum, unit === "rad" ? "rad" : "deg");
}

export function parseScaleRatio(scale: number | string): number {
  if (typeof scale === "number") {
    if (!Number.isFinite(scale) || scale <= 0) {
      throw new RangeError(`Scale ratio must be a positive finite number, got ${String(scale)}`);
    }
    return scale;
  }
  const ratioMatch = SCALE_RATIO_RE.exec(scale);
  if (ratioMatch) {
    const num = Number(ratioMatch[1]);
    const den = Number(ratioMatch[2]);
    if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) {
      throw new RangeError(`Scale ratio components must be positive, got "${scale}"`);
    }
    return num / den;
  }
  const numeric = Number(scale.trim());
  if (Number.isFinite(numeric) && numeric > 0) {
    return numeric;
  }
  throw new SyntaxError(`Invalid scale ratio: "${scale}"`);
}

export function formatScaleRatio(scale: number): string {
  if (!Number.isFinite(scale) || scale <= 0) {
    return "1:1";
  }
  if (Math.abs(scale - 1) < 1e-6) return "1:1";
  if (scale < 1) {
    const inv = 1 / scale;
    const rounded = Math.round(inv);
    if (Math.abs(inv - rounded) < 1e-3) return `1:${rounded}`;
    return `1:${inv.toFixed(2)}`;
  }
  const rounded = Math.round(scale);
  if (Math.abs(scale - rounded) < 1e-3) return `${rounded}:1`;
  return `${scale.toFixed(2)}:1`;
}

export const STANDARD_ISO_SCALES: readonly number[] = [
  10, 5, 2, 1, 0.5, 0.2, 0.1, 0.05, 0.02, 0.01, 0.005, 0.002, 0.001,
];

export function recommendStandardScale(maxRequiredScale: number): number {
  if (!Number.isFinite(maxRequiredScale) || maxRequiredScale <= 0) {
    return 1;
  }
  for (const s of STANDARD_ISO_SCALES) {
    if (s <= maxRequiredScale + 1e-9) {
      return s;
    }
  }
  return STANDARD_ISO_SCALES[STANDARD_ISO_SCALES.length - 1] ?? 0.001;
}
