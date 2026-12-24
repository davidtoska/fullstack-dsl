import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { IR_VERSION, MANIFEST_FILE, runGenerators, writeGeneratedFiles, type AppIR, type GeneratedFile, type TargetGenerator } from "../examples/toolkit/internals.ts";
import { exampleGenerators } from "../examples/generators/index.ts";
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

  assert.deepEqual(writeGeneratedFiles(files, dir), { written: ["a.txt", "nested/deep/b.txt"], replaced: [], unchanged: [], preserved: [], stale: [], removed: [] });
  assert.equal(read(dir, "nested/deep/b.txt"), "two\n");

  assert.deepEqual(writeGeneratedFiles(files, dir), { written: [], replaced: [], unchanged: ["a.txt", "nested/deep/b.txt"], preserved: [], stale: [], removed: [] });

  const changed: GeneratedFile[] = [{ path: "a.txt", content: "uno\n", mode: "overwrite" }];
  const result = writeGeneratedFiles(changed, dir);
  assert.deepEqual(result.written, ["a.txt"]);
  assert.deepEqual(result.stale, ["nested/deep/b.txt"]);
  assert.equal(read(dir, "a.txt"), "uno\n");
  assert.equal(read(dir, "nested/deep/b.txt"), "two\n", "files no longer generated are not deleted");
});

test("scaffold-once files are created when missing and never overwritten", (t) => {
  const dir = tempDir(t);
  const scaffold: GeneratedFile[] = [{ path: "hooks/custom.ts", content: "// generated stub\n", mode: "scaffoldOnce" }];

  assert.deepEqual(writeGeneratedFiles(scaffold, dir).written, ["hooks/custom.ts"]);

  writeFileSync(join(dir, "hooks/custom.ts"), "// my handwritten code\n", "utf8");
  assert.deepEqual(writeGeneratedFiles(scaffold, dir), { written: [], replaced: [], unchanged: [], preserved: ["hooks/custom.ts"], stale: [], removed: [] });
  assert.equal(read(dir, "hooks/custom.ts"), "// my handwritten code\n");
});

test("a generator cannot write outside the output directory", (t) => {
  const dir = tempDir(t);
  for (const path of ["../escape.txt", "a/../../escape.txt", join(tmpdir(), "absolute-escape.txt"), "."]) {
    assert.throws(() => writeGeneratedFiles([{ path, content: "x", mode: "overwrite" }], dir), /escapes the output directory/, path);
    // Nothing is written when anything is wrong.
    assert.throws(() => writeGeneratedFiles([{ path: "a.txt", content: "x", mode: "overwrite" }, { path, content: "x", mode: "overwrite" }], dir));
  }
  mkdirSync(join(dir, "taken"));
  assert.throws(() => writeGeneratedFiles([{ path: "a.txt", content: "x", mode: "overwrite" }, { path: "taken", content: "x", mode: "overwrite" }], dir), /is a directory/);
  assert.equal(existsSync(join(dir, "a.txt")), false);
});

