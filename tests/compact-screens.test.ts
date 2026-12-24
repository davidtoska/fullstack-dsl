import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { goGenerator } from "../examples/generators/go/index.ts";
import { compileSystem, compileToIR, defineCompactApp, defineCompactClient, defineCompactServer, defineCompactSystem, defineEnum, expandCompactApp, f, runGenerators, type AppSpec, type CompactApp, type CompactEntity, type CompactSystem, type Diagnostic, type ViewDef } from "../examples/toolkit/internals.ts";

/** What level 2 works out from an entity: what a record is called, its screens, its address, and names that must not meet. */

const app = (entities: Readonly<Record<string, CompactEntity>>, more: Partial<CompactApp> = {}): CompactApp => ({
  app: { id: "x", name: "X", version: "1.0.0" },
  tenancy: "single",
  entities,
  roles: { admin: { label: "Admin", admin: true } },
  ...more,
});
const all = (spec: AppSpec): readonly Diagnostic[] => {
  const result = compileToIR(spec);
  return result.ok ? result.warnings : result.diagnostics;
};
const said = (diagnostics: readonly Diagnostic[]): string[] => diagnostics.map((d) => `${d.severity} ${d.code} ${d.path}`);
const compact = (entities: Readonly<Record<string, CompactEntity>>, more: Partial<CompactApp> = {}): readonly Diagnostic[] => all(expand(entities, more));
const expand = (entities: Readonly<Record<string, CompactEntity>>, more: Partial<CompactApp> = {}): AppSpec => (defineCompactApp as (spec: CompactApp) => AppSpec)(app(entities, more));

const open = { read: true, write: true } as const;
const text = (more: object = {}) => f.string({ maxLength: 80, ...more });

describe("what a record is called", () => {
  const named = (entity: Partial<CompactEntity>): string | undefined => expand({ Case: { label: "Case", pluralLabel: "Cases", fields: {}, access: { read: true }, ...entity } }).entities["Case"]?.displayField;

  it("the field that is given, else a name, else the first column of text, else what must be filled in", () => {
    const fields = { code: text(), subject: text({ required: true }), count: f.int(), name: text() };
    assert.equal(named({ fields, displayField: "code" }), "code");
    assert.equal(named({ fields }), "name");
    assert.equal(named({ fields: { code: text(), subject: text() } }), "subject");
    assert.equal(named({ fields: { count: f.int(), b: text({ required: true }), code: text() }, list: ["count", { field: "code" }] }), "code");
    assert.equal(named({ fields: { a: text(), b: text({ required: true }) } }), "b");
    assert.equal(named({ fields: { count: f.int({ required: true }), a: text() } }), undefined);
  });

  it("never one that some may not see", () => {
    const b = text({ required: true });
    assert.equal(named({ fields: { name: text({ privacy: "secret" }), title: text({ writeOnly: true }), subject: f.uuid(), b } }), "b");
    assert.equal(named({ fields: { name: text(), b }, access: { read: true, hr: true }, fieldAccess: { name: { read: "hr" } } }), "b");
  });

  it("the heading, the dropdown and the entity agree", () => {
    const { ui, entities } = expand({
      Product: { label: "Product", fields: { sku: text(), name: text() }, access: open, list: ["sku", "name"], detail: ["sku"] },
      Move: { label: "Move", fields: { productId: f.ref("Product") }, access: open, list: ["productId"], form: ["productId"] },
    });
    const [page, form] = [ui.views["productDetail"], ui.views["moveForm"]];
    assert.ok(page?.kind === "detailView" && form?.kind === "formView");
    assert.deepEqual([page.titleField, form.sections[0]?.fields[0]?.lookupLabelField, entities["Product"]?.displayField], ["name", "name", "name"]);
  });

  it("a record that is referred to and has no name is pointed out, at any level", () => {
    const entities = { Slot: { label: "Slot", pluralLabel: "Slots", fields: { at: f.datetime() }, access: { read: true }, list: ["at"] }, Booking: { label: "Booking", fields: { slotId: f.ref("Slot") } } } satisfies Record<string, CompactEntity>;
    assert.deepEqual(said(compact(entities)), ["warning NO_DISPLAY_FIELD entities.Slot"]);
    assert.deepEqual(said(compact({ ...entities, Slot: { ...entities.Slot, displayField: "at" } })), []);
    const secret = { ...entities.Slot, fields: { ...entities.Slot.fields, name: text({ privacy: "secret" }) } } satisfies CompactEntity;
    assert.deepEqual(said(compact({ ...entities, Slot: secret })), ["warning NO_DISPLAY_FIELD entities.Slot"], "a name nobody may read is no name");
    assert.deepEqual(said(compact({ ...entities, Slot: { ...secret, displayField: "name" } })).filter((one) => one.includes("AS_NAME")), ["error HIDDEN_FIELD_AS_NAME entities.Slot.displayField"]);
  });
});

