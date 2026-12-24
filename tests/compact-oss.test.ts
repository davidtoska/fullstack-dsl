import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { calcomApp } from "../examples/apps/calcom/app.ts";
import { calcomCompact } from "../examples/apps/calcom/compact.ts";
import { ghostApp } from "../examples/apps/ghost/app.ts";
import { ghostCompact } from "../examples/apps/ghost/compact.ts";
import { planeApp } from "../examples/apps/plane/app.ts";
import { planeCompact } from "../examples/apps/plane/compact.ts";
import { goGenerator } from "../examples/generators/go/index.ts";
import { sqliteGenerator } from "../examples/generators/sql/index.ts";
import { authoringLayerOf, validateApp, type AppIR, type AppSpec } from "../examples/toolkit/internals.ts";
import { compile } from "./helpers.ts";

/**
 * Plane, Cal.com and Ghost in the compact form, each held against the same
 * application written by hand.
 *
 * `app.ts` of each spells out DTOs, resources, permissions, row policies,
 * state machines, routes and views (with a helper of its own for the most
 * mechanical of them). `compact.ts` says the same about each entity in one
 * place. What must come out the same is what a user or a client of the API
 * would notice: tables, addresses, who may do what to which row, and the pages.
 *
 * Where the two differ on purpose it is a name the compact form derives
 * rather than is given, and each such name is listed with its project below.
 */

interface Pair {
  readonly name: string;
  readonly folder: string;
  readonly hand: AppSpec;
  readonly compact: AppSpec;
  /** Names given by hand, and what the compact form derives in their place. */
  readonly derivedNames: Readonly<Record<string, string>>;
  /** What is still written in the ordinary format, under `extend`. */
  readonly extended: { readonly operations: readonly string[]; readonly dtos: readonly string[]; readonly views: readonly string[] };
}

const pairs: readonly Pair[] = [
  {
    name: "Plane",
    folder: "plane",
    hand: planeApp,
    compact: planeCompact,
    derivedNames: {
      // A permission is named after its entity: IssueView, IntakeIssue, IssueComment.
      "view.read": "issueView.read",
      "view.write": "issueView.write",
      "intake.read": "intakeIssue.read",
      "intake.write": "intakeIssue.write",
      "intake.delete": "intakeIssue.delete",
      "intake.triage": "intakeIssue.triage",
      "comment.write": "issueComment.write",
      // So are a lifecycle, its status enum, and the input of a transition.
      IntakeTriage: "IntakeIssueLifecycle",
      IntakeStatus: "IntakeIssueStatus",
      SnoozeIntake: "SnoozeIntakeIssue",
      DuplicateIntake: "MarkDuplicateIntakeIssue",
    },
    extended: {
      operations: ["changes", "exportIssues", "publishedIssues"],
      dtos: ["ExportRequest", "ExportStarted", "PublicIssue", "WebhookDelivery"],
      views: [],
    },
  },
  {
    name: "Cal.com",
    folder: "calcom",
    hand: calcomApp,
    compact: calcomCompact,
    derivedNames: {},
    extended: {
      // The product itself: the public booking page and everything behind it.
      operations: ["book", "cancelByUid", "confirmByLink", "paymentWebhook", "slots"],
      dtos: ["BookEvent", "BookingConfirmation", "CancelByUid", "ConfirmByLink", "PaymentEvent", "PublicEventType", "SlotQuery", "Slots", "WebhookBody"],
      views: ["booker"],
    },
  },
  {
    name: "Ghost",
    folder: "ghost",
    hand: ghostApp,
    compact: ghostCompact,
    derivedNames: { NewsletterArchive: "NewsletterLifecycle", EmailDelivery: "EmailLifecycle", CommentModeration: "CommentLifecycle" },
    extended: {
      operations: ["addComment", "pages", "publishedPosts", "sendMagicLink", "stripeWebhook", "transferOwnership"],
      dtos: ["MagicLinkRequest", "NewComment", "PublicPost", "StripeEvent", "TransferOwnership"],
      views: ["pageList"],
    },
  },
];

const sorted = (items: Iterable<string>): string[] => [...items].sort();
const lineCount = (path: string): number => readFileSync(new URL(path, import.meta.url), "utf8").split("\n").length - 1;

