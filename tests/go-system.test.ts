import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { runSystemGenerators } from "../examples/toolkit/compiler/generator.ts";
import { crmSystem } from "../examples/apps/crm/system.ts";
import { Browser, buttons, compileGoApp, findGo, flash, formAction, formValues, generateGoSystem, links, listed, mainText, startApp, tableRows, type Page, type RunningApp } from "../examples/apps/helpdesk/harness.ts";
import { desk } from "../examples/apps/support/clients/desk.ts";
import { portal } from "../examples/apps/support/clients/portal.ts";
import { supportServer } from "../examples/apps/support/server.ts";
import { supportSystem } from "../examples/apps/support/system.ts";
import { exampleGenerators, goGenerator, sqliteGenerator } from "../examples/generators/index.ts";
import { compileSystem, defineCompactSystem, type SystemSpec, type TargetGenerator } from "../examples/toolkit/index.ts";

const generate = (system: SystemSpec, generators: readonly TargetGenerator[]) => {
  const compiled = compileSystem(system);
  assert.ok(compiled.ok);
  return runSystemGenerators(compiled, generators.map((generator) => ({ generator })));
};

describe("Generating from a system", () => {
  test("every built-in target takes one, and writes the server's files once", () => {
    const { files, diagnostics } = generate(supportSystem, Object.values(exampleGenerators));
    assert.deepEqual(diagnostics.filter((d) => d.severity === "error"), []);
    const paths = files.map((f) => f.path);
    assert.equal(new Set(paths).size, paths.length);
    for (const path of ["ir/desk.ir.json", "ir/portal.ir.json", "database/sqlite/schema.sql", "contract/openapi.json", "app/schema.sql", "app/templates/desk/view.ticketList.html", "app/templates/portal/view.ticketList.html"]) {
      assert.ok(paths.includes(path), path);
    }
  });

  test("a generator that knows only single applications says so", () => {
    const single: TargetGenerator = { id: "single", layer: "docs", description: "", generate: () => ({ files: [] }) };
    assert.deepEqual(generate(supportSystem, [single, sqliteGenerator]).diagnostics.map((d) => d.code), ["GENERATOR_WITHOUT_SYSTEMS"]);
  });

  test("clients that cannot be told apart, or leave the administrator out, are refused", () => {
    const codes = (clients: Parameters<typeof defineCompactSystem>[0]["clients"]) => generate(defineCompactSystem({ server: supportServer, clients }), [goGenerator]).diagnostics.map((d) => [d.code, d.path]);
    // Before any target sees them, since every target writes files by the client's name.
    const alike = compileSystem(defineCompactSystem({ server: supportServer, clients: { MyDesk: desk, myDesk: desk } }));
    assert.deepEqual(alike.ok ? [] : alike.diagnostics.map((d) => [d.code, d.path]), [["CLIENT_NAME_COLLISION", "clients.myDesk"]]);
    assert.deepEqual(codes({ desk, static: portal }), [["GO_CLIENT_NAME", "clients.static"]]);
    assert.deepEqual(codes({ portal }), [["GO_NO_ADMIN_CLIENT", "clients"]]);
  });
});

const go = findGo();
const PASSWORD = "a long enough password";
const [ADMIN, AGENT, KARI, OLA] = ["admin@support.example", "agent@support.example", "kari@customer.example", "ola@customer.example"];