describe("plural labels", () => {
  const list = { fields: { name: text() }, access: { read: true }, list: ["name"] } as const;

  it("one warning names every list without one, and nothing is made up", () => {
    const entities = { StockMovement: { label: "Stock movement", ...list }, News: { label: "News", ...list }, Kind: { label: "Kind", fields: { name: text() } }, Ok: { label: "Ok", pluralLabel: "Oks", ...list } };
    const [warning, ...others] = compact(entities);
    assert.deepEqual([warning?.severity, warning?.code, warning?.path, others.length], ["warning", "PLURAL_LABEL_MISSING", "entities", 0]);
    assert.match(warning?.message ?? "", /"StockMovement", "News" do not have/);
    assert.match(warning?.hint ?? "", /pluralLabel: "Stock movements"/);
    assert.equal(expand(entities).ui.navigation[0]?.items[0]?.label, "Stock movement");
  });

  it("another language gets no English plural, and a system hears it once", () => {
    const i18n = { defaultLocale: "nb", supportedLocales: ["nb"] };
    assert.ok(!(compact({ Bil: { label: "Bil", ...list } }, { i18n })[0]?.hint ?? "").includes("Bils"));
    const client = { label: "C", platform: "web", roles: ["admin"], screens: { Car: { list: ["name"] } } } as const;
    const system: CompactSystem = { server: { ...app({}), entities: { Car: { label: "Car", fields: { name: text() }, access: { read: true } } } }, clients: { a: client, b: client } };
    const result = compileSystem(defineCompactSystem(system));
    assert.deepEqual(said(result.ok ? result.warnings : result.diagnostics), ["warning PLURAL_LABEL_MISSING server.entities"]);
  });
});

