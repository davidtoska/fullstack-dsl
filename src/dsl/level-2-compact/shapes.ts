import { boolean, choice, list, matching, object, oneOf, record, text, type OptionalProps, type Shape } from "../../core/shape.ts";
import { conditionShape, enumsShape, fieldsShape, i18nShape, nameOf, structsShape, toneShape } from "../../core/shapes.ts";
import {
  appMetadataShape,
  asyncShape,
  authSchemesShape,
  columnShape,
  detailFieldShape,
  dtosShape,
  ENTITY_GUESSES,
  errorsShape,
  FIELD_ACCESS_OPTIONS,
  formFieldShape,
  fromStates,
  fullTextShape,
  grantShape,
  grantsShape,
  hooksShape,
  indexesShape,
  invariantsShape,
  navigationShape,
  operationsShape,
  permissionsShape,
  platformShape,
  primaryKeyShape,
  relationsShape,
  rolesShape,
  routesShape,
  rowOperationsShape,
  rowPoliciesShape,
  scopesShape,
  securitySettings,
  sequencesShape,
  sortShape,
  STATE_GUESSES,
  stateMachinesShape,
  stepsShape,
  tenancyOrMode,
  traitsShape,
  TRANSITION_GUESSES,
  uiSwitches,
  viewsShape,
} from "../level-1-spec/shapes.ts";
import type { ClientExtension, CompactClient, CompactScreens, CompactServer, CompactServerEntity, CompactSystem } from "./client.ts";
import {
  SCREEN_MODES,
  type CompactApp,
  type CompactEntity,
  type CompactExtension,
  type CompactFieldAccess,
  type CompactLifecycle,
  type CompactMenuGroup,
  type CompactRelated,
  type CompactRole,
  type CompactRule,
  type CompactState,
  type CompactTransition,
  type CompactVerb,
  type SectionBreak,
} from "./types.ts";

/** The shape of level 2: what is particular to the compact form, and level 1's own shapes for the rest. */

const field = nameOf("the name of a field");

// ---------------------------------------------------------------------------
// Lifecycle and access
// ---------------------------------------------------------------------------

const lifecycleShape = object<CompactLifecycle>(
  {
    initial: { ...nameOf("a state"), example: '"open"' },
    states: record(
      object<CompactState>(
        { label: text },
        { description: text, tone: toneShape, terminal: boolean, lockFields: list(field, { example: '["amount"]' }), readOnlyRecord: boolean },
        { what: "a state", example: '{ label: "Open" }', guesses: { ...STATE_GUESSES, name: "label", title: "label" } },
      ),
      { names: "state", what: "an object of states by name", example: '{ open: { label: "Open" }, done: { label: "Done" } }' },
    ),
    transitions: record(
      object<CompactTransition>(
        { label: text, from: fromStates, to: { ...nameOf("a state"), example: '"done"' } },
        { permission: nameOf("a verb of the entity's access"), guard: conditionShape, guardMessage: text, input: fieldsShape, inputDto: nameOf("the name of a DTO"), requireReason: boolean, confirm: text, tone: toneShape, effects: stepsShape },
        { what: "a transition", example: '{ label: "Finish", from: "open", to: "done" }', guesses: { ...TRANSITION_GUESSES, name: "label", title: "label", fields: "input", verb: "permission" } },
      ),
      { names: "identifier", what: "an object of transitions by action", example: '{ finish: { label: "Finish", from: "open", to: "done" } }' },
    ),
  },
  { field },
  { what: "a lifecycle", example: '{ initial: "open", states: { ... }, transitions: { ... } }', guesses: { start: "initial", initialState: "initial", stateField: "field", actions: "transitions" } },
);

const verbAdvice = (value: unknown): string =>
  value === false || value === null
    ? "What cannot be done is left out: remove the verb."
    : 'true, a list of how far it can reach such as ["own", "all"], or another verb\'s permission such as "Project.write".';
