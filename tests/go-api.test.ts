import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { helpdeskCompact } from "../src/examples/helpdesk/compact.ts";
import { Browser, compileGoApp, findGo, generateGoApp, generateGoSystem, listed, startApp, type RunningApp } from "../src/examples/helpdesk/harness.ts";
import { loadDemoData, seedDemo, type DemoUser } from "../src/examples/helpdesk/seed.ts";
import { invoicingApp } from "../src/examples/invoicing/app.ts";
import { supportSystem } from "../src/examples/support/system.ts";

/**
 * The JSON API of generated applications, built and run for real.
 *
 * Every answer is held against the application's own `openapi.json`: the
 * status must be one the operation documents, and the body must fit its
 * schema with nothing in it that the schema does not name.
 */

const go = findGo();
const skip = go === undefined ? "Go is not installed" : false;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

/** What is wrong with a value according to a schema of the document. */
function mismatches(document: Json, schema: Json, value: Json, at = "$"): string[] {
  if (schema.$ref !== undefined) return mismatches(document, document.components.schemas[schema.$ref.split("/").pop()], value, at);
  if (schema.anyOf !== undefined) {
    const tried = schema.anyOf.map((s: Json) => mismatches(document, s, value, at));
    return tried.some((found: string[]) => found.length === 0) ? [] : tried[0];
  }
  const actual = value === null ? "null" : Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value;
  const types: string[] = schema.type === undefined ? [] : [schema.type].flat();
  if (types.length > 0 && !types.includes(actual) && !(actual === "integer" && types.includes("number"))) return [`${at} is ${actual}, not ${types.join(" or ")}`];
  if (value === null) return [];
  const out: string[] = [];
  if (schema.enum !== undefined && !schema.enum.includes(value)) out.push(`${at} is ${JSON.stringify(value)}, not one of ${schema.enum.join(", ")}`);
  if (schema.format === "date-time" && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(value)) out.push(`${at} is no date-time: ${value}`);
  if (schema.format === "date" && !/^\d{4}-\d\d-\d\d$/.test(value)) out.push(`${at} is no date: ${value}`);
  if (schema.format === "uuid" && !/^[0-9a-f-]{36}$/.test(value)) out.push(`${at} is no uuid: ${value}`);
  if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) out.push(`${at} does not match ${schema.pattern}: ${value}`);
  if (actual === "array" && schema.items !== undefined) value.forEach((item: Json, i: number) => out.push(...mismatches(document, schema.items, item, `${at}[${i}]`)));
  if (actual === "object" && schema.properties !== undefined) {
    for (const name of schema.required ?? []) if (!(name in value)) out.push(`${at}.${name} is missing`);
    for (const [name, item] of Object.entries(value)) {
      if (schema.properties[name] === undefined) out.push(`${at}.${name} is not in the contract`);
      else out.push(...mismatches(document, schema.properties[name], item, `${at}.${name}`));
    }
  }
  return out;
}

interface Answer {
  readonly status: number;
  readonly body: Json;
  readonly headers: Headers;
}

/** A program that uses the API, and checks every answer against the contract. */
class Client {
  cookie = "";
  readonly origin: string;
  readonly document: Json;
  constructor(origin: string, document: Json) {
    this.origin = origin;
    this.document = document;
  }

  /** The documented operation for a request, the most literal path first. */
  private operation(method: string, path: string): Json {
    const parts = path.split("/");
    const literal = (template: string): number => template.split("/").filter((s) => !s.startsWith("{")).length;
    const found = Object.keys(this.document.paths)
      .filter((t) => t.split("/").length === parts.length && t.split("/").every((s, i) => s.startsWith("{") || s === parts[i]))
      .sort((a, b) => literal(b) - literal(a))
      .find((t) => this.document.paths[t][method.toLowerCase()] !== undefined);
    return found === undefined ? undefined : this.document.paths[found][method.toLowerCase()];
  }

  async call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
    const response = await fetch(new URL(path, this.origin), {
      method,
      redirect: "manual",
      headers: { ...(this.cookie !== "" ? { cookie: this.cookie } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    });
    for (const line of response.headers.getSetCookie()) this.cookie = line.split(";")[0] ?? "";
    const text = await response.text();
    const type = response.headers.get("content-type") ?? "";
    const parsed = type.includes("json") ? JSON.parse(text) : text;

    const operation = this.operation(method, path.split("?")[0] ?? path);
    if (operation !== undefined) {
      const documented = operation.responses[String(response.status)] ?? operation.responses["default"];
      const undocumented = operation.responses[String(response.status)] === undefined && ![400, 413, 415].includes(response.status) && parsed?.code !== "cross_origin";
      assert.ok(!undocumented, `${method} ${path} answered ${response.status}, which the contract does not mention: ${text}`);
      const media = documented.content?.[type.split(";")[0] ?? ""];
      if (documented.content === undefined) assert.equal(text, "");
      else assert.ok(media, `${method} ${path} answered with ${type}`);
      if (type.includes("json")) assert.deepEqual(mismatches(this.document, media.schema, parsed), [], `${method} ${path}`);
    }
    return { status: response.status, body: parsed, headers: response.headers };
  }

  get = (path: string): Promise<Answer> => this.call("GET", path);
  post = (path: string, body?: unknown): Promise<Answer> => this.call("POST", path, body);
  put = (path: string, body: unknown, headers?: Record<string, string>): Promise<Answer> => this.call("PUT", path, body, headers);
  delete = (path: string): Promise<Answer> => this.call("DELETE", path);

  async signIn(email: string, password: string): Promise<this> {
    const { status, body } = await this.post("/api/session", { email, password });
    assert.equal(status, 200, JSON.stringify(body));
    return this;
  }
}

const contractOf = (dir: string): Json => JSON.parse(readFileSync(join(dir, "openapi.json"), "utf8"));
const errorsOf = (answer: Answer): [string, string][] => (answer.body.errors ?? []).map((e: Json) => [e.field, e.code]);
const discard = (dir: string): void => {
  if (dir !== "") rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
};
const ORIGIN = "http://localhost:5173";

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
