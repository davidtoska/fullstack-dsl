import { info, type Diagnostic } from "../../toolkit/core/diagnostics.ts";
import type { Expr } from "../../toolkit/core/expr.ts";
import { comparedAs, divide, type FieldPlaces } from "./decimals.ts";
import { withStoredMoments } from "./schema.ts";
import type { Column, ColumnDefault, ColumnType, ForeignKey, FullTextIndex, RelationalSchema, Table } from "./schema.ts";

/**
 * SQL dialects: render the dialect-neutral relational model to DDL.
 *
 * Everything engine-specific lives here: physical types, default clauses,
 * predicate syntax, full-text search, and how constraints are attached.
 *
 * SQLite is the only dialect for now. `Dialect` is the seam another engine
 * plugs into: the relational model and the snapshot do not change with it.
 */

export type SqlDialectId = "sqlite";

/** Raised when a predicate uses something the target engine cannot evaluate. */
class Unsupported extends Error {}

interface Dialect {
  readonly id: SqlDialectId;
  readonly title: string;
  columnType(type: ColumnType): string;
  /** Whether a column of this type has to be read as a number before it is compared: it is stored as text, where "9.00" comes after "10.00". */
  numberAsText(type: ColumnType): boolean;
  defaultClause(value: ColumnDefault, type: ColumnType): string;
  /** Declares an auto-incrementing key on the column itself, replacing the table-level primary key. */
  identityClause: string;
  /** Function names and operators that differ between engines. */
  readonly fn: {
    readonly length: string;
    readonly trim: string;
    contains(haystack: string, needle: string): string;
    startsWith(value: string, prefix: string): string;
    endsWith(value: string, suffix: string): string;
    matches(value: string, pattern: string): string;
  };
  /** Constraints the engine needs because its type system does not enforce the column type. */
  typeChecks(column: Column): string[];
  fullText(table: Table, index: FullTextIndex): string[];
  appendOnlyGuard(table: Table): string[];
}

export const quote = (name: string): string => `"${name.replace(/"/g, '""')}"`;
const quoteAll = (names: readonly string[]): string => names.map(quote).join(", ");
const stringLiteral = (value: string): string => `'${value.replace(/'/g, "''")}'`;

function literal(value: unknown): string {
  if (value === null) return "NULL";
  switch (typeof value) {
    case "string":
      return stringLiteral(value);
    case "boolean":
      return value ? "TRUE" : "FALSE";
    case "number":
      if (!Number.isFinite(value)) throw new Unsupported("a non-finite number");
      return String(value);
    default:
      throw new Unsupported("a structured literal");
  }
}