const verbShape: Shape<CompactVerb> = choice(
  [
    oneOf([true], { advice: verbAdvice }),
    scopesShape,
    matching<`${string}.${string}`>(/^[^.]+\.[^.]+$/, { what: "a verb", advice: verbAdvice }),
    object<Exclude<CompactVerb, true | string | readonly unknown[]>>({}, { scopes: scopesShape, description: text, sensitive: boolean, requireDualApproval: boolean }, { what: "a verb" }),
  ],
  { what: "a verb", advice: verbAdvice },
);
const accessShape = record(verbShape, { names: "identifier", what: "an object of verbs", example: "{ read: true, write: true }" });

const fieldAccessShape = record(
  object<CompactFieldAccess>({}, { read: nameOf("a verb of the entity's access"), write: nameOf("a verb of the entity's access") }, { ...FIELD_ACCESS_OPTIONS, example: '{ read: "triage", write: "triage" }' }),
  { what: "an object by field", example: '{ hours: { read: "triage", write: "triage" } }' },
);

// ---------------------------------------------------------------------------
// Entity
// ---------------------------------------------------------------------------

const sectionShape = object<SectionBreak>({ section: text }, { description: text }, { what: "a section", example: '{ section: "Details" }' });
export const columnsShape = list(choice([field, columnShape], { what: "the name of a field, or a column", example: '"title", or { field: "title", label: "Title" }' }), { example: '["title", "status"]' });
const SECTION_ADVICE = { title: 'A section starts with an entry of its own: ["title", { section: "Details" }, "description"].', fields: 'A section starts with an entry of its own: ["title", { section: "Details" }, "description"].' } as const;

export const relatedShape = list(object<CompactRelated>({ relation: { ...nameOf("the name of a relation"), example: '"tasks"' }, columns: columnsShape }, { title: text }, { what: "a related list", example: '{ relation: "tasks", columns: ["title", "status"] }', guesses: { fields: "columns", list: "columns", name: "relation", label: "title" } }), {
  example: '[{ relation: "tasks", columns: ["title", "status"] }]',
});
const screenMode = oneOf(SCREEN_MODES, { guesses: { true: "auto", automatic: "auto", all: "auto", default: "auto", none: "written", manual: "written", false: "written" } });
/** Exported for the level above, which lets a feature be changed part by part. */
export const screens = {
  screens: screenMode,
  path: nameOf("an address", '"/tasks"'),
  list: columnsShape,
  filters: list(field, { example: '["status"]' }),
  empty: object({ title: text }, { description: text }, { what: "what an empty list says", example: '{ title: "No tasks yet" }' }),
  detail: list(choice([field, { ...detailFieldShape, guesses: { ...detailFieldShape.guesses, ...SECTION_ADVICE } }, sectionShape], { what: "the name of a field, or { section }", example: '"title"' }), { example: '["title", { section: "Details" }, "description"]' }),
  subtitle: field,
  summary: list(field, { example: '["amount"]' }),
  related: relatedShape,
  form: list(choice([field, { ...formFieldShape, guesses: { ...formFieldShape.guesses, ...SECTION_ADVICE } }, sectionShape], { what: "the name of a field, or { section }", example: '"title"' }), { example: '["title", "description"]' }),
  newLabel: text,
  menu: boolean,
} satisfies OptionalProps<CompactScreens>;
const dataAndAccess: OptionalProps<CompactServerEntity> = {
  pluralLabel: text,
  description: text,
  primaryKey: primaryKeyShape,
  traits: traitsShape,
  relations: relationsShape,
  indexes: indexesShape,
  fullText: fullTextShape,
  invariants: invariantsShape,
  sequences: sequencesShape,
  displayField: field,
  lifecycle: lifecycleShape,
  access: accessShape,
  fieldAccess: fieldAccessShape,
  scope: object({}, { owner: field, team: field, department: field }, { what: "the scope fields", example: '{ owner: "assigneeId" }' }),
  rules: list(object<CompactRule>({ on: { ...rowOperationsShape, min: 1 } as typeof rowOperationsShape, rule: conditionShape }, {}, { what: "a rule", example: '{ on: ["read"], rule: e.eq(e.field("confidential"), e.lit(false)) }', guesses: { operations: "on", condition: "rule", when: "rule" } })),
  resource: nameOf("a name"),
  create: boolean,
  update: boolean,
  beforeSave: stepsShape,
  afterSave: stepsShape,
  sort: sortShape,
};
const SCREEN_GUESSES = { columns: "list", table: "list", fieldsInList: "list", details: "detail", page: "detail", summaryMetrics: "summary", emptyState: "empty", route: "path", url: "path" } as const;
const GUESSES = {
  ...ENTITY_GUESSES,
  permissions: "access",
  acl: "access",
  policies: "rules",
  rowPolicies: "rules",
  states: "The states stand under lifecycle.states.",
  transitions: "The transitions stand under lifecycle.transitions.",
  stateMachine: "lifecycle",
  workflow: "lifecycle",
  defaultSort: "sort",
  orderBy: "sort",
  sortBy: "sort",
  kind: "An entity at this level is a plain object: leave kind out, and defineEntity with it.",
} as const;

