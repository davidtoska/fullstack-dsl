import type { AuthoringLayer } from "../../core/origins.ts";
import { error, type Diagnostic } from "../../core/diagnostics.ts";
import { e } from "../../core/expr.ts";
import { resolveText, type I18nConfig, type LocalizedText } from "../../core/locale.ts";
import { camelCase, closestMatch, kebabCase, pascalCase, pluralize, splitWords } from "../../core/naming.ts";
import { defineEnum, f, type EnumDef, type FieldDef } from "../../core/types.ts";
import { op, type OperationDef } from "../level-1-spec/api.ts";
import type { AppSpec } from "../level-1-spec/app.ts";
import { dto, type DtoDef } from "../level-1-spec/dto.ts";
import type { EntityDef, EntityTrait } from "../level-1-spec/entity.ts";
import type { StateMachineDef } from "../level-1-spec/logic.ts";
import type { AccessScope, FieldAccessDef, PermissionDef, RoleDef, RowPolicyDef, TenancyConfig } from "../level-1-spec/security.ts";
import { view, type ColumnDef, type DetailSectionDef, type FieldPresentation, type FormFieldLayoutDef, type FormSectionDef, type NavGroupDef, type NavItemDef, type RouteDef, type ViewDef } from "../level-1-spec/view.ts";
import type { CompactApp, CompactEntity, CompactVerb, DetailFieldDef, SectionBreak } from "./types.ts";

