import { error, info, warning, type Diagnostic } from "../../toolkit/core/diagnostics.ts";
import type { BinaryExpr, BinaryOp, Expr, FieldRefExpr, LiteralExpr, UnaryExpr, UnaryOp } from "../../toolkit/core/expr.ts";
import { pluralize, snakeCase } from "../../toolkit/core/naming.ts";
import type { FieldDef, TypeDescriptor } from "../../toolkit/core/types.ts";
import type { AppIR } from "../../toolkit/compiler/ir.ts";
import {
  findField,
  isAlwaysPresent,
  primaryKeyType,
  scopeTargetEntity,
  type ResolvedEntity,
  type ResolvedField,
} from "../../toolkit/compiler/resolve.ts";

/**
 * Dialect-neutral relational model.
 *
 * `buildRelationalSchema` lowers the resolved entities of an `AppIR` into
 * tables, columns, constraints, and indexes. The model is plain JSON: it is
 * rendered to DDL by a dialect (`dialect.ts`) and emitted verbatim as a schema
 * snapshot, which is what future migration diffing compares.
 *
 * Constraint predicates stay in the DSL's own Expression AST, rewritten so
 * that every field reference names a physical column.
 */

export type ColumnType =
  | { readonly kind: "uuid" }
  | { readonly kind: "text" }
  | { readonly kind: "varchar"; readonly length: number }
  | { readonly kind: "int" }
  | { readonly kind: "bigint" }
  | { readonly kind: "decimal"; readonly precision: number; readonly scale: number }
  | { readonly kind: "float" }
  | { readonly kind: "bool" }
  | { readonly kind: "date" }
  | { readonly kind: "datetime"; readonly timezoneAware: boolean }
  | { readonly kind: "time" }
  | { readonly kind: "json" }
  | { readonly kind: "bytes" };

export type ColumnDefault =
  | { readonly kind: "value"; readonly value: string | number | boolean }
  | { readonly kind: "json"; readonly value: unknown }
  | { readonly kind: "now" };

export interface Column {
  readonly name: string;
  readonly type: ColumnType;
  readonly nullable: boolean;
  readonly default?: ColumnDefault;
  /** Database-generated ascending integer key. */
  readonly identity?: boolean;
  /** Entity field stored in this column (absent on system tables). */
  readonly field?: string;
  /** Text compared without regard to letter case: by unique constraints, lookups and sorting. */
  readonly caseInsensitive?: boolean;
}

export interface CheckConstraint {
  readonly name: string;
  /** Predicate over this table's columns. */
  readonly expr: Expr<boolean>;
}

export interface Index {
  readonly name: string;
  readonly columns: readonly string[];
  readonly unique: boolean;
  /** Partial-index predicate over this table's columns. */
  readonly where?: Expr<boolean>;
}

export interface ForeignKey {
  readonly name: string;
  readonly columns: readonly string[];
  readonly refTable: string;
  readonly refColumns: readonly string[];
  /** `noAction` only checks that the parent exists; it is used for tenant guards, which never act on delete. */
  readonly onDelete: "restrict" | "cascade" | "setNull" | "noAction";
  /** With `setNull` on a key of several columns: the only one of them that is cleared. The others say whose row it is. */
  readonly cleared?: string;
}

export interface FullTextIndex {
  readonly name: string;
  readonly columns: readonly string[];
}

export interface Table {
  readonly name: string;
  /** Entity this table stores; absent for system tables. */
  readonly entity?: string;
  readonly purpose?: string;
  readonly columns: readonly Column[];
  readonly primaryKey: readonly string[];
  readonly checks: readonly CheckConstraint[];
  readonly indexes: readonly Index[];
  readonly foreignKeys: readonly ForeignKey[];
  readonly fullText: readonly FullTextIndex[];
  /** Rows may be inserted, but never updated, replaced or deleted. */
  readonly appendOnly?: boolean;
  /** Append-only tables: rows whose `column` lies more than `days` back may be deleted after all. */
  readonly retention?: { readonly column: string; readonly days: number };
}

export interface RelationalSchema {
  readonly schemaVersion: 1;
  readonly tables: readonly Table[];
}

// A type alias (not an interface) so it stays assignable to the generator contract's option record.
export type SchemaOptions = {
  /** Explicit table name per entity; defaults to the pluralized snake_case entity name. */
  readonly tableNames?: Readonly<Record<string, string>>;
  /** Emit the infrastructure tables the spec implies (audit log, outbox, job queue, ...). Defaults to true. */
  readonly systemTables?: boolean;
  /** Prefix for infrastructure tables, keeping them apart from entity tables. Defaults to `sys_`. */
  readonly systemTablePrefix?: string;
  /**
   * Emit the tables a backend needs to know who is signed in: tenants, users,
   * role assignments, and sessions. The specification refers to these only
   * through the actor, so they exist only for targets that ask for them.
   */
  readonly identityTables?: boolean;
};

// ---------------------------------------------------------------------------
// Expression helpers (column-level AST)
// ---------------------------------------------------------------------------

const col = (name: string): FieldRefExpr<unknown> => ({ kind: "field", scope: "self", path: [name] });
const lit = (value: unknown): LiteralExpr<unknown> => ({ kind: "literal", value });
const bin = (op: BinaryOp, left: Expr<unknown>, right: Expr<unknown>): BinaryExpr<boolean> => ({ kind: "binary", op, left, right });
const un = <T>(op: UnaryOp, operand: Expr<unknown>): UnaryExpr<T> => ({ kind: "unary", op, operand });

class NotEnforceable extends Error {}

/** `"5"` as `"5.00"` for scale 2: decimals kept as text are only equal when they are written alike. */
export function decimalText(value: string, scale: number): string {
  const match = /^(-?)0*(\d+?)(?:\.(\d+))?$/.exec(value);
  const fraction = (match?.[3] ?? "").replace(/0+$/, "");
  if (match === null || fraction.length > scale) return value;
  return `${match[1] ?? ""}${match[2] ?? "0"}${scale > 0 ? `.${fraction.padEnd(scale, "0")}` : ""}`;
}

/** `"12:30:00"` as `"12:30"`: a time of day is stored in one form, with seconds only when there are any. */
export const timeText = (value: string): string => value.replace(/^(\d\d:\d\d):00$/, "$1");

