import { atLeastOne, boolean, choice, lazy, list, number, object, oneOf, record, string, text, tuple, variants, type OptionalProps, type RequiredProps, type Shape } from "../../core/shape.ts";
import { conditionShape, enumsShape, exprShape, fieldShape, fieldsShape, i18nShape, nameOf, newName, structsShape, textExprShape, toneShape, valuesShape } from "../../core/shapes.ts";
import { DELETE_BEHAVIORS } from "../../core/types.ts";
import {
  ERROR_CATEGORIES,
  type AuthRequirement,
  type DomainErrorDef,
  type InboundWebhookDef,
  type OperationDef,
  type PaginationConfig,
  type QueryOperationDef,
  type RateLimitDef,
  type ResourceOperationDef,
  type TransportHint,
} from "./api.ts";
import type { AppMetadata, AppSpec } from "./app.ts";
import { EXTERNAL_PORT_KINDS, type AsyncConfig, type DomainEventDef, type EmailTemplateDef, type ExternalPortDef, type JobDef, type RetryPolicy, type ScheduleDef } from "./async.ts";
import { CLIENT_PLATFORMS, type ClientSpec, type ServerSpec, type SystemSpec } from "./client.ts";
import { DTO_DIRECTIONS, type DtoDef, type ProjectedDtoDef } from "./dto.ts";
import { ENTITY_TRAITS, RELATION_KINDS, type EntityDef, type FullTextIndexDef, type IndexDef, type InvariantDef, type PrimaryKeyStrategy, type RelationDef, type SequenceDef } from "./entity.ts";
import type { CustomHookDef, EffectStep, StateDef, StateMachineDef, TransitionDef } from "./logic.ts";
import {
  ACCESS_SCOPES,
  ROW_POLICY_OPERATIONS,
  TENANCY_MODES,
  type AuthScheme,
  type FieldAccessDef,
  type PermissionDef,
  type PlanLimitDef,
  type RoleDef,
  type RowPolicyDef,
  type SecurityConfig,
  type TenancyConfig,
} from "./security.ts";
import {
  FIELD_PRESENTATIONS,
  type ActionTarget,
  type ActionTriggerDef,
  type ColumnDef,
  type DashboardWidgetDef,
  type DetailSectionDef,
  type FilterControlDef,
  type FormFieldLayoutDef,
  type FormSectionDef,
  type NavGroupDef,
  type NavItemDef,
  type RouteDef,
  type UiConfig,
  type ViewDef,
} from "./view.ts";

/** The shape of level 1, section by section. The levels above are described with the same parts. */

const names = (example: string): Shape<readonly string[]> => list(nameOf("a name"), { example });

// ---------------------------------------------------------------------------
// Entities
// ---------------------------------------------------------------------------

export const traitsShape = list(
  oneOf(ENTITY_TRAITS, { guesses: { softDelete: "archivable", softDeletes: "archivable", archived: "archivable", audited: "auditable", audit: "auditable", version: "versioned", optimisticLock: "versioned", tenant: "tenantScoped", global: "sharedAcrossTenants", sortable: "ordered", createdAt: "timestamps" } }),
  { example: '["timestamps", "versioned"]' },
);
export const sortShape = object<NonNullable<ResourceOperationDef["defaultSort"]>>(
  { field: nameOf("the name of a field"), direction: oneOf(["asc", "desc"], { guesses: { ascending: "asc", descending: "desc" } }) },
  {},
  { what: "a sort order", example: '{ field: "name", direction: "asc" }', guesses: { by: "field", order: "direction", dir: "direction" } },
);
export const primaryKeyShape: Shape<PrimaryKeyStrategy> = variants<PrimaryKeyStrategy, "kind">(
  "kind",
  {
    uuidv7: object({}, {}),
    autoincrement: object({}, {}),
    natural: object({ field: nameOf("the name of a field") }, {}),
    composite: object({ fields: tuple<readonly [string, string, ...string[]]>(2, nameOf("the name of a field")) }, {}),
  },
  { what: "a primary key", example: '{ kind: "uuidv7" }, or { kind: "natural", field: "code" }', guesses: { uuid: "uuidv7", serial: "autoincrement", auto: "autoincrement" } },
);
export const relationsShape = record(
  object<RelationDef>(
    {
      kind: oneOf(RELATION_KINDS, { guesses: { oneToMany: "hasMany", manyToOne: "belongsTo", oneToOne: "hasOne", many: "hasMany", one: "belongsTo" } }),
      target: nameOf("the name of an entity"),
      foreignKey: { ...nameOf("the name of the field that holds the key"), example: '"projectId"' },
    },
    { through: nameOf("the name of an entity"), targetKey: nameOf("the name of a field"), inverse: nameOf("the name of a relation"), onDelete: oneOf(DELETE_BEHAVIORS), ownedByParent: boolean, label: text },
    { what: "a relation", example: '{ kind: "hasMany", target: "Task", foreignKey: "projectId" }', guesses: { type: "kind", entity: "target", to: "target", field: "foreignKey", key: "foreignKey" } },
  ),
  { names: "identifier", what: "an object of relations by name", example: '{ tasks: { kind: "hasMany", target: "Task", foreignKey: "projectId" } }' },
);
export const indexesShape = list(
  object<IndexDef>({ fields: atLeastOne(nameOf("the name of a field"), { example: '["name"]' }) }, { name: newName, unique: boolean, where: conditionShape }, { what: "an index", example: '{ fields: ["name"], unique: true }', guesses: { columns: "fields", field: "fields" } }),
);
export const fullTextShape = list(object<FullTextIndexDef>({ name: newName, fields: atLeastOne(nameOf("the name of a field"), { example: '["name"]' }) }, {}, { what: "a full-text index", example: '{ name: "taskSearch", fields: ["title"] }' }));
export const invariantsShape = list(
  object<InvariantDef>(
    { code: { ...nameOf("a code"), example: '"END_BEFORE_START"' }, rule: conditionShape, message: text },
    { targetField: nameOf("the name of a field") },
    { what: "an invariant", example: '{ code: "END_BEFORE_START", rule: e.gt(e.field("endsAt"), e.field("startsAt")), message: "It must end after it starts." }', guesses: { condition: "rule", expr: "rule", name: "code", field: "targetField" } },
  ),
);
export const sequencesShape = list(
  object<SequenceDef>(
    { field: nameOf("the name of a field"), prefix: { ...string(), example: '"INV"' }, padding: { ...number, example: "4" } },
    { resetPeriod: oneOf(["never", "yearly", "monthly"]) },
    { what: "a sequence", example: '{ field: "number", prefix: "INV", padding: 4 }', guesses: { digits: "padding", length: "padding", reset: "resetPeriod" } },
  ),
);
/** Wrong guesses about an entity that hold on every level. */
export const ENTITY_GUESSES = { plural: "pluralLabel", name: "label", title: "label", validations: "invariants", constraints: "invariants", checks: "invariants", key: "primaryKey", search: "Mark the fields searchable: true, or give the entity a fullText index." } as const;

