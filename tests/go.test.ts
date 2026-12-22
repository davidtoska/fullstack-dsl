import assert from "node:assert/strict";
import test from "node:test";
import { e, type AppSpec, type Expr } from "../src/index.ts";
import { buildGoApp, compileExpr, goGenerator, NotCompilable, type ExprEnv } from "../src/generators/go/index.ts";
import { helpdeskApp } from "../src/examples/helpdesk/app.ts";
import { invoicingApp } from "../src/examples/invoicing/app.ts";
import { base, compile, withApp } from "./helpers.ts";

/**
 * The Go target, as far as it can be judged without a Go toolchain: what it
 * writes, what it puts in the model the runtime reads, and what it reports.
 * The running application is tested in go-app.test.ts.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- the model is free-form JSON */
type Model = any;

const generate = (spec: AppSpec, options: Parameters<typeof goGenerator.generate>[1] = {}) => {
  const out = goGenerator.generate(compile(spec), options);
  return { files: new Map(out.files.map((f) => [f.path, f.content])), diagnostics: out.diagnostics ?? [] };
};
const modelOf = (spec: AppSpec, locale = "en"): Model => buildGoApp(compile(spec), locale).model;
const codes = (diagnostics: readonly { code: string }[]): string[] => [...new Set(diagnostics.map((d) => d.code))].sort();

const sharedInvoicing: AppSpec = {
  ...invoicingApp,
  security: { ...invoicingApp.security, tenancy: { ...invoicingApp.security.tenancy, mode: "sharedSchema" } },
};

/** The task tracker of the test suite, with a role that can administer it. */
const tasksWithOwner = withApp({
  security: { ...base.security, roles: { ...base.security.roles, owner: { label: "Owner", isAdmin: true, grants: { "*": "all" } } } },
});

// ---------------------------------------------------------------------------
// Expressions -> SQL
// ---------------------------------------------------------------------------

const params: Record<string, string> = {};
const env: ExprEnv = {
  self: (path, accessor) => `t."${path.join("_")}${accessor === "moneyAmount" ? "_minor" : accessor === "moneyCurrency" ? "_currency" : ""}"`,
  input: (path) => `:in_${path.join("_")}`,
  param: (kind, name) => {
    const key = `${kind}_${name.replace(/\W+/g, "_")}`;
    params[key] = name;
    return `:${key}`;
  },
};
const sql = (expr: Expr<unknown>): string => compileExpr(expr, env);

test("expressions compile to SQL over the record, the input, and the request context", () => {
  assert.equal(sql(e.eq(e.field("status"), e.lit("open"))), `t."status" = 'open'`);
  assert.equal(sql(e.eq(e.field("ownerId"), e.ctx.actorId)), `t."ownerId" = :context_actor_id`);
  assert.equal(sql(e.or(e.not(e.field<boolean>("confidential")), e.hasRole("lead"), e.hasPermission("ticket.close"))), `(NOT t."confidential") OR :role_lead OR :permission_ticket_close`);
  assert.equal(sql(e.and(e.gt(e.field<number>("estimate"), e.lit(0)), e.lte(e.field<number>("estimate"), e.input<number>("limit")))), `(t."estimate" > 0) AND (t."estimate" <= :in_limit)`);
  assert.equal(sql(e.inList(e.field("status"), e.list(["open", "pending"]))), `t."status" IN ('open', 'pending')`);
  assert.equal(sql(e.inList(e.field("status"), e.list([]))), "0", "nothing is in an empty list");
  assert.equal(sql(e.isNull(e.field("resolvedAt"))), `t."resolvedAt" IS NULL`);
  assert.equal(sql(e.eq(e.field("resolution"), e.lit(null))), `t."resolution" IS NULL`, "a comparison with null is a null test, not always-unknown");
  assert.equal(sql(e.neq(e.field("resolution"), e.lit(null))), `t."resolution" IS NOT NULL`);
  assert.equal(sql(e.gte(e.moneyAmount(e.field("total")), e.lit(10000))), `t."total_minor" >= 10000`);
  assert.match(sql(e.lt(e.field<string>("dueDate"), e.ctx.today)), /^t\."dueDate" < date\('now'\)$/);
  assert.equal(sql(e.and()), "1");
  assert.equal(sql(e.or()), "0");
  assert.deepEqual(params, { context_actor_id: "actor.id", role_lead: "lead", permission_ticket_close: "ticket.close" });
});

test("text from the specification cannot escape its SQL literal", () => {
  assert.equal(sql(e.eq(e.field("name"), e.lit("O'Brien'; DROP TABLE tickets; --"))), `t."name" = 'O''Brien''; DROP TABLE tickets; --'`);
  assert.equal(sql(e.inList(e.field("name"), e.list(["a'b"]))), `t."name" IN ('a''b')`);
});

