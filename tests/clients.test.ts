import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { buildElmClient, buildReactClient, findElm, serveClient } from "../examples/apps/clients.ts";
import { crm } from "../examples/apps/crm/app.ts";
import { supportSystem } from "../examples/apps/support/system.ts";
import { planClient } from "../examples/generators/client/plan.ts";
import { WORDS } from "../examples/generators/client/words.ts";
import { elmGenerator, reactGenerator } from "../examples/generators/index.ts";
import { writeGeneratedFiles } from "../examples/toolkit/compiler/emit.ts";
import { runGenerators, runSystemGenerators } from "../examples/toolkit/compiler/generator.ts";
import { compileToIR } from "../examples/toolkit/compiler/ir.ts";
import { compileSystem } from "../examples/toolkit/compiler/system.ts";

/** The generated browser applications: what they contain, and that their own compilers take them. */

const system = compileSystem(supportSystem);
assert.ok(system.ok);
const single = compileToIR(crm);
assert.ok(single.ok);
const { clients } = system;
const plan = (name: string, locale = "en") => {
  const client = clients[name];
  assert.ok(client);
  return planClient(client.ir, { name, label: client.label, roles: client.roles }, { locale }).plan;
};

const elm = findElm();
const work = mkdtempSync(join(tmpdir(), "fullstack-dsl-clients-"));
after(() => rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

before(() => {
  // What `npm install` would do, without the network.
  symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), join(work, "node_modules"), "junction");
  const runs = [{ generator: elmGenerator }, { generator: reactGenerator }];
  writeGeneratedFiles(runSystemGenerators(system, runs).files, join(work, "support"));
  // Norwegian, for the letters, and far larger.
  writeGeneratedFiles(runGenerators(single.ir, runs.map((run) => ({ ...run, options: { locale: "nb" } }))).files, join(work, "crm"));
});

describe("what a client is given", () => {
  it("is the pages of that client only", () => {
    assert.deepEqual(Object.keys(clients), ["desk", "portal", "lead"]);
    assert.ok(plan("desk").pages.some((page) => page.path === "/tickets/:id/edit"));
    assert.ok(plan("portal").pages.every((page) => page.path.startsWith("/my-tickets")));
    assert.deepEqual(plan("lead").roles, ["admin"]);
    const shown = (name: string) => plan(name).pages.flatMap(({ view }) => (view.kind === "list" ? view.columns : view.kind === "detail" ? view.fields : view.inputs)).map((field) => field.name);
    assert.ok(shown("desk").includes("internalNote") && !shown("portal").includes("internalNote"), "a customer is not shown the internal note");
  });

  it("is in the language that is asked for", () => {
    assert.equal(plan("desk", "nb").title, "Saksbehandling");
    assert.equal(plan("desk", "nb").words, WORDS.nb);
    assert.equal(plan("desk").words, WORDS.en);
    assert.deepEqual(Object.keys(WORDS.nb), Object.keys(WORDS.en));
  });

  it("is reported where something is left out", () => {
    const { diagnostics } = runGenerators(single.ir, [{ generator: elmGenerator }]);
    assert.ok(diagnostics.length > 0);
    assert.ok(diagnostics.every((d) => d.severity === "warning" && d.code.startsWith("CLIENT_")));
  });

  it("is the same every time", () => {
    const files = () => runSystemGenerators(system, [{ generator: elmGenerator }, { generator: reactGenerator }]).files;
    assert.deepEqual(files(), files());
  });
});

const folders = (language: string): string[] => [...Object.keys(clients).map((name) => join(work, "support", language, name)), join(work, "crm", language)];

describe("Elm", { skip: elm === undefined ? "Elm is not installed" : false }, () => {
  it("compiles every client", () => {
    assert.ok(elm);
    for (const dir of folders("elm")) buildElmClient(elm, dir);
  });
});

describe("React", () => {
  it("type checks and bundles every client", async () => {
    await Promise.all(folders("react").map(buildReactClient));
  });

  it("is served with the address of the server", async () => {
    const served = await serveClient(join(work, "support/react/desk"), () => "http://127.0.0.1:1");
    try {
      assert.match(await (await fetch(served.origin)).text(), /<title>Service desk<\/title>/);
      assert.equal(await (await fetch(`${served.origin}/config.js`)).text(), 'window.API_ORIGIN = "http://127.0.0.1:1";\n');
      assert.equal((await fetch(`${served.origin}/../package.json`)).status, 404);
    } finally {
      await served.stop();
    }
  });
});
