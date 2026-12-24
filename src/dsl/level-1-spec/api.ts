import type { Expr } from "../../core/expr.ts";
import type { LocalizedText } from "../../core/locale.ts";
import type { FieldMap } from "../../core/types.ts";
import type { EffectStep } from "./logic.ts";

/**
 * Transport-agnostic API & service operation contracts.
 *
 * Operations describe semantic capabilities (queries, commands, resources,
 * real-time streams, file transfers, inbound webhooks). Target generators map
 * them to HTTP/REST, GraphQL, gRPC, or typed RPC clients without changing
 * the specification.
 */

export type AuthRequirement =
  | { readonly kind: "public" }
  | { readonly kind: "authenticated" }
  | { readonly kind: "permission"; readonly permission: string; readonly featureFlag?: string }
  | { readonly kind: "expression"; readonly rule: Expr<boolean> };

export const ERROR_CATEGORIES = [
  "validation", // e.g. HTTP 422
  "conflict", // e.g. HTTP 409 (optimistic concurrency / invalid transition)
  "unauthorized", // e.g. HTTP 401
  "forbidden", // e.g. HTTP 403
  "notFound", // e.g. HTTP 404
  "rateLimited", // e.g. HTTP 429
  "domainRule", // e.g. HTTP 400 / 422
  "unavailable", // e.g. HTTP 503
] as const;
export type ErrorCategory = (typeof ERROR_CATEGORIES)[number];

export interface DomainErrorDef {
  readonly code: string;
  readonly category: ErrorCategory;
  readonly message: LocalizedText;
  readonly retryable?: boolean;
}

export interface RateLimitDef {
  readonly requestsPerMinute: number;
  readonly keyBy: "ip" | "actor" | "tenant" | "apiKey";
  readonly burst?: number;
}

/** Optional protocol-projection hints (generators may derive defaults if omitted). */
export interface TransportHint {
  readonly http?: {
    readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    readonly path: string;
  };
  readonly graphql?: {
    readonly fieldName: string;
  };
}

export interface PaginationConfig {
  readonly style: "cursor" | "offset";
  readonly defaultPageSize: number;
  readonly maxPageSize: number;
}

export interface QueryOperationDef {
  readonly kind: "query";
  readonly description?: LocalizedText;
  readonly auth: AuthRequirement;
  /** Optional entity this query reads from (enables automatic scoping & pagination). */
  readonly entity?: string;
  /** Typed query parameters / filters. */
  readonly params?: FieldMap;
  /** Output DTO name. */
  readonly outputDto: string;
  /** Whether the output is a paged list, plain list, or single record. */
  readonly cardinality: "one" | "list" | "paged";
  readonly pagination?: PaginationConfig;
  readonly filterableFields?: readonly string[];
  readonly sortableFields?: readonly string[];
  readonly defaultSort?: { readonly field: string; readonly direction: "asc" | "desc" };
  readonly searchable?: boolean;
  readonly defaultWhere?: Expr<boolean>;
  readonly cacheTtlSeconds?: number;
  readonly cacheTags?: readonly string[];
  readonly transport?: TransportHint;
}

export interface CommandOperationDef {
  readonly kind: "command";
  readonly description?: LocalizedText;
  readonly auth: AuthRequirement;
  readonly entity?: string;
  /** Input DTO name (optional for parameterless commands). */
  readonly inputDto?: string;
  /** Path/identity parameters (e.g., `{ id: f.string({ required: true }) }`). */
  readonly params?: FieldMap;
  /** Output DTO name (omit for void / 204 commands). */
  readonly outputDto?: string;
  /** Enforce Idempotency-Key deduplication for safe client retries. */
  readonly idempotent?: boolean;
  /** Require optimistic concurrency version check (returns 409 with current record). */
  readonly optimisticLock?: boolean;
  /** Wrap all steps in a single database transaction (defaults to true). */
  readonly transactional?: boolean;
  /** Declarative steps executed by the command. */
  readonly steps: readonly EffectStep[];
  /** Domain error codes this command may explicitly produce. */
  readonly errors?: readonly string[];
  /** Cache tags invalidated on client/server after success. */
  readonly invalidates?: readonly string[];
  readonly rateLimit?: RateLimitDef;
  readonly transport?: TransportHint;
}

/**
 * High-level CRUD + workflow resource shorthand.
 * Compiles into standard list, get, create, update, archive/restore,
 * transition, history, and CSV export operations using the entity's traits.
 */