test("all built-in generators emit distinct files that round-trip through disk", (t) => {
  const dir = tempDir(t);
  const result = runGenerators(
    compile(base),
    ["ir", "sqlite", "openapi"].flatMap((id) => {
      const generator = exampleGenerators[id];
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
  assert.equal(JSON.parse(read(dir, "ir/app.ir.json")).irVersion, IR_VERSION);
});

// ---------------------------------------------------------------------------
// Files that are no longer generated
// ---------------------------------------------------------------------------

const from = (target: string, ...paths: string[]): GeneratedFile[] => paths.map((path) => ({ path, content: `${path}\n`, mode: "overwrite", target }));

test("leftovers are reported until they are gone, and removed only when asked and unedited", (t) => {
  const dir = tempDir(t);
  writeGeneratedFiles([...from("ir", "ir/desk.json", "ir/old/portal.json", "ir/edited.json"), { path: "ir/hook.ts", content: "stub\n", mode: "scaffoldOnce", target: "ir" }], dir);
  writeFileSync(join(dir, "ir/edited.json"), "mine\n");
  writeFileSync(join(dir, "ir/foreign.json"), "never generated\n");

  const now = from("ir", "ir/desk.json");
  assert.deepEqual(writeGeneratedFiles(now, dir).stale, ["ir/edited.json", "ir/old/portal.json"]);
  assert.deepEqual(writeGeneratedFiles(now, dir).stale, ["ir/edited.json", "ir/old/portal.json"], "and again: they are still there");

  // Checked out with other line endings is not edited.
  writeFileSync(join(dir, "ir/old/portal.json"), "ir/old/portal.json\r\n");
  const pruned = writeGeneratedFiles(now, dir, { prune: true });
  assert.deepEqual([pruned.removed, pruned.stale], [["ir/old/portal.json"], ["ir/edited.json"]]);
  assert.equal(existsSync(join(dir, "ir/old")), false, "a folder left empty goes too");
  assert.equal(read(dir, "ir/edited.json"), "mine\n");
  assert.equal(read(dir, "ir/foreign.json"), "never generated\n");
  assert.equal(read(dir, "ir/hook.ts"), "stub\n", "a handwritten file is never a leftover");

  rmSync(join(dir, "ir/edited.json"));
  assert.deepEqual(writeGeneratedFiles(now, dir).stale, []);
  assert.deepEqual(Object.keys((JSON.parse(read(dir, MANIFEST_FILE)) as { files: object }).files), ["ir/desk.json"]);
});

test("files of a target that was not run this time are not leftovers", (t) => {
  const dir = tempDir(t);
  writeGeneratedFiles([...from("ir", "ir.json"), ...from("go", "app/main.go", "app/old.go")], dir);
  assert.deepEqual(writeGeneratedFiles(from("ir", "ir.json"), dir, { prune: true }), { written: [], replaced: [], unchanged: ["ir.json"], preserved: [], stale: [], removed: [] });
  // The first run is still remembered.
  assert.deepEqual(writeGeneratedFiles(from("go", "app/main.go"), dir).stale, ["app/old.go"]);
  // A target that ran and wrote nothing has to be named.
  assert.deepEqual(writeGeneratedFiles([], dir).stale, []);
  assert.deepEqual(writeGeneratedFiles([], dir, { targets: ["ir"] }).stale, ["ir.json"]);
});

test("a file whose name only changes letter case is not deleted as a leftover", (t) => {
  const dir = tempDir(t);
  writeGeneratedFiles(from("ir", "Desk.json"), dir);
  assert.deepEqual(writeGeneratedFiles(from("ir", "desk.json"), dir, { prune: true }).removed, []);
  assert.equal(read(dir, "desk.json"), "desk.json\n");
});

test("other line endings are put right without being called a change", (t) => {
  const dir = tempDir(t);
  const files = from("sqlite", "schema.sql");
  writeGeneratedFiles(files, dir);
  writeFileSync(join(dir, "schema.sql"), "schema.sql\r\n");
  assert.deepEqual(writeGeneratedFiles(files, dir).unchanged, ["schema.sql"]);
  assert.equal(read(dir, "schema.sql"), "schema.sql\n", "the generated application hashes these bytes");
});

test("a manifest that cannot be read stops the run, and one that names files elsewhere is not followed", (t) => {
  const dir = tempDir(t);
  const outside = join(dir, "outside.txt");
  const out = join(dir, "out");
  writeGeneratedFiles(from("ir", "a.txt"), out);
  writeFileSync(outside, "a.txt\n");
  const manifest = JSON.parse(read(out, MANIFEST_FILE)) as { files: Record<string, unknown> };
  writeFileSync(join(out, MANIFEST_FILE), JSON.stringify({ ...manifest, files: { ...manifest.files, "../outside.txt": manifest.files["a.txt"] } }));
  assert.deepEqual(writeGeneratedFiles(from("ir", "b.txt"), out, { prune: true }).removed, ["a.txt"]);
  assert.equal(existsSync(outside), true);

  writeFileSync(join(out, MANIFEST_FILE), "<<<<<<< HEAD");
  assert.throws(() => writeGeneratedFiles(from("ir", "c.txt"), out), /not a manifest/);
  assert.equal(existsSync(join(out, "c.txt")), false);
});

test("a path below a file is refused before anything is written, whoever the file is from", (t) => {
  const dir = tempDir(t);
  writeGeneratedFiles(from("ir", "docs"), dir);
  assert.throws(() => writeGeneratedFiles(from("ir", "a.txt", "docs/deep/page.md"), dir), /"docs\/deep\/page\.md" needs the directory "docs", but there is a file of that name/);
  assert.throws(() => writeGeneratedFiles(from("ir", "a.txt", "both", "both/page.md"), dir), /lies below "both", which is a generated file itself/);
  assert.throws(() => writeGeneratedFiles(from("ir", "a.txt"), join(dir, "docs/out")), /cannot go below .*docs, which is a file/);
  assert.equal(existsSync(join(dir, "a.txt")), false);
});

test("a leftover behind a link out of the folder is not deleted", (t) => {
  const dir = tempDir(t);
  const out = join(dir, "out");
  const elsewhere = join(dir, "elsewhere");
  writeGeneratedFiles(from("ir", "a.txt", "linked/old.txt"), out);
  rmSync(join(out, "linked"), { recursive: true });
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "old.txt"), "linked/old.txt\n");
  symlinkSync(elsewhere, join(out, "linked"), "junction");
  const { removed, stale } = writeGeneratedFiles(from("ir", "a.txt"), out, { prune: true });
  assert.deepEqual([removed, stale], [[], ["linked/old.txt"]]);
  assert.equal(read(elsewhere, "old.txt"), "linked/old.txt\n");

  // The output folder itself may be a link: what is in it is where it says.
  const link = join(dir, "link");
  symlinkSync(out, link, "junction");
  writeGeneratedFiles(from("ir", "a.txt", "b.txt"), link);
  assert.deepEqual(writeGeneratedFiles(from("ir", "a.txt"), link, { prune: true }).removed, ["b.txt"]);
});

test("a file somebody else put where a generated one goes is replaced, and it is said", (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, "mine.txt"), "mine\n");
  writeFileSync(join(dir, "same.txt"), "same.txt\n");
  const first = writeGeneratedFiles(from("ir", "mine.txt", "same.txt", "new.txt"), dir);
  assert.deepEqual([first.written, first.replaced, first.unchanged], [["mine.txt", "new.txt"], ["mine.txt"], ["same.txt"]]);
  // From now on it is ours.
  writeFileSync(join(dir, "mine.txt"), "edited\n");
  const again = writeGeneratedFiles(from("ir", "mine.txt", "same.txt", "new.txt"), dir);
  assert.deepEqual([again.written, again.replaced], [["mine.txt"], []]);
});