test("what cannot be evaluated in SQL is refused, not approximated", () => {
  for (const expr of [e.matches(e.field<string>("sku"), "^[A-Z]+$"), e.gt(e.count("lines"), e.lit(0)), e.eq(e.old("status"), e.lit("open")), e.param("limit"), e.eq(e.field("customer", "name"), e.lit("x"))]) {
    assert.throws(() => compileExpr(expr, { ...env, self: (path) => (path.length === 1 ? `t."${path[0]}"` : (() => { throw new NotCompilable("it reads across a relation"); })()) }), NotCompilable);
  }
});

// ---------------------------------------------------------------------------
// What is generated
// ---------------------------------------------------------------------------

test("the helpdesk generates a complete application, deterministically and without remarks", () => {
  const { files, diagnostics } = generate(helpdeskApp);
  assert.deepEqual(diagnostics, []);

  const paths = [...files.keys()];
  for (const runtime of ["main.go", "auth.go", "records.go", "pages.go", "go.mod", "go.sum", "templates/layout.html", "templates/login.html", "static/app.css"]) {
    assert.ok(paths.includes(`app/${runtime}`), runtime);
  }
  assert.deepEqual(
    paths.filter((p) => p.includes("/view.")).sort(),
    ["customerDetail", "customerForm", "customerList", "teamForm", "teamList", "ticketDetail", "ticketForm", "ticketList"].map((v) => `app/templates/view.${v}.html`),
  );
  assert.match(files.get("app/go.mod") ?? "", /^module helpdesk$/m);
  assert.match(files.get("app/schema.sql") ?? "", /CREATE TABLE "sys_users"/);
  assert.ok(!paths.some((p) => p.endsWith(".js")), "no script is sent to the browser");

  const again = generate(helpdeskApp);
  assert.deepEqual([...again.files], [...files]);
  assert.match(generate(helpdeskApp, { outDir: "server", module: "example.com/desk" }).files.get("server/go.mod") ?? "", /^module example\.com\/desk$/m);
});

test("the model carries the access rules the runtime enforces", () => {
  const model = modelOf(helpdeskApp);
  const ticket = model.entities.Ticket;

  // Tenant isolation and scopes are columns; rules are SQL about the row.
  assert.equal(ticket.tenant, "tenant_id");
  assert.deepEqual(ticket.access.read.scope, { own: "owner_id", team: "team_id" });
  assert.deepEqual(ticket.access.read.rules, [`(NOT t."confidential") OR (t."owner_id" = :ctx_actor_id) OR :ctx_actor_isTenantAdmin`]);
  assert.deepEqual(ticket.access.create.rules, [], "the confidentiality rule does not apply to creating");
  assert.deepEqual(model.params, {
    ctx_actor_id: { kind: "context", name: "actor.id" },
    ctx_actor_isTenantAdmin: { kind: "context", name: "actor.isTenantAdmin" },
  });

  // Who a record belongs to is stamped from the signed-in user, never read from the request.
  assert.deepEqual(ticket.stamps, { created_by: "actor", owner_id: "actor", team_id: "team", updated_by: "actor" });
  const accepted = model.actions["tickets.create"].fields.map((f: Model) => f.field).sort();
  assert.deepEqual(accepted, ["confidential", "customerId", "description", "dueDate", "priority", "subject"]);

  // Roles arrive with their grants resolved; the team scope points at the Team entity.
  assert.deepEqual(model.roles.find((r: Model) => r.name === "agent").grants, { "customer.read": "team", "customer.write": "own", "team.read": "all", "ticket.read": "own", "ticket.write": "own" });
  assert.deepEqual(model.identity, {
    adminRole: "admin",
    passwordMinLength: 10,
    signup: true,
    teamEntity: "Team",
    tables: { auditLog: "sys_audit_log", schemaInfo: "sys_schema_info", sessions: "sys_sessions", tenants: "sys_tenants", userRoles: "sys_user_roles", users: "sys_users" },
  });
});

