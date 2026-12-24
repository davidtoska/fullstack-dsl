import type { Expr } from "../../core/expr.ts";
import type { LocalizedText } from "../../core/locale.ts";
import type { AppSpec } from "./app.ts";
import type { EntityMetaFieldName } from "./entity.ts";
import type {
  ActionTarget,
  ActionTriggerDef,
  BoardViewDef,
  ColumnDef,
  CustomViewDef,
  DashboardViewDef,
  DashboardWidgetDef,
  DetailSectionDef,
  DetailViewDef,
  FilterControlDef,
  FormFieldLayoutDef,
  FormSectionDef,
  FormViewDef,
  ListViewDef,
  NavGroupDef,
  NavItemDef,
  RouteDef,
  UiConfig,
} from "./view.ts";

/**
 * One system: a server, and the clients that use it.
 *
 * The server owns everything that must have one answer: data, logic, access
 * and the API. A client says what one kind of user can do in one application:
 * its screens, its routes and its menu. It says nothing of colours, spacing or
 * components; those belong to whatever renders it, so one client can be given
 * many looks.
 *
 * A client is written against a server that already exists, and its type is
 * computed from that server's. A field, an operation, a role or a permission
 * the server does not have is therefore an error where it is written.
 */

/** Everything but the screens. */
export type ServerSpec = Omit<AppSpec, "ui">;

export const CLIENT_PLATFORMS = ["web", "mobile", "desktop"] as const;
export type ClientPlatform = (typeof CLIENT_PLATFORMS)[number];

export interface ClientSpec extends UiConfig {
  readonly label: LocalizedText;
  readonly description?: LocalizedText;
  readonly platform: ClientPlatform;
  /** The roles this client is made for. What they may do is decided by the server, whichever client they use. */
  readonly roles: readonly [string, ...string[]];
}

export interface SystemSpec {
  readonly server: ServerSpec;
  readonly clients: Readonly<Record<string, ClientSpec>>;
}

// ---------------------------------------------------------------------------
// Names a server has
// ---------------------------------------------------------------------------

type Names<T> = keyof T & string;
type Operations<S extends ServerSpec> = S["operations"];
type OperationsOfKind<S extends ServerSpec, Kind extends string> = { [O in Names<Operations<S>>]: Operations<S>[O] extends { readonly kind: Kind } ? O : never }[Names<Operations<S>>];
type Roles<S extends ServerSpec> = Names<S["security"]["roles"]>;
type Permissions<S extends ServerSpec> = Names<S["security"]["permissions"]>;
type Machines<S extends ServerSpec> = S extends { readonly stateMachines: infer M } ? Names<M> : never;

type OwnFields<S extends ServerSpec, Entity> = Entity extends keyof S["entities"] ? Names<S["entities"][Entity]["fields"]> : string;
type Renamed<Field extends string, Rename> = Field extends keyof Rename ? (Rename[Field] extends string ? Rename[Field] : Field) : Field;

/** The fields a DTO carries, by the names they have on the wire. */
type DtoFields<S extends ServerSpec, Dto> = Dto extends keyof S["dtos"]
  ? S["dtos"][Dto] extends { readonly kind: "standaloneDto"; readonly fields: infer Fields }
    ? Names<Fields>
    : S["dtos"][Dto] extends { readonly sourceEntity: infer Entity; readonly names?: { readonly pick: infer Pick; readonly omit: infer Omit; readonly rename: infer Rename; readonly extra: infer Extra } }
      ? Renamed<([Pick] extends [never] ? Exclude<OwnFields<S, Entity>, Omit> : Pick) & string, Rename> | (Extra & string)
      : string
  : string;
/** What a client can read of one: which bookkeeping fields the entity has is left to the validator. */
type ReadFields<S extends ServerSpec, Dto> = DtoFields<S, Dto> | EntityMetaFieldName;

/** The DTO behind an operation when it is used for a list, for one record, or to send a form. */
type ListDto<Op> = Op extends { readonly kind: "resource"; readonly listDto: infer D } ? D : Op extends { readonly kind: "query"; readonly outputDto: infer D } ? D : never;
type DetailDto<Op> = Op extends { readonly kind: "resource"; readonly detailDto: infer D } ? D : Op extends { readonly kind: "query"; readonly outputDto: infer D } ? D : never;
type WriteDto<Op> = Op extends { readonly kind: "resource" }
  ? (Op extends { readonly createDto?: infer C } ? Exclude<C, undefined> : never) | (Op extends { readonly updateDto?: infer U } ? Exclude<U, undefined> : never)
  : Op extends { readonly kind: "command"; readonly inputDto?: infer D }
    ? Exclude<D, undefined>
    : never;

