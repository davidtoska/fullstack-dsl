import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Browser, compileGoApp, findGo, generateGoSystem, startApp, type RunningApp } from "../examples/apps/helpdesk/harness.ts";
import { supportSystem } from "../examples/apps/support/system.ts";
import { planClient, type ClientPlan, type FormPage, type ListPage, type PlanInput } from "../examples/generators/client/plan.ts";
import { compileSystem } from "../examples/toolkit/compiler/system.ts";

/**
 * The plan the Elm and the React clients are written from, against the Go
 * server: every address it names answers, with the properties it shows, and
 * takes what its forms send.
 */

const go = findGo();
const PASSWORD = "a long enough password";
const ORIGIN = "http://127.0.0.1:9001";
const compiled = compileSystem(supportSystem);
assert.ok(compiled.ok);
const plans = Object.entries(compiled.clients).map(([name, { ir, label, roles }]) => planClient(ir, { name, label, roles }).plan);

type Rec = Record<string, unknown>;

/** What the clients' own `call` does: JSON, from another origin, with the cookie. */
class Client {
  private readonly origin: string;
  private cookie = "";

  constructor(origin: string) {
    this.origin = origin;
  }

  async call(method: string, url: string, body?: unknown): Promise<{ status: number; body: Rec }> {
    const response = await fetch(this.origin + url, { method, headers: { origin: ORIGIN, "sec-fetch-site": "same-site", ...(this.cookie !== "" ? { cookie: this.cookie } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    assert.equal(response.headers.get("access-control-allow-origin"), ORIGIN);
    assert.equal(response.headers.get("access-control-allow-credentials"), "true");
    for (const line of response.headers.getSetCookie()) this.cookie = line.split(";")[0] ?? "";
    const text = await response.text();
    return { status: response.status, body: text === "" ? {} : (JSON.parse(text) as Rec) };
  }
}

describe("the clients' plans and the Go server", { skip: go === undefined ? "Go is not installed" : false, concurrency: 1 }, () => {
  const work = mkdtempSync(join(tmpdir(), "fullstack-dsl-go-clients-"));
  let app: RunningApp;
  let guarded = 0;
  const signedIn = new Map<string, Client>();

  before(async () => {
    assert.ok(go);
    const { dir } = generateGoSystem(supportSystem, work);
    app = await startApp(compileGoApp(go, dir), join(work, "test.db"), "127.0.0.1:0", ["-api-origins", ORIGIN]);
    const admin = new Browser(app.origin);
    assert.equal((await admin.post("/desk/signup", { workspace: "Nordlys", name: "Admin", email: "admin@support.example", password: PASSWORD })).status, 200);
    await admin.post("/desk/settings/members", { name: "Kari", email: "customer@support.example", role: "customer", password: PASSWORD });
    for (const role of ["admin", "customer"]) {
      const client = new Client(app.origin);
      const { status, body } = await client.call("POST", "/api/session", { email: `${role}@support.example`, password: PASSWORD });
      assert.equal(status, 200, JSON.stringify(body));
      assert.deepEqual(body["roles"], [role]);
      signedIn.set(role, client);
    }
  });
  after(async () => {
    await app?.stop();
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const who = (plan: ClientPlan): Client => {
    const client = signedIn.get(plan.roles[0] ?? "");
    assert.ok(client);
    return client;
  };
  const views = <K extends string>(plan: ClientPlan, kind: K) => plan.pages.map((page) => page.view).filter((view): view is Extract<typeof view, { kind: K }> => view.kind === kind);
  let count = 0;
  /** Something that is accepted, and new every time. */
  const value = async (client: Client, input: PlanInput): Promise<unknown> => {
    if (input.initial !== "") return input.initial;
    if (input.lookup !== null) return ((await client.call("GET", input.lookup.url)).body["items"] as Rec[])[0]?.[input.lookup.key];
    return input.choices[0]?.value ?? `Some ${input.name} ${(count += 1)}`;
  };
  const filled = async (client: Client, inputs: readonly PlanInput[]): Promise<Rec> => Object.fromEntries((await Promise.all(inputs.map(async (input) => [input.name, await value(client, input)] as const))).filter(([, given]) => given !== undefined));
  const creates = (view: FormPage): boolean => !view.edits;

  it("nobody is signed in to begin with, and a wrong password says so in words", async () => {
    const stranger = new Client(app.origin);
    assert.equal((await stranger.call("GET", "/api/session")).status, 401);
    const { status, body } = await stranger.call("POST", "/api/session", { email: "admin@support.example", password: "not the password" });
    assert.equal(status, 401);
    assert.equal(typeof body["detail"], "string");
  });

  for (const plan of plans) {
    it(`${plan.name}: forms, lists, records and transitions`, async () => {
      const client = who(plan);
      // Teams first, since tickets refer to them.
      for (const form of views(plan, "form").filter(creates).sort((a, b) => a.inputs.length - b.inputs.length)) {
        const { status, body } = await client.call("POST", form.endpoint, await filled(client, form.inputs));
        assert.equal(status, 201, JSON.stringify(body));
        const refused = await client.call("POST", form.endpoint, {});
        assert.equal(refused.status, 422, JSON.stringify(refused.body));
        const named = (refused.body["errors"] as { field: string }[]).map(({ field }) => field);
        assert.ok(named.length > 0 && named.every((name) => form.inputs.some((input) => input.name === name)), named.join());
      }

      const ids = new Map<string, string>();
      for (const list of views(plan, "list") as ListPage[]) {
        const { status, body } = await client.call("GET", list.endpoint);
        assert.equal(status, 200);
        const [first] = body["items"] as Rec[];
        assert.ok(first, `${list.endpoint} has something`);
        ids.set(list.endpoint, String(first[list.key]));
        const missing = [list.key, ...list.columns.map((column) => column.name)].filter((name) => !(name in first));
        assert.deepEqual(missing, [], list.endpoint);
        for (const filter of list.filters) {
          const wanted = filter.choices[0]?.value ?? String(((await client.call("GET", filter.lookup?.url ?? "")).body["items"] as Rec[])[0]?.[filter.lookup?.key ?? ""]);
          const found = await client.call("GET", `${list.endpoint}?${filter.name}=${wanted}`);
          assert.equal(found.status, 200, JSON.stringify(found.body));
          assert.ok((found.body["items"] as Rec[]).every((item) => item[filter.name] === wanted));
        }
        if (list.search) assert.deepEqual((await client.call("GET", `${list.endpoint}?q=nothinglikeit`)).body["items"], []);
      }

      const idFor = (endpoint: string): string => ids.get(endpoint.replace(/\/\{id\}.*$/, "")) ?? "";
      for (const form of views(plan, "form").filter((view) => view.edits)) {
        const url = form.endpoint.replace("{id}", idFor(form.endpoint));
        const { body: record } = await client.call("GET", url);
        const sent = { ...Object.fromEntries(form.carried.map(([name, from]) => [name, record[from]])), ...(await filled(client, form.inputs)), version: record["version"] };
        assert.equal((await client.call("PUT", url, sent)).status, 200);
        // Somebody who saw the record before that is told, and overwrites nothing.
        const again = { ...sent, ...(await filled(client, form.inputs)) };
        assert.equal((await client.call("PUT", url, again)).status, form.version === "body" ? 409 : 200);
        if (form.version === "body") guarded += 1;
      }
      for (const detail of views(plan, "detail")) {
        const url = detail.endpoint.replace("{id}", idFor(detail.endpoint));
        const { status, body: record } = await client.call("GET", url);
        assert.equal(status, 200);
        assert.deepEqual([detail.titleField, ...detail.fields.map((field) => field.name)].filter((name) => !(name in record)), []);
        const session = (await client.call("GET", "/api/session")).body["permissions"] as Rec;
        const possible = detail.transitions.find((t) => t.permission in session && t.from.includes(String(record[detail.state?.name ?? ""])));
        if (possible === undefined) continue;
        const moved = await client.call("POST", possible.endpoint.replace("{id}", idFor(detail.endpoint)), await filled(client, possible.inputs));
        assert.equal(moved.status, 200, JSON.stringify(moved.body));
      }
    });
  }

  it("some of those forms are for records with a version", () => {
    assert.ok(guarded > 0);
  });
});