const SQLITE: Dialect = {
  id: "sqlite",
  title: "SQLite",
  columnType(type) {
    switch (type.kind) {
      case "int":
      case "bigint":
      case "bool":
        return "INTEGER";
      case "float":
        return "REAL";
      case "decimal":
        // NUMERIC affinity is exact only within double precision; wider decimals are kept as text.
        return this.numberAsText(type) ? "TEXT" : "NUMERIC";
      case "bytes":
        return "BLOB";
      case "uuid":
      case "text":
      case "varchar":
      case "date":
      case "datetime":
      case "time":
      case "json":
        return "TEXT";
    }
  },
  numberAsText: (type) => type.kind === "decimal" && type.precision > 15,
  defaultClause(value) {
    switch (value.kind) {
      case "now":
        return "(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))";
      case "json":
        return stringLiteral(JSON.stringify(value.value));
      case "value":
        return literal(value.value);
    }
  },
  identityClause: "PRIMARY KEY AUTOINCREMENT",
  fn: {
    length: "length",
    trim: "trim",
    contains: (haystack, needle) => `instr(${haystack}, ${needle}) > 0`,
    startsWith: (value, prefix) => `substr(${value}, 1, length(${prefix})) = ${prefix}`,
    endsWith: (value, suffix) => `substr(${value}, -length(${suffix})) = ${suffix}`,
    matches: () => {
      throw new Unsupported("a regular expression, which SQLite cannot evaluate without an extension");
    },
  },
  typeChecks(column) {
    const name = quote(column.name);
    switch (column.type.kind) {
      case "varchar":
        return [`length(${name}) <= ${column.type.length}`];
      case "bool":
        return [`${name} IN (0, 1)`];
      case "json":
        return [`json_valid(${name})`];
      default:
        return [];
    }
  },
  fullText(table, index) {
    const fts = quote(index.name);
    const source = quote(table.name);
    const cols = quoteAll(index.columns);
    const values = (row: "new" | "old"): string => index.columns.map((c) => `${row}.${quote(c)}`).join(", ");
    const remove = `INSERT INTO ${fts} (${fts}, rowid, ${cols}) VALUES ('delete', old.rowid, ${values("old")});`;
    const add = `INSERT INTO ${fts} (rowid, ${cols}) VALUES (new.rowid, ${values("new")});`;
    return [
      `CREATE VIRTUAL TABLE ${fts} USING fts5(${cols}, content=${stringLiteral(table.name)}, content_rowid='rowid');`,
      `CREATE TRIGGER ${quote(`${index.name}_ai`)} AFTER INSERT ON ${source} BEGIN\n  ${add}\nEND;`,
      `CREATE TRIGGER ${quote(`${index.name}_ad`)} AFTER DELETE ON ${source} BEGIN\n  ${remove}\nEND;`,
      `CREATE TRIGGER ${quote(`${index.name}_au`)} AFTER UPDATE ON ${source} BEGIN\n  ${remove}\n  ${add}\nEND;`,
    ];
  },
  appendOnlyGuard(table) {
    const name = quote(table.name);
    const refuse = `BEGIN\n  SELECT RAISE(ABORT, ${stringLiteral(`${table.name} is append-only`)});\nEND;`;
    const { retention, primaryKey } = table;
    const kept =
      retention !== undefined ? ` WHEN old.${quote(retention.column)} > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${retention.days} days')` : "";
    // REPLACE removes the old row without firing delete triggers, so an insert over an existing key is refused by itself.
    const sameKey = primaryKey.map((column) => `${quote(column)} = new.${quote(column)}`).join(" AND ");
    return [
      `CREATE TRIGGER ${quote(`${table.name}_append_only`)} BEFORE UPDATE ON ${name} ${refuse}`,
      `CREATE TRIGGER ${quote(`${table.name}_no_delete`)} BEFORE DELETE ON ${name}${kept} ${refuse}`,
      `CREATE TRIGGER ${quote(`${table.name}_no_replace`)} BEFORE INSERT ON ${name} WHEN EXISTS (SELECT 1 FROM ${name} WHERE ${sameKey}) ${refuse}`,
    ];
  },
};

const DIALECTS: Readonly<Record<SqlDialectId, Dialect>> = { sqlite: SQLITE };

// ---------------------------------------------------------------------------
// Predicates
// ---------------------------------------------------------------------------

const SELF_DELIMITED_UNARY = new Set(["length", "lower", "upper", "trim", "abs"]);

const COMPARISONS = new Set(["eq", "neq", "lt", "lte", "gt", "gte"]);
const NUMERIC_KINDS: readonly ColumnType["kind"][] = ["int", "bigint", "decimal", "float"];
const DECIMAL_LITERAL = /^-?\d+(\.\d+)?$/;