const entityShape: Shape<EntityDef> = object<EntityDef>(
  { kind: oneOf(["entity"]), label: text, fields: fieldsShape },
  {
    pluralLabel: text,
    description: text,
    primaryKey: primaryKeyShape,
    traits: traitsShape,
    relations: relationsShape,
    indexes: indexesShape,
    fullText: fullTextShape,
    invariants: invariantsShape,
    sequences: sequencesShape,
    stateMachine: nameOf("the name of a state machine"),
    stateField: nameOf("the name of a field"),
    displayField: nameOf("the name of a field"),
  },
  { what: "an entity", is: "kind", example: 'defineEntity({ label: "Task", fields: { ... } })', guesses: ENTITY_GUESSES },
);

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------

const dtoDirection = oneOf(DTO_DIRECTIONS, { guesses: { output: "read", out: "read", input: "write", in: "write", both: "bidirectional" } });
const dtoShape: Shape<DtoDef> = variants<DtoDef, "kind">(
  "kind",
  {
    projectedDto: object<Omit<ProjectedDtoDef, "kind">>(
      { sourceEntity: nameOf("the name of an entity"), direction: dtoDirection },
      {
        description: text,
        pick: names('["name"]'),
        omit: names('["name"]'),
        includeMeta: choice([boolean, list(oneOf(["id", "version", "status", "ownerId", "position", "timestamps", "archived"]))]) as Shape<NonNullable<ProjectedDtoDef["includeMeta"]>>,
        rename: record(newName),
        include: record(object({ dto: nameOf("the name of a DTO") }, { maxItems: number }, { what: "an included relation", example: '{ dto: "TaskRead" }' })),
        computed: record(object({ field: fieldShape, expr: exprShape }, {}, { what: "a computed field" }), { names: "identifier" }),
        extraFields: fieldsShape,
        requireVersion: boolean,
      },
      { what: "a projected DTO", guesses: { entity: "sourceEntity", source: "sourceEntity", fields: "pick" } },
    ),
    standaloneDto: object({ direction: dtoDirection, fields: fieldsShape }, { description: text }, { what: "a DTO" }),
  },
  { what: "a DTO", example: 'dto.fromEntity({ sourceEntity: "Task", direction: "read" }), or dto.define({ direction: "write", fields: { ... } })', advice: () => 'Make it with dto.fromEntity({ sourceEntity: "Task", direction: "read" }) or dto.define({ direction: "write", fields: { ... } }).' },
);
export const dtosShape = record(dtoShape, { names: "identifier" });

// ---------------------------------------------------------------------------
// Logic
// ---------------------------------------------------------------------------

