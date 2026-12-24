import { dto, e, f, op, view } from "../toolkit/index.ts";
import type {
  ColumnDef,
  DetailSectionDef,
  DtoDef,
  EntityDef,
  FieldDef,
  FieldPresentation,
  FormFieldLayoutDef,
  NavItemDef,
  OperationDef,
  RouteDef,
  ViewDef,
} from "../toolkit/index.ts";

/**
 * Writes out, for one entity, the parts of a specification that follow
 * mechanically from it: a read and a write DTO, a resource operation, a list,
 * a detail and a form view, their four routes, and a navigation entry.
 *
 * What comes out is ordinary specification data; nothing here adds to the
 * format. It exists so that the larger examples can spend their lines on what
 * is particular to each application, and so that the mechanical share of a
 * real application can be counted.
 */

export interface Scaffold {
  readonly dtos: Readonly<Record<string, DtoDef>>;
  readonly operations: Readonly<Record<string, OperationDef>>;
  readonly routes: Readonly<Record<string, RouteDef>>;
  readonly views: Readonly<Record<string, ViewDef>>;
  readonly nav: readonly NavItemDef[];
}

export interface RelatedList {
  /** A one-to-many relation of the entity. */
  readonly relation: string;
  readonly title: string;
  /** Route of the related record's own page, for the first column. */
  readonly linkToRoute?: string;
  readonly columns: readonly (string | ColumnDef)[];
}

export interface CrudSpec {
  readonly entity: string;
  /** Name of the resource operation and of the list route, for example `issues`. */
  readonly name: string;
  /** For example `/issues`. */
  readonly path: string;
  readonly read: string;
  readonly write: string;
  /** Permission to delete; deleting is switched on when it is given. */
  readonly remove?: string;
  /** Columns of the list. The first one links to the record. */
  readonly list: readonly (string | ColumnDef)[];
  /** Fields on the record's page; every field of the list is not repeated automatically. */
  readonly detail: readonly (string | NonNullable<DetailSectionDef["fields"]>[number])[];
  /** Fields of the form, in order. Leave out for a record nobody edits by hand. */
  readonly form?: readonly (string | FormFieldLayoutDef)[];
  /** `false` when records come into being some other way and the form only changes them. */
  readonly create?: boolean;
  readonly filters?: readonly string[];
  readonly sort?: { readonly field: string; readonly direction: "asc" | "desc" };
  readonly subtitle?: string;
  readonly stateMachine?: string;
  readonly related?: readonly RelatedList[];
  readonly archive?: boolean;
  readonly history?: boolean;
  /** Optimistic locking on writes; the entity must be `versioned`. */
  readonly lock?: boolean;
  /** `false` keeps the entity out of the menu. */
  readonly nav?: boolean;
}

export interface ScaffoldContext {
  readonly entities: Readonly<Record<string, EntityDef>>;
  /** Entity name -> name of the resource operation that lists it, for pickers and links. */
  readonly resources: Readonly<Record<string, string>>;
}

const lowerFirst = (name: string): string => name.charAt(0).toLowerCase() + name.slice(1);
const english = (value: EntityDef["label"]): string => (typeof value === "string" ? value : (value["en"] ?? Object.values(value)[0] ?? ""));

