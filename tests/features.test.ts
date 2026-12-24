import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { goGenerator } from "../examples/generators/go/index.ts";
import { sqliteGenerator } from "../examples/generators/sql/index.ts";
import {
  compileSystem,
  compileToIR,
  customizeFeature,
  defineFeature,
  defineFeatureApp,
  defineFeatureClient,
  defineFeatureServer,
  defineFeatureSystem,
  expandFeatureApp,
  f,
  features,
  runGenerators,
  type AppSpec,
  type Diagnostic,
  type Feature,
  type FeatureApp,
} from "../examples/toolkit/internals.ts";

/** Level 3: the catalogue, features of one's own, changes to finished ones, and what an application says around them. */

const app = (list: readonly Feature[], more: Partial<FeatureApp> = {}): FeatureApp => ({ id: "test", name: "Test", tenants: "many", features: list, ...more });
const define = (list: readonly Feature[], more: Partial<FeatureApp> = {}): AppSpec => defineFeatureApp(app(list, more));
const all = (result: ReturnType<typeof compileToIR> | ReturnType<typeof compileSystem>): readonly Diagnostic[] => (result.ok ? result.warnings : result.diagnostics);
const said = (diagnostics: readonly Diagnostic[]): string[] => diagnostics.map((d) => `${d.severity} ${d.code} ${d.path}`);
const problems = (list: readonly Feature[], more: Partial<FeatureApp> = {}): string[] => said(all(compileToIR(define(list, more))));
/** A specification written past the type checker, as an agent that does not run it would. */
const loose = <T>(value: unknown): T => value as T;

const visits = defineFeature({
  name: "visits",
  needs: ["Contact"],
  entities: {
    Visit: {
      label: { en: "Visit", nb: "Besøk" },
      pluralLabel: { en: "Visits", nb: "Besøk" },
      fields: { purpose: f.string({ label: { en: "Purpose", nb: "Formål" }, required: true, maxLength: 80 }), contactId: f.ref("Contact", { required: true }) },
      access: { read: true, write: true },
      screens: "auto",
    },
  },
  adds: { Contact: { relations: { visits: { kind: "hasMany", target: "Visit", foreignKey: "contactId" } }, related: [{ relation: "visits", columns: ["purpose"] }] } },
  can: { member: { Visit: { read: true, write: true } }, viewer: { Visit: { read: true } } },
});

describe("the catalogue", () => {
  const { contacts, deals, notes, organizations, tasks } = features;

  it("each feature stands alone, and in English and Norwegian", () => {
    for (const make of Object.values(features)) {
      const compiled = compileToIR(define([(make as () => Feature)()], { locales: ["en", "nb"] }));
      assert.deepEqual(said(all(compiled)), [], make.name);
    }
  });

  it("all of them together build without a word from the targets", () => {
    const list = [contacts({ organization: "Organization" }), organizations(), deals({ about: ["Organization", "Contact"], currency: "NOK" }), tasks({ about: ["Contact", "Deal"] }), notes({ about: "Deal" })];
    const compiled = compileToIR(define(list, { locales: ["nb", "en"] }));
    assert.ok(compiled.ok);
    assert.deepEqual(compiled.warnings, []);
    const { diagnostics } = runGenerators(compiled.ir, [{ generator: goGenerator }, { generator: sqliteGenerator }]);
    assert.deepEqual(said(diagnostics).filter((line) => !line.startsWith("info")), []);
  });

  it("what a feature is about lists it on its page", () => {
    const { entities, ui } = define([contacts(), tasks({ about: "Contact" })]);
    assert.deepEqual(Object.keys(entities["Task"]?.fields ?? {}).filter((name) => name.endsWith("Id")), ["aboutId"]);
    assert.equal(entities["Contact"]?.relations?.["tasks"]?.foreignKey, "aboutId");
    const page = ui.views["contactDetail"];
    assert.ok(page?.kind === "detailView");
    const list = page.sections.find((section) => section.kind === "relatedList");
    assert.deepEqual([list?.source, list?.columns?.map((column) => column.field)], ["tasks", ["title", "status", "dueDate"]]);
  });

  it("about several entities, it has a reference to each, called what they are called", () => {
    const { entities } = define([contacts(), deals(), tasks({ about: ["Contact", "Deal"] })]);
    const { contactId, dealId, aboutId } = entities["Task"]?.fields ?? {};
    assert.deepEqual([contactId?.label, dealId?.label, aboutId], [{ en: "Contact", nb: "Kontakt" }, { en: "Deal", nb: "Salg" }, undefined]);
  });

  it("options that are wrong are reported in the feature", () => {
    const found = all(compileToIR(define([contacts(), loose<Feature>((tasks as (o: object) => Feature)({ about: [1] })), (deals as (o: object) => Feature)({ curency: "NOK" })])));
    assert.deepEqual(said(found), ["error WRONG_TYPE features.tasks.options.about[0]", "error UNKNOWN_PROPERTY features.deals.options.curency"]);
  });
});

