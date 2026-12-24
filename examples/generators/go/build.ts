import { error, info, warning, type Diagnostic } from "../../toolkit/core/diagnostics.ts";
import type { Expr } from "../../toolkit/core/expr.ts";
import { resolveText, type LocalizedText } from "../../toolkit/core/locale.ts";
import { snakeCase, splitWords } from "../../toolkit/core/naming.ts";
import { isHidden, type FieldDef, type TypeDescriptor } from "../../toolkit/core/types.ts";
import type { AppIR } from "../../toolkit/compiler/ir.ts";
import { ROW_OPERATIONS, isAlwaysPresent, scopeTargetEntity, type ResolvedDto } from "../../toolkit/compiler/resolve.ts";
import type { ResourceOperationDef } from "../../toolkit/dsl/level-1-spec/api.ts";
import type { EffectStep } from "../../toolkit/dsl/level-1-spec/logic.ts";
import type { ActionTriggerDef, ColumnDef, DetailViewDef, FieldPresentation, FormViewDef, ListViewDef } from "../../toolkit/dsl/level-1-spec/view.ts";
import { STATUS_BY_CATEGORY } from "../openapi/index.ts";
import { quote } from "../sql/dialect.ts";
import { placesOf, roundedTo } from "../sql/decimals.ts";
import { buildRelationalSchema, decimalText, identifier, identityTableNames, momentText, timeText, type RelationalSchema } from "../sql/schema.ts";
import { appContract, buildApi } from "./api.ts";
import { compileExpr, fieldPlaces, NotCompilable, type ExprEnv } from "./exprsql.ts";
import { messagesFor } from "./messages.ts";
import { unreadableInGo } from "./patterns.ts";
import { conflict, ownPatterns } from "./routes.ts";

/**
 * Turns a compiled application into what the Go runtime serves: a model it
 * reads at start-up (app.model.json) and one HTML template per view.
 *
 * The runtime is generic and knows nothing about any particular application.
 * Whatever this target cannot express is reported as a diagnostic rather than
 * silently approximated; where access is concerned, it fails closed.
 */

// ---------------------------------------------------------------------------
// The runtime model (mirrors model.go)
// ---------------------------------------------------------------------------

export interface FieldModel {
  name: string;
  column: string;
  label: string;
  kind: string;
  origin: string;
  required: boolean;
  nullable: boolean;
  readOnly: boolean;
  immutable: boolean;
  enum?: string;
  ref?: string;
  format?: string;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  min?: number;
  max?: number;
  minDate?: string;
  maxDate?: string;
  scale?: number;
  /** How many digits a decimal has in all. */
  precision?: number;
  /** What a duration is counted in: `ms`, `seconds`, `minutes`, `hours` or `days`. */
  unit?: string;
  /** A decimal with more digits than SQLite counts exactly, kept as text. */
  wide?: true;
  default?: unknown;
  hint?: string;
  placeholder?: string;
  currencyColumn?: string;
  defaultCurrency?: string;
  currencies?: readonly string[];
  /** Permissions asked for to see the field and to set it, beyond the record's own access. */
  read?: string;
  write?: string;
  /** Holds the id of a user, stamped by the server and shown by name. */
  user?: true;
  /** Its values are kept out of the audit log. */
  redact?: true;
  /** Can be set, and is never sent to anyone: writeOnly or secret. */
  hidden?: true;
}

interface EntityModel {
  name: string;
  table: string;
  label: string;
  plural: string;
  key: string;
  keyGen: "uuid" | "auto" | "natural";
  display: string;
  fields: FieldModel[];
  tenant: string;
  state: string;
  machine: string;
  audited: boolean;
  search: string[];
  access: Record<string, { scope: Record<string, string>; rules: string[] }>;
  stamps: Record<string, string>;
}

interface AuthModel {
  kind: string;
  permission?: string;
  feature?: string;
  rule?: string;
}

interface ViewFieldModel {
  field: string;
  link: string;
}

interface TriggerModel {
  id: string;
  permission: string;
  when: string;
  route: string;
}

interface LookupModel {
  entity: string;
  action: string;
  label: string;
}

interface ViewModel {
  name: string;
  kind: "list" | "detail" | "form";
  title: string;
  entity: string;
  operation: string;
  list: string;
  get: string;
  create: string;
  update: string;
  archive: string;
  restore: string;
  delete: string;
  history: string;
  fields: ViewFieldModel[];
  conditions: Record<string, string>;
  triggers: TriggerModel[];
  lookups: Record<string, LookupModel>;
  search?: boolean;
  filters?: string[];
  sortable?: string[];
  sort?: { field: string; desc: boolean };
  pageSize?: number;
  rowRoute?: string;
  titleField?: string;
  subtitleField?: string;
  statusField?: string;
  machine?: string;
  transitions?: Record<string, string>;
  related?: { id: string; entity: string; foreignKey: string; action: string; fields: ViewFieldModel[] }[];
  form?: { field: string; widget: string }[];
  success?: string;
  cancel?: string;
}

interface RouteModel {
  name: string;
  path: string;
  view: string;
  permission: string;
  hasId: boolean;
}

/** What a client decides. The rest of the model is the server's, and the same for every client. */
export interface ClientModel {
  readonly params: Readonly<Record<string, { readonly kind: string; readonly name: string }>>;
  readonly views: Readonly<Record<string, ViewModel>>;
  readonly routes: readonly RouteModel[];
  readonly nav: readonly unknown[];
  readonly homePath: string;
  /** Entity -> the route that shows one record of it. */
  readonly details: Readonly<Record<string, string>>;
}

export interface GoBuild {
  /** A whole application: the server's part and the client's. */
  readonly model: Readonly<Record<string, unknown>>;
  readonly server: Readonly<Record<string, unknown>>;
  readonly client: ClientModel;
  readonly schema: RelationalSchema;
  /** Where in the specification each constraint and index comes from. */
  readonly schemaOrigins: ReadonlyMap<string, string>;
  /** OpenAPI document of the JSON API the application serves. */
  readonly contract: Readonly<Record<string, unknown>>;
  /** Template file name (without directory) -> content. */
  readonly templates: ReadonlyMap<string, string>;
  readonly diagnostics: readonly Diagnostic[];
}

const NO_CLIENT: ClientModel = { params: {}, views: {}, routes: [], nav: [], homePath: "", details: {} };

const RESERVED_PATHS = ["/api", "/healthz", "/readyz", "/login", "/logout", "/signup", "/settings", "/static", "/_"];

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const sortedEntries = <T>(record: Readonly<Record<string, T>> | undefined): [string, T][] =>
  Object.entries(record ?? {}).sort(([a], [b]) => a.localeCompare(b, "en"));

