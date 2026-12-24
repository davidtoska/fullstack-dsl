import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { TargetGenerator } from "../../../src/index.ts";
import { irGenerator } from "../compiler/generator.ts";
import { usageFailure } from "./failure.ts";

/** What --targets chooses from, by id. */
export type Generators = ReadonlyMap<string, TargetGenerator>;

const isGenerator = (value: unknown): value is TargetGenerator =>
  typeof value === "object" && value !== null && "id" in value && typeof value.id === "string" && "layer" in value && "generate" in value && typeof value.generate === "function";

/** A file is found from here, and a package first from here and then from where this command is installed. */
function locate(name: string): string {
  const file = resolve(name);
  if (existsSync(file)) return file;
  if (!/^\.{0,2}[\\/]/.test(name)) {
    for (const from of [join(process.cwd(), "package.json"), import.meta.url]) {
      try {
        return createRequire(from).resolve(name);
      } catch {
        // Not there; the next place, or none.
      }
    }
  }
  throw usageFailure("GENERATORS_NOT_LOADED", "--generators", `There is no module "${name}".`, "Name a file, or a package that is installed here.");
}

/** The toolkit's own `ir`, and every generator the modules export. */
export async function loadGenerators(modules: string | undefined): Promise<Generators> {
  const found = new Map<string, TargetGenerator>([[irGenerator.id, irGenerator]]);
  if (modules === undefined) return found;
  const names = modules.split(",").map((name) => name.trim()).filter(Boolean);
  if (names.length === 0) throw usageFailure("USAGE", "--generators", "--generators names no module.");
  for (const name of names) {
    let loaded: Record<string, unknown>;
    try {
      loaded = (await import(pathToFileURL(locate(name)).href)) as Record<string, unknown>;
    } catch (cause) {
      if (cause instanceof Error && "diagnostics" in cause) throw cause;
      throw usageFailure("GENERATORS_NOT_LOADED", "--generators", `"${name}" could not be loaded: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    const exported = Object.values(loaded).filter(isGenerator);
    if (exported.length === 0) throw usageFailure("GENERATORS_NOT_LOADED", "--generators", `"${name}" exports no generator.`, "A generator is an object with id, layer, description and generate. See docs/architecture.md.");
    for (const generator of exported) found.set(generator.id, generator);
  }
  return found;
}