// ---------------------------------------------------------------------------
// Running the generators
// ---------------------------------------------------------------------------

const writes = (id: string, ...paths: string[]): TargetGenerator => ({
  id,
  layer: "docs",
  description: id,
  generate: () => ({
    files: paths.map((path) => ({ path, content: id, mode: "overwrite" })),
    diagnostics: [{ severity: "info", code: "SAME", path: "entities.Task", message: "The same thing to say." }],
  }),
});

test("two paths that are one file on some file system are a collision", () => {
  const collide = (...generators: TargetGenerator[]): string[] =>
    runGenerators(compile(base), generators.map((generator) => ({ generator }))).diagnostics.filter((d) => d.code === "GENERATOR_PATH_COLLISION").map((d) => d.path);
  assert.deepEqual(collide(writes("one", "A.txt"), writes("two", "a.txt", "x/../A.txt", "b.txt")), ["a.txt", "x/../A.txt"]);
  assert.deepEqual(collide(writes("one", "ir/Desk.json", "ir/desk.json")), ["ir/desk.json"]);
});

test("what several targets have to say is said once, and files know their target", () => {
  const bundle = runGenerators(compile(base), [{ generator: writes("one", "1.txt") }, { generator: writes("two", "2.txt") }, { generator: writes("none") }]);
  assert.equal(bundle.diagnostics.length, 1);
  assert.deepEqual(bundle.files.map((file) => file.target), ["one", "two"]);
  assert.deepEqual(bundle.targets, ["one", "two", "none"]);
});

test("generators refuse an IR of another version instead of misreading it", () => {
  const { resolved: _resolved, ...old } = compile(base);
  const bundle = runGenerators({ ...old, irVersion: "0.1.0" } as unknown as AppIR, [{ generator: exampleGenerators["sqlite"] as TargetGenerator }]);
  assert.deepEqual([bundle.files.length, bundle.diagnostics.map((d) => [d.severity, d.code])], [0, [["error", "IR_VERSION_UNSUPPORTED"]]]);
});
