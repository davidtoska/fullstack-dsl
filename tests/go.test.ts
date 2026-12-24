import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { dto, e, f, type AppSpec, type Expr, type FieldMap } from "../examples/toolkit/index.ts";
import { buildGoApp, compileExpr, goGenerator, NotCompilable, type ExprEnv } from "../examples/generators/go/index.ts";
import { helpdeskApp } from "../examples/apps/helpdesk/app.ts";
import { invoicingApp } from "../examples/apps/invoicing/app.ts";
import { sqliteGenerator } from "../examples/generators/sql/index.ts";
import { base, compile, Project, taskFields, TaskFlow, taskWith, withApp } from "./helpers.ts";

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

test("a written-out moment is compared in the form moments are stored in", () => {
  const typed: ExprEnv = { ...env, type: (_, path) => (path[0] === "at" ? "datetime" : path[0] === "opens" ? "time" : "string") };
  assert.equal(compileExpr(e.gt(e.field("at"), e.lit("2026-05-01T12:00:00+02:00")), typed), `t."at" > '2026-05-01T10:00:00.000Z'`);
  assert.equal(compileExpr(e.eq(e.input("opens"), e.lit("08:00:00")), typed), `:in_opens = '08:00'`);
  assert.equal(compileExpr(e.eq(e.field("title"), e.lit("08:00:00")), typed), `t."title" = '08:00:00'`, "text is left alone");
});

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

