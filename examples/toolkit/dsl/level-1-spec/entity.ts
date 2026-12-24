import type { DeleteBehavior, FieldMap } from "../../core/types.ts";
import type { RelationDef, EntityDef, EntityTrait, RelationCardinality } from "../../../../src/dsl/level-1-spec/entity.ts";

export type { PrimaryKeyStrategy, EntityTrait, RelationCardinality, RelationDef, IndexDef, FullTextIndexDef, InvariantDef, SequenceDef, EntityMetaFieldName, EntityDef, InferEntityShape, DeleteBehavior } from "../../../../src/dsl/level-1-spec/entity.ts";

/**
 * Built-in declarative entity traits.
 * Generators materialize these into the target storage schema, audit hooks,
 * concurrency checks, and API metadata envelopes.
 */
export const ENTITY_TRAITS = [
  "timestamps", // createdAt, createdBy, updatedAt, updatedBy
  "versioned", // monotonic version number for optimistic concurrency (409 conflicts)
  "archivable", // soft-delete / archive lifecycle (archivedAt, archivedBy)
  "tenantScoped", // strict multi-tenant data isolation
  "sharedAcrossTenants", // deliberately the same rows for every tenant (reference data such as countries)
  "owned", // ownerId (+ optional team/department scoping)
  "auditable", // structured field-diff audit log on every write
  "ordered", // explicit user-controlled sort position
  "commentable", // supports threaded comments
  "attachable", // supports file attachments
  "taggable", // supports tenant-scoped tags
] as const satisfies readonly EntityTrait[];

export const RELATION_KINDS = ["belongsTo", "hasMany", "hasOne", "manyToMany"] as const satisfies readonly RelationCardinality[];

export function defineEntity<
  const TFields extends FieldMap,
  const TRelations extends Readonly<Record<string, RelationDef>> = Readonly<Record<string, never>>,
>(
  spec: Omit<EntityDef<TFields, TRelations, keyof TFields & string>, "kind">,
): EntityDef<TFields, TRelations, keyof TFields & string> {
  return {
    kind: "entity",
    ...spec,
  };
}
