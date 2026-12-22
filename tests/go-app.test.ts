import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { helpdeskApp } from "../src/examples/helpdesk/app.ts";
import { helpdeskCompact } from "../src/examples/helpdesk/compact.ts";
import {
  Browser,
  buttons,
  choices,
  compileGoApp,
  errors,
  findGo,
  flash,
  formAction,
  formValues,
  generateGoApp,
  hidden,
  isDisabled,
  links,
  listed,
  mainText,
  startApp,
  tableRows,
  type Page,
  type RunningApp,
} from "../src/examples/helpdesk/harness.ts";
import { loadDemoData, seedDemo, signIn, type DemoUser } from "../src/examples/helpdesk/seed.ts";
import { invoicingApp } from "../src/examples/invoicing/app.ts";

/**
 * The generated Go application, built and run for real.
 *
 * Everything here goes through the front door: the application is generated
 * from the helpdesk specification, compiled with the Go toolchain, started on
 * a fresh database, filled with the demo data through its own pages, and then
 * used over HTTP as each kind of user. What is asserted is what those users
 * see and what the application lets them do.
 *
 * All of it is done twice: once for the helpdesk written by hand, and once
 * for the same helpdesk written in the compact form. The two are separate
 * applications, each built and started on a database of its own, and they
 * must behave alike to the last assertion.
 *
 * Skipped when Go is not installed.
 */

const go = findGo();
const skip = go === undefined ? "Go is not installed" : false;

const data = loadDemoData();
const [nordlys, fjord] = data.workspaces;
assert.ok(nordlys && fjord, "the demo data holds two workspaces");

const INGRID = "ingrid@nordlys.example"; // administrator
const MARIUS = "marius@nordlys.example"; // team lead, Technical
const SARA = "sara@nordlys.example"; // agent, Technical
const JONAS = "jonas@nordlys.example"; // agent, Billing
const KARI = "kari@nordlys.example"; // viewer, no team
const OLA = "ola@fjordsykkel.example"; // administrator of the other workspace
const EMMA = "emma@fjordsykkel.example"; // agent in the other workspace

const METER = "Smart meter shows no readings"; // Sara's, open
const CONNECTION = "Request for a second connection point"; // Sara's, waiting on the customer
const OUTAGE = "Planned outage: who is affected?"; // Marius', resolved
const TAMPERING = "Suspected tampering with the meter cabinet"; // Marius', confidential
const TWICE = "Invoice charged twice in November"; // Jonas', closed
const ADDRESS = "Change of invoice address"; // Jonas', open
const BRAKES = "Brakes squeal after service"; // the other workspace's

const SEEDED = new Set([METER, CONNECTION, OUTAGE, TAMPERING, TWICE, ADDRESS, BRAKES]);

const sorted = (items: readonly string[]): string[] => [...items].sort((a, b) => a.localeCompare(b, "en"));
/** The seeded tickets on a list page, leaving out what other tests created. */
const seeded = (page: Page): string[] => listed(page).filter((subject) => SEEDED.has(subject));
const idOf = (href: string): string => href.split("?")[0]?.split("/").pop() ?? "";
/** The status badge next to a record's title. */
const statusOf = (page: Page): string => /<div class="title">[\s\S]*?<span class="badge[^"]*">([^<]*)<\/span>/.exec(page.html)?.[1] ?? "";

const written = [
  { title: "the generated Go application", spec: helpdeskApp },
  { title: "the same application, generated from the compact form", spec: helpdeskCompact },
];