test("the helpdesk generates a complete application, deterministically and without warnings", () => {
  const { files, diagnostics } = generate(helpdeskApp);
  // It has a second plan, and nothing to move a workspace to it with.
  assert.deepEqual(diagnostics.map((d) => [d.severity, d.code]), [["info", "GO_PLAN_NOT_SUPPORTED"]]);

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
    tables: { auditLog: "sys_audit_log", schemaInfo: "sys_schema_info", securityLog: "sys_security_log", sessions: "sys_sessions", tenants: "sys_tenants", userRoles: "sys_user_roles", users: "sys_users" },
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
    "GO_PLAN_NOT_SUPPORTED",
    "GO_SECTION_NOT_SUPPORTED",
    "GO_SECURITY_SETTING_NOT_ENFORCED",
    "GO_SEQUENCE_NOT_SUPPORTED",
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
  assert.deepEqual(refused.map((d) => d.path).sort(), ["security.rowPolicies[0].rule", "security.rowPolicies[1].rule"]);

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
  assert.match(summed, /^\(SELECT COALESCE\(SUM\(CAST\(r\d\."estimate" AS REAL\)\), 0\) FROM "tasks" r\d WHERE /);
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

// ---------------------------------------------------------------------------
// What Go refuses, and what is left out
// ---------------------------------------------------------------------------

/** The task tracker with an owner, and with some of the task's fields and definition replaced. */
const tasksWith = (fields: FieldMap, overrides: Parameters<typeof taskWith>[0] = {}, rest: Partial<AppSpec> = {}): AppSpec =>
  ({ ...tasksWithOwner, entities: { Project, Task: taskWith({ fields: { ...taskFields, ...fields }, ...overrides }) }, ...rest });
const found = (spec: AppSpec, code: string): string[][] => generate(spec).diagnostics.filter((d) => d.code === code).map((d) => [d.severity, d.path]);

test("a pattern Go cannot read is an error, and one it can read is not", () => {
  for (const pattern of ["^(?=.*\\d).+$", "(?!x)a", "(?<=a)b", "(?<!a)b", "(a)\\1", "(?<n>a)\\k<n>", "a{1001}", "(a{100}){11}", "\\u00e5", "[\\u00e5]", "\\cA", "[^]", "[\\b]"]) {
    assert.deepEqual(found(tasksWith({ code: f.string({ pattern }) }), "GO_PATTERN_NOT_SUPPORTED"), [["error", "entities.Task.fields.code.type.pattern"]], pattern);
  }
  for (const pattern of ["^[A-Z]{2}-\\d{4}$", "^\\p{L}+$", "(?:a|b)*?", "(?<n>a)", "[(?=]", "\\(\\?=", "\\x41", "a{1000}", "(a{10}){100}", "[\\w.\\-/]+\\/", "^[æøå ]+$", "\\\\1"]) {
    assert.deepEqual(found(tasksWith({ code: f.string({ pattern }) }), "GO_PATTERN_NOT_SUPPORTED"), [], pattern);
  }
});

test("addresses Go's router cannot choose between are refused before it does", () => {
  const { routes } = base.ui;
  const at = (added: AppSpec["ui"]["routes"]): string[][] => found({ ...tasksWithOwner, ui: { ...base.ui, routes: { ...routes, ...added } } }, "GO_ROUTE_CONFLICT");
  const id = { id: f.string({ required: true }) };
  assert.deepEqual(at({}), []);
  assert.deepEqual(at({ taskEdit: { path: "/tasks/:id/edit", view: "taskForm", params: id }, moreTasks: { path: "/tasks/more/:id", view: "taskDetail", params: id } }), [["error", "ui.routes.taskEdit"]]);
  assert.deepEqual(at({ twice: { path: "/x/:id/:id", view: "taskDetail", params: id } }), [["error", "ui.routes.twice"]]);
  assert.deepEqual(at({ rooted: { path: "/:id/edit", view: "taskForm", params: id } }), [["error", "ui.routes.rooted"], ["error", "ui.routes.taskDetail"]], "it is in the way of /static/, which is the application's own, and of /tasks/:id");
  assert.deepEqual(at({ taskEdit: { path: "/tasks/:id/edit", view: "taskForm", params: id }, deep: { path: "/tasks/more/x/:id", view: "taskDetail", params: id } }), []);
});

test("sequences, further plans and searchable numbers are not left out in silence", () => {
  const sequences = [{ field: "number", prefix: "T", padding: 4 }] as const;
  assert.deepEqual(found(tasksWith({ number: f.string({ readOnly: true }) }, { sequences }), "GO_SEQUENCE_NOT_SUPPORTED"), [["warning", "entities.Task.sequences[0]"]]);
  assert.deepEqual(found(tasksWith({ number: f.string({ readOnly: true, required: true }) }, { sequences }), "GO_SEQUENCE_NOT_SUPPORTED"), [["error", "entities.Task.sequences[0]"]]);
  assert.deepEqual(found(tasksWith({ floor: f.int({ searchable: true }), mail: f.email({ searchable: true }) }), "GO_SEARCH_NOT_SUPPORTED"), [["warning", "entities.Task.fields.floor.searchable"]]);
});

test("the model says what the runtime needs to know about a field", () => {
  const spec = tasksWith({ pin: f.string({ privacy: "secret" }), spent: f.duration({ unit: "minutes" }), at: f.time({ default: "08:00:00" }) }, {}, {
    dtos: { ...base.dtos, TaskDetail: dto.fromEntity({ sourceEntity: "Task", direction: "read", omit: ["pin"], includeMeta: true, include: { project: { dto: "ProjectRead" } } }) },
  });
  const model = modelOf(spec);
  const field = (name: string): Model => model.entities.Task.fields.find((x: Model) => x.name === name);
  assert.equal(field("pin").redact, true, "a secret is kept out of the log without being asked");
  assert.equal(field("pin").hidden, true);
  assert.equal(field("title").hidden, undefined);
  assert.equal(field("spent").unit, "minutes");
  assert.equal(field("at").default, "08:00");
  assert.equal(model.auditTenant, false);
  assert.equal(modelOf(sharedInvoicing).auditTenant, true);
});

test("a hidden field never names a record", () => {
  const displayed = (fields: FieldMap): string => {
    const { ProjectRead: _, ...dtos } = base.dtos;
    return modelOf({ ...tasksWithOwner, entities: { ...tasksWithOwner.entities, Project: { ...Project, fields } }, dtos: { ...dtos, ProjectRead: dto.fromEntity({ sourceEntity: "Project", direction: "read", omit: Object.keys(fields).filter((name) => name === "name") }) } }).entities.Project.display;
  };
  for (const hidden of [{ privacy: "secret" }, { writeOnly: true }] as const) {
    assert.equal(displayed({ name: f.string({ ...hidden, required: true }) }), "id");
    assert.equal(displayed({ name: f.string({ ...hidden, required: true }), title: f.string() }), "title");
  }
  assert.equal(displayed({ name: f.string({ required: true }) }), "name");
});

test("what is calculated agrees with exact arithmetic, in constraints, guards and transitions", () => {
  const n = (name: string) => e.field<number>(name);
  // Everything is counted in whole hundredths of a hundredth, so that BigInt can say what is right.
  const nearest = (over: bigint, under: bigint): bigint => (over < 0n ? -1n : 1n) * (((over < 0n ? -over : over) * 2n + under) / (under * 2n));
  type Row = { a: bigint; b: bigint; r: bigint; k: bigint };
  const assigned: Record<string, [Expr<number>, (row: Row) => readonly [bigint, bigint]]> = {
    quarter: [e.mul(n("a"), e.lit(0.25)), ({ a }) => [a, 4n]],
    half: [e.div(n("a"), e.lit(2)), ({ a }) => [a, 2n]],
    third: [e.div(n("a"), e.lit(3)), ({ a }) => [a, 3n]],
    rate: [e.mul(e.sub(n("a"), n("b")), n("r")), ({ a, b, r }) => [(a - b) * r, 10000n]],
    each: [e.div(n("a"), n("k")), ({ a, k }) => [a, k]],
  };
  const margin = e.gte(e.div(e.sub(n("a"), n("b")), n("a")), e.lit(0.2));
  const percent = e.gte(e.mul(e.div(e.sub(n("a"), n("b")), n("a")), e.lit(100)), e.lit(20));
  let seed = 11;
  const random = (below: number): number => (seed = (seed * 16807) % 2147483647) % below;
  const text = (hundredths: bigint, places = 2): string => {
    const digits = (hundredths < 0n ? -hundredths : hundredths).toString().padStart(places + 1, "0");
    return `${hundredths < 0n ? "-" : ""}${digits.slice(0, -places)}.${digits.slice(-places)}`;
  };

  for (const precision of [15, 20]) {
    const amount = { precision, scale: 2 };
    const results = Object.keys(assigned).flatMap((name) => [[`${name}Exact`, name, 1n], [`${name}Whole`, name, 100n]] as const);
    const fields: Record<string, FieldMap[string]> = { a: f.decimal(amount), b: f.decimal(amount), r: f.decimal({ precision: 5, scale: 4 }), k: f.int() };
    const values: Record<string, Expr<unknown>> = {};
    for (const [target, name, under] of results) {
      fields[target] = under === 1n ? f.decimal({ ...amount, readOnly: true }) : f.int({ readOnly: true });
      values[target] = assigned[name]?.[0] ?? e.lit(0);
    }
    const spec = tasksWith(fields, { invariants: [{ code: "MARGIN", rule: margin, message: "x" }, { code: "PERCENT", rule: percent, message: "x" }] }, {
      stateMachines: { TaskFlow: { ...TaskFlow, transitions: TaskFlow.transitions.map((t) => ({ ...t, guard: margin, effects: [{ kind: "setFields" as const, target: "self" as const, values }] })) } },
    });
    const { sets, guard } = modelOf(spec).machines.TaskFlow.transitions[0];
    const ddl = sqliteGenerator.generate(compile(spec), {}).files[0]?.content ?? "";
    const rules = [guard, ...["margin", "percent"].map((name) => new RegExp(`"ck_tasks_${name}" CHECK \\((.*)\\),?\n`).exec(ddl)?.[1])];

    const db = new DatabaseSync(":memory:");
    try {
      const held = precision > 15 ? "TEXT" : "NUMERIC";
      db.exec(`CREATE TABLE t ("a" ${held}, "b" ${held}, "r" NUMERIC, "k" INTEGER)`);
      const insert = db.prepare("INSERT INTO t VALUES (?, ?, ?, ?)");
      const rows: Row[] = [];
      for (let i = 0; i < 3000; i++) {
        const a = BigInt(1 + random(10 ** (2 + (i % 7)))) * (i % 4 === 0 ? -5n : 5n);
        rows.push({ a, b: (a / 5n) * 4n + BigInt((i % 3) - 1), r: BigInt(random(20000) - 10000), k: BigInt(1 + random(90)) });
      }
      for (const { a, b, r, k } of rows) insert.run(text(a), text(b), text(r, 4), Number(k));
      const column = (sql: string): unknown[] => db.prepare(`SELECT ${sql} AS v FROM t ORDER BY rowid`).all().map((row) => row["v"]);

      for (const [target, name, whole] of results) {
        const sql: string = sets.find((set: Model) => set.column === target.replace(/[A-Z]/, (letter) => `_${letter.toLowerCase()}`)).sql;
        const wrong = column(sql).flatMap((got, i) => {
          const row = rows[i] as Row;
          const [over, under] = assigned[name]?.[1](row) ?? [0n, 1n];
          const right = nearest(over, under * whole);
          return (whole === 1n ? Number(got) === Number(text(right)) && (precision === 15 || got === text(right)) : got === Number(right)) ? [] : [{ a: text(row.a), got, right }];
        });
        assert.deepEqual(wrong.slice(0, 3), [], `${target} of ${precision} digits: ${wrong.length} wrong`);
      }
      for (const [i, rule] of rules.entries()) {
        const right = rows.map(({ a, b }) => (a > 0n ? (a - b) * 5n >= a : (a - b) * 5n <= a));
        const wrong = column(rule).flatMap((got, at) => ((got === 1) === right[at] ? [] : [rows[at]]));
        assert.deepEqual(wrong.slice(0, 3), [], `rule ${i} of ${precision} digits: ${wrong.length} wrong`);
      }
      // What is empty stays empty: a constraint then lets the record pass, and nothing is made into 0.
      db.exec("DELETE FROM t; INSERT INTO t DEFAULT VALUES");
      for (const sql of [...rules, ...sets.map((set: Model) => set.sql)]) assert.deepEqual(column(sql), [null], sql);
    } finally {
      db.close();
    }
  }
});

test("a transition that reads what cannot be asked for says so, and can still be made", () => {
  const spec = tasksWith({}, {}, {
    dtos: { ...base.dtos, Move: dto.define({ direction: "write", fields: { to: f.ref("Project", { required: true }), why: f.string({ pattern: "(?=a)" }) } }) },
    stateMachines: { TaskFlow: { ...TaskFlow, transitions: TaskFlow.transitions.map((t) => ({ ...t, inputDto: "Move", effects: [{ kind: "setFields" as const, target: "self" as const, values: { projectId: e.input("to") } }] })) } },
  });
  assert.deepEqual(found(spec, "GO_EXPRESSION_NOT_SUPPORTED"), [["warning", "stateMachines.TaskFlow.transitions[0].effects"]]);
  assert.deepEqual(found(spec, "GO_PATTERN_NOT_SUPPORTED"), [["error", "dtos.Move.fields.why.type.pattern"]]);
  assert.deepEqual(modelOf(spec).machines.TaskFlow.transitions[0].sets, []);
});
