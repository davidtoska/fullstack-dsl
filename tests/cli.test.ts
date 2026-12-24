import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/** The command line as a user meets it: a process with arguments, two streams and an exit code. */

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "fullstack-dsl-cli-"));
const links = ["src", "examples"].map((name) => join(dir, "library", name));
after(() => {
  // The links first, so that what they lead to is never within reach.
  for (const link of links) unlinkSync(link);
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});
// By link, because a specification elsewhere on Windows may be on another drive than the library.
mkdirSync(join(dir, "library"));
for (const link of links) symlinkSync(join(root, basename(link)), link, "junction");
const GENERATORS = ["--generators", join(root, "examples/generators/index.ts")];
writeFileSync(join(dir, "package.json"), '{ "type": "module" }');

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

const cli = (...args: string[]): Promise<Run> =>
  new Promise((done) => {
    execFile(process.execPath, [join(root, "examples/toolkit/cli.ts"), ...(args[0] === "init" ? [] : GENERATORS), ...args], { cwd: dir, encoding: "utf8", maxBuffer: 1 << 26 }, (failure, stdout, stderr) => done({ code: failure === null ? 0 : Number(failure.code), stdout, stderr }));
  });

/* eslint-disable @typescript-eslint/no-explicit-any -- the document is read as a consumer would */
const report = async (...args: string[]): Promise<{ code: number; document: any; stderr: string }> => {
  const { code, stdout, stderr } = await cli(...args, "--json");
  return { code, document: JSON.parse(stdout), stderr };
};

const write = (name: string, content: string): string => {
  writeFileSync(join(dir, name), content);
  return name;
};

const compact = (entity: string, more = ""): string => `import { defineCompactApp, f } from "./library/examples/toolkit/index.ts";

export default defineCompactApp({
  app: { id: "shop", name: "Shop", version: "0.1.0" },
  tenancy: "sharedSchema",
  entities: {
    ${entity}: { label: "Thing", pluralLabel: "Things", fields: { name: f.string({ label: "Name", required: true }) }, access: { read: true, write: true }, list: ["name"], form: ["name"] },
  },
  roles: { ${more === "no admin" ? 'member: { label: "Member", can: {} }' : 'admin: { label: "Administrator", admin: true }'} },
});
`;

/** Nothing Node says about itself, and nothing from inside the library. */
const noStack = (text: string): void => assert.doesNotMatch(text, /^\s+at |node:internal|Node\.js v/m);

