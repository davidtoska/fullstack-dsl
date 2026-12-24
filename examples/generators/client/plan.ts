import type { ActionTarget, AppIR, CompiledSystem, Diagnostic, FieldDef, GeneratedFile, GeneratorOutput, LocalizedText, ResolvedAction, ResolvedDtoField, TargetGenerator, ViewDef } from "../../../src/index.ts";
import { warning } from "../../toolkit/core/diagnostics.ts";
import { resolveText } from "../../toolkit/core/locale.ts";
import { kebabCase, splitWords } from "../../toolkit/core/naming.ts";
import { relocateDiagnostics } from "../../toolkit/core/origins.ts";
import { FIELD_NAMES, WORDS, type Words } from "./words.ts";

/**
 * What a client in the browser needs to know, whatever it is written in.
 *
 * The Elm and the React generator differ in how a page is drawn, not in which
 * pages there are, so that is decided here once. The plan holds texts in one
 * language and addresses of the JSON API; it knows nothing of either of them.
 */

export type FieldKind = "text" | "multiline" | "number" | "decimal" | "bool" | "date" | "datetime" | "time" | "enum" | "ref" | "money";

export interface Choice {
  readonly value: string;
  readonly label: string;
}

export interface PlanField {
  /** The property of the record, or of what is sent. */
  readonly name: string;
  readonly label: string;
  readonly kind: FieldKind;
  readonly choices: readonly Choice[];
  /** Where the records a reference points at are listed, and which of their properties are the key and the name. */
  readonly lookup: { readonly url: string; readonly key: string; readonly label: string } | null;
}

export interface PlanInput extends PlanField {
  readonly required: boolean;
  /** What a new record begins with, as it is typed. */
  readonly initial: string;
  /** The property of the record that is read, which can have another name. */
  readonly from: string;
}

export interface ListPage {
  readonly kind: "list";
  readonly title: string;
  readonly endpoint: string;
  /** The property that is the id in an address. */
  readonly key: string;
  readonly offset: boolean;
  readonly search: boolean;
  readonly columns: readonly PlanField[];
  readonly filters: readonly PlanField[];
  readonly empty: string;
  /** The address of one record, with `:id` in it, or empty. */
  readonly open: string;
  readonly create: { readonly path: string; readonly label: string; readonly permission: string } | null;
}

export interface PlanTransition {
  readonly endpoint: string;
  readonly label: string;
  readonly from: readonly string[];
  readonly permission: string;
  readonly confirm: string;
  readonly inputs: readonly PlanInput[];
}

export interface DetailPage {
  readonly kind: "detail";
  readonly endpoint: string;
  readonly titleField: string;
  readonly fields: readonly PlanField[];
  readonly state: PlanField | null;
  readonly edit: { readonly path: string; readonly label: string; readonly permission: string } | null;
  readonly transitions: readonly PlanTransition[];
}

export interface FormPage {
  readonly kind: "form";
  readonly title: string;
  readonly endpoint: string;
  /** The address has an id in it, and the form changes that record. */
  readonly edits: boolean;
  readonly inputs: readonly PlanInput[];
  /** What is sent back as it was read, since a property that is left out is emptied: [name sent, name read]. */
  readonly carried: readonly (readonly [string, string])[];
  readonly version: "body" | "header" | "none";
  readonly submit: string;
  /** Where to go afterwards. */
  readonly back: string;
}

export interface PlanPage {
  readonly path: string;
  readonly permission: string;
  readonly view: ListPage | DetailPage | FormPage;
}

export interface ClientPlan {
  /** The name of its folder; empty for a single application. */
  readonly name: string;
  readonly title: string;
  readonly locale: string;
  readonly roles: readonly string[];
  readonly home: string;
  readonly menu: readonly { readonly label: string; readonly path: string; readonly permission: string }[];
  readonly pages: readonly PlanPage[];
  readonly words: Words;
}

// A type alias (not an interface) so it stays assignable to the generator contract's option record.
export type ClientOptions = {
  /** The language of the client. Defaults to the default locale of the specification. */
  readonly locale?: string;
};

const KINDS: Readonly<Record<string, FieldKind>> = { string: "text", text: "multiline", int: "number", float: "number", decimal: "decimal", bool: "bool", date: "date", datetime: "datetime", time: "time", enum: "enum", ref: "ref", money: "money" };

