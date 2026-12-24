import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { authoringLayerOf } from "../core/origins.ts";
import type { AppSpec } from "../dsl/level-1-spec/app.ts";
import type { SystemSpec } from "../dsl/level-1-spec/client.ts";
import { EXIT, Failure, placed, type Place } from "./failure.ts";

/** Loading a specification module, and saying where in it a failure is. */

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

const isApp = (value: unknown): value is AppSpec => isObject(value) && "dslVersion" in value && "entities" in value && "operations" in value && "ui" in value;

export const isSystem = (value: unknown): value is SystemSpec => isObject(value) && "clients" in value && isObject(value["server"]) && "dslVersion" in value["server"];

const isSpec = (value: unknown): value is AppSpec | SystemSpec => isApp(value) || isSystem(value);

/** The level a specification was written at. */
export function levelOf(spec: AppSpec | SystemSpec): 1 | 2 | 3 {
  const layer = authoringLayerOf(spec);
  return layer === undefined ? 1 : layer.above === undefined ? 2 : 3;
}

/** The absolute path of the module, once it is certain that there is one. */
export function findSpec(modulePath: string): string {
  const file = resolve(modulePath);
  const fail = (code: string, message: string, hint?: string): never => {
    throw new Failure(EXIT.load, [placed(code, { file }, message, hint)]);
  };
  if (!existsSync(file)) return fail("SPEC_NOT_FOUND", `There is no file ${file}.`, "Give the path of the module that exports the specification. `fullstack-dsl init <dir>` writes a first one.");
  if (!statSync(file).isFile()) return fail("SPEC_NOT_FOUND", `${file} is a folder.`, "Name the module in it, such as app.ts.");
  if (extname(file).toLowerCase() === ".json") {
    return fail("SPEC_IS_JSON", "A specification is a TypeScript module, not a JSON file.", 'Write it as app.ts: import a define function from "fullstack-dsl", give it this object, and export the result.');
  }
  return file;
}

export async function loadSpec(file: string, exportName: string | undefined): Promise<AppSpec | SystemSpec> {
  let loaded: Record<string, unknown>;
  try {
    loaded = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
  } catch (cause) {
    throw loadFailure(cause, file);
  }

  const fail = (message: string, hint: string): never => {
    throw new Failure(EXIT.load, [placed("SPEC_NOT_EXPORTED", { file }, message, hint)]);
  };
  const specs = Object.keys(loaded).filter((name) => isSpec(loaded[name]));
  const choices = `Exported here: ${specs.join(", ")}.`;
  const howTo = "Export the result of a define...App or define...System function, for example as `export default`. A server or a client on its own is not enough.";
  if (exportName !== undefined) {
    const named = Object.hasOwn(loaded, exportName) ? loaded[exportName] : undefined;
    return isSpec(named) ? named : fail(`The export "${exportName}" is not a specification.`, specs.length > 0 ? choices : howTo);
  }
  if (isSpec(loaded["default"])) return loaded["default"];
  const [only] = specs;
  if (only === undefined) return fail("The module does not export a specification.", howTo);
  return specs.length === 1 ? (loaded[only] as AppSpec | SystemSpec) : fail("The module exports several specifications.", `Choose one with --export. ${choices}`);
}

/** What the module threw, or why Node would not run it, at the author's own line. */
export function loadFailure(cause: unknown, file: string): Failure {
  const { message, code } = isObject(cause) ? (cause as { message?: unknown; code?: unknown }) : { message: cause, code: undefined };
  const name = cause instanceof Error && cause.name !== "Error" && cause.name !== "SyntaxError" ? `${cause.name}: ` : "";
  return new Failure(EXIT.load, [placed("SPEC_LOAD_FAILED", placeOf(cause, file) ?? { file }, `${name}${String(message)}`, hintFor(code, String(message)))], cause);
}

