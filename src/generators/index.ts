import type { TargetGenerator } from "../compiler/generator.ts";
import { stableStringify } from "../compiler/ir.ts";
import { goGenerator } from "./go/index.ts";
import { openApiGenerator } from "./openapi/index.ts";
import { sqliteGenerator } from "./sql/index.ts";

/**
 * Built-in target generators.
 *
 * Kept out of the DSL core barrel (`src/index.ts`) on purpose: a specification
 * imports the core only, and never depends on any target.
 */

export * from "./go/index.ts";
export * from "./openapi/index.ts";
export * from "./sql/index.ts";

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

export const builtinGenerators: Readonly<Record<string, TargetGenerator>> = {
  ir: irGenerator,
  sqlite: sqliteGenerator,
  openapi: openApiGenerator,
  go: goGenerator,
};

/**
 * What is generated when no targets are named. A whole application is asked
 * for by name, because not every specification is one a given target can build.
 */
export const defaultTargets: readonly string[] = ["ir", "sqlite", "openapi"];