const steps: Shape<readonly EffectStep[]> = lazy(() => stepsShape);
const effectStepShape: Shape<EffectStep> = variants<EffectStep, "kind">(
  "kind",
  {
    assert: object({ condition: conditionShape, errorCode: nameOf("an error code"), message: text }, { httpCategory: oneOf(["validation", "conflict", "forbidden", "domainRule"]) }),
    load: object({ as: newName, entity: nameOf("the name of an entity"), by: valuesShape }, { required: boolean }),
    setFields: object({ target: nameOf('"self", or what an earlier step loaded'), values: valuesShape }, {}),
    createEntity: object({ entity: nameOf("the name of an entity"), values: valuesShape }, { as: newName }),
    updateEntity: object({ entity: nameOf("the name of an entity"), id: exprShape, values: valuesShape }, {}),
    deleteEntity: object({ entity: nameOf("the name of an entity"), id: exprShape }, {}),
    emitEvent: object({ event: nameOf("the name of an event"), payload: valuesShape }, {}),
    enqueueJob: object({ job: nameOf("the name of a job"), payload: valuesShape }, { dedupKey: textExprShape, delaySeconds: number }),
    notify: object({ recipient: exprShape, tone: toneShape, title: text }, { body: textExprShape, entityRef: object({ entity: nameOf("the name of an entity"), id: exprShape }, {}) }),
    queueEmail: object({ to: textExprShape, template: nameOf("the name of an email template"), variables: valuesShape }, {}),
    queueWebhook: object({ event: nameOf("the name of an event"), payload: valuesShape }, {}),
    audit: object({ action: nameOf("a name"), summary: textExprShape }, {}),
    callHook: object({ hook: nameOf("the name of a hook"), input: valuesShape }, { outputAs: newName }),
    branch: object({ condition: conditionShape, then: steps }, { else: steps }),
  },
  {
    what: "a step",
    example: '{ kind: "setFields", target: "self", values: { closedAt: e.ctx.now } }',
    advice: () => 'A step is an object with a kind, for example { kind: "setFields", target: "self", values: { closedAt: e.ctx.now } }.',
    guesses: { setField: "setFields", set: "setFields", update: "updateEntity", create: "createEntity", delete: "deleteEntity", sendEmail: "queueEmail", email: "queueEmail", emit: "emitEvent", webhook: "queueWebhook", if: "branch", hook: "callHook", log: "audit", notification: "notify" },
  },
);
export const stepsShape: Shape<readonly EffectStep[]> = list(effectStepShape);

export const STATE_GUESSES = { final: "terminal", color: "tone", locked: "lockFields", readOnly: "readOnlyRecord" } as const;
export const TRANSITION_GUESSES = { when: "guard", condition: "guard", target: "to", source: "from", steps: "effects", reason: "requireReason" } as const;
export const fromStates: Shape<string | readonly string[]> = choice([nameOf("a state"), list(nameOf("a state"), { min: 1 })], { what: "a state, or a list of states", example: '"open", or ["open", "waiting"]' });

export const stateMachinesShape = record(
  object<StateMachineDef>(
    {
      kind: oneOf(["stateMachine"]),
      entity: nameOf("the name of an entity"),
      initial: nameOf("a state"),
      states: list(
        object<StateDef>(
          { name: string({ name: "state", what: "a name" }), label: text },
          { description: text, tone: toneShape, terminal: boolean, lockFields: names('["amount"]'), readOnlyRecord: boolean },
          { what: "a state", example: '{ name: "open", label: "Open" }', guesses: STATE_GUESSES },
        ),
        { example: '[{ name: "open", label: "Open" }]' },
      ),
      transitions: list(
        object<TransitionDef>(
          { action: newName, label: text, from: fromStates, to: nameOf("a state") },
          { permission: nameOf("the name of a permission"), guard: conditionShape, guardMessage: text, inputDto: nameOf("the name of a DTO"), requireReason: boolean, confirm: text, tone: toneShape, effects: stepsShape },
          { what: "a transition", example: '{ action: "close", label: "Close", from: "open", to: "closed" }', guesses: { ...TRANSITION_GUESSES, name: "action" } },
        ),
        { example: '[{ action: "close", label: "Close", from: "open", to: "closed" }]' },
      ),
    },
    {},
    { what: "a state machine", is: "kind", example: 'defineStateMachine({ entity: "Task", initial: "open", states: [...], transitions: [...] })' },
  ),
  { names: "identifier" },
);

export const hooksShape = record(
  object<CustomHookDef>(
    { kind: oneOf(["customHook"]), description: text, mode: oneOf(["pure", "transactional", "externalIo"]), input: fieldsShape, output: fieldsShape },
    { portName: string({ filled: true }) },
    { what: "a hook", is: "kind", example: 'defineHook({ description: "...", mode: "pure", input: {}, output: {} })' },
  ),
  { names: "identifier" },
);

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

export const errorsShape = record(
  object<DomainErrorDef>({ code: nameOf("an error code"), category: oneOf(ERROR_CATEGORIES), message: text }, { retryable: boolean }, { what: "an error", example: '{ code: "OVERLAP", category: "conflict", message: "The times overlap." }' }),
  { names: "identifier" },
);

