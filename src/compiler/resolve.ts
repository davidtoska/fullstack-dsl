import { error, type Diagnostic } from "../core/diagnostics.ts";
import type { Expr } from "../core/expr.ts";
import type { LocalizedText } from "../core/locale.ts";
import { kebabCase, own } from "../core/naming.ts";
import { field, isHidden, t, type FieldDef, type FieldMap, type TypeDescriptor } from "../core/types.ts";
import type {
  AuthRequirement,
  CommandOperationDef,
  FileUploadOperationDef,
  InboundWebhookDef,
  PaginationConfig,
  QueryOperationDef,
  RateLimitDef,
  ResourceOperationDef,
  StreamOperationDef,
  TransportHint,
} from "../dsl/level-1-spec/api.ts";
import type { AppSpec } from "../dsl/level-1-spec/app.ts";
import type { DtoDirection, ProjectedDtoDef, StandaloneDtoDef } from "../dsl/level-1-spec/dto.ts";
import type { DeleteBehavior, EntityDef } from "../dsl/level-1-spec/entity.ts";
import type { AccessScope } from "../dsl/level-1-spec/security.ts";

/**
 * Resolution ("lowering") of the authoring spec into a concrete model.
 *
 * The authoring DSL is deliberately terse: traits imply columns, projected
 * DTOs imply a wire shape, and a `resource` implies a family of operations.
 * Every target generator needs those implications spelled out, and they must
 * agree with each other (the SQL schema, the OpenAPI contract, and the client
 * codecs all describe the same `createdAt`).
 *
 * This module is the single place where those implications are decided. Its
 * output is plain JSON and is embedded in `AppIR.resolved`, so generators
 * written in any language consume the same answers instead of re-deriving them.
 *
 * All functions are total: they tolerate dangling references so the validator
 * can run them on a broken spec and report the breakage itself.
 */

// ---------------------------------------------------------------------------
// Entities: declared fields + fields materialized by the primary key and traits
// ---------------------------------------------------------------------------

export type FieldOrigin =
  | "declared"
  | "primaryKey"
  | "tenantScoped"
  | "owned"
  | "ordered"
  | "versioned"
  | "timestamps"
  | "archivable";

export interface ResolvedField {
  readonly name: string;
  readonly origin: FieldOrigin;
  readonly def: FieldDef;
}

export interface ResolvedEntity {
  readonly name: string;
  /** Field names forming the primary key (`["id"]` unless natural/composite). */
  readonly primaryKey: readonly string[];
  /** Every stored/addressable field, in canonical order. */
  readonly fields: readonly ResolvedField[];
  readonly stateMachine?: string;
  readonly stateField?: string;
}

/**
 * Actor and tenant identifiers are opaque UUIDs owned by the identity layer,
 * which lives outside the specification; they therefore carry no foreign key.
 */
const actorRef = (opts: { nullable?: boolean; immutable?: boolean; readOnly?: boolean }): FieldDef =>
  field(t.uuid(), {
    ...(opts.nullable ? { nullable: true } : { required: true }),
    ...(opts.immutable ? { immutable: true } : {}),
    ...(opts.readOnly ? { readOnly: true } : {}),
  });

export function resolveEntity(name: string, entity: EntityDef): ResolvedEntity {
  const declaredNames = new Set(Object.keys(entity.fields));
  const traits = new Set(entity.traits ?? []);
  const leading: ResolvedField[] = [];
  const trailing: ResolvedField[] = [];

  const add = (list: ResolvedField[], fieldName: string, origin: FieldOrigin, def: FieldDef): void => {
    // A declared field with the same name wins; the validator reports the clash.
    if (!declaredNames.has(fieldName)) {
      list.push({ name: fieldName, origin, def });
    }
  };

  const pk = entity.primaryKey ?? { kind: "uuidv7" as const };
  let primaryKey: readonly string[];
  switch (pk.kind) {
    case "uuidv7":
      primaryKey = ["id"];
      add(leading, "id", "primaryKey", field(t.uuid(), { required: true, readOnly: true, immutable: true }));
      break;
    case "autoincrement":
      primaryKey = ["id"];
      add(
        leading,
        "id",
        "primaryKey",
        field(t.int({ bits: 64, min: 1 }), { required: true, readOnly: true, immutable: true }),
      );
      break;
    case "natural":
      primaryKey = [pk.field];
      break;
    case "composite":
      primaryKey = [...pk.fields];
      break;
  }

  if (traits.has("tenantScoped")) {
    add(leading, "tenantId", "tenantScoped", actorRef({ immutable: true, readOnly: true }));
  }
  if (traits.has("owned")) {
    add(trailing, "ownerId", "owned", field(t.uuid(), { required: true, filterable: true }));
  }
  if (traits.has("ordered")) {
    add(trailing, "position", "ordered", field(t.int({ min: 0 }), { required: true, default: 0, sortable: true }));
  }
  if (traits.has("versioned")) {
    add(trailing, "version", "versioned", field(t.int({ min: 1 }), { required: true, default: 1, readOnly: true }));
  }
  if (traits.has("timestamps")) {
    const stamp = (immutable: boolean): FieldDef =>
      field(t.datetime(), { required: true, readOnly: true, sortable: true, ...(immutable ? { immutable: true } : {}) });
    add(trailing, "createdAt", "timestamps", stamp(true));
    add(trailing, "createdBy", "timestamps", actorRef({ nullable: true, immutable: true, readOnly: true }));
    add(trailing, "updatedAt", "timestamps", stamp(false));
    add(trailing, "updatedBy", "timestamps", actorRef({ nullable: true, readOnly: true }));
  }
  if (traits.has("archivable")) {
    add(trailing, "archivedAt", "archivable", field(t.datetime(), { nullable: true, readOnly: true }));
    add(trailing, "archivedBy", "archivable", actorRef({ nullable: true, readOnly: true }));
  }

  // A record's history, and what refers to it, are filed under its key: one that people choose is chosen once.
  const chosen = pk.kind === "natural" ? pk.field : undefined;
  const declared: ResolvedField[] = Object.entries(entity.fields).map(([fieldName, def]) => ({
    name: fieldName,
    origin: "declared",
    def: fieldName === chosen && def.immutable !== true ? { ...def, immutable: true } : def,
  }));

  const stateField = entity.stateMachine !== undefined ? (entity.stateField ?? "status") : undefined;

  return {
    name,
    primaryKey,
    fields: [...leading, ...declared, ...trailing],
    ...(entity.stateMachine !== undefined ? { stateMachine: entity.stateMachine } : {}),
    ...(stateField !== undefined ? { stateField } : {}),
  };
}

