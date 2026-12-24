import type { ColumnDef, FormFieldLayoutDef } from "../level-1-spec/view.ts";
import type { CompactApp, CompactEntity, CompactLifecycle, CompactMenuGroup, CompactRelated, CompactRole, CompactState, CompactTransition, DetailFieldDef, SectionBreak } from "./types.ts";

/**
 * What the editor checks while a compact specification is being written.
 *
 * In the ordinary format the parts of a specification refer to each other by
 * name across sections, and a wrong name is found when the specification is
 * validated. In the compact form the fields, the states and the verbs of an
 * entity stand next to the lists that name them, so TypeScript can hold the
 * two against each other as they are typed.
 *
 * `CheckCompactApp<T>` is computed from the literal type of the specification
 * and intersected with it. Where a name must be one of a known set, the type
 * is `OneOf<the set>`; a name outside it is underlined where it stands, and
 * the message lists what it could have been:
 *
 *     Type '"emial"' is not assignable to type '"emial" & MustBeOneOf<"name" | "email" | "id">'
 *
 * Nothing here runs. The validator checks all of it again, and more, on the
 * expanded specification.
 */

/**
 * The names a position accepts. The second member is what makes the message:
 * a plain union would be intersected with the name written into `never`, and
 * TypeScript would then reject the whole surrounding object without saying why.
 */
export type OneOf<Allowed> = Allowed | MustBeOneOf<Allowed>;

interface MustBeOneOf<Allowed> {
  readonly "✖ must be one of": Allowed;
}

/** A mistake that is not a wrong name; the message is the type's argument. */
export interface Mistake<Message extends string> {
  readonly "✖": Message;
}

export type Entities<T> = T extends { readonly entities: infer E } ? E : never;

export type EntityNames<T> = keyof Entities<T> & string;

/** The fields an entity declares. */
export type Own<E> = E extends { readonly fields: infer F } ? keyof F & string : never;

interface TraitFieldNames {
  readonly timestamps: "createdAt" | "createdBy" | "updatedAt" | "updatedBy";
  readonly versioned: "version";
  readonly archivable: "archivedAt" | "archivedBy";
  readonly owned: "ownerId";
  readonly ordered: "position";
}

/** The fields an entity's traits bring. */
type TraitFields<E> = E extends { readonly traits: readonly (infer Trait)[] } ? (Trait extends keyof TraitFieldNames ? TraitFieldNames[Trait] : never) : never;

/** The field holding the lifecycle's state, which need not be declared. */
type StateField<E> = E extends { readonly lifecycle: infer L } ? (L extends { readonly field: infer Name extends string } ? Name : "status") : never;

/**
 * Everything of an entity that a list or a page can show. Written as a
 * condition so that a message spells the names out instead of printing `Shown<…>`.
 */
export type Shown<E> = E extends unknown ? Own<E> | "id" | TraitFields<E> | StateField<E> : never;

export type Access<E> = E extends { readonly access: infer A } ? A : never;

export type Verbs<E> = keyof Access<E> & string;

/** The verbs with a permission of their own; the others point at one of these. */
type OwnVerbs<E> = { [V in Verbs<E>]: Access<E>[V] extends string ? never : V }[Verbs<E>];

/** Every verb another verb can point at, as "Entity.verb". */
type VerbNames<T> = { [N in EntityNames<T>]: `${N}.${OwnVerbs<Entities<T>[N]>}` }[EntityNames<T>];

/** The verbs a field can ask for: held or not held, never by scope. */
type PlainVerbs<E> = { [V in Verbs<E>]: Access<E>[V] extends readonly unknown[] | { readonly scopes: unknown } ? never : V }[Verbs<E>];

type CheckFieldAccess<A, E> = {
  readonly [F in keyof A]: F extends Own<E> | TraitFields<E>
    ? { readonly [How in keyof A[F]]: How extends "read" | "write" ? OneOf<PlainVerbs<E>> : Mistake<`"${How & string}" is not something done with a field; there are read and write`> }
    : Mistake<`there is no field "${F & string}" here`>;
};

/** What an entity's fields ask for, by field. */
export type FieldRules<E> = E extends { readonly fieldAccess: infer A } ? A : Record<never, never>;

type CheckAccess<A, T> = { readonly [V in keyof A]: A[V] extends string ? OneOf<VerbNames<T>> : A[V] };

