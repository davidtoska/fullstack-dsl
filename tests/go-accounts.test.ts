import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { helpdeskApp } from "../examples/apps/helpdesk/app.ts";
import { Browser, buttons, compileGoApp, errors, findGo, flash, formAction, formValues, generateGoApp, hidden, links, listed, mainText, startApp, tableRows, type Page, type RunningApp } from "../examples/apps/helpdesk/harness.ts";
import type { AppSpec } from "../examples/toolkit/index.ts";
import { Client, contractOf, discard, errorsOf, type Json } from "./suites/api-client.ts";

/**
 * Accounts in the generated application: passwords, members, seats, what is
 * logged about them, who a record belongs to, and two people at one record.
 */

const go = findGo();
const skip = go === undefined ? "Go is not installed" : false;

const { Ticket } = helpdeskApp.entities;
const { customerList, customerDetail } = helpdeskApp.ui.views;
assert.ok(Ticket && customerList?.kind === "listView" && customerDetail?.kind === "detailView");
const [contact, ...rest] = customerDetail.sections;
assert.ok(contact);
/** The helpdesk, with a description that is not to be logged, and with the owner of a customer on its pages. */
const spec: AppSpec = {
  ...helpdeskApp,
  entities: { ...helpdeskApp.entities, Ticket: { ...Ticket, fields: { ...Ticket.fields, description: { ...Ticket.fields["description"]!, privacy: "sensitive" } } } },
  security: { ...helpdeskApp.security, audit: { enabled: true, immutableLog: true, redactPrivacyLevels: ["sensitive"] } },
  ui: {
    ...helpdeskApp.ui,
    views: {
      ...helpdeskApp.ui.views,
      customerList: { ...customerList, columns: [...customerList.columns, { field: "ownerId" }] },
      customerDetail: { ...customerDetail, sections: [{ ...contact, fields: [...(contact.fields ?? []), { field: "ownerId" }] }, ...rest] },
    },
  },
};

const PASSWORD = "a-long-enough-password";
const NEW = "another-long-password";