interface Client {
  readonly name: string;
  readonly label: LocalizedText;
  readonly roles: readonly string[];
}

export function planClient(ir: AppIR, client: Client | undefined, options: ClientOptions = {}): { readonly plan: ClientPlan; readonly diagnostics: readonly Diagnostic[] } {
  const { spec, resolved } = ir;
  const diagnostics: Diagnostic[] = [];
  const locale = options.locale ?? spec.i18n.defaultLocale;
  const text = (value: LocalizedText): string => resolveText(value, locale, spec.i18n.fallbackLocale ?? spec.i18n.defaultLocale);
  const language = /^(nb|nn|no)\b/.test(locale) ? "nb" : "en";
  const words = WORDS[language];
  const leaveOut = (code: string, path: string, message: string): void => void diagnostics.push(warning(code, path, message));

  const action = (operation: string, kind: ResolvedAction["kind"]): ResolvedAction | undefined => resolved.actions.find((a) => a.operation === operation && a.kind === kind);
  const needed = (a: ResolvedAction | undefined): string => (a?.auth.kind === "permission" ? a.auth.permission : "");
  const dtoOf = (shape: ResolvedAction["input"] | ResolvedAction["output"] | undefined): readonly ResolvedDtoField[] => (shape?.kind === "dto" ? (resolved.dtos[shape.dto]?.fields ?? []) : []);
  /** The list a reference is chosen from: any resource of the entity will do, since the server decides what is in it. */
  const lookupOf = (entity: string): PlanField["lookup"] => {
    const list = resolved.actions.find((a) => a.kind === "list" && a.entity === entity);
    if (list === undefined) return null;
    const { style, maxPageSize } = list.listing?.pagination ?? { style: "cursor", maxPageSize: 200 };
    const key = keyOf(entity, dtoOf(list.output));
    const named = dtoOf(list.output).find((f) => f.source === spec.entities[entity]?.displayField)?.name ?? key;
    return { url: `${list.http.path}?${style === "offset" ? "pageSize" : "limit"}=${maxPageSize}`, key, label: named };
  };
  const keyOf = (entity: string | undefined, read: readonly ResolvedDtoField[]): string => {
    const key = resolved.entities[entity ?? ""]?.primaryKey[0] ?? "id";
    return read.find((f) => f.source === key)?.name ?? key;
  };

  const field = (name: string, def: FieldDef | undefined, label: LocalizedText | undefined, path: string): PlanField | undefined => {
    const type = def?.type;
    const kind = type === undefined ? undefined : KINDS[type.kind];
    if (type === undefined || kind === undefined) {
      leaveOut("CLIENT_FIELD_NOT_SUPPORTED", path, `"${name}" is ${type === undefined ? "a nested record" : `of type ${type.kind}`}, which the example clients do not show; it is left out.`);
      return undefined;
    }
    const lookup = type.kind === "ref" ? lookupOf(type.entity) : null;
    const known = label ?? def?.label;
    return {
      name,
      // What nobody named, such as updatedAt, is called what its name says.
      label: known !== undefined ? text(known) : (FIELD_NAMES[language][name] ?? splitWords(name).join(" ").replace(/^./, (first) => first.toUpperCase())),
      kind: kind === "ref" && lookup === null ? "text" : kind,
      choices: type.kind === "enum" ? (spec.enums[type.enumName]?.values ?? []).map((option) => ({ value: option.value, label: text(option.label) })) : [],
      lookup,
    };
  };

  const input = (sent: ResolvedDtoField, read: readonly ResolvedDtoField[], label: LocalizedText | undefined, path: string): PlanInput | undefined => {
    if (sent.def?.type.kind === "money") {
      leaveOut("CLIENT_FIELD_NOT_SUPPORTED", path, `"${sent.name}" is an amount of money, which the forms of the example clients do not ask for; it is left out.`);
      return undefined;
    }
    const shown = field(sent.name, sent.def, label, path);
    const initial = sent.def?.default;
    return shown === undefined
      ? undefined
      : { ...shown, required: sent.required, initial: typeof initial === "string" || typeof initial === "number" || typeof initial === "boolean" ? String(initial) : "", from: read.find((f) => f.source === sent.source)?.name ?? sent.name };
  };

  const present = <T>(items: readonly (T | undefined)[]): T[] => items.filter((item): item is T => item !== undefined);
  const pathOf = (target: ActionTarget | undefined): string => (target?.kind === "navigate" ? (spec.ui.routes[target.route]?.path ?? "") : "");

  const page = (viewName: string, view: ViewDef, path: string): PlanPage["view"] | undefined => {
    const at = `ui.views.${viewName}`;
    if (view.kind === "listView") {
      const list = action(view.source, "list");
      if (list === undefined) return void leaveOut("CLIENT_VIEW_NOT_SUPPORTED", at, `"${viewName}" lists what a query gives, and the example clients list resources only; it is left out.`);
      const read = dtoOf(list.output);
      const link = view.columns.find((column) => column.linkToRoute !== undefined)?.linkToRoute;
      const create = view.primaryAction;
      const createPath = pathOf(create?.target);
      if ((view.rowActions ?? view.bulkActions ?? []).length > 0) leaveOut("CLIENT_ACTION_NOT_SUPPORTED", at, `The actions on the rows of "${viewName}" are left out; those on a record's own page are there.`);
      return {
        kind: "list",
        title: text(view.title),
        endpoint: list.http.path,
        key: keyOf(list.entity, read),
        offset: list.listing?.pagination?.style === "offset",
        search: view.searchable === true && list.listing?.searchable === true,
        columns: present(view.columns.map((column, i) => field(column.field, read.find((f) => f.name === column.field)?.def, column.label, `${at}.columns[${i}]`))),
        filters: present(
          (view.filters ?? []).map((filter, i) => {
            const found = field(filter.field, read.find((f) => f.name === filter.field)?.def, filter.label, `${at}.filters[${i}]`);
            if (found === undefined || ["enum", "bool", "ref"].includes(found.kind)) return found;
            return void leaveOut("CLIENT_ACTION_NOT_SUPPORTED", `${at}.filters[${i}]`, `The example clients filter on choices, references and yes or no, not on "${filter.field}"; the filter is left out.`);
          }),
        ),
        empty: view.emptyState !== undefined ? text(view.emptyState.title) : words.empty,
        open: link !== undefined ? (spec.ui.routes[link]?.path ?? "") : pathOf(view.onRowClick),
        create: create !== undefined && createPath !== "" ? { path: createPath, label: text(create.label), permission: create.permission ?? "" } : null,
      };
    }
    if (view.kind === "detailView") {
      const get = action(view.source, "get");
      if (get === undefined) return void leaveOut("CLIENT_VIEW_NOT_SUPPORTED", at, `"${viewName}" shows what a query gives, and the example clients show resources only; it is left out.`);
      const read = dtoOf(get.output);
      const show = (name: string, label: LocalizedText | undefined, place: string): PlanField | undefined => field(name, read.find((f) => f.name === name)?.def, label, place);
      const entity = get.entity !== undefined ? resolved.entities[get.entity] : undefined;
      const machine = entity?.stateMachine !== undefined ? spec.stateMachines[entity.stateMachine] : undefined;
      const state = view.statusField ?? read.find((f) => f.source === entity?.stateField)?.name;
      const edit = view.headerActions?.find((trigger) => trigger.target.kind === "navigate");
      for (const section of view.sections) {
        if (section.kind !== "fields") leaveOut("CLIENT_SECTION_NOT_SUPPORTED", at, `The section "${text(section.title)}" of "${viewName}" is of kind ${section.kind}, which the example clients do not have; it is left out.`);
      }
      const fields = [...(view.summaryMetrics ?? []), ...view.sections.flatMap((section) => (section.kind === "fields" ? (section.fields ?? []) : []))];
      return {
        kind: "detail",
        endpoint: get.http.path,
        titleField: view.titleField,
        fields: present(fields.map((shown) => show(shown.field, shown.label, at))),
        state: state !== undefined ? (show(state, undefined, at) ?? null) : null,
        edit: edit !== undefined && pathOf(edit.target) !== "" ? { path: pathOf(edit.target), label: text(edit.label), permission: edit.permission ?? "" } : null,
        transitions: resolved.actions
          .filter((a) => a.operation === view.source && a.kind === "transition")
          .flatMap((a) => {
            const def = machine?.transitions.find((t) => t.action === a.transition?.action);
            if (def === undefined) return [];
            const asked = present(dtoOf(a.input).map((f) => input(f, [], undefined, `stateMachines.${entity?.stateMachine}.transitions`)));
            const reason: PlanInput = { name: "reason", label: words.reason, kind: "multiline", choices: [], lookup: null, required: true, initial: "", from: "reason" };
            return [{ endpoint: a.http.path, label: text(def.label), from: typeof def.from === "string" ? [def.from] : def.from, permission: needed(a), confirm: def.confirm !== undefined ? text(def.confirm) : "", inputs: a.requireReason ? [...asked, reason] : asked }];
          }),
      };
    }
    if (view.kind === "formView") {
      const edits = path.includes(":id");
      const save = action(view.submitOperation, edits ? "update" : "create");
      if (save === undefined) return void leaveOut("CLIENT_VIEW_NOT_SUPPORTED", at, `"${viewName}" is sent to a command, and the example clients save resources only; it is left out.`);
      const sent = dtoOf(save.input);
      const read = dtoOf(action(view.submitOperation, "get")?.output);
      const inputs = present(
        view.sections
          .flatMap((section) => section.fields)
          .map((asked) => {
            const target = sent.find((f) => f.name === asked.field);
            // A form for both can ask for what only one of them takes.
            return target === undefined ? undefined : input(target, read, asked.label, `${at}.${asked.field}`);
          }),
      );
      const version = !save.requireVersion ? "none" : sent.some((f) => f.name === "version") ? "body" : "header";
      return {
        kind: "form",
        title: text(view.title),
        endpoint: save.http.path,
        edits,
        inputs,
        carried: edits
          ? sent.flatMap((f): (readonly [string, string])[] => {
              const from = read.find((r) => r.source !== undefined && r.source === f.source)?.name;
              return f.name === "version" || from === undefined || inputs.some((asked) => asked.name === f.name) ? [] : [[f.name, from]];
            })
          : [],
        version,
        submit: view.submitLabel !== undefined ? text(view.submitLabel) : words.save,
        back: pathOf(view.onSuccess ?? view.cancelAction),
      };
    }
    return void leaveOut("CLIENT_VIEW_NOT_SUPPORTED", at, `"${viewName}" is of kind ${view.kind}, which the example clients do not have; it is left out.`);
  };

  const pages: PlanPage[] = [];
  for (const route of Object.values(spec.ui.routes)) {
    const view = spec.ui.views[route.view];
    const made = view === undefined ? undefined : page(route.view, view, route.path);
    if (made !== undefined) pages.push({ path: route.path, permission: route.permission ?? "", view: made });
  }
  const has = (path: string): boolean => pages.some((p) => p.path === path);
  const home = spec.ui.routes[spec.ui.defaultRoute]?.path ?? "/";
  // A form is found twice, for a new record and for an old one, and says the same of both.
  const said = new Set<string>();
  return {
    plan: {
      name: client?.name ?? "",
      title: text(client?.label ?? spec.app.name),
      locale,
      roles: client?.roles ?? [],
      home: has(home) ? home : (pages.find((p) => !p.path.includes(":"))?.path ?? "/"),
      menu: spec.ui.navigation.flatMap((group) => group.items).flatMap((item) => {
        const path = spec.ui.routes[item.route]?.path ?? "";
        return has(path) ? [{ label: text(item.label), path, permission: item.permission ?? spec.ui.routes[item.route]?.permission ?? "" }] : [];
      }),
      pages,
      words,
    },
    diagnostics: relocateDiagnostics(
      diagnostics.filter((d) => {
        const key = `${d.path} ${d.message}`;
        return !said.has(key) && said.add(key) !== undefined;
      }),
      ir,
    ),
  };
}

/** A generator that writes one browser application for each client. */
export function clientGenerator(id: string, description: string, write: (plan: ClientPlan) => readonly GeneratedFile[]): TargetGenerator<ClientOptions> {
  const files = (plan: ClientPlan): GeneratedFile[] => write(plan).map((file) => ({ ...file, path: [id, plan.name, file.path].filter((part) => part !== "").join("/") }));
  return {
    id,
    layer: "frontend",
    description,
    generate(ir, options): GeneratorOutput {
      const { plan, diagnostics } = planClient(ir, undefined, options);
      return { files: files(plan), diagnostics };
    },
    system(system: CompiledSystem, options): GeneratorOutput {
      const made = Object.entries(system.clients).map(([name, { ir, label, roles }]) => planClient(ir, { name: kebabCase(name), label, roles }, options));
      return { files: made.flatMap(({ plan }) => files(plan)), diagnostics: made.flatMap(({ diagnostics }) => diagnostics) };
    },
  };
}
