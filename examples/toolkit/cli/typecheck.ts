import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { error } from "../core/diagnostics.ts";
import { placed, usageFailure, type PlacedDiagnostic } from "./failure.ts";

/**
 * Checking the types of a specification with the TypeScript its own project
 * has installed. Node only strips the types, so what they catch (a field that
 * does not exist, a misspelt option) is otherwise first seen by an editor.
 */

/** Also what `init` writes: with these the define functions check what they are given as strictly as they can. */
export const COMPILER_OPTIONS = {
  target: "ES2023",
  module: "NodeNext",
  moduleResolution: "NodeNext",
  lib: ["ES2023"],
  noEmit: true,
  strict: true,
  exactOptionalPropertyTypes: true,
  verbatimModuleSyntax: true,
  erasableSyntaxOnly: true,
  allowImportingTsExtensions: true,
  skipLibCheck: true,
} as const;

const above = (dir: string): string[] => (dirname(dir) === dir ? [dir] : [dir, ...above(dirname(dir))]);

function findCompiler(file: string): string {
  try {
    const manifest = createRequire(file).resolve("typescript/package.json");
    const { bin } = JSON.parse(readFileSync(manifest, "utf8")) as { bin: { tsc: string } };
    return resolve(dirname(manifest), bin.tsc);
  } catch {
    throw usageFailure("TYPESCRIPT_NOT_FOUND", "--typecheck", `TypeScript is not installed where ${file} can find it.`, "npm install --save-dev typescript");
  }
}

export function typecheck(file: string): PlacedDiagnostic[] {
  const compiler = findCompiler(file);
  const dirs = above(dirname(file));
  const project = dirs.map((dir) => join(dir, "tsconfig.json")).find((path) => existsSync(path));
  // A configuration of its own, so that this module is what is checked, whatever the project includes.
  const config = {
    ...(project !== undefined ? { extends: project.replaceAll("\\", "/") } : {}),
    compilerOptions: {
      ...(project !== undefined ? {} : COMPILER_OPTIONS),
      noEmit: true,
      rootDir: parse(file).root.replaceAll("\\", "/"),
      typeRoots: dirs.map((dir) => join(dir, "node_modules/@types")).filter((dir) => existsSync(dir)),
      composite: null,
      incremental: null,
      tsBuildInfoFile: null,
    },
    files: [file.replaceAll("\\", "/")],
    include: [],
    references: [],
  };
  const temporary = mkdtempSync(join(tmpdir(), "fullstack-dsl-types-"));
  try {
    const path = join(temporary, "tsconfig.json");
    writeFileSync(path, JSON.stringify(config));
    const run = spawnSync(process.execPath, [compiler, "--pretty", "false", "--project", path], { encoding: "utf8", maxBuffer: 1 << 26 });
    if (run.status === 0) return [];
    const found = parseOutput(run.stdout);
    return found.length > 0 ? found : [error("TYPE_ERROR", "tsc", `${run.stdout}${run.stderr}`.trim() || `tsc stopped with exit code ${run.status}.`)];
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

/** `file(12,5): error TS2322: message`, where the lines that follow and are indented belong to the message. */
function parseOutput(output: string): PlacedDiagnostic[] {
  const found: PlacedDiagnostic[] = [];
  for (const line of output.split(/\r?\n/)) {
    const [, file, at, column, message = ""] = /^(?:(.+)\((\d+),(\d+)\): )?error (TS\d+: .*)$/.exec(line) ?? [];
    const last = found.at(-1);
    if (file !== undefined) found.push(placed("TYPE_ERROR", { file: resolve(file), line: Number(at), column: Number(column) }, message));
    else if (message !== "") found.push(error("TYPE_ERROR", "tsconfig.json", message));
    else if (last !== undefined && /^\s+\S/.test(line)) found[found.length - 1] = { ...last, message: `${last.message}\n${line}` };
  }
  return found;
}
