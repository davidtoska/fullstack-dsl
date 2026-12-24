#!/usr/bin/env node
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { EXIT, Failure, placeText, usageFailure, type PlacedDiagnostic, type Stage } from "./cli/failure.ts";
import { init, ownPackage, type InitOptions } from "./cli/init.ts";
import { findSpec, isSystem, levelOf, loadFailure, loadSpec, placeOf } from "./cli/load.ts";
import { loadGenerators, type Generators } from "./cli/generators.ts";
import { typecheck } from "./cli/typecheck.ts";
import { writeGeneratedFiles, type EmitResult } from "./compiler/emit.ts";
import { runGenerators, runSystemGenerators, type GenerationBundle, type GeneratorRun } from "./compiler/generator.ts";
import { compileToIR } from "./compiler/ir.ts";
import { compileSystem } from "./compiler/system.ts";
import { error, formatDiagnostics, type Diagnostic } from "./core/diagnostics.ts";
import { closestMatch } from "./core/naming.ts";
import { authoringLayerOf } from "./core/origins.ts";
import type { AppSpec } from "./dsl/level-1-spec/app.ts";
import type { SystemSpec } from "./dsl/level-1-spec/client.ts";

/**
 * Command-line compiler.
 *
 *   fullstack-dsl <spec.ts> [--check] [--out <dir>] [--generators <module>] [--targets <list>]
 *   fullstack-dsl init <dir>
 *
 * Loads a specification module (one application, or a system of one server and
 * several clients), validates it, and writes the output of the selected
 * generators below the output directory. Progress goes to stdout and
 * everything that is wrong to stderr; with --json, stdout holds one document
 * that says it all.
 */

const USAGE = `Usage: fullstack-dsl <spec-module> [options]
       fullstack-dsl init <dir> [--level 3|2] [--tenants one|many] [--system]

Compiles the specification a TypeScript module exports, and writes what the
targets make of it. With init: writes a first application into a new folder.

Options:
  --check            Report every problem, also those of the targets; write nothing.
                     Only the targets it is given are checked. While working on an
                     application for Go: --check --typecheck --targets go
  --typecheck        Check the types too, with the TypeScript installed beside the
                     specification. Without it types are ignored, as Node does.
  --generators <m>   Module that exports the generators to choose from: a file, or a
                     package. Several with commas between. Without it there is only ir.
                     The examples are in fullstack-dsl-toolkit/generators
  --targets <list>   Comma-separated targets, by the id of their generator (default:
                     ir, and those given that write no whole application)
  --out <dir>        Output directory (default: generated)
  --prune            Delete files an earlier run wrote that are no longer generated.
                     Files that were edited by hand are kept.
  --export <name>    Named export holding the specification
                     (default: the default export, or the only exported specification)
  --print <level>    Print what the specification expands to, as JSON, and stop:
                     compact (level 2) or spec (level 1)
  --json             Print exactly one JSON document on stdout, whatever happens
  --quiet            Print problems only
  --debug            Show the stack of an error
  --version          Print the version
  --help             Show this help

Options of init:
  --level <3|2>      3: finished features (default). 2: entities you describe.
  --tenants <which>  many: anyone can sign up for a workspace (default). one: a single organisation.
  --system           One server with two clients, instead of one application

Exit codes:
  0  no errors
  1  the specification has errors
  2  wrong usage, or the output could not be written
  3  the specification could not be loaded
  4  internal error`;

const OPTIONS = {
  out: { type: "string" },
  generators: { type: "string" },
  targets: { type: "string" },
  export: { type: "string" },
  check: { type: "boolean" },
  typecheck: { type: "boolean" },
  prune: { type: "boolean" },
  print: { type: "string" },
  json: { type: "boolean" },
  quiet: { type: "boolean" },
  debug: { type: "boolean" },
  version: { type: "boolean" },
  help: { type: "boolean" },
  level: { type: "string" },
  tenants: { type: "string" },
  system: { type: "boolean" },
} as const;

type OptionName = keyof typeof OPTIONS;
const FOR_INIT: readonly OptionName[] = ["level", "tenants", "system"];
const FOR_BOTH: readonly OptionName[] = ["json", "quiet", "debug"];

// ---------------------------------------------------------------------------
// What the run has to say
// ---------------------------------------------------------------------------

