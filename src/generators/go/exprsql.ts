import type { AggregateExpr, Expr } from "../../core/expr.ts";

/**
 * Compiles specification expressions to SQLite expressions.
 *
 * The generated application evaluates every rule in the database: row
 * policies as part of the `WHERE` clause, guards and visibility conditions as
 * extra columns of the row they are about. One evaluator, next to the data,
 * instead of a second implementation of the expression language in Go.
 *
 * What an expression can see is named by the environment: columns of the
 * record (alias `t`), values of records it points at and counts over records
 * that point at it (subqueries), values submitted with the request
 * (`:in_<name>`), and the request context (`:ctx_*`, `:role_*`, `:perm_*`).
 */

/** Raised when an expression uses something this target cannot evaluate. */
export class NotCompilable extends Error {}

export interface ExprEnv {
  /** SQL for a field of the record; `accessor` selects one half of a money value. */
  readonly self?: (path: readonly string[], accessor?: "moneyAmount" | "moneyCurrency") => string;
  /** SQL for a value submitted with the request. */
  readonly input?: (path: readonly string[]) => string;
  /**
   * SQL for an aggregate over a one-to-many relation of the record. The filter
   * is about each related record, so it is compiled by `compile` in an
   * environment of the implementer's making.
   */
  readonly aggregate?: (expr: AggregateExpr, compile: (inner: Expr<unknown>, env: ExprEnv) => string) => string;
  /** Registers a request-context value and returns its placeholder. */
  readonly param: (kind: "context" | "role" | "permission", name: string) => string;
}

export const SQL_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

const stringLiteral = (value: string): string => `'${value.replace(/'/g, "''")}'`;

function literal(value: unknown): string {
  if (value === null) return "NULL";
  switch (typeof value) {
    case "string":
      return stringLiteral(value);
    case "boolean":
      return value ? "1" : "0";
    case "number":
      if (!Number.isFinite(value)) throw new NotCompilable("it uses a non-finite number");
      return String(value);
    default:
      throw new NotCompilable("it compares against a structured value");
  }
}

const SELF_DELIMITED = new Set(["length", "lower", "upper", "trim", "abs", "moneyAmount", "moneyCurrency"]);

export function compileExpr(expr: Expr<unknown>, env: ExprEnv): string {
  const term = (x: Expr<unknown>): string => {
    const sql = go(x);
    const atomic =
      x.kind === "literal" ||
      x.kind === "field" ||
      x.kind === "context" ||
      x.kind === "hasRole" ||
      x.kind === "hasPermission" ||
      x.kind === "coalesce" ||
      x.kind === "if" ||
      x.kind === "aggregate" ||
      (x.kind === "unary" && SELF_DELIMITED.has(x.op));
    return atomic ? sql : `(${sql})`;
  };

  const go = (x: Expr<unknown>): string => {
    switch (x.kind) {
      case "literal":
        return literal(x.value);
      case "field":
        if (x.scope === "self") {
          if (!env.self) throw new NotCompilable("there is no record whose fields it could read");
          return env.self(x.path);
        }
        if (x.scope === "input") {
          if (!env.input) throw new NotCompilable("there is no submitted input it could read");
          return env.input(x.path);
        }
        throw new NotCompilable(`it reads "${x.scope}" values, which this target does not track`);
      case "context":
        if (x.key === "now") return SQL_NOW;
        if (x.key === "today") return "date('now')";
        return env.param("context", x.key);
      case "hasRole":
        return env.param("role", x.role);
      case "hasPermission":
        return env.param("permission", x.permission);
      case "unary":
        switch (x.op) {
          case "not":
            return `NOT ${term(x.operand)}`;
          case "neg":
            return `-${term(x.operand)}`;
          case "isNull":
            return `${term(x.operand)} IS NULL`;
          case "isNotNull":
            return `${term(x.operand)} IS NOT NULL`;
          case "length":
          case "lower":
          case "upper":
          case "trim":
          case "abs":
            return `${x.op}(${go(x.operand)})`;
          case "moneyAmount":
          case "moneyCurrency":
            if (x.operand.kind !== "field" || x.operand.scope !== "self" || !env.self) {
              throw new NotCompilable(`${x.op} must be applied directly to a stored money field`);
            }
            return env.self(x.operand.path, x.op);
        }
        break;
      case "binary": {
        if (x.op === "in") {
          if (x.right.kind !== "literal" || !Array.isArray(x.right.value)) {
            throw new NotCompilable("it tests membership in a list that is not a literal");
          }
          const items = x.right.value as readonly unknown[];
          return items.length === 0 ? "0" : `${term(x.left)} IN (${items.map(literal).join(", ")})`;
        }
        const isNull = (side: Expr<unknown>): boolean => side.kind === "literal" && side.value === null;
        if ((x.op === "eq" || x.op === "neq") && (isNull(x.left) || isNull(x.right))) {
          return `${term(isNull(x.left) ? x.right : x.left)} IS ${x.op === "eq" ? "" : "NOT "}NULL`;
        }
        const left = term(x.left);
        const right = term(x.right);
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
            return `${left} / ${right}`;
          case "mod":
            return `${left} % ${right}`;
          case "contains":
            return `instr(${left}, ${right}) > 0`;
          case "startsWith":
            return `substr(${left}, 1, length(${right})) = ${right}`;
          case "endsWith":
            return `substr(${left}, -length(${right})) = ${right}`;
          case "matches":
            throw new NotCompilable("it matches a regular expression, which SQLite cannot evaluate");
        }
        break;
      }
      case "logical":
        if (x.operands.length === 0) return x.op === "and" ? "1" : "0";
        return x.operands.map(term).join(x.op === "and" ? " AND " : " OR ");
      case "if":
        return `CASE WHEN ${go(x.condition)} THEN ${go(x.then)} ELSE ${go(x.else)} END`;
      case "coalesce":
        return `COALESCE(${x.values.map(go).join(", ")})`;
      case "param":
        throw new NotCompilable(`it reads the parameter "${x.name}"`);
      case "aggregate":
        if (!env.aggregate) throw new NotCompilable(`it aggregates over the relation "${x.relation}"`);
        return env.aggregate(x, compileExpr);
      case "call":
        throw new NotCompilable(`it calls the function "${x.fn}"`);
    }
    throw new NotCompilable("it uses an unknown kind of expression");
  };

  return go(expr);
}