describe("accounts of a generated application", { skip }, () => {
  let dir = "";
  let binary = "";
  let database = "";
  let contract: Json;
  let app: RunningApp;

  before(
    async () => {
      assert.ok(go);
      dir = mkdtempSync(join(tmpdir(), "fullstack-dsl-accounts-"));
      const generated = generateGoApp(spec, dir);
      assert.deepEqual(generated.diagnostics.map((d) => d.code), ["GO_PLAN_NOT_SUPPORTED"], "redaction is done, so there is nothing to warn about");
      contract = contractOf(generated.dir);
      binary = compileGoApp(go, generated.dir);
      database = join(dir, "app.db");
      app = await startApp(binary, database);
    },
    { timeout: 600_000 },
  );
  after(async () => {
    await app?.stop();
    discard(dir);
  });

  let workspaces = 0;
  /** A workspace of its own for each test, with an administrator and one member for each role asked for. */
  const workspace = async (...roles: string[]): Promise<{ admin: Browser; email: (who: string) => string; members: Browser[]; id: string }> => {
    const domain = `w${++workspaces}.example`;
    const email = (who: string): string => `${who}@${domain}`;
    const admin = new Browser(app.origin);
    const home = await admin.post("/signup", { workspace: domain, name: "Ada Admin", email: email("ada"), password: PASSWORD });
    assert.equal(home.path, "/tickets", errors(home).join(" "));
    const members: Browser[] = [];
    for (const [i, role] of roles.entries()) {
      assert.equal(flash(await admin.post("/settings/members", { name: `Member ${i}`, email: email(`m${i}`), password: PASSWORD, role })), `Member ${i} was added.`);
      members.push(await signedIn(email(`m${i}`), PASSWORD));
    }
    return { admin, email, members, id: domain };
  };
  const signIn = (tab: Browser, email: string, password: string): Promise<Page> => tab.post("/login", { email, password });
  const signedIn = async (email: string, password: string): Promise<Browser> => {
    const tab = new Browser(app.origin);
    assert.equal((await signIn(tab, email, password)).status, 200);
    return tab;
  };
  const api = async (email: string, password: string): Promise<Client> => new Client(app.origin, contract).signIn(email, password);
  /** Where a member's own forms post to. */
  const memberAt = async (admin: Browser, email: string): Promise<string> => {
    const { html } = await admin.get("/settings/members");
    const row = html.split("<tr").find((part) => part.includes(`>${email}<`));
    const action = /action="([^"]+)"/.exec(row ?? "")?.[1];
    assert.ok(action, `${email} is on the members page`);
    return action;
  };
  const query = (sql: string, ...args: string[]): Record<string, unknown>[] => {
    const db = new DatabaseSync(database);
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      return db.prepare(sql).all(...args) as Record<string, unknown>[];
    } finally {
      db.close();
    }
  };

  test("changing one's own password takes the current one, and signs out everywhere else", async () => {
    const { admin, email } = await workspace();
    const elsewhere = await signedIn(email("ada"), PASSWORD);
    assert.equal(links(await admin.get("/tickets")).get("Your account"), "/settings/account");

    const change = (currentPassword: string, newPassword: string, repeatPassword = newPassword): Promise<Page> => admin.post("/settings/account", { currentPassword, newPassword, repeatPassword });
    for (const [fields, message] of [
      [["wrong-password", NEW], "This is not your current password."],
      [[PASSWORD, NEW, "something-else"], "The two passwords are not the same."],
      [[PASSWORD, "short"], "Must be at least 10 characters."],
      [[PASSWORD, PASSWORD], "This is the password you already have."],
    ] as const) {
      const refused = await change(fields[0], fields[1], fields[2]);
      assert.equal(refused.status, 422);
      assert.deepEqual(errors(refused), [message]);
    }
    assert.match((await elsewhere.get("/tickets")).path, /^\/tickets/, "a refused change signs nobody out");

    assert.equal(flash(await change(PASSWORD, NEW)), "Your password was changed.");
    assert.equal((await admin.get("/tickets")).path, "/tickets");
    assert.match((await elsewhere.get("/tickets")).path, /^\/login/);
    assert.equal((await signIn(new Browser(app.origin), email("ada"), PASSWORD)).status, 401);
    assert.equal((await signIn(new Browser(app.origin), email("ada"), NEW)).path, "/tickets");
  });

  test("the current password cannot be guessed at from an open session", async () => {
    const { email } = await workspace();
    const client = await api(email("ada"), PASSWORD);
    for (let i = 0; i < 8; i++) assert.deepEqual(errorsOf(await client.put("/api/session/password", { currentPassword: `guess-${i}`, newPassword: NEW })), [["currentPassword", "invalid"]]);
    const held = await client.put("/api/session/password", { currentPassword: PASSWORD, newPassword: NEW });
    assert.equal(held.status, 429);
    assert.ok(Number(held.headers.get("retry-after")) > 0);
  });

  test("an administrator gives a new password without learning the one that is used", async () => {
    const { admin, email, members } = await workspace("agent");
    const [agent] = members;
    assert.ok(agent);
    const reset = `${await memberAt(admin, email("m0"))}/password`;
    assert.deepEqual(buttons(await admin.get(reset)), ["New password", "Cancel"], "it asks first");
    assert.equal((await agent.get("/tickets")).path, "/tickets", "asking changes nothing");

    const shown = await admin.post(reset);
    const temporary = /<p class="secret">([^<]+)</.exec(shown.html)?.[1] ?? "";
    assert.match(temporary, /^[a-z2-9]{5}(-[a-z2-9]{5}){3}$/);
    assert.match((await agent.get("/tickets")).path, /^\/login/, "it ends the member's sessions");
    assert.equal((await signIn(new Browser(app.origin), email("m0"), PASSWORD)).status, 401);

    // Until it is replaced, the temporary password opens one page and nothing else, whichever way one asks.
    const tab = new Browser(app.origin);
    const landed = await signIn(tab, email("m0"), temporary);
    assert.equal(landed.path, "/settings/account");
    assert.match(mainText(landed), /Someone else knows your password\./);
    assert.ok(!links(landed).has("Tickets"));
    assert.equal((await tab.get("/customers")).path, "/settings/account");
    assert.equal((await tab.post("/customers/new", { name: "Sneaked in", email: "sneaked@in.example" })).path, "/settings/account");
    const client = await api(email("m0"), temporary);
    assert.equal((await client.get("/api/session")).body.mustChangePassword, true);
    for (const answer of [await client.get("/api/tickets"), await client.post("/api/customers", { name: "Sneaked in", email: "sneaked@in.example" }), await client.get("/api/workspace/members")]) {
      assert.deepEqual([answer.status, answer.body.code], [403, "password_change_required"]);
    }
    assert.equal(query(`SELECT 1 FROM customers WHERE name = 'Sneaked in'`).length, 0);

    assert.equal((await client.put("/api/session/password", { currentPassword: temporary, newPassword: NEW })).status, 204);
    assert.equal((await client.get("/api/session")).body.mustChangePassword, false);
    assert.equal((await client.get("/api/tickets")).status, 200);
    assert.equal((await signIn(new Browser(app.origin), email("m0"), NEW)).path, "/tickets");
  });

  test("a new member is asked for a password of their own unless the administrator says otherwise", async () => {
    const { admin, email } = await workspace();
    const form = await admin.get("/settings/members");
    assert.equal(formValues(form)["mustChange"], "1", "the box is ticked to begin with");
    await admin.post("/settings/members", { ...formValues(form), name: "New", email: email("new"), password: PASSWORD, role: "agent" });
    assert.equal((await signIn(new Browser(app.origin), email("new"), PASSWORD)).path, "/settings/account");
  });

  test("the JSON API resets passwords too, for administrators and within their workspace", async () => {
    const { email } = await workspace("agent");
    const other = await workspace();
    const admin = await api(email("ada"), PASSWORD);
    const { body } = await admin.get("/api/workspace/members");
    assert.deepEqual(body.items.map((m: Json) => [m.name, m.role, m.blocked]), [["Ada Admin", "admin", false], ["Member 0", "agent", false]]);
    const [ada, agent] = body.items;

    const agentsOwn = await api(email("m0"), PASSWORD);
    assert.equal((await agentsOwn.get("/api/workspace/members")).status, 403);
    assert.equal((await agentsOwn.post(`/api/workspace/members/${ada.id}/password`)).status, 403);
    assert.equal((await (await api(other.email("ada"), PASSWORD)).post(`/api/workspace/members/${agent.id}/password`)).status, 404);
    assert.equal((await other.admin.post(`/settings/members/${agent.id}/password`)).status, 404);
    assert.equal((await admin.post(`/api/workspace/members/${ada.id}/password`)).status, 403, "one's own is changed, not reset");
    assert.equal((await agentsOwn.get("/api/tickets")).status, 200, "none of this touched the member");

    const { temporaryPassword } = (await admin.post(`/api/workspace/members/${agent.id}/password`)).body;
    assert.equal((await agentsOwn.get("/api/session")).status, 401);
    assert.equal((await signIn(new Browser(app.origin), email("m0"), temporaryPassword)).path, "/settings/account");
  });

  test("letting a member back in takes a seat, like adding one", async () => {
    const { admin, email } = await workspace("agent", "agent", "agent", "agent");
    const first = await memberAt(admin, email("m0"));
    await admin.post(first, { role: "agent", disabled: "1" });
    await admin.post("/settings/members", { name: "Fifth", email: email("fifth"), password: PASSWORD, role: "agent" });
    const refused = await admin.post(first, { role: "agent" });
    assert.equal(flash(refused), "All 5 seats of the Free plan are in use.");
    assert.match(mainText(refused), /5 of 5 members/);
    // Who is already inside a full workspace can still be given another role.
    assert.equal(flash(await admin.post(await memberAt(admin, email("m1")), { role: "viewer" })), "Saved.");
  });

  test("two administrators who remove each other at once leave one", async () => {
    const { admin, email, members } = await workspace("admin");
    const [second] = members;
    assert.ok(second);
    const [toSecond, toFirst] = [await memberAt(admin, email("m0")), await memberAt(second, email("ada"))];
    for (let round = 0; round < 6; round++) {
      await Promise.all([admin.post(toSecond, { role: "viewer" }), second.post(toFirst, { role: "viewer" })]);
      const left = query(`SELECT u.email FROM sys_users u JOIN sys_user_roles r ON r.user_id = u.id JOIN sys_tenants t ON t.id = u.tenant_id WHERE r.role = 'admin' AND t.name = ?`, email("x").slice(2));
      assert.equal(left.length, 1);
      await (left[0]?.["email"] === email("ada") ? admin.post(toSecond, { role: "admin" }) : second.post(toFirst, { role: "admin" }));
    }
  });

  test("whoever runs the server can let the only administrator back in", async () => {
    const { email, members } = await workspace("agent");
    const run = (address: string): { status: number | null; stdout: string; stderr: string } => spawnSync(binary, ["-db", database, "reset-password", address], { encoding: "utf8" });
    const password = /New password: (\S+)/.exec(run(email("ada")).stdout)?.[1] ?? "";
    const tab = new Browser(app.origin);
    assert.equal((await signIn(tab, email("ada"), password)).path, "/settings/account");
    assert.equal((await tab.post("/settings/account", { currentPassword: password, newPassword: NEW, repeatPassword: NEW })).path, "/tickets");
    assert.ok(links(await tab.get("/tickets")).has("Members"));

    const nobody = run("nobody@nowhere.example");
    assert.notEqual(nobody.status, 0);
    assert.match(nobody.stderr, /nobody has the email address/);
    // Someone who is kept out stays out while there is an administrator to ask.
    await tab.post(await memberAt(tab, email("m0")), { role: "agent", disabled: "1" });
    assert.match(run(email("m0")).stderr, /is blocked/);
    assert.match((await members[0]!.get("/tickets")).path, /^\/login/);

    // With none left, there would be no way back from inside the application.
    const db = new DatabaseSync(database);
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(`UPDATE sys_users SET disabled_at = '2026-01-01T00:00:00.000Z' WHERE email = ?`).run(email("ada"));
    db.close();
    const rescued = /New password: (\S+)/.exec(run(email("m0")).stdout)?.[1] ?? "";
    const heir = new Browser(app.origin);
    assert.equal((await signIn(heir, email("m0"), rescued)).path, "/settings/account");
    await heir.post("/settings/account", { currentPassword: rescued, newPassword: NEW, repeatPassword: NEW });
    assert.ok(links(await heir.get("/tickets")).has("Members"));
  });

  test("sign-ins and changes to members are on record for administrators, and never a password", async () => {
    const { admin, email, members } = await workspace("agent");
    const [agent] = members;
    assert.ok(agent);
    const at = await memberAt(admin, email("m0"));
    await admin.post(at, { role: "lead" });
    await admin.post(at, { role: "lead", disabled: "1" });
    await admin.post(at, { role: "lead" });
    for (let i = 0; i < 2; i++) await signIn(new Browser(app.origin), email("m0"), "not-the-password");
    const tab = await signedIn(email("m0"), PASSWORD);
    await tab.post("/logout");
    for (let i = 0; i < 9; i++) await signIn(new Browser(app.origin), email("m0"), "not-the-password");

    const page = await admin.get("/settings/security");
    assert.deepEqual(tableRows(page).map(([, event, who, whom]) => [event, who, whom]), [
      ["Held back after repeated wrong passwords", "—", "Member 0"],
      ["Signed out", "Member 0", "Member 0"],
      ["Signed in after 2 failed attempts", "Member 0", "Member 0"],
      ["Let back in", "Ada Admin", "Member 0"],
      ["Blocked", "Ada Admin", "Member 0"],
      ["Role changed Agent → Team lead", "Ada Admin", "Member 0"],
      ["Signed in", "Member 0", "Member 0"],
      ["Member added Agent", "Ada Admin", "Member 0"],
      ["Signed in", "Ada Admin", "Ada Admin"],
      ["Workspace created", "Ada Admin", "Ada Admin"],
    ]);
    assert.ok(tableRows(page).every((row) => row[4] === "127.0.0.1"));
    assert.equal((await (await signedIn((await workspace("agent")).email("m0"), PASSWORD)).get("/settings/security")).status, 403);
    // Each failure is in the server's log; the database holds none of them one by one.
    assert.ok(app.log().split("sign-in failed").length > 10);
    const everything = readFileSync(database).toString("latin1") + app.log();
    for (const password of [PASSWORD, NEW, "not-the-password"]) assert.ok(!everything.includes(password));
  });

  test("a page says who a record belongs to by name, and the API by id", async () => {
    const { admin, email } = await workspace();
    await admin.post("/customers/new", { name: "Named", email: "n@customer.example" });
    const list = await admin.get("/customers");
    assert.equal(tableRows(list)[0]?.at(-1), "Ada Admin");
    assert.match(mainText(await admin.get(links(list).get("Named") ?? "")), /Owner Ada Admin/);
    const { body } = await (await api(email("ada"), PASSWORD)).get("/api/customers");
    assert.match(body.items[0].ownerId, /^[0-9a-f-]{36}$/);
  });

  test("a record without a version is not overwritten by someone who has not seen the last change", async () => {
    const { admin, email } = await workspace("admin");
    const second = await signedIn(email("m0"), PASSWORD);
    await admin.post("/customers/new", { name: "Shared", email: "s@customer.example", phone: "100" });
    const edit = `${links(await admin.get("/customers")).get("Shared")}/edit`;
    const [hers, his] = [await admin.get(edit), await second.get(edit)];
    assert.equal(flash(await admin.post(edit, { ...formValues(hers), phone: "111" })), "Saved.");

    // Coming back for another reason does not make the form any newer.
    const mistyped = await second.post(edit, { ...formValues(his), name: "" });
    assert.deepEqual(errors(mistyped), ["This field is required."]);
    const refused = await second.post(edit, { ...formValues(mistyped), name: "Shared Ltd" });
    assert.equal(refused.status, 422);
    assert.deepEqual(errors(refused), ["Someone else changed this while you were working. Check your changes and save again."]);
    assert.match(mainText(refused), /Saved by someone else: 111/, "what would be lost is shown");
    assert.match(mainText(await admin.get(edit.replace("/edit", ""))), /Phone 111/);

    assert.equal(flash(await second.post(edit, { ...formValues(refused), phone: "111" })), "Saved.");
    assert.deepEqual(listed(await admin.get("/customers")), ["Shared Ltd"]);
    assert.match(mainText(await admin.get(edit.replace("/edit", ""))), /Phone 111/);

    // Leaving out which record was seen is not a way around it.
    const { version: _, ...without } = formValues(await second.get(edit));
    assert.equal((await second.post(edit, { ...without, name: "Unseen" })).status, 422);
  });

  test("a versioned record is not saved without its version either, and a protected value is not logged", async () => {
    const { admin, email } = await workspace();
    await admin.post("/customers/new", { name: "C", email: "c@customer.example" });
    const customerId = /<option value="([^"]+)">C</.exec((await admin.get("/tickets/new")).html)?.[1];
    const href = links(await admin.post("/tickets/new", { subject: "Secret matter", description: "the first secret", customerId, priority: "normal" })).get("Secret matter");
    assert.ok(href);
    const form = await admin.get(`${href}/edit`);
    assert.ok(hidden(form, "version"));
    const { version: _, ...without } = formValues(form);
    assert.equal((await admin.post(`${href}/edit`, { ...without, subject: "No version" })).status, 422);

    assert.equal(flash(await admin.post(`${href}/edit`, { ...formValues(form), description: "the second secret", priority: "high" })), "Saved.");
    const text = mainText(await admin.get(href));
    assert.match(text, /Description: \(not logged\) → \(not logged\)/);
    assert.match(text, /Priority: Normal → High/);
    const logged = query(`SELECT group_concat(changes) AS all_changes FROM sys_audit_log`)[0]?.["all_changes"];
    assert.ok(typeof logged === "string" && !logged.includes("secret"));
    const history = (await (await api(email("ada"), PASSWORD)).get(`/api/tickets/${href.split("/").pop()}/history`)).body;
    const [change] = history.items[0].changes.filter((c: Json) => c.field === "description");
    assert.deepEqual(change, { field: "description", old: null, new: null });
    assert.equal(formAction(await admin.get("/settings/account"), "/settings/account"), "/settings/account");
  });
});
