import { error, type Diagnostic } from "../../core/diagnostics.ts";
import { closestMatch, own } from "../../core/naming.ts";
import { checkShape } from "../../core/shape.ts";
import { isHidden, type FieldDef } from "../../core/types.ts";
import type { RelationDef } from "../level-1-spec/entity.ts";
import { fieldOf, fitsInForm, fitsInList } from "../level-2-compact/auto.ts";
import type { CompactEntity, CompactRelated } from "../level-2-compact/types.ts";
import { featureChangesShape } from "./shapes.ts";
import type { EntityChanges, Feature, FeatureAdds, FeatureChanges } from "./types.ts";

type Relations = Readonly<Record<string, RelationDef>>;

/** The entities that the fields of some entities refer to. */
const refsOf = (entities: Feature["entities"]): string[] => Object.values(entities).flatMap((entity) => Object.values(entity.fields).flatMap((def) => (def.type.kind === "ref" ? [def.type.entity] : [])));
const mapValues = <T, U>(map: Readonly<Record<string, T>>, change: (value: T, name: string) => U): Record<string, U> => Object.fromEntries(Object.entries(map).map(([name, value]) => [name, change(value, name)]));
/** An object with what is `undefined` left out. */
const given = <T extends object>(value: { readonly [K in keyof T]: T[K] | undefined }): T => Object.fromEntries(Object.entries(value).filter(([, part]) => part !== undefined)) as T;

