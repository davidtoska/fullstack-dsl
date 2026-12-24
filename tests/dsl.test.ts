import assert from "node:assert/strict";
import test from "node:test";
import {
  compileToIR,
  defineApp,
  defineEntity,
  defineStateMachine,
  dto,
  e,
  f,
  op,
  runGenerators,
  stableStringify,
  validateApp,
  view,
  type AppIR,
  type TargetGenerator,
} from "../examples/toolkit/index.ts";
import { invoicingApp } from "../examples/apps/invoicing/app.ts";

test("invoicing reference spec validates cleanly and compiles to deterministic IR", () => {
  const res1 = compileToIR(invoicingApp);
  const res2 = compileToIR(invoicingApp);

  assert.equal(res1.ok, true);
  assert.equal(res2.ok, true);
  if (!res1.ok || !res2.ok) return;

  assert.equal(res1.warnings.length, 0);
  assert.equal(res1.ir.contentHash, res2.ir.contentHash);
  assert.equal(res1.ir.irVersion, "0.3.0");

  // Ensure IR round-trips cleanly through pure JSON with zero functions or undefineds
  const roundTripped = JSON.parse(stableStringify(res1.ir)) as AppIR;
  assert.equal(roundTripped.contentHash, res1.ir.contentHash);
  assert.equal(Object.keys(roundTripped.spec.entities).length, 5);
  assert.equal(Object.keys(roundTripped.spec.ui.views).length, 7);
});

test("semantic validator catches broken cross-layer references and secret leaks", () => {
  const broken = defineApp({
    app: { id: "broken", name: "Broken", version: "0.1.0" },
    i18n: { defaultLocale: "nb", supportedLocales: ["en"] },
    entities: {
      User: defineEntity({
        label: "User",
        stateMachine: "MissingMachine",
        fields: {
          passwordHash: f.string({ writeOnly: true, privacy: "secret" }),
          orgId: f.ref("MissingOrg"),
        },
        relations: {
          org: { kind: "belongsTo", target: "MissingOrg", foreignKey: "badFk" },
        },
      }),
    },
    stateMachines: {
      BrokenFlow: defineStateMachine({
        entity: "User",
        initial: "draft",
        states: [
          { name: "draft", label: "Draft" },
          { name: "orphan", label: "Orphan" },
        ],
        transitions: [],
      }),
    },
    dtos: {
      LeakyUserDto: dto.fromEntity({
        sourceEntity: "User",
        direction: "read",
        pick: ["passwordHash", "nonExistent"],
      }),
    },
    security: {
      tenancy: { mode: "single" },
      authSchemes: [],
      permissions: {},
      roles: {
        viewer: { label: "Viewer", grants: { "missing.perm": "all" } },
      },
    },
    operations: {
      listUsers: op.query({
        auth: { kind: "permission", permission: "missing.perm" },
        outputDto: "MissingDto",
        cardinality: "list",
      }),
    },
    ui: {
      defaultRoute: "missingDefault",
      routes: {
        home: { path: "/", view: "missingView" },
      },
      navigation: [],
      views: {
        badList: view.list({
          title: "Bad",
          source: "missingOp",
          columns: [],
        }),
      },
    },
  });

  const validation = validateApp(broken);
  assert.equal(validation.valid, false);

  const codes = new Set(validation.diagnostics.map((d) => d.code));
  assert.ok(codes.has("I18N_DEFAULT_LOCALE"));
  assert.ok(codes.has("UNKNOWN_ENTITY"));
  assert.ok(codes.has("UNKNOWN_STATE_MACHINE"));
  assert.ok(codes.has("UNKNOWN_FIELD"));
  assert.ok(codes.has("SECRET_EXPOSED_IN_READ_DTO"));
  assert.ok(codes.has("UNREACHABLE_STATE"));
  assert.ok(codes.has("NO_AUTH_SCHEME"));
  assert.ok(codes.has("UNKNOWN_PERMISSION"));
  assert.ok(codes.has("UNKNOWN_DTO"));
  assert.ok(codes.has("UNKNOWN_ROUTE"));
  assert.ok(codes.has("UNKNOWN_VIEW"));
  assert.ok(codes.has("UNKNOWN_OPERATION"));
});

test("expression AST builds pure serializable predicates without closures", () => {
  const pred = e.and(
    e.gte(e.field<number>("total"), e.lit(100)),
    e.or(e.eq(e.field<string>("ownerId"), e.ctx.actorId), e.hasRole("admin")),
  );

  const json = JSON.parse(JSON.stringify(pred)) as typeof pred;
  assert.equal(json.kind, "logical");
  assert.equal(json.op, "and");
  assert.equal(json.operands.length, 2);
});

test("runGenerators detects file path collisions across target plugins", () => {
  const compiled = compileToIR(invoicingApp);
  assert.equal(compiled.ok, true);
  if (!compiled.ok) return;

  const genA: TargetGenerator = {
    id: "gen-a",
    layer: "backend",
    description: "A",
    generate: () => ({ files: [{ path: "shared/out.txt", content: "A", mode: "overwrite" }] }),
  };
  const genB: TargetGenerator = {
    id: "gen-b",
    layer: "frontend",
    description: "B",
    generate: () => ({ files: [{ path: "shared/out.txt", content: "B", mode: "overwrite" }] }),
  };

  const bundle = runGenerators(compiled.ir, [{ generator: genA }, { generator: genB }]);
  assert.equal(bundle.files.length, 1);
  assert.ok(bundle.diagnostics.some((d) => d.code === "GENERATOR_PATH_COLLISION"));
});
