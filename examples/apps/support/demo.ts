import { existsSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { elmGenerator, reactGenerator } from "../../generators/index.ts";
import { writeGeneratedFiles } from "../../toolkit/compiler/emit.ts";
import { runSystemGenerators } from "../../toolkit/compiler/generator.ts";
import { compileSystem } from "../../toolkit/compiler/system.ts";
import { formatDiagnostics } from "../../toolkit/core/diagnostics.ts";
import { buildElmClient, buildReactClient, findElm, serveClient, type ServedClient } from "../clients.ts";
import { Browser, compileGoApp, findGo, generateGoSystem, mainText, startApp, type Page } from "../helpdesk/harness.ts";
import { supportSystem } from "./system.ts";

/**
 * Runs the support example: one server, one database, three clients. The server
 * has pages of its own for each of them. With `--clients` they are also built
 * in Elm or React, and served at addresses of their own.
 *
 *   node examples/apps/support/demo.ts [--clients elm|react] [--addr 127.0.0.1:8080] [--locale nb] [--out generated/support] [--reset]
 */

/** For this local demo only. */
const PASSWORD = "nordlys-demo-support";
const ADMIN = { name: "Ingrid Solberg", email: "ingrid@nordlys.example", role: "admin", client: "desk" };
const MEMBERS = [
  { name: "Sara Lind", email: "sara@nordlys.example", role: "agent", client: "desk" },
  { name: "Kari Nordmann", email: "kari@customer.example", role: "customer", client: "portal" },
];

const { values } = parseArgs({
  options: {
    addr: { type: "string", default: "127.0.0.1:8080" },
    out: { type: "string", default: "generated/support" },
    locale: { type: "string" },
    reset: { type: "boolean", default: false },
    clients: { type: "string" },
  },
});

const go = findGo();
if (go === undefined) {
  console.error("Go is not installed (looked on PATH and in the usual places). Install Go 1.26 or newer and try again.");
  process.exit(1);
}

const app = generateGoSystem(supportSystem, values.out, values.locale !== undefined ? { locale: values.locale } : {});
if (app.diagnostics.length > 0) console.log(formatDiagnostics(app.diagnostics));
const binary = compileGoApp(go, app.dir, "support");
console.log(`Built     ${relative(process.cwd(), binary)}`);

const database = resolve(values.out, "demo.db");
const forget = (): void => {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(database + suffix, { force: true });
};
if (values.reset) forget();
const fresh = !existsSync(database);

let api = "";
const served = new Map<string, ServedClient>();
if (values.clients !== undefined) await buildClients(values.clients);
// The server lets in the clients by their addresses, so those come first.
const running = await startApp(binary, database, values.addr, served.size > 0 ? ["-api-origins", [...served.values()].map(({ origin }) => origin).join(",")] : []);
api = running.origin;
try {
  if (fresh) await seed(running.origin);
} catch (cause) {
  await running.stop();
  forget();
  throw cause;
}

console.log(`\nRunning at ${running.origin}`);
for (const { email, role, client } of [ADMIN, ...MEMBERS]) console.log(`  ${`/${client}/`.padEnd(10)} ${email.padEnd(26)} ${role}`);
for (const [name, { origin }] of served) console.log(`  ${origin} ${name} in ${values.clients === "elm" ? "Elm" : "React"}`);
console.log(`Password for all of them: ${PASSWORD}`);
console.log(`Database: ${relative(process.cwd(), database)} (--reset starts from scratch)`);
console.log("Press Ctrl+C to stop.");

process.once("SIGINT", () => {
  void Promise.all([running.stop(), ...[...served.values()].map((client) => client.stop())]).then(() => process.exit(0));
});

async function buildClients(language: string): Promise<void> {
  const elm = language === "elm" ? findElm() : undefined;
  if (language !== "react" && elm === undefined) {
    console.error(language === "elm" ? "Elm is not installed (looked on PATH and in node_modules). Install Elm 0.19.3 and try again." : `--clients is elm or react, not "${language}".`);
    process.exit(1);
  }
  const compiled = compileSystem(supportSystem);
  if (!compiled.ok) throw new Error(formatDiagnostics(compiled.diagnostics));
  const { files, diagnostics } = runSystemGenerators(compiled, [{ generator: elm !== undefined ? elmGenerator : reactGenerator, options: values.locale !== undefined ? { locale: values.locale } : {} }]);
  if (diagnostics.length > 0) console.log(formatDiagnostics(diagnostics));
  writeGeneratedFiles(files, values.out);
  let port = 9001;
  for (const name of Object.keys(compiled.clients)) {
    const dir = resolve(values.out, language, name);
    if (elm !== undefined) buildElmClient(elm, dir);
    else await buildReactClient(dir);
    served.set(name, await serveClient(dir, () => api, port++));
  }
}

/** Through the pages, as people would. */
async function seed(origin: string): Promise<void> {
  const done = (page: Page): void => {
    if (page.status !== 200) throw new Error(`Seeding stopped at ${page.path} (${page.status}): ${mainText(page)}`);
  };
  const admin = new Browser(origin);
  done(await admin.post("/desk/signup", { workspace: "Nordlys Energi", name: ADMIN.name, email: ADMIN.email, password: PASSWORD }));
  for (const { name, email, role } of MEMBERS) done(await admin.post("/desk/settings/members", { name, email, role, password: PASSWORD }));
  const customer = new Browser(origin);
  done(await customer.post("/portal/login", { email: "kari@customer.example", password: PASSWORD }));
  done(await customer.post("/portal/my-tickets/new", { subject: "The meter shows no readings", description: "Since Monday." }));
}
