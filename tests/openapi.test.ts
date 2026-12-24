import assert from "node:assert/strict";
import test from "node:test";
import { defineStruct, f, op, stableStringify, type AppIR, type AppSpec } from "../examples/toolkit/index.ts";
import { buildOpenApiDocument, openApiGenerator } from "../examples/generators/openapi/index.ts";
import { invoicingApp } from "../examples/apps/invoicing/app.ts";
import { base, compile, Project, taskFields, taskWith, withApp } from "./helpers.ts";

/* eslint-disable @typescript-eslint/no-explicit-any -- the document is free-form JSON */
type Doc = any;

const build = (spec: AppSpec): { doc: Doc; diagnostics: readonly { code: string; severity: string }[] } => {
  const built = buildOpenApiDocument(compile(spec));
  return { doc: built.document, diagnostics: built.diagnostics };
};

const tasks = build(base).doc;
const invoicing = build(invoicingApp).doc;

const operationsOf = (doc: Doc): Doc[] => Object.values(doc.paths).flatMap((item) => Object.values(item as object));
const paramNames = (operation: Doc): string[] => (operation.parameters ?? []).map((p: Doc) => `${p.in}:${p.name}`);
const param = (operation: Doc, name: string): Doc => operation.parameters.find((p: Doc) => p.name === name);
const bodySchema = (operation: Doc): Doc => operation.requestBody.content["application/json"].schema;
const okSchema = (operation: Doc, status = "200"): Doc => operation.responses[status].content["application/json"].schema;
const ref = (name: string): Doc => ({ $ref: `#/components/schemas/${name}` });

function collectRefs(node: unknown, into: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, into);
  } else if (node !== null && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (key === "$ref" && typeof value === "string") into.push(value);
      else collectRefs(value, into);
    }
  }
  return into;
}

test("the document is self-consistent: every reference resolves and operation ids are unique", () => {
  for (const doc of [tasks, invoicing]) {
    assert.equal(doc.openapi, "3.1.0");
    const refs = collectRefs(doc);
    assert.ok(refs.length > 0);
    for (const pointer of refs) {
      const name = pointer.replace("#/components/schemas/", "");
      assert.ok(doc.components.schemas[name], `${pointer} resolves`);
    }

    const ids = operationsOf(doc).map((o) => o.operationId);
    assert.equal(new Set(ids).size, ids.length, "operationIds are unique");

    const schemes = Object.keys(doc.components.securitySchemes);
    for (const operation of operationsOf(doc)) {
      for (const requirement of operation.security) {
        for (const scheme of Object.keys(requirement)) assert.ok(schemes.includes(scheme), `${scheme} is declared`);
      }
      for (const name of paramNames(operation).filter((n) => n.startsWith("path:"))) {
        assert.ok(operation.parameters.find((p: Doc) => `path:${p.name}` === name).required);
      }
    }
  }
});

test("a resource expands into its family of HTTP operations", () => {
  const routes = Object.entries(tasks.paths).flatMap(([path, item]) =>
    Object.entries(item as object).map(([method, o]) => `${method.toUpperCase()} ${path} -> ${o.operationId}`),
  );
  assert.deepEqual(routes, [
    "GET /api/tasks -> tasksList",
    "POST /api/tasks -> tasksCreate",
    "GET /api/tasks/{id} -> tasksGet",
    "PUT /api/tasks/{id} -> tasksUpdate",
    "POST /api/tasks/{id}/archive -> tasksArchive",
    "POST /api/tasks/{id}/restore -> tasksRestore",
    "POST /api/tasks/{id}/transitions/complete -> tasksTransitionComplete",
    "GET /api/tasks/{id}/history -> tasksHistory",
  ]);

  const create = tasks.paths["/api/tasks"].post;
  assert.deepEqual(Object.keys(create.responses), ["201", "401", "403", "422", "default"]);
  assert.deepEqual(okSchema(create, "201"), ref("TaskDetail"));
  assert.deepEqual(create.security, [{ bearerJwt: [] }]);
  assert.equal(create["x-permission"], "task.write");
  assert.equal(create["x-entity"], "Task");
  assert.deepEqual(tasks.components.securitySchemes, { bearerJwt: { type: "http", scheme: "bearer", bearerFormat: "JWT" } });

  const get = tasks.paths["/api/tasks/{id}"].get;
  assert.deepEqual(get.parameters, [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }]);
  assert.deepEqual(Object.keys(get.responses), ["200", "401", "403", "404", "default"]);
  assert.equal(get["x-permission"], "task.read");

  const history = tasks.paths["/api/tasks/{id}/history"].get;
  assert.deepEqual(okSchema(history).properties.items.items, ref("AuditEntry"));
  assert.deepEqual(paramNames(history), ["path:id", "query:cursor", "query:limit"], "what hands out a cursor takes one");
});

