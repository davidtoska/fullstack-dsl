import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { runGenerators, runSystemGenerators } from "../examples/toolkit/compiler/generator.ts";
import { compileToIR } from "../examples/toolkit/compiler/ir.ts";
import { compileSystem } from "../examples/toolkit/compiler/system.ts";
import { formatDiagnostics, type Diagnostic } from "../examples/toolkit/core/diagnostics.ts";
import { compactAppShape, compactEntityShape, compactRolesShape, compactSystemShape, extensionShape } from "../examples/toolkit/dsl/level-2-compact/shapes.ts";
import { featureAppShape, featureChangesShape, featureSystemShape } from "../examples/toolkit/dsl/level-3-features/shapes.ts";
import { exampleGenerators } from "../examples/generators/index.ts";
import { asyncDsl, dto, e, ENTITY_TRAITS, f, features, op, t, view, type AppSpec, type SystemSpec } from "../examples/toolkit/internals.ts";
import type { ObjectNode } from "../examples/toolkit/core/shape.ts";

/**
 * The documentation says what is true: its examples are compiled, its links
 * lead somewhere, and what can be written in a specification, and what can be
 * reported about it, is all described.
 *
 * A code block is an example to be compiled when it is marked "ts complete".
 * It is then a module of its own. When its default export is a specification,
 * every target must take it without an error or a warning. The Elm and React
 * clients are examples that say what they leave out, so there it is no error.
 */

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (file: string): string => readFileSync(join(root, file), "utf8").replaceAll("\r\n", "\n");
const guides = readdirSync(join(root, "docs")).filter((name) => name.endsWith(".md")).map((name) => `docs/${name}`);
const pages = ["README.md", "AGENTS.md", "CHANGELOG.md", "llms.txt", "examples/toolkit/dsl/README.md", ...guides];

/** The page without its code blocks, which hold no links or headings. */
const prose = (text: string): string => text.replace(/^```[\s\S]*?^```$/gm, "");

// ---------------------------------------------------------------------------
// Examples
// ---------------------------------------------------------------------------

interface Example {
  /** `docs/level-2.md:41`, the line the code starts at. */
  readonly at: string;
  readonly code: string;
  readonly file: string;
}

const examples: Example[] = pages.flatMap((page) => {
  const text = read(page);
  return [...text.matchAll(/^```ts complete\n([\s\S]*?)^```$/gm)].map((match, i) => {
    const line = text.slice(0, match.index).split("\n").length + 1;
    return { at: `${page}:${line}`, code: match[1] ?? "", file: `${basename(page).replace(/\W/g, "-")}-${i + 1}.ts` };
  });
});

describe("examples in the documentation", () => {
  const work = mkdtempSync(join(tmpdir(), "fullstack-dsl-docs-"));
  const entry = { "fullstack-dsl": join(root, "src/index.ts"), "fullstack-dsl-toolkit": join(root, "examples/toolkit/index.ts"), "fullstack-dsl-toolkit/generators": join(root, "examples/generators/index.ts") };

  before(() => {
    mkdirSync(join(work, "types"));
    writeFileSync(join(work, "package.json"), '{ "type": "module" }');
    for (const { file, code } of examples) {
      writeFileSync(join(work, "types", file), code);
      // The library is not installed here, so its name is replaced by where it is.
      writeFileSync(join(work, file), code.replace(/from "(fullstack-dsl(?:-toolkit(?:\/generators)?)?)"/g, (_, name: keyof typeof entry) => `from "${pathToFileURL(entry[name]).href}"`));
    }
  });
  after(() => rmSync(work, { recursive: true, force: true }));

  it("pass the type checker", () => {
    const { config } = ts.readConfigFile(join(root, "tsconfig.json"), ts.sys.readFile) as { config: { compilerOptions: object } };
    const { options } = ts.convertCompilerOptionsFromJson({ ...config.compilerOptions, types: ["node"], typeRoots: [join(root, "node_modules/@types")], paths: Object.fromEntries(Object.entries(entry).map(([name, file]) => [name, [file]])) }, root);
    const program = ts.createProgram(examples.map(({ file }) => join(work, "types", file)), options);
    const problems = ts.getPreEmitDiagnostics(program).map((problem) => {
      const example = examples.find(({ file }) => basename(problem.file?.fileName ?? "") === file);
      const line = problem.file !== undefined ? problem.file.getLineAndCharacterOfPosition(problem.start ?? 0).line + 1 : 0;
      return `${example?.at ?? problem.file?.fileName ?? ""} (line ${line} of it): ${ts.flattenDiagnosticMessageText(problem.messageText, "\n")}`;
    });
    assert.deepEqual(problems, []);
  });

  for (const { at, file } of examples) {
    it(`${at} compiles`, async () => {
      const { default: spec } = (await import(pathToFileURL(join(work, file)).href)) as { default?: AppSpec | SystemSpec };
      if (spec === undefined || !("entities" in spec || "clients" in spec)) return;
      const runs = Object.values(exampleGenerators).map((generator) => ({ generator }));
      let found: readonly Diagnostic[];
      if ("clients" in spec) {
        const compiled = compileSystem(spec);
        found = compiled.ok ? [...compiled.warnings, ...runSystemGenerators(compiled, runs).diagnostics] : compiled.diagnostics;
      } else {
        const compiled = compileToIR(spec);
        found = compiled.ok ? [...compiled.warnings, ...runGenerators(compiled.ir, runs).diagnostics] : compiled.diagnostics;
      }
      const problems = found.filter(({ severity, code }) => severity === "error" || (severity === "warning" && !code.startsWith("CLIENT_")));
      assert.equal(problems.length, 0, formatDiagnostics(problems));
    });
  }
});

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

