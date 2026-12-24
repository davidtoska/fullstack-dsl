import { createHash } from "node:crypto";
import type { LocalizedText } from "../core/locale.ts";
import { error, warning, type Diagnostic } from "../core/diagnostics.ts";
import { closestMatch, kebabCase, own as held } from "../core/naming.ts";
import { checkShape } from "../core/shape.ts";
import { attachAuthoringLayer, authoringLayerOf, relocateDiagnostics, type AuthoringLayer } from "../core/origins.ts";
import type { AppSpec } from "../dsl/level-1-spec/app.ts";
import type { ClientSpec, SystemSpec } from "../dsl/level-1-spec/client.ts";
import { systemShape } from "../dsl/level-1-spec/shapes.ts";
import type { UiConfig } from "../dsl/level-1-spec/view.ts";
import { dtoFieldAccess, mayUseField, operationDto } from "./resolve.ts";
import { compileToIR, stableStringify, type AppIR } from "./ir.ts";

/**
 * Compiles one server with several clients.
 *
 * Each client is compiled together with the server as an `AppSpec` of its own,
 * so validation and generators work as they do for a single application. The
 * server is the same in every one of them; `serverHash` says which.
 */

export interface CompiledClient {
  readonly label: LocalizedText;
  readonly description?: LocalizedText;
  readonly platform: ClientSpec["platform"];
  readonly roles: ClientSpec["roles"];
  readonly ir: AppIR;
}

export interface CompiledSystem {
  readonly serverHash: string;
  /** In the order written; there is at least one. */
  readonly clients: Readonly<Record<string, CompiledClient>>;
}

export type SystemCompileResult =
  | (CompiledSystem & { readonly ok: true; readonly warnings: readonly Diagnostic[] })
  | { readonly ok: false; readonly diagnostics: readonly Diagnostic[] };

/** The server as one client sees it. */
export function clientApp(system: SystemSpec, name: string): AppSpec {
  const client = held(system.clients, name);
  if (client === undefined) throw new Error(`The system has no client "${name}".`);
  const { label: _label, description: _description, platform: _platform, roles: _roles, ...ui } = client;
  const app: AppSpec = { ...system.server, ui: ui satisfies UiConfig };
  const above = authoringLayerOf(system);
  const layer: AuthoringLayer = {
    name: "system",
    renames: true,
    origins: new Map([...Object.keys(system.server).map((part): [string, string] => [part, `server.${part}…`]), ["ui", `clients.${name}…`]]),
    diagnostics: [],
    ...(above !== undefined ? { above } : {}),
  };
  return attachAuthoringLayer(app, layer);
}

