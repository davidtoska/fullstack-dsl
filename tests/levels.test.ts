import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path/posix";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { crm } from "../examples/apps/crm/app.ts";
import { goGenerator } from "../examples/generators/go/index.ts";
import { compileToIR, defineCompactApp, defineFeature, defineFeatureApp, expandFeatureApp, f, features, runGenerators, stableStringify, type Feature, type FeatureApp } from "../examples/toolkit/internals.ts";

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
    const within = (file: string) => file.replace(/^(?:src|examples\/toolkit|examples(?=\/generators))\//, "");
    const partOf = (file: string) => Object.keys(allowed).find((part) => file.startsWith(`${part}/`)) ?? file;
    const root = fileURLToPath(new URL("../", import.meta.url));
    const wrong: string[] = [];
    let checked = 0;
    // The types and the code are divided in the same way, and the code may use the types.
    for (const folder of ["src", "examples/toolkit", "examples/generators"]) {
      for (const entry of readdirSync(join(root, folder), { recursive: true, encoding: "utf8" })) {
        const file = `${folder}/${entry.replaceAll("\\", "/")}`;
        const part = partOf(within(file));
        if (!file.endsWith(".ts") || part === within(file) || file.includes("/runtime/")) continue;
        for (const [, target = ""] of readFileSync(join(root, file), "utf8").matchAll(/from "(\.[^"]+)"/g)) {
          const to = normalize(join(dirname(file), target));
          checked += 1;
          // The generators stand outside the package of types, and use it as others do.
          if (part === "generators" && (to === "src/index.ts" || to === "examples/toolkit/index.ts")) continue;
          if (partOf(within(to)) !== part && !allowed[part]?.includes(partOf(within(to)))) wrong.push(`${file} -> ${target}`);
        }
      }
    }
    assert.ok(checked > 50);
    assert.deepEqual(wrong, []);
  });

  it("are types and nothing else in src, which needs nothing from the examples", () => {
    const src = fileURLToPath(new URL("../src/", import.meta.url));
    const files = readdirSync(src, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    const wrong: string[] = [];
    for (const entry of files) {
      const file = join(entry.parentPath.replaceAll("\\", "/"), entry.name);
      if (!file.endsWith(".ts")) wrong.push(file);
      for (const statement of ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest).statements) {
        const typeOnly =
          ts.isInterfaceDeclaration(statement) ||
          ts.isTypeAliasDeclaration(statement) ||
          (ts.isImportDeclaration(statement) && statement.importClause?.isTypeOnly === true) ||
          (ts.isExportDeclaration(statement) && statement.isTypeOnly);
        if (!typeOnly) wrong.push(`${file}: ${ts.SyntaxKind[statement.kind]}`);
        if ((ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) && statement.moduleSpecifier !== undefined && ts.isStringLiteral(statement.moduleSpecifier)) {
          const target = statement.moduleSpecifier.text;
          if (!target.startsWith(".") || !normalize(join(dirname(file), target)).startsWith(normalize(src.replaceAll("\\", "/")))) wrong.push(`${file} -> ${target}`);
        }
      }
    }
    assert.ok(files.length > 10);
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
