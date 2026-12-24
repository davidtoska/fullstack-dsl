import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { e, f, resolveEntities, stableStringify, type AppIR, type AppSpec, type EntityDef, type FieldMap } from "../examples/toolkit/internals.ts";
import { buildRelationalSchema, identifier, renderDdl, sqliteGenerator, type SqlGeneratorOptions } from "../examples/generators/sql/index.ts";
import { invoicingApp } from "../examples/apps/invoicing/app.ts";
import { base, compile, expectDiagnostic, Project, taskFields, taskWith, withApp } from "./helpers.ts";

const sqlFor = (spec: AppSpec, options: SqlGeneratorOptions = {}) => {
  const out = sqliteGenerator.generate(compile(spec), options);
  return { sql: out.files[0]?.content ?? "", diagnostics: out.diagnostics ?? [] };
};

const tableOf = (spec: AppSpec, name: string) => {
  const table = buildRelationalSchema(compile(spec)).schema.tables.find((t) => t.name === name);
  assert.ok(table, `table ${name} exists`);
  return table;
};

test("entities become tables with typed, constrained columns", () => {
  const { sql, diagnostics } = sqlFor(base);
  assert.deepEqual(diagnostics, []);

  assert.match(sql, /CREATE TABLE "tasks" \(/);
  assert.match(sql, /"id" TEXT NOT NULL/);
  assert.match(sql, /"title" TEXT NOT NULL/);
  assert.match(sql, /CHECK \(length\("title"\) <= 80\)/, "SQLite ignores declared lengths, so a CHECK enforces them");
  assert.match(sql, /"status" TEXT NOT NULL DEFAULT 'open'/);
  assert.match(sql, /"estimate" INTEGER,/, "optional fields are nullable");
  assert.match(sql, /"version" INTEGER NOT NULL DEFAULT 1/);
  assert.match(sql, /"created_at" TEXT NOT NULL DEFAULT \(strftime\('%Y-%m-%dT%H:%M:%fZ', 'now'\)\)/);
  assert.match(sql, /"archived_at" TEXT,/);
  assert.match(sql, /CONSTRAINT "pk_tasks" PRIMARY KEY \("id"\)/);
  assert.match(sql, /CONSTRAINT "ck_tasks_status_enum" CHECK \("status" IN \('open', 'done'\)\)/);
  assert.match(sql, /CONSTRAINT "ck_tasks_estimate_min" CHECK \("estimate" >= 0\)/);
  assert.match(
    sql,
    /CONSTRAINT "fk_tasks_project_id" FOREIGN KEY \("project_id"\) REFERENCES "projects" \("id"\) ON DELETE RESTRICT/,
  );
  assert.match(sql, /CREATE INDEX "idx_tasks_project_id" ON "tasks" \("project_id"\);/, "referencing columns are indexed");
  assert.doesNotMatch(sql, /tenant_id/, "single-tenant apps carry no tenant column");
});

test("the generator emits the schema and its dialect-neutral snapshot", () => {
  const files = sqliteGenerator.generate(compile(base)).files;
  assert.deepEqual(files.map((f) => f.path), ["database/sqlite/schema.sql", "database/sqlite/schema.snapshot.json"]);
  const snapshot = JSON.parse(files[1]?.content ?? "");
  assert.equal(snapshot.schemaVersion, 1);
  assert.deepEqual(snapshot.tables.map((t: { name: string }) => t.name), ["projects", "tasks", "sys_audit_log"]);
  assert.deepEqual(
    snapshot.tables[1].columns.find((c: { name: string }) => c.name === "title").type,
    { kind: "varchar", length: 80 },
    "the snapshot keeps the logical type, not SQLite's storage class",
  );

  assert.equal(sqliteGenerator.generate(compile(base), { outDir: "db" }).files[0]?.path, "db/schema.sql");
});

test("traits imply infrastructure tables, which can be switched off", () => {
  const { sql } = sqlFor(base);
  assert.match(sql, /CREATE TABLE "sys_audit_log"/, "auditable => audit log");
  assert.doesNotMatch(sql, /sys_outbox|sys_jobs|sys_comments/, "nothing in the spec needs these");

  assert.doesNotMatch(sqlFor(base, { systemTables: false }).sql, /sys_/);
  assert.match(sqlFor(base, { systemTablePrefix: "app_" }).sql, /CREATE TABLE "app_audit_log"/);
  assert.match(sqlFor(base, { tableNames: { Task: "todo" } }).sql, /CREATE TABLE "todo"/);
});

test("row-local invariants become CHECK constraints; the rest is handed to the application", () => {
  const spec = withApp({
    entities: {
      Project,
      Task: taskWith({
        fields: { ...taskFields, dueDate: f.date(), startDate: f.date(), budget: f.money({ defaultCurrency: "NOK" }) },
        invariants: [
          { code: "DUE_AFTER_START", rule: e.gte(e.field<string>("dueDate"), e.field<string>("startDate")), message: "x" },
          { code: "BUDGET_WHEN_ESTIMATED", rule: e.or(e.isNull(e.field("estimate")), e.gt(e.moneyAmount(e.field("budget")), e.lit(0))), message: "x" },
          { code: "NOT_IN_THE_PAST", rule: e.gte(e.field<string>("dueDate"), e.ctx.today), message: "x" },
          { code: "PROJECT_NAMED", rule: e.isNotNull(e.field("project", "name")), message: "x" },
        ],
      }),
    },
  });
  const { sql, diagnostics } = sqlFor(spec);

  assert.match(sql, /CONSTRAINT "ck_tasks_due_after_start" CHECK \("due_date" >= "start_date"\)/);
  assert.match(sql, /CONSTRAINT "ck_tasks_budget_when_estimated" CHECK \(\("estimate" IS NULL\) OR \("budget_minor" > 0\)\)/);
  assert.doesNotMatch(sql, /not_in_the_past|project_named/);

  const skipped = diagnostics.filter((d) => d.code === "SQL_RULE_NOT_ENFORCED");
  assert.equal(skipped.length, 2);
  assert.ok(skipped.every((d) => d.severity === "info"));
  assert.match(skipped[0]?.message ?? "", /request context/);
  assert.match(skipped[1]?.message ?? "", /across a relation/);
});

test("money is stored as a minor-unit amount paired with its currency", () => {
  const spec = withApp({
    entities: {
      Project,
      Task: taskWith({
        fields: {
          ...taskFields,
          price: f.money({ defaultCurrency: "NOK", minMinor: 0, required: true, allowedCurrencies: ["NOK", "EUR"] }),
          bonus: f.money({ defaultCurrency: "NOK" }),
        },
      }),
    },
  });
  const columns = new Map(tableOf(spec, "tasks").columns.map((c) => [c.name, c]));

  assert.deepEqual(columns.get("price_minor"), { name: "price_minor", type: { kind: "bigint" }, nullable: false, field: "price" });
  assert.deepEqual(columns.get("price_currency")?.default, { kind: "value", value: "NOK" });
  assert.equal(columns.get("bonus_currency")?.default, undefined, "an optional amount gets no default currency");

  const { sql } = sqlFor(spec);
  assert.match(sql, /"price_minor" INTEGER NOT NULL/);
  assert.match(sql, /CHECK \("price_currency" IN \('NOK', 'EUR'\)\)/);
  assert.match(sql, /CONSTRAINT "ck_tasks_bonus_paired" CHECK \(\("bonus_minor" IS NULL\) = \("bonus_currency" IS NULL\)\)/);
});

test("a database-per-tenant app keeps tenant isolation out of the tables", () => {
  const { sql } = sqlFor(invoicingApp);
  assert.doesNotMatch(sql, /tenant_id/);
  assert.match(sql, /CREATE UNIQUE INDEX "uq_customers_email" ON "customers" \("email"\) WHERE "archived_at" IS NULL;/);
  assert.match(sql, /CREATE VIRTUAL TABLE "customers_fts" USING fts5\(/);
  assert.match(sql, /"billing_address" TEXT NOT NULL/, "structs are stored as JSON text");
  assert.match(sql, /CHECK \(json_valid\("billing_address"\)\)/);
  for (const table of ["sys_audit_log", "sys_outbox", "sys_jobs", "sys_idempotency_keys", "sys_sequence_counters", "sys_webhook_deliveries", "sys_comments", "sys_attachments", "sys_tags", "sys_entity_tags"]) {
    assert.match(sql, new RegExp(`CREATE TABLE "${table}"`));
  }
});

test("references follow the target's primary key type", () => {
  const spec = withApp({
    entities: {
      Project: { ...Project, primaryKey: { kind: "autoincrement" } },
      Task: taskWith({}),
    },
  });
  const { sql } = sqlFor(spec);
  assert.match(sql, /CREATE TABLE "projects" \(\n  "id" INTEGER PRIMARY KEY AUTOINCREMENT,/);
  assert.doesNotMatch(sql, /pk_projects/, "an auto-increment key is declared on the column");
  assert.match(sql, /"project_id" INTEGER NOT NULL/);
});

test("output does not depend on the key order of the IR", () => {
  const ir = compile(invoicingApp);
  const reloaded = JSON.parse(stableStringify(ir)) as AppIR;
  assert.deepEqual(sqliteGenerator.generate(reloaded).files, sqliteGenerator.generate(ir).files);
});

test("long identifiers are shortened deterministically and stay distinct", () => {
  const long = `ck_${"very_long_table_name_".repeat(4)}`;
  assert.equal(identifier("short"), "short");
  assert.equal(identifier(`${long}a`).length, 63);
  assert.notEqual(identifier(`${long}a`), identifier(`${long}b`));
  assert.equal(identifier(`${long}a`), identifier(`${long}a`));
});

test("two entities cannot give an index the same name", () => {
  // Found by writing Plane in the format: two full-text indexes, both called "search".
  const spec = withApp({
    entities: {
      Project: { ...Project, fullText: [{ name: "search", fields: ["name"] }] },
      Task: taskWith({ fullText: [{ name: "search", fields: ["title"] }] }),
    },
  });
  const { diagnostics } = sqlFor(spec);
  const collisions = diagnostics.filter((d) => d.code === "SQL_OBJECT_NAME_COLLISION");
  assert.equal(collisions.length, 1);
  assert.equal(collisions[0]?.severity, "error");
  assert.match(collisions[0]?.message ?? "", /"search"/);
  assert.match(collisions[0]?.hint ?? "", /_search"/);

  const apart = withApp({
    entities: {
      Project: { ...Project, fullText: [{ name: "projects_fts", fields: ["name"] }] },
      Task: taskWith({ fullText: [{ name: "tasks_fts", fields: ["title"] }] }),
    },
  });
  const { sql, diagnostics: none } = sqlFor(apart);
  assert.deepEqual(none.filter((d) => d.severity === "error"), []);
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
});

test("an e-mail address is the same address in any letter case; other text is not, unless it says so", () => {
  const spec = withApp({
    entities: {
      ...base.entities,
      Contact: {
        kind: "entity",
        label: "Contact",
        fields: {
          email: f.email({ required: true, unique: true }),
          handle: f.string({ maxLength: 40, unique: true, caseInsensitive: true }),
          code: f.string({ maxLength: 40, unique: true }),
        },
      },
    },
  });
  const columns = new Map(tableOf(spec, "contacts").columns.map((column) => [column.name, column.caseInsensitive === true]));
  assert.deepEqual([columns.get("email"), columns.get("handle"), columns.get("code")], [true, true, false]);

  const db = new DatabaseSync(":memory:");
  try {
    db.exec(sqlFor(spec).sql);
    const add = (id: string, email: string, handle: string, code: string): void => {
      db.prepare(`INSERT INTO "contacts" ("id", "email", "handle", "code") VALUES (?, ?, ?, ?)`).run(id, email, handle, code);
    };
    add("0193b3a0-0000-7000-8000-000000000001", "Kari@Example.com", "kari", "a1");
    assert.throws(() => add("0193b3a0-0000-7000-8000-000000000002", "kari@example.com", "other", "b2"), /UNIQUE/);
    assert.throws(() => add("0193b3a0-0000-7000-8000-000000000003", "ola@example.com", "KARI", "c3"), /UNIQUE/);
    // Plain text keeps its case: "A1" is not "a1".
    add("0193b3a0-0000-7000-8000-000000000004", "ola@example.com", "ola", "A1");

    // Stored as written, found in any case.
    const found = db.prepare(`SELECT "email" FROM "contacts" WHERE "email" = ?`).get("KARI@EXAMPLE.COM") as { email: string } | undefined;
    assert.equal(found?.email, "Kari@Example.com");
    assert.equal(db.prepare(`SELECT count(*) AS n FROM "contacts" WHERE "code" = ?`).get("a1")?.["n"], 1);
  } finally {
    db.close();
  }
});

test("predicates SQLite cannot evaluate are skipped with a note, not emitted broken", () => {
  const { sql, diagnostics } = sqlFor(invoicingApp);
  assert.doesNotMatch(sql, /ck_products_sku_pattern/);
  assert.deepEqual(diagnostics.map((d) => [d.severity, d.code]), [["info", "SQL_CONSTRAINT_SKIPPED"]]);

  const rendered = renderDdl(buildRelationalSchema(compile(base)).schema);
  assert.deepEqual(rendered.diagnostics, []);
});

// ---------------------------------------------------------------------------
// The generated SQLite schema, executed for real
// ---------------------------------------------------------------------------

function openInvoicingDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(sqlFor(invoicingApp).sql);
  return db;
}

const CUSTOMER = "0193b3a0-0000-7000-8000-000000000001";
const INVOICE = "0193b3a0-0000-7000-8000-000000000002";
const OWNER = "0193b3a0-0000-7000-8000-0000000000aa";

function seed(db: DatabaseSync): void {
  db.prepare(`INSERT INTO customers (id, name, email, billing_address, owner_id) VALUES (?, ?, ?, ?, ?)`).run(
    CUSTOMER,
    "Fjord Consulting AS",
    "post@fjord.example",
    JSON.stringify({ street: "Bryggen 1", postalCode: "5003", city: "Bergen", country: "NO" }),
    OWNER,
  );
  db.prepare(`INSERT INTO invoices (id, customer_id, issue_date, due_date, owner_id) VALUES (?, ?, ?, ?, ?)`).run(
    INVOICE,
    CUSTOMER,
    "2026-12-01",
    "2026-12-15",
    OWNER,
  );
}

test("SQLite accepts the schema and fills in the declared defaults", () => {
  const db = openInvoicingDatabase();
  seed(db);

  const customer = db.prepare("SELECT active, version, created_at, archived_at FROM customers").get();
  assert.equal(customer?.["active"], 1);
  assert.equal(customer?.["version"], 1);
  assert.match(String(customer?.["created_at"]), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(customer?.["archived_at"], null);

  const invoice = db.prepare("SELECT status, payment_method FROM invoices").get();
  assert.deepEqual({ ...invoice }, { status: "draft", payment_method: "bank_transfer" });
  db.close();
});

test("SQLite enforces the constraints the specification declares", () => {
  const db = openInvoicingDatabase();
  seed(db);
  const rejects = (sql: string, pattern: RegExp, ...params: (string | number | null)[]): void => {
    assert.throws(() => db.prepare(sql).run(...params), pattern, sql);
  };

  // Invariant DUE_DATE_BEFORE_ISSUE
  rejects(`UPDATE invoices SET due_date = '2026-11-30' WHERE id = ?`, /ck_invoices_due_date_before_issue/, INVOICE);
  // Enum membership and the state field
  rejects(`UPDATE invoices SET status = 'shipped' WHERE id = ?`, /ck_invoices_status_enum/, INVOICE);
  // Money: range, and amount/currency travel together
  rejects(`UPDATE invoices SET total_minor = -1, total_currency = 'NOK' WHERE id = ?`, /ck_invoices_total_minor_min/, INVOICE);
  rejects(`UPDATE invoices SET total_minor = 100 WHERE id = ?`, /ck_invoices_total_paired/, INVOICE);
  // Required fields and string length (enforced by a CHECK, since SQLite ignores varchar lengths)
  rejects(`UPDATE customers SET name = NULL WHERE id = ?`, /NOT NULL/, CUSTOMER);
  rejects(`UPDATE customers SET name = ? WHERE id = ?`, /CHECK/, "x".repeat(121), CUSTOMER);
  rejects(`UPDATE customers SET billing_address = 'not json' WHERE id = ?`, /CHECK/, CUSTOMER);
  // Decimal range
  rejects(
    `INSERT INTO invoice_lines (id, invoice_id, description, quantity, unit_price_minor) VALUES ('l1', ?, 'Hours', 0, 100)`,
    /ck_invoice_lines_quantity_min/,
    INVOICE,
  );
  // Foreign keys: unknown parent, and restrict on delete
  rejects(`INSERT INTO invoices (id, customer_id, issue_date, due_date, owner_id) VALUES ('i2', 'missing', '2026-12-01', '2026-12-02', ?)`, /FOREIGN KEY/, OWNER);
  rejects(`DELETE FROM customers WHERE id = ?`, /FOREIGN KEY/, CUSTOMER);
  // Partial unique index: one active customer per e-mail address
  rejects(`INSERT INTO customers (id, name, email, billing_address, owner_id) VALUES ('c2', 'Copy', 'post@fjord.example', '{}', ?)`, /UNIQUE/, OWNER);
  db.close();
});

test("SQLite honours cascade, set-null, partial uniqueness, full-text search, and the append-only audit log", () => {
  const db = openInvoicingDatabase();
  seed(db);

  // Archived customers no longer block their e-mail address.
  db.prepare(`UPDATE customers SET archived_at = '2026-12-20T00:00:00.000Z' WHERE id = ?`).run(CUSTOMER);
  db.prepare(`INSERT INTO customers (id, name, email, billing_address, owner_id) VALUES ('c2', 'Fjord Holding', 'post@fjord.example', '{}', ?)`).run(OWNER);

  // Full-text index follows inserts and updates.
  const search = (term: string): unknown[] => db.prepare(`SELECT name FROM customers_fts WHERE customers_fts MATCH ?`).all(term).map((r) => r["name"]);
  assert.deepEqual(search("consulting"), ["Fjord Consulting AS"]);
  db.prepare(`UPDATE customers SET name = 'Fjord Advisory AS' WHERE id = ?`).run(CUSTOMER);
  assert.deepEqual(search("consulting"), []);
  assert.deepEqual(search("advisory"), ["Fjord Advisory AS"]);

  // Lines are owned by their invoice (cascade); a deleted product only clears the link (set null).
  db.prepare(`INSERT INTO products (id, sku, name, unit_price_minor) VALUES ('p1', 'consulting-hour', 'Hour', 150000)`).run();
  db.prepare(`INSERT INTO invoice_lines (id, invoice_id, product_id, description, quantity, unit_price_minor) VALUES ('l1', ?, 'p1', 'Hours', 2.5, 150000)`).run(INVOICE);
  assert.deepEqual({ ...db.prepare("SELECT unit_price_currency, position FROM invoice_lines").get() }, { unit_price_currency: "NOK", position: 0 });
  db.prepare(`DELETE FROM products WHERE id = 'p1'`).run();
  assert.equal(db.prepare("SELECT product_id FROM invoice_lines").get()?.["product_id"], null);
  db.prepare(`DELETE FROM invoices WHERE id = ?`).run(INVOICE);
  assert.equal(db.prepare("SELECT count(*) AS n FROM invoice_lines").get()?.["n"], 0);

  // The audit log accepts inserts, and refuses everything that would change what it says.
  const log = db.prepare(`INSERT INTO sys_audit_log (entity, entity_id, action, occurred_at) VALUES ('Invoice', ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?))`);
  log.run(INVOICE, "deleted", "0 days");
  assert.throws(() => db.prepare(`UPDATE sys_audit_log SET action = 'edited'`).run(), /append-only/);
  assert.throws(() => db.prepare(`DELETE FROM sys_audit_log`).run(), /append-only/);
  assert.throws(() => db.prepare(`REPLACE INTO sys_audit_log (id, entity, entity_id, action) VALUES (1, 'x', 'x', 'x')`).run(), /append-only/);
  // Rows older than retentionDays may go.
  log.run(INVOICE, "ancient", "-1826 days");
  assert.equal(db.prepare(`DELETE FROM sys_audit_log WHERE action = 'ancient'`).run().changes, 1);
  assert.deepEqual(db.prepare(`SELECT id, action FROM sys_audit_log`).all().map((r) => ({ ...r })), [{ id: 1, action: "deleted" }]);
  db.close();
});

// ---------------------------------------------------------------------------
// Decimals, names and uniqueness
// ---------------------------------------------------------------------------

/** The base application with one more entity, called Item. */
const withItem = (item: Partial<Omit<EntityDef, "kind">>): AppSpec =>
  withApp({ entities: { ...base.entities, Item: { kind: "entity", label: "Item", fields: {}, ...item } } });

const errorsOf = (spec: AppSpec): string[] =>
  sqlFor(spec).diagnostics.filter((d) => d.severity === "error").map((d) => `${d.code} ${d.path}`);

test("decimals too wide for a floating-point column are still compared as numbers", () => {
  const wide = { precision: 18, scale: 2 } as const;
  const spec = withItem({
    primaryKey: { kind: "autoincrement" },
    fields: {
      p: f.decimal({ ...wide, min: "5.00", max: "100000.00", default: "7" }),
      lo: f.decimal(wide),
      hi: f.decimal(wide),
    },
    invariants: [
      { code: "ORDERED", rule: e.or(e.isNull(e.field("lo")), e.isNull(e.field("hi")), e.lte(e.field<number>("lo"), e.field<number>("hi"))), message: "x" },
      { code: "SPREAD", rule: e.lte(e.sub(e.coalesce(e.field<number>("hi"), e.lit("0.00") as never), e.coalesce(e.field<number>("lo"), e.lit("0.00") as never)), e.lit(50)), message: "x" },
    ],
  });
  const { sql, diagnostics } = sqlFor(spec);
  assert.deepEqual(diagnostics.map((d) => [d.severity, d.code, d.path]), ["p", "lo", "hi"].map((name) => ["info", "SQL_DECIMAL_APPROXIMATE", `entities.Item.fields.${name}`]));
  assert.match(sql, /"p" TEXT NOT NULL DEFAULT '7\.00'/, "written with all its decimals, so that equal values are equal text");
  assert.match(sql, /"lo" IS NULL/);

  const db = new DatabaseSync(":memory:");
  db.exec(sql);
  const p = db.prepare(`INSERT INTO items (p) VALUES (?)`);
  for (const value of ["5.00", "6.00", "10.00", "25.00", "99999.00", "100000.00"]) p.run(value);
  assert.throws(() => p.run("4.99"), /ck_items_p_min/);
  assert.throws(() => p.run("100000.01"), /ck_items_p_max/);
  const pair = db.prepare(`INSERT INTO items (lo, hi) VALUES (?, ?)`);
  pair.run("9.00", "10.00");
  pair.run(null, "50.00");
  assert.throws(() => pair.run("10.00", "9.00"), /ck_items_ordered/);
  assert.throws(() => pair.run("9.00", "100.00"), /ck_items_spread/);
  assert.throws(() => pair.run(null, "50.01"), /ck_items_spread/);
  db.close();

  assert.match(sqlFor(withItem({ fields: { p: f.decimal({ precision: 15, scale: 2, min: "5.00" }) } })).sql, /CHECK \("p" >= '5\.00'\)/, "narrower ones need no help");
});

test("field names that end up as the same column, or as none, are refused", () => {
  const text = f.string({ maxLength: 10 });
  const cases: Record<string, FieldMap> = {
    foo_bar: { fooBar: text, foo_bar: text },
    amountMinor: { amount: f.money(), amountMinor: f.int() },
    name: { Name: text, name: text },
    CreatedAt: { CreatedAt: text },
    "\u00f8": { "\u00f8": text },
    rowid: { rowid: text },
  };
  for (const [field, fields] of Object.entries(cases)) {
    const spec = withItem({ fields, traits: ["timestamps"] });
    // Called directly: the validator has a word to say about some of these names before it comes to this.
    const { diagnostics } = buildRelationalSchema({ ...compile(base), spec: { ...compile(base).spec, entities: spec.entities }, resolved: { ...compile(base).resolved, entities: resolveEntities(spec) } });
    const [found, ...more] = diagnostics.filter((d) => d.severity === "error");
    assert.equal(more.length, 0, field);
    assert.match(found?.code ?? "", /^SQL_(COLUMN_NAME_COLLISION|RESERVED_NAME)$/, field);
    assert.match(found?.path ?? "", /^entities\.Item\.fields\./, field);
  }
});

test("tables and indexes that SQLite would refuse by name are refused first", () => {
  const Sqlite = { kind: "entity", label: "x", fields: { name: f.string({ maxLength: 10 }) } } as const;
  assert.deepEqual(errorsOf(withApp({ entities: { ...base.entities, SqliteThing: Sqlite } })), ["SQL_RESERVED_NAME entities.SqliteThing"]);

  const fields = { name: f.string({ maxLength: 10 }), rank: f.string({ maxLength: 10 }) };
  assert.deepEqual(errorsOf(withItem({ fields, indexes: [{ name: "IX", fields: ["name"] }, { name: "ix", fields: ["rank"] }] })), ["SQL_OBJECT_NAME_COLLISION entities.Item.indexes[1]"]);
  assert.deepEqual(errorsOf(withItem({ fields, indexes: [{ name: "find_data", fields: ["name"] }], fullText: [{ name: "find", fields: ["name"] }] })), ["SQL_OBJECT_NAME_COLLISION entities.Item.fullText[0]"]);
  assert.deepEqual(errorsOf(withItem({ fields, fullText: [{ name: "find", fields: ["rank"] }] })), ["SQL_RESERVED_NAME entities.Item.fullText[0]"]);
  assert.deepEqual(errorsOf(withItem({ fields, fullText: [{ name: "name", fields: ["name"] }] })), ["SQL_RESERVED_NAME entities.Item.fullText[0]"]);
  assert.deepEqual(errorsOf(withItem({ fields, indexes: [{ name: "ix", fields: ["rank"] }], fullText: [{ name: "find", fields: ["name"] }] })), []);
});

test("uniqueness the database cannot keep is refused, not left out", () => {
  const fields = { price: f.money({ unique: true }), tags: f.list(f.string({ maxLength: 10 }).type, { unique: true }), extra: f.json({ unique: true }), code: f.string({ maxLength: 10, unique: true }) };
  assert.deepEqual(errorsOf(withItem({ fields })), ["price", "tags", "extra"].map((name) => `UNIQUE_NOT_SUPPORTED entities.Item.fields.${name}`));
  assert.deepEqual(errorsOf(withItem({ fields: { price: f.money(), code: fields.code }, indexes: [{ fields: ["code", "price"], unique: true }] })), ["UNIQUE_NOT_SUPPORTED entities.Item.indexes[0]"]);
});

test("a one-to-one relation asks for a unique foreign key", () => {
  const spec = (unique: boolean, more: Partial<EntityDef> = {}): AppSpec =>
    withApp({
      entities: {
        ...base.entities,
        Project: { ...Project, relations: { ...Project.relations, item: { kind: "hasOne", target: "Item", foreignKey: "projectId" } } },
        Item: { kind: "entity", label: "Item", fields: { projectId: f.ref("Project", { required: true, unique }) }, ...more },
      },
    });
  assert.deepEqual(sqlFor(spec(false)).diagnostics.map((d) => [d.severity, d.code, d.path]), [["warning", "HAS_ONE_NOT_UNIQUE", "entities.Project.relations.item"]]);
  assert.deepEqual(sqlFor(spec(true)).diagnostics, []);
  assert.deepEqual(sqlFor(spec(false, { indexes: [{ fields: ["projectId"], unique: true }] })).diagnostics, []);
});

test("onDelete on a relation decides the foreign key, from either side", () => {
  const spec = (relations: EntityDef["relations"], projectRelations: EntityDef["relations"] = {}, field = f.ref("Project", { required: true })): AppSpec =>
    withApp({
      entities: {
        ...base.entities,
        Project: { ...Project, relations: { ...Project.relations, ...projectRelations } },
        Item: { kind: "entity", label: "Item", fields: { projectId: field }, relations: relations ?? {} },
      },
    });
  const belongsTo = (onDelete: "cascade" | "restrict" | "setNull") => ({ project: { kind: "belongsTo", target: "Project", foreignKey: "projectId", onDelete } }) as const;
  const items = { items: { kind: "hasMany", target: "Item", foreignKey: "projectId", onDelete: "cascade" } } as const;
  const cascades = /CONSTRAINT "fk_items_project_id" .* ON DELETE CASCADE/;
  assert.match(sqlFor(spec(belongsTo("cascade"))).sql, cascades);
  assert.match(sqlFor(spec({}, items)).sql, cascades);
  assert.match(sqlFor(spec(belongsTo("cascade"), items, f.ref("Project", { required: true, onDelete: "cascade" }))).sql, cascades);

  expectDiagnostic(spec(belongsTo("restrict"), items), "RELATION_ON_DELETE_CONFLICT", "entities.Item.relations.project.onDelete");
  expectDiagnostic(spec(belongsTo("cascade"), {}, f.ref("Project", { required: true, onDelete: "restrict" })), "RELATION_ON_DELETE_CONFLICT", "entities.Item.relations.project.onDelete");
  expectDiagnostic(spec(belongsTo("setNull")), "SET_NULL_ON_REQUIRED_REF", "entities.Item.relations.project.onDelete");
});

test("a line break in a name cannot end a comment and start a statement", () => {
  const { sql } = sqlFor(withApp({ app: { ...base.app, name: "Line1\nDROP TABLE x;" } }));
  assert.match(sql, /^-- Schema for Line1 DROP TABLE x; \(/);
});

test("what the engine leaves out points at the specification", () => {
  const spec = withItem({ fields: { sku: f.string({ maxLength: 10, pattern: "^a" }) } });
  assert.deepEqual(sqlFor(spec).diagnostics.map((d) => [d.code, d.path]), [["SQL_CONSTRAINT_SKIPPED", "entities.Item.fields.sku"]]);
});

// ---------------------------------------------------------------------------
// Calculations, and keys people choose
// ---------------------------------------------------------------------------

const calculated = (fields: FieldMap, rule: EntityDef["invariants"]): AppSpec => withApp({ entities: { Project, Task: taskWith({ fields: { ...taskFields, ...fields }, ...(rule !== undefined ? { invariants: rule } : {}) }) } });

test("a sum of decimals is compared as what it is written as", () => {
  const amount = f.decimal({ precision: 10, scale: 2 });
  const [net, vat, total] = [e.field<number>("net"), e.field<number>("vat"), e.field<number>("total")];
  const spec = calculated({ net: amount, vat: amount, total: amount, rate: f.decimal({ precision: 5, scale: 3 }), pieces: f.int() }, [
    { code: "SUM", rule: e.eq(total, e.add(net, vat)), message: "x" },
    { code: "PRODUCT", rule: e.lte(e.mul(net, e.field<number>("rate")), e.lit(1000)), message: "x" },
    { code: "WHOLE", rule: e.gte(e.add(e.field<number>("pieces"), e.lit(1)), e.lit(0)), message: "x" },
  ]);
  const { sql } = sqlFor(spec);
  assert.match(sql, /CHECK \(ROUND\("total", 2\) = ROUND\("net" \+ "vat", 2\)\)/);
  assert.match(sql, /CHECK \(ROUND\("net" \* "rate", 5\) <= ROUND\(1000, 5\)\)/, "a product has the decimals of both");
  assert.match(sql, /CHECK \(\("pieces" \+ 1\) >= 0\)/, "whole numbers are exact as they are");

  const db = new DatabaseSync(":memory:");
  try {
    db.exec(sql);
    db.exec(`PRAGMA foreign_keys = OFF`);
    const insert = db.prepare(`INSERT INTO "tasks" ("id", "title", "project_id", "net", "vat", "total") VALUES (?, 'x', 'p', ?, ?, ?)`);
    const text = (cents: number): string => (cents / 100).toFixed(2);
    for (let n = 1; n <= 60; n++) for (let v = 1; v <= 60; v++) insert.run(`${n}-${v}`, text(n * 7), text(v), text(n * 7 + v));
    assert.throws(() => insert.run("wrong", "0.10", "0.20", "0.31"), /ck_tasks_sum/);
  } finally {
    db.close();
  }
});

test("a division keeps its fraction, whatever the numbers are stored as", () => {
  const decimal = f.decimal({ precision: 10, scale: 2 });
  const half = (used: string, cap: string) => e.gte(e.div(e.field<number>(used), e.field<number>(cap)), e.lit(0.5));
  const spec = calculated({ used: f.int(), cap: f.int(), spent: decimal, budget: decimal }, [
    { code: "USED", rule: half("used", "cap"), message: "x" },
    { code: "SPENT", rule: half("spent", "budget"), message: "x" },
  ]);
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(sqlFor(spec).sql);
    db.exec(`PRAGMA foreign_keys = OFF`);
    const insert = db.prepare(`INSERT INTO "tasks" ("id", "title", "project_id", "used", "cap", "spent", "budget") VALUES (?, 'x', 'p', ?, ?, ?, ?)`);
    insert.run("three quarters", 3, 4, "3.00", "4.00");
    assert.throws(() => insert.run("a quarter", 1, 4, "3.00", "4.00"), /ck_tasks_used/);
    assert.throws(() => insert.run("a quarter", 3, 4, "1.00", "4.00"), /ck_tasks_spent/);
  } finally {
    db.close();
  }
});

test("a time of day has one form as a default", () => {
  const sql = sqlFor(calculated({ at: f.time({ default: "12:30:00" }), exactly: f.time({ default: "12:30:15" }) }, undefined)).sql;
  assert.match(sql, /"at" TEXT (NOT NULL )?DEFAULT '12:30'[,\n]/);
  assert.match(sql, /"exactly" TEXT (NOT NULL )?DEFAULT '12:30:15'/);
});

test("a moment has one form as a default, in UTC", () => {
  const stored = (value: string): string | undefined => /"at" TEXT (?:NOT NULL )?DEFAULT '([^']*)'/.exec(sqlFor(calculated({ at: f.datetime({ default: value }) }, undefined)).sql)?.[1];
  for (const written of ["2026-05-01T10:00:30Z", "2026-05-01T12:00:30+02:00", "2026-05-01T10:00:30", "2026-05-01T10:00:30.000Z"]) assert.equal(stored(written), "2026-05-01T10:00:30.000Z", written);
  assert.equal(stored("2026-05-01T10:00"), "2026-05-01T10:00:00.000Z");
});

test("a key people choose is their own tenant's", () => {
  const tenants: Partial<AppSpec> = { security: { ...base.security, tenancy: { mode: "sharedSchema" } } };
  const Code = (traits: EntityDef["traits"]): EntityDef => ({ kind: "entity", label: "Code", traits: traits ?? [], primaryKey: { kind: "natural", field: "code" }, fullText: [{ name: "codes_fts", fields: ["name"] }], fields: { code: f.string({ required: true, maxLength: 20 }), name: f.string({ maxLength: 50 }), parentCode: f.ref("Code", { onDelete: "setNull" }) } });
  const Item: EntityDef = {
    kind: "entity",
    label: "Item",
    traits: ["tenantScoped"],
    fields: { title: f.string({ maxLength: 50 }), clearedCode: f.ref("Code", { onDelete: "setNull" }), keptCode: f.ref("Code", { onDelete: "restrict" }), goneCode: f.ref("Code", { onDelete: "cascade" }) },
  };
  const { Task } = base.entities;
  const spec = withApp({ ...tenants, entities: { Project, Task, Code: Code(["tenantScoped"]), Item } });
  const { sql } = sqlFor(spec);
  assert.match(sql, /CONSTRAINT "pk_codes" PRIMARY KEY \("tenant_id", "code"\)/);
  assert.doesNotMatch(sql, /uq_codes_tenant_id/, "the key does what that index did");

  const db = new DatabaseSync(":memory:");
  try {
    db.exec(sql);
    db.exec(`PRAGMA foreign_keys = ON`);
    const all = (query: string) => db.prepare(query).all().map((row) => Object.values(row));
    for (const tenant of ["a", "b"]) {
      db.exec(`INSERT INTO "codes" ("tenant_id", "code", "name") VALUES ('${tenant}', 'X1', 'first'), ('${tenant}', 'X2', 'second')`);
      db.exec(`UPDATE "codes" SET "parent_code" = 'X1' WHERE "tenant_id" = '${tenant}' AND "code" = 'X2'`);
      db.exec(`INSERT INTO "items" ("id", "tenant_id", "title", "cleared_code") VALUES ('1${tenant}', '${tenant}', 'cleared', 'X1')`);
      db.exec(`INSERT INTO "items" ("id", "tenant_id", "title", "gone_code") VALUES ('2${tenant}', '${tenant}', 'gone', 'X1')`);
      db.exec(`INSERT INTO "items" ("id", "tenant_id", "title", "kept_code") VALUES ('3${tenant}', '${tenant}', 'kept', 'X2')`);
    }
    assert.throws(() => db.exec(`INSERT INTO "codes" ("tenant_id", "code") VALUES ('a', 'X1')`), /UNIQUE constraint failed: codes\.tenant_id, codes\.code/);
    assert.throws(() => db.exec(`INSERT INTO "items" ("id", "tenant_id", "cleared_code") VALUES ('9', 'c', 'X1')`), /FOREIGN KEY/, "another tenant's key is no key");
    assert.throws(() => db.exec(`DELETE FROM "codes" WHERE "tenant_id" = 'a' AND "code" = 'X2'`), /FOREIGN KEY/);

    db.exec(`DELETE FROM "codes" WHERE "tenant_id" = 'a' AND "code" = 'X1'`);
    assert.deepEqual(all(`SELECT "id", "tenant_id", "cleared_code" FROM "items" WHERE "title" <> 'kept' ORDER BY "id"`), [["1a", "a", null], ["1b", "b", "X1"], ["2b", "b", null]]);
    assert.deepEqual(all(`SELECT "tenant_id", "code", "parent_code" FROM "codes" ORDER BY 1, 2`), [["a", "X2", null], ["b", "X1", null], ["b", "X2", "X1"]]);
    assert.deepEqual(all(`SELECT "tenant_id" FROM "codes" WHERE rowid IN (SELECT rowid FROM "codes_fts" WHERE "codes_fts" MATCH 'first')`), [["b"]]);
    assert.deepEqual(all("PRAGMA foreign_key_check"), []);
  } finally {
    db.close();
  }

  // What all tenants share can only point at a key that means one record.
  const shared = sqlFor(withApp({ ...tenants, entities: { Project, Task, Code: Code(["tenantScoped"]), Item: { ...Item, traits: ["sharedAcrossTenants"] } } })).diagnostics;
  assert.deepEqual([...new Set(shared.filter((d) => d.severity === "error").map((d) => d.code))], ["SQL_KEY_NOT_SHARED"]);
  const both = sqlFor(withApp({ ...tenants, entities: { Project, Task, Code: Code(["sharedAcrossTenants"]), Item } }));
  assert.deepEqual(both.diagnostics.filter((d) => d.severity === "error"), []);
  assert.match(both.sql, /PRIMARY KEY \("code"\)/);
});

test("moments and times of day in a rule are compared in the form they are stored in", () => {
  const { sql, diagnostics } = sqlFor(withItem({
    primaryKey: { kind: "autoincrement" },
    fields: { at: f.datetime(), opens: f.time() },
    invariants: [
      { code: "NOT_BEFORE", rule: e.gte(e.field<string>("at"), e.lit("2026-05-01T12:00:00+02:00")), message: "x" },
      { code: "EVEN", rule: e.or(e.eq(e.field<string>("opens"), e.lit("08:00:00")), e.eq(e.field<string>("opens"), e.lit("12:30:15"))), message: "x" },
    ],
  }));
  assert.deepEqual(diagnostics.filter((d) => d.severity !== "info"), []);
  const db = new DatabaseSync(":memory:");
  db.exec(sql);
  const add = db.prepare("INSERT INTO items (at, opens) VALUES (?, ?)");
  add.run("2026-05-01T10:00:00.000Z", "08:00");
  add.run("2026-05-01T10:00:00.001Z", "12:30:15");
  assert.throws(() => add.run("2026-05-01T09:59:59.999Z", "08:00"), /not_before/);
  assert.throws(() => add.run("2026-05-01T10:00:00.000Z", "08:01"), /even/);
  db.close();
});