describe('screens: "auto"', () => {
  const Person: CompactEntity = {
    label: "Person",
    pluralLabel: "People",
    traits: ["timestamps"],
    fields: {
      email: f.email(),
      note: f.text(),
      name: text({ required: true }),
      salary: f.int(),
      born: f.date({ required: true }),
      token: text({ privacy: "secret" }),
      pin: text({ writeOnly: true, required: true }),
      score: f.int({ readOnly: true, default: 0 }),
      a: text(),
      b: text(),
      c: text(),
      extra: f.json(),
    },
    lifecycle: { initial: "in", states: { in: { label: "In" }, out: { label: "Out" } }, transitions: { leave: { label: "Leave", from: "in", to: "out" } } },
    access: { ...open, hr: true },
    fieldAccess: { salary: { read: "hr", write: "hr" } },
  };
  /** The fields a view shows, in order. */
  const shown = (view: ViewDef | undefined): readonly string[] =>
    view?.kind === "listView" ? view.columns.map((c) => c.field) : view?.kind === "detailView" ? view.sections.flatMap((s) => s.fields ?? []).map((c) => c.field) : view?.kind === "formView" ? view.sections.flatMap((s) => s.fields).map((c) => c.field) : [];
  const screens = (spec: { readonly views: Readonly<Record<string, ViewDef>> }, one = "person"): (readonly string[])[] => ["List", "Detail", "Form"].map((view) => shown(spec.views[`${one}${view}`]));
  const auto = [
    ["name", "status", "email", "born", "score", "a", "b"],
    ["email", "note", "salary", "born", "score", "a", "b", "c", "extra"],
    ["name", "born", "pin", "email", "note", "salary", "a", "b", "c"],
  ];

  it("a list, a page and a form follow from the fields", () => {
    const spec = expand({ Person: { ...Person, screens: "auto" } });
    assert.deepEqual(screens(spec.ui), auto);
    assert.deepEqual(said(all(spec)), []);
    assert.equal(spec.ui.defaultRoute, "persons");
  });

  it("as the default of the application, or not for one entity", () => {
    const Tag: CompactEntity = { label: "Tag", pluralLabel: "Tags", fields: { name: text() }, access: { read: true } };
    const spec = expand({ Person, Tag, Silent: { ...Tag, screens: "written" }, Data: { label: "Data", fields: { name: text() } } }, { screens: "auto" });
    assert.deepEqual(Object.keys(spec.ui.views), ["personList", "personDetail", "personForm", "tagList", "tagDetail"]);
    assert.deepEqual(screens(spec.ui, "tag"), [["name"], ["name"], []]);
    assert.deepEqual(screens(expand({ Person }).ui), [[], [], []]);
  });

  it("what is written stands, and mistakes are reported where they were made", () => {
    assert.deepEqual(screens(expand({ Person: { ...Person, screens: "auto", list: ["born"], form: ["name", "born", "pin"] } }).ui), [["born"], auto[1], ["name", "born", "pin"]]);
    assert.deepEqual(said(compact({ Person: { ...Person, screens: "auto", list: ["bron"] } })).slice(0, 1), ["error UNKNOWN_VIEW_FIELD entities.Person.list[0]"]);
    assert.ok([...expandCompactApp(app({ Person: { ...Person, screens: "auto" } })).layer.origins.values()].every((path) => !/entities\.Person\.(list|detail|form)/.test(path)));
    assert.deepEqual(said(compact({ Person: { label: "P", fields: { name: text() }, screens: "auto" } })).slice(0, 1), ["error COMPACT_SCREEN_WITHOUT_ACCESS entities.Person.screens"]);
    assert.deepEqual(said(compact({ Person }, { screens: "all" as never })), ["error INVALID_VALUE screens"]);
  });

  it("a client gets what its own roles can see and fill in", () => {
    const { screens: _none, ...entity } = Person;
    const can = (verbs: object) => ({ Person: verbs }) as Record<string, Record<string, true>>;
    const server = defineCompactServer({ ...app({}), entities: { Person: entity }, roles: { boss: { label: "Boss", can: can({ read: true, write: true, hr: true }) }, clerk: { label: "Clerk", can: can({ read: true, write: true }) }, guest: { label: "Guest", can: can({ read: true }) } } } as CompactSystem["server"]);
    const client = (role: string) => defineCompactClient(server, { label: role, platform: "web", roles: [role as never], screens: { Person: { screens: "auto" } } as never });
    const spec = defineCompactSystem({ server, clients: { boss: client("boss"), clerk: client("clerk"), guest: client("guest") } });
    const result = compileSystem(spec);
    assert.deepEqual(said(result.ok ? result.warnings : result.diagnostics), []);
    const without = (names: readonly string[] | undefined): string[] => (names ?? []).filter((name) => name !== "salary");
    assert.deepEqual(screens(spec.clients["boss"] as never), auto);
    assert.deepEqual(screens(spec.clients["clerk"] as never), auto.map(without));
    assert.deepEqual(screens(spec.clients["guest"] as never), [auto[0], without(auto[1]), []]);
  });
});

