import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { helpdeskApp } from "../examples/apps/helpdesk/app.ts";
import { Browser, choices, compileGoApp, errors, findGo, flash, generateGoApp, links, listed, startApp } from "../examples/apps/helpdesk/harness.ts";
import { loadDemoData, seedDemo, signIn } from "../examples/apps/helpdesk/seed.ts";
import { defineEntity, defineEnum, f, type AppSpec } from "../examples/toolkit/index.ts";
import { discard } from "./suites/api-client.ts";

/**
 * What happens to existing data when the specification changes. The cases one
 * by one are in tests/go/migrate_test.go; here a real application is upgraded
 * with its data in it, and used through its pages before and after.
 */

const base: AppSpec = helpdeskApp;
const { Ticket } = helpdeskApp.entities;

const next: AppSpec = {
  ...base,
  app: { ...base.app, version: "0.2.0" },
  enums: { ...base.enums, TicketPriority: defineEnum(["low", "normal", "high", "urgent", "critical"].map((value) => ({ value, label: value }))) },
  entities: {
    ...base.entities,
    Ticket: defineEntity({
      ...Ticket,
      fields: { ...Ticket.fields, channel: f.string({ maxLength: 20 }), score: f.int({ required: true, default: 3 }) },
      fullText: [{ name: "search", fields: ["subject", "description"] }],
    }),
    Label: defineEntity({ label: "Label", traits: ["tenantScoped"], fields: { name: f.string({ maxLength: 20, required: true }) } }),
  },
  security: { ...base.security, roles: { ...base.security.roles, auditor: { label: "Auditor", grants: { "ticket.read": "all", "customer.read": "all" } } } },
} as AppSpec;

const generated = (spec: AppSpec, dir: string, locale?: string): { dir: string; hash: string; sql: string } => {
  const app = generateGoApp(spec, dir, locale !== undefined ? { locale } : {});
  return { dir: app.dir, hash: JSON.parse(readFileSync(join(app.dir, "app.model.json"), "utf8")).schemaHash, sql: readFileSync(join(app.dir, "schema.sql"), "utf8") };
};

describe("what counts as another schema", () => {
  const dir = mkdtempSync(join(tmpdir(), "fullstack-dsl-hash-"));
  after(() => discard(dir));

  test("not another version, name or locale of the application", () => {
    const first = generated(base, join(dir, "a"));
    assert.match(first.hash, /^[0-9a-f]{64}$/);
    for (const [name, spec, locale] of [
      ["version", { ...base, app: { ...base.app, version: "9.9.9" } }],
      ["name", { ...base, app: { ...base.app, name: "Something else" } }],
      ["locale", base, "nb"],
    ] as const) {
      const other = generated(spec, join(dir, name), locale);
      assert.notEqual(other.sql, first.sql, `the header of schema.sql shows the ${name}`);
      assert.equal(other.hash, first.hash, `the ${name} does not change the schema`);
    }
    assert.notEqual(generated(next, join(dir, "next")).hash, first.hash);
  });

  test("how many decimals a number has, also when the tables are the same", () => {
    const { Team } = helpdeskApp.entities;
    const weighing = (scale: number, precision: number) =>
      generated({ ...base, entities: { ...base.entities, Team: defineEntity({ ...Team, fields: { ...Team.fields, weight: f.decimal({ precision, scale }) } }) } } as AppSpec, join(dir, `scale${scale}of${precision}`));
    const tables = (sql: string): string => sql.replace(/CHECK [^\n]*/g, "");
    for (const precision of [20, 8]) {
      const [two, four] = [weighing(2, precision), weighing(4, precision)];
      assert.equal(tables(two.sql), tables(four.sql));
      assert.notEqual(two.hash, four.hash, `the numbers of ${precision} digits may have to be written again`);
    }
  });
});

const go = findGo();

