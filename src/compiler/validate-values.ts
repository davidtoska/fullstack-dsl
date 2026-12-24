import { error, warning, type Diagnostic } from "../core/diagnostics.ts";
import type { FieldDef, STRING_FORMATS, TypeDescriptor } from "../core/types.ts";
import type { AppSpec } from "../dsl/level-1-spec/app.ts";
import { CLOCK, isDay } from "./value-types.ts";

/**
 * Validation pass for values that cannot be right.
 *
 * The other passes check names: that what is referred to exists, and fits.
 * This one checks the numbers and strings a specification is tuned with: a
 * length below zero, a page size of none, a default outside the limits of its
 * own field, a pattern that is no regular expression, a time zone that does
 * not exist. TypeScript sees `number` and `string` in all of these places and
 * accepts anything; the mistake would surface in a generated schema, or in
 * production.
 *
 * It walks the whole specification rather than a list of known places, so a
 * field map or a setting added to the format later is covered without a change
 * here.
 */

/** Settings that count or measure something, with the smallest value that makes sense. Each is a whole number. */
const SIZES: Readonly<Record<string, number>> = {
  // time
  ttlMinutes: 1,
  accessTokenMinutes: 1,
  refreshTokenDays: 1,
  retentionDays: 1,
  timeoutSeconds: 1,
  cacheTtlSeconds: 1,
  dedupWindowSeconds: 1,
  timestampToleranceSeconds: 0,
  delaySeconds: 0,
  initialDelaySeconds: 0,
  maxDelaySeconds: 0,
  // work
  maxAttempts: 1,
  concurrency: 1,
  // traffic
  defaultPageSize: 1,
  maxPageSize: 1,
  requestsPerMinute: 1,
  burst: 1,
  // sizes of values
  maxLength: 1,
  minLength: 0,
  maxItems: 1,
  minItems: 0,
  maxEntries: 1,
  maxBytes: 1,
  maxSizeBytes: 1,
  padding: 0,
};

const DECIMAL = /^-?\d+(\.\d+)?$/;
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** What a default of a string with a format must look like. Deliberately forgiving: it is to catch what is something else altogether. */
const FORMATS: Readonly<Partial<Record<(typeof STRING_FORMATS)[number], { readonly what: string; readonly fits: (value: string) => boolean }>>> = {
  email: { what: "an email address", fits: (value) => /^[^\s@]+@[^\s@]+$/.test(value) },
  url: { what: "an address such as https://example.com", fits: (value) => URL.canParse(value) },
  uuid: { what: "a UUID", fits: (value) => UUID.test(value) },
};
const CURRENCY = /^[A-Z]{3}$/;

let knownCurrencies: ReadonlySet<string> | undefined;
/** The currency codes this runtime knows, or nothing when it cannot say. */
function currencies(): ReadonlySet<string> | undefined {
  if (knownCurrencies === undefined) {
    try {
      knownCurrencies = new Set(Intl.supportedValuesOf("currency"));
    } catch {
      knownCurrencies = new Set();
    }
  }
  return knownCurrencies.size > 0 ? knownCurrencies : undefined;
}

const MIME_TYPE = /^[a-z0-9][a-z0-9.+-]*\/(\*|[a-z0-9][a-z0-9.+-]*)$/i;
/** A language tag: two or three letters, with optional script and region ("en", "nb-NO", "zh-Hant-TW"). */
const LOCALE = /^[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|\d{3}))?$/;

function isLocale(tag: string): boolean {
  if (!LOCALE.test(tag)) return false;
  try {
    return Intl.getCanonicalLocales(tag).length === 1;
  } catch {
    return false;
  }
}

function isTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function compiles(pattern: string): string | undefined {
  try {
    new RegExp(pattern);
    return undefined;
  } catch (cause) {
    return (cause as Error).message;
  }
}

const isDate = (value: unknown): value is string => typeof value === "string" && isDay(value);