test("lists expose paging, sorting, search, and one parameter per filterable field", () => {
  const list = tasks.paths["/api/tasks"].get;
  assert.deepEqual(paramNames(list), ["query:cursor", "query:limit", "query:sort", "query:q", "query:status"]);
  assert.deepEqual(param(list, "limit").schema, { type: "integer", minimum: 1, maximum: 200, default: 50 });
  assert.deepEqual(param(list, "sort").schema.enum.slice(0, 2), ["title", "-title"]);
  assert.deepEqual(param(list, "status").schema, ref("TaskStatus"));
  assert.deepEqual(okSchema(list), {
    type: "object",
    properties: { items: { type: "array", items: ref("TaskRow") }, nextCursor: { type: ["string", "null"] } },
    required: ["items", "nextCursor"],
  });

  const offset = build(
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
          enableHistory: true,
          pagination: { style: "offset", defaultPageSize: 20, maxPageSize: 100 },
          defaultSort: { field: "title", direction: "desc" },
        }),
      },
    }),
  ).doc.paths["/api/tasks"].get;
  assert.deepEqual(paramNames(offset).slice(0, 2), ["query:page", "query:pageSize"]);
  assert.deepEqual(param(offset, "pageSize").schema, { type: "integer", minimum: 1, maximum: 100, default: 20 });
  assert.equal(param(offset, "sort").schema.default, "-title");
  assert.deepEqual(okSchema(offset).required, ["items", "page", "pageSize", "total"]);
});

test("read shapes carry every property; write shapes require only what has no default", () => {
  const { TaskRow, TaskDetail, TaskWrite, TaskStatus } = tasks.components.schemas;

  assert.deepEqual(Object.keys(TaskRow.properties), ["id", "title", "status", "projectId", "version"]);
  assert.deepEqual(TaskRow.required, Object.keys(TaskRow.properties));
  assert.deepEqual(TaskRow.properties.projectId, { type: "string", format: "uuid", "x-references": "Project" });

  assert.deepEqual(TaskDetail.required, Object.keys(TaskDetail.properties), "optional fields are present as null");
  assert.deepEqual(TaskDetail.properties.estimate, { type: ["integer", "null"], format: "int32", minimum: 0 });
  assert.deepEqual(TaskDetail.properties.archivedAt.type, ["string", "null"]);
  assert.deepEqual(TaskDetail.properties.project, ref("ProjectRead"));

  assert.deepEqual(Object.keys(TaskWrite.properties), ["title", "estimate", "projectId", "version"], "read-only fields are not writable");
  assert.deepEqual(TaskWrite.required, ["title", "projectId"]);
  assert.deepEqual(TaskWrite.properties.version, { type: "integer", format: "int32", minimum: 1 });

  assert.deepEqual(TaskStatus, { type: "string", enum: ["open", "done"], "x-enum-labels": { open: "Open", done: "Done" } });
});

test("value types map onto shared component schemas", () => {
  const { Address, Money, CustomerWrite, InvoiceLineRead } = invoicing.components.schemas;

  assert.deepEqual(Object.keys(Address.properties), ["street", "postalCode", "city", "country"], "declared order is kept");
  assert.deepEqual(Address.required, ["street", "postalCode", "city"], "a field with a default may be omitted");
  assert.deepEqual(Money.required, ["amountMinor", "currency"]);
  assert.deepEqual(CustomerWrite.properties.creditLimit.anyOf, [ref("Money"), { type: "null" }]);
  assert.equal(CustomerWrite.properties.email.format, "email");
  assert.equal(CustomerWrite.properties.email["x-privacy"], "pii");
  assert.equal(InvoiceLineRead.properties.quantity.format, "decimal", "decimals travel as strings");
  assert.equal(InvoiceLineRead.properties.quantity.type, "string");

  assert.equal(tasks.components.schemas.Money, undefined, "built-in schemas appear only when used");
  assert.ok(tasks.components.schemas.Problem);
});

