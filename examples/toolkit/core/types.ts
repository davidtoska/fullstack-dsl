import type { LocalizedText } from "./locale.ts";
import type { StringType, TextType, IntType, DecimalType, FloatType, BoolType, DateType, DateTimeType, TimeType, DurationType, MoneyType, EnumType, RefType, StructType, ListType, MapType, FileType, JsonType, BytesType, TypeDescriptor, EnumOptionDef, EnumDef, StructDef, FieldDef, FieldMap, FieldOpts, DeleteBehavior, SemanticTone, PrivacyClassification } from "../../../src/core/types.ts";

export type { MoneyValue, FileValue, IsoDateString, IsoDateTimeString, IsoTimeString, UuidString, DecimalString, RefId, EnumValue, DeleteBehavior, StringType, TextType, IntType, DecimalType, FloatType, BoolType, DateType, DateTimeType, TimeType, DurationType, MoneyType, EnumType, RefType, StructType, ListType, MapType, FileType, JsonType, BytesType, TypeDescriptor, InferType, SemanticTone, EnumOptionDef, EnumDef, StructDef, PrivacyClassification, FieldMetadata, FieldDef, FieldMap, InferFieldValue, InferFieldsShape } from "../../../src/core/types.ts";

// ---------------------------------------------------------------------------
// Serializable Type Descriptors
// ---------------------------------------------------------------------------

// The closed sets are written as values, and the types derived from them, so that
// they can be checked in a specification no type checker has seen.
export const STRING_FORMATS = ["plain", "email", "url", "phone", "slug", "uuid", "countryCode", "currencyCode"] as const;

export const DURATION_UNITS = ["ms", "seconds", "minutes", "hours", "days"] as const;

export const DELETE_BEHAVIORS = ["restrict", "cascade", "setNull"] as const satisfies readonly DeleteBehavior[];

// ---------------------------------------------------------------------------
// Named Enum & Struct Definitions
// ---------------------------------------------------------------------------

export const SEMANTIC_TONES = ["neutral", "info", "success", "warning", "danger"] as const satisfies readonly SemanticTone[];

// ---------------------------------------------------------------------------
// Field Definitions (used on Entities, Structs, DTOs, and Inputs)
// ---------------------------------------------------------------------------

export const PRIVACY_LEVELS = ["public", "internal", "pii", "sensitive", "secret"] as const satisfies readonly PrivacyClassification[];

/** Whether the value can be set and is never read back, whoever asks. */
export const isHidden = (def: FieldDef): boolean => def.writeOnly === true || def.privacy === "secret";

// ---------------------------------------------------------------------------
// Ergonomic Type Constructors (`t.*`)
// ---------------------------------------------------------------------------

export const t = {
  string(opts: Omit<StringType, "kind"> = {}): StringType {
    return { kind: "string", ...opts };
  },
  email(opts: Omit<StringType, "kind" | "format"> = {}): StringType {
    return { kind: "string", maxLength: 254, trim: true, caseInsensitive: true, ...opts, format: "email" };
  },
  url(opts: Omit<StringType, "kind" | "format"> = {}): StringType {
    return { kind: "string", maxLength: 2048, trim: true, ...opts, format: "url" };
  },
  slug(opts: Omit<StringType, "kind" | "format"> = {}): StringType {
    return { kind: "string", maxLength: 80, pattern: "^[a-z0-9][a-z0-9-]*$", ...opts, format: "slug" };
  },
  uuid(): StringType {
    return { kind: "string", format: "uuid" };
  },
  phone(opts: Omit<StringType, "kind" | "format"> = {}): StringType {
    return { kind: "string", maxLength: 32, ...opts, format: "phone" };
  },
  text(opts: Omit<TextType, "kind"> = {}): TextType {
    return { kind: "text", ...opts };
  },
  int(opts: Omit<IntType, "kind"> = {}): IntType {
    return { kind: "int", ...opts };
  },
  decimal(opts: Omit<DecimalType, "kind">): DecimalType {
    return { kind: "decimal", ...opts };
  },
  float(opts: Omit<FloatType, "kind"> = {}): FloatType {
    return { kind: "float", ...opts };
  },
  bool(): BoolType {
    return { kind: "bool" };
  },
  date(opts: Omit<DateType, "kind"> = {}): DateType {
    return { kind: "date", ...opts };
  },
  datetime(opts: Omit<DateTimeType, "kind"> = {}): DateTimeType {
    return { kind: "datetime", timezoneAware: true, ...opts };
  },
  time(): TimeType {
    return { kind: "time" };
  },
  duration(opts: Omit<DurationType, "kind">): DurationType {
    return { kind: "duration", ...opts };
  },
  money(opts: Omit<MoneyType, "kind"> = {}): MoneyType {
    return { kind: "money", ...opts };
  },
  enum<const TName extends string>(enumName: TName): EnumType<TName> {
    return { kind: "enum", enumName };
  },
  ref<const TEntity extends string>(
    entity: TEntity,
    opts: Omit<RefType<TEntity>, "kind" | "entity"> = {},
  ): RefType<TEntity> {
    return { kind: "ref", entity, ...opts };
  },
  struct<const TName extends string>(structName: TName): StructType<TName> {
    return { kind: "struct", structName };
  },
  list<const TItem extends TypeDescriptor>(
    item: TItem,
    opts: Omit<ListType<TItem>, "kind" | "item"> = {},
  ): ListType<TItem> {
    return { kind: "list", item, ...opts };
  },
  map<const TValue extends TypeDescriptor>(
    value: TValue,
    opts: Omit<MapType<TValue>, "kind" | "value"> = {},
  ): MapType<TValue> {
    return { kind: "map", value, ...opts };
  },
  file(opts: Omit<FileType, "kind"> = {}): FileType {
    return { kind: "file", ...opts };
  },
  json(opts: Omit<JsonType, "kind"> = {}): JsonType {
    return { kind: "json", ...opts };
  },
  bytes(opts: Omit<BytesType, "kind"> = {}): BytesType {
    return { kind: "bytes", ...opts };
  },
} as const;

