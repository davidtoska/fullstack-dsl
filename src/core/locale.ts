import { own } from "./naming.ts";

/**
 * Localization primitives.
 *
 * All user-facing strings in the DSL accept either a single string (for
 * single-locale apps) or a locale map (`{ en: "...", nb: "..." }`).
 * Generators project this into the target platform's i18n mechanism.
 */

export type LocaleCode = "en" | "nb" | "nn" | "sv" | "da" | "de" | "fr" | "es" | (string & {});

export type LocalizedText = string | Readonly<Record<string, string>>;

export interface I18nConfig {
  readonly defaultLocale: LocaleCode;
  readonly supportedLocales: readonly LocaleCode[];
  readonly fallbackLocale?: LocaleCode;
  readonly defaultCurrency?: string;
  readonly defaultTimezone?: string;
}

export function text(en: string, translations?: Readonly<Record<string, string>>): LocalizedText {
  if (!translations) {
    return en;
  }
  return { en, ...translations };
}

export function resolveText(value: LocalizedText, locale: string, fallback = "en"): string {
  if (typeof value === "string") {
    return value;
  }
  const direct = own(value, locale);
  if (direct !== undefined) {
    return direct;
  }
  const fb = own(value, fallback);
  if (fb !== undefined) {
    return fb;
  }
  const first = Object.values(value)[0];
  return first ?? "";
}