describe("one generated server with two clients", { skip: go === undefined ? "Go is not installed" : false }, () => {
  let dir = "";
  let app: RunningApp;
  const tabs = new Map<string, Browser>();
  const tab = (who: string): Browser => {
    const open = tabs.get(who);
    assert.ok(open);
    return open;
  };
  const signIn = async (client: string, email: string): Promise<Page> => {
    const browser = new Browser(app.origin);
    tabs.set(email, browser);
    return browser.post(`/${client}/login`, { email, password: PASSWORD });
  };
  const newTicket = async (who: string, client: string, list: string, fields: Record<string, string>): Promise<string> => {
    const page = await tab(who).post(`${list}/new`, fields);
    assert.equal(page.status, 200, mainText(page));
    const href = links(page).get(fields["subject"] ?? "");
    assert.ok(href !== undefined && href.startsWith(`/${client}/`), `${fields["subject"]} is listed`);
    return href;
  };

  before(async () => {
    assert.ok(go);
    dir = mkdtempSync(join(tmpdir(), "fullstack-dsl-system-"));
    const generated = generateGoSystem(supportSystem, dir);
    app = await startApp(compileGoApp(go, generated.dir), join(dir, "support.db"));

    const admin = new Browser(app.origin);
    tabs.set(ADMIN, admin);
    const started = await admin.post("/desk/signup", { workspace: "Nordlys", name: "Admin", email: ADMIN, password: PASSWORD });
    assert.equal(started.path, "/desk/tickets", mainText(started));
    for (const [name, email, role] of [["Agent", AGENT, "agent"], ["Kari", KARI, "customer"], ["Ola", OLA, "customer"]] as const) {
      const page = await admin.post("/desk/settings/members", { name, email, password: PASSWORD, role });
      assert.equal(page.status, 200, mainText(page));
    }
    assert.equal((await signIn("desk", AGENT)).path, "/desk/tickets");
    assert.equal((await signIn("portal", KARI)).path, "/portal/my-tickets");
    assert.equal((await signIn("portal", OLA)).path, "/portal/my-tickets");
  });
  after(async () => {
    await app?.stop();
    if (dir !== "") rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  test("the front door offers the clients, and leads whoever is signed in to theirs", async () => {
    const visitor = await new Browser(app.origin).get("/");
    assert.deepEqual([links(visitor).get("Service desk"), links(visitor).get("My support")], ["/desk/", "/portal/"]);
    assert.equal((await tab(KARI).get("/")).path, "/portal/my-tickets");
    assert.equal((await tab(AGENT).get("/")).path, "/desk/tickets");
    assert.equal((await tab(AGENT).get("/desk")).path, "/desk/tickets");
    assert.equal((await new Browser(app.origin).get("/nowhere")).status, 404);
    assert.equal((await tab(KARI).get("/portal/nowhere")).status, 404);
  });

  test("a workspace is created where its administrator can use it, and only there", async () => {
    const visitor = new Browser(app.origin);
    assert.ok(links(await visitor.get("/desk/login")).has("Create a workspace") || formAction(await visitor.get("/desk/signup"), "/desk/signup") !== undefined);
    assert.equal((await visitor.get("/portal/signup")).status, 404);
    assert.equal((await visitor.post("/portal/signup", { workspace: "X", name: "X", email: "x@x.example", password: PASSWORD })).status, 404);
    assert.ok(![...links(await visitor.get("/portal/login")).values()].some((href) => href.endsWith("/signup")));
  });

  test("a ticket a customer writes in the portal is worked on at the desk, and back", async () => {
    const mine = await newTicket(KARI, "portal", "/portal/my-tickets", { subject: "The meter is silent", description: "Since Monday." });
    const id = mine.split("/").pop();

    const list = await tab(AGENT).get("/desk/tickets");
    const atDesk = links(list).get("The meter is silent");
    assert.equal(atDesk, `/desk/tickets/${id}`);
    const seen = await tab(AGENT).get(atDesk);
    const resolve = formAction(seen, "/transition/resolve");
    assert.ok(resolve !== undefined && resolve.startsWith("/desk/_/"));
    const resolved = await tab(AGENT).post(resolve, { next: atDesk, resolution: "Replaced the battery." });
    assert.equal(resolved.path, atDesk);
    assert.notEqual(flash(resolved), "");

    const answer = await tab(KARI).get(mine);
    assert.match(mainText(answer), /Resolved/);
    assert.match(mainText(answer), /Replaced the battery\./);
    const reopen = formAction(answer, "/transition/reopen");
    assert.ok(reopen !== undefined && reopen.startsWith("/portal/_/"));
    await tab(KARI).post(reopen, { next: mine });
    assert.match(mainText(await tab(AGENT).get(atDesk)), /Open/);
  });

  test("each client shows its own screens for the same records", async () => {
    await newTicket(AGENT, "desk", "/desk/tickets", { subject: "Internal check", priority: "urgent", description: "" });
    assert.equal(tableRows(await tab(AGENT).get("/desk/tickets"))[0]?.length, 5);
    assert.equal(tableRows(await tab(KARI).get("/portal/my-tickets"))[0]?.length, 2);
    // Every address on a client's pages is the client's own, or shared.
    for (const path of ["/portal/my-tickets", "/portal/my-tickets/new"]) {
      const { html } = await tab(KARI).get(path);
      const addresses = [...html.matchAll(/\s(?:href|action)="([^"]*)"/g)].map((m) => m[1] ?? "");
      assert.ok(addresses.length > 3);
      assert.deepEqual(addresses.filter((a) => !a.startsWith("/portal/") && !a.startsWith("/static/")), []);
    }
  });

  test("customers see their own tickets only", async () => {
    const mine = await newTicket(KARI, "portal", "/portal/my-tickets", { subject: "Kari's own" });
    assert.ok(!listed(await tab(OLA).get("/portal/my-tickets")).includes("Kari's own"));
    assert.equal((await tab(OLA).get(mine)).status, 404);
    assert.equal((await tab(OLA).get(`${mine}/edit`)).status, 404);
  });

  test("a customer cannot use the desk, by link or by forged form", async () => {
    const mine = await newTicket(KARI, "portal", "/portal/my-tickets", { subject: "Not for the desk" });
    const id = mine.split("/").pop() ?? "";
    for (const path of ["/desk/", "/desk/tickets", `/desk/tickets/${id}`, "/desk/teams", "/desk/settings/members", "/portal/settings/members"]) {
      assert.equal((await tab(KARI).get(path)).status, 403, path);
    }
    assert.equal((await tab(KARI).post("/desk/tickets/new", { subject: "Forged", priority: "urgent" })).status, 403);
    assert.equal((await tab(KARI).post("/desk/settings/members", { name: "M", email: "m@x.example", password: PASSWORD, role: "admin" })).status, 403);
    // The rule is the server's: it holds in the customer's own client too, where no such button is shown.
    assert.ok(!buttons(await tab(KARI).get(mine)).includes("Resolve"));
    for (const client of ["desk", "portal"]) {
      assert.equal((await tab(KARI).post(`/${client}/_/ticketDetail/${id}/transition/resolve`, { resolution: "I say so" })).status, 403, client);
    }
  });

  test("a field the portal's form does not have is not taken from a forged one", async () => {
    await newTicket(KARI, "portal", "/portal/my-tickets", { subject: "Jump the queue", priority: "urgent", resolution: "done", status: "resolved" });
    const row = tableRows(await tab(AGENT).get("/desk/tickets")).find(([subject]) => subject === "Jump the queue");
    assert.deepEqual(row?.slice(1, 3), ["Open", "Normal"]);
  });

  test("editing in the portal leaves alone what only the desk shows", async () => {
    const mine = await newTicket(KARI, "portal", "/portal/my-tickets", { subject: "Slow answer" });
    const atDesk = `/desk/tickets/${mine.split("/").pop()}/edit`;
    await tab(AGENT).post(atDesk, { ...formValues(await tab(AGENT).get(atDesk)), priority: "urgent" });
    const edit = `${mine}/edit`;
    const saved = await tab(KARI).post(edit, { ...formValues(await tab(KARI).get(edit)), description: "Still waiting." });
    assert.equal(saved.status, 200, mainText(saved));
    assert.equal(tableRows(await tab(AGENT).get("/desk/tickets")).find(([subject]) => subject === "Slow answer")?.[2], "Urgent");
  });

  test("signing in to the wrong client says so, and shows the way to the right one", async () => {
    const page = await signIn("portal", AGENT);
    assert.equal(page.status, 403);
    assert.match(mainText(page), /not for this application/);
    assert.equal(links(page).get("Service desk"), "/desk/tickets");
    assert.ok(!links(page).has("Tickets"));
    assert.equal((await tab(AGENT).get("/desk/tickets")).status, 200, "the session is good for the right one");
    await tab(AGENT).post("/portal/logout");
    assert.equal((await tab(AGENT).get("/desk/tickets")).path.split("?")[0], "/desk/login");
    assert.equal((await signIn("desk", AGENT)).status, 200);
  });

  test("failed sign-ins are counted across the clients", async () => {
    const visitor = new Browser(app.origin);
    const wrong = (client: string) => visitor.post(`/${client}/login`, { email: "nobody@x.example", password: "wrong" });
    for (let i = 0; i < 4; i++) for (const client of ["desk", "portal"]) assert.equal((await wrong(client)).status, 401);
    for (const client of ["desk", "portal"]) assert.equal((await wrong(client)).status, 429);
  });

  test("all of it is in one database", () => {
    assert.ok(existsSync(join(dir, "support.db")));
    const db = new DatabaseSync(join(dir, "support.db"), { readOnly: true });
    try {
      const owners = db.prepare(`SELECT DISTINCT u."email" AS email FROM "tickets" t JOIN "sys_users" u ON u."id" = t."owner_id" ORDER BY 1`).all().map((row) => row["email"]);
      assert.deepEqual(owners, [AGENT, KARI]);
    } finally {
      db.close();
    }
  });
});

test("the level 3 system builds and starts as well", { skip: go === undefined ? "Go is not installed" : false }, async () => {
  assert.ok(go);
  const dir = mkdtempSync(join(tmpdir(), "fullstack-dsl-crm-"));
  let app: RunningApp | undefined;
  try {
    app = await startApp(compileGoApp(go, generateGoSystem(crmSystem, dir).dir), join(dir, "crm.db"));
    const admin = new Browser(app.origin);
    assert.equal((await admin.post("/office/signup", { workspace: "W", name: "A", email: "a@crm.example", password: PASSWORD })).path, "/office/contacts");
    await admin.post("/office/contacts/new", { name: "Kari Nordmann" });
    await admin.post("/office/tasks/new", { title: "Call back" });
    await admin.post("/office/settings/members", { name: "V", email: "v@crm.example", password: PASSWORD, role: "viewer" });
    const viewer = new Browser(app.origin);
    const tasks = await viewer.post("/field/login", { email: "v@crm.example", password: PASSWORD });
    assert.deepEqual([tasks.path, listed(tasks)], ["/field/tasks", ["Call back"]]);
    assert.equal((await viewer.get("/field/tasks/new")).status, 404);
  } finally {
    await app?.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