const authShape: Shape<AuthRequirement> = variants<AuthRequirement, "kind">(
  "kind",
  {
    public: object({}, {}),
    authenticated: object({}, {}),
    permission: object({ permission: nameOf("the name of a permission") }, { featureFlag: nameOf("the name of a feature") }),
    expression: object({ rule: conditionShape }, {}),
  },
  { what: "an access requirement", example: '{ kind: "permission", permission: "task.read" }', guesses: { anonymous: "public", none: "public", role: "expression", user: "authenticated" } },
);
const transportShape = object<TransportHint>(
  {},
  {
    http: object({ method: oneOf(["GET", "POST", "PUT", "PATCH", "DELETE"], { guesses: { FETCH: "GET" } }), path: nameOf("an address", '"/api/tasks"') }, {}),
    graphql: object({ fieldName: nameOf("a name") }, {}),
  },
);
const paginationShape = object<PaginationConfig>({ style: oneOf(["cursor", "offset"]), defaultPageSize: number, maxPageSize: number }, {}, { what: "pagination", example: '{ style: "cursor", defaultPageSize: 25, maxPageSize: 100 }' });
const rateLimitShape = object<RateLimitDef>({ requestsPerMinute: number, keyBy: oneOf(["ip", "actor", "tenant", "apiKey"]) }, { burst: number });

const operationShape: Shape<OperationDef> = variants<OperationDef, "kind">(
  "kind",
  {
    query: object<Omit<QueryOperationDef, "kind">>(
      { auth: authShape, outputDto: nameOf("the name of a DTO"), cardinality: oneOf(["one", "list", "paged"], { guesses: { many: "list", single: "one" } }) },
      {
        description: text,
        entity: nameOf("the name of an entity"),
        params: fieldsShape,
        pagination: paginationShape,
        filterableFields: names('["status"]'),
        sortableFields: names('["name"]'),
        defaultSort: sortShape,
        searchable: boolean,
        defaultWhere: conditionShape,
        cacheTtlSeconds: number,
        cacheTags: names('["tasks"]'),
        transport: transportShape,
      },
      { what: "a query", guesses: { where: "defaultWhere", filter: "defaultWhere", input: "params", output: "outputDto", sort: "defaultSort" } },
    ),
    command: object(
      { auth: authShape, steps: stepsShape },
      {
        description: text,
        entity: nameOf("the name of an entity"),
        inputDto: nameOf("the name of a DTO"),
        params: fieldsShape,
        outputDto: nameOf("the name of a DTO"),
        idempotent: boolean,
        optimisticLock: boolean,
        transactional: boolean,
        errors: names('["OVERLAP"]'),
        invalidates: names('["tasks"]'),
        rateLimit: rateLimitShape,
        transport: transportShape,
      },
      { what: "a command", guesses: { effects: "steps", input: "inputDto", output: "outputDto" } },
    ),
    resource: object<Omit<ResourceOperationDef, "kind">>(
      { entity: nameOf("the name of an entity"), readPermission: nameOf("the name of a permission"), writePermission: nameOf("the name of a permission"), listDto: nameOf("the name of a DTO"), detailDto: nameOf("the name of a DTO") },
      {
        description: text,
        basePath: nameOf("an address", '"/api/tasks"'),
        deletePermission: nameOf("the name of a permission"),
        createDto: nameOf("the name of a DTO"),
        updateDto: nameOf("the name of a DTO"),
        pagination: paginationShape,
        defaultSort: sortShape,
        enableCreate: boolean,
        enableUpdate: boolean,
        enableArchive: boolean,
        enableDelete: boolean,
        enableTransitions: boolean,
        enableHistory: boolean,
        enableCsvExport: boolean,
        enableCsvImport: boolean,
        beforeSave: stepsShape,
        afterSave: stepsShape,
      },
      { what: "a resource" },
    ),
    stream: object({ auth: authShape, topics: names('["Task"]'), outputDto: nameOf("the name of a DTO") }, { description: text, delivery: oneOf(["sse", "websocket", "cursorPoll"]), transport: transportShape }, { what: "a stream" }),
    upload: object({ auth: authShape, acceptMimeTypes: names('["application/pdf"]'), maxSizeBytes: number, outputDto: nameOf("the name of a DTO") }, { description: text, attachToEntity: nameOf("the name of an entity"), transport: transportShape }, { what: "an upload" }),
    webhook: object(
      {
        provider: nameOf("the name of a service"),
        verification: variants<InboundWebhookDef["verification"], "kind">("kind", {
          hmacSha256: object({ header: nameOf("the name of a header"), secretEnv: nameOf("the name of an environment variable") }, { timestampToleranceSeconds: number }),
          customHook: object({ hook: nameOf("the name of a hook") }, {}),
        }),
        eventIdPath: nameOf("where the event's id is found"),
        inputDto: nameOf("the name of a DTO"),
        steps: stepsShape,
      },
      { description: text, transport: transportShape },
      { what: "a webhook" },
    ),
  },
  { what: "an operation", guesses: { crud: "resource", mutation: "command", action: "command", subscription: "stream", read: "query" } },
);
export const operationsShape = record(operationShape, { names: "identifier" });

// ---------------------------------------------------------------------------
// Security
// ---------------------------------------------------------------------------

const SCOPE_GUESSES = { mine: "own", owner: "own", self: "own", everyone: "all", any: "all", everything: "all" } as const;
export const scopesShape = list(oneOf(ACCESS_SCOPES, { guesses: SCOPE_GUESSES }), { example: '["own", "all"]' });
/** What a role is granted: a reach, or simply `true`. */
export const grantShape = oneOf([...ACCESS_SCOPES, true], { what: "true, or how far the grant reaches", example: "true", guesses: { ...SCOPE_GUESSES, false: "What a role is not given it cannot do: leave it out." } });

