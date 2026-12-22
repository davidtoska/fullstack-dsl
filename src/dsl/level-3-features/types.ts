import type { LocalizedText } from "../../core/locale.ts";
import type { ClientPlatform } from "../level-1-spec/client.ts";
import type { CompactServer } from "../level-2-compact/client.ts";
import type { CompactApp, CompactEntity, CompactExtension, CompactRole } from "../level-2-compact/types.ts";

/**
 * Level 3: an application as a list of finished features.
 *
 * What level 2 leaves to the author has been decided here: there are three
 * roles (`admin`, `member`, `viewer`), people sign in with a session cookie,
 * and tenants share one database. A feature brings its own data, lifecycle,
 * access and screens.
 *
 * A feature is written in level 2 terms and knows nothing of level 1.
 */

/** The roles every level 3 application has, besides `admin`, who may do everything. */
export type FeatureRole = "member" | "viewer";

export interface Feature<Name extends string = string, Brings extends string = string, Needs extends string = string> {
  /** Unique within the application; problems are reported under `features.<name>`. */
  readonly name: Name;
  readonly enums?: NonNullable<CompactApp["enums"]>;
  /** Data, access and screens together; in a system the screens go to the clients that have the feature. */
  readonly entities: Readonly<Record<Brings, CompactEntity>>;
  /** Entities of other features this one refers to. */
  readonly needs?: readonly Needs[];
  /** What the roles may do with the feature's entities. A role left out may do nothing. */
  readonly can?: Readonly<Partial<Record<FeatureRole, NonNullable<CompactRole["can"]>>>>;
}

export interface FeatureApp {
  readonly id: string;
  readonly name: LocalizedText;
  /** Default `0.1.0`. */
  readonly version?: string;
  /** The first one is the default. Default: English only. */
  readonly locales?: readonly [string, ...string[]];
  /** `many`: anyone can sign up and get a workspace of their own. `one`: a single organisation. */
  readonly tenants: "one" | "many";
  /** In menu order. The first feature with a list is the start page. */
  readonly features: readonly Feature[];
  /** The way down: level 1 parts, passed through level 2 as they stand. */
  readonly extend?: CompactExtension;
}

// ---------------------------------------------------------------------------
// One server, several clients
// ---------------------------------------------------------------------------

export interface FeatureServer extends Omit<FeatureApp, "extend"> {
  readonly extend?: CompactServer["extend"];
}

export interface FeatureClient {
  readonly label: LocalizedText;
  readonly platform: ClientPlatform;
  readonly roles: readonly ["admin" | FeatureRole, ...("admin" | FeatureRole)[]];
  /** In menu order; the first is the start page. */
  readonly features: readonly [string, ...string[]];
}

export interface FeatureSystem {
  readonly server: FeatureServer;
  readonly clients: Readonly<Record<string, FeatureClient>>;
}

type Brings<F> = F extends { readonly entities: infer E } ? keyof E & string : never;
type Brought<F extends readonly Feature[]> = Brings<F[number]>;
type Needed<F> = F extends Feature<string, string, infer Needs> ? Needs : never;
/** Each feature that refers to something no feature brings is marked. */
export type CheckNeeds<F extends readonly Feature[]> = {
  readonly [I in keyof F]: [Exclude<Needed<F[I]>, Brought<F>>] extends [never] ? F[I] : { readonly "✖": `no feature brings "${Exclude<Needed<F[I]>, Brought<F>>}"` };
};

export interface FeatureClientFor<S extends { readonly features: readonly Feature[] }> extends Omit<FeatureClient, "features"> {
  readonly features: readonly [S["features"][number]["name"], ...S["features"][number]["name"][]];
}
