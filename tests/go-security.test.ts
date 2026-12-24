import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { goGenerator } from "../examples/generators/go/index.ts";
import { helpdeskApp } from "../examples/apps/helpdesk/app.ts";
import { Browser, compileGoApp, errors, findGo, generateGoApp, hidden, links, startApp, type Page, type RunningApp } from "../examples/apps/helpdesk/harness.ts";
import type { AppSpec } from "../examples/toolkit/index.ts";
import { compile } from "./helpers.ts";
import { Client, contractOf, discard, type Json } from "./suites/api-client.ts";

/**
 * What strangers can do to a generated application: guess passwords, keep it
 * busy, lead people astray, or be the first to find it.
 */

const go = findGo();
const skip = go === undefined ? "Go is not installed" : false;

const PASSWORD = "a-long-enough-password";
const ADA = "ada@first.example";

const security = (more: Partial<AppSpec["security"]>): AppSpec => ({ ...helpdeskApp, security: { ...helpdeskApp.security, ...more } });
/** An installation nobody can sign up for, where each user gets a burst of requests and then a few a minute. */
const closed = security({ tenancy: { ...helpdeskApp.security.tenancy, allowSelfServiceSignup: false }, defaultRateLimit: { requestsPerMinute: 6, burst: 12 } });

test("a security setting that is not enforced is reported, and one that is enforced is not", () => {
  const reported = (spec: AppSpec): [string, string][] => (goGenerator.generate(compile(spec)).diagnostics ?? []).filter((d) => d.code === "GO_SECURITY_SETTING_NOT_ENFORCED").map((d) => [d.severity, d.path]);
  const permissions = helpdeskApp.security.permissions;
  assert.deepEqual(
    reported(
      security({
        authSchemes: [{ kind: "sessionCookie", ttlMinutes: 60, requireMfaForAdmins: true }],
        passwordPolicy: { minLength: 10, requireMfa: true },
        audit: { enabled: true, retentionDays: 30 },
        permissions: { ...permissions, "ticket.close": { ...permissions["ticket.close"]!, requireDualApproval: true } },
      }),
    ),
    [
      ["warning", "security.passwordPolicy.requireMfa"],
      ["warning", "security.authSchemes"],
      ["warning", "security.audit.retentionDays"],
      ["warning", "security.permissions.ticket.close"],
    ],
  );
  assert.deepEqual(reported(security({ passwordPolicy: { minLength: 10, requireMfa: false }, audit: { enabled: true, redactPrivacyLevels: ["pii"] }, defaultRateLimit: { requestsPerMinute: 60 } })), []);
});

