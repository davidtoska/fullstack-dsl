import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it, test } from "node:test";
import { compileSystem } from "../examples/toolkit/compiler/system.ts";
import { Browser, compileGoApp, findGo, formValues, generateGoApp, mainText, startApp, tableRows, type RunningApp } from "../examples/apps/helpdesk/harness.ts";
import { supportServer } from "../examples/apps/support/server.ts";
import { defineCompactApp, defineCompactClient, defineCompactServer, defineCompactSystem, defineEntity, defineServer, f, validateApp, type AppSpec, type FieldAccessDef } from "../examples/toolkit/index.ts";
import { compile } from "./helpers.ts";

/**
 * Access per field: what the editor rejects, what the compiler rejects, and
 * that the running server neither shows nor takes a field the caller may not
 * see or set, by the front door or by a side door.
 */

const base = { app: { id: "hiring", name: "Hiring", version: "1.0.0" }, tenancy: { mode: "sharedSchema", allowSelfServiceSignup: true } } as const;

const hiring = defineCompactApp({
  ...base,
  entities: {
    Office: {
      label: "Office",
      pluralLabel: "Offices",
      displayField: "name",
      fields: { name: f.string({ label: "Name", maxLength: 40, required: true }) },
      relations: { applicants: { kind: "hasMany", target: "Applicant", foreignKey: "officeId", label: "Applicants" } },
      access: { read: true, write: true },
      list: ["name"],
      detail: ["name"],
      related: [{ relation: "applicants", columns: ["name", "salary"] }],
      form: ["name"],
    },
    Applicant: {
      label: "Applicant",
      pluralLabel: "Applicants",
      traits: ["timestamps", "versioned", "auditable"],
      displayField: "name",
      fields: {
        name: f.string({ label: "Name", maxLength: 40, required: true, searchable: true, sortable: true }),
        // Seen by all, set by few.
        stage: f.string({ label: "Stage", maxLength: 20, required: true, default: "new", filterable: true }),
        // Seen and set by few.
        salary: f.int({ label: "Salary", sortable: true, filterable: true }),
        verdict: f.string({ label: "Verdict", maxLength: 40, searchable: true }),
        officeId: f.ref("Office", { label: "Office", filterable: true }),
      },
      access: { read: true, write: true, decide: true },
      fieldAccess: {
        stage: { write: "decide" },
        salary: { read: "decide" },
        verdict: { read: "decide", write: "decide" },
        officeId: { read: "decide" },
      },
      list: ["name", "stage", "salary", "officeId"],
      filters: ["officeId"],
      sort: { field: "salary", direction: "desc" },
      detail: ["stage", "salary", "verdict", "officeId"],
      form: ["name", "stage", "salary", "verdict", "officeId"],
    },
  },
  roles: {
    admin: { label: "Administrator", admin: true },
    manager: { label: "Manager", can: { Office: { read: true, write: true }, Applicant: { read: true, write: true, decide: true } } },
    clerk: { label: "Clerk", can: { Office: { read: true }, Applicant: { read: true, write: true } } },
  },
});

// ---------------------------------------------------------------------------
// The editor
// ---------------------------------------------------------------------------

const note = { label: "Note", fields: { text: f.string({ maxLength: 80 }), secret: f.string({ maxLength: 80 }) } } as const;
const admin = { admin: { label: "A", admin: true } } as const;

