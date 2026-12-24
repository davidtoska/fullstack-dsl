import { posix } from "node:path";
import { error, type Diagnostic } from "../core/diagnostics.ts";
import { IR_VERSION, irVersionError, type AppIR } from "./ir.ts";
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
  /** Id of the generator it comes from. Filled in by `runGenerators`. */
  readonly target?: string;
}

/** Two paths with the same key are the same file on at least one common file system. */
export const pathKey = (path: string): string => posix.normalize(path.replaceAll("\\", "/")).normalize("NFC").toLowerCase();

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

/**
 * Runs one or more target generators against a compiled `AppIR` and detects
 * accidental file path collisions between generators.
 */
export function runGenerators(ir: AppIR, generators: readonly GeneratorRun[]): GenerationBundle {
  return collect(ir.contentHash, [ir], generators, ({ generator, options }) => {
    const out = generator.generate(ir, options);
    return { files: out.files, diagnostics: relocateDiagnostics(out.diagnostics ?? [], ir) };
  });
}

/** The same for a system. Every file is written once, whatever the number of clients. */
export function runSystemGenerators(system: CompiledSystem, generators: readonly GeneratorRun[]): GenerationBundle {
  const irs = Object.values(system.clients).map((client) => client.ir);
  return collect(system.serverHash, irs, generators, ({ generator, options }) => {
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

function collect(contentHash: string, irs: readonly AppIR[], generators: readonly GeneratorRun[], run: (generator: GeneratorRun) => GeneratorOutput): GenerationBundle {
  const files: GeneratedFile[] = [];
  const diagnostics: Diagnostic[] = [];
  const reported = new Set<string>();
  const owners = new Map<string, { readonly id: string; readonly path: string }>();
  const targets = generators.map((g) => g.generator.id);

  // Two targets built on the same generator find the same things to say.
  const report = (diagnostic: Diagnostic): void => {
    const key = JSON.stringify([diagnostic.code, diagnostic.path, diagnostic.message]);
    if (reported.has(key)) return;
    reported.add(key);
    diagnostics.push(diagnostic);
  };

  // A document of another version may lack parts the generators read without asking.
  for (const ir of irs) {
    if (ir.irVersion !== IR_VERSION) report(irVersionError(ir.irVersion));
  }
  if (diagnostics.length > 0) return { contentHash, targets, files, diagnostics };

  for (const entry of generators) {
    const { id } = entry.generator;
    const out = run(entry);
    for (const diagnostic of out.diagnostics ?? []) report(diagnostic);
    for (const file of out.files) {
      const owner = owners.get(pathKey(file.path));
      if (owner !== undefined) {
        const what = owner.path === file.path ? `"${file.path}"` : `"${owner.path}" and "${file.path}", which are the same file on some file systems`;
        report(error("GENERATOR_PATH_COLLISION", file.path, owner.id === id ? `Generator "${id}" emitted ${what}, twice.` : `Generators "${owner.id}" and "${id}" both emitted ${what}.`));
        continue;
      }
      owners.set(pathKey(file.path), { id, path: file.path });
      files.push({ ...file, target: id });
    }
  }

  return { contentHash, targets, files, diagnostics };
}
