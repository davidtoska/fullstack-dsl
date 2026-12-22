import { existsSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { formatDiagnostics } from "../../core/diagnostics.ts";
import { Browser, compileGoApp, findGo, generateGoSystem, mainText, startApp, type Page } from "../helpdesk/harness.ts";
import { supportSystem } from "./system.ts";

/**
 * Runs the support example: one server, one database, two clients.
 *
 *   node src/examples/support/demo.ts [--addr 127.0.0.1:8080] [--locale nb] [--out generated/support] [--reset]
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

const running = await startApp(binary, database, values.addr);
try {
  if (fresh) await seed(running.origin);
} catch (cause) {
  await running.stop();
  forget();
  throw cause;
}

console.log(`\nRunning at ${running.origin}`);
for (const { email, role, client } of [ADMIN, ...MEMBERS]) console.log(`  ${`/${client}/`.padEnd(10)} ${email.padEnd(26)} ${role}`);
console.log(`Password for all of them: ${PASSWORD}`);
console.log(`Database: ${relative(process.cwd(), database)} (--reset starts from scratch)`);
console.log("Press Ctrl+C to stop.");

process.once("SIGINT", () => {
  void running.stop().then(() => process.exit(0));
});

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
