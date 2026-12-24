import type { Expr } from "../../core/expr.ts";
import type { LocalizedText } from "../../core/locale.ts";
import type { FieldDef, FieldMap } from "../../core/types.ts";

/**
 * Data Transfer Object (DTO) definitions.
 *
 * DTOs explicitly decouple API contracts and UI shapes from persistence models.
 * Two authoring styles are supported:
 * 1. Projected DTOs: derived from an Entity via pick/omit + relation includes + computed fields.
 * 2. Standalone DTOs: arbitrary structured payloads (command inputs, dashboard stats, webhook bodies).
 */

export const DTO_DIRECTIONS = ["read", "write", "bidirectional"] as const;
export type DtoDirection = (typeof DTO_DIRECTIONS)[number];

export interface RelationIncludeDef {
  /** Target DTO name used to serialize the included relation. */
  readonly dto: string;
  /** Optional limit for collection includes to prevent unbounded payloads. */
  readonly maxItems?: number;
}

export interface ComputedDtoFieldDef {
  readonly field: FieldDef;
  readonly expr: Expr<unknown>;
}

export interface ProjectedDtoDef {
  readonly kind: "projectedDto";
  readonly sourceEntity: string;
  readonly direction: DtoDirection;
  readonly description?: LocalizedText;
  /** Explicit allowlist of entity fields. Mutually exclusive with `omit`. */
  readonly pick?: readonly string[];
  /** Explicit denylist of entity fields. Mutually exclusive with `pick`. */
  readonly omit?: readonly string[];
  /** Include standard entity metadata fields (id, version, timestamps, status). */
  readonly includeMeta?: boolean | readonly ("id" | "version" | "status" | "ownerId" | "position" | "timestamps" | "archived")[];
  /** Rename entity fields on the wire (`{ entityField: "wireName" }`). */
  readonly rename?: Readonly<Record<string, string>>;
  /** Nested relation projections keyed by relation name on `sourceEntity`. */
  readonly include?: Readonly<Record<string, RelationIncludeDef>>;
  /** Additional computed or aggregated read-only fields. */
  readonly computed?: Readonly<Record<string, ComputedDtoFieldDef>>;
  /** Extra fields not stored directly on the entity (e.g., `reason` on an update DTO). */
  readonly extraFields?: FieldMap;
  /** Whether optimistic concurrency `version` must be supplied on writes. */
  readonly requireVersion?: boolean;
}

export interface StandaloneDtoDef<TFields extends FieldMap = FieldMap> {
  readonly kind: "standaloneDto";
  readonly direction: DtoDirection;
  readonly description?: LocalizedText;
  readonly fields: TFields;
}

export type DtoDef = ProjectedDtoDef | StandaloneDtoDef;

/**
 * A projected DTO that remembers the names it was written with, so that a
 * client's columns can be held against the fields it carries (`client.ts`).
 * `never` stands for a part that was not given.
 */
export type NamedProjection<
  TEntity extends string,
  TPick extends string,
  TOmit extends string,
  TRename extends Readonly<Record<string, string>>,
  TExtra extends string,
> = ProjectedDtoDef & {
  readonly sourceEntity: TEntity;
  readonly names?: { readonly pick: TPick; readonly omit: TOmit; readonly rename: TRename; readonly extra: TExtra };
};

export const dto = {
  fromEntity<
    const TEntity extends string,
    const TPick extends string = never,
    const TOmit extends string = never,
    const TRename extends Readonly<Record<string, string>> = Readonly<Record<never, string>>,
    TInclude extends string = never,
    TComputed extends string = never,
    TExtra extends string = never,
  >(
    spec: Omit<ProjectedDtoDef, "kind" | "sourceEntity" | "pick" | "omit" | "rename" | "include" | "computed" | "extraFields"> & {
      readonly sourceEntity: TEntity;
      readonly pick?: readonly TPick[];
      readonly omit?: readonly TOmit[];
      readonly rename?: TRename;
      readonly include?: Readonly<Record<TInclude, RelationIncludeDef>>;
      readonly computed?: Readonly<Record<TComputed, ComputedDtoFieldDef>>;
      readonly extraFields?: Readonly<Record<TExtra, FieldDef>>;
    },
  ): NamedProjection<TEntity, NoInfer<TPick>, NoInfer<TOmit>, NoInfer<TRename>, NoInfer<TInclude | TComputed | TExtra>> {
    return { kind: "projectedDto", ...spec };
  },
  define<const TFields extends FieldMap>(
    spec: Omit<StandaloneDtoDef<TFields>, "kind">,
  ): StandaloneDtoDef<TFields> {
    return { kind: "standaloneDto", ...spec };
  },
} as const;
