import assert from "node:assert/strict";
import test from "node:test";
import { compileSystem, IR_VERSION, parseIR, runGenerators, stableStringify, type AppIR, type AppSpec } from "../examples/toolkit/index.ts";
import { exampleGenerators } from "../examples/generators/index.ts";
import { helpdeskApp } from "../examples/apps/helpdesk/app.ts";
import { supportSystem } from "../examples/apps/support/system.ts";
import { base, compile, taskFields, taskWith, withApp } from "./helpers.ts";

const reversed = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).reverse()) as T;

test("every target gives the same files from the document on disk as from a fresh compilation", () => {
  const generators = Object.values(exampleGenerators).map((generator) => ({ generator }));
  const ir = compile(helpdeskApp);
  const read = parseIR(stableStringify(ir, 2));
  assert.ok(read.ok);
  assert.deepEqual(read.ir, ir);
  const fresh = runGenerators(ir, generators);
  assert.ok(fresh.files.length > 20);
  assert.deepEqual(runGenerators(read.ir, generators), fresh);
});

test("the hash covers what the output depends on, and nothing else", () => {
  const { contentHash } = compile(base);
  const swapped = withApp({ entities: { ...base.entities, Task: taskWith({ pluralLabel: "Tasks", fields: reversed(taskFields) }) } });
  assert.notEqual(compile(swapped).contentHash, contentHash, "fields in another order are columns in another order");
  // The order entities are written in decides nothing.
  const moved = compile(withApp({ entities: reversed(base.entities) }));
  assert.equal(moved.contentHash, contentHash);
  const files = (ir: AppIR) => runGenerators(ir, ["ir", "sqlite", "openapi"].flatMap((id) => (exampleGenerators[id] ? [{ generator: exampleGenerators[id] }] : []))).files;
  assert.deepEqual(files(moved), files(compile(base)));
});

test("the hash of a system's server follows the same rule", () => {
  const hash = (system: typeof supportSystem): string => {
    const compiled = compileSystem(system);
    assert.ok(compiled.ok);
    return compiled.serverHash;
  };
  const { entities } = supportSystem.server;
  const [name = "", entity] = Object.entries(entities).find(([, e]) => Object.keys(e.fields).length > 1) ?? [];
  assert.ok(entity);
  const swapped = { ...supportSystem, server: { ...supportSystem.server, entities: { ...entities, [name]: { ...entity, fields: reversed(entity.fields) } } } };
  assert.notEqual(hash(swapped as typeof supportSystem), hash(supportSystem));
  assert.equal(hash(supportSystem), hash(supportSystem));
});

test("the order people read things in is kept beside the sorted document", () => {
  const { roles } = helpdeskApp.security;
  assert.deepEqual(compile(helpdeskApp).resolved.order.roles, Object.keys(roles));
  assert.deepEqual(compile(helpdeskApp).resolved.order.limits, Object.keys((helpdeskApp as AppSpec).security.tenancy.limits ?? {}));
});

test("an IR document of another version, or changed by hand, is refused", () => {
  const ir = compile(base);
  const codes = (json: string): string[] => {
    const read = parseIR(json);
    return read.ok ? [] : read.diagnostics.map((d) => d.code);
  };
  assert.deepEqual(codes(stableStringify(ir)), []);
  assert.deepEqual(codes(stableStringify({ ...ir, irVersion: "0.1.0" })), ["IR_VERSION_UNSUPPORTED"]);
  assert.deepEqual(codes(stableStringify({ ...ir, spec: { ...ir.spec, app: { ...ir.spec.app, name: "Other" } } })), ["IR_HASH_MISMATCH"]);
  for (const broken of ["{", "[]", "null", JSON.stringify({ irVersion: IR_VERSION })]) assert.deepEqual(codes(broken), ["IR_INVALID"], broken);
});
