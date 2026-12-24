import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { helpdeskApp } from "../examples/apps/helpdesk/app.ts";
import { Browser, choices, compileGoApp, errors, findGo, flash, generateGoApp, links, listed, mainText, startApp, type RunningApp } from "../examples/apps/helpdesk/harness.ts";
import { invoicingApp } from "../examples/apps/invoicing/app.ts";

const go = findGo();
const skip = go === undefined ? "Go is not installed" : false;
const sorted = (items: readonly string[]): string[] => [...items].sort((a, b) => a.localeCompare(b, "en"));
const idOf = (href: string): string => href.split("?")[0]?.split("/").pop() ?? "";
/** The status badge next to a record's title. */
const statusOf = (page: { readonly html: string }): string => /<div class="title">[\s\S]*?<span class="badge[^"]*">([^<]*)<\/span>/.exec(page.html)?.[1] ?? "";

describe("the Go target on a second, larger specification", { skip }, () => {
  let dir = "";
  let app: RunningApp | undefined;

  after(async () => {
    await app?.stop();
    if (dir !== "") rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  test(
    "the invoicing example, moved to shared tables, builds and serves every page it can render",
    { timeout: 600_000 },
    async () => {
      assert.ok(go);
      dir = mkdtempSync(join(tmpdir(), "fullstack-dsl-go-"));
      const shared = { ...invoicingApp, security: { ...invoicingApp.security, tenancy: { ...invoicingApp.security.tenancy, mode: "sharedSchema" as const } } };
      const generated = generateGoApp(shared, dir);
      // What the target leaves out is said out loud, not dropped silently.
      const codes = new Set(generated.diagnostics.map((d) => d.code));
      for (const code of ["GO_VIEW_NOT_SUPPORTED", "GO_EFFECT_NOT_EXECUTED", "GO_SECTION_NOT_SUPPORTED"]) {
        assert.ok(codes.has(code), `${code} is reported`);
      }

      app = await startApp(compileGoApp(go, generated.dir, "invoicing"), join(dir, "invoicing.db"));
      const model = JSON.parse(readFileSync(join(generated.dir, "app.model.json"), "utf8")) as {
        routes: { path: string; hasId: boolean }[];
        homePath: string;
      };

      const tab = new Browser(app.origin);
      const home = await tab.post("/signup", { workspace: "Acme", name: "Ada", email: "ada@acme.example", password: "a-long-enough-password-1A!" });
      assert.equal(home.path, model.homePath, errors(home).join(" "));
      for (const route of model.routes.filter((r) => !r.hasId)) {
        const page = await tab.get(route.path);
        assert.equal(page.status, 200, `${route.path}: ${mainText(page).slice(0, 200)}`);
      }
      // The dashboard and the board are the two routes it cannot render; the start page falls back to a list.
      assert.deepEqual(sorted(model.routes.map((r) => r.path)), ["/customers", "/customers/new", "/invoices", "/invoices/{id}", "/invoices/new"]);
      assert.equal(model.homePath, "/customers");
      assert.ok(!app.log().includes("panic"), app.log());
    },
  );

  test(
    "single-tenant: the first visitor claims the installation, the door closes, and access rules still hold",
    { timeout: 600_000 },
    async () => {
      assert.ok(go);
      const out = mkdtempSync(join(tmpdir(), "fullstack-dsl-go-"));
      const single = { ...helpdeskApp, security: { ...helpdeskApp.security, tenancy: { mode: "single" as const } } };
      const generated = generateGoApp(single, out);
      assert.deepEqual(generated.diagnostics, []);
      const running = await startApp(compileGoApp(go, generated.dir, "single"), join(out, "single.db"));
      try {
        // Nobody can sign up for a single-tenant application; someone has to be first.
        const first = new Browser(running.origin);
        assert.ok(links(await first.get("/login")).has("Create a workspace"));
        const home = await first.post("/signup", { workspace: "Only One", name: "First", email: "first@only.example", password: "a-long-enough-password" });
        assert.equal(home.path, "/tickets", errors(home).join(" "));

        const second = new Browser(running.origin);
        assert.ok(!links(await second.get("/login")).has("Create a workspace"));
        assert.equal((await second.get("/signup")).status, 404);
        assert.equal((await second.post("/signup", { workspace: "Another", name: "Second", email: "second@only.example", password: "a-long-enough-password" })).status, 404);

        // From there on the administrator adds members, and roles work as they do with many tenants.
        assert.equal(flash(await first.post("/teams/new", { name: "Support" })), "Saved.");
        const team = choices(await first.get("/settings/members"), "team").get("Support");
        const added = await first.post("/settings/members", { name: "Second", email: "second@only.example", password: "a-long-enough-password", role: "agent", team });
        assert.equal(flash(added), "Second was added.");
        assert.equal(flash(await first.post("/customers/new", { name: "Admin's customer", email: "a@customer.example" })), "Saved.");
        const customerId = choices(await first.get("/tickets/new"), "customerId").get("Admin's customer");
        assert.equal(flash(await first.post("/tickets/new", { subject: "Admin's ticket", customerId, priority: "high" })), "Saved.");

        assert.equal((await second.post("/login", { email: "second@only.example", password: "a-long-enough-password" })).path, "/tickets");
        assert.deepEqual(listed(await second.get("/tickets")), [], "an agent sees their own tickets only");
        assert.equal(flash(await second.post("/customers/new", { name: "Agent's customer", email: "b@customer.example" })), "Saved.");
        const own = choices(await second.get("/tickets/new"), "customerId").get("Agent's customer");
        const list = await second.post("/tickets/new", { subject: "Agent's ticket", customerId: own, priority: "normal" });
        assert.deepEqual(listed(list), ["Agent's ticket"]);
        assert.deepEqual(sorted(listed(await first.get("/tickets"))), ["Admin's ticket", "Agent's ticket"]);
        const href = links(list).get("Agent's ticket");
        assert.ok(href);
        const resolved = await second.post(`/_/ticketDetail/${idOf(href)}/transition/resolve`, { next: href, resolution: "Sorted it out." });
        assert.equal(statusOf(resolved), "Resolved");
        assert.match(mainText(resolved), /Resolve Second/);
        assert.ok(!running.log().includes("panic"), running.log());
      } finally {
        await running.stop();
        rmSync(out, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      }
    },
  );
});