/** `"2026-05-01T12:00+02:00"` as `"2026-05-01T10:00:00.000Z"`, the one form a moment is stored in. Without an offset it is in UTC. */
export function momentText(value: string): string {
  const moment = new Date(/T.*(Z|[+-]\d\d:\d\d)$/.test(value) ? value : `${value}Z`);
  return Number.isNaN(moment.getTime()) ? value : moment.toISOString();
}

/**
 * A comparison with its written-out moments in the form they are stored in.
 * They are compared as text, where "12:00:00Z" is not "12:00:00.000Z".
 * `kindOf` tells whether a field holds a moment or a time of day.
 */
export function withStoredMoments(expr: Expr<unknown>, kindOf: (field: FieldRefExpr<unknown>) => string | undefined): Expr<unknown> {
  if (expr.kind !== "binary" || !["eq", "neq", "lt", "lte", "gt", "gte", "in"].includes(expr.op)) return expr;
  const kind = (x: Expr<unknown>): string | undefined => {
    switch (x.kind) {
      case "field":
        return kindOf(x);
      case "context":
        return x.key === "now" ? "datetime" : undefined;
      case "if":
        return kind(x.then) ?? kind(x.else);
      case "coalesce":
        return x.values.map(kind).find((found) => found !== undefined);
      default:
        return undefined;
    }
  };
  const found = kind(expr.left) ?? kind(expr.right);
  const text = found === "datetime" ? momentText : found === "time" ? timeText : undefined;
  if (text === undefined) return expr;
  const one = (value: unknown): unknown => (typeof value === "string" ? text(value) : value);
  const stored = (x: Expr<unknown>): Expr<unknown> => {
    switch (x.kind) {
      case "literal":
        return { ...x, value: Array.isArray(x.value) ? x.value.map(one) : one(x.value) };
      case "if":
        return { ...x, then: stored(x.then), else: stored(x.else) };
      case "coalesce":
        return { ...x, values: x.values.map(stored) };
      default:
        return x;
    }
  };
  return { ...expr, left: stored(expr.left), right: stored(expr.right) };
}

const STRUCTURED_KINDS: readonly TypeDescriptor["kind"][] = ["struct", "list", "map", "json", "file"];

/** SQLite has no limit, but names this short stay portable to engines that do (PostgreSQL keeps 63 bytes). */
const MAX_IDENTIFIER = 63;

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Names a column cannot have: `rowid` is how full-text indexes find a row, and `rank` is a part of the index itself. */
const RESERVED_COLUMNS = ["rowid"];
const RESERVED_FTS_COLUMNS = ["rank"];
/** Tables a full-text index keeps its data in. */
const FTS_SHADOWS = ["data", "idx", "content", "docsize", "config"];

