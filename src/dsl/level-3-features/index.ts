import { error, type Diagnostic } from "../../core/diagnostics.ts";
import { closestMatch } from "../../core/naming.ts";
import { attachAuthoringLayer, stackLayers } from "../../core/origins.ts";
import { checkShape } from "../../core/shape.ts";
import type { AppSpec } from "../level-1-spec/app.ts";
import type { SystemSpec } from "../level-1-spec/client.ts";
import { appStandIn, systemStandIn } from "../level-1-spec/stand-in.ts";
import { expandCompactSystem } from "../level-2-compact/expand-system.ts";
import { expandCompactApp } from "../level-2-compact/expand.ts";
import type { CompactRole } from "../level-2-compact/types.ts";
import { expandFeatureApp } from "./expand.ts";
import { expandFeatureSystem } from "./expand-system.ts";
import { featureAppShape, featureSystemShape } from "./shapes.ts";
import type { CheckChanges, CheckFeature, CustomizedFeature, DefinedServer, FeatureAppFor, FeatureClientFor, FeatureOrMaker, FeatureServerFor } from "./check.ts";
import { applyChanges } from "./customize.ts";
import type { Feature, FeatureApp, FeatureChanges, FeatureClient, FeatureServer, FeatureSystem } from "./types.ts";

export type * from "./types.ts";
export type { CheckChanges, CheckFeature, CustomizedFeature, FeatureAppFor, FeatureClientFor } from "./check.ts";
export { expandFeatureApp, type FeatureExpansion } from "./expand.ts";
export { expandFeatureSystem, type FeatureSystemExpansion } from "./expand-system.ts";
export * as features from "./features/index.ts";

/** What the features themselves found wrong with their options, under the name of each. */
const optionProblems = (features: unknown, at: string): Diagnostic[] =>
  (Array.isArray(features) ? (features as (Feature | null | undefined)[]) : []).flatMap((feature) => (Array.isArray(feature?.problems) ? feature.problems.map((problem) => ({ ...problem, path: `${at}.${feature.name}.${problem.path}` })) : []));

/**
 * Puts an application together from finished features: level 3 -> 2 -> 1.
 * Problems are reported in the feature they come from.
 *
 *     export default defineFeatureApp({
 *       id: "crm",
 *       name: "CRM",
 *       tenants: "many",
 *       features: [features.contacts(), features.tasks({ about: "Contact" })],
 *     });
 */
export function defineFeatureApp<const F extends readonly FeatureOrMaker[], const Route extends string = never>(app: FeatureAppFor<F, Route>): AppSpec {
  return expandedApp(app as unknown as FeatureApp);
}

function expandedApp(app: FeatureApp): AppSpec {
  const diagnostics = [...checkShape(app, featureAppShape).diagnostics, ...optionProblems(app?.features, "features")];
  if (diagnostics.length > 0) return appStandIn("features", diagnostics, app);
  const upper = expandFeatureApp(app);
  const lower = expandCompactApp(upper.compact);
  return attachAuthoringLayer(lower.spec, stackLayers(lower.layer, upper.layer));
}

/**
 * A feature of your own, for what only this application has. Its entities are
 * written as at level 2, and names are checked as you type. An entity of
 * another feature can be referred to once it is named under `needs`.
 *
 *     const visits = defineFeature({
 *       name: "visits",
 *       needs: ["Contact"],
 *       entities: {
 *         Visit: {
 *           label: "Visit",
 *           pluralLabel: "Visits",
 *           fields: { purpose: f.string({ label: "Purpose", required: true }), contactId: f.ref("Contact") },
 *           access: { read: true, write: true },
 *           screens: "auto",
 *         },
 *       },
 *       can: { member: { Visit: { read: true, write: true } }, viewer: { Visit: { read: true } } },
 *     });
 */
export const defineFeature = <const F extends Feature>(feature: F & CheckFeature<F>): F => feature;

/**
 * A finished feature with something of it changed: fields added or taken out,
 * other texts, other screens, other rights. The original is left as it was.
 *
 *     customizeFeature(features.contacts(), {
 *       entities: {
 *         Contact: {
 *           label: "Customer",
 *           pluralLabel: "Customers",
 *           addFields: { vat: f.string({ label: "VAT number", maxLength: 20 }) },
 *           dropFields: ["phone"],
 *           labels: { company: "Employer" },
 *         },
 *       },
 *     })
 */
export function customizeFeature<const F extends Feature, const C extends FeatureChanges>(feature: F, changes: C & CheckChanges<C, F>): CustomizedFeature<F, C> {
  // What is no feature is reported by the application it is put in, which knows how to say it.
  const changed = typeof feature === "object" && feature !== null && typeof feature.entities === "object" && (feature.problems ?? []).length === 0 ? applyChanges(feature, changes) : feature;
  return changed as unknown as CustomizedFeature<F, C>;
}

/** The server of a system: which features it has, and for whom. */
export function defineFeatureServer<const F extends readonly FeatureOrMaker[], const R extends Readonly<Record<string, CompactRole>>>(server: FeatureServerFor<F, R>): DefinedServer<F, R> {
  return server as unknown as DefinedServer<F, R>;
}

/** One client: which of the server's features it has, and which roles it is made for. */
export function defineFeatureClient<const S extends FeatureServer>(_server: S, client: FeatureClientFor<S>): FeatureClient {
  return client as FeatureClient;
}

/** A client for a role that is not there would have no screens at all, which would hide what is wrong. */
const unknownRoles = ({ server, clients }: FeatureSystem): Diagnostic[] => {
  const roles = ["admin", "member", "viewer", ...Object.keys(server.roles ?? {})];
  return Object.entries(clients).flatMap(([name, client]) =>
    client.roles.flatMap((role, i) => {
      if (roles.includes(role)) return [];
      const known = closestMatch(role, roles);
      return [error("INVALID_VALUE", `clients.${name}.roles[${i}]`, `"${role}" is not a role of the server.`, known !== undefined ? `Did you mean "${known}"?` : `It has: ${roles.join(", ")}. More are added under server.roles.`)];
    }),
  );
};

/** Puts a server and its clients together: level 3 -> 2 -> 1. Compile the result with `compileSystem`. */
export function defineFeatureSystem(system: FeatureSystem): SystemSpec {
  const diagnostics = [...checkShape(system, featureSystemShape).diagnostics, ...optionProblems(system?.server?.features, "server.features")];
  if (diagnostics.length === 0) diagnostics.push(...unknownRoles(system));
  if (diagnostics.length > 0) return systemStandIn("features", diagnostics, system);
  const upper = expandFeatureSystem(system);
  const lower = expandCompactSystem(upper.compact);
  return attachAuthoringLayer(lower.spec, stackLayers(lower.layer, upper.layer));
}
