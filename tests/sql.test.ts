import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { e, f, stableStringify, type AppIR, type AppSpec } from "../src/index.ts";
import { buildRelationalSchema, identifier, renderDdl, sqliteGenerator, type SqlGeneratorOptions } from "../src/generators/sql/index.ts";
import { invoicingApp } from "../src/examples/invoicing/app.ts";
import { base, compile, Project, taskFields, taskWith, withApp } from "./helpers.ts";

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

  // The audit log accepts inserts and refuses updates.
  db.prepare(`INSERT INTO sys_audit_log (entity, entity_id, action) VALUES ('Invoice', ?, 'deleted')`).run(INVOICE);
  assert.throws(() => db.prepare(`UPDATE sys_audit_log SET action = 'edited'`).run(), /append-only/);
  db.close();
});
