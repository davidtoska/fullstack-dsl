import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { helpdeskApp } from "../examples/apps/helpdesk/app.ts";
import { Browser, compileGoApp, errors, findGo, generateGoApp, mainText, startApp, textOf, type RunningApp } from "../examples/apps/helpdesk/harness.ts";
import { goGenerator } from "../examples/generators/go/index.ts";
import { compileToIR, type AppSpec } from "../examples/toolkit/index.ts";
import { discard } from "./suites/api-client.ts";

/** Running a generated application: settings, health, log, limits and backup. tests/go/ops_test.go has the rest. */

describe("what is generated for running the application", () => {
  const files = (spec: AppSpec): Map<string, string> => {
    const compiled = compileToIR(spec);
    assert.ok(compiled.ok);
    return new Map(goGenerator.generate(compiled.ir).files.map((file) => [file.path, file.content]));
  };

  test("a container image, and how to deploy, back up and upgrade", () => {
    const app = files(helpdeskApp);
    const docker = app.get("app/Dockerfile") ?? "";
    for (const part of ["CGO_ENABLED=0", "nonroot", "APP_ADDR=0.0.0.0:8080", "--chown=nonroot:nonroot /out/data /data"]) assert.ok(docker.includes(part), part);
    assert.match(app.get("app/.dockerignore") ?? "", /^\*\.db$/m);
    const readme = app.get("app/README.md") ?? "";
    for (const part of ["APP_PUBLIC_URL", "APP_TRUSTED_PROXIES", "APP_SETUP_TOKEN", "One process per database file", "### Backup and restore", "mkdir -p backups\n./app -db app.db backup backups/", "### Upgrading", "-allow-data-loss", "/readyz"]) assert.ok(readme.includes(part), part);
    // Every flag the program takes is in the table.
    for (const [, flag] of (app.get("app/config.go") ?? "").matchAll(/flags\.\w+Var\(&[\w.]+, "([a-z-]+)"/g)) {
      if (flag !== "version") assert.ok(readme.includes(`| \`-${flag}\` | \`APP_${flag?.toUpperCase().replaceAll("-", "_")}\` |`), `-${flag} is documented`);
    }
  });

  test("the time zone of the specification is the default", () => {
    const app = files({ ...helpdeskApp, i18n: { ...helpdeskApp.i18n, defaultTimezone: "Europe/Oslo" } } as AppSpec);
    assert.equal(JSON.parse(app.get("app/app.model.json") ?? "").timezone, "Europe/Oslo");
    assert.match(app.get("app/README.md") ?? "", /`Europe\/Oslo`, from the specification/);
  });

  test("a route where health checks are answered is refused", () => {
    const ui = helpdeskApp.ui;
    const spec = { ...helpdeskApp, ui: { ...ui, routes: { ...ui.routes, teams: { ...ui.routes.teams, path: "/healthz" } } } } as unknown as AppSpec;
    const compiled = compileToIR(spec);
    assert.ok(compiled.ok);
    const output = goGenerator.generate(compiled.ir);
    assert.deepEqual((output.diagnostics ?? []).filter((d) => d.severity === "error").map((d) => d.code), ["GO_ROUTE_RESERVED"]);
  });
});

const go = findGo();

describe("a generated application in operation", { skip: go === undefined ? "Go is not installed" : false }, () => {
  const admin = { workspace: "Acme", name: "Ada", email: "ada@acme.example", password: "a-long-enough-password" };
  let dir = "";
  let binary = "";
  let database = "";
  let app: RunningApp;
  let tab: Browser;
  const run = (...args: string[]) => spawnSync(binary, args, { encoding: "utf8" });

  before(async () => {
    assert.ok(go);
    dir = mkdtempSync(join(tmpdir(), "fullstack-dsl-ops-"));
    binary = compileGoApp(go, generateGoApp(helpdeskApp, dir, { locale: "nb" }).dir);
    database = join(dir, "app.db");
    app = await startApp(binary, database, undefined, ["-log-format", "json", "-timezone", "Asia/Kolkata"]);
    tab = new Browser(app.origin);
    const home = await tab.post("/signup", admin);
    assert.equal(home.path, "/tickets", errors(home).join(" "));
  });
  after(async () => {
    await app?.stop();
    discard(dir);
  });

  /** The log line for a request, once it is there: it is written after the answer. */
  const lineOf = async (id: string): Promise<Record<string, unknown>> => {
    for (let i = 0; i < 50; i++) {
      const line = app.log().split("\n").find((text) => text.includes(id));
      if (line !== undefined) return JSON.parse(line);
      await new Promise((done) => setTimeout(done, 20));
    }
    throw new Error(`nothing is logged for ${id}:\n${app.log()}`);
  };

  test("health checks need no session and are not logged", async () => {
    for (const path of ["/healthz", "/readyz"]) {
      const answer = await fetch(new URL(path, app.origin));
      assert.deepEqual([answer.status, (await answer.text()).trim()], [200, "ok"]);
    }
    assert.ok(!app.log().includes("healthz") && !app.log().includes("readyz"));
  });

  test("every request has an id and a line, with the route and never what was asked for", async () => {
    const cookie = `helpdesk_session=${tab.cookie("helpdesk_session")}`;
    const page = await fetch(new URL("/tickets?q=hemmelig", app.origin), { headers: { cookie } });
    const line = await lineOf(page.headers.get("x-request-id") ?? "missing");
    assert.deepEqual([line["msg"], line["method"], line["route"], line["status"]], ["request", "GET", "/tickets", 200]);
    assert.match(String(line["user"]), /^[0-9a-f-]{36}$/);
    assert.match(String(line["tenant"]), /^[0-9a-f-]{36}$/);

    const missing = await fetch(new URL("/api/tickets/ola-nordmann", app.origin), { headers: { cookie, "x-request-id": "from-the-proxy-1" } });
    assert.equal(missing.headers.get("x-request-id"), "from-the-proxy-1");
    assert.equal(((await missing.json()) as { requestId: string }).requestId, "from-the-proxy-1");
    assert.equal((await lineOf("from-the-proxy-1"))["route"], "/api/tickets/{id}");

    const invented = await fetch(new URL("/tickets", app.origin), { headers: { cookie, "x-request-id": 'x" injected=1' } });
    assert.match(invented.headers.get("x-request-id") ?? "", /^[A-Z2-7]{20,}$/);
    for (const secret of ["hemmelig", "ola-nordmann", admin.email, "injected"]) assert.ok(!app.log().includes(secret), secret);
  });

  test("a form is read within bounds, and says so in the application's language", async () => {
    const post = (body: string, type: string) => fetch(new URL("/login", app.origin), { method: "POST", body, headers: { "content-type": type } });
    const form = "application/x-www-form-urlencoded";
    for (const [answer, status, says] of [
      [await post(`email=${"a".repeat(1 << 20)}`, form), 413, "Det som ble sendt, er for stort."],
      [await post("--x\r\n", "multipart/form-data; boundary=x"), 415, "Denne siden tar bare imot vanlige skjemaer."],
      [await post("email=a", "text/plain"), 415, "Denne siden tar bare imot vanlige skjemaer."],
      [await post("email=%zz", form), 400, "Skjemaet kunne ikke leses."],
    ] as const) {
      assert.equal(answer.status, status);
      assert.ok(textOf(await answer.text()).includes(says), says);
    }
    // Without a length up front, the limit is found while reading.
    const chunked = await new Promise<number>((done, failed) => {
      const r = request(new URL("/login", app.origin), { method: "POST", headers: { "content-type": form } }, (res) => {
        res.resume();
        done(res.statusCode ?? 0);
      });
      r.on("error", failed);
      r.write(`email=${"a".repeat(600_000)}`);
      r.end("a".repeat(600_000));
    });
    assert.equal(chunked, 413);
    assert.equal((await tab.post("/teams/new", { name: "Fortsatt i drift" })).status, 200);
  });

  test("times are shown in the chosen zone", async () => {
    const page = await tab.get("/customers/new");
    assert.equal(page.status, 200);
    await tab.post("/customers/new", { name: "Kari", email: "kari@kunde.example" });
    const { value } = /<option value="(?<value>[0-9a-f-]{36})"/.exec((await tab.get("/tickets/new")).html)?.groups ?? {};
    const list = await tab.post("/tickets/new", { subject: "Klokka", customerId: value, priority: "low" });
    const shown = [0, 60_000].map((late) => new Intl.DateTimeFormat("nb", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" }).format(Date.now() - late));
    assert.ok(shown.some((time) => mainText(list).includes(time)), `${shown.join(" or ")} in ${mainText(list)}`);
  });

  test("a backup of the running application is complete, checked, and starts", async () => {
    const copy = join(dir, "copy.db");
    const made = run("-db", database, "backup", copy);
    assert.equal(made.status, 0, made.stderr);
    const again = run("-db", database, "backup", copy);
    assert.equal(again.status, 1);
    assert.match(again.stderr, /already exists/);

    // Behind a proxy with HTTPS: cookies are secure, and browsers are told to stay.
    const restored = await startApp(binary, copy, undefined, ["-public-url", "https://desk.example.com"]);
    try {
      const signedIn = await fetch(new URL("/login", restored.origin), {
        method: "POST",
        redirect: "manual",
        body: new URLSearchParams({ email: admin.email, password: admin.password }),
        headers: { origin: "https://desk.example.com", "sec-fetch-site": "same-origin" },
      });
      assert.equal(signedIn.status, 303);
      assert.match(signedIn.headers.get("set-cookie") ?? "", /; Secure/);
      assert.equal(signedIn.headers.get("strict-transport-security"), "max-age=31536000");
    } finally {
      await restored.stop();
    }
  });

  test("without HTTPS, cookies work locally and the log warns when it looks like production", async () => {
    const answer = await fetch(new URL("/login", app.origin), { headers: { "x-forwarded-proto": "https" } });
    assert.equal(answer.headers.get("strict-transport-security"), null);
    assert.equal((await fetch(new URL("/login", app.origin), { headers: { "x-forwarded-proto": "https" } })).status, 200);
    assert.equal(app.log().split("cookies are not marked Secure").length, 2, "said once");
  });

  test("the version, a mistake, and commands on a database that is not there", () => {
    assert.match(run("-version").stdout, /^Kundeservice 0\.1\.0 \(schema [0-9a-f]{12}, go1\./);
    const missing = join(dir, "missing.db");
    for (const command of [["backup", "x"], ["migrate"], ["reset-password", "a@b.example"]]) {
      const failed = run("-db", missing, ...command);
      assert.equal(failed.status, 1);
      assert.match(failed.stderr, /there is no database to work on/);
    }
    assert.ok(!existsSync(missing));
    assert.match(run("-db", database, "frobnicate").stderr, /there is no command "frobnicate"/);
    assert.match(run("-timezone", "Norway/Oslo").stderr, /is not a time zone/);
    assert.ok(readFileSync(database).length > 0);
  });

  test("SIGTERM stops it in good order", { skip: process.platform === "win32" ? "Windows has no SIGTERM; TestStoppingLetsRequestsFinish covers the rest" : false }, async () => {
    const other = await startApp(binary, join(dir, "stop.db"));
    await other.stop(); // sends SIGTERM
    assert.match(other.log(), /stopping/);
  });
});
