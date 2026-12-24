import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import type { AppSpec } from "../../examples/toolkit/index.ts";
import { buildGoApp, goGenerator } from "../../examples/generators/go/index.ts";
import { calcomApp } from "../../examples/apps/calcom/app.ts";
import { calcomCompact } from "../../examples/apps/calcom/compact.ts";
import { ghostApp } from "../../examples/apps/ghost/app.ts";
import { ghostCompact } from "../../examples/apps/ghost/compact.ts";
import { Browser, choices, compileGoApp, errors, findGo, generateGoApp, listed, mainText, startApp, type FormFields, type Page, type RunningApp } from "../../examples/apps/helpdesk/harness.ts";
import { planeApp } from "../../examples/apps/plane/app.ts";
import { planeCompact } from "../../examples/apps/plane/compact.ts";
import { probe } from "../../examples/apps/probe.ts";
import { compile } from "../helpers.ts";

/**
 * Three large open-source applications written in the format: Plane,
 * Cal.com and Ghost. The specifications are the test material; what is
 * asserted is how far each one gets through the compiler and the targets,
 * and, for Plane, that the access rules it states give each role the rows
 * they should when the generated application runs.
 *
 * Each is written twice: by hand in `app.ts`, and in the compact form in
 * `compact.ts`. Everything here is asked of both; `compact-oss.test.ts` holds
 * the two against each other.
 */

const go = findGo();
const skip = go === undefined ? "Go is not installed" : false;

/* eslint-disable @typescript-eslint/no-explicit-any -- the model is free-form JSON */
type Model = any;

const codes = (diagnostics: readonly { code: string }[]): string[] => [...new Set(diagnostics.map((d) => d.code))].sort();

/** Table aliases are numbered across the whole application; here they are renumbered from one within a rule. */
const renumbered = (sql: string): string => {
  const seen = new Map<string, number>();
  return sql.replace(/\br(\d+)\b/g, (_, n: string) => {
    if (!seen.has(n)) seen.set(n, seen.size + 1);
    return `r${seen.get(n)}`;
  });
};

export interface Written {
  readonly title: string;
  readonly plane: AppSpec;
  readonly calcom: AppSpec;
  readonly ghost: AppSpec;
  /** The lifecycle of an intake request: named by hand, or after its entity. */
  readonly intakeMachine: string;
}

const written: readonly [Written, Written] = [
  { title: "written by hand", plane: planeApp, calcom: calcomApp, ghost: ghostApp, intakeMachine: "IntakeTriage" },
  { title: "in the compact form", plane: planeCompact, calcom: calcomCompact, ghost: ghostCompact, intakeMachine: "IntakeIssueLifecycle" },
];

export const [byHand, compact] = written;

const projectsOf = (form: Written): readonly { name: string; spec: AppSpec; entities: number; warnings: readonly string[] }[] => {
  return [
    // A public list of issues on tenant data, which its address cannot narrow to one board: the gap the validator itself points at.
    // The anchor of a board is made by the server, which the specification has no words for. So are the token and the expiry of an invitation in Ghost.
    { name: "Plane", spec: form.plane, entities: 23, warnings: ["PUBLIC_ACTION_ON_TENANT_DATA", "QUERY_PARAM_UNUSED", "REQUIRED_FIELD_NEVER_SET"] },
    // A booking is born accepted or pending; a state machine has one initial state.
    { name: "Cal.com", spec: form.calcom, entities: 18, warnings: ["UNREACHABLE_STATE"] },
    { name: "Ghost", spec: form.ghost, entities: 25, warnings: ["REQUIRED_FIELD_NEVER_SET"] },
  ];
};