test("the model carries transitions with their inputs, effects, and permissions", () => {
  const model = modelOf(helpdeskApp);
  const transitions: Model = Object.fromEntries(model.machines.TicketFlow.transitions.map((t: Model) => [t.action, t]));

  assert.deepEqual(transitions.resolve.from, ["open", "pending"]);
  assert.deepEqual(transitions.resolve.inputs.map((f: Model) => [f.name, f.kind, f.required, f.minLength]), [["resolution", "text", true, 5]]);
  assert.deepEqual(
    transitions.resolve.sets.map((s: Model) => s.column).sort(),
    ["resolution", "resolved_at"],
  );
  assert.equal(transitions.resolve.sets.find((s: Model) => s.column === "resolution").sql, ":in_resolution");
  assert.equal(transitions.reopen.requireReason, true);
  assert.equal(model.actions["tickets.transition.close"].auth.permission, "ticket.close");
  assert.deepEqual(model.machines.TicketFlow.states.find((s: Model) => s.name === "resolved").lockFields, ["customerId", "priority"]);
  assert.equal(model.machines.TicketFlow.states.find((s: Model) => s.name === "closed").readOnly, true);

  assert.deepEqual(
    model.routes.map((r: Model) => r.path).filter((p: string) => p.startsWith("/tickets")),
    ["/tickets/{id}", "/tickets/{id}/edit", "/tickets/new", "/tickets"],
  );
  assert.equal(model.homePath, "/tickets");
});

test("the application is rendered in the locale asked for", () => {
  const nb = generate(helpdeskApp, { locale: "nb" });
  const model = JSON.parse(nb.files.get("app/app.model.json") ?? "{}") as Model;
  assert.equal(model.app.locale, "nb");
  assert.equal(model.messages["form.save"], "Lagre");
  assert.equal(model.entities.Ticket.fields.find((f: Model) => f.name === "subject").label, "Emne");
  assert.equal(model.enums.TicketStatus.values.find((v: Model) => v.value === "pending").label, "Venter på kunde");
  assert.match(nb.files.get("app/templates/view.ticketList.html") ?? "", /<h1>Saker<\/h1>/);

  // A locale without its own catalog falls back to English for the application's own text.
  assert.equal(modelOf(helpdeskApp, "de").messages["form.save"], "Save");
});

