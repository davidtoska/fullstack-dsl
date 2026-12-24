import type { Expr } from "../../core/expr.ts";
import type { LocalizedText } from "../../core/locale.ts";
import type { DeleteBehavior, FieldMap, InferFieldsShape } from "../../core/types.ts";

export type { DeleteBehavior } from "../../core/types.ts";

/**
 * Persistence and domain entity definitions.
 *
 * Entities describe canonical domain models, their persistence invariants,
 * traits (versioning, tenancy, soft delete, auditing), relations, indexes,
 * and cross-field invariants—without coupling to any specific database engine.
 */

export type PrimaryKeyStrategy =
  | { readonly kind: "uuidv7" }
  | { readonly kind: "autoincrement" }
  | { readonly kind: "natural"; readonly field: string }
  | { readonly kind: "composite"; readonly fields: readonly [string, string, ...string[]] };

export type EntityTrait = (readonly [
  "timestamps",
  "versioned",
  "archivable",
  "tenantScoped",
  "sharedAcrossTenants",
  "owned",
  "auditable",
  "ordered",
  "commentable",
  "attachable",
  "taggable",
])[number];

export type RelationCardinality = (readonly ["belongsTo", "hasMany", "hasOne", "manyToMany"])[number];

export interface RelationDef {
  readonly kind: RelationCardinality;
  /** Target entity name. */
  readonly target: string;
  /**
   * Foreign key field name: on self for belongsTo, on the target for
   * hasMany/hasOne, and on the join entity, pointing back at self, for manyToMany.
   */
  readonly foreignKey: string;
  /** Join entity name for manyToMany relations. */
  readonly through?: string;
  /**
   * For manyToMany: the field on the join entity that points at the target.
   * It may be left out when the join entity has exactly one such reference.
   */
  readonly targetKey?: string;
  /** Matching relation name on the target entity, if bidirectional. */
  readonly inverse?: string;
  /**
   * What happens to the referring rows when the record they point at is
   * deleted. The same as `onDelete` on the foreign key field, which is the
   * better place for it: they must agree when both are given.
   */
  readonly onDelete?: DeleteBehavior;
  /**
   * Says that the child is a part of the parent (Invoice -> InvoiceLine). It
   * describes, and changes nothing by itself: deleting the children together
   * with the parent takes `onDelete: "cascade"`.
   */
  readonly ownedByParent?: boolean;
  readonly label?: LocalizedText;
}

export interface IndexDef<TFieldName extends string = string> {
  readonly name?: string;
  readonly fields: readonly [TFieldName, ...TFieldName[]];
  readonly unique?: boolean;
  /** Partial index predicate (e.g. `e.isNull(e.field("archivedAt"))`). */
  readonly where?: Expr<boolean>;
}

export interface FullTextIndexDef<TFieldName extends string = string> {
  readonly name: string;
  readonly fields: readonly [TFieldName, ...TFieldName[]];
}

export interface InvariantDef {
  readonly code: string;
  readonly rule: Expr<boolean>;
  readonly message: LocalizedText;
  /** Optional field name to attach validation feedback to in forms/APIs. */
  readonly targetField?: string;
}

export interface SequenceDef {
  /** Field populated with a gap-free, tenant-scoped sequential number (e.g. INV-2026-0001). */
  readonly field: string;
  readonly prefix: string;
  readonly padding: number;
  readonly resetPeriod?: "never" | "yearly" | "monthly";
}

export type EntityMetaFieldName =
  | "id"
  | "version"
  | "status"
  | "ownerId"
  | "tenantId"
  | "position"
  | "createdAt"
  | "createdBy"
  | "updatedAt"
  | "updatedBy"
  | "archivedAt"
  | "archivedBy";

export interface EntityDef<
  TFields extends FieldMap = FieldMap,
  TRelations extends Readonly<Record<string, RelationDef>> = Readonly<Record<string, RelationDef>>,
  TFieldName extends string = string,
> {
  readonly kind: "entity";
  readonly label: LocalizedText;
  readonly pluralLabel?: LocalizedText;
  readonly description?: LocalizedText;
  readonly primaryKey?: PrimaryKeyStrategy;
  readonly traits?: readonly EntityTrait[];
  readonly fields: TFields;
  readonly relations?: TRelations;
  readonly indexes?: readonly IndexDef<TFieldName | EntityMetaFieldName>[];
  readonly fullText?: readonly FullTextIndexDef<TFieldName>[];
  readonly invariants?: readonly InvariantDef[];
  readonly sequences?: readonly SequenceDef[];
  /** Name of the state machine governing this entity's workflow, if any. */
  readonly stateMachine?: string;
  /** Field storing the current workflow state (defaults to "status" when stateMachine is set). */
  readonly stateField?: TFieldName;
  /** Human-readable display expression or field name used in breadcrumbs, pickers, and audit logs. */
  readonly displayField?: TFieldName;
}

export type InferEntityShape<E extends EntityDef> = InferFieldsShape<E["fields"]> & {
  readonly id: string;
};
