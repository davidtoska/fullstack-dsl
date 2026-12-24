import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * What the editor says about a mistake, word for word.
 *
 * `compact-types.test.ts` and `system-types.test.ts` hold that a mistake is
 * underlined where it stands. That is of little use when the message does not
 * say what is wrong, so here the messages are read. All cases are one file,
 * which exists only in memory and is type checked once.
 */

const PRELUDE = `import { customizeFeature, defineCompactApp, defineCompactClient, defineCompactServer, defineFeature, defineFeatureApp, defineFeatureClient, defineFeatureServer, f, features } from "../examples/toolkit/index.ts";
const crm = { id: "c", name: "C", tenants: "one" } as const;
const deal = { label: "Deal", displayField: "title", fields: { title: f.string({ label: "Title" }), contactId: f.ref("Contact") }, access: { read: true, write: true }, list: ["title"], form: ["title", "contactId"] } as const;
const deals = { name: "deals", needs: ["Contact"], entities: { Deal: deal }, can: { member: { Deal: { read: true } } } } as const;
const server = defineCompactServer({
  app: { id: "x", name: "X", version: "1.0.0" },
  tenancy: "single",
  entities: { Order: { label: "Order", fields: { total: f.int() }, access: { read: true, write: true } } },
  roles: { clerk: { label: "Clerk", can: { Order: { read: true, write: true } } }, guest: { label: "Guest", can: { Order: { read: true } } } },
});
const featured = defineFeatureServer({ ...crm, roles: { seller: { label: "Seller", can: { Contact: { read: true } } } }, features: [features.contacts()] });
const phone = { label: "P", platform: "mobile" } as const;
`;

/** Each case is an expression on one line. `says` is what the message must hold; without it there must be no message. */
const cases: readonly { readonly name: string; readonly code: string; readonly says?: string; readonly notSays?: string }[] = [
  // -- A feature of one's own is checked as an entity of level 2 is --------------
  { name: "a feature that is right", code: `defineFeature(deals)` },
  { name: "a list naming no field", code: `defineFeature({ ...deals, entities: { Deal: { ...deal, list: ["title", "contact"] } } })`, says: `"title" | "contactId" | "id"` },
  { name: "a display field that is not there", code: `defineFeature({ ...deals, entities: { Deal: { ...deal, displayField: "titel" } } })`, says: `MustBeOneOf<"title" | "contactId">` },
  { name: "a form naming no field", code: `defineFeature({ ...deals, entities: { Deal: { ...deal, form: ["tittle"] } } })`, says: `MustBeOneOf<"title" | "contactId">` },
  { name: "a reference out of the feature", code: `defineFeature({ ...deals, entities: { Deal: { ...deal, fields: { ...deal.fields, contactId: f.ref("Contcat") } } } })`, says: `f.ref(\\"Contcat\\") leads out of this feature: add \\"Contcat\\" to its needs` },
  { name: "rights to an entity that is not the feature's", code: `defineFeature({ ...deals, can: { member: { Deel: { read: true } } } })`, says: `\\"Deel\\" is not an entity of this application` },
  { name: "a verb the entity does not have", code: `defineFeature({ ...deals, can: { member: { Deal: { wirte: true } } } })`, says: `\\"Deal\\" has no verb \\"wirte\\" in its access` },
  { name: "a property features do not have", code: `defineFeature({ ...deals, need: ["Contact"] })`, says: `\\"need\\" is not part of a feature` },
  { name: "what it adds to an entity it needs", code: `defineFeature({ ...deals, adds: { Contact: { relations: { deals: { kind: "hasMany", target: "Deal", foreignKey: "contactId" } }, related: [{ relation: "deals", columns: ["title"] }] } } })` },
  { name: "a relation by a field that is not there", code: `defineFeature({ ...deals, adds: { Contact: { relations: { deals: { kind: "hasMany", target: "Deal", foreignKey: "contactIdd" } } } } })`, says: `MustBeOneOf<"title" | "contactId">` },
  { name: "adding to what it does not need", code: `defineFeature({ ...deals, adds: { Order: { related: [] } } })`, says: `add \\"Order\\" to needs` },

  // -- An application of features -------------------------------------------------
  { name: "an application that is right", code: `defineFeatureApp({ ...crm, features: [features.contacts(), features.organizations(), features.tasks({ about: ["Contact", "Organization"] })], home: "Task", menu: ["Contact", { items: ["Task"] }], roles: { x: { label: "X", can: { Task: { read: true } } } } })` },
  { name: "a feature that is not called", code: `defineFeatureApp({ ...crm, features: [features.contacts] })`, says: `call it, with parentheses: features.contacts()` },
  { name: "a feature with options that is not called", code: `defineFeatureApp({ ...crm, features: [features.contacts(), features.tasks] })`, says: `call it, with parentheses: features.tasks()` },
  { name: "a need nobody meets", code: `defineFeatureApp({ ...crm, features: [features.contacts(), features.tasks({ about: "Contcat" })] })`, says: `no feature brings \\"Contcat\\"` },
  { name: "one need of several nobody meets", code: `defineFeatureApp({ ...crm, features: [features.contacts(), features.notes({ about: ["Contact", "Deal"] })] })`, says: `no feature brings \\"Deal\\"` },
  { name: "a start page that is not there", code: `defineFeatureApp({ ...crm, features: [features.contacts(), features.tasks()], home: "Contcat" })`, says: `"Contact" | "Task"` },
  { name: "a role with rights to nothing there", code: `defineFeatureApp({ ...crm, features: [features.contacts()], roles: { x: { label: "X", can: { Contcat: { read: true } } } } })`, says: `Contcat` },

  // -- Changes to a finished feature ---------------------------------------------
  { name: "changes that are right", code: `defineFeatureApp({ ...crm, features: [customizeFeature(features.contacts(), { entities: { Contact: { dropFields: ["phone"], addFields: { vat: f.string() }, labels: { vat: "VAT" }, list: ["name", "vat", "createdAt"] } } })] })` },
  { name: "dropping a field that is not there", code: `customizeFeature(features.contacts(), { entities: { Contact: { dropFields: ["phoen"] } } })`, says: `Did you mean '"phone"'?` },
  { name: "listing a field that was dropped", code: `customizeFeature(features.contacts(), { entities: { Contact: { dropFields: ["phone"], form: ["name", "phone"] } } })`, says: `MustBeOneOf<"name" | "email" | "company">` },
  { name: "changing an entity it does not bring", code: `customizeFeature(features.contacts(), { entities: { Kontact: { label: "K" } } })`, says: `this feature does not bring \\"Kontact\\"` },
  { name: "an added reference is a need", code: `defineFeatureApp({ ...crm, features: [customizeFeature(features.contacts(), { entities: { Contact: { addFields: { at: f.ref("Organization") } } } })] })`, says: `no feature brings \\"Organization\\"` },

  // -- Clients --------------------------------------------------------------------
  { name: "a form nobody could save", code: `defineCompactClient(server, { ...phone, roles: ["guest"], screens: { Order: { list: ["total"], form: ["total"] } } })`, says: `none of this client's roles can write Order, so a form could never be saved` },
  { name: "a role the server does not have", code: `defineCompactClient(server, { ...phone, roles: ["clrek"], screens: {} })`, says: `"clerk" | "guest"`, notSays: "tenancy" },
  { name: "screens that follow from the fields", code: `defineCompactClient(server, { ...phone, roles: ["clerk"], screens: { Order: { screens: "auto" } } })` },
  { name: "a client for a role the server adds", code: `defineFeatureClient(featured, { ...phone, roles: ["seller"], features: ["contacts"], home: "Contact" })` },
  { name: "a client for a role nobody has", code: `defineFeatureClient(featured, { ...phone, roles: ["agent"], features: ["contacts"] })`, says: `"viewer"` },
  { name: "screens: a value that is no mode", code: `defineCompactApp({ app: { id: "x", name: "X", version: "1.0.0" }, tenancy: "single", screens: "automatic", entities: {}, roles: {} })`, says: `"auto"` },
];

