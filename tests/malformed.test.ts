import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  compileToIR,
  defineApp,
  defineCompactApp,
  defineEntity,
  defineEnum,
  defineFeatureApp,
  dto,
  e as typedE,
  f as typedF,
  features as typedFeatures,
  op as typedOp,
  t as typedT,
  view as typedView,
  type Diagnostic,
} from "../examples/toolkit/index.ts";

/**
 * What is not a specification is answered with diagnostics, never with a throw.
 *
 * Node runs a specification without checking its types, so everything the type
 * checker would refuse arrives here all the same. Each row breaks a working
 * specification in one way people and language models are known to do, and
 * says what is reported first, and where.
 */

// The mistakes are what is tested, so the types that would stop them are set aside.
const [e, f, t, op, view, features] = [typedE, typedF, typedT, typedOp, typedView, typedFeatures] as any[];

type Case = readonly [name: string, breaks: (spec: any) => unknown, first: string];

const compactBase = (): any => ({
  app: { id: "x", name: "X", version: "0.1.0" },
  tenancy: "sharedSchema",
  enums: { Prio: defineEnum([{ value: "low", label: "Low" }, { value: "high", label: "High" }]) },
  entities: {
    Project: {
      label: "Project",
      pluralLabel: "Projects",
      displayField: "name",
      fields: { name: f.string({ label: "Name", maxLength: 80, required: true, sortable: true }), budget: f.money({ label: "Budget", defaultCurrency: "NOK" }) },
      relations: { tasks: { kind: "hasMany", target: "Task", foreignKey: "projectId" } },
      access: { read: true, write: true, delete: true },
      list: ["name", "budget"],
      detail: ["budget"],
      related: [{ relation: "tasks", columns: ["title"] }],
      form: ["name", "budget"],
    },
    Task: {
      label: "Task",
      pluralLabel: "Tasks",
      traits: ["owned", "timestamps"],
      displayField: "title",
      fields: {
        title: f.string({ label: "Title", maxLength: 80, required: true, sortable: true }),
        prio: f.enum("Prio", { label: "Prio", default: "low", filterable: true }),
        projectId: f.ref("Project", { label: "Project", required: true }),
        hours: f.int({ label: "Hours", min: 0 }),
      },
      lifecycle: { initial: "open", states: { open: { label: "Open" }, done: { label: "Done" } }, transitions: { finish: { label: "Finish", from: "open", to: "done" } } },
      access: { read: ["own", "all"], write: ["own", "all"] },
      list: ["title", "status"],
      filters: ["prio"],
      form: ["title", "prio", "projectId", "hours"],
    },
  },
  roles: { admin: { label: "Admin", admin: true }, member: { label: "Member", can: { Project: { read: true }, Task: { read: "own", write: "own" } } } },
});

const featuresBase = (): any => ({ id: "crm", name: "CRM", tenants: "many", features: [features.contacts(), features.tasks({ about: "Contact" })] });

const specBase = (): any => ({
  app: { id: "x", name: "X", version: "1.0.0" },
  i18n: { defaultLocale: "en", supportedLocales: ["en"] },
  entities: { Note: defineEntity({ label: "Note", traits: ["timestamps", "versioned"], displayField: "title", fields: { title: f.string({ label: "Title", required: true, maxLength: 50 }) } }) },
  dtos: {
    NoteR: dto.fromEntity({ sourceEntity: "Note", direction: "read", pick: ["title"], includeMeta: true }),
    NoteW: dto.fromEntity({ sourceEntity: "Note", direction: "write", pick: ["title"] }),
  },
  operations: { notes: op.resource({ entity: "Note", readPermission: "note.read", writePermission: "note.write", listDto: "NoteR", detailDto: "NoteR", createDto: "NoteW", updateDto: "NoteW" }) },
  security: {
    authSchemes: [{ kind: "sessionCookie", ttlMinutes: 60 }],
    tenancy: { mode: "single" },
    permissions: { "note.read": { description: "Read" }, "note.write": { description: "Write" } },
    roles: { admin: { label: "Admin", isAdmin: true, grants: { "*": "all" } } },
  },
  ui: {
    routes: { notes: { path: "/", view: "list" } },
    navigation: [{ items: [{ label: "Notes", route: "notes" }] }],
    defaultRoute: "notes",
    views: { list: view.list({ title: "Notes", source: "notes", columns: [{ field: "title" }] }) },
  },
});

