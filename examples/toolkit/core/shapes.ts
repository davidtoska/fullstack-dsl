import { AGGREGATE_OPS, BINARY_OPS, CONTEXT_KEYS, UNARY_OPS, type Expr } from "./expr.ts";
import type { I18nConfig, LocaleCode } from "./locale.ts";
import { boolean, data, lazy, list, number, object, oneOf, record, string, text, variants, type Shape } from "./shape.ts";
import {
  DELETE_BEHAVIORS,
  DURATION_UNITS,
  PRIVACY_LEVELS,
  SEMANTIC_TONES,
  STRING_FORMATS,
  type EnumDef,
  type EnumOptionDef,
  type FieldDef,
  type FieldMap,
  type SemanticTone,
  type StructDef,
  type TypeDescriptor,
} from "./types.ts";

/** The shapes of what all three levels share: texts, types, fields and expressions. */

/** A name chosen here, which must be a good one. */
export const newName = string({ name: "identifier", what: "a name" });
/** A name of something else in the specification. Whether it exists is checked later. */
export const nameOf = (what: string, example?: string): Shape<string> => string({ filled: true, what, ...(example !== undefined ? { example } : {}) });

const locale: Shape<LocaleCode> = string({ filled: true, what: 'a language such as "en"' });
export const i18nShape = object<I18nConfig>(
  { defaultLocale: locale, supportedLocales: list(locale, { example: '["en", "nb"]' }) },
  { fallbackLocale: locale, defaultCurrency: string(), defaultTimezone: string() },
  { what: "i18n", example: '{ defaultLocale: "en", supportedLocales: ["en"] }', guesses: { locales: "supportedLocales", languages: "supportedLocales", locale: "defaultLocale", currency: "defaultCurrency", timezone: "defaultTimezone" } },
);

export const toneShape: Shape<SemanticTone> = oneOf(SEMANTIC_TONES, { guesses: { green: "success", red: "danger", error: "danger", yellow: "warning", orange: "warning", blue: "info", primary: "info", grey: "neutral", gray: "neutral", default: "neutral" } });

// ---------------------------------------------------------------------------
// Expressions
// ---------------------------------------------------------------------------

const exprAdvice = (value: unknown): string => {
  if (typeof value === "function") return "A function cannot be translated to SQL or sent to a client. Build the condition with e, for example e.gt(e.field(\"hours\"), e.lit(0)).";
  if (typeof value === "string" && /[<>=]/.test(value)) return "Build the condition with e, for example e.gt(e.field(\"hours\"), e.lit(0)).";
  return value === undefined || value === null ? "Check the names: e.ctx and e have nothing by the name that was used, or an argument is missing." : "Wrap a plain value in e.lit(...), and read a field with e.field(...).";
};
const words = { what: "an expression", code: "EXPR_MALFORMED", advice: exprAdvice } as const;

const expr: Shape<Expr<unknown>> = { ...lazy(() => exprShape), advice: exprAdvice };
const operands = list(expr, { min: 1, advice: () => "A condition with nothing in it holds for everything. Leave the whole rule out instead." });
export const exprShape: Shape<Expr<unknown>> = variants<Expr<unknown>, "kind">(
  "kind",
  {
    literal: object({ value: data }, {}),
    field: object(
      { scope: oneOf(["self", "input", "old", "new"]), path: list(nameOf("the name of a field"), { min: 1, advice: () => 'Name the field: e.field("title").' }) },
      {},
    ),
    param: object({ name: nameOf("the name of a parameter") }, {}),
    context: object({ key: oneOf(CONTEXT_KEYS, { guesses: { "actor.userId": "actor.id", userId: "actor.id", "user.id": "actor.id", tenantId: "actor.tenantId" } }) }, {}),
    unary: object({ op: oneOf(UNARY_OPS), operand: expr }, {}),
    binary: object({ op: oneOf(BINARY_OPS, { guesses: { equals: "eq", equal: "eq", "=": "eq", "==": "eq", "!=": "neq", ne: "neq", ">": "gt", ">=": "gte", "<": "lt", "<=": "lte", greaterThan: "gt", lessThan: "lt", includes: "contains" } }), left: expr, right: expr }, {}),
    logical: object({ op: oneOf(["and", "or"]), operands: operands as Shape<readonly Expr<boolean>[]> }, {}),
    if: object({ condition: expr as Shape<Expr<boolean>>, then: expr, else: expr }, {}),
    coalesce: object({ values: list(expr, { min: 1 }) }, {}),
    aggregate: object({ op: oneOf(AGGREGATE_OPS), relation: nameOf("the name of a relation") }, { field: nameOf("the name of a field"), where: expr as Shape<Expr<boolean>> }),
    hasPermission: object({ permission: nameOf("the name of a permission") }, {}),
    hasRole: object({ role: nameOf("the name of a role") }, {}),
    call: object({ fn: nameOf("the name of a function"), args: list(expr) }, {}),
  },
  words,
);
/** An expression that is true or false; that it is, is checked when its fields are known. */
export const conditionShape = exprShape as Shape<Expr<boolean>>;
export const textExprShape = exprShape as Shape<Expr<string>>;
export const valuesShape = record(exprShape, { example: '{ status: e.lit("open") }' });

