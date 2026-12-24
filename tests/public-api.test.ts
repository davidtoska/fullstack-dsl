import assert from "node:assert/strict";
import { test } from "node:test";
import * as library from "../examples/toolkit/index.ts";
import * as toolkit from "../examples/toolkit/internals.ts";

test("the main entry offers these names, and no others", () => {
  // Each is a promise to those who write specifications: add with care, and remove only as a breaking change.
  assert.deepEqual(Object.keys(library).sort(), [
    "IR_VERSION", "asyncDsl", "compileSystem", "compileToIR", "customizeFeature",
    "defineApp", "defineClient", "defineCompactApp", "defineCompactClient", "defineCompactServer", "defineCompactSystem",
    "defineEntity", "defineEnum", "defineFeature", "defineFeatureApp", "defineFeatureClient", "defineFeatureServer", "defineFeatureSystem",
    "defineHook", "defineServer", "defineStateMachine", "defineStruct", "defineSystem",
    "dto", "e", "f", "features", "formatDiagnostics", "irGenerator", "op", "parseIR", "resolveText", "runGenerators", "runSystemGenerators",
    "stableStringify", "t", "validateApp", "view", "writeGeneratedFiles",
  ]);
});

test("the toolkit has all of them, and they are the same", () => {
  for (const [name, value] of Object.entries(library)) assert.equal((toolkit as Record<string, unknown>)[name], value, name);
});