/**
 * What happens to the rows that point at a deleted record. It belongs to the
 * reference (`f.ref(..., { onDelete })`), and may be written on a relation
 * instead, on either side; there is still only one foreign key, so the two
 * must not disagree. Keyed by `Entity.field`; only what relations add.
 */
export function resolveDeleteRules(spec: AppSpec): { readonly rules: ReadonlyMap<string, DeleteBehavior>; readonly problems: readonly Diagnostic[] } {
  const rules = new Map<string, DeleteBehavior>();
  const problems: Diagnostic[] = [];
  for (const [entityName, entity] of Object.entries(spec.entities)) {
    for (const [relationName, relation] of Object.entries(entity.relations ?? {})) {
      const { onDelete } = relation;
      const holder = relation.kind === "belongsTo" ? entityName : relation.kind === "manyToMany" ? relation.through : relation.target;
      const def = holder !== undefined ? own(own(spec.entities, holder)?.fields, relation.foreignKey) : undefined;
      if (onDelete === undefined || def?.type.kind !== "ref") continue;
      const field = `${holder}.${relation.foreignKey}`;
      const path = `entities.${entityName}.relations.${relationName}.onDelete`;
      const known = def.type.onDelete ?? rules.get(field);
      if (known !== undefined && known !== onDelete) {
        const by = def.type.onDelete !== undefined ? "the field itself" : "another relation over it";
        problems.push(
          error(
            "RELATION_ON_DELETE_CONFLICT",
            path,
            `Relation "${relationName}" of "${entityName}" says onDelete "${onDelete}", but ${by} says "${known}" for "${field}". They are the same foreign key.`,
            `Say it once: onDelete on the field "${field}", and nothing on the relations.`,
          ),
        );
      } else if (def.type.onDelete === undefined && onDelete === "setNull" && isAlwaysPresent(def)) {
        problems.push(
          error("SET_NULL_ON_REQUIRED_REF", path, `Relation "${relationName}" uses onDelete "setNull", but "${field}" can never be null.`, 'Mark the field nullable, or use onDelete "restrict" / "cascade".'),
        );
      }
      rules.set(field, known ?? onDelete);
    }
  }
  return { rules, problems };
}

export function findField(entity: ResolvedEntity | undefined, name: string): ResolvedField | undefined {
  return entity?.fields.find((f) => f.name === name);
}

/**
 * Whether a stored value is guaranteed to be present: explicitly required, or
 * optional on input but backfilled by a default.
 */
export function isAlwaysPresent(def: FieldDef): boolean {
  if (def.nullable === true) return false;
  return def.required === true || (def.default !== undefined && def.default !== null);
}

/** Type used by other entities to reference this one, or undefined for composite keys. */
export function primaryKeyType(entity: ResolvedEntity | undefined): TypeDescriptor | undefined {
  if (!entity || entity.primaryKey.length !== 1) return undefined;
  const keyName = entity.primaryKey[0];
  return keyName === undefined ? undefined : findField(entity, keyName)?.def.type;
}

// ---------------------------------------------------------------------------
// DTOs: concrete wire shapes
// ---------------------------------------------------------------------------

export interface ResolvedDtoField {
  /** Name on the wire (after `rename`). */
  readonly name: string;
  readonly origin: "field" | "meta" | "computed" | "extra" | "include";
  /** Entity field or relation this wire field is projected from. */
  readonly source?: string;
  /** Value definition; absent for `include` fields. */
  readonly def?: FieldDef;
  /** Nested DTO for `include` fields. */
  readonly include?: { readonly dto: string; readonly many: boolean; readonly maxItems?: number };
  /**
   * Read DTOs: always `true` (every declared property is serialized).
   * Write DTOs: the caller must supply the property.
   */
  readonly required: boolean;
  /** The property may carry an explicit `null` (meaning "no value"). */
  readonly nullable: boolean;
}

export interface ResolvedDto {
  readonly name: string;
  readonly kind: "projected" | "standalone";
  readonly direction: DtoDirection;
  readonly sourceEntity?: string;
  /**
   * The DTO carries the optimistic-concurrency `version`. It is optional in the
   * shape itself and becomes mandatory on operations that update an existing
   * record (see `ResolvedAction.requireVersion`).
   */
  readonly requireVersion: boolean;
  readonly fields: readonly ResolvedDtoField[];
}

type IncludeMetaKey = "id" | "version" | "status" | "ownerId" | "position" | "timestamps" | "archived";

const ALL_META_KEYS: readonly IncludeMetaKey[] = [
  "id",
  "version",
  "status",
  "ownerId",
  "position",
  "timestamps",
  "archived",
];

/** Entity field names selected by a projected DTO's `includeMeta`. */
export function expandIncludeMeta(
  includeMeta: ProjectedDtoDef["includeMeta"],
  entity: ResolvedEntity,
): { readonly names: readonly string[]; readonly unavailable: readonly string[] } {
  if (includeMeta === undefined || includeMeta === false) {
    return { names: [], unavailable: [] };
  }
  const explicit = includeMeta !== true;
  const keys = explicit ? includeMeta : ALL_META_KEYS;
  const names: string[] = [];
  const unavailable: string[] = [];
  for (const key of keys) {
    const wanted =
      key === "timestamps"
        ? ["createdAt", "createdBy", "updatedAt", "updatedBy"]
        : key === "archived"
          ? ["archivedAt", "archivedBy"]
          : key === "status"
            ? [entity.stateField ?? "status"]
            : [key];
    const present = wanted.filter((n) => findField(entity, n) !== undefined);
    if (present.length === 0 && explicit) {
      unavailable.push(key);
    }
    names.push(...present);
  }
  return { names, unavailable };
}