const compactCases: readonly Case[] = [
  ["no argument null", () => null, "WRONG_TYPE specification"],
  ["empty object", () => ({}), "MISSING_PROPERTY app"],
  ["missing app", (c) => { delete c.app; }, "MISSING_PROPERTY app"],
  ["missing roles", (c) => { delete c.roles; }, "MISSING_PROPERTY roles"],
  ["missing tenancy", (c) => { delete c.tenancy; }, "MISSING_PROPERTY tenancy"],
  ["tenancy nonsense 'multi'", (c) => { c.tenancy = "multi"; }, "INVALID_VALUE tenancy"],
  ["missing entities", (c) => { delete c.entities; }, "MISSING_PROPERTY entities"],
  ["entities array", (c) => { c.entities = [{ name: "Task", fields: {} }]; }, "WRONG_TYPE entities"],
  ["entity null", (c) => { c.entities.Task = null; }, "WRONG_TYPE entities.Task"],
  ["entity without fields", (c) => { delete c.entities.Project.fields; }, "MISSING_PROPERTY entities.Project.fields"],
  ["entity no label", (c) => { delete c.entities.Project.label; }, "MISSING_PROPERTY entities.Project.label"],
  ["field as string", (c) => { c.entities.Task.fields.hours = "int"; }, "WRONG_TYPE entities.Task.fields.hours"],
  ["field {type:'string'}", (c) => { c.entities.Task.fields.hours = { type: "string", required: true }; }, "WRONG_TYPE entities.Task.fields.hours"],
  ["field undefined", (c) => { c.entities.Task.fields.hours = undefined; }, "WRONG_TYPE entities.Task.fields.hours"],
  ["t.int instead of f.int", (c) => { c.entities.Task.fields.hours = t.int(); }, "WRONG_TYPE entities.Task.fields.hours"],
  ["f.string('Name')", (c) => { c.entities.Task.fields.hours = f.string("Name"); }, "WRONG_TYPE entities.Task.fields.hours"],
  ["f.enum inline list", (c) => { c.entities.Task.fields.prio = f.enum(["low", "high"], { label: "P" }); }, "WRONG_TYPE entities.Task.fields.prio.type.enumName"],
  ["f.enum no label/ f.ref undefined", (c) => { c.entities.Task.fields.projectId = f.ref(undefined, { label: "P" }); }, "MISSING_PROPERTY entities.Task.fields.projectId.type.entity"],
  ["f.decimal no opts", (c) => { c.entities.Task.fields.hours = f.decimal(); }, "MISSING_PROPERTY entities.Task.fields.hours.type.precision"],
  ["f.decimal({label})", (c) => { c.entities.Task.fields.hours = f.decimal({ label: "H" }); }, "MISSING_PROPERTY entities.Task.fields.hours.type.precision"],
  ["option typo f.string({max:80, requird})", (c) => { c.entities.Task.fields.title = f.string({ label: "T", max: 80, requird: true }); }, "UNKNOWN_PROPERTY entities.Task.fields.title.max"],
  ["maxLength string", (c) => { c.entities.Task.fields.title = f.string({ label: "T", maxLength: "80", required: "yes" }); }, "WRONG_TYPE entities.Task.fields.title.type.maxLength"],
  ["trait typo", (c) => { c.entities.Task.traits = ["owned", "timestamp", "softDelete"]; }, "INVALID_VALUE entities.Task.traits[1]"],
  ["traits string", (c) => { c.entities.Task.traits = "owned"; }, "WRONG_TYPE entities.Task.traits"],
  ["unknown entity key lifecyle/lists", (c) => { c.entities.Task.lifecyle = {}; c.entities.Task.columns = ["title"]; }, "UNKNOWN_PROPERTY entities.Task.lifecyle"],
  ["unknown top key role", (c) => { c.permissions = { a: 1 }; c.navigation = []; }, "UNKNOWN_PROPERTY permissions"],
  ["list unknown field", (c) => { c.entities.Task.list = ["titel"]; }, "UNKNOWN_VIEW_FIELD entities.Task.list[0]"],
  ["list string", (c) => { c.entities.Task.list = "title"; }, "WRONG_TYPE entities.Task.list"],
  ["list true", (c) => { c.entities.Task.list = true; }, "WRONG_TYPE entities.Task.list"],
  ["form true", (c) => { c.entities.Task.form = true; }, "WRONG_TYPE entities.Task.form"],
  ["list contains null", (c) => { c.entities.Task.list = ["title", null]; }, "WRONG_TYPE entities.Task.list[1]"],
  ["list {name:'title'}", (c) => { c.entities.Task.list = [{ name: "title", label: "T" }]; }, "MISSING_PROPERTY entities.Task.list[0].field"],
  ["related as string", (c) => { c.entities.Project.related = ["tasks"]; }, "WRONG_TYPE entities.Project.related[0]"],
  ["related w/o columns", (c) => { c.entities.Project.related = [{ relation: "tasks" }]; }, "MISSING_PROPERTY entities.Project.related[0].columns"],
  ["related unknown relation", (c) => { c.entities.Project.related = [{ relation: "task", columns: ["title"] }]; }, "UNKNOWN_RELATION entities.Project.related[0].relation"],
  ["lifecycle states array", (c) => { c.entities.Task.lifecycle.states = ["open", "done"]; }, "WRONG_TYPE entities.Task.lifecycle.states"],
  ["lifecycle transitions array", (c) => { const l = c.entities.Task.lifecycle; l.transitions = [{ action: "finish", label: "F", from: "open", to: "done" }]; }, "WRONG_TYPE entities.Task.lifecycle.transitions"],
  ["lifecycle no transitions", (c) => { delete c.entities.Task.lifecycle.transitions; }, "MISSING_PROPERTY entities.Task.lifecycle.transitions"],
  ["lifecycle no states", (c) => { delete c.entities.Task.lifecycle.states; }, "MISSING_PROPERTY entities.Task.lifecycle.states"],
  ["lifecycle no initial", (c) => { delete c.entities.Task.lifecycle.initial; }, "MISSING_PROPERTY entities.Task.lifecycle.initial"],
  ["transition to unknown state", (c) => { c.entities.Task.lifecycle.transitions.finish.to = "dne"; }, "UNKNOWN_STATE entities.Task.lifecycle.transitions.finish"],
  ["transition guard as string", (c) => { c.entities.Task.lifecycle.transitions.finish.guard = "hours > 0"; }, "EXPR_MALFORMED entities.Task.lifecycle.transitions.finish.guard"],
  ["transition guard closure", (c) => { c.entities.Task.lifecycle.transitions.finish.guard = (r: any) => r.hours > 0; }, "EXPR_MALFORMED entities.Task.lifecycle.transitions.finish.guard"],
  ["guard raw operand e.gt(field,0)", (c) => { c.entities.Task.lifecycle.transitions.finish.guard = e.gt(e.field("hours"), 0); }, "EXPR_MALFORMED entities.Task.lifecycle.transitions.finish.guard.right"],
  ["guard string operand e.eq('prio','low')", (c) => { c.entities.Task.lifecycle.transitions.finish.guard = e.eq("prio", "low"); }, "EXPR_MALFORMED entities.Task.lifecycle.transitions.finish.guard.left"],
  ["e.field dotted", (c) => { c.entities.Task.lifecycle.transitions.finish.guard = e.eq(e.field("project.name"), e.lit("a")); }, "EXPR_UNKNOWN_REFERENCE entities.Task.lifecycle.transitions.finish.guard"],
  ["e.and with array", (c) => { c.entities.Task.lifecycle.transitions.finish.guard = e.and([e.isNotNull(e.field("hours"))]); }, "EXPR_MALFORMED entities.Task.lifecycle.transitions.finish.guard.operands[0]"],
  ["e.and() empty", (c) => { c.entities.Task.lifecycle.transitions.finish.guard = e.and(); }, "EXPR_MALFORMED entities.Task.lifecycle.transitions.finish.guard.operands"],
  ["e.ctx.userId undefined", (c) => { c.entities.Task.rules = [{ on: ["read"], rule: e.eq(e.field("ownerId"), e.ctx.userId) }]; }, "EXPR_MALFORMED entities.Task.rules[0].rule.right"],
  ["rules undefined rule", (c) => { c.entities.Task.rules = [{ on: ["read"] }]; }, "MISSING_PROPERTY entities.Task.rules[0].rule"],
  ["rules on typo", (c) => { c.entities.Task.rules = [{ on: ["view"], rule: e.eq(e.field("ownerId"), e.ctx.actorId) }]; }, "INVALID_VALUE entities.Task.rules[0].on[0]"],
  ["rules on string", (c) => { c.entities.Task.rules = [{ on: "read", rule: e.eq(e.field("ownerId"), e.ctx.actorId) }]; }, "WRONG_TYPE entities.Task.rules[0].on"],
  ["rules no on", (c) => { c.entities.Task.rules = [{ rule: e.eq(e.field("ownerId"), e.ctx.actorId) }]; }, "MISSING_PROPERTY entities.Task.rules[0].on"],
  ["effects object", (c) => { c.entities.Task.lifecycle.transitions.finish.effects = [{ type: "setField", field: "hours", value: 1 }]; }, "MISSING_PROPERTY entities.Task.lifecycle.transitions.finish.effects[0].kind"],
  ["effects unknown kind", (c) => { c.entities.Task.lifecycle.transitions.finish.effects = [{ kind: "sendEmail", to: "x" }]; }, "INVALID_VALUE entities.Task.lifecycle.transitions.finish.effects[0].kind"],
  ["access array ['read']", (c) => { c.entities.Task.access = ["read", "write"]; }, "WRONG_TYPE entities.Task.access"],
  ["access scope typo", (c) => { c.entities.Task.access = { read: ["own", "everyone"], write: ["own", "all"] }; }, "INVALID_VALUE entities.Task.access.read[1]"],
  ["access read:'own'", (c) => { c.entities.Task.access = { read: "own", write: "own" }; }, "INVALID_VALUE entities.Task.access.read"],
  ["access read:false", (c) => { c.entities.Task.access = { read: false, write: false }; }, "INVALID_VALUE entities.Task.access.read"],
  ["access true", (c) => { c.entities.Task.access = true; }, "WRONG_TYPE entities.Task.access"],
  ["access {member:[read]}", (c) => { c.entities.Task.access = { member: ["read"] }; }, "INVALID_VALUE entities.Task.access.member[0]"],
  ["role can array", (c) => { c.roles.member.can = ["Task.read"]; }, "WRONG_TYPE roles.member.can"],
  ["role can.Task array", (c) => { c.roles.member.can = { Task: ["read", "write"] }; }, "WRONG_TYPE roles.member.can.Task"],
  ["role can verb false", (c) => { c.roles.member.can = { Task: { read: "own", write: false } }; }, "INVALID_VALUE roles.member.can.Task.write"],
  ["role can scope typo", (c) => { c.roles.member.can = { Task: { read: "mine" } }; }, "INVALID_VALUE roles.member.can.Task.read"],
  ["role can null", (c) => { c.roles.member.can = { Task: null }; }, "WRONG_TYPE roles.member.can.Task"],
  ["role unknown entity", (c) => { c.roles.member.can = { Tasks: { read: "own" } }; }, "COMPACT_UNKNOWN_ENTITY roles.member.can.Tasks"],
  ["role string", (c) => { c.roles = { admin: "Admin" }; }, "WRONG_TYPE roles.admin"],
  ["roles array", (c) => { c.roles = ["admin", "member"]; }, "WRONG_TYPE roles"],
  ["enum plain array", (c) => { c.enums.Prio = ["low", "high"]; }, "WRONG_TYPE enums.Prio"],
  ["defineEnum(['low','high'])", (c) => { c.enums.Prio = (defineEnum as any)(["low", "high"]); }, "WRONG_TYPE enums.Prio.values[0]"],
  ["defineEnum varargs", (c) => { c.enums.Prio = (defineEnum as any)("low", "high"); }, "WRONG_TYPE enums.Prio.values"],
  ["relations array", (c) => { c.entities.Project.relations = [{ kind: "hasMany", target: "Task", foreignKey: "projectId" }]; }, "WRONG_TYPE entities.Project.relations"],
  ["relation kind typo", (c) => { c.entities.Project.relations.tasks.kind = "oneToMany"; }, "INVALID_VALUE entities.Project.relations.tasks.kind"],
  ["relation no fk", (c) => { delete c.entities.Project.relations.tasks.foreignKey; }, "MISSING_PROPERTY entities.Project.relations.tasks.foreignKey"],
  ["sort string", (c) => { c.entities.Task.sort = "title"; }, "WRONG_TYPE entities.Task.sort"],
  ["sort direction bad", (c) => { c.entities.Task.sort = { field: "title", direction: "descending" }; }, "INVALID_VALUE entities.Task.sort.direction"],
  ["menu object", (c) => { c.menu = { items: ["Task"] }; }, "WRONG_TYPE menu"],
  ["home unknown", (c) => { c.home = "Dashboard"; }, "COMPACT_UNKNOWN_HOME home"],
  ["i18n missing default", (c) => { c.i18n = { locales: ["en"] }; }, "MISSING_PROPERTY i18n.defaultLocale"],
  ["label number", (c) => { c.entities.Task.label = 42; }, "WRONG_TYPE entities.Task.label"],
  ["label {}", (c) => { c.entities.Task.label = {}; }, "INVALID_VALUE entities.Task.label"],
  ["indexes strings", (c) => { c.entities.Task.indexes = ["title"]; }, "WRONG_TYPE entities.Task.indexes[0]"],
  ["extend operations garbage", (c) => { c.extend = { operations: { foo: {} } }; }, "MISSING_PROPERTY extend.operations.foo.kind"],
  ["extend views garbage", (c) => { c.extend = { views: { v: { kind: "chartView", title: "x" } } }; }, "INVALID_VALUE extend.views.v.kind"],
  ["extend unknown key", (c) => { c.extend = { view: {}, jobs: {} }; }, "UNKNOWN_PROPERTY extend.view"],
  ["entity named lower/space", (c) => { c.entities["my entity"] = c.entities.Task; delete c.entities.Task; c.entities.Project.relations = {}; delete c.entities.Project.related; c.roles.member.can = {}; }, "INVALID_NAME entities.my entity"],
  ["field name with space/SQL", (c) => { c.entities.Task.fields['bad name"; DROP'] = f.int({ label: "Z" }); }, "INVALID_NAME entities.Task.fields.bad name\"; DROP"],
  ["ref to 'toString' entity", (c) => { c.entities.Task.fields.projectId = f.ref("toString", { label: "P" }); }, "UNKNOWN_ENTITY entities.Task.fields.projectId.type"],
  ["enum default not in", (c) => { c.entities.Task.fields.prio = f.enum("Prio", { label: "P", default: "medium" }); }, "INVALID_DEFAULT entities.Task.fields.prio.default"],
  ["circular object", (c) => { c.entities.Task.self = c; c.entities.Task.fields.hours.meta = c; }, "UNKNOWN_PROPERTY entities.Task.fields.hours.meta"],
  ["app.version missing", (c) => { delete c.app.version; }, "MISSING_PROPERTY app.version"],
  ["app name missing", (c) => { delete c.app.name; }, "MISSING_PROPERTY app.name"],
  ["app is string", (c) => { c.app = "shop"; }, "WRONG_TYPE app"],
  ["rule EXPR kind typo (LLM AST) not", (c) => { c.entities.Task.rules = [{ on: ["read"], rule: { kind: "compare", op: "eq", left: e.field("ownerId"), right: e.ctx.actorId } }]; }, "EXPR_MALFORMED entities.Task.rules[0].rule.kind"],
  ["rule bad binary op", (c) => { c.entities.Task.rules = [{ on: ["read"], rule: { kind: "binary", op: "equals", left: e.field("ownerId"), right: e.ctx.actorId } }]; }, "EXPR_MALFORMED entities.Task.rules[0].rule.op"],
  ["rule binary missing right", (c) => { c.entities.Task.rules = [{ on: ["read"], rule: e.eq(e.field("ownerId")) }]; }, "EXPR_MALFORMED entities.Task.rules[0].rule.right"],
  ["context bad key", (c) => { c.entities.Task.rules = [{ on: ["read"], rule: { kind: "binary", op: "eq", left: e.field("ownerId"), right: { kind: "context", key: "actor.userId" } } }]; }, "EXPR_MALFORMED entities.Task.rules[0].rule.right.key"],
  ["logical no operands", (c) => { c.entities.Task.rules = [{ on: ["read"], rule: { kind: "logical", op: "and" } }]; }, "EXPR_MALFORMED entities.Task.rules[0].rule.operands"],
  ["e.field() no path", (c) => { c.entities.Task.rules = [{ on: ["read"], rule: e.isNull(e.field()) }]; }, "EXPR_MALFORMED entities.Task.rules[0].rule.operand.path"],
  ["e.field(['a'])", (c) => { c.entities.Task.rules = [{ on: ["read"], rule: e.isNull(e.field(["ownerId"])) }]; }, "EXPR_MALFORMED entities.Task.rules[0].rule.operand.path[0]"],
  ["invariants string", (c) => { c.entities.Task.invariants = ["hours > 0"]; }, "WRONG_TYPE entities.Task.invariants[0]"],
  ["invariant no rule", (c) => { c.entities.Task.invariants = [{ code: "X", message: "m" }]; }, "MISSING_PROPERTY entities.Task.invariants[0].rule"],
  ["invariant no code/message", (c) => { c.entities.Task.invariants = [{ rule: e.gt(e.field("hours"), e.lit(0)) }]; }, "MISSING_PROPERTY entities.Task.invariants[0].code"],
  ["sequences string", (c) => { c.entities.Task.sequences = ["title"]; }, "WRONG_TYPE entities.Task.sequences[0]"],
  ["sequence no padding", (c) => { c.entities.Task.sequences = [{ field: "title", prefix: "T" }]; }, "MISSING_PROPERTY entities.Task.sequences[0].padding"],
  ["fieldAccess string", (c) => { c.entities.Task.fieldAccess = { hours: "write" }; }, "WRONG_TYPE entities.Task.fieldAccess.hours"],
  ["fieldAccess unknown verb", (c) => { c.entities.Task.fieldAccess = { hours: { write: "boss" } }; }, "COMPACT_UNKNOWN_VERB entities.Task.fieldAccess.hours.write"],
  ["scope string", (c) => { c.entities.Task.scope = "ownerId"; }, "WRONG_TYPE entities.Task.scope"],
  ["filters objects bad", (c) => { c.entities.Task.filters = [{ field: "prio" }]; }, "WRONG_TYPE entities.Task.filters[0]"],
  ["form section typo", (c) => { c.entities.Task.form = [{ title: "Main", fields: ["title"] }]; }, "MISSING_PROPERTY entities.Task.form[0].field"],
  ["detail true", (c) => { c.entities.Task.detail = true; }, "WRONG_TYPE entities.Task.detail"],
  ["transition from missing", (c) => { delete c.entities.Task.lifecycle.transitions.finish.from; }, "MISSING_PROPERTY entities.Task.lifecycle.transitions.finish.from"],
  ["transition from '*'", (c) => { c.entities.Task.lifecycle.transitions.finish.from = "*"; }, "UNKNOWN_STATE entities.Task.lifecycle.transitions.finish"],
  ["transition string", (c) => { c.entities.Task.lifecycle.transitions.finish = "done"; }, "WRONG_TYPE entities.Task.lifecycle.transitions.finish"],
  ["state string label", (c) => { c.entities.Task.lifecycle.states.open = "Open"; }, "WRONG_TYPE entities.Task.lifecycle.states.open"],
  ["transition no label", (c) => { delete c.entities.Task.lifecycle.transitions.finish.label; }, "MISSING_PROPERTY entities.Task.lifecycle.transitions.finish.label"],
  ["int default string", (c) => { c.entities.Task.fields.hours = f.int({ label: "H", default: "3" }); }, "INVALID_DEFAULT entities.Task.fields.hours.default"],
  ["primaryKey string", (c) => { c.entities.Task.primaryKey = "uuid"; }, "WRONG_TYPE entities.Task.primaryKey"],
  ["tone typo", (c) => { c.entities.Task.lifecycle.states.open.tone = "green"; }, "INVALID_VALUE entities.Task.lifecycle.states.open.tone"],
  ["auth string", (c) => { c.auth = ["password"]; }, "WRONG_TYPE auth[0]"],
  ["auth object", (c) => { c.auth = { kind: "sessionCookie", ttlMinutes: 60 }; }, "WRONG_TYPE auth"],
  ["money currency bad", (c) => { c.entities.Project.fields.budget = f.money({ label: "B", currency: "USD" }); }, "UNKNOWN_PROPERTY entities.Project.fields.budget.currency"],
  ["pattern unanchored/bad", (c) => { c.entities.Task.fields.title = f.string({ label: "T", pattern: "([" }); }, "INVALID_PATTERN entities.Task.fields.title.type.pattern"],
  ["pattern RegExp", (c) => { c.entities.Task.fields.title = f.string({ label: "T", pattern: /^a$/ }); }, "WRONG_TYPE entities.Task.fields.title.type.pattern"],
  ["hours min>max strings", (c) => { c.entities.Task.fields.hours = f.int({ label: "H", min: "5", max: "1x" }); }, "WRONG_TYPE entities.Task.fields.hours.type.min"],
  ["extend.dtos plain", (c) => { c.extend = { dtos: { A: { title: "string" } } }; }, "MISSING_PROPERTY extend.dtos.A.kind"],
  ["extend.routes no view", (c) => { c.extend = { routes: { r: { path: "/x" } } }; }, "MISSING_PROPERTY extend.routes.r.view"],
  ["extend.permissions string", (c) => { c.extend = { permissions: ["a.b"] }; }, "WRONG_TYPE extend.permissions"],
  ["empty tenancy object", (c) => { c.tenancy = {}; }, "MISSING_PROPERTY tenancy.mode"],
  ["privacy misspelt", (c) => { c.entities.Task.fields.hours = f.int({ label: "H", privacy: "Secret" }); }, "INVALID_VALUE entities.Task.fields.hours.privacy"],
  ["fieldAccess misspelt", (c) => { c.entities.Task.fieldAcess = { hours: { read: "write" } }; }, "UNKNOWN_PROPERTY entities.Task.fieldAcess"],
  ["fieldAccess says nothing", (c) => { c.entities.Task.fieldAccess = { hours: {} }; }, "MISSING_PROPERTY entities.Task.fieldAccess.hours"],
  ["rule for rules", (c) => { c.entities.Task.rule = []; }, "UNKNOWN_PROPERTY entities.Task.rule"],
  ["roles in the wrong case", (c) => { c.Roles = c.roles; delete c.roles; }, "MISSING_PROPERTY roles"],
  ["a list that is a circle", (c) => { const ring: any = {}; ring.and = [ring]; c.entities.Task.fields.hours = f.int({ label: "H", default: ring }); }, "INVALID_VALUE entities.Task.fields.hours.default.and[0]"],
  ["an expression that is a circle", (c) => { const ring: any = { kind: "unary", op: "not" }; ring.operand = ring; c.entities.Task.rules = [{ on: ["read"], rule: ring }]; }, "EXPR_MALFORMED entities.Task.rules[0].rule.operand"],
];

