import { closestMatch } from "../core/naming.ts";
import type { TypeDescriptor } from "../core/types.ts";
import type { AppSpec } from "../dsl/level-1-spec/app.ts";
import { findField, type ResolvedEntity } from "./resolve.ts";

/**
 * The types of values, as far as an expression needs them.
 *
 * An expression is plain data: `e.eq(e.field("priority"), e.lit("hihg"))`
 * type-checks in TypeScript, because a field reference carries no type there.
 * The validator knows what every field is, so it can say what each part of an
 * expression evaluates to and whether the parts fit together: a number is not
 * compared with text, a literal held against an enum is one of its values, a
 * guard is true or false.
 *
 * The model is deliberately coarse. It tells text from numbers from dates; it
 * does not track whether a value may be null, nor an integer from a decimal.
 * Where it cannot tell (JSON, a map, the result of a call), the type is
 * `unknown` and nothing is held against it: the checker reports what is
 * certainly wrong and stays silent otherwise.
 */
export type ValueType =
  | { readonly kind: "unknown" }
  | { readonly kind: "null" }
  /**
   * `enumName` when the text is one of an enum's values. `literals` when it was
   * written out: every value it can be, which is more than one for the outcome
   * of an `e.ifElse` whose branches are literals.
   */
  | { readonly kind: "text"; readonly enumName?: string; readonly literals?: readonly string[] }
  /** `decimal` when the number is an exact decimal, which is written as a string. */
  | { readonly kind: "number"; readonly decimal?: boolean }
  | { readonly kind: "bool" }
  /** The id of the acting user, their tenant or their team: text or a number, depending on the keys in use. */
  | { readonly kind: "id" }
  | { readonly kind: "date" | "datetime" | "time" | "money" }
  /** `literals` when the list was written out. */
  | { readonly kind: "list"; readonly item: ValueType; readonly literals?: readonly unknown[] }
  /** A struct, a file, bytes: something that is only ever passed along or tested for null. */
  | { readonly kind: "other"; readonly name: string };

export const UNKNOWN: ValueType = { kind: "unknown" };
export const NULL: ValueType = { kind: "null" };
export const TEXT: ValueType = { kind: "text" };
export const NUMBER: ValueType = { kind: "number" };
export const BOOL: ValueType = { kind: "bool" };
/** A JSON document: it takes any value, and stands in for none. */
export const JSON_VALUE: ValueType = { kind: "other", name: "JSON" };
export const isJson = (type: ValueType): boolean => type.kind === "other" && type.name === "JSON";

export interface TypeContext {
  readonly spec: AppSpec;
  readonly entities: Readonly<Record<string, ResolvedEntity>>;
}

/** What a field of the given declared type holds. */
export function valueTypeOf(ctx: TypeContext, type: TypeDescriptor, depth = 0): ValueType {
  switch (type.kind) {
    case "string":
    case "text":
      return TEXT;
    case "enum":
      return ctx.spec.enums?.[type.enumName] ? { kind: "text", enumName: type.enumName } : TEXT;
    case "ref": {
      // A reference holds the key of what it points at.
      const target = ctx.entities[type.entity];
      const key = target?.primaryKey.length === 1 ? findField(target, target.primaryKey[0] ?? "") : undefined;
      return key && depth < 4 ? valueTypeOf(ctx, key.def.type, depth + 1) : UNKNOWN;
    }
    case "int":
    case "float":
    case "duration":
      return NUMBER;
    case "decimal":
      return { kind: "number", decimal: true };
    case "bool":
      return BOOL;
    case "date":
    case "datetime":
    case "time":
    case "money":
      return { kind: type.kind };
    case "list":
      return { kind: "list", item: valueTypeOf(ctx, type.item, depth + 1) };
    case "map":
      return UNKNOWN;
    case "json":
      // What is inside it is anyone's guess; the field itself is no number, text or truth.
      return JSON_VALUE;
    case "struct":
      return { kind: "other", name: `struct "${type.structName}"` };
    case "file":
      return { kind: "other", name: "a file" };
    case "bytes":
      return { kind: "other", name: "bytes" };
  }
}

