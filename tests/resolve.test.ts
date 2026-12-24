import assert from "node:assert/strict";
import test from "node:test";
import { defineEntity, dto, e, f, findDtoField, findField, op, resolveEntities, resolveEntity, resolveModel, resolveRowAccess, stableStringify, type AppIR } from "../examples/toolkit/internals.ts";
import { invoicingApp } from "../examples/apps/invoicing/app.ts";
import { base, compile, withApp } from "./helpers.ts";

test("traits and the primary key materialize into concrete fields", () => {
  const entity = resolveEntity(
    "Doc",
    defineEntity({
      label: "Doc",
      traits: ["timestamps", "versioned", "tenantScoped", "owned", "ordered", "archivable"],
      fields: { title: f.string({ required: true }) },
    }),
  );

  assert.deepEqual(entity.primaryKey, ["id"]);
  assert.deepEqual(
    entity.fields.map((x) => x.name),
    ["id", "tenantId", "title", "ownerId", "position", "version", "createdAt", "createdBy", "updatedAt", "updatedBy", "archivedAt", "archivedBy"],
  );
  assert.equal(findField(entity, "id")?.def.type.kind, "string");
  assert.equal(findField(entity, "version")?.def.default, 1);
  assert.equal(findField(entity, "archivedAt")?.def.nullable, true);
  assert.equal(findField(entity, "title")?.origin, "declared");
});

test("natural and autoincrement keys change what a reference looks like", () => {
  const natural = resolveEntity(
    "Country",
    defineEntity({ label: "Country", primaryKey: { kind: "natural", field: "code" }, fields: { code: f.string({ required: true }) } }),
  );
  assert.deepEqual(natural.primaryKey, ["code"]);
  assert.equal(findField(natural, "id"), undefined);

  const serial = resolveEntity("Log", defineEntity({ label: "Log", primaryKey: { kind: "autoincrement" }, fields: {} }));
  assert.equal(findField(serial, "id")?.def.type.kind, "int");
});

test("projected DTOs resolve to an ordered wire shape", () => {
  const ir = compile(base);
  const row = ir.resolved.dtos["TaskRow"];
  assert.deepEqual(row?.fields.map((x) => x.name), ["id", "title", "status", "projectId", "version"]);
  assert.ok(row?.fields.every((x) => x.required), "every property of a read DTO is serialized");

  // Read DTOs expose optional stored values as nullable rather than absent.
  const detail = ir.resolved.dtos["TaskDetail"];
  assert.equal(findDtoField(detail, "estimate")?.nullable, true);
  assert.equal(findDtoField(detail, "title")?.nullable, false);
  assert.deepEqual(findDtoField(detail, "project")?.include, { dto: "ProjectRead", many: false });
  assert.equal(findDtoField(detail, "project")?.nullable, false, "the foreign key is required, so the parent always exists");
});

test("write DTOs drop server-managed fields and treat version as an echo", () => {
  const write = compile(base).resolved.dtos["TaskWrite"];
  assert.deepEqual(write?.fields.map((x) => x.name), ["title", "estimate", "projectId", "version"]);
  assert.equal(findDtoField(write, "status"), undefined, "readOnly fields are never accepted on input");
  assert.equal(findDtoField(write, "title")?.required, true);
  assert.equal(findDtoField(write, "estimate")?.required, false);

  const version = findDtoField(write, "version");
  assert.equal(write?.requireVersion, true);
  assert.equal(version?.required, false, "demanded per operation, not by the shape");
  assert.notEqual(version?.def?.readOnly, true);
});

test("rename and computed fields appear under their wire names", () => {
  const ir = compile(
    withApp({
      dtos: {
        ...base.dtos,
        TaskRow: dto.fromEntity({
          sourceEntity: "Task",
          direction: "read",
          pick: ["title", "status"],
          includeMeta: ["id"],
          rename: { title: "name" },
          computed: { isOpen: { field: f.bool({ required: true }), expr: { kind: "literal", value: true } } },
        }),
      },
      ui: {
        ...base.ui,
        views: {
          ...base.ui.views,
          taskList: { ...base.ui.views.taskList, columns: [{ field: "name" }, { field: "isOpen" }] },
        },
      },
    }),
  );
  const row = ir.resolved.dtos["TaskRow"];
  assert.deepEqual(row?.fields.map((x) => x.name), ["id", "name", "status", "isOpen"]);
  assert.equal(findDtoField(row, "name")?.source, "title");
  assert.equal(findDtoField(row, "isOpen")?.def?.readOnly, true);
});

