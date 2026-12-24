import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path/posix";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { crm } from "../src/examples/crm/app.ts";
import { goGenerator } from "../src/generators/go/index.ts";
import { compileToIR, defineCompactApp, defineFeature, defineFeatureApp, expandFeatureApp, f, features, runGenerators, stableStringify, type Feature, type FeatureApp } from "../src/toolkit.ts";

const app = (list: readonly Feature[]): FeatureApp => ({ id: "test", name: "Test", tenants: "many", features: list });
const problems = (list: readonly Feature[]) => {
  const result = compileToIR(defineFeatureApp(app(list)));
  return result.ok ? result.warnings : result.diagnostics;
};

describe("The three levels", () => {
  it("only depend downwards", () => {
    // What each part may import from, besides itself.
    const allowed: Readonly<Record<string, readonly string[]>> = {
      core: [],
      "dsl/level-1-spec": ["core"],
      "dsl/level-2-compact": ["core", "dsl/level-1-spec"],
      "dsl/level-3-features": ["core", "dsl/level-1-spec", "dsl/level-2-compact"],
      compiler: ["core", "dsl/level-1-spec"],
      generators: ["core", "dsl/level-1-spec", "compiler"],
    };
    const partOf = (file: string) => Object.keys(allowed).find((part) => file.startsWith(`${part}/`)) ?? file;
    const src = fileURLToPath(new URL("../src/", import.meta.url));
    const wrong: string[] = [];
    let checked = 0;
    for (const entry of readdirSync(src, { recursive: true, encoding: "utf8" })) {
      const file = entry.replaceAll("\\", "/");
      const part = partOf(file);
      if (!file.endsWith(".ts") || part === file || file.startsWith("examples/")) continue;
      for (const [, target = ""] of readFileSync(join(src, file), "utf8").matchAll(/from "(\.[^"]+)"/g)) {
        const to = partOf(normalize(join(dirname(file), target)));
        checked += 1;
        if (to !== part && !allowed[part]?.includes(to)) wrong.push(`${file} -> ${target}`);
      }
    }
    assert.ok(checked > 50);
    assert.deepEqual(wrong, []);
  });

  it("level 3 is what level 2 makes of its expansion", () => {
    const source = app([features.contacts(), features.tasks({ about: "Contact" })]);
    assert.equal(stableStringify(defineFeatureApp(source)), stableStringify(defineCompactApp(expandFeatureApp(source).compact)));
  });

  it("the CRM compiles cleanly and the Go target builds it without errors", () => {
    const compiled = compileToIR(crm);
    assert.ok(compiled.ok);
    assert.deepEqual(compiled.warnings, []);
    const bundle = runGenerators(compiled.ir, [{ generator: goGenerator }]);
    assert.deepEqual(bundle.diagnostics.filter((d) => d.severity === "error"), []);
  });
});

describe("Level 3", () => {
  it("reports a problem found at level 1 in the feature it comes from", () => {
    const found = problems([features.tasks({ about: "Kontact" })]).filter((d) => d.severity === "error");
    assert.ok(found.length > 0);
    assert.ok(found.some((d) => d.path.startsWith("features.tasks.entities.Task.fields.aboutId") && d.expandedPath?.startsWith("entities.Task.fields.aboutId")), JSON.stringify(found));
  });

  it("reports a problem found at level 2 in the feature it comes from", () => {
    const notes = defineFeature({
      name: "notes",
      entities: { Note: { label: "Note", fields: { text: f.string({ label: "Text", maxLength: 10 }) }, access: { read: true } } },
      can: { member: { Note: { reed: true } } as never },
    });
    const found = problems([notes]).find((d) => d.code === "COMPACT_UNKNOWN_VERB");
    assert.equal(found?.path, "features.notes.can.member.Note.reed");
  });

  it("refuses features that collide, are listed twice, or grant what they do not bring", () => {
    const codes = (list: readonly Feature[]) => problems(list).map((d) => d.code);
    assert.ok(codes([features.contacts(), features.contacts()]).includes("FEATURE_LISTED_TWICE"));
    assert.ok(codes([features.contacts(), { ...features.contacts(), name: "people" }]).includes("FEATURE_NAME_COLLISION"));
    assert.ok(codes([features.contacts(), { name: "x", entities: {}, can: { viewer: { Contact: { read: true } } } }]).includes("FEATURE_UNKNOWN_ENTITY"));
  });
});
