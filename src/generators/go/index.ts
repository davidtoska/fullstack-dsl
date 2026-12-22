import { readdirSync, readFileSync } from "node:fs";
import type { GeneratedFile, TargetGenerator } from "../../compiler/generator.ts";
import { stableStringify, type AppIR } from "../../compiler/ir.ts";
import type { CompiledSystem } from "../../compiler/system.ts";
import { error, type Diagnostic } from "../../core/diagnostics.ts";
import { resolveText } from "../../core/locale.ts";
import { kebabCase } from "../../core/naming.ts";
import { relocateDiagnostics } from "../../core/origins.ts";
import { renderDdl } from "../sql/dialect.ts";
import { buildGoApp, type GoBuild } from "./build.ts";

export { buildGoApp, type GoBuild } from "./build.ts";
export { compileExpr, NotCompilable, type ExprEnv } from "./exprsql.ts";
export { messageLocales } from "./messages.ts";

/**
 * A complete server-rendered application in Go.
 *
 * Standard library only, apart from a pure-Go SQLite driver: `net/http` for
 * routing, `html/template` for every page, `database/sql` for storage. No
 * JavaScript is sent to the browser.
 *
 * The output has two parts:
 * - the runtime (`*.go`, `templates/layout.html`, `static/`): the same for
 *   every application, copied from `./runtime`;
 * - what the specification decides: `app.model.json`, `schema.sql`, and one
 *   `templates/view.<name>.html` per view.
 *
 * A system becomes one program with one database. Each client has its own
 * pages under its own path (`/desk`, `/portal`); the entities, roles, access
 * rules and actions stand in the model once.
 */

// A type alias (not an interface) so it stays assignable to the generator contract's option record.
export type GoGeneratorOptions = {
  /** Output directory, relative to the generation root. Defaults to `app`. */
  readonly outDir?: string;
  /** Locale the application is rendered in. Defaults to the specification's default locale. */
  readonly locale?: string;
  /** Go module path. Defaults to the application id. */
  readonly module?: string;
};

const RUNTIME_DIR = new URL("./runtime/", import.meta.url);

function runtimeFiles(dir = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(new URL(dir, RUNTIME_DIR), { withFileTypes: true })) {
    if (entry.isDirectory()) out.push(...runtimeFiles(`${dir}${entry.name}/`));
    else out.push(`${dir}${entry.name}`);
  }
  return out.sort();
}

export const goGenerator: TargetGenerator<GoGeneratorOptions> = {
  id: "go",
  layer: "fullstack",
  description: "Server-rendered Go application (net/http, html/template, SQLite) with sign-in, tenants, and row-level access.",
  generate(ir, options = {}) {
    const locale = options.locale ?? ir.spec.i18n.defaultLocale;
    const build = buildGoApp(ir, locale);
    if (build.diagnostics.some((d) => d.severity === "error")) {
      return { files: [], diagnostics: build.diagnostics };
    }

    const written = writeApp(ir, build, build.model, build.templates, locale, options, []);
    return { files: written.files, diagnostics: [...build.diagnostics, ...written.diagnostics] };
  },

  system(system, options = {}) {
    return generateSystem(system, options);
  },
};

/** Paths of the server itself, which no client can be mounted at. */
const RESERVED_CLIENTS = ["api", "static"];

function generateSystem(system: CompiledSystem, options: GoGeneratorOptions): { files: readonly GeneratedFile[]; diagnostics: readonly Diagnostic[] } {
  const diagnostics = new Map<string, Diagnostic>();
  const report = (found: readonly Diagnostic[]): void => {
    // What concerns the server is found again with every client, and said once.
    for (const d of found) diagnostics.set(`${d.code} ${d.path} ${d.message}`, d);
  };
  const clients: Record<string, unknown>[] = [];
  const templates = new Map<string, string>();
  const mounts = new Map<string, string>();
  const pages: ClientPage[] = [];
  let first: { readonly ir: AppIR; readonly build: GoBuild; readonly locale: string } | undefined;

  for (const [name, client] of Object.entries(system.clients)) {
    const { ir } = client;
    const locale = options.locale ?? ir.spec.i18n.defaultLocale;
    const mount = kebabCase(name);
    const taken = mounts.get(mount);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(mount) || RESERVED_CLIENTS.includes(mount) || taken !== undefined) {
      report([
        error(
          "GO_CLIENT_NAME",
          `clients.${name}`,
          taken !== undefined ? `The clients "${taken}" and "${name}" would both be served at "/${mount}".` : `The client "${name}" cannot be served at "/${mount}".`,
          "Rename the client: its name becomes its address.",
        ),
      ]);
      continue;
    }
    const inTheWay = ir.resolved.actions.find((action) => action.http.path.split("/")[1] === mount);
    if (inTheWay !== undefined) {
      report([error("GO_CLIENT_NAME", `clients.${name}`, `The client "${name}" cannot be served at "/${mount}", where the server's "${inTheWay.id}" answers.`, "Rename the client: its name becomes its address.")]);
      continue;
    }
    mounts.set(mount, name);

    const build = buildGoApp(ir, locale, `/${mount}`);
    report(relocateDiagnostics(build.diagnostics, ir));
    if (build.diagnostics.some((d) => d.severity === "error")) continue;
    first ??= { ir, build, locale };
    if (stableStringify(build.server) !== stableStringify(first.build.server)) {
      throw new Error(`The Go target built another server for the client "${name}" than for the first one; what differs belongs in ClientModel.`);
    }
    const text = (value: Parameters<typeof resolveText>[0]): string => resolveText(value, locale, ir.spec.i18n.defaultLocale);
    clients.push({
      ...build.client,
      app: { name: text(client.label) },
      client: { name: mount, base: `/${mount}`, description: client.description !== undefined ? text(client.description) : "", roles: client.roles },
    });
    pages.push({ path: `/${mount}/`, label: text(client.label), roles: client.roles });
    for (const [file, content] of build.templates) templates.set(`${mount}/${file}`, content);
  }

  if (first !== undefined) {
    const { roles } = first.ir.resolved.security;
    if (!Object.values(system.clients).some((client) => client.roles.some((role) => roles[role]?.isAdmin === true))) {
      report([
        error("GO_NO_ADMIN_CLIENT", "clients", "No client is made for a role marked isAdmin. Workspaces are created and members added by an administrator, who would have nowhere to do it.", "Add the administrator's role to one of the clients."),
      ]);
    }
  }
  if (first === undefined || [...diagnostics.values()].some((d) => d.severity === "error")) return { files: [], diagnostics: [...diagnostics.values()] };

  const written = writeApp(first.ir, first.build, { ...first.build.server, clients }, templates, first.locale, options, pages);
  report(relocateDiagnostics(written.diagnostics, first.ir));
  return { files: written.files, diagnostics: [...diagnostics.values()] };
}

