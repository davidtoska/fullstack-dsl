/**
 * Typed, JSON-serializable Expression AST.
 *
 * Why an Expression AST instead of JavaScript functions?
 * JavaScript closures cannot be reliably compiled to SQL WHERE/CHECK clauses,
 * Go server guards, Elm client validators, Rust handlers, or OpenAPI schemas.
 *
 * Every expression built with `e.*` is:
 * 1. Statically type-checked by TypeScript (operands and return types match).
 * 2. 100% pure JSON data at runtime (inspectable, validatable, serializable).
 * 3. Portable across database, backend, and frontend target generators.
 */

export type ContextKey = (readonly ["actor.id", "actor.tenantId", "actor.teamId", "actor.departmentId", "actor.isAuthenticated", "actor.isTenantAdmin", "now", "today", "locale"])[number];

export type UnaryOp = (readonly [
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
])[number];

export type BinaryOp = (readonly [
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
])[number];

export type AggregateOp = (readonly ["count", "sum", "min", "max", "exists", "all"])[number];

export interface LiteralExpr<T = unknown> {
  readonly kind: "literal";
  readonly value: T;
  readonly __result?: T;
}

export interface FieldRefExpr<T = unknown> {
  readonly kind: "field";
  /** Root scope: current record ("self"), command input ("input"), previous value ("old"), or new value ("new"). */
  readonly scope: "self" | "input" | "old" | "new";
  readonly path: readonly string[];
  readonly __result?: T;
}

export interface ParamExpr<T = unknown> {
  readonly kind: "param";
  readonly name: string;
  readonly __result?: T;
}

export interface ContextExpr<T = unknown> {
  readonly kind: "context";
  readonly key: ContextKey;
  readonly __result?: T;
}

export interface UnaryExpr<T = unknown> {
  readonly kind: "unary";
  readonly op: UnaryOp;
  readonly operand: Expr<unknown>;
  readonly __result?: T;
}

export interface BinaryExpr<T = unknown> {
  readonly kind: "binary";
  readonly op: BinaryOp;
  readonly left: Expr<unknown>;
  readonly right: Expr<unknown>;
  readonly __result?: T;
}

export interface LogicalExpr {
  readonly kind: "logical";
  readonly op: "and" | "or";
  readonly operands: readonly Expr<boolean>[];
  readonly __result?: boolean;
}

export interface ConditionalExpr<T = unknown> {
  readonly kind: "if";
  readonly condition: Expr<boolean>;
  readonly then: Expr<T>;
  readonly else: Expr<T>;
  readonly __result?: T;
}

export interface CoalesceExpr<T = unknown> {
  readonly kind: "coalesce";
  readonly values: readonly Expr<unknown>[];
  readonly __result?: T;
}

export interface AggregateExpr<T = unknown> {
  readonly kind: "aggregate";
  readonly op: AggregateOp;
  readonly relation: string;
  readonly field?: string;
  readonly where?: Expr<boolean>;
  readonly __result?: T;
}

export interface PermissionCheckExpr {
  readonly kind: "hasPermission";
  readonly permission: string;
  readonly __result?: boolean;
}

export interface RoleCheckExpr {
  readonly kind: "hasRole";
  readonly role: string;
  readonly __result?: boolean;
}

export interface CallExpr<T = unknown> {
  readonly kind: "call";
  readonly fn: string;
  readonly args: readonly Expr<unknown>[];
  readonly __result?: T;
}

export type Expr<T = unknown> =
  | LiteralExpr<T>
  | FieldRefExpr<T>
  | ParamExpr<T>
  | ContextExpr<T>
  | UnaryExpr<T>
  | BinaryExpr<T>
  | LogicalExpr
  | ConditionalExpr<T>
  | CoalesceExpr<T>
  | AggregateExpr<T>
  | PermissionCheckExpr
  | RoleCheckExpr
  | CallExpr<T>;

export type Comparable = string | number;

/**
 * What can be put in order. A field reference does not know the type of its
 * field, so it is taken as it is; the validator, which does know, reports a
 * comparison that makes no sense.
 */
export type Ordered = Expr<Comparable> | FieldRefExpr<unknown>;