/** Keeps identifiers within engine limits while staying unique and deterministic. */
export function identifier(name: string): string {
  return name.length <= MAX_IDENTIFIER ? name : `${name.slice(0, MAX_IDENTIFIER - 9)}_${fnv1a(name)}`;
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

export interface SchemaBuild {
  readonly schema: RelationalSchema;
  readonly diagnostics: readonly Diagnostic[];
  /** `table.constraint` or `table.index` -> the place in the specification that asked for it. */
  readonly origins: ReadonlyMap<string, string>;
}

export function buildRelationalSchema(ir: AppIR, options: SchemaOptions = {}): SchemaBuild {
  const diagnostics: Diagnostic[] = [];
  const origins = new Map<string, string>();
  const { spec, resolved } = ir;
  const sharedSchema = spec.security.tenancy.mode === "sharedSchema";
  const systemPrefix = options.systemTablePrefix ?? "sys_";

  const tableName = (entityName: string): string =>
    options.tableNames?.[entityName] ?? pluralizeLast(snakeCase(entityName));

  /** Tenants share tables only in `sharedSchema` mode; then every tenant-scoped table carries `tenant_id`. */
  const isTenantTable = (entity: ResolvedEntity | undefined): boolean =>
    sharedSchema && entity !== undefined && entity.fields.some((f) => f.origin === "tenantScoped");

  /** A key people choose is theirs within the tenant: another tenant may use the same, and is not told that it is taken. */
  const hasKeyPerTenant = (entity: ResolvedEntity | undefined): boolean => {
    const kind = entity !== undefined ? spec.entities[entity.name]?.primaryKey?.kind : undefined;
    return isTenantTable(entity) && (kind === "natural" || kind === "composite");
  };

  // Tables that tenant-scoped records point at need (tenant_id, key) to be a key of its own,
  // so a reference can be tied to the tenant as well as to the row.
  const tenantParents = new Set<string>();
  for (const entity of Object.values(resolved.entities)) {
    if (!isTenantTable(entity)) continue;
    for (const f of entity.fields) {
      const target = f.def.type.kind === "ref" ? resolved.entities[f.def.type.entity] : undefined;
      if (target && isTenantTable(target) && target.primaryKey.length === 1) tenantParents.add(target.name);
    }
  }

  /** Whether a resolved field is physically stored on its entity's table. */
  const isStored = (f: ResolvedField): boolean =>
    f.def.computed === undefined && (f.origin !== "tenantScoped" || sharedSchema);

  /** Scalar column a field can be addressed by in predicates and indexes. */
  const scalarColumn = (f: ResolvedField): string =>
    f.def.type.kind === "money" ? `${snakeCase(f.name)}_minor` : snakeCase(f.name);

  const columnType = (type: TypeDescriptor): ColumnType => {
    switch (type.kind) {
      case "string":
        if (type.format === "uuid") return { kind: "uuid" };
        return type.maxLength !== undefined ? { kind: "varchar", length: type.maxLength } : { kind: "text" };
      case "text":
        return { kind: "text" };
      case "int":
        return type.bits === 64 ? { kind: "bigint" } : { kind: "int" };
      case "decimal":
        return { kind: "decimal", precision: type.precision, scale: type.scale };
      case "float":
        return { kind: "float" };
      case "bool":
        return { kind: "bool" };
      case "date":
        return { kind: "date" };
      case "datetime":
        return { kind: "datetime", timezoneAware: type.timezoneAware !== false };
      case "time":
        return { kind: "time" };
      case "duration":
        return { kind: "bigint" };
      case "enum":
        // Membership is enforced by a CHECK, so adding a value never rewrites the column.
        return { kind: "text" };
      case "ref": {
        const target = primaryKeyType(resolved.entities[type.entity]);
        return target ? columnType(target) : { kind: "uuid" };
      }
      case "bytes":
        return { kind: "bytes" };
      case "money":
      case "struct":
      case "list":
      case "map":
      case "file":
      case "json":
        return { kind: "json" };
    }
  };

  const scalarDefault = (def: FieldDef): ColumnDefault | undefined => {
    const value = def.default;
    if (value === undefined || value === null) return undefined;
    if (def.type.kind === "decimal" && typeof value === "string") return { kind: "value", value: decimalText(value, def.type.scale) };
    if (def.type.kind === "time" && typeof value === "string") return { kind: "value", value: timeText(value) };
    if (def.type.kind === "datetime" && typeof value === "string") return { kind: "value", value: momentText(value) };
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      return { kind: "value", value };
    }
    return { kind: "json", value };
  };

  // -- Predicate lowering: entity-level expression -> column-level expression --

  const lower = (entity: ResolvedEntity, expr: Expr<unknown>): Expr<unknown> => {
    const fieldOf = (ref: Expr<unknown>): ResolvedField | undefined => {
      if (ref.kind !== "field" || ref.scope !== "self" || ref.path.length !== 1) return undefined;
      return findField(entity, ref.path[0] ?? "");
    };
    const go = (x: Expr<unknown>): Expr<unknown> => {
      switch (x.kind) {
        case "literal":
          if (x.value !== null && typeof x.value === "object" && !Array.isArray(x.value)) {
            throw new NotEnforceable("it compares against a structured literal");
          }
          return x;
        case "field": {
          if (x.scope !== "self") throw new NotEnforceable(`it reads "${x.scope}" values, which exist only during a request`);
          if (x.path.length !== 1) throw new NotEnforceable(`it reads "${x.path.join(".")}" across a relation or nested value`);
          const target = fieldOf(x);
          if (!target || !isStored(target)) throw new NotEnforceable(`"${x.path.join(".")}" is not a stored column`);
          if (target.def.type.kind === "money") {
            throw new NotEnforceable(`money field "${target.name}" must be read through e.moneyAmount or e.moneyCurrency`);
          }
          return col(scalarColumn(target));
        }
        case "unary": {
          const target = fieldOf(x.operand);
          if (x.op === "moneyAmount" || x.op === "moneyCurrency") {
            if (!target || target.def.type.kind !== "money" || !isStored(target)) {
              throw new NotEnforceable(`${x.op} must be applied directly to a stored money field`);
            }
            return col(`${snakeCase(target.name)}_${x.op === "moneyAmount" ? "minor" : "currency"}`);
          }
          if ((x.op === "isNull" || x.op === "isNotNull") && target?.def.type.kind === "money" && isStored(target)) {
            return un(x.op, col(scalarColumn(target)));
          }
          if (x.op === "length" && target && STRUCTURED_KINDS.includes(target.def.type.kind)) {
            throw new NotEnforceable(`it measures the length of the structured field "${target.name}"`);
          }
          return { ...x, operand: go(x.operand) };
        }
        case "binary":
          return { ...x, left: go(x.left), right: go(x.right) };
        case "logical":
          return { ...x, operands: x.operands.map((o) => go(o) as Expr<boolean>) };
        case "if":
          return { ...x, condition: go(x.condition) as Expr<boolean>, then: go(x.then), else: go(x.else) };
        case "coalesce":
          return { ...x, values: x.values.map(go) };
        case "context":
          throw new NotEnforceable(`it depends on the request context ("${x.key}")`);
        case "aggregate":
          throw new NotEnforceable(`it aggregates over the relation "${x.relation}"`);
        case "param":
        case "hasPermission":
        case "hasRole":
        case "call":
          throw new NotEnforceable(`it uses "${x.kind}", which only the application layer can evaluate`);
      }
    };
    return go(expr);
  };

  // -- Entity tables --------------------------------------------------------

  /** Whether the database can keep the values of a field apart. Says so when it cannot: a constraint that was asked for is never just left out. */
  const canBeUnique = (entity: ResolvedEntity, f: ResolvedField, path: string): boolean => {
    const { kind } = f.def.type;
    // In a single-tenant application the tenant is no column, and there is nothing to keep apart.
    if (f.origin === "tenantScoped") return true;
    const why = !isStored(f)
      ? "it is computed, and has no column"
      : kind === "money"
        ? "an amount and its currency are two columns"
        : STRUCTURED_KINDS.includes(kind)
          ? `a ${kind} value is stored as JSON text, where the same content can be written in several ways`
          : undefined;
    if (why === undefined) return true;
    diagnostics.push(
      error("UNIQUE_NOT_SUPPORTED", path, `"${entity.name}.${f.name}" cannot be unique: ${why}.`, "Make a plain field unique instead, such as a string holding what identifies the record."),
    );
    return false;
  };

  /** Different field names can give the same column name, and some names belong to the database. */
  const checkColumnNames = (entity: ResolvedEntity, columns: readonly Column[]): void => {
    const owners = new Map<string, string>();
    const reported = new Set<string>();
    for (const { name, field = "" } of columns) {
      const owner = owners.get(name);
      owners.set(name, owner ?? field);
      if (reported.has(field)) continue;
      const path = `entities.${entity.name}.fields.${field}`;
      if (owner !== undefined) {
        reported.add(field);
        diagnostics.push(error("SQL_COLUMN_NAME_COLLISION", path, `Fields "${owner}" and "${field}" of "${entity.name}" would both be stored in the column "${name}".`, "Rename one of them. Letter case and anything but a-z and 0-9 is lost in a column name, and a money field takes two: _minor and _currency."));
      } else if (snakeCase(field) === "" || RESERVED_COLUMNS.includes(name)) {
        reported.add(field);
        diagnostics.push(error("SQL_RESERVED_NAME", path, `Field "${field}" of "${entity.name}" cannot name a column: ${snakeCase(field) === "" ? "nothing is left of it when anything but a-z and 0-9 is taken out" : `"${name}" is what SQLite calls the number of a row`}.`, "Rename the field. Its label can say anything."));
      }
    }
  };

  const buildEntityTable = (entity: ResolvedEntity): Table => {
    const def = spec.entities[entity.name];
    const table = tableName(entity.name);
    const tenantScoped = isTenantTable(entity);
    const columns: Column[] = [];
    const checks: CheckConstraint[] = [];
    const indexes: Index[] = [];
    const foreignKeys: ForeignKey[] = [];
    const usedNames = new Set<string>();

    const unique = (base: string): string => {
      let candidate = identifier(base);
      for (let n = 2; usedNames.has(candidate); n++) candidate = identifier(`${base}_${n}`);
      usedNames.add(candidate);
      return candidate;
    };
    /** What is being read from the specification, for whoever has something to say about the result. */
    let origin = `entities.${entity.name}`;
    const check = (suffix: string, expr: Expr<boolean>): void => {
      const name = unique(`ck_${table}_${suffix}`);
      origins.set(`${table}.${name}`, origin);
      checks.push({ name, expr });
    };
    const range = (column: string, min: unknown, max: unknown): void => {
      if (min !== undefined) check(`${column}_min`, bin("gte", col(column), lit(min)));
      if (max !== undefined) check(`${column}_max`, bin("lte", col(column), lit(max)));
    };

    for (const resolvedField of entity.fields) {
      if (!isStored(resolvedField)) continue;
      origin = `entities.${entity.name}.fields.${resolvedField.name}`;
      const fieldDef = resolvedField.def;
      const type = fieldDef.type;
      const name = snakeCase(resolvedField.name);
      const nullable = !isAlwaysPresent(fieldDef);
      const defaultValue = scalarDefault(fieldDef);
      const base = { nullable, field: resolvedField.name };

      if (type.kind === "money") {
        const amount = `${name}_minor`;
        const currency = `${name}_currency`;
        const preset = (fieldDef.default ?? undefined) as { amountMinor?: number; currency?: string } | undefined;
        // A default currency only applies where the amount is mandatory; otherwise it would break the pairing rule.
        const currencyDefault = preset?.currency ?? (nullable ? undefined : type.defaultCurrency);
        columns.push({
          ...base,
          name: amount,
          type: { kind: "bigint" },
          ...(preset?.amountMinor !== undefined ? { default: { kind: "value", value: preset.amountMinor } as const } : {}),
        });
        columns.push({
          ...base,
          name: currency,
          type: { kind: "varchar", length: 3 },
          ...(currencyDefault !== undefined ? { default: { kind: "value", value: currencyDefault } as const } : {}),
        });
        range(amount, type.minMinor ?? (type.allowNegative === false ? 0 : undefined), type.maxMinor);
        check(`${currency}_format`, bin("eq", un("length", col(currency)), lit(3)));
        if (type.allowedCurrencies && type.allowedCurrencies.length > 0) {
          check(`${currency}_allowed`, bin("in", col(currency), lit(type.allowedCurrencies)));
        }
        if (nullable) {
          check(`${name}_paired`, bin("eq", un("isNull", col(amount)), un("isNull", col(currency))));
        }
        continue;
      }

      const isTimestamp = resolvedField.origin === "timestamps" && type.kind === "datetime" && !nullable;
      const isIdentity = resolvedField.origin === "primaryKey" && type.kind === "int";
      columns.push({
        ...base,
        name,
        type: columnType(type),
        ...(isTimestamp ? { default: { kind: "now" } as const } : defaultValue !== undefined ? { default: defaultValue } : {}),
        ...(isIdentity ? { identity: true } : {}),
        ...(type.kind === "string" && type.caseInsensitive === true ? { caseInsensitive: true } : {}),
      });

      switch (type.kind) {
        case "string":
          if (type.minLength !== undefined) check(`${name}_min_length`, bin("gte", un("length", col(name)), lit(type.minLength)));
          if (type.pattern !== undefined) check(`${name}_pattern`, bin("matches", col(name), lit(type.pattern)));
          break;
        case "text":
          if (type.minLength !== undefined) check(`${name}_min_length`, bin("gte", un("length", col(name)), lit(type.minLength)));
          if (type.maxLength !== undefined) check(`${name}_max_length`, bin("lte", un("length", col(name)), lit(type.maxLength)));
          break;
        case "int":
        case "float":
        case "duration":
        case "decimal":
        case "date":
          range(name, type.min, type.max);
          break;
        case "enum": {
          const values = spec.enums[type.enumName]?.values.map((o) => o.value) ?? [];
          if (values.length > 0) check(`${name}_enum`, bin("in", col(name), lit(values)));
          break;
        }
        case "ref": {
          const target = resolved.entities[type.entity];
          const targetKey = target?.primaryKey[0];
          if (target && target.primaryKey.length === 1 && targetKey !== undefined) {
            const refTable = tableName(type.entity);
            const refColumn = snakeCase(targetKey);
            const onDelete = type.onDelete ?? "restrict";
            const plain = { columns: [name], refTable, refColumns: [refColumn] };
            // Between two tenant-scoped tables the tenant is part of the key, so the
            // database itself refuses a reference into another tenant's rows.
            const guarded = { columns: ["tenant_id", name], refTable, refColumns: ["tenant_id", refColumn] };
            const sameTenant = tenantScoped && isTenantTable(target);
            if (!sameTenant && hasKeyPerTenant(target)) {
              diagnostics.push(
                error(
                  "SQL_KEY_NOT_SHARED",
                  origin,
                  `"${entity.name}.${resolvedField.name}" refers to "${target.name}", whose key is chosen within each tenant, but "${entity.name}" belongs to all of them: the same key can stand for several records.`,
                  `Give "${target.name}" the default key, or make "${entity.name}" tenant-scoped.`,
                ),
              );
            } else if (!sameTenant) {
              foreignKeys.push({ name: unique(`fk_${table}_${name}`), ...plain, onDelete });
            } else if (onDelete !== "setNull") {
              foreignKeys.push({ name: unique(`fk_${table}_${name}`), ...guarded, onDelete });
            } else if (hasKeyPerTenant(target)) {
              foreignKeys.push({ name: unique(`fk_${table}_${name}`), ...guarded, onDelete, cleared: name });
            } else {
              // SET NULL on the composite key would clear tenant_id too, so the action
              // stays on the plain key and a second, passive key guards the tenant.
              foreignKeys.push({ name: unique(`fk_${table}_${name}`), ...plain, onDelete });
              foreignKeys.push({ name: unique(`fk_${table}_${name}_tenant`), ...guarded, onDelete: "noAction" });
            }
          }
          break;
        }
        default:
          break;
      }

      if (fieldDef.validate !== undefined) {
        origin += ".validate";
        try {
          check(`${name}_valid`, lower(entity, fieldDef.validate) as Expr<boolean>);
        } catch (cause) {
          if (!(cause instanceof NotEnforceable)) throw cause;
          diagnostics.push(
            info(
              "SQL_RULE_NOT_ENFORCED",
              `entities.${entity.name}.fields.${resolvedField.name}.validate`,
              `Validation of "${entity.name}.${resolvedField.name}" is not a CHECK constraint because ${cause.message}; the application layer must enforce it.`,
            ),
          );
        }
      }
    }

    checkColumnNames(entity, columns);

    def?.invariants?.forEach((invariant, i) => {
      origin = `entities.${entity.name}.invariants[${i}]`;
      try {
        check(snakeCase(invariant.code), lower(entity, invariant.rule) as Expr<boolean>);
      } catch (cause) {
        if (!(cause instanceof NotEnforceable)) throw cause;
        diagnostics.push(
          info(
            "SQL_RULE_NOT_ENFORCED",
            `entities.${entity.name}.invariants[${i}]`,
            `Invariant "${invariant.code}" is not a CHECK constraint because ${cause.message}; the application layer must enforce it.`,
          ),
        );
      }
    });

    // Uniqueness is per tenant when tenants share tables.
    const tenantPrefix = (cols: readonly string[]): string[] =>
      tenantScoped && !cols.includes("tenant_id") ? ["tenant_id", ...cols] : [...cols];

    for (const resolvedField of entity.fields) {
      if (resolvedField.def.unique !== true || !canBeUnique(entity, resolvedField, `entities.${entity.name}.fields.${resolvedField.name}`)) continue;
      const column = scalarColumn(resolvedField);
      indexes.push({ name: unique(`uq_${table}_${column}`), columns: tenantPrefix([column]), unique: true });
    }

    def?.indexes?.forEach((index, i) => {
      const path = `entities.${entity.name}.indexes[${i}]`;
      const members = index.fields.map((fieldName) => findField(entity, fieldName)).filter((f) => f !== undefined);
      if (index.unique === true && !members.map((f) => canBeUnique(entity, f, path)).every(Boolean)) return;
      const cols: string[] = [];
      for (const fieldName of index.fields) {
        const target = findField(entity, fieldName);
        if (target && isStored(target)) cols.push(scalarColumn(target));
      }
      if (cols.length === 0) return;
      let where: Expr<boolean> | undefined;
      if (index.where !== undefined) {
        try {
          where = lower(entity, index.where) as Expr<boolean>;
        } catch (cause) {
          if (!(cause instanceof NotEnforceable)) throw cause;
          diagnostics.push(
            warning(
              "SQL_INDEX_SKIPPED",
              path,
              `Index on ${cols.join(", ")} is omitted: its predicate cannot be evaluated by the database because ${cause.message}.`,
            ),
          );
          return;
        }
      }
      const isUnique = index.unique === true;
      const name = unique(index.name ?? `${isUnique ? "uq" : "idx"}_${table}_${cols.join("_")}`);
      origins.set(`${table}.${name}`, path);
      indexes.push({
        name,
        columns: isUnique ? tenantPrefix(cols) : cols,
        unique: isUnique,
        ...(where !== undefined ? { where } : {}),
      });
    });

    const key = entity.primaryKey
      .map((k) => findField(entity, k))
      .filter((f): f is ResolvedField => f !== undefined)
      .map(scalarColumn);
    const primaryKey = hasKeyPerTenant(entity) ? tenantPrefix(key) : key;

    if (tenantScoped && tenantParents.has(entity.name) && !hasKeyPerTenant(entity)) {
      indexes.push({ name: unique(`uq_${table}_tenant_id_${primaryKey.join("_")}`), columns: ["tenant_id", ...primaryKey], unique: true });
    }

    // Referencing columns are joined and cascaded on constantly; index them unless an index already leads with them.
    for (const fk of foreignKeys) {
      const referencing = fk.columns[fk.columns.length - 1];
      // A passive tenant guard shares its column with the plain key, which is indexed already.
      if (referencing === undefined || fk.onDelete === "noAction") continue;
      const leadsWith = (cols: readonly string[]): boolean => fk.columns.every((c, i) => cols[i] === c);
      const covered = leadsWith(primaryKey) || indexes.some((ix) => ix.where === undefined && leadsWith(ix.columns));
      if (!covered) indexes.push({ name: unique(`idx_${table}_${referencing}`), columns: [...fk.columns], unique: false });
    }

    const fullText: FullTextIndex[] = (def?.fullText ?? []).map((ft, i) => {
      const name = unique(ft.name);
      const path = `entities.${entity.name}.fullText[${i}]`;
      origins.set(`${table}.${name}`, path);
      const stored = ft.fields
        .map((fieldName) => findField(entity, fieldName))
        .filter((f): f is ResolvedField => f !== undefined && isStored(f))
        .map(scalarColumn);
      for (const column of stored) {
        if (!RESERVED_FTS_COLUMNS.includes(column) && column !== name.toLowerCase()) continue;
        diagnostics.push(error("SQL_RESERVED_NAME", path, `Full-text index "${name}" cannot cover a column called "${column}": SQLite has another use for that name there.`, column === "rank" ? "Rename the field." : "Give the index another name."));
      }
      return { name, columns: stored };
    });

    for (const [relationName, relation] of Object.entries(def?.relations ?? {})) {
      const target = resolved.entities[relation.target];
      const key = findField(target, relation.foreignKey);
      if (relation.kind !== "hasOne" || target === undefined || key === undefined || key.def.unique === true) continue;
      const alone = (names: readonly string[]): boolean => names.length === 1 && names[0] === relation.foreignKey;
      if (alone(target.primaryKey) || spec.entities[target.name]?.indexes?.some((index) => index.unique === true && alone(index.fields)) === true) continue;
      diagnostics.push(
        warning(
          "HAS_ONE_NOT_UNIQUE",
          `entities.${entity.name}.relations.${relationName}`,
          `"${entity.name}" has one "${relationName}", but nothing keeps several "${target.name}" records from pointing at the same one.`,
          `Set unique: true on "${target.name}.${relation.foreignKey}".`,
        ),
      );
    }

    return { name: table, entity: entity.name, columns, primaryKey, checks, indexes, foreignKeys, fullText };
  };

  // Sorted by name so output never depends on object key order (an IR read back from JSON has sorted keys).
  const tables: Table[] = Object.values(resolved.entities)
    .sort((a, b) => a.name.localeCompare(b.name, "en"))
    .map(buildEntityTable);
  if (options.systemTables !== false) {
    tables.push(...buildSystemTables(ir, systemPrefix, sharedSchema));
  }
  if (options.identityTables === true) {
    tables.push(...buildIdentityTables(ir, systemPrefix, tableName, tenantParents, hasKeyPerTenant));
  }

  // Letter case does not tell two names apart in SQL, so names are compared without it.
  const seen = new Map<string, string>();
  const reserved = (name: string, what: string, path: string, hint: string): void => {
    if (name !== "" && !/^sqlite_/i.test(name)) return;
    diagnostics.push(error("SQL_RESERVED_NAME", path, `${what} cannot be called "${name}": ${name === "" ? "that is no name" : 'SQLite keeps names that begin with "sqlite_" for itself'}.`, hint));
  };
  for (const table of tables) {
    const owner = table.entity !== undefined ? `entity "${table.entity}"` : "a system table";
    reserved(table.name, `The table of ${owner}`, table.entity !== undefined ? `entities.${table.entity}` : "database", "Rename the entity, or set a table name through the generator's tableNames option.");
    const previous = seen.get(table.name.toLowerCase());
    if (previous !== undefined) {
      diagnostics.push({
        severity: "error",
        code: "SQL_TABLE_NAME_COLLISION",
        path: table.entity !== undefined ? `entities.${table.entity}` : "database",
        message: `Table "${table.name}" is produced by both ${previous} and ${owner}.`,
        hint: "Set an explicit name through the generator's tableNames option.",
      });
    }
    seen.set(table.name.toLowerCase(), owner);
  }
  // Indexes and full-text tables live in the same namespace as tables. Names are kept apart within
  // one table as they are built; a name the specification gives twice, on two entities, is caught here.
  for (const table of tables) {
    const owner = table.entity !== undefined ? `entity "${table.entity}"` : `system table "${table.name}"`;
    for (const object of [...table.indexes.map((index) => ({ ...index, kind: "Index" })), ...table.fullText.map((ft) => ({ ...ft, kind: "Full-text index" }))]) {
      const path = origins.get(`${table.name}.${object.name}`) ?? (table.entity !== undefined ? `entities.${table.entity}` : "database");
      reserved(object.name, `${object.kind} of ${owner}`, path, "Give it another name.");
      const names = [object.name, ...(object.kind === "Index" ? [] : FTS_SHADOWS.map((part) => `${object.name}_${part}`))].map((name) => name.toLowerCase());
      const previous = names.map((name) => seen.get(name)).find((owner) => owner !== undefined);
      if (previous !== undefined) {
        diagnostics.push({
          severity: "error",
          code: "SQL_OBJECT_NAME_COLLISION",
          path,
          message: `${object.kind} "${object.name}" of ${owner} has the same name as an index or table of ${previous}; a database keeps one of each name.`,
          hint: `Give it a name of its own, for example "${table.name}_${object.name}".`,
        });
      }
      for (const name of names) seen.set(name, owner);
    }
  }

  return { schema: { schemaVersion: 1, tables }, diagnostics, origins };
}