describe("a feature of one's own", () => {
  it("puts its list on the page of what it needs, and takes that entity's name", () => {
    assert.deepEqual(problems([features.contacts(), visits]), []);
    const spec = define([features.contacts(), visits]);
    assert.deepEqual(spec.entities["Visit"]?.fields["contactId"]?.label, { en: "Contact", nb: "Kontakt" });
    // The order the features stand in does not matter.
    assert.ok("visits" in (define([visits, features.contacts()]).entities["Contact"]?.relations ?? {}));
  });

  it("what is wrong with what it adds is reported there", () => {
    const adding = (adds: object, needs: readonly string[] = ["Contact"]): string[] => problems([features.contacts(), loose<Feature>({ ...visits, needs, adds })]);
    const relation = { kind: "hasMany", target: "Visit", foreignKey: "contactId" };
    assert.deepEqual(adding({ Contact: { relations: { visits: { ...relation, foreignKey: "contctId" } } } }), ["error UNKNOWN_FOREIGN_KEY features.visits.adds.Contact.relations.visits"]);
    assert.deepEqual(adding({ Contact: { relations: { visits: relation }, related: [{ relation: "visits", columns: ["prupose"] }] } }), ["error UNKNOWN_VIEW_FIELD features.visits.adds.Contact.related[0].columns[0]"]);
    assert.deepEqual(adding({ Contact: { relations: { visits: relation } } }, []), ["error FEATURE_UNKNOWN_ENTITY features.visits.adds.Contact"]);
    assert.deepEqual(adding({ Contact: { fields: {} } }), ["error UNKNOWN_PROPERTY features.visits.adds.Contact.fields"]);
    assert.deepEqual(problems([features.contacts(), visits, loose<Feature>({ ...visits, name: "again", entities: {}, can: {} })]), ["error FEATURE_NAME_COLLISION features.again.adds.Contact.relations.visits"]);
  });

  it("an entity no feature brings is reported once", () => {
    const one = (list: readonly Feature[]): Diagnostic[] => all(compileToIR(define(list))).filter((d) => d.severity === "error");
    assert.deepEqual(said(one([visits])), ["error UNKNOWN_ENTITY features.visits.entities.Visit.fields.contactId.type"]);
    const [missing, ...others] = one([features.contacts(), { name: "x", needs: ["Contcat"], entities: {} }]);
    assert.deepEqual([missing?.code, missing?.path, missing?.hint, others.length], ["FEATURE_NEED_MISSING", "features.x.needs[0]", 'Did you mean "Contact"?', 0]);
  });

  it("without a list anywhere there is nowhere to start, and it says so once", () => {
    const silent = defineFeature({ name: "silent", entities: { Log: { label: "Log", fields: { text: f.string({ maxLength: 10 }) }, access: { read: true } } } });
    const [found, ...others] = all(compileToIR(define([silent]))).filter((d) => d.severity === "error");
    assert.deepEqual([found?.code, found?.path, others.length], ["COMPACT_NO_START_PAGE", "features", 0]);
    assert.match(found?.hint ?? "", /features\.contacts\(\)/);
  });
});

