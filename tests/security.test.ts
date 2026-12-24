import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  defineApp,
  defineEntity,
  defineEnum,
  defineStateMachine,
  dto,
  e,
  f,
  op,
  roleScopeFor,
  snakeCase,
  t,
  view,
  type AppIR,
  type AppSpec,
  type Expr,
  type RowPolicyDef,
  type SecurityConfig,
} from "../examples/toolkit/internals.ts";
import { buildOpenApiDocument } from "../examples/generators/openapi/index.ts";
import { sqliteGenerator } from "../examples/generators/sql/index.ts";
import { invoicingApp } from "../examples/apps/invoicing/app.ts";
import { base, compile, diagnose, expectClean, expectDiagnostic, withApp } from "./helpers.ts";

/**
 * A support desk shared by many tenants, with four roles that see different
 * slices of it. This file is the evidence that access control and tenancy can
 * be defined: the spec validates, the resolved model answers "who may do what
 * to which rows", and the generated SQLite schema keeps tenants apart.
 */

const Team = defineEntity({
  label: "Team",
  traits: ["tenantScoped"],
  fields: { name: f.string({ maxLength: 60, required: true, unique: true }) },
});

/** Reference data: the same rows for every tenant. */
const Country = defineEntity({
  label: "Country",
  traits: ["sharedAcrossTenants"],
  primaryKey: { kind: "natural", field: "code" },
  fields: {
    code: f.string({ maxLength: 2, required: true }),
    name: f.string({ maxLength: 80, required: true }),
  },
});

const customerFields = {
  name: f.string({ maxLength: 80, required: true, sortable: true }),
  email: f.email({ required: true, unique: true }),
  countryCode: f.ref("Country"),
  // Scope fields are stamped from the actor by the server, so clients cannot set them.
  teamId: f.ref("Team", { readOnly: true, filterable: true }),
  departmentId: f.field(t.uuid(), { readOnly: true }),
};

const Customer = defineEntity({
  label: "Customer",
  traits: ["tenantScoped", "owned", "timestamps"],
  fields: customerFields,
});

const ticketFields = {
  title: f.string({ maxLength: 120, required: true }),
  status: f.enum("TicketStatus", { required: true, default: "open", readOnly: true, filterable: true }),
  customerId: f.ref("Customer", { required: true, onDelete: "cascade" }),
  duplicateOfId: f.ref("Ticket", { onDelete: "setNull" }),
  teamId: f.ref("Team", { readOnly: true }),
  confidential: f.bool({ default: false }),
};

const Ticket = defineEntity({
  label: "Ticket",
  traits: ["tenantScoped", "owned", "versioned", "timestamps", "auditable"],
  stateMachine: "TicketFlow",
  fields: ticketFields,
});

const security = {
  tenancy: {
    mode: "sharedSchema",
    limits: { maxUsers: { counts: "users" } },
    plans: [
      { key: "free", label: "Free", features: [] },
      { key: "pro", label: "Pro", features: ["reports"], limits: { maxUsers: 50 } },
    ],
  },
  authSchemes: [
    { kind: "sessionCookie", ttlMinutes: 480, sameSite: "strict" },
    { kind: "apiKey", headerName: "X-Api-Key", scopedPermissions: true },
  ],
  permissions: {
    "customer.read": { description: "See customers", scopes: ["own", "team", "department", "tenant", "all"] },
    "customer.write": { description: "Change customers", scopes: ["own", "team", "all"] },
    "ticket.read": { description: "See tickets", scopes: ["own", "team", "all"] },
    "ticket.write": { description: "Change tickets", scopes: ["own", "team", "all"] },
    "ticket.close": { description: "Close tickets", scopes: ["team", "all"], sensitive: true },
    "country.read": { description: "See countries" },
    "country.manage": { description: "Maintain the shared list of countries" },
    "report.view": { description: "See reports" },
  },
  roles: {
    admin: { label: "Administrator", isAdmin: true, grants: { "*": "all" } },
    lead: {
      label: "Team lead",
      grants: {
        "customer.read": "department",
        "customer.write": "team",
        "ticket.read": "team",
        "ticket.write": "team",
        "ticket.close": "team",
        "country.read": true,
        "report.view": true,
      },
    },
    agent: {
      label: "Agent",
      grants: { "customer.read": "team", "customer.write": "own", "ticket.read": "own", "ticket.write": "own", "country.read": true },
    },
    viewer: { label: "Viewer", grants: { "customer.read": "tenant", "country.read": true } },
  },
  rowPolicies: [
    {
      entity: "Customer",
      operations: ["read", "create", "update", "delete"],
      scopeMapping: { teamField: "teamId", departmentField: "departmentId", tenantField: "tenantId" },
    },
    {
      entity: "Ticket",
      operations: ["read", "create", "update", "delete", "transition"],
      scopeMapping: { teamField: "teamId" },
    },
    {
      // Attribute-based: a confidential ticket is for its owner and tenant admins only.
      entity: "Ticket",
      operations: ["read"],
      rule: e.or(e.not(e.field<boolean>("confidential")), e.eq(e.field("ownerId"), e.ctx.actorId), e.ctx.isTenantAdmin),
    },
  ],
} satisfies SecurityConfig;