describe("upgrading a generated application with data in it", { skip: go === undefined ? "Go is not installed" : false }, () => {
  let dir = "";
  let old = "";
  let upgraded = "";
  before(() => {
    assert.ok(go);
    dir = mkdtempSync(join(tmpdir(), "fullstack-dsl-migrate-"));
    old = compileGoApp(go, generated(base, join(dir, "old")).dir);
    upgraded = compileGoApp(go, generated(next, join(dir, "new")).dir);
  });
  after(() => discard(dir));

  test("everything is kept, the new parts work, and workspaces stay apart", { timeout: 300_000 }, async () => {
    const database = join(dir, "app.db");
    const run = (binary: string, ...args: string[]) => spawnSync(binary, ["-db", database, ...args], { encoding: "utf8" });
    const workspaces = loadDemoData().workspaces;
    const [first, second] = workspaces;
    assert.ok(first && second);
    const lists = async (origin: string): Promise<Record<string, string[]>> => {
      const out: Record<string, string[]> = {};
      for (const { admin } of workspaces) {
        const tab = await signIn(origin, admin);
        for (const page of ["/tickets", "/customers", "/teams"]) out[`${admin.email} ${page}`] = listed(await tab.get(page)).sort();
      }
      return out;
    };

    let app = await startApp(old, database);
    await seedDemo(app.origin);
    const stay = await signIn(app.origin, first.admin);
    const held = await lists(app.origin);
    assert.ok((held[`${first.admin.email} /tickets`] ?? []).length > 0);
    await app.stop();
    // As in a workspace from before there were plans.
    const db = new DatabaseSync(database);
    db.exec(`UPDATE "sys_tenants" SET "plan" = NULL WHERE "id" = (SELECT "tenant_id" FROM "sys_users" WHERE "email" = '${first.admin.email}')`);
    db.close();

    const plan = run(upgraded, "migrate", "-dry-run");
    assert.equal(plan.status, 0, plan.stderr);
    for (const step of ["add table labels", "add full-text index search", "add column tickets.score", "update the rules of sys_user_roles", 'give 1 workspace without a plan the first one, "free"', "Nothing has been changed."]) assert.ok(plan.stdout.includes(step), plan.stdout);
    // Commands that are not about migrating leave the old schema alone.
    const early = run(upgraded, "reset-password", first.admin.email);
    assert.equal(early.status, 1);
    assert.match(early.stderr, /the schema of another version/);

    app = await startApp(upgraded, database);
    try {
      assert.match(app.log(), /migration: add column tickets\.channel/);
      assert.match(app.log(), /migration: the database as it was is kept in/);
      assert.deepEqual(await lists(app.origin), held);

      // Someone who was signed in still is.
      const tab = new Browser(app.origin);
      const session = await fetch(new URL("/api/session", app.origin), { headers: { cookie: `helpdesk_session=${stay.cookie("helpdesk_session")}` } });
      assert.equal(session.status, 200);
      assert.equal(((await session.json()) as { workspace: { plan: string | null } }).workspace.plan, "free");

      await tab.post("/login", { email: first.admin.email, password: first.admin.password });
      const customer = [...choices(await tab.get("/tickets/new"), "customerId")].find(([, value]) => value !== "")?.[1];
      const made = await tab.post("/tickets/new", { subject: "Made after the upgrade", customerId: customer, priority: "critical" });
      assert.equal(flash(made), "Saved.", errors(made).join(" "));
      assert.ok(choices(await tab.get("/settings/members"), "role").has("Auditor"));

      const href = links(made).get("Made after the upgrade");
      assert.ok(href);
      const other = await signIn(app.origin, second.admin);
      assert.equal((await other.get(href)).status, 404, "another workspace does not see it");
      const theirs = [...choices(await other.get("/tickets/new"), "customerId").values()].find((value) => value !== "");
      const crossed = await tab.post("/tickets/new", { subject: "Across workspaces", customerId: theirs, priority: "low" });
      assert.ok(errors(crossed).length > 0, "a customer of another workspace is not accepted");
    } finally {
      await app.stop();
    }

    // A start with nothing to do takes no backup; going back is refused, and the refusal harms nothing.
    app = await startApp(upgraded, database);
    assert.ok(!app.log().includes("migration"), app.log());
    await app.stop();
    const saved = readdirSync(dir).filter((name) => name.endsWith(".bak"));
    assert.equal(saved.length, 1);
    const back = run(old);
    assert.equal(back.status, 1);
    assert.match(back.stderr, /tickets\.score: the column is gone from this version, and \d+ rows have a value in it\./);
    assert.match(back.stderr, /tickets\.priority: this version no longer has "critical" in 1 row\./);

    // The backup is what the old version left, and it can go on from there.
    app = await startApp(old, join(dir, saved[0] ?? ""));
    try {
      assert.deepEqual(await lists(app.origin), held);
    } finally {
      await app.stop();
    }
  });
});