/** What a literal written into an expression is. */
export function valueTypeOfLiteral(value: unknown): ValueType {
  if (value === null || value === undefined) return NULL;
  switch (typeof value) {
    case "string":
      return { kind: "text", literals: [value] };
    case "number":
      return NUMBER;
    case "boolean":
      return BOOL;
    case "object": {
      if (Array.isArray(value)) {
        const kinds = new Set(value.map((item) => valueTypeOfLiteral(item).kind));
        const [only] = kinds;
        const item = kinds.size !== 1 ? UNKNOWN : only === "text" ? TEXT : only === "number" ? NUMBER : only === "bool" ? BOOL : UNKNOWN;
        return { kind: "list", item, literals: value };
      }
      const money = value as { readonly amountMinor?: unknown; readonly currency?: unknown };
      return typeof money.amountMinor === "number" && typeof money.currency === "string" ? { kind: "money" } : UNKNOWN;
    }
    default:
      return UNKNOWN;
  }
}

export function describeValue(type: ValueType): string {
  switch (type.kind) {
    case "unknown":
      return "a value";
    case "null":
      return "null";
    case "text":
      if (type.enumName !== undefined) return `a value of enum "${type.enumName}"`;
      return type.literals?.length === 1 ? `the text ${JSON.stringify(type.literals[0])}` : "text";
    case "number":
      return "a number";
    case "bool":
      return "true or false";
    case "id":
      return "an id";
    case "date":
      return "a date";
    case "datetime":
      return "a date and time";
    case "time":
      return "a time of day";
    case "money":
      return "an amount of money";
    case "list":
      return type.item.kind === "unknown" ? "a list" : `a list of ${describeValue(type.item).replace(/^an? /, "")}`;
    case "other":
      return type.name;
  }
}

export type TypeProblemCode = "EXPR_TYPE_MISMATCH" | "EXPR_NOT_AN_ENUM_VALUE" | "EXPR_INVALID_LITERAL";

/**
 * Whether two values can be held against each other (compared, or one
 * assigned where the other is expected), and what the pair then is.
 *
 * `problem` is set when there is something more precise to say than "these do
 * not fit": a literal that is no value of the enum, a date that is no date.
 */
export type Fit =
  | { readonly ok: true; readonly type: ValueType }
  | { readonly ok: false; readonly problem?: { readonly code: TypeProblemCode; readonly message: string; readonly hint?: string } };

const DECIMAL = /^-?\d+(\.\d+)?$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
/** A time of day, to the second: what a form and the API take. */
export const CLOCK = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;

const quoteAll = (values: readonly string[]): string => values.map((value) => `"${value}"`).join(", ");

/** Every literal must be one of the enum's values. */
export function enumMembership(ctx: TypeContext, enumName: string, literals: readonly unknown[]): Fit {
  const values = ctx.spec.enums?.[enumName]?.values.map((option) => option.value);
  const literal = values ? literals.find((candidate) => typeof candidate !== "string" || !values.includes(candidate)) : undefined;
  if (!values || literal === undefined) return { ok: true, type: { kind: "text", enumName } };
  const suggestion = typeof literal === "string" ? closestMatch(literal, values) : undefined;
  return {
    ok: false,
    problem: {
      code: "EXPR_NOT_AN_ENUM_VALUE",
      message: `${JSON.stringify(literal)} is not a value of enum "${enumName}".`,
      hint: suggestion !== undefined ? `Did you mean "${suggestion}"?` : `Its values are ${quoteAll(values)}.`,
    },
  };
}

/** Whether a text names a day the calendar has. `Date.parse` alone takes the 31st of February for the 3rd of March. */
export function isDay(text: string): boolean {
  const day = ISO_DATE.test(text) ? new Date(`${text}T00:00:00Z`) : undefined;
  return day !== undefined && !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === text;
}

function temporalLiteral(kind: "date" | "datetime" | "time", literal: string): Fit {
  const valid =
    kind === "date"
      ? isDay(literal)
      : kind === "time"
        ? CLOCK.test(literal)
        : isDay(literal.slice(0, 10)) && !Number.isNaN(Date.parse(literal));
  if (valid) return { ok: true, type: { kind } };
  const shape = kind === "date" ? "a date (YYYY-MM-DD)" : kind === "time" ? "a time of day (HH:MM or HH:MM:SS)" : "a date and time (ISO 8601)";
  return { ok: false, problem: { code: "EXPR_INVALID_LITERAL", message: `${JSON.stringify(literal)} is not ${shape}.` } };
}

