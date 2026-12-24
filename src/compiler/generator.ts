import type { Diagnostic } from "../core/diagnostics.ts";
import type { AppIR } from "./ir.ts";
import type { CompiledSystem } from "./system.ts";

/**
 * Target-agnostic Code Generator contract.
 *
 * A target generator translates a validated `AppIR` into a virtual list of
 * generated files (SQL migrations, Go/Rust/Node backend, Elm/React/SwiftUI
 * client, OpenAPI specs, contract tests, etc.).
 *
 * Generators stay strictly outside the DSL core so specifications never depend
 * on any target language or framework.
 */

export type GeneratorLayer = "database" | "backend" | "frontend" | "contract" | "docs" | "fullstack";

export interface GeneratedFile {
  /** Relative output path using forward slashes (e.g., `backend/models/invoice.go`). */
  readonly path: string;
  readonly content: string;
  /**
   * - `overwrite`: fully owned by the generator; regenerated on every build.
   * - `scaffoldOnce`: written only if missing (for custom hook implementations / escape hatches).
   */
  readonly mode: "overwrite" | "scaffoldOnce";
  /** Id of the generator it comes from. Filled in by `runGenerators`. */
  readonly target?: string;
}

export interface GeneratorOutput {
  readonly files: readonly GeneratedFile[];
  readonly diagnostics?: readonly Diagnostic[];
}

export interface TargetGenerator<TOptions extends Record<string, unknown> = Record<string, unknown>> {
  readonly id: string;
  readonly layer: GeneratorLayer;
  readonly description: string;
  generate(ir: AppIR, options?: TOptions): GeneratorOutput;
  /**
   * One server with several clients. `"server"` says the output follows from
   * the server alone, so any client's IR gives it. Without it, the generator
   * takes single applications only.
   */
  readonly system?: "server" | ((system: CompiledSystem, options?: TOptions) => GeneratorOutput);
}

export interface GenerationBundle {
  readonly contentHash: string;
  /** Ids of the generators that ran, also those that wrote no files. */
  readonly targets: readonly string[];
  readonly files: readonly GeneratedFile[];
  readonly diagnostics: readonly Diagnostic[];
}

export interface GeneratorRun {
  readonly generator: TargetGenerator;
  readonly options?: Record<string, unknown>;
}