/** Applies `changes` to a feature. What is wrong with them travels with the feature, and is reported under its name. */
export function applyChanges(feature: Feature, changes: FeatureChanges): Feature {
  const { diagnostics } = checkShape(changes, featureChangesShape, "changes");
  if (diagnostics.length > 0) return { ...feature, problems: [...(feature.problems ?? []), ...diagnostics] };

  const problems: Diagnostic[] = [];
  const suggest = (name: string, names: readonly string[]): string => {
    const known = closestMatch(name, names);
    return known !== undefined ? `Did you mean "${known}"?` : `There are: ${names.join(", ")}.`;
  };
  const isBrought = (name: string, path: string): boolean => {
    if (own(feature.entities, name) !== undefined) return true;
    problems.push(error("FEATURE_UNKNOWN_ENTITY", path, `The feature "${feature.name}" does not bring "${name}", so there is nothing to change.`, suggest(name, Object.keys(feature.entities))));
    return false;
  };

  const wanted = new Map<string, EntityChanges>();
  for (const [name, change] of Object.entries(changes.entities ?? {})) {
    const path = `changes.entities.${name}`;
    if (!isBrought(name, path)) continue;
    wanted.set(name, change);
    const fields = own(feature.entities, name)?.fields ?? {};
    const unknown = (field: string, at: string): void => {
      if (own(fields, field) === undefined) problems.push(error("FEATURE_UNKNOWN_FIELD", at, `"${field}" is not a field of "${name}".`, suggest(field, Object.keys(fields))));
    };
    change.dropFields?.forEach((field, i) => unknown(field, `${path}.dropFields[${i}]`));
    for (const field of Object.keys(change.labels ?? {})) if (own(change.addFields, field) === undefined) unknown(field, `${path}.labels.${field}`);
    for (const field of Object.keys(change.addFields ?? {})) {
      if (own(fields, field) === undefined || change.dropFields?.includes(field) === true) continue;
      problems.push(error("FEATURE_FIELD_EXISTS", `${path}.addFields.${field}`, `"${name}" already has a field "${field}".`, `Give it another text with labels: { ${field}: "..." }, or put yours in its place by naming it under dropFields as well.`));
    }
  }
  for (const [role, entities] of Object.entries(changes.can ?? {})) {
    for (const name of Object.keys(entities ?? {})) isBrought(name, `changes.can.${role}.${name}`);
  }
  if (problems.length > 0) return { ...feature, problems: [...(feature.problems ?? []), ...problems] };

  // -- A field that is gone takes what leaned on it along ---------------------

  /** Dropped, and not put back with another definition. */
  const isDropped = (entity: string | undefined, field: string | undefined): boolean => {
    const change = entity !== undefined ? wanted.get(entity) : undefined;
    return field !== undefined && change?.dropFields?.includes(field) === true && own(change.addFields, field) === undefined;
  };
  const relationsLeft = (relations: Relations, holder?: string): Relations =>
    Object.fromEntries(Object.entries(relations).filter(([, relation]) => !isDropped(relation.kind === "belongsTo" ? holder : relation.kind === "manyToMany" ? relation.through : relation.target, relation.foreignKey)));
  const relatedLeft = (related: readonly CompactRelated[], relations: Relations): CompactRelated[] =>
    related
      .filter((list) => own(relations, list.relation) === undefined || own(relationsLeft(relations), list.relation) !== undefined)
      .map((list) => ({ ...list, columns: list.columns.filter((column) => !isDropped(own(relations, list.relation)?.target, fieldOf(column))) }));

  const entities = mapValues(feature.entities, (entity, name): CompactEntity => {
    const change = wanted.get(name) ?? {};
    const added = Object.entries(change.addFields ?? {});
    const fields = Object.fromEntries(
      [...Object.entries(entity.fields).filter(([field]) => !isDropped(name, field) && own(change.addFields, field) === undefined), ...added].map(([field, def]): [string, FieldDef] => {
        const label = own(change.labels, field);
        return [field, label !== undefined ? { ...def, label } : def];
      }),
    );
    /** The feature's own part without the dropped fields, and with those of the added ones that fit there. */
    const part = <T extends string | object>(own_: readonly T[] | undefined, given_: readonly T[] | undefined, fits: (def: FieldDef) => boolean): readonly T[] | undefined => {
      if (given_ !== undefined || own_ === undefined) return given_;
      const kept = own_.filter((entry) => !isDropped(name, fieldOf(entry)));
      const extra = added.filter(([field, def]) => fits(def) && !kept.some((entry) => fieldOf(entry) === field)).map(([field]) => field as T);
      return kept.length + extra.length > 0 ? [...kept, ...extra] : undefined;
    };
    const { displayField, subtitle, sort, relations, related, fieldAccess, ...rest } = entity;
    return given<CompactEntity>({
      ...rest,
      label: change.label ?? entity.label,
      pluralLabel: change.pluralLabel ?? entity.pluralLabel,
      fields,
      displayField: isDropped(name, displayField) ? undefined : displayField,
      subtitle: isDropped(name, subtitle) ? undefined : subtitle,
      sort: isDropped(name, sort?.field) ? undefined : sort,
      fieldAccess: fieldAccess !== undefined ? Object.fromEntries(Object.entries(fieldAccess).filter(([field]) => !isDropped(name, field))) : undefined,
      relations: relations !== undefined ? relationsLeft(relations, name) : undefined,
      related: related !== undefined ? relatedLeft(related, relations ?? {}) : undefined,
      summary: entity.summary?.filter((field) => !isDropped(name, field)),
      list: part(entity.list, change.list, fitsInList),
      detail: part(entity.detail, change.detail, (def) => !isHidden(def)),
      form: part(entity.form, change.form, fitsInForm),
      filters: part(entity.filters, change.filters, () => false),
    });
  });

  const adds = Object.fromEntries(
    Object.entries(feature.adds ?? {}).flatMap(([name, { relations = {}, related = [] }]): [string, FeatureAdds][] => {
      const left = { relations: relationsLeft(relations), related: relatedLeft(related, relations) };
      return Object.keys(left.relations).length + left.related.length > 0 ? [[name, left]] : [];
    }),
  );
  // An entity that was needed only for a reference that is gone is not needed any more.
  const [before, after] = [refsOf(feature.entities), refsOf(entities)];
  const needs = [...new Set([...(feature.needs ?? []).filter((name) => after.includes(name) || !before.includes(name)), ...after])].filter((name) => own(entities, name) === undefined);

  const { needs: _needs, adds: _adds, can, ...kept } = feature;
  const roles = { member: { ...can?.member, ...changes.can?.member }, viewer: { ...can?.viewer, ...changes.can?.viewer } };
  return { ...kept, entities, ...(needs.length > 0 ? { needs } : {}), ...(Object.keys(adds).length > 0 ? { adds } : {}), can: roles };
}
