import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { compileToIR } from "../toolkit/compiler/ir.ts";
import { attachAuthoringLayer, authoringLayerOf, relocateDiagnostics } from "../toolkit/core/origins.ts";
import type { Diagnostic } from "../toolkit/core/diagnostics.ts";
import { goGenerator } from "../generators/go/index.ts";
import { openApiGenerator } from "../generators/openapi/index.ts";
import { sqliteGenerator } from "../generators/sql/index.ts";
import type { AppSpec } from "../toolkit/dsl/level-1-spec/app.ts";
import { Browser, compileGoApp, errors, findGo, generateGoApp, mainText, startApp } from "./helpdesk/harness.ts";

/**
 * Pushes a specification through everything the toolchain has and reports
 * how far it got.
 *
 * Used to answer one question about a specification written from somebody
 * else's application: how much of it survives each stage? The stages are the
 * validator, the SQLite schema (executed for real), the OpenAPI document, the
 * Go target, and finally the built Go application answering over HTTP.
 */

export interface ProbeSize {
  readonly entities: number;
  readonly fields: number;
  readonly relations: number;
  readonly enums: number;
  readonly stateMachines: number;
  readonly transitions: number;
  readonly dtos: number;
  readonly operations: number;
  readonly actions: number;
  readonly permissions: number;
  readonly roles: number;
  readonly rowPolicies: number;
  readonly views: number;
  readonly routes: number;
  readonly events: number;
  readonly jobs: number;
}

export interface ProbeReport {
  readonly id: string;
  readonly size: ProbeSize;
  /** Errors and warnings from the validator. A specification with errors stops here. */
  readonly validation: readonly Diagnostic[];
  readonly sqlite?: {
    readonly tables: number;
    readonly indexes: number;
    readonly triggers: number;
    readonly diagnostics: readonly Diagnostic[];
    /** `true` when SQLite accepted the whole schema, otherwise its error message. */
    readonly executes: true | string;
  };
  readonly openapi?: {
    readonly paths: number;
    readonly operations: number;
    readonly schemas: number;
    readonly diagnostics: readonly Diagnostic[];
  };
  readonly go?: {
    readonly files: number;
    readonly diagnostics: readonly Diagnostic[];
    /** Routes the target renders, out of the routes the specification declares. */
    readonly routes: readonly string[];
    readonly viewsRendered: number;
    /** Present when the application was built and started. */
    readonly served?: {
      readonly home: string;
      /** Pages without a record id that answered 200. */
      readonly pages: readonly string[];
      readonly failures: readonly string[];
    };
    /** Why the application was not built, when it was not. */
    readonly notBuilt?: string;
  };
}

export interface ProbeOptions {
  /** Build and start the generated Go application. Needs the Go toolchain. */
  readonly run?: boolean;
  /** Tenancy to use for the Go target when the specification asks for a database per tenant. */
  readonly shareTablesForGo?: boolean;
}

interface GoModel {
  readonly routes: readonly { readonly path: string; readonly hasId: boolean }[];
  readonly homePath: string;
  readonly views: readonly unknown[] | Readonly<Record<string, unknown>>;
}

const count = (value: object | undefined): number => (value === undefined ? 0 : Object.keys(value).length);

function sizeOf(spec: AppSpec, actions: number): ProbeSize {
  const entities = Object.values(spec.entities);
  const machines = Object.values(spec.stateMachines ?? {});
  return {
    entities: entities.length,
    fields: entities.reduce((n, entity) => n + count(entity.fields), 0),
    relations: entities.reduce((n, entity) => n + count(entity.relations), 0),
    enums: count(spec.enums),
    stateMachines: machines.length,
    transitions: machines.reduce((n, machine) => n + machine.transitions.length, 0),
    dtos: count(spec.dtos),
    operations: count(spec.operations),
    actions,
    permissions: count(spec.security.permissions),
    roles: count(spec.security.roles),
    rowPolicies: spec.security.rowPolicies?.length ?? 0,
    views: count(spec.ui.views),
    routes: count(spec.ui.routes),
    events: count(spec.async?.events),
    jobs: count(spec.async?.jobs),
  };
}

/** The Go target only knows shared tables and single-tenant; a database per tenant is moved to shared tables. */
function forGo(spec: AppSpec, share: boolean): AppSpec {
  if (!share || spec.security.tenancy.mode !== "databasePerTenant") return spec;
  const shared: AppSpec = { ...spec, security: { ...spec.security, tenancy: { ...spec.security.tenancy, mode: "sharedSchema" } } };
  const layer = authoringLayerOf(spec);
  return layer !== undefined ? attachAuthoringLayer(shared, layer) : shared;
}

