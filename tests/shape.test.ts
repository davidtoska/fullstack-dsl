import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  compileSystem,
  compileToIR,
  defineApp,
  defineCompactApp,
  defineCompactSystem,
  defineEnum,
  defineFeature,
  defineFeatureApp,
  defineFeatureSystem,
  defineStruct,
  defineSystem,
  e,
  f,
  features,
  runGenerators,
  t,
  validateApp,
  type AppSpec,
  type CompactApp,
  type CompactEntity,
  type CompactSystem,
  type Diagnostic,
  type SystemSpec,
} from "../examples/toolkit/index.ts";
import { exampleGenerators } from "../examples/generators/index.ts";

/**
 * What the compiler says about names, closed sets, texts and defaults, at the
 * level they were written. That broken specifications never throw is the
 * business of `malformed.test.ts`; this is about what is said, and about what
 * is not.
 */

const all = (result: ReturnType<typeof compileToIR> | ReturnType<typeof compileSystem>): readonly Diagnostic[] => (result.ok ? result.warnings : result.diagnostics);
const said = (diagnostics: readonly Diagnostic[]): string[] => diagnostics.map((d) => `${d.severity} ${d.code} ${d.path}`);
const the = (diagnostics: readonly Diagnostic[], code: string): Diagnostic => {
  const found = diagnostics.filter((d) => d.code === code);
  assert.equal(found.length, 1, `${code} once among ${said(diagnostics).join(", ")}`);
  return found[0] as Diagnostic;
};

const note: CompactEntity = {
  label: "Note",
  pluralLabel: "Notes",
  fields: { title: f.string({ label: "Title", required: true, maxLength: 80 }) },
  displayField: "title",
  access: { read: true, write: true },
  list: ["title"],
  form: ["title"],
};
const app = (entity: object = {}, more: object = {}): CompactApp =>
  ({
    app: { id: "notes", name: "Notes", version: "0.1.0" },
    tenancy: "single",
    entities: { Note: { ...note, ...entity } },
    roles: { admin: { label: "Admin", admin: true }, member: { label: "Member", can: { Note: { read: true, write: true } } } },
    ...more,
  }) as CompactApp;
const compact = (entity: object = {}, more: object = {}): readonly Diagnostic[] => all(compileToIR(defineCompactApp(app(entity, more))));
const field = (def: object): object => ({ fields: { ...note.fields, extra: def } });