export function fit(ctx: TypeContext, a: ValueType, b: ValueType): Fit {
  if (a.kind === "unknown" || a.kind === "null") return { ok: true, type: b };
  if (b.kind === "unknown" || b.kind === "null") return { ok: true, type: a };

  // A literal string stands for a date, a time or an exact decimal where one is expected.
  if (a.kind === "text" && a.literals !== undefined && b.kind !== "text") return fitLiterals(b, a.literals);
  if (b.kind === "text" && b.literals !== undefined && a.kind !== "text") return fitLiterals(a, b.literals);

  // An id is whatever the keys of the application are.
  if (a.kind === "id") return b.kind === "id" || b.kind === "text" || b.kind === "number" ? { ok: true, type: b } : { ok: false };
  if (b.kind === "id") return a.kind === "text" || a.kind === "number" ? { ok: true, type: a } : { ok: false };

  switch (a.kind) {
    case "text": {
      if (b.kind !== "text") return { ok: false };
      if (a.enumName !== undefined && b.enumName !== undefined) return a.enumName === b.enumName ? { ok: true, type: a } : { ok: false };
      if (a.enumName !== undefined && b.literals !== undefined) return enumMembership(ctx, a.enumName, b.literals);
      if (b.enumName !== undefined && a.literals !== undefined) return enumMembership(ctx, b.enumName, a.literals);
      if (a.enumName !== undefined || b.enumName !== undefined) return { ok: true, type: a.enumName !== undefined ? a : b };
      // Two written-out texts: together they are either of them.
      return { ok: true, type: a.literals !== undefined && b.literals !== undefined ? { kind: "text", literals: [...new Set([...a.literals, ...b.literals])] } : TEXT };
    }
    case "number":
      return b.kind === "number" ? { ok: true, type: a.decimal === true ? a : b } : { ok: false };
    case "bool":
      return b.kind === "bool" ? { ok: true, type: a } : { ok: false };
    case "date":
    case "datetime":
      // A date and a moment compare as they are written: both are ISO strings.
      return b.kind === "date" || b.kind === "datetime" ? { ok: true, type: a.kind === "datetime" ? a : b } : { ok: false };
    case "time":
      return b.kind === "time" ? { ok: true, type: a } : { ok: false };
    case "money":
      if (b.kind === "money") return { ok: true, type: a };
      return b.kind === "number"
        ? { ok: false, problem: { code: "EXPR_TYPE_MISMATCH", message: "An amount of money is not a number.", hint: "Read the amount with e.moneyAmount(…), in minor units." } }
        : { ok: false };
    case "list": {
      if (b.kind !== "list") return { ok: false };
      const items = fit(ctx, a.item, b.item);
      return items.ok ? { ok: true, type: { kind: "list", item: items.type } } : items;
    }
    case "other":
      return b.kind === "other" && a.name === b.name ? { ok: true, type: a } : { ok: false };
  }
}

function fitLiterals(type: ValueType, literals: readonly string[]): Fit {
  let result: Fit = { ok: false };
  for (const literal of literals) {
    result = fitLiteral(type, literal);
    if (!result.ok) return result;
  }
  return result;
}

function fitLiteral(type: ValueType, literal: string): Fit {
  switch (type.kind) {
    case "date":
    case "datetime":
    case "time":
      return temporalLiteral(type.kind, literal);
    case "id":
      return { ok: true, type: TEXT };
    case "number":
      // Only an exact decimal is written as a string.
      if (type.decimal !== true) return { ok: false };
      if (DECIMAL.test(literal)) return { ok: true, type };
      return { ok: false, problem: { code: "EXPR_INVALID_LITERAL", message: `${JSON.stringify(literal)} is not a decimal number such as "25.00".` } };
    case "money":
      return { ok: false, problem: { code: "EXPR_TYPE_MISMATCH", message: "An amount of money is not text.", hint: "Write it as e.money(amountMinor, currency)." } };
    default:
      return { ok: false };
  }
}

/** Whether values of this type come in an order (`<`, `>`). */
export function isOrdered(type: ValueType): boolean {
  return ["unknown", "null", "number", "text", "date", "datetime", "time"].includes(type.kind);
}