function mistakes(): void {
  defineCompactServer({
    ...base,
    entities: {
      Note: {
        ...note,
        access: { read: ["own", "all"], write: true, reveal: true },
        fieldAccess: {
          text: { write: "reveal" },
          // @ts-expect-error there is no field "sceret"
          sceret: { read: "reveal" },
        },
      },
    },
    roles: admin,
  });
  defineCompactServer({
    ...base,
    // @ts-expect-error "revael" is not a verb of Note
    entities: { Note: { ...note, access: { read: true, write: true, reveal: true }, fieldAccess: { secret: { read: "revael" } } } },
    roles: admin,
  });
  defineCompactServer({
    ...base,
    // @ts-expect-error a verb granted by scope cannot guard a field
    entities: { Note: { ...note, access: { read: true, write: true, reveal: ["own", "all"] }, fieldAccess: { secret: { read: "reveal" } } } },
    roles: admin,
  });
  defineCompactServer({
    ...base,
    // @ts-expect-error a field is read and written, not deleted
    entities: { Note: { ...note, access: { read: true, write: true, reveal: true }, fieldAccess: { secret: { delete: "reveal" } } } },
    roles: admin,
  });

  const portal = { label: "P", platform: "web" } as const;
  // Seeing the priority is open to all.
  defineCompactClient(supportServer, { ...portal, roles: ["customer"], screens: { Ticket: { list: ["subject", "priority"] } } });
  // @ts-expect-error a customer cannot see the desk's own note
  defineCompactClient(supportServer, { ...portal, roles: ["customer"], screens: { Ticket: { detail: ["internalNote"] } } });
  // @ts-expect-error a customer cannot set the priority
  defineCompactClient(supportServer, { ...portal, roles: ["customer"], screens: { Ticket: { form: ["subject", "priority"] } } });
  // One role that can is enough.
  defineCompactClient(supportServer, { ...portal, roles: ["customer", "agent"], screens: { Ticket: { detail: ["internalNote"], form: ["priority"] } } });

  const level1 = {
    app: base.app,
    i18n: { defaultLocale: "en", supportedLocales: ["en"] },
    entities: { Note: defineEntity({ label: "Note", fields: note.fields }) },
    dtos: {},
    operations: {},
  } as const;
  const security = { tenancy: { mode: "single" }, authSchemes: [], permissions: { reveal: { description: "Reveal" } }, roles: {} } as const;
  defineServer({ ...level1, security: { ...security, fieldAccess: { Note: { secret: { read: "reveal" } } } } });
  // @ts-expect-error "revael" is not a permission
  defineServer({ ...level1, security: { ...security, fieldAccess: { Note: { secret: { read: "revael" } } } } });
  // @ts-expect-error Note has no field "sceret"
  defineServer({ ...level1, security: { ...security, fieldAccess: { Note: { sceret: { read: "reveal" } } } } });
  // @ts-expect-error there is no entity "Nota"
  defineServer({ ...level1, security: { ...security, fieldAccess: { Nota: { secret: { read: "reveal" } } } } });
}

// ---------------------------------------------------------------------------
// The compiler
// ---------------------------------------------------------------------------