const featuresCases: readonly Case[] = [
  ["undefined", () => null, "WRONG_TYPE specification"],
  ["missing features", (c) => { delete c.features; }, "MISSING_PROPERTY features"],
  ["features strings", (c) => { c.features = ["contacts", "tasks"]; }, "WRONG_TYPE features[0]"],
  ["features uncalled", (c) => { c.features = [features.contacts]; }, "WRONG_TYPE features[0]"],
  ["features.tasks about unknown", (c) => { c.features = [features.contacts(), features.tasks({ about: "Customer" })]; }, "UNKNOWN_ENTITY features.tasks.entities.Task.fields.aboutId.type"],
  ["tasks opts typo", (c) => { c.features = [features.contacts(), features.tasks({ abuot: "Contact", priorities: true })]; }, "UNKNOWN_PROPERTY features.tasks.options.abuot"],
  ["tasks without contacts", (c) => { c.features = [features.tasks({ about: "Contact" })]; }, "UNKNOWN_ENTITY features.tasks.entities.Task.fields.aboutId.type"],
  ["tenants 'multi'", (c) => { c.tenants = "multi"; }, "INVALID_VALUE tenants"],
  ["tenants missing", (c) => { delete c.tenants; }, "MISSING_PROPERTY tenants"],
  ["tenants true", (c) => { c.tenants = true; }, "WRONG_TYPE tenants"],
  ["locales string", (c) => { c.locales = "nb"; }, "WRONG_TYPE locales"],
  ["locales []", (c) => { c.locales = []; }, "INVALID_VALUE locales"],
  ["id missing", (c) => { delete c.id; }, "MISSING_PROPERTY id"],
  ["name missing", (c) => { delete c.name; }, "MISSING_PROPERTY name"],
  ["empty features", (c) => { c.features = []; }, "INVALID_VALUE features"],
  ["unknown keys roles/theme", (c) => { c.roles = { x: {} }; c.entities = {}; }, "MISSING_PROPERTY roles.x.label"],
  ["own feature no name", (c) => { c.features = [...c.features, { entities: { Deal: { label: "Deal", fields: { name: f.string({ label: "N" }) }, access: { read: true }, list: ["name"] } } }]; }, "MISSING_PROPERTY features[2].name"],
  ["own feature can admin/typo role", (c) => { c.features = [...c.features, { name: "deals", can: { members: { Deal: { read: true } } }, entities: { Deal: { label: "Deal", fields: { name: f.string({ label: "N" }) }, access: { read: true, write: true }, list: ["name"] } } }]; }, "UNKNOWN_PROPERTY features.deals.can.members"],
  ["own feature entities missing", (c) => { c.features = [...c.features, { name: "deals" }]; }, "MISSING_PROPERTY features.deals.entities"],
  ["own feature needs string", (c) => { c.features = [...c.features, { name: "deals", needs: "Contact", entities: { Deal: { label: "Deal", fields: { name: f.string({ label: "N" }) }, access: { read: true }, list: ["name"] } } }]; }, "WRONG_TYPE features.deals.needs"],
  ["duplicate", (c) => { c.features = [features.contacts(), features.contacts()]; }, "FEATURE_LISTED_TWICE features.contacts"],
];

