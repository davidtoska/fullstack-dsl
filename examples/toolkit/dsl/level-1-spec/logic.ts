import type { TransitionDef, StateMachineDef, CustomHookDef } from "../../../../src/dsl/level-1-spec/logic.ts";

export type { StateDef, TransitionDef, StateMachineDef, EffectStep, CustomHookDef } from "../../../../src/dsl/level-1-spec/logic.ts";

export function defineStateMachine<const TState extends string, const TAction extends string>(
  spec: Omit<StateMachineDef<TState>, "kind" | "transitions"> & { readonly transitions: readonly (Omit<TransitionDef<TState>, "action"> & { readonly action: TAction })[] },
): StateMachineDef<TState> & { readonly transitions: readonly { readonly action: TAction }[] } {
  return { kind: "stateMachine", ...spec };
}

export function defineHook(spec: Omit<CustomHookDef, "kind">): CustomHookDef {
  return { kind: "customHook", ...spec };
}