describe("checking and generating", { concurrency: 4 }, () => {
  const good = write("good.ts", compact("Product"));

  it("writes files, and says so on stdout only", async () => {
    const first = await cli(good, "--out", "out-text");
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /Compiled "shop"/);
    assert.match(first.stdout, /wrote {6}contract\/openapi\.json/);
    assert.equal(existsSync(join(dir, "out-text/ir/app.ir.json")), true);
    assert.match((await cli(good, "--out", "out-text")).stdout, /unchanged {2}contract\/openapi\.json/);
  });

  it("says what it did in one JSON document", async () => {
    const { code, document } = await report(good, "--out", "out-json", "--targets", "sqlite,sqlite");
    assert.equal(code, 0);
    assert.equal(document.version, 1);
    assert.equal(document.ok, true);
    assert.equal(document.stage, "write");
    assert.equal(document.spec, join(dir, good));
    assert.deepEqual(document.app, { id: "shop", level: 2 });
    assert.match(document.contentHash, /^[0-9a-f]{64}$/);
    assert.deepEqual(document.targets, ["sqlite"], "a target named twice is one target");
    assert.deepEqual(document.files.written, ["database/sqlite/schema.sql", "database/sqlite/schema.snapshot.json"]);
    assert.deepEqual(document.files.stale, []);
  });

  it("deletes what is no longer generated only when asked to", async () => {
    await cli(good, "--out", "out-prune", "--targets", "ir");
    const stale = "ir/old.ir.json";
    writeFileSync(join(dir, "out-prune", stale), "old\n");
    const manifest = join(dir, "out-prune/.fullstack-dsl.json");
    const known = JSON.parse(readFileSync(manifest, "utf8"));
    known.files[stale] = { target: "ir", sha256: "edited since" };
    writeFileSync(manifest, JSON.stringify(known));

    assert.match((await cli(good, "--out", "out-prune", "--targets", "ir")).stdout, /stale {6}ir\/old\.ir\.json \(no longer generated; --prune deletes it\)/);
    assert.match((await cli(good, "--out", "out-prune", "--targets", "ir", "--prune")).stdout, /edited by hand, so it was not deleted/);
    // sha256 of "old\n"
    known.files[stale].sha256 = "01d09d19c2139a46aebfb577780d123d7396e97201bc7ead210a2ebff8239dee";
    writeFileSync(manifest, JSON.stringify(known));
    const { document } = await report(good, "--out", "out-prune", "--targets", "ir", "--prune");
    assert.deepEqual(document.files.removed, [stale]);
    assert.equal(existsSync(join(dir, "out-prune", stale)), false);
  });

  it("checks what the targets can build, without writing", async () => {
    const plain = await cli(good, "--check");
    assert.equal(plain.code, 0);
    assert.match(plain.stdout, /Checked for ir, openapi, sqlite: .*Nothing was written\.\nNot checked for elm, go, react;/);
    assert.equal(existsSync(join(dir, "generated")), false);

    const { code, document } = await report(write("no-admin.ts", compact("Product", "no admin")), "--check", "--targets", "go");
    assert.equal(code, 1);
    assert.equal(document.ok, false);
    assert.equal(document.stage, "generate");
    assert.ok(document.diagnostics.some((d: any) => d.code === "GO_NO_ADMIN_ROLE" && d.severity === "error"));
    assert.equal("files" in document, false);

    const text = await cli("no-admin.ts", "--check", "--targets", "go");
    assert.equal(text.code, 1);
    assert.match(text.stderr, /GO_NO_ADMIN_ROLE[^]*1 error\(s\); nothing was written\./);
    assert.doesNotMatch(text.stdout, /GO_NO_ADMIN_ROLE/, "problems go to stderr");
  });

  it("says how to keep an entity whose address the target has taken", async () => {
    const { code, document } = await report(write("reserved.ts", compact("Setting")), "--check", "--targets", "go");
    assert.equal(code, 1);
    const { hint } = document.diagnostics.find((d: any) => d.code === "GO_ROUTE_RESERVED");
    assert.match(hint, /path: "\/app\/settings"/);
    const moved = write("moved.ts", compact("Setting").replace('list: ["name"]', 'path: "/app/settings", list: ["name"]'));
    assert.equal((await cli(moved, "--check", "--targets", "go")).code, 0);
  });

  it("reports errors in the specification at the place they were written", async () => {
    write("bad.ts", compact("Product").replace('list: ["name"]', 'list: ["nmae" as "name"]'));
    const { code, document } = await report("bad.ts", "--check");
    assert.equal(code, 1);
    assert.equal(document.stage, "compile");
    assert.equal(document.app.id, "shop");
    const [problem] = document.diagnostics;
    assert.equal(problem.severity, "error");
    assert.match(problem.path, /^entities\.Product\.list/);
    assert.equal(typeof problem.message, "string");
  });

  it("takes a system, and prints only problems with --quiet", async () => {
    const { document } = await report(join(root, "examples/apps/crm/system.ts"), "--check", "--targets", "ir,go");
    assert.deepEqual(document.app, { id: "crm", level: 3, clients: ["office", "field"] });
    const quiet = await cli(good, "--check", "--quiet", "--targets", "ir");
    assert.deepEqual(quiet, { code: 0, stdout: "", stderr: "" });
  });

  it("says which files it took the place of", async () => {
    mkdirSync(join(dir, "out-mine/ir"), { recursive: true });
    write("out-mine/ir/app.ir.json", "mine\n");
    const { stdout } = await cli(good, "--out", "out-mine", "--targets", "ir");
    assert.match(stdout, /replaced {3}ir\/app\.ir\.json \(there was a file here/);
    write("out-mine/below", "a file");
    const { document } = await report(good, "--out", "out-mine", "--targets", "ir");
    assert.deepEqual(document.files.replaced, []);
  });

  it("reports a folder it needs where there is a file", async () => {
    mkdirSync(join(dir, "out-below"));
    write("out-below/database", "a file");
    const { code, document } = await report(good, "--out", "out-below", "--targets", "ir,sqlite");
    assert.deepEqual([code, document.diagnostics[0].code], [2, "WRITE_FAILED"]);
    assert.match(document.diagnostics[0].message, /needs the directory "database"/);
    assert.equal(existsSync(join(dir, "out-below/ir")), false);
  });

  it("reports an output folder it cannot use as such", async () => {
    write("occupied", "a file");
    const { code, document } = await report(good, "--out", "occupied/below");
    assert.equal(code, 2);
    assert.equal(document.stage, "write");
    assert.equal(document.diagnostics[0].code, "WRITE_FAILED");
  });
});