interface ClientPage {
  readonly path: string;
  readonly label: string;
  readonly roles: readonly string[];
}

/** The runtime, and what the specification decided, as files. */
function writeApp(
  ir: AppIR,
  build: GoBuild,
  model: unknown,
  templates: ReadonlyMap<string, string>,
  locale: string,
  options: GoGeneratorOptions,
  clients: readonly ClientPage[],
): { files: readonly GeneratedFile[]; diagnostics: readonly Diagnostic[] } {
  const outDir = options.outDir ?? "app";
  const { app, i18n } = ir.spec;
  const name = resolveText(app.name, locale, i18n.defaultLocale);
  const modulePath = options.module ?? app.id.replace(/[^A-Za-z0-9._/-]+/g, "-");
  const ddl = renderDdl(build.schema, "sqlite", [
    `Schema for ${name} (${app.id} ${app.version}).`,
    "Generated by fullstack-dsl (go). Do not edit: change the specification and regenerate.",
  ]);

  const files: GeneratedFile[] = [];
  for (const file of runtimeFiles()) {
    let content = readFileSync(new URL(file, RUNTIME_DIR), "utf8").replace(/\r\n/g, "\n");
    if (file === "go.mod") content = content.replace(/^module .*$/m, `module ${modulePath}`);
    files.push({ path: `${outDir}/${file}`, content, mode: "overwrite" });
  }
  files.push(
    { path: `${outDir}/app.model.json`, content: `${stableStringify(model, 2)}\n`, mode: "overwrite" },
    { path: `${outDir}/schema.sql`, content: ddl.sql, mode: "overwrite" },
    { path: `${outDir}/openapi.json`, content: `${JSON.stringify(build.contract, null, 2)}\n`, mode: "overwrite" },
    { path: `${outDir}/README.md`, content: readme(name, clients), mode: "overwrite" },
  );
  for (const [file, content] of [...templates].sort(([a], [b]) => a.localeCompare(b, "en"))) {
    files.push({ path: `${outDir}/templates/${file}`, content, mode: "overwrite" });
  }
  return { files, diagnostics: ddl.diagnostics };
}

function readme(name: string, clients: readonly ClientPage[]): string {
  const served =
    clients.length === 0
      ? ""
      : `
One program and one database serve every client. Signing in is shared; a
client lets in the roles it is made for, and \`/\` leads to the right one.

| Address | Client | Roles |
| ------- | ------ | ----- |
${clients.map((c) => `| \`${c.path}\` | ${c.label} | ${c.roles.join(", ")} |`).join("\n")}
`;
  return `# ${name}
${served}
Generated by fullstack-dsl (target \`go\`). Do not edit these files: change the
specification and regenerate.

\`\`\`sh
go build -o app .
./app -addr 127.0.0.1:8080 -db app.db
\`\`\`

The database file is created on first start. Open the address in a browser and
create a workspace; whoever does becomes its administrator.

| Flag | Meaning |
| ---- | ------- |
| \`-addr\` | Address to listen on (default \`127.0.0.1:8080\`) |
| \`-db\` | Path of the SQLite database file (default \`app.db\`) |
| \`-secure-cookies\` | Only send cookies over HTTPS. Set this in production |
| \`-api-origins\` | Comma-separated origins whose pages may call the JSON API, for a client hosted elsewhere |

The JSON API is described by \`openapi.json\`. Sign in with \`POST /api/session\`;
the session cookie it sets goes with every later request.

What comes from the specification: \`app.model.json\` (entities, roles, access
rules, views), \`schema.sql\`, and the \`view.*.html\` below \`templates/\`. Everything else is
the runtime, identical for every application.

A database belongs to the schema it was created from. After a change to the
specification that alters \`schema.sql\`, the application refuses to start on
the old file: migrations are not generated yet.
`;
}
