import { error, type Diagnostic } from "../../core/diagnostics.ts";
import type { AuthoringLayer } from "../../core/origins.ts";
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
      diagnostics.push(error("FEATURE_LISTED_TWICE", `features.${feature.name}`, `The feature "${feature.name}" is listed twice.`, "Remove one of them."));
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
        const granted = feature.can?.[role]?.[name];
        if (granted === undefined) continue;
        can[role][name] = granted;
        origins.set(`roles.${role}.can.${name}`, `features.${feature.name}.can.${role}.${name}…`);
      }
    }
    // A grant for an entity the feature does not bring would otherwise vanish without a word.
    for (const role of ["member", "viewer"] as const) {
      for (const name of Object.keys(feature.can?.[role] ?? {})) {
        if (feature.entities[name] === undefined) {
          diagnostics.push(error("FEATURE_UNKNOWN_ENTITY", `features.${feature.name}.can.${role}.${name}`, `The feature "${feature.name}" grants access to "${name}", which it does not bring.`));
        }
      }
    }
  }

  const locales = app.locales ?? ["en"];
  const compact: CompactApp = {
    app: { id: app.id, name: app.name, version: app.version ?? "0.1.0" },
    i18n: { defaultLocale: locales[0], supportedLocales: locales },
    tenancy: app.tenants === "many" ? { mode: "sharedSchema", allowSelfServiceSignup: true } : "single",
    enums,
    entities,
    roles: {
      admin: { label: { en: "Administrator", nb: "Administrator" }, admin: true },
      member: { label: { en: "Member", nb: "Medlem" }, can: can.member },
      viewer: { label: { en: "Viewer", nb: "Lesetilgang" }, can: can.viewer },
    },
    ...(app.extend !== undefined ? { extend: app.extend } : {}),
  };
  return { compact, layer: { name: "features", origins, diagnostics } };
}
