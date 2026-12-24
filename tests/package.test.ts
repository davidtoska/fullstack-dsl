import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, normalize } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * The library as others get it: built, packed and installed in a folder that
 * knows nothing of this repository. Built into a temporary folder, so dist/
 * is not touched.
 */

const root = fileURLToPath(new URL("../", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "fullstack-dsl-package-"));
const source = join(work, "package");
const consumer = join(work, "consumer");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string; private?: boolean; bin: Record<string, string>; files: string[] };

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
/** Paths in the packed library, with forward slashes. */
let packed: string[] = [];

before(async () => {
  await must(root, process.execPath, [tsc, "-p", "tsconfig.build.json", "--outDir", join(source, "dist")]);
  await must(root, process.execPath, ["scripts/copy-assets.mjs", join(source, "dist")]);
  for (const name of ["package.json", "README.md", ...manifest.files.filter((entry) => !/dist\//.test(entry))]) {
    if (existsSync(join(root, name))) cpSync(join(root, name), join(source, name), { recursive: true });
  }
  mkdirSync(consumer);
  writeFileSync(join(consumer, "package.json"), '{ "name": "consumer", "private": true, "type": "module" }\n');
  await must(source, "npm", ["pack", "--ignore-scripts", "--silent", "--pack-destination", ".."], true);
  await must(consumer, "npm", ["install", `../fullstack-dsl-${manifest.version}.tgz`, "--offline", "--ignore-scripts", "--no-audit", "--no-fund"], true);
  const installed = join(consumer, "node_modules/fullstack-dsl");
  packed = readdirSync(installed, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(installed.length + 1).replaceAll("\\", "/"));
});
after(() => rmSync(work, { recursive: true, force: true }));

describe("the package", () => {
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
      for (const [, target = ""] of readFileSync(join(consumer, "node_modules/fullstack-dsl", file), "utf8").matchAll(/(?:from|import)\s*\(?"(\.[^"]+)"/g)) {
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
    const pages = packed.filter((name) => /^[^/]+\.md$|^docs\/.*\.md$|^llms\.txt$/.test(name));
    const links = pages.flatMap((page) => [...readFileSync(join(consumer, "node_modules/fullstack-dsl", page), "utf8").matchAll(/\]\((?![a-z]+:|#)([^)\s#]+)/g)].map(([, link = ""]) => [page, link] as const));
    assert.ok(links.length > 50, "the links were found");
    const missing = links.filter(([page, link]) => {
      const to = normalize(join(dirname(page), link)).replaceAll("\\", "/").replace(/\/$/, "");
      return !known.has(to) && !packed.some((file) => file.startsWith(`${to}/`));
    });
    assert.deepEqual(missing, []);
  });

  it("has the Go runtime, file by file", () => {
    const runtime = join(root, "examples/generators/go/runtime");
    const files = readdirSync(runtime, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    assert.ok(files.length > 10);
    for (const entry of files) {
      const path = join(entry.parentPath, entry.name).slice(runtime.length + 1).replaceAll("\\", "/");
      assert.ok(packed.includes(`dist/generators/go/runtime/${path}`), path);
    }
  });

  it("has no examples, tests, sources or source maps", () => {
    assert.deepEqual(packed.filter((file) => /(?:^|\/)(?:examples|tests|scripts|src)\/|\.map$|(?<!\.d)\.ts$/.test(file)), []);
  });

  it("works for a consumer: types, both entry points, and the command", async () => {
    writeFileSync(
      join(consumer, "app.ts"),
      'import { compileToIR, defineFeatureApp, features, runGenerators, type AppSpec } from "fullstack-dsl";\nimport { goGenerator } from "fullstack-dsl/generators";\n\nexport const app: AppSpec = defineFeatureApp({ id: "crm", name: "CRM", tenants: "many", features: [features.contacts()] });\n\nconst compiled = compileToIR(app);\nif (!compiled.ok) throw new Error("does not compile");\nif (runGenerators(compiled.ir, [{ generator: goGenerator }]).files.length === 0) throw new Error("no files");\n',
    );
    await must(consumer, process.execPath, [tsc, "--noEmit", "--strict", "--module", "nodenext", "--target", "es2023", "--exactOptionalPropertyTypes", "app.ts"]);
    const command = join("node_modules", ".bin", "fullstack-dsl");
    await must(consumer, command, ["app.ts", "--targets", "ir,sqlite,openapi,go"], true);
    for (const file of ["ir/app.ir.json", "contract/openapi.json", "database/sqlite/schema.sql", "app/main.go", "app/app.model.json"]) assert.ok(existsSync(join(consumer, "generated", file)), file);
  });
});

describe("fullstack-dsl init", () => {
  const variants = ["3", "2"].flatMap((level) => ["many", "one"].flatMap((tenants) => [false, true].map((system) => ({ level, tenants, system }))));

  it("writes an application of every kind that passes its own check", async () => {
    const cli = join(source, "dist/cli.js");
    const scaffold = async ({ level, tenants, system }: (typeof variants)[number]): Promise<void> => {
      const dir = join(work, `my-app-${level}-${tenants}${system ? "-system" : ""}`);
      const told = await must(work, process.execPath, [cli, "init", basename(dir), "--level", level, "--tenants", tenants, ...(system ? ["--system"] : [])]);
      assert.match(told, /npm install[^]*npm run check/);
      assert.deepEqual(readdirSync(dir).sort(), [".gitignore", "AGENTS.md", "app.ts", "package.json", "tsconfig.json"]);

      const own = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { dependencies: Record<string, string>; scripts: Record<string, string> };
      const reference = own.dependencies["fullstack-dsl"] ?? "";
      if (manifest.private === true) assert.ok(existsSync(join(reference.replace(/^file:/, ""), "package.json")), `${reference} leads to the package`);
      else assert.equal(reference, `^${manifest.version}`);

      // What `npm install` would do, without the network.
      mkdirSync(join(dir, "node_modules"));
      symlinkSync(source, join(dir, "node_modules/fullstack-dsl"), "junction");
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