/** The names GitHub gives the headings of a page. */
function anchors(text: string): Set<string> {
  const found = new Set<string>();
  for (const [, heading = ""] of prose(text).matchAll(/^#{1,6} (.+)$/gm)) {
    const name = heading.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").toLowerCase().replace(/[^\p{L}\p{N}\-_ ]/gu, "").replaceAll(" ", "-");
    let unique = name;
    for (let i = 1; found.has(unique); i++) unique = `${name}-${i}`;
    found.add(unique);
  }
  return found;
}

const REPOSITORY = "https://github.com/davidtoska/fullstack-dsl/blob/main/";

it("every link within the repository leads somewhere", () => {
  const broken = pages.flatMap((page) =>
    [...prose(read(page)).matchAll(/\]\(([^)\s]+)\)/g)].flatMap(([, link = ""]) => {
      // What is not packed is linked to by its address on the web, which is a file here.
      if (link.startsWith(REPOSITORY)) return existsSync(join(root, link.slice(REPOSITORY.length).split("#")[0] ?? "")) ? [] : [`${page}: ${link}`];
      if (/^[a-z]+:/.test(link)) return [];
      const [path = "", anchor] = link.split("#");
      const target = path === "" ? join(root, page) : resolve(root, dirname(page), path);
      if (!existsSync(target)) return [`${page}: ${link}`];
      return anchor !== undefined && !(statSync(target).isFile() && anchors(read(relative(root, target))).has(anchor)) ? [`${page}: ${link}`] : [];
    }),
  );
  assert.deepEqual(broken, []);
});

it("every guide is linked from the README", () => {
  const readme = read("README.md");
  assert.deepEqual(guides.filter((guide) => !readme.includes(`(${guide}`)), []);
});

// ---------------------------------------------------------------------------
// Completeness
// ---------------------------------------------------------------------------

describe("diagnostics", () => {
  const sources = ["src", "examples/toolkit", "examples/generators"]
    .flatMap((dir) => readdirSync(join(root, dir), { recursive: true, encoding: "utf8" }).map((name) => `${dir}/${name}`))
    .filter((name) => name.endsWith(".ts"))
    .map(read);
  // Looks like a code, but is one of Node's, or an example of a name an author chooses.
  const other = new Set(["ERR_MODULE_NOT_FOUND", "ERR_UNKNOWN_FILE_EXTENSION", "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX", "END_BEFORE_START"]);
  const codes = new Set(["USAGE", ...sources.flatMap((text) => [...text.matchAll(/"([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)"/g)].map((match) => match[1] ?? ""))].filter((code) => !other.has(code)));
  const rows = [...read("docs/diagnostics.md").matchAll(/^\| `([A-Z0-9_]+)` \| ([a-z, ]+) \| (.+) \|$/gm)];

  it("are all described, once, and nothing else is", () => {
    assert.deepEqual(rows.map((row) => row[1]).sort(), [...codes].sort());
  });

  it("have the severity that is written", () => {
    const wrong = rows.flatMap(([, code = "", severity = ""]) => {
      const used = sources.flatMap((text) => [...text.matchAll(new RegExp(`\\b(error|warning|info|unsupported)\\(\\s*"${code}"`, "g"))].map((match) => (match[1] === "unsupported" ? "warning" : (match[1] ?? ""))));
      const missing = [...new Set(used)].filter((how) => !severity.split(", ").includes(how));
      return missing.map((how) => `${code}: ${how}`);
    });
    assert.deepEqual(wrong, []);
  });
});

