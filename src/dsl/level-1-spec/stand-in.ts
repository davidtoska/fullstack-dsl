import type { Diagnostic } from "../../core/diagnostics.ts";
import { attachAuthoringLayer } from "../../core/origins.ts";
import type { AppSpec } from "./app.ts";
import type { SystemSpec } from "./client.ts";

/**
 * What a `define...` function above level 1 returns when it was given something
 * it cannot expand.
 *
 * Throwing would stop the module that is being loaded, and the author would see
 * a stack trace and at most one of the problems. The stand-in is an empty
 * specification that carries the problems instead; compiling it reports them
 * all, where they were written, and nothing else.
 */

const empty = (): AppSpec => ({
  dslVersion: "0.1.0",
  app: { id: "incomplete", name: "Incomplete", version: "0.0.0" },
  i18n: { defaultLocale: "en", supportedLocales: ["en"] },
  entities: {},
  dtos: {},
  operations: {},
  security: { tenancy: { mode: "single" }, authSchemes: [], permissions: {}, roles: {} },
  ui: { defaultRoute: "", routes: {}, navigation: [], views: {} },
});

const mark = <T extends object>(spec: T, name: string, diagnostics: readonly Diagnostic[], source: unknown): T =>
  attachAuthoringLayer(spec, { name, origins: new Map(), diagnostics, standIn: true, ...(typeof source === "object" && source !== null ? { source } : {}) });

export const appStandIn = (name: string, diagnostics: readonly Diagnostic[], source: unknown): AppSpec => mark(empty(), name, diagnostics, source);

export function systemStandIn(name: string, diagnostics: readonly Diagnostic[], source: unknown): SystemSpec {
  const { ui: _ui, ...server } = empty();
  return mark({ server, clients: {} }, name, diagnostics, source);
}
