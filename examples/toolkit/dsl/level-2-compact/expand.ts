import type { AuthoringLayer } from "../../core/origins.ts";
import { error, warning, type Diagnostic } from "../../core/diagnostics.ts";
import { e } from "../../core/expr.ts";
import { resolveText, type I18nConfig, type LocalizedText } from "../../core/locale.ts";
import { camelCase, closestMatch, isAddress, kebabCase, own, pascalCase, pluralize, splitWords } from "../../core/naming.ts";
import { defineEnum, f, isHidden, type EnumDef, type FieldDef, type TypeDescriptor } from "../../core/types.ts";
import { op, type OperationDef } from "../level-1-spec/api.ts";
import type { AppSpec } from "../level-1-spec/app.ts";
import { dto, type DtoDef } from "../level-1-spec/dto.ts";
import type { EntityDef, EntityTrait, RelationDef } from "../level-1-spec/entity.ts";
import type { StateMachineDef } from "../level-1-spec/logic.ts";
import type { AccessScope, FieldAccessDef, PermissionDef, RoleDef, RowPolicyDef, TenancyConfig } from "../level-1-spec/security.ts";
import { view, type ColumnDef, type DetailSectionDef, type FieldPresentation, type FormFieldLayoutDef, type FormSectionDef, type NavGroupDef, type NavItemDef, type RouteDef, type ViewDef } from "../level-1-spec/view.ts";
import { displayFieldOf, withAutoScreens } from "./auto.ts";
import type { CompactApp, CompactEntity, CompactRelated, CompactVerb, DetailFieldDef, SectionBreak } from "./types.ts";

/**
 * Writes a compact specification out as an ordinary one.
 *
 * Nothing here decides anything a reader of the compact form could not see in
 * it: every name and every screen follows from a rule stated in `types.ts`
 * and in docs/level-2.md. For each part it writes, the expansion records what it
 * was written from, so that a problem found later is reported there.
 */

export interface Expansion {
  readonly spec: AppSpec;
  readonly layer: AuthoringLayer;
}

// ---------------------------------------------------------------------------
// The words the expansion supplies itself
// ---------------------------------------------------------------------------

interface Phrases {
  readonly details: string;
  readonly history: string;
  readonly edit: string;
  readonly status: string;
  readonly create: (label: string) => string;
  readonly see: (plural: string) => string;
  readonly change: (plural: string) => string;
  readonly remove: (plural: string) => string;
}

const PHRASES: Readonly<Record<string, Phrases>> = {
  en: {
    details: "Details",
    history: "History",
    edit: "Edit",
    status: "Status",
    create: (label) => `New ${label}`,
    see: (plural) => `See ${plural}`,
    change: (plural) => `Create and change ${plural}`,
    remove: (plural) => `Delete ${plural}`,
  },
  nb: {
    details: "Detaljer",
    history: "Historikk",
    edit: "Endre",
    status: "Status",
    // "Ny" or "Nytt" depends on the noun's gender, which a label does not carry.
    create: (label) => `Opprett ${label}`,
    see: (plural) => `Se ${plural}`,
    change: (plural) => `Opprette og endre ${plural}`,
    remove: (plural) => `Slette ${plural}`,
  },
};
const ENGLISH = PHRASES["en"] as Phrases;
/** "en-GB" is served by "en". */
const phrasesFor = (locale: string): Phrases | undefined => own(PHRASES, locale) ?? own(PHRASES, locale.split("-")[0] ?? "");