describe("Access per field", () => {
  const withAccess = (fieldAccess: Record<string, Record<string, FieldAccessDef>>, change: Partial<AppSpec["security"]> = {}): AppSpec => ({ ...hiring, security: { ...hiring.security, ...change, fieldAccess } });
  const codes = (spec: AppSpec): string[] => validateApp(spec).diagnostics.map((d) => `${d.code} ${d.expandedPath ?? d.path}`);

  it("is checked by the editor (`npm run typecheck`)", () => assert.equal(typeof mistakes, "function"));

  it("is resolved to permissions", () => {
    assert.deepEqual(validateApp(hiring).diagnostics, []);
    const [read, write] = ["applicant.decide", "applicant.decide"];
    assert.deepEqual(compile(hiring).resolved.security.fieldAccess, { Applicant: { stage: { write }, salary: { read }, verdict: { read, write }, officeId: { read } } });
  });

  it("names what exists", () => {
    assert.ok(codes(withAccess({ Aplicant: {} })).includes("UNKNOWN_ENTITY security.fieldAccess.Aplicant"));
    assert.ok(codes(withAccess({ Applicant: { celery: { read: "applicant.decide" } } })).includes("UNKNOWN_FIELD security.fieldAccess.Applicant.celery"));
    assert.ok(codes(withAccess({ Applicant: { salary: { read: "decide" } } })).includes("UNKNOWN_PERMISSION security.fieldAccess.Applicant.salary.read"));
  });

  it("cannot be granted by scope, or hide what a record needs", () => {
    const permissions = { ...hiring.security.permissions, "applicant.decide": { description: "Decide", scopes: ["own", "all"] as const } };
    assert.ok(codes(withAccess({ Applicant: { salary: { read: "applicant.decide" } } }, { permissions })).includes("FIELD_ACCESS_SCOPED security.fieldAccess.Applicant.salary.read"));
    for (const field of ["id", "tenantId", "version", "name"]) {
      assert.ok(codes(withAccess({ Applicant: { [field]: { read: "applicant.decide" } } })).includes(`FIELD_ACCESS_NOT_ALLOWED security.fieldAccess.Applicant.${field}.read`), field);
    }
  });

  it("cannot demand of someone what they may not give", () => {
    const found = validateApp(withAccess({ Applicant: { name: { write: "applicant.decide" } } })).diagnostics.find((d) => d.code === "FIELD_ACCESS_BLOCKS_CREATE");
    assert.match(found?.message ?? "", /"clerk"/);
    // A default takes its place.
    assert.ok(!codes(withAccess({ Applicant: { stage: { write: "applicant.decide" } } })).some((c) => c.startsWith("FIELD_ACCESS")));
  });

  it("is said to have no effect where nothing writes the field", () => {
    assert.ok(codes(withAccess({ Applicant: { createdAt: { write: "applicant.decide" } } })).includes("FIELD_ACCESS_NO_EFFECT security.fieldAccess.Applicant.createdAt.write"));
  });

  it("is reported at the compact path", () => {
    const wrong = defineCompactApp({ ...base, entities: { Note: { ...note, access: { read: true, write: true }, fieldAccess: { secret: { read: "reveal" } } } }, roles: admin } as never) as AppSpec;
    assert.ok(codes(wrong).includes("COMPACT_UNKNOWN_VERB entities.Note.fieldAccess.secret.read"), codes(wrong).join("\n"));
  });

  it("is held against the roles of each client", () => {
    const portal = { label: "P", platform: "web", roles: ["customer"], screens: { Ticket: { list: ["subject", "internalNote"], form: ["subject", "priority"] } } };
    const result = compileSystem(defineCompactSystem({ server: supportServer, clients: { portal: portal as never } }));
    assert.ok(result.ok);
    const found = result.warnings.filter((d) => d.code === "CLIENT_FIELD_FOR_NOBODY");
    assert.deepEqual(found.map((d) => d.path).sort(), ["clients.portal.screens.Ticket.form[1]", "clients.portal.screens.Ticket.list[1]"]);
  });
});

// ---------------------------------------------------------------------------
// The server
// ---------------------------------------------------------------------------

const go = findGo();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

