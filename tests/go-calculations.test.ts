import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Browser, compileGoApp, findGo, formValues, generateGoApp, mainText, startApp, type RunningApp } from "../examples/apps/helpdesk/harness.ts";
import { defineCompactApp, e, f } from "../examples/toolkit/index.ts";
import { Client, contractOf, discard, errorsOf } from "./suites/api-client.ts";

/** What the database works out, and keys that people choose, in the running application. */

const go = findGo();
const amount = { precision: 10, scale: 2 } as const;
const n = (name: string) => e.field<number>(name);
const open = { label: "Open" };

const shop = defineCompactApp({
  app: { id: "shop", name: "Shop", version: "0.1.0" },
  tenancy: { mode: "sharedSchema", allowSelfServiceSignup: true },
  roles: { admin: { label: "Administrator", admin: true } },
  entities: {
    Code: {
      label: "Code",
      pluralLabel: "Codes",
      primaryKey: { kind: "natural", field: "code" },
      traits: ["auditable"],
      fields: { code: f.string({ label: "Code", required: true, maxLength: 20 }), name: f.string({ label: "Name", maxLength: 50, searchable: true }) },
      relations: { items: { kind: "hasMany", target: "Item", foreignKey: "codeId" } },
      related: [{ relation: "items", columns: ["title"] }],
      displayField: "name",
      access: { read: true, write: true, close: true, delete: true },
      screens: "auto",
      lifecycle: {
        initial: "open",
        states: { open, closed: { label: "Closed", terminal: true } },
        transitions: { close: { label: "Close", from: "open", to: "closed", permission: "close", guard: e.and(e.gte(e.sum("items", "cost"), e.lit(0)), e.eq(e.sum("items", "price"), e.lit(0.3))) } },
      },
    },
    Safe: {
      label: "Safe",
      pluralLabel: "Safes",
      fields: { number: f.int({ label: "Number" }), name: f.string({ label: "Name", required: true, maxLength: 20, privacy: "secret" }), opens: f.datetime({ label: "Opens", default: "2026-05-01T12:00:30+02:00" }) },
      access: { read: true, write: true },
      screens: "auto",
    },
    Item: {
      label: "Item",
      pluralLabel: "Items",
      traits: ["auditable"],
      fields: {
        title: f.string({ label: "Title", required: true, maxLength: 50 }),
        codeId: f.ref("Code", { label: "Code", onDelete: "setNull" }),
        safeId: f.ref("Safe", { label: "Safe", filterable: true }),
        asked: f.decimal({ ...amount, label: "Asked" }),
        paid: f.decimal({ ...amount, label: "Paid" }),
        tax: f.decimal({ ...amount, label: "Tax", readOnly: true }),
        part: f.decimal({ precision: 20, scale: 2, label: "Part", readOnly: true }),
        wholes: f.int({ label: "Wholes", readOnly: true }),
        fixed: f.decimal({ precision: 20, scale: 3, label: "Fixed", readOnly: true, filterable: true }),
        cost: f.money({ label: "Cost", defaultCurrency: "NOK" }),
        price: f.decimal({ ...amount, label: "Price" }),
        net: f.decimal({ ...amount, label: "Net" }),
        vat: f.decimal({ ...amount, label: "VAT" }),
        total: f.decimal({ ...amount, label: "Total" }),
        used: f.int({ label: "Used" }),
        cap: f.int({ label: "Cap" }),
        pin: f.string({ label: "Pin", maxLength: 40, privacy: "secret" }),
        half: f.decimal({ ...amount, label: "Half", readOnly: true }),
        diff: f.decimal({ ...amount, label: "Diff", readOnly: true }),
        halves: f.int({ label: "Halves", readOnly: true }),
        taken: f.decimal({ precision: 20, scale: 2, label: "Taken", readOnly: true, filterable: true }),
        whole: f.decimal({ precision: 20, scale: 2, label: "Whole", readOnly: true }),
      },
      relations: { code: { kind: "belongsTo", target: "Code", foreignKey: "codeId" } },
      invariants: [
        { code: "SUM", rule: e.eq(n("total"), e.add(n("net"), n("vat"))), message: "The total must be net plus VAT" },
        { code: "HALF_USED", rule: e.gte(e.div(n("used"), n("cap")), e.lit(0.5)), message: "At least half must be used" },
        { code: "MARGIN", rule: e.gte(e.div(e.sub(n("asked"), n("paid")), n("asked")), e.lit(0.2)), message: "The margin must be at least 20 %" },
      ],
      access: { read: true, write: true, settle: true },
      form: ["title", "codeId", "cost", "price", "net", "vat", "total", "used", "cap", "pin", "safeId"],
      list: ["title", "codeId", "safeId"],
      screens: "auto",
      lifecycle: {
        initial: "open",
        states: { open, settled: { label: "Settled", terminal: true } },
        transitions: {
          settle: {
            label: "Settle",
            from: "open",
            to: "settled",
            permission: "settle",
            guard: e.eq(e.add(n("price"), e.input<number>("fee")), e.lit(20)),
            input: { fee: f.decimal({ precision: 6, scale: 1, label: "Fee", required: true }) },
            effects: [
              {
                kind: "setFields",
                target: "self",
                values: { half: e.div(n("price"), e.lit(2)), diff: e.sub(n("price"), e.input<number>("fee")), halves: e.div(n("used"), e.lit(2)), taken: e.input("fee"), whole: e.field("used") },
              },
            ],
          },
          assign: {
            label: "Assign",
            from: "open",
            to: "settled",
            permission: "settle",
            input: { to: f.ref("Code", { label: "To" }) },
            effects: [{ kind: "setFields", target: "self", values: { codeId: e.input("to"), half: e.lit("1.50"), tax: e.mul(n("net"), e.lit(0.25)), part: e.div(n("net"), e.lit(2)), wholes: e.mul(n("net"), e.lit(10)), fixed: e.lit(0.0725) } }],
          },
        },
      },
    },
  },
});

