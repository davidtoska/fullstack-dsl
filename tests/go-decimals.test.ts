import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Browser, compileGoApp, findGo, generateGoApp, startApp, tableRows, type RunningApp } from "../examples/apps/helpdesk/harness.ts";
import { defineCompactApp, e, f } from "../examples/toolkit/index.ts";
import { Client, contractOf, discard, errorsOf } from "./suites/api-client.ts";

const go = findGo();
const wide = { precision: 20, scale: 2 } as const;

const ledger = defineCompactApp({
  app: { id: "ledger", name: "Ledger", version: "0.1.0" },
  tenancy: "sharedSchema",
  roles: { admin: { label: "Administrator", admin: true } },
  entities: {
    Account: {
      label: "Account",
      pluralLabel: "Accounts",
      access: { read: true, write: true, settle: true },
      form: ["name", "balance"],
      fields: {
        name: f.string({ label: "Name", maxLength: 50, required: true }),
        balance: f.decimal({ ...wide, label: "Balance", required: true, default: "0" }),
        settled: f.decimal({ ...wide, label: "Settled", readOnly: true }),
        copied: f.decimal({ ...wide, label: "Copied", readOnly: true }),
      },
      list: ["name", "balance"],
      sort: { field: "balance", direction: "asc" },
      lifecycle: {
        initial: "open",
        states: { open: { label: "Open" }, settled: { label: "Settled", terminal: true } },
        transitions: {
          settle: {
            label: "Settle",
            from: "open",
            to: "settled",
            permission: "settle",
            guard: e.gt(e.field<string>("balance"), e.lit("9.00")),
            guardMessage: "Too little to settle",
            input: { fee: f.decimal({ ...wide, label: "Fee", required: true }) },
            effects: [
              { kind: "assert", condition: e.lte(e.input<string>("fee"), e.field<string>("balance")), errorCode: "FEE_TOO_HIGH", message: "The fee is more than the balance" },
              { kind: "setFields", target: "self", values: { settled: e.sub(e.field<number>("balance"), e.input<number>("fee")), copied: e.field("balance") } },
            ],
          },
        },
      },
    },
  },
  extend: { errors: { FEE_TOO_HIGH: { code: "FEE_TOO_HIGH", category: "domainRule", message: "The fee is more than the balance" } } },
});

test("decimals with more digits than a float are ordered, compared and kept as numbers", { skip: go === undefined ? "Go is not installed" : false }, async () => {
  assert.ok(go);
  const dir = mkdtempSync(join(tmpdir(), "fullstack-dsl-decimals-"));
  let app: RunningApp | undefined;
  try {
    const generated = generateGoApp(ledger, dir);
    app = await startApp(compileGoApp(go, generated.dir), join(dir, "app.db"));
    const password = "a long enough password";
    const tab = new Browser(app.origin);
    await tab.post("/signup", { workspace: "W", name: "Admin", email: "a@w.example", password });
    const api = await new Client(app.origin, contractOf(generated.dir)).signIn("a@w.example", password);

    const ids: Record<string, string> = {};
    for (const balance of ["10", "9.5", "123456789012345678.91", "-2", "0100.00"]) {
      const made = await api.post("/api/accounts", { name: balance, balance });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      ids[balance] = made.body.id;
    }
    const ordered = ["-2.00", "9.50", "10.00", "100.00", "123456789012345678.91"];

    // Every digit is kept, all are written alike, and nine comes before ten.
    const pages: string[] = [];
    for (let cursor: string | null = ""; cursor !== null; ) {
      const { body } = await api.get(`/api/accounts?sort=balance&limit=2${cursor === "" ? "" : `&cursor=${cursor}`}`);
      pages.push(...body.items.map((row: { balance: string }) => row.balance));
      cursor = body.nextCursor;
    }
    assert.deepEqual(pages, ordered);
    assert.deepEqual(tableRows(await tab.get("/accounts?sort=balance&dir=asc")).map((row) => row[1]), ordered);

    const settle = (balance: string, fee: string) => api.post(`/api/accounts/${ids[balance]}/transitions/settle`, { fee });
    assert.notEqual((await settle("-2", "0")).status, 200, "the guard compares numbers, not text");
    assert.notEqual((await settle("10", "11")).status, 200, "and so does the assertion");
    assert.equal((await settle("10", "9.5")).status, 200, '"9.50" is less than "10.00"');
    const settled = (await api.get(`/api/accounts/${ids["10"]}`)).body;
    assert.deepEqual([settled.settled, settled.copied], ["0.50", "10.00"]);
    assert.equal((await settle("123456789012345678.91", "0")).status, 200);
    assert.equal((await api.get(`/api/accounts/${ids["123456789012345678.91"]}`)).body.copied, "123456789012345678.91", "copying loses no digits");

    assert.deepEqual(errorsOf(await api.post("/api/accounts", { name: "x", balance: "1234567890123456789.00" })), [["balance", "digits"]]);
  } finally {
    await app?.stop();
    discard(dir);
  }
});
