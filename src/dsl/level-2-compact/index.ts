import { attachAuthoringLayer } from "../../core/origins.ts";
import { checkShape } from "../../core/shape.ts";
import type { AppSpec } from "../level-1-spec/app.ts";
import type { SystemSpec } from "../level-1-spec/client.ts";
import { appStandIn, systemStandIn } from "../level-1-spec/stand-in.ts";
import type { CheckCompactApp } from "./check.ts";
import type { CheckCompactServer, CompactClient, CompactClientFor, CompactServer, CompactSystem, EntitiesWith, RoleNames } from "./client.ts";
import { expandCompactSystem } from "./expand-system.ts";
import { expandCompactApp } from "./expand.ts";
import { compactAppShape, compactSystemShape } from "./shapes.ts";
import type { CompactApp } from "./types.ts";

export type * from "./types.ts";
export { SCREEN_MODES } from "./types.ts";
export type { CheckCompactApp } from "./check.ts";
export { expandCompactApp, type Expansion } from "./expand.ts";
export { expandCompactSystem, type SystemExpansion } from "./expand-system.ts";
export type { CompactClient, CompactScreens, CompactServer, CompactServerEntity, CompactSystem } from "./client.ts";

/**
 * Writes an application in the compact form and returns it as an ordinary
 * specification, ready for `compileToIR`, the generators and the command line.
 *
 * The argument is checked as it is typed: a field named in a list, a state
 * named in a transition, an entity or a verb named in a role must exist.
 * What the type checker would have refused is refused again when it runs,
 * since a specification can be run without being type checked. Problems of
 * every kind, whether of shape or found later by the validator or a generator,
 * are reported by `compileToIR` at the place in the compact form they come from.
 */
export function defineCompactApp<const T extends CompactApp>(app: T & CheckCompactApp<T>): AppSpec {
  const { diagnostics } = checkShape(app, compactAppShape);
  if (diagnostics.length > 0) return appStandIn("compact", diagnostics, app);
  const { spec, layer } = expandCompactApp(app);
  return attachAuthoringLayer(spec, layer);
}

/** The server of a system: `defineCompactApp` without the screens. */
export function defineCompactServer<const S extends CompactServer>(server: S & CheckCompactServer<S>): S {
  return server;
}

/**
 * One client of `server`. The roles come first: only entities one of them can
 * read may have screens, and only those one of them can write may have a form.
 */
export function defineCompactClient<const S extends CompactServer, const R extends RoleNames<S>, const N extends EntitiesWith<S, R, "read">, const Route extends string = never>(
  _server: S,
  client: CompactClientFor<S, R, N, Route>,
): CompactClient {
  return client as unknown as CompactClient;
}

/** Puts a server and its clients together: level 2 -> 1. Compile the result with `compileSystem`. */
export function defineCompactSystem(system: CompactSystem): SystemSpec {
  const { diagnostics } = checkShape(system, compactSystemShape);
  if (diagnostics.length > 0) return systemStandIn("compact", diagnostics, system);
  const { spec, layer } = expandCompactSystem(system);
  return attachAuthoringLayer(spec, layer);
}