describe("the editor says what is wrong", () => {
  const file = fileURLToPath(new URL("./type-messages-cases.ts", import.meta.url));
  const configFile = fileURLToPath(new URL("../tsconfig.json", import.meta.url));
  const { options } = ts.parseJsonConfigFileContent(ts.readConfigFile(configFile, ts.sys.readFile).config, ts.sys, fileURLToPath(new URL("..", import.meta.url)));
  const host = ts.createCompilerHost(options);
  const same = (name: string): boolean => name.replaceAll("\\", "/") === file.replaceAll("\\", "/");
  const source = PRELUDE + cases.map(({ code }) => code).join(";\n");
  const { fileExists, getSourceFile } = host;
  host.fileExists = (name) => same(name) || fileExists.call(host, name);
  host.getSourceFile = (name, target, ...rest) => (same(name) ? ts.createSourceFile(name, source, target) : getSourceFile.call(host, name, target, ...rest));
  const program = ts.createProgram([file], options, host);
  const parsed = program.getSourceFile(file);
  const messages = new Map<number, string>();
  for (const diagnostic of program.getSemanticDiagnostics(parsed)) {
    const line = parsed?.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line ?? -1;
    messages.set(line, `${messages.get(line) ?? ""}${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}\n`);
  }
  const first = PRELUDE.split("\n").length - 1;

  it("the cases themselves are set up without mistakes", () => {
    assert.deepEqual([...messages].filter(([line]) => line < first), []);
  });
  cases.forEach(({ name, says, notSays }, i) => {
    it(name, () => {
      const message = messages.get(first + i) ?? "";
      if (says === undefined) assert.equal(message, "");
      else assert.ok(message.includes(says), message === "" ? "No mistake was found." : message);
      if (notSays !== undefined) assert.ok(!message.includes(notSays), message);
    });
  });
});
