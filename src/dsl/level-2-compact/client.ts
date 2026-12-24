import type { LocalizedText } from "../../core/locale.ts";
import type { ClientPlatform } from "../level-1-spec/client.ts";
import type { ColumnDef, FormFieldLayoutDef } from "../level-1-spec/view.ts";
import type { Access, CheckCompactApp, Entities, EntityNames, FieldRules, Lists, Mistake, Own, Relations, Shown } from "./check.ts";
import type { CompactApp, CompactEntity, CompactExtension, CompactMenuGroup, CompactRelated, DetailFieldDef, SectionBreak } from "./types.ts";

/**
 * One system in the compact form: `CompactApp` divided in two.
 *
 * The server keeps what an entity is and who may do what with it. How it is
 * listed, shown and edited is said by each client for itself, so a customer
 * portal and a back office can show the same ticket differently.
 */

/** The parts of an entity that are about showing it. Kept as a value, because the expansion divides by it too. */
export const SCREEN_PARTS = ["screens", "path", "list", "filters", "empty", "detail", "subtitle", "summary", "related", "form", "newLabel", "menu"] as const satisfies readonly (keyof CompactEntity)[];
export type ScreenPart = (typeof SCREEN_PARTS)[number];

export type CompactScreens = Pick<CompactEntity, ScreenPart>;
export type CompactServerEntity = Omit<CompactEntity, ScreenPart>;
export type ClientExtension = "routes" | "views" | "navigation";

export interface CompactServer extends Omit<CompactApp, "entities" | "home" | "menu" | "ui" | "extend" | "screens"> {
  readonly entities: Readonly<Record<string, CompactServerEntity>>;
  readonly extend?: Omit<CompactExtension, ClientExtension>;
}

export interface CompactClient extends Pick<CompactApp, "home" | "menu" | "ui"> {
  readonly label: LocalizedText;
  readonly description?: LocalizedText;
  readonly platform: ClientPlatform;
  readonly roles: readonly [string, ...string[]];
  /** What the client shows, by entity. An entity left out is not in this client. */
  readonly screens: Readonly<Record<string, CompactScreens>>;
  readonly extend?: Pick<CompactExtension, ClientExtension>;
}

export interface CompactSystem {
  readonly server: CompactServer;
  readonly clients: Readonly<Record<string, CompactClient>>;
}

// ---------------------------------------------------------------------------
// What the editor checks
// ---------------------------------------------------------------------------

/** A server that has screens in it is told where they go. */
export type CheckCompactServer<T> = CheckCompactApp<T> & {
  readonly entities: { readonly [N in EntityNames<T>]: { readonly [P in ScreenPart & keyof Entities<T>[N]]: Mistake<`"${P}" is about showing ${N}; it belongs in a client's screens`> } };
} & { readonly [P in keyof T & ("home" | "menu" | "ui" | "screens")]: Mistake<`"${P}" belongs in a client`> } & (T extends { readonly extend: infer X }
    ? { readonly extend: { readonly [P in keyof X & ClientExtension]: Mistake<`"${P}" belong in a client's extend`> } }
    : unknown);

type RoleMap<S> = S extends { readonly roles: infer R } ? R : never;
/** Written as a condition so that a message lists the roles instead of printing the server they are taken from. */
export type RoleNames<S> = S extends { readonly roles: infer R } ? keyof R & string : never;

/** Whether a role holds a verb. A verb that points at another is held where it points. */
type Holds<Role, S, N, V> = Role extends { readonly admin: true }
  ? true
  : N extends EntityNames<S>
    ? V extends keyof Access<Entities<S>[N]>
      ? Access<Entities<S>[N]>[V] extends `${infer N2}.${infer V2}`
        ? Holds<Role, S, N2, V2>
        : Role extends { readonly can: { readonly [K in N]: { readonly [K2 in V]: unknown } } }
          ? true
          : false
      : false
    : false;