type Sources<S extends ServerSpec> = OperationsOfKind<S, "resource" | "query">;
type Submits<S extends ServerSpec> = OperationsOfKind<S, "resource" | "command">;
/** Distributes, so that a resource with two write DTOs takes the fields of either. */
type EachDto<S extends ServerSpec, Dto> = Dto extends unknown ? DtoFields<S, Dto> : never;

// ---------------------------------------------------------------------------
// The parts of a client, with those names in place of `string`
// ---------------------------------------------------------------------------

type Params = Readonly<Record<string, Expr<unknown>>>;
type TransitionTargets<S extends ServerSpec> = {
  [M in Machines<S>]: {
    readonly kind: "triggerTransition";
    readonly stateMachine: M;
    readonly action: NonNullable<S["stateMachines"]>[M]["transitions"][number]["action"];
  };
}[Machines<S>];

type Target<S extends ServerSpec, Route extends string, View extends string> =
  | { readonly kind: "navigate"; readonly route: Route; readonly params?: Params }
  | (Omit<Extract<ActionTarget, { readonly kind: "openView" }>, "view"> & { readonly view: View })
  | { readonly kind: "invokeCommand"; readonly operation: OperationsOfKind<S, "command">; readonly inputMapping?: Params }
  | TransitionTargets<S>
  | { readonly kind: "exportCsv"; readonly operation: Sources<S> };

type Trigger<S extends ServerSpec, Route extends string, View extends string> = Omit<ActionTriggerDef, "permission" | "target"> & {
  readonly permission?: Permissions<S>;
  readonly target: Target<S, Route, View>;
};

type Column<Field extends string, Route extends string> = Omit<ColumnDef, "field" | "linkToRoute"> & { readonly field: Field; readonly linkToRoute?: Route };
type FieldItem = NonNullable<DetailSectionDef["fields"]>[number];

type ListFor<S extends ServerSpec, Route extends string, View extends string, Source extends Sources<S>, Field extends string> = Omit<
  ListViewDef,
  "source" | "columns" | "filters" | "primaryAction" | "rowActions" | "bulkActions" | "onRowClick" | "emptyState"
> & {
  readonly source: Source;
  readonly columns: readonly Column<Field, Route>[];
  readonly filters?: readonly (Omit<FilterControlDef, "field"> & { readonly field: Field })[];
  readonly primaryAction?: Trigger<S, Route, View>;
  readonly rowActions?: readonly Trigger<S, Route, View>[];
  readonly bulkActions?: readonly Trigger<S, Route, View>[];
  readonly onRowClick?: Target<S, Route, View>;
  readonly emptyState?: Omit<NonNullable<ListViewDef["emptyState"]>, "action"> & { readonly action?: Trigger<S, Route, View> };
};

type DetailFor<S extends ServerSpec, Route extends string, View extends string, Source extends Sources<S>, Field extends string> = Omit<
  DetailViewDef,
  "source" | "titleField" | "subtitleField" | "statusField" | "stateMachine" | "headerActions" | "summaryMetrics" | "sections"
> & {
  readonly source: Source;
  readonly titleField: Field;
  readonly subtitleField?: Field;
  readonly statusField?: Field;
  readonly stateMachine?: Machines<S>;
  readonly headerActions?: readonly Trigger<S, Route, View>[];
  readonly summaryMetrics?: readonly (Omit<NonNullable<DetailViewDef["summaryMetrics"]>[number], "field"> & { readonly field: Field })[];
  readonly sections: readonly (Omit<DetailSectionDef, "fields" | "columns" | "actions"> & {
    readonly fields?: readonly (Omit<FieldItem, "field"> & { readonly field: Field })[];
    /** Of the related records; the validator knows which those are. */
    readonly columns?: readonly Column<string, Route>[];
    readonly actions?: readonly Trigger<S, Route, View>[];
  })[];
};

type FormFor<S extends ServerSpec, Route extends string, View extends string, Submit extends Submits<S>, Field extends string> = Omit<
  FormViewDef,
  "submitOperation" | "loadOperation" | "sections" | "cancelAction" | "onSuccess"
> & {
  readonly submitOperation: Submit;
  readonly loadOperation?: Sources<S>;
  readonly sections: readonly (Omit<FormSectionDef, "fields"> & {
    readonly fields: readonly (Omit<FormFieldLayoutDef, "field" | "lookupOperation"> & { readonly field: Field; readonly lookupOperation?: Sources<S> })[];
  })[];
  readonly cancelAction?: Target<S, Route, View>;
  readonly onSuccess?: Target<S, Route, View>;
};

type BoardFor<S extends ServerSpec, Route extends string, View extends string, Source extends Sources<S>, Field extends string> = Omit<
  BoardViewDef,
  "source" | "stateMachine" | "cardTitleField" | "cardSubtitleField" | "cardMetricField" | "onCardClick" | "primaryAction"