test("a resource expands into one action per capability", () => {
  const actions = compile(base).resolved.actions;
  assert.deepEqual(
    actions.map((a) => `${a.http.method} ${a.http.path}`),
    [
      "GET /api/tasks",
      "GET /api/tasks/{id}",
      "POST /api/tasks",
      "PUT /api/tasks/{id}",
      "POST /api/tasks/{id}/archive",
      "POST /api/tasks/{id}/restore",
      "POST /api/tasks/{id}/transitions/complete",
      "GET /api/tasks/{id}/history",
    ],
  );

  const byId = new Map(actions.map((a) => [a.id, a]));
  const list = byId.get("tasks.list");
  assert.deepEqual(list?.auth, { kind: "permission", permission: "task.read" });
  assert.deepEqual(list?.listing?.sortable, ["title", "createdAt", "updatedAt"]);
  assert.deepEqual(list?.listing?.filterable, ["status"]);
  assert.equal(list?.listing?.searchable, true);
  assert.equal(list?.listing?.pagination?.style, "cursor");

  const update = byId.get("tasks.update");
  assert.equal(update?.requireVersion, true);
  assert.deepEqual(update?.http.pathParams, ["id"]);
  assert.equal(update?.params["id"]?.type.kind, "string");

  const transition = byId.get("tasks.transition.complete");
  assert.deepEqual(transition?.transition, { stateMachine: "TaskFlow", action: "complete" });
  assert.deepEqual(transition?.auth, { kind: "permission", permission: "task.write" });

  assert.deepEqual(byId.get("tasks.history")?.output, { kind: "auditTrail" });
});

test("disabled capabilities produce no actions", () => {
  const ir = compile(
    withApp({
      operations: {
        tasks: op.resource({
          entity: "Task",
          readPermission: "task.read",
          writePermission: "task.write",
          listDto: "TaskRow",
          detailDto: "TaskDetail",
          createDto: "TaskWrite",
          updateDto: "TaskWrite",
          enableUpdate: false,
          enableHistory: true,
          enableDelete: true,
        }),
      },
    }),
  );
  assert.deepEqual(
    ir.resolved.actions.map((a) => a.kind),
    ["list", "get", "create", "delete", "history"],
  );
});

test("standalone operations keep their transport hints and derive parameters from the path", () => {
  const actions = new Map(compile(invoicingApp).resolved.actions.map((a) => [a.id, a]));

  const payment = actions.get("recordPayment");
  assert.equal(payment?.http.path, "/api/payments");
  assert.equal(payment?.idempotent, true);
  assert.equal(payment?.requireVersion, true);
  assert.deepEqual(payment?.errors, ["INVOICE_NOT_PAYABLE", "PAYMENT_EXCEEDS_TOTAL"]);

  const upload = actions.get("uploadReceipt");
  assert.deepEqual(upload?.http.pathParams, ["id"]);
  assert.equal(upload?.input.kind, "file");

  const webhook = actions.get("paymentWebhook");
  assert.deepEqual(webhook?.auth, { kind: "public" });
  assert.equal(webhook?.http.successStatus, 202);

  const feed = actions.get("changesFeed");
  assert.deepEqual(feed?.output, { kind: "dto", dto: "ChangeFeedEvent", cardinality: "paged" }, "a polled feed is a paged list");
  assert.deepEqual(feed?.listing?.pagination, { style: "cursor", defaultPageSize: 50, maxPageSize: 200 });

  const cancel = actions.get("invoices.transition.cancel");
  assert.equal(cancel?.requireReason, true);
  assert.equal(cancel?.http.path, "/api/invoices/{id}/transitions/cancel");
});

test("the resolved model survives a JSON round trip unchanged", () => {
  const ir = compile(invoicingApp);
  const roundTripped = JSON.parse(stableStringify(ir)) as AppIR;
  assert.deepEqual(roundTripped.resolved, JSON.parse(JSON.stringify(ir.resolved)));
  assert.equal(roundTripped.resolved.actions.length, 25);
});

test("a row rule remembers which policy it came from", () => {
  const rule = e.eq(e.field("title"), e.lit("x"));
  const spec = withApp({
    security: {
      ...base.security,
      rowPolicies: [
        { entity: "Task", operations: ["read"], scopeMapping: {} },
        { entity: "Project", operations: ["read"], rule: e.isNotNull(e.field("name")) },
        { entity: "Task", operations: ["update", "read"], rule },
      ],
    },
  });
  const { read, update, create } = resolveRowAccess(spec, resolveEntities(spec))["Task"]?.operations ?? {};
  assert.deepEqual([read?.policies, update?.policies, create?.policies], [[2], [2], []]);
  assert.deepEqual(read?.rules, [rule]);
});

test("an unknown tenancy mode never resolves to anything", () => {
  const spec = withApp({ security: { ...base.security, tenancy: { mode: "shared" as "sharedSchema" } } });
  assert.throws(() => resolveModel(spec), /Unknown tenancy mode "shared"/);
});
