import type { TargetGenerator } from "../../src/index.ts";
import { irGenerator } from "../toolkit/compiler/generator.ts";
import { elmGenerator } from "./elm/index.ts";
import { goGenerator } from "./go/index.ts";
import { openApiGenerator } from "./openapi/index.ts";
import { reactGenerator } from "./react/index.ts";
import { sqliteGenerator } from "./sql/index.ts";

/**
 * The example generators. They read the IR and nothing else, and neither the
 * types nor the toolkit know of them: the command line is given this module
 * with `--generators`, as it would be given one of your own.
 */

export * from "./elm/index.ts";
export * from "./go/index.ts";
export * from "./openapi/index.ts";
export * from "./react/index.ts";
export * from "./sql/index.ts";
export { irGenerator };

/** All of them by name, and the `ir` target that the toolkit itself has. */
export const exampleGenerators: Readonly<Record<string, TargetGenerator>> = {
  ir: irGenerator,
  sqlite: sqliteGenerator,
  openapi: openApiGenerator,
  go: goGenerator,
  elm: elmGenerator,
  react: reactGenerator,
};