describe("customizeFeature", () => {
  const vat = f.string({ label: "VAT number", maxLength: 20 });

  it("adds, drops and renames, in the data and on the screens", () => {
    const original = features.contacts();
    const changed = customizeFeature(original, {
      entities: { Contact: { label: "Customer", pluralLabel: "Customers", addFields: { vat, about: f.text({ label: "About" }) }, dropFields: ["phone"], labels: { company: "Employer" } } },
      can: { member: { Contact: { read: true, write: true, delete: true } } },
    });
    assert.deepEqual(problems([changed]), []);
    const contact = changed.entities.Contact;
    assert.deepEqual(Object.keys(contact.fields), ["name", "email", "company", "vat", "about"]);
    assert.deepEqual([contact.fields.company.label, contact.label, contact.pluralLabel], ["Employer", "Customer", "Customers"]);
    // A long text has no place in a table.
    assert.deepEqual([contact.list, contact.detail, contact.form], [["name", "company", "email", "vat"], ["company", "email", "vat", "about"], ["name", "company", "email", "vat", "about"]]);
    assert.deepEqual(changed.can, { member: { Contact: { read: true, write: true, delete: true } }, viewer: { Contact: { read: true } } });
    assert.deepEqual(original, features.contacts());
  });

  it("a screen that is given stands as it is given", () => {
    const changed = customizeFeature(features.contacts(), { entities: { Contact: { addFields: { vat }, list: ["name", "vat"], filters: [] } } });
    assert.deepEqual([changed.entities.Contact.list, changed.entities.Contact.form], [["name", "vat"], ["name", "company", "email", "phone", "vat"]]);
  });

  it("a dropped field takes its relation, its columns and its need along", () => {
    const loner = customizeFeature(features.tasks({ about: "Contact" }), { entities: { Task: { dropFields: ["aboutId"] } } });
    assert.deepEqual(problems([loner]), []);
    assert.equal(loner.needs, undefined);
    const undated = customizeFeature(features.tasks({ about: "Contact" }), { entities: { Task: { dropFields: ["dueDate"] } } });
    assert.deepEqual(problems([features.contacts(), undated]), []);
    assert.deepEqual(undated.adds?.["Contact"]?.related?.[0]?.columns, ["title", "status"]);
    assert.equal(undated.entities.Task.sort, undefined);
  });

  it("a new reference is a new need, and a field can be replaced", () => {
    const owned = customizeFeature(features.contacts(), { entities: { Contact: { dropFields: ["company"], addFields: { company: f.ref("Organization") } } } });
    assert.deepEqual(owned.needs, ["Organization"]);
    assert.deepEqual(problems([owned, features.organizations()]), []);
    assert.deepEqual(owned.entities.Contact.list, ["name", "company", "email", "phone"]);
  });

  it("changes can be made on top of changes", () => {
    const once = customizeFeature(features.contacts(), { entities: { Contact: { addFields: { vat } } } });
    const twice = customizeFeature(once, { entities: { Contact: { labels: { vat: "Org. no." }, dropFields: ["email"] } } });
    assert.deepEqual(problems([twice]), []);
    assert.equal(twice.entities.Contact.fields.vat.label, "Org. no.");
  });

  it("what is not there cannot be changed", () => {
    const change = (changes: object): Diagnostic[] => [...all(compileToIR(define([customizeFeature(features.contacts() as Feature, changes)])))];
    const at = "features.contacts.changes.entities";
    assert.deepEqual(said(change({ entities: { Contact: { dropFields: ["phoen"], labels: { emial: "E" }, addFields: { name: vat } }, Kontact: {} }, can: { member: { Task: { read: true } } } })), [
      `error FEATURE_UNKNOWN_FIELD ${at}.Contact.dropFields[0]`,
      `error FEATURE_UNKNOWN_FIELD ${at}.Contact.labels.emial`,
      `error FEATURE_FIELD_EXISTS ${at}.Contact.addFields.name`,
      `error FEATURE_UNKNOWN_ENTITY ${at}.Kontact`,
      "error FEATURE_UNKNOWN_ENTITY features.contacts.changes.can.member.Task",
    ]);
    assert.equal(change({ entities: { Contact: { dropFields: ["phoen"] } } })[0]?.hint, 'Did you mean "phone"?');
    const [renamed] = change({ entities: { Contact: { rename: "Customer" } } });
    assert.deepEqual([renamed?.code, renamed?.path], ["UNKNOWN_PROPERTY", `${at}.Contact.rename`]);
    assert.match(renamed?.hint ?? "", /every text can/);
    // An uncalled feature is still reported as that.
    assert.match(all(compileToIR(define([customizeFeature(loose<Feature>(features.contacts), {})])))[0]?.hint ?? "", /features\.contacts\(\)/);
  });
});