test("optimistic concurrency travels in the body when the DTO carries a version, otherwise in If-Match", () => {
  const update = tasks.paths["/api/tasks/{id}"].put;
  assert.deepEqual(bodySchema(update), { allOf: [ref("TaskWrite"), { type: "object", required: ["version"] }] });
  assert.ok(!paramNames(update).includes("header:If-Match"));
  assert.ok(update.responses["409"]);

  assert.deepEqual(bodySchema(tasks.paths["/api/tasks"].post), ref("TaskWrite"), "creating needs no version");

  const pay = invoicing.paths["/api/payments"].post;
  assert.deepEqual(bodySchema(pay), ref("RecordPaymentInput"));
  assert.equal(param(pay, "If-Match").required, true);
});

test("idempotent commands demand an Idempotency-Key, and declared errors are listed under their status", () => {
  const pay = invoicing.paths["/api/payments"].post;
  assert.equal(param(pay, "Idempotency-Key").in, "header");
  assert.equal(param(pay, "Idempotency-Key").required, true);

  assert.match(pay.responses["409"].description, /Possible codes: `INVOICE_NOT_PAYABLE`\.$/);
  assert.match(pay.responses["422"].description, /Possible codes: `PAYMENT_EXCEEDS_TOTAL`\.$/);
  assert.deepEqual(pay.responses["409"].content, { "application/problem+json": { schema: ref("Problem") } });
  assert.ok(pay.responses["429"], "the default rate limit applies");
  assert.equal(tasks.paths["/api/tasks"].get.responses["429"], undefined, "no rate limit, no 429");
  assert.ok(!paramNames(tasks.paths["/api/tasks"].post).includes("header:Idempotency-Key"));
});

test("transitions are POSTs on the record; a required reason is taken in the body", () => {
  const complete = tasks.paths["/api/tasks/{id}/transitions/complete"].post;
  assert.equal(complete.requestBody, undefined);
  assert.equal(complete["x-action-kind"], "transition");
  assert.equal(complete["x-transition"].action, "complete");
  assert.deepEqual(okSchema(complete), ref("TaskDetail"));
  assert.ok(complete.responses["409"], "the record may not be in a state the transition leaves from");

  const cancel = invoicing.paths["/api/invoices/{id}/transitions/cancel"].post;
  assert.deepEqual(bodySchema(cancel).required, ["reason"]);
  assert.ok(cancel.responses["422"]);
  assert.equal(invoicing.paths["/api/invoices/{id}/transitions/issue"].post.requestBody, undefined);
});

test("webhooks are public but signed; uploads, streams, and exports use their own media types", () => {
  const hook = invoicing.paths["/webhooks/payments"].post;
  assert.deepEqual(hook.security, []);
  assert.deepEqual(paramNames(hook), ["header:X-Gateway-Signature"]);
  assert.deepEqual(Object.keys(hook.responses), ["202", "401", "422", "429", "default"]);
  assert.equal(hook.responses["202"].content, undefined);

  const upload = invoicing.paths["/api/invoices/{id}/attachments"].post;
  const form = upload.requestBody.content["multipart/form-data"];
  assert.deepEqual(form.schema.required, ["file"]);
  assert.equal(form.schema["x-max-size-bytes"], 10 * 1024 * 1024);
  assert.equal(form.encoding.file.contentType, "application/pdf, image/png, image/jpeg");

  // A polled feed pages like any list, so the client always knows where to resume.
  const poll = invoicing.paths["/api/changes"].get;
  assert.deepEqual(paramNames(poll), ["query:cursor", "query:limit"]);
  assert.deepEqual(okSchema(poll).properties.items.items, ref("ChangeFeedEvent"));
  assert.deepEqual(okSchema(poll).required, ["items", "nextCursor"]);

  const pushed = build(
    withApp({
      operations: { ...base.operations, feed: op.stream({ auth: { kind: "authenticated" }, topics: ["Task"], outputDto: "TaskRow" }) },
    }),
  ).doc.paths["/api/feed"].get;
  assert.deepEqual(pushed.responses["200"].content["text/event-stream"].schema["x-event-schema"], ref("TaskRow"));
  assert.equal(pushed.parameters, undefined);
  assert.deepEqual(Object.keys(pushed.responses), ["200", "401", "default"], "any signed-in caller may listen");

  assert.ok(invoicing.paths["/api/invoices/export.csv"].get.responses["200"].content["text/csv"]);
  assert.ok(!paramNames(invoicing.paths["/api/invoices/export.csv"].get).includes("query:cursor"), "an export is not paged");
});