function valueField(
  name: string,
  origin: ResolvedDtoField["origin"],
  def: FieldDef,
  direction: DtoDirection,
  source?: string,
): ResolvedDtoField {
  return {
    name,
    origin,
    ...(source !== undefined ? { source } : {}),
    def,
    required: direction === "read" ? true : def.required === true && def.default === undefined,
    nullable: !isAlwaysPresent(def),
  };
}

function resolveStandaloneDto(name: string, dto: StandaloneDtoDef): ResolvedDto {
  return {
    name,
    kind: "standalone",
    direction: dto.direction,
    requireVersion: false,
    fields: Object.entries(dto.fields).map(([fieldName, def]) => valueField(fieldName, "field", def, dto.direction)),
  };
}

function resolveProjectedDto(
  spec: AppSpec,
  name: string,
  dto: ProjectedDtoDef,
  entities: Readonly<Record<string, ResolvedEntity>>,
): ResolvedDto {
  const entity = own(entities, dto.sourceEntity);
  const requireVersion = dto.requireVersion === true;
  if (!entity) {
    return { name, kind: "projected", direction: dto.direction, sourceEntity: dto.sourceEntity, requireVersion, fields: [] };
  }

  /** The state follows the lifecycle: only a transition moves it, with the permission that asks for. */
  const serverManaged = (f: ResolvedField): boolean => f.def.readOnly === true || f.def.computed !== undefined || f.name === entity.stateField;

  // 1. Base selection of entity fields.
  let selected: string[];
  if (dto.pick) {
    selected = [...dto.pick];
  } else {
    const omitted = new Set(dto.omit ?? []);
    selected = entity.fields
      .filter((f) => f.origin === "declared" && !omitted.has(f.name))
      // Server-managed fields are never accepted in pure write inputs.
      .filter((f) => !(dto.direction === "write" && serverManaged(f)))
      .map((f) => f.name);
  }

  // 2. Metadata fields, with the primary key leading.
  const meta = expandIncludeMeta(dto.includeMeta, entity).names;
  const ordered = [...meta.filter((n) => entity.primaryKey.includes(n)), ...selected, ...meta];
  if (requireVersion && findField(entity, "version")) {
    ordered.push("version");
  }

  const fields: ResolvedDtoField[] = [];
  const seen = new Set<string>();
  for (const fieldName of ordered) {
    if (seen.has(fieldName)) continue;
    seen.add(fieldName);
    const resolved = findField(entity, fieldName);
    if (!resolved) continue;
    const wireName = own(dto.rename, fieldName) ?? fieldName;
    if (fieldName === "version" && requireVersion && dto.direction !== "read") {
      // Echoed back by the caller rather than managed by the server, and demanded
      // per operation (see `ResolvedAction.requireVersion`), never by the shape itself.
      fields.push({
        name: wireName,
        origin: "meta",
        source: fieldName,
        def: field(t.int({ min: 1 })),
        required: false,
        nullable: false,
      });
      continue;
    }
    const origin = resolved.origin === "declared" ? "field" : "meta";
    fields.push(valueField(wireName, origin, resolved.def, dto.direction, fieldName));
  }

  // 3. Computed, extra, and nested relation fields.
  for (const [fieldName, computed] of Object.entries(dto.computed ?? {})) {
    fields.push(valueField(fieldName, "computed", { ...computed.field, readOnly: true }, "read"));
  }
  for (const [fieldName, def] of Object.entries(dto.extraFields ?? {})) {
    fields.push(valueField(fieldName, "extra", def, dto.direction));
  }
  const sourceEntity = own(spec.entities, dto.sourceEntity);
  for (const [relationName, include] of Object.entries(dto.include ?? {})) {
    const relation = own(sourceEntity?.relations, relationName);
    const many = relation?.kind === "hasMany" || relation?.kind === "manyToMany";
    const foreignKey = relation?.kind === "belongsTo" ? findField(entity, relation.foreignKey) : undefined;
    fields.push({
      name: relationName,
      origin: "include",
      source: relationName,
      include: {
        dto: include.dto,
        many,
        ...(include.maxItems !== undefined ? { maxItems: include.maxItems } : {}),
      },
      required: dto.direction === "read",
      nullable: !many && !(foreignKey !== undefined && isAlwaysPresent(foreignKey.def)),
    });
  }

  return { name, kind: "projected", direction: dto.direction, sourceEntity: dto.sourceEntity, requireVersion, fields };
}

export function findDtoField(dto: ResolvedDto | undefined, name: string): ResolvedDtoField | undefined {
  return dto?.fields.find((f) => f.name === name);
}

// ---------------------------------------------------------------------------
// Actions: every callable capability, with `resource` shorthands expanded
// ---------------------------------------------------------------------------

export type ActionKind =
  | "query"
  | "command"
  | "stream"
  | "upload"
  | "webhook"
  | "list"
  | "get"
  | "create"
  | "update"
  | "archive"
  | "restore"
  | "delete"
  | "transition"
  | "history"
  | "exportCsv"
  | "importCsv";

export type PayloadShape =
  | { readonly kind: "none" }
  | { readonly kind: "dto"; readonly dto: string; readonly cardinality: "one" | "list" | "paged" }
  /** Server-sent sequence of DTO values. */
  | { readonly kind: "eventStream"; readonly dto: string }
  /** Paged audit trail of an auditable record. */
  | { readonly kind: "auditTrail" }
  | { readonly kind: "csv" }
  | { readonly kind: "file"; readonly acceptMimeTypes: readonly string[]; readonly maxSizeBytes: number }
  | { readonly kind: "importReport" };

export interface ListingCapabilities {
  readonly pagination?: PaginationConfig;
  readonly filterable: readonly string[];
  readonly sortable: readonly string[];
  readonly searchable: boolean;
  readonly defaultSort?: { readonly field: string; readonly direction: "asc" | "desc" };
}

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface HttpBinding {
  readonly method: HttpMethod;
  /** Path template with `{param}` placeholders. */
  readonly path: string;
  readonly pathParams: readonly string[];
  readonly queryParams: readonly string[];
  readonly successStatus: 200 | 201 | 202 | 204;
}

