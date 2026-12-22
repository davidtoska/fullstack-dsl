import type { Diagnostic } from "../core/diagnostics.ts";
import type { AppIR } from "./ir.ts";
import type { CompiledSystem } from "./system.ts";
import { relocateDiagnostics } from "../core/origins.ts";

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
  /**
   * One server with several clients. `"server"` says the output follows from
   * the server alone, so any client's IR gives it. Without it, the generator
   * takes single applications only.
   */
  readonly system?: "server" | ((system: CompiledSystem, options?: TOptions) => GeneratorOutput);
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
export function runGenerators(ir: AppIR, generators: readonly GeneratorRun[]): GenerationBundle {
  return collect(ir.contentHash, generators, ({ generator, options }) => {
    const out = generator.generate(ir, options);
    return { files: out.files, diagnostics: relocateDiagnostics(out.diagnostics ?? [], ir) };
  });
}

/** The same for a system. Every file is written once, whatever the number of clients. */
export function runSystemGenerators(system: CompiledSystem, generators: readonly GeneratorRun[]): GenerationBundle {
  return collect(system.serverHash, generators, ({ generator, options }) => {
    if (typeof generator.system === "function") return generator.system(system, options);
    const [any] = Object.values(system.clients);
    if (generator.system === "server" && any !== undefined) {
      const out = generator.generate(any.ir, options);
      return { files: out.files, diagnostics: relocateDiagnostics(out.diagnostics ?? [], any.ir) };
    }
    return {
      files: [],
      diagnostics: [{ severity: "error", code: "GENERATOR_WITHOUT_SYSTEMS", path: "clients", message: `Generator "${generator.id}" takes a single application, not one server with several clients.` }],
    };
  });
}

export interface GeneratorRun {
  readonly generator: TargetGenerator;
  readonly options?: Record<string, unknown>;
}

function collect(contentHash: string, generators: readonly GeneratorRun[], run: (generator: GeneratorRun) => GeneratorOutput): GenerationBundle {
  const files: GeneratedFile[] = [];
  const diagnostics: Diagnostic[] = [];
  const owners = new Map<string, string>();

  for (const entry of generators) {
    const { generator } = entry;
    const out = run(entry);
    diagnostics.push(...(out.diagnostics ?? []));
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
    contentHash,
    files,
    diagnostics,
  };
}
