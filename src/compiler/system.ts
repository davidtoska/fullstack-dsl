import type { LocalizedText } from "../core/locale.ts";
import type { Diagnostic } from "../core/diagnostics.ts";
import type { ClientSpec } from "../dsl/level-1-spec/client.ts";
import type { AppIR } from "./ir.ts";

/**
 * Compiles one server with several clients.
 *
 * Each client is compiled together with the server as an `AppSpec` of its own,
 * so validation and generators work as they do for a single application. The
 * server is the same in every one of them; `serverHash` says which.
 */

export interface CompiledClient {
  readonly label: LocalizedText;
  readonly description?: LocalizedText;
  readonly platform: ClientSpec["platform"];
  readonly roles: ClientSpec["roles"];
  readonly ir: AppIR;
}

export interface CompiledSystem {
  readonly serverHash: string;
  /** In the order written; there is at least one. */
  readonly clients: Readonly<Record<string, CompiledClient>>;
}

export type SystemCompileResult =
  | (CompiledSystem & { readonly ok: true; readonly warnings: readonly Diagnostic[] })
  | { readonly ok: false; readonly diagnostics: readonly Diagnostic[] };

export interface FieldUse {
  readonly at: string;
  readonly operation: string;
  readonly field: string;
  readonly roles: readonly ("list" | "detail" | "create" | "update")[];
}