export interface ResolvedAction {
  /** Stable identifier: the operation name, or `<operation>.<kind>[.<transition>]` for resources. */
  readonly id: string;
  /** Name of the operation in `spec.operations` this action was derived from. */
  readonly operation: string;
  readonly kind: ActionKind;
  readonly description?: LocalizedText;
  readonly entity?: string;
  readonly auth: AuthRequirement;
  /** Identity and query parameters (never part of the body). */
  readonly params: FieldMap;
  readonly input: PayloadShape;
  readonly output: PayloadShape;
  /** Caller must present the record version it last saw; a stale version is a conflict. */
  readonly requireVersion: boolean;
  /** Caller must supply a written reason, recorded in the audit trail. */
  readonly requireReason: boolean;
  /** Caller must supply an idempotency key so retries are deduplicated. */
  readonly idempotent: boolean;
  /** Declared domain error codes this action may produce. */
  readonly errors: readonly string[];
  readonly transition?: { readonly stateMachine: string; readonly action: string };
  readonly listing?: ListingCapabilities;
  readonly rateLimit?: RateLimitDef;
  /**
   * What the action does to records of `entity`, for row-level access: which
   * scope fields and rules of `security.rowAccess` apply. Absent when the
   * action does not address records of one entity (commands, streams, ...).
   */
  readonly rowOperation?: RowOperation;
  readonly http: HttpBinding;
}

export type RowOperation = "read" | "create" | "update" | "delete" | "transition";

const ROW_OPERATION_BY_KIND: Readonly<Partial<Record<ActionKind, RowOperation>>> = {
  list: "read",
  get: "read",
  history: "read",
  exportCsv: "read",
  query: "read",
  create: "create",
  importCsv: "create",
  update: "update",
  // Attaching a file changes the record it is attached to.
  upload: "update",
  // Archiving is a soft delete, and is guarded by the same permission.
  archive: "delete",
  restore: "delete",
  delete: "delete",
  transition: "transition",
};

export const DEFAULT_PAGINATION: PaginationConfig = { style: "cursor", defaultPageSize: 50, maxPageSize: 200 };

const PATH_PARAM = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export function pathParamNames(path: string): string[] {
  return [...path.matchAll(PATH_PARAM)].map((m) => m[1] ?? "");
}

function bindHttp(
  method: HttpMethod,
  path: string,
  params: FieldMap,
  successStatus: HttpBinding["successStatus"],
): HttpBinding {
  const pathParams = pathParamNames(path);
  return {
    method,
    path,
    pathParams,
    queryParams: Object.keys(params).filter((p) => !pathParams.includes(p)),
    successStatus,
  };
}

/** Path placeholders that have no declared parameter default to required strings. */
function withPathParams(path: string, declared: FieldMap | undefined): FieldMap {
  const params: Record<string, FieldDef> = { ...(declared ?? {}) };
  for (const name of pathParamNames(path)) {
    if (!Object.hasOwn(params, name)) params[name] = field(t.string(), { required: true });
  }
  return params;
}

interface ActionDraft {
  readonly id: string;
  readonly operation: string;
  readonly kind: ActionKind;
  readonly auth: AuthRequirement;
  readonly method: HttpMethod;
  readonly path: string;
  readonly successStatus: HttpBinding["successStatus"];
  readonly description?: LocalizedText | undefined;
  readonly entity?: string | undefined;
  readonly params?: FieldMap | undefined;
  readonly input?: PayloadShape | undefined;
  readonly output?: PayloadShape | undefined;
  readonly requireVersion?: boolean | undefined;
  readonly requireReason?: boolean | undefined;
  readonly idempotent?: boolean | undefined;
  readonly errors?: readonly string[] | undefined;
  readonly transition?: ResolvedAction["transition"] | undefined;
  readonly listing?: ListingCapabilities | undefined;
  readonly rateLimit?: RateLimitDef | undefined;
}

function action(draft: ActionDraft): ResolvedAction {
  const params = withPathParams(draft.path, draft.params);
  const rowOperation = ROW_OPERATION_BY_KIND[draft.kind];
  return {
    id: draft.id,
    operation: draft.operation,
    kind: draft.kind,
    ...(draft.description !== undefined ? { description: draft.description } : {}),
    ...(draft.entity !== undefined ? { entity: draft.entity } : {}),
    auth: draft.auth,
    params,
    input: draft.input ?? { kind: "none" },
    output: draft.output ?? { kind: "none" },
    requireVersion: draft.requireVersion ?? false,
    requireReason: draft.requireReason ?? false,
    idempotent: draft.idempotent ?? false,
    errors: draft.errors ?? [],
    ...(draft.transition !== undefined ? { transition: draft.transition } : {}),
    ...(draft.listing !== undefined ? { listing: draft.listing } : {}),
    ...(draft.rateLimit !== undefined ? { rateLimit: draft.rateLimit } : {}),
    ...(draft.entity !== undefined && rowOperation !== undefined ? { rowOperation } : {}),
    http: bindHttp(draft.method, draft.path, params, draft.successStatus),
  };
}

const httpHint = (transport: TransportHint | undefined, method: HttpMethod, path: string) => ({
  method: transport?.http?.method ?? method,
  path: transport?.http?.path ?? path,
});

const isScalarFilter = (def: FieldDef): boolean =>
  !["money", "struct", "list", "map", "file", "json", "bytes"].includes(def.type.kind);

/** Feature switches of a resource after applying defaults. */
export function resourceFeatures(op: ResourceOperationDef, entity: EntityDef | undefined) {
  return {
    create: op.enableCreate ?? op.createDto !== undefined,
    update: op.enableUpdate ?? op.updateDto !== undefined,
    archive: op.enableArchive ?? false,
    delete: op.enableDelete ?? false,
    transitions: (op.enableTransitions ?? false) && entity?.stateMachine !== undefined,
    history: op.enableHistory ?? false,
    csvExport: op.enableCsvExport ?? false,
    csvImport: op.enableCsvImport ?? false,
  } as const;
}

