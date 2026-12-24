import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { Browser, choices, compileGoApp, errors, findGo, flash, formValues, generateGoApp, hidden, isDisabled, mainText, startApp, textOf, type FormFields, type Page, type RunningApp } from "../examples/apps/helpdesk/harness.ts";
import { messagesFor } from "../examples/generators/go/messages.ts";
import { defineCompactApp, defineEnum, f, type AppSpec } from "../examples/toolkit/index.ts";
import { Client, contractOf, discard, errorsOf, type Json } from "./suites/api-client.ts";

/**
 * What saving does to a record: what is written is what somebody changed,
 * nothing else, and the audit trail says the same.
 */

const go = findGo();
const PASSWORD = "a-long-enough-password";
const ADA = "ada@first.example";
const EXACT = 2 ** 53 - 1;

const shop = defineCompactApp({
  app: { id: "shop", name: "Shop", version: "0.1.0" },
  tenancy: { mode: "sharedSchema", allowSelfServiceSignup: false },
  roles: {
    admin: { label: "Administrator", admin: true },
    clerk: { label: "Clerk", can: { Item: { read: true, write: true }, Customer: { read: "own", write: "own" }, Code: { read: true, write: true }, Safe: { read: true, write: true } } },
  },
  enums: { Size: defineEnum([{ value: "small", label: "Small" }, { value: "large", label: "Large" }]) },
  entities: {
    Item: {
      label: "Item",
      pluralLabel: "Items",
      primaryKey: { kind: "autoincrement" },
      traits: ["auditable"],
      access: { read: true, write: true, triage: true },
      fieldAccess: { fee: { write: "triage" } },
      fields: {
        title: f.string({ label: "Title", required: true, maxLength: 80, searchable: true }),
        note: f.text({ label: "Note" }),
        pin: f.string({ label: "Pin", maxLength: 40, privacy: "secret" }),
        weight: f.decimal({ label: "Weight", precision: 8, scale: 2, immutable: true, sortable: true }),
        fee: f.decimal({ label: "Fee", precision: 8, scale: 2 }),
        price: f.money({ label: "Price", defaultCurrency: "NOK" }),
        budget: f.money({ label: "Budget", defaultCurrency: "EUR", allowedCurrencies: ["EUR", "USD"] }),
        at: f.datetime({ label: "At" }),
        opens: f.time({ label: "Opens" }),
        spent: f.duration({ label: "Spent", unit: "minutes" }),
        count: f.int({ label: "Count" }),
        done: f.bool({ label: "Done" }),
        size: f.enum("Size", { label: "Size" }),
        sku: f.string({ label: "SKU", maxLength: 20, pattern: "^[A-Z]+$" }),
        customerId: f.ref("Customer", { label: "Customer" }),
        codeId: f.ref("Code", { label: "Code", filterable: true }),
      },
      list: ["title", "spent", "weight"],
      screens: "auto",
    },
    Customer: {
      label: "Customer",
      pluralLabel: "Customers",
      traits: ["owned"],
      access: { read: ["own", "all"], write: ["own", "all"] },
      fields: { name: f.string({ label: "Name", required: true, maxLength: 80 }) },
      screens: "auto",
    },
    Code: {
      label: "Code",
      pluralLabel: "Codes",
      primaryKey: { kind: "natural", field: "code" },
      traits: ["auditable"],
      access: { read: true, write: true },
      fields: { code: f.string({ label: "Code", required: true, maxLength: 40, caseInsensitive: true }), name: f.string({ label: "Name", required: true, maxLength: 80 }) },
      relations: { items: { kind: "hasMany", target: "Item", foreignKey: "codeId" } },
      related: [{ relation: "items", columns: ["title"] }],
      displayField: "name",
      screens: "auto",
    },
    Safe: {
      label: "Safe",
      pluralLabel: "Safes",
      primaryKey: { kind: "autoincrement" },
      access: { read: true, write: true },
      fields: {
        name: f.string({ label: "Name", required: true, maxLength: 80 }),
        pin: f.string({ label: "Pin", required: true, maxLength: 40, privacy: "secret" }),
        token: f.string({ label: "Token", maxLength: 40, writeOnly: true }),
        armed: f.bool({ label: "Armed", privacy: "secret" }),
        level: f.enum("Size", { label: "Level", required: true, default: "small", privacy: "secret" }),
        seal: f.string({ label: "Seal", maxLength: 40, immutable: true, writeOnly: true }),
        starts: f.datetime({ label: "Starts", required: true, default: "2026-05-01T10:00:30Z" }),
      },
      form: ["name", "pin", "token", "armed", "level", "seal", "starts"],
      screens: "auto",
    },
    Country: {
      label: "Country",
      pluralLabel: "Countries",
      traits: ["sharedAcrossTenants", "auditable"],
      access: { read: true, write: true },
      fields: { name: f.string({ label: "Name", required: true, maxLength: 80 }) },
      screens: "auto",
    },
  },
  menu: ["Item", { label: "Registers", items: ["Customer", "Code", "Country"] }],
});
const items = shop.operations["items"];
assert.ok(items?.kind === "resource");
const spec: AppSpec = { ...shop, operations: { ...shop.operations, items: { ...items, enableCsvExport: true } } };