type States<E> = E extends { readonly lifecycle: { readonly states: infer S } } ? keyof S & string : never;

export type Relations<E> = E extends { readonly relations: infer R } ? R : Record<never, never>;

/** The relations that lead to many records, which is what a related list shows. */
export type Lists<E> = { [R in keyof Relations<E>]: Relations<E>[R] extends { readonly kind: "hasMany" } ? R : never }[keyof Relations<E>] & string;

type EnumNames<T> =
  | (T extends { readonly enums: infer Declared } ? keyof Declared & string : never)
  // The enum a lifecycle's states become.
  | { [N in EntityNames<T>]: Entities<T>[N] extends { readonly lifecycle: object } ? `${N}${Capitalize<StateField<Entities<T>[N]>>}` : never }[EntityNames<T>];

// -- Fields -------------------------------------------------------------------

export type CheckField<F, T> = F extends { readonly type: { readonly kind: "ref"; readonly entity: infer Target extends string } }
  ? string extends Target
    ? F
    : Target extends EntityNames<T>
      ? F
      : // A feature knows only its own entities, and those it says it needs.
        T extends { readonly needs: unknown }
        ? Mistake<`f.ref("${Target}") leads out of this feature: add "${Target}" to its needs`>
        : Mistake<`f.ref("${Target}") names no entity of this application`>
  : F extends { readonly type: { readonly kind: "enum"; readonly enumName: infer Name extends string } }
    ? string extends Name
      ? F
      : Name extends EnumNames<T>
        ? F
        : Mistake<`f.enum("${Name}") names no enum of this application`>
    : F;

export type CheckRelation<R, E, T> = {
  readonly [K in keyof R]: K extends "target" | "through"
    ? OneOf<EntityNames<T>>
    : K extends "foreignKey"
      ? // Where the key sits: on this entity when the relation points away, on the other when it points here.
        R extends { readonly kind: "belongsTo" }
        ? OneOf<Own<E>>
        : R extends { readonly kind: "hasMany" | "hasOne"; readonly target: infer Target extends EntityNames<T> }
          ? OneOf<Own<Entities<T>[Target]>>
          : R[K]
      : R[K];
};

// -- Lifecycle ----------------------------------------------------------------

type CheckState<S, E> = {
  readonly [K in keyof S]: K extends "lockFields" ? readonly OneOf<Own<E>>[] : K extends keyof CompactState ? S[K] : Mistake<`"${K & string}" is not part of a state`>;
};

type CheckTransition<X, E> = {
  readonly [K in keyof X]: K extends "from"
    ? X[K] extends string
      ? OneOf<States<E>>
      : readonly OneOf<States<E>>[]
    : K extends "to"
      ? OneOf<States<E>>
      : K extends "permission"
        ? OneOf<Verbs<E>>
        : K extends keyof CompactTransition
          ? X[K]
          : Mistake<`"${K & string}" is not part of a transition`>;
};

type CheckLifecycle<L, E> = {
  readonly [K in keyof L]: K extends "initial"
    ? OneOf<States<E>>
    : K extends "states"
      ? { readonly [S in keyof L[K]]: CheckState<L[K][S], E> }
      : K extends "transitions"
        ? { readonly [A in keyof L[K]]: CheckTransition<L[K][A], E> }
        : K extends keyof CompactLifecycle
          ? L[K]
          : Mistake<`"${K & string}" is not part of a lifecycle`>;
};

// -- Screens ------------------------------------------------------------------

/** A list of field names, long forms and section breaks, each checked for what it is. */
export type CheckItems<Items, Allowed, Long> = {
  readonly [I in keyof Items]: Items[I] extends string ? OneOf<Allowed> : Items[I] extends SectionBreak ? Items[I] : Long & { readonly field: OneOf<Allowed> };
};

type CheckRelatedList<X, E, T> = {
  readonly [K in keyof X]: K extends "relation"
    ? OneOf<Lists<E>>
    : K extends "columns"
      ? X extends { readonly relation: infer R extends keyof Relations<E> }
        ? Relations<E>[R] extends { readonly target: infer Target extends EntityNames<T> }
          ? CheckItems<X[K], Shown<Entities<T>[Target]>, ColumnDef>
          : X[K]
        : X[K]
      : K extends keyof CompactRelated
        ? X[K]
        : Mistake<`"${K & string}" is not part of a related list`>;
};

