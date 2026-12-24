import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, normalize } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * The two packages as others get them: built, packed and installed in a folder
 * that knows nothing of this repository. Built into a temporary folder, so the
 * dist/ folders are not touched. `fullstack-dsl` is the types, and
 * `fullstack-dsl-toolkit` the code that uses them.
 */

const root = fileURLToPath(new URL("../", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "fullstack-dsl-package-"));
const source = join(work, "package");
const types = join(work, "types");
const consumer = join(work, "consumer");
const manifest = JSON.parse(readFileSync(join(root, "examples/package.json"), "utf8")) as { version: string; private?: boolean; bin: Record<string, string>; files: string[] };
const typesManifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };

interface Run {
  readonly code: number;
  readonly output: string;
}

/** Through a shell for what is a script on Windows, as npm is. The arguments are then plain names. */
function run(cwd: string, command: string, args: readonly string[], shell = false): Promise<Run> {
  return new Promise((done) => {
    execFile(shell ? [command, ...args].join(" ") : command, shell ? [] : args, { cwd, encoding: "utf8", shell, maxBuffer: 1 << 26 }, (failure, stdout, stderr) => done({ code: failure === null ? 0 : typeof failure.code === "number" ? failure.code : -1, output: `${stdout}${stderr}` }));
  });
}

async function must(...args: Parameters<typeof run>): Promise<string> {
  const { code, output } = await run(...args);
  assert.equal(code, 0, `${args[1]} ${args[2].join(" ")}\n${output}`);
  return output;
}

const tsc = join(root, "node_modules/typescript/bin/tsc");
/** Paths in the packed toolkit, and in the packed types, with forward slashes. */
let packed: string[] = [];
let packedTypes: string[] = [];

before(async () => {
  await Promise.all([
    must(root, process.execPath, [tsc, "-p", "examples/tsconfig.build.json", "--outDir", join(source, "dist")]),
    must(root, process.execPath, [tsc, "-p", "tsconfig.build.json", "--outDir", join(types, "dist")]),
  ]);
  await must(root, process.execPath, ["scripts/copy-assets.mjs", join(source, "dist")]);
  cpSync(join(root, "examples/package.json"), join(source, "package.json"));
  for (const name of ["package.json", "README.md", "CHANGELOG.md"]) cpSync(join(root, name), join(types, name));
  mkdirSync(consumer);
  writeFileSync(join(consumer, "package.json"), '{ "name": "consumer", "private": true, "type": "module" }\n');
  await Promise.all([source, types].map((dir) => must(dir, "npm", ["pack", "--ignore-scripts", "--silent", "--pack-destination", ".."], true)));
  await must(consumer, "npm", ["install", `../fullstack-dsl-toolkit-${manifest.version}.tgz`, `../fullstack-dsl-${typesManifest.version}.tgz`, "--offline", "--ignore-scripts", "--no-audit", "--no-fund"], true);
  const filesOf = (name: string): string[] => {
    const installed = join(consumer, "node_modules", name);
    return readdirSync(installed, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name).slice(installed.length + 1).replaceAll("\\", "/"));
  };
  packed = filesOf("fullstack-dsl-toolkit");
  packedTypes = filesOf("fullstack-dsl");
});
after(() => rmSync(work, { recursive: true, force: true }));

describe("the package of types", () => {
  it("has declarations and nothing that runs", () => {
    assert.ok(packedTypes.length > 10);
    assert.deepEqual(packedTypes.filter((file) => !file.endsWith(".d.ts")).sort(), ["CHANGELOG.md", "README.md", "package.json"]);
  });

  it("is enough to write a generator, and to describe a specification", async () => {
    writeFileSync(
      join(consumer, "types.ts"),
      'import type { AppIR, AppSpec, CompactApp, FeatureApp, TargetGenerator } from "fullstack-dsl";\n\nexport const count: TargetGenerator = { id: "count", layer: "docs", description: "Counts.", generate: (ir: AppIR) => ({ files: [{ path: "count.txt", content: String(Object.keys(ir.spec.entities).length), mode: "overwrite" }] }) };\nexport type Levels = [AppSpec, CompactApp, FeatureApp];\n// @ts-expect-error a layer that is none\nexport const wrong: TargetGenerator = { ...count, layer: "nothing" };\n',
    );
    await must(consumer, process.execPath, [tsc, "--noEmit", "--strict", "--module", "nodenext", "--target", "es2023", "--exactOptionalPropertyTypes", "types.ts"]);
  });
});