describe("an application with nothing to show", () => {
  it("says that a list is missing, not that a route is", () => {
    const [found, ...others] = compact({ Note: { label: "Note", fields: { name: text() }, access: { read: true } } });
    assert.deepEqual([found?.code, found?.path, others], ["COMPACT_NO_START_PAGE", "entities", []]);
    assert.match(found?.hint ?? "", /list: \["name"\], or screens: "auto"/);
  });
  it("and a client says which one", () => {
    const system: CompactSystem = { server: { ...app({}), entities: { Note: { label: "Note", fields: { name: text() }, access: { read: true } } } }, clients: { desk: { label: "D", platform: "web", roles: ["admin"], screens: { Note: {} } } } };
    const result = compileSystem(defineCompactSystem(system));
    assert.deepEqual(said(result.ok ? [] : result.diagnostics), ["error COMPACT_NO_START_PAGE clients.desk.screens"]);
  });
});

describe("a key of every kind, with every screen", () => {
  const all_ = { list: ["name"], detail: ["name"], form: ["name"] } as const;
  const Base: CompactEntity = { label: "Item", pluralLabel: "Items", fields: { name: text({ required: true }) }, access: open };
  const natural = (type: CompactEntity["fields"][string]): Partial<CompactEntity> => ({ primaryKey: { kind: "natural", field: "code" }, fields: { ...Base.fields, code: type }, form: ["name", "code"] });
  const kinds: Readonly<Record<string, Partial<CompactEntity>>> = {
    uuid: { primaryKey: { kind: "uuidv7" } },
    autoincrement: { primaryKey: { kind: "autoincrement" } },
    "natural text": natural(text({ required: true })),
    "natural integer": natural(f.int({ required: true })),
    "natural date": natural(f.date({ required: true })),
    "natural enum": natural(f.enum("Color", { required: true })),
    "natural reference": natural(f.ref("Numbered", { required: true })),
  };
  const enums = { Color: defineEnum([{ value: "red", label: "Red" }]) };
  const Numbered: CompactEntity = { label: "N", primaryKey: { kind: "autoincrement" }, fields: { name: text() } };

  for (const [name, more] of Object.entries(kinds)) {
    it(name, () => {
      for (const part of ["list", "detail", "form"] as const) {
        const compiled = compileToIR(expand({ Item: { ...Base, list: ["name"], ...(more as CompactEntity), form: undefined as never, ...(part === "list" ? {} : { [part]: all_[part] }), ...(part === "form" && more.form !== undefined ? { form: more.form } : {}) }, Numbered }, { enums }));
        assert.deepEqual(said(compiled.ok ? compiled.warnings : compiled.diagnostics), [], part);
      }
      const compiled = compileToIR(expand({ Item: { ...Base, ...all_, ...(more as CompactEntity) }, Numbered }, { enums }));
      assert.ok(compiled.ok);
      assert.deepEqual(said(runGenerators(compiled.ir, [{ generator: goGenerator }]).diagnostics).filter((line) => line.startsWith("error")), []);
    });
  }
  it("the address holds a number when the key is one", () => {
    const kind = (more: Partial<CompactEntity>): string | undefined => expand({ Item: { ...Base, ...all_, ...(more as CompactEntity) }, Numbered }, { enums }).ui.routes["itemEdit"]?.params?.["id"]?.type.kind;
    assert.deepEqual(["uuid", "autoincrement", "natural integer", "natural reference"].map((name) => kind(kinds[name] ?? {})), ["string", "int", "int", "int"]);
  });

  it("several fields together give no address, which only a form that changes records needs", () => {
    const Pair: CompactEntity = { ...Base, primaryKey: { kind: "composite", fields: ["a", "b"] }, fields: { a: text({ required: true }), b: text({ required: true }) }, list: ["a", "b"] };
    assert.deepEqual(said(compact({ Pair })), []);
    const [found, ...others] = compact({ Pair: { ...Pair, form: ["a", "b"] } });
    assert.deepEqual([found?.code, found?.path, others], ["COMPACT_COMPOSITE_KEY_WITH_FORM", "entities.Pair.primaryKey", []]);
    assert.match(found?.hint ?? "", /update: false/);
    assert.deepEqual(said(compact({ Pair: { ...Pair, form: ["a", "b"], update: false } })), []);
    const { list: _list, ...bare } = Pair;
    assert.deepEqual(said(compact({ Pair: { ...bare, screens: "auto" } })), []);
  });
});