describe("what an application says around its features", () => {
  const list = [features.contacts(), features.tasks({ about: "Contact" })];

  it("roles are added, and the ones there are can be changed", () => {
    const more: Partial<FeatureApp> = {
      roles: { caller: { label: "Caller", can: { Contact: { read: true } } }, owner: { label: "Owner", admin: true }, member: { label: "Seller", can: { Contact: { read: true, write: true, delete: true } } }, admin: { label: "Boss" } },
    };
    assert.deepEqual(problems(list, more), []);
    const { roles } = define(list, more).security;
    assert.deepEqual(Object.keys(roles), ["admin", "member", "viewer", "caller", "owner"]);
    assert.deepEqual(roles["caller"]?.grants, { "contact.read": true });
    assert.deepEqual(roles["member"]?.grants, { "contact.read": true, "contact.write": true, "contact.delete": true, "task.read": true, "task.write": true });
    assert.deepEqual([roles["admin"]?.label, roles["admin"]?.isAdmin, roles["owner"]?.isAdmin], ["Boss", true, true]);
  });

  it("a role that is wrong is reported where it stands", () => {
    assert.deepEqual(problems(list, { roles: { admin: { label: "A", can: {} } } }), ["error FEATURE_ADMIN_ROLE roles.admin"]);
    assert.deepEqual(problems(list, { roles: { x: { label: "X", can: { Contcat: { read: true }, Task: { raed: true } } } } }), ["error COMPACT_UNKNOWN_ENTITY roles.x.can.Contcat", "error COMPACT_UNKNOWN_VERB roles.x.can.Task.raed"]);
    assert.deepEqual(problems(list, { roles: { member: { label: "M", can: { Task: { raed: true } } } } }), ["error COMPACT_UNKNOWN_VERB roles.member.can.Task.raed"]);
  });

  it("start page, menu, settings, limits and plans", () => {
    const more: Partial<FeatureApp> = {
      home: "Task",
      menu: ["Task", { label: "Register", items: ["Contact"] }],
      security: { passwordPolicy: { minLength: 14 } },
      limits: { contacts: { counts: "rows", entity: "Contact" } },
      plans: [{ key: "free", label: "Free", limits: { contacts: 50 } }],
    };
    assert.deepEqual(problems(list, more), []);
    const { ui, security } = define(list, more);
    assert.deepEqual([ui.defaultRoute, ui.navigation.map((group) => group.items.map((item) => item.route)), security.passwordPolicy?.minLength], ["tasks", [["tasks"], ["contacts"]], 14]);
    assert.deepEqual(security.tenancy, { mode: "sharedSchema", allowSelfServiceSignup: true, limits: more.limits, plans: more.plans });
    assert.deepEqual(problems(list, { home: "Tsak" }), ["error COMPACT_UNKNOWN_HOME home"]);
    assert.deepEqual(problems(list, { ...more, limits: { contacts: { counts: "rows", entity: "Kontact" } } }), ["error UNKNOWN_ENTITY limits.contacts.entity"]);
    assert.deepEqual(problems(list, { ...more, plans: [{ key: "free", label: "Free", limits: { contcats: 5 } }] }).filter((line) => line.startsWith("error")), ["error UNKNOWN_PLAN_LIMIT plans[0].limits.contcats"]);
  });

  it("closed sign-up with many workspaces is owned up to", () => {
    const closed = compileToIR(define(list, { signup: "closed" }));
    assert.ok(closed.ok);
    assert.deepEqual(said(closed.warnings), ["warning FEATURE_SIGNUP_CLOSED signup"]);
    assert.equal(closed.ir.spec.security.tenancy.allowSelfServiceSignup, false);
    assert.deepEqual(problems(list, { signup: "open" }), []);
    assert.deepEqual(problems(list, { tenants: "one", signup: "closed" }), []);
    assert.deepEqual(problems(list, { tenants: "one", signup: "open" }), ["error FEATURE_SIGNUP_ONE_TENANT signup"]);
  });

  it("the expansion to level 2 can be read back", () => {
    const { compact } = expandFeatureApp(app(list, { signup: "closed" }));
    assert.deepEqual(compact.tenancy, { mode: "sharedSchema", allowSelfServiceSignup: false });
  });
});

