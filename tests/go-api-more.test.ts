import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { Browser, compileGoApp, findGo, generateGoApp, generateGoSystem, listed, startApp, type RunningApp } from "../examples/apps/helpdesk/harness.ts";
import { invoicingApp } from "../examples/apps/invoicing/app.ts";
import { supportSystem } from "../examples/apps/support/system.ts";
import { Client, contractOf, discard, errorsOf } from "./suites/api-client.ts";

/**
 * The JSON API of generated applications, built and run for real.
 *
 * Every answer is held against the application's own `openapi.json`: the
 * status must be one the operation documents, and the body must fit its
 * schema with nothing in it that the schema does not name.
 */

const go = findGo();
const skip = go === undefined ? "Go is not installed" : false;

describe("the JSON API of a system", { skip }, () => {
  test("one API stands behind both clients, with the server's rules", async () => {
    assert.ok(go);
    const dir = mkdtempSync(join(tmpdir(), "fullstack-dsl-api-system-"));
    let app: RunningApp | undefined;
    try {
      const generated = generateGoSystem(supportSystem, dir);
      app = await startApp(compileGoApp(go, generated.dir), join(dir, "app.db"));
      const password = "a long enough password";
      const tab = new Browser(app.origin);
      await tab.post("/desk/signup", { workspace: "W", name: "Admin", email: "admin@s.example", password });
      for (const [name, role] of [["Agent", "agent"], ["Kari", "customer"], ["Ola", "customer"]]) await tab.post("/desk/settings/members", { name, email: `${name}@s.example`, password, role });
      const signIn = (name: string): Promise<Client> => new Client(app?.origin ?? "", contractOf(generated.dir)).signIn(`${name}@s.example`, password);
      const [agent, kari, ola] = [await signIn("agent"), await signIn("kari"), await signIn("ola")];

      const ticket = (await kari.post("/api/tickets", { subject: "From an app" })).body;
      assert.deepEqual(listed(await tab.get("/desk/tickets")), ["From an app"]);
      assert.equal((await ola.get(`/api/tickets/${ticket.id}`)).status, 404);
      assert.equal((await kari.post(`/api/tickets/${ticket.id}/transitions/resolve`, { resolution: "Mine" })).status, 403);
      assert.equal((await kari.get("/api/teams")).status, 403);

      // Kari cannot pick a team, but sending back the one the desk chose is no attempt to.
      for (const name of ["One", "Two"]) await tab.post("/desk/teams/new", { name });
      const admin = await signIn("admin");
      const [first, second] = (await admin.get("/api/teams?sort=name")).body.items;
      const assigned = (await agent.put(`/api/tickets/${ticket.id}`, { ...ticket, teamId: first.id })).body;
      assert.equal(assigned.teamId, first.id);
      const sent = await kari.put(`/api/tickets/${ticket.id}`, { ...(await kari.get(`/api/tickets/${ticket.id}`)).body, description: "More" });
      assert.deepEqual([sent.status, sent.body.teamId], [200, first.id]);
      assert.deepEqual(errorsOf(await kari.put(`/api/tickets/${ticket.id}`, { ...sent.body, teamId: second.id })), [["teamId", "field_forbidden"]]);

      // Nor can she jump the queue, or read what the desk says about it.
      assert.deepEqual(errorsOf(await kari.put(`/api/tickets/${ticket.id}`, { ...sent.body, priority: "urgent" })), [["priority", "field_forbidden"]]);
      assert.deepEqual(errorsOf(await kari.post("/api/tickets", { subject: "Now!", priority: "urgent" })), [["priority", "field_forbidden"]]);
      const noted = await agent.put(`/api/tickets/${ticket.id}`, { ...sent.body, priority: "urgent", internalNote: "Calls every day" });
      assert.deepEqual([noted.status, noted.body.internalNote], [200, "Calls every day"]);
      const read = (await kari.get(`/api/tickets/${ticket.id}`)).body;
      assert.deepEqual([read.priority, "internalNote" in read], ["urgent", false]);

      assert.equal((await agent.post(`/api/tickets/${ticket.id}/transitions/resolve`, { resolution: "Done" })).body.status, "resolved");
      assert.equal((await kari.post(`/api/tickets/${ticket.id}/transitions/reopen`)).body.status, "open");
      assert.ok(!app.log().includes("panic"), app.log());
    } finally {
      await app?.stop();
      discard(dir);
    }
  });
});

describe("the JSON API of a larger application", { skip }, () => {
  test("what the target cannot do is out of the contract and answers 501; the rest works", async () => {
    assert.ok(go);
    const dir = mkdtempSync(join(tmpdir(), "fullstack-dsl-api-invoicing-"));
    let app: RunningApp | undefined;
    try {
      const customerEntity = invoicingApp.entities["Customer"];
      const address = customerEntity?.fields["billingAddress"];
      assert.ok(customerEntity !== undefined && address !== undefined);
      // An address is a struct, which the target does not carry; demanded, it would keep every customer out.
      const entities = { ...invoicingApp.entities, Customer: { ...customerEntity, fields: { ...customerEntity.fields, billingAddress: { ...address, required: false } } } };
      const shared = { ...invoicingApp, entities, security: { ...invoicingApp.security, tenancy: { ...invoicingApp.security.tenancy, mode: "sharedSchema" as const } } };
      const generated = generateGoApp(shared, dir);
      const document = contractOf(generated.dir);
      app = await startApp(compileGoApp(go, generated.dir), join(dir, "app.db"));
      const password = "a-long-enough-password-1A!";
      await new Browser(app.origin).post("/signup", { workspace: "Acme", name: "Ada", email: "ada@acme.example", password });
      const ada = await new Client(app.origin, document).signIn("ada@acme.example", password);

      assert.ok(generated.diagnostics.some((d) => d.code === "GO_API_NOT_SERVED" && d.path === "operations.recordPayment"));
      for (const [method, path] of [["POST", "/api/payments"], ["GET", "/api/dashboard/stats"], ["POST", "/webhooks/payments"]] as const) {
        assert.equal(document.paths[path], undefined, path);
        const answer = await ada.call(method, path);
        assert.deepEqual([answer.status, answer.body.code], [501, "not_implemented"], path);
      }

      const customer = await ada.post("/api/customers", { name: "=SUM(A1)", orgNumber: "923609016", email: "c@acme.example", creditLimit: { amountMinor: 500000, currency: "NOK" } });
      assert.equal(customer.status, 201, JSON.stringify(customer.body));
      const invoice = await ada.post("/api/invoices", { customerId: customer.body.id, issueDate: "2026-12-01", dueDate: "2026-12-31" });
      assert.equal(invoice.status, 201, JSON.stringify(invoice.body));
      assert.equal(invoice.body.customer.id, customer.body.id);
      assert.deepEqual(invoice.body.lines, []);
      const issue = await ada.post(`/api/invoices/${invoice.body.id}/transitions/issue`);
      assert.deepEqual([issue.status, issue.body.code], [409, "guard_failed"]);

      const csv = await ada.get("/api/customers/export.csv");
      const [header = "", row = ""] = String(csv.body).split("\n");
      assert.ok(header.includes("creditLimit.amountMinor,creditLimit.currency"), header);
      assert.ok(row.includes("'=SUM(A1)") && row.includes("500000,NOK"), row);
      assert.ok(!app.log().includes("panic"), app.log());
    } finally {
      await app?.stop();
      discard(dir);
    }
  });
});