describe("saving a record in a generated application", { skip: go === undefined ? "Go is not installed" : false }, () => {
  let dir = "";
  let sources = "";
  let binary = "";
  let app: RunningApp;
  let db: DatabaseSync;
  let ada: Browser;
  let ben: Browser;
  let api: Client;
  let clerk: Client;
  const running: RunningApp[] = [];
  let databases = 0;
  const start = async (...flags: string[]): Promise<RunningApp> => {
    const started = await startApp(binary, join(dir, `other${++databases}.db`), undefined, flags);
    running.push(started);
    return started;
  };

  before(
    async () => {
      assert.ok(go);
      dir = mkdtempSync(join(tmpdir(), "fullstack-dsl-saving-"));
      sources = generateGoApp(spec, dir).dir;
      binary = compileGoApp(go, sources);
      app = await startApp(binary, join(dir, "app.db"), undefined, ["-timezone", "Europe/Oslo"]);
      ada = new Browser(app.origin);
      const home = await ada.post("/signup", { workspace: "W", name: "Ada", email: ADA, password: PASSWORD });
      assert.equal(home.path, "/items", errors(home).join(" "));
      await ada.post("/settings/members", { name: "Ben", email: "ben@first.example", password: PASSWORD, role: "clerk" });
      ben = new Browser(app.origin);
      await ben.post("/login", { email: "ben@first.example", password: PASSWORD });
      api = await new Client(app.origin, contractOf(sources)).signIn(ADA, PASSWORD);
      clerk = await new Client(app.origin, contractOf(sources)).signIn("ben@first.example", PASSWORD);
      db = new DatabaseSync(join(dir, "app.db"));
      db.exec("PRAGMA busy_timeout = 5000");
    },
    { timeout: 600_000 },
  );
  after(async () => {
    db?.close();
    await app?.stop();
    for (const each of running) await each.stop();
    discard(dir);
  });

  const make = async (values: Json, path = "/api/items"): Promise<Json> => {
    const made = await api.post(path, values);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return made.body;
  };
  const row = (id: number): Json => db.prepare("SELECT * FROM items WHERE id = ?").get(id);
  /** What the audit trail says was changed, change by change. */
  const changes = (id: number | string, entity = "Item"): Json[] =>
    db.prepare("SELECT changes FROM sys_audit_log WHERE entity = ? AND entity_id = ? AND action = 'update' ORDER BY id").all(entity, String(id)).map((entry) => JSON.parse(String(entry["changes"])));
  const valuesOf = (page: Page, action?: string): Json => formValues(page, action);
  const editing = async (tab: Browser, id: number, more: FormFields = {}): Promise<Page> => {
    const path = `/items/${id}/edit`;
    return tab.post(path, { ...formValues(await tab.get(path)), ...more });
  };

  // Everything a form shows less of than there is.
  const full = {
    title: "Full",
    note: "\n\nfirst\nsecond",
    weight: "1.5",
    fee: "2",
    price: { amountMinor: 7036874417766413, currency: "NOK" },
    budget: { amountMinor: 1250, currency: "USD" },
    at: "2026-10-25T01:30:45.123Z",
    opens: "12:30:15",
    spent: 30,
    count: 5,
    size: "small",
    sku: "ABC",
  };

  test("a form that comes back as it was shown changes nothing, and logs nothing", async () => {
    const customer = await make({ name: "Ada's customer" }, "/api/customers");
    const { id } = await make({ ...full, customerId: customer.id });
    for (const at of [full.at, "2026-10-25T00:30:00.000Z", "2026-06-01T10:00:30.000Z", "2026-06-01T10:00:30Z"]) {
      db.prepare("UPDATE items SET at = ? WHERE id = ?").run(at, id);
      const stored = row(id);
      for (const tab of [ada, ben]) {
        const saved = await editing(tab, id);
        assert.equal(flash(saved), "Saved.", errors(saved).join(" "));
        assert.deepEqual(row(id), stored);
      }
    }
    assert.equal(row(id).done, null, "a box that was never ticked is not an answer");
    assert.deepEqual(changes(id), []);

    // A browser sends line breaks its own way.
    await editing(ada, id, { title: "Changed", note: "\r\n\r\nfirst\r\nsecond" });
    assert.deepEqual(changes(id), [{ title: { from: "Full", to: "Changed" } }]);
    const { note } = valuesOf(await ada.get(`/items/${id}/edit`));
    await editing(ada, id, { note: `${note}!` });
    assert.equal(row(id).note, `${full.note}!`, "the line breaks it begins with are there after an edit too");
  });

  test("a reference the person cannot choose stays, and one they empty is cleared", async () => {
    const customer = await make({ name: "Not Ben's" }, "/api/customers");
    const { id } = await make({ title: "One", customerId: customer.id });
    const form = await ben.get(`/items/${id}/edit`);
    assert.equal(valuesOf(form).customerId, customer.id);
    assert.equal(choices(form, "customerId").get("Not Ben's"), customer.id, "it is called what the record's own page calls it");
    assert.equal(flash(await editing(ben, id, { title: "Two" })), "Saved.");
    assert.equal(row(id).customer_id, customer.id);

    // Someone else's record is still not one to choose, nor is its name told.
    const other = await make({ name: "Hidden" }, "/api/customers");
    const refused = await editing(ben, id, { customerId: other.id });
    assert.deepEqual(errors(refused), ["Choose one of the options."]);
    assert.ok(!refused.html.includes("Hidden") && !refused.html.includes(other.id));
    assert.equal(valuesOf(refused, `/items/${id}/edit`).customerId, customer.id, "saving once more does not clear it");

    assert.equal(flash(await editing(ben, id, { customerId: "" })), "Saved.");
    assert.equal(row(id).customer_id, null);
  });

  test("what a form shows of a record overtaken by someone else does not bring the old reference back", async () => {
    const [first, second] = [await make({ name: "First" }, "/api/customers"), await make({ name: "Second" }, "/api/customers")];
    const { id } = await make({ title: "Overtaken", customerId: first.id });
    const path = `/items/${id}/edit`;
    const open = valuesOf(await ben.get(path));
    db.prepare("UPDATE items SET customer_id = ? WHERE id = ?").run(second.id, id);
    const conflict = await ben.post(path, { ...open, title: "Typed" });
    assert.match(errors(conflict).join(" "), /Someone else changed this/);
    assert.equal(row(id).title, "Overtaken");
    const again = valuesOf(conflict, path);
    assert.deepEqual([again.title, again.customerId], ["Typed", second.id]);
    assert.equal(flash(await ben.post(path, again)), "Saved.");
    assert.deepEqual([row(id).title, row(id).customer_id], ["Typed", second.id]);
  });

  test("more records than a list holds: the stored one is among them, and the form says the list is cut", async () => {
    const last = await make({ name: "Zz last" }, "/api/customers");
    const owner = db.prepare("SELECT tenant_id, owner_id FROM customers WHERE id = ?").get(last.id) as Json;
    const add = db.prepare("INSERT INTO customers (id, tenant_id, name, owner_id) VALUES (?, ?, ?, ?)");
    db.exec("BEGIN");
    for (let i = 0; i < 510; i++) add.run(`x${i}`, owner.tenant_id, `Aa ${String(i).padStart(4, "0")}`, owner.owner_id);
    db.exec("COMMIT");
    const { id } = await make({ title: "Far down", customerId: last.id });
    const form = await ada.get(`/items/${id}/edit`);
    assert.match(mainText(form), /Only the first 500 are listed\./);
    assert.equal(choices(form, "customerId").size, 502, "nothing chosen, five hundred, and the stored one");
    await editing(ada, id, { title: "Still far down" });
    assert.equal(row(id).customer_id, last.id);
    db.exec("DELETE FROM customers WHERE id LIKE 'x%'");
    assert.doesNotMatch(mainText(await ada.get(`/items/${id}/edit`)), /are listed/);
  });

  test("emptied controls clear, a new currency is a change, and a field that is closed is left alone", async () => {
    const { id } = await make({ ...full, done: true });
    const form = await ben.get(`/items/${id}/edit`);
    assert.ok(isDisabled(form, "fee") && isDisabled(form, "weight"));
    const values = valuesOf(form);
    assert.equal(values.done, "1");
    const { done: _, ...unticked } = values;
    const saved = await ben.post(`/items/${id}/edit`, { ...unticked, "budget.currency": "EUR", note: "", at: "", opens: "", spent: "", size: "", price: "", sku: "" });
    assert.equal(flash(saved), "Saved.", errors(saved).join(" "));
    const now = row(id);
    assert.deepEqual([now.done, now.budget_currency, now.budget_minor, now.note, now.at, now.opens, now.spent, now.size, now.price_minor, now.price_currency, now.sku], [0, "EUR", 1250, null, null, null, null, null, null, null, null]);
    assert.deepEqual([now.fee, now.weight, now.count, now.title], [2, 1.5, 5, "Full"]);
  });

  test("a form shown again after an error keeps both what was typed and what was not touched", async () => {
    const { id } = await make(full);
    const path = `/items/${id}/edit`;
    const refused = await editing(ada, id, { title: "", count: "6" });
    assert.deepEqual(errors(refused), ["This field is required."]);
    assert.equal(flash(await ada.post(path, { ...valuesOf(refused, path), title: "Better" })), "Saved.");
    assert.deepEqual(changes(id), [{ title: { from: "Full", to: "Better" }, count: { from: 5, to: 6 } }]);
  });

  test("a value that no longer fits the rules does not keep the rest of the record from being saved", async () => {
    const { id } = await make({ title: "Old", budget: full.budget });
    db.prepare("UPDATE items SET price_minor = 9223372036854775807, price_currency = 'NOK', sku = 'lower' WHERE id = ?").run(id);
    assert.equal(valuesOf(await ada.get(`/items/${id}/edit`)).price, "92233720368547758.07");
    assert.equal(flash(await editing(ada, id, { title: "New" })), "Saved.");
    assert.equal((db.prepare("SELECT CAST(price_minor AS TEXT) AS p FROM items WHERE id = ?").get(id) as Json).p, "9223372036854775807");
    assert.deepEqual(errors(await editing(ada, id, { sku: "other" })), ["This value has the wrong format."]);
    await editing(ada, id, { sku: "" });
  });

  test("what was read can be sent back through the API, also with fields the caller may not change", async () => {
    const { id } = await make(full);
    for (const client of [api, clerk]) {
      const { body } = await client.get(`/api/items/${id}`);
      assert.deepEqual([body.weight, body.fee], ["1.50", "2.00"], "a decimal is always written alike");
      const { title, note, weight, fee, price, budget, at, opens, spent, count, done, size, sku, customerId, codeId } = body;
      const same = { title, note, weight, fee, price, budget, at, opens, spent, count, done, size, sku, customerId, codeId };
      const answer = await client.put(`/api/items/${id}`, same);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      assert.equal((await client.put(`/api/items/${id}`, { ...same, weight: "1.5", fee: "2" })).status, 200, "the same number is the same value");
      assert.deepEqual(errorsOf(await client.put(`/api/items/${id}`, { ...same, weight: "1.51" })), [["weight", "read_only"]]);
    }
    assert.deepEqual(changes(id).filter((change) => "fee" in change || "weight" in change), []);
    assert.deepEqual(errorsOf(await clerk.put(`/api/items/${id}`, { title: "x", fee: "3" })), [["fee", "field_forbidden"]]);
  });

  test("a list ordered by a decimal is walked once from end to end", async () => {
    for (const weight of ["0.1", "0.3", "7", "7", "0.2"]) await make({ title: "Walk", weight });
    // Left behind by an earlier version's arithmetic.
    db.exec("UPDATE items SET weight = 0.19999999999999929 WHERE weight = 0.2");
    const total = (db.prepare("SELECT count(*) AS n FROM items").get() as Json).n;
    for (const sort of ["weight", "-weight"]) {
      const seen: number[] = [];
      for (let cursor: string | null = ""; cursor !== null && seen.length <= total; ) {
        const { body } = await api.get(`/api/items?sort=${sort}&limit=2${cursor === "" ? "" : `&cursor=${cursor}`}`);
        seen.push(...body.items.map((item: Json) => item.id));
        cursor = body.nextCursor;
      }
      assert.equal(seen.length, total, sort);
      assert.equal(new Set(seen).size, total, sort);
    }
  });

  test("amounts are read digit by digit, and the form and the API have the same limit", async () => {
    const { id } = await make({ title: "Amounts" });
    for (const [typed, minor] of [["70368744177664.13", 7036874417766413], ["1234567890.12", 123456789012], ["-0,5", -50], [".07", 7], ["90071992547409.91", EXACT]] as const) {
      const saved = await editing(ada, id, { price: typed });
      assert.equal(flash(saved), "Saved.", `${typed}: ${errors(saved)}`);
      assert.equal(row(id).price_minor, minor, typed);
    }
    assert.deepEqual(errors(await editing(ada, id, { price: "90071992547409.92" })), ["Must be at most 90071992547409.91."]);
    assert.deepEqual(errors(await editing(ada, id, { price: "1.005" })), ["At most 2 decimals."]);
    assert.deepEqual(errors(await editing(ada, id, { price: "1e3" })), ["Enter a number."]);
    assert.deepEqual(errors(await editing(ada, id, { count: "9007199254740992" })), [`Must be at most ${EXACT}.`]);
    const post = (value: Json): Promise<Json> => api.post("/api/items", { title: "Huge", ...value }).then(errorsOf);
    assert.deepEqual(await post({ price: { amountMinor: EXACT + 1, currency: "NOK" } }), [["price", "max"]]);
    assert.deepEqual(await post({ price: { amountMinor: -EXACT - 1, currency: "NOK" } }), [["price", "min"]]);
    assert.deepEqual(await post({ count: EXACT + 1 }), [["count", "max"]]);
    assert.deepEqual(await post({ price: { amountMinor: 1, currency: "=A1" } }), [["price", "choice"]]);
    assert.equal((await make({ title: "Largest", count: EXACT, price: { amountMinor: EXACT, currency: "NOK" } })).count, EXACT);
  });

  test("a time of day may have seconds, and is stored in one form", async () => {
    const { id } = await make({ title: "Clock", opens: "9:05:00" });
    assert.equal(row(id).opens, "09:05");
    for (const [typed, stored] of [["12:30:15", "12:30:15"], ["12:30:00", "12:30"], ["07:00", "07:00"]] as const) {
      assert.equal(flash(await editing(ada, id, { opens: typed })), "Saved.");
      assert.equal(row(id).opens, stored);
    }
    for (const opens of ["25:00", "10", "10:00:00.5", "10:00Z"]) assert.deepEqual(errorsOf(await api.post("/api/items", { title: "x", opens })), [["opens", "invalid"]], opens);
    // A default written before had seconds.
    db.prepare("UPDATE items SET opens = '12:30:00' WHERE id = ?").run(id);
    const logged = changes(id).length;
    assert.equal((await api.put(`/api/items/${id}`, { title: "Clock", opens: "12:30:00" })).status, 200);
    assert.equal(flash(await editing(ada, id, { opens: "12:30" })), "Saved.");
    assert.equal(changes(id).length, logged);
  });

  test("a secret is neither logged nor shown, also when an earlier version logged it", async () => {
    const { id } = await make({ title: "Safe", pin: "P1N" });
    assert.equal((await api.put(`/api/items/${id}`, { title: "Safe", pin: "4711-SECRET" })).status, 200);
    assert.deepEqual(changes(id), [{ pin: { redacted: true } }]);
    const { tenant_id, actor_id } = db.prepare("SELECT tenant_id, actor_id FROM sys_audit_log LIMIT 1").get() as Json;
    db.prepare("INSERT INTO sys_audit_log (tenant_id, entity, entity_id, action, actor_id, changes) VALUES (?, 'Item', ?, 'update', ?, ?)").run(tenant_id, String(id), actor_id, JSON.stringify({ pin: { from: "OLD-ONE", to: "OLD-TWO" } }));
    const page = await ben.get(`/items/${id}`);
    assert.match(mainText(page), /Pin: \(not logged\) → \(not logged\)/);
    assert.doesNotMatch(page.html, /SECRET|P1N|OLD-/);
    assert.ok(!JSON.stringify((await clerk.get(`/api/items/${id}/history`)).body).includes("OLD-"));
  });

  test("the edit form does not have the secrets of the record, and leaves them as they are", async () => {
    const stored = (id: number): Json => ({ ...db.prepare("SELECT * FROM safes WHERE id = ?").get(id) });
    const { id } = await make({ name: "One", pin: "4711-SECRET", token: "TOK-SECRET", armed: true, level: "large", seal: "SEAL-SECRET" }, "/api/safes");
    const path = `/safes/${id}/edit`;
    const before = stored(id);
    const form = await ben.get(path);
    assert.doesNotMatch(form.html, /SECRET/);
    assert.doesNotMatch(form.html, /name="(pin|token)"[^>]* required/);
    assert.match(mainText(form), /Something is stored here, and is not shown\. Leave this empty to keep it\./);
    const shown = valuesOf(form);
    assert.deepEqual([shown.pin, shown.token, shown.armed, shown.level, shown.seal], ["", "", "", "", undefined]);

    // Nothing typed, and only spaces, is not a new secret.
    assert.equal(flash(await ben.post(path, { ...shown, token: "  ", name: "Two" })), "Saved.");
    assert.deepEqual(stored(id), { ...before, name: "Two" });
    assert.equal(flash(await ben.post(path, { ...valuesOf(await ben.get(path)), pin: "NEW-PIN", armed: "0", level: "small" })), "Saved.");
    assert.deepEqual(stored(id), { ...before, name: "Two", pin: "NEW-PIN", armed: 0, level: "small" });

    // What tells one state of the record from another says nothing of the secret.
    const opened = await ben.get(path);
    db.prepare("UPDATE safes SET pin = '1234' WHERE id = ?").run(id);
    assert.equal(hidden(await ben.get(path), "version"), hidden(opened, "version"));

    // Overtaken by someone else: their name is shown, and their secrets are not.
    db.prepare("UPDATE safes SET name = 'Theirs', pin = 'THEIR-SECRET', token = 'THEIR-SECRET' WHERE id = ?").run(id);
    const conflict = await ben.post(path, { ...valuesOf(opened), pin: "MINE" });
    assert.equal(conflict.status, 422);
    assert.match(mainText(conflict), /Saved by someone else: Theirs/);
    assert.doesNotMatch(conflict.html, /SECRET/);
    assert.equal(flash(await ben.post(path, valuesOf(conflict, path))), "Saved.");
    assert.deepEqual([stored(id).pin, stored(id).token], ["MINE", "THEIR-SECRET"]);

    // With nothing stored there is nothing to keep.
    const empty = await make({ name: "Bare", pin: "x" }, "/api/safes");
    assert.doesNotMatch((await ben.get(`/safes/${empty.id}/edit`)).html, /id="f-token"[^>]*>\s*<p class="hint">/);
    assert.ok(messagesFor("nb")["form.withheld"]);
  });

  test("the API keeps the secrets a program could not have read, and confirms no guess at them", async () => {
    const stored = (id: number): Json => ({ ...db.prepare("SELECT * FROM safes WHERE id = ?").get(id) });
    const { id } = await make({ name: "One", pin: "4711", token: "TOK", armed: true, level: "large", seal: "WAX" }, "/api/safes");
    const before = stored(id);

    // What was read, with one change: the required secret is not asked for, and none is erased.
    const { id: _, ...read } = (await clerk.get(`/api/safes/${id}`)).body;
    assert.deepEqual(Object.keys(read).filter((name) => ["pin", "token", "armed", "level", "seal"].includes(name)), []);
    assert.equal((await clerk.put(`/api/safes/${id}`, { ...read, name: "Two" })).status, 200);
    assert.deepEqual(stored(id), { ...before, name: "Two" });
    assert.equal((await clerk.put(`/api/safes/${id}`, { ...read, token: null })).status, 200);
    assert.equal(stored(id).token, null, "null empties it");

    // A field that cannot be changed answers the same, whether the guess is right or wrong.
    for (const seal of ["WAX", "wrong"]) assert.deepEqual(errorsOf(await clerk.put(`/api/safes/${id}`, { ...read, seal })), [["seal", "read_only"]], seal);
  });

  test("a time that came from the field's default is in the form, and can be saved", async () => {
    const { id } = await make({ name: "Default", pin: "x" }, "/api/safes");
    const path = `/safes/${id}/edit`;
    assert.equal(valuesOf(await ada.get("/safes/new")).starts, "2026-05-01T12:00");
    const values = valuesOf(await ada.get(path));
    assert.equal(values.starts, "2026-05-01T12:00", "in Oslo");
    const saved = await ada.post(path, { ...values, name: "Renamed" });
    assert.equal(flash(saved), "Saved.", errors(saved).join(" "));
    assert.equal(Date.parse(String((db.prepare("SELECT starts FROM safes WHERE id = ?").get(id) as Json).starts)), Date.parse("2026-05-01T10:00:30Z"));
  });

  test("a reference holds the key as the record has it, however it was typed", async () => {
    await make({ code: "X1", name: "Wool" }, "/api/codes");
    const typed = await make({ title: "typed", codeId: "x1" });
    assert.equal(typed.codeId, "X1");
    const posted = await make({ title: "posted" });
    assert.equal(flash(await editing(ada, posted.id, { codeId: "x1" })), "Saved.");
    assert.equal(row(posted.id).code_id, "X1");
    for (const code of ["X1", "x1"]) {
      const found = (await api.get(`/api/items?codeId=${code}`)).body.items.map((item: Json) => item.title).sort();
      assert.deepEqual(found, ["posted", "typed"], code);
      const page = mainText(await ada.get(`/codes/${code}`));
      assert.ok(page.includes("typed") && page.includes("posted"), page);
    }
    assert.match(mainText(await ada.get(`/items/${typed.id}`)), /Wool/);
    assert.equal([...choices(await ada.get(`/items/${typed.id}/edit`), "codeId").values()].filter((code) => /^x1$/i.test(code)).length, 1);
  });

  test("a record has one address, so its history is in one place", async () => {
    const { id } = await make({ title: "Settled" });
    for (const other of [`0${id}`, `+${id}`, `${id}.0`, ` ${id}`]) {
      const path = encodeURIComponent(other);
      assert.equal((await clerk.put(`/api/items/${path}`, { title: "Unseen" })).status, 404, other);
      assert.equal((await ben.get(`/items/${path}`)).status, 404, other);
    }
    assert.equal(row(id).title, "Settled");

    // A key of letters may be found in another case. The trail has it as the record does.
    await make({ code: "Abc", name: "One" }, "/api/codes");
    assert.equal((await api.put("/api/codes/ABC", { code: "Abc", name: "Two" })).status, 200);
    assert.deepEqual([changes("Abc", "Code").length, changes("ABC", "Code").length], [1, 0]);
    assert.match(mainText(await ada.get("/codes/aBC")), /Changed Ada Name: One → Two/);
  });

  test("a record that all workspaces share can be saved, and tells no other workspace who did it", async () => {
    const country = await make({ name: "Norway" }, "/api/countries");
    assert.equal((await api.put(`/api/countries/${country.id}`, { name: "Norge" })).status, 200);
    assert.match(mainText(await ada.get(`/countries/${country.id}`)), /Changed Ada Name: Norway → Norge/);
    db.exec("INSERT INTO sys_tenants (id, name) VALUES ('t2', 'Other')");
    db.exec("INSERT INTO sys_users (id, tenant_id, email, display_name, password_hash) VALUES ('u2', 't2', 'eve@other.example', 'Eve', 'x')");
    db.prepare("INSERT INTO sys_audit_log (tenant_id, entity, entity_id, action, actor_id, reason) VALUES ('t2', 'Country', ?, 'archive', 'u2', 'Our own business')").run(country.id);
    const page = mainText(await ada.get(`/countries/${country.id}`));
    assert.match(page, /Archived Someone/);
    assert.doesNotMatch(page, /Eve|Our own business/);
  });

  test("a spreadsheet gets no formula from the export", async () => {
    await make({ code: "=1+1", name: "Trap" }, "/api/codes");
    await make({ title: "=2+2", codeId: "=1+1", weight: "-3", price: { amountMinor: -50, currency: "NOK" } });
    const csv = (await api.get("/api/items/export.csv")).body as string;
    const line = csv.split("\n").find((text) => text.includes("2+2")) ?? "";
    assert.deepEqual(line.split(",").filter((cell) => cell.includes("=") || cell.startsWith("-")), ["'=2+2", "-3.00", "-50", "'=1+1"]);
  });

  test("a search text has a limit", async () => {
    const q = contractOf(sources).paths["/api/items"].get.parameters.find((p: Json) => p.name === "q");
    assert.equal(q.schema.maxLength, 200);
    for (const length of [201, 60_000]) {
      assert.deepEqual(errorsOf(await api.get(`/api/items?q=${"a".repeat(length)}`)), [["q", "max_length"]]);
      const page = await ada.get(`/items?q=${"a".repeat(length)}`);
      assert.equal(page.status, 200);
      assert.match(page.html, /name="q" maxlength="200" value="a{200}"/);
    }
    assert.equal((await api.get(`/api/items?q=${"%25".repeat(200)}`)).status, 200);
  });

  test("a duration says what it counts, and a menu group what it holds", async () => {
    const { id } = await make({ title: "Timed", spent: 1 });
    const text = mainText(await ada.get(`/items/${id}`));
    assert.match(text, /Spent 1 minute\b(?!s)/);
    await editing(ada, id, { spent: "30" });
    assert.match(mainText(await ada.get(`/items/${id}`)), /Spent: 1 minute → 30 minutes/);
    const form = await ada.get(`/items/${id}/edit`);
    assert.match(form.html, /name="spent" value="30"[^>]*><span class="unit"[^>]*>minutes<\/span>/);
    const nav = textOf(/<nav class="nav"[^>]*>([\s\S]*?)<\/nav>/.exec(form.html)?.[1] ?? "");
    assert.equal(nav, "Items Registers Customers Codes Countries");
    for (const unit of ["ms", "seconds", "minutes", "hours", "days"]) for (const locale of ["en", "nb"]) for (const one of ["", ".one"]) assert.ok(messagesFor(locale)[`unit.${unit}${one}`], `${unit}${one} in ${locale}`);
  });

  /** Sent as it is: fetch does not let a program choose the Host header. */
  const claim = (origin: string, headers: Record<string, string>): Promise<{ status: number; html: string }> =>
    new Promise((done, failed) => {
      const body = new URLSearchParams({ workspace: "W", name: "Stranger", email: "stranger@else.example", password: PASSWORD }).toString();
      const sent = request(new URL("/signup", origin), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "content-length": Buffer.byteLength(body), ...headers } }, (answer) => {
        let html = "";
        answer.on("data", (chunk) => (html += chunk));
        answer.on("end", () => done({ status: answer.statusCode ?? 0, html }));
      });
      sent.on("error", failed);
      sent.end(body);
    });

  test("behind a proxy, a fresh installation is claimed with the code, whatever the server was told", async () => {
    const plain = await start();
    for (const headers of [{ host: "desk.example.com" }, { "x-forwarded-for": "203.0.113.9" }, { "x-forwarded-proto": "https" }, { forwarded: "for=203.0.113.9" }]) {
      const answer = await claim(plain.origin, headers as Record<string, string>);
      assert.equal(answer.status, 422, JSON.stringify(headers));
      assert.match(answer.html, /This is not the setup code\./);
    }
    for (let i = 0; i < 50 && !plain.log().includes("/signup?code="); i++) await new Promise((done) => setTimeout(done, 20));
    assert.match(plain.log(), /\/signup\?code=[A-Z2-7]{26}/, "the log has it");
    assert.equal((await claim(plain.origin, {})).status, 303, "on the machine itself none is needed");
    for (const flags of [["-trusted-proxies", "127.0.0.1"], ["-secure-cookies"]]) assert.equal((await claim((await start(...flags)).origin, {})).status, 422, flags.join(" "));
  });

  test("a header does not turn the limit per address off, only up", async () => {
    // Inside the package, so that two thousand attempts need no two thousand hashes.
    writeFileSync(
      join(sources, "saving_test.go"),
      `package main

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestTheHeaderOnlyRaisesTheLimit(t *testing.T) {
	models, err := loadModels()
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{m: models[0], cfg: &Config{}, guard: newGuard(RateLimit{})}
	r := httptest.NewRequest("POST", "/login", nil)
	r.RemoteAddr = "10.0.0.7:4000"
	r.Header.Set("X-Forwarded-For", "1.2.3.4")
	for range 2000 {
		if _, err := s.guard.crowds.take("sign-in|10.0.0.7"); err != nil {
			t.Fatal("too early")
		}
	}
	if _, err := s.authenticate(r, "a@b.example", "wrong"); err == nil || err.Error() != "too many attempts" {
		t.Errorf("after two thousand: %v", err)
	}
}

func TestAPatternThatCannotBeReadStopsTheProgram(t *testing.T) {
	kept := modelJSON
	defer func() { modelJSON = kept }()
	modelJSON = []byte(strings.Replace(string(kept), "^[A-Z]+$", "^(?=.*x).+$", 1))
	if _, err := loadModels(); err == nil || !strings.Contains(err.Error(), "the field sku of Item: the pattern") {
		t.Errorf("%v", err)
	}
}
`,
    );
    const cache = join(dir, "gotmp");
    mkdirSync(cache);
    const result = spawnSync(go ?? "go", ["test", "-run", "TheHeaderOnlyRaises|APatternThatCannot", "."], { cwd: sources, encoding: "utf8", env: { ...process.env, GOTMPDIR: cache } });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.ok(readFileSync(join(sources, "app.model.json"), "utf8").includes("^[A-Z]+$"));
  });
});