/** Escapes text for inclusion in a template: as HTML, and so it cannot open a template action. */
const esc = (text: string): string =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/\{\{/g, "{&#123;");

/** A Go template string literal. */
const lit = (text: string): string => JSON.stringify(text);

/** "dueDate" -> "Due date", "customerId" -> "Customer". */
function humanize(name: string): string {
  const words = splitWords(name).map((w) => w.toLowerCase());
  if (words.length > 1 && words[words.length - 1] === "id") words.pop();
  const sentence = words.join(" ");
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

/** `base` is put in front of every address: "/desk" for one client of a system, nothing for a single application. */
export function buildGoApp(ir: AppIR, locale: string, base = ""): GoBuild {
  const { spec, resolved } = ir;
  const diagnostics: Diagnostic[] = [];
  const messages = messagesFor(locale);
  const text = (value: LocalizedText | undefined, fallback = ""): string =>
    value === undefined ? fallback : resolveText(value, locale, spec.i18n.defaultLocale);
  const unsupported = (code: string, path: string, message: string): void => {
    diagnostics.push(warning(code, path, message));
  };

  const built = buildRelationalSchema(ir, { identityTables: true });
  const empty: GoBuild = { model: {}, server: {}, client: NO_CLIENT, schema: built.schema, schemaOrigins: built.origins, contract: {}, templates: new Map(), diagnostics };

  // Anything but the two it knows how to keep apart is refused, so a mode added later cannot slip through.
  if (spec.security.tenancy.mode !== "single" && spec.security.tenancy.mode !== "sharedSchema") {
    diagnostics.push(
      error(
        "GO_TENANCY_NOT_SUPPORTED",
        "security.tenancy.mode",
        'The Go target keeps all tenants in one SQLite database, so it needs tenancy mode "sharedSchema" (or "single").',
      ),
    );
    return empty;
  }
  diagnostics.push(...built.diagnostics);

  const tableOf = new Map(built.schema.tables.filter((t) => t.entity !== undefined).map((t) => [t.entity as string, t]));
  const columnsOf = (entity: string, field: string): string[] =>
    (tableOf.get(entity)?.columns ?? []).filter((c) => c.field === field).map((c) => c.name);
  const identity = identityTableNames();
  const auditTable = built.schema.tables.find((t) => t.name === "sys_audit_log");
  const auditLog = auditTable?.name ?? "";

  // -- Request-context parameters used by compiled expressions ---------------

  const params: Record<string, { kind: string; name: string }> = {};
  const param: ExprEnv["param"] = (kind, name) => {
    const prefix = kind === "context" ? "ctx" : kind === "role" ? "role" : "perm";
    const base = `${prefix}_${name.replace(/[^A-Za-z0-9]+/g, "_")}`;
    let key = base;
    for (let n = 2; params[key] !== undefined && (params[key]?.kind !== kind || params[key]?.name !== name); n++) {
      key = `${base}_${n}`;
    }
    params[key] = { kind, name };
    return `:${key}`;
  };

  /** The one column a field is stored in; a money field needs an accessor to say which half. */
  const columnFor = (entity: string, name: string, accessor?: "moneyAmount" | "moneyCurrency"): string => {
    const [first, second] = columnsOf(entity, name);
    if (first === undefined) throw new NotCompilable(`"${name}" is not a stored field of ${entity}`);
    if (second === undefined) return first;
    if (accessor === undefined) throw new NotCompilable(`money field "${name}" must be read through e.moneyAmount or e.moneyCurrency`);
    return accessor === "moneyAmount" ? first : second;
  };
  const keyColumnOf = (entity: string): string => {
    const key = resolved.entities[entity]?.primaryKey ?? [];
    const [name] = key;
    if (key.length !== 1 || name === undefined) throw new NotCompilable(`${entity} has no single-column key to follow a relation by`);
    return columnFor(entity, name);
  };
  /** Keeps a subquery inside the tenant of the row it starts from, on top of what the foreign keys already ensure. */
  const sameTenant = (inner: string, innerEntity: string, outer: string, outerEntity: string): string => {
    const tenantField = (entity: string): string | undefined => resolved.entities[entity]?.fields.find((f) => f.origin === "tenantScoped")?.name;
    const [a, b] = [tenantField(innerEntity), tenantField(outerEntity)];
    const [innerColumn] = a !== undefined ? columnsOf(innerEntity, a) : [];
    const [outerColumn] = b !== undefined ? columnsOf(outerEntity, b) : [];
    return innerColumn !== undefined && outerColumn !== undefined ? ` AND ${inner}.${quote(innerColumn)} = ${outer}.${quote(outerColumn)}` : "";
  };
  let subqueries = 0;

  /** How a value of a type is held in the database, when it is a number. */
  const heldAs = (type: TypeDescriptor | undefined): "number" | "text" | undefined => {
    switch (type?.kind) {
      case "int":
      case "float":
      case "duration":
        return "number";
      case "decimal":
        return type.precision > 15 ? "text" : "number";
      default:
        return undefined;
    }
  };
  /** How many decimals a stored value of a type has, when that is certain. Money counts by its amount. */
  const placesIn = (type: TypeDescriptor | undefined): number | undefined =>
    type?.kind === "decimal" ? type.scale : type?.kind === "int" || type?.kind === "duration" || type?.kind === "money" ? 0 : undefined;
  /** The type of the field at the end of a path through relations. */
  const typeAt = (entity: string, path: readonly string[]): TypeDescriptor | undefined => {
    let current: string | undefined = entity;
    for (const segment of path.slice(0, -1)) current = current !== undefined ? spec.entities[current]?.relations?.[segment]?.target : undefined;
    return resolved.entities[current ?? ""]?.fields.find((f) => f.name === path[path.length - 1])?.def.type;
  };

  /**
   * An environment in which an expression is about one record of `entity`,
   * read under `alias`. A path through to-one relations becomes a scalar
   * subquery; an aggregate over a one-to-many relation a correlated one.
   */
  const recordEnv = (entity: string, inputs?: ReadonlyMap<string, TypeDescriptor>, alias = "t"): ExprEnv => ({
    param,
    number(scope, path) {
      if (scope === "self") return heldAs(typeAt(entity, path));
      // A decimal is submitted as text, whatever its column holds.
      const type = inputs?.get(path[0] ?? "");
      return type?.kind === "decimal" ? "text" : heldAs(type);
    },
    type: (scope, path) => (scope === "self" ? typeAt(entity, path) : inputs?.get(path[0] ?? ""))?.kind,
    places: (scope, path) => placesIn(scope === "self" ? typeAt(entity, path) : inputs?.get(path[0] ?? "")),
    self(path, accessor) {
      const name = path[path.length - 1];
      if (name === undefined) throw new NotCompilable("it reads a field without a name");
      if (path.length === 1) return `${alias}.${quote(columnFor(entity, name, accessor))}`;

      let current = entity;
      let outer = alias;
      let from = "";
      let where = "";
      const joins: string[] = [];
      for (const [i, segment] of path.slice(0, -1).entries()) {
        const relation = spec.entities[current]?.relations?.[segment];
        const table = relation !== undefined ? tableOf.get(relation.target)?.name : undefined;
        if (relation === undefined || table === undefined || (relation.kind !== "belongsTo" && relation.kind !== "hasOne")) {
          throw new NotCompilable(`it reads "${path.join(".")}", and "${segment}" is not a to-one relation of ${current} to a stored entity`);
        }
        const inner = `r${++subqueries}`;
        const on =
          (relation.kind === "belongsTo"
            ? `${inner}.${quote(keyColumnOf(relation.target))} = ${outer}.${quote(columnFor(current, relation.foreignKey))}`
            : `${inner}.${quote(columnFor(relation.target, relation.foreignKey))} = ${outer}.${quote(keyColumnOf(current))}`) +
          sameTenant(inner, relation.target, outer, current);
        if (i === 0) {
          from = `${quote(table)} ${inner}`;
          where = on;
        } else {
          joins.push(` JOIN ${quote(table)} ${inner} ON ${on}`);
        }
        current = relation.target;
        outer = inner;
      }
      return `(SELECT ${outer}.${quote(columnFor(current, name, accessor))} FROM ${from}${joins.join("")} WHERE ${where} LIMIT 1)`;
    },
    aggregate(expr, compileInner) {
      const relation = spec.entities[entity]?.relations?.[expr.relation];
      const table = relation !== undefined ? tableOf.get(relation.target)?.name : undefined;
      if (relation?.kind !== "hasMany" || table === undefined) {
        throw new NotCompilable(`it aggregates over "${expr.relation}", which is not a one-to-many relation of ${entity} to a stored entity`);
      }
      const inner = `r${++subqueries}`;
      const link =
        `${inner}.${quote(columnFor(relation.target, relation.foreignKey))} = ${alias}.${quote(keyColumnOf(entity))}` +
        sameTenant(inner, relation.target, alias, entity);
      const filter = expr.where !== undefined ? ` AND (${compileInner(expr.where, recordEnv(relation.target, undefined, inner))})` : "";
      const rows = `FROM ${quote(table)} ${inner} WHERE ${link}${filter}`;
      // A money field is summed and compared by its amount.
      const value = (): string => {
        if (expr.field === undefined) throw new NotCompilable(`it takes the ${expr.op} over "${expr.relation}" without naming a field`);
        const [column] = columnsOf(relation.target, expr.field);
        if (column === undefined) throw new NotCompilable(`"${expr.field}" is not a stored field of ${relation.target}`);
        const held = `${inner}.${quote(column)}`;
        // Whole numbers would stop the statement when their sum has no room; as floating point it has.
        return expr.op === "sum" || heldAs(typeAt(relation.target, [expr.field])) === "text" ? `CAST(${held} AS REAL)` : held;
      };
      switch (expr.op) {
        case "exists":
          return `EXISTS (SELECT 1 ${rows})`;
        case "count":
          return `(SELECT COUNT(*) ${rows})`;
        case "sum":
          return `(SELECT COALESCE(SUM(${value()}), 0) ${rows})`;
        case "min":
          return `(SELECT MIN(${value()}) ${rows})`;
        case "max":
          return `(SELECT MAX(${value()}) ${rows})`;
        case "all":
          throw new NotCompilable(`it asks whether all of "${expr.relation}" satisfy a condition`);
      }
    },
    ...(inputs !== undefined
      ? {
          input(path: readonly string[]) {
            const [name] = path;
            if (path.length !== 1 || name === undefined || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
              throw new NotCompilable(`it reads the nested input "${path.join(".")}"`);
            }
            if (!inputs.has(name)) throw new NotCompilable(`it reads the input "${name}", which the target cannot collect`);
            return `:in_${name}`;
          },
        }
      : {}),
  });

  /** Compiles an expression; one that cannot be evaluated is false, and reported. */
  const compile = (expr: Expr<unknown>, env: ExprEnv, path: string, what: string): string => {
    try {
      return compileExpr(expr, env);
    } catch (cause) {
      if (!(cause instanceof NotCompilable)) throw cause;
      unsupported("GO_EXPRESSION_NOT_SUPPORTED", path, `${what} cannot be evaluated by the Go target because ${cause.message}; it is treated as false.`);
      return "0";
    }
  };

  // -- Fields ----------------------------------------------------------------

  const redacted = new Set<string>(spec.security.audit?.redactPrivacyLevels ?? []);
  const fieldModel = (name: string, def: FieldDef, columns: readonly string[], origin: string, required: boolean): FieldModel => {
    const type = def.type;
    let kind: string;
    switch (type.kind) {
      case "string":
        kind = type.format === "uuid" ? "uuid" : "string";
        break;
      case "text":
      case "int":
      case "float":
      case "decimal":
      case "bool":
      case "date":
      case "datetime":
      case "time":
      case "enum":
      case "ref":
      case "money":
        kind = type.kind;
        break;
      case "duration":
        kind = "int";
        break;
      default:
        kind = "other";
    }
    const model: FieldModel = {
      name,
      column: columns[0] ?? "",
      label: text(def.label, messages[`field.${name}`] ?? humanize(name)),
      kind,
      origin,
      required,
      nullable: !isAlwaysPresent(def),
      readOnly: def.readOnly === true,
      immutable: def.immutable === true,
    };
    if (isHidden(def)) model.hidden = true;
    // What is never shown is not written to a log either.
    if (isHidden(def) || (def.privacy !== undefined && redacted.has(def.privacy))) model.redact = true;
    if (def.hint !== undefined) model.hint = text(def.hint);
    if (def.placeholder !== undefined) model.placeholder = text(def.placeholder);
    if (def.default !== undefined && def.default !== null && typeof def.default !== "object") model.default = def.default;
    switch (type.kind) {
      case "string":
        if (type.format !== undefined && type.format !== "plain") model.format = type.format;
        if (type.pattern !== undefined) model.pattern = type.pattern;
        if (type.minLength !== undefined) model.minLength = type.minLength;
        if (type.maxLength !== undefined) model.maxLength = type.maxLength;
        break;
      case "text":
        if (type.minLength !== undefined) model.minLength = type.minLength;
        if (type.maxLength !== undefined) model.maxLength = type.maxLength;
        break;
      case "int":
      case "float":
      case "duration":
        if (type.min !== undefined) model.min = type.min;
        if (type.max !== undefined) model.max = type.max;
        if (type.kind === "duration") model.unit = type.unit;
        break;
      case "time":
        if (typeof model.default === "string") model.default = timeText(model.default);
        break;
      case "datetime":
        if (typeof model.default === "string") model.default = momentText(model.default);
        break;
      case "decimal":
        model.scale = type.scale;
        model.precision = type.precision;
        if (heldAs(type) === "text") model.wide = true;
        if (typeof model.default === "string") model.default = decimalText(model.default, type.scale);
        if (type.min !== undefined) model.min = Number(type.min);
        if (type.max !== undefined) model.max = Number(type.max);
        break;
      case "date":
        if (type.min !== undefined) model.minDate = type.min;
        if (type.max !== undefined) model.maxDate = type.max;
        break;
      case "enum":
        model.enum = type.enumName;
        break;
      case "ref":
        model.ref = type.entity;
        break;
      case "money": {
        if (columns[1] !== undefined) model.currencyColumn = columns[1];
        if (type.defaultCurrency !== undefined) model.defaultCurrency = type.defaultCurrency;
        if (type.allowedCurrencies !== undefined) model.currencies = type.allowedCurrencies;
        const min = type.minMinor ?? (type.allowNegative === false ? 0 : undefined);
        if (min !== undefined) model.min = min;
        if (type.maxMinor !== undefined) model.max = type.maxMinor;
        const preset = def.default as { amountMinor?: number; currency?: string } | undefined;
        if (preset?.currency !== undefined) model.defaultCurrency = preset.currency;
        break;
      }
      default:
        break;
    }
    return model;
  };

  /** A pattern the application could not apply is refused: leaving it out would let everything through. */
  const checkPattern = (type: TypeDescriptor, path: string): void => {
    if (type.kind !== "string" || type.pattern === undefined) return;
    const why = unreadableInGo(type.pattern);
    if (why === undefined) return;
    diagnostics.push(
      error(
        "GO_PATTERN_NOT_SUPPORTED",
        `${path}.type.pattern`,
        `The pattern ${type.pattern} cannot be read by Go: ${why}.`,
        "Write a simpler pattern, and put what it leaves out in the field's validate, with e.contains, e.startsWith or e.length.",
      ),
    );
  };

  // -- Entities --------------------------------------------------------------

  const entities: Record<string, EntityModel> = {};
  const fieldOf = (entity: string, name: string): FieldModel | undefined => entities[entity]?.fields.find((f) => f.name === name);
  const checks: Record<string, { field: string; code?: string; message: string }> = {};

  for (const [name, entity] of sortedEntries(resolved.entities)) {
    const table = tableOf.get(name);
    const def = spec.entities[name];
    const key = entity.primaryKey[0];
    if (table === undefined || def === undefined || key === undefined) continue;
    if (entity.primaryKey.length !== 1) {
      unsupported("GO_ENTITY_NOT_SUPPORTED", `entities.${name}`, `Entity "${name}" has a composite primary key, which the Go target cannot address; it is left out.`);
      continue;
    }

    const fields: FieldModel[] = [];
    for (const f of entity.fields) {
      const cols = columnsOf(name, f.name);
      checkPattern(f.def.type, `entities.${name}.fields.${f.name}`);
      if (f.def.searchable === true && f.def.type.kind !== "string" && f.def.type.kind !== "text") {
        unsupported("GO_SEARCH_NOT_SUPPORTED", `entities.${name}.fields.${f.name}.searchable`, `"${f.name}" is searchable, but the Go target only searches text; what is written in the search field is not looked for there.`);
      }
      if (cols.length > 0) fields.push({ ...fieldModel(f.name, f.def, cols, f.origin, f.def.required === true), ...resolved.security.fieldAccess[name]?.[f.name] });
    }

    def.sequences?.forEach((sequence, i) => {
      const path = `entities.${name}.sequences[${i}]`;
      const field = def.fields[sequence.field];
      const message = `The Go target does not hand out the numbers of a sequence: "${sequence.field}" stays empty.`;
      if (field?.required === true && field.default === undefined) {
        diagnostics.push(error("GO_SEQUENCE_NOT_SUPPORTED", path, `${message} It is required, so no "${name}" could be created.`, `Leave required out of "${sequence.field}", or take the sequence away and let people fill it in.`));
      } else {
        unsupported("GO_SEQUENCE_NOT_SUPPORTED", path, message);
      }
    });

    const stamps: Record<string, string> = {};
    for (const f of entity.fields) {
      const column = columnsOf(name, f.name)[0];
      if (column === undefined) continue;
      if ((f.origin === "owned" && f.name === "ownerId") || f.name === "createdBy" || f.name === "updatedBy") {
        if (f.origin !== "declared") stamps[column] = "actor";
      }
    }

    const rowAccess = resolved.security.rowAccess[name];
    const env = recordEnv(name);
    const access: EntityModel["access"] = {};
    for (const operation of ROW_OPERATIONS) {
      const granted = rowAccess?.operations[operation];
      const scope: Record<string, string> = {};
      for (const [scopeName, fieldName] of sortedEntries(granted?.scopeFields as Record<string, string> | undefined)) {
        const column = columnsOf(name, fieldName)[0];
        if (column === undefined) continue;
        scope[scopeName] = column;
        // Whatever decides a scope anywhere is stamped when the record is created.
        stamps[column] = scopeName === "own" ? "actor" : scopeName;
      }
      const rules = (granted?.rules ?? []).map((rule, i) =>
        compile(rule, env, `security.rowPolicies[${granted?.policies[i]}].rule`, `A row rule for ${operation} on "${name}"`),
      );
      access[operation] = { scope, rules };
    }

    for (const field of fields) {
      if (field.kind === "uuid" && (stamps[field.column] === "actor" || (field.name === "archivedBy" && field.origin !== "declared"))) field.user = true;
    }

    const tenantColumn =
      rowAccess?.tenantIsolation === "column" && rowAccess.tenantField !== undefined ? (columnsOf(name, rowAccess.tenantField)[0] ?? "") : "";
    const keyKind = def.primaryKey?.kind;
    // Everyone who may read a record that refers to this one reads its name, so a field that is never shown cannot be it.
    const display = fields.find((f) => f.hidden !== true && (def.displayField !== undefined ? f.name === def.displayField : f.name === "name" || f.name === "title"))?.name ?? key;

    entities[name] = {
      name,
      table: table.name,
      label: text(def.label, humanize(name)),
      plural: text(def.pluralLabel ?? def.label, humanize(name)),
      key,
      keyGen: keyKind === "autoincrement" ? "auto" : keyKind === "natural" ? "natural" : "uuid",
      display,
      fields,
      tenant: tenantColumn,
      state: entity.stateField ?? "",
      machine: entity.stateMachine ?? "",
      audited: (def.traits ?? []).includes("auditable") && auditLog !== "",
      search: entity.fields
        .filter((f) => f.def.searchable === true && !isHidden(f.def) && (f.def.type.kind === "string" || f.def.type.kind === "text") && columnsOf(name, f.name).length === 1)
        .map((f) => f.name),
      access,
      stamps,
    };

    // Constraint names the database reports, mapped back to what the specification says about them.
    for (const invariant of def.invariants ?? []) {
      checks[identifier(`ck_${table.name}_${snakeCase(invariant.code)}`)] = { field: invariant.targetField ?? "", code: invariant.code, message: text(invariant.message) };
    }
    for (const f of entity.fields) {
      if (f.def.validate === undefined) continue;
      checks[identifier(`ck_${table.name}_${snakeCase(f.name)}_valid`)] = {
        field: f.name,
        message: text(f.def.validationMessage, messages["error.invalid"] ?? ""),
      };
    }
  }

  // -- Enums -----------------------------------------------------------------

  const enums: Record<string, unknown> = {};
  for (const [name, def] of sortedEntries(spec.enums)) {
    enums[name] = { values: def.values.map((v) => ({ value: v.value, label: text(v.label, v.value), tone: v.tone ?? "neutral" })) };
  }

  // -- State machines --------------------------------------------------------

  /**
   * A value on its way into a column. What is calculated is rounded to what the
   * field holds, and a decimal kept as text is written with all its decimals,
   * like any other.
   */
  const assigned = (sql: string, value: Expr<unknown>, entity: string, field: string, env: ExprEnv, inputs: ReadonlyMap<string, TypeDescriptor>): string => {
    const type = typeAt(entity, [field]);
    if (value.kind === "literal" && typeof value.value === "string") {
      if (type?.kind === "time") return `'${timeText(value.value)}'`;
      if (type?.kind === "datetime") return `'${momentText(value.value)}'`;
    }
    const scale = placesIn(type);
    if (type === undefined || scale === undefined || (value.kind === "literal" && value.value === null)) return sql;

    const found = placesOf(value, fieldPlaces(env));
    if (type.kind !== "decimal" || heldAs(type) !== "text") {
      if (found !== undefined && found.endless !== true && found.places <= scale && (!found.calculated || scale === 0)) return sql;
      return type.kind === "decimal" ? roundedTo(sql, found, scale) : `CAST(${roundedTo(sql, found, 0)} AS INTEGER)`;
    }

    if (value.kind === "literal" && found !== undefined && found.places <= scale && !/e/i.test(String(value.value))) return `'${decimalText(String(value.value), scale)}'`;
    if (value.kind === "field" && (value.scope === "input" || value.scope === "self")) {
      const from = value.scope === "input" ? inputs.get(value.path[0] ?? "") : typeAt(entity, value.path);
      const has = placesIn(from);
      // Written as text already, or a whole number: the missing decimals are added to the text, so that no digit goes through floating point.
      const exact = from?.kind === "int" || from?.kind === "duration" || (from?.kind === "decimal" && (value.scope === "input" || heldAs(from) === "text"));
      if (exact && has !== undefined && has <= scale) return has === scale ? sql : `${sql} || '${has === 0 ? "." : ""}${"0".repeat(scale - has)}'`;
    }
    // Adding zero takes the sign off a zero that was a hair below.
    return `(SELECT CASE WHEN v IS NOT NULL THEN printf('%.${scale}f', ${roundedTo("v", found, scale)} + 0.0) END FROM (SELECT ${sql} AS v))`;
  };

  const machines: Record<string, unknown> = {};
  for (const [name, machine] of sortedEntries(spec.stateMachines)) {
    if (entities[machine.entity] === undefined) continue;
    const transitions = machine.transitions.map((t, i) => {
      const path = `stateMachines.${name}.transitions[${i}]`;
      const inputs: FieldModel[] = [];
      const inputDto = t.inputDto !== undefined ? resolved.dtos[t.inputDto] : undefined;
      const collected = new Map<string, TypeDescriptor>();
      for (const f of inputDto?.fields ?? []) {
        if (f.def === undefined) continue;
        // A field taken from the entity has been looked at there.
        const dto = t.inputDto !== undefined ? spec.dtos[t.inputDto] : undefined;
        if (dto?.kind === "standaloneDto") checkPattern(f.def.type, `dtos.${t.inputDto}.fields.${f.name}`);
        else if (dto?.extraFields?.[f.name] !== undefined) checkPattern(f.def.type, `dtos.${t.inputDto}.extraFields.${f.name}`);
        const model = fieldModel(f.name, f.def, [], "input", f.required);
        if (model.kind === "other" || model.kind === "money" || model.kind === "ref") {
          unsupported("GO_FIELD_NOT_SUPPORTED", `${path}.inputDto`, `Input "${f.name}" of transition "${t.action}" has a type the Go target cannot collect here; it is left out.`);
          continue;
        }
        inputs.push(model);
        collected.set(f.name, f.def.type);
      }
      const env = recordEnv(machine.entity, collected);

      const sets: { column: string; sql: string }[] = [];
      const asserts: { sql: string; code: string; status: number; message: string }[] = [];
      const skipped = new Set<string>();
      const walk = (steps: readonly EffectStep[]): void => {
        for (const step of steps) {
          if (step.kind === "setFields" && step.target === "self") {
            for (const [fieldName, value] of sortedEntries(step.values)) {
              const cols = columnsOf(machine.entity, fieldName);
              const [column] = cols;
              if (cols.length !== 1 || column === undefined) {
                unsupported("GO_EFFECT_NOT_EXECUTED", `${path}.effects`, `Transition "${t.action}" sets "${fieldName}", which is not a single stored column; that assignment is skipped.`);
                continue;
              }
              // A condition that cannot be evaluated denies. A value that cannot be evaluated has no
              // such safe stand-in: writing "false" into the column would be a wrong fact, so it is left alone.
              try {
                sets.push({ column, sql: assigned(compileExpr(value, env), value, machine.entity, fieldName, env, collected) });
              } catch (cause) {
                if (!(cause instanceof NotCompilable)) throw cause;
                unsupported(
                  "GO_EXPRESSION_NOT_SUPPORTED",
                  `${path}.effects`,
                  `The value assigned to "${fieldName}" by transition "${t.action}" cannot be evaluated by the Go target because ${cause.message}; the field is left as it is.`,
                );
              }
            }
          } else if (step.kind === "assert") {
            asserts.push({
              sql: compile(step.condition, env, `${path}.effects`, `Assertion "${step.errorCode}" of transition "${t.action}"`),
              code: step.errorCode,
              status: STATUS_BY_CATEGORY[spec.errors[step.errorCode]?.category ?? "domainRule"],
              message: text(step.message),
            });
          } else if (step.kind !== "audit") {
            // Every transition is audited by the runtime; an explicit audit step adds nothing it can act on.
            skipped.add(step.kind);
          }
        }
      };
      walk(t.effects ?? []);
      if (skipped.size > 0) {
        unsupported(
          "GO_EFFECT_NOT_EXECUTED",
          `${path}.effects`,
          `Transition "${t.action}" has effects the Go target does not execute (${[...skipped].sort().join(", ")}); the state changes without them.`,
        );
      }

      let guardAsks = false;
      const guardEnv: ExprEnv = {
        ...env,
        input(path) {
          guardAsks = true;
          return env.input?.(path) ?? "NULL";
        },
      };
      const guard = t.guard !== undefined ? compile(t.guard, guardEnv, `${path}.guard`, `The guard of transition "${t.action}"`) : "";

      return {
        action: t.action,
        label: text(t.label, humanize(t.action)),
        tone: t.tone ?? "neutral",
        from: typeof t.from === "string" ? [t.from] : [...t.from],
        to: t.to,
        guard,
        // Such a guard has no answer until the form is sent, so the page offers the transition.
        ...(guardAsks && guard !== "0" ? { guardAsks } : {}),
        guardMessage: text(t.guardMessage),
        confirm: text(t.confirm),
        requireReason: t.requireReason === true,
        inputs,
        sets,
        asserts,
      };
    });
    machines[name] = {
      entity: machine.entity,
      states: machine.states.map((s) => ({
        name: s.name,
        label: text(s.label, s.name),
        tone: s.tone ?? "neutral",
        lockFields: s.lockFields ?? [],
        readOnly: s.readOnlyRecord === true,
      })),
      transitions,
    };
  }

  // -- Actions ---------------------------------------------------------------

  // The runtime saves a record and nothing more: steps declared around the save are not run.
  for (const [name, operation] of sortedEntries(spec.operations)) {
    if (operation.kind !== "resource") continue;
    for (const when of ["beforeSave", "afterSave"] as const) {
      const kinds = [...new Set((operation[when] ?? []).map((step) => step.kind))].sort();
      if (kinds.length === 0) continue;
      unsupported(
        "GO_EFFECT_NOT_EXECUTED",
        `operations.${name}.${when}`,
        `Resource "${name}" has ${when} steps the Go target does not execute (${kinds.join(", ")}); the record is saved without them.`,
      );
    }
  }

  const actions: Record<string, unknown> = {};
  const actionIds = new Set(resolved.actions.map((a) => a.id));
  const actionId = (id: string): string => (actionIds.has(id) ? id : "");
  for (const action of resolved.actions) {
    let auth: AuthModel;
    switch (action.auth.kind) {
      case "permission":
        auth = { kind: "permission", permission: action.auth.permission, feature: action.auth.featureFlag ?? "" };
        break;
      case "expression":
        auth = { kind: "expression", rule: compile(action.auth.rule, { param }, `operations.${action.operation}.auth`, `The access rule of "${action.id}"`) };
        break;
      default:
        auth = { kind: action.auth.kind };
    }
    const accepts: { field: string; required: boolean }[] = [];
    if ((action.kind === "create" || action.kind === "update") && action.input.kind === "dto") {
      for (const f of resolved.dtos[action.input.dto]?.fields ?? []) {
        if (f.origin === "field" && f.source !== undefined) accepts.push({ field: f.source, required: f.required });
      }
    }
    actions[action.id] = { id: action.id, kind: action.kind, entity: action.entity ?? "", auth, rowOp: action.rowOperation ?? "", fields: accepts };
  }

  // -- Routes (first pass: which paths exist) --------------------------------

  const SUPPORTED_VIEWS = new Set(["listView", "detailView", "formView"]);
  const routes: Record<string, RouteModel> = {};
  for (const [name, route] of sortedEntries(spec.ui.routes)) {
    const path = `ui.routes.${name}`;
    const view = spec.ui.views[route.view];
    if (view === undefined) continue;
    if (!SUPPORTED_VIEWS.has(view.kind)) {
      unsupported("GO_VIEW_NOT_SUPPORTED", path, `Route "${name}" shows a ${view.kind}, which the Go target does not render yet; the route is left out.`);
      continue;
    }
    const pathParams = [...route.path.matchAll(/:([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]);
    if (pathParams.some((p) => p !== "id")) {
      unsupported("GO_ROUTE_NOT_SUPPORTED", path, `Route "${name}" has path parameters other than ":id"; it is left out.`);
      continue;
    }
    if (RESERVED_PATHS.some((reserved) => route.path === reserved || route.path.startsWith(`${reserved}/`))) {
      diagnostics.push(error("GO_ROUTE_RESERVED", path, `Route "${name}" uses the path "${route.path}", which the generated application reserves for itself.`, `Give the entity, or the route, another address: path: "/app${/^\/[^/]*/.exec(route.path)?.[0] ?? ""}".`));
      continue;
    }
    if (route.public === true) {
      unsupported("GO_PUBLIC_ROUTE_NOT_SUPPORTED", path, `Route "${name}" is public, but every page of the generated application requires signing in.`);
    }
    routes[name] = { name, path: base + route.path.replace(/:id\b/g, "{id}"), view: route.view, permission: route.permission ?? "", hasId: pathParams.length > 0 };
  }

  const resource = (operation: string): ResourceOperationDef | undefined => {
    const op = spec.operations[operation];
    return op?.kind === "resource" ? op : undefined;
  };
  /** The resource through which records of an entity are read, if there is one. */
  const resourceOf = (entity: string): string =>
    sortedEntries(spec.operations).find(([, op]) => op.kind === "resource" && op.entity === entity)?.[0] ?? "";
  /** The route that shows one record of an entity. */
  const detailRouteOf = (entity: string): string =>
    Object.values(routes)
      .sort((a, b) => a.name.localeCompare(b.name, "en"))
      .find((r) => {
        const view = spec.ui.views[r.view];
        return r.hasId && view?.kind === "detailView" && resource(view.source)?.entity === entity;
      })?.name ?? "";
  const details: Record<string, string> = {};
  for (const entity of Object.values(entities)) details[entity.name] = detailRouteOf(entity.name);

  /** The stored entity field behind a DTO property, if it is one. */
  const storedField = (dto: ResolvedDto | undefined, entity: string, wire: string): FieldModel | undefined => {
    const property = dto?.fields.find((f) => f.name === wire);
    if (property?.source === undefined || (property.origin !== "field" && property.origin !== "meta")) return undefined;
    return fieldOf(entity, property.source);
  };

  const lookupFor = (target: string, viaOperation?: string, labelField?: string): LookupModel => {
    const label = labelField !== undefined ? fieldOf(target, labelField) : undefined;
    const operation = viaOperation !== undefined && resource(viaOperation)?.entity === target ? viaOperation : resourceOf(target);
    return {
      entity: target,
      action: operation !== "" ? actionId(`${operation}.list`) : "",
      label: label !== undefined && label.hidden !== true ? label.name : "",
    };
  };

  // -- The JSON API ----------------------------------------------------------

  const api = buildApi({
    ir,
    // The pages of one client of a system are under its own path, out of the API's way.
    pages: base === "" ? Object.values(routes).map((route) => route.path) : [],
    searchOf: (entity) => entities[entity]?.search,
    kindOf: (entity, name) => fieldOf(entity, name)?.kind,
    lookup: (target) => lookupFor(target),
    keyOf: (entity) => entities[entity]?.key,
    report: unsupported,
  });

  // -- Views and their templates ---------------------------------------------

  const views: Record<string, ViewModel> = {};
  const templates = new Map<string, string>();

  const partialFor = (field: FieldModel, presentation: FieldPresentation | undefined): string => {
    if (presentation === "badge" || (presentation === undefined && field.kind === "enum")) return "badge";
    if (presentation === "email" || (presentation === undefined && field.format === "email")) return "email";
    if (presentation === "multiline" || presentation === "markdown" || (presentation === undefined && field.kind === "text")) return "prose";
    return "cell";
  };
  const isNumeric = (field: FieldModel): boolean => ["int", "float", "decimal", "money"].includes(field.kind);
  const cell = (field: FieldModel, presentation: FieldPresentation | undefined, from = ".F"): string =>
    `{{template ${lit(partialFor(field, presentation))} index ${from} ${lit(field.name)}}}`;

  const baseView = (name: string, kind: ViewModel["kind"], title: string, operation: string, entity: string): ViewModel => ({
    name,
    kind,
    title,
    entity,
    operation,
    list: actionId(`${operation}.list`),
    get: actionId(`${operation}.get`),
    create: actionId(`${operation}.create`),
    update: actionId(`${operation}.update`),
    archive: actionId(`${operation}.archive`),
    restore: actionId(`${operation}.restore`),
    delete: actionId(`${operation}.delete`),
    history: "",
    fields: [],
    conditions: {},
    triggers: [],
    lookups: {},
  });

  /** A view bound to a resource; anything else is reported and left out. */
  const boundResource = (name: string, source: string): { op: ResourceOperationDef; entity: EntityModel } | undefined => {
    const op = resource(source);
    const entity = op !== undefined ? entities[op.entity] : undefined;
    if (op === undefined || entity === undefined) {
      unsupported("GO_VIEW_NOT_SUPPORTED", `ui.views.${name}`, `View "${name}" is bound to "${source}", which is not a resource the Go target can serve; the view is left out.`);
      return undefined;
    }
    return { op, entity };
  };

  const condition = (view: ViewModel, expr: Expr<boolean>, path: string, what: string): string => {
    const key = `w${Object.keys(view.conditions).length + 1}`;
    view.conditions[key] = compile(expr, recordEnv(view.entity), path, what);
    return key;
  };

  /** Registers a navigation action and returns the markup offering it. */
  const trigger = (view: ViewModel, def: ActionTriggerDef, path: string, style: string): string => {
    if (def.target.kind !== "navigate") {
      unsupported("GO_ACTION_NOT_SUPPORTED", path, `Action "${def.id}" (${def.target.kind}) cannot be offered by the Go target; it is left out.`);
      return "";
    }
    if (routes[def.target.route] === undefined) return "";
    const visible = def.visibleWhen !== undefined && def.enabledWhen !== undefined
      ? ({ kind: "logical", op: "and", operands: [def.visibleWhen, def.enabledWhen] } as Expr<boolean>)
      : (def.visibleWhen ?? def.enabledWhen);
    view.triggers.push({
      id: def.id,
      permission: def.permission ?? "",
      when: visible !== undefined ? condition(view, visible, path, `The condition of action "${def.id}"`) : "",
      route: def.target.route,
    });
    const tone = def.tone !== undefined && def.tone !== "neutral" ? ` ${def.tone}` : "";
    return `{{if index .Can ${lit(def.id)}}}<a class="btn${tone}${style}" href="{{index .Href ${lit(def.id)}}}">${esc(text(def.label, def.id))}</a>{{end}}`;
  };

  /** Columns of a table of records, resolved against the DTO they are read through. */
  const tableColumns = (
    columns: readonly ColumnDef[],
    dto: ResolvedDto | undefined,
    entity: EntityModel,
    path: string,
  ): { def: ColumnDef; field: FieldModel; link: string }[] => {
    const out: { def: ColumnDef; field: FieldModel; link: string }[] = [];
    columns.forEach((def, i) => {
      const field = storedField(dto, entity.name, def.field);
      if (field === undefined || field.kind === "other") {
        unsupported("GO_FIELD_NOT_SUPPORTED", `${path}[${i}]`, `Column "${def.field}" is not a stored scalar field the Go target can show; it is left out.`);
        return;
      }
      let link = def.linkToRoute !== undefined && routes[def.linkToRoute]?.hasId === true ? def.linkToRoute : "";
      if (link === "" && field.kind === "ref" && def.presentation === "entityLink") link = detailRouteOf(field.ref ?? "");
      out.push({ def, field, link });
    });
    return out;
  };

  /** Markup about a field, left out for whoever may not see it. */
  const guarded = (field: FieldModel, markup: string): string => (field.read === undefined ? markup : `{{if $.Sees ${lit(field.read)}}}${markup}{{end}}`);

  const tableMarkup = (cols: readonly { def: ColumnDef; field: FieldModel }[], rows: string, header: (c: { def: ColumnDef; field: FieldModel }) => string): string =>
    [
      `<table class="grid">`,
      `  <thead><tr>`,
      ...cols.map((c) => `    ${guarded(c.field, `<th${c.def.align === "end" || isNumeric(c.field) ? ' class="end"' : ""}>${header(c)}</th>`)}`),
      `  </tr></thead>`,
      `  <tbody>`,
      `  {{range ${rows}}}`,
      `  <tr{{if .Archived}} class="archived"{{end}}>`,
      ...cols.map((c) => `    ${guarded(c.field, `<td${c.def.align === "end" || isNumeric(c.field) ? ' class="end"' : ""}>${cell(c.field, c.def.presentation)}</td>`)}`),
      `  </tr>`,
      `  {{end}}`,
      `  </tbody>`,
      `</table>`,
    ].join("\n");

  const listView = (name: string, def: ListViewDef): void => {
    const bound = boundResource(name, def.source);
    if (bound === undefined) return;
    const { op, entity } = bound;
    const path = `ui.views.${name}`;
    const dto = resolved.dtos[op.listDto];
    const listing = resolved.actions.find((a) => a.id === `${def.source}.list`)?.listing;
    const view = baseView(name, "list", text(def.title, name), def.source, entity.name);

    const cols = tableColumns(def.columns, dto, entity, `${path}.columns`);
    const rowRoute = def.onRowClick?.kind === "navigate" && routes[def.onRowClick.route]?.hasId === true ? def.onRowClick.route : "";
    // Without script a row cannot be clicked, so the first plain column carries the link instead.
    if (rowRoute !== "" && !cols.some((c) => c.link !== "" && c.field.kind !== "ref")) {
      const first = cols.find((c) => c.field.kind !== "ref");
      if (first !== undefined) first.link = rowRoute;
    }
    view.fields = cols.map((c) => ({ field: c.field.name, link: c.link }));
    view.sortable = cols
      .filter((c) => c.def.sortable === true && (listing === undefined || listing.sortable.includes(c.def.field)))
      .map((c) => c.field.name);
    view.search = def.searchable === true && entity.search.length > 0;
    view.pageSize = listing?.pagination?.defaultPageSize ?? 50;
    if (op.defaultSort !== undefined) {
      const sortField = storedField(dto, entity.name, op.defaultSort.field);
      if (sortField !== undefined) view.sort = { field: sortField.name, desc: op.defaultSort.direction === "desc" };
    }
    view.filters = [];
    (def.filters ?? []).forEach((filter, i) => {
      const field = storedField(dto, entity.name, filter.field);
      if (field === undefined || !["enum", "bool", "ref"].includes(field.kind)) {
        unsupported("GO_FILTER_NOT_SUPPORTED", `${path}.filters[${i}]`, `Filter "${filter.field}" is not an enum, boolean, or reference; the Go target offers no control for it.`);
        return;
      }
      view.filters?.push(field.name);
      if (field.kind === "ref") view.lookups[field.name] = lookupFor(field.ref ?? "");
    });
    for (const unsupportedActions of ["rowActions", "bulkActions"] as const) {
      if ((def[unsupportedActions] ?? []).length > 0) {
        unsupported("GO_ACTION_NOT_SUPPORTED", `${path}.${unsupportedActions}`, `View "${name}" declares ${unsupportedActions}; the Go target offers actions on the record's own page instead.`);
      }
    }

    const primary = def.primaryAction !== undefined ? trigger(view, def.primaryAction, `${path}.primaryAction`, "") : "";
    const emptyTitle = text(def.emptyState?.title, messages["list.empty"] ?? "");
    const emptyDescription = text(def.emptyState?.description);
    const header = (c: { def: ColumnDef; field: FieldModel }): string => {
      const label = esc(text(c.def.label, c.field.label));
      if (!view.sortable?.includes(c.field.name)) return label;
      const sort = `(index .Sort ${lit(c.field.name)})`;
      return `<a class="sort {{${sort}.Dir}}" href="{{${sort}.Href}}">${label}</a>`;
    };

    views[name] = view;
    templates.set(
      `view.${name}.html`,
      [
        `{{define "content"}}`,
        `<header class="page-head">`,
        `  <div><h1>${esc(view.title)}</h1>${def.description !== undefined ? `<p class="muted">${esc(text(def.description))}</p>` : ""}</div>`,
        `  <div class="actions">${primary}</div>`,
        `</header>`,
        `{{template "toolbar" .}}`,
        `<div class="table-wrap">`,
        `{{if .Rows}}`,
        tableMarkup(cols, ".Rows", header),
        `{{else}}`,
        `<div class="empty"><strong>${esc(emptyTitle)}</strong>${emptyDescription !== "" ? esc(emptyDescription) : ""}</div>`,
        `{{end}}`,
        `</div>`,
        `{{template "pager" .}}`,
        `{{end}}`,
        ``,
      ].join("\n"),
    );
  };

  const detailView = (name: string, def: DetailViewDef): void => {
    const bound = boundResource(name, def.source);
    if (bound === undefined) return;
    const { op, entity } = bound;
    const path = `ui.views.${name}`;
    const dto = resolved.dtos[op.detailDto];
    const view = baseView(name, "detail", text(def.title, name), def.source, entity.name);
    const shown = new Map<string, ViewFieldModel>();
    const show = (wire: string | undefined, presentation: FieldPresentation | undefined, where: string): FieldModel | undefined => {
      if (wire === undefined) return undefined;
      const field = storedField(dto, entity.name, wire);
      if (field === undefined || field.kind === "other") {
        unsupported("GO_FIELD_NOT_SUPPORTED", where, `Field "${wire}" is not a stored scalar field the Go target can show; it is left out.`);
        return undefined;
      }
      const link = field.kind === "ref" && (presentation === "entityLink" || presentation === undefined) ? detailRouteOf(field.ref ?? "") : "";
      const existing = shown.get(field.name);
      if (existing === undefined) shown.set(field.name, { field: field.name, link });
      else if (existing.link === "") existing.link = link;
      return field;
    };

    view.titleField = show(def.titleField, "text", `${path}.titleField`)?.name ?? "";
    view.subtitleField = show(def.subtitleField, "text", `${path}.subtitleField`)?.name ?? "";
    view.statusField = show(def.statusField, "badge", `${path}.statusField`)?.name ?? "";

    if (def.stateMachine !== undefined && machines[def.stateMachine] !== undefined) {
      view.machine = def.stateMachine;
      view.transitions = {};
      for (const t of spec.stateMachines?.[def.stateMachine]?.transitions ?? []) {
        const id = actionId(`${def.source}.transition.${t.action}`);
        if (id !== "") view.transitions[t.action] = id;
      }
    }

    const headerActions = (def.headerActions ?? [])
      .filter((action) => action.target.kind !== "triggerTransition") // every permitted transition is offered already
      .map((action, i) => trigger(view, action, `${path}.headerActions[${i}]`, ""))
      .filter((markup) => markup !== "");

    const metrics = (def.summaryMetrics ?? [])
      .map((metric, i) => {
        const field = show(metric.field, metric.presentation, `${path}.summaryMetrics[${i}]`);
        return field === undefined ? "" : `  ${guarded(field, `<div><dt>${esc(text(metric.label, field.label))}</dt><dd>${cell(field, metric.presentation)}</dd></div>`)}`;
      })
      .filter((markup) => markup !== "");

    view.related = [];
    const sections: string[] = [];
    def.sections.forEach((section, i) => {
      const where = `${path}.sections[${i}]`;
      const title = esc(text(section.title, section.id));
      switch (section.kind) {
        case "fields": {
          const rows = (section.fields ?? []).map((entry, j) => {
            const field = show(entry.field, entry.presentation, `${where}.fields[${j}]`);
            if (field === undefined) return "";
            const row = `    ${guarded(field, `<dt>${esc(text(entry.label, field.label))}</dt><dd>${cell(field, entry.presentation)}</dd>`)}`;
            if (entry.visibleWhen === undefined) return row;
            const key = condition(view, entry.visibleWhen, `${where}.fields[${j}].visibleWhen`, `The visibility of "${entry.field}"`);
            return `    {{if index .Is ${lit(key)}}}\n${row}\n    {{end}}`;
          });
          sections.push([`<section class="panel">`, `  <h2>${title}</h2>`, `  <dl class="fields">`, ...rows.filter((r) => r !== ""), `  </dl>`, `</section>`].join("\n"));
          break;
        }
        case "relatedList": {
          const relation = spec.entities[entity.name]?.relations?.[section.source ?? ""];
          const target = relation !== undefined ? entities[relation.target] : undefined;
          const viaOperation = target !== undefined ? resourceOf(target.name) : "";
          const foreignKey = target !== undefined && relation !== undefined ? columnsOf(target.name, relation.foreignKey)[0] : undefined;
          if (relation?.kind !== "hasMany" || target === undefined || viaOperation === "" || foreignKey === undefined) {
            unsupported("GO_SECTION_NOT_SUPPORTED", where, `Section "${section.id}" lists "${section.source ?? ""}", which is not a one-to-many relation to an entity served by a resource; it is left out.`);
            break;
          }
          const cols = tableColumns(section.columns ?? [], resolved.dtos[resource(viaOperation)?.listDto ?? ""], target, `${where}.columns`);
          view.related?.push({
            id: section.id,
            entity: target.name,
            foreignKey,
            action: actionId(`${viaOperation}.list`),
            fields: cols.map((c) => ({ field: c.field.name, link: c.link })),
          });
          sections.push(
            [
              `<section class="panel flush">`,
              `  <h2>${title}</h2>`,
              `  {{with index .Related ${lit(section.id)}}}`,
              tableMarkup(cols, ".", (c) => esc(text(c.def.label, c.field.label))),
              `  {{else}}`,
              `  <div class="empty">{{t "list.empty"}}</div>`,
              `  {{end}}`,
              `</section>`,
            ].join("\n"),
          );
          break;
        }
        case "history":
          view.history = actionId(`${def.source}.history`);
          if (view.history === "") {
            unsupported("GO_SECTION_NOT_SUPPORTED", where, `Section "${section.id}" shows history, but resource "${def.source}" does not enable it; it is left out.`);
            break;
          }
          sections.push([`{{if .ShowHistory}}`, `<section class="panel">`, `  <h2>${title}</h2>`, `  {{template "history" .}}`, `</section>`, `{{end}}`].join("\n"));
          break;
        default:
          unsupported("GO_SECTION_NOT_SUPPORTED", where, `Section "${section.id}" (${section.kind}) is not rendered by the Go target; it is left out.`);
      }
    });

    view.fields = [...shown.values()];
    views[name] = view;
    templates.set(
      `view.${name}.html`,
      [
        `{{define "content"}}`,
        `<header class="page-head">`,
        `  <div>`,
        `    <p class="muted">${esc(view.title)}</p>`,
        `    <div class="title"><h1>{{.Heading.Text}}</h1>${view.statusField !== "" ? `{{template "badge" .Status}}` : ""}{{if .Archived}}<span class="badge neutral">{{t "record.archived"}}</span>{{end}}</div>`,
        ...(view.subtitleField !== "" ? [`    {{if not .Subtitle.Null}}<p class="muted">{{.Subtitle.Text}}</p>{{end}}`] : []),
        `  </div>`,
        `  <div class="actions">`,
        ...headerActions.map((markup) => `    ${markup}`),
        `    {{template "transitions" .}}`,
        `  </div>`,
        `</header>`,
        ...(metrics.length > 0 ? [`<dl class="metrics">`, ...metrics, `</dl>`] : []),
        ...sections,
        `{{template "record-actions" .}}`,
        `{{end}}`,
        ``,
      ].join("\n"),
    );
  };

  const widgetFor = (field: FieldModel, presentation: FieldPresentation | undefined): string => {
    if (field.kind === "bool") return "checkbox";
    if (field.kind === "money") return "money";
    if (field.kind === "text" || presentation === "multiline" || presentation === "markdown") return "textarea";
    if (field.kind === "enum") return presentation === "radio" ? "radio" : "select";
    if (field.kind === "ref") return "select";
    return "input";
  };

  const formView = (name: string, def: FormViewDef): void => {
    const bound = boundResource(name, def.submitOperation);
    if (bound === undefined) return;
    const { op, entity } = bound;
    const path = `ui.views.${name}`;
    const view = baseView(name, "form", text(def.title, name), def.submitOperation, entity.name);
    if (def.mode === "create") view.update = "";
    if (def.mode === "edit") view.create = "";
    const writeDtos = [op.createDto, op.updateDto].map((dtoName) => (dtoName !== undefined ? resolved.dtos[dtoName] : undefined));

    view.form = [];
    const sections = def.sections.map((section, i) => {
      const controls = section.fields.map((entry, j) => {
        const where = `${path}.sections[${i}].fields[${j}]`;
        const field = writeDtos.map((dto) => storedField(dto, entity.name, entry.field)).find((f) => f !== undefined);
        if (field === undefined || field.kind === "other") {
          unsupported("GO_FIELD_NOT_SUPPORTED", where, `Field "${entry.field}" has a type the Go target has no form control for; it is left out of the form.`);
          return "";
        }
        if (entry.visibleWhen !== undefined || entry.disabledWhen !== undefined) {
          unsupported("GO_CONDITION_NOT_APPLIED", where, `Field "${entry.field}" is shown or disabled conditionally; without client-side script the Go target always shows it.`);
        }
        view.form?.push({ field: field.name, widget: widgetFor(field, entry.presentation) });
        if (field.kind === "ref") view.lookups[field.name] = lookupFor(field.ref ?? "", entry.lookupOperation, entry.lookupLabelField);
        return `      <div class="${entry.span === "half" ? "half" : "full"}">{{template "field" index .F ${lit(field.name)}}}</div>`;
      });
      return [
        `  <fieldset>`,
        ...(section.title !== undefined ? [`    <legend>${esc(text(section.title))}</legend>`] : []),
        ...(section.description !== undefined ? [`    <p class="muted">${esc(text(section.description))}</p>`] : []),
        `    <div class="form-grid">`,
        ...controls.filter((c) => c !== ""),
        `    </div>`,
        `  </fieldset>`,
      ].join("\n");
    });
    view.success = def.onSuccess?.kind === "navigate" && routes[def.onSuccess.route] !== undefined ? def.onSuccess.route : "";
    view.cancel = def.cancelAction?.kind === "navigate" && routes[def.cancelAction.route] !== undefined ? def.cancelAction.route : "";

    views[name] = view;
    templates.set(
      `view.${name}.html`,
      [
        `{{define "content"}}`,
        `<header class="page-head">`,
        `  <div>`,
        `    <p class="muted">{{if .Edit}}{{t "form.editing"}}{{else}}{{t "form.creating"}}{{end}}</p>`,
        `    <h1>${esc(view.title)}</h1>`,
        ...(def.description !== undefined ? [`    <p class="muted">${esc(text(def.description))}</p>`] : []),
        `  </div>`,
        `</header>`,
        `<form method="post" action="{{.Post}}" class="panel">`,
        `  {{template "errors" .}}`,
        `  {{if .Version}}<input type="hidden" name="version" value="{{.Version}}">{{end}}`,
        ...sections,
        `  {{template "form-buttons" .}}`,
        `</form>`,
        `{{if .Edit}}{{template "record-actions" .}}{{end}}`,
        `{{end}}`,
        ``,
      ].join("\n"),
    );
  };

  for (const [name, def] of sortedEntries(spec.ui.views)) {
    switch (def.kind) {
      case "listView":
        listView(name, def);
        break;
      case "detailView":
        detailView(name, def);
        break;
      case "formView":
        formView(name, def);
        break;
      default:
        break; // reported once per route that would have shown it
    }
  }

  // -- Routes (second pass), navigation, start page --------------------------

  const liveRoutes = Object.values(routes)
    .filter((route) => {
      const view = views[route.view];
      if (view === undefined) return false;
      // A form reached without an id creates; with an id it edits. The resource must offer that.
      if (view.kind === "form" && (route.hasId ? view.update === "" : view.create === "")) {
        unsupported("GO_ROUTE_NOT_SUPPORTED", `ui.routes.${route.name}`, `Route "${route.name}" would ${route.hasId ? "edit" : "create"} through view "${route.view}", which its resource or mode does not allow; it is left out.`);
        return false;
      }
      if (view.kind !== "form" && view.kind === "detail" && !route.hasId) return false;
      return true;
    })
    .sort((a, b) => a.name.localeCompare(b.name, "en"));
  const live = new Set(liveRoutes.map((r) => r.name));

  // Go's router refuses to start with addresses it cannot choose between.
  const patterns = liveRoutes.map((route) => ({ route, path: route.path, methods: views[route.view]?.kind === "form" ? (["GET", "POST"] as const) : (["GET"] as const) }));
  patterns.forEach((one, i) => {
    const path = `ui.routes.${one.route.name}`;
    const advice = "Give the entity, or the route, an address of its own that does not go through another's.";
    if (one.path.split("/").filter((part) => part.startsWith("{")).length > 1) {
      diagnostics.push(error("GO_ROUTE_CONFLICT", path, `Route "${one.route.name}" has the parameter ":id" twice in "${one.path}"; an address names one record.`, advice));
      return;
    }
    if (one.path === `${base}/`) return; // that page alone
    for (const other of [...patterns.slice(0, i).filter((p) => p.path !== `${base}/`).map((p) => ({ ...p, what: `route "${p.route.name}"` })), ...ownPatterns(base).map((p) => ({ ...p, what: "the application itself" }))]) {
      const example = conflict(one, other);
      if (example === undefined) continue;
      diagnostics.push(error("GO_ROUTE_CONFLICT", path, `Route "${one.route.name}" (${one.path}) and ${other.what} (${other.path}) both match addresses like "${example}", and neither is more specific.`, advice));
      return;
    }
  });

  for (const view of Object.values(views)) {
    view.triggers = view.triggers.filter((t) => live.has(t.route));
    for (const f of [...view.fields, ...(view.related ?? []).flatMap((r) => r.fields)]) if (!live.has(f.link)) f.link = "";
    if (view.rowRoute !== undefined && !live.has(view.rowRoute)) view.rowRoute = "";
    if (view.success !== undefined && !live.has(view.success)) view.success = "";
    if (view.cancel !== undefined && !live.has(view.cancel)) view.cancel = "";
  }
  for (const [name, route] of Object.entries(details)) if (!live.has(route)) delete details[name];

  const nav = spec.ui.navigation
    .map((group) => ({
      label: text(group.label),
      items: group.items.filter((item) => live.has(item.route) && routes[item.route]?.hasId !== true).map((item) => ({ label: text(item.label, item.route), route: item.route, permission: item.permission ?? "" })),
    }))
    .filter((group) => group.items.length > 0);

  const start = routes[spec.ui.defaultRoute];
  const homePath =
    start !== undefined && live.has(start.name) && !start.hasId ? start.path : (liveRoutes.find((r) => !r.hasId && views[r.view]?.kind === "list")?.path ?? "");
  if (homePath === "") {
    diagnostics.push(error("GO_NO_START_PAGE", "ui.defaultRoute", "None of the application's routes can be rendered by the Go target, so there is no page to start on."));
    return empty;
  }

  // -- Identity and session --------------------------------------------------

  const session = spec.security.authSchemes.find((scheme) => scheme.kind === "sessionCookie");
  if (session === undefined) {
    unsupported("GO_AUTH_SCHEME_NOT_SUPPORTED", "security.authSchemes", "The Go target signs users in with a session cookie; the declared schemes are not used.");
  }
  const { audit, passwordPolicy, defaultRateLimit, permissions } = spec.security;
  const unenforced = (path: string, what: string): void => unsupported("GO_SECURITY_SETTING_NOT_ENFORCED", path, `${what} The generated application does not do this, so it must be seen to in another way.`);
  if (passwordPolicy?.requireMfa === true) unenforced("security.passwordPolicy.requireMfa", "Everyone is to sign in with a second factor.");
  if (session?.requireMfaForAdmins === true) unenforced("security.authSchemes", "Administrators are to sign in with a second factor (requireMfaForAdmins).");
  if (audit?.retentionDays !== undefined) unenforced("security.audit.retentionDays", `The audit log is to be kept for ${audit.retentionDays} days and then deleted; it is kept for ever.`);
  for (const [name, permission] of sortedEntries(permissions)) {
    if (permission.requireDualApproval === true) unenforced(`security.permissions.${name}`, `What "${name}" allows is to be approved by two people.`);
  }
  const others = (spec.security.tenancy.plans ?? []).slice(1);
  if (others.length > 0) {
    diagnostics.push(
      info(
        "GO_PLAN_NOT_SUPPORTED",
        "security.tenancy.plans[1]",
        `Every workspace starts on the first plan, and nothing in the generated application moves it to ${others.map((plan) => `"${plan.key}"`).join(" or ")}.`,
        `Change the column "plan" of ${identity.tenants} in the database yourself.`,
      ),
    );
  }
  const roles = sortedEntries(resolved.security.roles).map(([name, role]) => ({
    name,
    label: text(spec.security.roles[name]?.label, name),
    isAdmin: role.isAdmin,
    grants: role.grants,
  }));
  const adminRole = roles.find((r) => r.isAdmin)?.name ?? "";
  if (adminRole === "") {
    // Whoever creates a workspace needs a role that lets them add everyone else. Without one, nobody could ever sign in.
    diagnostics.push(
      error("GO_NO_ADMIN_ROLE", "security.roles", "No role is marked isAdmin. The generated application gives that role to whoever creates a workspace; without it nobody could sign in."),
    );
    return empty;
  }

  const server = {
    app: {
      id: spec.app.id,
      name: text(spec.app.name, spec.app.id),
      version: spec.app.version,
      description: text(spec.app.description),
      locale,
    },
    session: {
      cookieName: session?.cookieName ?? `${snakeCase(spec.app.id)}_session`,
      ttlMinutes: session?.ttlMinutes ?? 480,
      sameSite: session?.sameSite ?? "lax",
    },
    identity: {
      signup: spec.security.tenancy.mode === "sharedSchema" && spec.security.tenancy.allowSelfServiceSignup === true,
      passwordMinLength: spec.security.passwordPolicy?.minLength ?? 12,
      adminRole,
      teamEntity: entities[scopeTargetEntity(resolved, "team") ?? ""]?.name ?? "",
      tables: { ...identity, auditLog },
    },
    plans: (spec.security.tenancy.plans ?? []).map((plan) => ({
      key: plan.key,
      label: text(plan.label, plan.key),
      features: plan.features ?? [],
      limits: plan.limits ?? {},
    })),
    ...(defaultRateLimit !== undefined ? { rateLimit: { perMinute: defaultRateLimit.requestsPerMinute, burst: defaultRateLimit.burst ?? defaultRateLimit.requestsPerMinute } } : {}),
    // What each limit counts. A row limit is counted in the entity's own table.
    limits: resolved.order.limits.flatMap((key) => {
      const limit = spec.security.tenancy.limits?.[key];
      return limit === undefined ? [] : [{ key, limit }];
    }).map(({ key, limit }) => ({
      key,
      counts: limit.counts,
      label: text(limit.label),
      entity: limit.counts === "rows" ? limit.entity : "",
      perMonth: limit.counts === "rows" && limit.per === "month",
      created: limit.counts === "rows" && limit.per === "month" ? columnFor(limit.entity, "createdAt") : "",
    })),
    roles,
    enums,
    entities,
    /** Whether an entry in the audit log says which tenant it is about, also for records all tenants share. */
    auditTenant: auditTable?.columns.some((column) => column.name === "tenant_id") === true,
    machines,
    actions,
    api: api.operations,
    messages,
    checks,
  };

  const client: ClientModel = { params, views, routes: liveRoutes, nav, homePath, details };
  return { model: { ...server, ...client }, server, client, schema: built.schema, schemaOrigins: built.origins, contract: appContract(ir, api, server.session.cookieName), templates, diagnostics };
}