/** Names of the identity tables, for targets that read and write them. */
export function identityTableNames(prefix = "sys_") {
  return {
    tenants: `${prefix}tenants`,
    users: `${prefix}users`,
    userRoles: `${prefix}user_roles`,
    sessions: `${prefix}sessions`,
    securityLog: `${prefix}security_log`,
    schemaInfo: `${prefix}schema_info`,
  } as const;
}

/**
 * Who can sign in, to which tenant, with which roles.
 *
 * A user belongs to exactly one tenant and is found by email alone, so emails
 * are unique across tenants. `team_id` and `department_id` are what the row
 * scopes `team` and `department` compare a record against.
 */
function buildIdentityTables(
  ir: AppIR,
  prefix: string,
  tableName: (entity: string) => string,
  tenantParents: ReadonlySet<string>,
  hasKeyPerTenant: (entity: ResolvedEntity) => boolean,
): Table[] {
  const { spec, resolved } = ir;
  const names = identityTableNames(prefix);
  const uuid = (name: string, nullable = false): Column => ({ name, type: { kind: "uuid" }, nullable });
  const text = (name: string, length?: number, nullable = false): Column => ({
    name,
    type: length !== undefined ? { kind: "varchar", length } : { kind: "text" },
    nullable,
  });
  const stamp = (name: string, nullable = false, now = !nullable): Column => ({
    name,
    type: { kind: "datetime", timezoneAware: true },
    nullable,
    ...(now ? { default: { kind: "now" } as const } : {}),
  });
  const base = { checks: [], indexes: [], foreignKeys: [], fullText: [] };
  const plans = (spec.security.tenancy.plans ?? []).map((p) => p.key);
  const roles = Object.keys(spec.security.roles).sort();

  // A team the actor belongs to is a record of the entity that team-scoped rows point at.
  const teamForeignKeys: ForeignKey[] = [];
  const teamEntity = scopeTargetEntity(resolved, "team");
  const team = teamEntity !== undefined ? resolved.entities[teamEntity] : undefined;
  const teamKey = team?.primaryKey.length === 1 ? team.primaryKey[0] : undefined;
  if (team && teamKey !== undefined && primaryKeyType(team)?.kind === "string" && hasKeyPerTenant(team)) {
    teamForeignKeys.push({
      name: identifier(`fk_${names.users}_team_id`),
      columns: ["tenant_id", "team_id"],
      refTable: tableName(team.name),
      refColumns: ["tenant_id", snakeCase(teamKey)],
      onDelete: "setNull",
      cleared: "team_id",
    });
  } else if (team && teamKey !== undefined && primaryKeyType(team)?.kind === "string") {
    teamForeignKeys.push({
      name: identifier(`fk_${names.users}_team_id`),
      columns: ["team_id"],
      refTable: tableName(team.name),
      refColumns: [snakeCase(teamKey)],
      onDelete: "setNull",
    });
    // The team must be one of the user's own tenant's teams.
    if (tenantParents.has(team.name)) {
      teamForeignKeys.push({
        name: identifier(`fk_${names.users}_team_id_tenant`),
        columns: ["tenant_id", "team_id"],
        refTable: tableName(team.name),
        refColumns: ["tenant_id", snakeCase(teamKey)],
        onDelete: "noAction",
      });
    }
  }

  return [
    {
      ...base,
      name: names.tenants,
      purpose: "Workspaces. Every tenant-scoped row belongs to exactly one.",
      columns: [uuid("id"), text("name", 120), text("plan", 64, true), stamp("created_at")],
      primaryKey: ["id"],
      checks: plans.length > 0 ? [{ name: identifier(`ck_${names.tenants}_plan`), expr: bin("in", col("plan"), lit(plans)) }] : [],
    },
    {
      ...base,
      name: names.users,
      purpose: "People who can sign in. Each belongs to one tenant; emails are stored lower-case.",
      columns: [
        uuid("id"),
        uuid("tenant_id"),
        { ...text("email", 254), caseInsensitive: true },
        text("display_name", 120),
        text("password_hash"),
        uuid("team_id", true),
        uuid("department_id", true),
        stamp("created_at"),
        stamp("disabled_at", true),
        { name: "must_change_password", type: { kind: "bool" }, nullable: false, default: { kind: "value", value: false } },
      ],
      primaryKey: ["id"],
      indexes: [
        { name: identifier(`uq_${names.users}_email`), columns: ["email"], unique: true },
        { name: identifier(`idx_${names.users}_tenant_id`), columns: ["tenant_id"], unique: false },
      ],
      foreignKeys: [
        { name: identifier(`fk_${names.users}_tenant_id`), columns: ["tenant_id"], refTable: names.tenants, refColumns: ["id"], onDelete: "cascade" },
        ...teamForeignKeys,
      ],
    },
    {
      ...base,
      name: names.userRoles,
      purpose: "Roles held by each user.",
      columns: [uuid("user_id"), text("role", 64)],
      primaryKey: ["user_id", "role"],
      checks: roles.length > 0 ? [{ name: identifier(`ck_${names.userRoles}_role`), expr: bin("in", col("role"), lit(roles)) }] : [],
      foreignKeys: [
        { name: identifier(`fk_${names.userRoles}_user_id`), columns: ["user_id"], refTable: names.users, refColumns: ["id"], onDelete: "cascade" },
      ],
    },
    {
      ...base,
      name: names.sessions,
      purpose: "Signed-in sessions, keyed by the SHA-256 of the cookie value so a leaked table cannot be replayed.",
      columns: [text("id", 64), uuid("user_id"), stamp("created_at"), stamp("expires_at", false, false)],
      primaryKey: ["id"],
      indexes: [{ name: identifier(`idx_${names.sessions}_expires_at`), columns: ["expires_at"], unique: false }],
      foreignKeys: [
        { name: identifier(`fk_${names.sessions}_user_id`), columns: ["user_id"], refTable: names.users, refColumns: ["id"], onDelete: "cascade" },
      ],
    },
    {
      ...base,
      name: names.securityLog,
      // Not append-only: entries hold addresses, and are deleted when they have served their time.
      purpose: "Sign-ins and changes to users' access. Old entries are deleted by the application.",
      columns: [
        { name: "id", type: { kind: "bigint" }, nullable: false, identity: true },
        stamp("occurred_at"),
        uuid("tenant_id", true),
        uuid("actor_id", true),
        uuid("target_id", true),
        text("event", 64),
        text("detail", undefined, true),
        text("address", 64, true),
      ],
      primaryKey: ["id"],
      indexes: [
        { name: identifier(`idx_${names.securityLog}_tenant_id`), columns: ["tenant_id", "id"], unique: false },
        { name: identifier(`idx_${names.securityLog}_occurred_at`), columns: ["occurred_at"], unique: false },
      ],
    },
    {
      ...base,
      name: names.schemaInfo,
      purpose: "Which schema this database was created from.",
      columns: [text("key", 64), text("value")],
      primaryKey: ["key"],
    },
  ];
}