/** Mapped over a parameter of its own, which is what keeps a list a list. */
export type CheckRelatedLists<Items, E, T> = { readonly [I in keyof Items]: CheckRelatedList<Items[I], E, T> };

type CheckScope<S, E> = {
  readonly [K in keyof S]: K extends "owner" ? OneOf<Own<E> | TraitFields<E>> : K extends "team" | "department" ? OneOf<Own<E>> : Mistake<`"${K & string}" is not a scope; there are owner, team and department`>;
};

type CheckSort<S, E> = { readonly [K in keyof S]: K extends "field" ? OneOf<Shown<E>> : S[K] };

export type CheckEntity<E, T> = {
  readonly [K in keyof E]: K extends "fields"
    ? { readonly [N in keyof E[K]]: CheckField<E[K][N], T> }
    : K extends "relations"
      ? { readonly [R in keyof E[K]]: CheckRelation<E[K][R], E, T> }
      : K extends "lifecycle"
        ? CheckLifecycle<E[K], E>
        : K extends "access"
          ? CheckAccess<E[K], T>
        : K extends "fieldAccess"
          ? CheckFieldAccess<E[K], E>
        : K extends "displayField"
          ? OneOf<Own<E>>
          : K extends "scope"
            ? CheckScope<E[K], E>
            : K extends "list"
              ? CheckItems<E[K], Shown<E>, ColumnDef>
              : K extends "detail"
                ? CheckItems<E[K], Shown<E>, DetailFieldDef>
                : K extends "form"
                  ? CheckItems<E[K], Own<E>, FormFieldLayoutDef>
                  : K extends "filters" | "summary"
                    ? readonly OneOf<Shown<E>>[]
                    : K extends "subtitle"
                      ? OneOf<Shown<E>>
                      : K extends "sort"
                        ? CheckSort<E[K], E>
                        : K extends "related"
                          ? CheckRelatedLists<E[K], E, T>
                          : K extends keyof CompactEntity
                            ? E[K]
                            : Mistake<`"${K & string}" is not part of a compact entity`>;
};

// -- Roles --------------------------------------------------------------------

/** What a role can be granted for a verb: `true`, or one of the scopes the verb is declared with. */
type Reach<Verb> = Verb extends true ? true : Verb extends readonly (infer Scope)[] ? Scope : Verb extends { readonly scopes: readonly (infer Scope)[] } ? Scope : true;

export type CheckCan<Can, T> = {
  readonly [N in keyof Can]: N extends EntityNames<T>
    ? {
        readonly [V in keyof Can[N]]: V extends OwnVerbs<Entities<T>[N]>
          ? OneOf<Reach<Access<Entities<T>[N]>[V]>>
          : V extends Verbs<Entities<T>[N]>
            ? Mistake<`"${N}.${V}" has no permission of its own; grant the verb it points at`>
            : Mistake<`"${N}" has no verb "${V & string}" in its access`>;
      }
    : Mistake<`"${N & string}" is not an entity of this application`>;
};

type CheckRole<Role, T> = {
  readonly [K in keyof Role]: K extends "can" ? CheckCan<Role[K], T> : K extends keyof CompactRole ? Role[K] : Mistake<`"${K & string}" is not part of a role`>;
};

// -- Application --------------------------------------------------------------

/** What a menu entry or the start page can name: an entity, or a route written under `extend`. */
type Places<T> = EntityNames<T> | (T extends { readonly extend: { readonly routes: infer Routes } } ? keyof Routes & string : never);

type CheckMenu<Items, T> = {
  readonly [I in keyof Items]: Items[I] extends string ? OneOf<Places<T>> : Omit<CompactMenuGroup, "items"> & { readonly items: readonly OneOf<Places<T>>[] };
};

export type CheckCompactApp<T> =
  // When the specification is not a compact application at all (a required part is missing), that alone is reported.
  CompactApp extends T
    ? unknown
    : {
        readonly [K in keyof T]: K extends "entities"
          ? { readonly [N in keyof T[K]]: CheckEntity<T[K][N], T> }
          : K extends "roles"
            ? { readonly [R in keyof T[K]]: CheckRole<T[K][R], T> }
            : K extends "home"
              ? OneOf<Places<T>>
              : K extends "menu"
                ? CheckMenu<T[K], T>
                : K extends keyof CompactApp
                  ? T[K]
                  : Mistake<`"${K & string}" is not part of a compact application`>;
      };
