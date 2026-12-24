import { own } from "./naming.ts";
import type { LocalizedText } from "../../../src/core/locale.ts";

export type { LocaleCode, LocalizedText, I18nConfig } from "../../../src/core/locale.ts";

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