export async function probe(spec: AppSpec, options: ProbeOptions = {}): Promise<ProbeReport> {
  const id = spec.app.id;
  const compiled = compileToIR(spec);
  if (!compiled.ok) {
    return { id, size: sizeOf(spec, 0), validation: compiled.diagnostics };
  }
  const { ir } = compiled;
  const size = sizeOf(spec, ir.resolved.actions.length);

  // --- SQLite: generate the schema and let SQLite itself judge it -----------
  const sql = sqliteGenerator.generate(ir);
  const ddl = sql.files.find((file) => file.path.endsWith("schema.sql"))?.content ?? "";
  let executes: true | string = true;
  const db = new DatabaseSync(":memory:");
  let objects: { type: string }[] = [];
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(ddl);
    objects = db.prepare("SELECT type FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all() as unknown as { type: string }[];
  } catch (problem) {
    executes = problem instanceof Error ? problem.message : String(problem);
  } finally {
    db.close();
  }
  const ofType = (type: string): number => objects.filter((object) => object.type === type).length;

  // --- OpenAPI ---------------------------------------------------------------
  const api = openApiGenerator.generate(ir);
  const document = JSON.parse(api.files.find((file) => file.path.endsWith(".json"))?.content ?? "{}") as {
    paths?: Record<string, Record<string, unknown>>;
    components?: { schemas?: Record<string, unknown> };
  };
  const paths = Object.values(document.paths ?? {});

  // --- Go ---------------------------------------------------------------------
  const goSpec = forGo(spec, options.shareTablesForGo ?? true);
  const goCompiled = compileToIR(goSpec);
  let go: ProbeReport["go"];
  if (goCompiled.ok) {
    const output = goGenerator.generate(goCompiled.ir);
    const diagnostics = relocateDiagnostics(output.diagnostics ?? [], goCompiled.ir);
    const modelFile = output.files.find((file) => file.path.endsWith("app.model.json"));
    const model = modelFile !== undefined ? (JSON.parse(modelFile.content) as GoModel) : undefined;
    const base = {
      files: output.files.length,
      diagnostics,
      routes: model?.routes.map((route) => route.path) ?? [],
      viewsRendered: output.files.filter((file) => file.path.includes("/templates/view.")).length,
    };
    const blocked = diagnostics.find((d) => d.severity === "error");
    const toolchain = findGo();
    if (blocked !== undefined) {
      go = { ...base, notBuilt: `${blocked.code}: ${blocked.message}` };
    } else if (options.run !== true) {
      go = { ...base, notBuilt: "not asked to" };
    } else if (toolchain === undefined) {
      go = { ...base, notBuilt: "Go is not installed" };
    } else {
      go = { ...base, served: await serve(goSpec, toolchain) };
    }
  }

  return {
    id,
    size,
    validation: compiled.warnings,
    sqlite: { tables: ofType("table"), indexes: ofType("index"), triggers: ofType("trigger"), diagnostics: relocateDiagnostics(sql.diagnostics ?? [], ir), executes },
    openapi: {
      paths: paths.length,
      operations: paths.reduce((n, path) => n + Object.keys(path).length, 0),
      schemas: count(document.components?.schemas),
      diagnostics: relocateDiagnostics(api.diagnostics ?? [], ir),
    },
    ...(go !== undefined ? { go } : {}),
  };
}

