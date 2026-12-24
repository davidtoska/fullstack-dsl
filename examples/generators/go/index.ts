import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import type { GeneratedFile, TargetGenerator } from "../../toolkit/compiler/generator.ts";
import { stableStringify, type AppIR } from "../../toolkit/compiler/ir.ts";
import type { CompiledSystem } from "../../toolkit/compiler/system.ts";
import { error, type Diagnostic } from "../../toolkit/core/diagnostics.ts";
import { resolveText } from "../../toolkit/core/locale.ts";
import { kebabCase } from "../../toolkit/core/naming.ts";
import { relocateDiagnostics } from "../../toolkit/core/origins.ts";
import { renderDdl } from "../sql/dialect.ts";
import type { RelationalSchema } from "../sql/schema.ts";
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
 * - the runtime (`*.go`, `templates/layout.html`, `static/`, `Dockerfile`): the
 *   same for every application, copied from `./runtime`;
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
const RESERVED_CLIENTS = ["api", "healthz", "readyz", "static"];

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

/**
 * Identifies the tables of a `schema.sql`: its comments, which name the
 * application and its version, do not count. How many decimals a number has does,
 * since the migration may have to write it again.
 */
function schemaHash(sql: string, schema: RelationalSchema): string {
  const structure = sql.replace(/\r/g, "").replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*/g, (part) => (part.startsWith("--") ? "" : part));
  const decimals = schema.tables
    .flatMap((table) => table.columns.flatMap(({ name, type }) => (type.kind === "decimal" ? [`\n${table.name}.${name} ${type.scale}`] : [])))
    .sort();
  return createHash("sha256").update(structure.replace(/\n\s*\n+/g, "\n").trim() + decimals.join("")).digest("hex");
}

/** Operations at an address where the server answers health checks. */
function reservedOperations(ir: AppIR): readonly Diagnostic[] {
  return ir.resolved.actions
    .filter((action) => ["/healthz", "/readyz"].includes(action.http.path))
    .map((action) => error("GO_ROUTE_RESERVED", `operations.${action.operation}`, `"${action.id}" is served at "${action.http.path}", where the generated application answers health checks.`, "Give the operation another path."));
}

/** The runtime, and what the specification decided, as files. */
function writeApp(
  ir: AppIR,
  build: GoBuild,
  model: object,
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
  ], build.schemaOrigins);

  const reserved = reservedOperations(ir);
  if (reserved.length > 0) return { files: [], diagnostics: reserved };

  const files: GeneratedFile[] = [];
  for (const file of runtimeFiles()) {
    let content = readFileSync(new URL(file, RUNTIME_DIR), "utf8").replace(/\r\n/g, "\n");
    if (file === "go.mod") content = content.replace(/^module .*$/m, `module ${modulePath}`);
    files.push({ path: `${outDir}/${file}`, content, mode: "overwrite" });
  }
  files.push(
    { path: `${outDir}/app.model.json`, content: `${stableStringify({ ...model, schemaHash: schemaHash(ddl.sql, build.schema), ...(i18n.defaultTimezone !== undefined ? { timezone: i18n.defaultTimezone } : {}) }, 2)}\n`, mode: "overwrite" },
    { path: `${outDir}/schema.sql`, content: ddl.sql, mode: "overwrite" },
    { path: `${outDir}/openapi.json`, content: `${JSON.stringify(build.contract, null, 2)}\n`, mode: "overwrite" },
    { path: `${outDir}/README.md`, content: readme(name, clients, i18n.defaultTimezone), mode: "overwrite" },
  );
  for (const [file, content] of [...templates].sort(([a], [b]) => a.localeCompare(b, "en"))) {
    files.push({ path: `${outDir}/templates/${file}`, content, mode: "overwrite" });
  }
  return { files, diagnostics: ddl.diagnostics };
}

