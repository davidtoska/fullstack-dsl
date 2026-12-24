import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { helpdeskApp } from "../examples/apps/helpdesk/app.ts";
import { helpdeskCompact } from "../examples/apps/helpdesk/compact.ts";
import { goGenerator } from "../examples/generators/go/index.ts";
import { openApiGenerator } from "../examples/generators/openapi/index.ts";
import { sqliteGenerator } from "../examples/generators/sql/index.ts";
import {
  attachAuthoringLayer,
  authoringLayerOf,
  compileToIR,
  defineCompactApp,
  defineEnum,
  e,
  expandCompactApp,
  f,
  formatDiagnostics,
  runGenerators,
  validateApp,
  view,
  type AppIR,
  type AppSpec,
  type CompactApp,
  type CompactEntity,
  type Diagnostic,
} from "../examples/toolkit/internals.ts";

/**
 * The compact form.
 *
 * Three things are checked here. That the helpdesk written in the compact
 * form is the helpdesk written by hand: same tables, same endpoints behind
 * the same permissions, same rules about rows. That each convention of the
 * expansion does what docs/level-2.md says. And that a problem is reported where
 * the author wrote it, whoever finds it.
 *
 * What the editor catches is in `compact-types.test.ts`; the application
 * generated from the compact form is run in `go-app.test.ts`.
 */

const compile = (spec: AppSpec): AppIR => {
  const compiled = compileToIR(spec);
  assert.ok(compiled.ok, compiled.ok ? "" : formatDiagnostics(compiled.diagnostics));
  return compiled.ir;
};
const schemaOf = (ir: AppIR): string => sqliteGenerator.generate(ir).files.find((file) => file.path.endsWith("schema.sql"))?.content ?? "";

// ---------------------------------------------------------------------------
// The same application, written twice
// ---------------------------------------------------------------------------

describe("the helpdesk in the compact form", () => {
  const hand = compile(helpdeskApp);
  const compact = compile(helpdeskCompact);

  it("compiles with nothing to report", () => {
    assert.deepEqual(validateApp(helpdeskCompact).diagnostics, []);
  });

  it("has the same tables, columns, constraints and indexes", () => {
    const lines = (ddl: string): string[] => ddl.split("\n").sort();
    assert.deepEqual(lines(schemaOf(compact)), lines(schemaOf(hand)));
    // What differs is where one column stands: a status derived from the lifecycle comes after the declared fields.
    const columns = (ddl: string): string[] => (/CREATE TABLE "tickets" \(([\s\S]*?)\n\);/.exec(ddl)?.[1] ?? "").split("\n").flatMap((line) => /^\s+"(\w+)"/.exec(line)?.[1] ?? []);
    const written = columns(schemaOf(hand));
    const derived = columns(schemaOf(compact));
    assert.notDeepEqual(derived, written);
    assert.deepEqual(
      derived.filter((column) => column !== "status"),
      written.filter((column) => column !== "status"),
    );
    assert.equal(derived[derived.indexOf("resolved_at") + 1], "status");
  });

  it("has a schema SQLite accepts", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("PRAGMA foreign_keys = ON");
      db.exec(schemaOf(compact));
    } finally {
      db.close();
    }
  });

  it("answers on the same addresses, with the same input and output", () => {
    const shape = (ir: AppIR): unknown[] =>
      ir.resolved.actions.map((action) => ({
        id: action.id,
        kind: action.kind,
        http: action.http,
        params: action.params,
        input: action.input,
        // The compact form reads a customer through a DTO of its own, which carries the tickets.
        output: JSON.parse(JSON.stringify(action.output).replace('"CustomerDetail"', '"CustomerRead"')) as unknown,
        requireVersion: action.requireVersion,
        requireReason: action.requireReason,
        rowOperation: action.rowOperation,
      }));
    assert.deepEqual(shape(compact), shape(hand));
    assert.equal(openApiGenerator.generate(compact).diagnostics?.length ?? 0, 0);
  });

  it("guards every action with the same permission, but for changing a team", () => {
    const guards = (ir: AppIR): Record<string, string> =>
      Object.fromEntries(ir.resolved.actions.map((action) => [action.id, action.auth.kind === "permission" ? action.auth.permission : action.auth.kind]));
    const written = guards(hand);
    const derived = guards(compact);
    const differing = Object.keys(written).filter((id) => written[id] !== derived[id]);
    // By hand, one permission ("team.manage") covers creating, changing and deleting a team.
    // In the compact form the verbs are separate: deleting is never implied by writing.
    assert.deepEqual(
      differing.map((id) => `${id}: ${written[id]} -> ${derived[id]}`),
      ["teams.create: team.manage -> team.write", "teams.update: team.manage -> team.write", "teams.delete: team.manage -> team.delete"],
    );
  });

  it("gives each role the same reach", () => {
    for (const role of ["lead", "agent", "viewer"]) {
      assert.deepEqual(compact.resolved.security.roles[role]?.grants, hand.resolved.security.roles[role]?.grants, role);
    }
    assert.equal(compact.resolved.security.roles["admin"]?.isAdmin, true);
    assert.deepEqual(compact.spec.security.roles["admin"]?.grants, { "*": "all" });
  });

  it("decides who may touch which row in the same way", () => {
    assert.deepEqual(compact.resolved.security.rowAccess, hand.resolved.security.rowAccess);
  });

  it("has the same pages on the same addresses", () => {
    const pages = (ir: AppIR): string[] =>
      Object.values(ir.spec.ui.routes)
        .map((route) => `${route.path} ${route.permission ?? ""}`.replace("team.manage", "team.write"))
        .sort();
    assert.deepEqual(pages(compact), pages(hand));
    assert.deepEqual(Object.keys(compact.spec.ui.views).sort(), Object.keys(hand.spec.ui.views).sort());
    assert.equal(compact.spec.ui.defaultRoute, hand.spec.ui.defaultRoute);
    const menu = (ir: AppIR): string[] => ir.spec.ui.navigation.flatMap((group) => group.items.map((item) => item.route));
    assert.deepEqual(menu(compact), menu(hand));
  });

  it("shows the same on every page, but for a search box and sorting where the fields allow them", () => {
    const differences: string[] = [];
    const compare = (a: unknown, b: unknown, path: string): void => {
      if (JSON.stringify(a) === JSON.stringify(b)) return;
      if (typeof a === "object" && typeof b === "object" && a !== null && b !== null) {
        for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) compare((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], `${path}.${key}`);
        return;
      }
      differences.push(`${path}: ${JSON.stringify(a) ?? "-"} -> ${JSON.stringify(b) ?? "-"}`);
    };
    compare(hand.spec.ui.views, compact.spec.ui.views, "views");
    assert.deepEqual(differences, [
      // A column sorts when its field is sortable, also in a related list.
      "views.customerDetail.sections.1.columns.0.sortable: - -> true",
      "views.customerDetail.sections.1.columns.2.sortable: - -> true",
      "views.customerDetail.sections.1.columns.3.sortable: - -> true",
      'views.teamList.primaryAction.permission: "team.manage" -> "team.write"',
      // A list can be searched when the entity has searchable fields.
      "views.teamList.searchable: - -> true",
      // The state machine and the permission are named by convention.
      'views.ticketDetail.stateMachine: "TicketFlow" -> "TicketLifecycle"',
    ]);
  });

  it("is built by the Go target with nothing left out but the way to its second plan", () => {
    const bundle = runGenerators(compact, [{ generator: goGenerator }]);
    assert.deepEqual(bundle.diagnostics.map((d) => [d.severity, d.code, d.path]), [["info", "GO_PLAN_NOT_SUPPORTED", "tenancy.plans[1]"]]);
    const names = (ir: AppIR): string[] => goGenerator.generate(ir).files.map((file) => file.path).sort();
    assert.deepEqual(names(compact), names(hand));
  });

  it("gives the same IR every time, with nothing about the compact form in it", () => {
    assert.equal(compile(helpdeskCompact).contentHash, compact.contentHash);
    assert.ok(!JSON.stringify(compact).includes('"lifecycle"'), "the IR is in the ordinary format");
    assert.equal(authoringLayerOf(compact)?.name, "compact");
  });
});