// ---------------------------------------------------------------------------
// Types and fields
// ---------------------------------------------------------------------------

const type: Shape<TypeDescriptor> = lazy(() => typeShape);
const typeTables = {
  string: object<Omit<Extract<TypeDescriptor, { kind: "string" }>, "kind">>(
    {},
    {
      minLength: number,
      maxLength: number,
      pattern: string({ what: "a pattern written as text", advice: (value) => (value instanceof RegExp ? `Write the pattern as text: ${JSON.stringify(value.source)}.` : undefined) }),
      trim: boolean,
      caseInsensitive: boolean,
      format: oneOf(STRING_FORMATS),
    },
  ),
  text: object<Omit<Extract<TypeDescriptor, { kind: "text" }>, "kind">>({}, { minLength: number, maxLength: number, richFormat: oneOf(["plain", "markdown"]) }),
  int: object<Omit<Extract<TypeDescriptor, { kind: "int" }>, "kind">>({}, { bits: oneOf([32, 64]), min: number, max: number }),
  decimal: object<Omit<Extract<TypeDescriptor, { kind: "decimal" }>, "kind">>(
    { precision: { ...number, example: "10" }, scale: { ...number, example: "2" } },
    { min: string({ what: "a decimal written as text", example: '"0.00"' }), max: string({ what: "a decimal written as text", example: '"100.00"' }) },
    { what: "a decimal", example: "f.decimal({ precision: 10, scale: 2 })" },
  ),
  float: object<Omit<Extract<TypeDescriptor, { kind: "float" }>, "kind">>({}, { min: number, max: number }),
  bool: object<{}>({}, {}),
  date: object<Omit<Extract<TypeDescriptor, { kind: "date" }>, "kind">>({}, { min: string(), max: string() }),
  datetime: object<Omit<Extract<TypeDescriptor, { kind: "datetime" }>, "kind">>({}, { timezoneAware: boolean }),
  time: object<{}>({}, {}),
  duration: object<Omit<Extract<TypeDescriptor, { kind: "duration" }>, "kind">>({ unit: oneOf(DURATION_UNITS) }, { min: number, max: number }, { what: "a duration" }),
  money: object<Omit<Extract<TypeDescriptor, { kind: "money" }>, "kind">>({}, { defaultCurrency: string(), allowedCurrencies: list(string()), minMinor: number, maxMinor: number, allowNegative: boolean }),
  enum: object<Omit<Extract<TypeDescriptor, { kind: "enum" }>, "kind">>(
    { enumName: string({ filled: true, what: "the name of an enum", example: 'f.enum("Priority"), with its values under enums: { Priority: defineEnum([{ value: "low", label: "Low" }]) }' }) },
    {},
  ),
  ref: object<Omit<Extract<TypeDescriptor, { kind: "ref" }>, "kind">>({ entity: string({ filled: true, what: "the name of an entity", example: 'f.ref("Project")' }) }, { onDelete: oneOf(DELETE_BEHAVIORS, { guesses: { delete: "cascade", null: "setNull", setnull: "setNull", noAction: "restrict" } }) }),
  struct: object<Omit<Extract<TypeDescriptor, { kind: "struct" }>, "kind">>({ structName: string({ filled: true, what: "the name of a struct", example: 'f.struct("Address")' }) }, {}),
  list: object<Omit<Extract<TypeDescriptor, { kind: "list" }>, "kind">>({ item: type }, { minItems: number, maxItems: number, uniqueItems: boolean }),
  map: object<Omit<Extract<TypeDescriptor, { kind: "map" }>, "kind">>({ value: type }, { maxEntries: number }),
  file: object<Omit<Extract<TypeDescriptor, { kind: "file" }>, "kind">>({}, { acceptMimeTypes: list(string()), maxSizeBytes: number }),
  json: object<Omit<Extract<TypeDescriptor, { kind: "json" }>, "kind">>({}, { maxBytes: number }),
  bytes: object<Omit<Extract<TypeDescriptor, { kind: "bytes" }>, "kind">>({}, { maxBytes: number }),
};
export const typeShape: Shape<TypeDescriptor> = variants<TypeDescriptor, "kind">("kind", typeTables, {
  what: "a type",
  example: "t.string() or t.int()",
  guesses: { number: "int", integer: "int", boolean: "bool", timestamp: "datetime", varchar: "string", reference: "ref", array: "list", object: "struct" },
});