function resourceActions(
  spec: AppSpec,
  opName: string,
  op: ResourceOperationDef,
  entities: Readonly<Record<string, ResolvedEntity>>,
  dtos: Readonly<Record<string, ResolvedDto>>,
): ResolvedAction[] {
  const entityDef = own(spec.entities, op.entity);
  const entity = own(entities, op.entity);
  const features = resourceFeatures(op, entityDef);
  const base = op.basePath ?? `/api/${kebabCase(opName)}`;

  const keyNames = entity?.primaryKey ?? ["id"];
  const keyParams: Record<string, FieldDef> = {};
  for (const keyName of keyNames) {
    keyParams[keyName] = field(findField(entity, keyName)?.def.type ?? t.string(), { required: true });
  }
  const itemPath = base + keyNames.map((k) => `/{${k}}`).join("");

  const read: AuthRequirement = { kind: "permission", permission: op.readPermission };
  const write: AuthRequirement = { kind: "permission", permission: op.writePermission };
  const remove: AuthRequirement = { kind: "permission", permission: op.deletePermission ?? op.writePermission };
  const common = { operation: opName, entity: op.entity };
  const detail: PayloadShape = { kind: "dto", dto: op.detailDto, cardinality: "one" };

  // What is never read back cannot be asked about either: a filter, an order or a search would tell it letter by letter.
  const declared = (entity?.fields ?? []).filter((f) => !isHidden(f.def));
  const readable = new Set(declared.map((f) => f.name));
  const listing: ListingCapabilities = {
    pagination: op.pagination ?? DEFAULT_PAGINATION,
    filterable: declared.filter((f) => f.def.filterable === true && isScalarFilter(f.def)).map((f) => f.name),
    sortable: declared.filter((f) => f.def.sortable === true).map((f) => f.name),
    searchable:
      entityDef?.fullText?.some((index) => index.fields.some((name) => readable.has(name))) === true || declared.some((f) => f.def.searchable === true),
    ...(op.defaultSort !== undefined ? { defaultSort: op.defaultSort } : {}),
  };

  const actions: ResolvedAction[] = [
    action({
      ...common,
      id: `${opName}.list`,
      kind: "list",
      description: op.description,
      auth: read,
      method: "GET",
      path: base,
      successStatus: 200,
      output: { kind: "dto", dto: op.listDto, cardinality: "paged" },
      listing,
    }),
    action({
      ...common,
      id: `${opName}.get`,
      kind: "get",
      auth: read,
      method: "GET",
      path: itemPath,
      params: keyParams,
      successStatus: 200,
      output: detail,
    }),
  ];

  if (features.create && op.createDto !== undefined) {
    actions.push(
      action({
        ...common,
        id: `${opName}.create`,
        kind: "create",
        auth: write,
        method: "POST",
        path: base,
        successStatus: 201,
        input: { kind: "dto", dto: op.createDto, cardinality: "one" },
        output: detail,
      }),
    );
  }
  if (features.update && op.updateDto !== undefined) {
    actions.push(
      action({
        ...common,
        id: `${opName}.update`,
        kind: "update",
        auth: write,
        // The write DTO is a full replacement of the writable projection.
        method: "PUT",
        path: itemPath,
        params: keyParams,
        successStatus: 200,
        input: { kind: "dto", dto: op.updateDto, cardinality: "one" },
        output: detail,
        requireVersion: own(dtos, op.updateDto)?.requireVersion ?? false,
      }),
    );
  }
  if (features.archive) {
    for (const kind of ["archive", "restore"] as const) {
      actions.push(
        action({
          ...common,
          id: `${opName}.${kind}`,
          kind,
          auth: remove,
          method: "POST",
          path: `${itemPath}/${kind}`,
          params: keyParams,
          successStatus: 200,
          output: detail,
        }),
      );
    }
  }
  if (features.delete) {
    actions.push(
      action({
        ...common,
        id: `${opName}.delete`,
        kind: "delete",
        auth: remove,
        method: "DELETE",
        path: itemPath,
        params: keyParams,
        successStatus: 204,
      }),
    );
  }
  const machineName = entityDef?.stateMachine;
  const machine = machineName !== undefined ? own(spec.stateMachines, machineName) : undefined;
  if (features.transitions && machineName !== undefined && machine) {
    for (const transition of machine.transitions) {
      actions.push(
        action({
          ...common,
          id: `${opName}.transition.${transition.action}`,
          kind: "transition",
          description: transition.label,
          auth: transition.permission !== undefined ? { kind: "permission", permission: transition.permission } : write,
          method: "POST",
          path: `${itemPath}/transitions/${kebabCase(transition.action)}`,
          params: keyParams,
          successStatus: 200,
          input:
            transition.inputDto !== undefined
              ? { kind: "dto", dto: transition.inputDto, cardinality: "one" }
              : undefined,
          output: detail,
          requireReason: transition.requireReason ?? false,
          transition: { stateMachine: machineName, action: transition.action },
        }),
      );
    }
  }
  if (features.history) {
    actions.push(
      action({
        ...common,
        id: `${opName}.history`,
        kind: "history",
        auth: read,
        method: "GET",
        path: `${itemPath}/history`,
        params: keyParams,
        successStatus: 200,
        output: { kind: "auditTrail" },
      }),
    );
  }
  if (features.csvExport) {
    // Exports honour the list's filters and sorting but are never paged.
    const { pagination: _paged, ...unpaged } = listing;
    actions.push(
      action({
        ...common,
        id: `${opName}.exportCsv`,
        kind: "exportCsv",
        auth: read,
        method: "GET",
        path: `${base}/export.csv`,
        successStatus: 200,
        output: { kind: "csv" },
        listing: unpaged,
      }),
    );
  }
  if (features.csvImport) {
    actions.push(
      action({
        ...common,
        id: `${opName}.importCsv`,
        kind: "importCsv",
        auth: write,
        method: "POST",
        path: `${base}/import`,
        successStatus: 200,
        input: { kind: "csv" },
        output: { kind: "importReport" },
      }),
    );
  }
  return actions;
}

