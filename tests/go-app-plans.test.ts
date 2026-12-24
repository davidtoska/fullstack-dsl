import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { helpdeskApp } from "../examples/apps/helpdesk/app.ts";
import { Browser, choices, compileGoApp, errors, findGo, flash, generateGoApp, listed, startApp, type Page, type RunningApp } from "../examples/apps/helpdesk/harness.ts";

const go = findGo();
const skip = go === undefined ? "Go is not installed" : false;
const sorted = (items: readonly string[]): string[] => [...items].sort((a, b) => a.localeCompare(b, "en"));

describe("a plan that limits rows", { skip }, () => {
  let dir = "";
  let app: RunningApp | undefined;

  after(async () => {
    await app?.stop();
    if (dir !== "") rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  test("the row beyond what the plan allows is refused, for that workspace only", { timeout: 600_000 }, async () => {
    assert.ok(go);
    dir = mkdtempSync(join(tmpdir(), "fullstack-dsl-go-"));
    const tenancy = helpdeskApp.security.tenancy;
    const two = {
      ...helpdeskApp,
      security: {
        ...helpdeskApp.security,
        tenancy: { ...tenancy, plans: (tenancy.plans ?? []).map((plan) => (plan.key === "free" ? { ...plan, limits: { ...plan.limits, maxTickets: 2 } } : plan)) },
      },
    };
    const generated = generateGoApp(two, dir);
    assert.deepEqual(generated.diagnostics.map((d) => d.code), ["GO_PLAN_NOT_SUPPORTED"]);
    app = await startApp(compileGoApp(go, generated.dir, "helpdesk"), join(dir, "helpdesk.db"));

    const open = async (workspace: string, email: string): Promise<{ tab: Browser; customerId: string }> => {
      const tab = new Browser(app!.origin);
      const home = await tab.post("/signup", { workspace, name: "Admin", email, password: "a-long-enough-password" });
      assert.equal(home.path, "/tickets", errors(home).join(" "));
      assert.equal(flash(await tab.post("/customers/new", { name: "A customer", email: "customer@example.com" })), "Saved.");
      const customerId = choices(await tab.get("/tickets/new"), "customerId").get("A customer");
      assert.ok(customerId);
      return { tab, customerId };
    };
    const ticket = (at: { tab: Browser; customerId: string }, subject: string): Promise<Page> =>
      at.tab.post("/tickets/new", { subject, customerId: at.customerId, priority: "normal" });

    const first = await open("First", "admin@first.example");
    assert.equal(flash(await ticket(first, "One")), "Saved.");
    assert.equal(flash(await ticket(first, "Two")), "Saved.");

    // What is counted is said in the plan's own words, and nothing is saved.
    const refused = await ticket(first, "Three");
    assert.equal(refused.status, 422);
    assert.deepEqual(errors(refused), ["The Free plan allows 2 tickets a month."]);
    assert.deepEqual(sorted(listed(await first.tab.get("/tickets"))), ["One", "Two"]);

    // The count is each workspace's own.
    const second = await open("Second", "admin@second.example");
    assert.equal(flash(await ticket(second, "Theirs")), "Saved.");

    // What the plan does not limit is not limited.
    assert.equal(flash(await first.tab.post("/customers/new", { name: "Another customer", email: "another@example.com" })), "Saved.");
    assert.ok(!app.log().includes("panic"), app.log());
  });
});
