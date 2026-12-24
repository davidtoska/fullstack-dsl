import type { QueryOperationDef, CommandOperationDef, ResourceOperationDef, StreamOperationDef, FileUploadOperationDef, InboundWebhookDef, ErrorCategory } from "../../../../src/dsl/level-1-spec/api.ts";

export type { AuthRequirement, ErrorCategory, DomainErrorDef, RateLimitDef, TransportHint, PaginationConfig, QueryOperationDef, CommandOperationDef, ResourceOperationDef, StreamOperationDef, FileUploadOperationDef, InboundWebhookDef, OperationDef } from "../../../../src/dsl/level-1-spec/api.ts";

export const ERROR_CATEGORIES = [
  "validation", // e.g. HTTP 422
  "conflict", // e.g. HTTP 409 (optimistic concurrency / invalid transition)
  "unauthorized", // e.g. HTTP 401
  "forbidden", // e.g. HTTP 403
  "notFound", // e.g. HTTP 404
  "rateLimited", // e.g. HTTP 429
  "domainRule", // e.g. HTTP 400 / 422
  "unavailable", // e.g. HTTP 503
] as const satisfies readonly ErrorCategory[];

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