/** The document --json prints. A field may be added; a change to one that is there gets a new `version`. */
interface Report {
  readonly version: 1;
  ok: boolean;
  /** Where the run ended. */
  stage: Stage;
  /** The module, as an absolute path. Null until one was found. */
  spec: string | null;
  app: { readonly id: string; readonly level: 1 | 2 | 3; readonly clients?: readonly string[] } | null;
  contentHash: string | null;
  /** The targets that were asked for. */
  targets: readonly string[];
  readonly diagnostics: PlacedDiagnostic[];
  /** Not there when nothing was to be written. */
  files?: Partial<EmitResult> & { readonly out: string };
}

const report: Report = { version: 1, ok: false, stage: "usage", spec: null, app: null, contentHash: null, targets: [], diagnostics: [] };

// Read before the options are parsed, so that a mistake in them is reported as asked for too.
const flags = process.argv.slice(2);
const json = flags.includes("--json");
const debug = flags.includes("--debug");
const quiet = json || flags.includes("--quiet");

const stdout = process.stdout.write.bind(process.stdout);
const say = (line: string): void => {
  if (!quiet) stdout(`${line}\n`);
};

function tell(diagnostics: readonly PlacedDiagnostic[]): void {
  report.diagnostics.push(...diagnostics);
  if (!json && diagnostics.length > 0) process.stderr.write(`${formatDiagnostics(diagnostics)}\n`);
}

const hasErrors = (diagnostics: readonly Diagnostic[]): boolean => diagnostics.some((d) => d.severity === "error");

/** Reports the diagnostics, and ends the run when one of them is an error in the specification. */
function check(diagnostics: readonly PlacedDiagnostic[]): void {
  if (hasErrors(diagnostics)) throw new Failure(EXIT.spec, diagnostics);
  tell(diagnostics);
}

let finished = false;

/** Ends the process, also when the specification left something running, but not before all is written. */
function finish(exitCode: number): void {
  finished = true;
  report.ok = exitCode === EXIT.ok;
  process.stderr.write("", () => stdout(json ? `${JSON.stringify(report, null, 2)}\n` : "", () => process.exit(exitCode)));
}

/** Whether --typecheck found something. The run goes on, since the compiler says the same in plainer words, but nothing is written. */
const typesAreWrong = (): boolean => report.diagnostics.some((d) => d.code === "TYPE_ERROR");
/** A specification that types reject may well not load either. What is to be done is the same: correct it. */
const exitCodeOf = (code: number): number => (code === EXIT.load && typesAreWrong() ? EXIT.spec : code);

/** Any way for the run to stop early. */
function stop(cause: unknown): void {
  if (finished) return;
  const failure = cause instanceof Failure ? cause : unexpected(cause);
  const origin = cause instanceof Failure ? cause.cause : cause;
  if (debug && origin !== undefined) process.stderr.write(`${origin instanceof Error ? origin.stack : String(origin)}\n`);
  tell(failure.diagnostics);
  const exitCode = exitCodeOf(failure.exitCode);
  if (!json && exitCode === EXIT.spec) process.stderr.write(`\n${report.diagnostics.filter((d) => d.severity === "error").length} error(s); nothing was written.\n`);
  finish(exitCode);
}

function unexpected(cause: unknown): Failure {
  if (report.stage === "load" && report.spec !== null) return loadFailure(cause, report.spec);
  const { message, syscall } = cause instanceof Error ? (cause as NodeJS.ErrnoException) : { message: String(cause), syscall: undefined };
  // A full disk, a missing permission, a file where a folder should be, a manifest nobody can read.
  if (report.stage === "write" || (report.stage === "init" && syscall !== undefined)) return usageFailure("WRITE_FAILED", report.files?.out ?? "init", message);
  // The specification can still be what is behind it, for one through a getter or an object that is not what it says.
  const place = report.spec === null ? undefined : placeOf(cause, report.spec);
  const where = place === undefined ? (report.spec ?? "fullstack-dsl") : placeText(place);
  return new Failure(EXIT.internal, [{ ...error("INTERNAL_ERROR", where, `fullstack-dsl failed in the stage "${report.stage}": ${message}`, "This is an error in fullstack-dsl. Run with --debug to see where, and report it."), ...place }]);
}

// ---------------------------------------------------------------------------
// The commands
// ---------------------------------------------------------------------------

function readArguments() {
  try {
    return parseArgs({ allowPositionals: true, options: OPTIONS, args: flags });
  } catch (cause) {
    // The first sentence says what is wrong; the rest is about arguments that begin with a dash.
    const [message = ""] = (cause as Error).message.split(". ");
    const [, given = ""] = /'--([^' ]+)/.exec(message) ?? [];
    const known = Object.hasOwn(OPTIONS, given) ? undefined : closestMatch(given, Object.keys(OPTIONS));
    throw usageFailure("USAGE", given === "" ? "arguments" : `--${given}`, `${message.replace(/\.$/, "")}.`, known !== undefined ? `Did you mean --${known}?` : "See --help.");
  }
}

