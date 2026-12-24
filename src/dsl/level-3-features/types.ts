import type { Diagnostic } from "../../core/diagnostics.ts";
import type { LocalizedText } from "../../core/locale.ts";
import type { FieldDef } from "../../core/types.ts";
import type { ClientPlatform } from "../level-1-spec/client.ts";
import type { RelationDef } from "../level-1-spec/entity.ts";
import type { TenancyConfig } from "../level-1-spec/security.ts";
import type { CompactClient, CompactServer } from "../level-2-compact/client.ts";
import type { CompactApp, CompactEntity, CompactExtension, CompactRelated, CompactRole } from "../level-2-compact/types.ts";

/**
 * Level 3: an application as a list of finished features.
 *
 * What level 2 leaves to the author has been decided here: there are three
 * roles (`admin`, `member`, `viewer`) to begin with, people sign in with a
 * session cookie, and tenants share one database. A feature brings its own
 * data, lifecycle, access and screens.
 *
 * A feature is written in level 2 terms and knows nothing of level 1.
 *
 * The types here are the loose ones the expansion reads; what the editor
 * checks is in `check.ts`.
 */

/** The roles a feature says something about. Besides them there is always `admin`, who may do everything. */
export type FeatureRole = "member" | "viewer";

/** What a feature puts on another feature's entity. */
export interface FeatureAdds {
  /** Relations from that entity to this feature's, by name: `{ tasks: { kind: "hasMany", target: "Task", foreignKey: "aboutId" } }`. */
  readonly relations?: Readonly<Record<string, RelationDef>>;
  /** Lists on the page of each record, after those it has: `[{ relation: "tasks", columns: ["title"] }]`. */
  readonly related?: readonly CompactRelated[];
}

export interface Feature<Name extends string = string, Brings extends string = string, Needs extends string = string, Fields extends string = string> {
  /** Unique within the application; problems are reported under `features.<name>`. */
  readonly name: Name;
  readonly enums?: NonNullable<CompactApp["enums"]>;
  /**
   * Data, access and screens together; in a system the screens go to the
   * clients that have the feature. A reference without a label is called what
   * the entity it leads to is called.
   */
  readonly entities: { readonly [E in Brings]: Omit<CompactEntity, "fields"> & { readonly fields: Readonly<Record<Fields, FieldDef>> } };
  /** Entities of other features this one refers to. The application must have a feature that brings them. */
  readonly needs?: readonly Needs[];
  /** What this feature puts on the entities it needs, by entity: a contact's page can then list its tasks. */
  readonly adds?: Readonly<Record<string, FeatureAdds>>;
  /** What the roles may do with the feature's entities. A role left out may do nothing. */
  readonly can?: Readonly<Partial<Record<FeatureRole, NonNullable<CompactRole["can"]>>>>;
  /** What was wrong with the options the feature was made from (`checkShape` finds it). Reported under the feature's name. */
  readonly problems?: readonly Diagnostic[];
}

/** What an application and the server of a system have in common. */
interface FeatureSettings {
  readonly id: string;
  readonly name: LocalizedText;
  /** Default `0.1.0`. */
  readonly version?: string;
  /** The first one is the default. Default: English only. */
  readonly locales?: readonly [string, ...string[]];
  /** `many`: each organisation has a workspace of its own. `one`: a single organisation. */
  readonly tenants: "one" | "many";
  /**
   * Who can make a new workspace when there are `many`. `open`, the default:
   * anyone. `closed`: only the first visitor, which leaves the generated
   * application with one workspace until something else creates more; a
   * warning says so.
   */
  readonly signup?: "open" | "closed";
  /** In menu order. The first feature with a list is the start page. */
  readonly features: readonly Feature[];
  /**
   * Roles besides `admin`, `member` and `viewer`, with what each may do:
   * `{ seller: { label: "Seller", can: { Deal: { read: true, write: true } } } }`.
   * One called `member` or `viewer` changes that role: what it says of an
   * entity replaces what the entity's feature says.
   */
  readonly roles?: Readonly<Record<string, CompactRole>>;
  /** Demands on passwords, the audit log, and how many requests are let through. */
  readonly security?: NonNullable<CompactApp["security"]>;
  /** What the plans limit: `{ contacts: { counts: "rows", entity: "Contact" } }`. */
  readonly limits?: NonNullable<TenancyConfig["limits"]>;
  /** The plans a workspace can be on; the first is the one it starts with. */
  readonly plans?: NonNullable<TenancyConfig["plans"]>;
}

export interface FeatureApp extends FeatureSettings {
  /** The entity whose list is the start page, or a route given under `extend`. */
  readonly home?: NonNullable<CompactApp["home"]>;
  /** The menu, by entity, in place of one entry for each list: `["Contact", { label: "Work", items: ["Task"] }]`. */
  readonly menu?: NonNullable<CompactApp["menu"]>;
  /** The way down: level 1 parts, passed through level 2 as they stand. */
  readonly extend?: CompactExtension;
}

// ---------------------------------------------------------------------------
// One server, several clients
// ---------------------------------------------------------------------------

export interface FeatureServer extends FeatureSettings {
  readonly extend?: NonNullable<CompactServer["extend"]>;
}

export interface FeatureClient {
  readonly label: LocalizedText;
  readonly platform: ClientPlatform;
  /** `admin`, `member`, `viewer`, or a role the server adds. */
  readonly roles: readonly [string, ...string[]];
  /** In menu order; the first is the start page. */
  readonly features: readonly [string, ...string[]];
  /** The entity whose list is the start page, when it is not the first. */
  readonly home?: NonNullable<CompactClient["home"]>;
  /** The menu, by entity, in place of one entry for each list. */
  readonly menu?: NonNullable<CompactClient["menu"]>;
}

export interface FeatureSystem {
  readonly server: FeatureServer;
  readonly clients: Readonly<Record<string, FeatureClient>>;
}

// ---------------------------------------------------------------------------
// Changing a finished feature
// ---------------------------------------------------------------------------

/** What `customizeFeature` changes about one entity. */
export interface EntityChanges {
  readonly label?: LocalizedText;
  readonly pluralLabel?: LocalizedText;
  /** New texts for fields that are there: `{ company: "Employer" }`. */
  readonly labels?: Readonly<Record<string, LocalizedText>>;
  /** Fields of your own. They come last in the list, the page and the form, where they fit, unless those are given here. */
  readonly addFields?: CompactEntity["fields"];
  /** Fields to do without. They are taken out of the screens as well. */
  readonly dropFields?: readonly string[];
  /** In place of the feature's own list, page, form or filters. */
  readonly list?: NonNullable<CompactEntity["list"]>;
  readonly detail?: NonNullable<CompactEntity["detail"]>;
  readonly form?: NonNullable<CompactEntity["form"]>;
  readonly filters?: NonNullable<CompactEntity["filters"]>;
}

export interface FeatureChanges {
  readonly entities?: Readonly<Record<string, EntityChanges>>;
  /** What a role may do with an entity, in place of what the feature says for the two. */
  readonly can?: NonNullable<Feature["can"]>;
}