describe("printing the level below", { concurrency: 4 }, () => {
  const crm = join(root, "examples/apps/crm/app.ts");

  it("shows level 3 as level 2, and either as level 1", async () => {
    const [level2, level1, system] = await Promise.all([cli(crm, "--print", "compact"), cli(crm, "--print", "spec"), cli(join(root, "examples/apps/crm/system.ts"), "--print", "compact")]);
    assert.equal(level2.code, 0, level2.stderr);
    const app = JSON.parse(level2.stdout);
    assert.deepEqual(Object.keys(app.entities), ["Contact", "Organization", "Deal", "Task", "Note"]);
    assert.deepEqual(app.entities.Contact.list, ["name", "organizationId", "email", "phone"]);
    assert.ok("ContactRead" in JSON.parse(level1.stdout).dtos);
    assert.deepEqual(Object.keys(JSON.parse(system.stdout).clients.field.screens), ["Task"]);
  });

  it("is itself a specification at that level", async () => {
    const { stdout } = await cli(crm, "--print", "compact");
    write("lowered.ts", `import { defineCompactApp } from "./library/examples/toolkit/index.ts";\nexport default defineCompactApp(${stdout.trim()} as never);\n`);
    const [before, lowered] = await Promise.all([report(crm, "--check"), report("lowered.ts", "--check")]);
    assert.equal(lowered.document.contentHash, before.document.contentHash);
  });

  it("has nothing between level 1 and itself", async () => {
    const { code, stdout, stderr } = await cli(join(root, "examples/apps/invoicing/app.ts"), "--print", "compact");
    assert.deepEqual([code, stdout], [2, ""]);
    assert.match(stderr, /written at level 1[^]*--print spec/);
  });
});