/** Builds the application, claims it as its first user, and opens every page that needs no record. */
async function serve(spec: AppSpec, toolchain: string): Promise<NonNullable<NonNullable<ProbeReport["go"]>["served"]>> {
  const dir = mkdtempSync(join(tmpdir(), "fullstack-dsl-probe-"));
  const generated = generateGoApp(spec, dir);
  const app = await startApp(compileGoApp(toolchain, generated.dir, "probe"), join(dir, "probe.db"));
  const pages: string[] = [];
  const failures: string[] = [];
  let home = "";
  try {
    const model = JSON.parse(readFileSync(join(generated.dir, "app.model.json"), "utf8")) as GoModel;
    const tab = new Browser(app.origin);
    const first = await tab.post("/signup", {
      workspace: "Probe",
      name: "Probe",
      email: "probe@probe.example",
      password: `probe-${Math.random().toString(36).slice(2)}-Aa1!`,
    });
    home = first.path;
    if (first.path !== model.homePath) failures.push(`sign-up ended on ${first.path}: ${errors(first).join(" ") || mainText(first).slice(0, 160)}`);
    for (const route of model.routes.filter((r) => !r.hasId)) {
      const page = await tab.get(route.path);
      if (page.status === 200) pages.push(route.path);
      else failures.push(`${route.path} answered ${page.status}: ${mainText(page).slice(0, 160)}`);
    }
    if (app.log().includes("panic")) failures.push(`the server panicked:\n${app.log()}`);
  } finally {
    await app.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  return { home, pages, failures };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function tally(diagnostics: readonly Diagnostic[]): string {
  if (diagnostics.length === 0) return "none";
  const byCode = new Map<string, number>();
  for (const d of diagnostics) byCode.set(`${d.severity} ${d.code}`, (byCode.get(`${d.severity} ${d.code}`) ?? 0) + 1);
  return [...byCode].map(([code, n]) => `${code} ×${n}`).join(", ");
}

export function formatProbe(report: ProbeReport, verbose = false): string {
  const { size } = report;
  const lines = [
    `== ${report.id} ==`,
    `  size        ${size.entities} entities, ${size.fields} fields, ${size.relations} relations, ${size.enums} enums, ` +
      `${size.stateMachines} state machines (${size.transitions} transitions)`,
    `              ${size.dtos} DTOs, ${size.operations} operations -> ${size.actions} actions, ${size.permissions} permissions, ` +
      `${size.roles} roles, ${size.rowPolicies} row policies`,
    `              ${size.views} views, ${size.routes} routes, ${size.events} events, ${size.jobs} jobs`,
    `  validation  ${tally(report.validation)}`,
  ];
  if (report.sqlite !== undefined) {
    const s = report.sqlite;
    lines.push(
      `  sqlite      ${s.executes === true ? "schema accepted by SQLite" : `REJECTED: ${s.executes}`} ` +
        `(${s.tables} tables, ${s.indexes} indexes, ${s.triggers} triggers); diagnostics: ${tally(s.diagnostics)}`,
    );
  }
  if (report.openapi !== undefined) {
    const o = report.openapi;
    lines.push(`  openapi     ${o.operations} operations on ${o.paths} paths, ${o.schemas} schemas; diagnostics: ${tally(o.diagnostics)}`);
  }
  if (report.go !== undefined) {
    const g = report.go;
    lines.push(`  go          ${g.files} files, ${g.viewsRendered} of ${size.views} views, ${g.routes.length} of ${size.routes} routes`);
    lines.push(`              diagnostics: ${tally(g.diagnostics)}`);
    if (g.served !== undefined) {
      lines.push(`              built and started; ${g.served.pages.length} pages answered 200, ${g.served.failures.length} failed`);
      for (const failure of g.served.failures) lines.push(`              FAILED ${failure}`);
    } else {
      lines.push(`              not built: ${g.notBuilt ?? "unknown"}`);
    }
  }
  if (verbose) {
    const all = [...report.validation, ...(report.sqlite?.diagnostics ?? []), ...(report.openapi?.diagnostics ?? []), ...(report.go?.diagnostics ?? [])];
    for (const d of all) lines.push(`    [${d.severity} ${d.code}] ${d.path}: ${d.message}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Command line: node src/examples/probe.ts <module#export>... [--run] [--verbose]
// ---------------------------------------------------------------------------

if (import.meta.main) {
  const args = process.argv.slice(2);
  const run = args.includes("--run");
  const verbose = args.includes("--verbose");
  let failed = false;
  for (const target of args.filter((arg) => !arg.startsWith("--"))) {
    const [file, exportName] = target.split("#");
    const loaded = (await import(new URL(file ?? "", `file://${process.cwd().replaceAll("\\", "/")}/`).href)) as Record<string, unknown>;
    const spec = (exportName !== undefined ? loaded[exportName] : Object.values(loaded).find((value) => (value as AppSpec | undefined)?.dslVersion !== undefined)) as
      | AppSpec
      | undefined;
    if (spec === undefined) {
      console.error(`${target}: no application specification found`);
      failed = true;
      continue;
    }
    const report = await probe(spec, { run });
    console.log(formatProbe(report, verbose));
    if (report.validation.some((d) => d.severity === "error") || report.sqlite?.executes !== true || (report.go?.served?.failures.length ?? 0) > 0) failed = true;
  }
  process.exit(failed ? 1 : 0);
}