const specCases: readonly Case[] = [
  ["missing dslVersion/wrong", (c) => { c.dslVersion = "9"; }, "INVALID_VALUE dslVersion"],
  ["operation kind typo", (c) => { c.operations.notes.kind = "crud"; }, "INVALID_VALUE operations.notes.kind"],
  ["operation unknown kind extra", (c) => { c.operations.foo = { kind: "mutation", entity: "Note" }; }, "INVALID_VALUE operations.foo.kind"],
  ["view kind unknown", (c) => { c.ui.views.x = { kind: "kanban", title: "x" }; c.ui.routes.x = { path: "/x", view: "x" }; }, "INVALID_VALUE ui.views.x.kind"],
  ["view.list no columns", (c) => { delete c.ui.views.list.columns; }, "MISSING_PROPERTY ui.views.list.columns"],
  ["view.detail no sections", (c) => { c.ui.views.d = view.detail({ title: "D", source: "notes", titleField: "title" }); c.ui.routes.d = { path: "/d/:id", view: "d", params: { id: f.string({ required: true }) } }; }, "MISSING_PROPERTY ui.views.d.sections"],
  ["view presentation typo", (c) => { c.ui.views.list.columns[0].presentation = "bold"; }, "INVALID_VALUE ui.views.list.columns[0].presentation"],
  ["op query without auth", (c) => { c.operations.q = op.query({ entity: "Note", outputDto: "NoteR", cardinality: "list" }); }, "MISSING_PROPERTY operations.q.auth"],
  ["op query cardinality 'many'", (c) => { c.operations.q = op.query({ entity: "Note", outputDto: "NoteR", cardinality: "many", auth: { kind: "authenticated" } }); }, "INVALID_VALUE operations.q.cardinality"],
  ["op query auth 'public' string", (c) => { c.operations.q = op.query({ entity: "Note", outputDto: "NoteR", cardinality: "list", auth: "public" }); }, "WRONG_TYPE operations.q.auth"],
  ["op command no steps", (c) => { c.operations.q = op.command({ entity: "Note", auth: { kind: "authenticated" } }); }, "MISSING_PROPERTY operations.q.steps"],
  ["permissions array", (c) => { c.security.permissions = ["note.read", "note.write"]; }, "WRONG_TYPE security.permissions"],
  ["grants array", (c) => { c.security.roles.admin.grants = ["*"]; }, "WRONG_TYPE security.roles.admin.grants"],
  ["no permissions", (c) => { delete c.security.permissions; }, "MISSING_PROPERTY security.permissions"],
  ["no roles", (c) => { delete c.security.roles; }, "MISSING_PROPERTY security.roles"],
  ["no tenancy", (c) => { delete c.security.tenancy; }, "MISSING_PROPERTY security.tenancy"],
  ["tenancy mode typo", (c) => { c.security.tenancy.mode = "shared"; }, "INVALID_VALUE security.tenancy.mode"],
  ["no auth", (c) => { delete c.security.authSchemes; }, "MISSING_PROPERTY security.authSchemes"],
  ["auth kind typo", (c) => { c.security.authSchemes = [{ kind: "jwt" }]; }, "INVALID_VALUE security.authSchemes[0].kind"],
  ["dto pick unknown", (c) => { c.dtos.NoteR.pick = ["titl"]; }, "UNKNOWN_FIELD dtos.NoteR.pick"],
  ["dto kind plain", (c) => { c.dtos.NoteR = { fields: { title: f.string() } }; }, "MISSING_PROPERTY dtos.NoteR.kind"],
  ["navigation missing", (c) => { delete c.ui.navigation; }, "MISSING_PROPERTY ui.navigation"],
  ["transport method lowercase FETCH", (c) => { c.operations.q = op.query({ entity: "Note", outputDto: "NoteR", cardinality: "list", auth: { kind: "authenticated" }, transport: { http: { method: "FETCH", path: "q q" } } }); }, "INVALID_VALUE operations.q.transport.http.method"],
  ["primaryKey string", (c) => { c.entities.Note.primaryKey = "uuid"; }, "WRONG_TYPE entities.Note.primaryKey"],
  ["relation onDelete typo", (c) => { c.entities.Note.fields.p = f.ref("Note", { onDelete: "delete" }); }, "INVALID_VALUE entities.Note.fields.p.type.onDelete"],
  ["security.auth instead of authSchemes", (c) => { c.security.auth = c.security.authSchemes; delete c.security.authSchemes; }, "MISSING_PROPERTY security.authSchemes"],
  ["unknown top key", (c) => { c.workflows = {}; }, "UNKNOWN_PROPERTY workflows"],
  ["defineEntity null field", (c) => { c.entities.Note.fields.x = null; }, "WRONG_TYPE entities.Note.fields.x"],
  ["dto undefined", (c) => { c.dtos.NoteR = undefined; }, "WRONG_TYPE dtos.NoteR"],
  ["rowPolicies op typo", (c) => { c.security.rowPolicies = [{ entity: "Note", operations: ["list"], rule: e.eq(e.field("createdBy"), e.ctx.actorId) }]; }, "INVALID_VALUE security.rowPolicies[0].operations[0]"],
  ["empty invariants msg", (c) => { c.entities.Note.invariants = [{ code: "X", rule: e.lit(true) }]; }, "MISSING_PROPERTY entities.Note.invariants[0].message"],
  ["invariant bad op", (c) => { c.entities.Note.invariants = [{ code: "X", message: "m", rule: { kind: "binary", op: "greaterThan", left: e.field("title"), right: e.lit("a") } }]; }, "EXPR_MALFORMED entities.Note.invariants[0].rule.op"],
  ["transition stateMachine w/o states", (c) => { c.stateMachines = { S: { kind: "stateMachine", entity: "Note", initial: "a" } }; }, "MISSING_PROPERTY stateMachines.S.states"],
  ["dto direction typo", (c) => { c.dtos.NoteR.direction = "output"; }, "INVALID_VALUE dtos.NoteR.direction"],
  ["async garbage", (c) => { c.async = { jobs: { j: {} }, schedules: { s: {} }, events: { e: {} } }; }, "WRONG_TYPE async.jobs.j"],
];