function queryAction(opName: string, op: QueryOperationDef): ResolvedAction {
  const listing: ListingCapabilities | undefined =
    op.cardinality === "one"
      ? undefined
      : {
          ...(op.cardinality === "paged" ? { pagination: op.pagination ?? DEFAULT_PAGINATION } : {}),
          filterable: op.filterableFields ?? [],
          sortable: op.sortableFields ?? [],
          searchable: op.searchable ?? false,
          ...(op.defaultSort !== undefined ? { defaultSort: op.defaultSort } : {}),
        };
  return action({
    id: opName,
    operation: opName,
    kind: "query",
    description: op.description,
    entity: op.entity,
    auth: op.auth,
    ...httpHint(op.transport, "GET", `/api/${kebabCase(opName)}`),
    params: op.params,
    successStatus: 200,
    output: { kind: "dto", dto: op.outputDto, cardinality: op.cardinality },
    listing,
  });
}

function commandAction(opName: string, op: CommandOperationDef): ResolvedAction {
  return action({
    id: opName,
    operation: opName,
    kind: "command",
    description: op.description,
    entity: op.entity,
    auth: op.auth,
    ...httpHint(op.transport, "POST", `/api/${kebabCase(opName)}`),
    params: op.params,
    successStatus: op.outputDto !== undefined ? 200 : 204,
    input: op.inputDto !== undefined ? { kind: "dto", dto: op.inputDto, cardinality: "one" } : undefined,
    output: op.outputDto !== undefined ? { kind: "dto", dto: op.outputDto, cardinality: "one" } : undefined,
    requireVersion: op.optimisticLock ?? false,
    idempotent: op.idempotent ?? false,
    errors: op.errors,
    rateLimit: op.rateLimit,
  });
}

function streamAction(opName: string, op: StreamOperationDef): ResolvedAction {
  const polling = op.delivery === "cursorPoll";
  return action({
    id: opName,
    operation: opName,
    kind: "stream",
    description: op.description,
    auth: op.auth,
    ...httpHint(op.transport, "GET", `/api/${kebabCase(opName)}`),
    successStatus: 200,
    // A polled feed is a cursor-paged list: each page hands back the cursor to
    // resume from, so clients need no knowledge of the event DTO to keep up.
    ...(polling
      ? {
          listing: { pagination: DEFAULT_PAGINATION, filterable: [], sortable: [], searchable: false },
          output: { kind: "dto", dto: op.outputDto, cardinality: "paged" } as const,
        }
      : { output: { kind: "eventStream", dto: op.outputDto } as const }),
  });
}

function uploadAction(opName: string, op: FileUploadOperationDef): ResolvedAction {
  return action({
    id: opName,
    operation: opName,
    kind: "upload",
    description: op.description,
    entity: op.attachToEntity,
    auth: op.auth,
    ...httpHint(op.transport, "POST", `/api/${kebabCase(opName)}`),
    successStatus: 201,
    input: { kind: "file", acceptMimeTypes: op.acceptMimeTypes, maxSizeBytes: op.maxSizeBytes },
    output: { kind: "dto", dto: op.outputDto, cardinality: "one" },
  });
}

function webhookAction(opName: string, op: InboundWebhookDef): ResolvedAction {
  return action({
    id: opName,
    operation: opName,
    kind: "webhook",
    description: op.description,
    // Authenticity is established by signature verification, not by an actor session.
    auth: { kind: "public" },
    ...httpHint(op.transport, "POST", `/webhooks/${kebabCase(op.provider)}`),
    successStatus: 202,
    input: { kind: "dto", dto: op.inputDto, cardinality: "one" },
    // Providers retry deliveries; the event id makes processing idempotent.
    idempotent: true,
  });
}

// ---------------------------------------------------------------------------
// Security: who may do what, and to which rows
// ---------------------------------------------------------------------------

/** Scopes decided by comparing a field of the record with the actor. */
export type RowScope = "own" | "team" | "department";

export const ROW_SCOPES: readonly RowScope[] = ["own", "team", "department"];
export const ROW_OPERATIONS: readonly RowOperation[] = ["read", "create", "update", "delete", "transition"];

export interface ResolvedRole {
  readonly name: string;
  readonly isAdmin: boolean;
  /**
   * Effective scope per declared permission: a `"*"` grant is expanded to
   * every permission (an explicit grant wins), and `true` is spelled `"all"`.
   * A permission that is absent is not granted.
   */
  readonly grants: Readonly<Record<string, AccessScope>>;
}

export interface ResolvedRowAccess {
  /**
   * Field of the record compared with the actor for each row scope:
   * `own` with the actor's id, `team` with its team, `department` with its
   * department. On create the server stamps these from the actor. A scope
   * without a field cannot be evaluated, so it must not be granted.
   */
  readonly scopeFields: Readonly<Partial<Record<RowScope, string>>>;
  /** Predicates over the record and the actor that must hold as well (all of them). */
  readonly rules: readonly Expr<boolean>[];
  /** For each rule, the index in `security.rowPolicies` of the policy it came from. */
  readonly policies: readonly number[];
}

/**
 * How records are kept apart per tenant. Whatever the mechanism, isolation is
 * unconditional: no permission, scope, or rule reaches into another tenant.
 *
 * - `column`: tenants share the table; every statement is bound to `tenantField`.
 * - `database`: each tenant has its own database, so the table holds one tenant's rows.
 * - `none`: the app is single-tenant, or the entity is deliberately shared by all tenants.
 */
export type TenantIsolation = "column" | "database" | "none";

export interface ResolvedEntityAccess {
  readonly entity: string;
  readonly tenantIsolation: TenantIsolation;
  /** Stored field holding the tenant of a record; present exactly when isolation is by `column`. */
  readonly tenantField?: string;
  readonly operations: Readonly<Record<RowOperation, ResolvedRowAccess>>;
}

