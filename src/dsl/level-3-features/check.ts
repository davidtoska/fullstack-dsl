import type { LocalizedText } from "../../core/locale.ts";
import type { FieldDef, FieldMap } from "../../core/types.ts";
import type { EntityMetaFieldName } from "../level-1-spec/entity.ts";
import type { AccessScope } from "../level-1-spec/security.ts";
import type { ColumnDef, FormFieldLayoutDef } from "../level-1-spec/view.ts";
import type { CheckCan, CheckEntity, CheckItems, CheckRelatedLists, CheckRelation, Entities, Mistake, OneOf } from "../level-2-compact/check.ts";
import type { CompactEntity, CompactExtension, CompactMenuGroup, CompactRole, DetailFieldDef } from "../level-2-compact/types.ts";
import type { EntityChanges, Feature, FeatureAdds, FeatureApp, FeatureChanges, FeatureClient, FeatureRole, FeatureServer } from "./types.ts";

/**
 * What the editor checks at level 3. A feature is held to the rules of level 2
 * (`level-2-compact/check.ts`, which also explains how the messages come
 * about), and an application to what its features bring.
 */

// ---------------------------------------------------------------------------
// One feature
// ---------------------------------------------------------------------------

type NeedsOf<F> = F extends { readonly needs: readonly (infer N extends string)[] } ? N : never;

/** An entity of another feature. Nothing is known about it here but that it is there. */
interface Elsewhere {
  readonly fields: FieldMap;
  readonly access: Readonly<Record<string, true>>;
}

/** A feature as level 2 would see it: its own entities, and those it needs. */
type World<F> = { readonly entities: Entities<F> & { readonly [N in NeedsOf<F>]: Elsewhere }; readonly needs: true } & (F extends { readonly enums: infer E } ? { readonly enums: E } : unknown);

type CheckAdds<A, F> = {
  readonly [E in keyof A]: E extends NeedsOf<F>
    ? {
        readonly [K in keyof A[E]]: K extends "relations"
          ? { readonly [R in keyof A[E][K]]: CheckRelation<A[E][K][R], Elsewhere, World<F>> }
          : K extends "related"
            ? CheckRelatedLists<A[E][K], A[E], World<F>>
            : K extends keyof FeatureAdds
              ? A[E][K]
              : Mistake<`"${K & string}" is not something a feature adds; there are relations and related`>;
      }
    : Mistake<`a feature adds only to what it needs: add "${E & string}" to needs`>;
};

export type CheckFeature<F> =
  // A feature whose parts are not known by name, or something that is no feature at all, which alone is then reported.
  Feature extends F
    ? unknown
    : {
        readonly [K in keyof F]: K extends "entities"
          ? { readonly [N in keyof F[K]]: CompactEntity extends F[K][N] ? unknown : CheckEntity<F[K][N], World<F>> }
          : K extends "can"
            ? { readonly [R in keyof F[K]]: R extends FeatureRole ? CheckCan<F[K][R], { readonly entities: Entities<F> }> : Mistake<`a feature speaks of member and viewer; give "${R & string}" its rights under the application's roles`> }
            : K extends "adds"
              ? CheckAdds<F[K], F>
              : K extends keyof Feature
                ? F[K]
                : Mistake<`"${K & string}" is not part of a feature`>;
      };

// ---------------------------------------------------------------------------
// The features of an application
// ---------------------------------------------------------------------------

/** `features.contacts` without its parentheses is let through this far, so that the mistake can be named. */
export type FeatureOrMaker = Feature | (() => Feature);

type Brings<F> = F extends { readonly entities: infer E } ? keyof E & string : never;

/** The entities the features bring between them. */
export type Brought<F extends readonly unknown[]> = Brings<F[number]>;

type Needed<F> = F extends { readonly needs?: infer N } ? (N extends readonly (infer Name extends string)[] ? (string extends Name ? never : Name) : never) : never;

/** Marks a feature that refers to something no feature brings, and one that was named and not called. */
export type CheckNeeds<F extends readonly unknown[]> = {
  readonly [I in keyof F]: F[I] extends (...options: never[]) => { readonly name: infer Name extends string }
    ? Mistake<`call it, with parentheses: features.${Name}()`>
    : [Exclude<Needed<F[I]>, Brought<F>>] extends [never]
      ? F[I]
      : Mistake<`no feature brings "${Exclude<Needed<F[I]>, Brought<F>>}"`>;
};

/** A role's rights, by entities that are there. The verbs are checked when the specification is compiled. */
type RolesFor<Names extends string> = Readonly<Record<string, Omit<CompactRole, "can"> & { readonly can?: { readonly [E in Names]?: Readonly<Record<string, AccessScope | true>> } }>>;

type MenuOf<Names extends string> = readonly (Names | (Omit<CompactMenuGroup, "items"> & { readonly items: readonly Names[] }))[];

