import { choice, list } from "../../../core/shape.ts";
import { nameOf } from "../../../core/shapes.ts";
import { f, type FieldDef } from "../../../core/types.ts";
import type { FeatureAdds } from "../types.ts";

/**
 * What the features that hang on others have in common: `about`, which names
 * the entity their records are about, or several.
 */

export type About = string | readonly string[];
/** The entities named. */
export type AboutName<A> = A extends string ? A : A extends readonly (infer Name extends string)[] ? Name : never;
/** The fields that lead to them: `aboutId` for one, and one for each when there are several, `contactId` and `dealId`. */
export type AboutField<A> = A extends string ? "aboutId" : A extends readonly (infer Name extends string)[] ? `${Uncapitalize<Name>}Id` : never;

export const aboutShape = choice([nameOf("the name of an entity", '"Contact"'), list(nameOf("the name of an entity"))], { what: "the name of an entity, or a list of names", example: '"Contact", or ["Contact", "Deal"]' });

export interface Connection<A> {
  readonly needs: readonly AboutName<A>[];
  /** One optional reference for each entity named. */
  readonly fields: Readonly<Record<string, FieldDef>>;
  readonly names: readonly string[];
  /** A relation and a list on the page of each entity named. */
  readonly adds: Readonly<Record<string, FeatureAdds>>;
}

/** The references from `target` to what it is about, and the lists that lead back. */
export function connect<A extends About>(about: A | undefined, relation: string, target: string, columns: readonly string[]): Connection<A> {
  const needs: readonly string[] = typeof about === "string" ? [about] : [...new Set(about)];
  const nameFor = (entity: string): string => (typeof about === "string" ? "aboutId" : `${entity.charAt(0).toLowerCase()}${entity.slice(1)}Id`);
  return {
    needs: needs as readonly AboutName<A>[],
    // Of several, each is called what the entity it leads to is called, which level 3 fills in.
    fields: Object.fromEntries(needs.map((entity) => [nameFor(entity), f.ref(entity, { ...(typeof about === "string" ? { label: { en: "About", nb: "Gjelder" } } : {}), filterable: true })])),
    names: needs.map(nameFor),
    adds: Object.fromEntries(needs.map((entity) => [entity, { relations: { [relation]: { kind: "hasMany", target, foreignKey: nameFor(entity) } }, related: [{ relation, columns }] }])),
  };
}