export function field<
  const TType extends TypeDescriptor,
  const TNullable extends boolean = false,
  const TRequired extends boolean = false,
>(type: TType, opts?: FieldOpts<TNullable, TRequired>): FieldDef<TType, TNullable, TRequired> {
  return {
    kind: "field",
    type,
    ...(opts ?? {}),
  } as FieldDef<TType, TNullable, TRequired>;
}

export const f = {
  field,
  string<const TN extends boolean = false, const TR extends boolean = false>(
    opts?: Omit<StringType, "kind"> & FieldOpts<TN, TR>,
  ): FieldDef<StringType, TN, TR> {
    const { minLength, maxLength, pattern, trim, caseInsensitive, format, ...meta } = opts ?? {};
    const type: StringType = {
      kind: "string",
      ...(minLength !== undefined ? { minLength } : {}),
      ...(maxLength !== undefined ? { maxLength } : {}),
      ...(pattern !== undefined ? { pattern } : {}),
      ...(trim !== undefined ? { trim } : {}),
      ...(caseInsensitive !== undefined ? { caseInsensitive } : {}),
      ...(format !== undefined ? { format } : {}),
    };
    return field(type, meta as FieldOpts<TN, TR>);
  },
  email<const TN extends boolean = false, const TR extends boolean = false>(
    opts?: Omit<StringType, "kind" | "format"> & FieldOpts<TN, TR>,
  ): FieldDef<StringType, TN, TR> {
    const { minLength, maxLength, pattern, trim, caseInsensitive, ...meta } = opts ?? {};
    const type = t.email({
      ...(minLength !== undefined ? { minLength } : {}),
      ...(maxLength !== undefined ? { maxLength } : {}),
      ...(pattern !== undefined ? { pattern } : {}),
      ...(trim !== undefined ? { trim } : {}),
      ...(caseInsensitive !== undefined ? { caseInsensitive } : {}),
    });
    return field(type, { privacy: "pii", ...meta } as FieldOpts<TN, TR>);
  },
  url<const TN extends boolean = false, const TR extends boolean = false>(
    opts?: Omit<StringType, "kind" | "format"> & FieldOpts<TN, TR>,
  ): FieldDef<StringType, TN, TR> {
    const { minLength, maxLength, pattern, trim, caseInsensitive, ...meta } = opts ?? {};
    const type = t.url({
      ...(minLength !== undefined ? { minLength } : {}),
      ...(maxLength !== undefined ? { maxLength } : {}),
      ...(pattern !== undefined ? { pattern } : {}),
      ...(trim !== undefined ? { trim } : {}),
      ...(caseInsensitive !== undefined ? { caseInsensitive } : {}),
    });
    return field(type, meta as FieldOpts<TN, TR>);
  },
  slug<const TN extends boolean = false, const TR extends boolean = false>(
    opts?: Omit<StringType, "kind" | "format"> & FieldOpts<TN, TR>,
  ): FieldDef<StringType, TN, TR> {
    const { minLength, maxLength, pattern, trim, caseInsensitive, ...meta } = opts ?? {};
    const type = t.slug({
      ...(minLength !== undefined ? { minLength } : {}),
      ...(maxLength !== undefined ? { maxLength } : {}),
      ...(pattern !== undefined ? { pattern } : {}),
      ...(trim !== undefined ? { trim } : {}),
      ...(caseInsensitive !== undefined ? { caseInsensitive } : {}),
    });
    return field(type, meta as FieldOpts<TN, TR>);
  },
  phone<const TN extends boolean = false, const TR extends boolean = false>(
    opts?: Omit<StringType, "kind" | "format"> & FieldOpts<TN, TR>,
  ): FieldDef<StringType, TN, TR> {
    const { minLength, maxLength, pattern, trim, caseInsensitive, ...meta } = opts ?? {};
    const type = t.phone({
      ...(minLength !== undefined ? { minLength } : {}),
      ...(maxLength !== undefined ? { maxLength } : {}),
      ...(pattern !== undefined ? { pattern } : {}),
      ...(trim !== undefined ? { trim } : {}),
      ...(caseInsensitive !== undefined ? { caseInsensitive } : {}),
    });
    return field(type, { privacy: "pii", ...meta } as FieldOpts<TN, TR>);
  },
  uuid<const TN extends boolean = false, const TR extends boolean = false>(
    opts?: FieldOpts<TN, TR>,
  ): FieldDef<StringType, TN, TR> {
    return field(t.uuid(), opts);
  },
  text<const TN extends boolean = false, const TR extends boolean = false>(
    opts?: Omit<TextType, "kind"> & FieldOpts<TN, TR>,
  ): FieldDef<TextType, TN, TR> {
    const { minLength, maxLength, richFormat, ...meta } = opts ?? {};
    const type: TextType = {
      kind: "text",
      ...(minLength !== undefined ? { minLength } : {}),
      ...(maxLength !== undefined ? { maxLength } : {}),
      ...(richFormat !== undefined ? { richFormat } : {}),
    };
    return field(type, meta as FieldOpts<TN, TR>);
  },
  int<const TN extends boolean = false, const TR extends boolean = false>(
    opts?: Omit<IntType, "kind"> & FieldOpts<TN, TR>,
  ): FieldDef<IntType, TN, TR> {
    const { bits, min, max, ...meta } = opts ?? {};
    const type: IntType = {
      kind: "int",
      ...(bits !== undefined ? { bits } : {}),
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
    };
    return field(type, meta as FieldOpts<TN, TR>);
  },
  decimal<const TN extends boolean = false, const TR extends boolean = false>(
    opts: Omit<DecimalType, "kind"> & FieldOpts<TN, TR>,
  ): FieldDef<DecimalType, TN, TR> {
    // Without options this is reported when the specification is checked, together with everything else.
    const { precision, scale, min, max, ...meta } = opts ?? {};
    const type: DecimalType = {
      kind: "decimal",
      precision,
      scale,
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
    };
    return field(type, meta as FieldOpts<TN, TR>);
  },
  float<const TN extends boolean = false, const TR extends boolean = false>(
    opts?: Omit<FloatType, "kind"> & FieldOpts<TN, TR>,
  ): FieldDef<FloatType, TN, TR> {
    const { min, max, ...meta } = opts ?? {};
    const type = t.float({ ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) });
    return field(type, meta as FieldOpts<TN, TR>);
  },
  bool<const TN extends boolean = false, const TR extends boolean = false>(
    opts?: FieldOpts<TN, TR>,
  ): FieldDef<BoolType, TN, TR> {
    return field(t.bool(), opts);
  },
  date<const TN extends boolean = false, const TR extends boolean = false>(
    opts?: Omit<DateType, "kind"> & FieldOpts<TN, TR>,
  ): FieldDef<DateType, TN, TR> {
    const { min, max, ...meta } = opts ?? {};
    const type: DateType = {
      kind: "date",
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
    };
    return field(type, meta as FieldOpts<TN, TR>);
  },
  datetime<const TN extends boolean = false, const TR extends boolean = false>(
    opts?: Omit<DateTimeType, "kind"> & FieldOpts<TN, TR>,
  ): FieldDef<DateTimeType, TN, TR> {
    const { timezoneAware, ...meta } = opts ?? {};
    const type = t.datetime(timezoneAware !== undefined ? { timezoneAware } : {});
    return field(type, meta as FieldOpts<TN, TR>);
  },
  time<const TN extends boolean = false, const TR extends boolean = false>(
    opts?: FieldOpts<TN, TR>,
  ): FieldDef<TimeType, TN, TR> {
    return field(t.time(), opts);
  },
  duration<const TN extends boolean = false, const TR extends boolean = false>(
    opts: Omit<DurationType, "kind"> & FieldOpts<TN, TR>,
  ): FieldDef<DurationType, TN, TR> {
    const { unit, min, max, ...meta } = opts ?? {};
    const type = t.duration({ unit, ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) });
    return field(type, meta as FieldOpts<TN, TR>);
  },
  money<const TN extends boolean = false, const TR extends boolean = false>(
    opts?: Omit<MoneyType, "kind"> & FieldOpts<TN, TR>,
  ): FieldDef<MoneyType, TN, TR> {
    const { defaultCurrency, allowedCurrencies, minMinor, maxMinor, allowNegative, ...meta } = opts ?? {};
    const type: MoneyType = {
      kind: "money",
      ...(defaultCurrency !== undefined ? { defaultCurrency } : {}),
      ...(allowedCurrencies !== undefined ? { allowedCurrencies } : {}),
      ...(minMinor !== undefined ? { minMinor } : {}),
      ...(maxMinor !== undefined ? { maxMinor } : {}),
      ...(allowNegative !== undefined ? { allowNegative } : {}),
    };
    return field(type, meta as FieldOpts<TN, TR>);
  },
  enum<const TName extends string, const TN extends boolean = false, const TR extends boolean = false>(
    enumName: TName,
    opts?: FieldOpts<TN, TR>,
  ): FieldDef<EnumType<TName>, TN, TR> {
    return field(t.enum(enumName), opts);
  },
  ref<const TEntity extends string, const TN extends boolean = false, const TR extends boolean = false>(
    entity: TEntity,
    opts?: Omit<RefType<TEntity>, "kind" | "entity"> & FieldOpts<TN, TR>,
  ): FieldDef<RefType<TEntity>, TN, TR> {
    const { onDelete, ...meta } = opts ?? {};
    const type = t.ref(entity, onDelete !== undefined ? { onDelete } : {});
    return field(type, meta as FieldOpts<TN, TR>);
  },
  struct<const TName extends string, const TN extends boolean = false, const TR extends boolean = false>(
    structName: TName,
    opts?: FieldOpts<TN, TR>,
  ): FieldDef<StructType<TName>, TN, TR> {
    return field(t.struct(structName), opts);
  },
  list<const TItem extends TypeDescriptor, const TN extends boolean = false, const TR extends boolean = false>(
    item: TItem,
    opts?: Omit<ListType<TItem>, "kind" | "item"> & FieldOpts<TN, TR>,
  ): FieldDef<ListType<TItem>, TN, TR> {
    const { minItems, maxItems, uniqueItems, ...meta } = opts ?? {};
    const type = t.list(item, {
      ...(minItems !== undefined ? { minItems } : {}),
      ...(maxItems !== undefined ? { maxItems } : {}),
      ...(uniqueItems !== undefined ? { uniqueItems } : {}),
    });
    return field(type, meta as FieldOpts<TN, TR>);
  },
  map<const TValue extends TypeDescriptor, const TN extends boolean = false, const TR extends boolean = false>(
    value: TValue,
    opts?: Omit<MapType<TValue>, "kind" | "value"> & FieldOpts<TN, TR>,
  ): FieldDef<MapType<TValue>, TN, TR> {
    const { maxEntries, ...meta } = opts ?? {};
    const type = t.map(value, maxEntries !== undefined ? { maxEntries } : {});
    return field(type, meta as FieldOpts<TN, TR>);
  },
  file<const TN extends boolean = false, const TR extends boolean = false>(
    opts?: Omit<FileType, "kind"> & FieldOpts<TN, TR>,
  ): FieldDef<FileType, TN, TR> {
    const { acceptMimeTypes, maxSizeBytes, ...meta } = opts ?? {};
    const type = t.file({
      ...(acceptMimeTypes !== undefined ? { acceptMimeTypes } : {}),
      ...(maxSizeBytes !== undefined ? { maxSizeBytes } : {}),
    });
    return field(type, meta as FieldOpts<TN, TR>);
  },
  json<const TN extends boolean = false, const TR extends boolean = false>(
    opts?: Omit<JsonType, "kind"> & FieldOpts<TN, TR>,
  ): FieldDef<JsonType, TN, TR> {
    const { maxBytes, ...meta } = opts ?? {};
    const type = t.json(maxBytes !== undefined ? { maxBytes } : {});
    return field(type, meta as FieldOpts<TN, TR>);
  },
  bytes<const TN extends boolean = false, const TR extends boolean = false>(
    opts?: Omit<BytesType, "kind"> & FieldOpts<TN, TR>,
  ): FieldDef<BytesType, TN, TR> {
    const { maxBytes, ...meta } = opts ?? {};
    const type = t.bytes(maxBytes !== undefined ? { maxBytes } : {});
    return field(type, meta as FieldOpts<TN, TR>);
  },
} as const;

export function defineEnum<const TValues extends string>(
  values: readonly EnumOptionDef<TValues>[],
  description?: LocalizedText,
): EnumDef<TValues> {
  return {
    kind: "enumDef",
    values,
    ...(description !== undefined ? { description } : {}),
  };
}

export function defineStruct<const TFields extends FieldMap>(
  fields: TFields,
  description?: LocalizedText,
): StructDef<TFields> {
  return {
    kind: "structDef",
    fields,
    ...(description !== undefined ? { description } : {}),
  };
}