test("calculations are right to the last decimal, and a chosen key is one workspace's own", { skip: go === undefined ? "Go is not installed" : false }, async () => {
  assert.ok(go);
  const dir = mkdtempSync(join(tmpdir(), "fullstack-dsl-calculations-"));
  let app: RunningApp | undefined;
  try {
    const generated = generateGoApp(shop, dir);
    const database = join(dir, "app.db");
    app = await startApp(compileGoApp(go, generated.dir), database);
    const password = "a long enough password";
    const contract = contractOf(generated.dir);
    const enter = async (name: string) => {
      const tab = new Browser(app?.origin ?? "");
      await tab.post("/signup", { workspace: name, name: "Admin", email: `a@${name}.example`, password });
      return { tab, api: await new Client(app?.origin ?? "", contract).signIn(`a@${name}.example`, password) };
    };
    const { tab, api } = await enter("w");
    const other = await enter("v");
    const item = async (values: object): Promise<string> => {
      const made = await api.post("/api/items", { title: "x", ...values });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      return made.body.id;
    };

    // Constraints: correct sums are taken, wrong ones are not, and a fraction counts.
    for (const [net, vat, total] of [["0.10", "0.20", "0.30"], ["1.21", "0.38", "1.59"], ["99999.99", "0.01", "100000.00"]]) await item({ net, vat, total });
    assert.equal((await api.post("/api/items", { title: "x", net: "0.10", vat: "0.20", total: "0.31" })).status, 422);
    await item({ used: 3, cap: 4 });
    assert.equal((await api.post("/api/items", { title: "x", used: 1, cap: 4 })).status, 422);

    for (const [asked, paid] of [["1.00", "0.80"], ["2.00", "1.60"], ["1.40", "1.12"], ["10.00", "8.00"]]) await item({ asked, paid });
    assert.equal((await api.post("/api/items", { title: "x", asked: "1.40", paid: "1.13" })).status, 422);

    // What a transition works out.
    const settle = async (values: object, fee: string) => {
      const id = await item(values);
      const answer = await api.post(`/api/items/${id}/transitions/settle`, { fee });
      return { id, status: answer.status, body: (await api.get(`/api/items/${id}`)).body };
    };
    const settled = await settle({ price: "10.10", used: 5 }, "9.9");
    assert.equal(settled.status, 200);
    const values = ["half", "diff", "halves", "taken", "whole"].map((name) => (typeof settled.body[name] === "string" ? Number(settled.body[name]) : settled.body[name]));
    assert.deepEqual(values, [5.05, 0.2, 3, 9.9, 5]);
    assert.deepEqual([settled.body.taken, settled.body.whole], ["9.90", "5.00"], "in the one form they are stored in");
    assert.deepEqual((await api.get("/api/items?taken=9.90")).body.items.map((row: { id: string }) => row.id), [settled.id]);
    const five = await settle({ price: "5.00" }, "15");
    assert.deepEqual([five.status, Number(five.body.half), five.body.taken], [200, 2.5, "15.00"], "half of a whole price is not rounded down");

    // An input the target cannot ask for is skipped, and the rest is done.
    const assigned = await item({});
    assert.equal((await api.post(`/api/items/${assigned}/transitions/assign`, {})).status, 200);
    assert.equal(Number((await api.get(`/api/items/${assigned}`)).body.half), 1.5);

    // A half goes away from zero, whatever floating point makes of it, and a number that is written out is held to the field as well.
    for (const [net, tax, part, wholes] of [["0.06", "0.02", "0.03", 1], ["0.30", "0.08", "0.15", 3], ["0.03", "0.01", "0.02", 0], ["-0.35", "-0.09", "-0.18", -4]] as const) {
      const id = await item({ net });
      assert.equal((await api.post(`/api/items/${id}/transitions/assign`, {})).status, 200);
      const { body } = await api.get(`/api/items/${id}`);
      assert.deepEqual([body.tax, body.part, body.wholes, body.fixed], [tax, part, wholes, "0.073"], net);
    }
    assert.equal((await api.get("/api/items?fixed=0.073")).body.items.length, 5);

    // A secret called name does not name the record, neither where it is referred to nor where it is chosen.
    const safe = (await api.post("/api/safes", { number: 1, name: "S3CRET" })).body;
    assert.equal(safe.opens, "2026-05-01T10:00:30.000Z", "a default is stored in the one form a moment has");
    const kept = await item({ title: "kept", safeId: safe.id });
    for (const path of ["/items", "/items/new", `/items/${kept}`, `/items/${kept}/edit`, "/safes", `/safes/${safe.id}`]) {
      const page = await tab.get(path);
      assert.equal(page.status, 200, path);
      assert.doesNotMatch(page.html, /S3CRET/, path);
    }

    // The same key in two workspaces: neither is in the way of the other, or can be seen from it.
    for (const { api: mine } of [{ api }, other]) assert.equal((await mine.post("/api/codes", { code: "X1", name: "Mine" })).status, 201);
    assert.deepEqual(errorsOf(await api.post("/api/codes", { code: "X1", name: "Again" })), [["code", "unique"]]);
    assert.equal((await other.api.post("/api/codes", { code: "ONLY", name: "Hidden" })).status, 201);
    assert.equal((await api.get("/api/codes/ONLY")).status, 404);
    assert.equal((await api.post("/api/items", { title: "x", codeId: "ONLY" })).status, 422);
    const linked = await item({ title: "linked", codeId: "X1", price: "0.10" });
    await item({ title: "too", codeId: "X1", price: "0.20" });
    const theirs = (await other.api.post("/api/items", { title: "theirs", codeId: "X1", price: "7.00" })).body.id;
    assert.match(mainText(await tab.get(`/items/${linked}`)), /Mine/);
    assert.deepEqual((await api.get("/api/codes?q=Mine")).body.items.map((row: { code: string }) => row.code), ["X1"]);
    assert.equal((await other.api.put("/api/codes/X1", { code: "X1", name: "Theirs" })).status, 200);
    assert.equal((await api.get("/api/codes/X1")).body.name, "Mine");

    // A chosen key stays: the history, and what refers to the record, are filed under it.
    assert.deepEqual(errorsOf(await api.put("/api/codes/X1", { code: "K9", name: "Mine" })), [["code", "read_only"]]);
    assert.equal((await api.get("/api/codes/K9")).status, 404);
    await tab.post("/codes/X1/edit", { ...formValues(await tab.get("/codes/X1/edit")), code: "K9" });
    assert.equal((await api.get("/api/codes/K9")).status, 404);
    assert.equal((await api.get("/api/codes/X1/history")).body.items.length, 1);

    // Amounts whose sum has no room in a whole number: the record is still there for everyone.
    const db = new DatabaseSync(database);
    db.prepare(`UPDATE "items" SET "cost_minor" = 9223372036854775807, "cost_currency" = 'NOK' WHERE "title" IN ('linked', 'too')`).run();
    db.close();
    assert.equal((await tab.get("/codes/X1")).status, 200);
    assert.equal((await api.post("/api/codes/X1/transitions/close")).status, 200, "0.10 and 0.20 are 0.30 in a guard too");

    // Deleting a record clears what refers to it, in its own workspace only.
    assert.equal((await api.delete("/api/codes/X1")).status, 204);
    assert.equal((await api.get(`/api/items/${linked}`)).body.codeId, null);
    assert.equal((await other.api.get(`/api/items/${theirs}`)).body.codeId, "X1");

    // A secret is not in the log, whoever reads it.
    const secret = await item({ title: "secret", pin: "P1N-OLD" });
    assert.equal((await api.put(`/api/items/${secret}`, { title: "secret", pin: "P1N-NEW" })).status, 200);
    assert.doesNotMatch((await tab.get(`/items/${secret}`)).html, /P1N/);
    const log = new DatabaseSync(database, { readOnly: true });
    const logged = JSON.stringify(log.prepare(`SELECT "changes" FROM "sys_audit_log" WHERE "entity_id" = ?`).all(secret));
    log.close();
    assert.match(logged, /redacted/);
    assert.doesNotMatch(logged, /P1N/);
  } finally {
    await app?.stop();
    discard(dir);
  }
});
