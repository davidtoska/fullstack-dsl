import { error, type Diagnostic } from "../core/diagnostics.ts";
import type { ContextKey, Expr } from "../core/expr.ts";
import { closestMatch, own } from "../core/naming.ts";
import type { FieldMap, TypeDescriptor } from "../core/types.ts";
import type { AppSpec } from "../dsl/level-1-spec/app.ts";
import { findDtoField, findField, type ResolvedDto, type ResolvedEntity } from "./resolve.ts";
import { BOOL, NUMBER, TEXT, UNKNOWN, describeValue, enumMembership, fit, isJson, isOrdered, valueTypeOf, valueTypeOfLiteral, type Fit, type ValueType } from "./value-types.ts";

/**
 * Scope checking for the Expression AST.
 *
 * Expressions are plain data, so a misspelled `e.field("dueDat")` type-checks
 * in TypeScript and would otherwise surface only when a generated SQL CHECK or
 * client validator fails. This module resolves every reference an expression
 * makes against the shape it is evaluated in and reports dangling ones.
 */

/** What a reference root (`self`, `input`, a step binding) looks like. */
export type Shape =
  | { readonly kind: "entity"; readonly entity: string }
  | { readonly kind: "dto"; readonly dto: string }
  | { readonly kind: "fields"; readonly fields: FieldMap; readonly label: string }
  /** Shape is not statically known; references into it are not checked. */
  | { readonly kind: "opaque" };

export const OPAQUE: Shape = { kind: "opaque" };

export interface ExprScope {
  /** Record the expression is evaluated against (`e.field(...)`, `e.old(...)`, `e.next(...)`). */
  readonly self?: Shape;
  /** Operation input (`e.input(...)`). */
  readonly input?: Shape;
  /** Named values bound by earlier pipeline steps; addressed as the first segment of `e.field(...)`. */
  readonly bindings?: ReadonlyMap<string, Shape>;
  /** Declared parameters (`e.param(...)`); when absent, parameters are not checked. */
  readonly params?: FieldMap;
}

export interface ScopeContext {
  readonly spec: AppSpec;
  readonly entities: Readonly<Record<string, ResolvedEntity>>;
  readonly dtos: Readonly<Record<string, ResolvedDto>>;
  readonly report: (diagnostic: Diagnostic) => void;
  /** Collects every permission an expression checks, when the caller wants to know which are in use. */
  readonly usedPermissions?: Set<string>;
}

type Step =
  | { readonly kind: "value"; readonly type: TypeDescriptor }
  | { readonly kind: "shape"; readonly shape: Shape; readonly many: boolean }
  | { readonly kind: "missing"; readonly where: string; readonly candidates: readonly string[] }
  | { readonly kind: "opaque" };

export function describeShape(shape: Shape): string {
  switch (shape.kind) {
    case "entity":
      return `entity "${shape.entity}"`;
    case "dto":
      return `DTO "${shape.dto}"`;
    case "fields":
      return shape.label;
    case "opaque":
      return "value";
  }
}

/** Names addressable directly on a shape. */
export function shapeMembers(ctx: ScopeContext, shape: Shape): readonly string[] {
  switch (shape.kind) {
    case "entity":
      return [
        ...(ctx.entities[shape.entity]?.fields.map((f) => f.name) ?? []),
        ...Object.keys(ctx.spec.entities[shape.entity]?.relations ?? {}),
      ];
    case "dto":
      return ctx.dtos[shape.dto]?.fields.map((f) => f.name) ?? [];
    case "fields":
      return Object.keys(shape.fields);
    case "opaque":
      return [];
  }
}