const LIMITS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  string: { max: "maxLength", min: "minLength", length: "maxLength", regex: "pattern" },
  text: { max: "maxLength", min: "minLength", length: "maxLength", format: "richFormat" },
  list: { max: "maxItems", min: "minItems", maxLength: "maxItems", minLength: "minItems" },
  money: { currency: "defaultCurrency", currencies: "allowedCurrencies", min: "minMinor", max: "maxMinor" },
  file: { mimeTypes: "acceptMimeTypes", accept: "acceptMimeTypes", maxSize: "maxSizeBytes", maxBytes: "maxSizeBytes" },
  enum: { values: 'The values are given once, under enums: { Priority: defineEnum([{ value: "low", label: "Low" }]) }.', options: 'The values are given once, under enums: { Priority: defineEnum([{ value: "low", label: "Low" }]) }.' },
  ref: { target: 'The entity comes first: f.ref("Project", { label: "Project" }).', entity: 'The entity comes first: f.ref("Project", { label: "Project" }).' },
};

const fieldAdvice = (value: unknown): string => {
  const example = 'f.string({ label: "Name", maxLength: 80 })';
  if (typeof value === "string") return `Fields are made with f, for example ${example}.`;
  if (typeof value === "object" && value !== null && "kind" in value && typeof value.kind === "string" && value.kind in typeTables) return `This is a type without a field around it: write f.${value.kind}(...) where it says t.${value.kind}(...), or f.field(t.${value.kind}(...), { label: "Name" }).`;
  return `Make it with f, for example ${example}.`;
};

export const fieldShape: Shape<FieldDef> = object<FieldDef>(
  { kind: oneOf(["field"]), type: typeShape },
  {
    label: text,
    description: text,
    placeholder: text,
    hint: text,
    required: boolean,
    nullable: boolean,
    default: data,
    immutable: boolean,
    unique: boolean,
    readOnly: boolean,
    writeOnly: boolean,
    detailOnly: boolean,
    sortable: boolean,
    searchable: boolean,
    filterable: boolean,
    privacy: oneOf(PRIVACY_LEVELS, { guesses: { private: "sensitive", personal: "pii", confidential: "sensitive", password: "secret" } }),
    computed: exprShape,
    validate: conditionShape,
    validationMessage: text,
  },
  {
    what: "a field",
    example: 'f.string({ label: "Name" })',
    is: "kind",
    advice: fieldAdvice,
    guesses: { optional: "Every field is optional unless it says required: true.", name: "label", title: "label", help: "hint", defaultValue: "default", readonly: "readOnly", secret: 'Did you mean privacy: "secret"?', index: "A field that is sortable or filterable is indexed; other indexes stand under the entity's indexes.", primaryKey: "The key is said on the entity: primaryKey: { kind: \"natural\", field: \"code\" }." },
    // An option that is misspelt stays among the field's own properties, but it may have been meant for the type.
    related: ({ type }) => {
      const kind = typeof type === "object" && type !== null && "kind" in type ? String(type.kind) : "";
      const table = Object.hasOwn(typeTables, kind) ? typeTables[kind as keyof typeof typeTables] : undefined;
      const guesses = Object.hasOwn(LIMITS, kind) ? LIMITS[kind] : undefined;
      return { names: table === undefined ? [] : [...Object.keys(table.required), ...Object.keys(table.optional)], ...(guesses !== undefined ? { guesses } : {}) };
    },
  },
);
export const fieldsShape: Shape<FieldMap> = record(fieldShape, { names: "identifier", what: "an object of fields by name", example: '{ name: f.string({ label: "Name" }) }' });

export const enumShape: Shape<EnumDef> = object<EnumDef>(
  {
    kind: oneOf(["enumDef"]),
    values: list(
      object<EnumOptionDef>(
        { value: nameOf("a value"), label: text },
        { description: text, tone: toneShape, icon: string() },
        { what: "a value of an enum", example: '{ value: "low", label: "Low" }', guesses: { name: "value", key: "value", color: "tone", text: "label", title: "label" } },
      ),
      { example: 'defineEnum([{ value: "low", label: "Low" }, { value: "high", label: "High" }])' },
    ),
  },
  { description: text },
  { what: "an enum", is: "kind", example: 'defineEnum([{ value: "low", label: "Low" }, { value: "high", label: "High" }])' },
);
export const enumsShape = record(enumShape, { names: "identifier", example: '{ Priority: defineEnum([{ value: "low", label: "Low" }]) }' });

export const structShape: Shape<StructDef> = object<StructDef>(
  { kind: oneOf(["structDef"]), fields: fieldsShape },
  { description: text },
  { what: "a struct", is: "kind", example: 'defineStruct({ street: f.string({ label: "Street" }) })' },
);
export const structsShape = record(structShape, { names: "identifier" });
