/**
 * The types an application is described with, and the document generators read.
 *
 * There are types here and nothing else: no builders, no compiler, no
 * generators, and nothing that runs. A description is an ordinary object with
 * one of these types. What turns it into something is written against them, by
 * anybody; `examples/` holds one such toolkit and several generators.
 */

// The vocabulary all three levels share.
export type * from "./core/diagnostics.ts";
export type * from "./core/expr.ts";
export type * from "./core/locale.ts";
export type * from "./core/types.ts";

// Level 1, everything written out.
export type * from "./dsl/level-1-spec/api.ts";
export type * from "./dsl/level-1-spec/app.ts";
export type * from "./dsl/level-1-spec/async.ts";
export type * from "./dsl/level-1-spec/client.ts";
export type * from "./dsl/level-1-spec/dto.ts";
export type * from "./dsl/level-1-spec/entity.ts";
export type * from "./dsl/level-1-spec/logic.ts";
export type * from "./dsl/level-1-spec/security.ts";
export type * from "./dsl/level-1-spec/view.ts";

// Level 2, from entities, and level 3, from finished features.
export type * from "./dsl/level-2-compact/types.ts";
export type * from "./dsl/level-2-compact/client.ts";
export type * from "./dsl/level-3-features/types.ts";

// What a compiler makes of them, and what a generator is.
export type * from "./compiler/generator.ts";
export type * from "./compiler/ir.ts";
export type * from "./compiler/resolve.ts";
export type * from "./compiler/system.ts";
