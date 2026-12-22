import type { Expr } from "../../core/expr.ts";
import type { LocalizedText } from "../../core/locale.ts";
import type { FieldMap, SemanticTone } from "../../core/types.ts";

/**
 * Domain logic, state machines, effect pipelines, and typed custom hooks.
 *
 * Production apps need two things:
 * 1. Rich declarative building blocks (state machines, validation rules,
 *    transactional mutations, events, jobs, notifications) that compile cleanly
 *    to any backend language.
 * 2. Explicit, strongly-typed escape hatches (`customHook`) for the ~5–10% of
 *    bespoke domain algorithms (e.g., tax calculations, PDF rendering, payment
 *    provider SDKs) so generated code delegates cleanly to handwritten modules.
 */

// ---------------------------------------------------------------------------
// State Machines (Workflows)
// ---------------------------------------------------------------------------

export interface StateDef<TState extends string = string> {
  readonly name: TState;
  readonly label: LocalizedText;
  readonly description?: LocalizedText;
  readonly tone?: SemanticTone;
  readonly terminal?: boolean;
  /** Fields that become read-only while the entity is in this state. */
  readonly lockFields?: readonly string[];
  /** When true, the entire record cannot be edited via generic update in this state. */
  readonly readOnlyRecord?: boolean;
}

export interface TransitionDef<TState extends string = string> {
  readonly action: string;
  readonly label: LocalizedText;
  readonly from: TState | readonly TState[];
  readonly to: TState;
  readonly permission?: string;
  /** Declarative guard evaluated inside the transaction before applying the transition. */
  readonly guard?: Expr<boolean>;
  readonly guardMessage?: LocalizedText;
  /** Optional input DTO or inline fields collected when triggering this transition. */
  readonly inputDto?: string;
  readonly requireReason?: boolean;
  readonly confirm?: LocalizedText;
  readonly tone?: SemanticTone;
  /** Transactional side effects executed atomically with the state change. */
  readonly effects?: readonly EffectStep[];
}

export interface StateMachineDef<TState extends string = string> {
  readonly kind: "stateMachine";
  readonly entity: string;
  readonly initial: TState;
  readonly states: readonly StateDef<TState>[];
  readonly transitions: readonly TransitionDef<TState>[];
}

// ---------------------------------------------------------------------------
// Declarative Transactional Effect Pipeline (Action IR)
// ---------------------------------------------------------------------------

export type EffectStep =
  | {
      readonly kind: "assert";
      readonly condition: Expr<boolean>;
      readonly errorCode: string;
      readonly message: LocalizedText;
      readonly httpCategory?: "validation" | "conflict" | "forbidden" | "domainRule";
    }
  | {
      readonly kind: "load";
      readonly as: string;
      readonly entity: string;
      readonly by: Readonly<Record<string, Expr<unknown>>>;
      readonly required?: boolean;
    }
  | {
      readonly kind: "setFields";
      readonly target: "self" | string;
      readonly values: Readonly<Record<string, Expr<unknown>>>;
    }
  | {
      readonly kind: "createEntity";
      readonly as?: string;
      readonly entity: string;
      readonly values: Readonly<Record<string, Expr<unknown>>>;
    }
  | {
      readonly kind: "updateEntity";
      readonly entity: string;
      readonly id: Expr<unknown>;
      readonly values: Readonly<Record<string, Expr<unknown>>>;
    }
  | {
      readonly kind: "deleteEntity";
      readonly entity: string;
      readonly id: Expr<unknown>;
    }
  | {
      readonly kind: "emitEvent";
      readonly event: string;
      readonly payload: Readonly<Record<string, Expr<unknown>>>;
    }
  | {
      readonly kind: "enqueueJob";
      readonly job: string;
      readonly payload: Readonly<Record<string, Expr<unknown>>>;
      readonly dedupKey?: Expr<string>;
      readonly delaySeconds?: number;
    }
  | {
      readonly kind: "notify";
      readonly recipient: Expr<unknown>;
      readonly tone: SemanticTone;
      readonly title: LocalizedText;
      readonly body?: Expr<string>;
      readonly entityRef?: { readonly entity: string; readonly id: Expr<unknown> };
    }
  | {
      readonly kind: "queueEmail";
      readonly to: Expr<string>;
      readonly template: string;
      readonly variables: Readonly<Record<string, Expr<unknown>>>;
    }
  | {
      readonly kind: "queueWebhook";
      readonly event: string;
      readonly payload: Readonly<Record<string, Expr<unknown>>>;
    }
  | {
      readonly kind: "audit";
      readonly action: string;
      readonly summary: Expr<string>;
    }
  | {
      readonly kind: "callHook";
      /** References a declared `CustomHookDef` implemented at the application boundary. */
      readonly hook: string;
      readonly input: Readonly<Record<string, Expr<unknown>>>;
      readonly outputAs?: string;
    }
  | {
      readonly kind: "branch";
      readonly condition: Expr<boolean>;
      readonly then: readonly EffectStep[];
      readonly else?: readonly EffectStep[];
    };

// ---------------------------------------------------------------------------
// Typed Escape Hatches (Custom Domain Hooks & Pure Functions)
// ---------------------------------------------------------------------------

export interface CustomHookDef {
  readonly kind: "customHook";
  readonly description: LocalizedText;
  /** Whether the hook may perform database reads/writes inside the active transaction. */
  readonly mode: "pure" | "transactional" | "externalIo";
  readonly input: FieldMap;
  readonly output: FieldMap;
  /** Hint for target generators (e.g. interface/port module name). */
  readonly portName?: string;
}

export function defineStateMachine<const TState extends string, const TAction extends string>(
  spec: Omit<StateMachineDef<TState>, "kind" | "transitions"> & { readonly transitions: readonly (Omit<TransitionDef<TState>, "action"> & { readonly action: TAction })[] },
): StateMachineDef<TState> & { readonly transitions: readonly { readonly action: TAction }[] } {
  return { kind: "stateMachine", ...spec };
}

export function defineHook(spec: Omit<CustomHookDef, "kind">): CustomHookDef {
  return { kind: "customHook", ...spec };
}