/** Whether any of the roles does: `Holds` is `boolean` when only some do. */
type AnyHolds<S, R extends RoleNames<S>, N, V extends string> = true extends { [Role in R]: Holds<RoleMap<S>[Role], S, N, V> }[R] ? true : false;

/** The entities with a `verb` in their access that one of the roles `R` holds. */
export type EntitiesWith<S, R extends RoleNames<S>, V extends string> = {
  [N in EntityNames<S>]: V extends keyof Access<Entities<S>[N]> ? (AnyHolds<S, R, N, V> extends true ? N : never) : never;
}[EntityNames<S>];

/** The fields that ask for a verb none of the roles `R` holds. */
type ClosedTo<S, R extends RoleNames<S>, N extends EntityNames<S>, How extends "read" | "write", Rules = FieldRules<Entities<S>[N]>> = {
  [F in keyof Rules]: Rules[F] extends { readonly [K in How]: infer V extends string } ? (AnyHolds<S, R, N, V> extends true ? never : F) : never;
}[keyof Rules];
/** The fields of an entity that somebody using the client can see, and those they can fill in. */
type Visible<S, R extends RoleNames<S>, N extends EntityNames<S>> = Exclude<Shown<Entities<S>[N]>, ClosedTo<S, R, N, "read">>;
type Editable<S, R extends RoleNames<S>, N extends EntityNames<S>> = Exclude<Own<Entities<S>[N]>, ClosedTo<S, R, N, "read"> | ClosedTo<S, R, N, "write">>;

type Items<Field extends string, Long> = readonly (Field | (Omit<Long, "field"> & { readonly field: Field }) | SectionBreak)[];
type Columns<Field extends string> = readonly (Field | (Omit<ColumnDef, "field"> & { readonly field: Field }))[];

type RelatedTo<S, E, R extends RoleNames<S>> = {
  [Rel in Lists<E>]: Relations<E>[Rel] extends { readonly target: infer Target extends EntityNames<S> }
    ? Omit<CompactRelated, "relation" | "columns"> & { readonly relation: Rel; readonly columns: Columns<Visible<S, R, Target>> }
    : never;
}[Lists<E>];

/** The screens a client can have for one entity: the fields its roles can see, and a form only when one of the client's roles can save it. */
export type ScreensFor<S, N extends EntityNames<S>, R extends RoleNames<S>, E = Entities<S>[N]> = Omit<
  CompactScreens,
  "list" | "filters" | "detail" | "subtitle" | "summary" | "related" | "form" | "newLabel"
> & {
  readonly list?: Columns<Visible<S, R, N>>;
  readonly filters?: readonly Visible<S, R, N>[];
  readonly detail?: Items<Visible<S, R, N>, DetailFieldDef>;
  readonly subtitle?: Visible<S, R, N>;
  readonly summary?: readonly Visible<S, R, N>[];
  readonly related?: readonly RelatedTo<S, E, R>[];
} & (N extends EntitiesWith<S, R, "write"> ? { readonly form?: Items<Editable<S, R, N>, FormFieldLayoutDef>; readonly newLabel?: LocalizedText } : { readonly [P in "form" | "newLabel"]?: Mistake<`none of this client's roles can write ${N}, so a form could never be saved`> });

export type CompactClientFor<S, R extends RoleNames<S>, N extends EntitiesWith<S, R, "read">, Route extends string> = Omit<CompactClient, "roles" | "screens" | "home" | "menu" | "extend"> & {
  readonly roles: readonly [R, ...R[]];
  readonly screens: { readonly [K in N]: ScreensFor<S, K, R> };
  /** An entity of `screens`, or a route given under `extend`. */
  readonly home?: NoInfer<N | Route>;
  readonly menu?: readonly (NoInfer<N | Route> | (Omit<CompactMenuGroup, "items"> & { readonly items: readonly NoInfer<N | Route>[] }))[];
  readonly extend?: Omit<NonNullable<CompactClient["extend"]>, "routes"> & { readonly routes?: Readonly<Record<Route, NonNullable<CompactExtension["routes"]>[string]>> };
};