export const compactEntityShape = object<CompactEntity>({ label: text, fields: fieldsShape }, { ...dataAndAccess, ...screens }, { what: "an entity", example: '{ label: "Task", fields: { ... }, access: { read: true, write: true }, list: ["title"] }', guesses: { ...GUESSES, ...SCREEN_GUESSES } });

const inClient = Object.fromEntries([...Object.keys(screens), ...Object.keys(SCREEN_GUESSES)].map((part) => [part, "What is shown belongs to a client: clients: { desk: { screens: { ... } } }."]));
const serverEntityShape = object<CompactServerEntity>({ label: text, fields: fieldsShape }, dataAndAccess, { what: "an entity of a server", example: '{ label: "Task", fields: { ... }, access: { read: true } }', guesses: { ...GUESSES, ...inClient } });

// ---------------------------------------------------------------------------
// Application
// ---------------------------------------------------------------------------

const CAN_EXAMPLE = '{ Task: { read: true, write: "own" } }';
export const canShape = record(record(grantShape, { what: "an object of verbs", example: '{ read: true, write: "own" }' }), { what: "an object by entity", example: CAN_EXAMPLE });
export const compactRolesShape = record(
  object<CompactRole>({ label: text }, { description: text, admin: boolean, can: canShape, grants: grantsShape }, { what: "a role", example: `{ label: "Member", can: ${CAN_EXAMPLE} }`, guesses: { isAdmin: "admin", permissions: "can", access: "can", name: "label", title: "label" } }),
  { names: "identifier", what: "an object of roles by name", example: `{ admin: { label: "Administrator", admin: true }, member: { label: "Member", can: ${CAN_EXAMPLE} } }` },
);

const clientExtension: OptionalProps<Pick<CompactExtension, ClientExtension>> = { routes: routesShape, views: viewsShape, navigation: navigationShape };
const serverExtension: OptionalProps<Omit<CompactExtension, ClientExtension>> = {
  dtos: dtosShape,
  stateMachines: stateMachinesShape,
  hooks: hooksShape,
  errors: errorsShape,
  operations: operationsShape,
  async: asyncShape,
  permissions: permissionsShape,
  rowPolicies: rowPoliciesShape,
};
const EXTEND = { what: "extend", guesses: { jobs: "Jobs stand under extend.async.jobs.", events: "Events stand under extend.async.events.", schedules: "Schedules stand under extend.async.schedules.", menu: "navigation" } } as const;
export const extensionShape = object<CompactExtension>({}, { ...serverExtension, ...clientExtension }, EXTEND);
const serverExtensionShape = object<Omit<CompactExtension, ClientExtension>>({}, serverExtension, EXTEND);
/** The same for the level above, which names the type by the server it is part of. */
export const compactServerExtensionShape: Shape<NonNullable<CompactServer["extend"]>> = serverExtensionShape;

