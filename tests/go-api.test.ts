import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { helpdeskCompact } from "../examples/apps/helpdesk/compact.ts";
import { Browser, compileGoApp, findGo, generateGoApp, listed, startApp, type RunningApp } from "../examples/apps/helpdesk/harness.ts";
import { loadDemoData, seedDemo, type DemoUser } from "../examples/apps/helpdesk/seed.ts";
import { Client, contractOf, discard, errorsOf, ORIGIN, type Answer, type Json } from "./suites/api-client.ts";

/**
 * The JSON API of generated applications, built and run for real.
 *
 * Every answer is held against the application's own `openapi.json`: the
 * status must be one the operation documents, and the body must fit its
 * schema with nothing in it that the schema does not name.
 */

const go = findGo();
const skip = go === undefined ? "Go is not installed" : false;

describe("the JSON API of the helpdesk", { skip }, () => {
  let dir = "";
  let app: RunningApp;
  let document: Json;
  const users = new Map<string, DemoUser>(loadDemoData().workspaces.flatMap((w) => [w.admin, ...w.members]).map((u) => [u.email, u]));
  const clients = new Map<string, Client>();
  const as = async (email: string): Promise<Client> => {
    const open = clients.get(email);
    if (open !== undefined) return open;
    const user = users.get(email);
    assert.ok(user);
    const client = await new Client(app.origin, document).signIn(user.email, user.password);
    clients.set(email, client);
    return client;
  };
  const [INGRID, SARA, JONAS, KARI, OLA] = ["ingrid@nordlys.example", "sara@nordlys.example", "jonas@nordlys.example", "kari@nordlys.example", "ola@fjordsykkel.example"];
  const subjects = (answer: Answer): string[] => answer.body.items.map((t: Json) => t.subject);
  const find = async (email: string, subject: string): Promise<Json> => {
    const ticket = (await (await as(email)).get("/api/tickets?limit=200")).body.items.find((t: Json) => t.subject === subject);
    assert.ok(ticket, `${email} finds "${subject}"`);
    return ticket;
  };
  const customerId = async (email: string): Promise<string> => (await (await as(email)).get("/api/customers")).body.items[0].id;
  const create = async (email: string, subject: string): Promise<Json> => {
    const made = await (await as(email)).post("/api/tickets", { subject, customerId: await customerId(email) });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return made.body;
  };
  /** What a caller sends back: the record as they read it, with changes. */
  const edited = (ticket: Json, changes: Json): Json => ({ ...ticket, ...changes });

  before(async () => {
    assert.ok(go);
    dir = mkdtempSync(join(tmpdir(), "fullstack-dsl-api-"));
    const generated = generateGoApp(helpdeskCompact, dir);
    document = contractOf(generated.dir);
    app = await startApp(compileGoApp(go, generated.dir), join(dir, "app.db"), undefined, ["-api-origins", ORIGIN]);
    await seedDemo(app.origin);
  });
  after(async () => {
    await app?.stop();
    discard(dir);
  });

  test("signing in, who is signed in, and signing out", async () => {
    const guest = new Client(app.origin, document);
    assert.equal((await guest.get("/api/session")).body.code, "unauthenticated");
    assert.equal((await guest.get("/api/tickets")).status, 401);
    assert.deepEqual(errorsOf(await guest.post("/api/session", {})), [["email", "required"], ["password", "required"]]);
    const wrong = await guest.post("/api/session", { email: SARA, password: "wrong" });
    assert.deepEqual([wrong.status, wrong.body.code], [401, "wrong_credentials"]);
    await guest.signIn(SARA, users.get(SARA)?.password ?? "");
    const { body } = await guest.get("/api/session");
    assert.deepEqual([body.user.email, body.workspace.name, body.roles], [SARA, "Nordlys Energi", ["agent"]]);
    assert.equal((await guest.delete("/api/session")).status, 204);
    assert.equal((await guest.get("/api/session")).status, 401);
  });

  test("the API and the pages show the same records to the same user", async () => {
    for (const email of [INGRID, SARA, JONAS, KARI, OLA]) {
      const tab = new Browser(app.origin);
      await tab.post("/login", { email, password: users.get(email)?.password });
      const page = await tab.get("/tickets");
      assert.deepEqual(subjects(await (await as(email)).get("/api/tickets?limit=200")).sort(), listed(page).sort(), email);
    }
  });

  test("a record out of scope, or in another workspace, is not found whatever is asked of it", async () => {
    const theirs = await find(JONAS, "Change of invoice address");
    for (const email of [SARA, OLA]) {
      const client = await as(email);
      const path = `/api/tickets/${theirs.id}`;
      assert.equal((await client.get(path)).status, 404);
      assert.equal((await client.get(`${path}/history`)).status, 404);
      assert.equal((await client.put(path, theirs)).status, 404);
      assert.equal((await client.post(`${path}/transitions/resolve`, { resolution: "It works again now." })).status, 404);
    }
    assert.equal((await (await as(KARI)).post("/api/tickets", { subject: "A viewer writes" })).status, 403);
    // A customer of another workspace cannot be pointed at either.
    const foreign = await (await as(OLA)).post("/api/tickets", { subject: "Borrowed customer", customerId: await customerId(INGRID) });
    assert.deepEqual([foreign.status, errorsOf(foreign)], [422, [["customerId", "reference"]]]);
  });

  test("what belongs to the server is not taken from a request", async () => {
    const sara = await as(SARA);
    const other = await as(INGRID);
    const { user } = (await other.get("/api/session")).body;
    const made = await sara.post("/api/tickets", { subject: "Forged", customerId: await customerId(SARA), ownerId: user.id, status: "closed", createdBy: user.id, version: 99, id: user.id });
    assert.equal(made.status, 201);
    assert.notEqual(made.body.id, user.id);
    assert.notEqual(made.body.ownerId, user.id);
    assert.deepEqual([made.body.status, made.body.version, made.body.priority], ["open", 1, "normal"]);
  });

  test("input is checked by type and by rule, and every fault is named at once", async () => {
    const sara = await as(SARA);
    const refused = await sara.post("/api/tickets", { subject: 7, priority: "whenever", customerId: "nobody", dueDate: "tomorrow", confidential: "yes" });
    assert.equal(refused.status, 422);
    assert.deepEqual(errorsOf(refused).map(([field]) => field).sort(), ["confidential", "customerId", "dueDate", "priority", "subject"]);
    assert.deepEqual(errorsOf(await sara.post("/api/tickets", {})).sort(), [["customerId", "required"], ["subject", "required"]]);
    assert.deepEqual(errorsOf(await sara.post("/api/tickets", { subject: "x".repeat(1000), customerId: await customerId(SARA) })), [["subject", "max_length"]]);
    assert.equal((await sara.post("/api/tickets", "{ not json")).status, 400);
    assert.equal((await sara.post("/api/tickets", "[]")).status, 400);
    assert.equal((await sara.post("/api/tickets", '{"subject":"a"}{"subject":"b"}')).status, 400);
    assert.equal((await sara.call("POST", "/api/tickets", "subject=x", { "content-type": "application/x-www-form-urlencoded" })).status, 415);
    assert.equal((await sara.post("/api/tickets", { subject: "x".repeat(2_000_000) })).status, 413);
  });

  test("money travels in minor units", async () => {
    const ingrid = await as(INGRID);
    const made = await ingrid.post("/api/customers", { name: "Pays a fee", email: "fee@customer.example", monthlyFee: { amountMinor: 129950, currency: "NOK" } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual(made.body.monthlyFee, { amountMinor: 129950, currency: "NOK" });
    for (const monthlyFee of [1299.5, { amountMinor: 12.5, currency: "NOK" }, { amountMinor: 100, currency: "nok" }, { amountMinor: 100 }]) {
      assert.deepEqual(errorsOf(await ingrid.post("/api/customers", { name: "Odd fee", email: "odd@customer.example", monthlyFee })).map(([field]) => field), ["monthlyFee"]);
    }
  });

  test("an update replaces the record, and only the version last read", async () => {
    const sara = await as(SARA);
    const ticket = await create(SARA, "Edit me");
    const path = `/api/tickets/${ticket.id}`;
    const { version: _version, ...unversioned } = ticket;
    assert.deepEqual(errorsOf(await sara.put(path, unversioned)), [["version", "required"]]);

    const first = await sara.put(path, edited(ticket, { description: "First", priority: "high" }));
    assert.deepEqual([first.status, first.body.description, first.body.version], [200, "First", 2]);
    const stale = await sara.put(path, edited(ticket, { description: "Second" }));
    assert.deepEqual([stale.status, stale.body.code, stale.body.current.description], [409, "version_conflict", "First"]);
    assert.equal((await sara.put(path, ticket)).status, 409, "stale, though it would change nothing");

    // What is left out goes back to what it is on a new record.
    const replaced = await sara.put(path, { subject: "Edit me", customerId: ticket.customerId, version: 2 });
    assert.deepEqual([replaced.body.description, replaced.body.priority], [null, "normal"]);
  });

  test("of many who save the same version at once, one wins", async () => {
    const sara = await as(SARA);
    const ticket = await create(SARA, "Race");
    const answers = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => sara.put(`/api/tickets/${ticket.id}`, edited(ticket, { description: `Writer ${n}` }))));
    assert.deepEqual(answers.map((a) => a.status).sort(), [200, 409, 409, 409, 409, 409]);
  });

  test("transitions take their input, keep the order of states, and end up in the history", async () => {
    const sara = await as(SARA);
    const ticket = await create(SARA, "Through its states");
    const path = `/api/tickets/${ticket.id}`;
    assert.deepEqual(errorsOf(await sara.post(`${path}/transitions/resolve`, {})), [["resolution", "required"]]);
    const resolved = await sara.post(`${path}/transitions/resolve`, { resolution: "Replaced the meter." });
    assert.deepEqual([resolved.status, resolved.body.status, resolved.body.resolution], [200, "resolved", "Replaced the meter."]);
    const again = await sara.post(`${path}/transitions/resolve`, { resolution: "Again" });
    assert.deepEqual([again.status, again.body.code], [409, "invalid_state"]);
    assert.deepEqual(errorsOf(await sara.post(`${path}/transitions/reopen`)), [["reason", "required"]]);
    assert.equal((await sara.post(`${path}/transitions/reopen`, { reason: "It failed again." })).body.status, "open");

    const whole = (await sara.get(`${path}/history`)).body;
    assert.deepEqual(whole.items.map((entry: Json) => entry.action), ["reopen", "resolve", "create"]);
    assert.equal(whole.items[0].reason, "It failed again.");
    assert.deepEqual(whole.items[0].changes, [{ field: "status", old: "resolved", new: "open" }]);
    const newest = (await sara.get(`${path}/history?limit=2`)).body;
    const rest = (await sara.get(`${path}/history?limit=2&cursor=${newest.nextCursor}`)).body;
    assert.deepEqual([...newest.items, ...rest.items], whole.items);
    assert.equal(rest.nextCursor, null);
  });

  test("a list is walked page by page without gaps or repeats, in every order", async () => {
    const ingrid = await as(INGRID);
    for (let i = 0; i < 5; i++) await create(INGRID, `Page ${i % 2 === 0 ? "x" : "X"}`); // ties, but for case
    const { schema } = document.paths["/api/tickets"].get.parameters.find((p: Json) => p.name === "sort");
    assert.ok(schema.enum.length >= 4);
    for (const sort of schema.enum) {
      const all = (await ingrid.get(`/api/tickets?limit=200&sort=${sort}`)).body;
      assert.equal(all.nextCursor, null);
      const walked: Json[] = [];
      let cursor = "";
      do {
        const page = (await ingrid.get(`/api/tickets?limit=3&sort=${sort}${cursor !== "" ? `&cursor=${cursor}` : ""}`)).body;
        assert.ok(page.items.length <= 3);
        walked.push(...page.items);
        cursor = page.nextCursor ?? "";
      } while (cursor !== "" && walked.length <= all.items.length);
      assert.deepEqual(walked.map((t) => t.id), all.items.map((t: Json) => t.id), sort);
      assert.ok(walked.length > 5);
    }
  });

  test("lists are filtered and searched, and a parameter that means nothing is refused", async () => {
    const ingrid = await as(INGRID);
    const all = (await ingrid.get("/api/tickets?limit=200")).body.items;
    const high = (await ingrid.get("/api/tickets?limit=200&priority=high")).body.items;
    assert.deepEqual(high.map((t: Json) => t.id), all.filter((t: Json) => t.priority === "high").map((t: Json) => t.id));
    assert.ok(high.length > 0 && high.length < all.length);
    assert.deepEqual(subjects(await ingrid.get("/api/tickets?q=smart%20METER")), ["Smart meter shows no readings"]);
    assert.deepEqual(subjects(await ingrid.get("/api/tickets?q=%25")), [], "a wildcard is only a character");
    for (const [query, field] of [["priorty=high", "priorty"], ["priority=whenever", "priority"], ["sort=secret", "sort"], ["priority=high&priority=low", "priority"], ["limit=0", "limit"], ["limit=100000", "limit"], ["cursor=abc", "cursor"]] as const) {
      const refused = await ingrid.get(`/api/tickets?${query}`);
      assert.deepEqual([refused.status, errorsOf(refused).map(([name]) => name)], [422, [field]], query);
    }
    assert.equal((await ingrid.get("/api/tickets?priority=high;x")).status, 400, "a filter that cannot be read is not dropped");
  });

  test("archived customers leave the list and come back; what is in use stays", async () => {
    const ingrid = await as(INGRID);
    const made = await ingrid.post("/api/customers", { name: "Comes and goes", email: "goes@customer.example" });
    assert.equal(made.status, 201);
    const { id } = made.body;
    const names = async (): Promise<string[]> => (await ingrid.get("/api/customers?limit=200")).body.items.map((c: Json) => c.name);
    const archived = await ingrid.post(`/api/customers/${id}/archive`);
    assert.notEqual(archived.body.archivedAt, null);
    assert.ok(!(await names()).includes("Comes and goes"));
    assert.equal((await ingrid.post(`/api/customers/${id}/archive`)).status, 200, "asking twice is no mistake");
    assert.equal((await ingrid.post(`/api/customers/${id}/restore`)).body.archivedAt, null);
    assert.ok((await names()).includes("Comes and goes"));

    const teams = (await ingrid.get("/api/teams")).body.items;
    const used = await ingrid.delete(`/api/teams/${teams[0].id}`);
    assert.deepEqual([used.status, used.body.code], [409, "in_use"]);
    const spare = (await ingrid.post("/api/teams", { name: "Spare" })).body;
    assert.deepEqual(errorsOf(await ingrid.post("/api/teams", { name: "Spare" })), [["name", "unique"]]);
    assert.equal((await ingrid.delete(`/api/teams/${spare.id}`)).status, 204);
    assert.equal((await ingrid.get(`/api/teams/${spare.id}`)).status, 404);
  });

  test("nested records are held to what the caller may see of them", async () => {
    const theirs = await find(JONAS, "Change of invoice address");
    const path = `/api/customers/${theirs.customerId}`;
    const whole = await (await as(INGRID)).get(path);
    assert.ok(whole.body.tickets.some((t: Json) => t.id === theirs.id));
    const seen = await (await as(SARA)).get(path);
    if (seen.status === 200) assert.ok(!seen.body.tickets.some((t: Json) => t.id === theirs.id));
    else assert.equal(seen.status, 404);
  });

  test("pages of other sites are kept out, but for the origins the operator allows", async () => {
    const sara = await as(SARA);
    const body = { subject: "From elsewhere", customerId: await customerId(SARA) };
    const evil = await sara.call("POST", "/api/tickets", body, { origin: "https://evil.example", "sec-fetch-site": "cross-site" });
    assert.deepEqual([evil.status, evil.body.code], [403, "cross_origin"]);
    const read = await sara.call("GET", "/api/tickets", undefined, { origin: "https://evil.example" });
    assert.equal(read.headers.get("access-control-allow-origin"), null);

    const friendly = await sara.call("POST", "/api/tickets", body, { origin: ORIGIN, "sec-fetch-site": "same-site" });
    assert.equal(friendly.status, 201);
    assert.equal(friendly.headers.get("access-control-allow-origin"), ORIGIN);
    const asked = await sara.call("OPTIONS", "/api/tickets", undefined, { origin: ORIGIN, "access-control-request-method": "POST" });
    assert.equal(asked.status, 204);
    assert.match(asked.headers.get("access-control-allow-methods") ?? "", /POST/);
    // The pages' own forms trust nobody but themselves.
    assert.equal((await sara.call("POST", "/logout", undefined, { origin: ORIGIN, "sec-fetch-site": "same-site" })).status, 403);
  });

  test("an address or method that is not there is said so in the same format", async () => {
    const sara = await as(SARA);
    const lost = await sara.get("/api/nothing");
    assert.deepEqual([lost.status, lost.body.code, lost.headers.get("content-type")], [404, "not_found", "application/problem+json"]);
    const wrong = await sara.delete("/api/tickets");
    assert.deepEqual([wrong.status, wrong.headers.get("allow")], [405, "GET, POST"]);
  });
});