export interface ResolvedSecurity {
  readonly roles: Readonly<Record<string, ResolvedRole>>;
  readonly rowAccess: Readonly<Record<string, ResolvedEntityAccess>>;
  /** Entity -> field -> the permissions it asks for beyond the record's own access. Only fields that ask for any. */
  readonly fieldAccess: Readonly<Record<string, Readonly<Record<string, ResolvedFieldAccess>>>>;
}

export interface ResolvedFieldAccess {
  readonly read?: string;
  /** Setting a field also takes its `read`: nobody changes what they cannot see. */
  readonly write?: string;
}

export function resolveFieldAccess(spec: AppSpec): ResolvedSecurity["fieldAccess"] {
  const out: Record<string, Record<string, ResolvedFieldAccess>> = {};
  for (const [entity, fields] of Object.entries(spec.security.fieldAccess ?? {})) {
    const found: Record<string, ResolvedFieldAccess> = {};
    for (const [name, { read, write }] of Object.entries(fields)) {
      if (read === undefined && write === undefined) continue;
      found[name] = { ...(read !== undefined ? { read } : {}), ...(write !== undefined ? { write } : {}) };
    }
    if (Object.keys(found).length > 0) out[entity] = found;
  }
  return out;
}

/** What the entity field behind a DTO's property asks for; empty when it follows the record. */
export function dtoFieldAccess(security: Pick<ResolvedSecurity, "fieldAccess">, dto: Pick<ResolvedDto, "sourceEntity">, field: ResolvedDtoField): ResolvedFieldAccess {
  if (dto.sourceEntity === undefined || field.source === undefined || (field.origin !== "field" && field.origin !== "meta")) return {};
  return own(own(security.fieldAccess, dto.sourceEntity), field.source) ?? {};
}

/** Whether a role may see a field, or set it. */
export function mayUseField(role: Pick<ResolvedRole, "grants">, access: ResolvedFieldAccess, how: "read" | "write"): boolean {
  const held = (permission: string | undefined): boolean => permission === undefined || own(role.grants, permission) !== undefined;
  return held(access.read) && (how === "read" || held(access.write));
}

export function resolveRoles(spec: AppSpec): Record<string, ResolvedRole> {
  const permissions = Object.keys(spec.security.permissions);
  const scopeOf = (grant: AccessScope | true): AccessScope => (grant === true ? "all" : grant);
  const out: Record<string, ResolvedRole> = {};
  for (const [name, role] of Object.entries(spec.security.roles)) {
    const wildcard = role.grants["*"];
    const grants: Record<string, AccessScope> = {};
    for (const permission of permissions) {
      const grant = own(role.grants, permission) ?? wildcard;
      if (grant !== undefined) grants[permission] = scopeOf(grant);
    }
    out[name] = { name, isAdmin: role.isAdmin === true, grants };
  }
  return out;
}

export function resolveRowAccess(
  spec: AppSpec,
  entities: Readonly<Record<string, ResolvedEntity>>,
): Record<string, ResolvedEntityAccess> {
  const mode = spec.security.tenancy.mode;
  const policies = spec.security.rowPolicies ?? [];
  const out: Record<string, ResolvedEntityAccess> = {};

  for (const entity of Object.values(entities)) {
    const fieldOf = (origin: FieldOrigin): string | undefined => entity.fields.find((f) => f.origin === origin)?.name;
    const tenantScoped = fieldOf("tenantScoped");
    const tenantIsolation: TenantIsolation =
      tenantScoped === undefined || mode === "single" ? "none" : mode === "sharedSchema" ? "column" : "database";
    const ownerField = fieldOf("owned");

    const operations = {} as Record<RowOperation, ResolvedRowAccess>;
    for (const operation of ROW_OPERATIONS) {
      // The `owned` trait decides the `own` scope everywhere; row policies add to or override it per operation.
      const scopeFields: Partial<Record<RowScope, string>> = ownerField !== undefined ? { own: ownerField } : {};
      const rules: Expr<boolean>[] = [];
      const from: number[] = [];
      for (const [index, policy] of policies.entries()) {
        if (policy.entity !== entity.name || !policy.operations.includes(operation)) continue;
        const mapping = policy.scopeMapping;
        if (mapping?.ownerField !== undefined) scopeFields.own = mapping.ownerField;
        if (mapping?.teamField !== undefined) scopeFields.team = mapping.teamField;
        if (mapping?.departmentField !== undefined) scopeFields.department = mapping.departmentField;
        if (policy.rule === undefined) continue;
        rules.push(policy.rule);
        from.push(index);
      }
      operations[operation] = { scopeFields, rules, policies: from };
    }
    out[entity.name] = {
      entity: entity.name,
      tenantIsolation,
      ...(tenantIsolation === "column" && tenantScoped !== undefined ? { tenantField: tenantScoped } : {}),
      operations,
    };
  }
  return out;
}

/**
 * The entity whose records the actor's team (or department) is one of: the
 * target every field deciding that scope refers to. Undefined when the scope
 * fields are plain identifiers, or do not agree on one entity.
 */
export function scopeTargetEntity(resolved: Pick<ResolvedModel, "entities" | "security">, scope: RowScope): string | undefined {
  const targets = new Set<string>();
  let opaque = false;
  for (const access of Object.values(resolved.security.rowAccess)) {
    const entity = own(resolved.entities, access.entity);
    for (const operation of ROW_OPERATIONS) {
      const fieldName = access.operations[operation].scopeFields[scope];
      if (fieldName === undefined) continue;
      const type = findField(entity, fieldName)?.def.type;
      if (type?.kind === "ref") targets.add(type.entity);
      else opaque = true;
    }
  }
  return !opaque && targets.size === 1 ? [...targets][0] : undefined;
}

export function resolveSecurity(spec: AppSpec, entities: Readonly<Record<string, ResolvedEntity>>): ResolvedSecurity {
  return { roles: resolveRoles(spec), rowAccess: resolveRowAccess(spec, entities), fieldAccess: resolveFieldAccess(spec) };
}

/**
 * The widest scope a role holds for an action, or `undefined` when the role
 * may not perform it. Only permission-guarded actions can be answered from
 * grants alone: `authenticated` is open to every signed-in role, and an
 * `expression` rule depends on the request.
 */
