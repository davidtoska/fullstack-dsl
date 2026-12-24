import type { MoneyValue } from "./types.ts";
import type { LiteralExpr, FieldRefExpr, ParamExpr, ContextExpr, UnaryExpr, BinaryExpr, LogicalExpr, ConditionalExpr, CoalesceExpr, AggregateExpr, PermissionCheckExpr, RoleCheckExpr, CallExpr, Expr, Ordered, ContextKey, UnaryOp, BinaryOp, AggregateOp } from "../../../src/core/expr.ts";

export type { ContextKey, UnaryOp, BinaryOp, AggregateOp, LiteralExpr, FieldRefExpr, ParamExpr, ContextExpr, UnaryExpr, BinaryExpr, LogicalExpr, ConditionalExpr, CoalesceExpr, AggregateExpr, PermissionCheckExpr, RoleCheckExpr, CallExpr, Expr, Comparable } from "../../../src/core/expr.ts";

export const CONTEXT_KEYS = ["actor.id", "actor.tenantId", "actor.teamId", "actor.departmentId", "actor.isAuthenticated", "actor.isTenantAdmin", "now", "today", "locale"] as const satisfies readonly ContextKey[];

export const UNARY_OPS = [
  "not",
  "neg",
  "isNull",
  "isNotNull",
  "length",
  "lower",
  "upper",
  "trim",
  "abs",
  "moneyAmount",
  "moneyCurrency",
] as const satisfies readonly UnaryOp[];

export const BINARY_OPS = [
  "eq",
  "neq",
  "lt",
  "lte",
  "gt",
  "gte",
  "add",
  "sub",
  "mul",
  "div",
  "mod",
  "contains",
  "startsWith",
  "endsWith",
  "matches",
  "in",
] as const satisfies readonly BinaryOp[];

export const AGGREGATE_OPS = ["count", "sum", "min", "max", "exists", "all"] as const satisfies readonly AggregateOp[];

/**
 * Ergonomic typed Expression builders (`e.*`).
 */