export function checkValues(spec: AppSpec, report: (diagnostic: Diagnostic) => void): void {
  const enums = spec.enums ?? {};

  const checkCurrency = (code: unknown, path: string): void => {
    if (typeof code !== "string") return;
    if (!CURRENCY.test(code)) {
      report(error("INVALID_CURRENCY", path, `"${code}" is not a currency code: three capital letters, such as "NOK".`));
    } else if (currencies()?.has(code) === false) {
      report(warning("UNKNOWN_CURRENCY", path, `"${code}" is not a currency code in use.`, "Check the spelling against ISO 4217."));
    }
  };

  // -------------------------------------------------------------------------
  // Types: limits that are no limits
  // -------------------------------------------------------------------------

  const checkType = (type: TypeDescriptor, path: string): void => {
    switch (type.kind) {
      case "string":
        if (type.pattern !== undefined) {
          const problem = compiles(type.pattern);
          if (problem !== undefined) report(error("INVALID_PATTERN", `${path}.pattern`, `"${type.pattern}" is not a regular expression: ${problem}.`));
        }
        break;
      case "int":
        for (const [name, bound] of [["min", type.min], ["max", type.max]] as const) {
          if (bound !== undefined && !Number.isInteger(bound)) {
            report(error("TYPE_RANGE", `${path}.${name}`, `${name} (${bound}) of a whole number must itself be whole.`));
          }
        }
        break;
      case "decimal":
        if (type.min !== undefined && type.max !== undefined && DECIMAL.test(type.min) && DECIMAL.test(type.max) && Number(type.min) > Number(type.max)) {
          report(error("TYPE_RANGE", path, `min (${type.min}) exceeds max (${type.max}).`));
        }
        break;
      case "date":
        for (const [name, bound] of [["min", type.min], ["max", type.max]] as const) {
          if (bound !== undefined && !isDate(bound)) report(error("TYPE_RANGE", `${path}.${name}`, `${name} "${bound}" is not a day (YYYY-MM-DD) of the calendar.`));
        }
        if (isDate(type.min) && isDate(type.max) && type.min > type.max) {
          report(error("TYPE_RANGE", path, `min (${type.min}) is after max (${type.max}).`));
        }
        break;
      case "money":
        checkCurrency(type.defaultCurrency, `${path}.defaultCurrency`);
        type.allowedCurrencies?.forEach((code, index) => checkCurrency(code, `${path}.allowedCurrencies[${index}]`));
        if (type.defaultCurrency !== undefined && type.allowedCurrencies !== undefined && !type.allowedCurrencies.includes(type.defaultCurrency)) {
          report(
            error(
              "INVALID_CURRENCY",
              `${path}.defaultCurrency`,
              `The default currency "${type.defaultCurrency}" is not among the allowed ones (${type.allowedCurrencies.join(", ")}).`,
            ),
          );
        }
        for (const [name, bound] of [["minMinor", type.minMinor], ["maxMinor", type.maxMinor]] as const) {
          if (bound !== undefined && !Number.isInteger(bound)) {
            report(error("TYPE_RANGE", `${path}.${name}`, `${name} (${bound}) is in minor units and must be whole.`));
          }
        }
        break;
      case "list":
        checkType(type.item, `${path}.item`);
        break;
      case "map":
        checkType(type.value, `${path}.value`);
        break;
      default:
        break;
    }
  };

  // -------------------------------------------------------------------------
  // Defaults: of the field's type, and within the field's own limits
  // -------------------------------------------------------------------------

  const defaultProblem = (type: TypeDescriptor, value: unknown, depth = 0): string | undefined => {
    switch (type.kind) {
      case "string":
      case "text": {
        if (typeof value !== "string") return "must be a string";
        if (type.minLength !== undefined && value.length < type.minLength) return `is shorter than the field's minLength (${type.minLength})`;
        if (type.maxLength !== undefined && value.length > type.maxLength) return `is longer than the field's maxLength (${type.maxLength})`;
        if (type.kind === "string" && type.pattern !== undefined && compiles(type.pattern) === undefined && !new RegExp(type.pattern).test(value)) {
          return `does not match the field's pattern ${type.pattern}`;
        }
        const format = type.kind === "string" && type.format !== undefined ? FORMATS[type.format] : undefined;
        return format !== undefined && !format.fits(value) ? `is not ${format.what}` : undefined;
      }
      case "int":
      case "float":
      case "duration":
        if (typeof value !== "number" || (type.kind === "int" && !Number.isInteger(value))) return type.kind === "int" ? "must be an integer" : "must be a number";
        if (type.min !== undefined && value < type.min) return `is below the field's min (${type.min})`;
        if (type.max !== undefined && value > type.max) return `is above the field's max (${type.max})`;
        return undefined;
      case "bool":
        return typeof value === "boolean" ? undefined : "must be a boolean";
      case "decimal":
        if (typeof value !== "string" || !DECIMAL.test(value)) return 'must be a decimal string such as "25.00"';
        if (type.min !== undefined && DECIMAL.test(type.min) && Number(value) < Number(type.min)) return `is below the field's min (${type.min})`;
        if (type.max !== undefined && DECIMAL.test(type.max) && Number(value) > Number(type.max)) return `is above the field's max (${type.max})`;
        {
          const [whole = "", part = ""] = value.replace("-", "").split(".");
          if (part.length > type.scale) return `has more than the field's ${type.scale} decimals`;
          if (whole.replace(/^0+/, "").length > type.precision - type.scale) return `has more digits than the field's precision (${type.precision}) leaves room for`;
        }
        return undefined;
      case "datetime":
        return typeof value === "string" && ISO_DATETIME.test(value) && isDate(value.slice(0, 10)) && !Number.isNaN(Date.parse(value)) ? undefined : 'must be a moment such as "2026-01-31T12:00:00Z"';
      case "time":
        return typeof value === "string" && CLOCK.test(value) ? undefined : 'must be a time such as "09:30" or "09:30:15"';
      case "ref": {
        // It holds the key of a record, and keys are made by the server unless the entity names its own.
        const target = spec.entities[type.entity];
        const key = target?.primaryKey;
        if (target === undefined || key?.kind === "composite" || depth > 4) return undefined;
        if (key?.kind === "autoincrement") return Number.isInteger(value) ? undefined : "must be the number of a record";
        if (key?.kind === "natural") {
          const field = target.fields[key.field];
          return field !== undefined ? defaultProblem(field.type, value, depth + 1) : undefined;
        }
        return typeof value === "string" && UUID.test(value) ? undefined : "must be the id of a record";
      }
      case "struct": {
        const struct = spec.structs?.[type.structName];
        if (struct === undefined || depth > 4) return undefined;
        if (typeof value !== "object" || value === null || Array.isArray(value)) return `must be an object with the fields of "${type.structName}"`;
        const given = value as Readonly<Record<string, unknown>>;
        const extra = Object.keys(given).find((name) => !Object.hasOwn(struct.fields, name));
        if (extra !== undefined) return `has "${extra}", which is not a field of "${type.structName}"`;
        for (const [name, field] of Object.entries(struct.fields)) {
          const held = given[name];
          if (held === undefined || held === null) {
            if (field.required === true && field.default === undefined) return `lacks "${name}", which "${type.structName}" requires`;
            continue;
          }
          const problem = defaultProblem(field.type, held, depth + 1);
          if (problem !== undefined) return `is wrong at "${name}", which ${problem}`;
        }
        return undefined;
      }
      case "date":
        if (!isDate(value)) return "must be a day of the calendar, as an ISO date (YYYY-MM-DD)";
        if (isDate(type.min) && value < type.min) return `is before the field's min (${type.min})`;
        if (isDate(type.max) && value > type.max) return `is after the field's max (${type.max})`;
        return undefined;
      case "enum": {
        const options = enums[type.enumName]?.values.map((option) => option.value);
        return options && (typeof value !== "string" || !options.includes(value)) ? `must be one of ${options.map((option) => `"${option}"`).join(", ")}` : undefined;
      }
      case "money": {
        const money = value as { readonly amountMinor?: unknown; readonly currency?: unknown };
        if (typeof value !== "object" || typeof money.amountMinor !== "number" || !Number.isInteger(money.amountMinor) || typeof money.currency !== "string") {
          return "must be { amountMinor: integer, currency: string }";
        }
        if (type.minMinor !== undefined && money.amountMinor < type.minMinor) return `is below the field's minMinor (${type.minMinor})`;
        if (type.maxMinor !== undefined && money.amountMinor > type.maxMinor) return `is above the field's maxMinor (${type.maxMinor})`;
        if (type.allowedCurrencies !== undefined && !type.allowedCurrencies.includes(money.currency)) {
          return `is in "${money.currency}", which is not among the field's allowed currencies (${type.allowedCurrencies.join(", ")})`;
        }
        return undefined;
      }
      case "list":
        if (!Array.isArray(value)) return "must be a list";
        if (type.minItems !== undefined && value.length < type.minItems) return `has fewer items than the field's minItems (${type.minItems})`;
        if (type.maxItems !== undefined && value.length > type.maxItems) return `has more items than the field's maxItems (${type.maxItems})`;
        for (const [index, item] of value.entries()) {
          const problem = defaultProblem(type.item, item, depth + 1);
          if (problem !== undefined) return `is wrong at [${index}], which ${problem}`;
        }
        return undefined;
      default:
        return undefined;
    }
  };

  const checkField = (def: FieldDef, path: string): void => {
    checkType(def.type, `${path}.type`);
    if (def.default !== undefined && def.default !== null) {
      const problem = defaultProblem(def.type, def.default);
      if (problem !== undefined) report(error("INVALID_DEFAULT", `${path}.default`, `Default value ${JSON.stringify(def.default)} ${problem}.`));
    }
  };

  // -------------------------------------------------------------------------
  // The walk
  // -------------------------------------------------------------------------

  const visit = (node: Readonly<Record<string, unknown>>, path: string): void => {
    const at = (key: string): string => (path === "" ? key : `${path}.${key}`);

    for (const [key, value] of Object.entries(node)) {
      const smallest = SIZES[key];
      if (smallest !== undefined && typeof value === "number" && (!Number.isInteger(value) || value < smallest)) {
        report(error("INVALID_NUMBER", at(key), `${key} is ${value}; it must be a whole number${smallest > 0 ? ` of at least ${smallest}` : ", zero or more"}.`));
      }
      if ((key === "timezone" || key === "defaultTimezone") && typeof value === "string" && !isTimeZone(value)) {
        report(error("INVALID_TIMEZONE", at(key), `"${value}" is not a time zone.`, 'Use an IANA name such as "Europe/Oslo".'));
      }
      if (key === "acceptMimeTypes" && Array.isArray(value)) {
        value.forEach((mime, index) => {
          if (typeof mime === "string" && !MIME_TYPE.test(mime)) {
            report(error("INVALID_MIME_TYPE", `${at(key)}[${index}]`, `"${mime}" is not a media type such as "application/pdf" or "image/*".`));
          }
        });
      }
    }

    if (node["kind"] === "field" && typeof node["type"] === "object" && node["type"] !== null) {
      checkField(node as unknown as FieldDef, path);
    }
    // The version of an event's schema, the columns a widget takes.
    if (path.startsWith("async.events.") && typeof node["version"] === "number" && (!Number.isInteger(node["version"]) || node["version"] < 1)) {
      report(error("INVALID_NUMBER", at("version"), `version is ${node["version"]}; it must be a whole number of at least 1.`));
    }
    if (typeof node["span"] === "number" && (!Number.isInteger(node["span"]) || node["span"] < 1)) {
      report(error("INVALID_NUMBER", at("span"), `span is ${node["span"]}; it must be a whole number of at least 1.`));
    }
    // Pairs that must agree.
    const pair = (low: string, high: string, message: (a: number, b: number) => string): void => {
      const a = node[low];
      const b = node[high];
      if (typeof a === "number" && typeof b === "number" && a > b) report(error("INVALID_NUMBER", at(low), message(a, b)));
    };
    pair("defaultPageSize", "maxPageSize", (a, b) => `defaultPageSize (${a}) exceeds maxPageSize (${b}).`);
    pair("initialDelaySeconds", "maxDelaySeconds", (a, b) => `initialDelaySeconds (${a}) exceeds maxDelaySeconds (${b}).`);
  };

  const walk = (node: unknown, path: string): void => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${path}[${index}]`));
      return;
    }
    if (node === null || typeof node !== "object") return;
    const record = node as Readonly<Record<string, unknown>>;
    visit(record, path);
    const isLiteral = record["kind"] === "literal";
    for (const [key, value] of Object.entries(record)) {
      // What a default or a literal holds is data, not specification.
      if (key === "default" || (isLiteral && key === "value")) continue;
      walk(value, path === "" ? key : `${path}.${key}`);
    }
  };
  walk(spec, "");

  // -------------------------------------------------------------------------
  // Settings that refer to one another
  // -------------------------------------------------------------------------

  const i18n = spec.i18n;
  i18n.supportedLocales.forEach((locale, index) => {
    if (!isLocale(locale)) {
      report(error("INVALID_LOCALE", `i18n.supportedLocales[${index}]`, `"${locale}" is not a language tag such as "en" or "nb-NO".`));
    }
  });
  if (i18n.fallbackLocale !== undefined && !i18n.supportedLocales.includes(i18n.fallbackLocale)) {
    report(error("UNKNOWN_LOCALE", "i18n.fallbackLocale", `fallbackLocale "${i18n.fallbackLocale}" must be included in supportedLocales.`));
  }
  checkCurrency(i18n.defaultCurrency, "i18n.defaultCurrency");
}
