import { error, type Diagnostic } from "../../core/diagnostics.ts";
import { closestMatch } from "../../core/naming.ts";
import type { AuthoringLayer } from "../../core/origins.ts";
import { SCREEN_PARTS, type CompactClient, type CompactScreens, type CompactServer, type CompactServerEntity, type CompactSystem } from "../level-2-compact/client.ts";
import type { CompactEntity } from "../level-2-compact/types.ts";
import { expandFeatureApp } from "./expand.ts";
import type { FeatureClient, FeatureSystem } from "./types.ts";

export interface FeatureSystemExpansion {
  readonly compact: CompactSystem;
  readonly layer: AuthoringLayer;
}

const parts = <T extends object>(entity: CompactEntity, keep: (part: string) => boolean): T => Object.fromEntries(Object.entries(entity).filter(([part]) => keep(part))) as T;
const isScreen = (part: string): boolean => (SCREEN_PARTS as readonly string[]).includes(part);

/** Level 3 -> level 2 for a system: a feature's data goes to the server, its screens to the clients that have it. */
export function expandFeatureSystem(system: FeatureSystem): FeatureSystemExpansion {
  const { extend, ...app } = system.server;
  const { compact, layer } = expandFeatureApp({ ...app, ...(extend !== undefined ? { extend } : {}) });
  const { entities, home: _home, menu: _menu, ui: _ui, ...rest } = compact;
  const origins = new Map([...layer.origins].map(([generated, authored]) => [`server.${generated}`, `server.${authored}`]));
  const diagnostics: Diagnostic[] = layer.diagnostics.map((diagnostic) => ({ ...diagnostic, path: `server.${diagnostic.path}` }));

  const server: CompactServer = {
    ...rest,
    entities: Object.fromEntries(Object.entries(entities).map(([name, entity]) => [name, parts<CompactServerEntity>(entity, (part) => !isScreen(part))])),
  };

  const may = (client: FeatureClient, name: string, verb: "read" | "write"): boolean => client.roles.some((role) => role === "admin" || compact.roles[role]?.can?.[name]?.[verb] !== undefined);
  const clients: Record<string, CompactClient> = {};
  for (const [clientName, client] of Object.entries(system.clients)) {
    const screens: Record<string, CompactScreens> = {};
    client.features.forEach((featureName, i) => {
      const feature = system.server.features.find((candidate) => candidate.name === featureName);
      if (feature === undefined) {
        const known = closestMatch(featureName, system.server.features.map((candidate) => candidate.name));
        diagnostics.push(
          error("FEATURE_NOT_ON_SERVER", `clients.${clientName}.features[${i}]`, `The client "${clientName}" has the feature "${featureName}", which the server does not.`, known !== undefined ? `Did you mean "${known}"?` : undefined),
        );
        return;
      }
      for (const [name, entity] of Object.entries(feature.entities)) {
        // What none of the client's roles could open or save is left out rather than shown and refused.
        if (!may(client, name, "read")) continue;
        const writes = may(client, name, "write");
        screens[name] = parts<CompactScreens>(entity, (part) => isScreen(part) && (writes || (part !== "form" && part !== "newLabel")));
        origins.set(`clients.${clientName}.screens.${name}`, `server.features.${featureName}.entities.${name}…`);
      }
    });
    const listed = Object.keys(screens).filter((name) => screens[name]?.list !== undefined && screens[name]?.menu !== false);
    const [first] = listed;
    clients[clientName] = { label: client.label, platform: client.platform, roles: client.roles, screens, ...(first !== undefined ? { home: first, menu: listed } : {}) };
  }
  return { compact: { server, clients }, layer: { name: "features", origins, diagnostics } };
}