/** "Ticket" -> "ticket", but "API key" stays as it is. */
const inSentence = (label: string): string => (/^[A-Z][a-z]/.test(label) ? label.charAt(0).toLowerCase() + label.slice(1) : label);
const lowerFirst = (name: string): string => name.charAt(0).toLowerCase() + name.slice(1);
const humanize = (name: string): string => {
  const words = splitWords(name).join(" ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Drops the keys that were not given, so nothing is written as `undefined`. */
const given = <T extends object>(value: { readonly [K in keyof T]: T[K] | undefined }): T =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

const isSection = (entry: unknown): entry is SectionBreak => typeof entry === "object" && entry !== null && "section" in entry;

// ---------------------------------------------------------------------------
// Expansion
// ---------------------------------------------------------------------------

const ROW_OPERATIONS = ["read", "create", "update", "delete"] as const;

/** One warning for all of them. The plural is not made up: the rules of English would be wrong for other languages, and for "equipment". */
export function pluralLabelMissing(entities: Readonly<Record<string, CompactEntity>>, listed: readonly string[], locale: string): readonly Diagnostic[] {
  const names = listed.filter((name) => own(entities, name)?.pluralLabel === undefined);
  const [first] = names;
  if (first === undefined) return [];
  const label = resolveText(own(entities, first)?.label ?? first, locale);
  const suggestion = locale.startsWith("en") && !label.endsWith("s") ? pluralize(label) : "...";
  return [
    warning(
      "PLURAL_LABEL_MISSING",
      "entities",
      `The heading of a list and its place in the menu use the plural, which ${names.map((name) => `"${name}"`).join(", ")} ${names.length > 1 ? "do" : "does"} not have; they say "${label}"${names.length > 1 ? " and so on" : ""}.`,
      `Write it beside the label, for example on "${first}": pluralLabel: "${suggestion}".`,
    ),
  ];
}

export function expandCompactApp(source: CompactApp): Expansion {
  // Screens left to the conventions are written out first; from here on nothing tells them apart but where a problem is reported.
  const automatic = new Map<string, string>();
  const app: CompactApp = {
    ...source,
    entities: Object.fromEntries(
      Object.entries(source.entities).map(([name, entity]) => {
        if ((entity.screens ?? source.screens) !== "auto" || own(entity.access, "read") === undefined) return [name, entity];
        for (const part of ["list", "detail", "form"] as const) {
          if (entity[part] === undefined) automatic.set(`entities.${name}.${part}`, entity.screens !== undefined ? `entities.${name}.screens` : "screens");
        }
        return [name, withAutoScreens(entity, own(entity.access, "write") !== undefined)];
      }),
    ),
  };
  const i18n: I18nConfig = app.i18n ?? { defaultLocale: "en", supportedLocales: ["en"] };
  const origins = new Map<string, string>();
  const diagnostics: Diagnostic[] = [];
  /** `to` ending in "…" keeps whatever follows `from` in a path; without it, everything below `from` is reported at `to`. */
  const from = (generated: string, authored: string): void => {
    const [part = ""] = /^entities\.[^.]+\.(?:list|detail|form)(?![^.[])/.exec(authored) ?? [];
    origins.set(generated, automatic.get(part) ?? authored);
  };
  /** Two entities that come to the same derived name would overwrite each other without a word. Each pair is reported once. */
  const collided = new Set<string>();
  const collide = (first: string, second: string, what: string, hint: string, at = `entities.${second}`): void => {
    const pair = [first, second].sort().join(" ");
    if (collided.has(pair)) return;
    collided.add(pair);
    diagnostics.push(error("COMPACT_NAME_COLLISION", at, first === second ? `"${first}" comes to ${what} twice.` : `"${second}" and "${first}" both come to ${what}.`, hint));
  };
  const makers = new Map<string, { readonly entity: string; readonly from: string }>();
  /** Notes what a name was derived from, and reports a name that is already taken. */
  const claim = (kind: string, name: string, entity: string, authored: string): void => {
    const maker = makers.get(`${kind} ${name}`);
    if (maker === undefined) makers.set(`${kind} ${name}`, { entity, from: authored });
    else if (maker.from !== authored) collide(maker.entity, entity, `the ${kind} "${name}"`, "Rename one of them.", authored);
  };

  // One text per supported language, or a plain string when there is only one.
  const say = (make: (phrases: Phrases, locale: string) => string): LocalizedText => {
    const locales = i18n.supportedLocales.length > 0 ? i18n.supportedLocales : [i18n.defaultLocale];
    const [only] = locales;
    if (locales.length === 1 && only !== undefined) return make(phrasesFor(only) ?? ENGLISH, only);
    return Object.fromEntries(locales.map((locale) => [locale, make(phrasesFor(locale) ?? ENGLISH, locale)]));
  };
  const read = (value: LocalizedText, locale: string): string => resolveText(value, locale, i18n.fallbackLocale ?? i18n.defaultLocale);

  const foreign = i18n.supportedLocales.filter((locale) => phrasesFor(locale) === undefined);
  if (foreign.length > 0) {
    diagnostics.push(
      warning(
        "BUILTIN_TEXT_NOT_TRANSLATED",
        "i18n.supportedLocales",
        `The words this level writes itself, such as "Edit" and "Details", are given in ${Object.keys(PHRASES).map((locale) => `"${locale}"`).join(" and ")}; in ${foreign.map((locale) => `"${locale}"`).join(", ")} they are English.`,
      ),
    );
  }

  const tenancy: TenancyConfig = typeof app.tenancy === "string" ? { mode: app.tenancy } : app.tenancy;
  const multiTenant = tenancy.mode !== "single";

  // -- What every entity is called, before anything refers to another --------

  interface Facts {
    readonly name: string;
    readonly source: CompactEntity;
    readonly path: string;
    /** The related lists that can be shown; what is wrong with the others is reported. */
    readonly related: readonly { readonly list: CompactRelated; readonly at: string; readonly relation: RelationDef; readonly target: string }[];
    /** `ticket`: prefix of permissions, views and routes. */
    readonly one: string;
    /** `tickets`: the resource operation and the list route. */
    readonly many: string;
    readonly label: LocalizedText;
    readonly plural: LocalizedText;
    /** The field a record is known by, given or chosen. */
    readonly display: string | undefined;
    readonly verbs: Readonly<Record<string, CompactVerb>>;
    readonly readable: boolean;
    readonly writable: boolean;
    readonly hasList: boolean;
    readonly hasDetail: boolean;
    readonly hasForm: boolean;
    readonly stateField: string | undefined;
    readonly machine: string | undefined;
  }

  const facts = new Map<string, Facts>();
  const readableEntity = (name: string): boolean => own(own(app.entities, name)?.access ?? {}, "read") !== undefined;
  for (const [name, source] of Object.entries(app.entities)) {
    const related: Facts["related"][number][] = [];
    source.related?.forEach((list, i) => {
      const at = `entities.${name}.related[${i}]`;
      const relation = own(source.relations ?? {}, list.relation);
      if (relation === undefined) {
        const known = closestMatch(list.relation, Object.keys(source.relations ?? {}));
        const declared = Object.keys(source.relations ?? {});
        diagnostics.push(
          error(
            "UNKNOWN_RELATION",
            `${at}.relation`,
            `"${list.relation}" is not a relation of "${name}".`,
            known !== undefined ? `Did you mean "${known}"?` : declared.length > 0 ? `"${name}" has: ${declared.join(", ")}.` : `Declare it first: relations: { ${list.relation}: { kind: "hasMany", target: "...", foreignKey: "..." } }.`,
          ),
        );
      } else if (own(app.entities, relation.target) !== undefined && !readableEntity(relation.target)) {
        diagnostics.push(error("COMPACT_RELATED_WITHOUT_ACCESS", at, `The list shows "${relation.target}", which nobody can be let in to read.`, `Give "${relation.target}" access: { read: true }.`));
      } else if (own(app.entities, relation.target) !== undefined) {
        related.push({ list, at, relation, target: relation.target });
      }
    });
    // Everything derived is named after these two, so what is wrong is said here, and a stand-in keeps the rest apart.
    let one = lowerFirst(name);
    const twin = [...facts.values()].find((other) => other.one.toLowerCase() === one.toLowerCase());
    if (twin !== undefined) {
      collide(twin.name, name, `the name "${one}" for their permissions and pages`, "Rename one of them: names that differ only in the size of a letter are not kept apart.");
      one = `${one}${facts.size + 1}`;
    }
    let many = source.resource ?? pluralize(one);
    const rival = [...facts.values()].find((other) => other.many.toLowerCase() === many.toLowerCase());
    if (rival !== undefined) {
      collide(rival.name, name, `the resource "${many}", which is the address in the API and of the list`, `Give one of them a resource of its own, for example on "${name}": resource: "${pluralize(lowerFirst(name)) === many ? `other${pascalCase(many)}` : pluralize(lowerFirst(name))}".`, source.resource !== undefined ? `entities.${name}.resource` : undefined);
      many = `${many}${facts.size + 1}`;
    }
    // Without a prototype, so that a verb is there only when it was written.
    const verbs: Readonly<Record<string, CompactVerb>> = Object.assign(Object.create(null), source.access);
    const readable = verbs["read"] !== undefined;
    const writable = verbs["write"] !== undefined;
    // A record is changed at an address of its own, and the address holds one value.
    const unaddressed = readable && writable && source.form !== undefined && source.update !== false && source.primaryKey?.kind === "composite";
    if (unaddressed) {
      diagnostics.push(
        error(
          "COMPACT_COMPOSITE_KEY_WITH_FORM",
          `entities.${name}.primaryKey`,
          `"${name}" is identified by several fields together, so a single record has no address its form could be opened at.`,
          "Leave primaryKey out and keep the combination unique with indexes: [{ fields: [...], unique: true }], or say update: false if records are only added and removed.",
        ),
      );
    }
    facts.set(name, {
      name,
      source,
      path: `entities.${name}`,
      related,
      one,
      many,
      label: source.label,
      plural: source.pluralLabel ?? source.label,
      display: displayFieldOf(source),
      verbs,
      readable,
      writable,
      hasList: readable && source.list !== undefined,
      hasDetail: readable && (source.detail !== undefined || (source.related?.length ?? 0) > 0),
      hasForm: readable && writable && !unaddressed && source.form !== undefined && (source.create !== false || source.update !== false),
      stateField: source.lifecycle !== undefined ? (source.lifecycle.field ?? "status") : undefined,
      machine: source.lifecycle !== undefined ? `${name}Lifecycle` : undefined,
    });
  }
  diagnostics.push(...pluralLabelMissing(app.entities, [...facts.values()].filter((entity) => entity.hasList).map((entity) => entity.name), i18n.defaultLocale));
  /** What a record is found by in an address: the type of its key, through any records the key is made of. */
  const keyType = (name: string, seen: readonly string[] = []): TypeDescriptor | undefined => {
    const primaryKey = own(app.entities, name)?.primaryKey;
    if (primaryKey?.kind === "autoincrement") return f.int().type;
    const type = primaryKey?.kind === "natural" ? own(own(app.entities, name)?.fields, primaryKey.field)?.type : undefined;
    return type?.kind === "ref" && !seen.includes(name) ? keyType(type.entity, [...seen, name]) : type;
  };
  /** A verb that is guarded by another verb's permission names it as "Entity.verb". */
  const borrowed = (declared: CompactVerb | undefined): declared is `${string}.${string}` => typeof declared === "string";
  /** The permission behind a verb: its own, or the one it points at, however many steps away. */
  const permission = (entity: Facts, verb: string, seen: readonly string[] = []): string => {
    const declared = entity.verbs[verb];
    if (!borrowed(declared)) return `${entity.one}.${verb}`;
    const [targetName = "", targetVerb = ""] = declared.split(".");
    const target = facts.get(targetName);
    const here = `${entity.name}.${verb}`;
    // Reported where the verb is declared; the name itself is passed on so that nothing else fails for the same reason.
    if (target === undefined || target.verbs[targetVerb] === undefined || seen.includes(here)) return `${entity.one}.${verb}`;
    return permission(target, targetVerb, [...seen, here]);
  };
  const route = (entity: Facts, page: "Detail" | "Edit" | "New"): string => `${entity.one}${page}`;

  const enums: Record<string, EnumDef> = { ...app.enums };
  const entities: Record<string, EntityDef> = {};
  const stateMachines: Record<string, StateMachineDef> = {};
  const dtos: Record<string, DtoDef> = {};
  const operations: Record<string, OperationDef> = {};
  const permissions: Record<string, PermissionDef> = {};
  const rowPolicies: RowPolicyDef[] = [];
  const fieldAccess: Record<string, Record<string, FieldAccessDef>> = {};
  const routes: Record<string, RouteDef> = {};
  const views: Record<string, ViewDef> = {};
  const menuItems = new Map<string, NavItemDef>();

  for (const entity of facts.values()) {
    const { name, source, path, one, many } = entity;
    const lifecycle = source.lifecycle;

    // -- The entity itself ---------------------------------------------------

    const traits: EntityTrait[] = [...(source.traits ?? [])];
    // Kept apart by default: sharing rows between tenants has to be asked for.
    if (multiTenant && !traits.includes("tenantScoped") && !traits.includes("sharedAcrossTenants")) traits.unshift("tenantScoped");

    const fields: Record<string, FieldDef> = { ...source.fields };
    const stated = entity.stateField !== undefined ? own(fields, entity.stateField) : undefined;
    // A field of the author's own is moved by the transitions alone too, like the one that is written here.
    if (entity.stateField !== undefined && stated !== undefined && stated.readOnly !== true) fields[entity.stateField] = { ...stated, readOnly: true };
    if (lifecycle !== undefined && entity.stateField !== undefined && stated === undefined) {
      const enumName = `${name}${pascalCase(entity.stateField)}`;
      if (app.enums === undefined || !Object.hasOwn(app.enums, enumName)) claim("enum", enumName, name, `${path}.lifecycle`);
      if (own(enums, enumName) === undefined) {
        enums[enumName] = defineEnum(
          Object.entries(lifecycle.states).map(([value, state]) =>
            given({ value, label: state.label, description: state.description, tone: state.tone }),
          ),
        );
        from(`enums.${enumName}`, `${path}.lifecycle.states`);
      }
      fields[entity.stateField] = f.enum(enumName, {
        label: entity.stateField === "status" ? say((p) => p.status) : humanize(entity.stateField),
        required: true,
        // One that is no state is reported at `initial`; here another stands in for it, so that it is not reported twice.
        default: Object.hasOwn(lifecycle.states, lifecycle.initial) ? lifecycle.initial : (Object.keys(lifecycle.states)[0] ?? lifecycle.initial),
        readOnly: true,
        filterable: true,
        sortable: true,
      });
      from(`${path}.fields.${entity.stateField}`, `${path}.lifecycle`);
    }

    from(path, `${path}…`);
    from(`${path}.stateMachine`, `${path}.lifecycle`);
    from(`${path}.stateField`, `${path}.lifecycle.field`);
    from(`${path}.traits`, `${path}.traits`);
    entities[name] = given<EntityDef>({
      kind: "entity",
      label: source.label,
      pluralLabel: source.pluralLabel,
      description: source.description,
      primaryKey: source.primaryKey,
      traits: traits.length > 0 ? traits : undefined,
      fields,
      relations: source.relations,
      indexes: source.indexes,
      fullText: source.fullText,
      invariants: source.invariants,
      sequences: source.sequences,
      stateMachine: entity.machine,
      stateField: entity.stateField,
      displayField: entity.display,
    });
    if (source.displayField === undefined) from(`${path}.displayField`, path);
    const field = (fieldName: string): FieldDef | undefined => own(fields, fieldName);

    // -- Lifecycle -----------------------------------------------------------

    if (lifecycle !== undefined && entity.machine !== undefined) {
      const machinePath = `stateMachines.${entity.machine}`;
      from(machinePath, `${path}.lifecycle`);
      from(`${machinePath}.initial`, `${path}.lifecycle.initial`);
      from(`${machinePath}.states`, `${path}.lifecycle.states`);
      from(`${machinePath}.transitions`, `${path}.lifecycle.transitions`);
      Object.keys(lifecycle.states).forEach((state, i) => from(`${machinePath}.states[${i}]`, `${path}.lifecycle.states.${state}…`));

      const transitions = Object.entries(lifecycle.transitions).map(([action, transition], i) => {
        const authored = `${path}.lifecycle.transitions.${action}`;
        // The validator names a transition by its action, the generators by its position.
        const generated = [`${machinePath}.transitions[${i}]`, `${machinePath}.transitions.${action}`];
        for (const at of generated) from(at, `${authored}…`);
        let inputDto = transition.inputDto;
        if (transition.input !== undefined) {
          inputDto = `${pascalCase(action)}${name}`;
          claim("DTO", inputDto, name, authored);
          dtos[inputDto] = dto.define({ direction: "write", fields: transition.input });
          from(`dtos.${inputDto}`, `${authored}.input`);
          from(`dtos.${inputDto}.fields`, `${authored}.input…`);
          for (const at of generated) from(`${at}.inputDto`, `${authored}.input`);
        }
        const asksFor = transition.permission !== undefined && entity.verbs[transition.permission] !== undefined ? transition.permission : undefined;
        if (transition.permission === undefined && !entity.writable && entity.readable) {
          diagnostics.push(
            error(
              "COMPACT_TRANSITION_WITHOUT_PERMISSION",
              authored,
              `Transition "${action}" names no permission, and "${name}" has no "write" verb for it to fall back on.`,
              `Give the transition a permission of its own, for example access: { ${action}: true } and permission: "${action}".`,
            ),
          );
        }
        if (transition.permission !== undefined && entity.verbs[transition.permission] === undefined) {
          const known = closestMatch(transition.permission, Object.keys(entity.verbs));
          diagnostics.push(
            error(
              "COMPACT_UNKNOWN_VERB",
              `${authored}.permission`,
              `Transition "${action}" asks for "${transition.permission}", which is not a verb in the access of "${name}".`,
              known !== undefined ? `Did you mean "${known}"?` : `Add it: access: { ${transition.permission}: true }.`,
            ),
          );
        }
        return given<StateMachineDef["transitions"][number]>({
          action,
          label: transition.label,
          from: transition.from,
          to: transition.to,
          // An unknown verb has been reported above; it is not passed on to be reported a second time.
          permission: asksFor !== undefined ? permission(entity, asksFor) : undefined,
          guard: transition.guard,
          guardMessage: transition.guardMessage,
          inputDto,
          requireReason: transition.requireReason,
          confirm: transition.confirm,
          tone: transition.tone,
          effects: transition.effects,
        });
      });

      // All transitions stand beside the states, so a state that is reached and never left is final without saying so.
      const reached = new Set(Object.values(lifecycle.transitions).map((transition) => transition.to));
      const left = new Set(Object.values(lifecycle.transitions).flatMap((transition) => transition.from));
      stateMachines[entity.machine] = {
        kind: "stateMachine",
        entity: name,
        initial: lifecycle.initial,
        states: Object.entries(lifecycle.states).map(([stateName, state]) =>
          given<StateMachineDef["states"][number]>({
            name: stateName,
            label: state.label,
            description: state.description,
            tone: state.tone,
            terminal: state.terminal ?? (reached.has(stateName) && !left.has(stateName) ? true : undefined),
            lockFields: state.lockFields,
            readOnlyRecord: state.readOnlyRecord,
          }),
        ),
        transitions,
      };
    }

    // -- Access --------------------------------------------------------------

    for (const [verb, declared] of Object.entries(entity.verbs)) {
      if (borrowed(declared)) {
        const [targetName = "", targetVerb = ""] = declared.split(".");
        const target = facts.get(targetName);
        const at = `${path}.access.${verb}`;
        if (target === undefined) {
          const known = closestMatch(targetName, facts.keys());
          diagnostics.push(error("COMPACT_UNKNOWN_ENTITY", at, `"${name}" takes its "${verb}" from "${declared}", but "${targetName}" is not an entity.`, known !== undefined ? `Did you mean "${known}.${targetVerb}"?` : undefined));
        } else if (target.verbs[targetVerb] === undefined) {
          const known = closestMatch(targetVerb, Object.keys(target.verbs));
          diagnostics.push(
            error(
              "COMPACT_UNKNOWN_VERB",
              at,
              `"${name}" takes its "${verb}" from "${declared}", but "${targetName}" has no verb "${targetVerb}" in its access.`,
              known !== undefined ? `Did you mean "${targetName}.${known}"?` : `"${targetName}" allows: ${Object.keys(target.verbs).join(", ") || "nothing; it has no access"}.`,
            ),
          );
        } else if (permission(entity, verb) === `${entity.one}.${verb}`) {
          diagnostics.push(error("COMPACT_VERB_CYCLE", at, `"${name}.${verb}" points at "${declared}", which leads back to itself.`, "One of the verbs in the circle must have a permission of its own: true, or a list of scopes."));
        }
        // What is reported above is reported once: nothing else is to fail for the lack of this permission.
        if (permission(entity, verb) === `${entity.one}.${verb}`) permissions[`${entity.one}.${verb}`] = { description: `${name}.${verb}` };
        continue;
      }
      const long = typeof declared === "object" && !Array.isArray(declared) ? (declared as Exclude<CompactVerb, true | string | readonly AccessScope[]>) : undefined;
      const scopes = Array.isArray(declared) ? (declared as readonly AccessScope[]) : long?.scopes;
      const key = permission(entity, verb);
      // A verb is named after the transition that asks for it when that is all its permission is for.
      const asking = Object.entries(lifecycle?.transitions ?? {}).filter(([, transition]) => transition.permission === verb);
      const lent = [...facts.values()].some((other) => Object.entries(other.verbs).some(([otherVerb, how]) => borrowed(how) && permission(other, otherVerb) === key));
      const taken = asking.length === 1 && !lent ? asking[0] : undefined;
      const described =
        long?.description ??
        say((phrases, locale) => {
          const plural = inSentence(read(entity.plural, locale));
          if (verb === "read") return phrases.see(plural);
          if (verb === "write") return phrases.change(plural);
          if (verb === "delete") return phrases.remove(plural);
          return taken !== undefined ? `${read(taken[1].label, locale)}: ${plural}` : `${humanize(verb)} ${plural}`;
        });
      permissions[key] = given<PermissionDef>({ description: described, scopes, sensitive: long?.sensitive, requireDualApproval: long?.requireDualApproval });
      from(`security.permissions.${key}`, `${path}.access.${verb}`);
    }

    if (source.access !== undefined && !entity.readable) {
      diagnostics.push(
        error(
          "COMPACT_ACCESS_WITHOUT_READ",
          `${path}.access`,
          `"${name}" declares access without a "read" verb, so nothing could list or open its records.`,
          'Add read: true, or read: ["own", "team", "all"] to grant it by reach.',
        ),
      );
    }

    if (source.scope !== undefined) {
      const mapping = given<NonNullable<RowPolicyDef["scopeMapping"]>>({
        ownerField: source.scope.owner,
        teamField: source.scope.team,
        departmentField: source.scope.department,
      });
      from(`security.rowPolicies[${rowPolicies.length}]`, `${path}.scope`);
      from(`security.rowPolicies[${rowPolicies.length}].scopeMapping.ownerField`, `${path}.scope.owner`);
      from(`security.rowPolicies[${rowPolicies.length}].scopeMapping.teamField`, `${path}.scope.team`);
      from(`security.rowPolicies[${rowPolicies.length}].scopeMapping.departmentField`, `${path}.scope.department`);
      rowPolicies.push({ entity: name, operations: lifecycle !== undefined ? [...ROW_OPERATIONS, "transition"] : ROW_OPERATIONS, scopeMapping: mapping });
    }
    source.rules?.forEach((rule, i) => {
      from(`security.rowPolicies[${rowPolicies.length}]`, `${path}.rules[${i}]`);
      from(`security.rowPolicies[${rowPolicies.length}].rule`, `${path}.rules[${i}].rule…`);
      from(`security.rowPolicies[${rowPolicies.length}].operations`, `${path}.rules[${i}].on`);
      rowPolicies.push({ entity: name, operations: rule.on, rule: rule.rule });
    });

    const guarded: Record<string, FieldAccessDef> = {};
    for (const [fieldName, asked] of Object.entries(source.fieldAccess ?? {})) {
      const at = `${path}.fieldAccess.${fieldName}`;
      const given_: { read?: string; write?: string } = {};
      from(`security.fieldAccess.${name}.${fieldName}`, at);
      for (const how of ["read", "write"] as const) {
        const verb = asked[how];
        if (verb === undefined) continue;
        if (entity.verbs[verb] === undefined) {
          const known = closestMatch(verb, Object.keys(entity.verbs));
          diagnostics.push(
            error(
              "COMPACT_UNKNOWN_VERB",
              `${at}.${how}`,
              `"${name}.${fieldName}" asks for "${verb}", which is not a verb in the access of "${name}".`,
              known !== undefined ? `Did you mean "${known}"?` : `Add it: access: { ${verb}: true }.`,
            ),
          );
          continue;
        }
        given_[how] = permission(entity, verb);
        from(`security.fieldAccess.${name}.${fieldName}.${how}`, `${at}.${how}`);
      }
      if (Object.keys(given_).length > 0) guarded[fieldName] = given_;
    }
    if (Object.keys(guarded).length > 0) fieldAccess[name] = guarded;

    if (!entity.readable) {
      for (const part of ["list", "detail", "form", "related", "screens"] as const) {
        if (source[part] !== undefined && source[part] !== "written" && source.access === undefined) {
          diagnostics.push(
            error(
              "COMPACT_SCREEN_WITHOUT_ACCESS",
              `${path}.${part}`,
              `"${name}" has ${part === "screens" ? "screens" : `a ${part}`} but no access, so nobody could be let in to see it.`,
              "Say who may read it: access: { read: true } and a role that is granted it.",
            ),
          );
        }
      }
      continue;
    }

    // -- DTOs and the resource -----------------------------------------------

    const readPermission = permission(entity, "read");
    const writePermission = entity.writable ? permission(entity, "write") : undefined;
    const versioned = traits.includes("versioned");
    const creatable = entity.writable && source.create !== false;
    const updatable = entity.writable && source.update !== false;
    const formFields = (source.form ?? []).filter((entry): entry is string | FormFieldLayoutDef => !isSection(entry));

    if (source.form !== undefined && !entity.writable) {
      diagnostics.push(
        error(
          "COMPACT_FORM_WITHOUT_WRITE",
          `${path}.form`,
          `"${name}" has a form, but its access has no "write" verb, so the form could never be saved.`,
          'Add write: true, or write: ["own", "team", "all"].',
        ),
      );
    }

    // What may never be read back: secrets and write-only fields.
    const hidden = Object.entries(fields)
      .filter(([, def]) => isHidden(def))
      .map(([fieldName]) => fieldName);
    const readDto = { sourceEntity: name, direction: "read" as const, includeMeta: true, ...(hidden.length > 0 ? { omit: hidden } : {}) };
    claim("DTO", `${name}Read`, name, path);
    dtos[`${name}Read`] = dto.fromEntity(readDto);
    from(`dtos.${name}Read`, path);

    // A related list is read through the record's own DTO, so the record's page gets one that carries them.
    const { related } = entity;
    let detailDto = `${name}Read`;
    if (related.length > 0) {
      detailDto = `${name}Detail`;
      claim("DTO", detailDto, name, path);
      dtos[detailDto] = dto.fromEntity({
        ...readDto,
        include: Object.fromEntries(related.map(({ list, target }) => [list.relation, { dto: `${target}Read`, maxItems: 200 }])),
      });
      from(`dtos.${detailDto}`, `${path}.related`);
      related.forEach(({ list, at }) => from(`dtos.${detailDto}.include.${list.relation}`, at));
    }

    if (creatable || updatable) {
      claim("DTO", `${name}Write`, name, path);
      dtos[`${name}Write`] = dto.fromEntity({
        sourceEntity: name,
        direction: "write",
        // A form that only changes records sends what it shows, and nothing a new record would need.
        ...(!creatable && source.form !== undefined ? { pick: formFields.map((entry) => (typeof entry === "string" ? entry : entry.field)) } : {}),
        ...(versioned ? { requireVersion: true } : {}),
      });
      from(`dtos.${name}Write`, path);
      from(`dtos.${name}Write.pick`, `${path}.form`);
    }

    const deletable = entity.verbs["delete"] !== undefined;
    operations[many] = op.resource({
      entity: name,
      readPermission,
      // Nothing that would use it is switched on when the entity cannot be written.
      writePermission: writePermission ?? readPermission,
      ...(deletable ? { deletePermission: permission(entity, "delete"), enableDelete: true } : {}),
      listDto: `${name}Read`,
      detailDto,
      ...(creatable ? { createDto: `${name}Write` } : { enableCreate: false }),
      ...(updatable ? { updateDto: `${name}Write` } : { enableUpdate: false }),
      ...(source.sort !== undefined ? { defaultSort: source.sort } : {}),
      ...(source.beforeSave !== undefined ? { beforeSave: source.beforeSave } : {}),
      ...(source.afterSave !== undefined ? { afterSave: source.afterSave } : {}),
      ...(entity.writable && traits.includes("archivable") ? { enableArchive: true } : {}),
      ...(lifecycle !== undefined ? { enableTransitions: true } : {}),
      ...(traits.includes("auditable") ? { enableHistory: true } : {}),
    });
    from(`operations.${many}`, path);
    from(`operations.${many}.readPermission`, `${path}.access.read`);
    from(`operations.${many}.writePermission`, `${path}.access${entity.writable ? ".write" : ""}`);
    from(`operations.${many}.deletePermission`, `${path}.access.delete`);
    from(`operations.${many}.defaultSort`, `${path}.sort…`);
    from(`operations.${many}.beforeSave`, `${path}.beforeSave…`);
    from(`operations.${many}.afterSave`, `${path}.afterSave…`);

    // -- How a field is shown and edited, read from its type -----------------

    const shown = (owner: Facts, fieldName: string, def: FieldDef | undefined): FieldPresentation | undefined => {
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
        case undefined:
          // A field the traits bring: the timestamps are the ones worth formatting.
          return fieldName.endsWith("At") ? "datetime" : fieldName === owner.stateField ? "badge" : undefined;
        default:
          return undefined;
      }
    };

    const column = (owner: Facts, ownerFields: Readonly<Record<string, FieldDef>>, entry: string | ColumnDef): ColumnDef => {
      const fieldName = typeof entry === "string" ? entry : entry.field;
      const def = own(ownerFields, fieldName);
      const presentation = shown(owner, fieldName, def);
      const target = def?.type.kind === "ref" ? facts.get(def.type.entity) : undefined;
      return {
        field: fieldName,
        ...(presentation !== undefined ? { presentation } : {}),
        ...(def?.sortable === true || (def === undefined && (fieldName.endsWith("At") || fieldName === "position")) ? { sortable: true } : {}),
        ...(target?.hasDetail === true ? { linkToRoute: route(target, "Detail") } : {}),
        ...(typeof entry === "string" ? {} : entry),
      };
    };

    const control = (entry: string | FormFieldLayoutDef): FormFieldLayoutDef => {
      const fieldName = typeof entry === "string" ? entry : entry.field;
      const def = field(fieldName);
      const stated = typeof entry === "string" ? {} : entry;
      switch (def?.type.kind) {
        case "ref": {
          const target = facts.get(def.type.entity);
          return {
            field: fieldName,
            presentation: "select",
            ...(target?.readable === true ? { lookupOperation: target.many } : {}),
            ...(target?.display !== undefined ? { lookupLabelField: target.display } : {}),
            span: "half",
            ...stated,
          };
        }
        case "enum":
          return { field: fieldName, presentation: "select", span: "half", ...stated };
        case "bool":
          return { field: fieldName, presentation: "checkbox", span: "half", ...stated };
        case "text":
          return { field: fieldName, presentation: def.type.richFormat === "markdown" ? "markdown" : "multiline", span: "full", ...stated };
        case "string":
          // A long line of text gets the full width; an address is long only in what it allows.
          return { field: fieldName, span: def.type.format === undefined && (def.type.maxLength ?? 0) > 120 ? "full" : "half", ...stated };
        default:
          return { field: fieldName, span: "half", ...stated };
      }
    };

    const type = keyType(name);
    const id = { id: type === undefined || type.kind === "string" ? f.string({ required: true }) : { ...f.string({ required: true }), type } };
    // The field a route's `:id` stands for: the natural key when there is one.
    const key = source.primaryKey?.kind === "natural" ? source.primaryKey.field : source.primaryKey?.kind === "composite" ? (source.primaryKey.fields[0] ?? "id") : "id";
    const firstColumn = source.list?.[0];
    const title = entity.display ?? (typeof firstColumn === "string" ? firstColumn : (firstColumn?.field ?? key));
    const record = { id: e.field(key) };

    // Below "/" and "/shop/" stand "/new" and "/shop/new". What is wrong with the address of the list is said there, and not once more for each page below it.
    const address = source.path === undefined ? `/${kebabCase(many)}` : source.path.replace(/(?<=[^/])\/$/, "");
    const base = !isAddress(address) && source.list !== undefined ? `/${kebabCase(many)}` : address === "/" ? "" : address;

    // -- List ----------------------------------------------------------------

    if (source.list !== undefined) {
      const listPath = `ui.views.${one}List`;
      from(listPath, `${path}.list`);
      source.list.forEach((entry, i) => from(`${listPath}.columns[${i}]`, `${path}.list[${i}]${typeof entry === "string" ? "" : "…"}`));
      source.filters?.forEach((_, i) => from(`${listPath}.filters[${i}]`, `${path}.filters[${i}]`));
      from(`${listPath}.emptyState`, `${path}.empty…`);
      from(`${listPath}.primaryAction.label`, `${path}.newLabel`);

      views[`${one}List`] = view.list({
        title: entity.plural,
        source: many,
        ...(Object.values(fields).some((def) => def.searchable === true) ? { searchable: true } : {}),
        ...(source.filters !== undefined ? { filters: source.filters.map((fieldName) => ({ field: fieldName })) } : {}),
        columns: source.list.map((entry, i) => {
          const base = column(entity, fields, entry);
          // The first column is the way in to the record, also when it shows a reference to another one.
          return i === 0 && entity.hasDetail ? { ...base, linkToRoute: route(entity, "Detail") } : base;
        }),
        // Without a page of its own, a record opens in its form.
        ...(!entity.hasDetail && entity.hasForm && updatable ? { onRowClick: { kind: "navigate" as const, route: route(entity, "Edit"), params: record } } : {}),
        ...(creatable && entity.hasForm && writePermission !== undefined
          ? {
              primaryAction: {
                id: `new${name}`,
                label: source.newLabel ?? say((phrases, locale) => phrases.create(inSentence(read(entity.label, locale)))),
                permission: writePermission,
                tone: "info" as const,
                target: { kind: "navigate" as const, route: route(entity, "New") },
              },
            }
          : {}),
        ...(source.empty !== undefined ? { emptyState: source.empty } : {}),
      });
      claim("page", many, name, path);
      routes[many] = { path: address, view: `${one}List`, permission: readPermission };
      from(`ui.routes.${many}`, path);
      from(`ui.routes.${many}.path`, `${path}.path`);
      if (source.menu !== false) menuItems.set(name, { label: entity.plural, route: many, permission: readPermission });
    }

    // -- The record's own page -----------------------------------------------

    if (entity.hasDetail) {
      const detailPath = `ui.views.${one}Detail`;
      from(detailPath, `${path}.detail`);
      from(`${detailPath}.titleField`, `${path}.${source.displayField !== undefined ? "displayField" : source.list !== undefined ? "list[0]" : "detail"}`);
      from(`${detailPath}.subtitleField`, `${path}.subtitle`);
      from(`${detailPath}.stateMachine`, `${path}.lifecycle`);
      from(`${detailPath}.statusField`, `${path}.lifecycle.field`);
      from(`${detailPath}.headerActions`, `${path}.form`);
      source.summary?.forEach((_, i) => from(`${detailPath}.summaryMetrics[${i}]`, `${path}.summary[${i}]`));

      const sections: { id: string; title: LocalizedText; fields: DetailFieldDef[] }[] = [];
      const ids = new Set<string>();
      const open = (sectionTitle: LocalizedText, wanted: string): void => {
        let sectionId = wanted !== "" ? wanted : `section${sections.length + 1}`;
        while (ids.has(sectionId)) sectionId = `${sectionId}${sections.length + 1}`;
        ids.add(sectionId);
        sections.push({ id: sectionId, title: sectionTitle, fields: [] });
      };
      (source.detail ?? []).forEach((entry, i) => {
        if (isSection(entry)) {
          from(`${detailPath}.sections[${sections.length}]`, `${path}.detail[${i}]`);
          open(entry.section, camelCase(read(entry.section, i18n.defaultLocale)));
          return;
        }
        if (sections.length === 0) open(say((phrases) => phrases.details), "details");
        const section = sections[sections.length - 1];
        if (section === undefined) return;
        const fieldName = typeof entry === "string" ? entry : entry.field;
        const presentation = shown(entity, fieldName, field(fieldName));
        from(`${detailPath}.sections[${sections.length - 1}].fields[${section.fields.length}]`, `${path}.detail[${i}]${typeof entry === "string" ? "" : "…"}`);
        section.fields.push({ field: fieldName, ...(presentation !== undefined ? { presentation } : {}), ...(typeof entry === "string" ? {} : entry) });
      });

      const lists = related.map(({ list, at: authored, relation, target: targetName }, i): DetailSectionDef => {
        const target = facts.get(targetName);
        const at = `${detailPath}.sections[${sections.length + i}]`;
        from(at, authored);
        from(`${at}.source`, `${authored}.relation`);
        list.columns.forEach((entry, c) => from(`${at}.columns[${c}]`, `${authored}.columns[${c}]${typeof entry === "string" ? "" : "…"}`));
        return {
          id: list.relation,
          title: list.title ?? relation.label ?? target?.plural ?? humanize(list.relation),
          kind: "relatedList",
          source: list.relation,
          columns: list.columns.map((entry, c) => {
            const shownAs = target !== undefined ? column(target, own(entities, target.name)?.fields ?? target.source.fields, entry) : typeof entry === "string" ? { field: entry } : entry;
            return c === 0 && target?.hasDetail === true ? { ...shownAs, linkToRoute: route(target, "Detail") } : shownAs;
          }),
        };
      });

      const readOnlyStates = Object.entries(lifecycle?.states ?? {})
        .filter(([, state]) => state.readOnlyRecord === true)
        .map(([stateName]) => stateName);
      const [onlyReadOnly] = readOnlyStates;
      const stillEditable =
        entity.stateField === undefined || onlyReadOnly === undefined
          ? undefined
          : readOnlyStates.length === 1
            ? e.neq(e.field(entity.stateField), e.lit(onlyReadOnly))
            : e.not(e.inList(e.field<string>(entity.stateField), e.list(readOnlyStates)));

      views[`${one}Detail`] = view.detail({
        title: entity.label,
        source: many,
        titleField: title,
        ...(source.subtitle !== undefined ? { subtitleField: source.subtitle } : {}),
        ...(entity.machine !== undefined && entity.stateField !== undefined ? { statusField: entity.stateField, stateMachine: entity.machine } : {}),
        ...(entity.hasForm && updatable && writePermission !== undefined
          ? {
              headerActions: [
                {
                  id: "edit",
                  label: say((phrases) => phrases.edit),
                  permission: writePermission,
                  ...(stillEditable !== undefined ? { visibleWhen: stillEditable } : {}),
                  target: { kind: "navigate" as const, route: route(entity, "Edit"), params: record },
                },
              ],
            }
          : {}),
        ...(source.summary !== undefined
          ? {
              summaryMetrics: source.summary.map((fieldName) => {
                const def = field(fieldName);
                const presentation = shown(entity, fieldName, def);
                return { label: def?.label ?? humanize(fieldName), field: fieldName, ...(presentation !== undefined ? { presentation } : {}) };
              }),
            }
          : {}),
        sections: [
          ...sections.map((section): DetailSectionDef => ({ id: section.id, title: section.title, kind: "fields", fields: section.fields })),
          ...lists,
          ...(traits.includes("auditable") ? [{ id: "history", title: say((phrases) => phrases.history), kind: "history" } as const] : []),
        ],
      });
      claim("page", route(entity, "Detail"), name, path);
      routes[route(entity, "Detail")] = { path: `${base}/:id`, view: `${one}Detail`, params: id, permission: readPermission };
      from(`ui.routes.${route(entity, "Detail")}`, `${path}.detail`);
    }

    // -- Form ----------------------------------------------------------------

    if (entity.hasForm && writePermission !== undefined && source.form !== undefined) {
      const formPath = `ui.views.${one}Form`;
      from(formPath, `${path}.form`);

      const sections: { title?: LocalizedText; description?: LocalizedText; fields: FormFieldLayoutDef[] }[] = [];
      source.form.forEach((entry, i) => {
        if (isSection(entry)) {
          from(`${formPath}.sections[${sections.length}]`, `${path}.form[${i}]`);
          sections.push(given({ title: entry.section, description: entry.description, fields: [] as FormFieldLayoutDef[] }));
          return;
        }
        if (sections.length === 0) sections.push({ fields: [] });
        const section = sections[sections.length - 1];
        if (section === undefined) return;
        from(`${formPath}.sections[${sections.length - 1}].fields[${section.fields.length}]`, `${path}.form[${i}]${typeof entry === "string" ? "" : "…"}`);
        section.fields.push(control(entry));
      });

      // Back to the list when there is one, otherwise to the record.
      const after = entity.hasList ? { kind: "navigate" as const, route: many } : undefined;
      views[`${one}Form`] = view.form({
        title: entity.label,
        submitOperation: many,
        mode: creatable && updatable ? "createOrEdit" : creatable ? "create" : "edit",
        ...(versioned ? { conflictStrategy: "reloadAndWarn" as const } : {}),
        ...(after !== undefined ? { onSuccess: after, cancelAction: after } : {}),
        sections: sections as readonly FormSectionDef[],
      });
      if (creatable) {
        claim("page", route(entity, "New"), name, path);
        routes[route(entity, "New")] = { path: `${base}/new`, view: `${one}Form`, permission: writePermission };
        from(`ui.routes.${route(entity, "New")}`, `${path}.form`);
      }
      if (updatable) {
        claim("page", route(entity, "Edit"), name, path);
        routes[route(entity, "Edit")] = { path: `${base}/:id/edit`, view: `${one}Form`, params: id, permission: writePermission };
        from(`ui.routes.${route(entity, "Edit")}`, `${path}.form`);
      }
    }
  }

  // -- Roles -----------------------------------------------------------------

  const roles: Record<string, RoleDef> = {};
  for (const [roleName, role] of Object.entries(app.roles)) {
    const rolePath = `roles.${roleName}`;
    from(`security.roles.${roleName}`, `${rolePath}…`);
    from(`security.roles.${roleName}.isAdmin`, `${rolePath}.admin`);
    from(`security.roles.${roleName}.grants`, role.admin === true ? `${rolePath}.admin` : `${rolePath}.can`);

    const grants: Record<string, AccessScope | true> = {};
    if (role.admin === true) {
      grants["*"] = "all";
    } else {
      for (const [entityName, verbs] of Object.entries(role.can ?? {})) {
        const entity = facts.get(entityName);
        if (entity === undefined) {
          const known = closestMatch(entityName, facts.keys());
          diagnostics.push(
            error("COMPACT_UNKNOWN_ENTITY", `${rolePath}.can.${entityName}`, `Role "${roleName}" is granted access to "${entityName}", which is not an entity.`, known !== undefined ? `Did you mean "${known}"?` : undefined),
          );
          continue;
        }
        for (const [verb, reach] of Object.entries(verbs)) {
          if (entity.verbs[verb] === undefined) {
            const known = closestMatch(verb, Object.keys(entity.verbs));
            diagnostics.push(
              error(
                "COMPACT_UNKNOWN_VERB",
                `${rolePath}.can.${entityName}.${verb}`,
                `Role "${roleName}" is granted "${verb}" on "${entityName}", which is not a verb in its access.`,
                known !== undefined ? `Did you mean "${known}"?` : `"${entityName}" allows: ${Object.keys(entity.verbs).join(", ") || "nothing; it has no access"}.`,
              ),
            );
            continue;
          }
          const declared = entity.verbs[verb];
          if (borrowed(declared)) {
            diagnostics.push(
              error(
                "COMPACT_VERB_GRANTED_ELSEWHERE",
                `${rolePath}.can.${entityName}.${verb}`,
                `"${entityName}.${verb}" has no permission of its own; it is guarded by "${declared}".`,
                `Grant it there: can: { ${declared.split(".")[0]}: { ${declared.split(".")[1]}: … } }.`,
              ),
            );
            continue;
          }
          grants[permission(entity, verb)] = reach;
          from(`security.roles.${roleName}.grants.${permission(entity, verb)}`, `${rolePath}.can.${entityName}.${verb}`);
        }
      }
      for (const [key, reach] of Object.entries(role.grants ?? {})) {
        grants[key] = reach;
        from(`security.roles.${roleName}.grants.${key}`, `${rolePath}.grants.${key}`);
      }
    }
    roles[roleName] = given<RoleDef>({ label: role.label, description: role.description, isAdmin: role.admin === true ? true : undefined, grants });
  }

  // -- Menu and start page ---------------------------------------------------

  const extra = app.extend ?? {};
  const allRoutes = { ...routes, ...extra.routes };
  const item = (entry: string, at: string): NavItemDef | undefined => {
    const derived = menuItems.get(entry);
    if (derived !== undefined) return derived;
    const given_ = own(allRoutes, entry);
    if (given_ !== undefined) return given<NavItemDef>({ label: given_.title ?? humanize(entry), route: entry, permission: given_.permission });
    const known = closestMatch(entry, [...menuItems.keys(), ...Object.keys(extra.routes ?? {})]);
    diagnostics.push(
      error(
        "COMPACT_UNKNOWN_MENU_ITEM",
        at,
        `The menu names "${entry}", which is neither an entity with a list nor a route.`,
        known !== undefined ? `Did you mean "${known}"?` : undefined,
      ),
    );
    return undefined;
  };

  let navigation: NavGroupDef[];
  if (app.menu === undefined) {
    navigation = menuItems.size > 0 ? [{ items: [...menuItems.values()] }] : [];
  } else {
    const loose: NavItemDef[] = [];
    navigation = [];
    app.menu.forEach((entry, i) => {
      if (typeof entry === "string") {
        const found = item(entry, `menu[${i}]`);
        if (found !== undefined) loose.push(found);
        return;
      }
      const items = entry.items.map((name, k) => item(name, `menu[${i}].items[${k}]`)).filter((found): found is NavItemDef => found !== undefined);
      navigation.push(given<NavGroupDef>({ label: entry.label, items }));
    });
    // Entries written on their own form the first group, in the order written.
    if (loose.length > 0) navigation.unshift({ items: loose });
  }
  navigation.push(...(extra.navigation ?? []));
  from("ui.navigation", "menu");

  const home = app.home !== undefined ? facts.get(app.home) : [...facts.values()].find((entity) => entity.hasList);
  if (app.home !== undefined && home?.hasList !== true && own(allRoutes, app.home) === undefined) {
    const known = closestMatch(app.home, [...facts.keys()]);
    diagnostics.push(error("COMPACT_UNKNOWN_HOME", "home", `The start page is "${app.home}", which is neither an entity with a list nor a route.`, known !== undefined ? `Did you mean "${known}"?` : undefined));
  }
  // One that is unknown has been reported; the first route stands in for it so that it is not reported again.
  const defaultRoute = home?.hasList === true ? home.many : app.home !== undefined && own(allRoutes, app.home) !== undefined ? app.home : (Object.keys(allRoutes)[0] ?? "");
  from("ui.defaultRoute", "home");

  // -- What was written in the ordinary format -------------------------------

  for (const part of ["dtos", "stateMachines", "hooks", "errors", "operations"] as const) {
    for (const key of Object.keys(extra[part] ?? {})) from(`${part}.${key}`, `extend.${part}.${key}…`);
  }
  for (const key of Object.keys(extra.permissions ?? {})) from(`security.permissions.${key}`, `extend.permissions.${key}…`);
  for (const key of Object.keys(extra.routes ?? {})) from(`ui.routes.${key}`, `extend.routes.${key}…`);
  for (const key of Object.keys(extra.views ?? {})) from(`ui.views.${key}`, `extend.views.${key}…`);
  extra.rowPolicies?.forEach((_, i) => from(`security.rowPolicies[${rowPolicies.length + i}]`, `extend.rowPolicies[${i}]…`));
  from("async", "extend.async…");
  from("security.tenancy", "tenancy…");
  from("security.authSchemes", "auth…");
  from("enums", "enums…");
  from("structs", "structs…");
  from("app", "app…");
  from("i18n", "i18n…");

  const allRowPolicies = [...rowPolicies, ...(extra.rowPolicies ?? [])];
  const allStateMachines = { ...stateMachines, ...extra.stateMachines };

  const spec: AppSpec = given<AppSpec>({
    dslVersion: "0.1.0",
    app: app.app,
    i18n,
    enums: Object.keys(enums).length > 0 ? enums : undefined,
    structs: app.structs,
    entities,
    dtos: { ...dtos, ...extra.dtos },
    stateMachines: Object.keys(allStateMachines).length > 0 ? allStateMachines : undefined,
    hooks: extra.hooks,
    errors: extra.errors,
    operations: { ...operations, ...extra.operations },
    security: given<AppSpec["security"]>({
      tenancy,
      authSchemes: app.auth ?? [{ kind: "sessionCookie", ttlMinutes: 720, sameSite: "lax" }],
      passwordPolicy: app.security?.passwordPolicy,
      audit: app.security?.audit,
      defaultRateLimit: app.security?.defaultRateLimit,
      permissions: { ...permissions, ...extra.permissions },
      roles,
      rowPolicies: allRowPolicies.length > 0 ? allRowPolicies : undefined,
      fieldAccess: Object.keys(fieldAccess).length > 0 ? fieldAccess : undefined,
    }),
    async: extra.async,
    ui: { ...app.ui, defaultRoute, routes: allRoutes, navigation, views: { ...views, ...extra.views } },
  });

  // Advice the validator gives in terms of the ordinary format, said the compact way.
  const rephrase = (diagnostic: Diagnostic): Diagnostic => {
    // With no page at all there is no start page either, and the missing list is what the author can do something about.
    if (diagnostic.code === "UNKNOWN_ROUTE" && diagnostic.path === "home" && Object.keys(allRoutes).length === 0) {
      return {
        ...diagnostic,
        code: "COMPACT_NO_START_PAGE",
        path: "entities",
        message: "There is no page to start on: no entity has a list.",
        hint: 'Give an entity access: { read: true } and a list: ["name"], or screens: "auto" for the screens that follow from its fields.',
      };
    }
    if (diagnostic.code === "SCOPE_NOT_ENFORCEABLE") {
      const [, roleName, entityName, verb] = /^roles\.([^.]+)\.can\.([^.]+)\.([^.]+)$/.exec(diagnostic.path) ?? [];
      const reach = roleName !== undefined && entityName !== undefined && verb !== undefined ? own(own(own(app.roles, roleName)?.can, entityName), verb) : undefined;
      if (entityName === undefined || typeof reach !== "string") return diagnostic;
      const key = reach === "own" ? "owner" : reach;
      return {
        ...diagnostic,
        hint:
          reach === "own"
            ? `Give "${entityName}" the "owned" trait, or say which field holds the owner: scope: { owner: "<field>" }. Otherwise grant a reach it can decide.`
            : `Say on "${entityName}" which field decides it: scope: { ${key}: "<field>" }. Otherwise grant a reach it can decide.`,
      };
    }
    // A screen reads through a DTO nobody wrote here; what the author knows is the entity.
    const [, written = "", shown = ""] = diagnostic.code === "UNKNOWN_VIEW_FIELD" ? (/^"(.+)" is not a field of DTO "(\w+?)(?:Read|Detail|Write)"\.$/.exec(diagnostic.message) ?? []) : [];
    if (facts.has(shown) && !/^entities\.[^.]+\.form\b/.test(diagnostic.path)) {
      const held = own(facts.get(shown)?.source.fields ?? {}, written);
      return {
        ...diagnostic,
        message: held !== undefined ? `"${written}" of "${shown}" cannot be shown: it is ${held.privacy === "secret" ? "secret" : "write-only"}, and never read back.` : `"${written}" is not a field of "${shown}".`,
        hint: held !== undefined ? "Leave it out here." : diagnostic.hint?.startsWith("Did you mean") === true ? diagnostic.hint : `Add it to entities.${shown}.fields, or leave it out here.`,
      };
    }
    if (facts.has(shown) && /^entities\.[^.]+\.form\[/.test(diagnostic.path)) {
      return {
        ...diagnostic,
        message: `"${written}" is not a field of "${shown}" that a form can set.`,
        hint: diagnostic.hint?.startsWith("Did you mean") === true ? diagnostic.hint : "A form takes the fields the entity declares itself, except those marked readOnly.",
      };
    }
    const [, uncollected, writes = ""] = diagnostic.code === "FORM_MISSING_REQUIRED_FIELD" ? (/^Form never collects "(.+)", which "(\w+)Write" requires\.$/.exec(diagnostic.message) ?? []) : [];
    if (uncollected !== undefined && facts.has(writes)) return { ...diagnostic, message: `The form never asks for "${uncollected}", which "${writes}" requires.`, hint: "Add it to the form, or give the field a default." };
    const [, unsorted] = diagnostic.code === "UNKNOWN_FIELD" ? (/^defaultSort field "(.+)" does not exist\.$/.exec(diagnostic.message) ?? []) : [];
    if (unsorted !== undefined) return { ...diagnostic, message: `The list is sorted by "${unsorted}", which is not a field.` };
    return diagnostic;
  };

  return { spec, layer: { name: "compact", origins, diagnostics, rephrase, source } };
}
