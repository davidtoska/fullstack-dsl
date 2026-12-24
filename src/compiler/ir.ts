import type { Diagnostic } from "../core/diagnostics.ts";
import type { AppSpec } from "../dsl/level-1-spec/app.ts";
import type { ResolvedModel } from "./resolve.ts";

export interface AppIR {
  /**
   * Version of the IR document layout.
   * - 0.1.0: normalized `spec` only.
   * - 0.2.0: adds `resolved` (trait fields, DTO wire shapes, expanded actions, effective access rules).
   * - 0.3.0: `resolved` adds `order` and the policy behind each row rule; `contentHash` covers `resolved` too.
   */
  readonly irVersion: "0.3.0";
  /**
   * SHA-256 of the canonical `spec` and `resolved`. `resolved` is part of it
   * because it holds what the sorted `spec` does not: the order fields were
   * written in, which is the order of the columns. Equal hashes give equal output.
   */
  readonly contentHash: string;
  /** Implications of the spec spelled out once, so every generator agrees on them. */
  readonly resolved: ResolvedModel;
  readonly spec: {
    readonly dslVersion: "0.1.0";
    readonly app: AppSpec["app"];
    readonly i18n: AppSpec["i18n"];
    readonly enums: NonNullable<AppSpec["enums"]>;
    readonly structs: NonNullable<AppSpec["structs"]>;
    readonly entities: AppSpec["entities"];
    readonly dtos: AppSpec["dtos"];
    readonly stateMachines: NonNullable<AppSpec["stateMachines"]>;
    readonly hooks: NonNullable<AppSpec["hooks"]>;
    readonly errors: NonNullable<AppSpec["errors"]>;
    readonly operations: AppSpec["operations"];
    readonly security: AppSpec["security"];
    readonly async: {
      readonly events: NonNullable<NonNullable<AppSpec["async"]>["events"]>;
      readonly jobs: NonNullable<NonNullable<AppSpec["async"]>["jobs"]>;
      readonly schedules: NonNullable<NonNullable<AppSpec["async"]>["schedules"]>;
      readonly emailTemplates: NonNullable<NonNullable<AppSpec["async"]>["emailTemplates"]>;
      readonly externalPorts: NonNullable<NonNullable<AppSpec["async"]>["externalPorts"]>;
    };
    readonly ui: AppSpec["ui"];
  };
}

export type CompileResult =
  | { readonly ok: true; readonly ir: AppIR; readonly warnings: readonly Diagnostic[] }
  | { readonly ok: false; readonly diagnostics: readonly Diagnostic[] };

export type ParseIRResult = { readonly ok: true; readonly ir: AppIR } | { readonly ok: false; readonly diagnostics: readonly Diagnostic[] };