const app = defineApp({
  app: { id: "desk", name: "Desk", version: "1.0.0" },
  i18n: { defaultLocale: "en", supportedLocales: ["en"] },
  enums: {
    TicketStatus: defineEnum([
      { value: "open", label: "Open" },
      { value: "closed", label: "Closed" },
    ]),
  },
  entities: { Team, Country, Customer, Ticket },
  stateMachines: {
    TicketFlow: defineStateMachine({
      entity: "Ticket",
      initial: "open",
      states: [
        { name: "open", label: "Open" },
        { name: "closed", label: "Closed", terminal: true },
      ],
      transitions: [{ action: "close", label: "Close", from: "open", to: "closed", permission: "ticket.close", requireReason: true }],
    }),
  },
  dtos: {
    CustomerRead: dto.fromEntity({ sourceEntity: "Customer", direction: "read", includeMeta: true }),
    CustomerWrite: dto.fromEntity({ sourceEntity: "Customer", direction: "write" }),
    TicketRead: dto.fromEntity({ sourceEntity: "Ticket", direction: "read", includeMeta: true }),
    TicketWrite: dto.fromEntity({ sourceEntity: "Ticket", direction: "write", requireVersion: true }),
    CountryRead: dto.fromEntity({ sourceEntity: "Country", direction: "read" }),
    CountryWrite: dto.fromEntity({ sourceEntity: "Country", direction: "write" }),
    Stats: dto.define({ direction: "read", fields: { open: f.int({ required: true }) } }),
  },
  security,
  operations: {
    customers: op.resource({
      entity: "Customer",
      readPermission: "customer.read",
      writePermission: "customer.write",
      listDto: "CustomerRead",
      detailDto: "CustomerRead",
      createDto: "CustomerWrite",
      updateDto: "CustomerWrite",
      enableDelete: true,
    }),
    tickets: op.resource({
      entity: "Ticket",
      readPermission: "ticket.read",
      writePermission: "ticket.write",
      listDto: "TicketRead",
      detailDto: "TicketRead",
      createDto: "TicketWrite",
      updateDto: "TicketWrite",
      enableTransitions: true,
      enableHistory: true,
    }),
    countries: op.resource({
      entity: "Country",
      readPermission: "country.read",
      writePermission: "country.manage",
      listDto: "CountryRead",
      detailDto: "CountryRead",
      createDto: "CountryWrite",
      updateDto: "CountryWrite",
    }),
    // Only on plans that include the feature.
    report: op.query({
      auth: { kind: "permission", permission: "report.view", featureFlag: "reports" },
      outputDto: "Stats",
      cardinality: "one",
    }),
    // Any signed-in user.
    myStats: op.query({ auth: { kind: "authenticated" }, outputDto: "Stats", cardinality: "one" }),
    // Decided by an expression over the actor.
    teamLoad: op.query({
      auth: { kind: "expression", rule: e.or(e.hasRole("lead"), e.ctx.isTenantAdmin) },
      outputDto: "Stats",
      cardinality: "one",
    }),
  },
  ui: {
    defaultRoute: "tickets",
    routes: { tickets: { path: "/tickets", view: "ticketList", permission: "ticket.read" } },
    navigation: [{ items: [{ label: "Tickets", route: "tickets", permission: "ticket.read" }] }],
    views: {
      ticketList: view.list({ title: "Tickets", source: "tickets", columns: [{ field: "title" }, { field: "status" }] }),
    },
  },
}) satisfies AppSpec;

const withSecurity = (overrides: Partial<SecurityConfig>): AppSpec => ({ ...app, security: { ...security, ...overrides } });
const withRoles = (roles: SecurityConfig["roles"]): AppSpec => withSecurity({ roles: { ...security.roles, ...roles } });
const withPolicies = (rowPolicies: readonly RowPolicyDef[]): AppSpec => withSecurity({ rowPolicies });
const withEntities = (entities: Partial<AppSpec["entities"]>): AppSpec => ({ ...app, entities: { ...app.entities, ...entities } as AppSpec["entities"] });

const ir = compile(app);
const actionOf = (id: string, model: AppIR = ir) => {
  const action = model.resolved.actions.find((a) => a.id === id);
  assert.ok(action, `action ${id} exists`);
  return action;
};
const roleOf = (name: string, model: AppIR = ir) => {
  const role = model.resolved.security.roles[name];
  assert.ok(role, `role ${name} exists`);
  return role;
};
const scope = (role: string, action: string) => roleScopeFor(roleOf(role), actionOf(action));

// ---------------------------------------------------------------------------
// Definition
// ---------------------------------------------------------------------------

test("a multi-tenant app with roles, scopes, row policies, and attribute rules is a valid specification", () => {
  expectClean(app);
});

test("the resolved model answers which role may perform which action, and how widely", () => {
  assert.deepEqual(roleOf("admin").grants, {
    "customer.read": "all",
    "customer.write": "all",
    "ticket.read": "all",
    "ticket.write": "all",
    "ticket.close": "all",
    "country.read": "all",
    "country.manage": "all",
    "report.view": "all",
  });
  assert.equal(roleOf("admin").isAdmin, true);
  assert.deepEqual(Object.keys(roleOf("viewer").grants), ["country.read", "customer.read"]);

  const matrix = Object.fromEntries(
    ["tickets.list", "tickets.create", "tickets.transition.close", "customers.list", "customers.delete", "countries.update", "report", "myStats", "teamLoad"].map(
      (action) => [action, Object.fromEntries(["admin", "lead", "agent", "viewer"].map((role) => [role, scope(role, action) ?? "—"]))],
    ),
  );
  assert.deepEqual(matrix, {
    "tickets.list": { admin: "all", lead: "team", agent: "own", viewer: "—" },
    "tickets.create": { admin: "all", lead: "team", agent: "own", viewer: "—" },
    "tickets.transition.close": { admin: "all", lead: "team", agent: "—", viewer: "—" },
    "customers.list": { admin: "all", lead: "department", agent: "team", viewer: "tenant" },
    "customers.delete": { admin: "all", lead: "team", agent: "own", viewer: "—" },
    "countries.update": { admin: "all", lead: "—", agent: "—", viewer: "—" },
    report: { admin: "all", lead: "all", agent: "—", viewer: "—" },
    myStats: { admin: "all", lead: "all", agent: "all", viewer: "all" },
    teamLoad: { admin: "expression", lead: "expression", agent: "expression", viewer: "expression" },
  });
});