function hintFor(code: unknown, message: string): string | undefined {
  if (code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") return "Node runs the file by removing its types. Leave out what is more than a type: enum, namespace, parameter properties.";
  if (code === "ERR_UNKNOWN_FILE_EXTENSION") return "Running TypeScript directly needs Node.js 22.18 or later.";
  if (code === "ERR_MODULE_NOT_FOUND") {
    if (/dist[\\/]examples[\\/](?:toolkit|generators)[\\/]index\.js'/.test(message)) return "The library has not been built. Run `npm run build:toolkit` in its repository.";
    return message.includes("Cannot find package") ? "Install it in the folder of the specification: npm install." : "A relative import is written with its extension: ./customer.ts.";
  }
  if (message.includes("Cannot use import statement outside a module") || message.includes("Unexpected token 'export'")) return 'Write "type": "module" in the nearest package.json, or name the file app.mts.';
  if (message.includes("does not provide an export named")) return "Check the name. A type is imported with `import type`.";
  return undefined;
}

const FRAME = /(?:\(|\bat (?:async )?)((?:file:\/\/|\/|[A-Za-z]:[\\/]).*?):(\d+):(\d+)\)?$/;
const toPath = (location: string): string => (location.startsWith("file:") ? fileURLToPath(location) : location);

/** The first place in the author's own files that an error leads to. */
export function placeOf(cause: unknown, file: string): Place | undefined {
  if (!isObject(cause) || typeof cause["stack"] !== "string") return undefined;
  const { stack } = cause;

  const { code, message } = cause as { code?: unknown; message?: unknown };
  if (code === "ERR_MODULE_NOT_FOUND") return importOf(String(message));

  const place = sourceExcerpt(stack);
  if (place !== undefined) return place;
  for (const line of stack.split("\n")) {
    const [, location = "", at, column] = FRAME.exec(line) ?? [];
    if (at === undefined || isLibrary(toPath(location))) continue;
    return { file: toPath(location), line: Number(at), column: Number(column) };
  }
  if (stack.includes("compileSourceTextModule")) {
    // Node keeps the place of such an error to itself, and prints it only for an error nobody caught.
    // The file is not run by this: one that cannot be parsed never starts.
    const again = spawnSync(process.execPath, ["--input-type=module", "--eval", `await import(${JSON.stringify(pathToFileURL(file).href)})`], { encoding: "utf8" });
    return sourceExcerpt(again.stderr);
  }
  return undefined;
}

/** `file:12`, the lines of source above it, and a line of carets: how Node shows an error of syntax. */
function sourceExcerpt(text: string): Place | undefined {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^(?:file:\/\/|\/|[A-Za-z]:[\\/]).*:\d+$/.test(line));
  const carets = lines.slice(start + 1, start + 8).find((line) => /^\s*\^+\s*$/.test(line));
  const [, location = "", line] = /^(.*):(\d+)$/.exec(lines[start] ?? "") ?? [];
  return line === undefined || carets === undefined ? undefined : { file: toPath(location), line: Number(line), column: carets.indexOf("^") + 1 };
}

/** The import that could not be resolved. Node names the file it stands in, but not the line. */
function importOf(message: string): Place | undefined {
  const [, wanted = "", from] = /'([^']+)' imported from (.+)$/.exec(message) ?? [];
  if (from === undefined || !existsSync(from)) return undefined;
  const lines = readFileSync(from, "utf8").split(/\r?\n/);
  const stem = basename(wanted);
  const at = lines.findIndex((line) => /["']/.test(line) && /\b(?:from|import)\b/.test(line) && line.includes(stem));
  return at < 0 ? { file: from } : { file: from, line: at + 1, column: (lines[at] as string).search(/["']/) + 1 };
}

const roots = new Map<string, string | undefined>();

/** The folder of the fullstack-dsl-toolkit package a file belongs to, whichever copy of it that is. */
function packageRoot(dir: string): string | undefined {
  if (roots.has(dir)) return roots.get(dir);
  const manifest = join(dir, "package.json");
  let root: string | undefined;
  if (existsSync(manifest)) {
    try {
      root = (JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown }).name === "fullstack-dsl-toolkit" ? dir : undefined;
    } catch {
      // Not a package, then.
    }
  } else if (dirname(dir) !== dir) root = packageRoot(dirname(dir));
  roots.set(dir, root);
  return root;
}

/** Not the author's: this library, but not the examples beside it, and whatever else is installed. */
function isLibrary(file: string): boolean {
  if (/[\\/]node_modules[\\/]/.test(file)) return true;
  const root = packageRoot(dirname(file));
  return root !== undefined && /^(?:dist[\\/]examples[\\/])?(?:toolkit|generators)[\\/]/.test(relative(root, file));
}
