import { error, warning, type Diagnostic } from "../../core/diagnostics.ts";
import { closestMatch, own } from "../../core/naming.ts";
import type { AuthoringLayer } from "../../core/origins.ts";
import type { TenancyConfig } from "../level-1-spec/security.ts";
import type { CompactApp, CompactEntity, CompactRole } from "../level-2-compact/types.ts";
import type { FeatureApp, FeatureRole } from "./types.ts";

export interface FeatureExpansion {
  readonly compact: CompactApp;
  readonly layer: AuthoringLayer;
}

type Can = Record<string, NonNullable<CompactRole["can"]>[string]>;

/** Level 3 -> level 2. Records where each part came from; level 2 takes it from there. */
export function expandFeatureApp(app: FeatureApp): FeatureExpansion {
  const origins = new Map<string, string>([
    ["app.id", "id"],
    ["app.name", "name"],
    ["app.version", "version"],
    ["i18n", "locales"],
    ["tenancy", "tenants"],
    ["tenancy.allowSelfServiceSignup", "signup"],
    ["tenancy.limits", "limits…"],
    ["tenancy.plans", "plans…"],
    // What is said of no entity in particular is said of the features together.
    ["entities", "features"],
  ]);
  const diagnostics: Diagnostic[] = [];
  const enums: Record<string, NonNullable<CompactApp["enums"]>[string]> = {};
  const entities: Record<string, CompactEntity> = {};
  const can: Record<FeatureRole, Can> = { member: {}, viewer: {} };
  const owners = new Map<string, string>();

  /** Two features may not bring the same thing; the first one keeps it. */
  const claim = (section: "enums" | "entities", name: string, feature: string): boolean => {
    const key = `${section}.${name}`;
    const owner = owners.get(key);
    if (owner !== undefined) {
      diagnostics.push(error("FEATURE_NAME_COLLISION", `features.${feature}.${key}`, `Both "${owner}" and "${feature}" bring "${name}".`, "Remove or rename one of them."));
      return false;
    }
    owners.set(key, feature);
    origins.set(key, `features.${feature}.${key}…`);
    return true;
  };

  const seen = new Set<string>();
  for (const feature of app.features) {
    if (seen.has(feature.name)) {
      diagnostics.push(error("FEATURE_LISTED_TWICE", `features.${feature.name}`, `The feature "${feature.name}" is listed twice.`, 'Remove one of them. Tasks, notes and deals can be about several entities at once: features.tasks({ about: ["Contact", "Deal"] }).'));
      continue;
    }
    seen.add(feature.name);
    for (const [name, definition] of Object.entries(feature.enums ?? {})) {
      if (claim("enums", name, feature.name)) enums[name] = definition;
    }
    for (const [name, entity] of Object.entries(feature.entities)) {
      if (!claim("entities", name, feature.name)) continue;
      entities[name] = entity;
      for (const role of ["member", "viewer"] as const) {
        const granted = own(feature.can?.[role] ?? {}, name);
        if (granted === undefined) continue;
        can[role][name] = granted;
        origins.set(`roles.${role}.can.${name}`, `features.${feature.name}.can.${role}.${name}…`);
      }
    }
    // A grant for an entity the feature does not bring would otherwise vanish without a word.
    for (const role of ["member", "viewer"] as const) {
      for (const name of Object.keys(feature.can?.[role] ?? {})) {
        if (own(feature.entities, name) === undefined) {
          const known = closestMatch(name, Object.keys(feature.entities));
          diagnostics.push(error("FEATURE_UNKNOWN_ENTITY", `features.${feature.name}.can.${role}.${name}`, `The feature "${feature.name}" grants access to "${name}", which it does not bring.`, known !== undefined ? `Did you mean "${known}"?` : undefined));
        }
      }
    }
  }

  // -- What features have to do with each other ------------------------------

  for (const { name: featureName, needs = [], adds = {}, entities: brought } of app.features) {
    needs.forEach((name, i) => {
      // A reference that leads nowhere is reported at the field; here only what no field gives away.
      const referred = Object.values(brought).some((entity) => Object.values(entity.fields).some((def) => def.type.kind === "ref" && def.type.entity === name));
      if (own(entities, name) !== undefined || referred) return;
      const known = closestMatch(name, Object.keys(entities));
      diagnostics.push(error("FEATURE_NEED_MISSING", `features.${featureName}.needs[${i}]`, `The feature "${featureName}" needs "${name}", which no feature brings.`, known !== undefined ? `Did you mean "${known}"?` : "Add the feature that brings it."));
    });
    for (const [name, { relations = {}, related = [] }] of Object.entries(adds)) {
      const at = `features.${featureName}.adds.${name}`;
      const entity = own(entities, name);
      if (!needs.includes(name)) {
        diagnostics.push(error("FEATURE_UNKNOWN_ENTITY", at, `The feature "${featureName}" adds to "${name}", which it does not say it needs.`, `Write needs: ["${name}"], so that whoever puts the application together is told what is missing.`));
        continue;
      }
      if (entity === undefined) continue;
      const taken = Object.keys(relations).filter((relation) => own(entity.relations, relation) !== undefined);
      for (const relation of taken) {
        diagnostics.push(error("FEATURE_NAME_COLLISION", `${at}.relations.${relation}`, `"${name}" already has a relation "${relation}".`, "Give this one another name."));
      }
      const added = Object.entries(relations).filter(([relation]) => !taken.includes(relation));
      for (const [relation] of added) origins.set(`entities.${name}.relations.${relation}`, `${at}.relations.${relation}…`);
      const lists = related.filter((list) => !taken.includes(list.relation));
      lists.forEach((list, i) => origins.set(`entities.${name}.related[${(entity.related?.length ?? 0) + i}]`, `${at}.related[${related.indexOf(list)}]…`));
      entities[name] = { ...entity, relations: { ...entity.relations, ...Object.fromEntries(added) }, ...(lists.length > 0 ? { related: [...(entity.related ?? []), ...lists] } : {}) };
    }
  }
  // A feature cannot know what the entity it points at is called, so a reference without a label is called that.
  for (const [name, entity] of Object.entries(entities)) {
    const fields = Object.entries(entity.fields).map(([field, def]) => {
      const target = def.label === undefined && def.type.kind === "ref" ? own(entities, def.type.entity) : undefined;
      return [field, target !== undefined ? { ...def, label: target.label } : def] as const;
    });
    entities[name] = { ...entity, fields: Object.fromEntries(fields) };
  }

  // -- Roles and tenants -----------------------------------------------------

  const roles: Record<string, CompactRole> = {
    admin: { label: { en: "Administrator", nb: "Administrator" }, admin: true },
    member: { label: { en: "Member", nb: "Medlem" }, can: can.member },
    viewer: { label: { en: "Viewer", nb: "Lesetilgang" }, can: can.viewer },
  };
  for (const [name, role] of Object.entries(app.roles ?? {})) {
    if (name === "admin" && (role.admin === false || role.can !== undefined || role.grants !== undefined)) {
      diagnostics.push(error("FEATURE_ADMIN_ROLE", "roles.admin", 'The role "admin" may do everything; here only its label and description can be changed.', "Give the role that may do less another name."));
      continue;
    }
    const before = own(roles, name);
    for (const entity of Object.keys(role.can ?? {})) origins.delete(`roles.${name}.can.${entity}`);
    roles[name] = { ...before, ...role, ...(before?.can !== undefined ? { can: { ...before.can, ...role.can } } : {}) };
  }

  const many = app.tenants === "many";
  if (!many && app.signup === "open") {
    diagnostics.push(error("FEATURE_SIGNUP_ONE_TENANT", "signup", "There is a single organisation, so there is no new workspace to sign up for.", 'Say tenants: "many", or leave signup out: the administrator adds the members.'));
  }
  if (many && app.signup === "closed") {
    diagnostics.push(
      warning(
        "FEATURE_SIGNUP_CLOSED",
        "signup",
        "With sign-up closed, the first visitor makes one workspace, and the generated application has no way to make another.",
        'If there is one organisation, say tenants: "one". If there are more, leave sign-up open, or create the workspaces with a program of your own.',
      ),
    );
  }
  const tenancy: TenancyConfig = { mode: many ? "sharedSchema" : "single", ...(many ? { allowSelfServiceSignup: app.signup !== "closed" } : {}), ...(app.limits !== undefined ? { limits: app.limits } : {}), ...(app.plans !== undefined ? { plans: app.plans } : {}) };

  const locales = app.locales ?? ["en"];
  const compact: CompactApp = {
    app: { id: app.id, name: app.name, version: app.version ?? "0.1.0" },
    i18n: { defaultLocale: locales[0], supportedLocales: locales },
    tenancy,
    enums,
    entities,
    roles,
    ...(app.security !== undefined ? { security: app.security } : {}),
    ...(app.home !== undefined ? { home: app.home } : {}),
    ...(app.menu !== undefined ? { menu: app.menu } : {}),
    ...(app.extend !== undefined ? { extend: app.extend } : {}),
  };
  // Nobody can add a language to a feature from the catalogue, nor to the roles.
  const rephrase = (diagnostic: Diagnostic): Diagnostic =>
    diagnostic.code === "COMPACT_NO_START_PAGE"
      ? { ...diagnostic, message: "There is no page to start on: no feature has an entity with a list.", hint: 'Add one from the catalogue, such as features.contacts(), or give an entity of your own access: { read: true } and a list: ["name"], or screens: "auto".' }
      : diagnostic.code === "MISSING_TRANSLATION" ? { ...diagnostic, hint: `${diagnostic.hint ?? ""} The features of the catalogue and the names of the roles are given in "en" and "nb" only.` } : diagnostic;
  return { compact, layer: { name: "features", origins, diagnostics, rephrase } };
}