describe("a specification that cannot be loaded", { concurrency: 4 }, () => {
  const cases: readonly (readonly [what: string, source: string, place: string, message: RegExp])[] = [
    ["an error of syntax", "export const a = 1;\nconst b = = 2;\n", ":2:11", /Expression expected/],
    ["TypeScript that is more than types", "\nenum X { A }\n", ":2:1", /enum is not supported/],
    ["a name declared twice", "const b = 2;\nconst b = 3;\n", ":2:7", /already been declared/],
    ["an import that has no such name", 'import { nope } from "./library/examples/toolkit/index.ts";\n', ":1:10", /does not provide an export named 'nope'/],
    ["an import of nothing", '\nimport { nope } from "./missing.ts";\n', ":2:22", /Cannot find module/],
    ["a package that is not installed", 'import { nope } from "not-installed";\n', ":1:22", /Cannot find package 'not-installed'/],
    ["an error of its own", "const a: any = undefined;\n\nexport default a.b;\n", ":3:18", /TypeError: Cannot read properties of undefined/],
    ["an error thrown later", 'setTimeout(() => { throw new Error("late"); }, 1);\nawait new Promise((go) => setTimeout(go, 1000));\n', ":1:26", /late/],
    ["something thrown that is no error", 'throw "text";\n', "", /text/],
    ["a module that ends the process", 'console.log("bye");\nprocess.exit(0);\n', "", /ended the process/],
  ];
  cases.forEach(([what, source, place, message], i) =>
    it(`${what}: names the line`, async () => {
      const name = write(`broken-${i}.ts`, source);
      const [text, { code, document }] = await Promise.all([cli(name, "--check"), report(name, "--check")]);
      assert.equal(text.code, 3, text.stderr);
      assert.ok(text.stderr.includes(`[ERROR SPEC_LOAD_FAILED] ${name}${place}: `), text.stderr);
      assert.match(text.stderr, message);
      noStack(text.stderr);
      assert.equal(code, 3);
      assert.equal(document.stage, "load");
      assert.equal(document.diagnostics.length, 1);
      assert.equal(document.diagnostics[0].file, join(dir, name));
      if (place !== "") assert.equal(document.diagnostics[0].line, Number(place.split(":")[1]));
    }),
  );

  it("an error inside a define function: names the author's line, not the library's", async () => {
    // Something no checking of what was given can foresee: an object that throws when it is looked at.
    write("throws.ts", 'import { defineCompactApp } from "./library/examples/toolkit/index.ts";\n\nconst mine = () => { throw new Error("mine"); }; const app = new Proxy({}, { get: mine, has: mine, ownKeys: mine });\nexport default defineCompactApp(app as never);\n');
    const { code, document } = await report("throws.ts", "--check");
    assert.equal(code, 3);
    assert.equal(document.diagnostics[0].path, "throws.ts:3:28");
    const debug = await cli("throws.ts", "--check", "--debug");
    assert.match(debug.stderr, /^\s+at /m, "--debug shows the stack");
  });

  it("a project of the other kind of modules: says what to write in package.json", async () => {
    mkdirSync(join(dir, "commonjs"));
    write("commonjs/package.json", '{ "type": "commonjs" }');
    write("commonjs/app.ts", 'import { basename, join } from "node:path";\nexport default join;\n');
    const { code, document } = await report("commonjs/app.ts", "--check");
    assert.deepEqual([code, document.diagnostics[0].code], [3, "SPEC_LOAD_FAILED"]);
    assert.match(document.diagnostics[0].hint, /"type": "module"/);
  });

  it("no file, a folder, JSON, or nothing exported: says what to do", async () => {
    mkdirSync(join(dir, "folder"), { recursive: true });
    write("spec.json", "{}");
    write("empty.ts", "export const a = 1;\n");
    write("two.ts", `${compact("Product").replace("export default", "export const one =")}export const two = one;\n`);
    const [missing, folder, asJson, empty, two, wrong, chosen] = await Promise.all([
      report("missing.ts"),
      report("folder"),
      report("spec.json"),
      report("empty.ts"),
      report("two.ts"),
      report("two.ts", "--export", "three"),
      report("two.ts", "--export", "two", "--check"),
    ]);
    const found = [missing, folder, asJson, empty, two, wrong].map(({ code, document }) => [code, document.diagnostics[0].code]);
    assert.deepEqual(found, [
      [3, "SPEC_NOT_FOUND"],
      [3, "SPEC_NOT_FOUND"],
      [3, "SPEC_IS_JSON"],
      [3, "SPEC_NOT_EXPORTED"],
      [3, "SPEC_NOT_EXPORTED"],
      [3, "SPEC_NOT_EXPORTED"],
    ]);
    assert.match(asJson.document.diagnostics[0].message, /TypeScript module/);
    assert.match(two.document.diagnostics[0].hint, /--export.*one, two/);
    assert.equal(chosen.code, 0);
  });

  it("keeps what the module logs out of the document", async () => {
    write("noisy.ts", `console.log("noise");\n${compact("Product")}process.stdout.write("more");\n`);
    const { document, stderr } = await report("noisy.ts", "--check");
    assert.equal(document.ok, true);
    assert.match(stderr, /noise[^]*more/);
  });
});

describe("types", () => {
  it("are checked on request, with the TypeScript of the specification's project", async () => {
    write("typed.ts", compact("Product").replace('form: ["name"]', 'form: ["nmae"]'));
    const without = await report("typed.ts", "--check", "--typecheck");
    assert.deepEqual([without.code, without.document.diagnostics[0].code], [2, "TYPESCRIPT_NOT_FOUND"]);

    mkdirSync(join(dir, "node_modules"), { recursive: true });
    symlinkSync(join(root, "node_modules/typescript"), join(dir, "node_modules/typescript"), "junction");
    symlinkSync(join(root, "node_modules/@types"), join(dir, "node_modules/@types"), "junction");
    const [wrong, right] = await Promise.all([report("typed.ts", "--check", "--typecheck"), report("good.ts", "--check", "--typecheck")]);
    assert.deepEqual([wrong.code, wrong.document.stage], [1, "compile"]);
    const [problem] = wrong.document.diagnostics;
    assert.equal(problem.code, "TYPE_ERROR");
    assert.equal(problem.file, join(dir, "typed.ts"));
    assert.equal(problem.line, 7);
    assert.match(problem.path, /^typed\.ts:7:\d+$/);
    assert.match(problem.message, /^TS\d+: /);
    assert.deepEqual([right.code, right.document.diagnostics], [0, []]);
  });

  it("do not hide what the compiler says of the same mistakes, and nothing is written", async () => {
    write("misspelt.ts", compact("Product").replace('form: ["name"]', 'frm: ["name"]'));
    write("only-types.ts", `${compact("Product")}const count: number = "one" as string;\nvoid count;\n`);
    write("not-loaded.ts", 'const count: number = "one" as string;\nthrow new Error("stopped");\nexport default count;\n');
    const [both, types, unloaded, printed] = await Promise.all([
      report("misspelt.ts", "--typecheck", "--out", "out-types"),
      report("only-types.ts", "--typecheck", "--out", "out-types"),
      report("not-loaded.ts", "--check", "--typecheck"),
      cli("only-types.ts", "--typecheck", "--print", "spec"),
    ]);
    const codes = ({ document }: { document: any }): string[] => [...new Set<string>(document.diagnostics.map((d: any) => d.code))];
    assert.deepEqual([both.code, both.document.ok, codes(both)], [1, false, ["TYPE_ERROR", "UNKNOWN_PROPERTY"]]);
    assert.match(both.document.diagnostics.find((d: any) => d.code === "UNKNOWN_PROPERTY").hint, /Did you mean "form"/);
    assert.deepEqual([types.code, types.document.stage, codes(types), "files" in types.document], [1, "typecheck", ["TYPE_ERROR"], false]);
    assert.deepEqual([unloaded.code, unloaded.document.stage, codes(unloaded)], [1, "load", ["TYPE_ERROR", "SPEC_LOAD_FAILED"]]);
    assert.equal(printed.code, 1);
    assert.equal(JSON.parse(printed.stdout).app.id, "shop");
    assert.match(printed.stderr, /1 error\(s\); nothing was written/);
    assert.equal(existsSync(join(dir, "out-types")), false);
  });
});