describe("two things that come to the same name", () => {
  const Item: CompactEntity = { label: "Item", pluralLabel: "Items", fields: { name: text() }, access: open, list: ["name"], form: ["name"] };

  it("a resource two entities share is refused, once, with what to write", () => {
    const [found, ...others] = compact({ Item, Bee: { ...Item, resource: "items", path: "/bees" } });
    assert.deepEqual([found?.code, found?.path, others], ["COMPACT_NAME_COLLISION", "entities.Bee.resource", []]);
    assert.match(found?.message ?? "", /"Bee" and "Item" both come to the resource "items"/);
    assert.match(found?.hint ?? "", /resource: "bees"/);
    assert.deepEqual(said(compact({ Item, Bee: { ...Item, resource: "ITEMS", path: "/bees" } })), ["error COMPACT_NAME_COLLISION entities.Bee.resource"]);
  });
  it("so are entities that differ only in the size of a letter", () => {
    assert.deepEqual(said(compact({ Item, item: { ...Item, resource: "others", path: "/others" } })).filter((line) => line.startsWith("error")), ["error COMPACT_NAME_COLLISION entities.item"]);
  });
  it("and names put together from other parts", () => {
    assert.deepEqual(said(compact({ Item: { ...Item, detail: ["name"] }, Other: { ...Item, resource: "itemDetail", path: "/others" } })).filter((line) => line.startsWith("error")), ["error COMPACT_NAME_COLLISION entities.Other"]);
    const flow = (action: string): CompactEntity["lifecycle"] => ({ initial: "a", states: { a: { label: "A" }, b: { label: "B" } }, transitions: { [action]: { label: "Go", from: "a", to: "b", input: { why: text() } } } });
    // "item" on Read and the DTO that Item is read through are both ItemRead.
    assert.deepEqual(said(compact({ Read: { ...Item, lifecycle: flow("item") as never }, Item })), ["error COMPACT_NAME_COLLISION entities.Item"]);
  });
  it("what stands under extend still takes the place of what was derived", () => {
    const { views } = expand({ Item }).ui;
    assert.deepEqual(said(compact({ Item }, { extend: { views: { itemList: views["itemList"] as ViewDef } } })), []);
  });
});

describe("one mistake is said once, in the words of what was written", () => {
  const Item: CompactEntity = { label: "Item", pluralLabel: "Items", fields: { name: text({ required: true }) }, access: open, list: ["name"], form: ["name"] };
  const messages = (more: Partial<CompactEntity>): string[] => compact({ Item: { ...Item, ...more } }).map((d) => `${d.path}: ${d.message}`);

  it("a form and an order that name no field", () => {
    assert.deepEqual(messages({ form: ["name", "zzzzz"] }), ['entities.Item.form[1]: "zzzzz" is not a field of "Item" that a form can set.']);
    assert.deepEqual(messages({ fields: { ...Item.fields, other: text({ required: true }) } }), ['entities.Item.form: The form never asks for "other", which "Item" requires.']);
    assert.deepEqual(messages({ sort: { field: "nmae", direction: "asc" } }), ['entities.Item.sort: The list is sorted by "nmae", which is not a field.']);
  });
  it("a lifecycle that starts in no state", () => {
    const lifecycle = { initial: "opne", states: { open: { label: "Open" }, done: { label: "Done" } }, transitions: { finish: { label: "Finish", from: "open", to: "done" } } };
    assert.deepEqual(said(compact({ Item: { ...Item, lifecycle } })).filter((line) => line.startsWith("error")), ["error UNKNOWN_STATE entities.Item.lifecycle.initial"]);
  });
});