export const e = {
  // Literals
  lit<const T extends string | number | boolean | null>(value: T): LiteralExpr<T> {
    return { kind: "literal", value };
  },
  money(amountMinor: number, currency: string): LiteralExpr<MoneyValue> {
    return { kind: "literal", value: { amountMinor, currency } };
  },
  list<const T>(values: readonly T[]): LiteralExpr<readonly T[]> {
    return { kind: "literal", value: values };
  },

  // References
  field<T = unknown>(...path: readonly [string, ...string[]]): FieldRefExpr<T> {
    return { kind: "field", scope: "self", path };
  },
  input<T = unknown>(...path: readonly [string, ...string[]]): FieldRefExpr<T> {
    return { kind: "field", scope: "input", path };
  },
  old<T = unknown>(...path: readonly [string, ...string[]]): FieldRefExpr<T> {
    return { kind: "field", scope: "old", path };
  },
  next<T = unknown>(...path: readonly [string, ...string[]]): FieldRefExpr<T> {
    return { kind: "field", scope: "new", path };
  },
  param<T = unknown>(name: string): ParamExpr<T> {
    return { kind: "param", name };
  },

  /**
   * Creates a field accessor statically checked against an inferred record shape.
   */
  scope<TShape extends Record<string, unknown>>(scope: "self" | "input" | "old" | "new" = "self") {
    return {
      get<K extends keyof TShape & string>(key: K): FieldRefExpr<TShape[K]> {
        return { kind: "field", scope, path: [key] };
      },
    };
  },

  // Execution context
  ctx: {
    actorId: { kind: "context", key: "actor.id" } as ContextExpr<string>,
    tenantId: { kind: "context", key: "actor.tenantId" } as ContextExpr<string>,
    teamId: { kind: "context", key: "actor.teamId" } as ContextExpr<string | null>,
    departmentId: { kind: "context", key: "actor.departmentId" } as ContextExpr<string | null>,
    isAuthenticated: { kind: "context", key: "actor.isAuthenticated" } as ContextExpr<boolean>,
    isTenantAdmin: { kind: "context", key: "actor.isTenantAdmin" } as ContextExpr<boolean>,
    now: { kind: "context", key: "now" } as ContextExpr<string>,
    today: { kind: "context", key: "today" } as ContextExpr<string>,
    locale: { kind: "context", key: "locale" } as ContextExpr<string>,
  },

  // Security predicates
  hasPermission(permission: string): PermissionCheckExpr {
    return { kind: "hasPermission", permission };
  },
  hasRole(role: string): RoleCheckExpr {
    return { kind: "hasRole", role };
  },

  // Comparisons
  eq<T>(left: Expr<T>, right: Expr<T>): BinaryExpr<boolean> {
    return { kind: "binary", op: "eq", left, right };
  },
  neq<T>(left: Expr<T>, right: Expr<T>): BinaryExpr<boolean> {
    return { kind: "binary", op: "neq", left, right };
  },
  lt(left: Ordered, right: Ordered): BinaryExpr<boolean> {
    return { kind: "binary", op: "lt", left, right };
  },
  lte(left: Ordered, right: Ordered): BinaryExpr<boolean> {
    return { kind: "binary", op: "lte", left, right };
  },
  gt(left: Ordered, right: Ordered): BinaryExpr<boolean> {
    return { kind: "binary", op: "gt", left, right };
  },
  gte(left: Ordered, right: Ordered): BinaryExpr<boolean> {
    return { kind: "binary", op: "gte", left, right };
  },
  inList<T>(item: Expr<T>, items: Expr<readonly T[]>): BinaryExpr<boolean> {
    return { kind: "binary", op: "in", left: item, right: items };
  },

  // String operations
  contains(haystack: Expr<string>, needle: Expr<string>): BinaryExpr<boolean> {
    return { kind: "binary", op: "contains", left: haystack, right: needle };
  },
  startsWith(value: Expr<string>, prefix: Expr<string>): BinaryExpr<boolean> {
    return { kind: "binary", op: "startsWith", left: value, right: prefix };
  },
  endsWith(value: Expr<string>, suffix: Expr<string>): BinaryExpr<boolean> {
    return { kind: "binary", op: "endsWith", left: value, right: suffix };
  },
  matches(value: Expr<string>, regex: string): BinaryExpr<boolean> {
    return { kind: "binary", op: "matches", left: value, right: { kind: "literal", value: regex } };
  },
  length(value: Expr<string | readonly unknown[]>): UnaryExpr<number> {
    return { kind: "unary", op: "length", operand: value };
  },
  lower(value: Expr<string>): UnaryExpr<string> {
    return { kind: "unary", op: "lower", operand: value };
  },
  upper(value: Expr<string>): UnaryExpr<string> {
    return { kind: "unary", op: "upper", operand: value };
  },
  trim(value: Expr<string>): UnaryExpr<string> {
    return { kind: "unary", op: "trim", operand: value };
  },

  // Nullability
  isNull(value: Expr<unknown>): UnaryExpr<boolean> {
    return { kind: "unary", op: "isNull", operand: value };
  },
  isNotNull(value: Expr<unknown>): UnaryExpr<boolean> {
    return { kind: "unary", op: "isNotNull", operand: value };
  },
  coalesce<T>(...values: readonly [Expr<T | null | undefined>, ...Expr<T>[]]): CoalesceExpr<T> {
    return { kind: "coalesce", values };
  },

  // Boolean logic
  and(...operands: readonly Expr<boolean>[]): LogicalExpr {
    return { kind: "logical", op: "and", operands };
  },
  or(...operands: readonly Expr<boolean>[]): LogicalExpr {
    return { kind: "logical", op: "or", operands };
  },
  not(operand: Expr<boolean>): UnaryExpr<boolean> {
    return { kind: "unary", op: "not", operand };
  },
  ifElse<T>(condition: Expr<boolean>, thenBranch: Expr<T>, elseBranch: Expr<T>): ConditionalExpr<T> {
    return { kind: "if", condition, then: thenBranch, else: elseBranch };
  },

  // Arithmetic & Money
  add(left: Expr<number>, right: Expr<number>): BinaryExpr<number> {
    return { kind: "binary", op: "add", left, right };
  },
  sub(left: Expr<number>, right: Expr<number>): BinaryExpr<number> {
    return { kind: "binary", op: "sub", left, right };
  },
  mul(left: Expr<number>, right: Expr<number>): BinaryExpr<number> {
    return { kind: "binary", op: "mul", left, right };
  },
  div(left: Expr<number>, right: Expr<number>): BinaryExpr<number> {
    return { kind: "binary", op: "div", left, right };
  },
  abs(value: Expr<number>): UnaryExpr<number> {
    return { kind: "unary", op: "abs", operand: value };
  },
  moneyAmount(value: Expr<MoneyValue>): UnaryExpr<number> {
    return { kind: "unary", op: "moneyAmount", operand: value };
  },
  moneyCurrency(value: Expr<MoneyValue>): UnaryExpr<string> {
    return { kind: "unary", op: "moneyCurrency", operand: value };
  },

  // Relation aggregations
  count(relation: string, where?: Expr<boolean>): AggregateExpr<number> {
    return { kind: "aggregate", op: "count", relation, ...(where !== undefined ? { where } : {}) };
  },
  sum(relation: string, field: string, where?: Expr<boolean>): AggregateExpr<number> {
    return { kind: "aggregate", op: "sum", relation, field, ...(where !== undefined ? { where } : {}) };
  },
  exists(relation: string, where?: Expr<boolean>): AggregateExpr<boolean> {
    return { kind: "aggregate", op: "exists", relation, ...(where !== undefined ? { where } : {}) };
  },

  // Pure domain function call (resolved by target runtime or declared pure functions)
  call<T = unknown>(fn: string, ...args: readonly Expr<unknown>[]): CallExpr<T> {
    return { kind: "call", fn, args };
  },
} as const;
