import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { runGenerators, writeGeneratedFiles, type GeneratedFile } from "../src/index.ts";
import { builtinGenerators } from "../src/generators/index.ts";
import { base, compile } from "./helpers.ts";

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "fullstack-dsl-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const read = (dir: string, path: string): string => readFileSync(join(dir, path), "utf8");

test("generated files are written, and left untouched when nothing changed", (t) => {
  const dir = tempDir(t);
  const files: GeneratedFile[] = [
    { path: "a.txt", content: "one\n", mode: "overwrite" },
    { path: "nested/deep/b.txt", content: "two\n", mode: "overwrite" },
  ];

  assert.deepEqual(writeGeneratedFiles(files, dir), { written: ["a.txt", "nested/deep/b.txt"], unchanged: [], preserved: [] });
  assert.equal(read(dir, "nested/deep/b.txt"), "two\n");

  assert.deepEqual(writeGeneratedFiles(files, dir), { written: [], unchanged: ["a.txt", "nested/deep/b.txt"], preserved: [] });

  const changed: GeneratedFile[] = [{ path: "a.txt", content: "uno\n", mode: "overwrite" }];
  assert.deepEqual(writeGeneratedFiles(changed, dir).written, ["a.txt"]);
  assert.equal(read(dir, "a.txt"), "uno\n");
  assert.equal(read(dir, "nested/deep/b.txt"), "two\n", "files no longer generated are not deleted");
});

test("scaffold-once files are created when missing and never overwritten", (t) => {
  const dir = tempDir(t);
  const scaffold: GeneratedFile[] = [{ path: "hooks/custom.ts", content: "// generated stub\n", mode: "scaffoldOnce" }];

  assert.deepEqual(writeGeneratedFiles(scaffold, dir).written, ["hooks/custom.ts"]);

  writeFileSync(join(dir, "hooks/custom.ts"), "// my handwritten code\n", "utf8");
  assert.deepEqual(writeGeneratedFiles(scaffold, dir), { written: [], unchanged: [], preserved: ["hooks/custom.ts"] });
  assert.equal(read(dir, "hooks/custom.ts"), "// my handwritten code\n");
});

test("a generator cannot write outside the output directory", (t) => {
  const dir = tempDir(t);
  for (const path of ["../escape.txt", "a/../../escape.txt", join(tmpdir(), "absolute-escape.txt"), "."]) {
    assert.throws(() => writeGeneratedFiles([{ path, content: "x", mode: "overwrite" }], dir), /escapes the output directory/, path);
  }
});

test("all built-in generators emit distinct files that round-trip through disk", (t) => {
  const dir = tempDir(t);
  const result = runGenerators(
    compile(base),
    ["ir", "sqlite", "openapi"].flatMap((id) => {
      const generator = builtinGenerators[id];
      return generator ? [{ generator }] : [];
    }),
  );
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(
    result.files.map((f) => f.path),
    [
      "ir/app.ir.json",
      "database/sqlite/schema.sql",
      "database/sqlite/schema.snapshot.json",
      "contract/openapi.json",
    ],
  );

  const first = writeGeneratedFiles(result.files, dir);
  assert.equal(first.written.length, 4);
  assert.equal(writeGeneratedFiles(result.files, dir).unchanged.length, 4);
  assert.equal(JSON.parse(read(dir, "ir/app.ir.json")).irVersion, "0.2.0");
});
