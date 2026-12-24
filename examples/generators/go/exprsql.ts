import type { AggregateExpr, Expr } from "../../toolkit/core/expr.ts";
import { comparedAs, divide, type FieldPlaces } from "../sql/decimals.ts";
import { withStoredMoments } from "../sql/schema.ts";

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
  /**
   * How a field holds a number, when it does: as one, or as text because it
   * has more digits than SQLite counts exactly. Text has to be converted
   * before it is compared, since SQLite puts "9" after "10".
   */
  readonly number?: (scope: "self" | "input", path: readonly string[]) => "number" | "text" | undefined;
  /** How many decimals a field has: 0 for whole numbers, nothing for floats and what is no number. */
  readonly places?: (scope: "self" | "input", path: readonly string[]) => number | undefined;
  /** The kind of type a field has. */
  readonly type?: (scope: "self" | "input", path: readonly string[]) => string | undefined;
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

const DECIMAL_LITERAL = /^-?\d+(\.\d+)?$/;
const ARITHMETIC = new Set(["add", "sub", "mul", "div", "mod"]);
const COMPARISONS = new Set(["eq", "neq", "lt", "lte", "gt", "gte"]);

const SELF_DELIMITED = new Set(["length", "lower", "upper", "trim", "abs", "moneyAmount", "moneyCurrency"]);

/** The decimals of a field an expression names, or measures over a relation. */
export const fieldPlaces = (env: ExprEnv): FieldPlaces => (x) => {
  if (x.kind === "aggregate") return x.field === undefined ? undefined : env.places?.("self", [x.relation, x.field]);
  return x.scope === "self" || x.scope === "input" ? env.places?.(x.scope, x.path) : undefined;
};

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

  const heldAs = (x: Expr<unknown>): "number" | "text" | undefined =>
    x.kind === "field" && (x.scope === "self" || x.scope === "input") ? env.number?.(x.scope, x.path) : undefined;

  const isNumber = (x: Expr<unknown>): boolean => {
    switch (x.kind) {
      case "literal":
        return typeof x.value === "number";
      case "field":
        return heldAs(x) !== undefined;
      case "unary":
        return x.op === "neg" || x.op === "abs" || x.op === "length" || x.op === "moneyAmount";
      case "binary":
        return ARITHMETIC.has(x.op);
      case "if":
        return isNumber(x.then) || isNumber(x.else);
      case "coalesce":
        return x.values.some(isNumber);
      case "aggregate":
        return x.op === "count" || x.op === "sum" || (x.field !== undefined && (env.number?.("self", [x.relation, x.field]) !== undefined));
      default:
        return false;
    }
  };

  /** An operand that is counted with: what is held or written as text becomes a number. */
  const numeric = (x: Expr<unknown>): string => {
    switch (x.kind) {
      case "literal":
        return typeof x.value === "string" && DECIMAL_LITERAL.test(x.value) ? String(Number(x.value)) : term(x);
      case "field":
        return heldAs(x) === "text" ? `CAST(${go(x)} AS REAL)` : term(x);
      case "if":
        return `CASE WHEN ${go(x.condition)} THEN ${numeric(x.then)} ELSE ${numeric(x.else)} END`;
      case "coalesce":
        return `COALESCE(${x.values.map(numeric).join(", ")})`;
      default:
        return term(x);
    }
  };

  const go = (given: Expr<unknown>): string => {
    const x = withStoredMoments(given, (field) => (field.scope === "self" || field.scope === "input" ? env.type?.(field.scope, field.path) : undefined));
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
            return `-${numeric(x.operand)}`;
          case "isNull":
            return `${term(x.operand)} IS NULL`;
          case "isNotNull":
            return `${term(x.operand)} IS NOT NULL`;
          case "length":
          case "lower":
          case "upper":
          case "trim":
            return `${x.op}(${go(x.operand)})`;
          case "abs":
            return `abs(${numeric(x.operand)})`;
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
          if (items.length === 0) return "0";
          const side = isNumber(x.left) ? numeric : term;
          const round = comparedAs([x.left, ...items.map((value) => ({ kind: "literal" as const, value }))], fieldPlaces(env));
          return `${round === undefined ? side(x.left) : round(x.left, side(x.left))} IN (${items.map((value) => side({ kind: "literal", value })).join(", ")})`;
        }
        const isNull = (side: Expr<unknown>): boolean => side.kind === "literal" && side.value === null;
        if ((x.op === "eq" || x.op === "neq") && (isNull(x.left) || isNull(x.right))) {
          return `${term(isNull(x.left) ? x.right : x.left)} IS ${x.op === "eq" ? "" : "NOT "}NULL`;
        }
        const counted = ARITHMETIC.has(x.op) || (COMPARISONS.has(x.op) && (isNumber(x.left) || isNumber(x.right)));
        const round = COMPARISONS.has(x.op) ? comparedAs([x.left, x.right], fieldPlaces(env)) : undefined;
        const operand = (side: Expr<unknown>): string => {
          const sql = counted ? numeric(side) : term(side);
          return round === undefined ? sql : round(side, sql);
        };
        const left = operand(x.left);
        const right = operand(x.right);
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
            return divide(x, fieldPlaces(env), operand);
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
