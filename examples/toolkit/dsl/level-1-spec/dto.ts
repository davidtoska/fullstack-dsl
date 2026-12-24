import type { FieldDef, FieldMap } from "../../core/types.ts";
import type { RelationIncludeDef, ComputedDtoFieldDef, ProjectedDtoDef, StandaloneDtoDef, NamedProjection, DtoDirection } from "../../../../src/dsl/level-1-spec/dto.ts";

export type { DtoDirection, RelationIncludeDef, ComputedDtoFieldDef, ProjectedDtoDef, StandaloneDtoDef, DtoDef, NamedProjection } from "../../../../src/dsl/level-1-spec/dto.ts";

/**
 * Data Transfer Object (DTO) definitions.
 *
 * DTOs explicitly decouple API contracts and UI shapes from persistence models.
 * Two authoring styles are supported:
 * 1. Projected DTOs: derived from an Entity via pick/omit + relation includes + computed fields.
 * 2. Standalone DTOs: arbitrary structured payloads (command inputs, dashboard stats, webhook bodies).
 */

export const DTO_DIRECTIONS = ["read", "write", "bidirectional"] as const satisfies readonly DtoDirection[];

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
