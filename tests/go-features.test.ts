import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { crm } from "../examples/apps/crm/app.ts";
import { Browser, choices, compileGoApp, findGo, generateGoApp, links, listed, mainText, startApp, type RunningApp } from "../examples/apps/helpdesk/harness.ts";

/** The CRM of level 3, built and used: the features of the catalogue meet on each other's pages. */

const go = findGo();

test("a contact's page shows the deals, the tasks and the notes about the contact", { skip: go === undefined ? "Go is not installed" : false }, async () => {
  assert.ok(go);
  const dir = mkdtempSync(join(tmpdir(), "fullstack-dsl-features-"));
  let app: RunningApp | undefined;
  try {
    const generated = generateGoApp(crm, dir);
    assert.deepEqual(generated.diagnostics.filter((d) => d.severity !== "info"), []);
    const binary = compileGoApp(go, generated.dir);
    execFileSync(go, ["vet", "./..."], { cwd: generated.dir, env: { ...process.env, GOPROXY: "off", GOTOOLCHAIN: "local" } });
    app = await startApp(binary, join(dir, "crm.db"));
    const tab = new Browser(app.origin);
    const password = "a long enough password";
    assert.equal((await tab.post("/signup", { workspace: "W", name: "Ada", email: "ada@crm.example", password })).path, "/contacts");

    await tab.post("/organizations/new", { name: "Fjord AS" });
    const contactForm = await tab.get("/contacts/new");
    // The dropdown offers names, not keys.
    const organizationId = choices(contactForm, "organizationId").get("Fjord AS");
    assert.ok(organizationId, mainText(contactForm));
        await tab.post("/contacts/new", { name: "Kari Nordmann", organizationId });
    await tab.post("/contacts/new", { name: "Ola Nordmann" });
    const kari = choices(await tab.get("/tasks/new"), "contactId").get("Kari Nordmann");
    assert.ok(kari);
    await tab.post("/deals/new", { title: "Twenty chairs", contactId: kari, value: "1500.00" });
    await tab.post("/tasks/new", { title: "Call back", contactId: kari, dueDate: "2027-01-10" });
    await tab.post("/tasks/new", { title: "Water the plants" });
    await tab.post("/notes/new", { title: "Prefers mornings", contactId: kari });
    assert.deepEqual(listed(await tab.get("/tasks")).sort(), ["Call back", "Water the plants"]);

    const page = await tab.get(`/contacts/${kari}`);
    const seen = mainText(page);
    for (const text of ["Kari Nordmann", "Fjord AS", "Deals", "Twenty chairs", "Tasks", "Call back", "Open", "Notes", "Prefers mornings"]) assert.ok(seen.includes(text), `${text} in ${seen}`);
    assert.ok(!seen.includes("Water the plants") && !/[0-9a-f]{8}-[0-9a-f]{4}-/.test(seen), seen);
    // Each leads to its own page, and the organisation lists those who work there.
    const task = links(page).get("Call back") ?? "";
    assert.match(task, /^\/tasks\//);
    assert.ok(mainText(await tab.get(task)).includes("Kari Nordmann"));
    assert.ok(mainText(await tab.get(links(page).get("Fjord AS") ?? "")).includes("Kari Nordmann"));
    // A deal has tasks of its own.
    const deal = mainText(await tab.get(links(page).get("Twenty chairs") ?? ""));
    assert.match(deal, /1.?500[.,]00/);
    assert.ok(!mainText(await tab.get("/contacts")).includes("Call back"));
    assert.ok(!app.log().includes("panic"), app.log());
  } finally {
    await app?.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
