import type { Expr } from "../../core/expr.ts";
import type { I18nConfig, LocalizedText } from "../../core/locale.ts";
import type { EnumDef, FieldDef, FieldMap, SemanticTone, StructDef } from "../../core/types.ts";
import type { DomainErrorDef, OperationDef } from "../level-1-spec/api.ts";
import type { AppMetadata } from "../level-1-spec/app.ts";
import type { AsyncConfig } from "../level-1-spec/async.ts";
import type { DtoDef } from "../level-1-spec/dto.ts";
import type { EntityTrait, FullTextIndexDef, IndexDef, InvariantDef, PrimaryKeyStrategy, RelationDef, SequenceDef } from "../level-1-spec/entity.ts";
import type { CustomHookDef, EffectStep, StateMachineDef } from "../level-1-spec/logic.ts";
import type { AccessScope, AuthScheme, PermissionDef, RowPolicyDef, SecurityConfig, TenancyConfig } from "../level-1-spec/security.ts";
import type { ColumnDef, DetailSectionDef, FormFieldLayoutDef, NavGroupDef, RouteDef, UiConfig, ViewDef } from "../level-1-spec/view.ts";

/**
 * The compact form: a smaller way to write a specification.
 *
 * Everything about an entity stands in one place: its fields, its lifecycle,
 * who may do what with it, and how it is listed, shown and edited. What
 * follows mechanically from that (DTOs, the resource operation, permissions,
 * row policies, views, routes, the menu) is written out by `expandCompactApp`,
 * and the result is an ordinary `AppSpec` that goes through the same
 * validation and the same generators as one written by hand.
 *
 * Three things are deliberate:
 *
 * - Names are derived, access is not. A permission gets its name from the
 *   entity and the verb (`ticket.read`), but which role holds it, and with
 *   what reach, is always written. A role that is given nothing can do nothing.
 * - Tenants are kept apart unless told otherwise. With more than one tenant,
 *   every entity is tenant-scoped unless it carries `sharedAcrossTenants`.
 * - Nothing is closed off. Whatever the conventions do not cover is written
 *   in the ordinary format under `extend`, and a part given there replaces
 *   the derived part of the same name.
 *
 * The types in this file are the loose ones the expansion reads. What an
 * author's editor checks is stricter (`check.ts`): a field name in a list
 * must be a field of that entity, a state must be a state of that lifecycle.
 */

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

export interface CompactState {
  readonly label: LocalizedText;
  readonly description?: LocalizedText;
  readonly tone?: SemanticTone;
  readonly terminal?: boolean;
  /** Fields that can no longer be changed in this state. */
  readonly lockFields?: readonly string[];
  /** Nothing about the record can be changed in this state; the edit button goes away. */
  readonly readOnlyRecord?: boolean;
}

export interface CompactTransition {
  readonly label: LocalizedText;
  readonly from: string | readonly string[];
  readonly to: string;
  /** A verb of the entity's `access`. Without one, the transition takes the `write` verb. */
  readonly permission?: string;
  readonly guard?: Expr<boolean>;
  readonly guardMessage?: LocalizedText;
  /** Fields asked for when the transition is taken; they become a DTO of their own. */
  readonly input?: FieldMap;
  /** Instead of `input`: the name of a DTO given under `extend`. */
  readonly inputDto?: string;
  readonly requireReason?: boolean;
  readonly confirm?: LocalizedText;
  readonly tone?: SemanticTone;
  readonly effects?: readonly EffectStep[];
}

/**
 * The states a record moves through. The states are declared once: the status
 * field and its enum are derived from them unless the entity declares the
 * field itself.
 */
export interface CompactLifecycle {
  /** The field holding the state. Default `status`. */
  readonly field?: string;
  readonly initial: string;
  /** In the order they are shown. */
  readonly states: Readonly<Record<string, CompactState>>;
  /** Keyed by action name. */
  readonly transitions: Readonly<Record<string, CompactTransition>>;
}

// ---------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------

/**
 * One thing that can be done with an entity's records.
 *
 * `true`: a role either may or may not. A list of scopes: a role is granted
 * one of them. The long form adds what a permission can carry besides.
 *
 * A name, `"Issue.write"`, says the verb is guarded by another verb's
 * permission, on this entity or another: whoever may write an issue may write
 * its links. Such a verb has no permission of its own and is granted where it
 * points.
 */
export type CompactVerb =
  | true
  | readonly AccessScope[]
  | `${string}.${string}`
  | {
      readonly scopes?: readonly AccessScope[];
      readonly description?: LocalizedText;
      readonly sensitive?: boolean;
      readonly requireDualApproval?: boolean;
    };