describe("the package of the toolkit", () => {
  it("has everything it says it has, and everything its own files import", () => {
    for (const entry of manifest.files.filter((name) => !name.startsWith("!"))) {
      // What is written beside the code is packed as soon as it is there.
      if (!entry.startsWith("dist/") && !existsSync(join(root, entry))) continue;
      const prefix = entry.replace(/\*$/, "");
      assert.ok(packed.some((file) => file === entry || file.startsWith(prefix.endsWith(".") ? prefix : `${prefix}/`)), `"${entry}" in package.json names nothing`);
    }
    const known = new Set(packed);
    let checked = 0;
    for (const file of packed.filter((name) => name.endsWith(".js") || name.endsWith(".d.ts"))) {
      for (const [, statement, called] of readFileSync(join(consumer, "node_modules/fullstack-dsl-toolkit", file), "utf8").matchAll(/^(?:import|export)\b[^;`"]*?(?:\bfrom )?"(\.{1,2}\/[^"]+)"|\bimport\("(\.[^"]+)"\)/gm)) {
        // Statements and calls only: a generator also has imports in the text it writes.
        const target = statement ?? called ?? "";
        // A declaration may keep the .ts of the source; TypeScript reads it as the declaration beside it.
        const to = normalize(join(dirname(file), target)).replaceAll("\\", "/");
        assert.ok(known.has(to) || known.has(to.replace(/\.ts$/, ".d.ts")), `${file} imports ${target}`);
        checked += 1;
      }
    }
    assert.ok(checked > 100, "the imports were found");
  });

  it("has everything its documents link to", () => {
    const known = new Set(packed);
    const pages = packed.filter((name) => /^dist\/(?:[^/]+\.md|docs\/.*\.md|llms\.txt)$/.test(name));
    const links = pages.flatMap((page) => [...readFileSync(join(consumer, "node_modules/fullstack-dsl-toolkit", page), "utf8").matchAll(/\]\((?![a-z]+:|#)([^)\s#]+)/g)].map(([, link = ""]) => [page, link] as const));
    assert.ok(links.length > 50, "the links were found");
    const missing = links.filter(([page, link]) => {
      const to = normalize(join(dirname(page), link)).replaceAll("\\", "/").replace(/\/$/, "");
      return !known.has(to) && !packed.some((file) => file.startsWith(`${to}/`));
    });
    assert.deepEqual(missing, []);
  });

  it("has what the generators copy, file by file", () => {
    const generators = join(root, "examples/generators");
    const files = readdirSync(generators, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name).slice(generators.length + 1).replaceAll("\\", "/"))
      .filter((path) => path.includes("/runtime/") || path.endsWith(".css"));
    assert.ok(files.length > 20);
    for (const path of files) assert.ok(packed.includes(`dist/examples/generators/${path}`), path);
  });

  it("has no applications, tests, sources or source maps", () => {
    assert.deepEqual(packed.filter((file) => !file.includes("/runtime/") && /(?:^|\/)(?:apps|tests|scripts)\/|\.map$|(?<!\.d)\.ts$/.test(file)), []);
  });

  it("works for a consumer: types, both entry points, and the command", async () => {
    writeFileSync(
      join(consumer, "app.ts"),
      'import { compileToIR, defineFeatureApp, features, runGenerators, type AppSpec } from "fullstack-dsl-toolkit";\nimport { elmGenerator, goGenerator, reactGenerator } from "fullstack-dsl-toolkit/generators";\n\nexport const app: AppSpec = defineFeatureApp({ id: "crm", name: "CRM", tenants: "many", features: [features.contacts()] });\n\nconst compiled = compileToIR(app);\nif (!compiled.ok) throw new Error("does not compile");\nif (runGenerators(compiled.ir, [{ generator: goGenerator }, { generator: elmGenerator }, { generator: reactGenerator }]).files.length === 0) throw new Error("no files");\n',
    );
    await must(consumer, process.execPath, [tsc, "--noEmit", "--strict", "--module", "nodenext", "--target", "es2023", "--exactOptionalPropertyTypes", "app.ts"]);
    const command = join("node_modules", ".bin", "fullstack-dsl");
    await must(consumer, command, ["app.ts", "--generators", "fullstack-dsl-toolkit/generators", "--targets", "ir,sqlite,openapi,go,elm,react"], true);
    for (const file of ["ir/app.ir.json", "contract/openapi.json", "database/sqlite/schema.sql", "app/main.go", "app/app.model.json", "elm/src/App.elm", "react/src/main.tsx", "react/style.css"]) assert.ok(existsSync(join(consumer, "generated", file)), file);
  });
});

describe("fullstack-dsl init", () => {
  const variants = ["3", "2"].flatMap((level) => ["many", "one"].flatMap((tenants) => [false, true].map((system) => ({ level, tenants, system }))));

  it("writes an application of every kind that passes its own check", async () => {
    const cli = join(source, "dist/examples/toolkit/cli.js");
    const scaffold = async ({ level, tenants, system }: (typeof variants)[number]): Promise<void> => {
      const dir = join(work, `my-app-${level}-${tenants}${system ? "-system" : ""}`);
      const told = await must(work, process.execPath, [cli, "init", basename(dir), "--level", level, "--tenants", tenants, ...(system ? ["--system"] : [])]);
      assert.match(told, /npm install[^]*npm run check/);
      assert.deepEqual(readdirSync(dir).sort(), [".gitignore", "AGENTS.md", "app.ts", "package.json", "tsconfig.json"]);

      const own = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { dependencies: Record<string, string>; scripts: Record<string, string> };
      const reference = own.dependencies["fullstack-dsl-toolkit"] ?? "";
      if (manifest.private === true) assert.ok(existsSync(join(reference.replace(/^file:/, ""), "package.json")), `${reference} leads to the package`);
      else assert.equal(reference, `^${manifest.version}`);

      // What `npm install` would do, without the network.
      mkdirSync(join(dir, "node_modules"));
      symlinkSync(source, join(dir, "node_modules/fullstack-dsl-toolkit"), "junction");
      symlinkSync(join(root, "node_modules/typescript"), join(dir, "node_modules/typescript"), "junction");
      await must(dir, process.execPath, [tsc]);
      const [program, ...args] = (own.scripts["check"] ?? "").split(" ");
      assert.equal(program, "fullstack-dsl");
      const { code, output } = await run(dir, process.execPath, [cli, ...args, "--json"]);
      const { diagnostics, app } = JSON.parse(output);
      assert.deepEqual({ code, diagnostics, level: app.level, clients: app.clients?.length }, { code: 0, diagnostics: [], level: Number(level), clients: system ? 2 : undefined });
      assert.deepEqual(readdirSync(dir).includes("generated"), false);
    };
    // Two at a time: each runs the TypeScript compiler twice.
    const waiting = [...variants];
    await Promise.all([1, 2].map(async () => {
      for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) await scaffold(next);
    }));
  });
});