export function compileSystem(system: SystemSpec): SystemCompileResult {
  const layer = authoringLayerOf(system);
  if (layer?.standIn === true) return { ok: false, diagnostics: layer.diagnostics };
  const shape = checkShape(system, systemShape).diagnostics;
  if (shape.length > 0) return { ok: false, diagnostics: [...(layer?.diagnostics ?? []), ...relocateDiagnostics(shape, layer)] };

  const own: Diagnostic[] = [];
  const names = Object.keys(system.clients);
  const clients: Record<string, CompiledClient> = {};
  const found = new Map<string, { readonly diagnostic: Diagnostic; count: number }>();

  if (names.length === 0) own.push(error("SYSTEM_WITHOUT_CLIENTS", "clients", "The system has no clients, so nobody could use it."));

  // A client's name becomes its address and the name of its files, where the case of letters is lost.
  const addresses = new Map<string, string>();
  for (const name of names) {
    const address = kebabCase(name);
    const other = addresses.get(address);
    if (other !== undefined) own.push(error("CLIENT_NAME_COLLISION", `clients.${name}`, `The clients "${other}" and "${name}" would both be found at "${address}".`, "Call one of them something else."));
    addresses.set(address, name);
  }

  for (const name of names) {
    const client = system.clients[name] as ClientSpec;
    const declared = Object.keys(system.server.security.roles);
    if (client.roles.length === 0) own.push(error("CLIENT_WITHOUT_ROLES", `clients.${name}.roles`, `The client "${name}" is made for no role.`));
    client.roles.forEach((role, i) => {
      if (declared.includes(role)) return;
      const known = closestMatch(role, declared);
      own.push(error("CLIENT_UNKNOWN_ROLE", `clients.${name}.roles[${i}]`, `The client "${name}" is made for "${role}", which is not a role of the server.`, known !== undefined ? `Did you mean "${known}"?` : undefined));
    });

    const compiled = compileToIR(clientApp(system, name));
    for (const diagnostic of compiled.ok ? compiled.warnings : compiled.diagnostics) {
      const key = `${diagnostic.code} ${diagnostic.path} ${diagnostic.message}`;
      const seen = found.get(key);
      if (seen === undefined) found.set(key, { diagnostic, count: 1 });
      else seen.count += 1;
    }
    if (!compiled.ok) continue;
    clients[name] = { label: client.label, ...(client.description !== undefined ? { description: client.description } : {}), platform: client.platform, roles: client.roles, ir: compiled.ir };

    // Nor is a field none of them can see, or fill in.
    for (const use of fieldUses(client)) {
      const dtos = use.roles.map((role) => operationDto(compiled.ir.spec, use.operation, role)).map((dto) => held(compiled.ir.resolved.dtos, dto ?? ""));
      const how = use.roles.includes("create") ? "write" : "read";
      const closed = dtos.some((dto) => {
        const field = dto?.fields.find((f) => f.name === use.field);
        if (dto === undefined || field === undefined) return false;
        const access = dtoFieldAccess(compiled.ir.resolved.security, dto, field);
        return client.roles.every((role) => {
          const known = held(compiled.ir.resolved.security.roles, role);
          return known !== undefined && !mayUseField(known, access, how);
        });
      });
      if (!closed) continue;
      own.push(
        warning(
          "CLIENT_FIELD_FOR_NOBODY",
          `clients.${name}.views.${use.at}`,
          `"${use.field}" is shown to roles that may not ${how === "read" ? "see" : "set"} it, so none of the client's users would find it there: ${client.roles.join(", ")}.`,
        ),
      );
    }

    // A page none of the client's own roles can open is a mistake in one or the other.
    const { roles } = compiled.ir.resolved.security;
    for (const [routeName, route] of Object.entries(client.routes)) {
      const { permission } = route;
      const opens = (role: string): boolean => {
        const known = held(roles, role);
        return known === undefined || held(known.grants, permission ?? "") !== undefined;
      };
      if (permission === undefined || client.roles.some(opens)) continue;
      own.push(
        warning("CLIENT_ROUTE_FOR_NOBODY", `clients.${name}.routes.${routeName}`, `Route "${routeName}" needs "${permission}", which none of the client's roles hold: ${client.roles.join(", ")}.`),
      );
    }
  }

  // What the server lacks is said once. A warning that something in it is unused holds only when no client uses it.
  const shared = [...found.values()]
    .filter(({ diagnostic, count }) => diagnostic.severity === "error" || count === names.length || isAboutClient(diagnostic))
    .map(({ diagnostic }) => diagnostic);
  const diagnostics = [...(layer?.diagnostics ?? []), ...relocateDiagnostics(own, system), ...shared];
  if (diagnostics.some((d) => d.severity === "error")) return { ok: false, diagnostics };
  // The resolved model is the server's alone, so any client's will do. It holds the order fields were written in, which the sorted specification does not.
  const [any] = Object.values(clients);
  return { ok: true, serverHash: createHash("sha256").update(stableStringify({ server: system.server, resolved: any?.ir.resolved })).digest("hex"), clients, warnings: diagnostics };
}

interface FieldUse {
  readonly at: string;
  readonly operation: string;
  readonly field: string;
  readonly roles: readonly ("list" | "detail" | "create" | "update")[];
}

/** Every field a client's lists, pages and forms name. */
function fieldUses(client: ClientSpec): FieldUse[] {
  const out: FieldUse[] = [];
  for (const [name, view] of Object.entries(client.views)) {
    const add = (operation: string, roles: FieldUse["roles"], place: string, fields: readonly { readonly field: string }[] | undefined): void =>
      fields?.forEach(({ field }, i) => out.push({ at: `${name}.${place}[${i}]`, operation, field, roles }));
    if (view.kind === "listView") {
      add(view.source, ["list"], "columns", view.columns);
      add(view.source, ["list"], "filters", view.filters);
    } else if (view.kind === "detailView") {
      add(view.source, ["detail"], "summaryMetrics", view.summaryMetrics);
      view.sections.forEach((section, i) => add(view.source, ["detail"], `sections[${i}].fields`, section.fields));
    } else if (view.kind === "formView") {
      view.sections.forEach((section, i) => add(view.submitOperation, ["create", "update"], `sections[${i}].fields`, section.fields));
    }
  }
  return out;
}

const isAboutClient = (diagnostic: Diagnostic): boolean => (diagnostic.expandedPath ?? diagnostic.path).startsWith("clients.");
