import type { LocalizedText } from "./locale.ts";
import type { Expr } from "./expr.ts";

/**
 * Implementation-agnostic domain type system.
 *
 * Types describe *semantic domain concepts* (Money, Email, Slug, Ref, Decimal,
 * Enum, Struct, File, etc.) rather than SQL column types or target-language
 * primitives. Each target generator maps these types idiomatically:
 * - SQLite / Postgres: appropriate columns, CHECK constraints, minor-unit pairs
 * - Go / Rust / TypeScript / Elm: strong value types, codecs, validators
 * - UI: default input controls, formatting, alignment, accessibility
 */

// ---------------------------------------------------------------------------
// Branded value representations (used purely for compile-time type inference)
// ---------------------------------------------------------------------------

export interface MoneyValue {
  readonly amountMinor: number;
  readonly currency: string;
}

export interface FileValue {
  readonly id: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly sha256?: string;
}

export type IsoDateString = string & { readonly __brand: "IsoDate" };

export type IsoDateTimeString = string & { readonly __brand: "IsoDateTime" };

export type IsoTimeString = string & { readonly __brand: "IsoTime" };

export type UuidString = string & { readonly __brand: "Uuid" };

export type DecimalString = string & { readonly __brand: "Decimal" };

export type RefId<TEntity extends string = string> = string & { readonly __ref: TEntity };

export type EnumValue<TEnum extends string = string> = string & { readonly __enum: TEnum };

export type DeleteBehavior = (readonly ["restrict", "cascade", "setNull"])[number];

export interface StringType {
  readonly kind: "string";
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly trim?: boolean;
  /**
   * Values that differ only in letter case are the same value: to a unique
   * constraint, to a lookup and to sorting. The value is stored as written.
   * An e-mail address is compared this way unless it says otherwise.
   * SQLite folds only a-z: "ÅSE" and "åse" stay two values there.
   */
  readonly caseInsensitive?: boolean;
  readonly format?: "plain" | "email" | "url" | "phone" | "slug" | "uuid" | "countryCode" | "currencyCode";
}

export interface TextType {
  readonly kind: "text";
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly richFormat?: "plain" | "markdown";
}

export interface IntType {
  readonly kind: "int";
  readonly bits?: 32 | 64;
  readonly min?: number;
  readonly max?: number;
}

export interface DecimalType {
  readonly kind: "decimal";
  readonly precision: number;
  readonly scale: number;
  readonly min?: string;
  readonly max?: string;
}

export interface FloatType {
  readonly kind: "float";
  readonly min?: number;
  readonly max?: number;
}

export interface BoolType {
  readonly kind: "bool";
}

export interface DateType {
  readonly kind: "date";
  readonly min?: string;
  readonly max?: string;
}

export interface DateTimeType {
  readonly kind: "datetime";
  readonly timezoneAware?: boolean;
}

export interface TimeType {
  readonly kind: "time";
}

export interface DurationType {
  readonly kind: "duration";
  readonly unit: "ms" | "seconds" | "minutes" | "hours" | "days";
  readonly min?: number;
  readonly max?: number;
}

export interface MoneyType {
  readonly kind: "money";
  readonly defaultCurrency?: string;
  readonly allowedCurrencies?: readonly string[];
  /** Minimum amount in minor units (e.g., cents / øre). */
  readonly minMinor?: number;
  /** Maximum amount in minor units. */
  readonly maxMinor?: number;
  readonly allowNegative?: boolean;
}

export interface EnumType<TName extends string = string> {
  readonly kind: "enum";
  readonly enumName: TName;
}

export interface RefType<TEntity extends string = string> {
  readonly kind: "ref";
  readonly entity: TEntity;
  readonly onDelete?: DeleteBehavior;
}

export interface StructType<TName extends string = string> {
  readonly kind: "struct";
  readonly structName: TName;
}

export interface ListType<TItem extends TypeDescriptor = TypeDescriptor> {
  readonly kind: "list";
  readonly item: TItem;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly uniqueItems?: boolean;
}

export interface MapType<TValue extends TypeDescriptor = TypeDescriptor> {
  readonly kind: "map";
  readonly value: TValue;
  readonly maxEntries?: number;
}

export interface FileType {
  readonly kind: "file";
  readonly acceptMimeTypes?: readonly string[];
  readonly maxSizeBytes?: number;
}

export interface JsonType {
  readonly kind: "json";
  readonly maxBytes?: number;
}

export interface BytesType {
  readonly kind: "bytes";
  readonly maxBytes?: number;
}

