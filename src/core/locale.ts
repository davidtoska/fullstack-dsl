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