/**
 * The verbs one field asks for, on top of the record's own access. They are
 * verbs of the same entity, granted under a role's `can` like any other, and
 * without scopes: a field is open or closed for a role in every record alike.
 */
export interface CompactFieldAccess {
  /** Needed to see the field. */
  readonly read?: string;
  /** Needed to set or change it. Seeing it is needed too. */
  readonly write?: string;
}

export interface CompactRule {
  /** The operations the rule holds for. */
  readonly on: RowPolicyDef["operations"];
  readonly rule: Expr<boolean>;
}

// ---------------------------------------------------------------------------
// Screens
// ---------------------------------------------------------------------------

/** Starts a new section in a `detail` or `form` list. */
export interface SectionBreak {
  readonly section: LocalizedText;
  readonly description?: LocalizedText;
}

export type DetailFieldDef = NonNullable<DetailSectionDef["fields"]>[number];

export interface CompactRelated {
  /** A one-to-many relation of the entity. */
  readonly relation: string;
  /** Default: the relation's label, or the plural label of what it leads to. */
  readonly title?: LocalizedText;
  /** Fields of the related entity. The first one links to the record when it has a page. */
  readonly columns: readonly (string | ColumnDef)[];
}

// ---------------------------------------------------------------------------
// Entity
// ---------------------------------------------------------------------------

export const SCREEN_MODES = ["auto", "written"] as const;
/** Whether an entity's screens follow from its fields, or are only those written out. */
export type ScreenMode = (typeof SCREEN_MODES)[number];

export interface CompactEntity {
  // -- The data, as in the ordinary format -----------------------------------
  readonly label: LocalizedText;
  /** Heads the list and stands in the menu. Without it the label is used as it is, with a warning. */
  readonly pluralLabel?: LocalizedText;
  readonly description?: LocalizedText;
  readonly primaryKey?: PrimaryKeyStrategy;
  readonly traits?: readonly EntityTrait[];
  readonly fields: FieldMap;
  readonly relations?: Readonly<Record<string, RelationDef>>;
  readonly indexes?: readonly IndexDef[];
  readonly fullText?: readonly FullTextIndexDef[];
  readonly invariants?: readonly InvariantDef[];
  readonly sequences?: readonly SequenceDef[];
  /**
   * The field a record is known by: its heading, and what stands for it in
   * lists and dropdowns. Default: a field called `name`, `title` or `subject`,
   * then the first column that is a line of text, then the first required one.
   * A field that is secret or under `fieldAccess` is never chosen.
   */
  readonly displayField?: string;

  readonly lifecycle?: CompactLifecycle;

  // -- Access ----------------------------------------------------------------
  /**
   * What can be done with the records, by verb. `read` opens the entity to the
   * API and the screens; `write` allows creating and changing; `delete` allows
   * deleting. Any other verb is a permission for a transition to name. Without
   * `access` the entity is data only: reached through its parent, never on its own.
   */
  readonly access?: Readonly<Record<string, CompactVerb>>;
  /** Fields that fewer may see or set than may read or write the record: `{ priority: { write: "triage" } }`. */
  readonly fieldAccess?: Readonly<Record<string, CompactFieldAccess>>;
  /** Which fields the scopes compare against. `own` uses the `owned` trait's owner unless `owner` names another field. */
  readonly scope?: { readonly owner?: string; readonly team?: string; readonly department?: string };
  /** Conditions on the record itself, on top of the scopes. */
  readonly rules?: readonly CompactRule[];

  // -- The resource ----------------------------------------------------------
  /** The name of the resource, and with it the API path. Default: the plural of the entity's name, `invoiceLines`. */
  readonly resource?: string;
  /** `false` when records come into being some other way and can only be changed. */
  readonly create?: boolean;
  /** `false` when records are added and removed but never changed, as the rows of a join table. */
  readonly update?: boolean;
  /** Steps run in the transaction before a record is saved, and after. */
  readonly beforeSave?: readonly EffectStep[];
  readonly afterSave?: readonly EffectStep[];

