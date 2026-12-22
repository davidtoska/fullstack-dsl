import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { writeGeneratedFiles } from "./compiler/emit.ts";
import { runGenerators, runSystemGenerators, type GenerationBundle, type GeneratorRun } from "./compiler/generator.ts";
import { compileToIR } from "./compiler/ir.ts";
import { compileSystem } from "./compiler/system.ts";
import { formatDiagnostics, type Diagnostic } from "./core/diagnostics.ts";
import { builtinGenerators, defaultTargets } from "./generators/index.ts";
import type { AppSpec } from "./dsl/level-1-spec/app.ts";
import type { SystemSpec } from "./dsl/level-1-spec/client.ts";

/**
 * Command-line compiler.
 *
 *   node src/cli.ts <spec.ts> [--out <dir>] [--targets ir,sqlite,openapi,go] [--export <name>] [--check]
 *
 * Loads a specification module (one application, or a system of one server and
 * several clients), validates it, and writes the output of the selected
 * generators below the output directory.
 */

const USAGE = `Usage: node src/cli.ts <spec-module> [options]

Options:
  --out <dir>        Output directory (default: generated)
  --targets <list>   Comma-separated generators (default: ${defaultTargets.join(",")})
                     Available: ${Object.keys(builtinGenerators).join(", ")}
  --export <name>    Named export holding the specification
                     (default: the default export, or the only exported spec)
  --check            Validate only; write nothing
  --help             Show this help`;

function isApp(value: unknown): value is AppSpec {
  return typeof value === "object" && value !== null && "dslVersion" in value && "entities" in value && "operations" in value && "ui" in value;
}

function isSystem(value: unknown): value is SystemSpec {
  return typeof value === "object" && value !== null && "clients" in value && "server" in value && typeof value.server === "object" && value.server !== null && "dslVersion" in value.server;
}

const isSpec = (value: unknown): value is AppSpec | SystemSpec => isApp(value) || isSystem(value);

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

async function loadSpec(modulePath: string, exportName: string | undefined): Promise<AppSpec | SystemSpec> {
  const loaded = (await import(pathToFileURL(resolve(modulePath)).href)) as Record<string, unknown>;
  if (exportName !== undefined) {
    const named = loaded[exportName];
    return isSpec(named) ? named : fail(`Export "${exportName}" of ${modulePath} is not an application specification.`);
  }
  if (isSpec(loaded["default"])) return loaded["default"];
  const specs = Object.entries(loaded).filter(([, value]) => isSpec(value));
  const [only] = specs;
  if (specs.length === 1 && only) return only[1] as AppSpec | SystemSpec;
  return fail(
    specs.length === 0
      ? `${modulePath} does not export an application specification (the result of defineApp or defineSystem, at any level).`
      : `${modulePath} exports several specifications (${specs.map(([name]) => name).join(", ")}); choose one with --export.`,
  );
}

interface Loaded {
  readonly title: string;
  readonly warnings: readonly Diagnostic[];
  readonly generate: (generators: readonly GeneratorRun[]) => GenerationBundle;
}

function reject(diagnostics: readonly Diagnostic[]): never {
  console.error(formatDiagnostics(diagnostics));
  return fail(`\n${diagnostics.filter((d) => d.severity === "error").length} error(s); nothing was generated.`);
}

function compile(spec: AppSpec | SystemSpec): Loaded {
  if (isSystem(spec)) {
    const system = compileSystem(spec);
    if (!system.ok) return reject(system.diagnostics);
    const names = Object.keys(system.clients);
    return {
      title: `"${spec.server.app.id}" (server ${system.serverHash.slice(0, 12)}, ${names.length} client(s): ${names.join(", ")})`,
      warnings: system.warnings,
      generate: (generators) => runSystemGenerators(system, generators),
    };
  }
  const compiled = compileToIR(spec);
  if (!compiled.ok) return reject(compiled.diagnostics);
  const { ir } = compiled;
  return { title: `"${ir.spec.app.id}" (IR ${ir.irVersion}, hash ${ir.contentHash.slice(0, 12)})`, warnings: compiled.warnings, generate: (generators) => runGenerators(ir, generators) };
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: "string", default: "generated" },
      targets: { type: "string" },
      export: { type: "string" },
      check: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  const [modulePath] = positionals;
  if (values.help || modulePath === undefined) {
    console.log(USAGE);
    process.exit(values.help ? 0 : 1);
  }

  const targetNames = values.targets?.split(",").map((s) => s.trim()).filter(Boolean) ?? [...defaultTargets];
  const generators = targetNames.map((name) => {
    const generator = builtinGenerators[name];
    return generator ? { generator } : fail(`Unknown target "${name}". Available: ${Object.keys(builtinGenerators).join(", ")}.`);
  });

  const compiled = compile(await loadSpec(modulePath, values.export));
  if (compiled.warnings.length > 0) {
    console.warn(formatDiagnostics(compiled.warnings));
  }
  console.log(`Compiled ${compiled.title}.`);
  if (values.check) return;

  const bundle = compiled.generate(generators);
  if (bundle.diagnostics.length > 0) {
    console.log(formatDiagnostics(bundle.diagnostics));
  }
  if (bundle.diagnostics.some((d) => d.severity === "error")) {
    fail("\nGeneration failed; nothing was written.");
  }

  const result = writeGeneratedFiles(bundle.files, values.out);
  for (const path of result.written) console.log(`  wrote      ${path}`);
  for (const path of result.unchanged) console.log(`  unchanged  ${path}`);
  for (const path of result.preserved) console.log(`  kept       ${path} (handwritten)`);
  console.log(`${bundle.files.length} file(s) under ${resolve(values.out)}.`);
}

await main();