test("text from the specification is escaped where it lands in a template", () => {
  const hostile = `{{.Actor.Email}}<script>alert(1)</script>`;
  const taskList = base.ui.views["taskList"];
  assert.ok(taskList?.kind === "listView");
  const spec: AppSpec = { ...tasksWithOwner, ui: { ...base.ui, views: { ...base.ui.views, taskList: { ...taskList, title: hostile } } } };
  const template = generate(spec).files.get("app/templates/view.taskList.html") ?? "";
  assert.ok(!template.includes("{{.Actor.Email}}"), "no template action can be smuggled in");
  assert.ok(!template.includes("<script>"));
  assert.match(template, /<h1>\{&#123;\.Actor\.Email}}&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/h1>/);
});

// ---------------------------------------------------------------------------
// What is reported
// ---------------------------------------------------------------------------

test("a database per tenant is refused outright", () => {
  const { files, diagnostics } = generate(invoicingApp);
  assert.equal(files.size, 0);
  assert.deepEqual(codes(diagnostics), ["GO_TENANCY_NOT_SUPPORTED"]);
  assert.equal(diagnostics[0]?.severity, "error");
});

test("what the target leaves out of a larger application is reported", () => {
  const { files, diagnostics } = generate(sharedInvoicing);
  assert.ok(files.size > 0);
  assert.ok(!diagnostics.some((d) => d.severity === "error"));
  assert.deepEqual(codes(diagnostics), [
    "GO_ACTION_NOT_SUPPORTED",
    "GO_API_FIELD_NOT_SERVED",
    "GO_API_NOT_SERVED",
    "GO_CONDITION_NOT_APPLIED",
    "GO_EFFECT_NOT_EXECUTED",
    "GO_FIELD_NOT_SUPPORTED",
    "GO_SECTION_NOT_SUPPORTED",
    "GO_VIEW_NOT_SUPPORTED",
    "SQL_CONSTRAINT_SKIPPED",
  ]);

  const model = modelOf(sharedInvoicing);
  // The JSON API says no to what it cannot do, and the contract beside it does not promise it.
  const unserved = model.api.filter((o: Model) => o.unserved).map((o: Model) => o.id);
  assert.deepEqual(unserved.sort(), ["changesFeed", "customers.create", "dashboardStats", "paymentWebhook", "recordPayment", "uploadReceipt"]);
  const contract = JSON.parse(files.get("app/openapi.json") ?? "{}") as Model;
  const promised = Object.values(contract.paths).flatMap((item) => Object.values(item as Model).map((o) => (o as Model)["x-action"]));
  assert.ok(promised.includes("customers.list") && !promised.some((id) => unserved.includes(id)));
  // A guard that counts invoice lines is a count over the lines of this invoice, in this tenant.
  const issue = model.machines.InvoiceLifecycle.transitions.find((t: Model) => t.action === "issue");
  assert.equal(issue.guard, `((SELECT COUNT(*) FROM "invoice_lines" r1 WHERE r1."invoice_id" = t."id" AND r1."tenant_id" = t."tenant_id") > 0) AND (t."total_minor" > 0)`);
  // Views it cannot render have no route, and nothing links to them.
  assert.ok(!model.routes.some((r: Model) => r.view === "dashboard" || r.view === "invoiceBoard"));
  assert.ok(model.nav.every((group: Model) => group.items.every((item: Model) => model.routes.some((r: Model) => r.name === item.route))));
});

test("a rule the target cannot evaluate is reported, and denies", () => {
  const spec: AppSpec = {
    ...tasksWithOwner,
    security: {
      ...tasksWithOwner.security,
      // A regular expression, which SQLite cannot evaluate, and a condition on every related record.
      rowPolicies: [
        { entity: "Task", operations: ["read"], rule: e.matches(e.field<string>("title"), "^[A-Z]") },
        { entity: "Project", operations: ["read"], rule: { kind: "aggregate", op: "all", relation: "tasks", where: e.eq(e.field("status"), e.lit("done")) } },
      ],
    },
  };
  const { files, diagnostics } = generate(spec);
  assert.ok(files.size > 0);
  const refused = diagnostics.filter((d) => d.code === "GO_EXPRESSION_NOT_SUPPORTED");
  assert.deepEqual(refused.map((d) => d.severity), ["warning", "warning"]);

  const model = modelOf(spec);
  assert.deepEqual(model.entities.Task.access.read.rules, ["0"], "nobody reads through a rule that could not be evaluated");
  assert.deepEqual(model.entities.Project.access.read.rules, ["0"]);
});

test("a rule may read through a relation and count over a list", () => {
  const spec: AppSpec = {
    ...tasksWithOwner,
    security: {
      ...tasksWithOwner.security,
      rowPolicies: [
        { entity: "Task", operations: ["read"], rule: e.startsWith(e.field("project", "name"), e.lit("Open")) },
        { entity: "Project", operations: ["read"], rule: e.lt(e.count("tasks", e.eq(e.field("status"), e.lit("open"))), e.lit(10)) },
        { entity: "Project", operations: ["update"], rule: e.gte(e.sum("tasks", "estimate"), e.lit(1)) },
      ],
    },
  };
  const { diagnostics } = generate(spec);
  assert.ok(!diagnostics.some((d) => d.code === "GO_EXPRESSION_NOT_SUPPORTED"));

  const model = modelOf(spec);
  const [throughProject] = model.entities.Task.access.read.rules;
  assert.match(throughProject, /^substr\(\(SELECT r\d\."name" FROM "projects" r\d WHERE r\d\."id" = t\."project_id" LIMIT 1\), 1, length\('Open'\)\) = 'Open'$/);
  const [counted] = model.entities.Project.access.read.rules;
  assert.match(counted, /^\(SELECT COUNT\(\*\) FROM "tasks" r\d WHERE r\d\."project_id" = t\."id" AND \(r\d\."status" = 'open'\)\) < 10$/);
  const [summed] = model.entities.Project.access.update.rules;
  assert.match(summed, /^\(SELECT COALESCE\(SUM\(r\d\."estimate"\), 0\) FROM "tasks" r\d WHERE /);
});

test("a route may not take a path the application reserves for itself", () => {
  const spec: AppSpec = { ...tasksWithOwner, ui: { ...base.ui, routes: { ...base.ui.routes, tasks: { path: "/login", view: "taskList" } } } };
  const { files, diagnostics } = generate(spec);
  assert.equal(files.size, 0);
  assert.ok(diagnostics.some((d) => d.code === "GO_ROUTE_RESERVED" && d.severity === "error"));
});

test("an application nobody could sign in to is not generated", () => {
  // The task tracker of the test suite has a single role, and it is not an administrator's.
  const { files, diagnostics } = generate(base);
  assert.equal(files.size, 0);
  assert.ok(diagnostics.some((d) => d.code === "GO_NO_ADMIN_ROLE" && d.severity === "error"));

  // With one, it generates. Its API tokens are not what a browser signs in with, and the target says so.
  const generated = generate(tasksWithOwner);
  assert.ok(generated.files.has("app/templates/view.taskDetail.html"));
  assert.deepEqual(codes(generated.diagnostics.filter((d) => d.severity !== "info")), ["GO_AUTH_SCHEME_NOT_SUPPORTED"]);
  const model = JSON.parse(generated.files.get("app/app.model.json") ?? "{}") as Model;
  assert.equal(model.identity.signup, false, "a single-tenant application is claimed by its first visitor instead");
  assert.equal(model.session.cookieName, "tasks_session");
  assert.equal(model.entities.Task.tenant, "");
});