function step(ctx: ScopeContext, shape: Shape, segment: string): Step {
  switch (shape.kind) {
    case "opaque":
      return { kind: "opaque" };
    case "entity": {
      const entity = ctx.entities[shape.entity];
      if (!entity) return { kind: "opaque" };
      const resolved = findField(entity, segment);
      if (resolved) return { kind: "value", type: resolved.def.type };
      const relation = own(ctx.spec.entities[shape.entity]?.relations, segment);
      if (relation) {
        return {
          kind: "shape",
          shape: { kind: "entity", entity: relation.target },
          many: relation.kind === "hasMany" || relation.kind === "manyToMany",
        };
      }
      break;
    }
    case "dto": {
      const dto = ctx.dtos[shape.dto];
      if (!dto) return { kind: "opaque" };
      const resolved = findDtoField(dto, segment);
      if (resolved?.include) {
        return { kind: "shape", shape: { kind: "dto", dto: resolved.include.dto }, many: resolved.include.many };
      }
      if (resolved?.def) return { kind: "value", type: resolved.def.type };
      break;
    }
    case "fields": {
      const def = own(shape.fields, segment);
      if (def) return { kind: "value", type: def.type };
      break;
    }
  }
  return { kind: "missing", where: describeShape(shape), candidates: shapeMembers(ctx, shape) };
}

export type PathResolution =
  | { readonly ok: true; readonly type?: TypeDescriptor; readonly shape?: Shape; readonly many?: boolean }
  | { readonly ok: false; readonly message: string; readonly hint?: string };

/** Resolves a dotted path against a shape, descending through relations, includes, and structs. */
export function resolvePath(ctx: ScopeContext, root: Shape, path: readonly string[]): PathResolution {
  let shape: Shape = root;
  let result: PathResolution = { ok: true, shape: root };
  for (const [index, segment] of path.entries()) {
    const next = step(ctx, shape, segment);
    const rest = path.length - index - 1;
    switch (next.kind) {
      case "opaque":
        return { ok: true };
      case "missing": {
        const suggestion = closestMatch(segment, next.candidates);
        return {
          ok: false,
          message: `"${segment}" does not exist on ${next.where}.`,
          ...(suggestion !== undefined
            ? { hint: `Did you mean "${suggestion}"?` }
            : segment.includes(".")
              ? { hint: `Each step is a name of its own: e.field(${segment.split(".").map((part) => `"${part}"`).join(", ")}).` }
              : {}),
        };
      }
      case "shape":
        if (next.many && rest > 0) {
          return {
            ok: false,
            message: `"${segment}" is a collection; "${path.slice(index + 1).join(".")}" cannot be read from it directly.`,
            hint: "Use an aggregate (e.count / e.sum / e.exists) over the relation instead.",
          };
        }
        shape = next.shape;
        result = { ok: true, shape: next.shape, many: next.many };
        break;
      case "value":
        if (rest === 0) return { ok: true, type: next.type };
        if (next.type.kind === "struct") {
          const struct = ctx.spec.structs?.[next.type.structName];
          if (!struct) return { ok: true };
          shape = { kind: "fields", fields: struct.fields, label: `struct "${next.type.structName}"` };
          break;
        }
        if (next.type.kind === "json" || next.type.kind === "map") {
          return { ok: true };
        }
        return {
          ok: false,
          message: `"${segment}" is a ${next.type.kind} value and has no member "${path[index + 1] ?? ""}".`,
        };
    }
  }
  return result;
}

/** What an expression is used for, when that says what it must evaluate to. */
export interface Expected {
  readonly type: ValueType;
  /** What the value is for, as the subject of a sentence: `The guard`, `"status" of entity "Booking"`. */
  readonly what: string;
}

const CONTEXT_TYPES: Readonly<Record<ContextKey, ValueType>> = {
  "actor.id": { kind: "id" },
  "actor.tenantId": { kind: "id" },
  "actor.teamId": { kind: "id" },
  "actor.departmentId": { kind: "id" },
  "actor.isAuthenticated": BOOL,
  "actor.isTenantAdmin": BOOL,
  now: { kind: "datetime" },
  today: { kind: "date" },
  locale: TEXT,
};

