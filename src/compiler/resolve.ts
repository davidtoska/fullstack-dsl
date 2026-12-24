import type { Expr } from "../core/expr.ts";
import type { LocalizedText } from "../core/locale.ts";
import type { FieldDef, FieldMap } from "../core/types.ts";
import type { AuthRequirement, PaginationConfig, RateLimitDef } from "../dsl/level-1-spec/api.ts";
import type { DtoDirection } from "../dsl/level-1-spec/dto.ts";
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

export type IncludeMetaKey = "id" | "version" | "status" | "ownerId" | "position" | "timestamps" | "archived";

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

export interface ActionDraft {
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

// ---------------------------------------------------------------------------
// Security: who may do what, and to which rows
// ---------------------------------------------------------------------------

/** Scopes decided by comparing a field of the record with the actor. */
export type RowScope = "own" | "team" | "department";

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