export const authSchemesShape: Shape<readonly AuthScheme[]> = list(
  variants<AuthScheme, "kind">(
    "kind",
    {
      sessionCookie: object({ ttlMinutes: { ...number, example: "720" } }, { cookieName: string({ filled: true }), sameSite: oneOf(["strict", "lax"]), requireMfaForAdmins: boolean }),
      bearerJwt: object({ accessTokenMinutes: { ...number, example: "15" } }, { issuer: string(), audience: string(), refreshTokenDays: number }),
      apiKey: object({ scopedPermissions: boolean }, { headerName: string({ filled: true }), prefix: string() }),
      oidc: object({ providerName: nameOf("the name of a provider") }, { allowJitProvisioning: boolean }),
    },
    { what: "a way to sign in", example: '{ kind: "sessionCookie", ttlMinutes: 720 }', guesses: { password: "sessionCookie", cookie: "sessionCookie", session: "sessionCookie", jwt: "bearerJwt", bearer: "bearerJwt", token: "bearerJwt", oauth: "oidc", sso: "oidc" } },
  ),
  { example: '[{ kind: "sessionCookie", ttlMinutes: 720 }]' },
);

const modeShape = oneOf(TENANCY_MODES, { guesses: { multi: "sharedSchema", many: "sharedSchema", multiTenant: "sharedSchema", shared: "sharedSchema", one: "single", none: "single", database: "databasePerTenant", isolated: "databasePerTenant" } });
export const limitsShape = record(
  variants<PlanLimitDef, "counts">(
    "counts",
    { users: object({}, { label: text }), rows: object({ entity: nameOf("the name of an entity") }, { per: oneOf(["month"]), label: text }) },
    { what: "a limit", example: '{ counts: "rows", entity: "Task" }', guesses: { members: "users", seats: "users", records: "rows", entities: "rows" } },
  ),
  { names: "identifier" },
);
export const plansShape = list(object<NonNullable<TenancyConfig["plans"]>[number]>({ key: nameOf("a name"), label: text }, { limits: record(number), features: names('["export"]') }, { what: "a plan", example: '{ key: "free", label: "Free" }', guesses: { name: "key", id: "key" } }));
export const tenancyShape = object<TenancyConfig>(
  { mode: modeShape },
  { allowSelfServiceSignup: boolean, limits: limitsShape, plans: plansShape },
  { what: "tenancy", example: '{ mode: "sharedSchema" }', guesses: { signup: "allowSelfServiceSignup", selfServiceSignup: "allowSelfServiceSignup" } },
);
export const tenancyOrMode = choice([modeShape, tenancyShape], { what: "how tenants are kept apart", example: '"single", or "sharedSchema"' });

export const permissionsShape = record(object<PermissionDef>({ description: text }, { scopes: scopesShape, sensitive: boolean, requireDualApproval: boolean }, { what: "a permission", example: '{ description: "Read tasks" }', guesses: { label: "description" } }), {
  names: "dotted",
  example: '{ "task.read": { description: "Read tasks" } }',
});
export const grantsShape = record(grantShape, { example: '{ "task.read": true }' });

export const rowOperationsShape = list(
  oneOf(ROW_POLICY_OPERATIONS, { guesses: { view: "read", list: "read", get: "read", select: "read", write: "Name what is written: create, update or both.", edit: "update", change: "update", insert: "create", add: "create", remove: "delete", archive: "delete" } }),
  { example: '["read"]' },
);
export const rowPoliciesShape = list(
  object<RowPolicyDef>(
    { entity: nameOf("the name of an entity"), operations: rowOperationsShape },
    { scopeMapping: object({}, { ownerField: nameOf("the name of a field"), teamField: nameOf("the name of a field"), departmentField: nameOf("the name of a field"), tenantField: nameOf("the name of a field") }), rule: conditionShape },
    { what: "a row policy", example: '{ entity: "Task", operations: ["read"], rule: ... }', guesses: { on: "operations", condition: "rule" } },
  ),
);

export const FIELD_ACCESS_OPTIONS = { some: ["read", "write"], what: "the access of a field", guesses: { view: "read", see: "read", edit: "write", update: "write" } } as const;
const passwordPolicy = object<NonNullable<SecurityConfig["passwordPolicy"]>>({ minLength: number }, { requireMfa: boolean }, { what: "a password policy", example: "{ minLength: 12 }" });
const audit = object<NonNullable<SecurityConfig["audit"]>>({ enabled: boolean }, { immutableLog: boolean, retentionDays: number, redactPrivacyLevels: list(oneOf(["pii", "sensitive", "secret"])) }, { what: "the audit log", example: "{ enabled: true }" });
const defaultRateLimit = object<NonNullable<SecurityConfig["defaultRateLimit"]>>({ requestsPerMinute: number }, { burst: number }, { what: "a rate limit", example: "{ requestsPerMinute: 600 }" });
/** The settings level 2 takes as they are. */
export const securitySettings = { passwordPolicy, audit, defaultRateLimit } as const;

