import { LOCALES_DATA } from "./locales-data.js";
import type { CadLocale } from "./types.js";

export const SUPPORTED_CAD_LOCALES: readonly CadLocale[] = [
  "en",
  "zh-CN",
  "zh-TW",
  "ja",
  "fr",
  "es",
  "pt-BR",
  "cs",
  "id",
] as const;

let fallbackLocale: CadLocale = "en";
let hostLocale: (() => string) | undefined;

// The standalone CAD library has no host dependency. The worker binds the live
// getter once; every lookup then observes the locale for the current host RPC.
export function bindCadLocaleProvider(provider: (() => string) | undefined): void {
  hostLocale = provider;
}

export function normalizeCadLocale(raw?: string): CadLocale {
  if (!raw || typeof raw !== "string") return getCadLocale();
  const cleaned = raw.trim().replace(/_/g, "-");
  if ((SUPPORTED_CAD_LOCALES as readonly string[]).includes(cleaned)) {
    return cleaned as CadLocale;
  }
  const lower = cleaned.toLowerCase();
  if (lower.startsWith("zh-tw") || lower.startsWith("zh-hk") || lower.startsWith("zh-hant")) {
    return "zh-TW";
  }
  if (lower.startsWith("zh")) return "zh-CN";
  if (lower.startsWith("ja")) return "ja";
  if (lower.startsWith("fr")) return "fr";
  if (lower.startsWith("es")) return "es";
  if (lower.startsWith("pt")) return "pt-BR";
  if (lower.startsWith("cs")) return "cs";
  if (lower.startsWith("id")) return "id";
  return "en";
}

export function setCadLocale(locale: string): CadLocale {
  fallbackLocale = normalizeCadLocale(locale);
  return fallbackLocale;
}

export function getCadLocale(): CadLocale {
  const value = hostLocale?.();
  return value ? normalizeCadLocale(value) : fallbackLocale;
}

export function tCad(
  key: string,
  params?: Record<string, string | number>,
  locale?: string,
): string {
  const target = normalizeCadLocale(locale);
  const dict = LOCALES_DATA[target] ?? LOCALES_DATA.en;
  const fallbackDict = LOCALES_DATA.en;
  let template = dict[key] ?? fallbackDict[key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      template = template.replaceAll(`{${k}}`, String(v));
    }
  }
  return template;
}

export function getCadLocaleKeys(locale: CadLocale = "en"): string[] {
  return Object.keys(LOCALES_DATA[locale] ?? {}).sort();
}