describe("a server with access per field", { skip: go === undefined ? "Go is not installed" : false }, () => {
  let dir = "";
  let app: RunningApp;
  let document: Json;
  const password = "a long enough password";
  const tabs = new Map<string, Browser>();
  const cookies = new Map<string, string>();
  let office = "";
  let ada: Json;

  const call = async (who: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: Json }> => {
    const response = await fetch(new URL(path, app.origin), {
      method,
      headers: { cookie: cookies.get(who) ?? "", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    for (const line of response.headers.getSetCookie()) cookies.set(who, line.split(";")[0] ?? "");
    const text = await response.text();
    return { status: response.status, body: response.headers.get("content-type")?.includes("json") === true ? JSON.parse(text) : text };
  };
  const errors = (answer: { body: Json }): string[] => (answer.body.errors ?? []).map((e: Json) => `${e.field} ${e.code}`);
  const tab = (who: string): Browser => {
    const open = tabs.get(who);
    assert.ok(open);
    return open;
  };
  const page = async (who: string, path: string): Promise<string> => mainText(await tab(who).get(path));

  before(async () => {
    assert.ok(go);
    dir = mkdtempSync(join(tmpdir(), "fullstack-dsl-fields-"));
    const generated = generateGoApp(hiring, dir);
    document = JSON.parse(readFileSync(join(generated.dir, "openapi.json"), "utf8"));
    app = await startApp(compileGoApp(go, generated.dir), join(dir, "app.db"));
    const boss = new Browser(app.origin);
    await boss.post("/signup", { workspace: "W", name: "Boss", email: "boss@h.example", password });
    for (const role of ["manager", "clerk"]) {
      const email = `${role}@h.example`;
      await boss.post("/settings/members", { name: role, email, password, role });
      const browser = new Browser(app.origin);
      tabs.set(role, browser);
      await browser.post("/login", { email, password });
      assert.equal((await call(role, "POST", "/api/session", { email, password })).status, 200);
    }
    office = (await call("manager", "POST", "/api/offices", { name: "Bergen" })).body.id;
    const made = await call("manager", "POST", "/api/applicants", { name: "Ada", stage: "offer", salary: 900, verdict: "brilliant", officeId: office });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    ada = made.body;
    await call("manager", "POST", "/api/applicants", { name: "Bo", salary: 100, verdict: "doubtful" });
  });
  after(async () => {
    await app?.stop();
    if (dir !== "") rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  test("the API leaves out what the caller may not see, and the contract says so", async () => {
    assert.deepEqual([ada.salary, ada.verdict, ada.officeId], [900, "brilliant", office]);
    const seen = (await call("clerk", "GET", `/api/applicants/${ada.id}`)).body;
    assert.equal(seen.stage, "offer");
    for (const name of ["salary", "verdict", "officeId"]) assert.ok(!(name in seen), name);
    for (const item of (await call("clerk", "GET", "/api/applicants")).body.items) assert.ok(!("salary" in item));

    const schemas: Json[] = Object.values(document.components.schemas).filter((s: Json) => s.properties?.salary !== undefined);
    assert.ok(schemas.length >= 2);
    for (const schema of schemas) {
      assert.equal(schema.properties.salary["x-read-permission"], "applicant.decide");
      assert.ok(!(schema.required ?? []).includes("salary"));
    }
    assert.ok(schemas.some((s) => s.properties.stage["x-write-permission"] === "applicant.decide"));
  });

  test("the pages leave it out too, heading and all", async () => {
    assert.match((await tab("manager").get("/applicants")).html, /Salary[\s\S]*900/);
    const list = await tab("clerk").get("/applicants");
    assert.deepEqual(tableRows(list).map((row) => row.length), [2, 2]);
    assert.doesNotMatch(mainText(list), /Salary|Office|900|Bergen/);
    assert.match(await page("manager", `/applicants/${ada.id}`), /brilliant/);
    assert.doesNotMatch(await page("clerk", `/applicants/${ada.id}`), /Salary|Verdict|Office|900|brilliant|Bergen/);
  });

  test("filter, search and order give nothing away", async () => {
    assert.deepEqual(errors(await call("clerk", "GET", "/api/applicants?salary=900")), ["salary unknown_parameter"]);
    assert.deepEqual(errors(await call("clerk", "GET", "/api/applicants?sort=-salary")), ["sort choice"]);
    assert.equal((await call("clerk", "GET", "/api/applicants?q=brilliant")).body.items.length, 0);
    assert.equal((await call("clerk", "GET", "/api/applicants?q=ada")).body.items.length, 1);
    assert.equal((await call("manager", "GET", "/api/applicants?q=brilliant")).body.items.length, 1);

    // The list is sorted by salary for those who may see it. For others the order, and the cursor, are by key.
    const byKey: string[] = (await call("clerk", "GET", "/api/applicants")).body.items.map((a: Json) => a.id);
    assert.deepEqual(byKey, [...byKey].sort());
    const { nextCursor } = (await call("clerk", "GET", "/api/applicants?limit=1")).body;
    assert.equal(JSON.parse(Buffer.from(nextCursor, "base64url").toString()).v, null);
    assert.equal((await call("clerk", "GET", `/api/applicants?limit=1&cursor=${nextCursor}`)).body.items[0].id, byKey[1]);

    const names = async (who: string, query: string): Promise<string[]> => tableRows(await tab(who).get(`/applicants${query}`)).map(([name]) => name ?? "");
    assert.deepEqual(await names("manager", ""), ["Ada", "Bo"]);
    assert.deepEqual(await names("clerk", "?sort=salary&dir=asc"), await names("clerk", "?sort=salary&dir=desc"));
    assert.equal((await names("clerk", "?q=brilliant")).includes("Ada"), false);
    assert.equal((await names("clerk", `?f.officeId=${office}`)).length, 2, "the filter is not there");
    assert.equal((await names("manager", `?f.officeId=${office}`)).length, 1);
  });

  test("nor does being listed under the record a hidden reference points at", async () => {
    assert.match(await page("manager", `/offices/${office}`), /Ada/);
    assert.doesNotMatch(await page("clerk", `/offices/${office}`), /Ada/);
    assert.deepEqual((await call("manager", "GET", `/api/offices/${office}`)).body.applicants.map((a: Json) => a.name), ["Ada"]);
    assert.deepEqual((await call("clerk", "GET", `/api/offices/${office}`)).body.applicants, []);
  });

  test("nor does the history", async () => {
    const path = `/api/applicants/${ada.id}`;
    const now = (await call("manager", "GET", path)).body;
    assert.equal((await call("manager", "PUT", path, { ...now, salary: 950, stage: "final" })).status, 200);
    const changed = async (who: string): Promise<string[]> => (await call(who, "GET", `${path}/history`)).body.items.flatMap((entry: Json) => entry.changes.map((c: Json) => c.field)).sort();
    assert.deepEqual(await changed("manager"), ["salary", "stage"]);
    assert.deepEqual(await changed("clerk"), ["stage"]);
    assert.match(await page("manager", `/applicants/${ada.id}`), /Salary: ?900/);
    assert.doesNotMatch(await page("clerk", `/applicants/${ada.id}`), /Salary|900|950/);
  });

  test("the API takes no value for a field the caller may not set", async () => {
    const path = `/api/applicants/${ada.id}`;
    const was = (await call("manager", "GET", path)).body;
    const seen = (await call("clerk", "GET", path)).body;
    assert.deepEqual(errors(await call("clerk", "PUT", path, { ...seen, stage: "hired" })), ["stage field_forbidden"]);
    // Said the same whether or not the guess is right.
    for (const salary of [was.salary, 1]) assert.deepEqual(errors(await call("clerk", "PUT", path, { ...seen, salary })), ["salary field_forbidden"]);
    assert.deepEqual(errors(await call("clerk", "POST", "/api/applicants", { name: "Eve", stage: "hired", verdict: "hire me" })), ["stage field_forbidden", "verdict field_forbidden"]);

    // Sending back what was read is no attempt, and what is left out stays as it was.
    const saved = await call("clerk", "PUT", path, { ...seen, name: "Ada L." });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal((await call("clerk", "PUT", path, { name: "Ada M.", version: saved.body.version })).status, 200);
    const now = (await call("manager", "GET", path)).body;
    assert.deepEqual([now.name, now.stage, now.salary, now.verdict, now.officeId], ["Ada M.", was.stage, was.salary, was.verdict, office]);

    const eve = (await call("clerk", "POST", "/api/applicants", { name: "Eve" })).body;
    assert.equal(eve.stage, "new", "the default takes the place of what cannot be given");
  });

  test("a form shows what cannot be set, and takes nothing for it", async () => {
    const clerk = tab("clerk");
    const path = `/api/applicants/${ada.id}`;
    const was = (await call("manager", "GET", path)).body;
    const edit = `/applicants/${ada.id}/edit`;
    const form = await clerk.get(edit);
    assert.match(form.html, /name="stage"[^>]*disabled/);
    assert.doesNotMatch(form.html, /name="(salary|verdict|officeId)"/);
    assert.doesNotMatch((await clerk.get("/applicants/new")).html, /name="(stage|salary)"/);
    const saved = await clerk.post(edit, { ...formValues(form), name: "Ada B.", stage: "hired", salary: "1", verdict: "x" });
    assert.equal(saved.status, 200, mainText(saved));
    const now = (await call("manager", "GET", path)).body;
    assert.deepEqual([now.name, now.stage, now.salary, now.verdict], ["Ada B.", was.stage, was.salary, was.verdict]);
  });

  test("nothing went wrong on the way", () => assert.ok(!/panic|template:/.test(app.log()), app.log()));
});