test("each action says what it does to rows, and each entity which field decides each scope", () => {
  assert.deepEqual(
    ["tickets.list", "tickets.get", "tickets.history", "tickets.create", "tickets.update", "tickets.transition.close", "customers.delete", "report"].map(
      (id) => [id, actionOf(id).rowOperation ?? null],
    ),
    [
      ["tickets.list", "read"],
      ["tickets.get", "read"],
      ["tickets.history", "read"],
      ["tickets.create", "create"],
      ["tickets.update", "update"],
      ["tickets.transition.close", "transition"],
      ["customers.delete", "delete"],
      ["report", null],
    ],
  );

  const { Ticket: ticket, Customer: customer, Country: country } = ir.resolved.security.rowAccess;
  assert.equal(ticket?.tenantIsolation, "column");
  assert.equal(ticket?.tenantField, "tenantId");
  assert.deepEqual(ticket?.operations.read.scopeFields, { own: "ownerId", team: "teamId" });
  assert.equal(ticket?.operations.read.rules.length, 1, "the confidentiality rule applies to reads");
  assert.deepEqual(ticket?.operations.update.rules, [], "and to nothing else");
  assert.deepEqual(customer?.operations.delete.scopeFields, { own: "ownerId", team: "teamId", department: "departmentId" });

  assert.equal(country?.tenantIsolation, "none", "reference data is shared");
  assert.equal(country?.tenantField, undefined);
  assert.deepEqual(country?.operations.read.scopeFields, {});
});

test("the tenancy mode decides how records are kept apart", () => {
  const perDatabase = compile(withSecurity({ tenancy: { mode: "databasePerTenant" } }));
  assert.equal(perDatabase.resolved.security.rowAccess["Ticket"]?.tenantIsolation, "database");
  assert.equal(perDatabase.resolved.security.rowAccess["Ticket"]?.tenantField, undefined);
  assert.equal(perDatabase.resolved.security.rowAccess["Country"]?.tenantIsolation, "none");
  const perDatabaseSql = sqliteGenerator.generate(perDatabase).files[0]?.content ?? "";
  assert.doesNotMatch(perDatabaseSql, /tenant_id/, "one database per tenant needs no tenant column");
  assert.match(perDatabaseSql, /CREATE UNIQUE INDEX "uq_customers_email" ON "customers" \("email"\);/);

  const single = withSecurity({ tenancy: { mode: "single" } });
  assert.deepEqual(
    diagnose(single).map((d) => [d.severity, d.code, d.path]),
    [
      ["warning", "TENANT_SCOPED_WITHOUT_TENANCY", "entities.Team"],
      ["warning", "TENANT_SCOPED_WITHOUT_TENANCY", "entities.Customer"],
      ["warning", "TENANT_SCOPED_WITHOUT_TENANCY", "entities.Ticket"],
    ],
  );
  assert.equal(compile(single).resolved.security.rowAccess["Ticket"]?.tenantIsolation, "none");
});

