import { readFileSync } from "node:fs";
import { Browser, choices, errors, formAction, links, mainText, type FormFields, type Page } from "./harness.ts";

/**
 * Fills a running helpdesk with demo data, through the application's own
 * pages: every workspace is signed up for, every member added by its
 * administrator, every customer and ticket entered by the person who owns it.
 * Nothing is written to the database behind the application's back, so what
 * ends up in it is exactly what its access rules allowed.
 */

export interface DemoUser {
  readonly name: string;
  readonly email: string;
  readonly password: string;
  readonly role?: string;
  readonly team?: string;
}

export interface DemoWorkspace {
  readonly name: string;
  readonly admin: DemoUser;
  readonly teams: readonly { readonly name: string; readonly description?: string }[];
  readonly members: readonly DemoUser[];
  readonly customers: readonly (Readonly<Record<string, string>> & { readonly by: string; readonly name: string })[];
  readonly tickets: readonly {
    readonly by: string;
    readonly subject: string;
    readonly customer: string;
    readonly priority?: string;
    readonly description?: string;
    readonly dueDate?: string;
    readonly confidential?: boolean;
    readonly steps?: readonly { readonly action: string; readonly by?: string; readonly resolution?: string; readonly reason?: string }[];
  }[];
}

export interface DemoData {
  readonly workspaces: readonly DemoWorkspace[];
}

export const DEMO_DATA_FILE = new URL("./demo-data.json", import.meta.url);

export function loadDemoData(): DemoData {
  return JSON.parse(readFileSync(DEMO_DATA_FILE, "utf8")) as DemoData;
}

/** Fails with what the page said when a step did not end where it should. */
function expectOk(page: Page, what: string, stillOn?: string): Page {
  const problems = errors(page);
  if (page.status !== 200 || problems.length > 0 || (stillOn !== undefined && page.path.startsWith(stillOn))) {
    throw new Error(`${what} failed (HTTP ${page.status} at ${page.path}): ${problems.join(" ") || mainText(page).slice(0, 300)}`);
  }
  return page;
}

/** A signed-in browser tab for one user. */
export async function signIn(origin: string, user: Pick<DemoUser, "email" | "password">): Promise<Browser> {
  const browser = new Browser(origin);
  expectOk(await browser.post("/login", { email: user.email, password: user.password }), `Signing in as ${user.email}`, "/login");
  return browser;
}

export async function seedWorkspace(origin: string, workspace: DemoWorkspace): Promise<void> {
  const admin = new Browser(origin);
  expectOk(
    await admin.post("/signup", { workspace: workspace.name, name: workspace.admin.name, email: workspace.admin.email, password: workspace.admin.password }),
    `Creating workspace "${workspace.name}"`,
    "/signup",
  );

  for (const team of workspace.teams) {
    expectOk(await admin.post("/teams/new", { name: team.name, description: team.description }), `Creating team "${team.name}"`);
  }

  const teamIds = choices(await admin.get("/settings/members"), "team");
  for (const member of workspace.members) {
    if (member.team !== undefined && !teamIds.has(member.team)) throw new Error(`Team "${member.team}" of ${member.email} does not exist.`);
    const fields: FormFields = {
      name: member.name,
      email: member.email,
      password: member.password,
      role: member.role,
      team: member.team !== undefined ? teamIds.get(member.team) : "",
    };
    expectOk(await admin.post("/settings/members", fields), `Adding member ${member.email}`);
  }

  const users = new Map([workspace.admin, ...workspace.members].map((user) => [user.email, user]));
  const tabs = new Map<string, Browser>([[workspace.admin.email, admin]]);
  const as = async (email: string): Promise<Browser> => {
    const open = tabs.get(email);
    if (open !== undefined) return open;
    const user = users.get(email);
    if (user === undefined) throw new Error(`"${email}" is not a member of "${workspace.name}".`);
    const tab = await signIn(origin, user);
    tabs.set(email, tab);
    return tab;
  };

  for (const { by, ...fields } of workspace.customers) {
    expectOk(await (await as(by)).post("/customers/new", fields), `Creating customer "${fields.name}"`);
  }

  for (const ticket of workspace.tickets) {
    const author = await as(ticket.by);
    const customer = choices(await author.get("/tickets/new"), "customerId").get(ticket.customer);
    if (customer === undefined) throw new Error(`${ticket.by} cannot choose customer "${ticket.customer}" for "${ticket.subject}".`);
    const list = expectOk(
      await author.post("/tickets/new", {
        subject: ticket.subject,
        description: ticket.description,
        customerId: customer,
        priority: ticket.priority,
        dueDate: ticket.dueDate,
        confidential: ticket.confidential === true ? "1" : undefined,
      }),
      `Creating ticket "${ticket.subject}"`,
    );
    const href = links(list).get(ticket.subject);
    if (href === undefined) throw new Error(`Ticket "${ticket.subject}" is not in ${ticket.by}'s list after creating it.`);
    for (const step of ticket.steps ?? []) {
      const actor = await as(step.by ?? ticket.by);
      const action = formAction(await actor.get(href), `/transition/${step.action}`);
      if (action === undefined) throw new Error(`"${step.action}" is not offered to ${step.by ?? ticket.by} on "${ticket.subject}".`);
      expectOk(await actor.post(action, { next: href, resolution: step.resolution, reason: step.reason }), `"${step.action}" on "${ticket.subject}"`);
    }
  }
}

export async function seedDemo(origin: string, data: DemoData = loadDemoData()): Promise<void> {
  for (const workspace of data.workspaces) await seedWorkspace(origin, workspace);
}
