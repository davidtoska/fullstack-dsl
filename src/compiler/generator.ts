import type { Diagnostic } from "../core/diagnostics.ts";
import type { AppIR } from "./ir.ts";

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
}

export interface GenerationBundle {
  readonly contentHash: string;
  readonly files: readonly GeneratedFile[];
  readonly diagnostics: readonly Diagnostic[];
}

/**
 * Runs one or more target generators against a compiled `AppIR` and detects
 * accidental file path collisions between generators.
 */
export function runGenerators(
  ir: AppIR,
  generators: readonly { readonly generator: TargetGenerator; readonly options?: Record<string, unknown> }[],
): GenerationBundle {
  const files: GeneratedFile[] = [];
  const diagnostics: Diagnostic[] = [];
  const owners = new Map<string, string>();

  for (const { generator, options } of generators) {
    const out = generator.generate(ir, options);
    if (out.diagnostics) {
      diagnostics.push(...out.diagnostics);
    }
    for (const file of out.files) {
      const prevOwner = owners.get(file.path);
      if (prevOwner !== undefined) {
        diagnostics.push({
          severity: "error",
          code: "GENERATOR_PATH_COLLISION",
          path: file.path,
          message: `Generators "${prevOwner}" and "${generator.id}" both emitted "${file.path}".`,
        });
        continue;
      }
      owners.set(file.path, generator.id);
      files.push(file);
    }
  }

  return {
    contentHash: ir.contentHash,
    files,
    diagnostics,
  };
}