function readme(name: string, clients: readonly ClientPage[], timezone: string | undefined): string {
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
create a workspace; whoever does becomes its administrator. Where signing up is
closed, only the first workspace can be created, and on an address others can
reach that takes a setup code: the log says where to go and with which code.

## Settings

Every flag can also be set in the environment, and a flag given wins.

| Flag | Environment | Meaning |
| ---- | ----------- | ------- |
| \`-addr\` | \`APP_ADDR\` | Address to listen on (default \`127.0.0.1:8080\`) |
| \`-db\` | \`APP_DB\` | Path of the SQLite database file (default \`app.db\`) |
| \`-public-url\` | \`APP_PUBLIC_URL\` | The address people use, such as \`https://desk.example.com\`. With https, cookies are only sent over HTTPS and browsers are told to stay on it. **Set this in production** |
| \`-secure-cookies\` | \`APP_SECURE_COOKIES\` | Only send cookies over HTTPS, also without \`-public-url\` |
| \`-trusted-proxies\` | \`APP_TRUSTED_PROXIES\` | Comma-separated addresses or networks of the proxies in front, whose \`X-Forwarded-For\` is believed. Without it, everyone behind a proxy looks like one address |
| \`-setup-token\` | \`APP_SETUP_TOKEN\` | The setup code, instead of one made up at start |
| \`-timezone\` | \`APP_TIMEZONE\` | Zone that times are shown and read in, such as \`Europe/Oslo\` (default ${timezone !== undefined ? `\`${timezone}\`, from the specification` : "the server's own, which in a container is UTC"}) |
| \`-api-origins\` | \`APP_API_ORIGINS\` | Comma-separated origins whose pages may call the JSON API, for a client hosted elsewhere |
| \`-log-format\` | \`APP_LOG_FORMAT\` | \`text\` (default) or \`json\` |
| \`-shutdown-timeout\` | \`APP_SHUTDOWN_TIMEOUT\` | How long requests in progress may take to finish at SIGTERM (default \`8s\`) |

| Command | Meaning |
| ------- | ------- |
| \`./app -db app.db backup FILE\` | Write a complete copy of the database, also while the application runs |
| \`./app -db app.db migrate -dry-run\` | Show what an upgrade would do to the database |
| \`./app -db app.db reset-password EMAIL\` | Give someone who is locked out a new password |
| \`./app -version\` | The version, and which schema it has |

## Deployment

The program serves plain HTTP. Put a proxy that ends TLS in front of it, let it
pass on the \`Host\` header, and tell the program about both. With Caddy:

\`\`\`
desk.example.com {
  reverse_proxy 127.0.0.1:8080
}
\`\`\`

\`\`\`sh
APP_PUBLIC_URL=https://desk.example.com APP_TRUSTED_PROXIES=127.0.0.1 ./app -db /var/lib/desk/app.db
\`\`\`

Or as a container, with the database on a volume:

\`\`\`sh
docker build -t desk .
docker run -p 127.0.0.1:8080:8080 -v desk-data:/data -e APP_PUBLIC_URL=https://desk.example.com desk
\`\`\`

**One process per database file.** Failed sign-ins are counted in memory, and
SQLite needs a local disk, not a network share. Stop the old version before the
new one starts, instead of letting them overlap.

\`GET /healthz\` answers while the program runs; \`GET /readyz\` answers 200 when
the database can be read, which does not show that the disk has room. The log
goes to stderr: one line for each request with its id, route, status, duration
and the ids of the user and workspace, never the address or what was searched
for. The id is also in the \`X-Request-Id\` header and on the page for an error
that is the server's. Failed sign-ins are logged with the email address and
where they came from, so treat the log as personal data.

### Backup and restore

\`\`\`sh
mkdir -p backups
./app -db app.db backup backups/app-$(date +%F).db
\`\`\`

Do not copy \`app.db\` itself while the application runs: the latest changes are
in \`app.db-wal\`, and a copy without them opens as if nothing were missing. A
backup holds password hashes and everything else, so guard it like the database.

To restore, stop the application, delete \`app.db\`, \`app.db-wal\` and
\`app.db-shm\`, and put a copy of the backup where \`app.db\` was.

### Upgrading

Generate, build, stop the old version, start the new one. If \`schema.sql\`
changed, the database is brought to it at the first start: a backup is written
beside it (\`app.db.before-….bak\`), and everything happens in one transaction,
so it is either done or not begun. New tables, fields with a default, optional
fields, enum values, roles and indexes need nothing from you.

What would lose or invent data is refused instead, with a list of every table
and column, how many rows it concerns and what to do. The old version can still
use the database then. Look at it beforehand with \`migrate -dry-run\`, and
decide with:

\`\`\`sh
./app -db app.db migrate -rename tickets.title=subject          # a column
./app -db app.db migrate -rename tickets=cases                  # a table
./app -db app.db migrate -rename tickets.priority.urgent=high   # a value of an enum, or a role
./app -db app.db migrate -allow-data-loss                       # delete what has no place any more
\`\`\`

\`-rename\` can be repeated, and combined with \`-allow-data-loss\`. Where the type of a
field changes, \`-allow-data-loss\` rounds what does not fit and empties what is no
number; the list says how many. A number with more decimals than its field now
has does not fit either. Records of several workspaces are never joined, and
records from a single organisation cannot be divided between workspaces.
When plans are new, workspaces without one get the first. The history of a
renamed entity stays under its old name. To go back, restore the backup and
start the old version.

## The rest

The JSON API is described by \`openapi.json\`. Sign in with \`POST /api/session\`;
the session cookie it sets goes with every later request.

What comes from the specification: \`app.model.json\` (entities, roles, access
rules, views), \`schema.sql\`, and the \`view.*.html\` below \`templates/\`. Everything else is
the runtime, identical for every application.
`;
}
