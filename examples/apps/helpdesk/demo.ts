import { existsSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { formatDiagnostics } from "../../toolkit/core/diagnostics.ts";
import { helpdeskApp } from "./app.ts";
import { helpdeskCompact } from "./compact.ts";
import { compileGoApp, findGo, generateGoApp, startApp } from "./harness.ts";
import { DEMO_DATA_FILE, loadDemoData, seedDemo } from "./seed.ts";

/**
 * Runs the helpdesk example: generates the Go application from the
 * specification, builds it, starts it, and fills it with demo data.
 *
 *   node src/examples/helpdesk/demo.ts [--addr 127.0.0.1:8080] [--locale nb] [--out generated/helpdesk] [--reset] [--compact]
 *
 * With --compact the application is generated from `compact.ts`, the same
 * helpdesk written in the compact form.
 */

const { values } = parseArgs({
  options: {
    addr: { type: "string", default: "127.0.0.1:8080" },
    out: { type: "string", default: "generated/helpdesk" },
    locale: { type: "string" },
    reset: { type: "boolean", default: false },
    compact: { type: "boolean", default: false },
  },
});

const go = findGo();
if (go === undefined) {
  console.error("Go is not installed (looked on PATH and in the usual places). Install Go 1.26 or newer and try again.");
  process.exit(1);
}

const app = generateGoApp(values.compact ? helpdeskCompact : helpdeskApp, values.out, values.locale !== undefined ? { locale: values.locale } : {});
if (app.diagnostics.length > 0) console.log(formatDiagnostics(app.diagnostics));
console.log(`Generated ${relative(process.cwd(), app.dir)}`);

const binary = compileGoApp(go, app.dir, "helpdesk");
console.log(`Built     ${relative(process.cwd(), binary)}`);

const database = resolve(values.out, "demo.db");
if (values.reset) for (const suffix of ["", "-wal", "-shm"]) rmSync(database + suffix, { force: true });
const fresh = !existsSync(database);

const running = await startApp(binary, database, values.addr);
try {
  if (fresh) {
    await seedDemo(running.origin);
    const data = loadDemoData();
    console.log(`Seeded    ${data.workspaces.length} workspaces: ${data.workspaces.map((w) => w.name).join(", ")}`);
  }
} catch (cause) {
  await running.stop();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(database + suffix, { force: true });
  throw cause;
}

console.log(`\nHelpdesk is running at ${running.origin}`);
console.log(`Who can sign in, and with what: ${relative(process.cwd(), fileURLToPath(DEMO_DATA_FILE))}`);
console.log(`Database: ${relative(process.cwd(), join(values.out, "demo.db"))} (start again with --reset to begin from scratch)`);
console.log("Press Ctrl+C to stop.");

process.once("SIGINT", () => {
  void running.stop().then(() => process.exit(0));
});