export type FeatureAppFor<F extends readonly unknown[], Route extends string> = Omit<FeatureApp, "features" | "roles" | "home" | "menu" | "extend"> & {
  readonly features: F & CheckNeeds<F>;
  readonly roles?: RolesFor<NoInfer<Brought<F>>>;
  readonly home?: NoInfer<Brought<F> | Route>;
  readonly menu?: MenuOf<NoInfer<Brought<F> | Route>>;
  readonly extend?: Omit<CompactExtension, "routes"> & { readonly routes?: Readonly<Record<Route, NonNullable<CompactExtension["routes"]>[string]>> };
};

export type FeatureServerFor<F extends readonly unknown[], R> = Omit<FeatureServer, "features" | "roles"> & {
  readonly features: F & CheckNeeds<F>;
  readonly roles?: R & RolesFor<NoInfer<Brought<F>>>;
};

/** A server as it was written: which features and which roles it has is still known. */
export type DefinedServer<F extends readonly unknown[], R> = Omit<FeatureServer, "features" | "roles"> & { readonly features: F; readonly roles?: R };

type AddedRoles<S> = S extends { readonly roles?: infer R } ? (R extends object ? (string extends keyof R ? never : keyof R & string) : never) : never;

/** Spelled out, and as a condition, so that a message lists them. */
type RoleOf<S> = "admin" | "member" | "viewer" | AddedRoles<S> extends infer Role extends string ? Role : never;

export interface FeatureClientFor<S extends { readonly features: readonly Feature[] }> extends Omit<FeatureClient, "roles" | "features" | "home" | "menu"> {
  readonly roles: readonly [RoleOf<S>, ...RoleOf<S>[]];
  readonly features: readonly [S["features"][number]["name"], ...S["features"][number]["name"][]];
  readonly home?: Brought<S["features"]>;
  readonly menu?: MenuOf<Brought<S["features"]>>;
}

// ---------------------------------------------------------------------------
// Changes to a feature
// ---------------------------------------------------------------------------

type FieldsOf<F, E> = Entities<F> extends infer M ? (E extends keyof M ? (M[E] extends { readonly fields: infer X } ? keyof X & string : never) : never) : never;

type ChangesOf<C, E> = C extends { readonly entities: infer M } ? (E extends keyof M ? M[E] : unknown) : unknown;

type Dropped<X> = X extends { readonly dropFields: readonly (infer N)[] } ? N : never;

type Added<X> = X extends { readonly addFields: infer A } ? keyof A & string : never;

/** The fields of an entity once it has been changed. Written as a condition so that a message spells the names out. */
type Remaining<F, E, X> = Exclude<FieldsOf<F, E>, Dropped<X>> | Added<X> extends infer Names extends string ? Names : never;

type CheckEntityChanges<X, F, E, Now = Remaining<F, E, X>> = {
  readonly [K in keyof X]: K extends "dropFields"
    ? readonly OneOf<FieldsOf<F, E>>[]
    : K extends "labels"
      ? { readonly [N in keyof X[K]]: N extends Now ? LocalizedText : Mistake<`"${E & string}" has no field "${N & string}"`> }
      : K extends "list"
        ? CheckItems<X[K], Now | EntityMetaFieldName, ColumnDef>
        : K extends "detail"
          ? CheckItems<X[K], Now | EntityMetaFieldName, DetailFieldDef>
          : K extends "form"
            ? CheckItems<X[K], Now, FormFieldLayoutDef>
            : K extends "filters"
              ? readonly OneOf<Now | EntityMetaFieldName>[]
              : K extends keyof EntityChanges
                ? X[K]
                : Mistake<`"${K & string}" is not something that can be changed here`>;
};

export type CheckChanges<C, F> = FeatureChanges extends C
  ? unknown
  : {
      readonly [K in keyof C]: K extends "entities"
        ? { readonly [E in keyof C[K]]: E extends keyof Entities<F> ? CheckEntityChanges<C[K][E], F, E> : Mistake<`this feature does not bring "${E & string}"`> }
        : K extends "can"
          ? { readonly [R in keyof C[K]]: { readonly [E in keyof C[K][R]]: E extends keyof Entities<F> ? C[K][R][E] : Mistake<`this feature does not bring "${E & string}"`> } }
          : K extends keyof FeatureChanges
            ? C[K]
            : Mistake<`"${K & string}" is not something that can be changed here`>;
    };

type NewRefs<C> = C extends { readonly entities: infer M } ? { [E in keyof M]: M[E] extends { readonly addFields: infer A } ? { [N in keyof A]: A[N] extends { readonly type: { readonly kind: "ref"; readonly entity: infer T extends string } } ? T : never }[keyof A] : never }[keyof M] : never;

/** The feature that comes out, which can be changed again: its entities have the fields that are left and those that were added. */
export type CustomizedFeature<F extends Feature, C> = Omit<Feature, "name" | "entities" | "needs"> & {
  readonly name: F["name"];
  readonly entities: { readonly [E in Brings<F>]: Omit<CompactEntity, "fields"> & { readonly fields: Readonly<Record<Remaining<F, E, ChangesOf<C, E>>, FieldDef>> } };
  readonly needs?: readonly (Needed<F> | Exclude<NewRefs<C>, Brings<F>>)[];
};