for (const { title, spec } of written) describe(title, { skip }, () => {
  let dir = "";
  let database = "";
  let app: RunningApp;
  const tabs = new Map<string, Browser>();
  const users = new Map<string, DemoUser>(data.workspaces.flatMap((w) => [w.admin, ...w.members]).map((u) => [u.email, u]));

  /** The browser tab of a demo user, signed in on first use. */
  const as = async (email: string): Promise<Browser> => {
    const open = tabs.get(email);
    if (open !== undefined) return open;
    const user = users.get(email);
    assert.ok(user, `${email} is a demo user`);
    const tab = await signIn(app.origin, user);
    tabs.set(email, tab);
    return tab;
  };
  /** Where a ticket lives, as found in the list of someone who can see it. */
  const ticketHref = async (email: string, subject: string): Promise<string> => {
    const href = links(await (await as(email)).get("/tickets")).get(subject);
    assert.ok(href, `${email} has "${subject}" in their list`);
    return href;
  };
  const customerHref = async (email: string, name: string): Promise<string> => {
    const href = links(await (await as(email)).get("/customers")).get(name);
    assert.ok(href, `${email} has "${name}" in their list`);
    return href;
  };
  /** Creates a ticket as a user and returns where it lives. */
  const newTicket = async (email: string, subject: string, customer: string, more: Record<string, string> = {}): Promise<string> => {
    const tab = await as(email);
    const customerId = choices(await tab.get("/tickets/new"), "customerId").get(customer);
    assert.ok(customerId, `${email} can choose ${customer}`);
    const list = await tab.post("/tickets/new", { subject, customerId, priority: "normal", ...more });
    assert.equal(list.status, 200, errors(list).join(" "));
    assert.equal(flash(list), "Saved.");
    const href = links(list).get(subject);
    assert.ok(href, `"${subject}" is listed after saving`);
    return href;
  };
  /** One row of the members page: where its form posts and what it holds now. */
  const member = (page: Page, email: string): { action: string; role: string; team: string } => {
    const row = [...page.html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((m) => m[1] ?? "").find((r) => r.includes(`>${email}<`));
    assert.ok(row, `${email} is on the members page`);
    const selected = (name: string): string =>
      /value="([^"]*)" selected/.exec(new RegExp(`<select[^>]*name="${name}"[^>]*>([\\s\\S]*?)</select>`).exec(row)?.[1] ?? "")?.[1] ?? "";
    return { action: /action="([^"]+)"/.exec(row)?.[1] ?? "", role: selected("role"), team: selected("team") };
  };

  before(
    async () => {
      assert.ok(go);
      dir = mkdtempSync(join(tmpdir(), "fullstack-dsl-go-"));
      const generated = generateGoApp(spec, dir);
      assert.deepEqual(generated.diagnostics, [], "the helpdesk uses nothing the Go target cannot build");
      const binary = compileGoApp(go, generated.dir, "helpdesk");
      database = join(dir, "helpdesk.db");
      app = await startApp(binary, database);
      await seedDemo(app.origin, data);
    },
    { timeout: 600_000 },
  );

  after(async () => {
    await app?.stop();
    if (dir !== "") rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  // -------------------------------------------------------------------------
  // Who sees what
  // -------------------------------------------------------------------------

  test("each role sees the records its scopes allow, and no others", async () => {
    const everyCustomer = ["Bakeriet Brød & Co", "Havgapet Camping", "Solsiden Borettslag", "Verkstedet Nilsen"];
    const expected: Record<string, { tickets: string[]; customers: string[] }> = {
      // administrator: everything in the workspace, the confidential ticket included
      [INGRID]: { tickets: [METER, CONNECTION, OUTAGE, TAMPERING, TWICE, ADDRESS], customers: everyCustomer },
      // lead: tickets of the own team (the confidential one is their own); every customer
      [MARIUS]: { tickets: [METER, CONNECTION, OUTAGE, TAMPERING], customers: everyCustomer },
      // agent: own tickets; customers of the own team
      [SARA]: { tickets: [METER, CONNECTION], customers: ["Bakeriet Brød & Co", "Havgapet Camping", "Solsiden Borettslag"] },
      [JONAS]: { tickets: [TWICE, ADDRESS], customers: ["Verkstedet Nilsen"] },
      // viewer: every ticket except the confidential one, which is for its owner and administrators
      [KARI]: { tickets: [METER, CONNECTION, OUTAGE, TWICE, ADDRESS], customers: everyCustomer },
    };
    for (const [email, sees] of Object.entries(expected)) {
      const tab = await as(email);
      assert.deepEqual(sorted(seeded(await tab.get("/tickets"))), sorted(sees.tickets), `tickets of ${email}`);
      assert.deepEqual(sorted(listed(await tab.get("/customers"))), sorted(sees.customers), `customers of ${email}`);
    }
  });

  test("a record outside one's scope does not exist, whichever way it is asked for", async () => {
    const meter = await ticketHref(SARA, METER);
    const jonas = await as(JONAS);

    for (const page of [await jonas.get(meter), await jonas.get(`${meter}/edit`)]) {
      assert.equal(page.status, 404);
      assert.ok(!page.html.includes(METER), "nothing about the record leaks into the error page");
    }
    // Changing it blind does not work either.
    assert.equal((await jonas.post(`${meter}/edit`, { subject: "Taken over", customerId: "x", priority: "low" })).status, 404);
    assert.equal((await jonas.post(`/_/ticketDetail/${idOf(meter)}/transition/awaitCustomer`, { next: "/tickets" })).status, 404);
    const still = await (await as(SARA)).get(meter);
    assert.equal(statusOf(still), "Open");
    assert.ok(mainText(still).includes(METER));

    // The confidential ticket: visible to its owner and the administrator, absent for everyone else.
    const tampering = await ticketHref(MARIUS, TAMPERING);
    assert.equal((await (await as(INGRID)).get(tampering)).status, 200);
    assert.equal((await (await as(KARI)).get(tampering)).status, 404);
    assert.equal((await (await as(SARA)).get(tampering)).status, 404);
  });

  test("another workspace is out of reach", async () => {
    const ola = await as(OLA);
    assert.deepEqual(listed(await ola.get("/tickets")), [BRAKES]);
    assert.deepEqual(listed(await ola.get("/customers")), ["Per Strand"]);
    assert.deepEqual(listed(await ola.get("/teams")), ["Workshop"]);
    assert.deepEqual(sorted(tableRows(await ola.get("/settings/members")).map((row) => row[1] ?? "")), [EMMA, OLA]);

    // Being administrator of one workspace opens nothing in another.
    const meter = await ticketHref(SARA, METER);
    assert.equal((await ola.get(meter)).status, 404);
    assert.equal((await ola.post(`/_/ticketDetail/${idOf(meter)}/transition/resolve`, { resolution: "Not yours to resolve." })).status, 404);

    // A reference to another workspace's record is not a valid choice.
    const form = await ola.get("/tickets/new");
    assert.deepEqual([...choices(form, "customerId").keys()], ["Choose…", "Per Strand"]);
    const foreignCustomer = choices(await (await as(INGRID)).get("/tickets/new"), "customerId").get("Verkstedet Nilsen");
    assert.ok(foreignCustomer);
    const refused = await ola.post("/tickets/new", { subject: "Reaching across", customerId: foreignCustomer, priority: "normal" });
    assert.equal(refused.status, 422);
    assert.deepEqual(errors(refused), ["Choose one of the options."]);
    assert.deepEqual(listed(await ola.get("/tickets")), [BRAKES]);

    // Nor can its members be managed from outside.
    const sara = member(await (await as(INGRID)).get("/settings/members"), SARA);
    await ola.post(sara.action, { role: "viewer", team: "", disabled: "1" });
    const after = member(await (await as(INGRID)).get("/settings/members"), SARA);
    assert.deepEqual(after, sara);
    assert.equal((await (await as(SARA)).get("/tickets")).status, 200);

    // What must be unique is unique per workspace, not across them.
    const reused = await ola.post("/customers/new", { name: "Bakeriet Brød & Co", email: "post@brodogco.example" });
    assert.equal(flash(reused), "Saved.");
    assert.deepEqual(sorted(listed(reused)), ["Bakeriet Brød & Co", "Per Strand"]);
  });

  test("pages offer only what the user may do, and the server agrees", async () => {
    const meter = await ticketHref(SARA, METER);

    // The viewer reads; nothing on the page invites more, and asking anyway is refused.
    const kari = await as(KARI);
    assert.deepEqual(buttons(await kari.get("/tickets")), ["Apply"]);
    assert.deepEqual(buttons(await kari.get(meter)), []);
    assert.equal((await kari.get("/tickets/new")).status, 403);
    assert.equal((await kari.get(`${meter}/edit`)).status, 403);
    assert.equal((await kari.post(`/_/ticketDetail/${idOf(meter)}/transition/resolve`, { resolution: "Viewer was here." })).status, 403);
    assert.equal(statusOf(await kari.get(meter)), "Open");

    // The agent works on their own ticket, but closing is for leads.
    assert.deepEqual(buttons(await (await as(SARA)).get(meter)), ["Edit", "Wait for customer", "Resolve"]);
    const outage = await ticketHref(MARIUS, OUTAGE);
    assert.deepEqual(buttons(await (await as(MARIUS)).get(outage)), ["Edit", "Reopen", "Close"]);

    // Teams and members are the administrator's.
    assert.ok(buttons(await (await as(INGRID)).get("/teams")).includes("New team"));
    // The compact form gives every list of an entity with searchable fields a search box, and with it
    // a button to apply it. Written by hand, the list of teams was left without one.
    assert.deepEqual(buttons(await (await as(MARIUS)).get("/teams")), spec === helpdeskCompact ? ["Apply"] : []);
    assert.equal((await (await as(MARIUS)).get("/teams/new")).status, 403);
    assert.equal((await (await as(MARIUS)).post("/teams/new", { name: "Shadow team" })).status, 403);
    assert.ok(links(await (await as(INGRID)).get("/tickets")).has("Members"));
    assert.ok(!links(await (await as(MARIUS)).get("/tickets")).has("Members"));
    assert.equal((await (await as(MARIUS)).get("/settings/members")).status, 403);
    assert.equal((await (await as(MARIUS)).post("/settings/members", { name: "X", email: "x@nordlys.example", password: "long-enough-password", role: "admin" })).status, 403);
  });

  // -------------------------------------------------------------------------
  // Working with records
  // -------------------------------------------------------------------------

  test("a ticket moves through its states: inputs, reasons, locked fields, and who may close", async () => {
    const sara = await as(SARA);
    const href = await newTicket(SARA, "Display flickers in cold weather", "Havgapet Camping");
    const transition = (name: string): string => `/_/ticketDetail/${idOf(href)}/transition/${name}`;
    assert.equal(formAction(await sara.get(href), "/transition/resolve"), transition("resolve"));

    // Resolving asks how; the answer is validated like any other field.
    let page = await sara.post(transition("resolve"), { next: href });
    assert.equal(flash(page), "How was it resolved? This field is required.");
    page = await sara.post(transition("resolve"), { next: href, resolution: "ok" });
    assert.equal(flash(page), "How was it resolved? Must be at least 5 characters.");
    assert.equal(statusOf(page), "Open");

    page = await sara.post(transition("resolve"), { next: href, resolution: "Replaced the display unit." });
    assert.equal(flash(page), "Done: Resolve.");
    assert.equal(statusOf(page), "Resolved");
    assert.match(mainText(page), /Resolution Replaced the display unit\./);
    assert.deepEqual(buttons(page), ["Edit", "Reopen"], "an agent is not offered Close");
    assert.equal((await sara.post(transition("close"), { next: href })).status, 403);

    // While resolved, customer and priority are locked: shown, but not changeable.
    const form = await sara.get(`${href}/edit`);
    assert.ok(isDisabled(form, "priority") && isDisabled(form, "customerId"));
    assert.ok(!isDisabled(form, "subject"));
    page = await sara.post(`${href}/edit`, { ...formValues(form), subject: "Display flickers below -10 °C", priority: "urgent" });
    assert.equal(flash(page), "Saved.");
    page = await sara.get(href);
    assert.match(mainText(page), /Display flickers below -10 °C/);
    assert.match(mainText(page), /Priority Normal/, "the locked field kept its value");

    // Reopening needs a reason, and takes the resolution away again.
    page = await sara.post(transition("reopen"), { next: href });
    assert.equal(flash(page), "A reason is required.");
    assert.equal(statusOf(page), "Resolved");
    page = await sara.post(transition("reopen"), { next: href, reason: "The customer reports it happened again." });
    assert.equal(statusOf(page), "Open");
    assert.ok(!mainText(page).includes("Replaced the display unit.") || /History[\s\S]*Replaced the display unit\./.test(mainText(page)));
    assert.match(mainText(page), /Reopen Sara Nilsen The customer reports it happened again\./, "the history shows who, what and why");

    // A transition that does not start from the current state is refused, also when posted by hand.
    page = await sara.post(transition("reopen"), { next: href, reason: "Twice." });
    assert.equal(flash(page), "This is no longer possible: the record has changed state.");

    // The lead of the team closes it. Closed is final: nothing is offered, nothing is accepted.
    await sara.post(transition("resolve"), { next: href, resolution: "Replaced the unit and the gasket." });
    const marius = await as(MARIUS);
    page = await marius.post(transition("close"), { next: href });
    assert.equal(flash(page), "Done: Close.");
    assert.equal(statusOf(page), "Closed");
    assert.deepEqual(buttons(page), []);
    assert.deepEqual(buttons(await sara.get(href)), []);
    const locked = await sara.get(`${href}/edit`);
    assert.equal(locked.status, 409);
    assert.match(mainText(locked), /This can no longer be changed\./);
    assert.equal((await sara.post(`${href}/edit`, { subject: "Changed after closing", customerId: "x" })).status, 409);
    assert.equal(flash(await marius.post(transition("reopen"), { next: href, reason: "Too late." })), "This is no longer possible: the record has changed state.");
    assert.match(mainText(await sara.get(href)), /Display flickers below -10 °C/);
  });

  test("what the form does not offer cannot be set by posting it anyway", async () => {
    const billing = choices(await (await as(INGRID)).get("/settings/members"), "team").get("Billing");
    assert.ok(billing);
    const href = await newTicket(SARA, "Meter cabinet key missing", "Bakeriet Brød & Co", {
      status: "closed",
      ownerId: users.get(JONAS)?.email ?? "",
      teamId: billing,
      tenantId: "00000000-0000-7000-8000-000000000000",
      resolution: "Injected",
      resolvedAt: "2020-01-01T00:00:00.000Z",
      version: "40",
    });
    const page = await (await as(SARA)).get(href);
    assert.equal(statusOf(page), "Open");
    assert.match(mainText(page), /Team Technical/, "the team comes from who created it, not from the request");
    assert.ok(!mainText(page).includes("Injected"));
    assert.match(mainText(page), /Created Sara Nilsen/);
    assert.ok(!listed(await (await as(JONAS)).get("/tickets")).includes("Meter cabinet key missing"));
  });

  test("saving over someone else's change is refused, and nothing is lost", async () => {
    const href = await newTicket(SARA, "Two people, one ticket", "Havgapet Camping", { description: "First draft." });
    const sara = await as(SARA);
    const marius = await as(MARIUS);
    const hers = await sara.get(`${href}/edit`);
    const his = await marius.get(`${href}/edit`);
    assert.equal(hidden(hers, "version"), hidden(his, "version"));

    assert.equal(flash(await sara.post(`${href}/edit`, { ...formValues(hers), description: "Sara's careful description." })), "Saved.");

    const refused = await marius.post(`${href}/edit`, { ...formValues(his), description: "Marius' quick note." });
    assert.equal(refused.status, 422);
    assert.deepEqual(errors(refused), ["Someone else changed this while you were working. Check your changes and save again."]);
    assert.equal(formValues(refused)["description"], "Marius' quick note.", "what he typed is still in the form");
    assert.match(mainText(await sara.get(href)), /Sara's careful description\./);

    // Having seen the conflict, he can decide to save after all.
    assert.notEqual(hidden(refused, "version"), hidden(his, "version"));
    assert.equal(flash(await marius.post(`${href}/edit`, formValues(refused))), "Saved.");
    const final = mainText(await sara.get(href));
    assert.match(final, /Marius' quick note\./);
    assert.match(final, /Changed Marius Lund Description: Sara's careful description\. → Marius' quick note\./);
  });

  test("forms validate what is typed, and the database has the last word", async () => {
    const sara = await as(SARA);

    let page = await sara.post("/customers/new", {});
    assert.equal(page.status, 422);
    assert.deepEqual(errors(page), ["This field is required.", "This field is required."]);

    page = await sara.post("/customers/new", { name: "N".repeat(200), email: "not-an-address" });
    assert.equal(page.status, 422);
    assert.deepEqual(errors(page), ["Must be at most 120 characters.", "Enter a valid email address."]);
    assert.equal(formValues(page)["email"], "not-an-address", "the form keeps what was typed");

    // Uniqueness is the database's to judge; its refusal comes back as a message on the field.
    page = await sara.post("/customers/new", { name: "A second bakery", email: "post@brodogco.example" });
    assert.equal(page.status, 422);
    assert.deepEqual(errors(page), ["This value is already in use."]);

    const customerId = choices(await sara.get("/tickets/new"), "customerId").get("Havgapet Camping");
    page = await sara.post("/tickets/new", { subject: "Bad input", customerId, priority: "whenever", dueDate: "2026-13-45" });
    assert.equal(page.status, 422);
    assert.deepEqual(errors(page), ["Choose one of the options.", "Enter a valid date."]);
    assert.ok(!listed(await sara.get("/tickets")).includes("Bad input"));

    // Markup in user input is shown as text, never interpreted.
    const href = await newTicket(SARA, `<script>alert("x")</script> & "quotes"`, "Havgapet Camping", { description: "<img src=x onerror=alert(1)>" });
    page = await sara.get(href);
    assert.ok(!page.html.includes("<script>") && !page.html.includes("<img"));
    assert.match(mainText(page), /<script>alert\("x"\)<\/script> & "quotes"/);
  });

  test("money is entered as an amount, stored exactly, and shown with its currency", async () => {
    const sara = await as(SARA);
    const fee = (page: Page): string => /Monthly fee ([^A-Z]*[A-Z]{3})/.exec(mainText(page))?.[1] ?? "";
    assert.equal(fee(await sara.get(await customerHref(SARA, "Havgapet Camping"))), "4,250.50 NOK", "from the demo data");

    const form = await sara.get("/customers/new");
    assert.deepEqual([...choices(form, "monthlyFee.currency").keys()], ["NOK", "EUR"]);
    const base = { name: "Kraftlaget Elvebakken", email: "post@elvebakken.example" };
    for (const [amount, currency, message] of [
      ["a lot", "NOK", "Enter a number."],
      ["-5", "NOK", "Must be at least 0.00."],
      ["10.999", "NOK", "At most 2 decimals."],
      ["10", "USD", "Choose one of the options."],
    ] as const) {
      const refused = await sara.post("/customers/new", { ...base, monthlyFee: amount, "monthlyFee.currency": currency });
      assert.equal(refused.status, 422);
      assert.deepEqual(errors(refused), [message], `${amount} ${currency}`);
    }

    // 0.1 + 0.2 is not 0.30000000000000004 here: amounts are whole minor units.
    assert.equal(flash(await sara.post("/customers/new", { ...base, monthlyFee: "1234567.30", "monthlyFee.currency": "EUR" })), "Saved.");
    const href = await customerHref(SARA, base.name);
    assert.equal(fee(await sara.get(href)), "1,234,567.30 EUR");
    const edit = await sara.get(`${href}/edit`);
    assert.equal(formValues(edit)["monthlyFee"], "1234567.30");
    assert.equal(formValues(edit)["monthlyFee.currency"], "EUR");

    // Leaving it empty clears it; the page then shows a dash rather than a zero.
    assert.equal(flash(await sara.post(`${href}/edit`, { ...formValues(edit), monthlyFee: "" })), "Saved.");
    assert.equal(fee(await sara.get(href)), "");
    assert.match(mainText(await sara.get(href)), /Monthly fee —/);
  });

  test("lists can be searched, filtered, and sorted, within what the user may see", async () => {
    const ingrid = await as(INGRID);
    assert.deepEqual(listed(await ingrid.get("/tickets?q=invoice")).sort(), [ADDRESS, TWICE]);
    assert.deepEqual(seeded(await ingrid.get("/tickets?f.status=closed")), [TWICE]);
    assert.deepEqual(seeded(await ingrid.get("/tickets?f.priority=urgent")), [TAMPERING]);
    assert.deepEqual(seeded(await ingrid.get("/tickets?f.status=open&f.priority=low")), [ADDRESS]);
    const customer = choices(await ingrid.get("/tickets"), "f.customerId").get("Solsiden Borettslag");
    assert.ok(customer);
    assert.deepEqual(sorted(seeded(await ingrid.get(`/tickets?f.customerId=${customer}`))), sorted([OUTAGE, TAMPERING]));
    const bySubject = listed(await ingrid.get("/tickets?sort=subject&dir=asc"));
    assert.ok(bySubject.length >= 6);
    assert.deepEqual(bySubject, sorted(bySubject));
    assert.deepEqual(listed(await ingrid.get("/tickets?sort=subject&dir=desc")), [...bySubject].reverse());

    // Searching does not widen what is visible.
    assert.deepEqual(listed(await (await as(SARA)).get("/tickets?q=invoice")), []);
    assert.deepEqual(listed(await (await as(KARI)).get("/tickets?q=tampering")), []);
    // What is typed into the search box is text to look for, nothing more.
    for (const q of ["' OR 1=1 --", "%", "_", "\\"]) {
      const found = await ingrid.get(`/tickets?q=${encodeURIComponent(q)}`);
      assert.equal(found.status, 200, q);
      assert.deepEqual(seeded(found), [], q);
    }
    // Unknown filters and sort keys are ignored rather than trusted.
    assert.equal((await ingrid.get("/tickets?sort=password_hash&f.ownerId=x&page=-3")).status, 200);
  });

  test("customers are archived and restored; teams in use cannot be deleted", async () => {
    const sara = await as(SARA);
    assert.equal(flash(await sara.post("/customers/new", { name: "Short-lived Customer", email: "short@lived.example" })), "Saved.");
    const href = await customerHref(SARA, "Short-lived Customer");
    const archive = formAction(await sara.get(href), "/archive");
    assert.ok(archive);

    // An agent of another team cannot see it, so cannot archive it; a viewer sees it but is not offered to.
    assert.equal((await (await as(JONAS)).post(archive, {})).status, 404);
    const kari = await as(KARI);
    assert.equal(formAction(await kari.get(href), "/archive"), undefined);
    assert.equal((await kari.post(archive, {})).status, 403);

    assert.equal(flash(await sara.post(archive, { next: "/customers" })), "Archived.");
    assert.ok(!listed(await sara.get("/customers")).includes("Short-lived Customer"));
    assert.ok(listed(await sara.get("/customers?archived=1")).includes("Short-lived Customer"));

    // The team's lead may write the team's customers, so can restore it.
    const marius = await as(MARIUS);
    const restore = formAction(await marius.get(href), "/restore");
    assert.ok(restore);
    assert.equal(flash(await marius.post(restore, { next: "/customers" })), "Restored.");
    assert.ok(listed(await sara.get("/customers")).includes("Short-lived Customer"));

    // Teams: an unused one goes; one that records refer to stays, with an explanation.
    const ingrid = await as(INGRID);
    await ingrid.post("/teams/new", { name: "Night shift" });
    const night = links(await ingrid.get("/teams")).get("Night shift");
    const technical = links(await ingrid.get("/teams")).get("Technical");
    assert.ok(night && technical);
    const removeNight = formAction(await ingrid.get(night), "/delete");
    const removeTechnical = formAction(await ingrid.get(technical), "/delete");
    assert.ok(removeNight && removeTechnical);
    assert.equal(flash(await ingrid.post(removeNight, { next: night, after: "/teams" })), "Deleted.");
    assert.equal(flash(await ingrid.post(removeTechnical, { next: "/teams", after: "/teams" })), "This cannot be deleted because other records refer to it.");
    assert.deepEqual(listed(await ingrid.get("/teams")), ["Billing", "Technical"]);
  });

  // -------------------------------------------------------------------------
  // Accounts
  // -------------------------------------------------------------------------

  test("signing in, signing out, and where a guest is sent", async () => {
    const sara = users.get(SARA);
    assert.ok(sara);

    // A guest is sent to sign in, and from there to the page they asked for.
    const guest = new Browser(app.origin);
    const asked = await guest.get("/customers");
    assert.equal(asked.path, "/login?next=%2Fcustomers");
    assert.deepEqual(buttons(asked), ["Sign in"]);
    const landed = await guest.post("/login", { email: sara.email, password: sara.password, next: hidden(asked, "next") });
    assert.equal(landed.path, "/customers");

    // Never to another site, whatever the link said.
    for (const next of ["https://evil.example/", "//evil.example/", "/\\evil.example"]) {
      const tab = new Browser(app.origin);
      assert.equal((await tab.post("/login", { email: sara.email, password: sara.password, next })).path, "/tickets");
    }

    // A wrong password and an unknown address are answered alike.
    const wrong = await new Browser(app.origin).post("/login", { email: sara.email, password: "not-the-password" });
    const unknown = await new Browser(app.origin).post("/login", { email: "nobody@nordlys.example", password: "not-the-password" });
    assert.equal(wrong.status, 401);
    assert.equal(unknown.status, 401);
    assert.deepEqual(errors(wrong), ["Wrong email or password."]);
    assert.deepEqual(errors(unknown), errors(wrong));

    // The session cookie is not readable by script and not sent along with cross-site requests.
    const response = await fetch(new URL("/login", app.origin), {
      method: "POST",
      redirect: "manual",
      body: new URLSearchParams({ email: sara.email, password: sara.password }),
    });
    const cookie = response.headers.getSetCookie().find((line) => line.startsWith("helpdesk_session="));
    assert.ok(cookie);
    assert.match(cookie, /; HttpOnly/);
    assert.match(cookie, /; SameSite=Lax/);
    assert.match(response.headers.get("content-security-policy") ?? "", /default-src 'none'/);

    // Signing out ends the session on the server, not just in the browser.
    const session = guest.cookie("helpdesk_session");
    assert.ok(session);
    assert.equal((await guest.post("/logout")).path, "/login");
    const replayed = await fetch(new URL("/tickets", app.origin), { redirect: "manual", headers: { cookie: `helpdesk_session=${session}` } });
    assert.equal(replayed.status, 303);
    assert.equal(replayed.headers.get("location"), "/login?next=%2Ftickets");
  });

  test("a request another site makes the browser send is rejected", async () => {
    const sara = await as(SARA);
    const before = listed(await sara.get("/customers"));
    for (const headers of [{ "sec-fetch-site": "cross-site" }, { origin: "https://evil.example" }]) {
      const page = await sara.post("/customers/new", { name: "Planted by another site", email: "planted@evil.example" }, headers);
      assert.equal(page.status, 403);
    }
    assert.deepEqual(listed(await sara.get("/customers")), before);
  });

  test("repeated failed sign-ins are slowed down", async () => {
    const attempt = (): Promise<Page> => new Browser(app.origin).post("/login", { email: "guessing@nordlys.example", password: "guess-guess-guess" });
    for (let i = 0; i < 8; i++) assert.equal((await attempt()).status, 401);
    const throttled = await attempt();
    assert.equal(throttled.status, 429);
    assert.deepEqual(errors(throttled), ["Too many attempts. Wait a few minutes and try again."]);
    // Other accounts are not affected.
    assert.equal((await (await as(SARA)).get("/tickets")).status, 200);
  });

  test("creating a workspace: the password policy applies and an address belongs to one account", async () => {
    const tab = new Browser(app.origin);
    let page = await tab.post("/signup", { workspace: "Tiny", name: "Tia", email: "tia@tiny.example", password: "short" });
    assert.equal(page.status, 422);
    assert.deepEqual(errors(page), ["Must be at least 10 characters."]);

    page = await tab.post("/signup", { workspace: "Copycat", name: "Not Sara", email: SARA, password: "a-long-enough-password" });
    assert.equal(page.status, 422);
    assert.deepEqual(errors(page), ["This email address is already registered."]);

    // A new workspace starts empty, with its creator as administrator.
    page = await tab.post("/signup", { workspace: "Tiny", name: "Tia", email: "tia@tiny.example", password: "a-long-enough-password" });
    assert.equal(page.path, "/tickets");
    assert.equal(flash(page), "Welcome to Tiny.");
    assert.deepEqual(listed(page), []);
    assert.match(mainText(page), /No tickets/);
    assert.ok(links(page).has("Members"));
  });

  test("the administrator manages members: roles take effect at once, blocking ends sessions, the plan caps seats", async () => {
    const ola = await as(OLA);
    const emma = await as(EMMA);
    assert.ok(buttons(await emma.get("/tickets")).includes("New ticket"));

    // A changed role applies to the next request; no need to sign in again.
    let row = member(await ola.get("/settings/members"), EMMA);
    assert.equal(row.role, "agent");
    await ola.post(row.action, { role: "viewer", team: row.team });
    assert.ok(!buttons(await emma.get("/tickets")).includes("New ticket"));
    assert.equal((await emma.get("/tickets/new")).status, 403);
    await ola.post(row.action, { role: "agent", team: row.team });
    assert.ok(buttons(await emma.get("/tickets")).includes("New ticket"));

    // Blocking a member ends their sessions and keeps them out.
    await ola.post(row.action, { role: "agent", team: row.team, disabled: "1" });
    assert.match((await emma.get("/tickets")).path, /^\/login/);
    const user = users.get(EMMA);
    assert.ok(user);
    const refused = await new Browser(app.origin).post("/login", { email: user.email, password: user.password });
    assert.deepEqual(errors(refused), ["Wrong email or password."]);
    await ola.post(row.action, { role: "agent", team: row.team });
    tabs.delete(EMMA);
    assert.deepEqual(listed(await (await as(EMMA)).get("/tickets")), [BRAKES], "her records waited for her");

    // An administrator cannot lock themselves out.
    const own = /action="(\/settings\/members\/[^"]+)"/.exec((await ola.get("/settings/members")).html);
    assert.ok(own);
    row = member(await ola.get("/settings/members"), EMMA);
    assert.equal(own[1], row.action, "the only form on the page is the other member's");

    // The free plan has five seats, and the first workspace uses all of them.
    const ingrid = await as(INGRID);
    const full = await ingrid.get("/settings/members");
    assert.match(mainText(full), /5 of 5 members/);
    assert.match(mainText(full), /All 5 seats of the Free plan are in use\./);
    await ingrid.post("/settings/members", { name: "One Too Many", email: "sixth@nordlys.example", password: "a-long-enough-password", role: "agent", team: "" });
    assert.equal(tableRows(await ingrid.get("/settings/members")).length, 5);
    assert.equal((await new Browser(app.origin).post("/login", { email: "sixth@nordlys.example", password: "a-long-enough-password" })).status, 401);
  });

  // -------------------------------------------------------------------------
  // Behind the pages
  // -------------------------------------------------------------------------

  test("in the database: every row belongs to its workspace, secrets are not stored, the audit log only grows", async () => {
    const tab = await as(SARA);
    const db = new DatabaseSync(database);
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      const count = (sql: string, ...args: string[]): number => Number((db.prepare(sql).get(...args) as { n: number }).n);

      // Everything was entered through the pages; none of it ended up in the wrong workspace.
      assert.equal(count(`SELECT count(*) AS n FROM sys_tenants`), 3);
      assert.ok(count(`SELECT count(*) AS n FROM tickets`) >= 7);
      assert.equal(count(`SELECT count(*) AS n FROM tickets t JOIN sys_users u ON u.id = t.owner_id WHERE u.tenant_id <> t.tenant_id`), 0);
      assert.equal(count(`SELECT count(*) AS n FROM tickets t JOIN customers c ON c.id = t.customer_id WHERE c.tenant_id <> t.tenant_id`), 0);
      assert.equal(count(`SELECT count(*) AS n FROM customers c JOIN sys_users u ON u.id = c.owner_id WHERE u.tenant_id <> c.tenant_id`), 0);
      assert.equal(count(`SELECT count(*) AS n FROM sys_audit_log l JOIN sys_users u ON u.id = l.actor_id WHERE u.tenant_id <> l.tenant_id`), 0);
      // The database itself refuses a reference across workspaces.
      assert.throws(
        () => db.exec(`UPDATE tickets SET customer_id = (SELECT c.id FROM customers c WHERE c.tenant_id <> tickets.tenant_id LIMIT 1) WHERE subject = '${BRAKES}'`),
        /FOREIGN KEY/,
      );

      // Passwords are stored as salted, stretched hashes; sessions as a digest of the cookie.
      const hashes = (db.prepare(`SELECT password_hash FROM sys_users`).all() as { password_hash: string }[]).map((r) => r.password_hash);
      for (const hash of hashes) assert.match(hash, /^pbkdf2-sha256\$600000\$[A-Za-z0-9+/_=-]+\$[A-Za-z0-9+/_=-]+$/);
      assert.equal(new Set(hashes).size, hashes.length);
      const everything = readFileSync(database).toString("latin1");
      for (const user of users.values()) assert.ok(!everything.includes(user.password), "no password is in the database file");
      const session = tab.cookie("helpdesk_session");
      assert.ok(session);
      assert.ok(count(`SELECT count(*) AS n FROM sys_sessions`) > 0);
      assert.equal(count(`SELECT count(*) AS n FROM sys_sessions WHERE id = ?`, session), 0);

      // Every change to a ticket left a trace, and a trace cannot be rewritten.
      assert.ok(count(`SELECT count(*) AS n FROM sys_audit_log WHERE entity = 'Ticket' AND action = 'reopen' AND reason <> ''`) >= 1);
      assert.equal(count(`SELECT count(*) AS n FROM tickets t WHERE NOT EXISTS (SELECT 1 FROM sys_audit_log l WHERE l.entity = 'Ticket' AND l.entity_id = t.id AND l.action = 'create')`), 0);
      assert.throws(() => db.exec(`UPDATE sys_audit_log SET actor_id = NULL`), /append-only/);
    } finally {
      db.close();
    }
  });
});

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
    assert.deepEqual(generated.diagnostics, []);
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