const OPERATION_NAMES: Readonly<Record<string, string>> = {
  not: "e.not",
  neg: "Negation",
  abs: "e.abs",
  length: "e.length",
  lower: "e.lower",
  upper: "e.upper",
  trim: "e.trim",
  moneyAmount: "e.moneyAmount",
  moneyCurrency: "e.moneyCurrency",
  add: "Addition",
  sub: "Subtraction",
  mul: "Multiplication",
  div: "Division",
  mod: "The remainder",
  contains: "e.contains",
  startsWith: "e.startsWith",
  endsWith: "e.endsWith",
  matches: "e.matches",
  and: "e.and",
  or: "e.or",
};

/**
 * Walks an expression, reports every reference that cannot be resolved in the
 * given scope and every part whose type does not fit the part it is held
 * against, and returns what the expression evaluates to.
 *
 * With `expected`, the result is held against what the expression is used for:
 * a guard is true or false, a value assigned to a field is of the field's type.
 */
export function checkExpr(ctx: ScopeContext, expr: Expr<unknown>, scope: ExprScope, path: string, expected?: Expected): ValueType {
  const actual = inferExpr(ctx, expr, scope, path);
  // A JSON field takes whatever it is given.
  if (expected && !isJson(expected.type)) {
    const result = fit(ctx, expected.type, actual);
    if (!result.ok) {
      ctx.report(
        result.problem
          ? error(result.problem.code, path, result.problem.message, result.problem.hint)
          : error("EXPR_TYPE_MISMATCH", path, `${expected.what} is ${describeValue(expected.type)}, but the expression gives ${describeValue(actual)}.`),
      );
    }
  }
  return actual;
}