/** How far each of the three gets, without building anything. */
export const compiledSuite = (form: Written): void => void describe(form.title, () => {
  const projects = projectsOf(form);

  for (const project of projects) {
    test(`${project.name} compiles, and every target accepts it`, async () => {
      const report = await probe(project.spec);

      assert.equal(report.size.entities, project.entities);
      assert.deepEqual(
        report.validation.filter((d) => d.severity === "error"),
        [],
      );
      assert.deepEqual(codes(report.validation), project.warnings);

      // The schema is not only generated: SQLite has created every table, index and trigger in it.
      assert.equal(report.sqlite?.executes, true);
      assert.ok((report.sqlite?.tables ?? 0) >= project.entities);
      assert.ok(!report.sqlite?.diagnostics.some((d) => d.severity === "error"));

      // One OpenAPI operation for each action the specification resolves to.
      assert.equal(report.openapi?.operations, report.size.actions);
      assert.deepEqual(report.openapi?.diagnostics, []);

      assert.ok((report.go?.files ?? 0) > 0);
      assert.ok(!report.go?.diagnostics.some((d) => d.severity === "error"));
      // Nearly everything is a list, a detail page or a form, which the Go target renders.
      assert.ok((report.go?.viewsRendered ?? 0) >= report.size.views - 1);
    });
  }

  test("what the Go target cannot do for these applications is said, never dropped", async () => {
    const [plane, calcom, ghost] = await Promise.all(projects.map((p) => probe(p.spec)));
    assert.ok(plane?.go && calcom?.go && ghost?.go);

    // Plane's rules follow relations and look through lists; all of them are evaluated. What a transition
    // asks for can be anything but a reference, so the original of a duplicate is left for the form.
    const left = plane.go.diagnostics.filter((d) => d.code === "GO_EXPRESSION_NOT_SUPPORTED").map((d) => /The value assigned to "\w+" by transition "\w+"/.exec(d.message)?.[0]);
    assert.deepEqual(left, ['The value assigned to "duplicateToId" by transition "markDuplicate"']);
    assert.ok(codes(plane.go.diagnostics).includes("GO_EFFECT_NOT_EXECUTED"), "steps around a save are reported");

    // Cal.com: a composite key, a public page that is a component, and lists of structures in a form.
    for (const code of ["GO_ENTITY_NOT_SUPPORTED", "GO_VIEW_NOT_SUPPORTED", "GO_FIELD_NOT_SUPPORTED", "GO_EFFECT_NOT_EXECUTED"]) {
      assert.ok(codes(calcom.go.diagnostics).includes(code), code);
    }

    // Ghost: a value taken from a record loaded in a step is not something SQL about the row can give.
    const unevaluated = ghost.go.diagnostics.filter((d) => d.code === "GO_EXPRESSION_NOT_SUPPORTED");
    assert.equal(unevaluated.length, 2);
    assert.ok(unevaluated.every((d) => d.message.includes('"me.id"') && d.message.endsWith("the field is left as it is.")));
  });

  test("a value the Go target cannot work out is not written as something else", () => {
    // Publishing a post in Ghost records who published it, taken from a record loaded in a step.
    const model: Model = buildGoApp(compile(form.ghost), "en").model;
    const publish = model.machines.PostLifecycle.transitions.find((t: Model) => t.action === "publish");
    assert.deepEqual(
      publish.sets.map((set: Model) => set.column),
      ["published_at"],
      "published_by_id is left alone, not set to a stand-in",
    );
  });

  for (const project of projects) {
    test(`${project.name}: every rule, guard and assigned value the Go target compiled is SQL the schema accepts`, () => {
      const ir = compile(project.spec);
      const schema = goGenerator.generate(ir).files.find((file) => file.path === "app/schema.sql")?.content ?? "";
      const model: Model = buildGoApp(ir, "en").model;

      const db = new DatabaseSync(":memory:");
      try {
        db.exec(schema);
        let checked = 0;
        // Preparing a statement resolves every table and column in it; nothing needs to be bound or run.
        const accepts = (sql: string, table: string, what: string): void => {
          assert.doesNotThrow(() => db.prepare(`SELECT ${sql} FROM "${table}" t`), `${what}: ${sql}`);
          checked += 1;
        };
        for (const entity of Object.values<Model>(model.entities)) {
          for (const [operation, access] of Object.entries<Model>(entity.access)) {
            for (const rule of access.rules) accepts(rule, entity.table, `${entity.name}.${operation}`);
          }
        }
        for (const [name, machine] of Object.entries<Model>(model.machines)) {
          const table = model.entities[machine.entity].table;
          for (const transition of machine.transitions) {
            const what = `${name}.${transition.action}`;
            if (typeof transition.guard === "string" && transition.guard !== "") accepts(transition.guard, table, what);
            for (const set of transition.sets) accepts(set.sql, table, `${what} sets ${set.column}`);
            for (const check of transition.asserts) accepts(check.sql, table, what);
          }
        }
        assert.ok(checked >= 8, `${checked} expressions checked`);
      } finally {
        db.close();
      }
    });
  }

  test("rules that follow a relation or look through a list become subqueries, held to the same tenant", () => {
    const model: Model = buildGoApp(compile(form.plane), "en").model;

    // "I am an active member of this project", over the project's own list of members.
    const [projectRule] = model.entities.Project.access.read.rules;
    assert.equal(
      renumbered(projectRule),
      `:ctx_actor_isTenantAdmin OR EXISTS (SELECT 1 FROM "project_members" r1 WHERE r1."project_id" = t."id" AND r1."tenant_id" = t."tenant_id" AND ((r1."member_id" = :ctx_actor_id) AND r1."is_active")) OR ((t."network" = 'public') AND (NOT :role_guest))`,
    );

    // "The issue's project lets guests see everything", read through the issue's project.
    const [issueRule] = model.entities.Issue.access.read.rules;
    assert.equal(
      renumbered(issueRule),
      `(NOT :role_guest) OR (t."created_by" = :ctx_actor_id) OR (SELECT r1."guest_view_all_features" FROM "projects" r1 WHERE r1."id" = t."project_id" AND r1."tenant_id" = t."tenant_id" LIMIT 1)`,
    );

    // Two steps away: the intake request's issue's project has a default state.
    const accept = model.machines[form.intakeMachine].transitions.find((t: Model) => t.action === "accept");
    assert.equal(
      renumbered(accept.guard),
      `(SELECT r1."default_state_id" FROM "issues" r2 JOIN "projects" r1 ON r1."id" = r2."project_id" AND r1."tenant_id" = r2."tenant_id" WHERE r2."id" = t."issue_id" AND r2."tenant_id" = t."tenant_id" LIMIT 1) IS NOT NULL`,
    );
  });

  test("without tenants the same subqueries carry no tenant condition", () => {
    const model: Model = buildGoApp(compile(form.calcom), "en").model;
    const teamRule = renumbered(model.entities.Team.access.read.rules[0]);
    assert.match(teamRule, /^:ctx_actor_isTenantAdmin OR EXISTS \(SELECT 1 FROM "memberships" r1 WHERE r1\."team_id" = t\."id" AND \(/);
    assert.ok(!teamRule.includes("tenant_id"));
    // Inside the list, the rule reads on through the membership's user.
    assert.match(teamRule, /\(SELECT r2\."identity_id" FROM "users" r2 WHERE r2\."id" = r1\."user_id" LIMIT 1\) = :ctx_actor_id/);
  });
});

/** Plane built and used as three roles. */
export const planeSuite = (form: Written): void => void describe(form.title, () => {
  // ---------------------------------------------------------------------------
  // Plane, running
  // ---------------------------------------------------------------------------

  describe("Plane as a generated application", { skip }, () => {
    let dir = "";
    let database = "";
    let app: RunningApp | undefined;

    // Thrown away with the database after the run.
    const password = `${randomBytes(12).toString("base64url")}aA1!`;
    const people = { admin: "ada@acme.example", member: "mia@acme.example", guest: "gus@acme.example", outsider: "olav@other.example" };
    const tabs = new Map<string, Browser>();

    const ok = (page: Page, what: string): Page => {
      assert.equal(page.status, 200, `${what}: HTTP ${page.status} at ${page.path}`);
      assert.deepEqual(errors(page), [], `${what}: ${mainText(page).slice(0, 300)}`);
      return page;
    };
    const as = async (email: string): Promise<Browser> => {
      const open = tabs.get(email);
      if (open !== undefined) return open;
      assert.ok(app);
      const tab = new Browser(app.origin);
      ok(await tab.post("/login", { email, password }), `signing in as ${email}`);
      tabs.set(email, tab);
      return tab;
    };
    const sorted = (items: readonly string[]): string[] => [...items].sort((a, b) => a.localeCompare(b, "en"));
    const seen = async (email: string, path: string): Promise<string[]> => sorted(listed(ok(await (await as(email)).get(path), `${email} opening ${path}`)));

    before(async () => {
      assert.ok(go);
      dir = mkdtempSync(join(tmpdir(), "fullstack-dsl-plane-"));
      database = join(dir, "plane.db");
      const generated = generateGoApp(form.plane, dir);
      app = await startApp(compileGoApp(go, generated.dir, "plane"), database);

      const admin = new Browser(app.origin);
      ok(await admin.post("/signup", { workspace: "Acme", name: "Ada", email: people.admin, password }), "creating the workspace");
      tabs.set(people.admin, admin);
      ok(await admin.post("/settings/members", { name: "Mia", email: people.member, password, role: "member", team: "" }), "adding a member");
      ok(await admin.post("/settings/members", { name: "Gus", email: people.guest, password, role: "guest", team: "" }), "adding a guest");

      // A second workspace, to see that nothing crosses over.
      const outsider = new Browser(app.origin);
      ok(await outsider.post("/signup", { workspace: "Other", name: "Olav", email: people.outsider, password }), "creating a second workspace");
      tabs.set(people.outsider, outsider);

      const project = (fields: FormFields): FormFields => ({ timezone: "UTC", archiveIn: "0", closeIn: "0", ...fields });
      ok(await admin.post("/projects/new", project({ name: "Public roadmap", identifier: "PUB", network: "public" })), "creating a public project");
      ok(await admin.post("/projects/new", project({ name: "Secret launch", identifier: "SEC", network: "secret" })), "creating a secret project");
      ok(await admin.post("/projects/new", project({ name: "Guest portal", identifier: "GST", network: "secret", guestViewAllFeatures: "1" })), "creating a project open to guests");
      ok(await admin.post("/projects/new", project({ name: "Client work", identifier: "CLI", network: "secret" })), "creating another secret project");
      ok(await outsider.post("/projects/new", project({ name: "Elsewhere", identifier: "ELS", network: "public" })), "creating a project in the other workspace");

      // GAP 2 of the Plane specification: a member is a bare id, so it is looked up and typed in.
      const db = new DatabaseSync(database);
      let idOf: (email: string) => string;
      try {
        db.exec("PRAGMA busy_timeout = 5000");
        const ids = new Map([people.member, people.guest].map((email) => [email, String((db.prepare(`SELECT id FROM sys_users WHERE email = ?`).get(email) as { id: string }).id)]));
        idOf = (email) => ids.get(email) ?? "";
      } finally {
        db.close();
      }

      const projectIds = choices(await admin.get("/project-members/new"), "projectId");
      const join_ = async (email: string, projectName: string, active = true): Promise<void> => {
        const fields = { projectId: projectIds.get(projectName), memberId: idOf(email), role: "member", isActive: active ? "1" : undefined };
        ok(await admin.post("/project-members/new", fields), `adding ${email} to ${projectName}`);
      };
      await join_(people.member, "Secret launch");
      await join_(people.member, "Client work", false);
      await join_(people.guest, "Guest portal");
      await join_(people.guest, "Client work");

      const issueProjects = choices(await admin.get("/issues/new"), "projectId");
      for (const [name, projectName] of [
        ["Portal: reset link expires too soon", "Guest portal"],
        ["Client: invoice layout", "Client work"],
        ["Roadmap: dark mode", "Public roadmap"],
      ] as const) {
        ok(await admin.post("/issues/new", { name, projectId: issueProjects.get(projectName), priority: "none" }), `creating "${name}"`);
      }
    });

    after(async () => {
      await app?.stop();
      if (dir !== "") rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    });

    test("an admin sees every project of the workspace, and none of another's", { timeout: 600_000 }, async () => {
      assert.deepEqual(await seen(people.admin, "/projects"), ["Client work", "Guest portal", "Public roadmap", "Secret launch"]);
      assert.deepEqual(await seen(people.outsider, "/projects"), ["Elsewhere"]);
    });

    test("a member sees public projects and the ones they are an active member of", async () => {
      // Not "Client work": the membership there is switched off. Not "Guest portal": never joined.
      assert.deepEqual(await seen(people.member, "/projects"), ["Public roadmap", "Secret launch"]);
    });

    test("a guest sees only the projects they have joined, public or not", async () => {
      assert.deepEqual(await seen(people.guest, "/projects"), ["Client work", "Guest portal"]);
    });

    test("a guest sees other people's issues only where the project lets guests see everything", async () => {
      assert.deepEqual(await seen(people.guest, "/issues"), ["Portal: reset link expires too soon"]);
      // Everyone else in the workspace sees them all; that a member should have to be in the project is the gap.
      assert.deepEqual(await seen(people.member, "/issues"), ["Client: invoice layout", "Portal: reset link expires too soon", "Roadmap: dark mode"]);
      assert.deepEqual(await seen(people.outsider, "/issues"), []);
    });

    test("a project a user may not see cannot be opened by its address either", async () => {
      const admin = await as(people.admin);
      const page = ok(await admin.get("/projects"), "listing projects");
      const href = /<a\b[^>]*href="(\/projects\/[^"/?]+)"[^>]*>\s*Secret launch/.exec(page.html)?.[1];
      assert.ok(href, "the list links to the project");
      assert.equal((await admin.get(href)).status, 200);
      assert.equal((await (await as(people.member)).get(href)).status, 200, "a member of it may open it");
      assert.equal((await (await as(people.guest)).get(href)).status, 404, "to a guest it does not exist");
      assert.equal((await (await as(people.outsider)).get(href)).status, 404, "nor to another workspace");
    });

    test("the application logged no failure while doing all this", () => {
      assert.doesNotMatch(app?.log() ?? "", /panic|SQL logic error|no such column/i);
    });
  });
});

/** Cal.com (1) or Ghost (2), built and started. */
export const servedSuite = (form: Written, index: 1 | 2): void => void describe(form.title, { skip }, () => {
  for (const project of projectsOf(form).slice(index, index + 1)) {
    test(`${project.name} builds, starts, and answers on every page that needs no record`, { timeout: 600_000 }, async () => {
      const report = await probe(project.spec, { run: true });
      assert.equal(report.go?.notBuilt, undefined);
      assert.deepEqual(report.go?.served?.failures, []);
      assert.ok((report.go?.served?.pages.length ?? 0) >= 20);
    });
  }
});