// ---------------------------------------------------------------------------
// What follows from what
// ---------------------------------------------------------------------------

const Team: CompactEntity = {
  label: "Team",
  pluralLabel: "Teams",
  displayField: "name",
  fields: { name: f.string({ required: true, maxLength: 60, sortable: true }) },
  access: { read: true, write: true },
  list: ["name"],
  form: ["name"],
};

const Customer: CompactEntity = {
  label: "Customer",
  pluralLabel: "Customers",
  traits: ["owned", "timestamps"],
  displayField: "name",
  fields: {
    name: f.string({ required: true, maxLength: 80, sortable: true, searchable: true }),
    email: f.email({ required: true }),
    teamId: f.ref("Team", { readOnly: true }),
  },
  access: { read: ["own", "team", "all"], write: ["own", "all"] },
  scope: { team: "teamId" },
  list: ["name", "email"],
  detail: ["email", "teamId"],
  form: ["name", "email"],
};

type Draft = { -readonly [K in keyof CompactApp]: CompactApp[K] };

const crm = (change: (app: Draft) => void = () => {}): CompactApp => {
  const app: Draft = {
    app: { id: "crm", name: "CRM", version: "1.0.0" },
    tenancy: "sharedSchema",
    entities: { Team, Customer },
    roles: {
      admin: { label: "Administrator", admin: true },
      sales: { label: "Sales", can: { Team: { read: true }, Customer: { read: "team", write: "own" } } },
    },
  };
  change(app);
  return app;
};
const expand = (app: CompactApp): AppSpec => {
  const { spec, layer } = expandCompactApp(app);
  return attachAuthoringLayer(spec, layer);
};
const reported = (app: CompactApp): readonly Diagnostic[] => validateApp(expand(app)).diagnostics;
const only = (diagnostics: readonly Diagnostic[], code: string): Diagnostic => {
  const found = diagnostics.filter((d) => d.code === code);
  assert.equal(found.length, 1, `one ${code} among:\n${formatDiagnostics(diagnostics)}`);
  return found[0] as Diagnostic;
};
/** The application with one entity changed. */
const withEntity = (name: "Team" | "Customer", change: Partial<CompactEntity>): CompactApp =>
  crm((app) => {
    app.entities = { ...app.entities, [name]: { ...(name === "Team" ? Team : Customer), ...change } };
  });
const withSales = (role: CompactApp["roles"][string]): CompactApp =>
  crm((app) => {
    app.roles = { ...app.roles, sales: role };
  });

