/**
 * What a specification is written with, and what turns it into files.
 *
 * The names are listed one by one because each is a promise: people and agents
 * see them when they type, and a version that removes one breaks somebody. The
 * parts the library is made of are in `toolkit.ts`, without that promise.
 */

// Types cost nothing at run time, and a diagnostic or a hover may name any of them.
export type * from "./internals.ts";

// Writing: values and expressions, the same at every level.
export { e } from "./core/expr.ts";
export { defineEnum, defineStruct, f, t } from "./core/types.ts";

// Level 3, from finished features.
export { customizeFeature, defineFeature, defineFeatureApp, defineFeatureClient, defineFeatureServer, defineFeatureSystem, features } from "./dsl/level-3-features/index.ts";

// Level 2, from entities.
export { defineCompactApp, defineCompactClient, defineCompactServer, defineCompactSystem } from "./dsl/level-2-compact/index.ts";

// Level 1, everything written out.
export {
  asyncDsl,
  defineApp,
  defineClient,
  defineEntity,
  defineHook,
  defineServer,
  defineStateMachine,
  defineSystem,
  dto,
  op,
  view,
} from "./dsl/level-1-spec/index.ts";

// Compiling, and writing the files.
export { formatDiagnostics } from "./core/diagnostics.ts";
export { resolveText } from "./core/locale.ts";
export { writeGeneratedFiles } from "./compiler/emit.ts";
export { irGenerator, runGenerators, runSystemGenerators } from "./compiler/generator.ts";
export { compileToIR, IR_VERSION, parseIR, stableStringify } from "./compiler/ir.ts";
export { compileSystem } from "./compiler/system.ts";
export { validateApp } from "./compiler/validate.ts";