test("component names stay unique, and a filter that would shadow a paging parameter is reported", () => {
  const spec = withApp({
    structs: { TaskRow: defineStruct({ note: f.string({ maxLength: 40 }) }) },
    entities: {
      Project,
      Task: taskWith({
        fields: { ...taskFields, limit: f.int({ filterable: true }), extra: f.struct("TaskRow") },
      }),
    },
  });
  const { doc, diagnostics } = build(spec);

  assert.deepEqual(Object.keys(doc.components.schemas.TaskRowStruct.properties), ["note"]);
  assert.deepEqual(doc.components.schemas.TaskDetail.properties.extra.anyOf[0], ref("TaskRowStruct"));
  assert.ok(doc.components.schemas.TaskRow.properties.title, "the DTO keeps its name");

  assert.deepEqual(diagnostics.map((d) => [d.severity, d.code]), [["warning", "OPENAPI_FILTER_NAME_CLASH"]]);
  const limits = doc.paths["/api/tasks"].get.parameters.filter((p: Doc) => p.name === "limit");
  assert.equal(limits.length, 1);
  assert.equal(limits[0].schema.default, 50, "the paging parameter wins");

  assert.deepEqual(build(base).diagnostics, []);
  assert.deepEqual(build(invoicingApp).diagnostics, []);
});

test("the generator emits one JSON file and honours its options", () => {
  const ir = compile(base);
  const [file, ...rest] = openApiGenerator.generate(ir).files;
  assert.deepEqual(rest, []);
  assert.equal(file?.path, "contract/openapi.json");
  assert.equal(file?.mode, "overwrite");
  assert.deepEqual(JSON.parse(file?.content ?? ""), tasks);
  assert.equal(tasks.servers, undefined);
  assert.deepEqual(tasks.info, { title: "Tasks", version: "1.0.0" });

  const custom = openApiGenerator.generate(ir, { outFile: "api/v1.json", servers: [{ url: "https://api.example.test" }] }).files[0];
  assert.equal(custom?.path, "api/v1.json");
  assert.deepEqual(JSON.parse(custom?.content ?? "").servers, [{ url: "https://api.example.test" }]);
});

test("output does not depend on the key order of the IR", () => {
  for (const spec of [base, invoicingApp]) {
    const ir = compile(spec);
    const reloaded = JSON.parse(stableStringify(ir)) as AppIR;
    assert.deepEqual(openApiGenerator.generate(reloaded).files, openApiGenerator.generate(ir).files);
  }
});

test("limits JSON Schema cannot express stand beside the type, for tools and for people", () => {
  const { doc } = build(
    withApp({
      entities: {
        Project,
        Task: taskWith({
          fields: {
            ...taskFields,
            hours: f.decimal({ precision: 5, scale: 2, min: "0", max: "10", description: "Time spent." }),
            due: f.date({ min: "2020-01-01" }),
            price: f.money({ minMinor: 100, maxMinor: 5000, allowedCurrencies: ["NOK", "EUR"], required: true }),
            fee: f.money({ allowNegative: false }),
            note: f.date(),
          },
        }),
      },
    }),
  );
  const { hours, due, price, fee, note } = doc.components.schemas.TaskWrite.properties;
  assert.deepEqual([hours["x-minimum"], hours["x-maximum"], hours.description], ["0", "10", "Time spent.\n\nMinimum 0. Maximum 10."]);
  assert.deepEqual([due["x-minimum"], due["x-maximum"], due.description], ["2020-01-01", undefined, "Minimum 2020-01-01."]);
  assert.equal(price.$ref, "#/components/schemas/Money", "beside the reference, not in the shared schema");
  assert.deepEqual([price["x-minimum"], price["x-maximum"], price["x-currencies"]], [100, 5000, ["NOK", "EUR"]]);
  assert.equal(price.description, "Minimum 100 in minor units. Maximum 5000 in minor units. Currency: NOK, EUR.");
  assert.equal(fee["x-minimum"], 0);
  assert.equal(note.description, undefined);
  assert.equal(doc.components.schemas.Money["x-minimum"], undefined);
});

test("a time of day is described as it is sent: without an offset, and with seconds only when there are any", () => {
  const { doc } = build(withApp({ entities: { Project, Task: taskWith({ fields: { ...taskFields, at: f.time({ default: "12:30:00" }) } }) } }));
  const { at } = doc.components.schemas.TaskDetail.properties;
  assert.equal(at.format, undefined);
  assert.equal(at.default, "12:30");
  const pattern = new RegExp(at.pattern);
  assert.deepEqual(["09:30", "23:59:59", "24:00", "9:30", "09:30Z"].map((text) => pattern.test(text)), [true, true, false, false, false]);
});