describe("what somebody probably meant", () => {
  const hints: readonly (readonly [wrong: string, entity: object, path: string, hint: RegExp])[] = [
    ["max", field((f.string as (o: object) => object)({ max: 10 })), "entities.Note.fields.extra.max", /"maxLength"/],
    ["optional", field((f.string as (o: object) => object)({ optional: true })), "entities.Note.fields.extra.optional", /optional unless it says required: true/],
    ["columns", { columns: ["title"] }, "entities.Note.columns", /"list"/],
    ["rule", { rule: [] }, "entities.Note.rule", /"rules"/],
    ["fieldAcess", { fieldAcess: {} }, "entities.Note.fieldAcess", /"fieldAccess"/],
    ["states", { states: {} }, "entities.Note.states", /lifecycle\.states/],
    ["access as a list", { access: ["read"] }, "entities.Note.access", /\{ read: true, write: true \}/],
    ["a verb switched off", { access: { read: true, write: false } }, "entities.Note.access.write", /left out/],
    ["a protected field as a string", { fieldAccess: { title: "write" } }, "entities.Note.fieldAccess.title", /read: "triage"/],
    ["a rule on what is viewed", { rules: [{ on: ["view"], rule: e.lit(true) }] }, "entities.Note.rules[0].on[0]", /"read"/],
    ["a condition as text", { rules: [{ on: ["read"], rule: "a > 0" }] }, "entities.Note.rules[0].rule", /e\.gt\(/],
    ["a bare value in a condition", { rules: [{ on: ["read"], rule: (e.eq as (a: unknown, b: unknown) => object)(e.field("title"), "x") }] }, "entities.Note.rules[0].rule.right", /e\.lit\(/],
  ];
  for (const [wrong, entity, path, hint] of hints) {
    it(wrong, () => {
      const [first, ...others] = compact(entity);
      assert.deepEqual([first?.severity, first?.path, others.length], ["error", path, 0]);
      assert.match(first?.hint ?? "", hint);
    });
  }

  it("level 3 says one or many, and calls its features", () => {
    const broken = (more: object): readonly Diagnostic[] => all(compileToIR(defineFeatureApp({ id: "crm", name: "CRM", tenants: "one", features: [features.contacts()], ...more } as never)));
    assert.match(broken({ tenants: "multi" })[0]?.hint ?? "", /"many"/);
    assert.match(broken({ tenants: true })[0]?.hint ?? "", /"many"/);
    assert.match(broken({ features: [features.contacts] })[0]?.hint ?? "", /features\.contacts\(\)/);
    assert.match(broken({ features: [features.contacts(), (features.tasks as (o: object) => object)({ abuot: "Contact" })] })[0]?.hint ?? "", /"about"/);
    const feature = defineFeature({ name: "deals", entities: { Deal: note } });
    assert.match(broken({ features: [{ ...feature, can: { admin: { Deal: { read: true } } } }] })[0]?.hint ?? "", /may do everything already/);
  });

  it("everything wrong is said at once", () => {
    assert.deepEqual(said(compact({ lst: [], access: ["read"] }, { tenancy: "multi", menue: [] })), [
      "error INVALID_VALUE tenancy",
      "error WRONG_TYPE entities.Note.access",
      "error UNKNOWN_PROPERTY entities.Note.lst",
      "error UNKNOWN_PROPERTY menue",
    ]);
  });
});

describe("a specification that could not be expanded", () => {
  it("is still recognised as an application, or as a system", () => {
    for (const spec of [defineCompactApp({} as never), defineFeatureApp(null as never), defineApp({} as never), defineApp(null as never)]) {
      for (const key of ["dslVersion", "entities", "operations", "ui"]) assert.ok(key in spec, key);
      assert.equal(validateApp(spec).valid, false);
    }
    for (const system of [defineCompactSystem({} as never), defineFeatureSystem(null as never), defineSystem({} as never), defineSystem(null as never)]) {
      assert.ok("clients" in system && "dslVersion" in system.server);
      assert.equal(compileSystem(system).ok, false);
    }
  });

  it("does not throw when what is given is nothing at all", () => {
    for (const nothing of [undefined, null, 1, "app", [], () => 1]) {
      assert.equal(compileToIR(nothing as never).ok, false);
      assert.equal(compileSystem(nothing as never).ok, false);
    }
  });

  const system = (server: object, client: object): CompactSystem => {
    const { list: _list, form: _form, ...entity } = note;
    return {
      server: { ...app(), entities: { Note: entity }, ...server },
      clients: { desk: { label: "Desk", platform: "web", roles: ["member"], screens: { Note: { list: ["title"], form: ["title"] } }, ...client } },
    } as CompactSystem;
  };

  it("a system says where in the server or the client it is, and nothing about its own stand-in", () => {
    assert.deepEqual(said(all(compileSystem(defineCompactSystem(system({}, {}))))), []);
    assert.deepEqual(said(all(compileSystem(defineCompactSystem(system({ tenancy: "multi" }, { platform: "ios", screens: { Note: { lst: [] } } }))))), [
      "error INVALID_VALUE server.tenancy",
      "error INVALID_VALUE clients.desk.platform",
      "error UNKNOWN_PROPERTY clients.desk.screens.Note.lst",
    ]);
    const listed = all(compileSystem(defineCompactSystem(system({ entities: { Note: note } }, {}))));
    assert.match(listed[0]?.hint ?? "", /belongs to a client/);
    const featured = defineFeatureSystem({ server: { id: "crm", name: "CRM", tenants: "one", features: [features.contacts()] }, clients: { desk: { label: "Desk", platform: "web", roles: ["membr"], features: ["contacts"] } } } as never);
    assert.deepEqual(said(all(compileSystem(featured))), ["error INVALID_VALUE clients.desk.roles[0]"]);
  });

  it("client names are names, and stay apart as addresses", () => {
    const good = system({}, {});
    const desk = good.clients["desk"] as CompactSystem["clients"][string];
    const named = (...names: string[]): string[] => said(all(compileSystem(defineCompactSystem({ ...good, clients: Object.fromEntries(names.map((name) => [name, desk])) }))));
    assert.deepEqual(named("../../note", "a.b"), ["error INVALID_NAME clients.../../note", "error INVALID_NAME clients.a.b"]);
    assert.deepEqual(named("fieldApp", "FieldApp"), ["error CLIENT_NAME_COLLISION clients.FieldApp"]);
  });
});

describe("names", () => {
  it("letters, digits and _ are names; the rest belongs in a label", () => {
    for (const wrong of ["my field", "blå", "a.b", "1st", ""]) {
      const found = the(compact({ fields: { ...note.fields, [wrong]: f.int() } }), "INVALID_NAME");
      assert.equal(found.severity, "error");
    }
    assert.match(the(compact({ fields: { ...note.fields, blåbær: f.int() } }), "INVALID_NAME").hint ?? "", /"blabaer"/);
  });

  it("the way a name is written is only a warning, with a better one", () => {
    const style = compact({ fields: { ...note.fields, Due_date: f.int() } }, { app: { id: "My App!", name: "Notes", version: "banana" } });
    assert.deepEqual(said(style), ["warning NAME_STYLE app.id", "warning VERSION_FORMAT app.version", "warning NAME_STYLE entities.Note.fields.Due_date"]);
    assert.deepEqual(style.map((d) => /"[^"]+"/.exec(d.hint ?? "")?.[0]), ['"my-app"', '"0.1.0"', '"dueDate"']);
  });

  it("names every object has are ordinary names", () => {
    const compiled = compileToIR(defineCompactApp(app({ fields: { ...note.fields, constructor: f.int({ label: "Builder" }), toString: f.string() }, list: ["title", "constructor"], form: ["title", "constructor"] })));
    assert.ok(compiled.ok);
    assert.deepEqual(compiled.warnings, []);
    const bundle = runGenerators(compiled.ir, ["sqlite", "openapi", "go"].map((name) => ({ generator: exampleGenerators[name] as NonNullable<(typeof exampleGenerators)[string]> })));
    assert.deepEqual(bundle.diagnostics.filter((d) => d.severity === "error"), []);
    assert.deepEqual(said(compact({ list: ["toString"] })), ["error UNKNOWN_VIEW_FIELD entities.Note.list[0]"]);
    assert.deepEqual(said(compact(field(f.enum("constructor")))), ["error UNKNOWN_ENUM entities.Note.fields.extra.type"]);
    assert.deepEqual(said(compact({}, { roles: { admin: { label: "A", admin: true }, member: { label: "M", can: { Note: { toString: true } } } } })), ["error COMPACT_UNKNOWN_VERB roles.member.can.Note.toString"]);
  });

  it("names every object has are not found where nobody wrote them", () => {
    for (const name of ["constructor", "toString", "__proto__"]) {
      // A language without words of its own, not one whose words are functions.
      const foreign = compact({}, { i18n: { defaultLocale: "en", supportedLocales: ["en", name] } });
      assert.ok(said(foreign).includes("warning BUILTIN_TEXT_NOT_TRANSLATED i18n.supportedLocales"), name);
      const { app: about, tenancy, entities, roles } = app();
      const client = { label: "Desk", platform: "web", roles: [name], screens: { Note: { list: ["title"] } } };
      const system = defineCompactSystem({ server: { app: about, tenancy, entities: { Note: { label: "Note", pluralLabel: "Notes", fields: note.fields, access: { read: true } } }, roles }, clients: { desk: client } } as never);
      assert.ok(entities !== undefined);
      assert.ok(said(all(compileSystem(system))).includes("error CLIENT_UNKNOWN_ROLE clients.desk.roles[0]"), name);
    }
  });

  it("an entity, a field and a state field may have such a name all the same", () => {
    const spec = defineCompactApp({
      ...app(),
      entities: {
        Note: note,
        constructor: {
          label: "Builder",
          pluralLabel: "Builders",
          fields: { title: f.string({ label: "Title", required: true }), valueOf: f.int({ label: "Value" }) },
          lifecycle: { field: "toString", initial: "a", states: { a: { label: "A" }, b: { label: "B" } }, transitions: { go: { label: "Go", from: "a", to: "b" } } },
          access: { read: true, write: true, manage: true },
          fieldAccess: { valueOf: { read: "manage" } },
          list: ["title", "toString"],
        },
      },
    } as never);
    const compiled = compileToIR(spec);
    assert.deepEqual(said(all(compiled)).filter((line) => line.startsWith("error")), []);
    assert.ok(compiled.ok);
    assert.deepEqual(Object.keys(compiled.ir.resolved.security.fieldAccess), ["constructor"]);
    assert.equal(Object.hasOwn(Object, "valueOf"), false, "and nothing is written on what every object shares");
    assert.equal(compiled.ir.resolved.entities["constructor"]?.fields.find((field) => field.name === "toString")?.def.default, "a");
  });
});

describe("texts in several languages", () => {
  const i18n = { defaultLocale: "nb", supportedLocales: ["nb", "en"] };

  it("one warning per language that lacks something, and a plain string is the same in all", () => {
    const found = compact({ label: { en: "Note" }, pluralLabel: { nb: "Notater", en: "Notes" }, fields: { title: f.string({ label: { en: "Title" }, required: true }), body: f.text({ label: "Text" }) } }, { i18n });
    const missing = the(found, "MISSING_TRANSLATION");
    assert.equal(missing.severity, "warning");
    assert.match(missing.message, /^2 texts are not given in "nb", the default language: entities\.Note\.label, entities\.Note\.fields\.title\.label\.$/);
  });

  it("nothing is missing when the fallback language has it", () => {
    assert.deepEqual(compact({ label: { en: "Note" } }, { i18n: { ...i18n, fallbackLocale: "en" } }), []);
  });

  it("the words a level writes itself are owned up to", () => {
    assert.deepEqual(said(compact({}, { i18n: { defaultLocale: "sv", supportedLocales: ["sv"] } })), ["warning BUILTIN_TEXT_NOT_TRANSLATED i18n.supportedLocales"]);
    assert.deepEqual(compact({}, { i18n: { defaultLocale: "en-GB", supportedLocales: ["en-GB"] } }), []);
    const featured = all(compileToIR(defineFeatureApp({ id: "crm", name: "CRM", tenants: "one", locales: ["sv"], features: [features.contacts()] })));
    assert.deepEqual(said(featured), ["warning BUILTIN_TEXT_NOT_TRANSLATED locales", "warning MISSING_TRANSLATION locales"]);
    assert.match(featured[1]?.hint ?? "", /"en" and "nb" only/);
  });

  it("a system reports what the server lacks once, and what a client lacks at the client", () => {
    const client = (label: object | string): object => ({ label: "Desk", platform: "web", roles: ["member"], screens: { Note: { list: [{ field: "title", label }], form: ["title"] } } });
    const { list: _list, form: _form, ...entity } = note;
    const compiled = compileSystem(defineCompactSystem({ server: { ...app({}, { i18n }), entities: { Note: { ...entity, label: { nb: "Notat" } } } }, clients: { desk: client({ nb: "Tittel" }), field: client("T") } } as never));
    assert.deepEqual(all(compiled).map((d) => `${d.code} ${d.path} ${/: (.*)\.$/.exec(d.message)?.[1]}`), [
      "MISSING_TRANSLATION server.i18n.supportedLocales server.entities.Note.label",
      "MISSING_TRANSLATION clients.desk clients.desk.screens.Note.list[0].label",
    ]);
  });
});

describe("defaults, keys and addresses", () => {
  const Place = defineStruct({ street: f.string({ required: true }), floor: f.int({ min: 0 }) });
  const defaults: readonly (readonly [good: unknown, bad: unknown, make: (value: never) => object])[] = [
    ["2026-01-31T12:00:00Z", "garbage", (value) => f.datetime({ default: value })],
    ["09:30", "25:00", (value) => f.time({ default: value })],
    ["019b0a4e-0000-7000-8000-000000000000", "nope", (value) => f.ref("Note", { default: value })],
    ["ola@example.com", "not-an-email", (value) => f.email({ default: value })],
    ["12.5", "12345.678", (value) => f.decimal({ precision: 3, scale: 1, default: value })],
    ["12.5", "1.25", (value) => f.decimal({ precision: 3, scale: 1, default: value })],
    [{ street: "Storgata 1" }, { street: "Storgata 1", floor: -1 }, (value) => f.struct("Place", { default: value })],
    [{ street: "Storgata 1" }, { floor: 1 }, (value) => f.struct("Place", { default: value })],
    [["a"], [1], (value) => f.list(t.string(), { default: value })],
  ];
  it("a default is one the field could hold", () => {
    for (const [good, bad, make] of defaults) {
      assert.deepEqual(said(compact(field(make(good as never)), { structs: { Place } })), [], JSON.stringify(good));
      assert.deepEqual(said(compact(field(make(bad as never)), { structs: { Place } })), ["error INVALID_DEFAULT entities.Note.fields.extra.default"], JSON.stringify(bad));
    }
  });

  it("an address starts with one / and is nothing but an address", () => {
    for (const [wrong, right] of [["items here?x", "/items-here"], ["//a", "/a"], ["notes", "/notes"], ["/a#b", "/a"]]) {
      const found = the(compact({ path: wrong }), "INVALID_ROUTE_PATH");
      assert.equal(found.hint, `Write "${right}".`);
    }
    assert.deepEqual(compact({ path: "/archive/notes" }), []);
  });

  it("the pages below a list whose address ends in / have one / between", () => {
    const addresses = (path: string): string[] => Object.values(defineCompactApp(app({ path, detail: ["title"] })).ui.routes).map((route) => route.path);
    assert.deepEqual(addresses("/"), ["/", "/:id", "/new", "/:id/edit"]);
    assert.deepEqual(addresses("/shop/"), ["/shop", "/shop/:id", "/shop/new", "/shop/:id/edit"]);
    for (const path of ["/", "/shop/"]) assert.deepEqual(said(compact({ path, detail: ["title"] })), [], path);
  });

  it("a key made of another record's key must end somewhere", () => {
    const keyed = (target: string): object => ({ label: "Keyed", primaryKey: { kind: "natural", field: "of" }, fields: { of: f.ref(target, { required: true }) } });
    const entities = (more: object): readonly Diagnostic[] => compact({}, { entities: { Note: note, ...more } });
    assert.deepEqual(entities({ Extra: keyed("Note") }).filter((d) => d.severity === "error"), []);
    assert.deepEqual(said(entities({ Extra: keyed("Extra") })), ["error KEY_REFERENCE_CYCLE entities.Extra.primaryKey"]);
    assert.deepEqual(said(entities({ A: keyed("B"), B: keyed("A") })), ["error KEY_REFERENCE_CYCLE entities.A.primaryKey", "error KEY_REFERENCE_CYCLE entities.B.primaryKey"]);
  });

  it("a required field nobody can fill in is pointed out", () => {
    const token = f.string({ required: true, readOnly: true });
    const found = the(compact(field(token)), "REQUIRED_FIELD_NEVER_SET");
    assert.deepEqual([found.severity, found.path], ["warning", "entities.Note.fields.extra"]);
    // Something fills it in, or nobody creates the record.
    assert.deepEqual(compact({ ...field(token), beforeSave: [{ kind: "setFields", target: "self", values: { extra: e.lit("x") } }] }), []);
    assert.deepEqual(compact({ ...field(token), sequences: [{ field: "extra", prefix: "N", padding: 4 }] }), []);
    assert.deepEqual(compact({ ...field(token), create: false }), []);
    assert.deepEqual(compact(field(f.string({ required: true, readOnly: true, default: "x" }))), []);
  });
});

describe("level 2 speaks of what was written in it", () => {
  const lifecycle = (states: object, transitions: object): object => ({ lifecycle: { initial: "open", states: { open: { label: "Open" }, done: { label: "Done" }, ...states }, transitions: { finish: { label: "Finish", from: "open", to: "done" }, ...transitions } } });

  it("a state that is reached and never left is final without saying so", () => {
    const { ok, ...compiled } = compileToIR(defineCompactApp(app(lifecycle({}, {}))));
    assert.ok(ok && "ir" in compiled);
    assert.deepEqual(compiled.warnings, []);
    assert.deepEqual(compiled.ir.spec.stateMachines?.["NoteLifecycle"]?.states.map((state) => state.terminal), [undefined, true]);
    assert.deepEqual(said(compact(lifecycle({ done: { label: "Done", terminal: false } }, {}))), ["warning DEAD_END_STATE entities.Note.lifecycle.states"]);
    // One that is never reached was forgotten rather than final.
    assert.deepEqual(said(compact(lifecycle({ lost: { label: "Lost" } }, {}))).sort(), ["warning DEAD_END_STATE entities.Note.lifecycle.states", "warning UNREACHABLE_STATE entities.Note.lifecycle"]);
  });

  it("a field that is not there is missing from the entity, not from a DTO", () => {
    const [unknown] = compact({ list: ["zzzzzzzz"] });
    assert.equal(unknown?.message, '"zzzzzzzz" is not a field of "Note".');
    assert.equal(unknown?.hint, "Add it to entities.Note.fields, or leave it out here.");
    assert.match(compact({ ...field(f.string({ privacy: "secret" })), detail: ["extra"] })[0]?.message ?? "", /cannot be shown: it is secret/);
  });

  it("a related list with something wrong in it is reported once", () => {
    const project = (relation: string, access: object | undefined): readonly Diagnostic[] =>
      compact({}, {
        entities: {
          Note: { ...note, fields: { ...note.fields, projectId: f.ref("Project") }, ...(access === undefined ? { access: undefined, list: undefined, form: undefined } : {}) },
          Project: { ...note, label: "Project", relations: { notes: { kind: "hasMany", target: "Note", foreignKey: "projectId" } }, related: [{ relation, columns: ["title"] }] },
        },
        roles: { admin: { label: "Admin", admin: true }, member: { label: "Member", can: { Project: { read: true, write: true } } } },
      }).filter((d) => d.severity === "error");
    assert.deepEqual(project("notes", {}), []);
    const [unknown, ...others] = project("note", {});
    assert.deepEqual([unknown?.code, unknown?.path, unknown?.hint, others.length], ["UNKNOWN_RELATION", "entities.Project.related[0].relation", 'Did you mean "notes"?', 0]);
    assert.deepEqual(said(project("notes", undefined)), ["error COMPACT_RELATED_WITHOUT_ACCESS entities.Project.related[0]"]);
  });

  it("a state or a dotted path that was misspelt comes with a suggestion", () => {
    assert.equal(the(compact(lifecycle({}, { again: { label: "Again", from: "done", to: "opne" } })), "UNKNOWN_STATE").hint, 'Did you mean "open"?');
    assert.match(compact({ rules: [{ on: ["read"], rule: e.isNotNull(e.field("project.name")) }] })[0]?.hint ?? "", /e\.field\("project", "name"\)/);
  });
});

describe("the builders", () => {
  it("f makes a field of every type t has", () => {
    assert.deepEqual(Object.keys(t).filter((name) => !(name in f)), []);
    const entity = { fields: { ...note.fields, a: f.float(), b: f.time(), c: f.duration({ unit: "minutes" }), d: f.phone(), e: f.uuid(), f: f.map(t.string()), g: f.bytes() } };
    assert.deepEqual(compact(entity).filter((d) => d.severity === "error"), []);
  });

  it("two fields can be compared without saying what they hold", () => {
    const invariants = [{ code: "ORDER", rule: e.gt(e.field("endsAt"), e.field("startsAt")), message: "It ends after it starts." }];
    assert.deepEqual(compact({ fields: { ...note.fields, startsAt: f.datetime(), endsAt: f.datetime() }, invariants }), []);
    assert.deepEqual(said(compact({ fields: { ...note.fields, startsAt: f.int(), endsAt: f.datetime() }, invariants })), ["error EXPR_TYPE_MISMATCH entities.Note.invariants[0].rule"]);
    assert.deepEqual(compact({}, { enums: { Tone: defineEnum([{ value: "in-progress", label: "In progress" }]) } }), []);
  });
});

describe("the bundled examples", () => {
  // A new check that finds fault with them is wrong, or has found something: either way it is to be looked at.
  const expected: Readonly<Record<string, readonly string[]>> = {
    "calcom/app": ["UNREACHABLE_STATE"],
    "calcom/compact": ["UNREACHABLE_STATE"],
    "crm/app": [],
    "crm/system": [],
    "ghost/app": ["REQUIRED_FIELD_NEVER_SET"],
    "ghost/compact": ["REQUIRED_FIELD_NEVER_SET"],
    "helpdesk/app": [],
    "helpdesk/compact": [],
    "invoicing/app": [],
    "support/system": [],
    "plane/app": ["PUBLIC_ACTION_ON_TENANT_DATA", "QUERY_PARAM_UNUSED", "REQUIRED_FIELD_NEVER_SET"],
    "plane/compact": ["PUBLIC_ACTION_ON_TENANT_DATA", "QUERY_PARAM_UNUSED", "REQUIRED_FIELD_NEVER_SET"],
  };
  for (const [name, codes] of Object.entries(expected)) {
    it(name, async () => {
      const module = (await import(`../examples/apps/${name}.ts`)) as Readonly<Record<string, object>>;
      const spec = Object.values(module).find((value) => typeof value === "object" && ("ui" in value || "clients" in value)) as AppSpec;
      const compiled = "clients" in spec ? compileSystem(spec as unknown as SystemSpec) : compileToIR(spec);
      assert.ok(compiled.ok, said(all(compiled)).join("\n"));
      assert.deepEqual([...new Set(compiled.warnings.map((d) => d.code))].sort(), codes);
    });
  }
});