  // -- Screens ---------------------------------------------------------------
  /**
   * `"auto"` writes the list, the page and the form from the fields, for an
   * entity with `access: { read }`: a list of the display field, the state and
   * up to five short fields; a page with every field that can be read back; a
   * form (given `write`) with every field that can be set, required ones first.
   * Secret fields are left out, unless the form cannot be saved without them,
   * and a field under `fieldAccess.read` is not put in the list. A `list`,
   * `detail` or `form` that is written wins. `"written"`, the default, shows
   * only what is written.
   */
  readonly screens?: ScreenMode;
  /** Default: the resource's name, `/invoice-lines`. */
  readonly path?: string;
  /** Columns of the list. Giving it puts the entity in the menu. */
  readonly list?: readonly (string | ColumnDef)[];
  readonly filters?: readonly string[];
  readonly sort?: { readonly field: string; readonly direction: "asc" | "desc" };
  /** Shown when the list is empty. */
  readonly empty?: { readonly title: LocalizedText; readonly description?: LocalizedText };
  /** Fields on the record's own page, with `{ section }` entries starting new sections. Without it, a row of the list opens the form. */
  readonly detail?: readonly (string | DetailFieldDef | SectionBreak)[];
  readonly subtitle?: string;
  /** Fields shown large at the top of the record's page. */
  readonly summary?: readonly string[];
  readonly related?: readonly CompactRelated[];
  /** Fields of the form, with `{ section }` entries starting new sections. */
  readonly form?: readonly (string | FormFieldLayoutDef | SectionBreak)[];
  /** Text of the button that opens an empty form. Default "New <label>". */
  readonly newLabel?: LocalizedText;
  /** `false` keeps the entity out of the menu. */
  readonly menu?: boolean;
}

// ---------------------------------------------------------------------------
// Application
// ---------------------------------------------------------------------------

export interface CompactRole {
  readonly label: LocalizedText;
  readonly description?: LocalizedText;
  /** The role that administers a workspace: every permission, everywhere within the tenant. */
  readonly admin?: boolean;
  /** Entity -> verb -> `true` or the scope granted. */
  readonly can?: Readonly<Record<string, Readonly<Record<string, AccessScope | true>>>>;
  /** Grants of permissions declared under `extend`, by their full name. */
  readonly grants?: Readonly<Record<string, AccessScope | true>>;
}

/** A group in the menu. Items are entity names, or routes given under `extend`. */
export interface CompactMenuGroup {
  readonly label?: LocalizedText;
  readonly items: readonly string[];
}

/**
 * The ordinary format, for what the conventions do not cover. Everything here
 * is merged into the result as it stands. A part with the name of a derived
 * one (a view, a DTO, a route) takes its place.
 */
export interface CompactExtension {
  readonly dtos?: Readonly<Record<string, DtoDef>>;
  readonly stateMachines?: Readonly<Record<string, StateMachineDef>>;
  readonly hooks?: Readonly<Record<string, CustomHookDef>>;
  readonly errors?: Readonly<Record<string, DomainErrorDef>>;
  readonly operations?: Readonly<Record<string, OperationDef>>;
  readonly async?: AsyncConfig;
  readonly permissions?: Readonly<Record<string, PermissionDef>>;
  readonly rowPolicies?: readonly RowPolicyDef[];
  readonly routes?: Readonly<Record<string, RouteDef>>;
  readonly views?: Readonly<Record<string, ViewDef>>;
  /** Menu groups added after the derived ones. */
  readonly navigation?: readonly NavGroupDef[];
}

export interface CompactApp {
  readonly app: AppMetadata;
  /** Default: English only. */
  readonly i18n?: I18nConfig;
  /** How tenants are kept apart. Always written: there is no default. */
  readonly tenancy: TenancyConfig["mode"] | TenancyConfig;
  /** How people sign in. Default: a session cookie that lasts twelve hours. */
  readonly auth?: readonly AuthScheme[];
  readonly security?: Pick<SecurityConfig, "passwordPolicy" | "audit" | "defaultRateLimit">;
  readonly enums?: Readonly<Record<string, EnumDef>>;
  readonly structs?: Readonly<Record<string, StructDef>>;
  readonly entities: Readonly<Record<string, CompactEntity>>;
  readonly roles: Readonly<Record<string, CompactRole>>;
  /** What an entity that does not say has for `screens`. Default `"written"`. */
  readonly screens?: ScreenMode;
  /** The entity whose list is the start page. Default: the first entity with a list. */
  readonly home?: string;
  /** The menu, by entity name. Default: one group, every entity with a list, in the order written. */
  readonly menu?: readonly (string | CompactMenuGroup)[];
  readonly ui?: Pick<UiConfig, "enableCommandPalette" | "enableNotifications" | "enableThemeSwitch" | "enableLocaleSwitch">;
  readonly extend?: CompactExtension;
}

export type { FieldDef };