const securityShape = object<SecurityConfig>(
  {
    authSchemes: authSchemesShape,
    tenancy: tenancyShape,
    permissions: permissionsShape,
    roles: record(
      object<RoleDef>({ label: text, grants: grantsShape }, { description: text, isAdmin: boolean }, { what: "a role", example: '{ label: "Member", grants: { "task.read": true } }', guesses: { admin: "isAdmin", permissions: "grants", can: "grants" } }),
      { names: "identifier" },
    ),
  },
  {
    rowPolicies: rowPoliciesShape,
    fieldAccess: record(record(object<FieldAccessDef>({}, { read: nameOf("the name of a permission"), write: nameOf("the name of a permission") }, { ...FIELD_ACCESS_OPTIONS, example: '{ read: "task.triage", write: "task.triage" }' }))),
    ...securitySettings,
  },
  { what: "security", guesses: { auth: "authSchemes", authentication: "authSchemes", tenants: "tenancy", policies: "rowPolicies" } },
);

// ---------------------------------------------------------------------------
// Asynchronous work
// ---------------------------------------------------------------------------

const retryShape = object<RetryPolicy>({ maxAttempts: number, initialDelaySeconds: number, backoff: oneOf(["fixed", "linear", "exponential"]) }, { maxDelaySeconds: number, deadLetter: boolean }, { what: "a retry policy", example: '{ maxAttempts: 5, initialDelaySeconds: 10, backoff: "exponential" }' });
export const asyncShape = object<AsyncConfig>(
  {},
  {
    events: record(object<DomainEventDef>({ kind: oneOf(["domainEvent"]), version: number, payload: fieldsShape }, { description: text, outbox: boolean, externalWebhook: boolean }, { what: "an event", is: "kind", example: "asyncDsl.event({ version: 1, payload: { ... } })" }), { names: "dotted" }),
    jobs: record(
      object<JobDef>({ kind: oneOf(["job"]), payload: fieldsShape, retry: retryShape, steps: stepsShape }, { description: text, timeoutSeconds: number, concurrency: number, dedupWindowSeconds: number }, { what: "a job", is: "kind", example: "asyncDsl.job({ payload: {}, retry: { ... }, steps: [] })" }),
      { names: "dotted" },
    ),
    schedules: record(
      object<ScheduleDef>(
        { kind: oneOf(["schedule"]), cron: string({ filled: true, example: '"0 6 * * *"' }), scope: oneOf(["global", "perTenant"]), job: nameOf("the name of a job") },
        { description: text, timezone: string(), enabledByDefault: boolean },
        { what: "a schedule", is: "kind", example: 'asyncDsl.schedule({ cron: "0 6 * * *", scope: "global", job: "cleanUp" })' },
      ),
      { names: "dotted" },
    ),
    emailTemplates: record(object<EmailTemplateDef>({ kind: oneOf(["emailTemplate"]), subject: text, variables: fieldsShape }, { description: text }, { what: "an email template", is: "kind", example: 'asyncDsl.emailTemplate({ subject: "Welcome", variables: {} })' }), { names: "dotted" }),
    externalPorts: record(
      object<ExternalPortDef>(
        { kind: oneOf(["externalPort"]), category: oneOf(EXTERNAL_PORT_KINDS), description: text, operations: record(object({ input: fieldsShape, output: fieldsShape }, { timeoutSeconds: number, idempotent: boolean }), { names: "identifier" }) },
        {},
        { what: "an external port", is: "kind", example: 'asyncDsl.externalPort({ category: "payment", description: "...", operations: {} })' },
      ),
      { names: "identifier" },
    ),
  },
);

// ---------------------------------------------------------------------------
// Screens
// ---------------------------------------------------------------------------

const paramsShape = record(exprShape, { example: '{ id: e.field("id") }' });
const actionTargetShape: Shape<ActionTarget> = variants<ActionTarget, "kind">(
  "kind",
  {
    navigate: object({ route: nameOf("the name of a route") }, { params: paramsShape }),
    openView: object({ view: nameOf("the name of a view"), presentation: oneOf(["drawer", "modal", "page"]) }, { params: paramsShape }),
    invokeCommand: object({ operation: nameOf("the name of an operation") }, { inputMapping: paramsShape }),
    triggerTransition: object({ stateMachine: nameOf("the name of a state machine"), action: nameOf("the name of a transition") }, {}),
    exportCsv: object({ operation: nameOf("the name of an operation") }, {}),
  },
  { what: "what an action does", example: '{ kind: "navigate", route: "tasks" }', guesses: { link: "navigate", route: "navigate", command: "invokeCommand", transition: "triggerTransition", export: "exportCsv" } },
);
const triggerShape = object<ActionTriggerDef>(
  { id: nameOf("a name"), label: text, target: actionTargetShape },
  {
    icon: string(),
    tone: toneShape,
    permission: nameOf("the name of a permission"),
    visibleWhen: conditionShape,
    enabledWhen: conditionShape,
    confirm: object({ title: text, message: text }, { confirmLabel: text, requireReason: boolean }),
    onSuccessToast: text,
  },
  { what: "an action" },
);
const triggers = list(triggerShape);
const presentationShape = oneOf(FIELD_PRESENTATIONS, { guesses: { textarea: "multiline", money: "currency", percent: "percentage", url: "link", tag: "badge", toggle: "switch", dropdown: "select", time: "datetime", bold: "text" } });