export type TypeDescriptor =
  | StringType
  | TextType
  | IntType
  | DecimalType
  | FloatType
  | BoolType
  | DateType
  | DateTimeType
  | TimeType
  | DurationType
  | MoneyType
  | EnumType
  | RefType
  | StructType
  | ListType
  | MapType
  | FileType
  | JsonType
  | BytesType;

// ---------------------------------------------------------------------------
// Type-level inference from TypeDescriptor -> TypeScript value type
// ---------------------------------------------------------------------------

export type InferType<T extends TypeDescriptor> =
  T extends StringType ? (T["format"] extends "uuid" ? UuidString : string)
  : T extends TextType ? string
  : T extends IntType ? number
  : T extends DecimalType ? DecimalString
  : T extends FloatType ? number
  : T extends BoolType ? boolean
  : T extends DateType ? IsoDateString
  : T extends DateTimeType ? IsoDateTimeString
  : T extends TimeType ? IsoTimeString
  : T extends DurationType ? number
  : T extends MoneyType ? MoneyValue
  : T extends EnumType<infer E> ? EnumValue<E>
  : T extends RefType<infer R> ? RefId<R>
  : T extends StructType ? Record<string, unknown>
  : T extends ListType<infer I> ? readonly InferType<I>[]
  : T extends MapType<infer V> ? Readonly<Record<string, InferType<V>>>
  : T extends FileType ? FileValue
  : T extends JsonType ? unknown
  : T extends BytesType ? Uint8Array
  : never;

export type SemanticTone = (readonly ["neutral", "info", "success", "warning", "danger"])[number];

export interface EnumOptionDef<TValue extends string = string> {
  readonly value: TValue;
  readonly label: LocalizedText;
  readonly description?: LocalizedText;
  readonly tone?: SemanticTone;
  readonly icon?: string;
}

export interface EnumDef<TValues extends string = string> {
  readonly kind: "enumDef";
  readonly description?: LocalizedText;
  readonly values: readonly EnumOptionDef<TValues>[];
}

export interface StructDef<TFields extends FieldMap = FieldMap> {
  readonly kind: "structDef";
  readonly description?: LocalizedText;
  readonly fields: TFields;
}

export type PrivacyClassification = (readonly ["public", "internal", "pii", "sensitive", "secret"])[number];

export interface FieldMetadata {
  readonly label?: LocalizedText;
  readonly description?: LocalizedText;
  readonly placeholder?: LocalizedText;
  readonly hint?: LocalizedText;
  readonly required?: boolean;
  readonly nullable?: boolean;
  readonly default?: unknown;
  /** Value cannot be modified after creation. */
  readonly immutable?: boolean;
  /** Value must be unique within entity (or within tenant if tenantScoped). */
  readonly unique?: boolean;
  /** Never accepted in write inputs; managed by server/computed logic. */
  readonly readOnly?: boolean;
  /** Accepted in write inputs, never returned in read DTOs (e.g. passwords). */
  readonly writeOnly?: boolean;
  /** Omitted from summary/list projections by default; loaded in detail views. */
  readonly detailOnly?: boolean;
  /** Exposed for sorting, searching, or filtering in list queries. */
  readonly sortable?: boolean;
  readonly searchable?: boolean;
  readonly filterable?: boolean;
  /** Privacy / compliance tag for logging redaction, GDPR export, and encryption. */
  readonly privacy?: PrivacyClassification;
  /** Declarative computed/derived value expression (read-only). */
  readonly computed?: Expr<unknown>;
  /** Additional domain validation rule evaluated against the field or entity. */
  readonly validate?: Expr<boolean>;
  readonly validationMessage?: LocalizedText;
}

export interface FieldDef<
  TType extends TypeDescriptor = TypeDescriptor,
  TNullable extends boolean = boolean,
  TRequired extends boolean = boolean,
> extends FieldMetadata {
  readonly kind: "field";
  readonly type: TType;
  readonly nullable?: TNullable;
  readonly required?: TRequired;
}

export type FieldMap = Readonly<Record<string, FieldDef>>;

export type InferFieldValue<F extends FieldDef> =
  F extends FieldDef<infer TType, infer TNullable, infer TRequired>
    ? TNullable extends true
      ? InferType<TType> | null
      : TRequired extends true
        ? InferType<TType>
        : InferType<TType> | undefined
    : never;

export type InferFieldsShape<TFields extends FieldMap> = {
  readonly [K in keyof TFields]: InferFieldValue<TFields[K]>;
};

// ---------------------------------------------------------------------------
// Ergonomic Field Constructors (`f.*`)
// ---------------------------------------------------------------------------

export type FieldOpts<TNullable extends boolean = false, TRequired extends boolean = false> = Omit<
  FieldMetadata,
  "nullable" | "required"
> & {
  readonly nullable?: TNullable;
  readonly required?: TRequired;
};