/**
 * Writes a compact specification out as an ordinary one.
 *
 * Nothing here decides anything a reader of the compact form could not see in
 * it: every name and every screen follows from a rule stated in `types.ts`
 * and in the README. For each part it writes, the expansion records what it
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

export function expandCompactApp(app: CompactApp): Expansion {
  const i18n: I18nConfig = app.i18n ?? { defaultLocale: "en", supportedLocales: ["en"] };
  const origins = new Map<string, string>();
  const diagnostics: Diagnostic[] = [];
  /** `to` ending in "…" keeps whatever follows `from` in a path; without it, everything below `from` is reported at `to`. */
  const from = (generated: string, authored: string): void => void origins.set(generated, authored);

  // One text per supported language, or a plain string when there is only one.
  const say = (make: (phrases: Phrases, locale: string) => string): LocalizedText => {
    const locales = i18n.supportedLocales.length > 0 ? i18n.supportedLocales : [i18n.defaultLocale];
    const [only] = locales;
    if (locales.length === 1 && only !== undefined) return make(PHRASES[only] ?? ENGLISH, only);
    return Object.fromEntries(locales.map((locale) => [locale, make(PHRASES[locale] ?? ENGLISH, locale)]));
  };
  const read = (value: LocalizedText, locale: string): string => resolveText(value, locale, i18n.fallbackLocale ?? i18n.defaultLocale);

  const tenancy: TenancyConfig = typeof app.tenancy === "string" ? { mode: app.tenancy } : app.tenancy;
  const multiTenant = tenancy.mode !== "single";

  // -- What every entity is called, before anything refers to another --------

  interface Facts {
    readonly name: string;
    readonly source: CompactEntity;
    readonly path: string;
    /** `ticket`: prefix of permissions, views and routes. */
    readonly one: string;
    /** `tickets`: the resource operation and the list route. */
    readonly many: string;
    readonly label: LocalizedText;
    readonly plural: LocalizedText;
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
  for (const [name, source] of Object.entries(app.entities)) {
    const one = lowerFirst(name);
    const many = source.resource ?? pluralize(one);
    const verbs = source.access ?? {};
    const readable = verbs["read"] !== undefined;
    const writable = verbs["write"] !== undefined;
    facts.set(name, {
      name,
      source,
      path: `entities.${name}`,
      one,
      many,
      label: source.label,
      plural: source.pluralLabel ?? source.label,
      verbs,
      readable,
      writable,
      hasList: readable && source.list !== undefined,
      hasDetail: readable && (source.detail !== undefined || (source.related?.length ?? 0) > 0),
      hasForm: readable && writable && source.form !== undefined && (source.create !== false || source.update !== false),
      stateField: source.lifecycle !== undefined ? (source.lifecycle.field ?? "status") : undefined,
      machine: source.lifecycle !== undefined ? `${name}Lifecycle` : undefined,
    });
  }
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
    if (lifecycle !== undefined && entity.stateField !== undefined && fields[entity.stateField] === undefined) {
      const enumName = `${name}${pascalCase(entity.stateField)}`;
      if (enums[enumName] === undefined) {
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
        default: lifecycle.initial,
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
      displayField: source.displayField,
    });
    const field = (fieldName: string): FieldDef | undefined => fields[fieldName];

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
            terminal: state.terminal,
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
      (fieldAccess[name] ??= {})[fieldName] = given_;
    }

    if (!entity.readable) {
      for (const part of ["list", "detail", "form", "related"] as const) {
        if (source[part] !== undefined && source.access === undefined) {
          diagnostics.push(
            error(
              "COMPACT_SCREEN_WITHOUT_ACCESS",
              `${path}.${part}`,
              `"${name}" has a ${part} but no access, so nobody could be let in to see it.`,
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
      .filter(([, def]) => def.writeOnly === true || def.privacy === "secret")
      .map(([fieldName]) => fieldName);
    const readDto = { sourceEntity: name, direction: "read" as const, includeMeta: true, ...(hidden.length > 0 ? { omit: hidden } : {}) };
    dtos[`${name}Read`] = dto.fromEntity(readDto);
    from(`dtos.${name}Read`, path);

    // A related list is read through the record's own DTO, so the record's page gets one that carries them.
    const related = source.related ?? [];
    let detailDto = `${name}Read`;
    if (related.length > 0) {
      detailDto = `${name}Detail`;
      dtos[detailDto] = dto.fromEntity({
        ...readDto,
        include: Object.fromEntries(related.map((list) => [list.relation, { dto: `${source.relations?.[list.relation]?.target ?? ""}Read`, maxItems: 200 }])),
      });
      from(`dtos.${detailDto}`, `${path}.related`);
      related.forEach((list, i) => from(`dtos.${detailDto}.include.${list.relation}`, `${path}.related[${i}]`));
    }

    if (creatable || updatable) {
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
      const def = ownerFields[fieldName];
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
            ...(target?.source.displayField !== undefined ? { lookupLabelField: target.source.displayField } : {}),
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

    const id = { id: f.string({ required: true }) };
    // The field a route's `:id` stands for: the natural key when there is one.
    const key = source.primaryKey?.kind === "natural" ? source.primaryKey.field : "id";
    const firstColumn = source.list?.[0];
    const title = source.displayField ?? (typeof firstColumn === "string" ? firstColumn : (firstColumn?.field ?? key));
    const record = { id: e.field(key) };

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
      routes[many] = { path: source.path ?? `/${kebabCase(many)}`, view: `${one}List`, permission: readPermission };
      from(`ui.routes.${many}`, path);
      from(`ui.routes.${many}.path`, `${path}.path`);
      if (source.menu !== false) menuItems.set(name, { label: entity.plural, route: many, permission: readPermission });
    }
    const base = source.path ?? `/${kebabCase(many)}`;

    // -- The record's own page -----------------------------------------------

    if (entity.hasDetail) {
      const detailPath = `ui.views.${one}Detail`;
      from(detailPath, `${path}.detail`);
      from(`${detailPath}.titleField`, `${path}.${source.displayField !== undefined ? "displayField" : "list[0]"}`);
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

      const lists = related.map((list, i): DetailSectionDef => {
        const relation = source.relations?.[list.relation];
        const target = relation !== undefined ? facts.get(relation.target) : undefined;
        const at = `${detailPath}.sections[${sections.length + i}]`;
        from(at, `${path}.related[${i}]`);
        from(`${at}.source`, `${path}.related[${i}].relation`);
        list.columns.forEach((entry, c) => from(`${at}.columns[${c}]`, `${path}.related[${i}].columns[${c}]${typeof entry === "string" ? "" : "…"}`));
        return {
          id: list.relation,
          title: list.title ?? relation?.label ?? target?.plural ?? humanize(list.relation),
          kind: "relatedList",
          source: list.relation,
          columns: list.columns.map((entry, c) => {
            const shownAs = target !== undefined ? column(target, entities[target.name]?.fields ?? target.source.fields, entry) : typeof entry === "string" ? { field: entry } : entry;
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
        routes[route(entity, "New")] = { path: `${base}/new`, view: `${one}Form`, permission: writePermission };
        from(`ui.routes.${route(entity, "New")}`, `${path}.form`);
      }
      if (updatable) {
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
    const given_ = allRoutes[entry];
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
  if (app.home !== undefined && home?.hasList !== true && allRoutes[app.home] === undefined) {
    const known = closestMatch(app.home, [...facts.keys()]);
    diagnostics.push(error("COMPACT_UNKNOWN_HOME", "home", `The start page is "${app.home}", which is neither an entity with a list nor a route.`, known !== undefined ? `Did you mean "${known}"?` : undefined));
  }
  const defaultRoute = home?.hasList === true ? home.many : (app.home ?? Object.keys(allRoutes)[0] ?? "");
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
    if (diagnostic.code === "SCOPE_NOT_ENFORCEABLE") {
      const [, roleName, entityName, verb] = /^roles\.([^.]+)\.can\.([^.]+)\.([^.]+)$/.exec(diagnostic.path) ?? [];
      const reach = roleName !== undefined && entityName !== undefined && verb !== undefined ? app.roles[roleName]?.can?.[entityName]?.[verb] : undefined;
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
    if (diagnostic.code === "UNKNOWN_VIEW_FIELD" && /^entities\.[^.]+\.form\[/.test(diagnostic.path) && diagnostic.hint?.startsWith("Did you mean") !== true) {
      return { ...diagnostic, hint: "A form takes the fields the entity declares itself, except those marked readOnly." };
    }
    return diagnostic;
  };

  return { spec, layer: { name: "compact", origins, diagnostics, rephrase } };
}