for (const pair of pairs) {
  describe(`${pair.name} in the compact form`, () => {
    /** The hand-written side, said with the names the compact form derives. */
    const renamed = <T>(value: T): T => {
      let text = JSON.stringify(value);
      for (const [given, derived] of Object.entries(pair.derivedNames)) text = text.split(`"${given}"`).join(`"${derived}"`);
      return JSON.parse(text) as T;
    };
    const hand: AppIR = renamed(compile(pair.hand));
    const compact: AppIR = compile(pair.compact);

    it("has nothing to report that the hand-written one has not, and reports it where it was written", () => {
      const written = validateApp(pair.hand).diagnostics;
      const derived = validateApp(pair.compact).diagnostics;
      assert.deepEqual(
        derived.map((d) => `${d.severity} ${d.code}`),
        written.map((d) => `${d.severity} ${d.code}`),
      );
      for (const d of derived) assert.match(d.path, /^(entities\.\w+\.(lifecycle|fields\.)|extend\.)/, `${d.code} at ${d.path}`);
    });

    it("has the same tables, columns, constraints and indexes", () => {
      // The values of a status come in the order the lifecycle lists its states; which order says nothing to the database.
      const unordered = (line: string): string => line.replace(/ IN \(([^)]*)\)/, (_, values: string) => ` IN (${values.split(", ").sort().join(", ")})`);
      const lines = (ir: AppIR): string[] =>
        (sqliteGenerator.generate(ir).files.find((file) => file.path.endsWith("schema.sql"))?.content ?? "").split("\n").map(unordered).sort();
      assert.deepEqual(lines(compact), lines(hand));
    });

    it("answers on the same addresses, with the same input and output", () => {
      const shape = (ir: AppIR): Record<string, unknown> =>
        Object.fromEntries(
          ir.resolved.actions.map((action) => [
            action.id,
            {
              kind: action.kind,
              http: action.http,
              params: action.params,
              input: action.input,
              output: action.output,
              requireVersion: action.requireVersion,
              requireReason: action.requireReason,
              rowOperation: action.rowOperation,
            },
          ]),
        );
      assert.deepEqual(shape(compact), shape(hand));
    });

    it("guards every action with the same permission", () => {
      const guards = (ir: AppIR): Record<string, string> =>
        Object.fromEntries(ir.resolved.actions.map((action) => [action.id, action.auth.kind === "permission" ? action.auth.permission : action.auth.kind]));
      assert.deepEqual(guards(compact), guards(hand));
      assert.deepEqual(sorted(Object.keys(compact.spec.security.permissions)), sorted(Object.keys(hand.spec.security.permissions)));
    });

    it("gives each role the same reach, and decides who may touch which row in the same way", () => {
      const reach = (ir: AppIR): unknown =>
        Object.fromEntries(Object.entries(ir.resolved.security.roles).map(([name, role]) => [name, { isAdmin: role.isAdmin, grants: Object.fromEntries(Object.entries(role.grants).sort()) }]));
      assert.deepEqual(reach(compact), reach(hand));
      // Which policy a rule stood in differs: that is where it was written, not what it decides.
      const rows = (ir: AppIR): unknown => JSON.parse(JSON.stringify(ir.resolved.security.rowAccess, (key, value: unknown) => (key === "policies" ? undefined : value)));
      assert.deepEqual(rows(compact), rows(hand));
    });

    it("moves each record through the same states, by the same actions", () => {
      // A state may carry a description here that by hand stood on the enum's value.
      const machines = (ir: AppIR): unknown =>
        Object.fromEntries(
          Object.entries(ir.spec.stateMachines).map(([name, machine]) => [
            name,
            { ...machine, states: machine.states.map(({ description: _description, ...state }) => state) },
          ]),
        );
      assert.deepEqual(machines(compact), machines(hand));
    });

    it("has the same pages on the same addresses, in the same menu", () => {
      assert.deepEqual(compact.spec.ui.routes, hand.spec.ui.routes);
      assert.deepEqual(compact.spec.ui.navigation, hand.spec.ui.navigation);
      assert.equal(compact.spec.ui.defaultRoute, hand.spec.ui.defaultRoute);
      const kinds = (ir: AppIR): Record<string, string> => Object.fromEntries(Object.entries(ir.spec.ui.views).map(([name, view]) => [name, view.kind]));
      assert.deepEqual(kinds(compact), kinds(hand));
    });

    it("has the same hooks, errors, events, jobs and sign-in", () => {
      const rest = ({ spec }: AppIR): unknown => ({
        app: spec.app,
        i18n: spec.i18n,
        structs: spec.structs,
        hooks: spec.hooks,
        errors: spec.errors,
        async: spec.async,
        tenancy: spec.security.tenancy,
        authSchemes: spec.security.authSchemes,
        passwordPolicy: spec.security.passwordPolicy,
        audit: spec.security.audit,
        defaultRateLimit: spec.security.defaultRateLimit,
      });
      assert.deepEqual(rest(compact), rest(hand));
    });

    it("leaves the same to say for the Go target", () => {
      const said = (ir: AppIR): string[] => sorted((goGenerator.generate(ir).diagnostics ?? []).map((d) => `${d.severity} ${d.code}`));
      assert.deepEqual(said(compact), said(hand));
      assert.equal(goGenerator.generate(compact).files.length, goGenerator.generate(hand).files.length);
    });

    it("writes in the ordinary format only what no convention covers", () => {
      const origins = authoringLayerOf(pair.compact)?.origins;
      assert.ok(origins);
      const underExtend = (part: string, names: Iterable<string>): string[] => sorted([...names].filter((name) => origins.get(`${part}.${name}`)?.startsWith("extend.")));
      assert.deepEqual(underExtend("operations", Object.keys(pair.compact.operations)), pair.extended.operations);
      assert.deepEqual(underExtend("dtos", Object.keys(pair.compact.dtos)), pair.extended.dtos);
      assert.deepEqual(underExtend("ui.views", Object.keys(pair.compact.ui.views)), pair.extended.views);
      // Every permission, row policy and state machine follows from an entity.
      assert.ok(Object.keys(pair.compact.security.permissions).every((name) => origins.get(`security.permissions.${name}`)?.startsWith("entities.")));
      assert.ok(Object.keys(pair.compact.stateMachines ?? {}).every((name) => origins.get(`stateMachines.${name}`)?.startsWith("entities.")));
    });

    it("is the shorter of the two", () => {
      const written = lineCount(`../examples/apps/${pair.folder}/app.ts`);
      const derived = lineCount(`../examples/apps/${pair.folder}/compact.ts`);
      assert.ok(derived < written * 0.85, `${derived} lines against ${written}`);
    });
  });
}