function renderPredicate(expr: Expr<unknown>, table: Table, dialect: Dialect): string {
  const columnOf = (x: Expr<unknown>): Column | undefined => (x.kind === "field" ? table.columns.find((c) => c.name === x.path[0]) : undefined);

  /**
   * Whether the engine sees a number without a type to convert the other side
   * to. A plain numeric column converts a decimal written as text by itself;
   * the result of a calculation does not, and any text is greater than any number.
   */
  const isBareNumber = (x: Expr<unknown>): boolean => {
    switch (x.kind) {
      case "field":
        return dialect.numberAsText(columnOf(x)?.type ?? { kind: "text" });
      case "unary":
        return x.op === "neg" || x.op === "abs";
      case "binary":
        return ["add", "sub", "mul", "div", "mod"].includes(x.op);
      case "if":
        return [x.then, x.else].some(isNumber);
      case "coalesce":
        return x.values.some(isNumber);
      default:
        return false;
    }
  };
  const isNumber = (x: Expr<unknown>): boolean => isBareNumber(x) || NUMERIC_KINDS.includes(columnOf(x)?.type.kind ?? "text");
  /** Values that meet a bare number: decimals written as text become numbers too. */
  const alike = (values: readonly Expr<unknown>[], numbers: boolean): Expr<unknown>[] =>
    values.map((x) => (numbers && x.kind === "literal" && typeof x.value === "string" && DECIMAL_LITERAL.test(x.value) ? { ...x, value: Number(x.value) } : x));

  const places: FieldPlaces = (x) => {
    const type = columnOf(x)?.type;
    return type?.kind === "decimal" ? type.scale : type?.kind === "int" || type?.kind === "bigint" ? 0 : undefined;
  };

  /** Renders an operand, parenthesized unless it already reads as a single term. */
  const term = (x: Expr<unknown>): string => {
    const sql = render(x);
    const atomic =
      x.kind === "literal" ||
      x.kind === "field" ||
      x.kind === "coalesce" ||
      x.kind === "if" ||
      (x.kind === "unary" && SELF_DELIMITED_UNARY.has(x.op));
    return atomic ? sql : `(${sql})`;
  };

  /** Whether there is a value does not depend on how it is read. */
  const stored = (x: Expr<unknown>): string => (x.kind === "field" ? quote(x.path[0] ?? "") : term(x));

  const render = (given: Expr<unknown>): string => {
    const x = withStoredMoments(given, (field) => columnOf(field)?.type.kind);
    switch (x.kind) {
      case "literal":
        return literal(x.value);
      case "field": {
        const name = quote(x.path[0] ?? "");
        return isBareNumber(x) ? `CAST(${name} AS REAL)` : name;
      }
      case "unary":
        switch (x.op) {
          case "not":
            return `NOT ${term(x.operand)}`;
          case "neg":
            return `-${term(x.operand)}`;
          case "isNull":
            return `${stored(x.operand)} IS NULL`;
          case "isNotNull":
            return `${stored(x.operand)} IS NOT NULL`;
          case "length":
            return `${dialect.fn.length}(${render(x.operand)})`;
          case "trim":
            return `${dialect.fn.trim}(${render(x.operand)})`;
          case "lower":
          case "upper":
          case "abs":
            return `${x.op}(${render(x.operand)})`;
          case "moneyAmount":
          case "moneyCurrency":
            throw new Unsupported("an unresolved money accessor");
        }
        break;
      case "binary": {
        if (x.op === "in") {
          if (x.right.kind !== "literal" || !Array.isArray(x.right.value)) {
            throw new Unsupported("membership in a list that is not a literal");
          }
          const items = x.right.value as readonly unknown[];
          const list = alike(items.map((value) => ({ kind: "literal", value })), isBareNumber(x.left));
          if (items.length === 0) return "FALSE";
          const round = comparedAs([x.left, ...list], places);
          return `${round === undefined ? term(x.left) : round(x.left, render(x.left))} IN (${list.map(render).join(", ")})`;
        }
        const isNullLiteral = (side: Expr<unknown>): boolean => side.kind === "literal" && side.value === null;
        if ((x.op === "eq" || x.op === "neq") && (isNullLiteral(x.left) || isNullLiteral(x.right))) {
          const other = isNullLiteral(x.left) ? x.right : x.left;
          return `${stored(other)} IS ${x.op === "eq" ? "" : "NOT "}NULL`;
        }
        const sides = alike([x.left, x.right], isBareNumber(x.left) || isBareNumber(x.right));
        const round = COMPARISONS.has(x.op) ? comparedAs(sides, places) : undefined;
        const [left = "", right = ""] = sides.map(round === undefined ? term : (side) => round(side, render(side)));
        switch (x.op) {
          case "eq":
            return `${left} = ${right}`;
          case "neq":
            return `${left} <> ${right}`;
          case "lt":
            return `${left} < ${right}`;
          case "lte":
            return `${left} <= ${right}`;
          case "gt":
            return `${left} > ${right}`;
          case "gte":
            return `${left} >= ${right}`;
          case "add":
            return `${left} + ${right}`;
          case "sub":
            return `${left} - ${right}`;
          case "mul":
            return `${left} * ${right}`;
          case "div":
            return divide(x, places, (side) => (side === x.left ? left : right));
          case "mod":
            return `${left} % ${right}`;
          case "contains":
            return dialect.fn.contains(left, right);
          case "startsWith":
            return dialect.fn.startsWith(left, right);
          case "endsWith":
            return dialect.fn.endsWith(left, right);
          case "matches":
            return dialect.fn.matches(left, right);
        }
        break;
      }
      case "logical":
        if (x.operands.length === 0) return x.op === "and" ? "TRUE" : "FALSE";
        return x.operands.map(term).join(x.op === "and" ? " AND " : " OR ");
      case "if":
        return `CASE WHEN ${render(x.condition)} ${alike([x.then, x.else], isBareNumber(x)).map((branch, i) => `${i === 0 ? "THEN" : "ELSE"} ${render(branch)}`).join(" ")} END`;
      case "coalesce":
        return `COALESCE(${alike(x.values, isBareNumber(x)).map(render).join(", ")})`;
      case "param":
      case "context":
      case "aggregate":
      case "hasPermission":
      case "hasRole":
      case "call":
        throw new Unsupported(`"${x.kind}"`);
    }
    throw new Unsupported("an unknown expression");
  };

  return render(expr);
}