export interface ResourceOperationDef {
  readonly kind: "resource";
  readonly entity: string;
  readonly description?: LocalizedText;
  readonly basePath?: string;
  readonly readPermission: string;
  readonly writePermission: string;
  readonly deletePermission?: string;
  readonly listDto: string;
  readonly detailDto: string;
  readonly createDto?: string;
  readonly updateDto?: string;
  readonly pagination?: PaginationConfig;
  readonly defaultSort?: { readonly field: string; readonly direction: "asc" | "desc" };
  readonly enableCreate?: boolean;
  readonly enableUpdate?: boolean;
  readonly enableArchive?: boolean;
  readonly enableDelete?: boolean;
  readonly enableTransitions?: boolean;
  readonly enableHistory?: boolean;
  readonly enableCsvExport?: boolean;
  readonly enableCsvImport?: boolean;
  readonly beforeSave?: readonly EffectStep[];
  readonly afterSave?: readonly EffectStep[];
}

export interface StreamOperationDef {
  readonly kind: "stream";
  readonly description?: LocalizedText;
  readonly auth: AuthRequirement;
  /** Entities or domain events streamed to subscribed clients. */
  readonly topics: readonly string[];
  readonly outputDto: string;
  /** Preferred delivery mechanism; target may fall back cleanly. */
  readonly delivery?: "sse" | "websocket" | "cursorPoll";
  readonly transport?: TransportHint;
}

export interface FileUploadOperationDef {
  readonly kind: "upload";
  readonly description?: LocalizedText;
  readonly auth: AuthRequirement;
  readonly acceptMimeTypes: readonly string[];
  readonly maxSizeBytes: number;
  readonly attachToEntity?: string;
  readonly outputDto: string;
  readonly transport?: TransportHint;
}

export interface InboundWebhookDef {
  readonly kind: "webhook";
  readonly description?: LocalizedText;
  readonly provider: string;
  readonly verification:
    | { readonly kind: "hmacSha256"; readonly header: string; readonly secretEnv: string; readonly timestampToleranceSeconds?: number }
    | { readonly kind: "customHook"; readonly hook: string };
  /**
   * Where the provider's unique event id is found, for idempotent processing:
   * a path into the input DTO (`"data.id"`), or a header written `"header:<Name>"`.
   */
  readonly eventIdPath: string;
  readonly inputDto: string;
  readonly steps: readonly EffectStep[];
  readonly transport?: TransportHint;
}

export type OperationDef =
  | QueryOperationDef
  | CommandOperationDef
  | ResourceOperationDef
  | StreamOperationDef
  | FileUploadOperationDef
  | InboundWebhookDef;

export const op = {
  query<const TOutput extends string>(spec: Omit<QueryOperationDef, "kind" | "outputDto"> & { readonly outputDto: TOutput }): QueryOperationDef & { readonly outputDto: TOutput } {
    return { kind: "query", ...spec };
  },
  command<const TInput extends string = never>(
    spec: Omit<CommandOperationDef, "kind" | "inputDto"> & { readonly inputDto?: TInput },
  ): CommandOperationDef & { readonly inputDto?: NoInfer<TInput> } {
    return { kind: "command", ...spec };
  },
  resource<const TEntity extends string, const TList extends string, const TDetail extends string, const TCreate extends string = never, const TUpdate extends string = never>(
    spec: Omit<ResourceOperationDef, "kind" | "entity" | "listDto" | "detailDto" | "createDto" | "updateDto"> & {
      readonly entity: TEntity;
      readonly listDto: TList;
      readonly detailDto: TDetail;
      readonly createDto?: TCreate;
      readonly updateDto?: TUpdate;
    },
  ): ResourceOperationDef & {
    readonly entity: TEntity;
    readonly listDto: TList;
    readonly detailDto: TDetail;
    readonly createDto?: NoInfer<TCreate>;
    readonly updateDto?: NoInfer<TUpdate>;
  } {
    return { kind: "resource", ...spec };
  },
  stream(spec: Omit<StreamOperationDef, "kind">): StreamOperationDef {
    return { kind: "stream", ...spec };
  },
  upload(spec: Omit<FileUploadOperationDef, "kind">): FileUploadOperationDef {
    return { kind: "upload", ...spec };
  },
  webhook(spec: Omit<InboundWebhookDef, "kind">): InboundWebhookDef {
    return { kind: "webhook", ...spec };
  },
} as const;