describe("usage", { concurrency: 4 }, () => {
  it("mistakes are one message and exit code 2", async () => {
    const wrong: readonly (readonly [args: readonly string[], message: RegExp])[] = [
      [[], /Usage: fullstack-dsl[^]*Name the module/],
      [["good.ts", "--bogus"], /Unknown option '--bogus'\./],
      [["good.ts", "--chek"], /Did you mean --check\?/],
      [["good.ts", "--out"], /'--out <value>' argument missing/],
      [["good.ts", "--out", ""], /names no folder/],
      [["good.ts", "bad.ts", "--check"], /Unexpected argument "bad\.ts"/],
      [["good.ts", "--targets", ""], /names no target/],
      [["good.ts", "--targets", "toString"], /Unknown target "toString"\.[^]*Available: ir, elm, go, openapi, react, sqlite/],
      [["good.ts", "--print", "ir"], /--print takes compact or spec, not "ir"/],
      [["good.ts", "--level", "2"], /an option of init only/],
      [["init"], /init needs the folder/],
      [["init", "x", "--check"], /not an option of init/],
      [["init", "x", "--level", "1"], /--level takes 3 or 2/],
    ];
    await Promise.all(
      wrong.map(async ([args, message]) => {
        const { code, stdout, stderr } = await cli(...args);
        assert.deepEqual([code, stdout], [2, ""], args.join(" "));
        assert.match(stderr, message);
        noStack(stderr);
      }),
    );
    const { code, document } = await report("good.ts", "--bogus");
    assert.deepEqual([code, document.stage, document.diagnostics[0].code], [2, "usage", "USAGE"]);
  });

  it("the help names every option and exit code", async () => {
    const { code, stdout } = await cli("--help");
    assert.equal(code, 0);
    for (const text of ["--check", "--typecheck", "--json", "--prune", "--print", "--quiet", "--debug", "--export", "--tenants", "--system", "0  no errors", "4  internal error"]) assert.ok(stdout.includes(text), text);
  });

  it("init keeps the letters of the name, and what must not be shared out of version control", async () => {
    const { code } = await report("init", "Ås & Ærø by", "--level", "2");
    assert.equal(code, 0);
    const made = readFileSync(join(dir, "Ås & Ærø by/app.ts"), "utf8");
    assert.match(made, /app: \{ id: "as-aero-by", name: "Ås Ærø By"/);
    const ignored = readFileSync(join(dir, "Ås & Ærø by/.gitignore"), "utf8").split("\n");
    for (const line of ["*.db", "*.bak", "generated/app/app"]) assert.ok(ignored.includes(line), line);
  });

  it("init does not write over anything", async () => {
    mkdirSync(join(dir, "mine"));
    write("mine/app.ts", "mine");
    const { code, document } = await report("init", "mine");
    assert.deepEqual([code, document.stage, document.diagnostics[0].code], [2, "init", "INIT_WOULD_OVERWRITE"]);
    assert.deepEqual(readdirSync(join(dir, "mine")), ["app.ts"]);
  });
});
