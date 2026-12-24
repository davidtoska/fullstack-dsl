import type { ServerSpec, ClientSpec, SystemSpec, ClientFor, CheckFieldAccess, ClientPlatform } from "../../../../src/dsl/level-1-spec/client.ts";

export type { ServerSpec, ClientPlatform, ClientSpec, SystemSpec, ViewFor, ClientFor } from "../../../../src/dsl/level-1-spec/client.ts";

export const CLIENT_PLATFORMS = ["web", "mobile", "desktop"] as const satisfies readonly ClientPlatform[];

export function defineServer<const S extends Omit<ServerSpec, "dslVersion">>(server: S & { readonly ui?: never } & CheckFieldAccess<S>): S & { readonly dslVersion: "0.1.0" } {
  return { dslVersion: "0.1.0", ...server };
}

/**
 * A client of `server`. Views are written as plain objects (`kind: "listView"`)
 * rather than with `view.list(...)`, whose result no longer knows its names.
 */
export function defineClient<const S extends ServerSpec, const Route extends string, const View extends string>(_server: S, client: ClientFor<S, Route, View>): ClientSpec {
  return client as unknown as ClientSpec;
}

/** Puts a server and its clients together. There must be at least one client. */
export function defineSystem<const C extends Readonly<Record<string, ClientSpec>>>(system: {
  readonly server: ServerSpec;
  readonly clients: C & (keyof C extends never ? { readonly "✖": "a system needs at least one client" } : unknown);
}): SystemSpec {
  // Without a server it is still a system, so that what is missing is reported when it is compiled.
  const given = system as Partial<SystemSpec> | null;
  if (given?.server !== undefined && given.clients !== undefined) return system;
  return { server: { dslVersion: "0.1.0" } as ServerSpec, clients: {}, ...given };
}