for (const section of ["app", "i18n", "entities", "dtos", "operations", "security", "ui"]) {
  (specCases as Case[]).push([`missing ${section}`, (c) => { delete c[section]; }, `MISSING_PROPERTY ${section}`]);
}

const levels = [
  { title: "level 1", base: specBase, define: defineApp as (spec: any) => any, cases: specCases },
  { title: "level 2", base: compactBase, define: defineCompactApp as (spec: any) => any, cases: compactCases },
  { title: "level 3", base: featuresBase, define: defineFeatureApp as (spec: any) => any, cases: featuresCases },
];
const said = (d: Diagnostic): string => `${d.code} ${d.path}`;

for (const { title, base, define, cases } of levels) {
  describe(`a broken specification at ${title}`, () => {
    it("starts from one with nothing wrong in it", () => {
      const compiled = compileToIR(define(base()));
      assert.deepEqual(compiled.ok ? compiled.warnings : compiled.diagnostics, []);
    });
    for (const [name, breaks, first] of cases) {
      it(name, () => {
        const spec = base();
        const replaced = breaks(spec);
        const compiled = compileToIR(define(replaced === undefined ? spec : replaced));
        assert.ok(!compiled.ok, "it is refused");
        const errors = compiled.diagnostics.filter((d) => d.severity === "error");
        assert.equal(said(errors[0] as Diagnostic), first);
        for (const d of compiled.diagnostics) assert.doesNotMatch(`${d.message} ${d.hint ?? ""}`, /undefined|native code|\[object/, "nothing internal shows through");
      });
    }
  });
}