> & {
  readonly source: Source;
  readonly stateMachine: Machines<S>;
  readonly cardTitleField: Field;
  readonly cardSubtitleField?: Field;
  readonly cardMetricField?: Field;
  readonly onCardClick?: Target<S, Route, View>;
  readonly primaryAction?: Trigger<S, Route, View>;
};

type WidgetFor<Source extends string, Field extends string, Route extends string> = Omit<DashboardWidgetDef, "source" | "valueField" | "labelField" | "columns"> & {
  readonly source: Source;
  readonly valueField?: Field;
  readonly labelField?: Field;
  readonly columns?: readonly Column<Field, Route>[];
};

/** Every view a client of `S` can have: one shape per operation, so that the fields follow from the source. */
export type ViewFor<S extends ServerSpec, Route extends string = string, View extends string = string> =
  | { [O in Sources<S>]: ListFor<S, Route, View, O, ReadFields<S, ListDto<Operations<S>[O]>>> }[Sources<S>]
  | { [O in Sources<S>]: DetailFor<S, Route, View, O, ReadFields<S, DetailDto<Operations<S>[O]>>> }[Sources<S>]
  | { [O in Submits<S>]: FormFor<S, Route, View, O, EachDto<S, WriteDto<Operations<S>[O]>>> }[Submits<S>]
  | { [O in Sources<S>]: BoardFor<S, Route, View, O, ReadFields<S, ListDto<Operations<S>[O]>>> }[Sources<S>]
  | (Omit<DashboardViewDef, "widgets"> & { readonly widgets: readonly { [O in Sources<S>]: WidgetFor<O, ReadFields<S, ListDto<Operations<S>[O]>>, Route> }[Sources<S>][] })
  | (Omit<CustomViewDef, "dataSources"> & { readonly dataSources?: Readonly<Record<string, Sources<S>>> });

export type ClientFor<S extends ServerSpec, Route extends string, View extends string> = Omit<ClientSpec, "roles" | "defaultRoute" | "routes" | "navigation" | "views"> & {
  readonly roles: readonly [Roles<S>, ...Roles<S>[]];
  readonly defaultRoute: NoInfer<Route>;
  readonly routes: { readonly [R in Route]: Omit<RouteDef, "view" | "permission"> & { readonly view: NoInfer<View>; readonly permission?: Permissions<S> } };
  readonly navigation: readonly (Omit<NavGroupDef, "items"> & {
    readonly items: readonly (Omit<NavItemDef, "route" | "permission"> & { readonly route: NoInfer<Route>; readonly permission?: Permissions<S> })[];
  })[];
  readonly views: { readonly [V in View]: ViewFor<S, NoInfer<Route>, NoInfer<View>> };
};

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/** Rules for fields name fields the entity has and permissions the server declares. */
type CheckFieldAccess<S> = S extends { readonly entities: infer E; readonly security: { readonly permissions: infer P; readonly fieldAccess: infer A } }
  ? {
      readonly security: {
        readonly fieldAccess: {
          readonly [N in keyof A]: N extends keyof E
            ? {
                readonly [F in keyof A[N]]: F extends (E[N] extends { readonly fields: infer Fields } ? keyof Fields : never) | EntityMetaFieldName
                  ? { readonly [How in keyof A[N][F]]: How extends "read" | "write" ? Names<P> : { readonly "✖": "a field has access for read and write" } }
                  : { readonly "✖": `"${N & string}" has no field "${F & string}"` };
              }
            : { readonly "✖": `"${N & string}" is not an entity of this server` };
        };
      };
    }
  : unknown;

export function defineServer<const S extends Omit<ServerSpec, "dslVersion">>(server: S & { readonly ui?: never } & CheckFieldAccess<S>): S & { readonly dslVersion: "0.1.0" } {
  return { dslVersion: "0.1.0", ...server };
}

/**
 * A client of `server`. Views are written as plain objects (`kind: "listView"`)
 * rather than with `view.list(...)`, whose result no longer knows its names.
 */
export function defineClient<const S extends ServerSpec, const Route extends string, const View extends string>(_server: S, client: ClientFor<S, Route, View>): ClientSpec {
  return client as unknown as ClientSpec;
}

/** Puts a server and its clients together. There must be at least one client. */
export function defineSystem<const C extends Readonly<Record<string, ClientSpec>>>(system: {
  readonly server: ServerSpec;
  readonly clients: C & (keyof C extends never ? { readonly "✖": "a system needs at least one client" } : unknown);
}): SystemSpec {
  // Without a server it is still a system, so that what is missing is reported when it is compiled.
  const given = system as Partial<SystemSpec> | null;
  if (given?.server !== undefined && given.clients !== undefined) return system;
  return { server: { dslVersion: "0.1.0" } as ServerSpec, clients: {}, ...given };
}
