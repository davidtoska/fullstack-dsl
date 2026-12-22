import { attachAuthoringLayer, stackLayers } from "../../core/origins.ts";
import type { AppSpec } from "../level-1-spec/app.ts";
import type { SystemSpec } from "../level-1-spec/client.ts";
import { expandCompactSystem } from "../level-2-compact/expand-system.ts";
import { expandCompactApp } from "../level-2-compact/expand.ts";
import { expandFeatureApp } from "./expand.ts";
import { expandFeatureSystem } from "./expand-system.ts";
import type { CheckNeeds, Feature, FeatureApp, FeatureClient, FeatureClientFor, FeatureServer, FeatureSystem } from "./types.ts";

export type * from "./types.ts";
export { expandFeatureApp, type FeatureExpansion } from "./expand.ts";
export { expandFeatureSystem, type FeatureSystemExpansion } from "./expand-system.ts";
export * as features from "./features/index.ts";

/**
 * Puts an application together from finished features: level 3 -> 2 -> 1.
 * Problems are reported in the feature they come from.
 */
export function defineFeatureApp(app: FeatureApp): AppSpec {
  const upper = expandFeatureApp(app);
  const lower = expandCompactApp(upper.compact);
  return attachAuthoringLayer(lower.spec, stackLayers(lower.layer, upper.layer));
}

/** A feature of your own, for what only this application has. */
export const defineFeature = <const Name extends string, Brings extends string, const Needs extends string = never>(
  feature: Feature<Name, Brings, Needs>,
): Feature<Name, Brings, NoInfer<Needs>> => feature;

/** The server of a system: which features it has, and for whom. */
export function defineFeatureServer<const F extends readonly Feature[]>(
  server: Omit<FeatureServer, "features"> & { readonly features: F & CheckNeeds<F> },
): Omit<FeatureServer, "features"> & { readonly features: F } {
  return server;
}

/** One client: which of the server's features it has, and which roles it is made for. */
export function defineFeatureClient<const S extends FeatureServer>(_server: S, client: FeatureClientFor<S>): FeatureClient {
  return client;
}

/** Puts a server and its clients together: level 3 -> 2 -> 1. Compile the result with `compileSystem`. */
export function defineFeatureSystem(system: FeatureSystem): SystemSpec {
  const upper = expandFeatureSystem(system);
  const lower = expandCompactSystem(upper.compact);
  return attachAuthoringLayer(lower.spec, stackLayers(lower.layer, upper.layer));
}