export function roleScopeFor(role: ResolvedRole, action: ResolvedAction): AccessScope | "expression" | undefined {
  switch (action.auth.kind) {
    case "public":
    case "authenticated":
      return "all";
    case "expression":
      return "expression";
    case "permission":
      return own(role.grants, action.auth.permission);
  }
}

// ---------------------------------------------------------------------------
// Whole-model resolution
// ---------------------------------------------------------------------------

export interface ResolvedStructField {
  readonly name: string;
  readonly def: FieldDef;
  /** Must be supplied when the struct is written. */
  readonly required: boolean;
  /** May be `null` when the struct is read. */
  readonly nullable: boolean;
}

/** A value object, with its fields in declared order. */
export interface ResolvedStruct {
  readonly name: string;
  readonly fields: readonly ResolvedStructField[];
}

export interface ResolvedModel {
  readonly entities: Readonly<Record<string, ResolvedEntity>>;
  readonly structs: Readonly<Record<string, ResolvedStruct>>;
  readonly dtos: Readonly<Record<string, ResolvedDto>>;
  readonly actions: readonly ResolvedAction[];
  readonly security: ResolvedSecurity;
  /** Names in the order the author wrote them, for people to read. The document itself sorts its keys. */
  readonly order: {
    readonly roles: readonly string[];
    readonly limits: readonly string[];
  };
}

export function resolveStructs(spec: AppSpec): Record<string, ResolvedStruct> {
  const out: Record<string, ResolvedStruct> = {};
  for (const [name, struct] of Object.entries(spec.structs ?? {})) {
    out[name] = {
      name,
      fields: Object.entries(struct.fields).map(([fieldName, def]) => ({
        name: fieldName,
        def,
        required: def.required === true && def.default === undefined,
        nullable: !isAlwaysPresent(def),
      })),
    };
  }
  return out;
}

export function resolveEntities(spec: AppSpec): Record<string, ResolvedEntity> {
  const { rules } = resolveDeleteRules(spec);
  const out: Record<string, ResolvedEntity> = {};
  for (const [name, entity] of Object.entries(spec.entities)) {
    const resolved = resolveEntity(name, entity);
    const initial = own(spec.stateMachines, entity.stateMachine ?? "")?.initial;
    const fields = resolved.fields.map((f): ResolvedField => {
      // Nobody can send the state of a new record, so it begins where the lifecycle does.
      if (f.name === resolved.stateField && f.def.default === undefined && initial !== undefined) return { ...f, def: { ...f.def, default: initial } };
      const onDelete = rules.get(`${name}.${f.name}`);
      return onDelete === undefined || f.def.type.kind !== "ref" ? f : { ...f, def: { ...f.def, type: { ...f.def.type, onDelete } } };
    });
    out[name] = { ...resolved, fields };
  }
  return out;
}

export function resolveDtos(
  spec: AppSpec,
  entities: Readonly<Record<string, ResolvedEntity>>,
): Record<string, ResolvedDto> {
  const out: Record<string, ResolvedDto> = {};
  for (const [name, dto] of Object.entries(spec.dtos)) {
    out[name] = dto.kind === "standaloneDto" ? resolveStandaloneDto(name, dto) : resolveProjectedDto(spec, name, dto, entities);
  }
  return out;
}

export function resolveActions(
  spec: AppSpec,
  entities: Readonly<Record<string, ResolvedEntity>>,
  dtos: Readonly<Record<string, ResolvedDto>>,
): ResolvedAction[] {
  const actions: ResolvedAction[] = [];
  for (const [opName, op] of Object.entries(spec.operations)) {
    switch (op.kind) {
      case "resource":
        actions.push(...resourceActions(spec, opName, op, entities, dtos));
        break;
      case "query":
        actions.push(queryAction(opName, op));
        break;
      case "command":
        actions.push(commandAction(opName, op));
        break;
      case "stream":
        actions.push(streamAction(opName, op));
        break;
      case "upload":
        actions.push(uploadAction(opName, op));
        break;
      case "webhook":
        actions.push(webhookAction(opName, op));
        break;
    }
  }
  return actions;
}

export function resolveModel(spec: AppSpec): ResolvedModel {
  const { tenancy, roles } = spec.security;
  // The validator says this first. Resolved all the same, an unknown mode would leave the tenants in one table with nothing between them.
  if (!["single", "sharedSchema", "databasePerTenant"].includes(tenancy.mode)) throw new Error(`Unknown tenancy mode "${tenancy.mode}".`);
  const entities = resolveEntities(spec);
  const dtos = resolveDtos(spec, entities);
  return {
    entities,
    structs: resolveStructs(spec),
    dtos,
    actions: resolveActions(spec, entities, dtos),
    security: resolveSecurity(spec, entities),
    order: { roles: Object.keys(roles), limits: Object.keys(tenancy.limits ?? {}) },
  };
}

/**
 * DTO an operation exposes in a given role. Views bind to operations by name;
 * this answers "which shape does that binding actually see?".
 */
export function operationDto(
  spec: AppSpec,
  operation: string,
  role: "list" | "detail" | "create" | "update",
): string | undefined {
  const op = own(spec.operations, operation);
  if (!op) return undefined;
  switch (op.kind) {
    case "resource":
      return role === "list" ? op.listDto : role === "detail" ? op.detailDto : role === "create" ? op.createDto : op.updateDto;
    case "query":
    case "stream":
    case "upload":
      return role === "list" || role === "detail" ? op.outputDto : undefined;
    case "command":
      return role === "create" || role === "update" ? op.inputDto : op.outputDto;
    case "webhook":
      return role === "create" || role === "update" ? op.inputDto : undefined;
  }
}

/** Entity an operation is bound to, if any. */
export function operationEntity(spec: AppSpec, operation: string): string | undefined {
  const op = own(spec.operations, operation);
  if (!op) return undefined;
  switch (op.kind) {
    case "resource":
    case "query":
    case "command":
      return op.entity;
    case "upload":
      return op.attachToEntity;
    case "stream":
    case "webhook":
      return undefined;
  }
}