type Values = ReturnType<typeof readArguments>["values"];

function oneOf<const T extends string>(option: string, value: string | undefined, allowed: readonly T[]): T | undefined {
  if (value === undefined || (allowed as readonly string[]).includes(value)) return value as T | undefined;
  throw usageFailure("USAGE", `--${option}`, `--${option} takes ${allowed.join(" or ")}, not "${value}".`);
}

/** A whole application is asked for by name, because not every specification is one a given target can build. */
const defaultTargets = (generators: Generators): string[] => [...generators.values()].filter(({ layer }) => layer === "contract" || layer === "database" || layer === "docs").map(({ id }) => id);

function readTargets(list: string | undefined, generators: Generators): string[] {
  const available = [...generators.keys()].join(", ");
  const names = [...new Set(list?.split(",").map((name) => name.trim()).filter(Boolean) ?? defaultTargets(generators))];
  if (names.length === 0) throw usageFailure("USAGE", "--targets", "--targets names no target.", `Available: ${available}.`);
  for (const name of names) {
    if (!generators.has(name)) throw usageFailure("UNKNOWN_TARGET", "--targets", `Unknown target "${name}".`, `Available: ${available}. Others come from a module: --generators fullstack-dsl-toolkit/generators.`);
  }
  return names;
}

interface Compiled {
  readonly title: string;
  readonly hash: string;
  readonly warnings: readonly Diagnostic[];
  readonly generate: (generators: readonly GeneratorRun[]) => GenerationBundle;
}

function compile(spec: AppSpec | SystemSpec): Compiled {
  if (isSystem(spec)) {
    const system = compileSystem(spec);
    if (!system.ok) throw new Failure(EXIT.spec, system.diagnostics);
    const names = Object.keys(system.clients);
    return {
      title: `"${spec.server.app.id}" (server ${system.serverHash.slice(0, 12)}, ${names.length} client(s): ${names.join(", ")})`,
      hash: system.serverHash,
      warnings: system.warnings,
      generate: (generators) => runSystemGenerators(system, generators),
    };
  }
  const compiled = compileToIR(spec);
  if (!compiled.ok) throw new Failure(EXIT.spec, compiled.diagnostics);
  const { ir } = compiled;
  return {
    title: `"${ir.spec.app.id}" (IR ${ir.irVersion}, hash ${ir.contentHash.slice(0, 12)})`,
    hash: ir.contentHash,
    warnings: compiled.warnings,
    generate: (generators) => runGenerators(ir, generators),
  };
}

/** The specification one or two levels down. */
function expansion(spec: AppSpec | SystemSpec, level: "compact" | "spec"): object {
  if (level === "spec") return spec;
  const source = authoringLayerOf(spec)?.source;
  if (source === undefined) throw usageFailure("USAGE", "--print", "This specification is written at level 1, so there is no compact form of it.", "Use --print spec.");
  return source;
}

