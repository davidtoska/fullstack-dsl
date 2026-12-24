/**
 * Everything the library is made of, for those who write generators and tools
 * for it (`fullstack-dsl/toolkit`).
 *
 * A specification imports from `fullstack-dsl` alone. What is only here may
 * change in any version, and the changelog need not say so.
 */

// The vocabulary all three levels share.
export * from "./core/locale.ts";
export * from "./core/diagnostics.ts";
export * from "./core/types.ts";
export * from "./core/expr.ts";
export * from "./core/naming.ts";
export * from "./core/origins.ts";

// The three levels, each compiled to the one below: 3 -> 2 -> 1.
export * from "./dsl/level-1-spec/index.ts";
export * from "./dsl/level-2-compact/index.ts";
export * from "./dsl/level-3-features/index.ts";

// Level 1 -> IR -> files.
export * from "./compiler/resolve.ts";
export * from "./compiler/validate.ts";
export * from "./compiler/ir.ts";
export * from "./compiler/system.ts";
export * from "./compiler/generator.ts";
export * from "./compiler/emit.ts";