export const columnShape = object<ColumnDef>(
  { field: nameOf("the name of a field") },
  { label: text, presentation: presentationShape, sortable: boolean, pinned: oneOf(["start", "end"]), align: oneOf(["start", "center", "end"], { guesses: { left: "start", right: "end" } }), hiddenByDefault: boolean, linkToRoute: nameOf("the name of a route") },
  { what: "a column", example: '{ field: "title" }', guesses: { name: "field", key: "field", format: "presentation", link: "linkToRoute", hidden: "hiddenByDefault", title: "label" } },
);
export const formFieldShape = object<FormFieldLayoutDef>(
  { field: nameOf("the name of a field") },
  { label: text, presentation: presentationShape, span: oneOf(["half", "full"]), visibleWhen: conditionShape, disabledWhen: conditionShape, lookupOperation: nameOf("the name of an operation"), lookupLabelField: nameOf("the name of a field") },
  { what: "a form field", example: '{ field: "title" }', guesses: { name: "field", key: "field", width: "span", format: "presentation" } },
);
export const detailFieldShape = object<NonNullable<DetailSectionDef["fields"]>[number]>(
  { field: nameOf("the name of a field") },
  { label: text, presentation: presentationShape, visibleWhen: conditionShape },
  { what: "a field on the page", example: '{ field: "title" }', guesses: { name: "field", key: "field", format: "presentation" } },
);
const columnsShape = list(columnShape, { example: '[{ field: "title" }]' });

const viewShape: Shape<ViewDef> = variants<ViewDef, "kind">(
  "kind",
  {
    listView: object(
      { title: text, source: nameOf("the name of an operation"), columns: columnsShape },
      {
        description: text,
        searchable: boolean,
        filters: list(object<FilterControlDef>({ field: nameOf("the name of a field") }, { label: text, operator: oneOf(["eq", "in", "range", "contains", "boolean"]) }, { what: "a filter", example: '{ field: "status" }' })),
        savedViews: boolean,
        primaryAction: triggerShape,
        rowActions: triggers,
        bulkActions: triggers,
        onRowClick: actionTargetShape,
        emptyState: object({ title: text }, { description: text, action: triggerShape }),
        liveUpdates: boolean,
      },
      { what: "a list" },
    ),
    detailView: object(
      {
        title: text,
        source: nameOf("the name of an operation"),
        titleField: nameOf("the name of a field"),
        sections: list(
          object<DetailSectionDef>(
            { id: nameOf("a name"), title: text, kind: oneOf(["fields", "relatedList", "history", "comments", "attachments", "custom"]) },
            { fields: list(detailFieldShape), source: nameOf("the name of a relation or an operation"), columns: columnsShape, actions: triggers, componentName: nameOf("the name of a component") },
            { what: "a section", example: '{ id: "main", title: "Details", kind: "fields", fields: [{ field: "title" }] }' },
          ),
        ),
      },
      {
        subtitleField: nameOf("the name of a field"),
        statusField: nameOf("the name of a field"),
        stateMachine: nameOf("the name of a state machine"),
        headerActions: triggers,
        summaryMetrics: list(object({ label: text, field: nameOf("the name of a field") }, { presentation: presentationShape })),
        layout: oneOf(["stacked", "tabs", "twoColumn"]),
        liveUpdates: boolean,
      },
      { what: "a page for one record" },
    ),
    formView: object(
      {
        title: text,
        submitOperation: nameOf("the name of an operation"),
        mode: oneOf(["create", "edit", "createOrEdit"], { guesses: { update: "edit" } }),
        sections: list(object<FormSectionDef>({ fields: list(formFieldShape, { example: '[{ field: "title" }]' }) }, { title: text, description: text }, { what: "a section of a form", example: '{ fields: [{ field: "title" }] }' })),
      },
      {
        description: text,
        loadOperation: nameOf("the name of an operation"),
        submitLabel: text,
        cancelAction: actionTargetShape,
        onSuccess: actionTargetShape,
        conflictStrategy: oneOf(["threeWayResolver", "reloadAndWarn", "fail"]),
        guardUnsavedChanges: boolean,
      },
      { what: "a form", guesses: { fields: "Fields stand in sections: sections: [{ fields: [{ field: \"title\" }] }].", source: "submitOperation", operation: "submitOperation" } },
    ),
    boardView: object(
      { title: text, source: nameOf("the name of an operation"), stateMachine: nameOf("the name of a state machine"), cardTitleField: nameOf("the name of a field") },
      { cardSubtitleField: nameOf("the name of a field"), cardMetricField: nameOf("the name of a field"), onCardClick: actionTargetShape, primaryAction: triggerShape },
      { what: "a board" },
    ),
    dashboardView: object(
      {
        title: text,
        widgets: list(
          object<DashboardWidgetDef>(
            { id: nameOf("a name"), title: text, kind: oneOf(["metric", "lineChart", "barChart", "areaChart", "pieChart", "recentList"]), source: nameOf("the name of an operation") },
            { span: oneOf([1, 2, 3, 4]), valueField: nameOf("the name of a field"), labelField: nameOf("the name of a field"), presentation: presentationShape, columns: columnsShape },
            { what: "a widget" },
          ),
        ),
      },
      {},
      { what: "a dashboard" },
    ),
    customView: object({ title: text, componentName: nameOf("the name of a component") }, { dataSources: record(nameOf("the name of an operation")), props: fieldsShape }, { what: "a view of your own" }),
  },
  { what: "a view", guesses: { list: "listView", table: "listView", detail: "detailView", form: "formView", board: "boardView", kanban: "boardView", dashboard: "dashboardView", custom: "customView" } },
);
export const viewsShape = record(viewShape, { names: "identifier" });