test("the contract carries the security requirements of every operation", () => {
  const { document } = buildOpenApiDocument(ir) as { document: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
  assert.deepEqual(document.components.securitySchemes, {
    sessionCookie: { type: "apiKey", in: "cookie", name: "session" },
    apiKey: { type: "apiKey", in: "header", name: "X-Api-Key" },
  });

  const list = document.paths["/api/tickets"].get;
  assert.deepEqual(list.security, [{ sessionCookie: [] }, { apiKey: [] }]);
  assert.equal(list["x-permission"], "ticket.read");
  assert.ok(list.responses["401"] && list.responses["403"]);

  const close = document.paths["/api/tickets/{id}/transitions/close"].post;
  assert.equal(close["x-permission"], "ticket.close");
  assert.deepEqual(close.requestBody.content["application/json"].schema.required, ["reason"]);

  const signedIn = document.paths["/api/my-stats"].get;
  assert.deepEqual(Object.keys(signedIn.responses), ["200", "401", "default"], "no permission, so nothing to forbid");
  assert.equal(signedIn["x-permission"], undefined);

  const byRule = document.paths["/api/team-load"].get;
  assert.equal(byRule["x-auth-rule"].kind, "logical");
  assert.ok(byRule.responses["403"]);

  const customer = document.components.schemas.CustomerRead.properties;
  assert.ok(customer.ownerId && customer.teamId && customer.departmentId, "scope fields are readable");
  assert.equal(customer.tenantId, undefined, "the tenant comes from the session; includeMeta leaves it out");
  assert.deepEqual(
    Object.keys(document.components.schemas.CustomerWrite.properties),
    ["name", "email", "countryCode"],
    "but a client can set none of them",
  );
});

// ---------------------------------------------------------------------------
// The generated schema, executed in SQLite
// ---------------------------------------------------------------------------

const ddl = sqliteGenerator.generate(ir).files[0]?.content ?? "";

test("tenants sharing tables get a tenant column, per-tenant uniqueness, and tenant-bound references", () => {
  for (const table of ["teams", "customers", "tickets", "sys_audit_log"]) {
    assert.match(ddl, new RegExp(`CREATE TABLE "${table}" \\([^;]*"tenant_id" TEXT NOT NULL`), `${table} has tenant_id`);
  }
  assert.doesNotMatch(ddl, /CREATE TABLE "countries" \([^;]*tenant_id/, "shared reference data has none");

  assert.match(ddl, /CREATE UNIQUE INDEX "uq_customers_email" ON "customers" \("tenant_id", "email"\);/);
  assert.match(ddl, /CREATE UNIQUE INDEX "uq_customers_tenant_id_id" ON "customers" \("tenant_id", "id"\);/);

  // A reference between two tenants' tables includes the tenant, so it cannot cross over.
  assert.match(
    ddl,
    /CONSTRAINT "fk_tickets_customer_id" FOREIGN KEY \("tenant_id", "customer_id"\) REFERENCES "customers" \("tenant_id", "id"\) ON DELETE CASCADE/,
  );
  // SET NULL keeps acting on the plain key; a passive second key guards the tenant.
  assert.match(ddl, /CONSTRAINT "fk_tickets_duplicate_of_id" FOREIGN KEY \("duplicate_of_id"\) REFERENCES "tickets" \("id"\) ON DELETE SET NULL/);
  assert.match(
    ddl,
    /CONSTRAINT "fk_tickets_duplicate_of_id_tenant" FOREIGN KEY \("tenant_id", "duplicate_of_id"\) REFERENCES "tickets" \("tenant_id", "id"\) ON DELETE NO ACTION/,
  );
  // Shared data is referenced plainly.
  assert.match(ddl, /CONSTRAINT "fk_customers_country_code" FOREIGN KEY \("country_code"\) REFERENCES "countries" \("code"\) ON DELETE RESTRICT/);
  assert.match(ddl, /CREATE INDEX "idx_tickets_customer_id" ON "tickets" \("tenant_id", "customer_id"\);/);
});

const A = "aaaaaaaa-0000-7000-8000-000000000000";
const B = "bbbbbbbb-0000-7000-8000-000000000000";
const id = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

interface Actor {
  readonly id: string;
  readonly tenantId: string;
  readonly teamId: string;
  readonly departmentId: string;
}
const alice: Actor = { id: id(1), tenantId: A, teamId: id(11), departmentId: id(21) };
const bob: Actor = { id: id(2), tenantId: A, teamId: id(11), departmentId: id(21) };
const carol: Actor = { id: id(3), tenantId: A, teamId: id(12), departmentId: id(21) };
const dave: Actor = { id: id(4), tenantId: B, teamId: id(13), departmentId: id(29) };

function openDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(ddl);

  const country = db.prepare("INSERT INTO countries (code, name) VALUES (?, ?)");
  country.run("NO", "Norway");
  country.run("SE", "Sweden");

  const team = db.prepare("INSERT INTO teams (id, tenant_id, name) VALUES (?, ?, ?)");
  team.run(id(11), A, "North");
  team.run(id(12), A, "South");
  team.run(id(13), B, "North"); // the same name is free in another tenant

  const customer = db.prepare(
    "INSERT INTO customers (id, tenant_id, name, email, country_code, team_id, department_id, owner_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  customer.run(id(101), A, "Fjord AS", "post@fjord.example", "NO", alice.teamId, alice.departmentId, alice.id);
  customer.run(id(102), A, "Skog AS", "post@skog.example", "NO", carol.teamId, carol.departmentId, carol.id);
  customer.run(id(103), B, "Fjord AB", "post@fjord.example", "SE", dave.teamId, dave.departmentId, dave.id);

  const ticket = db.prepare("INSERT INTO tickets (id, tenant_id, title, customer_id, team_id, owner_id) VALUES (?, ?, ?, ?, ?, ?)");
  ticket.run(id(201), A, "Printer", id(101), alice.teamId, alice.id);
  ticket.run(id(202), A, "Invoice", id(101), bob.teamId, bob.id);
  ticket.run(id(203), A, "Login", id(102), carol.teamId, carol.id);
  ticket.run(id(204), B, "Printer", id(103), dave.teamId, dave.id);
  return db;
}

test("SQLite keeps tenants apart: uniqueness is per tenant and no reference crosses over", () => {
  const db = openDatabase();
  const rejects = (sql: string, pattern: RegExp, ...params: (string | null)[]): void => {
    assert.throws(() => db.prepare(sql).run(...params), pattern, sql);
  };

  // The same e-mail exists in tenants A and B (seeded), but not twice within one tenant.
  rejects(
    "INSERT INTO customers (id, tenant_id, name, email, owner_id) VALUES (?, ?, 'Copy', 'post@fjord.example', ?)",
    /UNIQUE constraint failed: customers\.tenant_id, customers\.email/,
    id(110),
    A,
    alice.id,
  );
  // A row always belongs to a tenant.
  rejects("INSERT INTO customers (id, tenant_id, name, email, owner_id) VALUES (?, NULL, 'Nobody', 'x@y.example', ?)", /NOT NULL/, id(111), alice.id);

  // A ticket in tenant B cannot point at tenant A's customer, a team of another tenant, or a ticket there.
  rejects("INSERT INTO tickets (id, tenant_id, title, customer_id, owner_id) VALUES (?, ?, 'Stolen', ?, ?)", /FOREIGN KEY/, id(210), B, id(101), dave.id);
  rejects("UPDATE tickets SET team_id = ? WHERE id = ?", /FOREIGN KEY/, alice.teamId, id(204));
  rejects("UPDATE tickets SET duplicate_of_id = ? WHERE id = ?", /FOREIGN KEY/, id(201), id(204));
  // Nor can a row be moved to another tenant while it is referenced or references anything.
  rejects("UPDATE customers SET tenant_id = ? WHERE id = ?", /FOREIGN KEY/, B, id(102));

  // Within a tenant all of it works, including SET NULL and CASCADE.
  db.prepare("UPDATE tickets SET duplicate_of_id = ? WHERE id = ?").run(id(201), id(202));
  db.prepare("DELETE FROM tickets WHERE id = ?").run(id(201));
  assert.equal(db.prepare("SELECT duplicate_of_id FROM tickets WHERE id = ?").get(id(202))?.["duplicate_of_id"], null);
  db.prepare("DELETE FROM customers WHERE id = ?").run(id(101));
  assert.deepEqual(db.prepare("SELECT id FROM tickets WHERE tenant_id = ? ORDER BY id").all(A).map((r) => r["id"]), [id(203)]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM tickets WHERE tenant_id = ?").get(B)?.["n"], 1, "tenant B is untouched");

  // Shared reference data is usable from every tenant, and still checked.
  rejects("UPDATE customers SET country_code = 'XX' WHERE id = ?", /FOREIGN KEY/, id(102));
  db.close();
});

test("the invoicing example also builds for shared tables, with every reference bound to its tenant", () => {
  const shared = compile({
    ...invoicingApp,
    security: { ...invoicingApp.security, tenancy: { ...invoicingApp.security.tenancy, mode: "sharedSchema" } },
  });
  const [schema, snapshot] = sqliteGenerator.generate(shared).files;
  const sql = schema?.content ?? "";
  const tables = JSON.parse(snapshot?.content ?? "{}").tables as { name: string; entity?: string; columns: { name: string }[] }[];

  for (const table of tables.filter((t) => t.entity !== undefined)) {
    assert.ok(table.columns.some((c) => c.name === "tenant_id"), `${table.name} carries the tenant`);
  }
  assert.match(sql, /"fk_invoices_customer_id" FOREIGN KEY \("tenant_id", "customer_id"\) REFERENCES "customers" \("tenant_id", "id"\)/);
  assert.match(sql, /"fk_sys_entity_tags_tag_id" FOREIGN KEY \("tenant_id", "tag_id"\) REFERENCES "sys_tags" \("tenant_id", "id"\)/);
  assert.match(sql, /"fk_sys_comments_parent_id" FOREIGN KEY \("tenant_id", "parent_id"\)/);
  assert.match(sql, /CREATE UNIQUE INDEX "uq_customers_email" ON "customers" \("tenant_id", "email"\) WHERE "archived_at" IS NULL;/);

  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(sql);
  // SQLite validates the target of a foreign key only when a table is written to.
  for (const table of tables) db.exec(`DELETE FROM "${table.name}"`);
  db.close();
});

/**
 * The row filter a backend derives from the resolved model alone: tenant
 * isolation first, then the field behind the scope the role was granted.
 * Returns `undefined` when the role may not perform the action at all.
 */
function visibleIds(db: DatabaseSync, table: string, actionId: string, role: string, actor: Actor, key = "id"): string[] | undefined {
  const action = actionOf(actionId);
  const granted = roleScopeFor(roleOf(role), action);
  if (granted === undefined || granted === "expression") return undefined;
  const access = ir.resolved.security.rowAccess[action.entity ?? ""];
  assert.ok(access && action.rowOperation);

  const where: string[] = [];
  const params: string[] = [];
  if (access.tenantField !== undefined) {
    where.push(`${snakeCase(access.tenantField)} = ?`);
    params.push(actor.tenantId);
  }
  if (granted === "own" || granted === "team" || granted === "department") {
    const field = access.operations[action.rowOperation].scopeFields[granted];
    assert.ok(field, `${action.entity} can decide "${granted}"`);
    where.push(`${snakeCase(field)} = ?`);
    params.push({ own: actor.id, team: actor.teamId, department: actor.departmentId }[granted]);
  }
  return db
    .prepare(`SELECT ${key} FROM ${table} WHERE ${where.join(" AND ") || "1"} ORDER BY ${key}`)
    .all(...params)
    .map((r) => String(r[key]));
}

test("row scopes derived from the specification select exactly the rows each role may see", () => {
  const db = openDatabase();
  const tickets = (role: string, actor: Actor) => visibleIds(db, "tickets", "tickets.list", role, actor);
  const customers = (role: string, actor: Actor) => visibleIds(db, "customers", "customers.list", role, actor);

  assert.deepEqual(tickets("agent", alice), [id(201)], "own");
  assert.deepEqual(tickets("lead", bob), [id(201), id(202)], "team");
  assert.deepEqual(tickets("admin", alice), [id(201), id(202), id(203)], "all, but never beyond the tenant");
  assert.deepEqual(tickets("agent", dave), [id(204)], "another tenant sees only its own");
  assert.equal(tickets("viewer", alice), undefined, "no permission, no rows");

  assert.deepEqual(customers("agent", alice), [id(101)], "team");
  assert.deepEqual(customers("lead", bob), [id(101), id(102)], "department");
  assert.deepEqual(customers("viewer", carol), [id(101), id(102)], "tenant");
  assert.deepEqual(customers("admin", dave), [id(103)]);

  assert.equal(visibleIds(db, "tickets", "tickets.transition.close", "agent", alice), undefined, "agents may not close");
  assert.deepEqual(visibleIds(db, "tickets", "tickets.transition.close", "lead", carol), [id(203)], "a lead closes their team's tickets");
  assert.deepEqual(visibleIds(db, "countries", "countries.list", "viewer", dave, "code"), ["NO", "SE"], "shared data is the same for every tenant");
  db.close();
});

// ---------------------------------------------------------------------------
// Definitions that cannot be enforced are rejected
// ---------------------------------------------------------------------------

test("a scope may only be granted where a field of the record can decide it", () => {
  // Team scope on tickets, but no policy maps a team field for closing them.
  const noTeamForClose = withPolicies([
    ...security.rowPolicies.filter((policy) => policy.entity === "Customer"),
    { entity: "Ticket", operations: ["read", "create", "update", "delete"], scopeMapping: { teamField: "teamId" } },
  ]);
  const closing = expectDiagnostic(noTeamForClose, "SCOPE_NOT_ENFORCEABLE", "roles.lead.grants.ticket.close");
  assert.equal(closing.severity, "error");
  assert.match(closing.message, /"Ticket" has no field that decides "team" for transition/);
  assert.match(closing.hint ?? "", /teamField/);

  // "own" needs an owner. Teams are not owned, so guarding them with the customer permissions
  // would leave an agent's "own" and a lead's "department" with nothing to compare.
  const teamsBehindCustomerPermissions: AppSpec = {
    ...app,
    operations: {
      ...app.operations,
      teams: op.resource({
        entity: "Team",
        readPermission: "customer.read",
        writePermission: "customer.write",
        listDto: "TeamRead",
        detailDto: "TeamRead",
        createDto: "TeamWrite",
      }),
    },
    dtos: {
      ...app.dtos,
      TeamRead: dto.fromEntity({ sourceEntity: "Team", direction: "read", includeMeta: ["id"] }),
      TeamWrite: dto.fromEntity({ sourceEntity: "Team", direction: "write" }),
    },
  };
  const onTeams = diagnose(teamsBehindCustomerPermissions).filter((d) => d.code === "SCOPE_NOT_ENFORCEABLE" && d.message.includes('"Team"'));
  assert.deepEqual(
    onTeams.map((d) => [d.path, /decides "(\w+)" for ([\w, ]+)\./.exec(d.message)?.slice(1).join(" for ")]),
    [
      ["security.roles.lead.grants.customer.read", "department for read"],
      ["security.roles.lead.grants.customer.write", "team for create"],
      ["security.roles.agent.grants.customer.read", "team for read"],
      ["security.roles.agent.grants.customer.write", "own for create"],
    ],
  );
  assert.match(onTeams[3]?.hint ?? "", /Add the "owned" trait to "Team"/);

  // A wildcard grant is checked like any other.
  const wildcard = expectDiagnostic(withRoles({ intern: { label: "Intern", grants: { "*": "department" } } }), "SCOPE_NOT_ENFORCEABLE", "roles.intern.grants.*");
  assert.match(wildcard.message, /limited to "department"/);

  // An action without a record has nothing to check a scope against.
  const scopedReport = withSecurity({
    permissions: { ...security.permissions, "report.view": { description: "See reports", scopes: ["own", "all"] } },
    roles: { ...security.roles, lead: { label: "Team lead", grants: { "report.view": "own" } } },
  });
  assert.match(expectDiagnostic(scopedReport, "SCOPE_NOT_ENFORCEABLE", "roles.lead").message, /"report" does not address a record/);
});

test("the tenant can never be supplied by a client", () => {
  const writable: AppSpec = {
    ...app,
    dtos: { ...app.dtos, CustomerWrite: dto.fromEntity({ sourceEntity: "Customer", direction: "write", pick: ["name", "email", "tenantId"] }) },
  };
  expectDiagnostic(writable, "READONLY_IN_WRITE_DTO", "dtos.CustomerWrite");

  // Reading it is harmless, and possible by naming it.
  const readable: AppSpec = {
    ...app,
    dtos: { ...app.dtos, CustomerRead: dto.fromEntity({ sourceEntity: "Customer", direction: "read", pick: ["name", "tenantId"], includeMeta: ["id"] }) },
  };
  expectClean(readable);
});

test("a grant must use a scope its permission offers", () => {
  const notOffered = expectDiagnostic(withRoles({ agent: { label: "Agent", grants: { "ticket.close": "own" } } }), "GRANT_SCOPE_NOT_ALLOWED");
  assert.match(notOffered.message, /only supports "team", "all"/);

  const unscoped = expectDiagnostic(withRoles({ agent: { label: "Agent", grants: { "country.read": "team" } } }), "GRANT_SCOPE_NOT_ALLOWED");
  assert.match(unscoped.message, /declares no scopes/);

  expectDiagnostic(withRoles({ agent: { label: "Agent", grants: { "ticket.raed": "own" } } }), "UNKNOWN_PERMISSION", "roles.agent");

  // True says "all", so it is refused where "all" is, and fine where that is offered.
  const permissions = { ...security.permissions, "ticket.close": { description: "Close tickets", scopes: ["team"] } } as const;
  const closing = (grant: true | "team"): AppSpec => withSecurity({ permissions, roles: { ...security.roles, lead: { ...security.roles.lead, grants: { ...security.roles.lead.grants, "ticket.close": grant } } } });
  const everything = expectDiagnostic(closing(true), "GRANT_SCOPE_NOT_ALLOWED", "security.roles.lead.grants.ticket.close");
  assert.match(everything.message, /as true, which means "all", but the permission only supports "team"/);
  expectClean(closing("team"));
  expectClean(withRoles({ lead: { ...security.roles.lead, grants: { ...security.roles.lead.grants, "ticket.read": true } } }));
});

test("permissions nobody holds or nothing uses are pointed out", () => {
  const { admin: _admin, ...withoutAdmin } = security.roles;
  const orphan = expectDiagnostic(withSecurity({ roles: withoutAdmin }), "PERMISSION_NEVER_GRANTED", "country.manage");
  assert.equal(orphan.severity, "warning");

  const unused = expectDiagnostic(
    withSecurity({ permissions: { ...security.permissions, "ticket.purge": { description: "Purge tickets" } } }),
    "PERMISSION_UNUSED",
    "ticket.purge",
  );
  assert.equal(unused.severity, "warning");

  // A permission checked only inside an expression counts as used.
  const viaExpression: AppSpec = {
    ...withSecurity({ permissions: { ...security.permissions, "ticket.purge": { description: "Purge tickets" } } }),
    operations: {
      ...app.operations,
      teamLoad: op.query({ auth: { kind: "expression", rule: e.hasPermission("ticket.purge") }, outputDto: "Stats", cardinality: "one" }),
    },
  };
  expectClean(viaExpression);
});

test("row policies must name real identity fields and agree with each other", () => {
  expectDiagnostic(withPolicies([...security.rowPolicies, { entity: "Ticket", operations: [] }]), "ROW_POLICY_NO_EFFECT");
  expectDiagnostic(withPolicies([...security.rowPolicies, { entity: "Team", operations: ["read"] }]), "ROW_POLICY_NO_EFFECT");

  const textOwner = expectDiagnostic(
    withPolicies([...security.rowPolicies, { entity: "Ticket", operations: ["read"], scopeMapping: { ownerField: "title" } }]),
    "SCOPE_FIELD_NOT_AN_IDENTITY",
  );
  assert.match(textOwner.message, /must be a UUID or a reference/);

  const conflict = expectDiagnostic(
    withPolicies([...security.rowPolicies, { entity: "Ticket", operations: ["read"], scopeMapping: { teamField: "customerId" } }]),
    "ROW_POLICY_CONFLICT",
  );
  assert.match(conflict.message, /"teamId" and "customerId"/);

  expectDiagnostic(withPolicies([...security.rowPolicies, { entity: "Ticket", operations: ["read"], scopeMapping: { teamField: "squadId" } }]), "UNKNOWN_FIELD");
  expectDiagnostic(withPolicies([...security.rowPolicies, { entity: "Tickets", operations: ["read"] }]), "UNKNOWN_ENTITY");

  // Rules are checked like every other expression: fields, roles, and permissions must exist.
  const rule = (r: Expr<boolean>): AppSpec => withPolicies([...security.rowPolicies, { entity: "Ticket", operations: ["update"], rule: r }]);
  expectDiagnostic(rule(e.eq(e.field("ownr"), e.ctx.actorId)), "EXPR_UNKNOWN_REFERENCE");
  expectDiagnostic(rule(e.hasRole("boss")), "UNKNOWN_ROLE");
  expectDiagnostic(rule(e.hasPermission("ticket.destroy")), "UNKNOWN_PERMISSION");
  expectClean(rule(e.or(e.hasRole("lead"), e.eq(e.field("teamId"), e.ctx.teamId))));
});

test("tenant isolation is declared by trait, and every entity must take a side", () => {
  const undecided = expectDiagnostic(withEntities({ Team: { ...Team, traits: [] } }), "ENTITY_NOT_TENANT_SCOPED", "entities.Team");
  assert.match(undecided.hint ?? "", /sharedAcrossTenants/);

  expectDiagnostic(withEntities({ Team: { ...Team, traits: ["tenantScoped", "sharedAcrossTenants"] } }), "TENANT_TRAITS_CONFLICT");

  // Reference data must not point into one tenant's rows.
  const leaking = withEntities({ Country: { ...Country, fields: { ...Country.fields, capitalTeamId: f.ref("Team") } } });
  assert.match(expectDiagnostic(leaking, "SHARED_ENTITY_REFERENCES_TENANT_DATA").message, /"Country" is shared by all tenants but references "Team"/);

  // A row policy cannot introduce or relocate the tenant field.
  expectDiagnostic(
    withPolicies([...security.rowPolicies, { entity: "Country", operations: ["read"], scopeMapping: { tenantField: "code" } }]),
    "TENANT_FIELD_WITHOUT_TRAIT",
  );
  expectDiagnostic(
    withPolicies([...security.rowPolicies, { entity: "Ticket", operations: ["read"], scopeMapping: { tenantField: "teamId" } }]),
    "TENANT_FIELD_WITHOUT_TRAIT",
  );

  // Without an actor there is no tenant to isolate by.
  const publicTickets: AppSpec = {
    ...app,
    operations: { ...app.operations, board: op.query({ auth: { kind: "public" }, entity: "Ticket", outputDto: "TicketRead", cardinality: "list" }) },
  };
  assert.equal(expectDiagnostic(publicTickets, "PUBLIC_ACTION_ON_TENANT_DATA", "operations.board").severity, "warning");
  const publicCountries: AppSpec = {
    ...app,
    operations: { ...app.operations, board: op.query({ auth: { kind: "public" }, entity: "Country", outputDto: "CountryRead", cardinality: "list" }) },
  };
  expectClean(publicCountries);
});

test("rows all tenants share are pointed out when any stranger can become an administrator", () => {
  const signup = (allowSelfServiceSignup: boolean, countries: "written" | "read" = "written"): AppSpec => {
    const spec = withSecurity({ tenancy: { ...security.tenancy, allowSelfServiceSignup } });
    const read = op.resource({ entity: "Country", readPermission: "country.read", writePermission: "country.manage", listDto: "CountryRead", detailDto: "CountryRead", enableCreate: false, enableUpdate: false });
    return countries === "written" ? spec : { ...spec, operations: { ...spec.operations, countries: read } };
  };
  const found = expectDiagnostic(signup(true), "SHARED_ENTITY_OPEN_TO_STRANGERS", "entities.Country");
  assert.equal(found.severity, "warning");
  for (const fine of [signup(false), signup(true, "read")]) assert.deepEqual(diagnose(fine).filter((d) => d.code === "SHARED_ENTITY_OPEN_TO_STRANGERS"), []);
});

test("limits and plans for a single tenant are said to do nothing", () => {
  const { plans, limits } = security.tenancy;
  const one = (tenancy: object): AppSpec => withApp({ security: { ...base.security, tenancy: { mode: "single", ...tenancy } } });
  assert.deepEqual(diagnose(one({ plans, limits })).filter((d) => d.code === "PLANS_WITHOUT_TENANTS").map((d) => [d.severity, d.path]), [["warning", "security.tenancy.limits"], ["warning", "security.tenancy.plans"]]);
  expectClean(one({}));
  // A name every object has is not a limit that was declared.
  expectDiagnostic(withSecurity({ tenancy: { mode: "sharedSchema", plans: [{ key: "a", label: "A", limits: { constructor: 1 } }] } }), "UNKNOWN_PLAN_LIMIT");
});

test("a plan limit says what it counts, and what it counts can be counted per tenant", () => {
  const limited = (limits: NonNullable<SecurityConfig["tenancy"]["limits"]>, plan: Record<string, number> = { maxUsers: 50 }): AppSpec =>
    withSecurity({ tenancy: { ...security.tenancy, limits, plans: [{ key: "pro", label: "Pro", features: ["reports"], limits: plan }] } });
  const users = { maxUsers: { counts: "users" } } as const;

  // A number with a name is not a limit.
  const undeclared = expectDiagnostic(limited(users, { maxUsers: 50, maxUser: 5 }), "UNKNOWN_PLAN_LIMIT", "security.tenancy.plans[0].limits.maxUser");
  assert.match(undeclared.hint ?? "", /"maxUsers"/);
  expectDiagnostic(limited(users, { maxUsers: -1 }), "INVALID_NUMBER", "plans[0].limits.maxUsers");
  expectDiagnostic(limited(users, { maxUsers: 2.5 }), "INVALID_NUMBER");
  expectDiagnostic(limited({ ...users, seats: { counts: "users" } }, { maxUsers: 5, seats: 5 }), "PLAN_LIMIT_CONFLICT");

  const rows = (entity: string, per?: "month"): AppSpec =>
    limited({ ...users, maxRows: { counts: "rows", entity, ...(per !== undefined ? { per } : {}) } }, { maxUsers: 50, maxRows: 100 });
  expectClean(rows("Ticket"));
  expectClean(rows("Ticket", "month"));
  const typo = expectDiagnostic(rows("Tiket"), "UNKNOWN_ENTITY", "security.tenancy.limits.maxRows.entity");
  assert.match(typo.hint ?? "", /"Ticket"/);
  // Countries are shared by all tenants; teams do not record when they were created.
  expectDiagnostic(rows("Country"), "PLAN_LIMIT_NOT_ENFORCEABLE", "limits.maxRows.entity");
  expectDiagnostic(rows("Team", "month"), "PLAN_LIMIT_NOT_ENFORCEABLE", "limits.maxRows.per");

  const unused = expectDiagnostic(limited({ ...users, maxRows: { counts: "rows", entity: "Ticket" } }), "PLAN_LIMIT_UNUSED", "limits.maxRows");
  assert.equal(unused.severity, "warning");
});

test("plans are consistent and feature gates refer to features a plan offers", () => {
  const duplicate = withSecurity({ tenancy: { ...security.tenancy, plans: [...security.tenancy.plans, { key: "pro", label: "Pro again" }] } });
  expectDiagnostic(duplicate, "DUPLICATE_PLAN_KEY");

  const typo: AppSpec = {
    ...app,
    operations: {
      ...app.operations,
      report: op.query({ auth: { kind: "permission", permission: "report.view", featureFlag: "report" }, outputDto: "Stats", cardinality: "one" }),
    },
  };
  const unknown = expectDiagnostic(typo, "UNKNOWN_FEATURE", "operations.report");
  assert.equal(unknown.severity, "warning");
  assert.equal(unknown.hint, 'Did you mean "reports"?');
});