describe("strangers at the door of a generated application", { skip }, () => {
  let dir = "";
  let binary = "";
  let app: RunningApp;
  const running: RunningApp[] = [];
  let databases = 0;
  /** The same program on a database of its own. */
  const start = async (...flags: string[]): Promise<RunningApp> => {
    const started = await startApp(binary, join(dir, `${++databases}.db`), undefined, flags);
    running.push(started);
    return started;
  };
  const signUp = (origin: string, email = ADA): Promise<Page> => new Browser(origin).post("/signup", { workspace: "W", name: "Ada", email, password: PASSWORD });

  before(
    async () => {
      assert.ok(go);
      dir = mkdtempSync(join(tmpdir(), "fullstack-dsl-security-"));
      binary = compileGoApp(go, generateGoApp(helpdeskApp, dir).dir);
      app = await start();
      assert.equal((await signUp(app.origin)).status, 200);
    },
    { timeout: 600_000 },
  );
  after(async () => {
    for (const each of running) await each.stop();
    discard(dir);
  });

  const attempt = (origin: string, email: string, password: string, forwarded?: string): Promise<Response> =>
    fetch(new URL("/login", origin), {
      method: "POST",
      redirect: "manual",
      headers: forwarded !== undefined ? { "x-forwarded-for": forwarded } : {},
      body: new URLSearchParams({ email, password }),
    });

  test("where to go after signing in is a page of this site, or it is ignored", async () => {
    const kept = async (next: string): Promise<string | undefined> => hidden(await new Browser(app.origin).get(`/login?next=${encodeURIComponent(next)}`), "next");
    for (const next of ["/\t/evil.example/x", "/\n/evil.example", "/\r/evil.example", "\t//evil.example", "/\0/evil.example", "/\x7f/evil.example", "//evil.example", "///evil.example", "/\\evil.example", "/tickets\\..", "https://evil.example", "https:/evil.example", "javascript:alert(1)", "tickets", ""]) {
      assert.equal(await kept(next), "", JSON.stringify(next));
    }
    for (const next of ["/tickets", "/tickets?q=a%20b&page=2", "/%09/evil.example", "/%2F/evil.example"]) {
      assert.equal(await kept(next), next);
      assert.equal(new URL(next, app.origin).origin, app.origin);
    }
  });

  test("of many guesses at once only the first few are looked at, and the answer says when to come back", async () => {
    const guesses = await Promise.all(Array.from({ length: 40 }, (_, i) => attempt(app.origin, "guessed@first.example", `guess-${i}`)));
    assert.equal(guesses.filter((r) => r.status === 401).length, 8);
    const held = guesses.filter((r) => r.status === 429);
    assert.equal(held.length, 32);
    const wait = Number(held[0]?.headers.get("retry-after"));
    assert.ok(wait > 500 && wait <= 601, `${wait} seconds`);
  });

  test("an address that is none is refused like any other, and leaves nothing behind", async () => {
    for (let i = 0; i < 12; i++) assert.equal((await attempt(app.origin, "x".repeat(100_000), "whatever")).status, 401);
  });

  test("behind a proxy that is trusted, guessing from one address does not lock out another", async () => {
    const proxied = await start("-trusted-proxies", "127.0.0.1");
    await signUp(proxied.origin);
    // What the client itself wrote in the header stands before what the proxy added, and is not believed.
    for (let i = 0; i < 8; i++) assert.equal((await attempt(proxied.origin, ADA, "wrong", `198.51.100.${i}, 203.0.113.9`)).status, 401);
    assert.equal((await attempt(proxied.origin, ADA, PASSWORD, "198.51.100.77, 203.0.113.9")).status, 429);
    assert.equal((await attempt(proxied.origin, ADA, PASSWORD, "203.0.113.10")).status, 303);
    // An IPv6 network is one origin, however many addresses it has.
    for (let i = 0; i < 8; i++) await attempt(proxied.origin, "six@first.example", "wrong", `2001:db8:1:2::${i + 1}`);
    assert.equal((await attempt(proxied.origin, "six@first.example", "wrong", "2001:db8:1:2:ffff::1")).status, 429);
    assert.equal((await attempt(proxied.origin, "six@first.example", "wrong", "2001:db8:1:3::1")).status, 401);
  });

  test("trying one password on many accounts is held back too, but never everyone behind an unknown proxy", async () => {
    const spray = (origin: string, forwarded?: string): Promise<number[]> => Promise.all(Array.from({ length: 104 }, (_, i) => attempt(origin, `user${i}@many.example`, "Summer2026!", forwarded).then((r) => r.status)));
    const direct = await start();
    const answers = await spray(direct.origin);
    // The server may also have been too busy for some of them, which is not a guess that was answered.
    assert.ok(answers.filter((s) => s === 401).length <= 100);
    assert.ok(answers.includes(429), String(new Set(answers)));

    const behind = await start();
    assert.ok(!(await spray(behind.origin, "203.0.113.9")).includes(429));
    assert.equal(behind.log().split("not in -trusted-proxies").length, 2, "said once");
  });

  test("a crowd signing up does not keep those already inside from their work", async () => {
    const busy = await start();
    const inside = new Browser(busy.origin);
    await inside.post("/signup", { workspace: "W", name: "Ada", email: ADA, password: PASSWORD });
    const crowd = Promise.all(Array.from({ length: 60 }, (_, i) => signUp(busy.origin, `stranger${i}@crowd.example`).then((page) => page.status)));
    const started = Date.now();
    for (let i = 0; i < 10; i++) {
      const saved = await inside.post("/customers/new", { name: `Customer ${i}`, email: `c${i}@customer.example` });
      assert.equal(saved.path, "/customers", errors(saved).join(" "));
    }
    assert.ok(Date.now() - started < 5000, `ten customers took ${Date.now() - started} ms`);
    // Thirty workspaces from one address; the rest are told to wait, and nobody gets an error.
    const answers = await crowd;
    assert.ok(answers.every((s) => [200, 429, 503].includes(s)), String(new Set(answers)));
    assert.ok(answers.filter((s) => s === 200).length <= 29);
  });

  test("a database that stays locked is said to be busy, with a time to come back", async () => {
    const locked = await start();
    const database = join(dir, `${databases}.db`);
    const inside = new Browser(locked.origin);
    await inside.post("/signup", { workspace: "W", name: "Ada", email: ADA, password: PASSWORD });
    const db = new DatabaseSync(database);
    try {
      db.exec("BEGIN IMMEDIATE");
      const [page, api] = await Promise.all([
        inside.post("/customers/new", { name: "Late", email: "late@customer.example" }),
        fetch(new URL("/api/session", locked.origin), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: ADA, password: PASSWORD }) }),
      ]);
      assert.equal(page.status, 503);
      assert.match(page.html, /The server is busy/);
      assert.equal(api.status, 503);
      assert.equal(api.headers.get("retry-after"), "5");
      assert.equal(((await api.json()) as Json).code, "busy");
    } finally {
      db.close();
    }
    assert.equal((await inside.post("/customers/new", { name: "Late", email: "late@customer.example" })).path, "/customers", "and it goes on afterwards");
  });

  describe("an installation nobody can sign up for", () => {
    let own = "";
    let contract: Json;
    before(
      () => {
        assert.ok(go);
        own = mkdtempSync(join(tmpdir(), "fullstack-dsl-closed-"));
        const generated = generateGoApp(closed, own);
        contract = contractOf(generated.dir);
        binary = compileGoApp(go, generated.dir, "closed");
      },
      { timeout: 600_000 },
    );
    after(async () => {
      for (const each of running.splice(0)) await each.stop();
      discard(own);
    });

    test("with a public address it is claimed with the code from the log, once", async () => {
      const fresh = await start("-public-url", "http://desk.example");
      for (let i = 0; i < 50 && !fresh.log().includes("/signup?code="); i++) await new Promise((done) => setTimeout(done, 20));
      const code = /http:\/\/desk\.example\/signup\?code=([A-Z2-7]{26})/.exec(fresh.log())?.[1];
      assert.ok(code, fresh.log());

      const stranger = await signUp(fresh.origin, "stranger@else.example");
      assert.equal(stranger.status, 422);
      assert.deepEqual(errors(stranger), ["This is not the setup code."]);
      const owner = new Browser(fresh.origin);
      assert.ok((await owner.get(`/signup?code=${code}`)).html.includes(`value="${code}"`), "the link fills it in");
      const home = await owner.post("/signup", { code, workspace: "W", name: "Ada", email: ADA, password: PASSWORD });
      assert.equal(home.path, "/tickets", errors(home).join(" "));
      assert.equal((await new Browser(fresh.origin).get(`/signup?code=${code}`)).status, 404, "the door is closed behind the owner");
    });

    test("a code can be given instead, and on this machine alone none is needed", async () => {
      const given = await start("-setup-token", "chosen by the operator");
      assert.equal((await signUp(given.origin)).status, 422);
      assert.equal((await new Browser(given.origin).post("/signup", { code: "chosen by the operator", workspace: "W", name: "Ada", email: ADA, password: PASSWORD })).path, "/tickets");
      const local = await start();
      assert.equal((await signUp(local.origin)).path, "/tickets");
    });

    test("each user makes the number of requests the specification allows, on pages and in the API together", async () => {
      const limited = await start();
      const tab = new Browser(limited.origin);
      await tab.post("/signup", { workspace: "W", name: "Ada", email: ADA, password: PASSWORD });
      await tab.post("/settings/members", { name: "Ben", email: "ben@first.example", password: PASSWORD, role: "agent" });
      const client = await new Client(limited.origin, contract).signIn(ADA, PASSWORD);
      const seen: number[] = [];
      for (let i = 0; i < 12; i++) seen.push((await client.get("/api/customers")).status);
      assert.ok(seen.includes(200) && seen.at(-1) === 429, String(seen));
      const held = await client.get("/api/customers");
      assert.equal(held.body.code, "rate_limited");
      assert.ok(Number(held.headers.get("retry-after")) >= 1);
      assert.equal((await tab.get("/customers")).status, 429);
      const ben = new Browser(limited.origin);
      assert.ok(links(await ben.post("/login", { email: "ben@first.example", password: PASSWORD })).has("Customers"), "someone else is not held back");
    });
  });
});
