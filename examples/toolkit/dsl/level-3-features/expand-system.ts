import { error, type Diagnostic } from "../../core/diagnostics.ts";
import { closestMatch, own } from "../../core/naming.ts";
import type { AuthoringLayer } from "../../core/origins.ts";
import { SCREEN_PARTS, type CompactClient, type CompactScreens, type CompactServer, type CompactServerEntity, type CompactSystem } from "../level-2-compact/client.ts";
import type { CompactEntity, CompactRelated } from "../level-2-compact/types.ts";
import { holdsVerb } from "../level-2-compact/expand-system.ts";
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

  const may = (client: FeatureClient, name: string, verb: "read" | "write"): boolean => {
    // A verb the entity does not have at all is a mistake, and the administrator's screens are where it is reported.
    if (own(own(compact.entities, name)?.access, verb) === undefined) return client.roles.some((role) => own(compact.roles, role)?.admin === true);
    return holdsVerb(server, client.roles, name, verb);
  };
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
        const { related: lists, ...shown } = parts<CompactScreens>(entity, (part) => isScreen(part) && (writes || (part !== "form" && part !== "newLabel")));
        // A list that another feature puts on this page is there only where that feature is too, and for those who may read it.
        const added = system.server.features.filter((other) => client.features.includes(other.name)).flatMap((other) => own(other.adds, name)?.related ?? []);
        const target = (list: CompactRelated): string => own(own(compact.entities, name)?.relations, list.relation)?.target ?? "";
        const related = [...(lists ?? []), ...added].filter((list) => own(compact.entities, target(list)) === undefined || may(client, target(list), "read"));
        screens[name] = { ...shown, ...(related.length > 0 ? { related } : {}) };
        origins.set(`clients.${clientName}.screens.${name}`, `server.features.${featureName}.entities.${name}…`);
      }
    });
    const listed = Object.keys(screens).filter((name) => {
      const shown = own(screens, name);
      return (shown?.list !== undefined || shown?.screens === "auto") && shown.menu !== false;
    });
    const [first] = listed;
    clients[clientName] = { label: client.label, platform: client.platform, roles: client.roles, screens, ...(first !== undefined ? { home: client.home ?? first, menu: client.menu ?? listed } : {}) };
  }
  return { compact: { server, clients }, layer: { name: "features", origins, diagnostics } };
}
