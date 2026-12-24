import type { Diagnostic } from "../../core/diagnostics.ts";
import { data, list, object, oneOf, record, text, tuple, type OptionalProps, type RequiredProps, type Shape } from "../../core/shape.ts";
import { enumsShape, fieldsShape, nameOf, newName } from "../../core/shapes.ts";
import { limitsShape, plansShape, platformShape, relationsShape } from "../level-1-spec/shapes.ts";
import { canShape, compactEntityShape, compactRolesShape, compactServerExtensionShape, extensionShape, menuShape, relatedShape, screens, securityShape } from "../level-2-compact/shapes.ts";
import type { EntityChanges, Feature, FeatureAdds, FeatureApp, FeatureChanges, FeatureClient, FeatureServer, FeatureSystem } from "./types.ts";

/** The shape of level 3: features, and what is said about the application they make up. */

const ADMIN = "Those with the role admin may do everything already: leave it out.";

const featureCanShape = object<NonNullable<Feature["can"]>>({}, { member: canShape, viewer: canShape }, { what: "what the roles may do", example: "{ member: { Deal: { read: true, write: true } } }", guesses: { admin: ADMIN, administrator: ADMIN, user: "member", editor: "member", reader: "viewer", guest: "viewer" } });
const addsShape = record(object<FeatureAdds>({}, { relations: relationsShape, related: relatedShape }, { what: "what is added to an entity", guesses: { relation: "relations", lists: "related", fields: "Fields are added by whoever puts the application together: customizeFeature(features.contacts(), { entities: { Contact: { addFields: { ... } } } })." } }), {
  what: "an object by entity",
  example: '{ Contact: { relations: { tasks: { kind: "hasMany", target: "Task", foreignKey: "contactId" } }, related: [{ relation: "tasks", columns: ["title"] }] } }',
});

const featureShape = object<Feature>(
  {
    name: { ...newName, example: '"deals"' },
    entities: record(compactEntityShape, { names: "identifier", what: "an object of entities by name", example: '{ Deal: { label: "Deal", fields: { ... } } }' }),
  },
  {
    enums: enumsShape,
    needs: list(nameOf("the name of an entity"), { example: '["Contact"]' }),
    adds: addsShape,
    can: featureCanShape,
    problems: list(data as Shape<Diagnostic>),
  },
  {
    what: "a feature",
    example: "features.contacts()",
    guesses: { id: "name", label: "name", access: "can", roles: "can", permissions: "can", requires: "needs", dependsOn: "needs", extends: "adds", contributes: "adds", relations: "Relations stand in an entity, or under adds when they start at another feature's." },
    advice: (value) =>
      typeof value === "function" ? `Call it, with parentheses: features.${value.name}().` : typeof value === "string" ? `Features are called, not named: features.${value}() for one from the catalogue, or defineFeature({ name: "${value}", entities: { ... } }).` : undefined,
  },
);

/** What `customizeFeature` takes. */
export const featureChangesShape = object<FeatureChanges>(
  {},
  {
    entities: record(
      object<EntityChanges>(
        {},
        { label: text, pluralLabel: text, labels: record(text, { example: '{ company: "Employer" }' }), addFields: fieldsShape, dropFields: list(nameOf("the name of a field"), { example: '["phone"]' }), list: screens.list, detail: screens.detail, form: screens.form, filters: screens.filters },
        { what: "the changes to an entity", guesses: { fields: "addFields", add: "addFields", drop: "dropFields", removeFields: "dropFields", remove: "dropFields", rename: "A name cannot be changed, but every text can: label, pluralLabel and labels.", columns: "list", plural: "pluralLabel", access: "Which roles may do what stands beside entities, under can." } },
      ),
      { what: "an object of changes by entity", example: '{ Contact: { dropFields: ["phone"] } }' },
    ),
    can: featureCanShape,
  },
  { what: "changes to a feature", example: '{ entities: { Contact: { dropFields: ["phone"] } } }' },
);

const appRequired: RequiredProps<FeatureServer> = {
  id: { ...nameOf("a name"), example: '"shop"' },
  name: { ...text, example: '"Shop"' },
  tenants: oneOf(["one", "many"], { example: '"one" for a single organisation, or "many" when anyone can sign up for a workspace of their own', guesses: { multi: "many", multiple: "many", multiTenant: "many", sharedSchema: "many", true: "many", single: "one", singleTenant: "one", none: "one", false: "one", 1: "one" } }),
  // Known by name in a diagnostic: `features.contacts.entities.Contact`.
  features: list(featureShape, { min: 1, by: "name", example: "[features.contacts(), features.tasks()]" }),
};
const appOptional: OptionalProps<Omit<FeatureServer, "extend">> = {
  version: nameOf("a version", '"0.1.0"'),
  signup: oneOf(["open", "closed"], { guesses: { true: "open", false: "closed", public: "open", invite: "closed", inviteOnly: "closed" } }),
  roles: compactRolesShape,
  security: securityShape,
  limits: limitsShape,
  plans: plansShape,
  locales: tuple<readonly [string, ...string[]]>(1, nameOf('a language such as "en"'), { example: '["en", "nb"]' }),
};
const GUESSES = {
  entities: 'Entities belong to a feature: defineFeature({ name: "deals", entities: { ... } }).',
  start: "home",
  navigation: "menu",
  allowSelfServiceSignup: 'signup: "open" or signup: "closed".',
  app: "The id, the name and the version stand directly here, without app around them.",
  tenancy: "tenants",
  i18n: 'Languages stand under locales: ["en", "nb"].',
  languages: "locales",
  modules: "features",
  title: "name",
} as const;

export const featureAppShape = object<FeatureApp>(appRequired, { ...appOptional, home: nameOf("the name of an entity"), menu: menuShape, extend: extensionShape }, { what: "an application of features", guesses: GUESSES });
export const featureSystemShape = object<FeatureSystem>(
  {
    server: object<FeatureServer>(appRequired, { ...appOptional, extend: compactServerExtensionShape }, { what: "a server of features", guesses: { ...GUESSES, home: "The start page belongs to a client.", menu: "The menu belongs to a client.", start: "The start page belongs to a client.", navigation: "The menu belongs to a client." } }),
    clients: record(
      object<FeatureClient>(
        {
          label: text,
          platform: platformShape,
          roles: tuple<FeatureClient["roles"]>(1, nameOf("the name of a role"), { example: '["admin", "member"]' }),
          features: tuple<readonly [string, ...string[]]>(1, nameOf("the name of a feature"), { example: '["contacts", "tasks"]' }),
        },
        { home: nameOf("the name of an entity"), menu: menuShape },
        { what: "a client", guesses: { screens: "Every feature brings its own screens; name the features.", name: "label", title: "label" } },
      ),
      { names: "identifier" },
    ),
  },
  {},
  { what: "a system" },
);