async function compileCommand(modulePath: string, values: Values): Promise<void> {
  const print = oneOf("print", values.print, ["compact", "spec"]);
  if (print !== undefined && json) throw usageFailure("USAGE", "--print", "--print writes a JSON document of its own.", "Leave out --json.");
  const generators = await loadGenerators(values.generators);
  const targets = readTargets(values.targets, generators);
  const out = values.out ?? "generated";
  if (out.trim() === "") throw usageFailure("USAGE", "--out", "--out names no folder.");
  report.targets = targets;

  // What the module itself logs must not end up in the middle of a document.
  if (json || print !== undefined) process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;

  report.stage = "load";
  const file = findSpec(modulePath);
  report.spec = file;
  if (values.typecheck === true) {
    report.stage = "typecheck";
    tell(typecheck(file));
  }
  report.stage = "load";
  const spec = await loadSpec(file, values.export);

  report.stage = print === undefined ? "compile" : "print";
  const id: unknown = (isSystem(spec) ? spec.server : spec).app?.id;
  report.app = { id: String(id), level: levelOf(spec), ...(isSystem(spec) ? { clients: Object.keys(spec.clients) } : {}) };
  // Printed even when it does not compile: seeing it is how one finds out why.
  if (print !== undefined) stdout(`${JSON.stringify(expansion(spec, print), null, 2)}\n`);
  const compiled = compile(spec);
  report.contentHash = compiled.hash;
  check(compiled.warnings);
  // Everything has been said by now; what is left is to stop where the errors were.
  const endWithTypeErrors = (): void => {
    if (!typesAreWrong()) return;
    report.stage = "typecheck";
    throw new Failure(EXIT.spec, []);
  };
  if (print !== undefined) return endWithTypeErrors();
  say(`Compiled ${compiled.title}.`);

  report.stage = "generate";
  const bundle = compiled.generate(targets.flatMap((name) => generators.get(name) ?? []).map((generator) => ({ generator })));
  check(bundle.diagnostics);
  endWithTypeErrors();
  if (values.check === true) {
    const others = [...generators.keys()].filter((name) => !targets.includes(name));
    say(`Checked for ${targets.join(", ")}: ${bundle.files.length} file(s) would be generated. Nothing was written.${others.length > 0 ? `\nNot checked for ${others.join(", ")}; name them with --targets to include them.` : ""}`);
    return;
  }

  report.stage = "write";
  report.files = { out: resolve(out) };
  const result = writeGeneratedFiles(bundle.files, out, { prune: values.prune === true, targets: bundle.targets });
  report.files = { out: resolve(out), ...result };
  for (const path of result.written) say(result.replaced.includes(path) ? `  replaced   ${path} (there was a file here that no earlier run had written)` : `  wrote      ${path}`);
  for (const path of result.unchanged) say(`  unchanged  ${path}`);
  for (const path of result.preserved) say(`  kept       ${path} (handwritten)`);
  for (const path of result.removed) say(`  removed    ${path}`);
  for (const path of result.stale) say(`  stale      ${path} (${values.prune === true ? "edited by hand, so it was not deleted; nor is anything a link leads to" : "no longer generated; --prune deletes it"})`);
  say(`${bundle.files.length} file(s) under ${resolve(out)}.`);
}

function initCommand(dir: string | undefined, values: Values): void {
  report.stage = "init";
  if (dir === undefined || dir.trim() === "") throw usageFailure("USAGE", "init", "init needs the folder to write to.", "fullstack-dsl init my-app");
  const options: InitOptions = {
    level: oneOf("level", values.level, ["3", "2"]) === "2" ? 2 : 3,
    tenants: oneOf("tenants", values.tenants, ["one", "many"]) ?? "many",
    system: values.system === true,
  };
  const result = init(dir, options);
  report.files = { out: result.dir, written: result.written };
  for (const path of result.written) say(`  wrote      ${path}`);
  say(`\n${result.dir} is ready. Next:\n\n${result.nextSteps.map((step) => `  ${step}`).join("\n")}\n\nThe application is described in app.ts.`);
}

async function main(): Promise<void> {
  const { values, positionals } = readArguments();
  if (values.help === true || values.version === true) {
    // An answer of its own, whichever other options there are.
    stdout(`${values.help === true ? USAGE : ownPackage().version}\n`, () => process.exit(EXIT.ok));
    finished = true;
    return;
  }
  const [first, ...rest] = positionals;
  if (first === undefined) {
    if (!json) process.stderr.write(`${USAGE}\n\n`);
    throw usageFailure("USAGE", "arguments", "Name the module that exports the specification.", "fullstack-dsl app.ts --check");
  }
  const initializes = first === "init";
  const [extra] = initializes ? rest.slice(1) : rest;
  if (extra !== undefined) throw usageFailure("USAGE", extra, `Unexpected argument "${extra}": only one ${initializes ? "folder" : "specification"} is taken at a time.`);
  const misplaced = (Object.keys(values) as OptionName[]).find((name) => !FOR_BOTH.includes(name) && FOR_INIT.includes(name) !== initializes);
  if (misplaced !== undefined) throw usageFailure("USAGE", `--${misplaced}`, `--${misplaced} is ${initializes ? "not an option of init" : "an option of init only"}.`);

  if (initializes) initCommand(rest[0], values);
  else await compileCommand(first, values);
}

// Deep expansions put more than the usual ten frames between an error and the author's line.
Error.stackTraceLimit = 100;
process.on("uncaughtException", stop);
// The module called process.exit, or waits for something that never comes: there is still an answer to give.
process.on("exit", () => {
  if (finished || report.spec === null) return;
  finished = true;
  const { diagnostics, exitCode } = new Failure(EXIT.load, [{ ...error("SPEC_LOAD_FAILED", placeText({ file: report.spec }), "The specification ended the process before it was done.", "Take out process.exit, and any top-level await that never finishes."), file: report.spec }]);
  tell(diagnostics);
  if (json) stdout(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = exitCodeOf(exitCode);
});

try {
  await main();
  if (!finished) finish(EXIT.ok);
} catch (cause) {
  stop(cause);
}