export const routesShape = record(
  object<RouteDef>(
    { path: nameOf("an address", '"/tasks"'), view: nameOf("the name of a view") },
    { params: fieldsShape, queryParams: fieldsShape, permission: nameOf("the name of a permission"), public: boolean, title: text },
    { what: "a route", example: '{ path: "/tasks", view: "taskList" }', guesses: { url: "path", component: "view" } },
  ),
  { names: "identifier" },
);
export const navigationShape = list(
  object<NavGroupDef>(
    { items: list(object<NavItemDef>({ label: text, route: nameOf("the name of a route") }, { icon: string(), permission: nameOf("the name of a permission"), badgeQuery: nameOf("the name of an operation") }, { what: "a menu item", example: '{ label: "Tasks", route: "tasks" }' })) },
    { label: text },
    { what: "a menu group", example: '{ items: [{ label: "Tasks", route: "tasks" }] }' },
  ),
);

/** Switches of the user interface that level 2 takes as they are. */
export const uiSwitches = { enableCommandPalette: boolean, enableNotifications: boolean, enableThemeSwitch: boolean, enableLocaleSwitch: boolean } as const;
const uiRequired: RequiredProps<UiConfig> = { routes: routesShape, navigation: navigationShape, views: viewsShape, defaultRoute: string({ what: "the name of a route" }) };
const uiShape = object<UiConfig>(uiRequired, uiSwitches, { what: "ui", guesses: { menu: "navigation", nav: "navigation", home: "defaultRoute", pages: "views" } });

// ---------------------------------------------------------------------------
// The whole
// ---------------------------------------------------------------------------

export const appMetadataShape = object<AppMetadata>(
  { id: { ...nameOf("a name"), example: '"task-tracker"' }, name: { ...text, example: '"Task tracker"' }, version: { ...nameOf("a version"), example: '"0.1.0"' } },
  { description: text },
  { what: "app", example: '{ id: "task-tracker", name: "Task tracker", version: "0.1.0" }', guesses: { title: "name", label: "name" } },
);

const serverRequired: RequiredProps<ServerSpec> = {
  dslVersion: { ...oneOf(["0.1.0"]), example: '"0.1.0"; defineApp and defineServer write it for you' },
  app: appMetadataShape,
  i18n: i18nShape,
  entities: record(entityShape, { names: "identifier", example: '{ Task: defineEntity({ label: "Task", fields: { ... } }) }' }),
  dtos: dtosShape,
  operations: operationsShape,
  security: securityShape,
};
const serverOptional: OptionalProps<ServerSpec> = { enums: enumsShape, structs: structsShape, stateMachines: stateMachinesShape, hooks: hooksShape, errors: errorsShape, async: asyncShape };
const SECTION_GUESSES = {
  workflows: "stateMachines",
  resources: "operations",
  api: "operations",
  auth: "How people sign in stands under security.authSchemes.",
  tenancy: "Tenancy stands under security.tenancy.",
  roles: "Roles stand under security.roles.",
  permissions: "Permissions stand under security.permissions.",
  views: "Views stand under ui.views.",
  routes: "Routes stand under ui.routes.",
  navigation: "The menu stands under ui.navigation.",
  events: "Events stand under async.events.",
  jobs: "Jobs stand under async.jobs.",
} as const;

export const appShape = object<AppSpec>({ ...serverRequired, ui: uiShape }, serverOptional, { what: "a specification", guesses: SECTION_GUESSES });

const serverShape = object<ServerSpec>(serverRequired, serverOptional, { what: "a server", example: "defineServer({ ... })", guesses: { ...SECTION_GUESSES, ui: "Screens belong to a client: clients: { desk: defineClient(server, { ... }) }." } });
/** What a client has at every level. */
export const platformShape = oneOf(CLIENT_PLATFORMS, { guesses: { ios: "mobile", android: "mobile", phone: "mobile", browser: "web", spa: "web", electron: "desktop" } });
/** A client without roles is reported when the system is compiled, with the roles it could have. */
export const rolesShape = tuple<readonly [string, ...string[]]>(0, nameOf("the name of a role"), { example: '["member"]' });
const clientShape = object<ClientSpec>({ label: text, platform: platformShape, roles: rolesShape, ...uiRequired }, { description: text, ...uiSwitches }, { what: "a client" });
export const systemShape = object<SystemSpec>({ server: serverShape, clients: record(clientShape, { names: "identifier" }) }, {}, { what: "a system", example: "defineSystem({ server, clients: { desk } })" });