export function scaffold(context: ScaffoldContext): { crud(spec: CrudSpec): Scaffold } {
  const routeOf = (entity: string, page: "Detail" | "Edit" | "New"): string => `${lowerFirst(entity)}${page}`;

  /** How a field is best shown, read from its type. */
  const shown = (def: FieldDef | undefined): FieldPresentation | undefined => {
    switch (def?.type.kind) {
      case "enum":
        return "badge";
      case "ref":
        return "entityLink";
      case "text":
        return "multiline";
      case "bool":
        return "boolean";
      case "date":
        return "date";
      case "datetime":
        return "datetime";
      case "money":
        return "currency";
      case "string":
        return def.type.format === "email" ? "email" : def.type.format === "url" ? "link" : undefined;
      default:
        return undefined;
    }
  };

  const column = (entity: EntityDef, entry: string | ColumnDef): ColumnDef => {
    if (typeof entry !== "string") return entry;
    const def = entity.fields[entry];
    const presentation = entry.endsWith("At") && def === undefined ? "datetime" : shown(def);
    const target = def?.type.kind === "ref" ? def.type.entity : undefined;
    return {
      field: entry,
      ...(presentation !== undefined ? { presentation } : {}),
      ...(def?.sortable === true || def === undefined ? { sortable: true } : {}),
      ...(target !== undefined && context.resources[target] !== undefined ? { linkToRoute: routeOf(target, "Detail") } : {}),
    };
  };

  const control = (entity: EntityDef, entry: string | FormFieldLayoutDef): FormFieldLayoutDef => {
    if (typeof entry !== "string") return entry;
    const def = entity.fields[entry];
    switch (def?.type.kind) {
      case "ref": {
        const target = def.type.entity;
        const lookup = context.resources[target];
        const label = context.entities[target]?.displayField;
        return {
          field: entry,
          presentation: "select",
          span: "half",
          ...(lookup !== undefined ? { lookupOperation: lookup } : {}),
          ...(label !== undefined ? { lookupLabelField: label } : {}),
        };
      }
      case "enum":
        return { field: entry, presentation: "select", span: "half" };
      case "bool":
        return { field: entry, presentation: "checkbox", span: "half" };
      case "text":
        return { field: entry, presentation: def.type.richFormat === "markdown" ? "markdown" : "multiline", span: "full" };
      case "string":
        return { field: entry, span: (def.type.maxLength ?? 0) > 80 ? "full" : "half" };
      default:
        return { field: entry, span: "half" };
    }
  };

  return {
    crud(spec) {
      const entity = context.entities[spec.entity];
      if (entity === undefined) throw new Error(`scaffold: no entity "${spec.entity}"`);
      const one = lowerFirst(spec.entity);
      const label = english(entity.label);
      const plural = english(entity.pluralLabel ?? `${label}s`);
      const id = { id: f.string({ required: true }) };
      const editable = spec.form !== undefined;
      const creatable = editable && spec.create !== false;
      // The field a route's `:id` stands for: the natural key when there is one.
      const key = entity.primaryKey?.kind === "natural" ? entity.primaryKey.field : "id";
      const title = entity.displayField ?? (typeof spec.list[0] === "string" ? spec.list[0] : (spec.list[0]?.field ?? "id"));

      const columns = spec.list.map((entry, i) => {
        const base = column(entity, entry);
        return i === 0 ? { ...base, linkToRoute: routeOf(spec.entity, "Detail") } : base;
      });

      const sections: DetailSectionDef[] = [
        {
          id: "details",
          title: "Details",
          kind: "fields",
          fields: spec.detail.map((entry) => {
            if (typeof entry !== "string") return entry;
            const presentation = shown(entity.fields[entry]) ?? (entry.endsWith("At") ? "datetime" : undefined);
            return { field: entry, ...(presentation !== undefined ? { presentation } : {}) };
          }),
        },
        ...(spec.related ?? []).map(
          (related): DetailSectionDef => ({
            id: related.relation,
            title: related.title,
            kind: "relatedList",
            source: related.relation,
            columns: related.columns.map((entry, i) => {
              const target = context.entities[entity.relations?.[related.relation]?.target ?? ""];
              const base = target !== undefined ? column(target, entry) : typeof entry === "string" ? { field: entry } : entry;
              return i === 0 && related.linkToRoute !== undefined ? { ...base, linkToRoute: related.linkToRoute } : base;
            }),
          }),
        ),
        ...(spec.history === true ? [{ id: "history", title: "History", kind: "history" } as const] : []),
      ];

      // What may never be read back: secrets and write-only fields.
      const hidden = Object.entries(entity.fields)
        .filter(([, def]) => def.writeOnly === true || def.privacy === "secret")
        .map(([name]) => name);
      const read = { sourceEntity: spec.entity, direction: "read" as const, includeMeta: true, ...(hidden.length > 0 ? { omit: hidden } : {}) };
      // A related list is read through the record's own DTO, so the record's page gets one that carries them.
      const includes = Object.fromEntries(
        (spec.related ?? []).map((related) => [related.relation, { dto: `${entity.relations?.[related.relation]?.target ?? ""}Read`, maxItems: 200 }]),
      );
      const detailDto = spec.related !== undefined && spec.related.length > 0 ? `${spec.entity}Detail` : `${spec.entity}Read`;

      return {
        dtos: {
          [`${spec.entity}Read`]: dto.fromEntity(read),
          ...(detailDto !== `${spec.entity}Read` ? { [detailDto]: dto.fromEntity({ ...read, include: includes }) } : {}),
          ...(spec.form !== undefined
            ? {
                [`${spec.entity}Write`]: dto.fromEntity({
                  sourceEntity: spec.entity,
                  direction: "write",
                  // A form that only changes records sends what it shows, and nothing a new record would need.
                  ...(creatable ? {} : { pick: spec.form.map((entry) => (typeof entry === "string" ? entry : entry.field)) }),
                  ...(spec.lock === true ? { requireVersion: true } : {}),
                }),
              }
            : {}),
        },
        operations: {
          [spec.name]: op.resource({
            entity: spec.entity,
            readPermission: spec.read,
            writePermission: spec.write,
            ...(spec.remove !== undefined ? { deletePermission: spec.remove, enableDelete: true } : {}),
            listDto: `${spec.entity}Read`,
            detailDto,
            ...(creatable ? { createDto: `${spec.entity}Write` } : { enableCreate: false }),
            ...(editable ? { updateDto: `${spec.entity}Write` } : { enableUpdate: false }),
            ...(spec.sort !== undefined ? { defaultSort: spec.sort } : {}),
            ...(spec.archive === true ? { enableArchive: true } : {}),
            ...(spec.stateMachine !== undefined ? { enableTransitions: true } : {}),
            ...(spec.history === true ? { enableHistory: true } : {}),
          }),
        },
        routes: {
          [spec.name]: { path: spec.path, view: `${one}List`, permission: spec.read },
          ...(creatable ? { [routeOf(spec.entity, "New")]: { path: `${spec.path}/new`, view: `${one}Form`, permission: spec.write } } : {}),
          [routeOf(spec.entity, "Detail")]: { path: `${spec.path}/:id`, view: `${one}Detail`, params: id, permission: spec.read },
          ...(editable ? { [routeOf(spec.entity, "Edit")]: { path: `${spec.path}/:id/edit`, view: `${one}Form`, params: id, permission: spec.write } } : {}),
        },
        views: {
          [`${one}List`]: view.list({
            title: plural,
            source: spec.name,
            searchable: Object.values(entity.fields).some((def) => def.searchable === true),
            ...(spec.filters !== undefined ? { filters: spec.filters.map((field) => ({ field })) } : {}),
            columns,
            ...(creatable
              ? {
                  primaryAction: {
                    id: `new${spec.entity}`,
                    label: `New ${label.toLowerCase()}`,
                    permission: spec.write,
                    tone: "info" as const,
                    target: { kind: "navigate" as const, route: routeOf(spec.entity, "New") },
                  },
                }
              : {}),
          }),
          [`${one}Detail`]: view.detail({
            title: label,
            source: spec.name,
            titleField: title,
            ...(spec.subtitle !== undefined ? { subtitleField: spec.subtitle } : {}),
            ...(spec.stateMachine !== undefined ? { statusField: entity.stateField ?? "status", stateMachine: spec.stateMachine } : {}),
            ...(editable
              ? {
                  headerActions: [
                    {
                      id: "edit",
                      label: "Edit",
                      permission: spec.write,
                      target: { kind: "navigate" as const, route: routeOf(spec.entity, "Edit"), params: { id: e.field(key) } },
                    },
                  ],
                }
              : {}),
            sections,
          }),
          ...(spec.form !== undefined
            ? {
                [`${one}Form`]: view.form({
                  title: label,
                  submitOperation: spec.name,
                  mode: creatable ? "createOrEdit" : "edit",
                  ...(spec.lock === true ? { conflictStrategy: "reloadAndWarn" as const } : {}),
                  onSuccess: { kind: "navigate", route: spec.name },
                  cancelAction: { kind: "navigate", route: spec.name },
                  sections: [{ fields: spec.form.map((entry) => control(entity, entry)) }],
                }),
              }
            : {}),
        },
        nav: spec.nav === false ? [] : [{ label: plural, route: spec.name, permission: spec.read }],
      };
    },
  };
}

/** Puts scaffolds together; a later one replaces an earlier one's part of the same name. */
export function combine(...parts: readonly Scaffold[]): Scaffold {
  return {
    dtos: Object.assign({}, ...parts.map((part) => part.dtos)) as Scaffold["dtos"],
    operations: Object.assign({}, ...parts.map((part) => part.operations)) as Scaffold["operations"],
    routes: Object.assign({}, ...parts.map((part) => part.routes)) as Scaffold["routes"],
    views: Object.assign({}, ...parts.map((part) => part.views)) as Scaffold["views"],
    nav: parts.flatMap((part) => part.nav),
  };
}