describe("everything that can be written is described", () => {
  const all = guides.map(read).join("\n");
  const named = (text: string, name: string): boolean => new RegExp(`(?<![\\w.])${name.replaceAll(".", "\\.")}(?!\\w)`).test(text);
  const missing = (text: string, names: readonly string[]): string[] => names.filter((name) => !named(text, name));
  const under = (prefix: string, keys: object): string[] => Object.keys(keys).map((key) => `${prefix}.${key}`);

  it("the builders", () => {
    assert.deepEqual(missing(read("docs/fields.md"), [...under("f", f), ...under("t", t)]), []);
    assert.deepEqual(missing(all, [...under("e", e), ...under("e.ctx", e.ctx), ...under("op", op), ...under("view", view), ...under("dto", dto), ...under("asyncDsl", asyncDsl)]), []);
  });

  it("the traits and the catalogue", () => {
    assert.deepEqual(missing(read("docs/fields.md"), ENTITY_TRAITS.map((trait) => `\`${trait}\``.slice(1, -1))), []);
    assert.deepEqual(missing(read("docs/level-3.md"), under("features", features)), []);
  });

  it("the properties of levels 2 and 3", () => {
    const parts = (node: ObjectNode): string[] => [...Object.keys(node.required), ...Object.keys(node.optional)];
    /** The object that a part of a shape describes, through the record or list it stands in. */
    const inside = (node: unknown): ObjectNode => {
      const at = node as ObjectNode | { readonly type: "record"; readonly of: unknown } | { readonly type: "list"; readonly item: unknown };
      return at.type === "record" ? inside(at.of) : at.type === "list" ? inside(at.item) : at;
    };
    const quoted = (page: string, node: ObjectNode): string[] => parts(node).filter((name) => !new RegExp(`\`[^\`\\n]*\\b${name}\\b[^\`\\n]*\``).test(read(page)));
    const client = (system: ObjectNode): ObjectNode => inside(system.required["clients"]);

    for (const node of [compactAppShape, compactEntityShape, inside(compactRolesShape), inside(compactEntityShape.optional["lifecycle"]), extensionShape as ObjectNode]) assert.deepEqual(quoted("docs/level-2.md", node), []);
    for (const node of [featureAppShape, inside(featureAppShape.required["features"]), featureChangesShape, inside(featureChangesShape.optional["entities"])]) assert.deepEqual(quoted("docs/level-3.md", node).filter((name) => name !== "problems"), []);
    for (const node of [client(compactSystemShape), client(featureSystemShape)]) assert.deepEqual(quoted("docs/systems.md", node), []);
  });

  it("the options of the command line and of the generated application", () => {
    const readme = read("README.md");
    const options = [...read("examples/toolkit/cli.ts").matchAll(/^ {2}(\w+): \{ type: "(?:string|boolean)" \}/gm)].map((match) => `--${match[1]}`);
    assert.ok(options.length > 10);
    assert.deepEqual(options.filter((option) => !readme.includes(option)), []);
    const flags = [...read("examples/generators/go/runtime/config.go").matchAll(/flags\.\w+Var\([^"]+"([a-z-]+)"/g)].map((match) => `-${match[1]}`);
    assert.ok(flags.length > 8);
    const production = read("docs/production.md");
    assert.deepEqual(flags.filter((flag) => !production.includes(`\`${flag}\``)), []);
  });
});

it("llms.txt is short enough to be read whole", () => {
  // About 3,000 tokens: a guide that costs more is one that is skipped.
  const size = read("llms.txt").length;
  assert.ok(size <= 11_000, `llms.txt has ${size} characters`);
});
