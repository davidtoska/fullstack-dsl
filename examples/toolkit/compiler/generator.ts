import { posix } from "node:path";
import { error, type Diagnostic } from "../core/diagnostics.ts";
import { IR_VERSION, irVersionError, stableStringify, type AppIR } from "./ir.ts";
import type { CompiledSystem } from "./system.ts";
import { relocateDiagnostics } from "../core/origins.ts";
import type { GeneratedFile, GeneratorOutput, GenerationBundle, GeneratorRun, TargetGenerator } from "../../../src/compiler/generator.ts";

export type { GeneratorLayer, GeneratedFile, GeneratorOutput, TargetGenerator, GenerationBundle, GeneratorRun } from "../../../src/compiler/generator.ts";

/** Two paths with the same key are the same file on at least one common file system. */
export const pathKey = (path: string): string => posix.normalize(path.replaceAll("\\", "/")).normalize("NFC").toLowerCase();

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

/** Emits the canonical IR document that generators in any language consume. */
export const irGenerator: TargetGenerator = {
  id: "ir",
  layer: "contract",
  description: "Canonical, language-neutral IR document (app.ir.json).",
  generate(ir) {
    return { files: [{ path: "ir/app.ir.json", content: `${stableStringify(ir, 2)}\n`, mode: "overwrite" }] };
  },
  // The server is the same in every client's document.
  system: ({ clients }) => ({
    files: Object.entries(clients).map(([name, { ir }]) => ({ path: `ir/${name}.ir.json`, content: `${stableStringify(ir, 2)}\n`, mode: "overwrite" })),
  }),
};