describe("a system of features", () => {
  const server = defineFeatureServer({ id: "s", name: "S", tenants: "many", roles: { caller: { label: "Caller", can: { Contact: { read: true } } } }, features: [features.contacts(), features.tasks({ about: "Contact" }), visits] });
  const client = { label: "App", platform: "web" } as const;
  const sections = (clients: Parameters<typeof defineFeatureSystem>[0]["clients"], name: string): (string | undefined)[] => {
    const spec = defineFeatureSystem({ server, clients });
    assert.deepEqual(said(all(compileSystem(spec))), []);
    const page = spec.clients[name]?.views["contactDetail"];
    return page?.kind === "detailView" ? page.sections.filter((section) => section.kind === "relatedList").map((section) => section.source) : [];
  };

  it("a list another feature adds is shown where that feature is, to those who may read it", () => {
    const clients = {
      office: defineFeatureClient(server, { ...client, roles: ["member"], features: ["contacts", "tasks", "visits"] }),
      desk: defineFeatureClient(server, { ...client, roles: ["viewer"], features: ["contacts", "tasks"] }),
      phone: defineFeatureClient(server, { ...client, roles: ["caller"], features: ["contacts", "tasks"] }),
    };
    assert.deepEqual(sections(clients, "office"), ["tasks", "visits"]);
    assert.deepEqual(sections(clients, "desk"), ["tasks"]);
    assert.deepEqual(sections(clients, "phone"), []);
  });

  it("screens guarded by another entity's verb are there for whoever holds that verb", () => {
    const label = (word: string): object => ({ label: word, pluralLabel: `${word}s` });
    const projects = (step: object): Feature =>
      defineFeature(
        loose({
          name: "projects",
          entities: {
            Project: { ...label("Project"), fields: { name: f.string({ required: true }) }, relations: { steps: { kind: "hasMany", target: "Step", foreignKey: "projectId" } }, access: { read: true, write: true }, screens: "auto", related: [{ relation: "steps", columns: ["name"] }] },
            Step: { ...label("Step"), fields: { name: f.string({ required: true }), projectId: f.ref("Project", { required: true }) }, access: step, screens: "auto" },
          },
          can: { member: { Project: { read: true, write: true } }, viewer: { Project: { read: true } } },
        }),
      );
    const views = (step: object, role: string): string[] => {
      const lent = defineFeatureServer({ id: "p", name: "P", tenants: "many", features: [projects(step)] });
      const spec = defineFeatureSystem(loose({ server: lent, clients: { admin: { ...client, roles: ["admin"], features: ["projects"] }, other: { ...client, roles: [role], features: ["projects"] } } }));
      assert.deepEqual(said(all(compileSystem(spec))).filter((line) => line.startsWith("error")), []);
      const page = spec.clients["other"]?.views["projectDetail"];
      assert.ok(page?.kind === "detailView" && page.sections.some((section) => section.source === "steps"), "the steps are listed on the project");
      return Object.keys(spec.clients["other"]?.views ?? {}).filter((name) => name.startsWith("step")).sort();
    };
    assert.deepEqual(views({ read: "Project.read", write: "Project.write" }, "member"), ["stepDetail", "stepForm", "stepList"]);
    assert.deepEqual(views({ read: "Project.read", write: "Project.write" }, "viewer"), ["stepDetail", "stepList"]);
  });

  it("a client has its own start page and menu, and screens that follow from the fields", () => {
    const spec = defineFeatureSystem({ server, clients: { office: defineFeatureClient(server, { ...client, roles: ["member"], features: ["contacts", "visits"], home: "Visit", menu: ["Visit"] }), reader: defineFeatureClient(server, { ...client, roles: ["viewer"], features: ["visits"] }) } });
    assert.deepEqual(said(all(compileSystem(spec))), []);
    assert.deepEqual([spec.clients["office"]?.defaultRoute, spec.clients["office"]?.navigation[0]?.items.length], ["visits", 1]);
    assert.ok("visitForm" in (spec.clients["office"]?.views ?? {}));
    assert.ok(!("visitForm" in (spec.clients["reader"]?.views ?? {})));
    assert.equal(spec.clients["reader"]?.defaultRoute, "visits");
  });
});
