import type { Diagnostic } from "../../core/diagnostics.ts";
import type { AuthoringLayer } from "../../core/origins.ts";
import type { ClientSpec, SystemSpec } from "../level-1-spec/client.ts";
import { SCREEN_PARTS, type CompactScreens, type CompactSystem } from "./client.ts";
import { expandCompactApp } from "./expand.ts";
import type { CompactApp, CompactEntity } from "./types.ts";

export interface SystemExpansion {
  readonly spec: SystemSpec;
  readonly layer: AuthoringLayer;
}

const isScreenPart = (part: string): boolean => (SCREEN_PARTS as readonly string[]).includes(part);

/**
 * Level 2 -> level 1 for a system. The conventions are those of
 * `expandCompactApp`: it is run once for the server and once per client.
 */
export function expandCompactSystem(system: CompactSystem): SystemExpansion {
  const { server } = system;
  const clients = Object.entries(system.clients);
  const origins = new Map<string, string>();
  const diagnostics = new Map<string, Diagnostic>();
  const report = (found: readonly Diagnostic[], place: (path: string) => string): void => {
    for (const diagnostic of found) {
      const moved = { ...diagnostic, path: place(diagnostic.path) };
      diagnostics.set(`${moved.code} ${moved.path} ${moved.message}`, moved);
    }
  };

  // -- The server ------------------------------------------------------------

  // Two things in the API follow from what is shown: the lists a record carries along, and,
  // for records that are only ever changed, the fields that can be sent. The server serves every client's.
  const entities: Record<string, CompactEntity> = {};
  for (const [name, entity] of Object.entries(server.entities)) {
    const screens = clients.map(([, client]) => client.screens[name]).filter((shown): shown is CompactScreens => shown !== undefined);
    const related = new Map(screens.flatMap((shown) => shown.related ?? []).map((list) => [list.relation, list]));
    const form = screens.flatMap((shown) => shown.form ?? []).filter((entry) => typeof entry === "string" || "field" in entry);
    const fields = new Map(form.map((entry) => [typeof entry === "string" ? entry : "field" in entry ? entry.field : "", entry]));
    entities[name] = { ...entity, ...(related.size > 0 ? { related: [...related.values()] } : {}), ...(fields.size > 0 ? { form: [...fields.values()] } : {}) };
  }
  const base = expandCompactApp({ ...server, entities } as CompactApp);

  /** A place in the server's expansion. What came from a screen is reported at the first client that has it. */
  const inServer = (path: string): string => {
    const [, name = "", part = ""] = /^entities\.([^.]+)\.([^.[]+)/.exec(path) ?? [];
    if (!isScreenPart(part)) return `server.${path}`;
    const owner = clients.find(([, client]) => client.screens[name]?.[part as keyof CompactScreens] !== undefined);
    return owner !== undefined ? `clients.${owner[0]}.screens.${name}.${part}` : `server.entities.${name}`;
  };
  for (const [generated, authored] of base.layer.origins) {
    if (!generated.startsWith("ui.")) origins.set(`server.${generated}`, inServer(authored));
  }
  report(base.layer.diagnostics, inServer);

  // -- The clients -----------------------------------------------------------

  const expanded: Record<string, ClientSpec> = {};
  for (const [clientName, client] of clients) {
    const app: CompactApp = {
      ...server,
      entities: Object.fromEntries(Object.entries(server.entities).map(([name, entity]) => [name, { ...entity, ...client.screens[name] }])),
      ...(client.home !== undefined ? { home: client.home } : {}),
      ...(client.menu !== undefined ? { menu: client.menu } : {}),
      ...(client.ui !== undefined ? { ui: client.ui } : {}),
      ...(server.extend !== undefined || client.extend !== undefined ? { extend: { ...server.extend, ...client.extend } } : {}),
    };
    const { spec, layer } = expandCompactApp(app);
    const inClient = (path: string): string => {
      const [, name = "", part = "", rest = ""] = /^entities\.([^.]+)\.([^.[]+)(.*)$/.exec(path) ?? [];
      if (isScreenPart(part)) return `clients.${clientName}.screens.${name}.${part}${rest}`;
      return /^(home|menu|ui|extend\.(routes|views|navigation))\b/.test(path) ? `clients.${clientName}.${path}` : `server.${path}`;
    };
    for (const [generated, authored] of layer.origins) {
      if (generated.startsWith("ui.")) origins.set(`clients.${clientName}.${generated.slice("ui.".length)}`, inClient(authored).replace(/^server\.entities\.([^.]+)$/, `clients.${clientName}.screens.$1`));
    }
    report(layer.diagnostics, inClient);
    for (const name of Object.keys(client.screens)) {
      if (server.entities[name] !== undefined) continue;
      report([{ severity: "error", code: "COMPACT_UNKNOWN_ENTITY", path: `clients.${clientName}.screens.${name}`, message: `The client "${clientName}" shows "${name}", which is not an entity of the server.` }], (path) => path);
    }
    const { label, description, platform, roles } = client;
    expanded[clientName] = { label, ...(description !== undefined ? { description } : {}), platform, roles, ...spec.ui };
  }

  const { ui: _ui, ...spec } = base.spec;
  // The advice is worded for places in a compact application, so it is asked for by those.
  const rephrase = (diagnostic: Diagnostic): Diagnostic => {
    const path = diagnostic.path.replace(/^server\./, "").replace(/^clients\.[^.]+\.screens\./, "entities.");
    return { ...(base.layer.rephrase?.({ ...diagnostic, path }) ?? diagnostic), path: diagnostic.path };
  };
  return { spec: { server: spec, clients: expanded }, layer: { name: "compact", origins, diagnostics: [...diagnostics.values()], rephrase } };
}