export const menuShape = list(choice([nameOf("the name of an entity"), object<CompactMenuGroup>({ items: list(nameOf("the name of an entity"), { example: '["Task"]' }) }, { label: text }, { what: "a menu group", example: '{ label: "Work", items: ["Task"] }' })], { what: "the name of an entity, or a group" }), { example: '["Task", "Project"]' });
const uiShape = object<NonNullable<CompactApp["ui"]>>({}, uiSwitches, { what: "ui", guesses: { views: "Views of your own stand under extend.views.", routes: "Routes of your own stand under extend.routes.", navigation: "The menu stands under menu." } });

const inExtend = Object.fromEntries(["dtos", "stateMachines", "hooks", "errors", "operations", "async", "permissions", "rowPolicies", "routes", "views"].map((part) => [part, `This level writes ${part} for you. What you add yourself stands under extend.${part}.`]));
const APP_GUESSES = {
  ...inExtend,
  id: 'The application is named under app: { id: "shop", name: "Shop", version: "0.1.0" }.',
  name: 'The application is named under app: { id: "shop", name: "Shop", version: "0.1.0" }.',
  version: 'The application is named under app: { id: "shop", name: "Shop", version: "0.1.0" }.',
  navigation: "menu",
  nav: "menu",
  start: "home",
  defaultRoute: "home",
  tenants: "tenancy",
  locales: 'Languages stand under i18n: { defaultLocale: "en", supportedLocales: ["en", "nb"] }.',
  authSchemes: "auth",
  features: "Features belong to level 3: defineFeatureApp.",
  extends: "extend",
} as const;

const serverRequired = { app: appMetadataShape, tenancy: { ...tenancyOrMode, example: '"single", or "sharedSchema" to keep many tenants apart' } as typeof tenancyOrMode, roles: compactRolesShape };
export const securityShape = object<NonNullable<CompactApp["security"]>>({}, securitySettings, { what: "security", guesses: { tenancy: "Tenancy stands beside security, not in it.", roles: "Roles stand beside security, not in it.", authSchemes: "How people sign in stands under auth, beside security.", permissions: "Permissions follow from each entity's access." } });
const settings = {
  i18n: i18nShape,
  auth: authSchemesShape,
  security: securityShape,
  enums: enumsShape,
  structs: structsShape,
};

export const compactAppShape = object<CompactApp>(
  { ...serverRequired, entities: record(compactEntityShape, { names: "identifier", what: "an object of entities by name", example: '{ Task: { label: "Task", fields: { ... } } }' }) },
  { ...settings, screens: screenMode, home: nameOf("the name of an entity"), menu: menuShape, ui: uiShape, extend: extensionShape },
  { what: "an application in the compact form", guesses: APP_GUESSES },
);

const compactServerShape = object<CompactServer>(
  { ...serverRequired, entities: record(serverEntityShape, { names: "identifier", what: "an object of entities by name", example: '{ Task: { label: "Task", fields: { ... } } }' }) },
  { ...settings, extend: serverExtensionShape },
  { what: "a server", guesses: { ...APP_GUESSES, screens: "Screens belong to a client: clients: { desk: { screens: { Task: { screens: \"auto\" } } } }.", home: "The start page belongs to a client.", menu: "The menu belongs to a client.", ui: "The user interface belongs to a client." } },
);
const compactClientShape = object<CompactClient>(
  {
    label: text,
    platform: platformShape,
    roles: rolesShape,
    screens: record(object<CompactScreens>({}, screens, { what: "the screens of an entity", example: '{ list: ["title"] }', guesses: { ...SCREEN_GUESSES, sort: "The order belongs to the server's entity." } }), { what: "an object of screens by entity", example: '{ Task: { list: ["title"], form: ["title"] } }' }),
  },
  { description: text, home: nameOf("the name of an entity"), menu: menuShape, ui: uiShape, extend: object<NonNullable<CompactClient["extend"]>>({}, clientExtension, EXTEND) },
  { what: "a client", guesses: { entities: "screens", views: "screens", name: "label", title: "label" } },
);
export const compactSystemShape = object<CompactSystem>({ server: compactServerShape, clients: record(compactClientShape, { names: "identifier" }) }, {}, { what: "a system" });