function pluralizeLast(snake: string): string {
  const parts = snake.split("_");
  const last = parts.pop() ?? "";
  return [...parts, pluralize(last)].join("_");
}

// ---------------------------------------------------------------------------
// Infrastructure tables implied by traits and production primitives
// ---------------------------------------------------------------------------

function buildSystemTables(ir: AppIR, prefix: string, sharedSchema: boolean): Table[] {
  const { spec } = ir;
  const entities = Object.values(spec.entities);
  const hasTrait = (trait: string): boolean => entities.some((e) => (e.traits ?? []).includes(trait as never));
  const operations = Object.values(spec.operations);

  const text = (name: string, length?: number, nullable = false): Column => ({
    name,
    type: length !== undefined ? { kind: "varchar", length } : { kind: "text" },
    nullable,
  });
  const uuid = (name: string, nullable = false): Column => ({ name, type: { kind: "uuid" }, nullable });
  const stamp = (name: string, nullable = false, now = !nullable): Column => ({
    name,
    type: { kind: "datetime", timezoneAware: true },
    nullable,
    ...(now ? { default: { kind: "now" } as const } : {}),
  });
  const json = (name: string, nullable = false): Column => ({ name, type: { kind: "json" }, nullable });
  const serial: Column = { name: "id", type: { kind: "bigint" }, nullable: false, identity: true };
  const tenant = (nullable = false): Column[] => (sharedSchema ? [uuid("tenant_id", nullable)] : []);
  const tenantKey = sharedSchema ? ["tenant_id"] : [];
  /** Polymorphic pointer to a record of any entity. */
  const subject = [text("entity", 120), text("entity_id", 64)];
  /** A cascading reference to another system table, bound to the tenant when tenants share tables. */
  const reference = (from: string, column: string, to: string): ForeignKey => ({
    name: identifier(`fk_${prefix}${from}_${column}`),
    columns: [...tenantKey, column],
    refTable: prefix + to,
    refColumns: [...tenantKey, "id"],
    onDelete: "cascade",
  });

  const table = (
    name: string,
    purpose: string,
    columns: Column[],
    primaryKey: string[],
    extra: Partial<Pick<Table, "checks" | "indexes" | "foreignKeys" | "appendOnly" | "retention">> = {},
  ): Table => ({
    name: prefix + name,
    purpose,
    columns,
    primaryKey,
    checks: extra.checks ?? [],
    indexes: extra.indexes ?? [],
    foreignKeys: extra.foreignKeys ?? [],
    fullText: [],
    ...(extra.appendOnly === true ? { appendOnly: true, ...(extra.retention !== undefined ? { retention: extra.retention } : {}) } : {}),
  });
  const index = (tableName: string, columns: string[], opts: { unique?: boolean; where?: Expr<boolean>; name?: string } = {}): Index => ({
    name: identifier(opts.name ?? `${opts.unique ? "uq" : "idx"}_${prefix}${tableName}_${columns.join("_")}`),
    columns,
    unique: opts.unique ?? false,
    ...(opts.where !== undefined ? { where: opts.where } : {}),
  });

  const tables: Table[] = [];

  if (spec.security.audit?.enabled === true || hasTrait("auditable")) {
    const days = spec.security.audit?.retentionDays;
    tables.push(
      table(
        "audit_log",
        "Field-level audit trail of every write to an auditable entity.",
        [serial, ...tenant(), ...subject, text("action", 64), uuid("actor_id", true), text("reason", undefined, true), text("summary", undefined, true), json("changes", true), stamp("occurred_at")],
        ["id"],
        {
          indexes: [index("audit_log", [...tenantKey, "entity", "entity_id", "occurred_at"])],
          appendOnly: spec.security.audit?.immutableLog === true,
          ...(days !== undefined ? { retention: { column: "occurred_at", days } } : {}),
        },
      ),
    );
  }

  if (Object.values(spec.async.events).some((ev) => ev.outbox === true)) {
    tables.push(
      table(
        "outbox",
        "Transactional outbox: events are written with the change that caused them and published afterwards.",
        [serial, ...tenant(true), text("event", 120), { name: "event_version", type: { kind: "int" }, nullable: false }, json("payload"), stamp("created_at"), stamp("published_at", true)],
        ["id"],
        { indexes: [index("outbox", ["created_at"], { name: `idx_${prefix}outbox_unpublished`, where: un("isNull", col("published_at")) })] },
      ),
    );
  }

  if (Object.keys(spec.async.jobs).length > 0) {
    const statuses = ["queued", "running", "succeeded", "failed", "dead"];
    tables.push(
      table(
        "jobs",
        "Durable background job queue with retries and dead-lettering.",
        [
          serial,
          ...tenant(true),
          text("job", 120),
          json("payload"),
          text("dedup_key", 255, true),
          { ...text("status", 16), default: { kind: "value", value: "queued" } },
          { name: "attempts", type: { kind: "int" }, nullable: false, default: { kind: "value", value: 0 } },
          stamp("run_at"),
          stamp("locked_at", true),
          text("last_error", undefined, true),
          stamp("created_at"),
        ],
        ["id"],
        {
          checks: [{ name: identifier(`ck_${prefix}jobs_status`), expr: bin("in", col("status"), lit(statuses)) }],
          indexes: [index("jobs", ["status", "run_at"]), index("jobs", ["job", "dedup_key"])],
        },
      ),
    );
  }

  if (operations.some((op) => op.kind === "command" && op.idempotent === true)) {
    tables.push(
      table(
        "idempotency_keys",
        "Remembers the outcome of idempotent commands so client retries are answered, not re-executed.",
        [...tenant(), text("operation", 120), text("key", 255), text("request_hash", 64), { name: "status_code", type: { kind: "int" }, nullable: true }, json("response", true), stamp("created_at"), stamp("expires_at", false, false)],
        [...tenantKey, "operation", "key"],
        { indexes: [index("idempotency_keys", ["expires_at"])] },
      ),
    );
  }

  if (entities.some((e) => (e.sequences ?? []).length > 0)) {
    tables.push(
      table(
        "sequence_counters",
        "Gap-free counters behind formatted sequence numbers; rows are locked while a number is drawn.",
        [...tenant(), text("sequence", 120), text("period", 16), { name: "next_value", type: { kind: "bigint" }, nullable: false, default: { kind: "value", value: 1 } }],
        [...tenantKey, "sequence", "period"],
      ),
    );
  }

  if (operations.some((op) => op.kind === "webhook")) {
    tables.push(
      table(
        "webhook_deliveries",
        "Inbound webhook event ids already processed, so provider retries are ignored.",
        [text("provider", 120), text("event_id", 255), stamp("received_at")],
        ["provider", "event_id"],
      ),
    );
  }

  if (hasTrait("commentable")) {
    tables.push(
      table(
        "comments",
        "Threaded comments attached to commentable records.",
        [uuid("id"), ...tenant(), ...subject, uuid("parent_id", true), uuid("author_id"), text("body"), stamp("created_at"), stamp("updated_at"), stamp("deleted_at", true)],
        ["id"],
        {
          indexes: [
            index("comments", [...tenantKey, "entity", "entity_id", "created_at"]),
            index("comments", [...tenantKey, "parent_id"]),
            ...(sharedSchema ? [index("comments", ["tenant_id", "id"], { unique: true })] : []),
          ],
          foreignKeys: [reference("comments", "parent_id", "comments")],
        },
      ),
    );
  }

  if (hasTrait("attachable")) {
    tables.push(
      table(
        "attachments",
        "Files attached to attachable records; bytes live in object storage under storage_key.",
        [uuid("id"), ...tenant(), ...subject, text("filename", 255), text("mime_type", 255), { name: "size_bytes", type: { kind: "bigint" }, nullable: false }, text("sha256", 64, true), text("storage_key"), uuid("uploaded_by", true), stamp("created_at")],
        ["id"],
        {
          checks: [{ name: identifier(`ck_${prefix}attachments_size_bytes`), expr: bin("gte", col("size_bytes"), lit(0)) }],
          indexes: [index("attachments", [...tenantKey, "entity", "entity_id"])],
        },
      ),
    );
  }

  if (hasTrait("taggable")) {
    tables.push(
      table("tags", "Tags available for taggable records.", [uuid("id"), ...tenant(), text("name", 80), stamp("created_at")], ["id"], {
        indexes: [
          index("tags", [...tenantKey, "name"], { unique: true }),
          ...(sharedSchema ? [index("tags", ["tenant_id", "id"], { unique: true })] : []),
        ],
      }),
      table("entity_tags", "Assignment of tags to records.", [...tenant(), uuid("tag_id"), ...subject], ["tag_id", "entity", "entity_id"], {
        indexes: [index("entity_tags", [...tenantKey, "entity", "entity_id"])],
        foreignKeys: [reference("entity_tags", "tag_id", "tags")],
      }),
    );
  }

  return tables;
}