describe("what the compact form writes out", () => {
  it("is a valid specification", () => {
    assert.deepEqual(reported(crm()), []);
  });

  it("names permissions after the entity and the verb, and grants only what a role is given", () => {
    const spec = expand(crm());
    assert.deepEqual(Object.keys(spec.security.permissions), ["team.read", "team.write", "customer.read", "customer.write"]);
    assert.deepEqual(spec.security.permissions["customer.write"]?.scopes, ["own", "all"]);
    assert.deepEqual(spec.security.roles["sales"]?.grants, { "team.read": true, "customer.read": "team", "customer.write": "own" });
    assert.deepEqual(spec.security.roles["admin"], { label: "Administrator", isAdmin: true, grants: { "*": "all" } });
  });

  it("gives a role without an entry nothing", () => {
    const spec = expand(
      crm((app) => {
        app.roles = { ...app.roles, guest: { label: "Guest" } };
      }),
    );
    assert.deepEqual(spec.security.roles["guest"]?.grants, {});
    assert.deepEqual(compile(spec).resolved.security.roles["guest"]?.grants, {});
  });

  it("keeps tenants apart unless an entity is shared on purpose", () => {
    const shared = expand(
      crm((app) => {
        app.entities = { ...app.entities, Country: { label: "Country", traits: ["sharedAcrossTenants"], fields: { name: f.string({ required: true }) } } };
      }),
    );
    assert.deepEqual(shared.entities["Customer"]?.traits, ["tenantScoped", "owned", "timestamps"]);
    assert.deepEqual(shared.entities["Team"]?.traits, ["tenantScoped"]);
    assert.deepEqual(shared.entities["Country"]?.traits, ["sharedAcrossTenants"]);

    const single = expand(
      crm((app) => {
        app.tenancy = "single";
      }),
    );
    assert.deepEqual(single.entities["Customer"]?.traits, ["owned", "timestamps"]);
    assert.equal(single.entities["Team"]?.traits, undefined);
    assert.equal(single.security.tenancy.mode, "single");
  });

  it("leaves an entity without access as data only", () => {
    const spec = expand(
      crm((app) => {
        app.entities = { ...app.entities, Note: { label: "Note", fields: { text: f.text({ required: true }), customerId: f.ref("Customer", { required: true }) } } };
      }),
    );
    assert.ok(spec.entities["Note"]);
    assert.equal(spec.operations["notes"], undefined);
    assert.equal(spec.dtos["NoteRead"], undefined);
    assert.ok(!Object.keys(spec.security.permissions).some((key) => key.startsWith("note.")));
    assert.deepEqual(validateApp(spec).errors, []);
  });

  it("makes one resource, up to three pages and their routes from an entity", () => {
    const spec = expand(crm());
    assert.deepEqual(Object.keys(spec.dtos), ["TeamRead", "TeamWrite", "CustomerRead", "CustomerWrite"]);
    assert.deepEqual(Object.keys(spec.operations), ["teams", "customers"]);
    assert.deepEqual(Object.keys(spec.ui.views), ["teamList", "teamForm", "customerList", "customerDetail", "customerForm"]);
    assert.deepEqual(Object.fromEntries(Object.entries(spec.ui.routes).map(([name, route]) => [name, route.path])), {
      teams: "/teams",
      teamNew: "/teams/new",
      teamEdit: "/teams/:id/edit",
      customers: "/customers",
      customerDetail: "/customers/:id",
      customerNew: "/customers/new",
      customerEdit: "/customers/:id/edit",
    });
    assert.equal(spec.ui.defaultRoute, "teams");
    assert.deepEqual(spec.ui.navigation, [
      {
        items: [
          { label: "Teams", route: "teams", permission: "team.read" },
          { label: "Customers", route: "customers", permission: "customer.read" },
        ],
      },
    ]);
  });

  it("opens a record in its form when it has no page of its own", () => {
    const spec = expand(crm());
    const teams = spec.ui.views["teamList"];
    const customers = spec.ui.views["customerList"];
    assert.ok(teams?.kind === "listView" && customers?.kind === "listView");
    assert.deepEqual(teams.onRowClick, { kind: "navigate", route: "teamEdit", params: { id: e.field("id") } });
    assert.equal(customers.onRowClick, undefined);
    assert.equal(customers.columns[0]?.linkToRoute, "customerDetail");
  });

  it("maps scopes to fields with one row policy, and each rule with one more", () => {
    const rule = e.neq(e.field("name"), e.lit("hidden"));
    const spec = expand(withEntity("Customer", { rules: [{ on: ["read"], rule }] }));
    assert.deepEqual(spec.security.rowPolicies, [
      { entity: "Customer", operations: ["read", "create", "update", "delete"], scopeMapping: { teamField: "teamId" } },
      { entity: "Customer", operations: ["read"], rule },
    ]);
  });

  it("turns a lifecycle into a state machine, a status field and its enum", () => {
    const spec = expand(
      withEntity("Customer", {
        access: { read: ["own", "team", "all"], write: ["own", "all"], approve: true },
        lifecycle: {
          initial: "lead",
          states: { lead: { label: "Lead", tone: "info" }, won: { label: "Won", tone: "success", terminal: true, readOnlyRecord: true } },
          transitions: {
            win: { label: "Win", from: "lead", to: "won", permission: "approve", input: { note: f.text({ required: true }) } },
          },
        },
      }),
    );
    assert.deepEqual(validateApp(spec).errors, []);
    assert.deepEqual(spec.enums?.["CustomerStatus"]?.values, [
      { value: "lead", label: "Lead", tone: "info" },
      { value: "won", label: "Won", tone: "success" },
    ]);
    const status = spec.entities["Customer"]?.fields["status"];
    assert.deepEqual(status?.type, { kind: "enum", enumName: "CustomerStatus" });
    assert.equal(status?.default, "lead");
    assert.equal(status?.readOnly, true);
    assert.equal(spec.entities["Customer"]?.stateMachine, "CustomerLifecycle");

    const machine = spec.stateMachines?.["CustomerLifecycle"];
    assert.equal(machine?.initial, "lead");
    assert.deepEqual(machine?.transitions[0], { action: "win", label: "Win", from: "lead", to: "won", permission: "customer.approve", inputDto: "WinCustomer" });
    assert.equal(spec.dtos["WinCustomer"]?.kind, "standaloneDto");
    assert.equal(spec.security.permissions["customer.approve"]?.description, "Win: customers");

    // The row policy covers transitions too, and the record can no longer be edited once it is read-only.
    assert.deepEqual(spec.security.rowPolicies?.[0]?.operations, ["read", "create", "update", "delete", "transition"]);
    const detail = spec.ui.views["customerDetail"];
    assert.ok(detail?.kind === "detailView");
    assert.equal(detail.statusField, "status");
    assert.deepEqual(detail.headerActions?.[0]?.visibleWhen, e.neq(e.field("status"), e.lit("won")));
    const resource = spec.operations["customers"];
    assert.ok(resource?.kind === "resource" && resource.enableTransitions === true);
  });

  it("keeps a status field the entity declares itself", () => {
    const declared = f.enum("Stage", { required: true, default: "lead", readOnly: true, label: "Stage" });
    const spec = expand(
      crm((app) => {
        app.enums = {
          Stage: {
            kind: "enumDef",
            values: [
              { value: "lead", label: "Lead" },
              { value: "won", label: "Won" },
            ],
          },
        };
        app.entities = {
          ...app.entities,
          Customer: {
            ...Customer,
            fields: { ...Customer.fields, stage: declared },
            lifecycle: { field: "stage", initial: "lead", states: { lead: { label: "Lead" }, won: { label: "Won", terminal: true } }, transitions: { win: { label: "Win", from: "lead", to: "won" } } },
          },
        };
      }),
    );
    assert.equal(spec.entities["Customer"]?.fields["stage"], declared);
    assert.equal(spec.entities["Customer"]?.stateField, "stage");
    assert.deepEqual(Object.keys(spec.enums ?? {}), ["Stage"]);
    assert.deepEqual(validateApp(spec).errors, []);
  });

  it("lets nobody write the state itself, also when the field is the author's own", () => {
    const Stage = defineEnum([{ value: "lead", label: "Lead" }, { value: "won", label: "Won" }]);
    // Neither readOnly nor a default: both follow from the lifecycle.
    for (const options of [{ required: true }, { required: true, default: "lead" }] as const) {
      const spec = expand(
        crm((app) => {
          app.enums = { Stage };
          app.entities = {
            ...app.entities,
            Customer: {
              ...Customer,
              fields: { ...Customer.fields, stage: f.enum("Stage", options) },
              lifecycle: { field: "stage", initial: "lead", states: { lead: { label: "Lead" }, won: { label: "Won" } }, transitions: { win: { label: "Win", from: "lead", to: "won" } } },
            },
          };
        }),
      );
      const { resolved } = compile(spec);
      const written = resolved.dtos["CustomerWrite"]?.fields.map((field) => field.name) ?? [];
      assert.ok(written.includes("name") && !written.includes("stage"), written.join());
      const def = resolved.entities["Customer"]?.fields.find((field) => field.name === "stage")?.def;
      assert.deepEqual([def?.readOnly, def?.default], [true, "lead"]);
    }
  });

  it("follows the traits: versions, archiving, history", () => {
    const spec = expand(withEntity("Customer", { traits: ["owned", "timestamps", "versioned", "archivable", "auditable"] }));
    const resource = spec.operations["customers"];
    assert.ok(resource?.kind === "resource");
    assert.equal(resource.enableArchive, true);
    assert.equal(resource.enableHistory, true);
    const write = spec.dtos["CustomerWrite"];
    assert.ok(write?.kind === "projectedDto" && write.requireVersion === true);
    const form = spec.ui.views["customerForm"];
    assert.ok(form?.kind === "formView" && form.conflictStrategy === "reloadAndWarn");
    const detail = spec.ui.views["customerDetail"];
    assert.ok(detail?.kind === "detailView");
    assert.deepEqual(detail.sections.at(-1), { id: "history", title: "History", kind: "history" });
    assert.deepEqual(validateApp(spec).errors, []);
  });

  it("allows deleting only where there is a verb for it", () => {
    const without = expand(crm()).operations["teams"];
    assert.ok(without?.kind === "resource" && without.enableDelete === undefined && without.deletePermission === undefined);
    const spec = expand(withEntity("Team", { access: { read: true, write: true, delete: true } }));
    const resource = spec.operations["teams"];
    assert.ok(resource?.kind === "resource" && resource.enableDelete === true);
    assert.equal(resource.deletePermission, "team.delete");
  });

  it("makes a form that only changes records when they are created some other way", () => {
    const spec = expand(withEntity("Customer", { create: false, form: ["name"] }));
    assert.equal(spec.ui.routes["customerNew"], undefined);
    const form = spec.ui.views["customerForm"];
    assert.ok(form?.kind === "formView" && form.mode === "edit");
    const write = spec.dtos["CustomerWrite"];
    assert.ok(write?.kind === "projectedDto");
    assert.deepEqual(write.pick, ["name"]);
    const resource = spec.operations["customers"];
    assert.ok(resource?.kind === "resource" && resource.enableCreate === false && resource.createDto === undefined);
    const list = spec.ui.views["customerList"];
    assert.ok(list?.kind === "listView" && list.primaryAction === undefined);
    assert.deepEqual(validateApp(spec).errors, []);
  });

  it("makes a read-only entity when there is no write verb", () => {
    const { form: _form, ...listed } = Team;
    const spec = expand(
      crm((app) => {
        app.entities = { ...app.entities, Team: { ...listed, access: { read: true } } };
      }),
    );
    const resource = spec.operations["teams"];
    assert.ok(resource?.kind === "resource" && resource.enableCreate === false && resource.enableUpdate === false);
    assert.equal(spec.dtos["TeamWrite"], undefined);
    assert.deepEqual(validateApp(spec).errors, []);
    const ids = compile(spec)
      .resolved.actions.filter((action) => action.entity === "Team")
      .map((action) => action.id);
    assert.deepEqual(ids, ["teams.list", "teams.get"]);
  });

  it("lets a verb be guarded by another verb's permission, on the same entity or on another", () => {
    // One permission for everything that can be done to a team, and to the notes that hang on it.
    const Note: CompactEntity = {
      label: "Note",
      pluralLabel: "Notes",
      fields: { teamId: f.ref("Team", { required: true }), text: f.text({ required: true }) },
      access: { read: "Team.read", write: "Team.manage", delete: "Team.manage" },
    };
    const spec = expand(
      crm((app) => {
        app.entities = { ...app.entities, Team: { ...Team, access: { read: true, manage: true, write: "Team.manage", delete: "Team.manage" } }, Note };
        app.roles = { ...app.roles, sales: { label: "Sales", can: { Team: { read: true, manage: true }, Customer: { read: "team", write: "own" } } } };
      }),
    );
    assert.deepEqual(Object.keys(spec.security.permissions).sort(), ["customer.read", "customer.write", "team.manage", "team.read"]);
    const guards = (name: string): (string | undefined)[] => {
      const resource = spec.operations[name];
      assert.ok(resource?.kind === "resource");
      return [resource.readPermission, resource.writePermission, resource.deletePermission];
    };
    assert.deepEqual(guards("teams"), ["team.read", "team.manage", "team.manage"]);
    assert.deepEqual(guards("notes"), ["team.read", "team.manage", "team.manage"]);
    assert.deepEqual(spec.security.roles["sales"]?.grants, { "team.read": true, "team.manage": true, "customer.read": "team", "customer.write": "own" });
    // A verb others lean on is described by its own name.
    assert.equal(spec.security.permissions["team.manage"]?.description, "Manage teams");
    assert.equal(spec.ui.routes["teamNew"]?.permission, "team.manage");
    assert.deepEqual(validateApp(spec).errors, []);
  });

  it("adds and removes without changing when update is off, under the resource name it is given", () => {
    const Seat: CompactEntity = {
      label: "Seat",
      pluralLabel: "Seats",
      fields: { teamId: f.ref("Team", { required: true }), customerId: f.ref("Customer", { required: true }) },
      access: { read: "Team.read", write: "Team.write", delete: "Team.write" },
      update: false,
      resource: "seating",
      list: ["teamId", "customerId"],
      form: ["teamId", "customerId"],
    };
    const spec = expand(
      crm((app) => {
        app.entities = { ...app.entities, Seat };
      }),
    );
    const resource = spec.operations["seating"];
    assert.ok(resource?.kind === "resource");
    assert.deepEqual([resource.createDto, resource.updateDto, resource.enableUpdate, resource.enableDelete], ["SeatWrite", undefined, false, true]);
    assert.equal(spec.ui.routes["seating"]?.path, "/seating");
    assert.equal(spec.ui.routes["seatNew"]?.path, "/seating/new");
    assert.equal(spec.ui.routes["seatEdit"], undefined);
    const form = spec.ui.views["seatForm"];
    assert.ok(form?.kind === "formView" && form.mode === "create");
    const list = spec.ui.views["seatList"];
    assert.ok(list?.kind === "listView" && list.onRowClick === undefined && list.source === "seating");
    const ids = compile(spec)
      .resolved.actions.filter((action) => action.entity === "Seat")
      .map((action) => action.id);
    assert.deepEqual([...ids].sort(), ["seating.create", "seating.delete", "seating.get", "seating.list"]);
    assert.deepEqual(validateApp(spec).errors, []);
  });

  it("runs the steps an entity gives around a save", () => {
    const tidy = [{ kind: "setFields", target: "self", values: { name: e.trim(e.input("name")) } }] as const;
    const spec = expand(withEntity("Team", { beforeSave: tidy }));
    const resource = spec.operations["teams"];
    assert.ok(resource?.kind === "resource");
    assert.deepEqual(resource.beforeSave, tidy);
    assert.equal(resource.afterSave, undefined);
    assert.deepEqual(validateApp(spec).errors, []);
  });

  it("opens a record from the first column of its list, also when that column shows another record", () => {
    const columns = (list: readonly string[]): (string | undefined)[] => {
      const spec = expand(
        crm((app) => {
          app.entities = { Team: { ...Team, detail: ["name"] }, Customer: { ...Customer, list } };
        }),
      );
      const view_ = spec.ui.views["customerList"];
      assert.ok(view_?.kind === "listView");
      return view_.columns.map((column) => column.linkToRoute);
    };
    assert.deepEqual(columns(["name", "teamId"]), ["customerDetail", "teamDetail"]);
    assert.deepEqual(columns(["teamId", "name"]), ["customerDetail", undefined]);
  });

  it("lets a list be searched when the entity has searchable fields, and edits a field by its type", () => {
    const spec = expand(
      withEntity("Customer", {
        fields: { ...Customer.fields, notes: f.text({ maxLength: 2000 }), motto: f.string({ maxLength: 200 }), active: f.bool({ default: true }) },
        form: ["name", "email", "motto", "active", { field: "notes", label: "Internal notes" }],
      }),
    );
    const customers = spec.ui.views["customerList"];
    const teams = spec.ui.views["teamList"];
    assert.ok(customers?.kind === "listView" && teams?.kind === "listView");
    assert.equal(customers.searchable, true);
    assert.equal(teams.searchable, undefined);
    const form = spec.ui.views["customerForm"];
    assert.ok(form?.kind === "formView");
    assert.deepEqual(form.sections, [
      {
        fields: [
          { field: "name", span: "half" },
          // An address is long only in what it allows; a long line of text gets the full width.
          { field: "email", span: "half" },
          { field: "motto", span: "full" },
          { field: "active", presentation: "checkbox", span: "half" },
          { field: "notes", presentation: "multiline", span: "full", label: "Internal notes" },
        ],
      },
    ]);
  });

  it("splits a page into sections where the list says so, and shows fields by their type", () => {
    const spec = expand(withEntity("Customer", { detail: ["email", { section: "Internal" }, { field: "teamId", label: "Handled by" }, "createdAt"] }));
    const detail = spec.ui.views["customerDetail"];
    assert.ok(detail?.kind === "detailView");
    assert.deepEqual(detail.sections, [
      { id: "details", title: "Details", kind: "fields", fields: [{ field: "email", presentation: "email" }] },
      {
        id: "internal",
        title: "Internal",
        kind: "fields",
        fields: [
          { field: "teamId", presentation: "entityLink", label: "Handled by" },
          { field: "createdAt", presentation: "datetime" },
        ],
      },
    ]);
  });

  it("reads a related list through a DTO that carries it", () => {
    const spec = expand(
      withEntity("Team", {
        relations: { customers: { kind: "hasMany", target: "Customer", foreignKey: "teamId" } },
        related: [{ relation: "customers", columns: ["name", "email"] }],
      }),
    );
    assert.deepEqual(validateApp(spec).errors, []);
    const detailDto = spec.dtos["TeamDetail"];
    assert.ok(detailDto?.kind === "projectedDto");
    assert.deepEqual(detailDto.include, { customers: { dto: "CustomerRead", maxItems: 200 } });
    const detail = spec.ui.views["teamDetail"];
    assert.ok(detail?.kind === "detailView");
    assert.deepEqual(detail.sections, [
      {
        id: "customers",
        title: "Customers",
        kind: "relatedList",
        source: "customers",
        columns: [
          { field: "name", sortable: true, linkToRoute: "customerDetail" },
          { field: "email", presentation: "email" },
        ],
      },
    ]);
  });

  it("writes the words it supplies itself in every language of the application", () => {
    const spec = expand(
      crm((app) => {
        app.i18n = { defaultLocale: "en", supportedLocales: ["en", "nb"] };
        app.entities = { ...app.entities, Customer: { ...Customer, label: { en: "Customer", nb: "Kunde" }, pluralLabel: { en: "Customers", nb: "Kunder" } } };
      }),
    );
    assert.deepEqual(spec.security.permissions["customer.read"]?.description, { en: "See customers", nb: "Se kunder" });
    const list = spec.ui.views["customerList"];
    assert.ok(list?.kind === "listView");
    assert.deepEqual(list.primaryAction?.label, { en: "New customer", nb: "Opprett kunde" });
    const detail = spec.ui.views["customerDetail"];
    assert.ok(detail?.kind === "detailView");
    assert.deepEqual(detail.headerActions?.[0]?.label, { en: "Edit", nb: "Endre" });
  });

  it("merges what is written in the ordinary format, and lets it replace a derived part", () => {
    const replacement = view.list({ title: "Customers by team", source: "customers", columns: [{ field: "name" }, { field: "teamId" }] });
    const spec = expand(
      crm((app) => {
        app.extend = {
          permissions: { "report.read": { description: "Read reports" } },
          views: { customerList: replacement, overview: view.list({ title: "Overview", source: "customers", columns: [{ field: "name" }] }) },
          routes: { overview: { path: "/overview", view: "overview", permission: "report.read", title: "Overview" } },
          rowPolicies: [{ entity: "Team", operations: ["delete"], rule: e.lit(false) }],
        };
        app.roles = { ...app.roles, sales: { label: "Sales", can: { Customer: { read: "team" } }, grants: { "report.read": true } } };
        app.menu = ["Customer", { label: "Reports", items: ["overview"] }];
        app.home = "overview";
      }),
    );
    assert.deepEqual(validateApp(spec).errors, []);
    assert.equal(spec.ui.views["customerList"], replacement);
    assert.deepEqual(spec.security.roles["sales"]?.grants, { "customer.read": "team", "report.read": true });
    assert.equal(spec.security.rowPolicies?.length, 2);
    assert.equal(spec.ui.defaultRoute, "overview");
    assert.deepEqual(spec.ui.navigation, [
      { items: [{ label: "Customers", route: "customers", permission: "customer.read" }] },
      { label: "Reports", items: [{ label: "Overview", route: "overview", permission: "report.read" }] },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Where a problem is reported
// ---------------------------------------------------------------------------

describe("a problem in a compact specification", () => {
  const funnel = (transition: object): Partial<CompactEntity> => ({
    lifecycle: {
      initial: "lead",
      states: { lead: { label: "Lead" }, won: { label: "Won", terminal: true } },
      transitions: { win: { label: "Win", from: "lead", to: "won", ...transition } },
    },
  });

  it("is reported at the list that names an unknown field", () => {
    const found = only(reported(withEntity("Customer", { list: ["name", "emial"] })), "UNKNOWN_VIEW_FIELD");
    assert.equal(found.path, "entities.Customer.list[1]");
    assert.equal(found.expandedPath, "ui.views.customerList.columns[1].field");
    assert.equal(found.hint, 'Did you mean "email"?');
  });

  it("is reported at the form, with advice in the compact form's own terms", () => {
    const found = only(reported(withEntity("Customer", { form: ["name", "email", "teamId"] })), "UNKNOWN_VIEW_FIELD");
    assert.equal(found.path, "entities.Customer.form[2]");
    assert.equal(found.hint, "A form takes the fields the entity declares itself, except those marked readOnly.");
    const missing = only(reported(withEntity("Customer", { form: ["name"] })), "FORM_MISSING_REQUIRED_FIELD");
    assert.equal(missing.path, "entities.Customer.form");
  });

  it("is reported at the grant when a role's reach cannot be decided", () => {
    const { scope: _scope, ...unscoped } = Customer;
    const found = only(
      reported(
        crm((app) => {
          app.entities = { ...app.entities, Customer: unscoped };
        }),
      ),
      "SCOPE_NOT_ENFORCEABLE",
    );
    assert.equal(found.path, "roles.sales.can.Customer.read");
    assert.equal(found.expandedPath, "security.roles.sales.grants.customer.read");
    assert.equal(found.hint, 'Say on "Customer" which field decides it: scope: { team: "<field>" }. Otherwise grant a reach it can decide.');
  });

  it("is reported at the scope that names an unknown field", () => {
    const found = only(reported(withEntity("Customer", { scope: { team: "squadId" } })), "UNKNOWN_FIELD");
    assert.equal(found.path, "entities.Customer.scope.team");
    assert.equal(found.expandedPath, "security.rowPolicies[0].scopeMapping.teamField");
  });

  it("is reported at the grant when the verb does not allow the reach", () => {
    const found = only(reported(withSales({ label: "Sales", can: { Customer: { read: "team", write: "team" } } })), "GRANT_SCOPE_NOT_ALLOWED");
    assert.equal(found.path, "roles.sales.can.Customer.write");
  });

  it("is reported by the expansion itself when a role names what does not exist", () => {
    const entity = only(reported(withSales({ label: "Sales", can: { Custmer: { read: "team" } } })), "COMPACT_UNKNOWN_ENTITY");
    assert.equal(entity.path, "roles.sales.can.Custmer");
    assert.equal(entity.hint, 'Did you mean "Customer"?');
    assert.equal(entity.expandedPath, undefined);

    const verb = only(reported(withSales({ label: "Sales", can: { Customer: { read: "team", wirte: "own" } } })), "COMPACT_UNKNOWN_VERB");
    assert.equal(verb.path, "roles.sales.can.Customer.wirte");
    assert.equal(verb.hint, 'Did you mean "write"?');
  });

  it("is reported at the verb that points at nothing or back at itself, and at the grant of a verb with no permission of its own", () => {
    const entity = only(reported(withEntity("Team", { access: { read: true, write: "Custmer.write" } })), "COMPACT_UNKNOWN_ENTITY");
    assert.equal(entity.path, "entities.Team.access.write");
    assert.equal(entity.hint, 'Did you mean "Customer.write"?');

    const all = reported(withEntity("Team", { access: { read: true, write: "Customer.wirte" } }));
    const verb = only(all, "COMPACT_UNKNOWN_VERB");
    assert.equal(verb.path, "entities.Team.access.write");
    assert.equal(verb.hint, 'Did you mean "Customer.write"?');
    assert.deepEqual(all.filter((d) => d.severity === "error"), [verb], "the one mistake is reported once");

    const circle = reported(withEntity("Team", { access: { read: true, write: "Team.manage", manage: "Team.write" } })).filter((d) => d.severity === "error");
    assert.deepEqual(
      circle.map((d) => `${d.code} ${d.path}`),
      ["COMPACT_VERB_CYCLE entities.Team.access.write", "COMPACT_VERB_CYCLE entities.Team.access.manage"],
    );

    const granted = only(
      reported(
        crm((app) => {
          app.entities = { ...app.entities, Team: { ...Team, access: { read: true, manage: true, write: "Team.manage" } } };
          app.roles = { ...app.roles, sales: { label: "Sales", can: { Team: { read: true, write: true } } } };
        }),
      ),
      "COMPACT_VERB_GRANTED_ELSEWHERE",
    );
    assert.equal(granted.path, "roles.sales.can.Team.write");
    assert.equal(granted.hint, "Grant it there: can: { Team: { manage: … } }.");
  });

  it("is reported at the transition, once", () => {
    const state = only(reported(withEntity("Customer", funnel({ from: "laed" }))), "UNKNOWN_STATE");
    assert.equal(state.path, "entities.Customer.lifecycle.transitions.win");
    assert.equal(state.expandedPath, "stateMachines.CustomerLifecycle.transitions.win");

    const diagnostics = reported(withEntity("Customer", funnel({ permission: "approve" })));
    const verb = only(diagnostics, "COMPACT_UNKNOWN_VERB");
    assert.equal(verb.path, "entities.Customer.lifecycle.transitions.win.permission");
    assert.deepEqual(
      diagnostics.filter((d) => d.severity === "error").map((d) => d.code),
      ["COMPACT_UNKNOWN_VERB"],
    );
  });

  it("is reported at the rule whose expression is wrong", () => {
    const found = only(reported(withEntity("Customer", { rules: [{ on: ["read"], rule: e.eq(e.field("secret"), e.lit(true)) }] })), "EXPR_UNKNOWN_REFERENCE");
    assert.equal(found.path, "entities.Customer.rules[0].rule");
  });

  it("is reported when a screen has nobody to show it to, or a form nothing to save with", () => {
    const { access: _access, ...closed } = Team;
    const screens = reported(
      crm((app) => {
        app.entities = { ...app.entities, Team: closed };
        app.roles = { ...app.roles, sales: { label: "Sales", can: { Customer: { read: "team" } } } };
      }),
    ).filter((d) => d.code === "COMPACT_SCREEN_WITHOUT_ACCESS");
    assert.deepEqual(
      screens.map((d) => d.path),
      ["entities.Team.list", "entities.Team.form"],
    );

    const form = only(reported(withEntity("Team", { access: { read: true } })), "COMPACT_FORM_WITHOUT_WRITE");
    assert.equal(form.path, "entities.Team.form");
  });

  it("is reported when access leaves a gap: no way to read, or a transition anyone who reads could take", () => {
    const unreadable = only(reported(withEntity("Team", { access: { write: true } })), "COMPACT_ACCESS_WITHOUT_READ");
    assert.equal(unreadable.path, "entities.Team.access");

    const { form: _form, ...readOnly } = Customer;
    const open = (transition: object): readonly Diagnostic[] =>
      reported(
        crm((app) => {
          app.entities = { ...app.entities, Customer: { ...readOnly, access: { read: ["own", "team", "all"], approve: true }, ...funnel(transition) } };
          app.roles = { ...app.roles, sales: { label: "Sales", can: { Team: { read: true }, Customer: { read: "team" } } } };
        }),
      );
    const unguarded = only(open({}), "COMPACT_TRANSITION_WITHOUT_PERMISSION");
    assert.equal(unguarded.path, "entities.Customer.lifecycle.transitions.win");
    // With a verb of its own the transition is guarded, and nothing else about the entity can be changed.
    assert.deepEqual(open({ permission: "approve" }).filter((d) => d.severity === "error"), []);
  });

  it("is reported at the menu entry or start page that leads nowhere", () => {
    const menu = only(
      reported(
        crm((app) => {
          app.menu = ["Customer", "Teem"];
        }),
      ),
      "COMPACT_UNKNOWN_MENU_ITEM",
    );
    assert.equal(menu.path, "menu[1]");
    assert.equal(menu.hint, 'Did you mean "Team"?');
    const home = only(
      reported(
        crm((app) => {
          app.home = "Custmer";
        }),
      ),
      "COMPACT_UNKNOWN_HOME",
    );
    assert.equal(home.path, "home");
  });

  it("is reported under extend when it was written there", () => {
    const found = only(
      reported(
        crm((app) => {
          app.extend = {
            views: { overview: view.list({ title: "Overview", source: "customers", columns: [{ field: "nmae" }] }) },
            routes: { overview: { path: "/overview", view: "overview", permission: "customer.read" } },
          };
        }),
      ),
      "UNKNOWN_VIEW_FIELD",
    );
    assert.equal(found.path, "extend.views.overview.columns[0].field");
    assert.equal(found.expandedPath, "ui.views.overview.columns[0].field");
  });

  it("stops compilation, with the compact path in what is printed", () => {
    const compiled = compileToIR(expand(withEntity("Customer", { list: ["name", "emial"] })));
    assert.ok(!compiled.ok);
    assert.match(
      formatDiagnostics(compiled.diagnostics),
      /\[ERROR UNKNOWN_VIEW_FIELD\] entities\.Customer\.list\[1\]: .*\n {2}expands to: ui\.views\.customerList\.columns\[1\]\.field\n {2}hint: Did you mean "email"\?/,
    );
  });

  it("is reported at the compact path by a generator too", () => {
    const app = crm((draft) => {
      draft.entities = { ...draft.entities, Customer: { ...Customer, ...funnel({ effects: [{ kind: "callHook", hook: "notifySales", input: {} }] }) } };
      draft.extend = { hooks: { notifySales: { kind: "customHook", description: "Tells the sales team.", mode: "externalIo", input: {}, output: {} } } };
    });
    const bundle = runGenerators(compile(expand(app)), [{ generator: goGenerator }]);
    const left = only(bundle.diagnostics, "GO_EFFECT_NOT_EXECUTED");
    assert.match(left.path, /^entities\.Customer\.lifecycle\.transitions\.win\.effects/);
    assert.match(left.expandedPath ?? "", /^stateMachines\.CustomerLifecycle\.transitions\[0\]\.effects/);
  });

  it("is left where it is when the specification was written by hand", () => {
    const broken: AppSpec = { ...helpdeskApp, ui: { ...helpdeskApp.ui, defaultRoute: "nowhere" } };
    const diagnostics = validateApp(broken).diagnostics;
    assert.ok(diagnostics.some((d) => d.severity === "error"));
    for (const diagnostic of diagnostics) assert.equal(diagnostic.expandedPath, undefined);
  });
});

it("a related list does not tell what a secret reference holds", () => {
  const { diagnostics } = validateApp(defineCompactApp({
    app: { id: "cases", name: "Cases", version: "0.1.0" },
    tenancy: "single",
    roles: { admin: { label: "Administrator", admin: true } },
    entities: {
      Informer: {
        label: "Informer",
        pluralLabel: "Informers",
        access: { read: true, write: true },
        fields: { name: f.string({ label: "Name", maxLength: 80, required: true }) },
        relations: { cases: { kind: "hasMany", target: "Case", foreignKey: "informerId" } },
        related: [{ relation: "cases", columns: ["title"] }],
        screens: "auto",
      },
      Case: {
        label: "Case",
        pluralLabel: "Cases",
        access: { read: true, write: true },
        fields: { title: f.string({ label: "Title", maxLength: 80, required: true }), informerId: f.ref("Informer", { label: "Informer", privacy: "secret" }) },
        screens: "auto",
      },
    },
  }));
  assert.deepEqual(diagnostics.filter((d) => d.severity === "error").map((d) => [d.code, d.path]), [["SECRET_EXPOSED_IN_READ_DTO", "entities.Informer.related[0]"]]);
});
