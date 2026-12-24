import type { Diagnostic } from "../../core/diagnostics.ts";
import { closestMatch, own } from "../../core/naming.ts";
import type { AuthoringLayer } from "../../core/origins.ts";
import type { ClientSpec, SystemSpec } from "../level-1-spec/client.ts";
import { SCREEN_PARTS, type CompactClient, type CompactScreens, type CompactServer, type CompactSystem } from "./client.ts";
import { withAutoScreens } from "./auto.ts";
import { expandCompactApp, pluralLabelMissing } from "./expand.ts";
import type { CompactApp, CompactEntity } from "./types.ts";

export interface SystemExpansion {
  readonly spec: SystemSpec;
  readonly layer: AuthoringLayer;
}

const isScreenPart = (part: string): boolean => (SCREEN_PARTS as readonly string[]).includes(part);

/** Whether any of the roles holds a verb. One that points at another is held where it points. */
export function holdsVerb(server: Pick<CompactServer, "entities" | "roles">, roles: readonly string[], name: string, verb: string, seen: readonly string[] = []): boolean {
  const here = `${name}.${verb}`;
  const declared = own(own(server.entities, name)?.access, verb);
  const [target = "", targetVerb = ""] = typeof declared === "string" ? declared.split(".") : [];
  if (target !== "") return !seen.includes(here) && holdsVerb(server, roles, target, targetVerb, [...seen, here]);
  return declared !== undefined && roles.map((role) => own(server.roles, role)).some((role) => role?.admin === true || own(own(role?.can, name), verb) !== undefined);
}

/** A client's screens, with those that are left to the conventions written out for the roles that use the client. */
function writtenOut(server: CompactServer, client: CompactClient): CompactClient["screens"] {
  const held = (name: string, verb: string): boolean => holdsVerb(server, client.roles, name, verb);
  return Object.fromEntries(
    Object.entries(client.screens).map(([name, shown]) => {
      const entity = own(server.entities, name);
      if (shown.screens !== "auto" || entity === undefined) return [name, shown];
      const open = (field: string, how: "read" | "write"): boolean => {
        const verb = own(entity.fieldAccess, field)?.[how];
        return verb === undefined || held(name, verb);
      };
      const { list, detail, form } = withAutoScreens({ ...entity, ...shown }, held(name, "write"), open);
      return [name, { ...shown, screens: "written", ...(list !== undefined ? { list } : {}), ...(detail !== undefined ? { detail } : {}), ...(form !== undefined ? { form } : {}) }];
    }),
  );
}

/**
 * Level 2 -> level 1 for a system. The conventions are those of
 * `expandCompactApp`: it is run once for the server and once per client.
 */
export function expandCompactSystem(system: CompactSystem): SystemExpansion {
  const { server } = system;
  const clients = Object.entries(system.clients).map(([name, client]) => [name, { ...client, screens: writtenOut(server, client) }] as const);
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
    const screens = clients.map(([, client]) => own(client.screens, name)).filter((shown): shown is CompactScreens => shown !== undefined);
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
    const owner = clients.find(([, client]) => own(client.screens, name)?.[part as keyof CompactScreens] !== undefined);
    return owner !== undefined ? `clients.${owner[0]}.screens.${name}.${part}` : `server.entities.${name}`;
  };
  for (const [generated, authored] of base.layer.origins) {
    if (!generated.startsWith("ui.")) origins.set(`server.${generated}`, inServer(authored));
  }
  // What is wrong with a screen is said for each client that has it, below.
  const aboutScreen = (path: string): boolean => isScreenPart(/^entities\.[^.]+\.([^.[]+)/.exec(path)?.[1] ?? "");
  report(base.layer.diagnostics.filter((diagnostic) => !aboutScreen(diagnostic.path)), inServer);

  // -- The clients -----------------------------------------------------------

  const expanded: Record<string, ClientSpec> = {};
  for (const [clientName, client] of clients) {
    const app: CompactApp = {
      ...server,
      entities: Object.fromEntries(Object.entries(server.entities).map(([name, entity]) => [name, { ...entity, ...own(client.screens, name) }])),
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
    // The plural stands on the server: it is asked for there, once for all the clients.
    report(layer.diagnostics.filter((diagnostic) => diagnostic.code !== "PLURAL_LABEL_MISSING"), inClient);
    for (const name of Object.keys(client.screens)) {
      if (own(server.entities, name) !== undefined) continue;
      const known = closestMatch(name, Object.keys(server.entities));
      report([{ severity: "error", code: "COMPACT_UNKNOWN_ENTITY", path: `clients.${clientName}.screens.${name}`, message: `The client "${clientName}" shows "${name}", which is not an entity of the server.`, ...(known !== undefined ? { hint: `Did you mean "${known}"?` } : {}) }], (path) => path);
    }
    const { label, description, platform, roles } = client;
    expanded[clientName] = { label, ...(description !== undefined ? { description } : {}), platform, roles, ...spec.ui };
  }

  const listed = Object.keys(entities).filter((name) => own(server.entities, name)?.access?.["read"] !== undefined && clients.some(([, client]) => own(client.screens, name)?.list !== undefined));
  report(pluralLabelMissing(entities, listed, server.i18n?.defaultLocale ?? "en"), inServer);

  const { ui: _ui, ...spec } = base.spec;
  // The advice is worded for places in a compact application, so it is asked for by those.
  const rephrase = (diagnostic: Diagnostic): Diagnostic => {
    const path = diagnostic.path.replace(/^server\./, "").replace(/^clients\.[^.]+\.screens\./, "entities.").replace(/^clients\.[^.]+\.home$/, "home");
    const said = base.layer.rephrase?.({ ...diagnostic, path }) ?? diagnostic;
    if (said.code === "COMPACT_NO_START_PAGE") {
      return { ...said, path: diagnostic.path.replace(/home$/, "screens"), message: "There is no page for this client to start on: none of its screens has a list.", hint: 'Give an entity that its roles can read a list: screens: { Task: { list: ["title"] } }, or { screens: "auto" } for the screens that follow from its fields.' };
    }
    return { ...said, path: diagnostic.path };
  };
  return { spec: { server: spec, clients: expanded }, layer: { name: "compact", origins, diagnostics: [...diagnostics.values()], rephrase, source: system } };
}