function inferExpr(ctx: ScopeContext, expr: Expr<unknown>, scope: ExprScope, path: string): ValueType {
  const mismatch = (message: string, hint?: string): void => ctx.report(error("EXPR_TYPE_MISMATCH", path, message, hint));
  const reportFit = (result: Fit, fallback: string): ValueType => {
    if (result.ok) return result.type;
    ctx.report(result.problem ? error(result.problem.code, path, result.problem.message, result.problem.hint) : error("EXPR_TYPE_MISMATCH", path, fallback));
    return UNKNOWN;
  };
  /** The operand of an operation must be of the type the operation works on. */
  const need = (given: ValueType, wanted: ValueType, operation: string): void => {
    reportFit(fit(ctx, wanted, given), `${OPERATION_NAMES[operation] ?? operation} needs ${describeValue(wanted)}, but is given ${describeValue(given)}.`);
  };
  const compare = (left: ValueType, right: ValueType): ValueType =>
    reportFit(fit(ctx, left, right), `Cannot compare ${describeValue(left)} with ${describeValue(right)}.`);

  // A bare value where an expression belongs: `"open"` for `e.lit("open")`.
  if (expr === null || typeof expr !== "object" || typeof (expr as { kind?: unknown }).kind !== "string") {
    ctx.report(
      error(
        "EXPR_MALFORMED",
        path,
        `${JSON.stringify(expr) ?? String(expr)} stands where an expression belongs.`,
        "Wrap a plain value in e.lit(...).",
      ),
    );
    return UNKNOWN;
  }

  switch (expr.kind) {
    case "literal":
      return valueTypeOfLiteral(expr.value);
    case "context":
      return CONTEXT_TYPES[expr.key] ?? UNKNOWN;
    case "field": {
      const [head, ...rest] = expr.path;
      let root: Shape | undefined;
      let segments: readonly string[] = expr.path;
      if (expr.scope === "input") {
        root = scope.input;
      } else {
        const bound = expr.scope === "self" && head !== undefined ? scope.bindings?.get(head) : undefined;
        if (bound) {
          root = bound;
          segments = rest;
        } else {
          root = scope.self;
        }
      }
      if (!root) {
        ctx.report(
          error(
            "EXPR_SCOPE_UNAVAILABLE",
            path,
            expr.scope === "input"
              ? `Expression reads input "${expr.path.join(".")}" but this context has no input.`
              : `Expression reads "${expr.path.join(".")}" but this context has no current record.`,
          ),
        );
        return UNKNOWN;
      }
      const resolved = resolvePath(ctx, root, segments);
      if (!resolved.ok) {
        ctx.report(
          error("EXPR_UNKNOWN_REFERENCE", path, `Expression reference "${expr.path.join(".")}": ${resolved.message}`, resolved.hint),
        );
        return UNKNOWN;
      }
      return resolved.type ? valueTypeOf(ctx, resolved.type) : UNKNOWN;
    }
    case "param": {
      const declared = own(scope.params, expr.name);
      if (scope.params && !declared) {
        const suggestion = closestMatch(expr.name, Object.keys(scope.params));
        ctx.report(
          error(
            "EXPR_UNKNOWN_PARAM",
            path,
            `Expression reads undeclared parameter "${expr.name}".`,
            suggestion !== undefined ? `Did you mean "${suggestion}"?` : undefined,
          ),
        );
      }
      return declared ? valueTypeOf(ctx, declared.type) : UNKNOWN;
    }
    case "unary": {
      const operand = inferExpr(ctx, expr.operand, scope, path);
      switch (expr.op) {
        case "not":
          need(operand, BOOL, expr.op);
          return BOOL;
        case "neg":
        case "abs":
          need(operand, NUMBER, expr.op);
          return NUMBER;
        case "isNull":
        case "isNotNull":
          return BOOL;
        case "length":
          if (operand.kind !== "list") need(operand, TEXT, expr.op);
          return NUMBER;
        case "lower":
        case "upper":
        case "trim":
          need(operand, TEXT, expr.op);
          return TEXT;
        case "moneyAmount":
          need(operand, { kind: "money" }, expr.op);
          return NUMBER;
        case "moneyCurrency":
          need(operand, { kind: "money" }, expr.op);
          return TEXT;
      }
      return UNKNOWN;
    }
    case "binary": {
      const left = inferExpr(ctx, expr.left, scope, path);
      const right = inferExpr(ctx, expr.right, scope, path);
      switch (expr.op) {
        case "eq":
        case "neq":
          compare(left, right);
          return BOOL;
        case "lt":
        case "lte":
        case "gt":
        case "gte": {
          const both = compare(left, right);
          if (!isOrdered(both)) {
            mismatch(
              `${describeValue(both).replace(/^./, (first) => first.toUpperCase())} has no order to compare by.`,
              both.kind === "money" ? "Compare the amounts with e.moneyAmount(…)." : undefined,
            );
          }
          return BOOL;
        }
        case "add":
        case "sub":
        case "mul":
        case "div":
        case "mod":
          need(left, NUMBER, expr.op);
          need(right, NUMBER, expr.op);
          return NUMBER;
        case "contains":
          if (left.kind === "list") {
            reportFit(fit(ctx, left.item, right), `Cannot look for ${describeValue(right)} in ${describeValue(left)}.`);
            return BOOL;
          }
          need(left, TEXT, expr.op);
          need(right, TEXT, expr.op);
          return BOOL;
        case "startsWith":
        case "endsWith":
          need(left, TEXT, expr.op);
          need(right, TEXT, expr.op);
          return BOOL;
        case "matches": {
          need(left, TEXT, expr.op);
          const pattern = expr.right.kind === "literal" ? expr.right.value : undefined;
          if (typeof pattern === "string") {
            try {
              new RegExp(pattern);
            } catch (cause) {
              ctx.report(error("EXPR_INVALID_LITERAL", path, `${JSON.stringify(pattern)} is not a regular expression: ${(cause as Error).message}.`));
            }
          }
          return BOOL;
        }
        case "in": {
          if (right.kind === "unknown" || right.kind === "null") return BOOL;
          if (right.kind !== "list") {
            mismatch(`e.inList needs a list to look in, but is given ${describeValue(right)}.`);
            return BOOL;
          }
          if (left.kind === "text" && left.enumName !== undefined && right.literals) {
            // Each value written into the list must be one the enum has.
            reportFit(enumMembership(ctx, left.enumName, right.literals), "");
            return BOOL;
          }
          reportFit(fit(ctx, left, right.item), `Cannot look for ${describeValue(left)} in ${describeValue(right)}.`);
          return BOOL;
        }
      }
      return UNKNOWN;
    }
    case "logical":
      for (const operand of expr.operands) need(inferExpr(ctx, operand, scope, path), BOOL, expr.op);
      return BOOL;
    case "if": {
      need(inferExpr(ctx, expr.condition, scope, path), BOOL, "The condition of e.ifElse");
      const then = inferExpr(ctx, expr.then, scope, path);
      const otherwise = inferExpr(ctx, expr.else, scope, path);
      return reportFit(fit(ctx, then, otherwise), `The two outcomes of e.ifElse differ: ${describeValue(then)} and ${describeValue(otherwise)}.`);
    }
    case "coalesce": {
      let result: ValueType = UNKNOWN;
      for (const value of expr.values) {
        const next = inferExpr(ctx, value, scope, path);
        result = reportFit(fit(ctx, result, next), `The alternatives of e.coalesce differ: ${describeValue(result)} and ${describeValue(next)}.`);
      }
      return result;
    }
    case "call":
      for (const arg of expr.args) inferExpr(ctx, arg, scope, path);
      return UNKNOWN;
    case "hasPermission":
      ctx.usedPermissions?.add(expr.permission);
      if (expr.permission !== "*" && !ctx.spec.security.permissions[expr.permission]) {
        ctx.report(error("UNKNOWN_PERMISSION", path, `Expression checks unknown permission "${expr.permission}".`));
      }
      return BOOL;
    case "hasRole":
      if (!ctx.spec.security.roles[expr.role]) {
        ctx.report(error("UNKNOWN_ROLE", path, `Expression checks unknown role "${expr.role}".`));
      }
      return BOOL;
    case "aggregate": {
      const outcome = (measured: ValueType): ValueType => (expr.op === "count" ? NUMBER : expr.op === "exists" || expr.op === "all" ? BOOL : measured);
      const self = scope.self;
      if (!self || self.kind === "opaque") return outcome(UNKNOWN);
      const relation = resolvePath(ctx, self, [expr.relation]);
      if (!relation.ok) {
        ctx.report(error("EXPR_UNKNOWN_REFERENCE", path, `Aggregate over "${expr.relation}": ${relation.message}`, relation.hint));
        return outcome(UNKNOWN);
      }
      if (relation.many !== true || !relation.shape) {
        ctx.report(
          error(
            "EXPR_AGGREGATE_NOT_COLLECTION",
            path,
            `Aggregate "${expr.op}" needs a collection, but "${expr.relation}" on ${describeShape(self)} is not one.`,
          ),
        );
        return outcome(UNKNOWN);
      }
      let measured: ValueType = UNKNOWN;
      if (expr.field !== undefined) {
        const target = resolvePath(ctx, relation.shape, [expr.field]);
        if (!target.ok) {
          ctx.report(error("EXPR_UNKNOWN_REFERENCE", path, `Aggregate field "${expr.field}": ${target.message}`, target.hint));
        } else if (target.type) {
          measured = valueTypeOf(ctx, target.type);
          if (expr.op === "sum" && measured.kind !== "number" && measured.kind !== "money" && measured.kind !== "unknown") {
            mismatch(`e.sum adds numbers, but "${expr.field}" is ${describeValue(measured)}.`);
          }
          // A sum of money is the sum of its amounts.
          if (expr.op === "sum") measured = NUMBER;
        }
      }
      if (expr.where) {
        // The filter is evaluated against each related record.
        checkExpr(ctx, expr.where, { ...scope, self: relation.shape }, path, { type: BOOL, what: "The filter of an aggregate" });
      }
      return outcome(measured);
    }
  }
}