// ---------------------------------------------------------------------------
// DDL
// ---------------------------------------------------------------------------

const ON_DELETE: Readonly<Record<ForeignKey["onDelete"], string>> = {
  restrict: "RESTRICT",
  cascade: "CASCADE",
  setNull: "SET NULL",
  noAction: "NO ACTION",
};

export interface RenderedDdl {
  readonly sql: string;
  readonly diagnostics: readonly Diagnostic[];
}

/** `origins` (from `buildRelationalSchema`) lets a diagnostic point at the specification instead of at a table. */
export function renderDdl(
  schema: RelationalSchema,
  dialectId: SqlDialectId = "sqlite",
  header: readonly string[] = [],
  origins: ReadonlyMap<string, string> = new Map(),
): RenderedDdl {
  const dialect = DIALECTS[dialectId];
  const diagnostics: Diagnostic[] = [];
  /** Names and texts come from the specification. A line break in one would end the comment and start a statement. */
  const comment = (text: string): string => `-- ${text.replace(/[\r\n]+/g, " ")}`;

  /** Renders a predicate, or reports why this engine has to leave it to the application. */
  const predicate = (expr: Expr<unknown>, what: string, name: string, table: Table): string | undefined => {
    try {
      return renderPredicate(expr, table, dialect);
    } catch (cause) {
      if (!(cause instanceof Unsupported)) throw cause;
      diagnostics.push(
        info(
          "SQL_CONSTRAINT_SKIPPED",
          origins.get(`${table.name}.${name}`) ?? `database.${table.name}`,
          `${what} "${name}" on "${table.name}" is omitted for ${dialect.title}: it needs ${cause.message}.`,
        ),
      );
      return undefined;
    }
  };

  const foreignKeyClause = (fk: ForeignKey): string =>
    `CONSTRAINT ${quote(fk.name)} FOREIGN KEY (${quoteAll(fk.columns)}) REFERENCES ${quote(fk.refTable)} (${quoteAll(fk.refColumns)}) ON DELETE ${ON_DELETE[fk.cleared === undefined ? fk.onDelete : "noAction"]}`;

  /** SQLite's own SET NULL clears every column of the key. A trigger clears the one that is the reference, before the key is checked at the end of the statement. */
  const clearing = (table: Table, fk: ForeignKey): string[] => {
    if (fk.cleared === undefined) return [];
    // The parent's column first: its rules for letter case decide, as they do in the key.
    const same = fk.columns.map((column, i) => `old.${quote(fk.refColumns[i] ?? "")} = ${quote(column)}`).join(" AND ");
    return [`CREATE TRIGGER ${quote(`${fk.name}_clear`)} AFTER DELETE ON ${quote(fk.refTable)} BEGIN\n  UPDATE ${quote(table.name)} SET ${quote(fk.cleared)} = NULL WHERE ${same};\nEND;`];
  };

  const createTable = (table: Table): string => {
    const inlineIdentity = table.columns.some((c) => c.identity === true);
    const lines: string[] = [];
    for (const column of table.columns) {
      if (dialect.numberAsText(column.type)) {
        diagnostics.push(
          info(
            "SQL_DECIMAL_APPROXIMATE",
            table.entity !== undefined && column.field !== undefined ? `entities.${table.entity}.fields.${column.field}` : `database.${table.name}`,
            `Decimals with more than 15 digits are stored exactly, but ${dialect.title} compares them as floating-point numbers: limits, rules and sorting on "${table.name}.${column.name}" are exact to about 15 digits only.`,
          ),
        );
      }
      const parts = [quote(column.name), dialect.columnType(column.type)];
      // On the column, so that every index, comparison and ordering of it follows.
      if (column.caseInsensitive === true) parts.push("COLLATE NOCASE");
      if (column.identity === true) {
        parts.push(dialect.identityClause);
      } else {
        if (!column.nullable) parts.push("NOT NULL");
        if (column.default !== undefined) parts.push(`DEFAULT ${dialect.defaultClause(column.default, column.type)}`);
      }
      lines.push(parts.join(" "));
    }
    if (table.primaryKey.length > 0 && !inlineIdentity) {
      lines.push(`CONSTRAINT ${quote(`pk_${table.name}`)} PRIMARY KEY (${quoteAll(table.primaryKey)})`);
    }
    for (const check of table.checks) {
      const sql = predicate(check.expr, "Constraint", check.name, table);
      if (sql !== undefined) lines.push(`CONSTRAINT ${quote(check.name)} CHECK (${sql})`);
    }
    for (const column of table.columns) {
      for (const sql of dialect.typeChecks(column)) {
        lines.push(`CHECK (${sql})`);
      }
    }
    // Declared with the table: SQLite cannot add a foreign key afterwards.
    lines.push(...table.foreignKeys.map(foreignKeyClause));
    const heading = comment(table.entity !== undefined ? `Entity: ${table.entity}` : (table.purpose ?? "System table"));
    return `${heading}\nCREATE TABLE ${quote(table.name)} (\n${lines.map((l) => `  ${l}`).join(",\n")}\n);`;
  };

  const statements: string[] = [];
  const section = (title: string, body: readonly string[]): void => {
    if (body.length === 0) return;
    // One-line statements read best as a block; multi-line ones get breathing room.
    const separator = body.some((statement) => statement.includes("\n")) ? "\n\n" : "\n";
    statements.push(`-- ${"-".repeat(74)}\n-- ${title}\n-- ${"-".repeat(74)}`, body.join(separator));
  };

  const entityTables = schema.tables.filter((t) => t.entity !== undefined);
  const systemTables = schema.tables.filter((t) => t.entity === undefined);
  section("Entity tables", entityTables.map(createTable));
  section("System tables", systemTables.map(createTable));

  const indexes: string[] = [];
  for (const table of schema.tables) {
    for (const index of table.indexes) {
      let where = "";
      if (index.where !== undefined) {
        const sql = predicate(index.where, "Index", index.name, table);
        if (sql === undefined) continue;
        where = ` WHERE ${sql}`;
      }
      indexes.push(
        `CREATE ${index.unique ? "UNIQUE " : ""}INDEX ${quote(index.name)} ON ${quote(table.name)} (${quoteAll(index.columns)})${where};`,
      );
    }
  }
  section("Indexes", indexes);

  section(
    "Full-text search",
    schema.tables.flatMap((table) => table.fullText.filter((ft) => ft.columns.length > 0).flatMap((ft) => dialect.fullText(table, ft))),
  );

  section(
    "References that are cleared",
    schema.tables.flatMap((table) => table.foreignKeys.flatMap((fk) => clearing(table, fk))),
  );

  section(
    "Guards",
    schema.tables.filter((t) => t.appendOnly === true).flatMap((t) => dialect.appendOnlyGuard(t)),
  );

  const preamble = header.map(comment).join("\n");
  return { sql: `${preamble}${preamble ? "\n\n" : ""}${statements.join("\n\n")}\n`, diagnostics };
}
